#!/usr/bin/env node
/**
 * Live Novel Studio full-flow E2E acceptance script for story-studio.
 * Covers: World/Lorebook + Character -> Novel -> Outline SSE -> Chapter Generate SSE
 * -> Chapter Continue SSE -> Excerpt Rewrite SSE -> Auto Chapter Summary -> Markdown Export -> Cleanup.
 *
 * Usage: node scripts/accept-story-studio-novel.mjs --target pfd70|pfd71
 */
import fs from 'node:fs';

const args = process.argv.slice(2);
const targetIdx = args.indexOf('--target');
const target = targetIdx >= 0 ? args[targetIdx + 1] : 'pfd70';

const envMap = {
  pfd70: 'env/.env.prodfordev.70',
  pfd71: 'env/.env.prodfordev.71',
};
const envPath = envMap[target];
if (!envPath || !fs.existsSync(envPath)) {
  console.error(`Env file not found for target=${target}`);
  process.exit(2);
}

const env = Object.fromEntries(
  fs.readFileSync(envPath, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l && !l.startsWith('#') && l.includes('='))
    .map((l) => {
      const i = l.indexOf('=');
      return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, '')];
    })
);

const host = env.REMOTE_HOST || env.DEPLOY_HOST || (() => {
  try { return new URL(env.WEB_BASE_URL).hostname; } catch { return ''; }
})();
if (!host) {
  console.error(`Missing host for target=${target}: set REMOTE_HOST or DEPLOY_HOST in ${envPath}`);
  process.exit(2);
}
const port = env.WEB_PORT || '5272';
const base = `http://${host}:${port}`;
const pwd = env.WEB_ADMIN_PASSWORD;

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function readSSE(res) {
  const raw = await res.text();
  let text = '';
  let done = false;
  let errMsg = '';
  let currentEvent = 'message';
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('event:')) {
      currentEvent = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      const dataStr = line.slice(5).trim();
      if (!dataStr) continue;
      let payload = {};
      try { payload = JSON.parse(dataStr); } catch { payload = { text: dataStr }; }
      if (currentEvent === 'delta') text += payload.text || '';
      else if (currentEvent === 'done') done = true;
      else if (currentEvent === 'error') errMsg = payload.message || 'unknown error';
    }
  }
  return { text, done, errMsg };
}

