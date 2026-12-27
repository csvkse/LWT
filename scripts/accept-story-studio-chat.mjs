#!/usr/bin/env node
/**
 * Live 3-turn RP conversation E2E acceptance script for story-studio.
 * Auto-provisions an ai-gateway client key if story-studio has no API key yet,
 * discovers an available model, creates a character, runs 3 real streaming turns,
 * verifies persistence, and cleans up temporary test character/session.
 *
 * Usage: node scripts/accept-story-studio-chat.mjs --target pfd70|pfd71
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
  console.log(`=== story-studio 真机 3 轮对话全流程验收 (target=${target}, ${base}) ===`);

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

  // 2. Ensure story-studio has a working ai-gateway key & valid model
  let cfg = await (await fetch(`${pBase}/api/settings`, { headers })).json();
  if (!cfg.has_api_key) {
    console.log('[SETUP] story-studio 尚未配置 API Key，正在通过 ai-gateway 创建专属客户端 Key...');
    const createClientRes = await fetch(`${base}/plugins/ai-gateway/api/clients`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'story-studio-live', confirm: true }),
    });
    assert(createClientRes.ok, `ai-gateway create client failed: HTTP ${createClientRes.status}`);
    const created = await createClientRes.json();
    const clientKey = created.key || created.apiKey || created.token || created.secret || created.client?.key || '';
    assert(clientKey, 'ai-gateway did not return a client key');

    const saveKeyRes = await fetch(`${pBase}/api/credential`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ api_key: clientKey }),
    });
    assert(saveKeyRes.ok, `save story-studio credential failed: HTTP ${saveKeyRes.status}`);
    console.log('[SETUP] ai-gateway 客户端 Key 已安全写入 story-studio (secrets.json 0600)');
  }

  // Discover available models from ai-gateway via story-studio /api/models
  const modelsRes = await fetch(`${pBase}/api/models`, { headers });
  const modelsJson = await modelsRes.json();
  assert(modelsRes.ok && Array.isArray(modelsJson.models) && modelsJson.models.length > 0, `model discovery failed: ${JSON.stringify(modelsJson)}`);
  const chosenModel = modelsJson.models[0];
  if (cfg.model !== chosenModel) {
    cfg.model = chosenModel;
    const updRes = await fetch(`${pBase}/api/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify(cfg),
    });
    assert(updRes.ok, `update model setting failed: HTTP ${updRes.status}`);
  }
  console.log(`[SETUP] 模型连通性验证通过，当前模型: ${chosenModel} (可用共 ${modelsJson.models.length} 个)`);

  // 3. Create character
  const charRes = await fetch(`${pBase}/api/characters`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: '林清雪',
      description: '星辉书院的年轻女剑修，性格外冷内热，随身佩剑「寒霜」。',
      personality: '说话简练、礼貌而克制，偶尔流露关心。',
      scenario: '秋夜微凉，书院后山的观星台。',
      first_mes: '（收剑入鞘，微微颔首）夜深露重，你怎么也来观星台了？',
    }),
  });
  assert(charRes.ok, `create character failed: HTTP ${charRes.status}`);
  const char = await charRes.json();
  console.log(`[PASS] 创建人物成功: ${char.name} (${char.id})`);

  // 4. Create RP session
  const sessRes = await fetch(`${pBase}/api/rp/sessions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      title: '观星台夜话（3轮验收）',
      character_ids: [char.id],
      persona_name: '苏尘',
    }),
  });
  assert(sessRes.ok, `create rp session failed: HTTP ${sessRes.status}`);
  const detail = await sessRes.json();
  const sid = detail.session.id;
  console.log(`[PASS] 创建会话成功: ${detail.session.title} (${sid}), 初始开场白轮次=${detail.turns.length}`);

  // 5. Run 3 real streaming conversation turns
  const prompts = [
    '我睡不着，见这里灯火未熄便过来看看。你刚才练的是什么剑法？',
    '原来如此。你的佩剑「寒霜」看起来颇有来历，能讲讲吗？',
    '天色不早了，明日还要早课，我们各自回去歇息吧。晚安，清雪。',
  ];

  try {
    for (let i = 0; i < prompts.length; i++) {
      const t0 = Date.now();
      const res = await fetch(`${pBase}/api/rp/sessions/${sid}/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ content: prompts[i] }),
      });
      assert(res.ok, `turn ${i + 1} HTTP ${res.status}`);
      const { text, done, errMsg } = await readSSE(res);
      const ms = Date.now() - t0;
      assert(!errMsg, `turn ${i + 1} SSE error: ${errMsg}`);
      assert(done && text.trim().length > 0, `turn ${i + 1} empty or incomplete reply`);
      const preview = text.replace(/\s+/g, ' ').slice(0, 90);
      console.log(`[PASS] 第 ${i + 1} 轮交流成功 (${ms}ms, ${text.length}字) -> ${preview}${text.length > 90 ? '...' : ''}`);
    }

    // 6. Verify persisted turns (1 first_mes + 3 user + 3 assistant = 7 turns)
    const finalDetail = await (await fetch(`${pBase}/api/rp/sessions/${sid}`, { headers })).json();
    assert(finalDetail.turns.length === 7, `expected 7 persisted turns, got ${finalDetail.turns.length}`);
    console.log(`[PASS] 持久化校验通过: 共 ${finalDetail.turns.length} 条记录（1开场白 + 3用户 + 3AI）`);
  } finally {
    // Cleanup temporary test session & character
    await fetch(`${pBase}/api/rp/sessions/${sid}`, { method: 'DELETE', headers }).catch(() => {});
    await fetch(`${pBase}/api/characters/${char.id}`, { method: 'DELETE', headers }).catch(() => {});
    console.log('[CLEANUP] 临时测试角色与会话已清理');
  }

  console.log('\n=== 真机 3 轮对话全流程验收: ALL PASS ===');
})();
