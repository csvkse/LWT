#!/usr/bin/env node
/**
 * 自宿主容器防自杀门禁（Self-Container Suicide Guard）
 *
 * 背景：AI Agent / Paseo 插件可能运行在目标 LWT 容器内部（如 linuxwebtool-prodfordev）。
 * 若在同一容器内直接执行同步的 docker stop / rm / kill / restart / recreate，
 * 会立即切断发起进程与 SSH 会话，导致容器停摆且后续启动命令永不执行。
 *
 * 用法：
 *   node scripts/check-self-container-guard.cjs \
 *     --action swap --target-host 10.126.1.70 --target-port 5272 --target-container linuxwebtool-prodfordev
 *   node scripts/check-self-container-guard.cjs --check-cmd "docker stop linuxwebtool-prodfordev"
 *   可选：--target-id <containerId> --allow-self-restart
 *
 * 退出码：0 = 允许执行；2 = 拦截自毁操作。
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');

const DESTRUCTIVE_ACTIONS = new Set(['stop', 'rm', 'kill', 'restart', 'recreate', 'swap', 'rollback', 'rebuild']);
const SAFE_ACTIONS = new Set(['check', 'frontend-only', 'plugin-hot-update', 'hot-bundle', 'release-bundle', 'self-update-rollback']);
const DESTRUCTIVE_DOCKER_RE = /\bdocker\s+(?:container\s+)?(?:stop|rm|kill|restart)\b/i;
const DETACHED_RE = /\b(?:setsid|nohup)\b[\s\S]*&\s*$/m;

function defaultFsExists(filePath) {
  try {
    return fs.existsSync(filePath);
  } catch {
    return false;
  }
}

function defaultReadFile(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function isRunningInContainer({ env = process.env, exists = defaultFsExists, readFile = defaultReadFile } = {}) {
  if (exists('/.dockerenv') || exists('/run/.containerenv')) return true;
  if (exists('/app/LinuxWebTool.WebHost.dll')) return true;
  const cgroup = readFile('/proc/1/cgroup');
  if (/docker|containerd|kubepods|podman|lxc/i.test(cgroup)) return true;
  if (String(env.container || '').trim().length > 0) return true;
  return false;
}

function parseTrustedHostPorts(raw) {
  const result = new Set();
  for (const item of String(raw || '').split(',')) {
    const token = item.trim().toLowerCase();
    if (token) result.add(token);
  }
  return result;
}

function detectSelfIdentity({
  env = process.env,
  hostname = os.hostname(),
  exists = defaultFsExists,
  readFile = defaultReadFile,
} = {}) {
  const inContainer = isRunningInContainer({ env, exists, readFile });
  const isLwtContainer = exists('/app/LinuxWebTool.WebHost.dll')
    || Boolean(env.LWT_HOST_PUBLIC_IP || env.LWT_HOST_EXTERNAL_PORT || env.LWT_HOST_BASE_URL);
  const publicIp = String(env.LWT_HOST_PUBLIC_IP || '').trim().toLowerCase();
  const externalPort = String(env.LWT_HOST_EXTERNAL_PORT || '').trim();
  const internalPort = String(env.LWT_HOST_INTERNAL_PORT || '').trim();
  const containerId = String(env.HOSTNAME || hostname || '').trim().toLowerCase();
  const containerName = String(env.LWT_CONTAINER_NAME || env.DOCKER_CONTAINER_NAME || '').trim().toLowerCase();
  const trustedHostPorts = parseTrustedHostPorts(env.LWT_TRUSTED_HOSTS);

  if (publicIp && externalPort) trustedHostPorts.add(`${publicIp}:${externalPort}`);
  for (const urlRaw of [env.LWT_HOST_PUBLIC_URL, env.LWT_HOST_BASE_URL]) {
    if (!urlRaw) continue;
    try {
      const parsed = new URL(urlRaw);
      if (parsed.host) trustedHostPorts.add(parsed.host.toLowerCase());
    } catch { /* ignore */ }
  }

  return {
    inContainer,
    isLwtContainer,
    containerId,
    containerName,
    publicIp,
    externalPort,
    internalPort,
    trustedHostPorts: [...trustedHostPorts],
  };
}

function matchesId(selfId, targetId) {
  const a = String(selfId || '').trim().toLowerCase();
  const b = String(targetId || '').trim().toLowerCase();
  if (a.length < 8 || b.length < 8) return false;
  return a.startsWith(b) || b.startsWith(a);
}

