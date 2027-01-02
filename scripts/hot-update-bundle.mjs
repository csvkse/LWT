#!/usr/bin/env node
/**
 * 跨平台容器内 HotBundle 热更新工具（零外部依赖，兼容 Linux / macOS / Windows，无需 pwsh）。
 *
 * 根治场景：
 *  1. Linux 容器内无 pwsh 时无法运行 scripts/deploy-remote.ps1 -HotBundle；
 *  2. mise 等版本管理器可能将 PATH 上的 dotnet 遮蔽为非 10.x SDK（优先显式选用 /usr/share/dotnet/dotnet）；
 *  3. 自动校验目标 /api/SelfUpdate/status 的 launcherActive，默认开启 detachPlugins=true 保活 Paseo 等常驻插件；
 *  4. 始终全量拷贝 src/LinuxWebTool.WebHost/wwwroot（禁止局部文件同步导致样式/功能回退）。
 *
 * 用法：
 *   node scripts/hot-update-bundle.mjs --target pfd70
 *   node scripts/hot-update-bundle.mjs --target pfd71 --policy WhenIdle
 *   node scripts/hot-update-bundle.mjs --env env/.env.prodfordev.70 --dry-run
 *   可选：--force --no-detach --policy Immediate|WhenIdle --idle-grace 30 --build-only
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { detectSelfIdentity } = require('./check-self-container-guard.cjs');

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WWWROOT_SRC = path.join(REPO_ROOT, 'src', 'LinuxWebTool.WebHost', 'wwwroot');
const WEBHOST_CSPROJ = path.join(REPO_ROOT, 'src', 'LinuxWebTool.WebHost', 'LinuxWebTool.WebHost.csproj');

const TARGET_ENV_MAP = {
  pfd70: 'env/.env.prodfordev.70',
  pfd71: 'env/.env.prodfordev.71',
  dev: 'env/.env.dev.70',
  prod: 'env/.env.prod.60',
};

export function resolveTargetEnvFile(target) {
  return TARGET_ENV_MAP[target] || '';
}

export function validateContainerName(name) {
  const s = String(name || '').trim();
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(s)) {
    throw new Error(`非法容器名: ${s}`);
  }
  return s;
}

export function resolveTargetContainerName(target, env = {}, explicitContainer = '') {
  if (explicitContainer) return validateContainerName(explicitContainer);
  const rawEnv = String(env.DOCKER_CONTAINER_NAME || '').trim();
  let containerName = rawEnv || (
    String(target || '').startsWith('pfd')
      ? 'linuxwebtool-prodfordev'
      : (target === 'dev' ? 'linuxwebtool-dev' : 'linuxwebtool')
  );
  if (target === 'dev' && containerName === 'linuxwebtool') {
    console.warn('[HotBundle] ⚠️ 检测到 --target dev 但 env 中 DOCKER_CONTAINER_NAME=linuxwebtool，自动修正为 linuxwebtool-dev（可用 --container 覆盖）。');
    containerName = 'linuxwebtool-dev';
  }
  return validateContainerName(containerName);
}

export function withSshKey(env, fn) {
  if (!env?._PRIVATE_KEY) throw new Error('环境文件缺少 SSH 私钥');
  const keyPath = path.join(os.tmpdir(), `lwt-ssh-${process.pid}-${Date.now()}`);
  fs.writeFileSync(keyPath, env._PRIVATE_KEY, { mode: 0o600 });
  const cleanup = () => fs.rmSync(keyPath, { force: true });
  try {
    const result = fn(keyPath);
    if (result && typeof result.finally === 'function') {
      return result.finally(cleanup);
    }
    cleanup();
    return result;
  } catch (err) {
    cleanup();
    throw err;
  }
}

export function withSshAuth(env, fn) {
  if (env?._PRIVATE_KEY) {
    return withSshKey(env, (keyPath) => fn(
      ['-i', keyPath, '-p', env.DEPLOY_PORT || '22', '-o', 'StrictHostKeyChecking=no', '-o', 'ConnectTimeout=10', `${env.DEPLOY_USER || 'root'}@${env.DEPLOY_HOST}`],
      process.env,
    ));
  }
  const pw = String(env?.DEPLOY_SSH_PASSWORD || '');
  if (!pw) throw new Error('环境文件缺少 SSH 私钥或 DEPLOY_SSH_PASSWORD');
  const askPath = path.join(os.tmpdir(), `lwt-askpass-${process.pid}-${Date.now()}.sh`);
  fs.writeFileSync(askPath, '#!/bin/sh\nprintf "%s\\n" "$LWT_SSH_PW"\n', { mode: 0o700 });
  const sshEnv = { ...process.env, LWT_SSH_PW: pw, SSH_ASKPASS: askPath, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: process.env.DISPLAY || ':0' };
  const sshArgs = [
    '-p', env.DEPLOY_PORT || '22',
    '-o', 'StrictHostKeyChecking=no',
    '-o', 'UserKnownHostsFile=/dev/null',
    '-o', 'PubkeyAuthentication=no',
    '-o', 'PreferredAuthentications=password,keyboard-interactive',
    '-o', 'NumberOfPasswordPrompts=1',
    '-o', 'ConnectTimeout=10',
    `${env.DEPLOY_USER || 'root'}@${env.DEPLOY_HOST}`,
  ];
  const cleanup = () => fs.rmSync(askPath, { force: true });
  try {
    const result = fn(sshArgs, sshEnv);
    if (result && typeof result.finally === 'function') return result.finally(cleanup);
    cleanup();
    return result;
  } catch (err) {
    cleanup();
    throw err;
  }
}

export function streamFileToSsh(filePath, sshArgs, remoteCmd, opts = {}) {
  const fd = fs.openSync(filePath, 'r');
  try {
    return spawnSync('ssh', [...sshArgs, remoteCmd], {
      stdio: [fd, opts.stdout || 'inherit', opts.stderr || 'inherit'],
      encoding: opts.encoding,
      env: opts.env || process.env,
    });
  } finally {
    fs.closeSync(fd);
  }
}

export function parseEnvFile(content) {
  const map = {};
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const s = rawLine.trim();
    if (!s || s.startsWith('#')) continue;
    const eq = s.indexOf('=');
    if (eq <= 0) continue;
    const key = s.slice(0, eq).trim();
    const val = s.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    map[key] = val;
  }
  const pemBegin = ['-----', 'BEGIN [A-Z ]+PRIVATE KEY', '-----'].join('');
  const pemEnd = ['-----', 'END [A-Z ]+PRIVATE KEY', '-----'].join('');
  const keyMatch = String(content || '').match(new RegExp(`(${pemBegin}[\\s\\S]+?${pemEnd})`));
  if (keyMatch) map._PRIVATE_KEY = keyMatch[1].replace(/\r\n?/g, '\n').trim() + '\n';
  else if (map.SSH_PRIVATE_KEY) map._PRIVATE_KEY = map.SSH_PRIVATE_KEY.replace(/\\n/g, '\n').replace(/\r\n?/g, '\n').trim() + '\n';
  return map;
}

export function resolveDotnet10Executable({ exists = fs.existsSync, execSync = execFileSync } = {}) {
  const candidates = [];
  if (process.env.LWT_DOTNET_PATH) candidates.push(process.env.LWT_DOTNET_PATH);
  if (process.platform === 'linux') {
    candidates.push('/usr/share/dotnet/dotnet', '/usr/local/share/dotnet/dotnet');
  }
  candidates.push('dotnet');

  for (const bin of candidates) {
    if (bin !== 'dotnet' && !exists(bin)) continue;
    try {
      const sdks = String(execSync(bin, ['--list-sdks'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
      if (/^10\./m.test(sdks)) {
        return { bin, sdks: sdks.trim().split(/\r?\n/).filter((l) => /^10\./.test(l)) };
      }
    } catch { /* try next */ }
  }
  return { bin: '', sdks: [] };
}

