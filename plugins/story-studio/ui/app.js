import { apiJSON, apiStreamSSE, apiUrl } from './api.js';

const state = {
  tab: 'rp',
  worlds: [],
  characters: [],
  sessions: [],
  novels: [],
  settings: null,
  activeSession: null,
  activeNovel: null,
  activeChapterId: null,
  rpLength: 'long',
  rpStyle: 'default',
  rpMsgType: 'chat',
  rpModel: '',
  availableModels: [],
  serverPresets: [],
  selectedPackKeys: new Set(),
  novelWords: 2000,
  autoSummarize: true,
  rewriteUndo: '',
  streaming: false,
  abortCtrl: null,
  lastError: '',
  sidebarOpen: false,
  toolsOpen: false,
};

const $workspace = document.getElementById('workspace');
const $status = document.getElementById('status-pill');
const $appShell = document.getElementById('app');

// Scroll active messages into view when mobile virtual keyboard opens, without overriding iframe height.
if (window.visualViewport) {
  let prevHeight = window.visualViewport.height;
  window.visualViewport.addEventListener('resize', () => {
    const vh = window.visualViewport.height;
    const body = document.getElementById('rp-messages');
    if (body && vh < prevHeight - 60) {
      requestAnimationFrame(() => { body.scrollTop = body.scrollHeight; });
    }
    prevHeight = vh;
  });
}

function friendlyError(msg) {
  const s = String(msg || '');
  if (s.includes('401') || s.includes('client_key_invalid') || s.includes('missing client key')) {
    return '模型鉴权失败 (HTTP 401)：请前往「⚙️ 模型设置」填写 ai-gateway 客户端 Key 或外部 API Key。';
  }
  return s;
}

function setStatus(msg) {
  $status.textContent = msg;
}

function countWords(text) {
  return (text || '').replace(/\s+/g, '').length;
}

// Smart auto-scroll: yields control immediately on touch/wheel/scroll-up,
// never fights user gestures, and preserves scroll position across final re-render.
function attachSmartScroll(container) {
  if (!container) return { follow: () => {}, detach: () => {}, isManual: () => false, getScrollTop: () => 0 };
  let autoFollow = true;
  let touching = false;
  let lastScrollTop = container.scrollTop;

  const onTouchStart = () => { touching = true; autoFollow = false; };
  const onTouchEnd = () => {
    touching = false;
    const dist = container.scrollHeight - container.scrollTop - container.clientHeight;
    if (dist <= 12) autoFollow = true;
  };
  const onWheel = (e) => {
    if (e.deltaY < 0) autoFollow = false;
  };
  const onScroll = () => {
    const cur = container.scrollTop;
    const dist = container.scrollHeight - cur - container.clientHeight;
    if (cur < lastScrollTop - 2) {
      autoFollow = false;
    } else if (!touching && dist <= 12) {
      autoFollow = true;
    }
    lastScrollTop = cur;
  };

  container.addEventListener('touchstart', onTouchStart, { passive: true });
  container.addEventListener('touchend', onTouchEnd, { passive: true });
  container.addEventListener('wheel', onWheel, { passive: true });
  container.addEventListener('scroll', onScroll, { passive: true });
  return {
    follow: () => {
      if (autoFollow && !touching) {
        container.scrollTop = container.scrollHeight;
        lastScrollTop = container.scrollTop;
      }
    },
    isManual: () => !autoFollow,
    getScrollTop: () => container.scrollTop,
    detach: () => {
      container.removeEventListener('touchstart', onTouchStart);
      container.removeEventListener('touchend', onTouchEnd);
      container.removeEventListener('wheel', onWheel);
      container.removeEventListener('scroll', onScroll);
    },
  };
}

// XSS-safe rich RP renderer: highlights "quotes" and italicizes *actions*.
function renderRichRP(text) {
  const wrap = el('div', { class: 'msg-content' });
  let src = String(text || '');
  let statusBlock = '';
  const statusMatch = src.match(/<status>([\s\S]*?)<\/status>/i) || src.match(/<details>[\s\S]*?<\/summary>([\s\S]*?)<\/details>/i);
  if (statusMatch) {
    statusBlock = statusMatch[1].trim();
    src = src.replace(statusMatch[0], '').trimEnd();
  }
  const re = /(“[^”\n]+”|"[^"\n]+"|\*[^*\n]+\*)/g;
  let last = 0;
  let m;
  while ((m = re.exec(src)) !== null) {
    if (m.index > last) wrap.appendChild(document.createTextNode(src.slice(last, m.index)));
    const tok = m[0];
    if (tok.startsWith('*') && tok.endsWith('*')) {
      wrap.appendChild(el('span', { class: 'rp-action', text: tok.slice(1, -1) }));
    } else {
      wrap.appendChild(el('span', { class: 'rp-quote', text: tok }));
    }
    last = re.lastIndex;
  }
  if (last < src.length) wrap.appendChild(document.createTextNode(src.slice(last)));
  if (statusBlock) {
    wrap.appendChild(el('details', { class: 'rp-status-card' }, [
      el('summary', { text: '📋 人物状态与内心独白' }),
      el('div', { class: 'rp-status-body', text: statusBlock }),
    ]));
  }
  return wrap;
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  for (const c of children) {
    if (typeof c === 'string') node.appendChild(document.createTextNode(c));
    else if (c) node.appendChild(c);
  }
  return node;
}

// Built-in mobile-friendly modal form (replaces window.prompt)
function openModal(title, bodyNodes, onSubmit, submitText = '保存') {
  const backdrop = el('div', { class: 'modal-backdrop' });
  const close = () => backdrop.remove();
  const card = el('div', { class: 'modal-card' }, [
    el('div', { class: 'modal-header' }, [
      el('span', { text: title }),
      el('button', { class: 'btn btn-sm', text: '✕', onclick: close }),
    ]),
    ...bodyNodes,
    el('div', { class: 'modal-footer' }, [
      el('button', { class: 'btn btn-sm', text: '取消', onclick: close }),
      el('button', {
        class: 'btn btn-primary btn-sm', text: submitText,
        onclick: async (e) => {
          const btn = e.currentTarget;
          if (btn.disabled) return;
          const origText = btn.textContent;
          btn.disabled = true;
          btn.textContent = '⏳ 处理中...';
          try {
            const ok = await onSubmit();
            if (ok !== false) close();
          } finally {
            btn.disabled = false;
            btn.textContent = origText;
          }
        },
      }),
    ]),
  ]);
  backdrop.appendChild(card);
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });
  document.body.appendChild(backdrop);
}

async function refreshAll() {
  const [w, c, s, n, cfg] = await Promise.all([
    apiJSON('/worlds'),
    apiJSON('/characters'),
    apiJSON('/rp/sessions'),
    apiJSON('/novels'),
    apiJSON('/settings'),
  ]);
  state.worlds = w.items || [];
  state.characters = c.items || [];
  state.sessions = s.items || [];
  state.novels = n.items || [];
  state.settings = cfg;
  if (cfg.default_rp_length) state.rpLength = cfg.default_rp_length;
  if (cfg.default_novel_words) state.novelWords = cfg.default_novel_words;
  if (!state.rpModel && cfg.model) state.rpModel = cfg.model;
  apiJSON('/models').then((m) => { state.availableModels = m.models || []; }).catch(() => {});
  apiJSON('/presets').then((p) => { state.serverPresets = p.items || []; }).catch(() => {});
}

function render() {
  document.querySelectorAll('#main-tabs .tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === state.tab);
  });
  $workspace.innerHTML = '';
  if (state.tab === 'rp') renderRP();
  else if (state.tab === 'novel') renderNovel();
  else if (state.tab === 'bible') renderBible();
  else if (state.tab === 'settings') renderSettings();
}

