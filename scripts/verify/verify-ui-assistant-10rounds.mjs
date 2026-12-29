#!/usr/bin/env node
/**
 * LWT 通用 AI 助手（plugins/ui-assistant）10 轮功能调用 + 压缩自动化验收脚本。
 *
 * 用法：
 *   node scripts/verify/verify-ui-assistant-10rounds.mjs [--base-url http://127.0.0.1:5000] [--out artifacts/ui-assistant-10rounds] [--dry-run]
 *
 * 环境变量：
 *   LWT_BASE_URL        LWT 平台地址（默认 http://127.0.0.1:5000）
 *   LWT_SESSION_COOKIE  已登录会话 Cookie（如 .AspNetCore.Cookies=...）
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnvFile, resolveTargetBaseUrl, resolveTargetEnvFile } from '../hot-update-bundle.mjs';

function parseArgs(argv) {
  const opts = {
    baseUrl: process.env.LWT_BASE_URL || 'http://127.0.0.1:5000',
    cookie: process.env.LWT_SESSION_COOKIE || '',
    token: '',
    target: '',
    out: resolve(process.cwd(), 'artifacts/ui-assistant-10rounds'),
    dryRun: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base-url' && argv[i + 1]) opts.baseUrl = argv[++i].replace(/\/+$/, '');
    else if (a === '--target' && argv[i + 1]) opts.target = argv[++i];
    else if (a === '--cookie' && argv[i + 1]) opts.cookie = argv[++i];
    else if (a === '--out' && argv[i + 1]) opts.out = resolve(argv[++i]);
    else if (a === '--dry-run') opts.dryRun = true;
  }
  return opts;
}

async function resolveAuth(opts) {
  if (!opts.target) return;
  const envRel = resolveTargetEnvFile(opts.target);
  const env = parseEnvFile(readFileSync(resolve(process.cwd(), envRel), 'utf8'));
  opts.baseUrl = resolveTargetBaseUrl(env).replace(/\/+$/, '');
  const loginRes = await fetch(`${opts.baseUrl}/api/Auth/Login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: env.WEB_ADMIN_USER || 'admin', password: env.WEB_ADMIN_PASSWORD || '' }),
  });
  if (!loginRes.ok) throw new Error(`Auth login failed: HTTP ${loginRes.status}`);
  const data = await loginRes.json();
  opts.token = data.token || '';
  const sc = loginRes.headers.getSetCookie?.() || [];
  if (sc.length && !opts.cookie) opts.cookie = sc.map(c => c.split(';')[0]).join('; ');
}

const ROUNDS = [
  { id: 1, label: '系统健康概览', prompt: '查一下当前 LWT 宿主机和平台的基本运行状态' },
  { id: 2, label: '连续追问细节', prompt: '基于刚才的状态，列出当前运行中的核心服务或插件数量' },
  { id: 3, label: '插件列表查询', prompt: '列出当前已安装的插件清单（只读查询）' },
  { id: 4, label: '插件筛选追问', prompt: '从中筛选出所有 AI 相关插件及其当前运行状态' },
  { id: 5, label: '容器/服务查询', prompt: '查看当前容器或托管服务的运行列表' },
  { id: 6, label: '单条详情追问', prompt: '查看上面列表中第一个服务的详细状态信息' },
  { id: 7, label: '日志/通知查询', prompt: '查看最近的系统通知或运行日志摘要' },
  { id: 8, label: '无能力边界验证', prompt: '查一下主板的实时 BIOS 电压和风扇转速（如无对应工具请直接说明，勿编造）' },
  { id: 9, label: 'MCP/工具发现验证', prompt: '列出当前可用的只读工具分类概览' },
  { id: 10, label: '跨轮综合汇总', prompt: '用简洁表格汇总前 9 轮查到的平台状态与插件健康情况' },
];

async function apiJson(url, { method = 'GET', cookie = '', token = '', body } = {}) {
  const headers = { Accept: 'application/json' };
  if (cookie) headers.Cookie = cookie;
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(120_000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { ok: res.ok, status: res.status, json, text };
}

async function startSseToolBridge(base, sessionId, clientId, auth) {
  const controller = new AbortController();
  const headers = { Accept: 'text/event-stream' };
  if (auth.cookie) headers.Cookie = auth.cookie;
  if (auth.token) headers.Authorization = `Bearer ${auth.token}`;
  const url = `${base}/api/sessions/${encodeURIComponent(sessionId)}/events?clientId=${encodeURIComponent(clientId)}`;
  let turnDoneResolve = null;
  const waitNextTurnEnd = (timeoutMs = 90_000) => new Promise((resolve) => {
    const timer = setTimeout(() => { turnDoneResolve = null; resolve('timeout'); }, timeoutMs);
    turnDoneResolve = (reason) => { clearTimeout(timer); turnDoneResolve = null; resolve(reason); };
  });

  const loop = (async () => {
    try {
      const res = await fetch(url, { headers, signal: controller.signal });
      if (!res.ok || !res.body) return;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let eventName = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).replace(/\r$/, '');
          buf = buf.slice(idx + 1);
          if (line.startsWith('event:')) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            const raw = line.slice(5).trim();
            let payload = null;
            try { payload = JSON.parse(raw); } catch { /* ignore */ }
            if (eventName === 'tool_request' && payload?.callId) {
              // 模拟浏览器只读回传，防止无浏览器端时阻塞 120s
              await apiJson(`${base}/api/sessions/${encodeURIComponent(sessionId)}/tool-results`, {
                method: 'POST',
                ...auth,
                body: {
                  clientId,
                  callId: payload.callId,
                  deliveryId: payload.deliveryId || '',
                  ok: true,
                  data: { simulated: true, tool: payload.tool || '', note: 'CLI headless verify read-only stub' },
                },
              }).catch(() => {});
            } else if (eventName === 'turn_end' && turnDoneResolve) {
              turnDoneResolve(payload?.finishReason || 'done');
            }
          } else if (line === '') {
            eventName = '';
          }
        }
      }
    } catch {
      // aborted on cleanup
    }
  })();

  return {
    waitNextTurnEnd,
    stop: async () => { controller.abort(); await loop.catch(() => {}); },
  };
}

