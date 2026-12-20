#!/usr/bin/env node
/**
 * 远端构建优先阻断门禁（Remote-Build-First Command Guard）。
 *
 * 与 scripts/check-self-container-guard.cjs 同构，零外部依赖，支持两种调用模式：
 *  1. CLI 检查：node scripts/check-remote-build-guard.cjs --check-cmd "dotnet build"
 *  2. Agent PreToolUse Hook：node scripts/check-remote-build-guard.cjs --claude-hook
 *     （从 stdin 读取 { tool_name, tool_input: { command } }，拦截时返回退出码 2 与原因）
 *
 * 阻断范围：本地直接执行的 dotnet build/publish/pack/msbuild、go build/install、
 * docker build/buildx build/compose build（不阻断 dotnet test、go test、go vet、lwt-rb、build-remote-first.mjs）。
 *
 * 合法放行条件：
 *  - CI / 远端构建容器内（CI=true / GITHUB_ACTIONS=true / LWT_REMOTE_BUILD_WORKER=1）
 *  - 或用户明确批准后的临时回退（同时设置 LWT_ALLOW_LOCAL_BUILD=1 与非空 LWT_LOCAL_BUILD_REASON）
 */
'use strict';

const fs = require('node:fs');

const BLOCKED_BUILD_PATTERNS = [
  { name: 'dotnet-build', re: /(?:^|[;&|]\s*)(?:env\s+(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*)?(?:\/[^\s]+\/)?dotnet\s+(?:build|publish|pack|msbuild)\b/i },
  { name: 'go-build', re: /(?:^|[;&|]\s*)(?:env\s+(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*)?(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:\/[^\s]+\/)?go\s+(?:build|install)\b/i },
  { name: 'docker-build', re: /(?:^|[;&|]\s*)(?:env\s+(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*)?(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*docker\s+(?:build|buildx\s+build|compose\s+build)\b/i },
];

const SAFE_SEGMENT_RE = /^(?:node\s+(?:\S*\/)?build-remote-first\.mjs|(?:\S*\/)?lwt-rb\s+|ssh\s+|echo\s+|printf\s+|grep\s+|rg\s+)/i;

function splitShellSegments(command) {
  const segments = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (ch === '\\' && quote !== "'" && i + 1 < command.length) {
      cur += ch + command[i + 1];
      i += 1;
      continue;
    }
    if (quote) {
      cur += ch;
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    const two = command.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '|') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function isApprovedLocalFallback(env = process.env) {
  return String(env.LWT_ALLOW_LOCAL_BUILD || '') === '1'
    && String(env.LWT_LOCAL_BUILD_REASON || '').trim().length > 0;
}

function isRemoteOrCiContext(env = process.env) {
  const truthy = (v) => v === '1' || String(v || '').toLowerCase() === 'true';
  return truthy(env.CI) || truthy(env.GITHUB_ACTIONS) || truthy(env.LWT_REMOTE_BUILD_WORKER);
}

/**
 * 判断命令是否应被 REMOTE-BUILD-FIRST 门禁阻断。
 * @param {string} command
 * @param {NodeJS.ProcessEnv} [env]
 */
function checkCommand(command, env = process.env) {
  const cmd = String(command || '').trim();
  if (!cmd) return { allowed: true, reason: 'empty' };

  if (isRemoteOrCiContext(env)) {
    return { allowed: true, reason: 'ci_or_remote_worker' };
  }

  // 允许单条命令内联携带 LWT_ALLOW_LOCAL_BUILD=1 LWT_LOCAL_BUILD_REASON="..."
  const inlineApproved = /\bLWT_ALLOW_LOCAL_BUILD=1\b/.test(cmd)
    && /\bLWT_LOCAL_BUILD_REASON=(?:"[^"]+"|'[^']+'|\S+)/.test(cmd);
  if (isApprovedLocalFallback(env) || inlineApproved) {
    return { allowed: true, reason: 'approved_local_fallback' };
  }

  for (const seg of splitShellSegments(cmd)) {
    // 单个片段本身是远程包装/打印/检索命令时跳过（避免误拦 ssh host "dotnet build" 或 echo）
    if (SAFE_SEGMENT_RE.test(seg)) continue;
    for (const rule of BLOCKED_BUILD_PATTERNS) {
      if (rule.re.test(seg)) {
        return {
          allowed: false,
          rule: rule.name,
          message: [
            `[REMOTE-BUILD-FIRST 阻断] 检测到直接本地构建命令 (${rule.name})，已拦截执行。`,
            '默认必须先通过远端构建入口执行：',
            '  node scripts/build-remote-first.mjs --check-only',
            '  node scripts/build-remote-first.mjs --mode git_patch --wait 300',
            '仅当所有远端构建节点不可用且已获用户明确许可后，才允许携带：',
            '  LWT_ALLOW_LOCAL_BUILD=1 LWT_LOCAL_BUILD_REASON="<用户批准原因>" <原命令>',
          ].join('\n'),
        };
      }
    }
  }
  return { allowed: true, reason: 'not_a_local_build' };
}

function main() {
  const argv = process.argv.slice(2);
  let checkCmd = '';
  let claudeHook = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--check-cmd') checkCmd = argv[++i] || '';
    else if (argv[i] === '--claude-hook') claudeHook = true;
  }

  if (claudeHook) {
    let raw = '';
    try { raw = fs.readFileSync(0, 'utf8'); } catch { raw = ''; }
    if (!raw.trim()) process.exit(0);
    let payload = null;
    try { payload = JSON.parse(raw); } catch { process.exit(0); }
    const toolName = String(payload?.tool_name || '');
    if (toolName && !/^(Bash|run_command|shell)$/i.test(toolName)) process.exit(0);
    const cmd = String(payload?.tool_input?.command || payload?.tool_input?.CommandLine || '');
    const res = checkCommand(cmd, process.env);
    if (!res.allowed) {
      console.error(res.message);
      process.exit(2);
    }
    process.exit(0);
  }

  const res = checkCommand(checkCmd, process.env);
  if (!res.allowed) {
    console.error(res.message);
    process.exit(2);
  }
  process.exit(0);
}

if (require.main === module) {
  main();
}

module.exports = {
  checkCommand,
  isApprovedLocalFallback,
  isRemoteOrCiContext,
};
