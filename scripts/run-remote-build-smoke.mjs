#!/usr/bin/env node
/**
 * remote-build 快速编译测试脚本（零依赖 Node ESM）。
 *
 * 目标：一键验证一个或多个构建节点的 remote-build 可达性、工具链版本与最小编译能力，
 * 输出统一 JSON 报告 artifacts/remote-build-smoke/<runId>/report.json。
 *
 * 约束：
 *  - 仅使用只读 health/probe 与独立临时 smoke 项目（direct_tar + cachePreset none + remote_only），
 *    绝不复用或覆盖业务 projectId 的远端 src/ 或 cache/；
 *  - 凭据仅在内存中读取 LWT_URL / LWT_API_KEY，绝不打印或落盘；
 *  - 本地不执行 dotnet build / go build / docker build 等构建命令（构建只在远端作业中执行）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseEnvFile } from './hot-update-bundle.mjs';
import {
  EXIT_ASK_USER_LOCAL,
  classifyHealthFailure,
  loadBuildNodesConfig,
  sortBuildNodesByPriority,
} from './build-remote-first.mjs';
import {
  createAuditSession,
  generateRunId,
  redactObject,
  redactSensitiveText,
  summarizeProbe,
} from './remote-build-audit.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_CONFIG = path.join(REPO_ROOT, 'scripts', 'remote-build-nodes.json');
const DEFAULT_LWT_RB = path.join(REPO_ROOT, 'plugins', 'remote-build', 'lwt-rb');
const DEFAULT_OUT_ROOT = path.join(REPO_ROOT, 'artifacts', 'remote-build-smoke');

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;
export const EXIT_ALL_UNAVAILABLE = EXIT_ASK_USER_LOCAL;

const SMOKE_SH = `#!/bin/sh
set +e
TMP="$LWT_JOB_DIR/tmp"
mkdir -p "$TMP" "$LWT_OUT_DIR"
ITEMS=""
add_item() {
  name="$1"; status="$2"; detail="$3"
  detail=$(printf '%s' "$detail" | tr '\\n\\r\\t' '   ' | sed 's/\\\\/\\\\\\\\/g; s/"/\\\\"/g' | cut -c1-240)
  if [ -n "$ITEMS" ]; then ITEMS="$ITEMS,"; fi
  ITEMS="$ITEMS{\\"name\\":\\"$name\\",\\"status\\":\\"$status\\",\\"elapsedMs\\":0,\\"detail\\":\\"$detail\\"}"
}
if command -v git >/dev/null 2>&1; then
  out=$(git --version 2>&1); [ $? -eq 0 ] && add_item git-version passed "$out" || add_item git-version failed "$out"
else add_item git-version skipped "tool_missing"; fi
if command -v go >/dev/null 2>&1; then
  printf 'package main\\nfunc main(){println("ok")}\\n' > "$TMP/main.go"
  out=$(cd "$TMP" && GOCACHE="$TMP/go-build" GO111MODULE=off go build -o "$TMP/hello-go" . 2>&1); rc=$?
  if [ $rc -eq 0 ] && [ -x "$TMP/hello-go" ]; then add_item go-build passed "ok"; else add_item go-build failed "$out"; fi
else add_item go-build skipped "tool_missing"; fi
if command -v node >/dev/null 2>&1; then
  printf 'console.log("ok");\\n' > "$TMP/smoke.js"
  out=$(node --check "$TMP/smoke.js" 2>&1); rc=$?
  if [ $rc -ne 0 ]; then add_item node-check failed "$out";
  else
    out2=$(node "$TMP/smoke.js" 2>&1); rc2=$?
    if [ $rc2 -eq 0 ]; then add_item node-check passed "$out2"; else add_item node-check failed "$out2"; fi
  fi
else add_item node-check skipped "tool_missing"; fi
if command -v gcc >/dev/null 2>&1; then
  printf '#include <stdio.h>\\nint main(void){puts("ok");return 0;}\\n' > "$TMP/main.c"
  out=$(gcc -o "$TMP/hello-c" "$TMP/main.c" 2>&1); rc=$?
  if [ $rc -eq 0 ] && [ -x "$TMP/hello-c" ]; then
    out2=$("$TMP/hello-c" 2>&1); [ $? -eq 0 ] && add_item gcc-build passed "$out2" || add_item gcc-build failed "$out2"
  else add_item gcc-build failed "$out"; fi
else add_item gcc-build skipped "tool_missing"; fi
if command -v dotnet >/dev/null 2>&1; then
  printf '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net10.0</TargetFramework><Nullable>disable</Nullable></PropertyGroup></Project>\\n' > "$TMP/smoke.csproj"
  printf 'using System;\\nclass Program { static void Main() { Console.WriteLine("ok"); } }\\n' > "$TMP/Program.cs"
  out=$(DOTNET_CLI_HOME="$TMP/dotnet" DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1 DOTNET_NOLOGO=1 dotnet build "$TMP/smoke.csproj" --no-restore -o "$TMP/dotnet-out" 2>&1); rc=$?
  if [ $rc -eq 0 ]; then add_item dotnet-build passed "ok";
  elif printf '%s' "$out" | grep -qiE 'restore|nuget|NETSDK1004|project.assets.json|packages'; then
    add_item dotnet-build skipped "probe_only: offline restore unavailable"
  else add_item dotnet-build failed "$out"; fi
else add_item dotnet-build skipped "tool_missing"; fi
if command -v python3 >/dev/null 2>&1; then
  out=$(python3 -c "print('ok')" 2>&1); [ $? -eq 0 ] && add_item python3-run passed "$out" || add_item python3-run failed "$out"
else add_item python3-run skipped "tool_missing"; fi
if command -v docker >/dev/null 2>&1; then
  out=$(docker version --format '{{.Server.Version}}' 2>&1); rc=$?
  if [ $rc -eq 0 ]; then add_item docker-daemon passed "$out"; else add_item docker-daemon skipped "daemon_unavailable: $out"; fi
else add_item docker-daemon skipped "tool_missing"; fi
for tool in tar gzip zstd rsync; do
  if command -v "$tool" >/dev/null 2>&1; then
    out=$("$tool" --version 2>&1 | head -n 1); add_item "$tool-version" passed "$out"
  else add_item "$tool-version" skipped "tool_missing"; fi
done
printf '{"schemaVersion":1,"checks":[%s]}\\n' "$ITEMS" > "$LWT_OUT_DIR/smoke-report.json"
echo "[SMOKE] DONE"
exit 0
`;

function parseArgs(argv) {
  const opts = {
    configPath: DEFAULT_CONFIG,
    lwtRb: DEFAULT_LWT_RB,
    nodes: [],
    all: false,
    dryRun: false,
    probeOnly: false,
    requireTools: [],
    out: '',
    timeoutSec: 120,
    noAudit: process.env.LWT_REMOTE_AUDIT === '0',
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--nodes') {
      const v = argv[++i];
      if (v === undefined) return { error: '--nodes 缺少节点列表' };
      opts.nodes = String(v).split(',').map((s) => s.trim()).filter(Boolean);
    } else if (a === '--all' || a === '--all-enabled') opts.all = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--probe-only') opts.probeOnly = true;
    else if (a === '--require') {
      const v = argv[++i];
      if (v === undefined) return { error: '--require 缺少工具列表' };
      opts.requireTools = String(v).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    } else if (a === '--out') {
      const v = argv[++i];
      if (!v) return { error: '--out 缺少路径' };
      opts.out = path.resolve(v);
    } else if (a === '--timeout') {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n <= 0) return { error: '--timeout 必须为正数（秒）' };
      opts.timeoutSec = Math.max(5, Math.floor(n));
    } else if (a === '--no-audit') opts.noAudit = true;
    else if (a === '--config') {
      const v = argv[++i];
      if (!v) return { error: '--config 缺少路径' };
      opts.configPath = path.resolve(v);
    } else if (a === '--lwt-rb') {
      const v = argv[++i];
      if (!v) return { error: '--lwt-rb 缺少路径' };
      opts.lwtRb = path.resolve(v);
    } else if (a === '--help' || a === '-h') {
      opts.help = true;
    } else if (a.startsWith('-')) {
      return { error: `未知参数: ${a}` };
    }
  }
  return opts;
}

export function planNodes(cfg, opts) {
  const allNodes = Array.isArray(cfg.nodes) ? cfg.nodes.slice() : [];
  let selected;
  if (opts.nodes && opts.nodes.length > 0) {
    const wanted = opts.nodes.map((s) => s.toLowerCase());
    const unknown = wanted.filter((id) => !allNodes.some((n) => String(n.id).toLowerCase() === id));
    if (unknown.length > 0) {
      const err = new Error(`未知节点: ${unknown.join(', ')}`);
      err.code = 'UNKNOWN_NODE';
      throw err;
    }
    selected = allNodes.filter((n) => wanted.includes(String(n.id).toLowerCase()));
    selected = sortBuildNodesByPriority(selected.map((n) => ({ ...n, enabled: true })));
  } else if (opts.all) {
    selected = sortBuildNodesByPriority(allNodes.map((n) => ({ ...n, enabled: true })));
  } else {
    selected = sortBuildNodesByPriority(allNodes);
  }
  return selected.map((n) => {
    const envFile = String(n.agentEnvFile || '');
    const envAbs = envFile ? path.resolve(REPO_ROOT, envFile) : '';
    return {
      nodeId: n.id,
      priority: n.priority,
      enabled: n.enabled !== false,
      hostId: n.hostId || null,
      projectId: n.projectId || null,
      mode: n.mode || 'git_patch',
      agentEnvFile: envFile,
      envFileExists: Boolean(envAbs) && fs.existsSync(envAbs),
      tags: Array.isArray(n.tags) ? n.tags : [],
      plannedStatus: n.enabled !== false ? (opts.probeOnly ? 'probe' : 'smoke') : 'skipped',
      reason: n.enabled !== false ? '' : 'node_disabled',
    };
  });
}

function loadAgentEndpoint(node) {
  const envFile = String(node.agentEnvFile || '');
  if (!envFile) return { ok: false, reason: 'agent env 文件未配置' };
  const abs = path.resolve(REPO_ROOT, envFile);
  if (!fs.existsSync(abs)) return { ok: false, reason: `缺少环境文件: ${envFile}` };
  let env;
  try {
    env = parseEnvFile(fs.readFileSync(abs, 'utf8'));
  } catch (err) {
    return { ok: false, reason: `读取环境文件失败: ${err.message}` };
  }
  const baseUrl = String(env.LWT_URL || '').replace(/\/+$/, '');
  const apiKey = String(env.LWT_API_KEY || '').trim();
  if (!baseUrl || !apiKey) return { ok: false, reason: `环境文件缺少 LWT_URL 或 LWT_API_KEY: ${envFile}` };
  return { ok: true, baseUrl, apiKey };
}

async function rbFetch(baseUrl, apiKey, method, p, { body, timeoutMs = 15000, headers = {} } = {}) {
  try {
    const res = await fetch(`${baseUrl}/plugins/remote-build${p}`, {
      method,
      headers: {
        'X-Api-Key': apiKey,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text().catch(() => '');
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { ok: res.ok, status: res.status, text, json };
  } catch (err) {
    return { ok: false, status: 0, text: '', json: null, error: err.message };
  }
}

function toolAvailable(probe, tool) {
  if (!probe) return false;
  if (tool === 'docker') return Boolean(probe.dockerDaemonOk) || Boolean(probe.tools && probe.tools.docker);
  if (tool === 'tar' || tool === 'gzip' || tool === 'zstd' || tool === 'rsync') {
    if (probe.tools && probe.tools[tool]) return true;
  }
  return Boolean(probe.tools && probe.tools[tool]);
}

function parseLastJson(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { /* ignore */ }
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].startsWith('{') || lines[i].startsWith('[')) {
      try { return JSON.parse(lines[i]); } catch { /* ignore */ }
    }
  }
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try { return JSON.parse(raw.slice(first, last + 1)); } catch { /* ignore */ }
  }
  return null;
}