function evaluateSelfContainerGuard(options = {}, deps = {}) {
  const allowSelfRestart = Boolean(options.allowSelfRestart) || String((deps.env || process.env).LWT_ALLOW_SELF_RESTART || '') === '1';
  const action = String(options.action || 'swap').trim().toLowerCase();
  const command = String(options.command || '');
  const targetHost = String(options.targetHost || '').trim().toLowerCase();
  const targetPort = String(options.targetPort || '').trim();
  const targetContainer = String(options.targetContainer || '').trim().toLowerCase();
  const targetId = String(options.targetId || '').trim().toLowerCase();

  const self = detectSelfIdentity(deps);
  if (allowSelfRestart) {
    return { allowed: true, reason: 'explicit-override', self };
  }
  if (!self.inContainer) {
    return { allowed: true, reason: 'outside-container', self };
  }
  if (SAFE_ACTIONS.has(action) && !command) {
    return { allowed: true, reason: 'safe-action', self };
  }
  if (command) {
    if (!DESTRUCTIVE_DOCKER_RE.test(command)) {
      return { allowed: true, reason: 'non-destructive-command', self };
    }
    if (DETACHED_RE.test(command)) {
      return { allowed: true, reason: 'detached-host-execution', self };
    }
  } else if (!DESTRUCTIVE_ACTIONS.has(action)) {
    return { allowed: true, reason: 'non-destructive-action', self };
  }

  // 1. 直接匹配容器 ID（如 docker stop e6e7c7b3087b 或 --target-id）
  if (targetId && matchesId(self.containerId, targetId)) {
    return buildBlockedResult('matched-container-id', self, options);
  }
  if (command && self.containerId.length >= 8 && command.toLowerCase().includes(self.containerId)) {
    return buildBlockedResult('command-references-self-id', self, options);
  }

  // 2. 直接匹配容器名（当环境声明了自身容器名时）
  if (self.containerName && targetContainer && self.containerName === targetContainer) {
    return buildBlockedResult('matched-container-name', self, options);
  }

  // 3. 在 LWT 容器内部匹配宿主 IP + 外部端口（如 10.126.1.70:5272）
  if (self.isLwtContainer && targetHost && targetPort) {
    const targetHostPort = `${targetHost}:${targetPort}`;
    if (self.trustedHostPorts.includes(targetHostPort)) {
      return buildBlockedResult('matched-host-port', self, options);
    }
  }

  // 4. 在 LWT 容器内部通过命令对自身容器名执行同步 stop/rm/kill/restart
  if (command && self.isLwtContainer) {
    const targetToken = targetContainer || self.containerName;
    if (targetToken && command.toLowerCase().includes(targetToken)) {
      if (self.containerName && targetToken === self.containerName) {
        return buildBlockedResult('command-references-self-name', self, options);
      }
      if (targetHost && targetPort && self.trustedHostPorts.includes(`${targetHost}:${targetPort}`)) {
        return buildBlockedResult('command-targets-self-host-port', self, options);
      }
      // 未指定 targetHost/Port 时，保守识别 pfd 容器自毁命令
      if (!targetHost && !targetPort && /^linuxwebtool-prodfordev/.test(targetToken) && self.externalPort === '5272') {
        return buildBlockedResult('command-targets-prodfordev-self', self, options);
      }
    }
  }

  return { allowed: true, reason: 'different-target', self };
}

function buildBlockedResult(reason, self, options) {
  const targetLabel = options.targetContainer || options.targetId || `${options.targetHost || '?'}:${options.targetPort || '?'}`;
  return {
    allowed: false,
    reason,
    self,
    message: [
      `[SELF-CONTAINER-GUARD] 已拦截自毁操作 (${reason})：当前进程运行在目标容器内部（id=${self.containerId || 'unknown'}, host=${self.publicIp || '?'}:${self.externalPort || '?'}），禁止同步 stop/rm/kill/restart 目标 "${targetLabel}"。`,
      '原因：同步停掉当前容器会立即切断调用方与 SSH 会话，导致容器停摆且后续 run 命令无法执行。',
      '安全替代方案：',
      '  1. 首选免重建热更通道（无需 pwsh / 不停容器 / 保活 Paseo）：node scripts/hot-update-bundle.mjs --target pfd70',
      '  2. PowerShell 热更通道：-FrontendOnly / -HotUpdatePlugin <id> / -HotBundle -DetachPlugins',
      '  3. 若确需整容器替换：先全量同步 wwwroot（禁止局部 tar），再在远程宿主机脱离会话执行（setsid nohup ... </dev/null >/tmp/lwt-swap.log 2>&1 &）',
      '  4. 仅当人工明确确认风险时，传入 --allow-self-restart / -AllowSelfContainerRestart',
    ].join('\n'),
  };
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--allow-self-restart') opts.allowSelfRestart = true;
    else if (arg === '--action') opts.action = argv[++i];
    else if (arg === '--target-host') opts.targetHost = argv[++i];
    else if (arg === '--target-port') opts.targetPort = argv[++i];
    else if (arg === '--target-container') opts.targetContainer = argv[++i];
    else if (arg === '--target-id') opts.targetId = argv[++i];
    else if (arg === '--check-cmd') opts.command = argv[++i];
  }
  return opts;
}

if (require.main === module) {
  const result = evaluateSelfContainerGuard(parseArgs(process.argv.slice(2)));
  if (!result.allowed) {
    console.error(result.message);
    process.exit(2);
  }
}

module.exports = {
  DESTRUCTIVE_ACTIONS,
  SAFE_ACTIONS,
  isRunningInContainer,
  detectSelfIdentity,
  evaluateSelfContainerGuard,
};
