'use strict';

/**
 * CloudCLI maintenance, reset and uninstall manager.
 *
 * Four user-facing operations:
 *   - uninstall-runtime  remove the CloudCLI runtime trees, keep managed Node and all user data
 *   - reinstall-runtime  stop, back up, then reuse the existing installer job pipeline
 *   - reset-config       stop, back up, reset config.json, keep secrets/accounts/skills/workspaces
 *   - full-uninstall     stop, back up, wipe the CloudCLI volume contents (bridge stays alive)
 *
 * Safety properties enforced here (not just in the UI):
 *   - exact confirmation phrases, plus dependent acknowledgement for full-uninstall
 *   - one maintenance operation at a time (in-process + lock directory outside the volume)
 *   - CloudCLI child stopped before backup/mutation
 *   - automatic verified backup before every mutation; a backup failure aborts the operation
 *   - only paths inside the CloudCLI volume are deleted; symlinks are unlinked, never followed
 *   - shared/external paths (other plugins, global agents, configured external workspaces) are never touched
 *
 * No network access, no third-party dependencies, no credential contents in manifests/logs.
 *
 * @module cloudcli/maintenance
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const LOCK_NAME = '.maintenance.lock';
const API_VERSION = 1;

const CONFIRMATION_PHRASES = Object.freeze({
  uninstallRuntime: 'UNINSTALL CLOUDCLI RUNTIME',
  reinstallRuntime: 'REINSTALL CLOUDCLI RUNTIME',
  resetConfig: 'RESET CLOUDCLI PLUGIN CONFIG',
  fullUninstall: 'DELETE ALL CLOUDCLI DATA'
});

const OPERATION_SPECS = Object.freeze([
  {
    id: 'uninstall-runtime',
    key: 'uninstallRuntime',
    method: 'POST',
    path: '/maintenance/uninstall-runtime',
    label: '仅卸载运行时',
    description: '停止 CloudCLI 子进程并自动备份后，仅删除 CloudCLI 运行时（版本树、current 链接、私有 shim 与缓存），保留托管 Node、配置、密钥、账号、Skills/扩展、历史记录与工作区。',
    confirmPhrase: CONFIRMATION_PHRASES.uninstallRuntime,
    destructive: true,
    requiresBackup: true,
    preserves: ['config.json', 'secrets.json', 'home/（账号、Agent 配置、Skills/扩展、会话历史）', 'workspaces/', 'runtime/node（托管 Node，供重新安装使用）'],
    deletes: ['runtime/versions', 'runtime/current', 'runtime/state.json', 'runtime/agent-bin', 'runtime/pty-musl', 'runtime/prebuild-cache']
  },
  {
    id: 'reinstall-runtime',
    key: 'reinstallRuntime',
    method: 'POST',
    path: '/maintenance/reinstall-runtime',
    label: '重新安装运行时',
    description: '停止 CloudCLI 子进程并自动备份后，复用现有安装任务队列重新安装 CloudCLI 运行时；保留配置、密钥、账号、Skills/扩展、历史记录与工作区。',
    confirmPhrase: CONFIRMATION_PHRASES.reinstallRuntime,
    destructive: true,
    requiresBackup: true,
    preserves: ['config.json', 'secrets.json', 'home/（账号、Agent 配置、Skills/扩展、会话历史）', 'workspaces/', 'runtime/node（托管 Node）'],
    deletes: ['旧版本运行时树（由 installer 按配置版本替换）']
  },
  {
    id: 'reset-config',
    key: 'resetConfig',
    method: 'POST',
    path: '/maintenance/reset-config',
    label: '重置插件配置（保留账号密钥）',
    description: '停止 CloudCLI 子进程并自动备份后，仅将 config.json 恢复为默认值。下次启动默认监听所有网络接口（0.0.0.0），如需仅本机访问，请先改回 127.0.0.1。secrets.json、CloudCLI 账号库、Agent 密钥、Skills/扩展、历史记录与工作区全部保留。',
    confirmPhrase: CONFIRMATION_PHRASES.resetConfig,
    destructive: true,
    requiresBackup: true,
    preserves: ['secrets.json', 'home/（含 home/.cloudcli/auth.db 账号库、Agent 配置、Skills/扩展、历史记录）', 'workspaces/', 'runtime/'],
    deletes: ['config.json（随后重写默认配置）']
  },
  {
    id: 'full-uninstall',
    key: 'fullUninstall',
    method: 'POST',
    path: '/maintenance/full-uninstall',
    label: '完全卸载本卷全部应用数据',
    description: '停止 CloudCLI 子进程并自动备份后，清空本插件数据卷内的全部应用数据（含 config.json、secrets.json、runtime、home/、workspaces/ 等）。LWT 桥接保留用于后续管理；随后请到插件中心卸载 CloudCLI 外壳插件以移除插件代码。不会删除其他插件、共享库、全局 Agent 入口或数据卷之外的工作区。',
    confirmPhrase: CONFIRMATION_PHRASES.fullUninstall,
    destructive: true,
    requiresBackup: true,
    requiresDependentAcknowledgementWhenPresent: true,
    preserves: ['LWT 桥接进程与插件代码（便于管理和重新安装）', '其他插件及其数据卷', '共享运行库 /opt/lwt/lib', '全局 Agent 入口（由 agents-hub 管理）', '数据卷之外配置的工作区/外部路径'],
    deletes: ['数据卷内全部应用数据（config.json、secrets.json、runtime/、home/、workspaces/、数据文件等）']
  }
]);

class MaintenanceError extends Error {
  constructor(message, status = 400, code = 'MAINTENANCE_ERROR', details = null) {
    super(message);
    this.name = 'MaintenanceError';
    this.status = status;
    this.code = code;
    this.details = details || undefined;
  }
}

function nowIso() {
  return new Date().toISOString();
}

/**
 * In-process write gate shared by the bridge's mutating HTTP routes and the
 * maintenance manager. Entries carry a kind so a maintenance request can hold
 * the gate while its own manager acquires the maintenance lock:
 *   - kind 'write'        regular bridge mutation (/config, /start, /agent/run ...)
 *   - kind 'maintenance'  a maintenance POST request (from body read to response)
 *
 * `tryEnter` throws synchronously, so callers can reserve the slot before any
 * await (for example while reading the request body).
 */
function createWriteGate() {
  let active = null;
  return {
    tryEnter(operation, kind = 'write') {
      if (active) {
        const isMaintenance = active.kind === 'maintenance';
        throw new MaintenanceError(
          isMaintenance
            ? `a maintenance operation is in progress: ${active.operation}`
            : `another write operation is already running: ${active.operation}`,
          409,
          isMaintenance ? 'MAINTENANCE_BUSY' : 'WRITE_BUSY',
          { operation: active.operation, kind: active.kind, startedAt: active.startedAt }
        );
      }
      const entry = {
        operation: String(operation || 'write'),
        kind: kind === 'maintenance' ? 'maintenance' : 'write',
        startedAt: nowIso()
      };
      active = entry;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (active === entry) active = null;
      };
    },
    current() {
      return active ? { operation: active.operation, kind: active.kind, startedAt: active.startedAt } : null;
    },
    isBusy() {
      return Boolean(active);
    },
    isWriteBusy() {
      return Boolean(active && active.kind !== 'maintenance');
    }
  };
}

function lexicalInside(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function lexicalInsideStrict(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel !== '' && !rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel);
}

function exists(p) {
  try { fs.lstatSync(p); return true; } catch { return false; }
}

const ACTIVE_LOCKS = new Set();
const MOUNTINFO_CACHE_MS = 1000;
let mountInfoCache = { at: 0, points: [] };

/** Decode octal escapes used by /proc/self/mountinfo (e.g. \040 for space). */
function decodeMountField(field) {
  return field.replace(/\\([0-7]{3})/g, (_m, oct) => String.fromCharCode(Number.parseInt(oct, 8)));
}

/**
 * Mount points currently visible to this process. Used to refuse deletion across
 * bind/volume mounts so shared or external data mounted inside the volume is
 * never wiped.
 */
function readMountPoints() {
  const now = Date.now();
  if (now - mountInfoCache.at < MOUNTINFO_CACHE_MS) return mountInfoCache.points;
  let points = [];
  try {
    const text = fs.readFileSync('/proc/self/mountinfo', 'utf8');
    for (const line of text.split('\n')) {
      if (!line) continue;
      const fields = line.split(' ');
      if (fields.length < 5) continue;
      const mountPoint = decodeMountField(fields[4]);
      if (mountPoint.startsWith('/')) points.push(path.resolve(mountPoint));
    }
  } catch { points = []; }
  mountInfoCache = { at: now, points };
  return points;
}

/**
 * Return mount points located at or strictly inside `dirAbs` (excluding the
 * CloudCLI volume root itself when it is a mount point). Resolves both sides so
 * symlinked volume paths are compared correctly.
 */
function mountPointsInside(volumeRoot, dirAbs) {
  const rootReal = exists(volumeRoot) ? fs.realpathSync(volumeRoot) : path.resolve(volumeRoot);
  let dirReal;
  try { dirReal = fs.realpathSync(dirAbs); } catch { dirReal = path.resolve(dirAbs); }
  const out = [];
  for (const mountPoint of readMountPoints()) {
    const mpReal = exists(mountPoint) ? fs.realpathSync(mountPoint) : mountPoint;
    if (mpReal === rootReal) continue;
    if (lexicalInside(dirReal, mpReal)) out.push(mpReal);
  }
  return out;
}

