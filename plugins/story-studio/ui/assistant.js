import { apiJSON, apiStreamSSE, apiUrl } from './api.js';
import { SmartScrollFSM, ScrollState } from './smart-scroll.js';
import { defaultMarkdownRenderer } from './markdown-renderer.js';
import { PresetApiAdapter, QUICK_PROMPT_SNIPPETS, openPromptManagerModal } from './prompt-picker.js';

const FIELD_LABELS = {
  title: '标题',
  premise: '简介',
  style_guide: '文风',
  bible: '设定素材',
  outline_md: '总纲',
  beat_sheet: '细纲',
  summary: '摘要',
  content_md: '正文',
  name: '姓名',
  description: '简介',
  personality: '性格',
  scenario: '场景',
  global_rules: '世界规则',
};
const fieldLabel = (f) => FIELD_LABELS[f] || f;

function fmtK(n) {
  const v = Number(n || 0);
  return v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(v);
}

function renderSafeMarkdown(raw, opts) {
  return defaultMarkdownRenderer.render(raw, opts);
}

// Client-side Canvas image downscale (max 1280px, WebP/JPEG 0.82) to prevent token/JSON bloat.
async function compressImageFile(file) {
  if (!file.type.startsWith('image/')) return file;
  try {
    const bmp = await createImageBitmap(file);
    const maxSide = 1280;
    let w = bmp.width, h = bmp.height;
    if (w > maxSide || h > maxSide) {
      const scale = maxSide / Math.max(w, h);
      w = Math.round(w * scale);
      h = Math.round(h * scale);
    }
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
    bmp.close?.();
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/webp', 0.82));
    if (blob && blob.size > 0 && blob.size < file.size) {
      return new File([blob], file.name.replace(/\.[^.]+$/, '') + '.webp', { type: 'image/webp' });
    }
  } catch {}
  return file;
}