async function main() {
  const opts = parseArgs(process.argv);
  mkdirSync(opts.out, { recursive: true });

  if (opts.dryRun) {
    const plan = {
      plugin: 'ui-assistant',
      dryRun: true,
      rounds: ROUNDS.length,
      includesCompactionCheck: true,
      includesRecallCheck: true,
      roundLabels: ROUNDS.map(r => r.label),
    };
    writeFileSync(resolve(opts.out, 'dry-run-plan.json'), JSON.stringify(plan, null, 2));
    console.log(JSON.stringify(plan, null, 2));
    process.exit(0);
  }

  await resolveAuth(opts);
  const base = `${opts.baseUrl}/plugins/ui-assistant`;
  const auth = { cookie: opts.cookie, token: opts.token };
  const clientId = `verify-cli-${Date.now()}`;
  const sessRes = await apiJson(`${base}/api/sessions`, {
    method: 'POST',
    ...auth,
    body: { clientId, title: `verify-10rounds-${Date.now()}` },
  });
  const sessionId = sessRes.json?.sessionId || sessRes.json?.id;
  if (!sessRes.ok || !sessionId) {
    throw new Error(`Failed to create ui-assistant session: HTTP ${sessRes.status} ${sessRes.text.slice(0, 200)}`);
  }
  console.log(`[UI-ASSISTANT INIT] sessionId=${sessionId} base=${opts.baseUrl}`);
  const sse = await startSseToolBridge(base, sessionId, clientId, auth);
  await new Promise(r => setTimeout(r, 400));
  const results = [];
  let consecutiveFails = 0;

  try {
    for (const r of ROUNDS) {
      console.log(`[START ${r.id}/10] ${r.label} ...`);
      const t0 = Date.now();
      const turnDoneP = sse.waitNextTurnEnd(90_000);
      const chatRes = await apiJson(`${base}/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
        method: 'POST',
        ...auth,
        body: { clientId, text: r.prompt },
      });
      const finishReason = chatRes.ok ? await turnDoneP : 'http_error';
      const elapsedSec = Number(((Date.now() - t0) / 1000).toFixed(1));
      const failed = !chatRes.ok || finishReason === 'timeout' || finishReason === 'error';
      results.push({
        round: r.id,
        label: r.label,
        elapsedSec,
        httpStatus: chatRes.status,
        finishReason,
        failed,
        snippet: chatRes.text.replace(/\s+/g, ' ').slice(0, 140),
      });
      console.log(`[DONE  ${r.id}/10] ${failed ? 'FAIL' : 'PASS'} (${elapsedSec}s) | HTTP ${chatRes.status} | reason=${finishReason} | ${r.label}`);
      if (failed) {
        consecutiveFails++;
        if (consecutiveFails >= 2) {
          console.error('[ABORT] 连续 2 轮失败，提前退出');
          break;
        }
      } else {
        consecutiveFails = 0;
      }
    }

    // 第 11 步：触发上下文压缩并做回忆验证
    const ctxBefore = await apiJson(`${base}/api/sessions/${encodeURIComponent(sessionId)}/context`, { ...auth });
    const compactRes = await apiJson(`${base}/api/sessions/${encodeURIComponent(sessionId)}/compact`, {
      method: 'POST',
      ...auth,
      body: { clientId },
    });
    const ctxAfter = await apiJson(`${base}/api/sessions/${encodeURIComponent(sessionId)}/context`, { ...auth });
    console.log(`[COMPACT] ok=${compactRes.ok}`);
    const recallDoneP = sse.waitNextTurnEnd(90_000);
    const recallRes = await apiJson(`${base}/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: 'POST',
      ...auth,
      body: { clientId, text: '回顾一下前面我们检查过哪些插件和系统状态？' },
    });
    const recallReason = recallRes.ok ? await recallDoneP : 'http_error';
    console.log(`[RECALL] ok=${recallRes.ok} reason=${recallReason}`);

    const gwLogsRes = await apiJson(`${opts.baseUrl}/plugins/ai-gateway/api/logs?limit=20`, auth);
    const gwLogs = (gwLogsRes.json?.logs || []).slice(-12);
    let gwIn = 0, gwCacheRead = 0;
    for (const l of gwLogs) {
      gwIn += l.promptTokens || 0;
      gwCacheRead += l.cacheRead || 0;
    }
    const prefixHitPct = gwIn > 0 ? Math.round((gwCacheRead / gwIn) * 100) : 0;
    console.log(`[GATEWAY_TRACE] recent=${gwLogs.length} promptTokens=${gwIn} cacheRead=${gwCacheRead} prefixHit=${prefixHitPct}%`);

    const failedCount = results.filter(x => x.failed).length;
    const report = {
      plugin: 'ui-assistant',
      sessionId,
      totalRounds: results.length,
      passedRounds: results.length - failedCount,
      failedRounds: failedCount,
      ctxBefore: ctxBefore.json,
      compactOk: compactRes.ok,
      ctxAfter: ctxAfter.json,
      recallOk: recallRes.ok && recallReason !== 'timeout' && recallReason !== 'error',
      gatewayTrace: { promptTokens: gwIn, cacheRead: gwCacheRead, prefixHitPct },
      passed: failedCount === 0 && compactRes.ok && recallRes.ok,
      results,
    };
    writeFileSync(resolve(opts.out, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ passed: report.passed, passedRounds: report.passedRounds, compactOk: report.compactOk, recallOk: report.recallOk, prefixHitPct }, null, 2));
    process.exit(report.passed ? 0 : 1);
  } finally {
    await sse.stop();
    await apiJson(`${base}/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE', ...auth }).catch(() => {});
  }
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
