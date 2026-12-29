#!/usr/bin/env node
/**
 * LWT AI 故事工坊（plugins/story-studio）10 轮功能调用 + 压缩自动化验收脚本。
 *
 * 用法：
 *   node scripts/verify/verify-story-studio-10rounds.mjs [--base-url http://127.0.0.1:5000] [--out artifacts/story-studio-10rounds] [--dry-run]
 *
 * 环境变量：
 *   LWT_BASE_URL        LWT 平台地址（默认 http://127.0.0.1:5000）
 *   LWT_SESSION_COOKIE  已登录会话 Cookie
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
    out: resolve(process.cwd(), 'artifacts/story-studio-10rounds'),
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
  { id: 1, label: '查询世界观与角色设定', prompt: '查看当前项目已有的世界观和角色设定概览' },
  { id: 2, label: '追问角色关系', prompt: '基于刚才的设定，梳理主要角色之间的核心矛盾与关系网' },
  { id: 3, label: '生成小说总纲', prompt: '为当前设定起草一份三幕式短篇悬疑总纲（不超过 200 字）' },
  { id: 4, label: '生成第 1 章章纲', prompt: '按刚才的总纲细化第 1 章章纲，埋入一个关键伏笔' },
  { id: 5, label: '触发世界书词条 A', prompt: '写一段开场白，自然引入「黑市情报网」的线索' },
  { id: 6, label: '触发世界书词条 B', prompt: '紧接上文，引入「警署通缉令」制造危机转折' },
  { id: 7, label: '局部划词改写', prompt: '把刚才的危机转折改写得更有紧张感，保留人物性格一致' },
  { id: 8, label: '角色扮演续写', prompt: '以主角第一视角回应眼前危机，字数 150 字以内' },
  { id: 9, label: '设定一致性核查', prompt: '检查前 8 轮剧情是否与最初的世界观和角色卡存在矛盾' },
  { id: 10, label: '当前剧情与伏笔汇总', prompt: '用要点列出当前已发生的剧情节点与未回收的伏笔' },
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

async function main() {
  const opts = parseArgs(process.argv);
  mkdirSync(opts.out, { recursive: true });

  if (opts.dryRun) {
    const plan = {
      plugin: 'story-studio',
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
  const base = `${opts.baseUrl}/plugins/story-studio`;
  const auth = { cookie: opts.cookie, token: opts.token };
  const sessRes = await apiJson(`${base}/api/assistant/sessions`, {
    method: 'POST',
    ...auth,
    body: { title: `verify-story-10rounds-${Date.now()}` },
  });
  if (!sessRes.ok || !sessRes.json?.id) {
    throw new Error(`Failed to create story-studio session: HTTP ${sessRes.status} ${sessRes.text.slice(0, 200)}`);
  }
  const sessionId = sessRes.json.id;
  console.log(`[INIT] sessionId=${sessionId} base=${opts.baseUrl}`);
  const results = [];
  let consecutiveFails = 0;
  try {
    for (const r of ROUNDS) {
      console.log(`[START ${r.id}/10] ${r.label} ...`);
      const t0 = Date.now();
      const res = await apiJson(`${base}/api/assistant/sessions/${encodeURIComponent(sessionId)}/messages`, {
        method: 'POST',
        ...auth,
        body: { message: r.prompt },
      });
      const elapsedSec = Number(((Date.now() - t0) / 1000).toFixed(1));
      const failed = !res.ok;
      const usageNow = await apiJson(`${base}/api/assistant/sessions/${encodeURIComponent(sessionId)}/usage`, { ...auth });
      const promptTokens = usageNow.json?.prompt_tokens ?? 0;
      const ratioPct = usageNow.json?.ratio != null ? Math.round(usageNow.json.ratio * 100) : 0;
      results.push({
        round: r.id,
        label: r.label,
        elapsedSec,
        httpStatus: res.status,
        promptTokens,
        contextRatioPct: ratioPct,
        failed,
        snippet: res.text.replace(/\s+/g, ' ').slice(0, 140),
      });
      console.log(`[DONE  ${r.id}/10] ${failed ? 'FAIL' : 'PASS'} (${elapsedSec}s) | HTTP ${res.status} | ctx=${promptTokens} tok (${ratioPct}%) | ${r.label}`);
      if (failed) {
        consecutiveFails++;
        console.error(`  -> ERROR: ${res.text.slice(0, 200)}`);
        if (consecutiveFails >= 2) {
          console.error('[ABORT] 连续 2 轮失败，提前退出避免无感知空等');
          break;
        }
      } else {
        consecutiveFails = 0;
      }
    }

    const usageBefore = await apiJson(`${base}/api/assistant/sessions/${encodeURIComponent(sessionId)}/usage`, { ...auth });
    console.log(`[COMPACT] 触发压缩前 ctx=${usageBefore.json?.prompt_tokens ?? 0} tok ...`);
    const compactRes = await apiJson(`${base}/api/assistant/sessions/${encodeURIComponent(sessionId)}/compact`, {
      method: 'POST',
      ...auth,
      body: {},
    });
    const usageAfter = await apiJson(`${base}/api/assistant/sessions/${encodeURIComponent(sessionId)}/usage`, { ...auth });
    console.log(`[COMPACT] 完成 ok=${compactRes.ok} ctx=${usageAfter.json?.prompt_tokens ?? 0} tok`);
    const recallRes = await apiJson(`${base}/api/assistant/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: 'POST',
      ...auth,
      body: { message: '回顾一下前面我们设定的核心矛盾、世界书线索和第 1 章伏笔？' },
    });
    console.log(`[RECALL] ok=${recallRes.ok} HTTP=${recallRes.status}`);

    // 从 ai-gateway 日志按 traceId === sessionId 精准归因真实 promptTokens 与 cacheRead（兼容无 traceId 降级）
    const gwLogsRes = await apiJson(`${opts.baseUrl}/plugins/ai-gateway/api/logs?limit=30`, { ...auth });
    const allGwLogs = gwLogsRes.json?.logs || [];
    const matchedLogs = allGwLogs.filter(l => l.traceId === sessionId);
    const gwLogs = matchedLogs.length > 0 ? matchedLogs : allGwLogs.slice(-12);
    let gwIn = 0, gwCacheRead = 0;
    for (const l of gwLogs) {
      gwIn += l.promptTokens || 0;
      gwCacheRead += l.cacheRead || 0;
    }
    const prefixHitPct = gwIn > 0 ? Math.round((gwCacheRead / gwIn) * 100) : 0;
    console.log(`[GATEWAY_TRACE] matchedByTraceId=${matchedLogs.length} count=${gwLogs.length} promptTokens=${gwIn} cacheRead=${gwCacheRead} prefixHit=${prefixHitPct}%`);

    const failedCount = results.filter(x => x.failed).length;
    const report = {
      plugin: 'story-studio',
      sessionId,
      totalRounds: results.length,
      passedRounds: results.length - failedCount,
      failedRounds: failedCount,
      usageBefore: usageBefore.json,
      compactOk: compactRes.ok,
      usageAfter: usageAfter.json,
      recallOk: recallRes.ok,
      passed: failedCount === 0 && compactRes.ok && recallRes.ok,
      results,
    };
    writeFileSync(resolve(opts.out, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ passed: report.passed, passedRounds: report.passedRounds, compactOk: report.compactOk, recallOk: report.recallOk }, null, 2));
    process.exit(report.passed ? 0 : 1);
  } finally {
    await apiJson(`${base}/api/assistant/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE', ...auth }).catch(() => {});
  }
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