// --- Roleplay View ---
function renderRP() {
  const showSidebar = state.sidebarOpen || !state.activeSession;
  const sidebarBackdrop = el('div', {
    class: `sidebar-backdrop ${showSidebar && state.activeSession ? 'show' : ''}`,
    onclick: () => { state.sidebarOpen = false; render(); },
  });
  const sidebar = el('aside', { class: `sidebar ${showSidebar ? '' : 'collapsed'}` }, [
    el('div', { class: 'sidebar-header' }, [
      el('strong', { text: '角色扮演会话' }),
      el('button', { class: 'btn btn-primary btn-sm', text: '+ 新建', onclick: openCreateRPSessionModal }),
    ]),
    el('div', { class: 'sidebar-list' }, state.sessions.map((s) =>
      el('div', {
        class: `list-item ${state.activeSession?.session?.id === s.id ? 'active' : ''}`,
        onclick: () => { state.sidebarOpen = false; loadRPSession(s.id); },
      }, [
        el('div', {}, [
          el('div', { class: 'list-item-title', text: s.title }),
          el('div', { class: 'list-item-sub', text: `${s.turn_count || 0} 轮 · ${s.persona_name || '玩家'}` }),
        ]),
        el('button', {
          class: 'btn btn-danger btn-sm', text: '×',
          onclick: async (e) => {
            e.stopPropagation();
            if (!confirm('删除该会话？')) return;
            await apiJSON(`/rp/sessions/${s.id}`, { method: 'DELETE' });
            if (state.activeSession?.session?.id === s.id) state.activeSession = null;
            await refreshAll();
            render();
          },
        }),
      ])
    )),
  ]);

  const main = el('section', { class: 'main-pane' });
  if (!state.activeSession) {
    main.appendChild(el('div', { class: 'empty-hint', text: '请选择或新建一个角色扮演会话（需先在设定库创建角色卡）。' }));
  } else {
    const sess = state.activeSession.session;
    const turns = state.activeSession.turns || [];

    const persistSessionPrefs = async (patch) => {
      Object.assign(sess, patch);
      try {
        await apiJSON(`/rp/sessions/${sess.id}`, { method: 'PUT', body: JSON.stringify(sess) });
      } catch (_) {}
    };

    const lenSelect = el('select', {
      style: 'width:auto;',
      onchange: (e) => {
        state.rpLength = e.target.value;
        persistSessionPrefs({ rp_length: state.rpLength });
        setStatus(`本会话字数档位已保存`);
      },
    }, [
      el('option', { value: 'short', text: '简短 (200~350字)' }),
      el('option', { value: 'medium', text: '适中 (450~700字)' }),
      el('option', { value: 'long', text: '细腻长文 (800~1200字)' }),
      el('option', { value: 'epic', text: '超长沉浸 (1400~2000字)' }),
    ]);
    lenSelect.value = state.rpLength;

    const styleSelect = el('select', {
      style: 'width:auto;',
      onchange: (e) => {
        state.rpStyle = e.target.value;
        persistSessionPrefs({ rp_style: state.rpStyle });
        setStatus(`本会话文风已保存`);
      },
    }, [
      el('option', { value: 'default', text: '文风: 默认自然' }),
      el('option', { value: 'modern', text: '文风: 现代日常' }),
      el('option', { value: 'wuxia', text: '文风: 古风仙侠' }),
      el('option', { value: 'mystery', text: '文风: 悬疑推理' }),
      el('option', { value: 'lightnovel', text: '文风: 轻小说' }),
      el('option', { value: 'romance', text: '文风: 情感张力/慢镜头' }),
      el('option', { value: 'charm', text: '文风: 妩媚撩人/魅力拉扯' }),
    ]);
    styleSelect.value = state.rpStyle;

    let modelSelect = null;
    if (state.availableModels.length > 0) {
      const defModel = (state.settings && state.settings.model) || 'default';
      const isCodeModel = (m) => /\bcode|coder\b/i.test(m);
      const modelOptions = [
        el('option', { value: '', text: `跟随全局 (${defModel})` }),
        ...state.availableModels.map((m) => el('option', {
          value: m,
          text: isCodeModel(m) ? `${m}（代码模型·不推荐写作）` : m,
        })),
      ];
      modelSelect = el('select', {
        style: 'width:auto;max-width:190px;',
        onchange: (e) => {
          state.rpModel = e.target.value;
          persistSessionPrefs({ rp_model: state.rpModel });
          setStatus(state.rpModel ? `本会话已切模型: ${state.rpModel}` : `本会话已恢复跟随全局默认 (${defModel})`);
        },
      }, modelOptions);
      modelSelect.value = (sess.rp_model && state.availableModels.includes(sess.rp_model)) ? sess.rp_model : '';
    }

    const headerTitleChildren = [
      el('button', {
        class: 'btn btn-sm', text: '☰',
        title: '展开/收起会话列表',
        onclick: () => { state.sidebarOpen = !state.sidebarOpen; render(); },
      }),
      el('strong', { text: sess.title, style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;' }),
    ];
    if (sess.parent_session_id) {
      headerTitleChildren.push(el('button', {
        class: 'btn btn-sm', text: '🌿 父剧情',
        title: '返回父会话',
        onclick: () => loadRPSession(sess.parent_session_id),
      }));
    }
    const header = el('div', { class: 'pane-header' }, [
      el('div', { style: 'display:flex;align-items:center;gap:6px;min-width:0;overflow:hidden;' }, headerTitleChildren),
      el('div', { class: 'btn-group', style: 'flex-wrap:nowrap;' }, [
        el('button', {
          class: state.toolsOpen ? 'btn btn-primary btn-sm' : 'btn btn-sm',
          text: state.toolsOpen ? '▲ 收起' : '⚙ 选项',
          onclick: () => { state.toolsOpen = !state.toolsOpen; render(); },
        }),
        el('button', {
          class: 'btn btn-sm', text: '⚡ 突发',
          title: '由幕后导演注入一个突发事件并让角色现场反应',
          onclick: () => triggerTwist(sess.id),
        }),
        el('button', {
          class: 'btn btn-sm', text: '▶ 续演',
          onclick: () => sendRP(sess.id, '', '', true),
        }),
      ]),
    ]);

    const stateSelect = el('select', {
      style: 'width:auto;',
      onchange: async (e) => {
        sess.narrative_state = e.target.value;
        sess.state_turns = 0;
        await apiJSON(`/rp/sessions/${sess.id}`, { method: 'PUT', body: JSON.stringify(sess) });
        setStatus(`剧情阶段: ${e.target.selectedOptions[0].text}`);
      },
    }, [
      el('option', { value: 'opening', text: '阶段: 开篇铺垫' }),
      el('option', { value: 'daily', text: '阶段: 日常升温' }),
      el('option', { value: 'tension', text: '阶段: 张力拉扯' }),
      el('option', { value: 'climax', text: '阶段: 高潮转折' }),
      el('option', { value: 'aftermath', text: '阶段: 余韵沉淀' }),
    ]);
    stateSelect.value = sess.narrative_state || 'opening';

    const activeStrats = new Set((sess.active_strategies && sess.active_strategies.length > 0)
      ? sess.active_strategies
      : ['appearance', 'cinematic', 'proactive', 'anti_cliche']);
    const stratDefs = [
      ['appearance', '外貌特写'],
      ['cinematic', '电影五感'],
      ['proactive', '主动推进'],
      ['anti_cliche', '去套话'],
    ];
    const stratBtns = stratDefs.map(([sid, label]) => el('button', {
      class: activeStrats.has(sid) ? 'btn btn-primary btn-sm' : 'btn btn-sm',
      text: (activeStrats.has(sid) ? '✓ ' : '') + label,
      onclick: async () => {
        if (activeStrats.has(sid)) activeStrats.delete(sid);
        else activeStrats.add(sid);
        sess.active_strategies = [...activeStrats];
        await apiJSON(`/rp/sessions/${sess.id}`, { method: 'PUT', body: JSON.stringify(sess) });
        render();
      },
    }));

    const effSysLen = countWords(state.settings?.custom_system_prompt || '');
    const effPhiLen = countWords(state.settings?.post_history_instruction || '');
    const effBadge = el('div', {
      style: 'width:100%;font-size:12px;color:#86efac;padding:4px 8px;background:rgba(34,197,94,0.1);border-radius:6px;',
      text: `✅ 已生效：自定义指令 ${effSysLen}字 · PHI ${effPhiLen}字 · 策略 ${activeStrats.size}项 · 阶段 ${sess.narrative_state || 'opening'}`,
    });

    const toolsDrawer = el('div', { class: `tools-drawer ${state.toolsOpen ? '' : 'hidden'}` }, [
      effBadge,
      lenSelect,
      styleSelect,
      stateSelect,
      modelSelect,
      ...stratBtns,
      el('button', {
        class: sess.show_status_panel ? 'btn btn-primary btn-sm' : 'btn btn-sm',
        text: sess.show_status_panel ? '✓ 📋 状态栏' : '📋 状态栏',
        title: '开启后每轮回复末尾附带可折叠的人物位置、状态与内心独白',
        onclick: async () => {
          await persistSessionPrefs({ show_status_panel: !sess.show_status_panel });
          render();
        },
      }),
      el('button', { class: 'btn btn-sm', text: '🧠 记忆摘要', onclick: () => openMemoryModal(sess) }),
      el('button', { class: 'btn btn-sm', text: '📝 导演注释', onclick: () => openAuthorNoteModal(sess) }),
    ]);

    const body = el('div', { class: 'pane-body', id: 'rp-messages' });
    const scrollBottomBtn = el('button', {
      class: 'scroll-bottom-btn', text: '↓ 回到底部',
      onclick: () => { body.scrollTo({ top: body.scrollHeight, behavior: 'smooth' }); },
    });
    body.addEventListener('scroll', () => {
      const dist = body.scrollHeight - body.scrollTop - body.clientHeight;
      scrollBottomBtn.classList.toggle('show', dist > 180);
    });
    if (state.lastError) {
      body.appendChild(el('div', { class: 'error-banner', text: state.lastError }));
    }
    const archivedUpto = sess.summary_upto_turn || 0;
    for (let ti = 0; ti < turns.length; ti++) {
      if (archivedUpto > 0 && ti === archivedUpto) {
        body.appendChild(el('div', {
          class: 'archive-divider',
          text: `以上 ${archivedUpto} 轮已归档进前情提要（不再发送原文）`,
        }));
      }
      const t = turns[ti];
      const idx = t.active_candidate_idx || 0;
      const cand = (t.candidates && t.candidates[idx]) || { content: '' };
      const isRefused = cand.status === 'refused';
      const metaLeft = el('span', {}, [
        document.createTextNode(`${t.role === 'system' ? '🎬 ' : ''}${t.speaker_name || t.role} · ${countWords(cand.content)}字`),
      ]);
      if (isRefused) {
        metaLeft.appendChild(el('span', { class: 'badge-refused', text: '⚠️ 已拦截（不计入上下文）' }));
      }
      const card = el('div', { class: `msg-card ${t.role}${isRefused ? ' refused' : ''}` }, [
        el('div', { class: 'msg-meta' }, [
          metaLeft,
          el('span', { text: t.candidates?.length > 1 ? `候选 ${idx + 1}/${t.candidates.length}` : '' }),
        ]),
        renderRichRP(cand.content),
      ]);
      const actions = el('div', { class: 'msg-actions btn-group' });
      if (t.role === 'assistant') {
        if (t.candidates?.length > 1) {
          actions.appendChild(el('button', {
            class: 'btn btn-sm', text: '◀',
            onclick: () => switchCandidate(sess.id, t.id, (idx - 1 + t.candidates.length) % t.candidates.length),
          }));
          actions.appendChild(el('button', {
            class: 'btn btn-sm', text: '▶',
            onclick: () => switchCandidate(sess.id, t.id, (idx + 1) % t.candidates.length),
          }));
        }
        actions.appendChild(el('button', {
          class: 'btn btn-sm', text: '↻ 重生成',
          onclick: () => regenerateTurn(sess.id, t.id),
        }));
        actions.appendChild(el('button', {
          class: 'btn btn-sm', text: '🔊 朗读',
          onclick: () => speakText(cand.content),
        }));
      }
      actions.appendChild(el('button', {
        class: 'btn btn-sm', text: '✎ 编辑',
        onclick: () => openEditTurnModal(sess.id, t.id, cand.content, ti, turns),
      }));
      actions.appendChild(el('button', {
        class: 'btn btn-sm', text: '🌿 分支',
        title: '从此轮分叉出一条新的平行剧情线',
        onclick: () => {
          const titleIn = el('input', { value: `${sess.title} [分支]`, placeholder: '输入新分支标题' });
          openModal('🌿 创建剧情分支', [
            el('div', { class: 'muted', style: 'font-size:12px;', text: `将从第 ${ti + 1} 轮分叉出一条独立的平行剧情线，原会话完整保留。` }),
            titleIn,
          ], async () => {
            try {
              const branched = await apiJSON(`/rp/sessions/${sess.id}/branch`, {
                method: 'POST',
                body: JSON.stringify({ turn_id: t.id, title: titleIn.value.trim() }),
              });
              const sRes = await apiJSON('/rp/sessions');
              state.sessions = sRes.items || [];
              state.activeSession = branched;
              applySessionPrefs(branched.session);
              setStatus(`已创建分支：${branched.session.title}`);
              render();
            } catch (err) { setStatus('创建分支失败: ' + err.message); }
          });
        },
      }));
      actions.appendChild(el('button', {
        class: 'btn btn-danger btn-sm', text: '🗑 回档',
        onclick: () => {
          openModal('🗑 确认回档', [
            el('div', { text: `确定删除第 ${ti + 1} 轮及之后的所有对话记录吗？此操作不可撤销（如需保留原线请先点「🌿 分支」）。` }),
          ], async () => {
            state.activeSession = await apiJSON(`/rp/sessions/${sess.id}/turns/${t.id}`, { method: 'DELETE' });
            setStatus('已回档');
            render();
          });
        },
      }));
      card.appendChild(actions);
      body.appendChild(card);
    }

    const sessChars = (sess.character_ids || []).map((cid) => state.characters.find((c) => c.id === cid)).filter(Boolean);
    let speakerSelect = null;
    if (sessChars.length > 1) {
      speakerSelect = el('select', { style: 'width:130px;flex:0 0 130px;' },
        sessChars.map((c) => el('option', { value: c.id, text: `发言: ${c.name}` }))
      );
    }

    const modeToggleBtn = el('button', {
      class: state.rpMsgType === 'directive' ? 'btn btn-primary btn-sm' : 'btn btn-sm',
      text: state.rpMsgType === 'directive' ? '🎬 指令' : '💬 发言',
      title: '切换「角色发言」或「导演/旁白指令」（也可直接用 {...} 发送指令）',
      onclick: () => {
        state.rpMsgType = state.rpMsgType === 'directive' ? 'chat' : 'directive';
        render();
      },
    });

    const input = el('textarea', {
      rows: 1,
      placeholder: state.rpMsgType === 'directive'
        ? '输入旁白或时间跳转指令...'
        : '输入台词或 {...} 旁白...',
    });
    input.addEventListener('focus', () => {
      setTimeout(() => { body.scrollTop = body.scrollHeight; }, 120);
    });
    input.addEventListener('input', () => {
      input.style.height = 'auto';
      input.style.height = Math.min(input.scrollHeight, 112) + 'px';
    });
    const sendBtn = el('button', {
      class: 'btn btn-primary', text: state.streaming ? '停止' : '发送',
      onclick: () => {
        if (state.streaming && state.abortCtrl) { state.abortCtrl.abort(); return; }
        sendRP(sess.id, input.value, speakerSelect ? speakerSelect.value : '', false);
        input.value = '';
        input.style.height = 'auto';
      },
    });
    input.addEventListener('keydown', (e) => {
      if (e.ctrlKey && e.key === 'Enter') sendBtn.click();
    });
    const footerChildren = speakerSelect ? [modeToggleBtn, speakerSelect, input, sendBtn] : [modeToggleBtn, input, sendBtn];
    const footer = el('div', { class: 'pane-footer' }, footerChildren);

    main.append(header, toolsDrawer, body, scrollBottomBtn, footer);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (typeof state._preserveScrollTop === 'number') {
        body.scrollTop = state._preserveScrollTop;
        state._preserveScrollTop = null;
      } else {
        body.scrollTop = body.scrollHeight;
      }
    }));
  }
  $workspace.append(sidebarBackdrop, sidebar, main);
}

