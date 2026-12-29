#!/usr/bin/env node
/**
 * LWT AI 故事工坊 · 角色扮演（RP）渠道 10 轮 + ai-gateway Prefix Cache 自动化验收脚本。
 *
 * 用法：
 *   node scripts/verify/verify-story-studio-rp-10rounds.mjs --target pfd71 [--out artifacts/pfd71-story-studio-rp-10rounds]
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
    out: resolve(process.cwd(), 'artifacts/pfd71-story-studio-rp-10rounds'),
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base-url' && argv[i + 1]) opts.baseUrl = argv[++i].replace(/\/+$/, '');
    else if (a === '--target' && argv[i + 1]) opts.target = argv[++i];
    else if (a === '--out' && argv[i + 1]) opts.out = resolve(argv[++i]);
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
}

async function apiJson(url, { method = 'GET', token = '', body } = {}) {
  const headers = { Accept: 'application/json' };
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

const RP_ROUNDS = [
  '推开雨夜旧书店的木门，铜铃轻响，我抖落雨伞上的水珠看向柜台后的你。',
  '我从大衣内袋拿出一张泛黄的旧车票，轻轻放在柜台上。',
  '我压低声音问：听说黑市情报网最近在找这趟列车的乘客名单？',
  '窗外忽然闪过一道警灯红蓝光，我下意识侧身挡住车票。',
  '我问你：警署通缉令上那个代号「夜枭」的人，是不是昨晚来过这里？',
  '我环顾书架深处，注意到最上层有一本没有书名的黑色皮面笔记。',
  '我试探着说：如果你愿意合作，我可以帮你洗清十年前的案底。',
  '门外传来沉重的脚步声，似乎有人正在门口徘徊。',
  '我迅速收起车票，低声问你后门通向哪条巷子。',
  '临走前我回头看你一眼：明天午夜钟楼见，别把今晚的事告诉任何人。',
];

async function main() {
  const opts = parseArgs(process.argv);
  mkdirSync(opts.out, { recursive: true });
  await resolveAuth(opts);
  const base = `${opts.baseUrl}/plugins/story-studio`;
  const auth = { token: opts.token };

  // 获取或创建一个测试角色卡用于 RP 会话
  const charsRes = await apiJson(`${base}/api/characters`, auth);
  const charsList = Array.isArray(charsRes.json) ? charsRes.json : (charsRes.json?.items || charsRes.json?.characters || []);
  let charId = charsList[0]?.id || '';
  let createdTempChar = false;
  if (!charId) {
    const newChar = await apiJson(`${base}/api/characters`, {
      method: 'POST',
      ...auth,
      body: { name: '林雾', description: '旧书店店主，冷静克制，洞悉黑市秘密。', personality: '沉稳敏锐' },
    });
    charId = newChar.json?.id || '';
    createdTempChar = Boolean(charId);
  }
  if (!charId) throw new Error('Unable to resolve or create a character_id for RP verification');

  // 创建临时 RP 会话
  const sessRes = await apiJson(`${base}/api/rp/sessions`, {
    method: 'POST',
    ...auth,
    body: { title: `verify-rp-10rounds-${Date.now()}`, character_ids: [charId] },
  });
  const sessionId = sessRes.json?.id || sessRes.json?.session?.id;
  if (!sessRes.ok || !sessionId) {
    throw new Error(`Failed to create RP session: HTTP ${sessRes.status} ${sessRes.text.slice(0, 200)}`);
  }
  console.log(`[RP INIT] sessionId=${sessionId} base=${opts.baseUrl}`);

  const results = [];
  let consecutiveFails = 0;
  try {
    for (let i = 0; i < RP_ROUNDS.length; i++) {
      const round = i + 1;
      console.log(`[RP START ${round}/10] ...`);
      const t0 = Date.now();
      const res = await apiJson(`${base}/api/rp/sessions/${encodeURIComponent(sessionId)}/messages`, {
        method: 'POST',
        ...auth,
        body: { content: RP_ROUNDS[i] },
      });
      const elapsedSec = Number(((Date.now() - t0) / 1000).toFixed(1));
      const failed = !res.ok;
      results.push({
        round,
        elapsedSec,
        httpStatus: res.status,
        failed,
        snippet: res.text.replace(/\s+/g, ' ').slice(0, 120),
      });
      console.log(`[RP DONE  ${round}/10] ${failed ? 'FAIL' : 'PASS'} (${elapsedSec}s) | HTTP ${res.status}`);
      if (failed) {
        consecutiveFails++;
        console.error(`  -> ERROR: ${res.text.slice(0, 200)}`);
        if (consecutiveFails >= 2) {
          console.error('[RP ABORT] 连续 2 轮失败，提前退出');
          break;
        }
      } else {
        consecutiveFails = 0;
      }
    }

    // 采集 ai-gateway 真实 Prefix Cache 命中率
    const gwLogsRes = await apiJson(`${opts.baseUrl}/plugins/ai-gateway/api/logs?limit=15`, auth);
    const gwLogs = (gwLogsRes.json?.logs || []).slice(-10);
    let gwIn = 0, gwCacheRead = 0, maxHitPct = 0;
    const perRoundHits = gwLogs.map(l => {
      gwIn += l.promptTokens || 0;
      gwCacheRead += l.cacheRead || 0;
      const pct = l.promptTokens > 0 ? Math.round(((l.cacheRead || 0) / l.promptTokens) * 100) : 0;
      if (pct > maxHitPct) maxHitPct = pct;
      return { in: l.promptTokens || 0, cacheRead: l.cacheRead || 0, hitPct: pct };
    });
    const avgHitPct = gwIn > 0 ? Math.round((gwCacheRead / gwIn) * 100) : 0;
    console.log(`[RP GATEWAY_TRACE] rounds=${gwLogs.length} promptTokens=${gwIn} cacheRead=${gwCacheRead} avgHit=${avgHitPct}% maxHit=${maxHitPct}%`);

    const failedCount = results.filter(x => x.failed).length;
    const report = {
      channel: 'story-studio-rp',
      sessionId,
      totalRounds: results.length,
      passedRounds: results.length - failedCount,
      failedRounds: failedCount,
      gatewayTrace: { promptTokens: gwIn, cacheRead: gwCacheRead, avgHitPct, maxHitPct, perRoundHits },
      passed: failedCount === 0,
      results,
    };
    writeFileSync(resolve(opts.out, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ passed: report.passed, passedRounds: report.passedRounds, avgHitPct, maxHitPct }, null, 2));
    process.exit(report.passed ? 0 : 1);
  } finally {
    await apiJson(`${base}/api/rp/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE', ...auth }).catch(() => {});
  }
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
