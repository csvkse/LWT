#!/usr/bin/env node
/**
 * Full-flow automated live acceptance script for story-studio plugin.
 * Usage: node scripts/accept-story-studio.mjs --target pfd70|pfd71
 */
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const targetIdx = args.indexOf('--target');
const target = targetIdx >= 0 ? args[targetIdx + 1] : 'pfd70';

const envMap = {
  pfd70: 'env/.env.prodfordev.70',
  pfd71: 'env/.env.prodfordev.71',
};
const envPath = envMap[target];
if (!envPath || !fs.existsSync(envPath)) {
  console.error(`Env file not found for target=${target} (${envPath})`);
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

const results = [];
const cleanup = [];

async function check(id, name, fn) {
  try {
    const detail = await fn();
    results.push({ id, name, ok: true, detail: detail || 'OK' });
    console.log(`[PASS] ${id} ${name}: ${detail || 'OK'}`);
  } catch (err) {
    results.push({ id, name, ok: false, detail: err.message });
    console.error(`[FAIL] ${id} ${name}: ${err.message}`);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function buildTestCardV2PNG(cardObj) {
  const b64 = Buffer.from(JSON.stringify(cardObj), 'utf8').toString('base64');
  const chunkData = Buffer.concat([Buffer.from('chara\0', 'latin1'), Buffer.from(b64, 'latin1')]);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(chunkData.length, 0);
  const type = Buffer.from('tEXt', 'latin1');
  const crc = Buffer.alloc(4);
  return Buffer.concat([sig, len, type, chunkData, crc]);
}

(async () => {
  console.log(`=== story-studio 全流程自动化真机验收 (target=${target}, ${base}) ===`);

  const loginRes = await fetch(`${base}/api/Auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: pwd }),
  });
  assert(loginRes.ok, `platform login failed: HTTP ${loginRes.status}`);
  const loginJson = await loginRes.json();
  const headers = { 'Content-Type': 'application/json' };
  const token = loginJson.token || loginJson.accessToken || '';
  if (token) headers.Authorization = `Bearer ${token}`;
  const setCookie = loginRes.headers.get('set-cookie') || '';
  if (setCookie) headers.Cookie = setCookie.split(';')[0];

  const pBase = `${base}/plugins/story-studio`;

  // 1. Health & Dual-Mount UI Assets
  await check('AC-01', '健康探活与双入口静态资源', async () => {
    const h = await fetch(`${pBase}/health`, { headers });
    assert(h.ok, `health HTTP ${h.status}`);
    for (const f of ['/', '/styles.css', '/app.js', '/api.js']) {
      const r = await fetch(`${pBase}${f}`, { headers });
      assert(r.ok, `${f} HTTP ${r.status}`);
    }
    const css = await (await fetch(`${pBase}/styles.css`, { headers })).text();
    assert(css.includes('@media (max-width: 768px)'), 'missing mobile responsive media query');
    const apiJs = await (await fetch(`${pBase}/api.js`, { headers })).text();
    assert(apiJs.includes("segments[0] === 'api' && segments[1] === 'Plugins'"), 'missing plugin-center Assets mount resolver');
    return 'health=200, assets=200, mobile-css=ok, assets-mount-resolver=ok';
  });

  // 2. SSRF & Secret Redaction
  await check('AC-02', 'SSRF 防护与密钥不回显', async () => {
    for (const badUrl of ['http://169.254.169.254/v1', 'http://192.0.2.1:8080/v1']) {
      const r = await fetch(`${pBase}/api/settings`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ base_url: badUrl, model: 'default' }),
      });
      assert(r.status === 400, `expected 400 for ${badUrl}, got ${r.status}`);
    }
    const cfg = await (await fetch(`${pBase}/api/settings`, { headers })).json();
    assert(!('api_key' in cfg), 'settings must not leak plaintext api_key');
    return 'SSRF blocked (400), no plaintext api_key';
  });

  // 3. World + Lorebook + Characters + Card V2 JSON & PNG
  let worldId = '';
  let char1Id = '';
  let char2Id = '';
  await check('AC-03', '设定库(世界观/Lorebook/Card V2 JSON & PNG)', async () => {
    const w = await (await fetch(`${pBase}/api/worlds`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'E2E测试世界',
        genre: '奇幻',
        global_rules: '魔力守恒',
        lorebook: [{ id: 'lb_1', name: '星辰剑', keys: ['星辰剑'], content: '上古神剑', priority: 10, enabled: true }],
      }),
    })).json();
    assert(w.id, 'world create failed');
    worldId = w.id;
    cleanup.push(() => fetch(`${pBase}/api/worlds/${worldId}`, { method: 'DELETE', headers }));

    // Card V2 JSON roundtrip
    const c1 = await (await fetch(`${pBase}/api/characters/import-v2`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        world_id: worldId,
        card: { spec: 'chara_card_v2', spec_version: '2.0', data: { name: 'E2E艾莉娅', description: '剑士', personality: '冷静', first_mes: '欢迎来到营地。' } },
      }),
    })).json();
    assert(c1.id, 'card v2 json import failed');
    char1Id = c1.id;
    cleanup.push(() => fetch(`${pBase}/api/characters/${char1Id}`, { method: 'DELETE', headers }));

    const exp = await (await fetch(`${pBase}/api/characters/${char1Id}/export-v2`, { headers })).json();
    assert(exp.spec === 'chara_card_v2' && exp.data.name === 'E2E艾莉娅', 'card v2 export mismatch');

    // Card V2 PNG import
    const pngBuf = buildTestCardV2PNG({
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: { name: 'E2E卡尔', description: '法师', personality: '睿智', first_mes: '星象已变。' },
    });
    const pngHeaders = { ...headers, 'Content-Type': 'image/png' };
    const c2Res = await fetch(`${pBase}/api/characters/import-v2-png?world_id=${worldId}`, {
      method: 'POST',
      headers: pngHeaders,
      body: pngBuf,
    });
    assert(c2Res.ok, `card v2 png import HTTP ${c2Res.status}`);
    const c2 = await c2Res.json();
    assert(c2.id && c2.name === 'E2E卡尔', 'card v2 png parse mismatch');
    char2Id = c2.id;
    cleanup.push(() => fetch(`${pBase}/api/characters/${char2Id}`, { method: 'DELETE', headers }));
    return `world=${worldId}, jsonCard=${char1Id}, pngCard=${char2Id}`;
  });

  // 4. Roleplay Group Chat + AuthorNote + Turn Edit
  await check('AC-04', '角色扮演(群聊创建/开场白/导演注释/消息编辑)', async () => {
    const rp = await (await fetch(`${pBase}/api/rp/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'E2E群聊会话', world_id: worldId, character_ids: [char1Id, char2Id] }),
    })).json();
    assert(rp.session?.id && rp.turns?.length === 1, 'rp session create failed');
    const sid = rp.session.id;
    cleanup.push(() => fetch(`${pBase}/api/rp/sessions/${sid}`, { method: 'DELETE', headers }));

    // Update author_note
    rp.session.author_note = '保持悬疑氛围';
    const updRes = await fetch(`${pBase}/api/rp/sessions/${sid}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify(rp.session),
    });
    assert(updRes.ok, `rp session update HTTP ${updRes.status}`);

    // Edit first turn
    const turnId = rp.turns[0].id;
    const patchRes = await fetch(`${pBase}/api/rp/sessions/${sid}/turns/${turnId}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ content: '欢迎来到星辉营地（已编辑）。' }),
    });
    assert(patchRes.ok, `turn patch HTTP ${patchRes.status}`);
    const patched = await patchRes.json();
    assert(patched.candidates[0].content.includes('已编辑'), 'turn edit not persisted');
    return `session=${sid}, groupChars=2, authorNote=ok, turnEdit=ok`;
  });

  // 5. Novel Studio + Chapter + Markdown Export
  await check('AC-05', '小说工坊(作品/总纲/章节/Markdown导出)', async () => {
    const novel = await (await fetch(`${pBase}/api/novels`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'E2E星海纪元', premise: '星际远征', world_id: worldId, character_ids: [char1Id, char2Id], outline_md: '## 第一卷 启程' }),
    })).json();
    assert(novel.id, 'novel create failed');
    cleanup.push(() => fetch(`${pBase}/api/novels/${novel.id}`, { method: 'DELETE', headers }));

    const ch = await (await fetch(`${pBase}/api/novels/${novel.id}/chapters`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ chapter_no: 1, title: '星门开启', beat_sheet: '主角登舰', content_md: '引擎轰鸣，星门缓缓开启。', summary: '主角登舰出发' }),
    })).json();
    assert(ch.id, 'chapter create failed');

    const mdRes = await fetch(`${pBase}/api/novels/${novel.id}/export`, { headers });
    const md = await mdRes.text();
    assert(mdRes.ok && md.includes('# E2E星海纪元') && md.includes('引擎轰鸣，星门缓缓开启。'), 'novel markdown export mismatch');
    return `novel=${novel.id}, chapter=${ch.id}, exportBytes=${Buffer.byteLength(md)}`;
  });

  // 6. TTS Status Interop
  await check('AC-06', 'TTS 互操作状态探测', async () => {
    const r = await fetch(`${pBase}/api/tts/status`, { headers });
    assert(r.ok, `tts status HTTP ${r.status}`);
    const j = await r.json();
    assert(typeof j.available === 'boolean', 'invalid tts status payload');
    return `available=${j.available}`;
  });

  // Cleanup in reverse order
  for (const fn of cleanup.reverse()) {
    try { await fn(); } catch { /* ignore */ }
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n=== 验收汇总: ${results.length - failed.length}/${results.length} PASS ===`);
  if (failed.length > 0) process.exit(1);
})();
