#!/usr/bin/env node
/**
 * 自动化脚本：使用「AI 通用助手（Unified AI Assistant）」10 轮联动 ReferenceRAG（RR）
 * 创作 10 章架空历史小说，并重点介绍与层层渲染女主魅力。
 *
 * 用法：
 *   node scripts/auto-create-alt-history-novel.mjs --target pfd71
 *   node scripts/auto-create-alt-history-novel.mjs --target pfd71 --kb <kbId>
 *   node scripts/auto-create-alt-history-novel.mjs --target pfd71 --title "霜华照汴京" --out ./novel-export.md
 *   node scripts/auto-create-alt-history-novel.mjs --dry-run
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseEnvFile, resolveTargetBaseUrl } from './hot-update-bundle.mjs';

const args = process.argv.slice(2);
const getArg = (flag, fallback = '') => {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
};

const target = getArg('--target', 'pfd71');
const envPath = getArg(
  '--env',
  path.resolve(process.cwd(), target === 'pfd70' ? 'env/.env.prodfordev.70' : 'env/.env.prodfordev.71')
);
const explicitKbId = getArg('--kb', '');
const novelTitle = getArg('--title', `霜华照汴京：大宁女相录`);
const outFile = getArg('--out', '');
const dryRun = args.includes('--dry-run');
const keepPrivate = args.includes('--keep-private');

// 10 章架空历史大纲与女主「沈清晏」魅力递进渲染设计
const CHAPTER_PLAN = [
  {
    no: 1,
    title: '第一章 雪夜登台，惊鸿一瞥',
    focus: '【初登场仪态与反差魅力】大宁元和九年大雪夜，御史台弹劾漕运案。重点描写沈清晏身着素青官袍步入宣政殿的清冷气场、指尖微凉却沉稳翻卷的细节、开口三言两语点破账册死穴的锋芒。',
    ragQuery: '沈清晏 漕运案 宣政殿 气质',
  },
  {
    no: 2,
    title: '第二章 算盘珠落，暗流初现',
    focus: '【智谋与洞察力魅力】户部老臣设局刁难，沈清晏在灯下复盘三省六部旧档。通过她边温茶边拆解假账、不动声色反将一军的桥段，渲染她举重若轻的聪慧与从容。',
    ragQuery: '户部 假账 沈清晏 温茶 谋略',
  },
  {
    no: 3,
    title: '第三章 汴河微服，烟火人心',
    focus: '【温情与悲悯魅力】卸下官服微服私访汴河码头，展现沈清晏脱去朝堂冷峻后的柔和一面：为流民小童递热饼、记住船工姓名的细腻温柔，与前两章的清冷形成强烈反差。',
    ragQuery: '汴河 码头 流民 沈清晏 温柔',
  },
  {
    no: 4,
    title: '第四章 曲江夜宴，言笑藏锋',
    focus: '【风华与外交魅力】权贵云集的曲江诗宴，世家贵女与藩镇使臣联手试探。重点描写沈清晏一袭月白襦裙出席时的绝代风华、借古诗回击挑衅的机敏谈吐，令满座折服。',
    ragQuery: '曲江夜宴 诗宴 世家 沈清晏 风华',
  },
  {
    no: 5,
    title: '第五章 密档失窃，孤身破局',
    focus: '【胆识与临危不乱魅力】司礼监密档夜半失窃，刺客封锁长街。描写沈清晏在暴雨竹林中冷静布疑兵、以金簪划图留记号、临危不惧反制暗桩的果敢英气。',
    ragQuery: '密档 失窃 暴雨 竹林 沈清晏',
  },
  {
    no: 6,
    title: '第六章 殿前对质，舌战群儒',
    focus: '【大义与气节魅力】早朝之上，宰辅一党借密档案发难欲置她于死地。重点渲染沈清晏立于丹墀之下，字字珠玑、以苍生社稷为盾反驳群臣的凛然正气与耀眼光芒。',
    ragQuery: '殿前对质 宰辅 丹墀 沈清晏 大义',
  },
  {
    no: 7,
    title: '第七章 孤灯旧伤，柔情一瞬',
    focus: '【脆弱感与深情魅力】风波暂歇，沈清晏独自在书房处理手腕旧伤，与男主（禁军副统领萧凛）月下对谈。通过她卸下防备时的微红眼尾与克制自持，展现令人心动的真实温度。',
    ragQuery: '萧凛 旧伤 书房 月下 沈清晏',
  },
  {
    no: 8,
    title: '第八章 边关告急，借粮安民',
    focus: '【格局与统筹魅力】北境边关急报断粮，朝廷束手无策。描写沈清晏连夜拟定“盐铁换粮”奇策，以女子之身镇住江南商帮，展现堪比名相的宏大格局与领袖魅力。',
    ragQuery: '北境 边关 盐铁换粮 江南商帮 沈清晏',
  },
  {
    no: 9,
    title: '第九章 宫变惊雷，定鼎乾坤',
    focus: '【决断与守护魅力】旧党勾结藩王夜袭皇城，沈清晏与萧凛里应外合，手持先帝密诏稳住百官、调度守城。渲染她在火光与风雪中岿然不动的绝世风骨。',
    ragQuery: '宫变 皇城 密诏 萧凛 沈清晏',
  },
  {
    no: 10,
    title: '第十章 春风紫宸，盛世初开',
    focus: '【功成身立的终极魅力】新政初定、汴京春暖。沈清晏受封同平章事（女相），回望十章风雨，在紫宸殿外迎风而立，兼具清冷风华、济世仁心与并肩看山河的柔情余韵。',
    ragQuery: '紫宸殿 女相 新政 萧凛 沈清晏',
  },
];

if (dryRun) {
  console.log(`📋 [DryRun] 目标环境: ${target} | 书名: ${novelTitle}`);
  console.log('将通过统一 AI 助手 10 轮对话 + RR 联动依次生成以下 10 章：');
  for (const ch of CHAPTER_PLAN) {
    console.log(`  Round ${String(ch.no).padStart(2, '0')}: ${ch.title}\n    焦点: ${ch.focus}`);
  }
  process.exit(0);
}

async function main() {
  const env = parseEnvFile(fs.readFileSync(envPath, 'utf8'));
  const base = resolveTargetBaseUrl(env, target);
  const root = `${base}/plugins/story-studio`;

  // 1. 登录
  const username = env.WEB_ADMIN_USERNAME || 'admin';
  const password = env.WEB_ADMIN_PASSWORD || '';
  assert(password, `missing WEB_ADMIN_PASSWORD in ${envPath}`);
  const loginRes = await fetch(`${base}/api/Auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(loginRes.status, 200, `登录失败: HTTP ${loginRes.status}`);
  const loginBody = await loginRes.json();
  const token = loginBody.token || loginBody.accessToken || loginBody.data?.token || '';
  const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] || '';
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (cookie) headers.Cookie = cookie;

  const api = async (p, body = null, method = null) => {
    const m = method || (body == null ? 'GET' : 'POST');
    const res = await fetch(`${root}/api${p}`, {
      method: m,
      headers,
      body: body != null ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${m} ${p}: ${text.slice(0, 300)}`);
    }
    return data;
  };

  console.log(`🚀 已连接 ${target} (${base})`);

  // 2. 探测 ReferenceRAG 状态与可用知识库
  const ragStatus = await api('/rag/status?refresh=1');
  const ragSourcesRes = await api('/rag/sources');
  const ragSources = ragSourcesRes.sources || [];
  const rrAvailable = Boolean(ragStatus.available);
  const selectedKb = explicitKbId
    ? { id: explicitKbId, name: explicitKbId }
    : (ragSources[0] || null);

  console.log(
    `🔎 RR 联动探测: available=${rrAvailable}, sources=${ragSources.length}` +
    (selectedKb ? `, 选定知识库=${selectedKb.name} (${selectedKb.id})` : '（当前无在线知识库，启用本地原生 Markdown 记忆分区降级模式）')
  );

  // 3. 创建女主角色卡「沈清晏」
  const heroine = await api('/characters', {
    name: '沈清晏',
    description: '大宁王朝尚书省起居舍人兼司礼监密档掌印，年方二十四。生得清冷姝丽，眉眼如远山含雪，常着素青或月白长袍。',
    personality: '外冷内热、算无遗策、临危不乱；朝堂之上锋芒毕露、言辞犀利，市井百姓面前却细腻温柔、心怀苍生。',
    background: '江南书香与盐政世家遗孤，凭真才实学破格入仕，在权臣环伺的汴京中步步为营，终成一代女相。',
    speaking_style: '语调清越从容，善用典故与留白，关键时刻一针见血。',
  });
  console.log(`👤 已创建女主角色卡: ${heroine.name} (${heroine.id})`);

  // 4. 创建架空历史小说并绑定女主 + RR 记忆库（若可用）
  const ragBindings = selectedKb
    ? [{ kb_id: selectedKb.id, kb_name: selectedKb.name, role: 'story_memory', enabled: true }]
    : [];

  const created = await api('/novels', {
    title: novelTitle,
    genre: '架空历史 / 权谋 / 大女主',
    premise: '架空大宁王朝，风雪汴京权谋暗涌。起居舍人沈清晏以惊世才智与济世仁心周旋于三省六部、世家藩镇之间，与禁军副统领萧凛携手平定朝局、开创盛世。',
    outline_md: CHAPTER_PLAN.map((c) => `- **${c.title}**：${c.focus}`).join('\n'),
    rag_bindings: ragBindings,
    memory_documents: keepPrivate ? {} : { outline: true, world: true },
  });
  const project = created.project || created;
  const novelId = project.id;
  console.log(`📚 已创建架空历史小说: 《${project.title}》 (${novelId})`);

  // 挂载女主为本书固定人物快照
  const latestRev = (await api(`/novels/${novelId}`)).project.revision;
  const castPrev = await api(`/novels/${novelId}/preview`, {
    kind: 'cast',
    mode: 'pinned',
    source_id: heroine.id,
    revision: latestRev,
  });
  await api(`/novels/${novelId}/apply`, { token: castPrev.token });

  // 预建 10 章骨架
  const chapters = [];
  for (const plan of CHAPTER_PLAN) {
    const ch = await api(`/novels/${novelId}/chapters`, {
      chapter_no: plan.no,
      title: plan.title,
      summary: plan.focus,
      content_md: `（待第 ${plan.no} 轮 AI 通用助手生成）`,
      in_memory: false,
    });
    chapters.push(ch);
  }
  console.log(`🗂️ 已初始化 10 章骨架`);

  // 5. 创建统一 AI 助手持久化会话
  const session = await api('/assistant/sessions', {
    title: `${novelTitle} · 10轮联动创作`,
    context: {
      novel_id: novelId,
      chapter_id: chapters[0].id,
      character_ids: [heroine.id],
    },
  });
  console.log(`🤖 已创建统一 AI 助手会话: ${session.id}\n`);

  // 6. 执行 10 轮 AI 通用助手 + RR 联动创作
  const summaryRows = [];
  for (let i = 0; i < CHAPTER_PLAN.length; i++) {
    const plan = CHAPTER_PLAN[i];
    const ch = chapters[i];
    const roundLabel = `Round ${String(plan.no).padStart(2, '0')}/10`;
    console.log(`=== ${roundLabel}: ${plan.title} ===`);

    // 6.1 若 RR 在线且绑定了知识库，先做前情召回（排除当前章防止自召回）
    let ragHint = '';
    if (rrAvailable && selectedKb) {
      try {
        const searchRes = await api('/rag/search', {
          query: plan.ragQuery,
          kbIds: [selectedKb.id],
          topK: 4,
          maxChunkChars: 300,
          excludeSourceKeys: [`chapters/${ch.id}.md`],
        });
        const hits = searchRes.hits || [];
        if (hits.length > 0) {
          ragHint = '\n【RR 召回前情与设定参考】\n' + hits
            .map((h, idx) => `${idx + 1}. (${h.sourceKey || h.title}) ${h.content}`)
            .join('\n');
          console.log(`  🔎 RR 召回命中 ${hits.length} 条片段`);
        }
      } catch (err) {
        console.log(`  ⚠️ RR 召回降级跳过: ${err.message}`);
      }
    }

    // 6.2 构造本轮 AI 通用助手提示词（重点强调女主魅力渲染）
    const prompt = [
      `当前为第 ${plan.no} 轮创作，请撰写《${novelTitle}》的【${plan.title}】完整正文（800~1200 字，架空历史正剧文风，画面感与古风韵味兼具）。`,
      `本轮核心任务与女主魅力渲染重点：${plan.focus}`,
      `写作要求：`,
      `1. 务必通过具体动作、微表情、衣饰细节、言谈交锋与他人侧面反应，立体烘托女主「沈清晏」的独特魅力，切忌空洞夸赞。`,
      `2. 承接前文脉络与人物关系，保持架空大宁王朝的历史质感。`,
      `3. 请直接生成针对当前章（${ch.id}）的 edits 修改提案，将完整正文写入 content_md，并更新一句精炼的 summary。`,
      ragHint,
    ].filter(Boolean).join('\n');

    let turn = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        turn = await api(`/assistant/sessions/${session.id}/messages`, {
          message: prompt,
          context: {
            novel_id: novelId,
            chapter_id: ch.id,
            character_ids: [heroine.id],
          },
        });
        break;
      } catch (err) {
        if (attempt === 3) throw err;
        console.log(`  ⚠️ 第 ${attempt} 次请求失败 (${err.message.slice(0, 80)})，${attempt * 2}s 后重试...`);
        await new Promise((r) => setTimeout(r, attempt * 2000));
      }
    }

    const changes = turn.reply?.changes || [];
    let appliedMode = 'fallback-direct';
    if (changes.length > 0 && turn.reply?.token) {
      await api(`/assistant/sessions/${session.id}/apply`, {
        token: turn.reply.token,
        selected_ids: changes.map((c) => c.id),
      });
      appliedMode = `assistant-changeset(${changes.length})`;
    } else {
      // 兜底：若模型仅返回文本未产出结构化 ChangeSet，则直接落盘本章正文
      const fallbackText = String(turn.reply?.content || '').trim();
      assert(fallbackText.length > 0, `${roundLabel} 助手返回空内容`);
      const latest = await api(`/novels/${novelId}/chapters/${ch.id}`);
      await api(`/novels/${novelId}/chapters`, {
        ...latest,
        content_md: fallbackText,
      });
    }

    // 6.3 纳入原生 Markdown 作品记忆目录（memory/chapters/<id>.md）
    const latestCh = await api(`/novels/${novelId}/chapters/${ch.id}`);
    if (!keepPrivate && !latestCh.in_memory) {
      await api(`/novels/${novelId}/chapters`, {
        ...latestCh,
        in_memory: true,
      });
    }

    const mem = await api(`/novels/${novelId}/memory`);
    const charsCount = (latestCh.content_md || '').length;
    console.log(
      `  ✅ 已落盘 (${appliedMode}) | 字数=${charsCount} | 记忆文件数=${Object.keys(mem.files || {}).length} | indexed=${mem.indexed}`
    );
    summaryRows.push({
      no: plan.no,
      title: plan.title,
      chars: charsCount,
      mode: appliedMode,
      memoryFiles: Object.keys(mem.files || {}).length,
    });
  }

  // 7. 可选导出完整 Markdown
  if (outFile) {
    const expRes = await fetch(`${root}/api/novels/${novelId}/export`, { headers });
    if (expRes.ok) {
      const md = await expRes.text();
      fs.writeFileSync(outFile, md, 'utf8');
      console.log(`\n💾 已导出完整小说 Markdown 至: ${outFile} (${md.length} 字符)`);
    }
  }

  // 8. 汇总报告
  const totalChars = summaryRows.reduce((acc, r) => acc + r.chars, 0);
  console.log('\n🎉 10 轮 AI 通用助手 + RR 联动创作完成！');
  console.log(`   作品 ID   : ${novelId}`);
  console.log(`   助手会话  : ${session.id}`);
  console.log(`   女主角色  : ${heroine.name} (${heroine.id})`);
  console.log(`   总字数    : ${totalChars}`);
  console.log(`   工作台入口: ${root}/`);
}

main().catch((err) => {
  console.error('❌ 脚本执行失败:', err);
  process.exit(1);
});
