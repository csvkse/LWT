#!/usr/bin/env node
/**
 * 远端优先构建入口与门禁（REMOTE-BUILD-FIRST Gate）。
 *
 * 策略：
 *  1. 按 scripts/remote-build-nodes.json 中的 priority 升序（数值越小越优先）探测启用的远端构建节点；
 *     可通过 --priority pfd70,pfd71 或环境变量 LWT_REMOTE_BUILD_PRIORITY 临时覆写顺序。
 *  2. 命中首个健康节点后直接调用 plugins/remote-build/lwt-rb 执行单向远端构建（默认 remote_only）。
 *  3. 若所有启用节点均不可用，默认 Fail-Closed 返回退出码 3（严禁静默回退本地构建！），
 *     要求先向用户说明原因并获得批准后，才允许携带 --allow-local --local-reason "<原因>" 回退本地。
 *
 * 用法：
 *   node scripts/build-remote-first.mjs --check-only
 *   node scripts/build-remote-first.mjs --mode git_patch --wait 300
 *   node scripts/build-remote-first.mjs --priority pfd70,pfd71 --check-only
 *   node scripts/build-remote-first.mjs --allow-local --local-reason "用户已批准: 远端全部不可用"
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseEnvFile } from './hot-update-bundle.mjs';
import {
  createAuditSession,
  redactSensitiveText,
  summarizeProbe,
  verifyArtifactSha256,
} from './remote-build-audit.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_CONFIG = path.join(REPO_ROOT, 'scripts', 'remote-build-nodes.json');
const DEFAULT_LWT_RB = path.join(REPO_ROOT, 'plugins', 'remote-build', 'lwt-rb');

export const EXIT_OK = 0;
export const EXIT_REMOTE_FAILED = 1;
export const EXIT_USAGE = 2;
export const EXIT_ASK_USER_LOCAL = 3;

export function normalizeTag(raw) {
  const t = String(raw || '').trim().toLowerCase();
  if (t === 'x86_64' || t === 'x64') return 'amd64';
  if (t === 'aarch64') return 'arm64';
  if (t === 'macos' || t === 'osx') return 'darwin';
  return t;
}

export function filterNodesByRequiredTags(nodes, requiredTags = []) {
  const req = requiredTags.map(normalizeTag).filter(Boolean);
  if (req.length === 0) return nodes || [];
  return (nodes || []).filter((n) => {
    const nodeTags = new Set((n.tags || []).map(normalizeTag));
    return req.every((tag) => nodeTags.has(tag));
  });
}

export function verifyProbeMatchesTags(probeJson, requiredTags = []) {
  const req = requiredTags.map(normalizeTag).filter(Boolean);
  if (req.length === 0 || !probeJson) return { ok: true, missing: [] };
  const detected = new Set();
  if (probeJson.os) detected.add(normalizeTag(probeJson.os));
  if (probeJson.osId) detected.add(normalizeTag(probeJson.osId));
  if (probeJson.arch) detected.add(normalizeTag(probeJson.arch));
  if (probeJson.libc && probeJson.libc !== 'unknown') detected.add(normalizeTag(probeJson.libc));
  if (probeJson.dockerDaemonOk) detected.add('docker');
  if (probeJson.androidSdk) detected.add('android');

  // 仅对 probe 能权威识别的平台/架构/libc/docker/android 标签做实时强校验，防止陈旧 JSON 标签误派发
  const enforceable = new Set([
    'linux', 'windows', 'darwin', 'amd64', 'arm64', 'glibc', 'musl',
    'alpine', 'debian', 'ubuntu', 'docker', 'android',
    'sdk-dotnet', 'sdk-go', 'sdk-node', 'sdk-gcc',
  ]);
  const sdkToolMap = {
    'sdk-dotnet': 'dotnet',
    'sdk-go': 'go',
    'sdk-node': 'node',
    'sdk-gcc': 'gcc',
  };
  const tools = probeJson.tools && typeof probeJson.tools === 'object' ? probeJson.tools : {};
  const missing = [];
  const reasons = [];
  for (const tag of req) {
    if (!enforceable.has(tag)) continue;
    if (tag in sdkToolMap) {
      const toolName = sdkToolMap[tag];
      const toolValue = tools[toolName];
      if (typeof toolValue !== 'string' || toolValue.trim() === '') {
        missing.push(tag);
        reasons.push(`probe 缺少 ${toolName} 工具链 (tag=${tag})`);
      }
    } else if (!detected.has(tag)) {
      missing.push(tag);
    }
  }
  return { ok: missing.length === 0, missing, reasons, reason: reasons.join('; ') };
}

export function sortBuildNodesByPriority(nodes, overrideOrder = []) {
  const rank = new Map();
  overrideOrder.forEach((id, idx) => {
    const key = String(id || '').trim().toLowerCase();
    if (key && !rank.has(key)) rank.set(key, idx);
  });

  return (nodes || [])
    .filter((n) => n && n.enabled !== false && n.id)
    .slice()
    .sort((a, b) => {
      const ra = rank.has(String(a.id).toLowerCase()) ? rank.get(String(a.id).toLowerCase()) : Number.MAX_SAFE_INTEGER;
      const rb = rank.has(String(b.id).toLowerCase()) ? rank.get(String(b.id).toLowerCase()) : Number.MAX_SAFE_INTEGER;
      if (ra !== rb) return ra - rb;
      const pa = Number.isFinite(Number(a.priority)) ? Number(a.priority) : 1000;
      const pb = Number.isFinite(Number(b.priority)) ? Number(b.priority) : 1000;
      if (pa !== pb) return pa - pb;
      return String(a.id).localeCompare(String(b.id));
    });
}

export function evaluateRemoteBuildGate({ probeResults = [], allowLocal = false, localReason = '' } = {}) {
  const winner = probeResults.find((r) => r && r.ok === true);
  if (winner) {
    return {
      decision: 'remote',
      exitCode: EXIT_OK,
      selectedNode: winner.node,
      attempts: probeResults,
      message: `已选中远端构建节点 '${winner.node.id}' (priority=${winner.node.priority})`,
    };
  }
  const cleanReason = String(localReason || '').trim();
  if (allowLocal && cleanReason.length > 0) {
    return {
      decision: 'local',
      exitCode: EXIT_OK,
      selectedNode: null,
      attempts: probeResults,
      reason: cleanReason,
      message: `所有远端构建节点不可用，已按显式授权回退本地构建（原因: ${cleanReason}）`,
    };
  }
  const extraHint = allowLocal && !cleanReason
    ? '（--allow-local 必须同时提供非空 --local-reason "<用户批准原因>"）'
    : '（禁止静默回退本地构建；请先向用户说明以下不可用原因并申请许可，获批后传 --allow-local --local-reason "<原因>"）';
  return {
    decision: 'block_ask_user',
    exitCode: EXIT_ASK_USER_LOCAL,
    selectedNode: null,
    attempts: probeResults,
    message: `REMOTE-BUILD-FIRST 门禁拦截：所有远端构建节点均不可用 ${extraHint}`,
  };
}

export function loadBuildNodesConfig(configPath = DEFAULT_CONFIG) {
  const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  if (!raw || !Array.isArray(raw.nodes)) {
    throw new Error(`远端构建节点配置无效（缺少 nodes 数组）: ${configPath}`);
  }
  return raw;
}

export function deriveAdminEnvFile(nodeOrAgentEnvFile) {
  const node = typeof nodeOrAgentEnvFile === 'string'
    ? { agentEnvFile: nodeOrAgentEnvFile }
    : (nodeOrAgentEnvFile || {});
  const explicit = String(node.adminEnvFile || '').trim();
  if (explicit) return explicit;
  const agent = String(node.agentEnvFile || '').trim();
  if (!agent) return '';
  return agent.endsWith('.agent') ? agent.slice(0, -'.agent'.length) : '';
}

export function isAutoStartEnabled({ autoStartFlag = false, env = {} } = {}) {
  if (autoStartFlag === true) return true;
  return String((env || {}).LWT_REMOTE_BUILD_AUTO_START || '').trim() === '1';
}

export function classifyHealthFailure({ status = 0, body = '', hostHealth = null, error = '' } = {}) {
  const code = Number(status) || 0;
  if (!code) {
    return {
      kind: 'host_unreachable',
      reason: `连接失败: ${error || '无法连接宿主'}`,
      pluginNotRunning: false,
      hostHealthy: false,
    };
  }
  if (code === 503) {
    const bodyText = String(body || '');
    const saysNotRunning = /未处于运行状态|未运行|未启动|not\s*running|not\s*started|plugin[^\n]{0,40}(stopped|inactive|disabled)|state\s*[:=]?\s*0\b/i.test(bodyText);
    const saysHostUnreachable = /宿主不可达|host\s+unreachable|connection\s+refused|ECONNREFUSED/i.test(bodyText);
    if (saysHostUnreachable && !(hostHealth && hostHealth.ok === true)) {
      return {
        kind: 'host_unreachable',
        reason: '宿主不可达（响应体报告宿主连接失败）',
        pluginNotRunning: false,
        hostHealthy: false,
      };
    }
    if (hostHealth && hostHealth.ok === false) {
      const detail = hostHealth.status ? `HTTP ${hostHealth.status}` : (hostHealth.error || '无法访问');
      return {
        kind: 'host_unreachable',
        reason: `宿主不可达（GET /health ${detail}）`,
        pluginNotRunning: false,
        hostHealthy: false,
      };
    }
    if (saysNotRunning) {
      return {
        kind: 'plugin_not_running',
        reason: hostHealth && hostHealth.ok === true
          ? '宿主健康但 remote-build 插件未运行'
          : 'remote-build 插件未运行',
        pluginNotRunning: true,
        hostHealthy: hostHealth ? hostHealth.ok === true : null,
      };
    }
    if (hostHealth && hostHealth.ok === true) {
      return {
        kind: 'plugin_not_running',
        reason: '宿主健康但 remote-build 插件未运行（HTTP 503）',
        pluginNotRunning: true,
        hostHealthy: true,
      };
    }
    return {
      kind: 'plugin_unavailable',
      reason: '插件健康检查返回 HTTP 503',
      pluginNotRunning: false,
      hostHealthy: hostHealth ? hostHealth.ok === true : null,
    };
  }
  return {
    kind: 'http_error',
    reason: `插件健康检查返回 HTTP ${code}`,
    pluginNotRunning: false,
  };
}

export function evaluateAutoStartGate({
  autoStart = false,
  env = {},
  node = {},
  adminEnvExists = false,
  hasAdminPassword = false,
} = {}) {
  const requested = isAutoStartEnabled({ autoStartFlag: autoStart, env });
  const adminEnvFile = deriveAdminEnvFile(node);
  if (!requested) {
    return {
      allowed: false,
      requested: false,
      adminEnvFile,
      reason: '未显式启用自动拉起（默认不执行写操作）',
      hint: '可附加 --auto-start（或设置 LWT_REMOTE_BUILD_AUTO_START=1）一键恢复',
    };
  }
  if (!adminEnvFile) {
    return {
      allowed: false,
      requested: true,
      adminEnvFile: '',
      reason: '未找到管理员 env 文件（需提供 node.adminEnvFile 或可由 agentEnvFile 去掉 .agent 后缀推导）',
    };
  }
  if (!adminEnvExists) {
    return {
      allowed: false,
      requested: true,
      adminEnvFile,
      reason: `管理员 env 文件不存在: ${adminEnvFile}`,
    };
  }
  if (!hasAdminPassword) {
    return {
      allowed: false,
      requested: true,
      adminEnvFile,
      reason: `管理员 env 文件缺少 WEB_ADMIN_PASSWORD: ${adminEnvFile}`,
    };
  }
  return { allowed: true, requested: true, adminEnvFile, reason: 'ok' };
}

export function resolveAutoStartRuntime({
  node = {},
  autoStart = false,
  env = {},
  repoRoot = REPO_ROOT,
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
} = {}) {
  const adminEnvFile = deriveAdminEnvFile(node);
  const adminEnvAbs = adminEnvFile
    ? (path.isAbsolute(adminEnvFile) ? adminEnvFile : path.resolve(repoRoot, adminEnvFile))
    : '';
  const adminEnvExists = Boolean(adminEnvAbs) && existsSync(adminEnvAbs);
  let adminEnv = {};
  let readError = '';
  if (adminEnvExists) {
    try {
      adminEnv = parseEnvFile(readFileSync(adminEnvAbs, 'utf8'));
    } catch (err) {
      readError = err.message;
    }
  }
  const hasAdminPassword = String(adminEnv.WEB_ADMIN_PASSWORD || '').trim().length > 0;
  const gate = evaluateAutoStartGate({ autoStart, env, node, adminEnvExists, hasAdminPassword });
  if (readError) {
    return { ...gate, allowed: false, reason: `读取管理员 env 文件失败: ${readError}`, adminEnvAbs };
  }
  return {
    ...gate,
    adminEnvAbs,
    username: String(adminEnv.WEB_ADMIN_USER || 'admin').trim() || 'admin',
  };
}

function parseArgs(argv) {
  const opts = {
    configPath: DEFAULT_CONFIG,
    lwtRb: DEFAULT_LWT_RB,
    checkOnly: false,
    dryRun: false,
    autoStart: false,
    allowLocal: process.env.LWT_ALLOW_LOCAL_BUILD === '1',
    localReason: process.env.LWT_LOCAL_BUILD_REASON || '',
    priority: process.env.LWT_REMOTE_BUILD_PRIORITY || '',
    requireTags: process.env.LWT_REMOTE_BUILD_REQUIRE || '',
    node: '',
    mode: '',
    dir: REPO_ROOT,
    ref: '',
    waitSec: 300,
    idempotencyKey: '',
    noAudit: process.env.LWT_REMOTE_AUDIT === '0',
    verifyArtifacts: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--config') opts.configPath = path.resolve(argv[++i]);
    else if (a === '--lwt-rb') opts.lwtRb = path.resolve(argv[++i]);
    else if (a === '--check-only' || a === '--status') opts.checkOnly = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--auto-start') opts.autoStart = true;
    else if (a === '--no-audit') opts.noAudit = true;
    else if (a === '--verify-artifacts') opts.verifyArtifacts = true;
    else if (a === '--allow-local') opts.allowLocal = true;
    else if (a === '--local-reason') opts.localReason = argv[++i] || '';
    else if (a === '--priority') opts.priority = argv[++i] || '';
    else if (a === '--require' || a === '--require-tags') opts.requireTags = argv[++i] || '';
    else if (a === '--node') opts.node = argv[++i] || '';
    else if (a === '--mode') opts.mode = argv[++i] || '';
    else if (a === '--dir') opts.dir = path.resolve(argv[++i]);
    else if (a === '--ref') opts.ref = argv[++i] || '';
    else if (a === '--wait') opts.waitSec = Number(argv[++i]) || 300;
    else if (a === '--idempotency-key') opts.idempotencyKey = argv[++i] || '';
    else if (a === '--help' || a === '-h') {
      console.log('用法: node scripts/build-remote-first.mjs [--check-only] [--auto-start] [--priority pfd70,pfd71] [--node <id>] [--mode git_patch|git_remote|direct_tar] [--dir .] [--wait 300] [--allow-local --local-reason "<原因>"] [--no-audit] [--verify-artifacts]');
      process.exit(0);
    }
  }
  return opts;
}

async function probeHostHealth(baseUrl, timeoutMs = 8000) {
  try {
    const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, status: 0, error: err.message };
  }
}

async function loginAndStartRemoteBuild(baseUrl, adminEnvAbs, timeoutMs = 8000) {
  const adminEnv = parseEnvFile(fs.readFileSync(adminEnvAbs, 'utf8'));
  const password = String(adminEnv.WEB_ADMIN_PASSWORD || '').trim();
  if (!password) throw new Error('管理员 env 文件缺少 WEB_ADMIN_PASSWORD');
  const username = String(adminEnv.WEB_ADMIN_USER || 'admin').trim() || 'admin';
  const loginRes = await fetch(`${baseUrl}/api/Auth/Login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!loginRes.ok) throw new Error(`登录失败: HTTP ${loginRes.status}`);
  const loginJson = await loginRes.json().catch(() => ({}));
  const token = loginJson.token || loginJson.accessToken || '';
  if (!token) throw new Error('登录未返回 token');
  const startRes = await fetch(`${baseUrl}/api/Plugins/remote-build/Start`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!startRes.ok) {
    const text = await startRes.text().catch(() => '');
    throw new Error(`启动 remote-build 插件失败: HTTP ${startRes.status}${text ? ` ${text.slice(0, 200)}` : ''}`);
  }
  return true;
}

async function waitForRemoteBuildHealth(baseUrl, headers, { requestTimeoutMs = 5000, pollTimeoutMs = 15000, pollIntervalMs = 1000 } = {}) {
  const deadline = Date.now() + pollTimeoutMs;
  let lastStatus = 0;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/plugins/remote-build/health`, {
        headers,
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
      lastStatus = res.status;
      if (res.ok) return { ok: true, status: res.status };
    } catch {
      lastStatus = 0;
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
  return { ok: false, status: lastStatus };
}

export function isContainerSshRefusedError(errorText) {
  const text = String(errorText || '').toLowerCase();
  if (!text) return false;
  return text.includes('connection refused') || text.includes(':2222');
}

async function tryStartContainerSshPlugin(baseUrl, headers, node, options = {}, timeoutMs = 8000) {
  const directRes = await fetch(`${baseUrl}/api/Plugins/container-ssh/Start`, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (directRes.ok) return { ok: true, via: 'api_key' };

  if (directRes.status === 401 || directRes.status === 403) {
    const plan = resolveAutoStartRuntime({
      node,
      autoStart: true,
      env: options.env || process.env,
      repoRoot: REPO_ROOT,
    });
    if (!plan.allowed) {
      return { ok: false, reason: `HTTP ${directRes.status} 且管理员回退不可用: ${plan.reason}` };
    }
    const adminEnv = parseEnvFile(fs.readFileSync(plan.adminEnvAbs, 'utf8'));
    const username = String(adminEnv.WEB_ADMIN_USER || 'admin').trim() || 'admin';
    const password = String(adminEnv.WEB_ADMIN_PASSWORD || '').trim();
    const loginRes = await fetch(`${baseUrl}/api/Auth/Login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!loginRes.ok) return { ok: false, reason: `管理员登录失败: HTTP ${loginRes.status}` };
    const loginJson = await loginRes.json().catch(() => ({}));
    const token = loginJson.token || loginJson.accessToken || '';
    if (!token) return { ok: false, reason: '管理员登录未返回 token' };
    const retryRes = await fetch(`${baseUrl}/api/Plugins/container-ssh/Start`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (retryRes.ok) return { ok: true, via: 'admin' };
    return { ok: false, reason: `管理员启动 container-ssh 失败: HTTP ${retryRes.status}` };
  }

  const text = await directRes.text().catch(() => '');
  return { ok: false, reason: `启动 container-ssh 失败: HTTP ${directRes.status}${text ? ` ${text.slice(0, 120)}` : ''}` };
}

async function probeNode(node, timeoutMs = 8000, requiredTags = [], options = {}) {
  const envAbs = path.resolve(REPO_ROOT, node.agentEnvFile || '');
  if (!node.agentEnvFile || !fs.existsSync(envAbs)) {
    return { node, ok: false, reason: `缺少环境文件: ${node.agentEnvFile || '(未配置)'}` };
  }
  const env = parseEnvFile(fs.readFileSync(envAbs, 'utf8'));
  const baseUrl = String(env.LWT_URL || '').replace(/\/+$/, '');
  const apiKey = String(env.LWT_API_KEY || '').trim();
  if (!baseUrl || !apiKey) {
    return { node, ok: false, reason: `环境文件缺少 LWT_URL 或 LWT_API_KEY: ${node.agentEnvFile}` };
  }
  const headers = { 'X-Api-Key': apiKey };
  try {
    const hRes = await fetch(`${baseUrl}/plugins/remote-build/health`, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (hRes.status === 503) {
      const bodyText = await hRes.text().catch(() => '');
      const hostHealth = await probeHostHealth(baseUrl, timeoutMs);
      const classified = classifyHealthFailure({ status: 503, body: bodyText, hostHealth });
      if (classified.kind !== 'plugin_not_running') {
        return { node, ok: false, reason: classified.reason };
      }
      const plan = resolveAutoStartRuntime({
        node,
        autoStart: Boolean(options.autoStart),
        env: options.env || process.env,
        repoRoot: REPO_ROOT,
      });
      if (!plan.allowed) {
        const hint = plan.requested
          ? `；--auto-start 不可用: ${plan.reason}`
          : '；可附加 --auto-start 一键拉起（或设置 LWT_REMOTE_BUILD_AUTO_START=1）';
        return { node, ok: false, reason: `${classified.reason}${hint}` };
      }
      try {
        await loginAndStartRemoteBuild(baseUrl, plan.adminEnvAbs, timeoutMs);
        const waited = await waitForRemoteBuildHealth(baseUrl, headers, {
          requestTimeoutMs: Math.min(timeoutMs, 5000),
          pollTimeoutMs: Number(options.pollTimeoutMs) || 15000,
          pollIntervalMs: Number(options.pollIntervalMs) || 1000,
        });
        if (!waited.ok) {
          return { node, ok: false, reason: `${classified.reason}；已尝试 --auto-start 拉起但健康检查未恢复 (HTTP ${waited.status || 'timeout'})` };
        }
        console.log(`[RemoteFirst] ${node.id}: 已通过 --auto-start 拉起 remote-build 插件并恢复健康`);
      } catch (err) {
        return { node, ok: false, reason: `${classified.reason}；--auto-start 拉起失败: ${err.message}` };
      }
    } else if (!hRes.ok) {
      return { node, ok: false, reason: `插件健康检查返回 HTTP ${hRes.status}` };
    }
    let probeJson = null;
    if (node.hostId) {
      const doProbe = async () => {
        const res = await fetch(`${baseUrl}/plugins/remote-build/api/hosts/${encodeURIComponent(node.hostId)}/probe`, {
          method: 'POST',
          headers,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) return { ok: false, status: res.status, json: null };
        return { ok: true, status: res.status, json: await res.json() };
      };
      let probed = await doProbe();
      if (!probed.ok) return { node, ok: false, reason: `主机 '${node.hostId}' 探测返回 HTTP ${probed.status}` };
      probeJson = probed.json;
      if (probeJson.reachable !== true && isContainerSshRefusedError(probeJson.error)) {
        const canAutoStartSsh = !options.checkOnly || isAutoStartEnabled({ autoStartFlag: Boolean(options.autoStart), env: options.env || process.env });
        if (canAutoStartSsh) {
          const started = await tryStartContainerSshPlugin(baseUrl, headers, node, options, timeoutMs);
          if (started.ok) {
            await new Promise((resolve) => setTimeout(resolve, 1500));
            probed = await doProbe();
            if (probed.ok && probed.json && probed.json.reachable === true) {
              probeJson = probed.json;
              console.log(`[RemoteFirst] ${node.id}: 检测到 SSH 端口未就绪，已自动启动 container-ssh 插件并恢复连通 (${started.via})`);
            }
          }
        }
      }
      if (probeJson.reachable !== true) {
        return { node, ok: false, reason: `主机 '${node.hostId}' 不可达: ${probeJson.error || 'unknown'}` };
      }
      const match = verifyProbeMatchesTags(probeJson, requiredTags);
      if (!match.ok) {
        const detail = match.reasons && match.reasons.length > 0 ? match.reasons.join('; ') : `实时能力不匹配标签 [${match.missing.join(', ')}]`;
        return { node, ok: false, reason: `${detail} (实际 os=${probeJson.os}/${probeJson.osId || '?'}, arch=${probeJson.arch}, libc=${probeJson.libc || '?'})` };
      }
    }
    return { node, ok: true, baseUrl, apiKey, probe: probeJson, reason: 'healthy' };
  } catch (err) {
    return { node, ok: false, reason: `连接失败: ${err.message}` };
  }
}

function tryParseLastJson(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch { /* fallthrough */ }
  // 兼容日志尾部混入 JSON 的情况：从后向前尝试候选 '{'
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line.startsWith('{') && !line.startsWith('[')) continue;
    try {
      return JSON.parse(line);
    } catch { /* ignore */ }
  }
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try {
      return JSON.parse(raw.slice(first, last + 1));
    } catch { /* ignore */ }
  }
  return null;
}

