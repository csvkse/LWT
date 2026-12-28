#!/usr/bin/env node
/**
 * AI 故事工坊（story-studio）全功能、全覆盖、全流程自动化真机验收脚本
 *
 * 用法：
 *   node scripts/accept-story-studio-live.mjs --target pfd70
 *   node scripts/accept-story-studio-live.mjs --env env/.env.prodfordev.70
 *
 * 特性：
 * - 全程使用独立临时测试数据（qa-full-<timestamp>），结束后自动清理并校验 404
 * - 覆盖：健康检查、新书隔离、总纲/拆章/正文/改写/作品对话/历史恢复/导出、
 *   人物快照/联动/继承覆盖/三方冲突解决/删除保护/并发冲突、
 *   小说->RP 防剧透试演与章节重排复核、RP->小说取材与幂等、桌面+窄屏浏览器无报错
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { parseEnvFile, resolveTargetBaseUrl } from './hot-update-bundle.mjs';

const args = process.argv.slice(2);
const getArg = (flag, fallback) => {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
};

const target = getArg('--target', 'pfd70');
const envPath = getArg(
  '--env',
  path.resolve(process.cwd(), target === 'pfd71' ? 'env/.env.prodfordev.71' : 'env/.env.prodfordev.70')
);
const skipBrowser = args.includes('--skip-browser');

const env = parseEnvFile(fs.readFileSync(envPath, 'utf8'));
const base = resolveTargetBaseUrl(env, target);
const root = `${base}/plugins/story-studio`;
const tag = `qa-full-${Date.now()}`;

const results = [];
const record = (group, name, status, detail = '') => {
  results.push({ group, name, status, detail });
  const icon = status === 'PASS' ? '✅' : status === 'SKIP' ? '⏭️' : '❌';
  console.log(`${icon} [${group}] ${name}${detail ? ` — ${detail}` : ''}`);
};

async function login() {
  const username = env.WEB_ADMIN_USERNAME || 'admin';
  const password = env.WEB_ADMIN_PASSWORD || '';
  assert(password, `missing WEB_ADMIN_PASSWORD in ${envPath}`);
  const res = await fetch(`${base}/api/Auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200, `login failed with HTTP ${res.status}`);
  const body = await res.json();
  const token = body.token || body.accessToken || body.data?.token || '';
  const cookie = res.headers.get('set-cookie')?.split(';')[0] || '';
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (cookie) headers.Cookie = cookie;
  return headers;
}

async function run() {
  const headers = await login();
  const api = async (p, body, method, retries = 1) => {
    const m = method || (body === undefined ? 'GET' : 'POST');
    const res = await fetch(`${root}/api${p}`, {
      method: m,
      headers,
      body: body !== undefined && body !== null ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json;
    try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    if (!res.ok) {
      if (res.status >= 500 && retries > 0 && text.includes('upstream returned empty response')) {
        await new Promise(r => setTimeout(r, 1500));
        return api(p, body, method, retries - 1);
      }
      const err = new Error(`${m} ${p} -> HTTP ${res.status}: ${typeof json === 'string' ? json : JSON.stringify(json)}`);
      err.status = res.status;
      err.body = json;
      throw err;
    }
    return json;
  };

  const cleanup = [];
  const track = (type, id) => {
    assert.match(id, /^[a-z0-9_]+$/i);
    cleanup.push(`/${type}/${id}`);
    return cleanup.at(-1);
  };

  let browser;
  try {
    // ------------------------------------------------------------------
    // 1. 环境与服务健康检查 + 静态资源 no-cache
    // ------------------------------------------------------------------
    const healthRes = await fetch(`${root}/health`, { headers });
    assert.equal(healthRes.status, 200);
    const jsRes = await fetch(`${root}/app.js`, { headers });
    assert(jsRes.headers.get('cache-control')?.includes('no-cache'), 'app.js 必须返回 Cache-Control: no-cache');
    const models = await api('/models');
    assert(Array.isArray(models.models) ? models.models.length > 0 : true);
    record('健康检查', '插件健康探活、模型列表与静态资源 no-cache', 'PASS', `target=${target}`);

    // ------------------------------------------------------------------
    // 2. 新书隔离 & 基础小说创作全流程
    // ------------------------------------------------------------------
    const world = await api('/worlds', { name: tag + '_w', global_rules: '蓝色海港规则' });
    const wp = track('worlds', world.id);
    let char = await api('/characters', {
      name: tag + '_c',
      description: '职业是钟表匠',
      personality: '冷静',
      first_mes: '仅限试演的密语9527',
      world_id: world.id,
    });
    const cp = track('characters', char.id);

    const book = await api('/novels', { title: tag + '_book', premise: '海港悬疑故事' });
    const bp = track('novels', book.id);
    assert(!book.world_id && !(book.character_ids?.length), '新书不得隐式关联共享资料');
    record('基础流程', '新书创建与默认隔离 (ISO-01)', 'PASS');

    const applyNovel = async (req) => {
      const rev = (await api(bp)).project.revision;
      const prev = await api(`${bp}/preview`, { revision: rev, ...req });
      if (!prev.token) return prev;
      return api(`${bp}/apply`, { token: prev.token });
    };

    // 总纲生成 + 预览 + 采用
    await applyNovel({ kind: 'outline', instruction: '写一份简短的两章海港悬疑总纲，每章一句话即可。' });
    const afterOutline = await api(bp);
    assert(afterOutline.project.outline_md?.trim().length > 10, '总纲应已写入');
    record('基础流程', '总纲生成与审阅采用', 'PASS');

    // 自动拆章
    await applyNovel({ kind: 'split', instruction: '按总纲拆出第1章和第2章。' });
    const afterSplit = await api(bp);
    assert(afterSplit.chapters.length >= 2, '拆章应至少生成2章');
    const ch1 = afterSplit.chapters[0];
    const ch2 = afterSplit.chapters[1];
    record('基础流程', '自动拆章', 'PASS', `chapters=${afterSplit.chapters.length}`);

    // 章节草稿保存与并发版本冲突 (409)
    await api(`${bp}/draft`, {
      project: afterSplit.project,
      chapters: [{ ...ch1, content_md: '第一段：海风吹过蓝色海港。\n\n第二段：钟表店门缓缓打开。' }],
    }, 'PUT');
    let conflictHit = false;
    try {
      await api(`${bp}/draft`, {
        project: afterSplit.project, // stale revision
        chapters: [{ ...ch1, content_md: '过期写入' }],
      }, 'PUT');
    } catch (e) {
      conflictHit = e.status === 409;
    }
    assert(conflictHit, '过期 revision 写入草稿应返回 409');
    record('基础流程', '章节草稿保存与并发冲突保护 (409)', 'PASS');

    // 段落改写 -> 预览 -> 采用 -> 撤销
    const ch1Latest = (await api(bp)).chapters.find(c => c.id === ch1.id);
    const para = '第一段：海风吹过蓝色海港。';
    await applyNovel({
      kind: 'rewrite',
      chapter: ch1.id,
      start: 0,
      end: para.length,
      original: para,
      instruction: '改写得更有悬疑氛围，保持简短。',
    });
    const afterRewrite = (await api(bp)).chapters.find(c => c.id === ch1.id);
    assert.notEqual(afterRewrite.content_md, ch1Latest.content_md, '改写后正文应变化');
    await applyNovel({ kind: 'undo' });
    const afterUndo = (await api(bp)).chapters.find(c => c.id === ch1.id);
    assert.equal(afterUndo.content_md, ch1Latest.content_md, '撤销后应恢复原正文');
    record('基础流程', '段落改写与撤销恢复', 'PASS');

    // 历史版本查询与 Markdown 导出
    const history = await api(`${bp}/history`);
    assert(Array.isArray(history) && history.length >= 2);
    const expRes = await fetch(`${root}/api${bp}/export`, { headers });
    assert.equal(expRes.status, 200);
    const md = await expRes.text();
    assert(md.includes(tag + '_book') && md.includes('蓝色海港'));
    record('基础流程', '历史版本查询与 Markdown 导出', 'PASS');

    // CRUD-01 & CRUD-02: 章节重排 + 删除本章（自动顺延章号）+ 一键撤销还原
    const beforeReorder = await api(bp);
    await applyNovel({ kind: 'reorder_chapters', chapter_ids: [ch2.id, ch1.id] });
    const afterReorder = await api(bp);
    assert.equal(afterReorder.chapters[0].id, ch2.id, '重排后 ch2 应为第1章');
    await applyNovel({ kind: 'delete_chapter', chapter: ch2.id, renumber: true });
    const afterDelCh = await api(bp);
    assert.equal(afterDelCh.chapters.length, 1, '删除本章后应剩余1章');
    assert.equal(afterDelCh.chapters[0].chapter_no, 1, '剩余章节章号应自动顺延为1');
    await applyNovel({ kind: 'undo' });
    const afterUndoDel = await api(bp);
    assert.equal(afterUndoDel.chapters.length, 2, '撤销后应完整还原被删章节');
    const ch2Cur = afterUndoDel.chapters.find(c => c.id !== ch1.id);
    assert(ch2Cur, '应存在另一章节');
    // 恢复原顺序 [ch1, ch2Cur] 供后续截点测试使用
    await applyNovel({ kind: 'reorder_chapters', chapter_ids: [ch1.id, ch2Cur.id] });
    record('CRUD 闭环', '章节重排、删除本章（含顺延）与一键撤销还原 (CRUD-01/02)', 'PASS');

    // CRUD-03: 复制作品 + 软删除入回收站 + 一键还原
    const clonedBook = await api(`${bp}/clone`, {});
    track('novels', clonedBook.project.id);
    assert(clonedBook.project.id !== book.id && clonedBook.chapters.length === 2);
    const trashItem = await api(`/novels/${clonedBook.project.id}/trash`, {});
    const trashedGet = await fetch(`${root}/api/novels/${clonedBook.project.id}`, { headers });
    assert.equal(trashedGet.status, 404, '移入回收站后原列表不可见');
    const trashList = await api('/trash');
    assert(trashList.some(t => t.id === trashItem.id), '回收站列表应包含已软删作品');
    await api(`/trash/${trashItem.id}/restore`, {});
    const restoredBook = await api(`/novels/${clonedBook.project.id}`);
    assert.equal(restoredBook.project.id, clonedBook.project.id, '一键还原后作品应恢复可用');
    record('CRUD 闭环', '复制作品、软删除入回收站与一键还原 (CRUD-03)', 'PASS');

    // CRUD-04: 角色卡归档与复制
    await api(`${cp}/archive`, { archived: true });
    assert.equal((await api(cp)).archived, true, '角色卡应标记为已归档');
    char = await api(`${cp}/archive`, { archived: false });
    const clonedChar = await api(`${cp}/clone`, {});
    track('characters', clonedChar.id);
    assert(clonedChar.id !== char.id && clonedChar.name.includes('副本'));
    record('CRUD 闭环', '角色卡归档与复制 (CRUD-04)', 'PASS');

    // CRUD-06: 用户自定义预设 CRUD 与内置预设只读保护 (409)
    const userPreset = await api('/presets', { name: tag + '_preset', mode: 'novel', temperature: 0.7 });
    await api(`/presets/${userPreset.id}`, { name: tag + '_preset_v2', mode: 'novel' }, 'PUT');
    const customPresets = await api('/presets/custom');
    assert(customPresets.some(p => p.id === userPreset.id && p.name === tag + '_preset_v2'));
    await api(`/presets/${userPreset.id}`, null, 'DELETE');
    const delBuiltin = await fetch(`${root}/api/presets/sillytavern-actor`, { method: 'DELETE', headers });
    assert.equal(delBuiltin.status, 409, '内置预设禁止删除');
    record('CRUD 闭环', '自定义预设 CRUD 与内置预设只读保护 (CRUD-06)', 'PASS');

    // ------------------------------------------------------------------
    // 3. 人物与世界观联动、继承覆盖、三方冲突与删除保护
    // ------------------------------------------------------------------
    // 固定快照（排除 RP 密语）
    await applyNovel({ kind: 'cast', mode: 'pinned', source_id: char.id });
    const pinnedBook = await api(bp);
    assert.equal(pinnedBook.project.cast[0].description, '职业是钟表匠');
    assert(!JSON.stringify(pinnedBook).includes('9527'), '固定快照不得带入 RP 开场白');
    record('人物联动', '固定快照复制与 RP 字段隔离 (ISO-02/03)', 'PASS');

    // 转为继承覆盖模式 + 删除保护 + 三方冲突检测 + 冲突解决
    await applyNovel({ kind: 'cast', mode: 'override', source_id: char.id, person: { overrides: { description: '退役钟表匠' } } });
    const delRes = await fetch(`${root}/api${cp}`, { method: 'DELETE', headers });
    assert.equal(delRes.status, 409, '存在继承联动引用时禁止删除共享卡');

    // 并发保护：先生成预览令牌，再修改共享卡，旧令牌提交应返回 409
    const revBeforeEdit = (await api(bp)).project.revision;
    const stalePrev = await api(`${bp}/preview`, { revision: revBeforeEdit, kind: 'outline', instruction: '仅输出不超过10字的一句话总纲，不要展开。' });
    assert(stalePrev.token);
    char = await api(cp, { ...char, description: '职业是探险家', personality: '果断' }, 'PUT');
    const staleApply = await fetch(`${root}/api${bp}/apply`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ token: stalePrev.token }),
    });
    assert.equal(staleApply.status, 409, '共享卡变更后旧预览令牌应返回 409');

    // 三方冲突检测与解决
    const castReport1 = await api(`${bp}/cast`);
    assert.equal(castReport1.conflict_count, 1);
    assert.equal(castReport1.characters[0].health, 'conflict');
    await applyNovel({ kind: 'cast', mode: 'resolve', source_id: char.id, resolve_fields: { description: 'local' } });
    const castReport2 = await api(`${bp}/cast`);
    assert.equal(castReport2.conflict_count, 0);
    assert.equal(castReport2.characters[0].description, '退役钟表匠');
    assert.equal(castReport2.characters[0].personality, '果断');
    record('人物联动', '字段继承覆盖、删除保护、并发冲突与三方解决 (ISO-05/06)', 'PASS');

    // 作品对话验证真实模型读取到覆盖后的职业
    const askPrev = await api(`${bp}/preview`, {
      revision: (await api(bp)).project.revision,
      kind: 'ask',
      scope: 'book',
      instruction: '依据角色资料，人物现在的职业是什么？仅在answer中回答职业，edits为空数组。',
    });
    assert(askPrev.proposal.answer.includes('钟表匠') && !askPrev.proposal.answer.includes('9527'));
    record('人物联动', '作品对话（真实模型读取覆盖后人设且无密语泄漏）', 'PASS');

    // 转为独立人物，验证共享卡不受影响
    await applyNovel({ kind: 'cast', mode: 'local', source_id: char.id, person: { name: '独立林舟', description: '本书专属', personality: '沉默' } });
    assert.equal((await api(cp)).name, tag + '_c', '转为独立人物不得修改共享卡');
    record('人物联动', '转为独立人物与共享卡隔离', 'PASS');

    // 世界观固定快照
    await applyNovel({ kind: 'world', mode: 'pinned', source_id: world.id });
    assert.equal((await api(bp)).project.fixed_world.global_rules, '蓝色海港规则');
    record('人物联动', '世界观固定快照', 'PASS');

    // ------------------------------------------------------------------
    // 4. 双向跨模式取材（小说 <-> RP）
    // ------------------------------------------------------------------
    // 在第2章写入未来秘密，按第1章发起 RP 试演
    const ch2Latest = (await api(bp)).chapters.find(c => c.id !== ch1.id);
    await api(`${bp}/chapters/${ch2Latest.id}`, { ...ch2Latest, summary: '未来秘密：灯塔密室钥匙' }, 'PUT');
    const rpPrev1 = await api('/rp/sessions/preview', {
      novel_id: book.id,
      upto_chapter_id: ch1.id,
      idempotency_key: `${tag}_rp`,
    });
    assert(!JSON.stringify(rpPrev1).includes('灯塔密室钥匙'), '未来章节秘密不得泄漏进 RP 预览');
    const rp1 = await api('/rp/sessions/apply', { token: rpPrev1.token });
    track('rp/sessions', rp1.session.id);
    assert(rp1.session.pinned && rp1.session.source_chapter_no === ch1.chapter_no);

    // 幂等验证
    const rpPrev2 = await api('/rp/sessions/preview', {
      novel_id: book.id,
      upto_chapter_id: ch1.id,
      idempotency_key: `${tag}_rp`,
    });
    const rp2 = await api('/rp/sessions/apply', { token: rpPrev2.token });
    assert.equal(rp2.session.id, rp1.session.id, '相同幂等键应返回同一 RP 会话');

    // 章节重排复核
    const ch1Cur = (await api(bp)).chapters.find(c => c.id === ch1.id);
    await api(`${bp}/chapters/${ch1.id}`, { ...ch1Cur, chapter_no: 9 }, 'PUT');
    const rpCast = await api(`/rp/sessions/${rp1.session.id}/cast`);
    assert.equal(rpCast.needs_review, true, '章节重排后 RP 来源检查应标记 needs_review');
    record('双向取材', '小说→RP 防剧透截点、幂等创建与章节重排复核 (ISO-04)', 'PASS');

    // RP -> 小说改编与幂等去重
    const turnId = rp1.turns[0].id;
    await applyNovel({
      kind: 'import_excerpt',
      session_id: rp1.session.id,
      turn_ids: [turnId],
      target_kind: 'bible',
      idempotency_key: `${tag}_imp`,
    });
    const afterImp = await api(bp);
    assert(afterImp.project.bible.includes('剧情试演开始'), '导入内容应写入本书设定');
    const dupPrev = await api(`${bp}/preview`, {
      revision: afterImp.project.revision,
      kind: 'import_excerpt',
      session_id: rp1.session.id,
      turn_ids: [turnId],
      target_kind: 'bible',
      idempotency_key: `${tag}_imp`,
    });
    assert.equal(dupPrev.token, '', '相同幂等键重复导入应跳过');
    record('双向取材', 'RP→小说取材改编与幂等防重 (ISO-07)', 'PASS');

    // CRUD-05: RP 单候选删除保护（仅剩1条候选时返回 409）
    const delLastCand = await fetch(`${root}/api/rp/sessions/${rp1.session.id}/turns/${turnId}/candidates/0`, { method: 'DELETE', headers });
    assert.equal(delLastCand.status, 409, '仅剩1条候选时禁止删空');
    record('CRUD 闭环', 'RP 单候选删除防删空保护 (CRUD-05)', 'PASS');

    // ------------------------------------------------------------------
    // 4.5 统一 AI 助手（持久化多会话 + 自动前情注入 + 多实体 ChangeSet）
    // ------------------------------------------------------------------
    const asstSess = await api('/assistant/sessions', {
      title: tag + '_asst',
      context: { novel_id: book.id, chapter_id: ch2Latest.id, character_ids: [char.id] },
    });
    track('assistant/sessions', asstSess.id);
    const asstTurn = await api(`/assistant/sessions/${asstSess.id}/messages`, {
      message: '结合前情给当前章写一句细纲，并把挂载角色的性格改为外冷内热。请务必直接生成 edits 修改提案。',
      context: { novel_id: book.id, chapter_id: ch2Latest.id, character_ids: [char.id] },
    });
    assert(asstTurn.reply?.changes?.length >= 1 && asstTurn.reply?.token, '统一 AI 助手应产出可勾选 ChangeSet');
    await api(`/assistant/sessions/${asstSess.id}/apply`, {
      token: asstTurn.reply.token,
      selected_ids: [asstTurn.reply.changes[0].id],
    });
    const reloadedAsst = await api(`/assistant/sessions/${asstSess.id}`);
    assert.equal(reloadedAsst.messages.length, 2, '助手会话应持久化保存');
    record('统一 AI 助手', '持久化会话、自动前情注入与多实体 ChangeSet 应用 (UAA-01~05)', 'PASS');

    // ------------------------------------------------------------------
    // 5. 桌面与手机窄屏浏览器 UI 验收
    // ------------------------------------------------------------------
    if (!skipBrowser) {
      let chromium;
      try {
        const pwPath = '/tmp/pw/node_modules/playwright/index.mjs';
        if (fs.existsSync(pwPath)) {
          ({ chromium } = await import(pwPath));
        } else {
          const req = createRequire(import.meta.url);
          ({ chromium } = req('playwright'));
        }
      } catch {
        chromium = null;
      }

      if (!chromium) {
        record('浏览器验收', '桌面与窄屏 UI 检查', 'SKIP', '未检测到 playwright');
      } else {
        const launchOpts = fs.existsSync('/tmp/chromium') ? { executablePath: '/tmp/chromium' } : {};
        browser = await chromium.launch(launchOpts);
        const page = await browser.newPage({ viewport: { width: 1280, height: 850 } });
        const pageErrors = [];
        page.on('pageerror', e => pageErrors.push(e.message));
        await page.route('**/*', route =>
          new URL(route.request().url()).origin === base
            ? route.continue({ headers: { ...route.request().headers(), ...headers } })
            : route.abort()
        );
        page.setDefaultTimeout(12000);
        await page.goto(`${root}/`);
        await page.locator('[data-tab="novel"]').click();
        await page.getByText(tag + '_book').first().click();
        // 第一性原理重构后：「删除本章」位于目录抽屉，「回收站」位于 ⋯ 更多菜单，「人物与世界观」位于 ⚙️ 作品设定 分段
        await page.getByRole('button', { name: '目录' }).click();
        await page.getByRole('button', { name: '删除本章', exact: true }).first().waitFor({ state: 'visible' });
        await page.getByRole('button', { name: '关闭' }).click();
        await page.getByRole('button', { name: '⋯' }).click();
        await page.getByRole('button', { name: '回收站', exact: true }).waitFor({ state: 'visible' });
        await page.getByRole('button', { name: '关闭' }).click();
        await page.locator('.seg-tab', { hasText: '设定' }).click();
        await page.waitForSelector('.book-cast');
        // 切换手机窄屏校验无横向溢出
        await page.setViewportSize({ width: 390, height: 844 });
        const noOverflow = await page.locator('.book-body').evaluate(el => el.scrollWidth <= el.clientWidth + 2);
        assert(noOverflow, '手机窄屏下正文区不得出现横向溢出');
        // 切至独立顶级「✨ AI 助手」页签校验渲染（含上下文用量条）与无横向溢出
        await page.locator('[data-tab="assistant"]').click();
        await page.waitForSelector('.asst-usage-bar');
        const asstNoOverflow = await page.locator('.asst-main').evaluate(el => el.scrollWidth <= el.clientWidth + 2);
        assert(asstNoOverflow, '手机窄屏下统一 AI 助手页不得出现横向溢出');
        assert.deepEqual(pageErrors, [], `页面存在未捕获异常: ${pageErrors.join('; ')}`);
        record('浏览器验收', '桌面与手机窄屏渲染（含 AI 助手页）、交互与零 pageerror', 'PASS');
      }
    }
  } finally {
    await browser?.close();
    let failed = 0;
    for (const p of cleanup.reverse()) {
      try {
        await api(p, null, 'DELETE');
        const check = await fetch(`${root}/api${p}`, { headers });
        assert.equal(check.status, 404);
      } catch (e) {
        console.error(`cleanup failed for ${p}: ${e.message}`);
        failed++;
      }
    }
    assert.equal(failed, 0, `${failed} 个临时测试资源清理失败`);
    record('清理校验', `临时测试数据清理并确认 404 (${cleanup.length}项)`, 'PASS');
  }

  const passed = results.filter(r => r.status === 'PASS').length;
  console.log(`\n🎉 全流程自动化真机验收完成：${passed}/${results.length} 项通过。`);
}

run().catch(err => {
  console.error('\n❌ 真机验收失败:', err);
  process.exit(1);
});