(async () => {
  console.log(`=== story-studio 小说工坊真机全流程验收 (target=${target}, ${base}) ===`);

  // 1. Platform login
  const loginRes = await fetch(`${base}/api/Auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: pwd }),
  });
  assert(loginRes.ok, `login failed: HTTP ${loginRes.status}`);
  const loginJson = await loginRes.json();
  const headers = { 'Content-Type': 'application/json' };
  const token = loginJson.token || loginJson.accessToken || '';
  if (token) headers.Authorization = `Bearer ${token}`;
  const setCookie = loginRes.headers.get('set-cookie') || '';
  if (setCookie) headers.Cookie = setCookie.split(';')[0];

  const pBase = `${base}/plugins/story-studio`;
  const cleanup = [];

  try {
    // 2. Verify model connectivity
    const modelsRes = await fetch(`${pBase}/api/models`, { headers });
    const modelsJson = await modelsRes.json();
    assert(modelsRes.ok && modelsJson.models?.length > 0, `models unavailable: ${JSON.stringify(modelsJson)}`);
    console.log(`[PASS] 模型就绪: ${modelsJson.models[0]}`);

    // 3. Create World + Lorebook & Character
    const world = await (await fetch(`${pBase}/api/worlds`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: '浮空群岛纪元',
        genre: '蒸汽奇幻',
        global_rules: '以太晶体是飞艇与魔法的唯一能源，过度开采会引发浮岛坠落。',
        lorebook: [{ id: 'lb_aether', name: '以太核心', keys: ['以太核心', '浮岛'], content: '埋藏在主岛深处的古代供能装置。', priority: 10, enabled: true }],
      }),
    })).json();
    assert(world.id, 'create world failed');
    cleanup.push(() => fetch(`${pBase}/api/worlds/${world.id}`, { method: 'DELETE', headers }));

    const char = await (await fetch(`${pBase}/api/characters`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        world_id: world.id,
        name: '陆沉舟',
        description: '落魄的飞艇机械师，擅长修复古代以太装置。',
        personality: '冷静务实，重诺守信。',
      }),
    })).json();
    assert(char.id, 'create character failed');
    cleanup.push(() => fetch(`${pBase}/api/characters/${char.id}`, { method: 'DELETE', headers }));
    console.log(`[PASS] 设定库就绪: world=${world.id}, char=${char.id}`);

    // 4. Create Novel Project
    const novel = await (await fetch(`${pBase}/api/novels`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        title: '浮岛余烬',
        premise: '机械师陆沉舟发现主岛以太核心正在衰竭，必须在浮岛坠落前揭开真相。',
        style_guide: '画面感强、节奏紧凑、简洁克制，单次输出不超过 300 字。',
        world_id: world.id,
        character_ids: [char.id],
      }),
    })).json();
    assert(novel.id, 'create novel failed');
    cleanup.push(() => fetch(`${pBase}/api/novels/${novel.id}`, { method: 'DELETE', headers }));
    console.log(`[PASS] 创建小说作品: 《${novel.title}》 (${novel.id})`);

    // 5. Stream Generate Outline
    let t0 = Date.now();
    const outRes = await fetch(`${pBase}/api/novels/${novel.id}/outline/generate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ instruction: '请输出精简的 3 章短篇大纲，总计不超过 250 字。' }),
    });
    assert(outRes.ok, `outline SSE HTTP ${outRes.status}`);
    const outSSE = await readSSE(outRes);
    assert(!outSSE.errMsg && outSSE.done && outSSE.text.trim().length > 20, `outline generation failed: ${outSSE.errMsg}`);
    console.log(`[PASS] 总纲流式生成 (${Date.now() - t0}ms, ${outSSE.text.length}字) -> ${outSSE.text.replace(/\s+/g, ' ').slice(0, 70)}...`);

    // 6. Create Chapter 1 & Stream Generate Content
    const ch = await (await fetch(`${pBase}/api/novels/${novel.id}/chapters`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ chapter_no: 1, title: '失压的齿轮', beat_sheet: '陆沉舟在维修飞艇时检测到主岛以太核心异常波动。' }),
    })).json();
    assert(ch.id, 'create chapter failed');

    t0 = Date.now();
    const genRes = await fetch(`${pBase}/api/novels/${novel.id}/chapters/${ch.id}/generate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode: 'generate', instruction: '约 150-200 字即可。' }),
    });
    assert(genRes.ok, `chapter generate HTTP ${genRes.status}`);
    const genSSE = await readSSE(genRes);
    assert(!genSSE.errMsg && genSSE.done && genSSE.text.trim().length > 20, `chapter generate failed: ${genSSE.errMsg}`);
    console.log(`[PASS] 第1章流式生成 (${Date.now() - t0}ms, ${genSSE.text.length}字) -> ${genSSE.text.replace(/\s+/g, ' ').slice(0, 70)}...`);

    // 7. Stream Continue Chapter
    t0 = Date.now();
    const contRes = await fetch(`${pBase}/api/novels/${novel.id}/chapters/${ch.id}/generate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode: 'continue', instruction: '简短续写约 80-120 字。' }),
    });
    assert(contRes.ok, `chapter continue HTTP ${contRes.status}`);
    const contSSE = await readSSE(contRes);
    assert(!contSSE.errMsg && contSSE.done && contSSE.text.trim().length > 10, `chapter continue failed: ${contSSE.errMsg}`);
    console.log(`[PASS] 第1章一键续写 (${Date.now() - t0}ms, +${contSSE.text.length}字)`);

    // 8. Stream Rewrite Selected Excerpt
    const excerpt = genSSE.text.trim().slice(0, 60);
    t0 = Date.now();
    const rwRes = await fetch(`${pBase}/api/novels/${novel.id}/chapters/${ch.id}/rewrite`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ selected_text: excerpt, action: '润色', instruction: '增强蒸汽朋克画面感，保持简短。' }),
    });
    assert(rwRes.ok, `rewrite HTTP ${rwRes.status}`);
    const rwSSE = await readSSE(rwRes);
    assert(!rwSSE.errMsg && rwSSE.done && rwSSE.text.trim().length > 10, `rewrite failed: ${rwSSE.errMsg}`);
    console.log(`[PASS] 划词局部润色 (${Date.now() - t0}ms, ${rwSSE.text.length}字)`);

    // 9. Auto Summarize Chapter
    t0 = Date.now();
    const sumRes = await fetch(`${pBase}/api/novels/${novel.id}/chapters/${ch.id}/summarize`, {
      method: 'POST',
      headers,
    });
    assert(sumRes.ok, `summarize HTTP ${sumRes.status}`);
    const sumCh = await sumRes.json();
    assert(sumCh.summary && sumCh.summary.trim().length > 10, 'empty chapter summary');
    console.log(`[PASS] 章节自动摘要 (${Date.now() - t0}ms) -> ${sumCh.summary.replace(/\s+/g, ' ').slice(0, 70)}...`);

    // 10. Export Full Markdown
    const expRes = await fetch(`${pBase}/api/novels/${novel.id}/export`, { headers });
    const md = await expRes.text();
    assert(expRes.ok && md.includes('# 浮岛余烬') && md.includes('第 1 章 失压的齿轮'), 'export markdown mismatch');
    console.log(`[PASS] 整本 Markdown 导出成功 (${Buffer.byteLength(md)} bytes)`);
  } finally {
    for (const fn of cleanup.reverse()) {
      await fn().catch(() => {});
    }
    console.log('[CLEANUP] 临时测试小说、角色与世界观已清理');
  }

  console.log('\n=== 小说工坊真机全流程验收: ALL PASS ===');
})();