function summarizeJob(job) {
  if (!job || typeof job !== 'object') return null;
  return {
    jobId: job.jobId || job.id || null,
    state: job.state || null,
    exitCode: job.exitCode ?? null,
    totalElapsedMs: job.totalElapsedMs ?? job.elapsedMs ?? null,
    durationByPhase: job.durationByPhase || null,
    sourceDigest: job.sourceDigest || null,
    toolchainInfo: job.toolchainInfo || null,
    errorClass: job.errorClass || null,
    logRef: job.logRef || null,
  };
}

function runLwtRbCaptured(lwtRb, args, env, maxTailBytes = 64 * 1024) {
  return new Promise((resolve) => {
    let settled = false;
    let outBuf = Buffer.alloc(0);
    let errBuf = Buffer.alloc(0);
    const appendTail = (buf, chunk) => {
      const next = Buffer.concat([buf, chunk]);
      return next.length > maxTailBytes ? next.subarray(next.length - maxTailBytes) : next;
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child;
    try {
      child = spawn(lwtRb, args, { env, stdio: ['inherit', 'pipe', 'pipe'] });
    } catch (err) {
      finish({ status: EXIT_REMOTE_FAILED, stdoutTail: '', stderrTail: err.message, error: err.message });
      return;
    }
    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        try { process.stdout.write(chunk); } catch { /* ignore */ }
        outBuf = appendTail(outBuf, chunk);
      });
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        try { process.stderr.write(chunk); } catch { /* ignore */ }
        errBuf = appendTail(errBuf, chunk);
      });
    }
    child.on('error', (err) => {
      finish({
        status: EXIT_REMOTE_FAILED,
        stdoutTail: outBuf.toString('utf8'),
        stderrTail: `${errBuf.toString('utf8')}\n${err.message}`.trim(),
        error: err.message,
      });
    });
    child.on('close', (code, signal) => {
      finish({
        status: code ?? EXIT_REMOTE_FAILED,
        signal: signal || null,
        stdoutTail: outBuf.toString('utf8'),
        stderrTail: errBuf.toString('utf8'),
        error: null,
      });
    });
  });
}