export function buildHotBundleManifest({ version, commit, arch = 'amd64', libc = 'glibc', frontendFileCount = 0 }) {
  return {
    schemaVersion: 1,
    version,
    commit,
    buildTimeUtc: new Date().toISOString(),
    arch,
    libc,
    runtimeMode: 'jit',
    entry: {
      command: '/usr/share/dotnet/dotnet',
      args: ['LinuxWebTool.WebHost.dll'],
    },
    layers: {
      frontend: { fileCount: frontendFileCount },
      backend: { sha256: commit || 'local' },
    },
  };
}

export function resolveTargetBaseUrl(env) {
  const host = env.DEPLOY_HOST || '127.0.0.1';
  const port = env.WEB_PORT || '5272';
  const raw = env.WEB_BASE_URL || `http://${host}:${port}`;
  return raw.replace(/\/+$/, '');
}

export function isLocalSelfTarget(env, selfIdentity = detectSelfIdentity()) {
  if (!selfIdentity.inContainer || !selfIdentity.isLwtContainer) return false;
  const host = String(env.DEPLOY_HOST || '').trim().toLowerCase();
  const port = String(env.WEB_PORT || '5272').trim();
  return selfIdentity.trustedHostPorts.includes(`${host}:${port}`);
}

function countFiles(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += countFiles(full);
    else if (entry.isFile()) total += 1;
  }
  return total;
}