function snapshotEntryNoFollow(file) {
  let st;
  try { st = fs.lstatSync(file); } catch { return { exists: false, kind: 'absent' }; }
  if (st.isSymbolicLink()) {
    let target = null;
    try { target = fs.readlinkSync(file); } catch { /* ignore */ }
    return { exists: true, kind: 'symlink', target };
  }
  if (st.isFile()) {
    try {
      return { exists: true, kind: 'file', size: st.size, sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') };
    } catch {
      return { exists: true, kind: 'file', unreadable: true };
    }
  }
  return { exists: true, kind: st.isDirectory() ? 'directory' : 'other' };
}

function nearestExistingRealpath(target) {
  let cur = path.resolve(target);
  const tail = [];
  for (;;) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length ? path.join(real, ...tail.slice().reverse()) : real;
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(target);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

/**
 * Validate that `targetPath` is inside `rootDir` and that its parent resolves
 * (through any existing symlinks) to a location still inside the root.
 * The target itself may be a symlink: callers unlink it without following it.
 */
function assertPathWithinRoot(rootDir, targetPath, options = {}) {
  const rootAbs = path.resolve(rootDir);
  const targetAbs = path.resolve(targetPath);
  if (!lexicalInside(rootAbs, targetAbs)) {
    throw new MaintenanceError('unsafe path: target is outside the CloudCLI data volume', 400, 'PATH_OUTSIDE_VOLUME');
  }
  if (!options.allowRoot && targetAbs === rootAbs) {
    throw new MaintenanceError('unsafe path: refusing to remove the data volume root itself', 400, 'PATH_IS_VOLUME_ROOT');
  }
  let rootReal;
  try { rootReal = fs.realpathSync(rootAbs); } catch { rootReal = rootAbs; }
  const parentAbs = path.dirname(targetAbs);
  const parentReal = nearestExistingRealpath(parentAbs);
  if (!lexicalInside(rootReal, parentReal)) {
    throw new MaintenanceError('unsafe path: parent directory escapes the CloudCLI data volume via symlink', 400, 'PATH_SYMLINK_ESCAPE');
  }
  return targetAbs;
}

/** Delete a path inside `rootDir` without ever following symlinks or crossing mounts. */
function safeRemoveInside(rootDir, targetPath) {
  const target = assertPathWithinRoot(rootDir, targetPath);
  let st;
  try { st = fs.lstatSync(target); } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    fs.unlinkSync(target);
    return true;
  }
  // Refuse before deleting anything if a mount point (bind mount, shared volume,
  // external filesystem) lives at or under the directory being removed.
  const mounts = mountPointsInside(rootDir, target);
  if (mounts.length) {
    throw new MaintenanceError(
      'unsafe path: refusing to delete across a mount point inside the CloudCLI data volume',
      409,
      'MOUNT_POINT_PROTECTED',
      { target, mounts }
    );
  }
  for (const name of fs.readdirSync(target)) {
    safeRemoveInside(rootDir, path.join(target, name));
  }
  fs.rmdirSync(target);
  return true;
}

function walkStats(target) {
  const result = { bytes: 0, files: 0, dirs: 0, symlinks: 0, others: 0 };
  let st;
  try { st = fs.lstatSync(target); } catch { return result; }
  if (st.isSymbolicLink()) { result.symlinks += 1; return result; }
  if (st.isDirectory()) {
    result.dirs += 1;
    let names = [];
    try { names = fs.readdirSync(target); } catch { return result; }
    for (const name of names) {
      const child = walkStats(path.join(target, name));
      result.bytes += child.bytes;
      result.files += child.files;
      result.dirs += child.dirs;
      result.symlinks += child.symlinks;
      result.others += child.others;
    }
    return result;
  }
  if (st.isFile()) {
    result.bytes += st.size;
    result.files += 1;
    return result;
  }
  result.others += 1;
  return result;
}

function copyTreeSafe(sourceDir, destDir) {
  const record = { bytes: 0, files: 0, dirs: 0, symlinks: 0, skipped: [] };
  const destStat = fs.lstatSync(destDir);
  if (destStat.isSymbolicLink() || !destStat.isDirectory()) {
    throw new Error('backup destination is not a directory');
  }
  for (const name of fs.readdirSync(sourceDir)) {
    const src = path.join(sourceDir, name);
    const dst = path.join(destDir, name);
    const st = fs.lstatSync(src);
    if (st.isSymbolicLink()) {
      // Store the link itself, never its target (which may be outside the volume).
      const linkTarget = fs.readlinkSync(src);
      fs.symlinkSync(linkTarget, dst);
      if (fs.readlinkSync(dst) !== linkTarget) {
        throw new Error(`backup symlink mismatch for ${path.basename(src)}`);
      }
      record.symlinks += 1;
    } else if (st.isDirectory()) {
      fs.mkdirSync(dst, { mode: (st.mode & 0o777) || 0o700 });
      try { fs.chmodSync(dst, (st.mode & 0o777) || 0o700); } catch { /* best effort */ }
      record.dirs += 1;
      const child = copyTreeSafe(src, dst);
      record.bytes += child.bytes;
      record.files += child.files;
      record.dirs += child.dirs;
      record.symlinks += child.symlinks;
      record.skipped.push(...child.skipped);
    } else if (st.isFile()) {
      fs.copyFileSync(src, dst);
      try { fs.chmodSync(dst, st.mode & 0o777); } catch { /* best effort */ }
      const copied = fs.statSync(dst).size;
      if (copied !== st.size) {
        throw new Error(`backup size mismatch for ${path.basename(src)} (${st.size} != ${copied})`);
      }
      record.bytes += copied;
      record.files += 1;
    } else {
      record.skipped.push(path.relative(sourceDir, src));
    }
  }
  return record;
}

async function walkStatsAsync(target) {
  const result = { bytes: 0, files: 0, dirs: 0, symlinks: 0, others: 0 };
  let st;
  try { st = await fs.promises.lstat(target); } catch { return result; }
  if (st.isSymbolicLink()) { result.symlinks += 1; return result; }
  if (st.isDirectory()) {
    result.dirs += 1;
    let names = [];
    try { names = await fs.promises.readdir(target); } catch { return result; }
    for (const name of names) {
      const child = await walkStatsAsync(path.join(target, name));
      result.bytes += child.bytes;
      result.files += child.files;
      result.dirs += child.dirs;
      result.symlinks += child.symlinks;
      result.others += child.others;
    }
    return result;
  }
  if (st.isFile()) {
    result.bytes += st.size;
    result.files += 1;
    return result;
  }
  result.others += 1;
  return result;
}

async function safeRemoveInsideAsync(rootDir, targetPath) {
  const target = assertPathWithinRoot(rootDir, targetPath);
  let st;
  try { st = await fs.promises.lstat(target); } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    await fs.promises.unlink(target);
    return true;
  }
  const mounts = mountPointsInside(rootDir, target);
  if (mounts.length) {
    throw new MaintenanceError(
      'unsafe path: refusing to delete across a mount point inside the CloudCLI data volume',
      409,
      'MOUNT_POINT_PROTECTED',
      { target, mounts }
    );
  }
  for (const name of await fs.promises.readdir(target)) {
    await safeRemoveInsideAsync(rootDir, path.join(target, name));
  }
  await fs.promises.rmdir(target);
  return true;
}

/**
 * Async equivalent of copyTreeSafe: yields to the event loop on every entry so
 * timers, health checks and maintenance polling stay responsive while a large
 * volume is backed up. Safety semantics are identical: symlinks are recreated
 * (never followed), special files are skipped, permissions are preserved and
 * every copied file is size-checked.
 */
async function copyTreeSafeAsync(sourceDir, destDir, state, onProgress) {
  const stats = state || { bytes: 0, files: 0, dirs: 0, symlinks: 0 };
  const record = { bytes: 0, files: 0, dirs: 0, symlinks: 0, skipped: [] };
  const destStat = await fs.promises.lstat(destDir);
  if (destStat.isSymbolicLink() || !destStat.isDirectory()) {
    throw new Error('backup destination is not a directory');
  }
  for (const name of await fs.promises.readdir(sourceDir)) {
    const src = path.join(sourceDir, name);
    const dst = path.join(destDir, name);
    const st = await fs.promises.lstat(src);
    if (st.isSymbolicLink()) {
      // Store the link itself, never its target (which may be outside the volume).
      const linkTarget = await fs.promises.readlink(src);
      await fs.promises.symlink(linkTarget, dst);
      if (await fs.promises.readlink(dst) !== linkTarget) {
        throw new Error(`backup symlink mismatch for ${path.basename(src)}`);
      }
      record.symlinks += 1;
      stats.symlinks += 1;
    } else if (st.isDirectory()) {
      const mode = (st.mode & 0o777) || 0o700;
      await fs.promises.mkdir(dst, { mode });
      try { await fs.promises.chmod(dst, mode); } catch { /* best effort */ }
      record.dirs += 1;
      stats.dirs += 1;
      const child = await copyTreeSafeAsync(src, dst, stats, onProgress);
      record.bytes += child.bytes;
      record.files += child.files;
      record.dirs += child.dirs;
      record.symlinks += child.symlinks;
      record.skipped.push(...child.skipped);
    } else if (st.isFile()) {
      await fs.promises.copyFile(src, dst);
      try { await fs.promises.chmod(dst, st.mode & 0o777); } catch { /* best effort */ }
      const copied = (await fs.promises.stat(dst)).size;
      if (copied !== st.size) {
        throw new Error(`backup size mismatch for ${path.basename(src)} (${st.size} != ${copied})`);
      }
      record.bytes += copied;
      record.files += 1;
      stats.bytes += copied;
      stats.files += 1;
    } else {
      record.skipped.push(path.relative(sourceDir, src));
    }
    if (typeof onProgress === 'function') {
      try {
        onProgress({ bytesDone: stats.bytes, filesDone: stats.files, dirsDone: stats.dirs, symlinksDone: stats.symlinks });
      } catch { /* progress callbacks must never abort a backup */ }
    }
  }
  return record;
}

