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
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseEnvFile } from './hot-update-bundle.mjs';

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
  const enforceable = new Set(['linux', 'windows', 'darwin', 'amd64', 'arm64', 'glibc', 'musl', 'alpine', 'debian', 'ubuntu', 'docker', 'android']);
  const missing = req.filter((tag) => enforceable.has(tag) && !detected.has(tag));
  return { ok: missing.length === 0, missing };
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

function parseArgs(argv) {
  const opts = {
    configPath: DEFAULT_CONFIG,
    lwtRb: DEFAULT_LWT_RB,
    checkOnly: false,
    dryRun: false,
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
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--config') opts.configPath = path.resolve(argv[++i]);
    else if (a === '--lwt-rb') opts.lwtRb = path.resolve(argv[++i]);
    else if (a === '--check-only' || a === '--status') opts.checkOnly = true;
    else if (a === '--dry-run') opts.dryRun = true;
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
      console.log('用法: node scripts/build-remote-first.mjs [--check-only] [--priority pfd70,pfd71] [--node <id>] [--mode git_patch|git_remote|direct_tar] [--dir .] [--wait 300] [--allow-local --local-reason "<原因>"]');
      process.exit(0);
    }
  }
  return opts;
}

async function probeNode(node, timeoutMs = 8000, requiredTags = []) {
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
    if (!hRes.ok) return { node, ok: false, reason: `插件健康检查返回 HTTP ${hRes.status}` };
    let probeJson = null;
    if (node.hostId) {
      const pRes = await fetch(`${baseUrl}/plugins/remote-build/api/hosts/${encodeURIComponent(node.hostId)}/probe`, {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!pRes.ok) return { node, ok: false, reason: `主机 '${node.hostId}' 探测返回 HTTP ${pRes.status}` };
      probeJson = await pRes.json();
      if (probeJson.reachable !== true) {
        return { node, ok: false, reason: `主机 '${node.hostId}' 不可达: ${probeJson.error || 'unknown'}` };
      }
      const match = verifyProbeMatchesTags(probeJson, requiredTags);
      if (!match.ok) {
        return { node, ok: false, reason: `实时能力不匹配标签 [${match.missing.join(', ')}] (实际 os=${probeJson.os}/${probeJson.osId || '?'}, arch=${probeJson.arch}, libc=${probeJson.libc || '?'})` };
      }
    }
    return { node, ok: true, baseUrl, apiKey, probe: probeJson, reason: 'healthy' };
  } catch (err) {
    return { node, ok: false, reason: `连接失败: ${err.message}` };
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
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

  const probeResults = [];
  for (const node of candidates) {
    const res = await probeNode(node, 8000, requiredTags);
    probeResults.push(res);
    const meta = res.probe ? ` [${res.probe.os}/${res.probe.osId || '?'} ${res.probe.arch} ${res.probe.libc || '?'}]` : '';
    console.log(`[RemoteFirst] 探测 ${node.id} (priority=${node.priority}): ${res.ok ? `OK${meta}` : `UNAVAILABLE (${res.reason})`}`);
    if (res.ok && !opts.checkOnly) break;
  }

  const decision = evaluateRemoteBuildGate({
    probeResults,
    allowLocal: opts.allowLocal,
    localReason: opts.localReason,
  });

  if (decision.decision === 'block_ask_user') {
    console.error(`[RemoteFirst] ❌ ${decision.message}`);
    process.exit(decision.exitCode);
  }

  console.log(`[RemoteFirst] ✅ ${decision.message}`);
  if (opts.checkOnly) {
    console.log(JSON.stringify({
      decision: decision.decision,
      selectedNodeId: decision.selectedNode?.id || null,
      attempts: decision.attempts.map((a) => ({ id: a.node.id, priority: a.node.priority, ok: a.ok, reason: a.reason })),
    }, null, 2));
    return;
  }

  if (decision.decision === 'local') {
    console.log('[RemoteFirst] 执行显式授权的本地快速门禁 (node scripts/verify-fast.mjs)...');
    const loc = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'verify-fast.mjs')], { stdio: 'inherit' });
    process.exit(loc.status || EXIT_OK);
  }

  const chosen = decision.selectedNode;
  const chosenProbe = probeResults.find((r) => r.node.id === chosen.id);
  const mode = opts.mode || chosen.mode || 'git_patch';
  if (!fs.existsSync(opts.lwtRb)) {
    throw new Error(`未找到 lwt-rb CLI: ${opts.lwtRb}`);
  }
  const args = ['build', '--project', chosen.projectId, '--mode', mode, '--dir', opts.dir, '--wait', String(opts.waitSec)];
  if (opts.ref) args.push('--ref', opts.ref);
  if (opts.idempotencyKey) args.push('--idempotency-key', opts.idempotencyKey);

  console.log(`[RemoteFirst] 触发远端构建: node=${chosen.id} project=${chosen.projectId} mode=${mode}`);
  const run = spawnSync(opts.lwtRb, args, {
    env: { ...process.env, LWT_URL: chosenProbe.baseUrl, LWT_API_KEY: chosenProbe.apiKey },
    stdio: 'inherit',
  });
  process.exit(run.status ?? EXIT_REMOTE_FAILED);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`[RemoteFirst] ❌ ${err.message}`);
    process.exit(EXIT_REMOTE_FAILED);
  });
}