function copyDirExcludingNodeModules(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirExcludingNodeModules(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, options);
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* ignore */ }
  if (!res.ok) {
    const msg = (json && (json.message || json.Message)) || text || `HTTP ${res.status}`;
    throw new Error(`${url} failed (${res.status}): ${msg}`);
  }
  return json;
}

async function login(baseUrl, env) {
  const user = env.WEB_ADMIN_USER || 'admin';
  const password = env.WEB_ADMIN_PASSWORD || '';
  if (!password) throw new Error('环境文件缺少 WEB_ADMIN_PASSWORD');
  const data = await fetchJson(`${baseUrl}/api/Auth/Login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: user, password }),
  });
  return data.token;
}

function runCommand(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  if (res.status !== 0) throw new Error(`命令失败 (${res.status}): ${cmd} ${args.join(' ')}`);
}

function requireArgValue(argv, i, flag) {
  if (i + 1 >= argv.length || !argv[i + 1]) throw new Error(`参数 ${flag} 缺少取值`);
  return argv[i + 1];
}

function parseArgs(argv) {
  const opts = {
    target: '',
    envFile: '',
    container: '',
    policy: 'Immediate',
    idleGraceSeconds: 30,
    detachPlugins: true,
    force: false,
    dryRun: false,
    buildOnly: false,
    noRestore: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--target') opts.target = requireArgValue(argv, i++, a);
    else if (a === '--env') opts.envFile = requireArgValue(argv, i++, a);
    else if (a === '--container') opts.container = requireArgValue(argv, i++, a);
    else if (a === '--policy') opts.policy = requireArgValue(argv, i++, a);
    else if (a === '--idle-grace') opts.idleGraceSeconds = Number(requireArgValue(argv, i++, a)) || 30;
    else if (a === '--no-detach') opts.detachPlugins = false;
    else if (a === '--force') opts.force = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--build-only') opts.buildOnly = true;
    else if (a === '--no-restore') opts.noRestore = true;
    else throw new Error(`未知参数: ${a}`);
  }
  if (!['Immediate', 'WhenIdle'].includes(opts.policy)) {
    throw new Error(`非法 --policy 值: ${opts.policy}（仅支持 Immediate 或 WhenIdle）`);
  }
  return opts;
}

export const MIN_SWITCH_SUPPORTED_BUILD_ID = '20261218000000';

export function checkEnvFilePermissions(envAbs, { platform = process.platform, statSync = fs.statSync } = {}) {
  if (platform === 'win32') return { ok: true, mode: null };
  try {
    const mode = statSync(envAbs).mode & 0o777;
    if (mode !== 0o600) {
      const oct = mode.toString(8).padStart(4, '0');
      console.warn(`[HotBundle] ⚠️ [AO-ENV-001] 凭据文件权限为 ${oct}（应收敛为 0600）: ${envAbs}（可执行 chmod 0600 修复）`);
      return { ok: false, mode: oct };
    }
    return { ok: true, mode: '0600' };
  } catch {
    return { ok: true, mode: null };
  }
}

export function verifyLauncherImageBuildId(status, minBuildId = MIN_SWITCH_SUPPORTED_BUILD_ID) {
  const buildId = String(status?.imageBuildId || '').trim();
  if (/^\d{14}$/.test(buildId) && buildId < minBuildId) {
    throw new Error(
      `[AO-HOT-001] 目标底座镜像过旧（imageBuildId=${buildId} < ${minBuildId}），旧版 lwt-launcher 无法消费 switch-request.json 切链；请先执行一次底座镜像升级（如 deploy-remote.ps1 -Mode Official -Source Direct）。`,
    );
  }
  return { ok: true, buildId: buildId || 'unknown' };
}

export function verifyActivatedSlot(afterStatus, expectedSlotId) {
  const actual = afterStatus?.runningSlotId || '';
  if (!expectedSlotId || actual === expectedSlotId) {
    return { ok: true, actual };
  }
  const reason = afterStatus?.lastRollbackReason || afterStatus?.lastError || afterStatus?.state || '未知原因';
  throw new Error(`新槽位未能激活（期望 ${expectedSlotId}，实际运行 ${actual || 'image-base'}）：${reason}`);
}

async function waitForHealth(baseUrl, timeoutSec = 105) {
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(5000) });
      if (res.ok) return true;
    } catch { /* retrying during launcher switch / JIT warmup */ }
    await new Promise((r) => setTimeout(r, 800));
  }
  throw new Error(`健康检查超时 (${timeoutSec}s): ${baseUrl}/health`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const envRel = opts.envFile || resolveTargetEnvFile(opts.target);
  if (!envRel) {
    throw new Error('请指定 --target pfd70|pfd71|dev|prod 或 --env <path>');
  }
  const envAbs = path.resolve(REPO_ROOT, envRel);
  if (!fs.existsSync(envAbs)) throw new Error(`环境文件不存在: ${envAbs}`);
  checkEnvFilePermissions(envAbs);

  const env = parseEnvFile(fs.readFileSync(envAbs, 'utf8'));
  const baseUrl = resolveTargetBaseUrl(env);
  const containerName = resolveTargetContainerName(opts.target, env, opts.container);
  const isSelf = isLocalSelfTarget(env);
  const dotnet = resolveDotnet10Executable();

  console.log(`[HotBundle] 目标: ${baseUrl} (container=${containerName}, self=${isSelf})`);
  console.log(`[HotBundle] dotnet SDK: ${dotnet.bin ? `${dotnet.bin} (${dotnet.sdks.join(', ')})` : '未找到 .NET 10 SDK'}`);
  if (!dotnet.bin) {
    throw new Error('未检测到 .NET 10 SDK（检查 /usr/share/dotnet/dotnet 或设置 LWT_DOTNET_PATH）');
  }

  const token = await login(baseUrl, env);
  const authHeaders = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const status = await fetchJson(`${baseUrl}/api/SelfUpdate/status`, { headers: authHeaders });
  console.log(`[HotBundle] 目标状态: launcherActive=${status.launcherActive}, runtimeMode=${status.runtimeMode}, imageBuildId=${status.imageBuildId || 'unknown'}, arch=${status.arch}, libc=${status.libc}, slot=${status.runningSlotId || 'image-base'}`);

  if (!status.launcherActive) {
    throw new Error('目标容器未运行在 lwt-launcher 底座上，无法使用 HotBundle（请先完成一次底座镜像升级）。');
  }
  if (status.runtimeMode !== 'jit') {
    throw new Error(`目标运行模式为 '${status.runtimeMode}'（非 JIT），请改用 -Source ReleaseBundle。`);
  }
  verifyLauncherImageBuildId(status);

  if (opts.dryRun) {
    console.log(`[HotBundle] DryRun 通过：detachPlugins=${opts.detachPlugins}, policy=${opts.policy}, wwwrootFiles=${countFiles(WWWROOT_SRC)}`);
    return;
  }

  const candidateId = `cli-${new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)}`;
  const stageRoot = path.join(os.tmpdir(), `lwt-hotbundle-${candidateId}`);
  const binOut = path.join(stageRoot, 'bin');
  const wwwOut = path.join(stageRoot, 'wwwroot');
  fs.rmSync(stageRoot, { recursive: true, force: true });
  fs.mkdirSync(binOut, { recursive: true });

  const t0 = Date.now();
  try {
    console.log('[HotBundle] 1/4 使用 .NET 10 SDK 增量发布 WebHost (JIT Release)...');
    const publishArgs = [
      'publish', WEBHOST_CSPROJ,
      '-c', 'Release',
      '-o', binOut,
      '/p:PublishAot=false',
      '/p:CompressionEnabled=false',
      '--nologo',
      '-v', 'minimal',
    ];
    if (opts.noRestore) publishArgs.push('--no-restore');
    runCommand(dotnet.bin, publishArgs, { cwd: REPO_ROOT });

    console.log('[HotBundle] 2/4 全量拷贝 wwwroot（严禁局部同步）...');
    copyDirExcludingNodeModules(WWWROOT_SRC, wwwOut);
    const frontendFileCount = countFiles(wwwOut);

    if (isSelf && fs.existsSync('/app/liblinuxwebtool_pty.so') && !fs.existsSync(path.join(binOut, 'liblinuxwebtool_pty.so'))) {
      fs.copyFileSync('/app/liblinuxwebtool_pty.so', path.join(binOut, 'liblinuxwebtool_pty.so'));
    }

    let commit = 'local';
    try { commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim(); } catch { /* ignore */ }
    const manifest = buildHotBundleManifest({
      version: `local-${commit}-${candidateId}`,
      commit,
      arch: status.arch || 'amd64',
      libc: status.libc || 'glibc',
      frontendFileCount,
    });
    fs.writeFileSync(path.join(stageRoot, 'manifest.json'), JSON.stringify(manifest, null, 2));
    console.log(`[HotBundle] 已打包 manifest (frontendFiles=${frontendFileCount}, version=${manifest.version})`);

    if (opts.buildOnly) {
      console.log(`[HotBundle] --build-only 完成，保留产物目录: ${stageRoot}`);
      return;
    }

    let remoteStageDir = stageRoot;
    let remoteUploaded = false;
    if (!isSelf) {
      console.log(`[HotBundle] 3/4 通过 SSH 流式推送到 ${containerName}...`);
      const tarPath = `${stageRoot}.tar.gz`;
      remoteStageDir = `/tmp/lwt-hotbundle/${candidateId}`;
      try {
        runCommand('tar', ['-czf', tarPath, '-C', stageRoot, '.']);
        withSshAuth(env, (sshArgs, sshEnv) => {
          runCommand('ssh', [...sshArgs, `docker exec ${containerName} sh -c 'rm -rf ${remoteStageDir} && mkdir -p ${remoteStageDir}'`], { env: sshEnv });
          remoteUploaded = true;
          const push = streamFileToSsh(tarPath, sshArgs, `docker exec -i ${containerName} tar -xzf - -C ${remoteStageDir}`, { env: sshEnv });
          if (push.status !== 0) throw new Error('推送 HotBundle 失败');
          runCommand('ssh', [...sshArgs, `docker exec ${containerName} sh -c 'if [ -d ${remoteStageDir}/bin ] && [ ! -f ${remoteStageDir}/bin/liblinuxwebtool_pty.so ] && [ -f /app/liblinuxwebtool_pty.so ]; then cp -f /app/liblinuxwebtool_pty.so ${remoteStageDir}/bin/liblinuxwebtool_pty.so; fi'`], { env: sshEnv });
        });
      } finally {
        fs.rmSync(tarPath, { force: true });
      }
    } else {
      console.log(`[HotBundle] 3/4 本机自容器直连 staging: ${remoteStageDir}`);
    }

    console.log(`[HotBundle] 4/4 调用 /api/SelfUpdate/stage-local & activate (detachPlugins=${opts.detachPlugins}, policy=${opts.policy})...`);
    let stageRes;
    try {
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          stageRes = await fetchJson(`${baseUrl}/api/SelfUpdate/stage-local`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({
              sourcePath: remoteStageDir,
              versionLabel: candidateId,
              policy: opts.policy,
              idleGraceSeconds: opts.idleGraceSeconds,
              autoApplyHotLayers: true,
              detachPlugins: opts.detachPlugins,
            }),
          });
          break;
        } catch (err) {
          if (attempt >= 2) throw err;
          console.warn(`[HotBundle] stage-local 瞬时失败 (${err.message})，1s 后重试...`);
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
    } finally {
      // stage-local 完成后清理远端临时暂存目录，避免长期累积占用容器磁盘
      if (!isSelf && remoteUploaded && env._PRIVATE_KEY) {
        try {
          withSshKey(env, (cleanKey) => {
            spawnSync('ssh', [
              '-i', cleanKey, '-p', env.DEPLOY_PORT || '22',
              '-o', 'StrictHostKeyChecking=no', '-o', 'ConnectTimeout=10',
              `${env.DEPLOY_USER || 'root'}@${env.DEPLOY_HOST}`,
              `docker exec ${containerName} rm -rf ${remoteStageDir} >/dev/null 2>&1 || true`,
            ], { stdio: 'ignore' });
          });
        } catch { /* best-effort cleanup */ }
      }
    }
    if (!stageRes.success) throw new Error(`stage-local 失败: ${stageRes.message}`);
    console.log(`[HotBundle] 已暂存: layer=${stageRes.layer}, slot=${stageRes.slotId}, requiresRestart=${stageRes.requiresRestart}`);

    if (stageRes.requiresRestart && opts.policy === 'Immediate') {
      let actRes;
      try {
        actRes = await fetchJson(`${baseUrl}/api/SelfUpdate/activate`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            slotId: stageRes.slotId,
            force: opts.force,
            policy: 'Immediate',
            idleGraceSeconds: opts.idleGraceSeconds,
            detachPlugins: opts.detachPlugins,
          }),
        });
      } catch (err) {
        // activate 触发 lwt-launcher 切链时，响应连接可能被瞬间关闭；先等待健康检查并核对 slotId
        console.warn(`[HotBundle] activate 响应中断 (${err.message})，正在核对是否已完成切链...`);
        await new Promise((r) => setTimeout(r, 1500));
        await waitForHealth(baseUrl, 105);
        const checkToken = await login(baseUrl, env);
        const checkStatus = await fetchJson(`${baseUrl}/api/SelfUpdate/status`, {
          headers: { Authorization: `Bearer ${checkToken}` },
        });
        verifyActivatedSlot(checkStatus, stageRes.slotId);
        actRes = { success: true, stopping: true };
      }
      if (!actRes.success) throw new Error(`activate 失败: ${actRes.message}`);
      if (actRes.stopping) {
        console.log('[HotBundle] WebHost 正在切链（常驻插件保活中），等待健康检查...');
        await new Promise((r) => setTimeout(r, 1500));
        await waitForHealth(baseUrl, 105);
        let afterToken;
        try {
          afterToken = await login(baseUrl, env);
        } catch (loginErr) {
          throw new Error(`${loginErr.message}（提示：若本次升级包含零历史兼容认证轮换，旧 admin.json 已被重置为 0600 随机强密码，请从容器 /app/data/admin.json 同步新密码至本地 env 文件后重试）`);
        }
        const after = await fetchJson(`${baseUrl}/api/SelfUpdate/status`, {
          headers: { Authorization: `Bearer ${afterToken}` },
        });
        verifyActivatedSlot(after, stageRes.slotId);
        const syncScript = path.join(REPO_ROOT, 'scripts', 'check-wwwroot-sync.mjs');
        if (fs.existsSync(syncScript)) {
          runCommand(process.execPath, [syncScript, '--url', baseUrl]);
        }
        console.log(`[HotBundle] ✅ 热更新完成 (${((Date.now() - t0) / 1000).toFixed(1)}s)！slot=${after.runningSlotId}, version=${after.currentVersion}, 零容器重建。`);
      } else {
        console.log(`[HotBundle] 激活已挂起: ${actRes.message}`);
      }
    }
  } finally {
    if (!opts.buildOnly) {
      fs.rmSync(stageRoot, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`[HotBundle] ❌ ${err.message}`);
    process.exit(1);
  });
}
