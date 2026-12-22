#!/usr/bin/env node
/**
 * 一键启用远程 LWT 节点的 ACP-HTTP 远程 Agent（零外部依赖，兼容 Linux / macOS / Windows）。
 *
 * 流程：
 *  1. 登录目标 LWT（POST /api/Auth/Login）；
 *  2. 通过 agents-hub 查询/安装 Agent，并经 SSH 在容器内定位实际二进制绝对路径；
 *  3. 启动并配置 acp-http（binary / enabled / publicEndpointUrl / authEnvName）；
 *  4. 通过 SSH 读取容器内 acp-http secrets.json 的 bearerToken（不回显），
 *     幂等写入 env/.env.<target>.<node>.agent 的 ACP 章节（0600，保留原有字段）；
 *  5. 探针验收 Ingress plugin_bearer：缺失/伪造/lwt_live_/有效 token 四组校验，输出 JSON 报告。
 *
 * 用法：
 *   node scripts/setup-remote-acp.mjs --node 77 --dry-run
 *   node scripts/setup-remote-acp.mjs --node 77
 *   node scripts/setup-remote-acp.mjs --env env/.env.prodfordev.70 --agent codex
 *   可选：--agent-env <path> --skip-install --skip-probe --help
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseEnvFile } from './hot-update-bundle.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ACP_SECTION_MARKER = '# === ACP-HTTP 远程 Agent 配置 ===';
const ACP_REMOTE_CWD = '/data/lwt/works';
const ACP_SECRETS_REMOTE_PATH = '/app/data/plugins_data/volumes/acp-http/state/secrets.json';
const SUPPORTED_AGENTS = ['claude', 'codex', 'agy'];

function printHelp() {
  console.log(`用法: node scripts/setup-remote-acp.mjs [选项]

选项:
  --node <70|71|77>      目标 ProdForDev/Dev 节点号（自动推导 env/.env.prodfordev.<node> 与 .agent）
  --env <path>           显式指定节点 env 文件路径（与 --node 二选一）
  --agent <name>         目标 Agent：claude | codex | agy（默认 claude）
  --agent-env <path>     显式指定 .agent 文件路径（默认 <env 路径>.agent）
  --dry-run              仅输出 JSON 执行计划，不发起网络请求/SSH/本地写入
  --skip-install         跳过 agents-hub 安装步骤
  --skip-ssh             跳过 container-ssh 依赖安装与启动
  --skip-probe           跳过 Ingress plugin_bearer 探针验收
  --ssh-port <port>      容器内 container-ssh 映射端口（默认 2222，写入 EXTRA_PORTS）
  --help                 显示本帮助`);
}

function requireArgValue(argv, i, flag) {
  if (i + 1 >= argv.length || !argv[i + 1]) throw new Error(`参数 ${flag} 缺少取值`);
  return argv[i + 1];
}

export function parseArgs(argv) {
  const opts = {
    node: '',
    envFile: '',
    agent: 'claude',
    agentEnv: '',
    dryRun: false,
    skipInstall: false,
    skipSsh: false,
    skipProbe: false,
    sshPort: 2222,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--node') opts.node = requireArgValue(argv, i++, a);
    else if (a === '--env') opts.envFile = requireArgValue(argv, i++, a);
    else if (a === '--agent') opts.agent = requireArgValue(argv, i++, a);
    else if (a === '--agent-env') opts.agentEnv = requireArgValue(argv, i++, a);
    else if (a === '--ssh-port') {
      const raw = Number(requireArgValue(argv, i++, a));
      if (!Number.isInteger(raw) || raw < 1 || raw > 65535) {
        throw new Error(`非法 --ssh-port 端口: ${raw}（需为 1..65535 整数）`);
      }
      opts.sshPort = raw;
    }
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--skip-install') opts.skipInstall = true;
    else if (a === '--skip-ssh') opts.skipSsh = true;
    else if (a === '--skip-probe') opts.skipProbe = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`未知参数: ${a}`);
  }
  opts.agent = String(opts.agent || 'claude').trim().toLowerCase();
  if (!SUPPORTED_AGENTS.includes(opts.agent)) {
    throw new Error(`不支持的 --agent: ${opts.agent}（仅支持 ${SUPPORTED_AGENTS.join(' | ')}）`);
  }
  if (!opts.help && !opts.node && !opts.envFile) {
    throw new Error('请指定 --node <70|71|77> 或 --env <path>');
  }
  return opts;
}

export function resolveNodeEnvRel(opts) {
  if (opts.envFile) return opts.envFile;
  const node = String(opts.node || '').trim();
  if (!node) throw new Error('缺少 --node 或 --env');
  const candidates = [`env/.env.prodfordev.${node}`, `env/.env.dev.${node}`];
  for (const rel of candidates) {
    if (fs.existsSync(path.resolve(REPO_ROOT, rel))) return rel;
  }
  return candidates[0];
}

export function resolveAgentEnvRel(opts, envRel) {
  if (opts.agentEnv) return opts.agentEnv;
  const abs = path.resolve(REPO_ROOT, envRel);
  return `${abs}.agent`;
}

export function extractNodeNumber(opts, envRel) {
  if (/^\d+$/.test(String(opts.node || '').trim())) return String(opts.node).trim();
  const m = String(envRel || '').match(/\.(\d+)(?:\.agent)?$/);
  return m ? m[1] : '70';
}

export function resolveBaseUrl(env) {
  const host = env.DEPLOY_HOST || '127.0.0.1';
  const port = env.WEB_PORT || '5272';
  const raw = env.WEB_BASE_URL || `http://${host}:${port}`;
  return raw.replace(/\/+$/, '');
}

export function resolveContainerName(env) {
  const raw = String(env.DOCKER_CONTAINER_NAME || '').trim() || 'linuxwebtool-prodfordev';
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(raw)) throw new Error(`非法容器名: ${raw}`);
  return raw;
}

export function maskToken(token) {
  const s = String(token || '');
  if (!s) return { length: 0, preview: '' };
  return { length: s.length, preview: `${s.slice(0, 8)}...` };
}

function withSshAuth(env, fn) {
  const cleanupPaths = [];
  try {
    let sshArgs;
    let sshEnv = process.env;
    if (env?._PRIVATE_KEY) {
      const keyPath = path.join(os.tmpdir(), `lwt-acp-key-${process.pid}-${Date.now()}`);
      fs.writeFileSync(keyPath, env._PRIVATE_KEY, { mode: 0o600 });
      try { fs.chmodSync(keyPath, 0o600); } catch { /* best-effort */ }
      cleanupPaths.push(keyPath);
      sshArgs = [
        '-i', keyPath, '-p', env.DEPLOY_PORT || '22',
        '-o', 'StrictHostKeyChecking=no', '-o', 'ConnectTimeout=15',
        `${env.DEPLOY_USER || 'root'}@${env.DEPLOY_HOST}`,
      ];
    } else {
      const pw = String(env?.DEPLOY_SSH_PASSWORD || '');
      if (!pw) throw new Error('环境文件缺少 SSH 私钥或 DEPLOY_SSH_PASSWORD');
      const askPath = path.join(os.tmpdir(), `lwt-acp-askpass-${process.pid}-${Date.now()}.sh`);
      fs.writeFileSync(askPath, '#!/bin/sh\nprintf "%s\\n" "$LWT_SSH_PW"\n', { mode: 0o700 });
      try { fs.chmodSync(askPath, 0o700); } catch { /* best-effort */ }
      cleanupPaths.push(askPath);
      sshEnv = {
        ...process.env,
        LWT_SSH_PW: pw,
        SSH_ASKPASS: askPath,
        SSH_ASKPASS_REQUIRE: 'force',
        DISPLAY: process.env.DISPLAY || ':0',
      };
      sshArgs = [
        '-p', env.DEPLOY_PORT || '22',
        '-o', 'StrictHostKeyChecking=no',
        '-o', 'UserKnownHostsFile=/dev/null',
        '-o', 'PubkeyAuthentication=no',
        '-o', 'PreferredAuthentications=password,keyboard-interactive',
        '-o', 'NumberOfPasswordPrompts=1',
        '-o', 'ConnectTimeout=15',
        `${env.DEPLOY_USER || 'root'}@${env.DEPLOY_HOST}`,
      ];
    }
    return fn(sshArgs, sshEnv);
  } finally {
    for (const p of cleanupPaths) {
      try { fs.rmSync(p, { force: true }); } catch { /* best-effort */ }
    }
  }
}