function defaultBackupRoot(volumeDir) {
  if (process.env.CLOUDCLI_BACKUP_DIR) return path.resolve(process.env.CLOUDCLI_BACKUP_DIR);
  const abs = path.resolve(volumeDir);
  const parent = path.dirname(abs);
  if (path.basename(parent) === 'volumes') {
    return path.join(path.dirname(parent), 'cloudcli-backups');
  }
  return path.join(parent, 'cloudcli-backups');
}

function assertBackupRootOutsideVolume(volumeDir, backupRoot) {
  const volAbs = path.resolve(volumeDir);
  const backupAbs = path.resolve(backupRoot);
  const volReal = exists(volAbs) ? fs.realpathSync(volAbs) : volAbs;
  const backupReal = nearestExistingRealpath(backupAbs);
  if (lexicalInside(volAbs, backupAbs) || lexicalInside(volReal, backupReal)) {
    throw new MaintenanceError('backup directory must be outside the CloudCLI data volume', 400, 'BACKUP_INSIDE_VOLUME');
  }
}

function ensureServiceDir(dir, mode = 0o700) {
  fs.mkdirSync(dir, { recursive: true, mode });
  try { fs.chmodSync(dir, mode); } catch { /* best effort */ }
}

function safeTimestamp(iso) {
  return iso.replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
}

function restoreSteps(volumeDir) {
  return [
    `1. 在插件中心停止 CloudCLI 插件，确认桥接与 CloudCLI 子进程均已退出。`,
    `2. 找到对应备份目录（见备份路径），将其中的 data/ 目录内容完整复制回数据卷：${volumeDir}`,
    `3. 保持原有目录结构与权限（secrets.json / config.json 为 0600，目录 0700，脚本保留可执行位）。`,
    `4. 在插件中心启动 CloudCLI 插件，检查 /health、/status 与 CloudCLI 自身健康状态。`,
    `5. 确认恢复无误前保留备份；备份可能包含凭据，请勿上传到公共位置。`
  ];
}

/**
 * Create a verified safety backup of the whole CloudCLI volume. Stored outside
 * the volume so full-uninstall does not erase it. Any failure removes the
 * partial backup and throws, so callers can abort before mutating anything.
 */
async function backupVolume(options = {}) {
  const volumeDir = path.resolve(options.volumeDir);
  const backupRoot = path.resolve(options.backupRoot || defaultBackupRoot(volumeDir));
  const operation = options.operation || 'manual';
  assertBackupRootOutsideVolume(volumeDir, backupRoot);

  let volStat;
  try { volStat = await fs.promises.lstat(volumeDir); } catch {
    throw new MaintenanceError(`CloudCLI data volume not found: ${volumeDir}`, 404, 'VOLUME_NOT_FOUND');
  }
  if (volStat.isSymbolicLink() || !volStat.isDirectory()) {
    throw new MaintenanceError('CloudCLI data volume path is not a directory', 409, 'VOLUME_INVALID');
  }

  const createdAt = nowIso();
  const stamp = safeTimestamp(createdAt);
  const suffix = crypto.randomBytes(4).toString('hex');
  const id = `cloudcli-${stamp}-${suffix}`;
  const partialDir = path.join(backupRoot, `.partial-${stamp}-${suffix}`);
  const finalDir = path.join(backupRoot, id);
  let partialCreated = false;
  let finalCreated = false;
  let lastProgressAt = 0;
  const emit = (phase, progress, force = false) => {
    if (typeof options.onProgress !== 'function') return;
    const now = Date.now();
    if (!force && now - lastProgressAt < 200) return;
    lastProgressAt = now;
    try {
      options.onProgress({
        phase,
        bytesDone: (progress && progress.bytesDone) || 0,
        filesDone: (progress && progress.filesDone) || 0,
        dirsDone: (progress && progress.dirsDone) || 0,
        symlinksDone: (progress && progress.symlinksDone) || 0
      });
    } catch { /* progress callbacks must never abort a backup */ }
  };
  try {
    await fs.promises.mkdir(backupRoot, { recursive: true, mode: 0o700 });
    try { await fs.promises.chmod(backupRoot, 0o700); } catch { /* best effort */ }
    await fs.promises.mkdir(partialDir, { mode: 0o700 });
    partialCreated = true;
    try { await fs.promises.chmod(partialDir, 0o700); } catch { /* best effort */ }
    const dataDir = path.join(partialDir, 'data');
    await fs.promises.mkdir(dataDir, { mode: 0o700 });
    try { await fs.promises.chmod(dataDir, 0o700); } catch { /* best effort */ }

    const copyState = { bytes: 0, files: 0, dirs: 0, symlinks: 0 };
    emit('backing-up', copyState, true);
    const copy = await copyTreeSafeAsync(volumeDir, dataDir, copyState, (progress) => emit('backing-up', progress));
    emit('verifying-backup', copy, true);
    // Verify the copy is complete by walking the destination and comparing totals.
    const verify = await walkStatsAsync(dataDir);
    if (verify.bytes !== copy.bytes || verify.files !== copy.files || verify.symlinks !== copy.symlinks || (verify.dirs - 1) !== copy.dirs) {
      throw new Error(`backup verification failed (source ${copy.files} files/${copy.bytes} bytes/${copy.dirs} dirs/${copy.symlinks} links, backup ${verify.files} files/${verify.bytes} bytes/${verify.dirs - 1} dirs/${verify.symlinks} links)`);
    }

    const entries = [];
    for (const name of await fs.promises.readdir(volumeDir)) {
      const st = await walkStatsAsync(path.join(volumeDir, name));
      entries.push({ name, bytes: st.bytes, files: st.files, dirs: st.dirs, symlinks: st.symlinks });
    }
    const finalDataDir = path.join(finalDir, 'data');
    const manifest = {
      version: 1,
      id,
      operation,
      createdAt,
      sourceVolume: volumeDir,
      dataDir: finalDataDir,
      containsSecrets: true,
      totalBytes: copy.bytes,
      fileCount: copy.files,
      dirCount: copy.dirs,
      symlinkCount: copy.symlinks,
      skipped: copy.skipped,
      entries,
      restoreSteps: restoreSteps(volumeDir)
    };
    const manifestPath = path.join(partialDir, 'manifest.json');
    await fs.promises.writeFile(manifestPath, JSON.stringify(manifest, null, 2), { encoding: 'utf8', mode: 0o600 });
    try { await fs.promises.chmod(manifestPath, 0o600); } catch { /* best effort */ }
    const restorePath = path.join(partialDir, 'RESTORE.md');
    await fs.promises.writeFile(
      restorePath,
      `# CloudCLI 备份恢复说明\n\n- 备份 ID: ${id}\n- 操作: ${operation}\n- 创建时间: ${createdAt}\n- 数据卷: ${volumeDir}\n\n${restoreSteps(volumeDir).join('\n')}\n`,
      { encoding: 'utf8', mode: 0o600 }
    );
    try { await fs.promises.chmod(restorePath, 0o600); } catch { /* best effort */ }
    // Publish the backup atomically: readers only ever see a complete directory.
    await fs.promises.rename(partialDir, finalDir);
    partialCreated = false;
    finalCreated = true;

    return {
      ok: true,
      id,
      path: finalDir,
      dataPath: finalDataDir,
      manifestPath: path.join(finalDir, 'manifest.json'),
      operation,
      createdAt,
      totalBytes: copy.bytes,
      fileCount: copy.files,
      dirCount: copy.dirs,
      symlinkCount: copy.symlinks,
      containsSecrets: true,
      restoreSteps: restoreSteps(volumeDir)
    };
  } catch (err) {
    if (partialCreated) {
      try { await safeRemoveInsideAsync(backupRoot, partialDir); } catch { /* leave failed copy for inspection if cleanup fails */ }
    }
    if (finalCreated) {
      try { await safeRemoveInsideAsync(backupRoot, finalDir); } catch { /* leave failed copy for inspection if cleanup fails */ }
    }
    if (err instanceof MaintenanceError) throw err;
    throw new MaintenanceError(`backup failed, operation aborted: ${err.message}`, 500, 'BACKUP_FAILED');
  }
}

function listBackups(backupRoot) {
  const root = path.resolve(backupRoot);
  let names;
  try { names = fs.readdirSync(root); } catch { return []; }
  const items = [];
  for (const name of names) {
    if (name === LOCK_NAME) continue;
    const dir = path.join(root, name);
    try {
      const st = fs.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
      items.push({
        id: manifest.id || name,
        path: dir,
        dataPath: path.join(dir, 'data'),
        operation: manifest.operation || 'unknown',
        createdAt: manifest.createdAt || null,
        totalBytes: manifest.totalBytes || 0,
        fileCount: manifest.fileCount || 0,
        dirCount: manifest.dirCount || 0,
        symlinkCount: manifest.symlinkCount || 0,
        containsSecrets: manifest.containsSecrets !== false,
        restoreSteps: Array.isArray(manifest.restoreSteps) ? manifest.restoreSteps : []
      });
    } catch { /* ignore partial or foreign directories */ }
  }
  items.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return items;
}

const DISK_CATEGORY_DEFS = Object.freeze([
  { key: 'config', label: '插件配置', names: ['config.json'] },
  { key: 'secrets', label: '密钥凭据', names: ['secrets.json'] },
  { key: 'runtime', label: '运行时与 Agent CLI', names: ['runtime'] },
  { key: 'home', label: 'Home（账号/Skills/Agent 配置/历史）', names: ['home'] },
  { key: 'workspaces', label: '工作区', names: ['workspaces'] },
  { key: 'data', label: '插件数据与存储', names: ['data.db', 'kv.db', 'storage'] }
]);