function openCreateRPSessionModal() {
  if (state.characters.length === 0) {
    alert('请先在「设定库」中创建至少一个角色卡。');
    state.tab = 'bible';
    render();
    return;
  }
  const titleIn = el('input', { value: `与 ${state.characters[0].name} 的故事` });
  const personaIn = el('input', { value: state.settings?.default_persona || '旅行者' });
  const checks = state.characters.map((c, i) => {
    const cb = el('input', { type: 'checkbox', value: c.id });
    if (i === 0) cb.checked = true;
    return { cb, node: el('label', { class: 'check-item' }, [cb, el('span', { text: c.name })]) };
  });
  openModal('新建角色扮演会话（支持多角色群聊）', [
    el('div', { class: 'field' }, [el('label', { text: '会话标题' }), titleIn]),
    el('div', { class: 'field' }, [el('label', { text: '你的扮演身份 (Persona)' }), personaIn]),
    el('div', { class: 'field' }, [el('label', { text: '选择参与角色（可多选）' }), ...checks.map((x) => x.node)]),
  ], async () => {
    const chosen = checks.filter((x) => x.cb.checked).map((x) => x.cb.value);
    if (chosen.length === 0) { alert('请至少选择一个角色'); return false; }
    const firstChar = state.characters.find((c) => c.id === chosen[0]);
    state.activeSession = await apiJSON('/rp/sessions', {
      method: 'POST',
      body: JSON.stringify({
        title: titleIn.value.trim() || '新会话',
        persona_name: personaIn.value.trim() || '旅行者',
        world_id: firstChar?.world_id || '',
        character_ids: chosen,
      }),
    });
    await refreshAll();
    render();
  }, '创建会话');
}

function openMemoryModal(sess) {
  const totalTurns = (state.activeSession && state.activeSession.turns ? state.activeSession.turns.length : sess.turn_count) || 0;
  const info = el('div', {
    class: 'muted', style: 'font-size:12px;margin-bottom:8px;',
    text: `当前共 ${totalTurns} 轮对话，已归档至第 ${sess.summary_upto_turn || 0} 轮（已归档轮次不再发送原文，可有效解除旧历史触发的误拒）。`,
  });
  const keepInput = el('input', { type: 'number', min: 0, max: 30, value: 4, style: 'width:72px;' });
  const ta = el('textarea', { rows: 6, placeholder: '暂无前情提要（可手动编辑，或点击下方按钮压缩归档旧历史）...' });
  ta.value = sess.rolling_summary || '';
  const autoBtn = el('button', {
    class: 'btn btn-sm', text: '🧹 压缩并归档旧历史',
    onclick: async () => {
      setStatus('正在压缩并归档历史上下文...');
      try {
        const keep = Math.max(0, parseInt(keepInput.value, 10) || 0);
        const updated = await apiJSON(`/rp/sessions/${sess.id}/summarize`, {
          method: 'POST',
          body: JSON.stringify({ keep_recent: keep }),
        });
        ta.value = updated.rolling_summary || '';
        state.activeSession.session = updated;
        info.textContent = `当前共 ${totalTurns} 轮对话，已归档至第 ${updated.summary_upto_turn || 0} 轮（仅保留最近 ${Math.max(0, totalTurns - (updated.summary_upto_turn || 0))} 轮原文）。`;
        setStatus('历史上下文已更新并归档');
      } catch (err) { setStatus(friendlyError(err.message)); }
    },
  });
  openModal('🧠 记忆摘要与历史上下文归档', [
    info,
    ta,
    el('div', { class: 'btn-group', style: 'align-items:center;' }, [
      el('span', { text: '保留最近原文轮数:', style: 'font-size:12px;' }),
      keepInput,
      autoBtn,
    ]),
  ], async () => {
    const keep = Math.max(0, parseInt(keepInput.value, 10) || 0);
    const updated = await apiJSON(`/rp/sessions/${sess.id}/summarize`, {
      method: 'POST',
      body: JSON.stringify({ keep_recent: keep, custom_summary: ta.value }),
    });
    state.activeSession.session = updated;
    setStatus('记忆摘要与归档位置已保存');
  });
}

function openAuthorNoteModal(sess) {
  const ta = el('textarea', { rows: 4, placeholder: '输入导演/作者注释（强约束接下来几轮的氛围、剧情走向或文风）...' });
  ta.value = sess.author_note || '';
  openModal('导演 / 作者注释', [ta], async () => {
    sess.author_note = ta.value;
    await apiJSON(`/rp/sessions/${sess.id}`, { method: 'PUT', body: JSON.stringify(sess) });
    setStatus('已保存导演注释');
  });
}

function openEditTurnModal(sessionId, turnId, oldContent, turnIndex, allTurns) {
  const ta = el('textarea', { rows: 6 });
  ta.value = oldContent || '';
  const backdrop = el('div', { class: 'modal-backdrop' });
  const close = () => backdrop.remove();
  const saveAndReply = async () => {
    await apiJSON(`/rp/sessions/${sessionId}/turns/${turnId}`, {
      method: 'PATCH', body: JSON.stringify({ content: ta.value }),
    });
    // Truncate any subsequent turns after this edited turn before regenerating reply.
    if (Array.isArray(allTurns) && turnIndex + 1 < allTurns.length) {
      const nextTurn = allTurns[turnIndex + 1];
      await apiJSON(`/rp/sessions/${sessionId}/turns/${nextTurn.id}`, { method: 'DELETE' });
    }
    close();
    await loadRPSession(sessionId);
    await sendRP(sessionId, '', '', true);
  };
  const card = el('div', { class: 'modal-card' }, [
    el('div', { class: 'modal-header' }, [
      el('span', { text: '编辑消息内容' }),
      el('button', { class: 'btn btn-sm', text: '✕', onclick: close }),
    ]),
    ta,
    el('div', { class: 'modal-footer' }, [
      el('button', { class: 'btn btn-sm', text: '取消', onclick: close }),
      el('button', {
        class: 'btn btn-sm', text: '💾 仅保存',
        onclick: async () => {
          await apiJSON(`/rp/sessions/${sessionId}/turns/${turnId}`, {
            method: 'PATCH', body: JSON.stringify({ content: ta.value }),
          });
          close();
          await loadRPSession(sessionId);
        },
      }),
      el('button', {
        class: 'btn btn-primary btn-sm', text: '✨ 保存并回复',
        onclick: saveAndReply,
      }),
    ]),
  ]);
  backdrop.appendChild(card);
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });
  document.body.appendChild(backdrop);
}

function applySessionPrefs(sess) {
  if (!sess) return;
  const defLen = (state.settings && state.settings.default_rp_length) || 'long';
  state.rpLength = sess.rp_length || defLen;
  state.rpStyle = sess.rp_style || 'default';
  if (sess.rp_model) {
    state.rpModel = sess.rp_model;
  } else if (state.settings && state.settings.model) {
    state.rpModel = state.settings.model;
  }
}

async function loadRPSession(id, preserveScrollTop = null) {
  state.activeSession = await apiJSON(`/rp/sessions/${id}`);
  applySessionPrefs(state.activeSession.session);
  state._preserveScrollTop = preserveScrollTop;
  render();
}

async function switchCandidate(sessionId, turnId, idx) {
  await apiJSON(`/rp/sessions/${sessionId}/turns/${turnId}`, {
    method: 'PATCH', body: JSON.stringify({ active_candidate_idx: idx }),
  });
  await loadRPSession(sessionId);
}

async function sendRP(sessionId, content, speakerId = '', isContinue = false) {
  if ((!isContinue && !content.trim()) || state.streaming) return;
  state.streaming = true;
  state.lastError = '';
  state.abortCtrl = new AbortController();
  setStatus(isContinue ? 'AI 正在继续演出...' : 'AI 正在生成...');
  const body = document.getElementById('rp-messages');
  const streamNode = el('div', { class: 'msg-content', text: '' });
  if (!isContinue && content.trim()) {
    const isDir = state.rpMsgType === 'directive' || (/^\{.+\}$/.test(content.trim()));
    body.appendChild(el('div', { class: `msg-card ${isDir ? 'system' : 'user'}` }, [el('div', { class: 'msg-content', text: content })]));
  }
  body.appendChild(el('div', { class: 'msg-card assistant' }, [streamNode]));
  const scroller = attachSmartScroll(body);
  scroller.follow();

  let hadErr = false;
  try {
    await apiStreamSSE(`/rp/sessions/${sessionId}/messages`, {
      content: isContinue ? '' : content,
      speaker_id: speakerId,
      length_preset: state.rpLength,
      style_preset: state.rpStyle,
      msg_type: isContinue ? 'chat' : state.rpMsgType,
      model: state.rpModel || '',
    }, {
      signal: state.abortCtrl.signal,
      onDelta: (t) => { streamNode.textContent += t; scroller.follow(); },
      onError: (e) => {
        hadErr = true;
        state.lastError = friendlyError(e.message || '生成失败');
        setStatus('生成失败');
      },
    });
    if (!hadErr) setStatus('就绪');
  } catch (err) {
    hadErr = true;
    state.lastError = err.name === 'AbortError' ? '已停止生成' : friendlyError(err.message);
    setStatus(err.name === 'AbortError' ? '已停止生成' : '生成失败');
  } finally {
    const manual = scroller.isManual();
    const savedTop = scroller.getScrollTop();
    scroller.detach();
    state.streaming = false;
    state.abortCtrl = null;
    await loadRPSession(sessionId, manual ? savedTop : null);
  }
}