function writeJsonFile(filePath, obj) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(redactObject(obj), null, 2)}\n`, { mode: 0o600, encoding: 'utf8' });
  try { fs.chmodSync(tmp, 0o600); } catch { /* ignore */ }
  fs.renameSync(tmp, filePath);
}

async function probeNodeReadonly(node, timeoutSec) {
  const endpoint = loadAgentEndpoint(node);
  if (!endpoint.ok) return { ok: false, errorClass: 'config_missing', reason: endpoint.reason, status: 'blocked' };
  const { baseUrl, apiKey } = endpoint;
  const timeoutMs = Math.min(15000, Math.max(3000, timeoutSec * 1000));
  const hRes = await rbFetch(baseUrl, apiKey, 'GET', '/health', { timeoutMs });
  if (!hRes.ok) {
    if (hRes.status === 503) {
      const classified = classifyHealthFailure({ status: 503, body: hRes.text });
      return {
        ok: false,
        status: 'blocked',
        errorClass: classified.kind === 'plugin_not_running' ? 'plugin_not_running' : 'host_unreachable',
        reason: classified.reason,
        endpoint,
      };
    }
    return {
      ok: false,
      status: 'blocked',
      errorClass: hRes.status === 0 ? 'host_unreachable' : 'plugin_not_running',
      reason: hRes.status === 0 ? `连接失败: ${hRes.error || 'unknown'}` : `插件健康检查返回 HTTP ${hRes.status}`,
      endpoint,
    };
  }
  if (!node.hostId) {
    return { ok: false, status: 'blocked', errorClass: 'config_missing', reason: '节点缺少 hostId', endpoint };
  }
  const pRes = await rbFetch(baseUrl, apiKey, 'POST', `/api/hosts/${encodeURIComponent(node.hostId)}/probe`, { timeoutMs });
  if (!pRes.ok) {
    return {
      ok: false,
      status: 'blocked',
      errorClass: pRes.status === 0 ? 'host_unreachable' : 'plugin_not_running',
      reason: pRes.status === 0 ? `探测连接失败: ${pRes.error || 'unknown'}` : `主机探测返回 HTTP ${pRes.status}`,
      endpoint,
    };
  }
  const probe = pRes.json || {};
  if (probe.reachable !== true) {
    return {
      ok: false,
      status: 'blocked',
      errorClass: 'host_unreachable',
      reason: `主机 '${node.hostId}' 不可达: ${probe.error || 'unknown'}`,
      endpoint,
      probe,
    };
  }
  return { ok: true, endpoint, probe };
}

async function hasRunningJob(baseUrl, apiKey, node) {
  const res = await rbFetch(baseUrl, apiKey, 'GET', '/api/builds', { timeoutMs: 8000 });
  if (!res.ok || !res.json) return { busy: false };
  const list = Array.isArray(res.json)
    ? res.json
    : (res.json.builds || res.json.items || res.json.jobs || []);
  if (!Array.isArray(list)) return { busy: false };
  const runningStates = new Set(['queued', 'pending', 'running', 'cancelling']);
  const active = list.find((b) => {
    if (!b || typeof b !== 'object') return false;
    const state = String(b.state || b.status || '').toLowerCase();
    if (!runningStates.has(state)) return false;
    return (b.hostId && b.hostId === node.hostId) || (b.nodeId && b.nodeId === node.nodeId);
  });
  return { busy: Boolean(active), active: active ? { jobId: active.jobId || active.id || null, state: active.state || active.status } : null };
}

function classifyChecks(checks, requiredTools) {
  const required = new Set((requiredTools || []).map((s) => s.toLowerCase()));
  const toolForCheck = (name) => {
    const n = String(name || '');
    if (n.startsWith('go-')) return 'go';
    if (n.startsWith('node-')) return 'node';
    if (n.startsWith('gcc-')) return 'gcc';
    if (n.startsWith('dotnet-')) return 'dotnet';
    if (n.startsWith('python3-')) return 'python3';
    if (n.startsWith('docker-')) return 'docker';
    if (n.startsWith('git-')) return 'git';
    const m = n.match(/^(tar|gzip|zstd|rsync)-/);
    return m ? m[1] : '';
  };
  let hasFailed = false;
  const normalized = (checks || []).map((c) => {
    const name = c.name || 'unknown';
    const tool = toolForCheck(name);
    let status = c.status || 'failed';
    let detail = String(c.detail || '');
    if (status === 'skipped' && detail === 'tool_missing' && required.has(tool)) {
      hasFailed = true;
      return { ...c, name, status: 'failed', detail: 'required tool_missing' };
    }
    if (status === 'failed') hasFailed = true;
    return { ...c, name, status, detail };
  });
  return { checks: normalized, hasFailed };
}

async function runFullSmokeForNode(node, probeRes, opts, runId) {
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  const { baseUrl, apiKey } = probeRes.endpoint;
  const probe = probeRes.probe;
  const requiredTools = opts.requireTools || [];
  const probeSummary = summarizeProbe(probe);
  const checks = [];
  const missingRequired = requiredTools.filter((t) => !toolAvailable(probe, t));
  const baseResult = {
    nodeId: node.nodeId,
    priority: node.priority,
    hostId: node.hostId,
    status: 'passed',
    startedAt,
    elapsedMs: 0,
    errorClass: 'none',
    probe: probeSummary,
    checks,
  };

  if (missingRequired.length > 0) {
    baseResult.status = 'failed';
    baseResult.errorClass = 'tool_missing';
    baseResult.reason = `缺少必需工具链: ${missingRequired.join(', ')}`;
    for (const t of requiredTools) {
      checks.push({ name: `${t}-availability`, status: toolAvailable(probe, t) ? 'passed' : 'failed', elapsedMs: 0, detail: toolAvailable(probe, t) ? 'present' : 'tool_missing' });
    }
    baseResult.elapsedMs = Date.now() - t0;
    return baseResult;
  }

  const busyInfo = await hasRunningJob(baseUrl, apiKey, node);
  if (busyInfo.busy) {
    baseResult.status = 'busy';
    baseResult.errorClass = 'none';
    baseResult.reason = '节点存在运行中作业，已跳过（busy）';
    baseResult.elapsedMs = Date.now() - t0;
    return baseResult;
  }

  const stamp = crypto.randomBytes(4).toString('hex');
  const smokeProjectId = `qa-smoke-${stamp}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-rb-smoke-'));
  let jobId = null;
  let created = false;
  try {
    fs.writeFileSync(path.join(tmpDir, 'smoke.sh'), SMOKE_SH, { mode: 0o755 });
    try { fs.chmodSync(path.join(tmpDir, 'smoke.sh'), 0o755); } catch { /* ignore */ }
    const projectPayload = {
      id: smokeProjectId,
      name: `QA Smoke ${node.nodeId} ${stamp}`,
      sourceMode: 'direct_tar',
      hostId: node.hostId,
      buildCommand: 'sh ./smoke.sh',
      cachePreset: 'none',
      artifactPolicy: 'remote_only',
      timeoutSec: opts.timeoutSec + 30,
      silenceTimeoutSec: 60,
    };
    const createRes = await rbFetch(baseUrl, apiKey, 'POST', '/api/projects', { body: projectPayload, timeoutMs: 15000 });
    if (!createRes.ok) {
      baseResult.status = 'failed';
      baseResult.errorClass = 'preflight_error';
      baseResult.reason = `创建临时 smoke 项目失败: HTTP ${createRes.status}`;
      baseResult.elapsedMs = Date.now() - t0;
      return baseResult;
    }
    created = true;

    const buildRun = spawnSync(opts.lwtRb, ['build', '--project', smokeProjectId, '--mode', 'direct_tar', '--dir', tmpDir, '--wait', String(opts.timeoutSec)], {
      env: { ...process.env, LWT_URL: baseUrl, LWT_API_KEY: apiKey },
      encoding: 'utf8',
      timeout: (opts.timeoutSec + 60) * 1000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const buildJson = parseLastJson(buildRun.stdout || '');
    jobId = buildJson ? (buildJson.jobId || buildJson.id || null) : null;
    baseResult.job = buildJson ? {
      jobId,
      state: buildJson.state || null,
      exitCode: buildJson.exitCode ?? null,
      totalElapsedMs: buildJson.totalElapsedMs ?? null,
      errorClass: buildJson.errorClass || null,
      sourceDigest: buildJson.sourceDigest || null,
    } : null;

    if (!jobId) {
      baseResult.status = 'failed';
      baseResult.errorClass = buildRun.status === null ? 'timeout' : 'preflight_error';
      baseResult.reason = redactSensitiveText((buildRun.stderr || buildRun.stdout || '').slice(-400)) || `lwt-rb build 退出码 ${buildRun.status}`;
      baseResult.elapsedMs = Date.now() - t0;
      return baseResult;
    }

    const jobFailed = buildRun.status !== 0 || (buildJson && buildJson.state && buildJson.state !== 'Succeeded');
    if (jobFailed) {
      baseResult.status = 'failed';
      baseResult.errorClass = (buildJson && buildJson.errorClass) || (buildRun.status === null ? 'timeout' : 'compile_failed');
      baseResult.reason = redactSensitiveText((buildRun.stderr || '').slice(-400)) || `远端 smoke 作业失败 (state=${buildJson?.state || 'unknown'})`;
      baseResult.elapsedMs = Date.now() - t0;
      return baseResult;
    }

    const execRun = spawnSync(opts.lwtRb, ['exec', jobId, '--cmd', 'cat "$LWT_OUT_DIR/smoke-report.json"'], {
      env: { ...process.env, LWT_URL: baseUrl, LWT_API_KEY: apiKey },
      encoding: 'utf8',
      timeout: 30000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const execJson = parseLastJson(execRun.stdout || '');
    const remoteReport = parseLastJson(execJson ? (execJson.stdoutTail || '') : (execRun.stdout || ''));
    const remoteChecks = remoteReport && Array.isArray(remoteReport.checks) ? remoteReport.checks : null;
    if (!remoteChecks) {
      baseResult.status = 'failed';
      baseResult.errorClass = 'smoke_failed';
      baseResult.reason = '未能读取远端 smoke-report.json';
      baseResult.elapsedMs = Date.now() - t0;
      return baseResult;
    }
    const classified = classifyChecks(remoteChecks, requiredTools);
    checks.push(...classified.checks);
    if (classified.hasFailed) {
      const failedNames = classified.checks.filter((c) => c.status === 'failed').map((c) => c.name);
      baseResult.status = 'failed';
      baseResult.errorClass = failedNames.some((n) => n.endsWith('-availability')) ? 'tool_missing' : 'compile_failed';
      baseResult.reason = `失败检查项: ${failedNames.join(', ')}`;
    } else {
      baseResult.status = 'passed';
    }
    baseResult.auditRef = `artifacts/remote-build-smoke/${runId}/node-${node.nodeId}.audit.json`;
    baseResult.elapsedMs = Date.now() - t0;
    return baseResult;
  } catch (err) {
    baseResult.status = 'failed';
    baseResult.errorClass = 'smoke_failed';
    baseResult.reason = redactSensitiveText(err && err.message ? err.message : String(err));
    baseResult.elapsedMs = Date.now() - t0;
    return baseResult;
  } finally {
    try {
      if (jobId) {
        await rbFetch(baseUrl, apiKey, 'POST', `/api/builds/${encodeURIComponent(jobId)}/cancel`, { timeoutMs: 5000 }).catch(() => {});
      }
      if (created) {
        await rbFetch(baseUrl, apiKey, 'DELETE', `/api/projects/${encodeURIComponent(smokeProjectId)}`, { timeoutMs: 8000 }).catch(() => {});
      }
    } catch { /* ignore cleanup errors */ }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

async function processNode(plan, opts, runId) {
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  if (!plan.enabled) {
    return {
      nodeId: plan.nodeId,
      priority: plan.priority,
      hostId: plan.hostId,
      status: 'skipped',
      startedAt,
      elapsedMs: 0,
      errorClass: 'none',
      reason: 'node_disabled',
      probe: null,
      checks: [],
    };
  }
  const probeRes = await probeNodeReadonly(plan, opts.timeoutSec);
  if (!probeRes.ok) {
    return {
      nodeId: plan.nodeId,
      priority: plan.priority,
      hostId: plan.hostId,
      status: probeRes.status || 'blocked',
      startedAt,
      elapsedMs: Date.now() - t0,
      errorClass: probeRes.errorClass || 'host_unreachable',
      reason: probeRes.reason,
      probe: probeRes.probe ? summarizeProbe(probeRes.probe) : null,
      checks: [],
    };
  }
  const requiredTools = opts.requireTools || [];
  const probeSummary = summarizeProbe(probeRes.probe);
  if (opts.probeOnly) {
    const checks = [
      { name: 'health', status: 'passed', elapsedMs: 0, detail: 'ok' },
      { name: 'probe', status: 'passed', elapsedMs: 0, detail: `reachable os=${probeRes.probe.os || '?'}/${probeRes.probe.osId || '?'} arch=${probeRes.probe.arch || '?'}` },
    ];
    for (const t of requiredTools) {
      checks.push({ name: `${t}-availability`, status: toolAvailable(probeRes.probe, t) ? 'passed' : 'failed', elapsedMs: 0, detail: toolAvailable(probeRes.probe, t) ? 'present' : 'tool_missing' });
    }
    const missing = requiredTools.filter((t) => !toolAvailable(probeRes.probe, t));
    return {
      nodeId: plan.nodeId,
      priority: plan.priority,
      hostId: plan.hostId,
      status: missing.length > 0 ? 'failed' : 'passed',
      startedAt,
      elapsedMs: Date.now() - t0,
      errorClass: missing.length > 0 ? 'tool_missing' : 'none',
      reason: missing.length > 0 ? `缺少必需工具链: ${missing.join(', ')}` : '',
      probe: probeSummary,
      checks,
    };
  }
  return runFullSmokeForNode(plan, probeRes, opts, runId);
}

async function main() {
  const argv = process.argv.slice(2);
  const opts = parseArgs(argv);
  if (opts.error) {
    console.error(`[Smoke] ❌ ${opts.error}`);
    process.exit(EXIT_USAGE);
  }
  if (opts.help) {
    console.log('用法: node scripts/run-remote-build-smoke.mjs [--nodes pfd71,pfd77] [--all] [--dry-run] [--probe-only] [--require go,dotnet,node,gcc] [--out <path>] [--timeout 120] [--no-audit]');
    process.exit(EXIT_OK);
  }

  let cfg;
  let plan;
  try {
    cfg = loadBuildNodesConfig(opts.configPath);
    plan = planNodes(cfg, opts);
  } catch (err) {
    console.error(`[Smoke] ❌ ${err.message}`);
    process.exit(EXIT_USAGE);
  }

  const runId = generateRunId();
  const startedAt = new Date().toISOString();
  const tStartMs = Date.now();

  if (opts.dryRun) {
    const dryReport = {
      schemaVersion: 1,
      mode: 'dry_run',
      runId,
      startedAt,
      finishedAt: new Date().toISOString(),
      policy: {
        mode: opts.probeOnly ? 'probe_only' : 'full',
        requireTools: opts.requireTools,
        timeoutSec: opts.timeoutSec,
      },
      summary: {
        nodesTotal: plan.length,
        nodesEnabled: plan.filter((n) => n.enabled).length,
        nodesSkipped: plan.filter((n) => !n.enabled).length,
        overall: 'dry_run',
      },
      nodes: plan,
    };
    if (opts.out) {
      try {
        writeJsonFile(opts.out, dryReport);
      } catch (err) {
        console.error(`[Smoke] ❌ 写入 --out 失败: ${err.message}`);
        process.exit(EXIT_FAILED);
      }
    }
    console.log(JSON.stringify(redactObject(dryReport), null, 2));
    process.exit(EXIT_OK);
  }

  const audit = createAuditSession({
    kind: 'smoke',
    script: 'scripts/run-remote-build-smoke.mjs',
    argv,
    env: process.env,
    noAudit: Boolean(opts.noAudit),
    repoRoot: REPO_ROOT,
    maxRuns: process.env.LWT_REMOTE_AUDIT_MAX_RUNS ? Number(process.env.LWT_REMOTE_AUDIT_MAX_RUNS) : undefined,
    maxAgeDays: process.env.LWT_REMOTE_AUDIT_MAX_AGE_DAYS ? Number(process.env.LWT_REMOTE_AUDIT_MAX_AGE_DAYS) : undefined,
  });

  const results = [];
  try {
    for (const p of plan) {
      const nodeResult = await processNode(p, opts, runId);
      results.push(nodeResult);
      const tag = nodeResult.status || 'unknown';
      const extra = nodeResult.reason ? ` (${nodeResult.reason})` : '';
      process.stderr.write(`[Smoke] ${p.nodeId}: ${tag}${extra}\n`);
    }
  } finally {
    const finishedAt = new Date().toISOString();
    const passed = results.filter((r) => r.status === 'passed').length;
    const failed = results.filter((r) => r.status === 'failed').length;
    const skipped = results.filter((r) => r.status === 'skipped').length;
    const blocked = results.filter((r) => r.status === 'blocked').length;
    const busy = results.filter((r) => r.status === 'busy').length;

    let overall = 'pass';
    if (failed > 0 || blocked > 0) overall = passed > 0 ? 'partial' : 'fail';
    else if (passed === 0 && (skipped + busy) > 0 && results.length > 0) overall = passed === 0 && busy === 0 && skipped === results.length ? 'pass' : 'partial';

    let exitCode = EXIT_OK;
    const attempted = results.filter((r) => r.status !== 'skipped');
    if (attempted.length > 0 && attempted.every((r) => r.status === 'blocked' || r.status === 'busy')) exitCode = EXIT_ALL_UNAVAILABLE;
    else if (failed > 0) exitCode = EXIT_FAILED;

    const report = {
      schemaVersion: 1,
      runId,
      startedAt,
      finishedAt,
      elapsedMs: Date.now() - tStartMs,
      policy: {
        mode: opts.probeOnly ? 'probe_only' : (opts.requireTools.length > 0 ? 'full' : 'quick'),
        requireTools: opts.requireTools,
        timeoutSec: opts.timeoutSec,
      },
      summary: {
        nodesTotal: results.length,
        nodesPassed: passed,
        nodesFailed: failed,
        nodesSkipped: skipped,
        nodesBlocked: blocked,
        nodesBusy: busy,
        overall,
      },
      nodes: results,
    };

    const reportPath = opts.out || path.join(DEFAULT_OUT_ROOT, runId, 'report.json');
    let reportWritten = false;
    try {
      writeJsonFile(reportPath, report);
      reportWritten = true;
    } catch (err) {
      process.stderr.write(`[Smoke] ⚠️ 写入报告失败: ${err.message}\n`);
    }

    try {
      audit.setNodeSelection({
        priority: plan.map((n) => n.nodeId),
        attempts: results.map((r) => ({
          node: { id: r.nodeId, priority: r.priority, hostId: r.hostId },
          ok: r.status === 'passed',
          reason: r.reason || r.status,
          probe: r.probe,
        })),
        selectedNodeId: results.find((r) => r.status === 'passed')?.nodeId || null,
      });
      audit.recordPhase('probe', results.reduce((sum, r) => sum + (r.elapsedMs || 0), 0), 'ok', tStartMs);
      audit.recordPhase('dispatch', 0, results.some((r) => r.status === 'passed') ? 'ok' : 'failed', tStartMs);
      audit.recordPhase('parse', 0, 'ok', tStartMs);
      audit.setResult({
        ok: exitCode === EXIT_OK,
        decision: opts.probeOnly ? 'probe_only' : 'smoke',
        exitCode,
        lwtRbExitCode: null,
        status: exitCode === EXIT_OK ? 'success' : (exitCode === EXIT_ALL_UNAVAILABLE ? 'blocked' : 'failed'),
        errorClass: exitCode === EXIT_OK ? 'none' : (exitCode === EXIT_ALL_UNAVAILABLE ? 'infra_unavailable' : 'smoke_failed'),
        errorSummary: failed > 0 ? `${failed} 个节点失败` : (blocked > 0 ? `${blocked} 个节点不可用` : ''),
      });
      audit.finalize();
    } catch { /* audit must never affect result */ }

    if (reportWritten) {
      console.log(JSON.stringify(redactObject(report), null, 2));
    }
    process.exit(exitCode);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`[Smoke] ❌ ${err && err.message ? err.message : String(err)}`);
    process.exit(EXIT_FAILED);
  });
}