function formatDiskStats(volumeDir, byName, volumeExists) {
  const known = new Set(DISK_CATEGORY_DEFS.flatMap((c) => c.names));
  const categoriesOut = DISK_CATEGORY_DEFS.map((cat) => {
    let bytes = 0;
    let files = 0;
    let dirs = 0;
    let symlinks = 0;
    let present = false;
    for (const name of cat.names) {
      const stat = byName.get(name);
      if (!stat) continue;
      present = true;
      bytes += stat.bytes;
      files += stat.files;
      dirs += stat.dirs;
      symlinks += stat.symlinks;
    }
    return { key: cat.key, label: cat.label, exists: present, bytes, files, dirs, symlinks };
  });
  const others = [];
  let totalBytes = 0;
  let totalFiles = 0;
  let totalDirs = 0;
  let totalSymlinks = 0;
  let otherBytes = 0;
  let otherFiles = 0;
  for (const [name, stat] of byName.entries()) {
    totalBytes += stat.bytes;
    totalFiles += stat.files;
    totalDirs += stat.dirs;
    totalSymlinks += stat.symlinks;
    if (!known.has(name)) {
      otherBytes += stat.bytes;
      otherFiles += stat.files;
      others.push({ name, bytes: stat.bytes, files: stat.files, dirs: stat.dirs, symlinks: stat.symlinks });
    }
  }
  if (others.length) {
    categoriesOut.push({ key: 'other', label: '其他', exists: true, bytes: otherBytes, files: otherFiles, dirs: 0, symlinks: 0, items: others });
  }
  return {
    path: volumeDir,
    exists: volumeExists,
    totalBytes,
    totalFiles,
    totalDirs,
    totalSymlinks,
    categories: categoriesOut,
    entries: [...byName.values()]
  };
}

function diskStats(volumeDir) {
  const byName = new Map();
  let names = [];
  try { names = fs.readdirSync(volumeDir); } catch { /* missing volume */ }
  for (const name of names) {
    const st = walkStats(path.join(volumeDir, name));
    byName.set(name, { name, bytes: st.bytes, files: st.files, dirs: st.dirs, symlinks: st.symlinks, others: st.others });
  }
  return formatDiskStats(volumeDir, byName, exists(volumeDir));
}

/** Non-blocking disk statistics scan used by the maintenance manager cache. */
async function computeDiskStats(volumeDir) {
  const byName = new Map();
  let names = [];
  try { names = await fs.promises.readdir(volumeDir); } catch { /* missing volume */ }
  for (const name of names) {
    const st = await walkStatsAsync(path.join(volumeDir, name));
    byName.set(name, { name, bytes: st.bytes, files: st.files, dirs: st.dirs, symlinks: st.symlinks, others: st.others });
  }
  let volumeExists = false;
  try { volumeExists = (await fs.promises.lstat(volumeDir)).isDirectory(); } catch { volumeExists = false; }
  return formatDiskStats(volumeDir, byName, volumeExists);
}

function readFirstBytes(file, maxBytes = 1024) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

function classifyGlobalEntry(entryPath) {
  let st;
  try { st = fs.lstatSync(entryPath); } catch { return null; }
  const isLink = st.isSymbolicLink();
  if (!isLink && !st.isFile()) return null;
  let target = null;
  if (isLink) {
    try { target = fs.readlinkSync(entryPath); } catch { /* ignore */ }
  }
  const head = isLink ? readFirstBytes(entryPath, 1024) : readFirstBytes(entryPath, 1024);
  let owner = 'external';
  let managedByAgentsHub = false;
  if (head.includes('# managed by lwt-agents-hub')) {
    owner = 'agents-hub';
    managedByAgentsHub = true;
  } else if (head.includes('# managed by lwt-cloudcli-agents')) {
    owner = 'cloudcli-legacy';
  } else if (isLink) {
    owner = 'symlink';
  }
  return {
    path: entryPath,
    kind: isLink ? 'symlink' : 'file',
    target,
    owner,
    managedByAgentsHub
  };
}

function detectGlobalAgent(spec, options = {}) {
  const homeDir = options.homeDir || process.env.HOME || '/root';
  const env = options.env || process.env;
  const pathDirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
  const candidates = [];
  const seen = new Set();
  const add = (p) => {
    if (!p) return;
    const resolved = path.resolve(p);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    candidates.push(resolved);
  };
  add(path.join(homeDir, '.local', 'bin', spec.id));
  for (const dir of pathDirs) add(path.join(dir, spec.id));
  add(path.join('/usr/local/bin', spec.id));
  add(path.join('/usr/local/sbin', spec.id));

  const found = [];
  for (const candidate of candidates) {
    const classified = classifyGlobalEntry(candidate);
    if (classified) found.push(classified);
  }
  const primary = found.find((entry) => entry.managedByAgentsHub)
    || found.find((entry) => entry.owner !== 'cloudcli-legacy')
    || found[0]
    || null;
  return {
    found: found.length > 0,
    primary,
    candidates: found
  };
}

function detectInstallSources(options = {}) {
  const runtime = options.runtime || require('./runtime');
  const agents = options.agents || require('./agents');
  const homeDir = options.homeDir || process.env.HOME || '/root';
  const env = options.env || process.env;
  const pluginsRoot = options.pluginsRoot || path.resolve(__dirname, '..', '..');
  const root = typeof runtime.currentVersionRoot === 'function' ? runtime.currentVersionRoot() : null;
  const bundled = root ? agents.verify(root) : [];
  const privateDir = typeof agents.privateShimDir === 'function' ? agents.privateShimDir() : null;

  const agentItems = agents.AGENT_SPECS.map((spec) => {
    const b = bundled.find((item) => item.id === spec.id) || { state: 'absent', path: null, sizeBytes: 0 };
    const global = detectGlobalAgent(spec, { homeDir, env });
    let privateShim = null;
    if (privateDir) {
      const link = path.join(privateDir, spec.id);
      try {
        const st = fs.lstatSync(link);
        privateShim = {
          path: link,
          exists: true,
          kind: st.isSymbolicLink() ? 'symlink' : 'file',
          target: st.isSymbolicLink() ? fs.readlinkSync(link) : null
        };
      } catch { /* absent */ }
    }
    let activeSource = 'none';
    if (b.state === 'ok') activeSource = 'bundled';
    else if (global.found) activeSource = 'global';
    return {
      id: spec.id,
      label: spec.label,
      activeSource,
      bundled: {
        installed: b.state === 'ok',
        state: b.state,
        path: b.path,
        sizeBytes: b.sizeBytes || 0
      },
      privateShim,
      global
    };
  });

  const agentsHubInstalled = exists(path.join(pluginsRoot, 'agents-hub', 'plugin.json'));
  return {
    runtime: {
      cloudcliVersion: (() => {
        try { return runtime.currentVersionFromLink() || null; } catch { return null; }
      })(),
      nodeInstalled: (() => {
        try { return Boolean(runtime.nodeInstalled()); } catch { return false; }
      })(),
      node: (() => {
        try {
          const node = runtime.resolveNode();
          return { available: Boolean(node.bin), version: node.version, managed: Boolean(node.managed), bin: node.bin };
        } catch {
          return { available: false, version: null, managed: false, bin: null };
        }
      })(),
      versions: (() => {
        try { return runtime.listVersions() || []; } catch { return []; }
      })()
    },
    agents: agentItems,
    globalManagement: {
      owner: 'agents-hub',
      pluginId: 'agents-hub',
      installed: agentsHubInstalled,
      delegate: true,
      delegated: true,
      path: path.join(homeDir, '.local', 'bin'),
      note: '全局 claude / codex 入口由 agents-hub 单一管理（~/.local/bin）。CloudCLI 仅检测并展示来源，不写入、不修改、不删除全局入口；如需管理全局 Agent 请使用 agents-hub 插件。'
    }
  };
}