async function triggerTwist(sessionId) {
  if (state.streaming) return;
  state.streaming = true;
  state.lastError = '';
  state.abortCtrl = new AbortController();
  setStatus('🎬 幕后导演正在编排突发事件...');
  const body = document.getElementById('rp-messages');
  const streamNode = el('div', { class: 'msg-content', text: '' });
  body.appendChild(el('div', { class: 'msg-card assistant' }, [streamNode]));
  const scroller = attachSmartScroll(body);
  scroller.follow();

  let hadErr = false;
  try {
    await apiStreamSSE(`/rp/sessions/${sessionId}/twist`, {
      length_preset: state.rpLength,
      style_preset: state.rpStyle,
      model: state.rpModel || '',
    }, {
      signal: state.abortCtrl.signal,
      onDelta: (t) => { streamNode.textContent += t; scroller.follow(); },
      onError: (e) => { hadErr = true; state.lastError = friendlyError(e.message || '突发事件生成失败'); setStatus('生成失败'); },
    });
    if (!hadErr) setStatus('突发事件已演绎');
  } catch (err) {
    state.lastError = friendlyError(err.message);
    setStatus('生成中断');
  } finally {
    const manual = scroller.isManual();
    const savedTop = scroller.getScrollTop();
    scroller.detach();
    state.streaming = false;
    state.abortCtrl = null;
    await loadRPSession(sessionId, manual ? savedTop : null);
  }
}

async function regenerateTurn(sessionId, turnId) {
  if (state.streaming) return;
  state.streaming = true;
  state.lastError = '';
  state.abortCtrl = new AbortController();
  setStatus('正在重生成候选回复...');
  let hadErr = false;
  try {
    await apiStreamSSE(`/rp/sessions/${sessionId}/turns/${turnId}/regenerate`, { length_preset: state.rpLength, style_preset: state.rpStyle, model: state.rpModel || '' }, {
      signal: state.abortCtrl.signal,
      onError: (e) => { hadErr = true; state.lastError = friendlyError(e.message); setStatus('重生成失败'); },
    });
    if (!hadErr) setStatus('已生成新候选');
  } catch (err) {
    state.lastError = friendlyError(err.message);
    setStatus('重生成中断');
  } finally {
    state.streaming = false;
    state.abortCtrl = null;
    await loadRPSession(sessionId);
  }
}