let activeAudit = null;

async function main() {
  const mainStartMs = Date.now();
  const argv = process.argv.slice(2);
  const opts = parseArgs(argv);
  const afterParseMs = Date.now();

  const audit = createAuditSession({
    kind: 'build',
    script: 'scripts/build-remote-first.mjs',
    argv,
    env: process.env,
    noAudit: Boolean(opts.noAudit) || opts.dryRun,
    repoRoot: REPO_ROOT,
    maxRuns: process.env.LWT_REMOTE_AUDIT_MAX_RUNS ? Number(process.env.LWT_REMOTE_AUDIT_MAX_RUNS) : undefined,
    maxAgeDays: process.env.LWT_REMOTE_AUDIT_MAX_AGE_DAYS ? Number(process.env.LWT_REMOTE_AUDIT_MAX_AGE_DAYS) : undefined,
  });
  activeAudit = audit;
  audit.start();
  audit.recordPhase('parse', afterParseMs - mainStartMs, 'ok', mainStartMs);

  const cfg = loadBuildNodesConfig(opts.configPath);
  const overrideOrder = opts.priority
    ? opts.priority.split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  const requiredTags = opts.requireTags
    ? opts.requireTags.split(',').map((s) => s.trim()).filter(Boolean)
    : [];

  let candidates = filterNodesByRequiredTags(sortBuildNodesByPriority(cfg.nodes, overrideOrder), requiredTags);
  if (opts.node) {
    candidates = candidates.filter((n) => n.id.toLowerCase() === opts.node.toLowerCase());
    if (candidates.length === 0) {
      throw new Error(`未找到已启用且满足标签的节点 '${opts.node}'`);
    }
  }

  if (opts.dryRun) {
    console.log('[RemoteFirst] DryRun 优先级顺序:', candidates.map((n) => `${n.id}(p=${n.priority})`).join(' -> ') || '(无匹配节点)');
    return;
  }

  const probeStartMs = Date.now();
  const probeResults = [];
  for (const node of candidates) {
    const res = await probeNode(node, 8000, requiredTags, { autoStart: opts.autoStart, checkOnly: opts.checkOnly });
    probeResults.push(res);
    const meta = res.probe ? ` [${res.probe.os}/${res.probe.osId || '?'} ${res.probe.arch} ${res.probe.libc || '?'}]` : '';
    console.log(`[RemoteFirst] 探测 ${node.id} (priority=${node.priority}): ${res.ok ? `OK${meta}` : `UNAVAILABLE (${res.reason})`}`);
    if (res.ok && !opts.checkOnly) break;
  }
  const probeDurationMs = Date.now() - probeStartMs;
  audit.recordPhase('probe', probeDurationMs, probeResults.some((r) => r.ok) ? 'ok' : 'failed', probeStartMs);

  const decision = evaluateRemoteBuildGate({
    probeResults,
    allowLocal: opts.allowLocal,
    localReason: opts.localReason,
  });

  const selectedProbe = decision.selectedNode
    ? probeResults.find((r) => r.node && r.node.id === decision.selectedNode.id)
    : null;
  audit.setNodeSelection({
    priority: candidates.map((n) => n.id),
    attempts: probeResults,
    selectedNodeId: decision.selectedNode?.id || null,
    selectedNode: decision.selectedNode || null,
    baseUrl: selectedProbe?.baseUrl || null,
    probe: selectedProbe?.probe || null,
  });

  if (decision.decision === 'block_ask_user') {
    audit.setResult({
      ok: false,
      decision: decision.decision,
      exitCode: decision.exitCode,
      lwtRbExitCode: null,
      status: 'blocked',
      errorClass: 'infra_unavailable',
      errorSummary: decision.message,
    });
    audit.finalize();
    console.error(`[RemoteFirst] ❌ ${decision.message}`);
    process.exit(decision.exitCode);
  }

  console.log(`[RemoteFirst] ✅ ${decision.message}`);
  if (opts.checkOnly) {
    const auditOut = audit.finalize({
      result: {
        ok: true,
        decision: decision.decision,
        exitCode: EXIT_OK,
        lwtRbExitCode: null,
        status: 'success',
        errorClass: 'none',
        errorSummary: '',
      },
    });
    console.log(JSON.stringify({
      decision: decision.decision,
      selectedNodeId: decision.selectedNode?.id || null,
      attempts: decision.attempts.map((a) => ({ id: a.node.id, priority: a.node.priority, ok: a.ok, reason: a.reason })),
      auditPath: auditOut && auditOut.auditPath ? auditOut.auditPath : null,
    }, null, 2));
    return;
  }

  if (decision.decision === 'local') {
    console.log('[RemoteFirst] 执行显式授权的本地快速门禁 (node scripts/verify-fast.mjs)...');
    const locStartMs = Date.now();
    const loc = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'verify-fast.mjs')], { stdio: 'inherit' });
    const locStatus = loc.status || EXIT_OK;
    audit.recordPhase('local-fallback', Date.now() - locStartMs, locStatus === EXIT_OK ? 'ok' : 'failed', locStartMs);
    audit.setResult({
      ok: locStatus === EXIT_OK,
      decision: 'local',
      exitCode: locStatus,
      lwtRbExitCode: null,
      status: locStatus === EXIT_OK ? 'success' : 'failed',
      errorClass: locStatus === EXIT_OK ? 'none' : 'preflight_error',
      errorSummary: locStatus === EXIT_OK ? '' : `verify-fast exited with ${locStatus}`,
    });
    audit.finalize();
    process.exit(locStatus);
  }

  const chosen = decision.selectedNode;
  const chosenProbe = selectedProbe || probeResults.find((r) => r.node.id === chosen.id);
  const mode = opts.mode || chosen.mode || 'git_patch';
  if (!fs.existsSync(opts.lwtRb)) {
    throw new Error(`未找到 lwt-rb CLI: ${opts.lwtRb}`);
  }
  const args = ['build', '--project', chosen.projectId, '--mode', mode, '--dir', opts.dir, '--wait', String(opts.waitSec)];
  if (opts.ref) args.push('--ref', opts.ref);
  if (opts.idempotencyKey) args.push('--idempotency-key', opts.idempotencyKey);

  console.log(`[RemoteFirst] 触发远端构建: node=${chosen.id} project=${chosen.projectId} mode=${mode}`);
  const dispatchStartMs = Date.now();
  const run = await runLwtRbCaptured(opts.lwtRb, args, {
    ...process.env,
    LWT_URL: chosenProbe.baseUrl,
    LWT_API_KEY: chosenProbe.apiKey,
  });
  const dispatchDurationMs = Date.now() - dispatchStartMs;
  const lwtRbExitCode = run.status ?? EXIT_REMOTE_FAILED;
  audit.recordPhase('dispatch', dispatchDurationMs, lwtRbExitCode === EXIT_OK ? 'ok' : 'failed', dispatchStartMs);

  const outTail = redactSensitiveText(run.stdoutTail || '');
  const errTail = redactSensitiveText(run.stderrTail || '');
  audit.appendLog(`${outTail}\n${errTail}`.trim());

  const parsedJob = tryParseLastJson(run.stdoutTail || '');
  if (parsedJob && typeof parsedJob === 'object') {
    const jobSummary = summarizeJob(parsedJob);
    if (jobSummary) audit.setJob(jobSummary);
    const artifacts = Array.isArray(parsedJob.artifacts) ? parsedJob.artifacts : null;
    if (opts.verifyArtifacts) {
      if (artifacts && artifacts.length > 0) {
        audit.setArtifacts(verifyArtifactSha256(artifacts, { baseDir: opts.dir }));
      } else {
        audit.addWarning('verify_artifacts_requested_but_manifest_missing');
      }
    } else if (artifacts) {
      audit.setArtifacts(artifacts);
    }
  } else if (opts.verifyArtifacts) {
    audit.addWarning('verify_artifacts_requested_but_lwt_rb_output_not_json');
  }

  const errorSummary = lwtRbExitCode === EXIT_OK
    ? ''
    : (parsedJob?.errorClass ? `${parsedJob.errorClass}: ${errTail.slice(-500)}` : errTail.slice(-500) || `lwt-rb exited with ${lwtRbExitCode}`);
  audit.setResult({
    ok: lwtRbExitCode === EXIT_OK,
    decision: 'remote',
    exitCode: lwtRbExitCode,
    lwtRbExitCode,
    status: lwtRbExitCode === EXIT_OK ? 'success' : 'failed',
    errorClass: parsedJob?.errorClass || (lwtRbExitCode === EXIT_OK ? 'none' : 'compile_error'),
    errorSummary,
  });
  audit.finalize();
  process.exit(lwtRbExitCode);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    try {
      if (activeAudit) {
        activeAudit.addError(err && err.message ? err.message : String(err));
        activeAudit.setResult({
          ok: false,
          decision: null,
          exitCode: EXIT_REMOTE_FAILED,
          lwtRbExitCode: null,
          status: 'failed',
          errorClass: 'preflight_error',
          errorSummary: err && err.message ? err.message : String(err),
        });
        activeAudit.finalize();
      }
    } catch { /* ignore audit errors */ }
    console.error(`[RemoteFirst] ❌ ${err.message}`);
    process.exit(EXIT_REMOTE_FAILED);
  });
}