function sshExec(env, containerName, shellCmd) {
  const remoteCmd = `docker exec -i ${containerName} sh -s`;
  return withSshAuth(env, (sshArgs, sshEnv) => {
    const res = spawnSync('ssh', [...sshArgs, remoteCmd], {
      input: shellCmd + '\n',
      encoding: 'utf8',
      env: sshEnv,
      timeout: 30000,
    });
    return {
      status: res.status ?? -1,
      stdout: String(res.stdout || '').trim(),
      stderr: String(res.stderr || '').trim(),
    };
  });
}

async function requestJson(url, options = {}, expectJson = true) {
  const res = await fetch(url, { signal: AbortSignal.timeout(options.timeoutMs || 30000), ...options });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
  if (!res.ok) {
    const msg = (json && (json.message || json.Message || json.error)) || text || `HTTP ${res.status}`;
    const err = new Error(`${url} failed (${res.status}): ${String(msg).slice(0, 400)}`);
    err.status = res.status;
    err.body = json;
    throw err;
  }
  return expectJson ? json : { status: res.status, text, json };
}

async function login(baseUrl, env) {
  const userName = env.WEB_ADMIN_USER || 'admin';
  const password = env.WEB_ADMIN_PASSWORD || '';
  if (!password) throw new Error('环境文件缺少 WEB_ADMIN_PASSWORD');
  const data = await requestJson(`${baseUrl}/api/Auth/Login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userName, password }),
  });
  const token = data?.token || data?.Token;
  if (!token) throw new Error('登录响应缺少 token');
  return token;
}

async function ensureAgentInstalled({ baseUrl, adminHeaders, agent, skipInstall, log }) {
  let list;
  try {
    list = await requestJson(`${baseUrl}/plugins/agents-hub/agents`, { headers: adminHeaders });
  } catch (err) {
    if (skipInstall) {
      log(`agents-hub 查询失败但已指定 --skip-install，继续: ${err.message}`);
      return { queried: false, installed: null, installedNow: false, status: null };
    }
    throw err;
  }
  const agents = Array.isArray(list?.agents) ? list.agents : [];
  let status = agents.find((a) => String(a.id).toLowerCase() === agent) || null;
  if (!status) throw new Error(`agents-hub 未找到 Agent: ${agent}`);
  let installedNow = false;
  if (status.installed !== true) {
    if (skipInstall) {
      log(`Agent '${agent}' 未安装，但已指定 --skip-install，跳过安装`);
      return { queried: true, installed: false, installedNow: false, status };
    }
    log(`Agent '${agent}' 未安装，启用 agents-hub 写入并触发安装...`);
    await requestJson(`${baseUrl}/plugins/agents-hub/config`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ allowWrites: true, confirm: true }),
    });
    const started = await requestJson(`${baseUrl}/plugins/agents-hub/agents/${agent}/install`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    const jobId = started?.jobId || started?.job;
    if (!jobId) throw new Error('agents-hub 安装响应缺少 jobId');
    log(`已创建安装任务 jobId=${jobId}，轮询任务状态...`);
    const deadline = Date.now() + 180000;
    let job = null;
    while (Date.now() < deadline) {
      const res = await requestJson(`${baseUrl}/plugins/agents-hub/jobs/${encodeURIComponent(jobId)}`, {
        headers: adminHeaders,
      });
      job = res?.job || null;
      const state = String(job?.state || '').toLowerCase();
      if (state === 'succeeded') break;
      if (['failed', 'cancelled', 'interrupted'].includes(state)) {
        throw new Error(`agents-hub 安装任务失败 (${state}): ${job?.error || job?.message || '未知错误'}`);
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!job || String(job.state).toLowerCase() !== 'succeeded') {
      throw new Error('agents-hub 安装任务轮询超时 (180s)');
    }
    installedNow = true;
    const refreshed = await requestJson(`${baseUrl}/plugins/agents-hub/agents?refresh=1`, { headers: adminHeaders });
    const agentsAfter = Array.isArray(refreshed?.agents) ? refreshed.agents : [];
    status = agentsAfter.find((a) => String(a.id).toLowerCase() === agent) || status;
  }
  return { queried: true, installed: status?.installed === true, installedNow, status };
}

function locateAgentBinaryViaSsh(env, containerName, agent, statusPath) {
  const cmd = [
    `for c in /opt/node/bin/${agent} /usr/local/bin/${agent} /usr/bin/${agent} "$HOME/.local/bin/${agent}"; do`,
    '  if [ -x "$c" ]; then echo "$c"; exit 0; fi',
    'done',
    `p=$(command -v ${agent} 2>/dev/null || true)`,
    'if [ -n "$p" ] && [ -x "$p" ]; then echo "$p"; exit 0; fi',
    'exit 1',
  ].join('\n');
  const res = sshExec(env, containerName, cmd);
  const firstLine = res.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('/'))[0] || '';
  if (res.status === 0 && firstLine) return { path: firstLine, source: 'ssh' };
  if (statusPath && String(statusPath).startsWith('/')) {
    return { path: String(statusPath), source: 'agents-hub-status' };
  }
  throw new Error(`无法在容器 ${containerName} 内定位 Agent '${agent}' 二进制路径`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ensureContainerSshRunning({ baseUrl, adminHeaders, log }) {
  const plugin = await requestJson(`${baseUrl}/api/Plugins/container-ssh`, { headers: adminHeaders });
  const state = plugin?.state ?? plugin?.State;
  const isRunning = state === 2 || String(state).toLowerCase() === 'running';
  if (!isRunning) {
    log(`container-ssh 当前状态=${state}，调用 Start...`);
    await requestJson(`${baseUrl}/api/Plugins/container-ssh/Start`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    await sleep(1500);
  }
  let status = await requestJson(`${baseUrl}/plugins/container-ssh/api/v1/status`, { headers: adminHeaders });
  let installedNow = false;
  if (!status?.runtime?.sshdInstalled) {
    log('container-ssh 未检测到 openssh-server，触发 install...');
    try {
      await requestJson(`${baseUrl}/plugins/container-ssh/api/v1/install`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
        timeoutMs: 120000,
      });
    } catch (err) {
      if (err?.status !== 409) throw err;
      log('container-ssh 已有安装任务进行中，继续轮询...');
    }
    installedNow = true;
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      await sleep(2000);
      status = await requestJson(`${baseUrl}/plugins/container-ssh/api/v1/status`, { headers: adminHeaders });
      if (status?.runtime?.sshdInstalled) break;
    }
    if (!status?.runtime?.sshdInstalled) {
      throw new Error('container-ssh openssh-server 安装超时');
    }
  }
  if (!status?.runtime?.running) {
    log('启动 container-ssh sshd...');
    await requestJson(`${baseUrl}/plugins/container-ssh/api/v1/start`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    await sleep(1000);
    status = await requestJson(`${baseUrl}/plugins/container-ssh/api/v1/status`, { headers: adminHeaders });
  }
  log(`container-ssh sshd 就绪 (running=${Boolean(status?.runtime?.running)}, pid=${status?.runtime?.pid || 0})`);
  return {
    sshdInstalled: Boolean(status?.runtime?.sshdInstalled),
    installedNow,
    running: Boolean(status?.runtime?.running),
    pid: status?.runtime?.pid || 0,
  };
}

async function ensureAcpHttpRunning({ baseUrl, adminHeaders, log }) {
  const plugin = await requestJson(`${baseUrl}/api/Plugins/acp-http`, { headers: adminHeaders });
  const state = plugin?.state ?? plugin?.State;
  const isRunning = state === 2 || String(state).toLowerCase() === 'running';
  if (isRunning) {
    log('acp-http 已在运行');
    return { wasRunning: true, started: false };
  }
  log(`acp-http 当前状态=${state}，调用 Start...`);
  await requestJson(`${baseUrl}/api/Plugins/acp-http/Start`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({}),
  });
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    const after = await requestJson(`${baseUrl}/api/Plugins/acp-http`, { headers: adminHeaders });
    const s = after?.state ?? after?.State;
    if (s === 2 || String(s).toLowerCase() === 'running') return { wasRunning: false, started: true };
    await new Promise((r) => setTimeout(r, 800));
  }
  throw new Error('acp-http 启动超时 (25s)');
}

function buildNextAcpConfig(current, { agent, binary, baseUrl, tokenEnvName }) {
  const cfg = current && typeof current === 'object' ? { ...current } : {};
  const agents = Array.isArray(cfg.agents) ? cfg.agents.map((a) => ({ ...a })) : [];
  const idx = agents.findIndex((a) => String(a.id).toLowerCase() === agent || String(a.kind).toLowerCase() === agent);
  if (idx >= 0) {
    agents[idx] = { ...agents[idx], binary, enabled: true };
  } else {
    agents.push({ id: agent, backend: 'cli-direct', kind: agent, binary, enabled: true });
  }
  return {
    defaultAgent: cfg.defaultAgent || 'claude',
    allowedRoots: Array.isArray(cfg.allowedRoots) && cfg.allowedRoots.length ? cfg.allowedRoots : [ACP_REMOTE_CWD],
    requestTimeoutSeconds: Number(cfg.requestTimeoutSeconds) > 0 ? Number(cfg.requestTimeoutSeconds) : 300,
    maxResponseBytes: Number(cfg.maxResponseBytes) > 0 ? Number(cfg.maxResponseBytes) : 8 * 1024 * 1024,
    publicEndpointUrl: `${baseUrl}/plugins/acp-http/acp`,
    authEnvName: tokenEnvName,
    defaultRemoteCwd: cfg.defaultRemoteCwd || ACP_REMOTE_CWD,
    ...(cfg.ephemeralConfigEnabled !== undefined ? { ephemeralConfigEnabled: cfg.ephemeralConfigEnabled } : {}),
    ...(cfg.maxConcurrentEphemeral !== undefined ? { maxConcurrentEphemeral: cfg.maxConcurrentEphemeral } : {}),
    agents,
  };
}

async function configureAcpHttp({ baseUrl, adminHeaders, agent, binary, tokenEnvName, log }) {
  let current = {};
  try {
    const res = await requestJson(`${baseUrl}/plugins/acp-http/api/v1/config`, { headers: adminHeaders });
    current = res?.config || {};
  } catch (err) {
    log(`读取 acp-http 现有配置失败，将使用默认配置骨架: ${err.message}`);
  }
  const next = buildNextAcpConfig(current, { agent, binary, baseUrl, tokenEnvName });
  await requestJson(`${baseUrl}/plugins/acp-http/api/v1/config`, {
    method: 'PUT',
    headers: adminHeaders,
    body: JSON.stringify(next),
  });
  return next;
}

function readAcpBearerTokenViaSsh(env, containerName, log) {
  let res = sshExec(env, containerName, `cat ${ACP_SECRETS_REMOTE_PATH} 2>/dev/null`);
  if (res.status !== 0 || !res.stdout) {
    const find = sshExec(env, containerName, 'find /app/data/plugins_data/volumes/acp-http -maxdepth 3 -name secrets.json 2>/dev/null | head -n 1');
    const alt = find.stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('/'));
    if (alt) {
      log('使用备用路径读取 acp-http secrets.json');
      res = sshExec(env, containerName, `cat ${alt} 2>/dev/null`);
    }
  }
  if (res.status !== 0 || !res.stdout) {
    throw new Error('无法通过 SSH 读取容器内 acp-http secrets.json');
  }
  let parsed;
  const jsonMatch = res.stdout.match(/\{[^{}]*"bearerToken"[^{}]*\}/);
  try { parsed = JSON.parse(jsonMatch ? jsonMatch[0] : res.stdout); } catch { throw new Error('acp-http secrets.json 解析失败'); }
  const token = String(parsed?.bearerToken || '').trim();
  if (!token) throw new Error('acp-http secrets.json 缺少 bearerToken');
  return token;
}

export function buildAcpSectionLines({ endpointUrl, agent, tokenEnvName, token, deployHost, sshPort = 2222 }) {
  const extraPorts = deployHost ? `${deployHost}:${sshPort}:${sshPort}` : `127.0.0.1:${sshPort}:${sshPort}`;
  return [
    ACP_SECTION_MARKER,
    `ACP_ENDPOINT_URL=${endpointUrl}`,
    `ACP_AGENT=${agent}`,
    `ACP_REMOTE_CWD=${ACP_REMOTE_CWD}`,
    `EXTRA_PORTS=${extraPorts}`,
    `ACP_AUTH_ENV=${tokenEnvName}`,
    `${tokenEnvName}=${token}`,
  ];
}

export function upsertAcpSection(existingContent, sectionLines) {
  const lines = String(existingContent || '').replace(/\r\n?/g, '\n').split('\n');
  const managedKeys = new Set(['ACP_ENDPOINT_URL', 'ACP_AGENT', 'ACP_REMOTE_CWD', 'EXTRA_PORTS', 'ACP_AUTH_ENV']);
  const kept = [];
  let inSection = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === ACP_SECTION_MARKER) {
      inSection = true;
      continue;
    }
    if (inSection) {
      if (/^# === .* ===\s*$/.test(trimmed)) {
        inSection = false;
        kept.push(line);
      }
      continue;
    }
    const key = trimmed.includes('=') ? trimmed.slice(0, trimmed.indexOf('=')).trim() : '';
    if (managedKeys.has(key) || /^LWT_PROD\d+_ACP_TOKEN$/.test(key)) continue;
    kept.push(line);
  }
  // 去掉尾部多余空行，再追加 ACP 章节
  while (kept.length > 0 && kept[kept.length - 1].trim() === '') kept.pop();
  const out = [...kept];
  if (out.length > 0) out.push('');
  out.push(...sectionLines);
  return `${out.join('\n')}\n`;
}

function writeAgentEnvFile(agentEnvAbs, content, log) {
  const dir = path.dirname(agentEnvAbs);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const existed = fs.existsSync(agentEnvAbs);
  fs.writeFileSync(agentEnvAbs, content, { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(agentEnvAbs, 0o600); } catch { /* best-effort on non-POSIX */ }
  log(`${existed ? '已更新' : '已创建'} Agent env 文件（0600）: ${path.relative(REPO_ROOT, agentEnvAbs) || agentEnvAbs}`);
}

async function probeEndpoint(endpointUrl, validToken) {
  const initializeBody = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {},
  });
  const cases = [
    { name: 'missing_bearer', token: '', expectStatus: 401, expectJsonRpcError: false },
    { name: 'forged_bearer', token: 'lwt_acp_probe_forged_token_0000000000', expectStatus: 401, expectJsonRpcError: true },
    { name: 'invalid_lwt_live', token: 'lwt_live_probe_invalid_token_0000000000', expectStatus: 401, expectJsonRpcError: false },
    { name: 'valid_token', token: validToken, expectStatus: 200, expectJsonRpcError: false, expectInitializeResult: true },
  ];
  const results = [];
  for (const c of cases) {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (c.token) headers.Authorization = `Bearer ${c.token}`;
    let status = 0;
    let json = null;
    let text = '';
    try {
      const res = await fetch(endpointUrl, {
        method: 'POST',
        headers,
        body: initializeBody,
        signal: AbortSignal.timeout(20000),
      });
      status = res.status;
      text = await res.text();
      try { json = text ? JSON.parse(text) : null; } catch { /* ignore */ }
    } catch (err) {
      results.push({ case: c.name, pass: false, error: err.message, token: maskToken(c.token) });
      continue;
    }
    const hasJsonRpcError = Boolean(json && json.jsonrpc === '2.0' && json.error);
    const hasInitializeResult = Boolean(json && json.jsonrpc === '2.0' && json.result && json.result.protocolVersion !== undefined);
    let pass = status === c.expectStatus;
    if (c.expectJsonRpcError) pass = pass && hasJsonRpcError;
    if (c.expectInitializeResult) pass = pass && hasInitializeResult;
    results.push({
      case: c.name,
      pass,
      httpStatus: status,
      expectedStatus: c.expectStatus,
      jsonRpcError: hasJsonRpcError,
      initializeResult: hasInitializeResult,
      token: maskToken(c.token),
      bodyPreview: pass ? undefined : text.slice(0, 200),
    });
  }
  return results;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }
  const logs = [];
  const log = (msg) => logs.push(`[setup-remote-acp] ${msg}`);
  const redactLogs = (arr) => arr.map((l) => l.replace(/lwt_acp_[A-Za-z0-9_-]+/g, 'lwt_acp_[REDACTED]').replace(/lwt_live_[A-Za-z0-9_-]+/g, 'lwt_live_[REDACTED]'));

  const envRel = resolveNodeEnvRel(opts);
  const envAbs = path.resolve(REPO_ROOT, envRel);
  if (!fs.existsSync(envAbs)) throw new Error(`环境文件不存在: ${envAbs}`);
  const env = parseEnvFile(fs.readFileSync(envAbs, 'utf8'));
  const agentEnvAbs = path.resolve(REPO_ROOT, resolveAgentEnvRel(opts, envRel));
  const nodeNumber = extractNodeNumber(opts, envRel);
  const baseUrl = resolveBaseUrl(env);
  const containerName = resolveContainerName(env);
  const endpointUrl = `${baseUrl}/plugins/acp-http/acp`;
  const tokenEnvName = `LWT_PROD${nodeNumber}_ACP_TOKEN`;
  const deployHost = String(env.DEPLOY_HOST || '').trim();
  const extraPorts = `${deployHost || '127.0.0.1'}:${opts.sshPort}:${opts.sshPort}`;

  if (opts.dryRun) {
    const plan = {
      dryRun: true,
      node: nodeNumber,
      agent: opts.agent,
      envFile: path.relative(REPO_ROOT, envAbs),
      agentEnvFile: path.relative(REPO_ROOT, agentEnvAbs) || agentEnvAbs,
      agentEnvFileExists: fs.existsSync(agentEnvAbs),
      containerName,
      webBaseUrl: baseUrl,
      endpointUrl,
      sshPort: opts.sshPort,
      extraPorts,
      tokenEnvName,
      options: { skipInstall: opts.skipInstall, skipProbe: opts.skipProbe },
      steps: [
        { step: 1, action: 'login', method: 'POST', url: `${baseUrl}/api/Auth/Login` },
        {
          step: 2,
          action: 'ensure_agent_installed',
          method: 'GET',
          url: `${baseUrl}/plugins/agents-hub/agents`,
          agent: opts.agent,
          skipInstall: opts.skipInstall,
          installFlow: [
            { method: 'PUT', url: `${baseUrl}/plugins/agents-hub/config`, body: { allowWrites: true, confirm: true } },
            { method: 'POST', url: `${baseUrl}/plugins/agents-hub/agents/${opts.agent}/install` },
            { method: 'GET', url: `${baseUrl}/plugins/agents-hub/jobs/<jobId>` },
          ],
          locateBinaryViaSsh: { container: containerName, candidates: [`/opt/node/bin/${opts.agent}`, 'command -v'] },
        },
        {
          step: 3,
          action: 'start_and_configure_acp_http',
          statusUrl: `${baseUrl}/api/Plugins/acp-http`,
          startUrl: `${baseUrl}/api/Plugins/acp-http/Start`,
          configMethod: 'PUT',
          configUrl: `${baseUrl}/plugins/acp-http/api/v1/config`,
          configPatch: {
            agent: opts.agent,
            binary: `<resolved-absolute-path>`,
            enabled: true,
            publicEndpointUrl: endpointUrl,
            authEnvName: tokenEnvName,
          },
        },
        {
          step: 4,
          action: 'update_agent_env_file',
          readSecretsViaSsh: `${containerName}:${ACP_SECRETS_REMOTE_PATH}`,
          targetFile: path.relative(REPO_ROOT, agentEnvAbs) || agentEnvAbs,
          mode: '0600',
          sectionMarker: ACP_SECTION_MARKER,
          sectionKeys: ['ACP_ENDPOINT_URL', 'ACP_AGENT', 'ACP_REMOTE_CWD', 'EXTRA_PORTS', 'ACP_AUTH_ENV', tokenEnvName],
          preserveKeys: ['LWT_URL', 'LWT_API_KEY'],
        },
        {
          step: 5,
          action: opts.skipProbe ? 'probe_skipped' : 'probe_ingress_plugin_bearer',
          url: endpointUrl,
          cases: opts.skipProbe ? [] : ['missing_bearer->401', 'forged_bearer->401(jsonrpc error)', 'invalid_lwt_live->401', 'valid_token->200(initialize)'],
        },
      ],
    };
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  try {
    log(`目标: ${baseUrl} (container=${containerName}, agent=${opts.agent}, node=${nodeNumber})`);
    const adminToken = await login(baseUrl, env);
    const adminHeaders = {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
    };

    const installResult = await ensureAgentInstalled({
      baseUrl,
      adminHeaders,
      agent: opts.agent,
      skipInstall: opts.skipInstall,
      log,
    });
    const located = locateAgentBinaryViaSsh(env, containerName, opts.agent, installResult.status?.path || '');
    log(`已定位 Agent 二进制: ${located.path} (source=${located.source})`);

    let containerSsh = { skipped: true };
    if (!opts.skipSsh) {
      containerSsh = await ensureContainerSshRunning({ baseUrl, adminHeaders, log });
    } else {
      log('已指定 --skip-ssh，跳过 container-ssh 依赖安装与启动');
    }

    const acpState = await ensureAcpHttpRunning({ baseUrl, adminHeaders, log });
    const appliedConfig = await configureAcpHttp({
      baseUrl,
      adminHeaders,
      agent: opts.agent,
      binary: located.path,
      tokenEnvName,
      log,
    });
    log(`已写入 acp-http 配置: authEnvName=${tokenEnvName}, publicEndpointUrl=${appliedConfig.publicEndpointUrl}`);

    const bearerToken = readAcpBearerTokenViaSsh(env, containerName, log);
    log(`已读取 acp-http bearerToken (长度=${bearerToken.length}, 不回显明文)`);
    const existingContent = fs.existsSync(agentEnvAbs) ? fs.readFileSync(agentEnvAbs, 'utf8') : '';
    const sectionLines = buildAcpSectionLines({
      endpointUrl,
      agent: opts.agent,
      tokenEnvName,
      token: bearerToken,
      deployHost,
      sshPort: opts.sshPort,
    });
    const nextContent = upsertAcpSection(existingContent, sectionLines);
    writeAgentEnvFile(agentEnvAbs, nextContent, log);

    let probes = null;
    let probePassed = null;
    if (!opts.skipProbe) {
      probes = await probeEndpoint(endpointUrl, bearerToken);
      probePassed = probes.every((p) => p.pass === true);
      log(`探针验收: ${probePassed ? '全部通过' : '存在失败项'}`);
    } else {
      log('已指定 --skip-probe，跳过探针验收');
    }

    const report = {
      ok: probePassed !== false,
      node: nodeNumber,
      agent: opts.agent,
      envFile: path.relative(REPO_ROOT, envAbs),
      agentEnvFile: path.relative(REPO_ROOT, agentEnvAbs) || agentEnvAbs,
      agentEnvMode: '0600',
      containerName,
      webBaseUrl: baseUrl,
      endpointUrl,
      sshPort: opts.sshPort,
      extraPorts,
      tokenEnvName,
      agent: {
        installed: installResult.installed,
        installedNow: installResult.installedNow,
        binaryPath: located.path,
        binarySource: located.source,
      },
      containerSsh,
      acpHttp: {
        wasRunning: acpState.wasRunning,
        started: acpState.started,
        publicEndpointUrl: appliedConfig.publicEndpointUrl,
        authEnvName: appliedConfig.authEnvName,
        configuredBinary: located.path,
      },
      agentEnv: {
        acpSectionWritten: true,
        bearerToken: maskToken(bearerToken),
      },
      probe: opts.skipProbe ? { skipped: true } : { passed: probePassed, cases: probes },
      logs: redactLogs(logs),
    };
    console.log(JSON.stringify(report, null, 2));
    if (report.ok === false) process.exitCode = 1;
  } catch (err) {
    console.error(JSON.stringify({
      ok: false,
      error: err.message,
      logs: redactLogs(logs),
    }, null, 2));
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(JSON.stringify({ ok: false, error: err.message }, null, 2));
    process.exit(1);
  });
}