export function mountAssistant({ root, state, el, refreshAll }) {
  const shell = el('div', { class: 'asst-shell' });
  const sidebar = el('aside', { class: 'asst-sidebar' });
  const main = el('section', { class: 'asst-main' });
  shell.append(sidebar, main);
  root.replaceChildren(shell);

  let sessions = [];
  let active = null;
  let novelChapters = [];
  let customPresets = [];
  let usageInfo = null;
  let busy = false;
  let abortCtrl = null;
  let pendingAttachments = [];
  let sendQueue = []; // [{ text, attachments }]
  let pausedForReview = false;
  let draftInput = '';
  let activeScrollFSM = null;
  const presetAdapter = new PresetApiAdapter();

  const ctx = () => active?.context || { novel_id: '', chapter_id: '', character_ids: [], world_ids: [], preset_id: '' };

  async function refreshPresets() {
    customPresets = await presetAdapter.listCustom();
  }

  async function loadChapters(novelId) {
    novelChapters = [];
    if (!novelId) return;
    try {
      const detail = await apiJSON(`/novels/${novelId}`);
      novelChapters = detail.chapters || [];
    } catch {}
  }

  async function refreshUsage() {
    if (!active?.id) { usageInfo = null; return; }
    try {
      usageInfo = await apiJSON(`/assistant/sessions/${active.id}/usage`);
    } catch {
      usageInfo = active.usage || null;
    }
  }

  async function loadSessions(selectId = '') {
    sessions = (await apiJSON('/assistant/sessions')) || [];
    const targetId = selectId || active?.id || sessions[0]?.id || '';
    if (targetId) {
      active = await apiJSON(`/assistant/sessions/${targetId}`);
      if (state.assistantContext?.novel_id) {
        active.context = { ...(active.context || {}), ...state.assistantContext };
        state.assistantContext = null;
      }
      await loadChapters(active.context?.novel_id);
    } else {
      const initCtx = state.assistantContext || { novel_id: state.novels?.[0]?.id || '' };
      state.assistantContext = null;
      active = await apiJSON('/assistant/sessions', {
        method: 'POST',
        body: JSON.stringify({ title: '新创作对话', context: initCtx }),
      });
      sessions = [active, ...sessions];
      await loadChapters(active.context?.novel_id);
    }
    await Promise.all([refreshUsage(), refreshPresets()]);
    render();
  }

  function renderSidebar() {
    sidebar.replaceChildren();
    const head = el('div', { class: 'asst-side-head' }, [
      el('strong', { text: 'AI 助手会话' }),
      el('button', {
        class: 'btn btn-sm btn-primary',
        text: '+ 新对话',
        onclick: async () => {
          sendQueue = [];
          pausedForReview = false;
          const created = await apiJSON('/assistant/sessions', {
            method: 'POST',
            body: JSON.stringify({ title: '新创作对话', context: ctx() }),
          });
          await loadSessions(created.id);
        },
      }),
    ]);
    const list = el('div', { class: 'asst-session-list' });
    for (const s of sessions) {
      const row = el('div', {
        class: 'asst-session-item' + (active && s.id === active.id ? ' active' : ''),
      }, [
        el('span', {
          class: 'asst-session-title',
          text: s.title || '未命名对话',
          onclick: () => {
            sendQueue = [];
            pausedForReview = false;
            loadSessions(s.id);
          },
        }),
        el('button', {
          class: 'btn btn-sm',
          text: '×',
          title: '删除会话',
          onclick: async (e) => {
            e.stopPropagation();
            if (!confirm(`删除会话「${s.title}」？`)) return;
            await apiJSON(`/assistant/sessions/${s.id}`, { method: 'DELETE' });
            if (active?.id === s.id) active = null;
            await loadSessions();
          },
        }),
      ]);
      list.append(row);
    }
    sidebar.append(head, list);
  }

  async function runCompact(instruction = '') {
    if (!active?.id || busy) return;
    busy = true;
    renderMain();
    try {
      const res = await apiJSON(`/assistant/sessions/${active.id}/compact`, {
        method: 'POST',
        body: JSON.stringify({ instruction }),
      });
      if (res.session) active = res.session;
      await refreshUsage();
    } finally {
      busy = false;
      renderMain();
    }
  }

  function renderMain() {
    main.replaceChildren();
    if (!active) return;
    const c = active.context || (active.context = {});

    // 1. Context Chips Bar
    const novelSel = el('select', { 'aria-label': '挂载小说' }, [
      el('option', { value: '', text: '不挂载小说（通用对话）' }),
      ...(state.novels || []).map(n => el('option', { value: n.id, text: `📖 ${n.title}` })),
    ]);
    novelSel.value = c.novel_id || '';
    novelSel.onchange = async () => {
      c.novel_id = novelSel.value;
      c.chapter_id = '';
      await loadChapters(c.novel_id);
      renderMain();
    };

    const chSel = el('select', { 'aria-label': '聚焦章节' }, [
      el('option', { value: '', text: '全书视角（全部章节摘要）' }),
      ...novelChapters.map(ch => el('option', { value: ch.id, text: `第${ch.chapter_no}章 · ${ch.title}` })),
    ]);
    chSel.value = c.chapter_id || '';
    chSel.disabled = !c.novel_id;
    chSel.onchange = () => { c.chapter_id = chSel.value; };

    const charSel = el('select', { 'aria-label': '额外挂载角色卡' }, [
      el('option', { value: '', text: '+ 挂载共享角色卡' }),
      ...(state.characters || []).map(ch => el('option', { value: ch.id, text: `👤 ${ch.name}` })),
    ]);
    charSel.value = (c.character_ids && c.character_ids[0]) || '';
    charSel.onchange = () => { c.character_ids = charSel.value ? [charSel.value] : []; };

    const worldSel = el('select', { 'aria-label': '额外挂载世界观' }, [
      el('option', { value: '', text: '+ 挂载共享世界观' }),
      ...(state.worlds || []).map(w => el('option', { value: w.id, text: `🌍 ${w.name}` })),
    ]);
    worldSel.value = (c.world_ids && c.world_ids[0]) || '';
    worldSel.onchange = () => { c.world_ids = worldSel.value ? [worldSel.value] : []; };

    const rpSel = el('select', { 'aria-label': '额外挂载 RP 会话' }, [
      el('option', { value: '', text: '+ 挂载 RP 试演片段' }),
      ...(state.sessions || []).map(s => el('option', { value: s.id, text: `🎭 ${s.title}` })),
    ]);
    rpSel.value = (c.rp_session_ids && c.rp_session_ids[0]) || '';
    rpSel.onchange = () => { c.rp_session_ids = rpSel.value ? [rpSel.value] : []; };

    const presetSel = el('select', { 'aria-label': '提示词预设' }, [
      el('option', { value: '', text: '🎨 默认助手提示词' }),
      ...customPresets.map(p => el('option', { value: p.id, text: `🎨 ${p.name} (${p.mode || 'general'})` })),
    ]);
    presetSel.value = c.preset_id || '';
    presetSel.onchange = () => { c.preset_id = presetSel.value; };

    const managePresetsBtn = el('button', {
      class: 'btn btn-sm',
      text: '⚙ 管理提示词',
      title: '新建、编辑或删除自定义提示词预设',
      onclick: () => openPromptManagerModal({
        el,
        onChange: async () => {
          await refreshPresets();
          renderMain();
        },
      }),
    });

    const novelTitle = (state.novels || []).find(n => n.id === c.novel_id)?.title || '未选小说';
    const chObj = novelChapters.find(ch => ch.id === c.chapter_id);
    const scopeLabel = chObj ? `第${chObj.chapter_no}章` : '全书视角';
    const activePresetName = customPresets.find(p => p.id === c.preset_id)?.name;
    const presetBadge = activePresetName ? ` · 🎨 ${activePresetName}` : '';
    const ctxFold = el('details', { class: 'asst-ctx-fold' }, [
      el('summary', { text: `📌 ${novelTitle} · ${scopeLabel}${presetBadge}（点击切换上下文与提示词）` }),
      el('div', { class: 'asst-ctx-bar' }, [
        novelSel, chSel, charSel, worldSel, rpSel, presetSel, managePresetsBtn,
        el('span', { class: 'asst-hint', text: '聚焦章节时自动附带前序章节前情提要' }),
      ]),
    ]);
    ctxFold.open = window.innerWidth > 768;

    // 1.5 Context Usage Meter + Compact Button
    const u = usageInfo || active.usage || { prompt_tokens: 0, context_window: state.settings?.context_window || 32768, ratio: 0 };
    const pct = Math.min(100, Math.round((u.ratio || 0) * 100));
    const fillCls = 'asst-usage-fill' + (pct >= 80 ? ' danger' : pct >= 60 ? ' warn' : '');
    const bd = u.breakdown || {};
    const usageTitle = `系统 ${fmtK(bd.system)} · 小说 ${fmtK(bd.novel)} · 历史 ${fmtK(bd.history)} · 附件 ${fmtK(bd.attachments)}`;
    const compactBtn = el('button', {
      class: 'btn btn-sm',
      text: '🗜 压缩',
      title: '非破坏性压缩早期对话，释放上下文空间（保留近期对话与未应用提案）',
      onclick: () => runCompact(''),
    });
    compactBtn.disabled = busy;
    const traceBtn = el('button', {
      class: 'btn btn-sm',
      text: '🔍 链路',
      title: '查看最近工具调用耗时与只读缓存命中记录 (/api/traces)',
      onclick: async () => {
        try {
          const data = await apiJSON('/traces');
          const list = Array.isArray(data?.traces) ? data.traces : [];
          const lines = list.length
            ? list.slice(0, 12).map(t => `${t.createdAt || ''} | ${t.tool} | ${t.status} | ${t.durationMs}ms${t.cached ? ' [CACHE]' : ''}`)
            : ['暂无工具链路记录'];
          window.alert(`最近工具链路记录 (${list.length}):\n\n${lines.join('\n')}`);
        } catch (err) {
          window.alert(`获取链路记录失败: ${err?.message || err}`);
        }
      },
    });
    const usageBar = el('div', { class: 'asst-usage-bar', title: usageTitle }, [
      el('span', { text: `上下文 ${fmtK(u.prompt_tokens)} / ${fmtK(u.context_window)} (${pct}%)` }),
      el('div', { class: 'asst-usage-track' }, [
        el('div', { class: fillCls, style: `width:${pct}%` }),
      ]),
      active.compact_summary ? el('span', { class: 'asst-hint', text: '已含摘要' }) : null,
      compactBtn,
      traceBtn,
    ].filter(Boolean));

    // 2. Message Thread + Multi-Entity ChangeSet Cards
    if (activeScrollFSM) {
      activeScrollFSM.detach();
      activeScrollFSM = null;
    }
    const threadWrap = el('div', { class: 'asst-thread-wrap' });
    const thread = el('div', { class: 'asst-thread' });
    const jumpBottomBtn = el('button', {
      class: 'btn btn-sm asst-jump-bottom',
      text: '↓ 回到底部',
      style: 'display:none;',
      onclick: () => activeScrollFSM?.resumeFollow(),
    });
    threadWrap.append(thread, jumpBottomBtn);
    activeScrollFSM = new SmartScrollFSM(thread, {
      onStateChange: (st) => {
        const show = st === ScrollState.USER_DETACHED;
        jumpBottomBtn.style.display = show ? 'inline-flex' : 'none';
        if (show) jumpBottomBtn.textContent = busy ? '↓ 有新内容' : '↓ 回到底部';
      },
    });
    if (!(active.messages || []).length) {
      thread.append(el('div', {
        class: 'asst-empty',
        text: '在这里可以直接讨论全书剧情、上传参考图/设定文档、输入 /compact 压缩上下文，或生成期间继续排队发送。',
      }));
    }
    for (const msg of active.messages || []) {
      const bodyEl = el('div', { class: 'asst-msg-body' });
      if (msg.role === 'assistant') {
        bodyEl.innerHTML = renderSafeMarkdown(msg.content || '');
      } else {
        bodyEl.textContent = msg.content || '';
      }
      const bubbleKids = [
        el('div', { class: 'asst-msg-role', text: msg.role === 'user' ? '你' : '✨ AI 助手' }),
        bodyEl,
      ];
      if (msg.attachments?.length) {
        const grid = el('div', { class: 'asst-att-grid' });
        for (const att of msg.attachments) {
          if (att.kind === 'image') {
            grid.append(el('img', {
              class: 'asst-att-thumb',
              src: apiUrl(`/assistant/uploads/${att.id}`),
              alt: att.name,
              title: att.name,
            }));
          } else {
            grid.append(el('span', { class: 'asst-chip', text: `📄 ${att.name}` }));
          }
        }
        bubbleKids.push(grid);
      }
      const bubble = el('div', { class: `asst-msg asst-${msg.role}` }, bubbleKids);
      if (msg.changes?.length) {
        const card = el('div', { class: 'asst-changeset' });
        const selected = new Set(msg.changes.filter(x => !x.applied).map(x => x.id));
        const statusEl = el('span', { class: 'asst-hint', text: '' });
        for (const chg of msg.changes) {
          const titleText = `${chg.target_title} · ${fieldLabel(chg.field)}`;
          if (chg.applied) {
            const doneFold = el('details', { class: 'asst-change-done' }, [
              el('summary', { class: 'asst-change-head' }, [
                el('span', { class: 'asst-badge-done', text: '✅ 已应用' }),
                el('strong', { text: titleText }),
              ]),
              el('div', { class: 'asst-diff' }, [
                el('div', { class: 'asst-diff-old', text: '原值：' + (chg.before || '（空）').slice(0, 160) }),
                el('div', { class: 'asst-diff-new', text: '新值：' + (chg.after || '（空）').slice(0, 260) }),
              ]),
            ]);
            card.append(doneFold);
            continue;
          }
          const cb = el('input', { type: 'checkbox' });
          cb.checked = true;
          cb.onchange = () => cb.checked ? selected.add(chg.id) : selected.delete(chg.id);
          const itemBox = el('div', { class: 'asst-change-item' }, [
            el('label', { class: 'asst-change-head' }, [
              cb,
              el('strong', { text: titleText }),
            ]),
            chg.impact_warning ? el('div', { class: 'asst-warn', text: '⚠️ ' + chg.impact_warning }) : null,
            el('div', { class: 'asst-diff' }, [
              el('div', { class: 'asst-diff-old', text: '原值：' + (chg.before || '（空）').slice(0, 160) }),
              el('div', { class: 'asst-diff-new', text: '新值：' + (chg.after || '（空）').slice(0, 260) }),
            ]),
          ].filter(Boolean));
          card.append(itemBox);
        }
        const hasPending = msg.changes.some(x => !x.applied);
        if (hasPending && msg.token) {
          const applyBtn = el('button', {
            class: 'btn btn-sm btn-primary',
            text: '应用选中修改',
            onclick: async () => {
              if (!selected.size) { statusEl.textContent = '请至少勾选一项修改'; return; }
              applyBtn.disabled = true;
              statusEl.textContent = '正在应用…';
              try {
                const res = await apiJSON(`/assistant/sessions/${active.id}/apply`, {
                  method: 'POST',
                  body: JSON.stringify({ token: msg.token, selected_ids: Array.from(selected) }),
                });
                active = res.session;
                await refreshAll?.();
                await loadChapters(active.context?.novel_id);
                await refreshUsage();
                if (pausedForReview && sendQueue.length > 0) {
                  pausedForReview = false;
                  renderMain();
                  drainQueue();
                } else {
                  renderMain();
                }
              } catch (e) {
                statusEl.textContent = '应用失败：' + e.message;
                applyBtn.disabled = false;
              }
            },
          });
          card.append(el('div', { class: 'asst-change-actions' }, [applyBtn, statusEl]));
        }
        bubble.append(card);
      }
      thread.append(bubble);
    }

    // 3. Queue Bar + Pending Attachments + Unified Composer
    const errEl = el('div', { class: 'asst-warn', text: '' });

    const queueBox = sendQueue.length > 0 ? el('div', { class: 'asst-queue-bar' }, [
      el('div', { class: 'btn-group', style: 'justify-content:space-between;' }, [
        el('span', { text: pausedForReview ? `⏸ 队列已暂停等待审阅变更（剩余 ${sendQueue.length} 条）` : `⏳ 排队待发送（${sendQueue.length} 条）` }),
        el('div', { class: 'btn-group' }, [
          pausedForReview ? el('button', {
            class: 'btn btn-sm btn-primary',
            text: '继续队列',
            onclick: () => { pausedForReview = false; drainQueue(); },
          }) : null,
          el('button', {
            class: 'btn btn-sm',
            text: '清空队列',
            onclick: () => { sendQueue = []; pausedForReview = false; renderMain(); },
          }),
        ].filter(Boolean)),
      ]),
      el('div', { class: 'asst-chips' }, sendQueue.map((item, idx) => el('span', { class: 'asst-chip' }, [
        el('span', { class: 'asst-chip-text', text: `${idx + 1}. ${item.text || '[附件]'}` }),
        el('button', {
          text: '×',
          title: '移除排队项',
          onclick: () => { sendQueue.splice(idx, 1); if (!sendQueue.length) pausedForReview = false; renderMain(); },
        }),
      ]))),
    ]) : null;

    const attChips = pendingAttachments.length > 0 ? el('div', { class: 'asst-chips' }, pendingAttachments.map((att, idx) => el('span', { class: 'asst-chip' }, [
      el('span', { class: 'asst-chip-text', text: `${att.kind === 'image' ? '🖼️' : '📄'} ${att.name}` }),
      el('button', {
        text: '×',
        title: '移除附件',
        onclick: () => { pendingAttachments.splice(idx, 1); renderMain(); },
      }),
    ]))) : null;

    const filePicker = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,.md,.txt,.json,.csv', style: 'display:none;' });
    filePicker.onchange = async () => {
      const rawFile = filePicker.files?.[0];
      filePicker.value = '';
      if (!rawFile) return;
      errEl.textContent = '正在上传附件…';
      try {
        const processed = await compressImageFile(rawFile);
        const fd = new FormData();
        fd.append('file', processed, processed.name);
        const res = await fetch(apiUrl('/assistant/uploads'), { method: 'POST', credentials: 'same-origin', body: fd });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        pendingAttachments.push(data);
        errEl.textContent = '';
        renderMain();
      } catch (e) {
        errEl.textContent = '附件上传失败：' + e.message;
      }
    };
    const attachBtn = el('button', {
      class: 'btn',
      text: '📎',
      title: '上传参考图片或文本文件(.md/.txt/.json/.csv)',
      onclick: () => filePicker.click(),
    });

    const input = el('textarea', {
      class: 'asst-input',
      rows: 2,
      placeholder: '输入创作问题、/compact 压缩上下文，或生成中继续输入加入队列…',
    });
    input.value = draftInput;
    input.oninput = () => { draftInput = input.value; };

    const sendBtn = el('button', { class: 'btn btn-primary', text: busy ? '+ 排队' : '发送' });
    const stopBtn = busy ? el('button', {
      class: 'btn btn-danger',
      text: '⏹ 停止',
      onclick: () => {
        abortCtrl?.abort();
        pausedForReview = sendQueue.length > 0;
      },
    }) : null;

    async function executeOne(text, attachments) {
      if (text.startsWith('/compact')) {
        await runCompact(text.replace(/^\/compact\s*/, ''));
        return;
      }
      busy = true;
      abortCtrl = new AbortController();
      renderMain();

      const liveThread = main.querySelector('.asst-thread');
      const liveRole = el('div', { class: 'asst-msg-role', text: '✨ AI 助手（流式生成中）' });
      const liveBody = el('div', { class: 'asst-msg-body', text: '正在思考…' });
      const liveBubble = el('div', { class: 'asst-msg asst-assistant' }, [
        liveRole,
        liveBody,
      ]);
      liveThread?.append(
        el('div', { class: 'asst-msg asst-user' }, [
          el('div', { class: 'asst-msg-role', text: '你' }),
          el('div', { class: 'asst-msg-body', text: text || '（已上传附件）' }),
        ]),
        liveBubble,
      );
      activeScrollFSM?.resumeFollow();

      let streamed = '';
      let donePayload = null;
      let renderScheduled = false;
      const flushLiveRender = () => {
        renderScheduled = false;
        liveBody.innerHTML = defaultMarkdownRenderer.renderStreaming(streamed);
        activeScrollFSM?.follow();
      };
      try {
        await apiStreamSSE(
          `/assistant/sessions/${active.id}/messages`,
          { message: text, context: c, attachment_ids: attachments.map(a => a.id) },
          {
            signal: abortCtrl.signal,
            onStatus: (statusText) => {
              if (!statusText) return;
              liveRole.textContent = `✨ AI 助手（${statusText}）`;
              if (!streamed) {
                liveBody.textContent = statusText;
              }
            },
            onDelta: (chunk) => {
              const piece = typeof chunk === 'string' ? chunk : (chunk?.text || '');
              if (!piece) return;
              if (!streamed) {
                liveRole.textContent = '✨ AI 助手（流式生成中）';
              }
              streamed += piece;
              if (!renderScheduled) {
                renderScheduled = true;
                requestAnimationFrame(flushLiveRender);
              }
            },
            onDone: (data) => { donePayload = data; },
            onError: (data) => { throw new Error(data?.message || '流式生成失败'); },
          },
        );
        if (donePayload?.session) active = donePayload.session;
        busy = false;
        abortCtrl = null;
        await loadSessions(active.id);

        const lastReply = donePayload?.reply;
        const pauseEnabled = state.settings?.agent_queue_pause_on_changeset !== false;
        if (pauseEnabled && lastReply?.changes?.some(x => !x.applied) && sendQueue.length > 0) {
          pausedForReview = true;
          renderMain();
          return;
        }
        if (sendQueue.length > 0 && !pausedForReview) {
          drainQueue();
        }
      } catch (e) {
        liveBubble.remove();
        busy = false;
        abortCtrl = null;
        if (e.name !== 'AbortError') {
          errEl.textContent = '请求失败：' + e.message;
        }
        renderMain();
      }
    }

    function drainQueue() {
      if (busy || pausedForReview || !sendQueue.length) return;
      const next = sendQueue.shift();
      executeOne(next.text, next.attachments);
    }

    function handleSendOrQueue() {
      const text = input.value.trim();
      if (!text && pendingAttachments.length === 0) return;
      const atts = pendingAttachments.slice();
      pendingAttachments = [];
      draftInput = '';
      input.value = '';
      if (busy || pausedForReview) {
        sendQueue.push({ text, attachments: atts });
        renderMain();
        return;
      }
      executeOne(text, atts);
    }

    sendBtn.onclick = handleSendOrQueue;
    input.onkeydown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        handleSendOrQueue();
      }
    };

    const quickPromptBar = el('div', { class: 'asst-quick-prompts' }, QUICK_PROMPT_SNIPPETS.map(item => el('button', {
      class: 'btn btn-sm asst-quick-chip',
      text: item.label,
      title: item.text,
      onclick: () => {
        input.value = input.value ? `${input.value}\n${item.text}` : item.text;
        draftInput = input.value;
        input.focus();
      },
    })));

    const composer = el('div', { class: 'asst-composer' }, [
      errEl,
      queueBox,
      attChips,
      quickPromptBar,
      filePicker,
      el('div', { class: 'asst-composer-row' }, [attachBtn, input, sendBtn, stopBtn].filter(Boolean)),
    ].filter(Boolean));

    main.append(ctxFold, usageBar, threadWrap, composer);
    requestAnimationFrame(() => { activeScrollFSM?.resumeFollow(); });
  }

  function render() {
    renderSidebar();
    renderMain();
  }

  loadSessions().catch(e => {
    main.replaceChildren(el('div', { class: 'asst-warn', text: '加载 AI 助手失败：' + e.message }));
  });
}
