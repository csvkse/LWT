import { apiJSON } from './api.js';

export function mountAssistant({ root, state, el, refreshAll }) {
  const shell = el('div', { class: 'asst-shell' });
  const sidebar = el('aside', { class: 'asst-sidebar' });
  const main = el('section', { class: 'asst-main' });
  shell.append(sidebar, main);
  root.replaceChildren(shell);

  let sessions = [];
  let active = null;
  let novelChapters = [];
  let busy = false;

  const ctx = () => active?.context || { novel_id: '', chapter_id: '', character_ids: [], world_ids: [] };

  async function loadChapters(novelId) {
    novelChapters = [];
    if (!novelId) return;
    try {
      const detail = await apiJSON(`/novels/${novelId}`);
      novelChapters = detail.chapters || [];
    } catch {}
  }

  async function loadSessions(selectId = '') {
    sessions = (await apiJSON('/assistant/sessions')) || [];
    const targetId = selectId || active?.id || sessions[0]?.id || '';
    if (targetId) {
      active = await apiJSON(`/assistant/sessions/${targetId}`);
      await loadChapters(active.context?.novel_id);
    } else {
      active = await apiJSON('/assistant/sessions', {
        method: 'POST',
        body: JSON.stringify({
          title: '新创作对话',
          context: { novel_id: state.novels?.[0]?.id || '' },
        }),
      });
      sessions = [active, ...sessions];
      await loadChapters(active.context?.novel_id);
    }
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
          onclick: () => loadSessions(s.id),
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

  function renderMain() {
    main.replaceChildren();
    if (!active) return;
    const c = active.context || (active.context = {});

    // 1. Context Chips Bar (Novel + Chapter with auto prior recap + Character + World)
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

    const novelTitle = (state.novels || []).find(n => n.id === c.novel_id)?.title || '未选小说';
    const chObj = novelChapters.find(ch => ch.id === c.chapter_id);
    const scopeLabel = chObj ? `第${chObj.chapter_no}章` : '全书视角';
    const ctxFold = el('details', { class: 'asst-ctx-fold' }, [
      el('summary', { text: `📌 ${novelTitle} · ${scopeLabel}（点击切换上下文）` }),
      el('div', { class: 'asst-ctx-bar' }, [
        novelSel, chSel, charSel, worldSel,
        el('span', { class: 'asst-hint', text: '聚焦章节时自动附带前序章节前情提要' }),
      ]),
    ]);
    ctxFold.open = window.innerWidth > 768;

    // 2. Message Thread + Multi-Entity ChangeSet Cards
    const thread = el('div', { class: 'asst-thread' });
    if (!(active.messages || []).length) {
      thread.append(el('div', {
        class: 'asst-empty',
        text: '在这里可以直接讨论全书剧情、承接前情写细纲，或一次性优化小说章节、共享角色卡与世界观。涉及修改将生成可勾选的变更卡片。',
      }));
    }
    for (const msg of active.messages || []) {
      const bubble = el('div', { class: `asst-msg asst-${msg.role}` }, [
        el('div', { class: 'asst-msg-role', text: msg.role === 'user' ? '你' : '✨ AI 助手' }),
        el('div', { class: 'asst-msg-body', text: msg.content || '' }),
      ]);
      if (msg.changes?.length) {
        const card = el('div', { class: 'asst-changeset' });
        const selected = new Set(msg.changes.filter(x => !x.applied).map(x => x.id));
        const statusEl = el('span', { class: 'asst-hint', text: '' });
        for (const chg of msg.changes) {
          const cb = el('input', { type: 'checkbox' });
          cb.checked = !chg.applied;
          cb.disabled = !!chg.applied;
          cb.onchange = () => cb.checked ? selected.add(chg.id) : selected.delete(chg.id);
          const itemBox = el('div', { class: 'asst-change-item' }, [
            el('label', { class: 'asst-change-head' }, [
              cb,
              el('strong', { text: `${chg.target_title} · ${chg.field}` }),
              chg.applied ? el('span', { class: 'asst-badge-done', text: '已应用' }) : null,
            ].filter(Boolean)),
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
                renderMain();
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

    // 3. Unified Composer
    const input = el('textarea', {
      class: 'asst-input',
      rows: 2,
      placeholder: '输入创作问题或修改要求（如：承接前两章写第3章细纲，并补充角色性格）…',
    });
    const sendBtn = el('button', { class: 'btn btn-primary', text: busy ? '思考中…' : '发送' });
    sendBtn.disabled = busy;
    const errEl = el('div', { class: 'asst-warn', text: '' });

    async function send() {
      const text = input.value.trim();
      if (!text || busy) return;
      busy = true;
      sendBtn.disabled = true;
      sendBtn.textContent = '思考中…';
      errEl.textContent = '';
      try {
        const res = await apiJSON(`/assistant/sessions/${active.id}/messages`, {
          method: 'POST',
          body: JSON.stringify({ message: text, context: c }),
        });
        active = res.session;
        input.value = '';
        busy = false;
        await loadSessions(active.id);
      } catch (e) {
        errEl.textContent = '请求失败：' + e.message;
        busy = false;
        sendBtn.disabled = false;
        sendBtn.textContent = '发送';
      }
    }
    sendBtn.onclick = send;
    input.onkeydown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        send();
      }
    };

    const composer = el('div', { class: 'asst-composer' }, [
      errEl,
      el('div', { class: 'asst-composer-row' }, [input, sendBtn]),
    ]);

    main.append(ctxFold, thread, composer);
    requestAnimationFrame(() => { thread.scrollTop = thread.scrollHeight; });
  }

  function render() {
    renderSidebar();
    renderMain();
  }

  loadSessions().catch(e => {
    main.replaceChildren(el('p', { class: 'asst-warn', text: '加载 AI 助手失败：' + e.message }));
  });
}
