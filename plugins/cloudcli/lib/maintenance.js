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
function backupVolume(options = {}) {
  const volumeDir = path.resolve(options.volumeDir);
  const backupRoot = path.resolve(options.backupRoot || defaultBackupRoot(volumeDir));
  const operation = options.operation || 'manual';
  assertBackupRootOutsideVolume(volumeDir, backupRoot);

  let volStat;
  try { volStat = fs.lstatSync(volumeDir); } catch {
    throw new MaintenanceError(`CloudCLI data volume not found: ${volumeDir}`, 404, 'VOLUME_NOT_FOUND');
  }
  if (volStat.isSymbolicLink() || !volStat.isDirectory()) {
    throw new MaintenanceError('CloudCLI data volume path is not a directory', 409, 'VOLUME_INVALID');
  }

  const createdAt = nowIso();
  let sessionDir = null;
  try {
    ensureServiceDir(backupRoot, 0o700);
    sessionDir = fs.mkdtempSync(path.join(backupRoot, `cloudcli-${safeTimestamp(createdAt)}-`));
    try { fs.chmodSync(sessionDir, 0o700); } catch { /* best effort */ }
    const dataDir = path.join(sessionDir, 'data');
    fs.mkdirSync(dataDir, { mode: 0o700 });
    try { fs.chmodSync(dataDir, 0o700); } catch { /* best effort */ }

    const copy = copyTreeSafe(volumeDir, dataDir);
    // Verify the copy is complete by walking the destination and comparing totals.
    const verify = walkStats(dataDir);
    if (verify.bytes !== copy.bytes || verify.files !== copy.files || verify.symlinks !== copy.symlinks || (verify.dirs - 1) !== copy.dirs) {
      throw new Error(`backup verification failed (source ${copy.files} files/${copy.bytes} bytes/${copy.dirs} dirs/${copy.symlinks} links, backup ${verify.files} files/${verify.bytes} bytes/${verify.dirs - 1} dirs/${verify.symlinks} links)`);
    }

    const entries = fs.readdirSync(volumeDir).map((name) => {
      const st = walkStats(path.join(volumeDir, name));
      return { name, bytes: st.bytes, files: st.files, dirs: st.dirs, symlinks: st.symlinks };
    });
    const id = path.basename(sessionDir);
    const manifest = {
      version: 1,
      id,
      operation,
      createdAt,
      sourceVolume: volumeDir,
      dataDir: path.join(sessionDir, 'data'),
      containsSecrets: true,
      totalBytes: copy.bytes,
      fileCount: copy.files,
      dirCount: copy.dirs,
      symlinkCount: copy.symlinks,
      skipped: copy.skipped,
      entries,
      restoreSteps: restoreSteps(volumeDir)
    };
    const manifestPath = path.join(sessionDir, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(manifestPath, 0o600); } catch { /* best effort */ }
    fs.writeFileSync(
      path.join(sessionDir, 'RESTORE.md'),
      `# CloudCLI 备份恢复说明\n\n- 备份 ID: ${id}\n- 操作: ${operation}\n- 创建时间: ${createdAt}\n- 数据卷: ${volumeDir}\n\n${restoreSteps(volumeDir).join('\n')}\n`,
      { encoding: 'utf8', mode: 0o600 }
    );

    return {
      ok: true,
      id,
      path: sessionDir,
      dataPath: dataDir,
      manifestPath,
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
    if (sessionDir) {
      try { safeRemoveInside(backupRoot, sessionDir); } catch { /* leave failed copy for inspection if cleanup fails */ }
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

function diskStats(volumeDir) {
  const categories = [
    { key: 'config', label: '插件配置', names: ['config.json'] },
    { key: 'secrets', label: '密钥凭据', names: ['secrets.json'] },
    { key: 'runtime', label: '运行时与 Agent CLI', names: ['runtime'] },
    { key: 'home', label: 'Home（账号/Skills/Agent 配置/历史）', names: ['home'] },
    { key: 'workspaces', label: '工作区', names: ['workspaces'] },
    { key: 'data', label: '插件数据与存储', names: ['data.db', 'kv.db', 'storage'] }
  ];
  const known = new Set(categories.flatMap((c) => c.names));
  const byName = new Map();
  let names = [];
  try { names = fs.readdirSync(volumeDir); } catch { /* missing volume */ }
  for (const name of names) {
    const st = walkStats(path.join(volumeDir, name));
    byName.set(name, { name, bytes: st.bytes, files: st.files, dirs: st.dirs, symlinks: st.symlinks, others: st.others });
  }
  const categoriesOut = categories.map((cat) => {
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
    exists: exists(volumeDir),
    totalBytes,
    totalFiles,
    totalDirs,
    totalSymlinks,
    categories: categoriesOut,
    entries: [...byName.values()]
  };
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

  let active = null;
  let background = null;
  let lastOperation = null;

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
    if (active || background) {
      throw new MaintenanceError(
        `another maintenance operation is already running: ${(active && active.operation) || 'reinstall-runtime'}`,
        409,
        'MAINTENANCE_BUSY',
        active ? { operation: active.operation, startedAt: active.startedAt } : null
      );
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
        // A creator may have just made the directory and not yet written owner.json.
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

  function describe() {
    const config = loadConfigSafe();
    const shared = detectSharedDependencies({ pluginsRoot, selfId: 'cloudcli' });
    let installSources = null;
    try {
      installSources = detectInstallSources({ runtime, agents, homeDir, env, pluginsRoot });
    } catch (err) {
      installSources = { error: String(err && err.message) };
    }
    const backups = listBackups(backupRoot);
    const gateEntry = writeGate && typeof writeGate.current === 'function' ? writeGate.current() : null;
    const externalWrite = gateEntry && gateEntry.kind !== 'maintenance'
      ? { operation: gateEntry.operation, kind: gateEntry.kind, startedAt: gateEntry.startedAt, source: 'bridge-write' }
      : null;
    const busy = active
      ? { operation: active.operation, startedAt: active.startedAt }
      : (externalWrite || (gateEntry ? { operation: gateEntry.operation, kind: gateEntry.kind, startedAt: gateEntry.startedAt, source: 'maintenance-request' } : null));
    return {
      ok: true,
      apiVersion: API_VERSION,
      busy,
      bridgeWriteBusy: Boolean(externalWrite),
      reinstallInBackground: Boolean(background),
      allowed: !busy && !background,
      volume: { dir: volumeDir, exists: exists(volumeDir) },
      backupRoot,
      disk: diskStats(volumeDir),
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

  async function backupNow(body = {}) {
    const release = acquireLock('backup');
    try {
      const backup = backupVolume({
        volumeDir,
        backupRoot,
        operation: typeof body.note === 'string' && body.note.trim() ? `manual:${body.note.trim().slice(0, 80)}` : 'manual'
      });
      return { ok: true, operation: 'backup', backup };
    } finally {
      release();
    }
  }

  async function uninstallRuntime(body = {}) {
    const spec = specFor('uninstall-runtime');
    assertConfirmation(spec, body);
    const release = acquireLock('uninstall-runtime');
    try {
      assertNoInstallJob();
      const stop = await stopSupervisor();
      const backup = backupVolume({ volumeDir, backupRoot, operation: 'uninstall-runtime' });
      const removed = removeRuntimeArtifacts(volumeDir);
      notifyChanged();
      try { runtime.invalidateCache?.(); } catch { /* best effort */ }
      if (typeof agents.cleanupLegacyShims === 'function') {
        // Only plugin-owned marker-bearing regular files in legacy shared dirs;
        // never touches agents-hub shims or symlinks. Skipped when dirs are absent.
      }
      const result = {
        ok: true,
        operation: 'uninstall-runtime',
        stopped: true,
        wasRunning: stop.wasRunning,
        backup,
        removed: removed.removed,
        preserved: ['config.json', 'secrets.json', 'home/', 'workspaces/', ...removed.preserved],
        message: 'CloudCLI 运行时已卸载；账号、密钥、Skills/扩展、历史记录、工作区与托管 Node 均已保留。'
      };
      lastOperation = { operation: 'uninstall-runtime', state: 'succeeded', finishedAt: nowIso(), backupId: backup.id };
      return result;
    } finally {
      release();
    }
  }

  async function resetConfig(body = {}) {
    const spec = specFor('reset-config');
    assertConfirmation(spec, body);
    const release = acquireLock('reset-config');
    try {
      assertNoInstallJob();
      const stop = await stopSupervisor();
      const backup = backupVolume({ volumeDir, backupRoot, operation: 'reset-config' });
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
      const result = {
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
      lastOperation = { operation: 'reset-config', state: 'succeeded', finishedAt: nowIso(), backupId: backup.id };
      return result;
    } finally {
      release();
    }
  }

  async function reinstallRuntime(body = {}) {
    const spec = specFor('reinstall-runtime');
    assertConfirmation(spec, body);
    const release = acquireLock('reinstall-runtime');
    let handedOff = false;
    try {
      assertNoInstallJob();
      const node = typeof runtime.resolveNode === 'function' ? runtime.resolveNode() : null;
      if (!node || !node.bin) {
        throw new MaintenanceError('no Node.js runtime available; cannot reinstall CloudCLI runtime', 409, 'NO_NODE_RUNTIME');
      }
      const stop = await stopSupervisor();
      const backup = backupVolume({ volumeDir, backupRoot, operation: 'reinstall-runtime' });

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
          (started && started.code) || 'INSTALL_START_FAILED'
        );
      }
      const jobPromise = Promise.resolve(started.promise || Promise.resolve(started));
      let tracked;
      tracked = jobPromise
        .then(() => {
          notifyChanged();
          lastOperation = { operation: 'reinstall-runtime', state: 'succeeded', jobId: started.jobId, finishedAt: nowIso(), backupId: backup.id };
        })
        .catch((err) => {
          lastOperation = { operation: 'reinstall-runtime', state: 'failed', jobId: started.jobId, error: String(err && err.message), finishedAt: nowIso(), backupId: backup.id };
        })
        .finally(() => {
          if (background === tracked) background = null;
          release();
        });
      background = tracked;
      handedOff = true;
      lastOperation = { operation: 'reinstall-runtime', state: 'accepted', jobId: started.jobId, startedAt: nowIso(), backupId: backup.id };
      return {
        ok: true,
        accepted: true,
        operation: 'reinstall-runtime',
        jobId: started.jobId,
        stopped: true,
        wasRunning: stop.wasRunning,
        backup,
        status: 'installing',
        message: '已停止 CloudCLI、完成安全备份，并复用现有安装管线启动运行时重新安装任务。账号、密钥、Skills/扩展、历史记录与工作区均已保留。'
      };
    } finally {
      if (!handedOff) release();
    }
  }

  async function fullUninstall(body = {}) {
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
    const release = acquireLock('full-uninstall');
    try {
      assertNoInstallJob();
      const configBefore = loadConfigSafe();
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
      const stop = await stopSupervisor();
      const backup = backupVolume({ volumeDir, backupRoot, operation: 'full-uninstall' });
      const removed = [];
      let entries = [];
      try { entries = fs.readdirSync(volumeDir); } catch { entries = []; }
      for (const name of entries) {
        safeRemoveInside(volumeDir, path.join(volumeDir, name));
        removed.push(name);
      }
      notifyChanged();
      try { runtime.invalidateCache?.(); } catch { /* best effort */ }
      const config = configBefore;
      const result = {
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
      lastOperation = { operation: 'full-uninstall', state: 'succeeded', finishedAt: nowIso(), backupId: backup.id };
      return result;
    } finally {
      release();
    }
  }

  async function runOperation(idOrKey, body = {}) {
    const spec = specFor(idOrKey);
    switch (spec.id) {
      case 'uninstall-runtime': return uninstallRuntime(body);
      case 'reinstall-runtime': return reinstallRuntime(body);
      case 'reset-config': return resetConfig(body);
      case 'full-uninstall': return fullUninstall(body);
      default: throw new MaintenanceError(`unknown maintenance operation: ${spec.id}`, 404, 'UNKNOWN_OPERATION');
    }
  }

  function isBusy() {
    return Boolean(active || background);
  }

  function waitForIdle() {
    return background ? background.then(() => waitForIdle()) : Promise.resolve();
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
  defaultBackupRoot,
  restoreSteps,
  mountPointsInside,
  readMountPoints
};