// --- Novel Studio View ---
function renderNovel() {
  const showSidebar = state.sidebarOpen || !state.activeNovel;
  const sidebarBackdrop = el('div', {
    class: `sidebar-backdrop ${showSidebar && state.activeNovel ? 'show' : ''}`,
    onclick: () => { state.sidebarOpen = false; render(); },
  });
  const sidebar = el('aside', { class: `sidebar ${showSidebar ? '' : 'collapsed'}` }, [
    el('div', { class: 'sidebar-header' }, [
      el('strong', { text: '小说作品' }),
      el('button', { class: 'btn btn-primary btn-sm', text: '+ 新建', onclick: openCreateNovelModal }),
    ]),
    el('div', { class: 'sidebar-list' }, state.novels.map((n) =>
      el('div', {
        class: `list-item ${state.activeNovel?.project?.id === n.id ? 'active' : ''}`,
        onclick: () => { state.sidebarOpen = false; loadNovel(n.id); },
      }, [
        el('div', {}, [
          el('div', { class: 'list-item-title', text: n.title }),
          el('div', { class: 'list-item-sub', text: `${n.chapter_count || 0} 章` }),
        ]),
      ])
    )),
  ]);

  const main = el('section', { class: 'main-pane' });
  if (!state.activeNovel) {
    main.appendChild(el('div', { class: 'empty-hint', text: '请选择或新建一部小说作品。' }));
  } else {
    const proj = state.activeNovel.project;
    const chapters = state.activeNovel.chapters || [];
    const activeCh = chapters.find((c) => c.id === state.activeChapterId) || chapters[0] || null;
    const totalWords = chapters.reduce((acc, c) => acc + countWords(c.content_md), 0);

    const header = el('div', { class: 'pane-header' }, [
      el('div', { style: 'display:flex;align-items:center;gap:6px;min-width:0;overflow:hidden;' }, [
        el('button', {
          class: 'btn btn-sm', text: '☰', title: '展开/收起作品列表',
          onclick: () => { state.sidebarOpen = !state.sidebarOpen; render(); },
        }),
        el('strong', { text: `《${proj.title}》`, style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;' }),
        el('span', { class: 'brand-sub', text: `  (全书 ${totalWords} 字 · ${chapters.length} 章)` }),
      ]),
      el('div', { class: 'btn-group' }, [
        el('button', { class: 'btn btn-sm', text: '+ 新增章节', onclick: () => openAddChapterModal(proj.id, chapters.length + 1) }),
        el('button', { class: 'btn btn-sm', text: '✨ 生成总纲', onclick: () => genOutline(proj.id) }),
        el('button', { class: 'btn btn-sm', text: '📑 拆解章节', onclick: () => splitOutline(proj.id) }),
        el('a', { class: 'btn btn-sm', href: apiUrl(`/novels/${proj.id}/export`), download: `${proj.title}.md`, text: '⬇ 导出 MD', style: 'text-decoration:none;' }),
      ]),
    ]);

    const body = el('div', { class: 'pane-body' });
    const outlineArea = el('textarea', { rows: 4, placeholder: '作品总纲 (Markdown)...' });
    outlineArea.value = proj.outline_md || '';
    body.appendChild(el('div', { class: 'card-box' }, [
      el('label', { text: '作品总纲' }),
      outlineArea,
      el('div', { class: 'btn-group', style: 'margin-top:8px;' }, [
        el('button', {
          class: 'btn btn-sm', text: '💾 保存总纲',
          onclick: async () => {
            proj.outline_md = outlineArea.value;
            await apiJSON(`/novels/${proj.id}`, { method: 'PUT', body: JSON.stringify(proj) });
            setStatus('总纲已保存');
          },
        }),
      ]),
    ]));

    if (activeCh) {
      const chSelect = el('select', { onchange: (e) => { state.activeChapterId = e.target.value; state.rewriteUndo = ''; render(); } },
        chapters.map((c) => {
          const opt = el('option', { value: c.id, text: `第 ${c.chapter_no} 章：${c.title} (${countWords(c.content_md)}字)` });
          if (c.id === activeCh.id) opt.selected = true;
          return opt;
        })
      );
      const wordsSelect = el('select', { style: 'width:auto;', onchange: (e) => { state.novelWords = parseInt(e.target.value, 10) || 2000; } }, [
        el('option', { value: '1000', text: '目标 ~1000字' }),
        el('option', { value: '2000', text: '目标 ~2000字' }),
        el('option', { value: '3000', text: '目标 ~3000字+' }),
      ]);
      wordsSelect.value = String(state.novelWords);

      const beatInput = el('textarea', { rows: 2, placeholder: '本章细纲/节拍...' });
      beatInput.value = activeCh.beat_sheet || '';
      const wordLabel = el('label', { text: `章节正文（当前 ${countWords(activeCh.content_md)} 字 · 选中片段可改写）` });
      const contentInput = el('textarea', { rows: 14, placeholder: '章节正文...' });
      contentInput.value = activeCh.content_md || '';
      contentInput.addEventListener('input', () => {
        wordLabel.textContent = `章节正文（当前 ${countWords(contentInput.value)} 字 · 选中片段可改写）`;
      });
      const sumInput = el('textarea', { rows: 2, placeholder: '本章剧情摘要（供后续章节作为前情提要）...' });
      sumInput.value = activeCh.summary || '';

      const autoSumCb = el('input', { type: 'checkbox' });
      autoSumCb.checked = state.autoSummarize;
      autoSumCb.onchange = () => { state.autoSummarize = autoSumCb.checked; };

      const btnGroup = el('div', { class: 'btn-group' }, [
        wordsSelect,
        el('button', {
          class: 'btn btn-primary btn-sm', text: '✨ 生成本章',
          onclick: () => streamChapter(proj.id, activeCh.id, 'generate', contentInput, sumInput),
        }),
        el('button', {
          class: 'btn btn-sm', text: '➕ 续写',
          onclick: () => streamChapter(proj.id, activeCh.id, 'continue', contentInput, sumInput),
        }),
        el('button', {
          class: 'btn btn-sm', text: '🪄 改写选中',
          onclick: () => openRewriteModal(proj.id, activeCh.id, contentInput),
        }),
        state.rewriteUndo ? el('button', {
          class: 'btn btn-sm', text: '↩ 撤销改写',
          onclick: () => { contentInput.value = state.rewriteUndo; state.rewriteUndo = ''; render(); setStatus('已撤销改写'); },
        }) : null,
        el('button', {
          class: 'btn btn-sm', text: '📝 提取摘要',
          onclick: async () => {
            setStatus('正在提取本章摘要...');
            try {
              const updated = await apiJSON(`/novels/${proj.id}/chapters/${activeCh.id}/summarize`, { method: 'POST' });
              sumInput.value = updated.summary || '';
              setStatus('本章摘要已提取并保存');
            } catch (err) { setStatus(friendlyError(err.message)); }
          },
        }),
        el('button', {
          class: 'btn btn-sm', text: '🔊 朗读',
          onclick: () => speakText(contentInput.value),
        }),
        el('button', {
          class: 'btn btn-sm', text: '💾 保存章节',
          onclick: async () => {
            activeCh.beat_sheet = beatInput.value;
            activeCh.content_md = contentInput.value;
            activeCh.summary = sumInput.value;
            await apiJSON(`/novels/${proj.id}/chapters/${activeCh.id}`, { method: 'PUT', body: JSON.stringify(activeCh) });
            await loadNovel(proj.id);
            setStatus('章节已保存');
          },
        }),
      ]);

      body.appendChild(el('div', { class: 'card-box' }, [
        el('div', { class: 'field' }, [el('label', { text: '切换章节' }), chSelect]),
        el('div', { class: 'field' }, [el('label', { text: '本章细纲' }), beatInput]),
        el('div', { class: 'field' }, [wordLabel, contentInput]),
        el('div', { class: 'field' }, [el('label', { text: '本章摘要' }), sumInput]),
        el('label', { class: 'check-item', style: 'margin-bottom:10px;' }, [autoSumCb, el('span', { text: '生成正文后自动提取本章摘要' })]),
        btnGroup,
      ]));
    }
    main.append(header, body);
  }
  $workspace.append(sidebarBackdrop, sidebar, main);
}

function openCreateNovelModal() {
  const titleIn = el('input', { placeholder: '如：浮岛余烬' });
  const premiseIn = el('textarea', { rows: 3, placeholder: '核心脑洞、主角目标与核心冲突...' });
  const styleIn = el('input', { value: '画面感强、节奏紧凑、人物对话生动细腻' });
  openModal('新建小说作品', [
    el('div', { class: 'field' }, [el('label', { text: '作品标题' }), titleIn]),
    el('div', { class: 'field' }, [el('label', { text: '核心简介' }), premiseIn]),
    el('div', { class: 'field' }, [el('label', { text: '文风指南' }), styleIn]),
  ], async () => {
    const title = titleIn.value.trim();
    if (!title) { alert('请输入作品标题'); return false; }
    const proj = await apiJSON('/novels', {
      method: 'POST',
      body: JSON.stringify({
        title, premise: premiseIn.value.trim(), style_guide: styleIn.value.trim(),
        world_id: state.worlds[0]?.id || '', character_ids: state.characters.slice(0, 4).map((c) => c.id),
      }),
    });
    await refreshAll();
    await loadNovel(proj.id);
  }, '创建作品');
}

function openAddChapterModal(projectId, no) {
  const titleIn = el('input', { value: `第${no}章` });
  const beatIn = el('textarea', { rows: 3, placeholder: '本章核心事件、冲突与结尾钩子...' });
  openModal(`新增第 ${no} 章`, [
    el('div', { class: 'field' }, [el('label', { text: '章节标题' }), titleIn]),
    el('div', { class: 'field' }, [el('label', { text: '本章细纲/节拍' }), beatIn]),
  ], async () => {
    const ch = await apiJSON(`/novels/${projectId}/chapters`, {
      method: 'POST', body: JSON.stringify({ chapter_no: no, title: titleIn.value.trim() || `第${no}章`, beat_sheet: beatIn.value.trim() }),
    });
    await loadNovel(projectId);
    state.activeChapterId = ch.id;
    render();
  }, '创建章节');
}

async function loadNovel(id) {
  state.sidebarOpen = false;
  state.activeNovel = await apiJSON(`/novels/${id}`);
  if (!state.activeChapterId || !state.activeNovel.chapters?.some((c) => c.id === state.activeChapterId)) {
    state.activeChapterId = state.activeNovel.chapters?.[0]?.id || null;
  }
  render();
}

async function genOutline(projectId) {
  setStatus('正在流式生成总纲...');
  try {
    await apiStreamSSE(`/novels/${projectId}/outline/generate`, {}, {});
    setStatus('总纲生成完成');
  } catch (err) { setStatus(friendlyError(err.message)); }
  await loadNovel(projectId);
}

async function splitOutline(projectId) {
  setStatus('正在从总纲拆解章节...');
  try {
    const res = await apiJSON(`/novels/${projectId}/outline/split`, { method: 'POST' });
    setStatus(`成功拆解并创建 ${res.chapters?.length || 0} 个章节`);
    await loadNovel(projectId);
  } catch (err) { setStatus(friendlyError(err.message)); }
}

async function streamChapter(projectId, chId, mode, textarea, sumInput) {
  setStatus(mode === 'continue' ? '正在续写...' : `正在生成章节正文（目标 ~${state.novelWords}字）...`);
  if (mode === 'generate') textarea.value = '';
  else if (textarea.value) textarea.value += '\n\n';
  const scroller = attachSmartScroll(textarea);
  try {
    await apiStreamSSE(`/novels/${projectId}/chapters/${chId}/generate`, { mode, target_words: state.novelWords }, {
      onDelta: (t) => { textarea.value += t; scroller.follow(); },
    });
    scroller.detach();
    setStatus('章节生成完成');
    if (state.autoSummarize) {
      setStatus('正在自动提取本章摘要...');
      try {
        const updated = await apiJSON(`/novels/${projectId}/chapters/${chId}/summarize`, { method: 'POST' });
        if (sumInput) sumInput.value = updated.summary || '';
        setStatus('章节与摘要均已完成');
      } catch { /* ignore summary error */ }
    }
  } catch (err) { setStatus(friendlyError(err.message)); }
  await loadNovel(projectId);
}

function openRewriteModal(projectId, chId, textarea) {
  const start = textarea.selectionStart;
  const end = textarea.selectionEnd;
  const selected = textarea.value.slice(start, end);
  if (!selected.trim()) { alert('请先在正文框中选中一段文本。'); return; }
  const actionSel = el('select', {}, [
    el('option', { value: '扩写', text: '扩写（增加环境/心理/动作细节）' }),
    el('option', { value: '润色', text: '润色（提升文笔与节奏）' }),
    el('option', { value: '改写风格', text: '改写风格' }),
  ]);
  const instIn = el('input', { placeholder: '可选补充指令，如：更紧张悬疑、增加对话...' });
  openModal('划词改写选中片段', [
    el('div', { class: 'field' }, [el('label', { text: '操作类型' }), actionSel]),
    el('div', { class: 'field' }, [el('label', { text: '补充指令' }), instIn]),
  ], async () => {
    state.rewriteUndo = textarea.value;
    setStatus(`正在${actionSel.value}...`);
    let replaced = '';
    try {
      await apiStreamSSE(`/novels/${projectId}/chapters/${chId}/rewrite`, {
        selected_text: selected, action: actionSel.value, instruction: instIn.value.trim(),
      }, { onDelta: (t) => { replaced += t; } });
      if (replaced) {
        textarea.value = textarea.value.slice(0, start) + replaced + textarea.value.slice(end);
        setStatus('改写完成（可撤销或保存章节）');
      }
    } catch (err) { setStatus(friendlyError(err.message)); }
  }, '开始改写');
}

// --- Story Bible View ---
function renderBible() {
  const main = el('section', { class: 'main-pane' }, [
    el('div', { class: 'pane-header' }, [
      el('strong', { text: '统一设定库（世界观 / 角色卡 / Lorebook）' }),
      el('div', { class: 'btn-group' }, [
        el('button', { class: 'btn btn-primary btn-sm', text: '+ 新建角色卡', onclick: () => openCharModal(null) }),
        el('button', { class: 'btn btn-sm', text: '+ 新建世界观', onclick: () => openWorldModal(null) }),
        el('button', { class: 'btn btn-sm', text: '📥 导入 V2 JSON', onclick: openImportV2Modal }),
        el('button', { class: 'btn btn-sm', text: '🖼️ 导入 V2 PNG', onclick: importCardV2PNG }),
      ]),
    ]),
    el('div', { class: 'pane-body' }, [
      el('div', { class: 'card-box' }, [
        el('strong', { text: `角色卡 (${state.characters.length})` }),
        el('div', { style: 'margin-top:10px;display:flex;flex-direction:column;gap:8px;' },
          state.characters.length === 0
            ? [el('div', { class: 'list-item-sub', text: '暂无角色卡' })]
            : state.characters.map((c) => el('div', { class: 'list-item' }, [
                el('div', {}, [
                  el('div', { class: 'list-item-title', text: c.name }),
                  el('div', { class: 'list-item-sub', text: c.description || c.personality || '无简介' }),
                ]),
                el('div', { class: 'btn-group' }, [
                  el('button', {
                    class: 'btn btn-sm', text: '✨ 丰满人设',
                    onclick: () => openEnrichCharacterModal(c),
                  }),
                  el('button', { class: 'btn btn-sm', text: '✎ 编辑', onclick: () => openCharModal(c) }),
                  el('a', { class: 'btn btn-sm', href: apiUrl(`/characters/${c.id}/export-v2`), download: `${c.name}.v2.json`, text: '导出 V2', style: 'text-decoration:none;' }),
                  el('button', {
                    class: 'btn btn-danger btn-sm', text: '删除',
                    onclick: async () => { await apiJSON(`/characters/${c.id}`, { method: 'DELETE' }); await refreshAll(); render(); },
                  }),
                ]),
              ]))
        ),
      ]),
      el('div', { class: 'card-box' }, [
        el('strong', { text: `世界观与世界书 (${state.worlds.length})` }),
        el('div', { style: 'margin-top:10px;display:flex;flex-direction:column;gap:8px;' },
          state.worlds.length === 0
            ? [el('div', { class: 'list-item-sub', text: '暂无世界观' })]
            : state.worlds.map((w) => el('div', { class: 'card-box', style: 'padding:12px;' }, [
                el('div', { class: 'row', style: 'justify-content:space-between;' }, [
                  el('div', {}, [
                    el('div', { class: 'list-item-title', text: `${w.name} (${w.genre || '通用'})` }),
                    el('div', { class: 'list-item-sub', text: `Lorebook 词条: ${w.lorebook?.length || 0}` }),
                  ]),
                  el('div', { class: 'btn-group' }, [
                    el('button', { class: 'btn btn-sm', text: '✎ 编辑', onclick: () => openWorldModal(w) }),
                    el('button', { class: 'btn btn-sm', text: '+ 词条', onclick: () => openLorebookModal(w, -1) }),
                    el('button', {
                      class: 'btn btn-danger btn-sm', text: '删除',
                      onclick: async () => { await apiJSON(`/worlds/${w.id}`, { method: 'DELETE' }); await refreshAll(); render(); },
                    }),
                  ]),
                ]),
                ...(w.lorebook || []).map((lb, idx) => el('div', { class: 'list-item', style: 'margin-top:6px;' }, [
                  el('div', {}, [
                    el('div', { class: 'list-item-title', text: `${lb.enabled ? '🟢' : '⚪'} ${lb.name} [${(lb.keys || []).join(', ')}]` }),
                    el('div', { class: 'list-item-sub', text: lb.content }),
                  ]),
                  el('div', { class: 'btn-group' }, [
                    el('button', { class: 'btn btn-sm', text: '✎', onclick: () => openLorebookModal(w, idx) }),
                    el('button', {
                      class: 'btn btn-sm', text: lb.enabled ? '停用' : '启用',
                      onclick: async () => {
                        w.lorebook[idx].enabled = !w.lorebook[idx].enabled;
                        await apiJSON(`/worlds/${w.id}`, { method: 'PUT', body: JSON.stringify(w) });
                        await refreshAll(); render();
                      },
                    }),
                    el('button', {
                      class: 'btn btn-danger btn-sm', text: '删',
                      onclick: async () => {
                        w.lorebook.splice(idx, 1);
                        await apiJSON(`/worlds/${w.id}`, { method: 'PUT', body: JSON.stringify(w) });
                        await refreshAll(); render();
                      },
                    }),
                  ]),
                ])),
              ]))
        ),
      ]),
    ]),
  ]);
  $workspace.appendChild(main);
}

function openEnrichCharacterModal(c) {
  const presetDefs = [
    { id: 'vivid_daily', label: '活人感与烟火气（真实小习惯、口癖、去 AI 味）', checked: true },
    { id: 'contrast', label: '反差萌与内心软肋（外冷内热、专属物件与私密癖好）', checked: true },
    { id: 'charm', label: '妩媚撩人 / 女性魅力（体态风情、俏皮调侃、欲擒故纵）', checked: false },
    { id: 'tension', label: '细腻情感与慢镜头张力（眼神停顿、潜台词、情绪递进）', checked: false },
    { id: 'wuxia', label: '古风江湖 / 典雅韵味（佩饰衣袂、江湖阅历与风骨）', checked: false },
    { id: 'mystery', label: '悬疑暗线与秘密伏笔（隐藏过往、试探博弈与留白）', checked: false },
  ];
  const boxes = presetDefs.map((p) => {
    const cb = el('input', { type: 'checkbox', value: p.id });
    cb.checked = p.checked;
    return { cb, node: el('label', { class: 'check-item' }, [cb, el('span', { text: p.label })]) };
  });
  const customIn = el('textarea', {
    rows: 2,
    placeholder: '可选：补充自定义丰满要求（例如：更毒舌一点、声音低沉温柔、喜欢撸猫等）...',
  });
  const feedback = el('div', { style: 'display:none;font-size:12px;padding:8px 10px;border-radius:8px;' });
  openModal(`✨ 丰满人设：${c.name}`, [
    el('div', { class: 'muted', style: 'font-size:12px;', text: '可多选叠加提示词维度，在保留已有设定的前提下深度丰满角色卡：' }),
    ...boxes.map((b) => b.node),
    el('div', { class: 'field', style: 'margin-top:6px;' }, [
      el('label', { text: '额外补充指令（可选）' }),
      customIn,
    ]),
    feedback,
  ], async () => {
    const presets = boxes.filter((b) => b.cb.checked).map((b) => b.cb.value);
    feedback.style.display = 'block';
    feedback.className = '';
    feedback.style.background = 'rgba(108,140,255,0.14)';
    feedback.style.color = '#c7d6ff';
    feedback.textContent = `⏳ 正在按所选提示词组合丰满「${c.name}」（约需 10~20 秒），请稍候...`;
    setStatus(`正在丰满「${c.name}」...`);
    try {
      await apiJSON(`/characters/${c.id}/enrich`, {
        method: 'POST',
        body: JSON.stringify({ presets, custom_instruction: customIn.value.trim() }),
      });
      await refreshAll();
      render();
      setStatus(`「${c.name}」人设已丰满`);
    } catch (err) {
      feedback.className = 'error-banner';
      feedback.textContent = friendlyError(err.message);
      setStatus(friendlyError(err.message));
      return false;
    }
  }, '✨ 开始丰满');
}

function openCharModal(existing) {
  const c = existing || {};
  const nameIn = el('input', { value: c.name || '', placeholder: '角色名称' });
  const descIn = el('textarea', { rows: 3, placeholder: '外貌、背景故事、身份...' });
  descIn.value = c.description || '';
  const persIn = el('textarea', { rows: 2, placeholder: '性格特征、说话语气与口癖...' });
  persIn.value = c.personality || '';
  const scenIn = el('textarea', { rows: 2, placeholder: '默认互动场景...' });
  scenIn.value = c.scenario || '';
  const firstIn = el('textarea', { rows: 3, placeholder: '新建会话时的第一句开场白...' });
  firstIn.value = c.first_mes || '';
  const sysIn = el('textarea', { rows: 4, placeholder: '角色专属创作指令（最高优先级，仅对本角色生效）...' });
  sysIn.value = c.system_prompt || '';

  const charPackPresets = [
    ['💋 妩媚撩人', '放大角色的女性魅力与风情，善用局部特写（锁骨肩线、腰身弧度、长腿裙摆、指尖轻触）、三拍慢放亲近动作与慵懒带钩的尾音，70% 不经意舒展姿态 + 30% 直球逼近撩拨。'],
    ['🌆 都市烟火', '语言贴近真实都市生活口语，带烟火气与性格反差；角色有自己的日常节奏、小脾气与主见，自然拌嘴与互动。'],
    ['🏮 古风韵味', '措辞典雅含蓄，注重广袖皓腕、步摇微颤、执扇垂眸等古典仪态与江湖风骨，鲜活而不做作。'],
    ['✨ 反差护短', '表面嘴硬/清冷、私下细心护短，用略带得意时扬起的眉梢、被戳中心事后移开视线等微表情展现反差萌。'],
    ['🔍 悬疑暗线', '隐藏不为人知的过往与秘密，对话留有余地与试探，注重细节伏笔与心理博弈。'],
  ];
  const importCharPromptFile = () => {
    const picker = el('input', { type: 'file', accept: '.json,.txt,.md,application/json,text/plain' });
    picker.onchange = async () => {
      const f = picker.files && picker.files[0];
      if (!f) return;
      try {
        const raw = await f.text();
        let added = '';
        if (f.name.toLowerCase().endsWith('.json')) {
          const pk = JSON.parse(raw);
          const parts = [pk.system_prompt, pk.custom_system_prompt, pk.post_history_instruction, pk.prompt].filter((x) => typeof x === 'string' && x.trim());
          added = parts.join('\n\n');
        } else {
          added = raw.trim();
        }
        if (!added) { setStatus('文件中未找到可用提示词内容'); return; }
        sysIn.value = sysIn.value.trim() ? `${sysIn.value.trim()}\n\n${added}` : added;
        setStatus(`已导入外部提示词「${f.name}」`);
      } catch (err) { setStatus('导入失败: ' + err.message); }
    };
    picker.click();
  };

  const exportCharPromptFile = () => {
    const data = {
      name: `${nameIn.value.trim() || 'character'}-prompt-pack`,
      system_prompt: sysIn.value,
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${(nameIn.value.trim() || 'character')}-prompt.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const allCharPacks = [
    ...charPackPresets.map(([label, text]) => ({ label: `+ ${label}`, text })),
    ...(typeof BUILTIN_PACKS !== 'undefined' ? BUILTIN_PACKS.map((pk) => ({
      label: `+ ${pk.name}`,
      text: [pk.custom_system_prompt, pk.post_history_instruction].filter(Boolean).join('\n'),
    })) : []),
    ...(state.serverPresets || []).map((sp) => {
      const pk = typeof parsePromptPackJSON === 'function' ? parsePromptPackJSON(sp.data) : {};
      return {
        label: `+ 🌐 ${sp.name}`,
        text: [pk.system_prompt, pk.custom_system_prompt, pk.post_history_instruction].filter(Boolean).join('\n'),
      };
    }),
  ].filter((x) => x.text && x.text.trim());

  const charPackBar = el('div', { class: 'btn-group', style: 'margin-bottom:6px;max-height:120px;overflow-y:auto;' }, [
    ...allCharPacks.map((item) => el('button', {
      class: 'btn btn-sm', text: item.label,
      onclick: () => {
        sysIn.value = sysIn.value.trim() ? `${sysIn.value.trim()}\n\n${item.text}` : item.text;
      },
    })),
    el('button', { class: 'btn btn-sm', text: '📥 导入外部提示词', onclick: importCharPromptFile }),
    el('button', { class: 'btn btn-sm', text: '📤 导出', onclick: exportCharPromptFile }),
    el('button', {
      class: 'btn btn-sm', text: '清空',
      onclick: () => { sysIn.value = ''; },
    }),
  ]);

  openModal(existing ? `编辑角色卡：${c.name}` : '新建角色卡', [
    el('div', { class: 'field' }, [el('label', { text: '角色名称 *' }), nameIn]),
    el('div', { class: 'field' }, [el('label', { text: '简介与背景' }), descIn]),
    el('div', { class: 'field' }, [el('label', { text: '性格与语气' }), persIn]),
    el('div', { class: 'field' }, [el('label', { text: '互动场景' }), scenIn]),
    el('div', { class: 'field' }, [el('label', { text: '开场白 (First Message)' }), firstIn]),
    el('div', { class: 'field' }, [
      el('label', { text: '角色专属创作指令（最高优先级，可点下方组合包一键叠加）' }),
      charPackBar,
      sysIn,
    ]),
  ], async () => {
    const name = nameIn.value.trim();
    if (!name) { alert('角色名称不能为空'); return false; }
    const payload = {
      ...c,
      name,
      description: descIn.value,
      personality: persIn.value,
      scenario: scenIn.value,
      first_mes: firstIn.value,
      system_prompt: sysIn.value,
      world_id: c.world_id || state.worlds[0]?.id || '',
    };
    if (existing) await apiJSON(`/characters/${c.id}`, { method: 'PUT', body: JSON.stringify(payload) });
    else await apiJSON('/characters', { method: 'POST', body: JSON.stringify(payload) });
    await refreshAll();
    render();
    setStatus(existing ? '角色卡已更新' : '角色卡已创建');
  });
}

function openWorldModal(existing) {
  const w = existing || {};
  const nameIn = el('input', { value: w.name || '', placeholder: '世界观名称' });
  const genreIn = el('input', { value: w.genre || '奇幻', placeholder: '如：奇幻 / 赛博朋克 / 仙侠' });
  const rulesIn = el('textarea', { rows: 4, placeholder: '世界核心规则、势力分布、力量体系...' });
  rulesIn.value = w.global_rules || '';
  openModal(existing ? `编辑世界观：${w.name}` : '新建世界观', [
    el('div', { class: 'field' }, [el('label', { text: '名称 *' }), nameIn]),
    el('div', { class: 'field' }, [el('label', { text: '题材' }), genreIn]),
    el('div', { class: 'field' }, [el('label', { text: '核心规则与设定' }), rulesIn]),
  ], async () => {
    const name = nameIn.value.trim();
    if (!name) { alert('世界观名称不能为空'); return false; }
    const payload = { ...w, name, genre: genreIn.value.trim(), global_rules: rulesIn.value, lorebook: w.lorebook || [] };
    if (existing) await apiJSON(`/worlds/${w.id}`, { method: 'PUT', body: JSON.stringify(payload) });
    else await apiJSON('/worlds', { method: 'POST', body: JSON.stringify(payload) });
    await refreshAll();
    render();
  });
}

function openLorebookModal(world, idx) {
  const lb = idx >= 0 ? world.lorebook[idx] : { id: 'lb_' + Date.now().toString(36), name: '', keys: [], content: '', priority: 10, enabled: true };
  const nameIn = el('input', { value: lb.name || '', placeholder: '词条名称（如：星辰剑）' });
  const keysIn = el('input', { value: (lb.keys || []).join(', '), placeholder: '触发关键词（逗号分隔）' });
  const contentIn = el('textarea', { rows: 3, placeholder: '命中关键词时自动注入的设定内容...' });
  contentIn.value = lb.content || '';
  openModal(idx >= 0 ? '编辑 Lorebook 词条' : '新增 Lorebook 词条', [
    el('div', { class: 'field' }, [el('label', { text: '词条名称 *' }), nameIn]),
    el('div', { class: 'field' }, [el('label', { text: '触发关键词（逗号分隔）*' }), keysIn]),
    el('div', { class: 'field' }, [el('label', { text: '设定内容 *' }), contentIn]),
  ], async () => {
    if (!nameIn.value.trim() || !contentIn.value.trim()) { alert('名称和内容不能为空'); return false; }
    const entry = {
      ...lb,
      name: nameIn.value.trim(),
      keys: keysIn.value.split(/[,，]+/).map((s) => s.trim()).filter(Boolean),
      content: contentIn.value.trim(),
    };
    const next = [...(world.lorebook || [])];
    if (idx >= 0) next[idx] = entry;
    else next.push(entry);
    await apiJSON(`/worlds/${world.id}`, { method: 'PUT', body: JSON.stringify({ ...world, lorebook: next }) });
    await refreshAll();
    render();
  });
}

function openImportV2Modal() {
  const ta = el('textarea', { rows: 6, placeholder: '粘贴 SillyTavern Character Card V2 JSON...' });
  openModal('导入 Card V2 JSON', [ta], async () => {
    try {
      const card = JSON.parse(ta.value);
      await apiJSON('/characters/import-v2', { method: 'POST', body: JSON.stringify({ card }) });
      await refreshAll();
      render();
      setStatus('导入角色卡成功');
    } catch (err) { alert('导入失败: ' + err.message); return false; }
  }, '导入');
}

function importCardV2PNG() {
  const picker = document.createElement('input');
  picker.type = 'file';
  picker.accept = 'image/png';
  picker.onchange = async () => {
    const file = picker.files?.[0];
    if (!file) return;
    setStatus('正在解析 PNG 角色卡...');
    try {
      const buf = await file.arrayBuffer();
      const res = await fetch(apiUrl('/characters/import-v2-png'), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'image/png' },
        body: buf,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      await refreshAll();
      render();
      setStatus(`已导入 PNG 角色卡: ${data.name}`);
    } catch (err) { alert('PNG 导入失败: ' + err.message); setStatus('PNG 导入失败'); }
  };
  picker.click();
}

async function speakText(text) {
  const clean = (text || '').trim();
  if (!clean) return;
  setStatus('正在合成语音...');
  try {
    const res = await fetch(apiUrl('/tts/synthesize'), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: clean.slice(0, 1500) }),
    });
    if (res.ok && (res.headers.get('content-type') || '').includes('audio')) {
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audio.onended = () => { URL.revokeObjectURL(url); setStatus('就绪'); };
      await audio.play();
      setStatus('正在播放 local-tts 语音');
      return;
    }
  } catch { /* fallback to browser speechSynthesis */ }
  if ('speechSynthesis' in window) {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(clean.slice(0, 1000));
    u.lang = 'zh-CN';
    u.onend = () => setStatus('就绪');
    window.speechSynthesis.speak(u);
    setStatus('正在使用浏览器语音朗读');
  } else {
    setStatus('当前环境不支持语音朗读');
  }
}

// Built-in Chinese Prompt Packs (one-click fill)
const BUILTIN_PACKS = [
  {
    name: '🎬 电影感慢镜头',
    rp_length: 'long',
    rp_style: 'romance',
    temperature: 0.9,
    max_output_tokens: 4096,
    custom_system_prompt: '放慢叙事时间流速，每轮聚焦当下这一拍（Single Beat）。通过光影明暗、环境声响、发丝衣料与细微姿态特写展现角色魅力与情绪拉扯，严禁快进概括。',
    post_history_instruction: '保持电影镜头感与五感细节，自然推进当下互动，禁用机械括号动作与高频 AI 套话。',
  },
  {
    name: '☕ 现代都市活人感',
    rp_length: 'medium',
    rp_style: 'modern',
    temperature: 0.85,
    max_output_tokens: 4096,
    custom_system_prompt: '语言贴近真实都市生活口语，带烟火气与性格反差。角色有自己的日常节奏、小脾气与小心思，自然拌嘴与互动。',
    post_history_instruction: '像真人朋友/恋人一样自然接话，带出 1~2 处生活化小动作，不要端着架子。',
  },
  {
    name: '⚔️ 江湖仙侠演义',
    rp_length: 'long',
    rp_style: 'wuxia',
    temperature: 0.88,
    max_output_tokens: 4096,
    custom_system_prompt: '行文典雅克制，带有江湖风骨与古典意境。注重兵刃衣袂、山水光影与人物克制深沉的内心戏，避免生硬网文白话。',
    post_history_instruction: '保持古韵节奏与画面留白，每轮推进一个细节或江湖暗流。',
  },
  {
    name: '🕵️ 悬疑心理博弈',
    rp_length: 'long',
    rp_style: 'mystery',
    temperature: 0.8,
    max_output_tokens: 4096,
    custom_system_prompt: '注重环境压迫感、细节伏笔、言语试探与微妙的心理博弈。角色话里有话，每轮埋下或呼应一个线索细节。',
    post_history_instruction: '保持克制紧张的悬疑氛围，通过细微破绽与潜台词推进推理张力。',
  },
  {
    name: '✨ 轻小说高能日常',
    rp_length: 'medium',
    rp_style: 'lightnovel',
    temperature: 0.92,
    max_output_tokens: 4096,
    custom_system_prompt: '节奏明快生动，角色表情与吐槽富有画面感，情绪张力鲜明，擅长制造轻松有趣或反差萌的互动瞬间。',
    post_history_instruction: '保持轻快生动的对话节奏与鲜明人物反差，主动抛出有趣的新话题或小插曲。',
  },
  {
    name: '🎞️ 电影光影·女性魅力',
    rp_length: 'long',
    rp_style: 'romance',
    temperature: 0.9,
    max_output_tokens: 4096,
    custom_system_prompt: '描写女性角色时禁止堆砌空洞形容词，请通过动态瞬间与光影自然呈现魅力：侧脸落在暖光下的轮廓、低头滑落颈侧或耳后的碎发、挽袖露出的手腕、倚靠或转身时衣料勾勒的自然线条。注重捕捉不经意的体态习惯、声线尾音起伏与眼神聚焦的瞬间。',
    post_history_instruction: '以电影特写镜头感自然带出人物体态、发丝光影与眼神流转，克制高级而不油腻。',
  },
  {
    name: '🏮 古典风骨·意境美',
    rp_length: 'long',
    rp_style: 'wuxia',
    temperature: 0.88,
    max_output_tokens: 4096,
    custom_system_prompt: '刻画女性角色兼顾形神与风骨：借衣袂翻飞、步履轻重、执杯或按剑的指尖姿态展现仪态，以眉眼间的清冷、温婉或锋芒传递情绪。语言典雅克制、留有余韵，避免廉价网文套话，让魅力体现在举手投足的分寸感与独立傲骨之中。',
    post_history_instruction: '保持古典意境与形神兼备的仪态描写，留白有度、克制深沉。',
  },
  {
    name: '🌸 灵动鲜活·反差萌',
    rp_length: 'medium',
    rp_style: 'modern',
    temperature: 0.9,
    max_output_tokens: 4096,
    custom_system_prompt: '突出女性角色的活人感与反差魅力：描写她嘴硬心软时的微表情、略带得意时扬起的眉梢、被戳中心事后移开视线的小动作，以及带有个人特色的口语节奏与语气词。让外貌、衣着与小习惯融进日常拌嘴和互动细节里，鲜活而不做作。',
    post_history_instruction: '突出鲜活口语与嘴硬心软的反差小动作，互动自然灵动。',
  },
];

function parsePromptPackJSON(obj) {
  if (!obj || typeof obj !== 'object') throw new Error('无效的 JSON 对象');
  const out = {};
  if (typeof obj.temperature === 'number') out.temperature = obj.temperature;
  if (typeof obj.top_p === 'number') out.top_p = obj.top_p;
  if (typeof obj.max_output_tokens === 'number') out.max_output_tokens = obj.max_output_tokens;
  else if (typeof obj.openai_max_tokens === 'number') out.max_output_tokens = obj.openai_max_tokens;
  if (typeof obj.rp_length === 'string') out.rp_length = obj.rp_length;
  if (typeof obj.rp_style === 'string') out.rp_style = obj.rp_style;

  if (typeof obj.custom_system_prompt === 'string') out.custom_system_prompt = obj.custom_system_prompt;
  if (typeof obj.post_history_instruction === 'string') out.post_history_instruction = obj.post_history_instruction;

  // SillyTavern sysprompt / OpenAI preset format compatibility
  if (!out.custom_system_prompt && typeof obj.content === 'string') out.custom_system_prompt = obj.content;
  if (!out.custom_system_prompt && typeof obj.system_prompt === 'string') out.custom_system_prompt = obj.system_prompt;
  if (!out.post_history_instruction && typeof obj.post_history_instructions === 'string') out.post_history_instruction = obj.post_history_instructions;
  if (Array.isArray(obj.prompts)) {
    const mainParts = [];
    const phiParts = [];
    for (const p of obj.prompts) {
      if (!p || p.enabled === false || !p.content || typeof p.content !== 'string') continue;
      const id = String(p.identifier || p.name || '').toLowerCase();
      if (id.includes('post_history') || id.includes('jailbreak') || id.includes('phi')) {
        phiParts.push(p.content.trim());
      } else if (id.includes('main') || id.includes('system') || id.includes('enhance') || p.role === 'system') {
        mainParts.push(p.content.trim());
      }
    }
    if (!out.custom_system_prompt && mainParts.length > 0) out.custom_system_prompt = mainParts.join('\n\n').slice(0, 3000);
    if (!out.post_history_instruction && phiParts.length > 0) out.post_history_instruction = phiParts.join('\n\n').slice(0, 1500);
  }
  return out;
}

// --- Settings View ---
function renderSettings() {
  const cfg = state.settings || {};
  const baseUrl = el('input', { value: cfg.base_url || 'http://127.0.0.1:18096/v1' });
  const model = el('input', { value: cfg.model || 'default' });
  const fallbackBaseUrl = el('input', { value: cfg.fallback_base_url || '', placeholder: '可选：独立备用渠道 Base URL（如本地 Ollama http://127.0.0.1:11434/v1 或 OpenRouter）' });
  const fallbackModel = el('input', { value: cfg.fallback_model || '', placeholder: '可选：主模型拒绝或异常时自动切换的备用模型' });
  const fallbackApiKey = el('input', { type: 'password', placeholder: cfg.has_fallback_api_key ? '已配置备用 Key（留空不修改）' : '可选：备用渠道独立 API Key（本地模型可留空）' });
  const detectSoftRefusal = el('input', { type: 'checkbox' });
  detectSoftRefusal.checked = cfg.detect_soft_refusal !== false;
  const temp = el('input', { type: 'number', step: '0.05', value: cfg.temperature ?? 0.85 });
  const maxOut = el('input', { type: 'number', value: cfg.max_output_tokens ?? 4096 });
  const minP = el('input', { type: 'number', step: '0.01', value: cfg.min_p ?? 0, placeholder: '0 表示不传（开源 RP 推荐 0.05）' });
  const repPen = el('input', { type: 'number', step: '0.05', value: cfg.repetition_penalty ?? 0, placeholder: '0 表示不传（开源 RP 推荐 1.05~1.12）' });
  const apiKey = el('input', { type: 'password', placeholder: cfg.has_api_key ? '已配置（留空不修改）' : '填写 ai-gateway 客户端 Key 或外部 API Key' });
  const customSys = el('textarea', { rows: 3, placeholder: '可选：自定义全局创作指令（叙事风格、感官描写侧重、互动规则等，实时注入所有 RP）...' });
  customSys.value = cfg.custom_system_prompt || '';
  const phiIn = el('textarea', { rows: 2, placeholder: '可选：尾部强化指令 PHI（插在对话历史最末尾，防止长对话后偏离氛围）...' });
  phiIn.value = cfg.post_history_instruction || '';
  const modelsBox = el('div', { class: 'btn-group', style: 'margin-top:8px;' });

  const localPresets = [
    ['ai-gateway', 'http://127.0.0.1:18096/v1'],
    ['Ollama', 'http://127.0.0.1:11434/v1'],
    ['KoboldCpp', 'http://127.0.0.1:5001/v1'],
    ['vLLM', 'http://127.0.0.1:8000/v1'],
    ['llama.cpp', 'http://127.0.0.1:8080/v1'],
  ];
  const makePresetBar = (targetInput) => el('div', { class: 'btn-group', style: 'margin-top:6px;' }, localPresets.map(([label, url]) => el('button', {
    class: 'btn btn-sm', text: label,
    onclick: () => { targetInput.value = url; setStatus(`已填入 ${label} 地址`); },
  })));

  const allPacks = [
    ...BUILTIN_PACKS.map((pk, idx) => ({ key: `builtin_${idx}`, label: pk.name, pack: pk })),
    ...state.serverPresets.map((sp) => ({ key: `srv_${sp.id}`, label: `🌐 ${sp.name}`, pack: parsePromptPackJSON(sp.data) })),
  ];

  const packStatusEl = el('div', {
    style: 'margin-top:8px;font-size:12px;color:#86efac;padding:6px 10px;background:rgba(34,197,94,0.1);border-radius:6px;',
    text: `✅ 当前已生效：自定义指令 ${countWords(cfg.custom_system_prompt || '')} 字 · PHI ${countWords(cfg.post_history_instruction || '')} 字`,
  });

  const mergeSelectedPacks = async (appendMode) => {
    const chosen = allPacks.filter((x) => state.selectedPackKeys.has(x.key));
    if (chosen.length === 0) {
      packStatusEl.style.color = '#fde68a';
      packStatusEl.textContent = '⚠️ 请先点击上方组合包进行勾选';
      return;
    }
    const sysParts = appendMode && customSys.value.trim() ? [customSys.value.trim()] : [];
    const phiParts = appendMode && phiIn.value.trim() ? [phiIn.value.trim()] : [];
    for (const item of chosen) {
      const pk = item.pack;
      if (pk.temperature !== undefined) temp.value = pk.temperature;
      if (pk.max_output_tokens !== undefined) maxOut.value = pk.max_output_tokens;
      if (pk.rp_length) state.rpLength = pk.rp_length;
      if (pk.rp_style) state.rpStyle = pk.rp_style;
      if (pk.custom_system_prompt && !sysParts.includes(pk.custom_system_prompt.trim())) {
        sysParts.push(pk.custom_system_prompt.trim());
      }
      if (pk.post_history_instruction && !phiParts.includes(pk.post_history_instruction.trim())) {
        phiParts.push(pk.post_history_instruction.trim());
      }
    }
    customSys.value = sysParts.join('\n\n');
    phiIn.value = phiParts.join('\n\n');
    try {
      state.settings = await apiJSON('/settings', {
        method: 'PUT',
        body: JSON.stringify({
          ...cfg,
          base_url: baseUrl.value.trim(),
          model: model.value.trim(),
          fallback_base_url: fallbackBaseUrl.value.trim(),
          fallback_model: fallbackModel.value.trim(),
          detect_soft_refusal: detectSoftRefusal.checked,
          temperature: parseFloat(temp.value) || 0.85,
          min_p: parseFloat(minP.value) || 0,
          repetition_penalty: parseFloat(repPen.value) || 0,
          max_output_tokens: parseInt(maxOut.value, 10) || 4096,
          custom_system_prompt: customSys.value,
          post_history_instruction: phiIn.value,
        }),
      });
      packStatusEl.style.color = '#86efac';
      packStatusEl.textContent = `✅ 已${appendMode ? '追加' : '覆盖'}并自动保存生效（${chosen.map((x) => x.label).join(' + ')} · 共 ${countWords(customSys.value)} 字）`;
      setStatus('已保存生效');
    } catch (err) {
      packStatusEl.style.color = '#ffb4b4';
      packStatusEl.textContent = '❌ 自动保存失败: ' + err.message;
    }
  };

  const importPackFile = () => {
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = 'application/json,.json';
    picker.onchange = async () => {
      const f = picker.files?.[0];
      if (!f) return;
      try {
        const pk = parsePromptPackJSON(JSON.parse(await f.text()));
        if (pk.temperature !== undefined) temp.value = pk.temperature;
        if (pk.max_output_tokens !== undefined) maxOut.value = pk.max_output_tokens;
        if (pk.custom_system_prompt) {
          customSys.value = customSys.value.trim() ? `${customSys.value.trim()}\n\n${pk.custom_system_prompt}` : pk.custom_system_prompt;
        }
        if (pk.post_history_instruction) {
          phiIn.value = phiIn.value.trim() ? `${phiIn.value.trim()}\n\n${pk.post_history_instruction}` : pk.post_history_instruction;
        }
        setStatus(`已追加导入「${f.name}」，请点击保存设置生效`);
      } catch (err) { alert('导入组合包失败: ' + err.message); }
    };
    picker.click();
  };

  const exportPackFile = () => {
    const data = {
      name: 'story-studio-custom-pack',
      rp_length: state.rpLength,
      rp_style: state.rpStyle,
      temperature: parseFloat(temp.value) || 0.85,
      max_output_tokens: parseInt(maxOut.value, 10) || 4096,
      custom_system_prompt: customSys.value,
      post_history_instruction: phiIn.value,
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'story-studio-pack.json';
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const packBox = el('div', { class: 'card-box' }, [
    el('strong', { text: `📦 提示词组合包（支持多选叠加 · 已选 ${state.selectedPackKeys.size} 个）` }),
    el('div', { class: 'btn-group', style: 'margin-top:10px;' }, allPacks.map((item) => {
      const active = state.selectedPackKeys.has(item.key);
      return el('button', {
        class: active ? 'btn btn-primary btn-sm' : 'btn btn-sm',
        text: (active ? '✓ ' : '') + item.label,
        onclick: () => {
          if (state.selectedPackKeys.has(item.key)) state.selectedPackKeys.delete(item.key);
          else state.selectedPackKeys.add(item.key);
          render();
        },
      });
    })),
    el('div', { class: 'btn-group', style: 'margin-top:10px;padding-top:8px;border-top:1px solid var(--border);' }, [
      el('button', { class: 'btn btn-primary btn-sm', text: '➕ 追加并立即生效', onclick: () => mergeSelectedPacks(true) }),
      el('button', { class: 'btn btn-sm', text: '🔄 覆盖并立即生效', onclick: () => mergeSelectedPacks(false) }),
      el('button', { class: 'btn btn-sm', text: '🧹 清空勾选', onclick: () => { state.selectedPackKeys.clear(); render(); } }),
      el('button', { class: 'btn btn-sm', text: '📥 导入 Preset JSON', onclick: importPackFile }),
      el('button', { class: 'btn btn-sm', text: '📤 导出当前配置', onclick: exportPackFile }),
    ]),
    packStatusEl,
  ]);

  const main = el('section', { class: 'main-pane' }, [
    el('div', { class: 'pane-header' }, [el('strong', { text: '模型与采样配置' })]),
    el('div', { class: 'pane-body' }, [
      el('div', { class: 'card-box' }, [
        el('div', { class: 'field' }, [el('label', { text: '主渠道 Base URL（支持本机 ai-gateway / Ollama / KoboldCpp / vLLM / llama.cpp 或外部 HTTPS）' }), baseUrl, makePresetBar(baseUrl)]),
        el('div', { class: 'field' }, [el('label', { text: '主模型名称' }), model, modelsBox]),
        el('div', { class: 'field' }, [el('label', { text: '主渠道 API Key（独立 0600 隔离存储）' }), apiKey]),
        el('div', { class: 'field' }, [el('label', { text: '备用回退渠道 Base URL（跨 Provider 兜底，留空则复用主渠道）' }), fallbackBaseUrl, makePresetBar(fallbackBaseUrl)]),
        el('div', { class: 'row' }, [
          el('div', { class: 'field' }, [el('label', { text: '备用兜底模型 (Fallback Model)' }), fallbackModel]),
          el('div', { class: 'field' }, [el('label', { text: '备用渠道 API Key' }), fallbackApiKey]),
        ]),
        el('div', { class: 'field' }, [
          el('label', { style: 'display:flex;align-items:center;gap:8px;cursor:pointer;' }, [
            detectSoftRefusal,
            el('span', { text: '启用软拒绝检测与自动回退（命中拒绝话术自动切换备用渠道，且不污染后续上下文）' }),
          ]),
        ]),
        el('div', { class: 'row' }, [
          el('div', { class: 'field' }, [el('label', { text: 'Temperature' }), temp]),
          el('div', { class: 'field' }, [el('label', { text: 'Max Output Tokens（建议 4096~8192）' }), maxOut]),
        ]),
        el('div', { class: 'row' }, [
          el('div', { class: 'field' }, [el('label', { text: 'Min-P（开源推理可选，0 不传）' }), minP]),
          el('div', { class: 'field' }, [el('label', { text: 'Repetition Penalty（开源推理可选，0 不传）' }), repPen]),
        ]),
        el('details', { style: 'margin:10px 0;padding:8px 10px;border:1px solid var(--border);border-radius:8px;background:rgba(0,0,0,0.16);' }, [
          el('summary', {
            style: 'cursor:pointer;font-size:12px;color:var(--muted);user-select:none;',
            text: '⚙️ 高级全局覆写（建议留空，优先在「设定库 → 角色卡」和会话文风中配置）',
          }),
          el('div', { class: 'field', style: 'margin-top:10px;' }, [el('label', { text: '自定义全局创作指令 (Custom System Prompt)' }), customSys]),
          el('div', { class: 'field', style: 'margin-bottom:4px;' }, [el('label', { text: '尾部强化指令 (Post-History Instruction / PHI)' }), phiIn]),
        ]),
        el('div', { class: 'btn-group' }, [
          el('button', {
            class: 'btn btn-primary', text: '💾 保存设置',
            onclick: async () => {
              try {
                state.settings = await apiJSON('/settings', {
                  method: 'PUT',
                  body: JSON.stringify({
                    ...cfg,
                    base_url: baseUrl.value.trim(),
                    model: model.value.trim(),
                    fallback_base_url: fallbackBaseUrl.value.trim(),
                    fallback_model: fallbackModel.value.trim(),
                    detect_soft_refusal: detectSoftRefusal.checked,
                    temperature: parseFloat(temp.value) || 0.85,
                    min_p: parseFloat(minP.value) || 0,
                    repetition_penalty: parseFloat(repPen.value) || 0,
                    max_output_tokens: parseInt(maxOut.value, 10) || 4096,
                    custom_system_prompt: customSys.value,
                    post_history_instruction: phiIn.value,
                  }),
                });
                const credPayload = {};
                if (apiKey.value.trim()) credPayload.api_key = apiKey.value.trim();
                if (fallbackApiKey.value.trim()) credPayload.fallback_api_key = fallbackApiKey.value.trim();
                if (Object.keys(credPayload).length > 0) {
                  await apiJSON('/credential', { method: 'PUT', body: JSON.stringify(credPayload) });
                  apiKey.value = '';
                  fallbackApiKey.value = '';
                }
                state.lastError = '';
                setStatus('设置已保存');
              } catch (err) { setStatus('保存失败: ' + err.message); }
            },
          }),
          el('button', {
            class: 'btn', text: '🔍 测试连接并获取模型',
            onclick: async () => {
              setStatus('正在探测模型列表...');
              modelsBox.innerHTML = '';
              try {
                const res = await apiJSON('/models');
                const list = res.models || [];
                setStatus(`连接成功，发现 ${list.length} 个模型`);
                list.slice(0, 12).forEach((m) => {
                  modelsBox.appendChild(el('button', {
                    class: 'btn btn-sm', text: m,
                    onclick: () => { model.value = m; setStatus(`已选择模型: ${m}`); },
                  }));
                });
              } catch (err) { setStatus(friendlyError(err.message)); }
            },
          }),
        ]),
      ]),
    ]),
  ]);
  $workspace.appendChild(main);
}

document.querySelectorAll('#main-tabs .tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.tab = btn.dataset.tab;
    render();
  });
});

(async function init() {
  try {
    await refreshAll();
    render();
  } catch (err) {
    setStatus('初始化失败: ' + err.message);
  }
})();