const SOURCE_MARKER_RE = /LWT_VOLUME_CLOUDCLI|volumes[\\/]cloudcli|["'`]cloudcli["'`]\s*(?:volume|卷)/i;
const SOURCE_SCAN_EXTS = new Set(['.js', '.cjs', '.mjs', '.go', '.sh', '.ts']);
const SOURCE_SCAN_SKIP = new Set(['node_modules', 'vendor', '.git', 'runtime', 'storage', 'run', 'ui', 'dist', 'bin', 'obj']);
const MAX_SCAN_FILE_BYTES = 256 * 1024;

function scanSourceReference(pluginDir, maxDepth = 4) {
  const hits = [];
  const visit = (dir, depth) => {
    if (depth > maxDepth || hits.length >= 3) return;
    let names;
    try { names = fs.readdirSync(dir); } catch { return; }
    for (const name of names) {
      if (hits.length >= 3) return;
      if (SOURCE_SCAN_SKIP.has(name) || name.startsWith('.')) continue;
      const full = path.join(dir, name);
      let st;
      try { st = fs.lstatSync(full); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        visit(full, depth + 1);
      } else if (st.isFile() && SOURCE_SCAN_EXTS.has(path.extname(name).toLowerCase()) && st.size <= MAX_SCAN_FILE_BYTES) {
        try {
          const text = fs.readFileSync(full, 'utf8');
          if (SOURCE_MARKER_RE.test(text)) hits.push(path.relative(pluginDir, full));
        } catch { /* unreadable */ }
      }
    }
  };
  visit(pluginDir, 0);
  return hits;
}

function detectSharedDependencies(options = {}) {
  const pluginsRoot = options.pluginsRoot || path.resolve(__dirname, '..', '..');
  const selfId = options.selfId || 'cloudcli';
  const scanSource = options.scanSource !== false;
  const dependents = [];
  let names = [];
  try { names = fs.readdirSync(pluginsRoot); } catch { /* missing plugins dir */ }
  for (const name of names) {
    if (name === selfId) continue;
    const pluginDir = path.join(pluginsRoot, name);
    let st;
    try { st = fs.lstatSync(pluginDir); } catch { continue; }
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    const manifestPath = path.join(pluginDir, 'plugin.json');
    if (!exists(manifestPath)) continue;
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch { continue; }
    const reasons = [];
    const refs = (manifest && manifest.storage && Array.isArray(manifest.storage.volumeRefs))
      ? manifest.storage.volumeRefs
      : (Array.isArray(manifest && manifest.volumeRefs) ? manifest.volumeRefs : []);
    if (refs.includes(selfId)) reasons.push('volumeRefs');
    let sourceHits = [];
    if (scanSource && !reasons.includes('volumeRefs')) {
      sourceHits = scanSourceReference(pluginDir);
      if (sourceHits.length) reasons.push('sourceReference');
    }
    if (!reasons.length) continue;
    dependents.push({
      id: manifest.id || name,
      name: manifest.name || manifest.id || name,
      version: manifest.version || null,
      path: pluginDir,
      manifestPath,
      reasons,
      sourceReferences: sourceHits,
      impact: '该插件声明或读取 CloudCLI 数据卷（配置/Skills/凭据兜底）。完全卸载会清空这些共享数据，可能导致其功能退化；仅卸载运行时/重置配置/重装运行时通常不影响。'
    });
  }
  dependents.sort((a, b) => a.id.localeCompare(b.id));
  return {
    volumeId: selfId,
    pluginsRoot,
    dependents,
    warnings: dependents.length
      ? dependents.map((d) => `${d.id} 依赖 CloudCLI 数据卷（${d.reasons.join(', ')}）`)
      : []
  };
}

function classifyExternalPaths(volumeDir, config) {
  const keys = ['workspacesRoot', 'claudeConfigDir', 'codexHome', 'opencodeConfigDir', 'claudeCliPathOverride'];
  const out = [];
  const volAbs = path.resolve(volumeDir);
  for (const key of keys) {
    const raw = config && typeof config[key] === 'string' ? config[key].trim() : '';
    if (!raw || !path.isAbsolute(raw)) continue;
    const abs = path.resolve(raw);
    if (!lexicalInside(volAbs, abs)) {
      out.push({
        key,
        path: abs,
        protected: true,
        note: '位于 CloudCLI 数据卷之外，所有维护/卸载操作都不会删除该路径'
      });
    }
  }
  return out;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function readJsonSafe(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function removeRuntimeArtifacts(volumeDir) {
  const runtimeDir = path.join(volumeDir, 'runtime');
  const removed = [];
  const preserved = [];
  let st;
  try { st = fs.lstatSync(runtimeDir); } catch { return { removed, preserved }; }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    safeRemoveInside(volumeDir, runtimeDir);
    removed.push('runtime');
    return { removed, preserved };
  }
  for (const name of fs.readdirSync(runtimeDir)) {
    if (name === 'node') {
      preserved.push('runtime/node');
      continue;
    }
    safeRemoveInside(volumeDir, path.join(runtimeDir, name));
    removed.push(path.join('runtime', name));
  }
  return { removed, preserved };
}

async function removeRuntimeArtifactsAsync(volumeDir) {
  const runtimeDir = path.join(volumeDir, 'runtime');
  const removed = [];
  const preserved = [];
  let st;
  try { st = await fs.promises.lstat(runtimeDir); } catch { return { removed, preserved }; }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    await safeRemoveInsideAsync(volumeDir, runtimeDir);
    removed.push('runtime');
    return { removed, preserved };
  }
  for (const name of await fs.promises.readdir(runtimeDir)) {
    if (name === 'node') {
      preserved.push('runtime/node');
      continue;
    }
    await safeRemoveInsideAsync(volumeDir, path.join(runtimeDir, name));
    removed.push(path.join('runtime', name));
  }
  return { removed, preserved };
}

function createMaintenanceManager(options = {}) {
  const configStore = options.configStore || require('./config');
  const runtime = options.runtime || require('./runtime');
  const agents = options.agents || require('./agents');
  const supervisor = options.supervisor || { state: 'stopped', pid: null, stop: async () => ({ ok: true, alreadyStopped: true }) };
  const jobs = options.jobs || null;
  const volumeDir = path.resolve(options.volumeDir || configStore.VOLUME_DIR || process.env.CLOUDCLI_VOLUME_DIR || path.join(__dirname, '..', 'storage'));
  const backupRoot = path.resolve(options.backupRoot || defaultBackupRoot(volumeDir));
  const pluginsRoot = options.pluginsRoot || path.resolve(__dirname, '..', '..');
  const homeDir = options.homeDir || process.env.HOME || '/root';
  const env = options.env || process.env;
  const startInstallJob = options.startInstallJob || null;
  const invalidate = typeof options.invalidate === 'function' ? options.invalidate : () => {};
  const installer = options.installer || require('./installer');
  const writeGate = options.writeGate || null;
  const backupRunner = typeof options.backupRunner === 'function' ? options.backupRunner : backupVolume;
  const diskScanner = typeof options.diskStatsScanner === 'function' ? options.diskStatsScanner : computeDiskStats;
  const diskStatsTtlMs = Number.isFinite(options.diskStatsTtlMs) ? options.diskStatsTtlMs : 30000;
  const discoveryTtlMs = Number.isFinite(options.discoveryTtlMs) ? options.discoveryTtlMs : 60000;
  const jobsFile = path.join(backupRoot, '.maintenance-jobs.json');

  let active = null;
  let background = null;
  let activeJob = null;
  let lastOperation = null;
  const jobMap = new Map();
  const jobOrder = [];
  let diskCache = { at: 0, value: null, refreshing: null, error: null, generation: 0 };
  let sharedCache = { at: 0, value: null };
  let installSourcesCache = { at: 0, value: null };

  function loadPersistedJobs() {
    try {
      const raw = JSON.parse(fs.readFileSync(jobsFile, 'utf8'));
      const items = Array.isArray(raw && raw.jobs) ? raw.jobs : [];
      for (const item of items.slice(-50)) {
        if (!item || typeof item.id !== 'string') continue;
        const state = item.state === 'running' || item.state === 'queued' ? 'interrupted' : item.state;
        const job = { ...item, state, phase: state, error: state === 'interrupted' ? (item.error || 'bridge restarted during the job') : item.error };
        jobMap.set(job.id, job);
        jobOrder.push(job.id);
      }
      const latest = jobOrder.length ? jobMap.get(jobOrder[jobOrder.length - 1]) : null;
      if (latest) {
        lastOperation = {
          operation: latest.operation, state: latest.state, jobId: latest.id,
          startedAt: latest.startedAt, finishedAt: latest.finishedAt || null,
          backupId: latest.backupId || null, installJobId: latest.installJobId || null,
          errorCode: latest.errorCode || null, error: latest.error || null
        };
      }
    } catch { /* first run or unavailable backup root */ }
  }

  function persistJobs() {
    try {
      ensureServiceDir(backupRoot, 0o700);
      const tmp = `${jobsFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, jobs: jobOrder.slice(-50).map((id) => jobMap.get(id)).filter(Boolean) }, null, 2), { encoding: 'utf8', mode: 0o600 });
      try { fs.chmodSync(tmp, 0o600); } catch { /* best effort */ }
      fs.renameSync(tmp, jobsFile);
    } catch { /* persistence must not break maintenance */ }
  }

  loadPersistedJobs();

  function sanitizeError(err) {
    const code = (err && err.code) ? String(err.code) : 'MAINTENANCE_FAILED';
    const message = (err && err.message ? String(err.message) : String(err || 'maintenance operation failed'))
      .replace(/\s+/g, ' ').trim().slice(0, 500).replace(/sk-[A-Za-z0-9._-]{6,}/g, '[REDACTED]');
    return { code, message };
  }

  function backupSummary(b) {
    if (!b || typeof b !== 'object') return null;
    return {
      id: b.id || null, path: b.path || null, dataPath: b.dataPath || null, manifestPath: b.manifestPath || null,
      operation: b.operation || null, createdAt: b.createdAt || null, totalBytes: b.totalBytes || 0,
      fileCount: b.fileCount || 0, dirCount: b.dirCount || 0, symlinkCount: b.symlinkCount || 0,
      containsSecrets: b.containsSecrets !== false,
      restoreSteps: Array.isArray(b.restoreSteps) ? b.restoreSteps : []
    };
  }

  function safeResult(operation, result) {
    const src = result && typeof result === 'object' ? result : {};
    const out = { ok: src.ok !== false, operation: src.operation || operation };
    for (const key of ['message', 'stopped', 'wasRunning', 'configPath', 'resetToDefaults', 'secretsPreserved',
      'configKeys', 'requiresRestart', 'volumeDir', 'volumePreserved', 'bridgePreserved',
      'pluginCodePreserved', 'sharedDependencies', 'nextSteps', 'status', 'installJobId']) {
      if (src[key] !== undefined) out[key] = src[key];
    }
    if (src.backup) out.backup = backupSummary(src.backup);
    if (Array.isArray(src.removed)) out.removed = src.removed.slice(0, 200).map(String);
    if (Array.isArray(src.preserved)) out.preserved = src.preserved.slice(0, 200).map(String);
    if (Array.isArray(src.externalPathsPreserved)) out.externalPathsPreserved = src.externalPathsPreserved;
    if (src.installJobId) out.installJobId = String(src.installJobId);
    return out;
  }

  function createJob(operation, requestId) {
    const id = `maint-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
    const now = nowIso();
    const job = {
      id, kind: 'maintenance', operation, requestId: requestId || null,
      state: 'queued', phase: 'queued', percent: 0, message: 'accepted',
      startedAt: now, acceptedAt: now, updatedAt: now, finishedAt: null,
      error: null, errorCode: null, backupId: null, installJobId: null, result: null, log: []
    };
    jobMap.set(id, job);
    jobOrder.push(id);
    while (jobOrder.length > 50) jobMap.delete(jobOrder.shift());
    persistJobs();
    return job;
  }

  function updateJob(id, patch) {
    const job = jobMap.get(id);
    if (!job) return null;
    Object.assign(job, patch, { updatedAt: nowIso() });
    persistJobs();
    return job;
  }

  function getJob(id) {
    const job = jobMap.get(id);
    return job ? JSON.parse(JSON.stringify(job)) : null;
  }

  function listJobs(limit = 20) {
    const n = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 50) : 20;
    const out = [];
    for (let i = jobOrder.length - 1; i >= 0 && out.length < n; i -= 1) {
      const job = jobMap.get(jobOrder[i]);
      if (job) out.push(JSON.parse(JSON.stringify(job)));
    }
    return out;
  }

  function invalidateCaches() {
    diskCache.generation += 1;
    diskCache.at = 0;
    sharedCache = { at: 0, value: null };
    installSourcesCache = { at: 0, value: null };
  }

  function startDiskRefresh() {
    if (diskCache.refreshing) return diskCache.refreshing;
    const gen = diskCache.generation;
    const p = Promise.resolve().then(() => diskScanner(volumeDir)).then((value) => {
      if (gen === diskCache.generation) {
        diskCache.value = value;
        diskCache.at = Date.now();
        diskCache.error = null;
      }
    }).catch((err) => {
      if (gen === diskCache.generation) diskCache.error = sanitizeError(err).message;
    }).finally(() => { if (diskCache.refreshing === p) diskCache.refreshing = null; });
    diskCache.refreshing = p;
    return p;
  }

  function diskView(stale, computing) {
    if (!diskCache.value) {
      return {
        path: volumeDir, exists: exists(volumeDir), computing: true, stale: true,
        totalBytes: null, totalFiles: null, totalDirs: null, totalSymlinks: null,
        categories: [], entries: [], computedAt: null, error: diskCache.error || null
      };
    }
    return {
      ...diskCache.value,
      stale: Boolean(stale),
      computing: Boolean(computing),
      computedAt: diskCache.at ? new Date(diskCache.at).toISOString() : null,
      error: diskCache.error || null
    };
  }

  async function getDiskStatsForDescribe(refresh) {
    if (refresh) { diskCache.generation += 1; diskCache.at = 0; }
    const fresh = diskCache.value && diskCache.at > 0 && (Date.now() - diskCache.at) < diskStatsTtlMs;
    if (fresh && !refresh) return diskView(false, false);
    if (refresh || !diskCache.value || diskCache.at === 0) {
      await startDiskRefresh();
      return diskView(false, false);
    }
    startDiskRefresh();
    return diskView(true, Boolean(diskCache.refreshing));
  }

  function currentSharedDependencies(fresh = false) {
    const now = Date.now();
    if (!fresh && sharedCache.value && (now - sharedCache.at) < discoveryTtlMs) return sharedCache.value;
    const value = detectSharedDependencies({ pluginsRoot, selfId: 'cloudcli' });
    sharedCache = { at: now, value };
    return value;
  }

  function currentInstallSources() {
    const now = Date.now();
    if (installSourcesCache.value && (now - installSourcesCache.at) < discoveryTtlMs) return installSourcesCache.value;
    let value;
    try { value = detectInstallSources({ runtime, agents, homeDir, env, pluginsRoot }); }
    catch (err) { value = { error: String(err && err.message) }; }
    installSourcesCache = { at: now, value };
    return value;
  }

  /** A bridge write operation is in progress (maintenance requests hold the gate too). */
  function currentBridgeWrite() {
    if (!writeGate || typeof writeGate.current !== 'function') return null;
    const entry = writeGate.current();
    return entry && entry.kind !== 'maintenance' ? entry : null;
  }

  function assertNoBridgeWrite() {
    const external = currentBridgeWrite();
    if (external) {
      throw new MaintenanceError(
        `another write operation is already running: ${external.operation}`,
        409,
        'MAINTENANCE_BUSY',
        { operation: external.operation, kind: external.kind, startedAt: external.startedAt, source: 'bridge-write' }
      );
    }
  }

  function lockDir() {
    return path.join(backupRoot, LOCK_NAME);
  }

  function acquireLock(operation) {
    if (active || background || activeJob) {
      const jobId = activeJob ? activeJob.id : null;
      const op = (active && active.operation) || (activeJob && activeJob.operation) || 'maintenance';
      throw new MaintenanceError(`another maintenance operation is already running: ${op}`, 409, 'MAINTENANCE_BUSY',
        { operation: op, ...(active && active.startedAt ? { startedAt: active.startedAt } : {}), ...(jobId ? { jobId } : {}) });
    }
    assertNoBridgeWrite();
    assertBackupRootOutsideVolume(volumeDir, backupRoot);
    try {
      ensureServiceDir(backupRoot, 0o700);
    } catch (err) {
      throw new MaintenanceError(`cannot prepare maintenance lock directory: ${err.message}`, 500, 'LOCK_FAILED');
    }
    const dir = path.resolve(lockDir());
    const tryCreate = () => fs.mkdirSync(dir, { mode: 0o700 });
    try {
      tryCreate();
    } catch (err) {
      if (err.code !== 'EEXIST') {
        throw new MaintenanceError(`cannot create maintenance lock: ${err.message}`, 500, 'LOCK_FAILED');
      }
      const owner = readJsonSafe(path.join(dir, 'owner.json'), null);
      const started = owner && owner.startedAt ? Date.parse(owner.startedAt) : 0;
      let missingOwnerStale = false;
      if (!owner) {
        try {
          const st = fs.lstatSync(dir);
          missingOwnerStale = Date.now() - st.mtimeMs > 5000;
        } catch { missingOwnerStale = true; }
      }
      const samePidBusy = Boolean(owner) && owner.pid === process.pid && ACTIVE_LOCKS.has(dir);
      const stale = !owner
        ? missingOwnerStale
        : (!samePidBusy && (
          (owner.pid === process.pid && !ACTIVE_LOCKS.has(dir))
          || !pidAlive(owner.pid)
          || (Number.isFinite(started) && Date.now() - started > 6 * 60 * 60 * 1000)
        ));
      if (!stale) {
        throw new MaintenanceError('another maintenance operation is already running', 409, 'MAINTENANCE_BUSY', owner);
      }
      try { safeRemoveInside(backupRoot, dir); } catch { /* retry below */ }
      try { tryCreate(); } catch (retryErr) {
        throw new MaintenanceError('another maintenance operation is already running', 409, 'MAINTENANCE_BUSY', owner);
      }
    }
    const token = crypto.randomBytes(8).toString('hex');
    const startedAt = nowIso();
    try {
      fs.writeFileSync(path.join(dir, 'owner.json'), JSON.stringify({ operation, pid: process.pid, startedAt, token }, null, 2), { encoding: 'utf8', mode: 0o600 });
    } catch (err) {
      try { safeRemoveInside(backupRoot, dir); } catch { /* ignore */ }
      throw new MaintenanceError(`cannot write maintenance lock: ${err.message}`, 500, 'LOCK_FAILED');
    }
    ACTIVE_LOCKS.add(dir);
    active = { operation, startedAt, pid: process.pid, token };
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (active && active.token === token) active = null;
      ACTIVE_LOCKS.delete(dir);
      try { safeRemoveInside(backupRoot, dir); } catch { /* best effort */ }
    };
  }

  function assertNoInstallJob() {
    if (jobs && jobs.active) {
      throw new MaintenanceError('an install job is already running', 409, 'INSTALL_IN_PROGRESS', { jobId: jobs.active });
    }
  }

  async function stopSupervisor() {
    const wasRunning = Boolean(supervisor && (supervisor.state === 'running' || supervisor.pid));
    if (supervisor && typeof supervisor.stop === 'function') {
      const result = await supervisor.stop();
      if (result && result.ok === false) {
        throw new MaintenanceError(`failed to stop CloudCLI: ${result.error || 'unknown error'}`, 500, 'STOP_FAILED');
      }
    }
    return { wasRunning };
  }

  function notifyChanged() {
    try { invalidate(); } catch { /* cache invalidation must not hide success */ }
    try { invalidateCaches(); } catch { /* best effort */ }
  }

  function loadConfigSafe() {
    try { return configStore.loadConfig(); } catch { return { ...(configStore.DEFAULT_CONFIG || {}) }; }
  }

  function assertConfirmation(spec, body) {
    const payload = body && typeof body === 'object' ? body : {};
    const raw = payload.confirm !== undefined ? payload.confirm
      : (payload.confirmation !== undefined ? payload.confirmation : payload.confirmText);
    const provided = typeof raw === 'string' ? raw.trim() : '';
    if (provided !== spec.confirmPhrase) {
      throw new MaintenanceError(
        `强确认失败：请提交精确确认短语 confirm="${spec.confirmPhrase}"`,
        400,
        'CONFIRMATION_REQUIRED',
        { operation: spec.id, confirmPhrase: spec.confirmPhrase }
      );
    }
  }

  function specFor(idOrKey) {
    const spec = OPERATION_SPECS.find((item) => item.id === idOrKey || item.key === idOrKey);
    if (!spec) throw new MaintenanceError(`unknown maintenance operation: ${idOrKey}`, 404, 'UNKNOWN_OPERATION');
    return spec;
  }

  function publicOperation(spec) {
    const { key, ...rest } = spec;
    return { ...rest, available: true };
  }

  function activeJobId() {
    return activeJob ? activeJob.id : ((active && active.jobId) || null);
  }

  async function describe(descOptions = {}) {
    const config = loadConfigSafe();
    const shared = currentSharedDependencies();
    const installSources = currentInstallSources();
    const backups = listBackups(backupRoot);
    const disk = await getDiskStatsForDescribe(Boolean(descOptions && descOptions.refresh));
    const gateEntry = writeGate && typeof writeGate.current === 'function' ? writeGate.current() : null;
    const externalWrite = gateEntry && gateEntry.kind !== 'maintenance'
      ? { operation: gateEntry.operation, kind: gateEntry.kind, startedAt: gateEntry.startedAt, source: 'bridge-write' }
      : null;
    const jobId = activeJobId();
    const busy = active
      ? { operation: active.operation, startedAt: active.startedAt, ...(jobId ? { jobId } : {}) }
      : (externalWrite || (gateEntry ? { operation: gateEntry.operation, kind: gateEntry.kind, startedAt: gateEntry.startedAt, source: 'maintenance-request' } : null));
    const reinstallInBackground = Boolean(activeJob && activeJob.operation === 'reinstall-runtime');
    return {
      ok: true,
      apiVersion: API_VERSION,
      busy,
      activeJobId: jobId,
      activeJob: jobId ? getJob(jobId) : null,
      bridgeWriteBusy: Boolean(externalWrite),
      reinstallInBackground,
      allowed: !busy && !reinstallInBackground,
      volume: { dir: volumeDir, exists: exists(volumeDir) },
      backupRoot,
      disk,
      installSources,
      sharedDependencies: shared,
      externalPaths: classifyExternalPaths(volumeDir, config),
      backups: { root: backupRoot, count: backups.length, latest: backups[0] || null, items: backups.slice(0, 20) },
      operations: OPERATION_SPECS.map(publicOperation),
      restore: {
        instructions: restoreSteps(volumeDir),
        backupLocation: backupRoot,
        note: '每次破坏性操作前会自动创建并校验完整备份；备份保存在数据卷之外，完全卸载不会删除备份。'
      },
      lastOperation
    };
  }

  function acceptedResponse(job) {
    return {
      ok: true,
      accepted: true,
      operation: job.operation,
      jobId: job.id,
      state: job.state,
      phase: job.phase,
      acceptedAt: job.acceptedAt,
      ...(job.installJobId ? { installJobId: job.installJobId } : {}),
      message: job.state === 'queued' ? '已受理维护任务，后台执行中；请轮询任务状态获取结果。' : (job.message || 'accepted')
    };
  }

  function startJob(operation, body, context, afterLockCheck, execute) {
    const payload = body && typeof body === 'object' ? body : {};
    const requestId = typeof payload.requestId === 'string' && payload.requestId.trim()
      ? payload.requestId.trim().slice(0, 200)
      : (typeof payload.idempotencyKey === 'string' && payload.idempotencyKey.trim() ? payload.idempotencyKey.trim().slice(0, 200) : null);
    if (requestId) {
      for (let i = jobOrder.length - 1; i >= 0; i -= 1) {
        const j = jobMap.get(jobOrder[i]);
        if (j && j.operation === operation && j.requestId === requestId) return acceptedResponse(j);
      }
    }
    const releaseLock = acquireLock(operation);
    let job;
    try {
      if (typeof afterLockCheck === 'function') afterLockCheck();
      job = createJob(operation, requestId);
      if (active) active.jobId = job.id;
    } catch (err) { releaseLock(); throw err; }
    let releaseGate = null;
    if (context && typeof context.adoptWriteGate === 'function') {
      try { releaseGate = context.adoptWriteGate(); } catch { releaseGate = null; }
    }
    invalidateCaches();
    lastOperation = { operation, state: 'queued', jobId: job.id, startedAt: job.startedAt, finishedAt: null, backupId: null, installJobId: null, errorCode: null, error: null };
    persistJobs();
    const jobId = job.id;
    const record = jobMap.get(jobId);
    let jobPromise;
    jobPromise = new Promise((r) => setImmediate(r)).then(async () => {
      updateJob(jobId, { state: 'running', phase: 'starting', percent: 5, message: 'running' });
      const result = await execute({ id: jobId, update: (patch) => updateJob(jobId, patch) });
      const safe = safeResult(operation, result);
      const finishedAt = nowIso();
      const backupId = (safe.backup && safe.backup.id) || record.backupId || null;
      updateJob(jobId, {
        state: 'succeeded', phase: 'succeeded', percent: 100,
        message: (typeof safe.message === 'string' && safe.message) || 'completed',
        finishedAt, backupId, installJobId: safe.installJobId || record.installJobId || null,
        result: safe, error: null, errorCode: null
      });
      lastOperation = { operation, state: 'succeeded', jobId, startedAt: record.startedAt, finishedAt, backupId, installJobId: record.installJobId || safe.installJobId || null, errorCode: null, error: null, result: safe, message: safe.message || null };
      persistJobs();
      notifyChanged();
    }).catch((err) => {
      const info = sanitizeError(err);
      const finishedAt = nowIso();
      const backupId = (err && err.details && err.details.backupId) || record.backupId || null;
      updateJob(jobId, { state: 'failed', phase: 'failed', finishedAt, error: info.message, errorCode: info.code, backupId, message: info.message });
      lastOperation = { operation, state: 'failed', jobId, startedAt: record.startedAt, finishedAt, backupId, installJobId: record.installJobId || null, errorCode: info.code, error: info.message };
      persistJobs();
      try { notifyChanged(); } catch { /* best effort */ }
    }).finally(() => {
      if (activeJob && activeJob.id === jobId) activeJob = null;
      if (background === jobPromise) background = null;
      try { releaseLock(); } catch { /* best effort */ }
      try { if (releaseGate) releaseGate(); } catch { /* best effort */ }
    }).catch(() => {});
    activeJob = { id: jobId, operation, promise: jobPromise, startedAt: job.startedAt };
    background = jobPromise;
    return acceptedResponse(job);
  }

  async function backupForJob(jobCtx, operation) {
    updateJob(jobCtx.id, { phase: 'backing-up', percent: 25, message: 'backing up data volume' });
    let lastAt = 0; let lastPhase = 'backing-up';
    const onProgress = (p) => {
      const phase = (p && p.phase) || 'backing-up';
      const now = Date.now();
      if (phase === lastPhase && now - lastAt < 250) return;
      lastPhase = phase; lastAt = now;
      updateJob(jobCtx.id, {
        phase, percent: phase === 'verifying-backup' ? 75 : 35,
        message: phase === 'verifying-backup' ? 'verifying backup' : 'backing up data volume',
        progress: { bytesDone: (p && p.bytesDone) || 0, filesDone: (p && p.filesDone) || 0, dirsDone: (p && p.dirsDone) || 0, symlinksDone: (p && p.symlinksDone) || 0 }
      });
    };
    const backup = await backupRunner({ volumeDir, backupRoot, operation, onProgress });
    if (backup && backup.id) updateJob(jobCtx.id, { backupId: backup.id });
    updateJob(jobCtx.id, { phase: 'verifying-backup', percent: 75, message: 'verifying backup' });
    return backup;
  }

  async function backupNow(body = {}, context = null) {
    const payload = body && typeof body === 'object' ? body : {};
    const label = typeof payload.note === 'string' && payload.note.trim() ? `manual:${payload.note.trim().slice(0, 80)}` : 'manual';
    return startJob('backup', payload, context, null, async (jobCtx) => {
      const backup = await backupForJob(jobCtx, label);
      return { ok: true, operation: 'backup', backup, message: '安全备份已创建。' };
    });
  }

  async function uninstallRuntime(body = {}, context = null) {
    const spec = specFor('uninstall-runtime');
    assertConfirmation(spec, body);
    return startJob('uninstall-runtime', body, context, () => { assertNoInstallJob(); }, async (jobCtx) => {
      updateJob(jobCtx.id, { phase: 'stopping', percent: 5, message: 'stopping CloudCLI' });
      const stop = await stopSupervisor();
      const backup = await backupForJob(jobCtx, 'uninstall-runtime');
      updateJob(jobCtx.id, { phase: 'mutating', percent: 85, message: 'removing runtime' });
      const removed = await removeRuntimeArtifactsAsync(volumeDir);
      try { runtime.invalidateCache?.(); } catch { /* best effort */ }
      return {
        ok: true, operation: 'uninstall-runtime', stopped: true, wasRunning: stop.wasRunning,
        backup, removed: removed.removed,
        preserved: ['config.json', 'secrets.json', 'home/', 'workspaces/', ...removed.preserved],
        message: 'CloudCLI 运行时已卸载；账号、密钥、Skills/扩展、历史记录、工作区与托管 Node 均已保留。'
      };
    });
  }

  async function resetConfig(body = {}, context = null) {
    const spec = specFor('reset-config');
    assertConfirmation(spec, body);
    return startJob('reset-config', body, context, () => { assertNoInstallJob(); }, async (jobCtx) => {
      updateJob(jobCtx.id, { phase: 'stopping', percent: 5, message: 'stopping CloudCLI' });
      const stop = await stopSupervisor();
      const backup = await backupForJob(jobCtx, 'reset-config');
      updateJob(jobCtx.id, { phase: 'resetting-config', percent: 85, message: 'resetting config' });
      const configPath = path.resolve(configStore.CONFIG_PATH || path.join(volumeDir, 'config.json'));
      assertPathWithinRoot(volumeDir, configPath);
      const secretsPath = path.resolve(configStore.SECRETS_PATH || path.join(volumeDir, 'secrets.json'));
      assertPathWithinRoot(volumeDir, secretsPath);
      const secretsBefore = snapshotEntryNoFollow(secretsPath);
      // Remove only config.json (unlinking a symlink without following it), then write defaults.
      safeRemoveInside(volumeDir, configPath);
      let savedConfig;
      try {
        // createConfigStore.saveConfig() merges onto loadConfig(); because config.json
        // was just removed, loadConfig() returns the declared defaults.
        savedConfig = configStore.saveConfig({});
      } catch (err) {
        throw new MaintenanceError(`failed to write default config after backup: ${err.message}`, 500, 'CONFIG_RESET_FAILED', { backupId: backup.id });
      }
      const secretsAfter = snapshotEntryNoFollow(secretsPath);
      const secretsPreserved = JSON.stringify(secretsBefore) === JSON.stringify(secretsAfter);
      if (!secretsPreserved) {
        throw new MaintenanceError('secrets.json changed unexpectedly during config reset', 500, 'SECRETS_CHANGED', { backupId: backup.id });
      }
      const savedStat = fs.lstatSync(configPath);
      if (savedStat.isSymbolicLink() || !savedStat.isFile()) {
        throw new MaintenanceError('config.json was not recreated as a regular file', 500, 'CONFIG_RESET_FAILED', { backupId: backup.id });
      }
      notifyChanged();
      let publicConfig = null;
      try {
        if (typeof configStore.publicView === 'function' && secretsBefore.exists) {
          publicConfig = { ...configStore.publicView(savedConfig, configStore.loadSecrets()) };
        }
      } catch { /* optional redacted view */ }
      return {
        ok: true,
        operation: 'reset-config',
        stopped: true,
        wasRunning: stop.wasRunning,
        backup,
        configPath,
        resetToDefaults: true,
        secretsPreserved,
        preserved: ['secrets.json', 'home/', 'workspaces/', 'runtime/'],
        configKeys: Object.keys(savedConfig || {}),
        config: publicConfig,
        requiresRestart: true,
        message: '插件配置已重置为默认值；账号密钥、Skills/扩展、历史记录与工作区均已保留。CloudCLI 进程保持停止，请按需重新启动。'
      };
    });
  }

  async function reinstallRuntime(body = {}, context = null) {
    const spec = specFor('reinstall-runtime');
    assertConfirmation(spec, body);
    return startJob('reinstall-runtime', body, context, () => {
      assertNoInstallJob();
      const node = typeof runtime.resolveNode === 'function' ? runtime.resolveNode() : null;
      if (!node || !node.bin) {
        throw new MaintenanceError('no Node.js runtime available; cannot reinstall CloudCLI runtime', 409, 'NO_NODE_RUNTIME');
      }
    }, async (jobCtx) => {
      updateJob(jobCtx.id, { phase: 'stopping', percent: 5, message: 'stopping CloudCLI' });
      const stop = await stopSupervisor();
      const backup = await backupForJob(jobCtx, 'reinstall-runtime');
      updateJob(jobCtx.id, { phase: 'installing', percent: 80, message: 'installing runtime' });
      let started;
      if (typeof startInstallJob === 'function') {
        started = await startInstallJob();
      } else if (jobs) {
        if (jobs.active) throw new MaintenanceError('an install job is already running', 409, 'INSTALL_IN_PROGRESS', { jobId: jobs.active });
        const job = jobs.create('install');
        jobs.active = job.id;
        const promise = Promise.resolve(installer.installCloudcli(jobs, job.id))
          .then(() => {
            try { runtime.invalidateCache?.(); } catch { /* best effort */ }
            notifyChanged();
          })
          .catch((err) => {
            jobs.update(job.id, { state: 'failed', step: 'failed', error: String(err && err.message), finishedAt: nowIso() });
            jobs.log(job.id, `[error] ${err && err.message}`);
          })
          .finally(() => { jobs.active = null; });
        started = { jobId: job.id, promise };
      } else {
        throw new MaintenanceError('installer pipeline is unavailable', 503, 'INSTALLER_UNAVAILABLE');
      }
      if (!started || started.error || !started.jobId) {
        throw new MaintenanceError(
          (started && started.error) || 'failed to start install job',
          (started && started.status) || 409,
          (started && started.code) || 'INSTALL_START_FAILED',
          { backupId: backup.id }
        );
      }
      updateJob(jobCtx.id, { installJobId: started.jobId, phase: 'installing', percent: 85, message: 'installing runtime' });
      await Promise.resolve(started.promise || Promise.resolve(started));
      if (jobs && typeof jobs.get === 'function') {
        const installJob = jobs.get(started.jobId);
        if (installJob && installJob.state === 'failed') {
          throw new MaintenanceError(installJob.error || 'runtime install failed', 500, 'INSTALL_FAILED', { backupId: backup.id });
        }
      }
      notifyChanged();
      return {
        ok: true,
        operation: 'reinstall-runtime',
        stopped: true,
        wasRunning: stop.wasRunning,
        backup,
        installJobId: started.jobId,
        status: 'installed',
        message: 'CloudCLI 运行时已重新安装并激活；账号、密钥、Skills/扩展、历史记录与工作区均已保留。'
      };
    });
  }

  async function fullUninstall(body = {}, context = null) {
    const spec = specFor('full-uninstall');
    assertConfirmation(spec, body);
    const shared = detectSharedDependencies({ pluginsRoot, selfId: 'cloudcli' });
    if (shared.dependents.length && body.acknowledgeDependents !== true && body.acknowledgeSharedImpact !== true) {
      throw new MaintenanceError(
        '共享依赖确认缺失：存在依赖 CloudCLI 数据卷的插件，请提交 acknowledgeDependents=true',
        409,
        'DEPENDENTS_NOT_ACKNOWLEDGED',
        { dependents: shared.dependents.map((d) => ({ id: d.id, name: d.name, reasons: d.reasons })) }
      );
    }
    return startJob('full-uninstall', body, context, () => {
      assertNoInstallJob();
      // Refuse before any mutation if a mount point (bind mount/shared volume)
      // is nested inside the CloudCLI data volume.
      const nestedMounts = mountPointsInside(volumeDir, volumeDir);
      if (nestedMounts.length) {
        throw new MaintenanceError(
          'unsafe operation: a mount point is nested inside the CloudCLI data volume; refusing full uninstall',
          409,
          'MOUNT_POINT_PROTECTED',
          { mounts: nestedMounts }
        );
      }
    }, async (jobCtx) => {
      const configBefore = loadConfigSafe();
      updateJob(jobCtx.id, { phase: 'stopping', percent: 5, message: 'stopping CloudCLI' });
      const stop = await stopSupervisor();
      const backup = await backupForJob(jobCtx, 'full-uninstall');
      updateJob(jobCtx.id, { phase: 'mutating', percent: 85, message: 'removing volume data' });
      const removed = [];
      let entries = [];
      try { entries = await fs.promises.readdir(volumeDir); } catch { entries = []; }
      for (const name of entries) {
        await safeRemoveInsideAsync(volumeDir, path.join(volumeDir, name));
        removed.push(name);
      }
      notifyChanged();
      try { runtime.invalidateCache?.(); } catch { /* best effort */ }
      const config = configBefore;
      return {
        ok: true,
        operation: 'full-uninstall',
        stopped: true,
        wasRunning: stop.wasRunning,
        backup,
        removed,
        volumeDir,
        volumePreserved: true,
        bridgePreserved: true,
        pluginCodePreserved: true,
        sharedDependencies: shared.dependents.map((d) => ({ id: d.id, name: d.name, reasons: d.reasons })),
        externalPathsPreserved: classifyExternalPaths(volumeDir, config),
        nextSteps: [
          'CloudCLI 数据卷内的全部应用数据已清空；LWT 桥接进程保留用于后续管理或重新安装。',
          '请前往 LWT 插件中心卸载 CloudCLI 外壳插件（删除插件代码目录），以完成彻底卸载。',
          '备份位于数据卷之外，请按恢复说明保留或归档；备份可能包含凭据，请勿上传到公共位置。'
        ],
        message: '已清空 CloudCLI 数据卷内的全部应用数据并保留 LWT 桥接；请再到插件中心卸载 CloudCLI 外壳插件。'
      };
    });
  }

  async function runOperation(idOrKey, body = {}, context = null) {
    const spec = specFor(idOrKey);
    switch (spec.id) {
      case 'uninstall-runtime': return uninstallRuntime(body, context);
      case 'reinstall-runtime': return reinstallRuntime(body, context);
      case 'reset-config': return resetConfig(body, context);
      case 'full-uninstall': return fullUninstall(body, context);
      default: throw new MaintenanceError(`unknown maintenance operation: ${spec.id}`, 404, 'UNKNOWN_OPERATION');
    }
  }

  function isBusy() {
    return Boolean(active || background || activeJob);
  }

  async function waitForIdle() {
    for (;;) {
      if (activeJob && activeJob.promise) { await activeJob.promise.catch(() => {}); continue; }
      if (background) { await background.catch(() => {}); continue; }
      if (active || activeJob) { await new Promise((r) => setTimeout(r, 5)); continue; }
      return;
    }
  }

  return {
    API_VERSION,
    CONFIRMATION_PHRASES,
    OPERATIONS: OPERATION_SPECS,
    volumeDir,
    backupRoot,
    describe,
    backupNow,
    uninstallRuntime,
    reinstallRuntime,
    resetConfig,
    fullUninstall,
    runOperation,
    isBusy,
    activeJobId,
    getJob,
    listJobs,
    waitForIdle,
    listBackups: () => listBackups(backupRoot)
  };
}

module.exports = {
  API_VERSION,
  CONFIRMATION_PHRASES,
  OPERATION_SPECS,
  MaintenanceError,
  createMaintenanceManager,
  createWriteGate,
  diskStats,
  detectInstallSources,
  detectSharedDependencies,
  classifyExternalPaths,
  backupVolume,
  listBackups,
  safeRemoveInside,
  assertPathWithinRoot,
  copyTreeSafe,
  walkStats,
  removeRuntimeArtifacts,
  removeRuntimeArtifactsAsync,
  defaultBackupRoot,
  restoreSteps,
  mountPointsInside,
  readMountPoints
};
