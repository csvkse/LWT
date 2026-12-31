import { memoryQueue } from './memory.js';
import { castPanel } from './cast.js';
import { apiJSON, apiUrl, apiStreamSSE } from './api.js';
import { rangeFor, drafts, comparison } from './novel.js';
import { mountRagBindingPanel } from './rag-panel.js?v=20270101';

const names = {
  title: '标题', premise: '简介', style_guide: '文风', outline_md: '总纲', bible: '人物、世界观和伏笔',
  beat_sheet: '章纲', summary: '摘要', content_md: '正文',
};

export function workbench({ state, el, render, setStatus, countWords, speakText, addChapter }) {
  const positions = new Map(), threads = new Map(), recent = new Map();
  let navigation = 0, changedChapter, badge, compose = false;
  const path = () => '/novels/' + state.activeNovel.project.id;
  const active = () => state.activeNovel.chapters.find(c => c.id === state.activeChapterId);
  const status = text => {
    if (badge) badge.textContent = text;
    setStatus(text);
  };
  const safe = fn => async event => {
    try { await fn(event); } catch (error) { status(error.message); }
  };
  const button = (text, action, primary = false) => el('button', {
    class: 'btn btn-sm' + (primary ? ' btn-primary' : ''), text, onclick: safe(action),
  });
  const group = (...items) => el('div', { class: 'btn-group' }, items);
  const field = (label, control) => el('label', { class: 'book-field' }, [label, control]);
  const memory = memoryQueue(apiJSON, (id, message) => {
    if (state.activeNovel?.project.id === id) setStatus(message);
  });
  const queue = drafts(async () => {
    const { project } = state.activeNovel;
    const chapter = changedChapter, serial = queue.serial;
    const data = await apiJSON(path() + '/draft', {
      method: 'PUT', body: JSON.stringify({ project, chapters: chapter ? [chapter] : [] }),
    });
    project.revision = data.project.revision;
    project.documents_hash = data.project.documents_hash;
    if (chapter) {
      const saved = data.chapters[0];
      chapter.revision = saved.revision;
      chapter.body_hash = saved.body_hash;
      if (queue.serial === serial) {
        chapter.in_memory = saved.in_memory;
        chapter.summary_stale = saved.summary_stale;
      }
      if (queue.serial === serial) changedChapter = null;
    }
    if (project.rag_bindings?.some(b => b.role === 'story_memory')) memory.schedule(project.id);
    Object.assign(state.novels.find(n => n.id === project.id) || {}, data.project);
  }, status);
  window.addEventListener('beforeunload', e => {
    if (queue.dirty) { e.preventDefault(); e.returnValue = ''; }
  });

  async function flush() {
    if (compose) throw Error('请先完成输入');
    await queue.flush();
    changedChapter = null;
  }
  function select(id) {
    const d = state.activeNovel;
    const storageKey = 'story-studio:' + d.project.id;
    try { id ||= sessionStorage.getItem(storageKey); } catch { /* storage disabled */ }
    state.activeChapterId = d.chapters.find(c => c.id === id)?.id || d.chapters[0]?.id || null;
    try { sessionStorage.setItem(storageKey, state.activeChapterId || ''); } catch { /* memory fallback */ }
    recent.set(d.project.id, state.activeChapterId);
    state.sidebarOpen = false;
    render();
  }
  async function load(id, chapterId, discard = false) {
    const ticket = ++navigation;
    if (!discard) await flush();
    else await queue.settle();
    const serial = queue.serial;
    const detail = await apiJSON('/novels/' + id);
    if (ticket !== navigation || serial !== queue.serial) return;
    if (discard) { queue.discard(); changedChapter = null; }
    state.activeNovel = detail;
    if (detail.project.rag_bindings?.some(b => b.role === 'story_memory')) memory.schedule(id);
    Object.assign(state.novels.find(n => n.id === id) || {}, detail.project);
    select(chapterId || recent.get(id));
  }
  // Re-read only the open chapter. A dirty editor always wins over a refresh.
  let checking = false;
  async function refreshExternal() {
    const book = state.activeNovel;
    if (checking || !book || document.hidden || !badge?.isConnected || compose) return;
    const ch = active();
    if (!ch || queue.dirty) return;
    const serial = queue.serial;
    checking = true;
    try {
      const next = await apiJSON(path() + '/chapters/' + encodeURIComponent(ch.id), { cache: 'no-store' });
      if (book !== state.activeNovel || active() !== ch || compose || queue.dirty || queue.serial !== serial) return;
      if (next.revision !== ch.revision) {
        setStatus('另一窗口已更新章节，请重新载入作品');
      } else if (next.body_hash !== ch.body_hash) {
        Object.assign(ch, next);
        if (ch.in_memory) memory.schedule(book.project.id);
        render();
        setStatus('已载入外部编辑的章节');
      }
    } catch (error) {
      if (book === state.activeNovel) setStatus('无法核对原稿：' + error.message);
    } finally { checking = false; }
  }
  window.addEventListener('focus', refreshExternal);
  window.setInterval(refreshExternal, 15000);

  async function jump(id) {
    const ticket = ++navigation;
    await flush();
    if (ticket === navigation) select(id);
  }

  function bind(obj, key, rows) {
    const control = el('textarea', { rows, placeholder: names[key], 'aria-label': names[key] });
    control.value = obj[key] || '';
    control.oncompositionstart = () => { compose = true; };
    control.oncompositionend = () => { compose = false; };
    control.oninput = () => {
      if (obj.project_id) changedChapter = obj;
      obj[key] = control.value;
      queue.edit();
    };
    return control;
  }

  function review(dialog, proposal) {
    const detail = state.activeNovel;
    const diff = (label, before, after) => {
      if ((before || '') === (after || '')) return;
      const [a, b] = comparison(before, after);
      dialog.append(el('strong', { text: label }), el('div', { class: 'book-diff' }, [
        el('pre', { text: '原稿\n' + (a || '（空）') }),
        el('pre', { text: '候选\n' + (b || '（清空）') }),
      ]));
    };
    for (const key of ['title', 'premise', 'style_guide', 'outline_md', 'bible']) {
      diff(names[key], detail.project[key], proposal.project[key]);
    }
    const profiles = p => (p.cast || []).map(c => [c.name, c.source_id ? '固定 v' + (c.source_revision || 0) : '独立', c.description, c.personality].join(' · ')).join('\n');
    const world = p => p.fixed_world && [p.fixed_world.name, p.fixed_world.genre, p.fixed_world.global_rules,
      ...(p.fixed_world.lorebook || []).map(entry => entry.name + ' · ' + entry.content)].join('\n');
    diff('本书人物', profiles(detail.project), profiles(proposal.project));
    diff('固定世界观', world(detail.project), world(proposal.project));
    diff('引用世界观', detail.project.world_id, proposal.project.world_id);
    diff('引用角色卡', detail.project.character_ids?.join('、'), proposal.project.character_ids?.join('、'));
    for (const ch of proposal.chapters || []) {
      const old = detail.chapters.find(c => c.id === ch.id);
      if (old && old.chapter_no !== ch.chapter_no) diff(old.title + ' · 章号', String(old.chapter_no), String(ch.chapter_no));
      for (const key of ['title', 'beat_sheet', 'content_md', 'summary']) {
        diff((old ? '' : '新增 ') + '第' + ch.chapter_no + '章 · ' + names[key], old?.[key], ch[key]);
      }
    }
    for (const id of proposal.remove || []) {
      const ch = detail.chapters.find(c => c.id === id);
      dialog.append(el('strong', { text: '撤销新增章节 · ' + ch.title + '（' + countWords(ch.content_md) + '字）' }));
    }
  }

  function run(kind, label, range, target, binding) {
    const immediate = !!binding || ['undo', 'summary', 'restore'].includes(kind);
    const book = state.activeNovel, chapter = active(), base = path();
    let thread;
    const chat = kind === 'chat';
    const dialog = el('dialog', { class: 'book-dialog', 'aria-label': label });
    const content = el('div', { class: 'book-results' });
    const input = el('textarea', { rows: 3, placeholder: chat ? '例如：林舟的身世在哪些章节出现？' : '补充要求，例如保留对白、调整节奏…' });
    const scope = el('select', { 'aria-label': '参考与修改范围' }, [
      el('option', { value: 'book', text: '全书 · 可改人物、总纲与多个章节' }),
      chapter && el('option', { value: 'chapter', text: '本章与作品设定 · 只可改本章' }),
    ]);
    const chapters = el('input', { placeholder: '可选：限定章节，如 2,4-7', 'aria-label': '限定章节' });
    chapters.hidden = scope.value !== 'book';
    const transcript = el('div', { class: 'book-thread' });
    const draw = () => {
      const threadId = book.project.id + '/' + (scope.value === 'book' ? 'book/' + chapters.value.trim() : chapter?.id);
      thread = threads.get(threadId) || [];
      threads.set(threadId, thread);
      transcript.replaceChildren(...thread.map(text => el('p', { text })));
      transcript.scrollTop = transcript.scrollHeight;
    };
    let token, controller, phase = 'idle';
    const release = () => {
      if (token && chat) thread.push('上一份候选已放弃。');
      if (token) apiJSON(base + '/preview', { method: 'DELETE', body: JSON.stringify({ token }) }).catch(() => {});
      token = null;
    };
    function close() {
      if (phase === 'applying') return;
      controller?.abort();
      release();
      dialog.close();
      dialog.remove();
    }
    chapters.oninput = scope.onchange = () => {
      chapters.hidden = scope.value !== 'book';
      release();
      content.replaceChildren();
      stage('idle');
      draw();
    };
    const cancel = button('关闭', close);
    const apply = button('采用全部修改', async () => {
      if (phase !== 'review' || !token) return;
      stage('applying');
      try {
        await apiJSON(base + '/apply', { method: 'POST', body: JSON.stringify({ token }) });
        token = null;
        if (binding || ['restore', 'undo'].includes(kind)) {
          for (const key of threads.keys()) if (key.startsWith(book.project.id + '/')) threads.delete(key);
        }
        await load(book.project.id, chapter?.id);
        if (binding) document.querySelector('.book-body details')?.setAttribute('open', '');
        if (chat) thread.push('已采用以上修改。');
        stage('idle');
        close();
        status('已应用 · 可撤销上次保存');
      } catch (error) {
        content.prepend(el('strong', { text: error.message + '。请重新载入确认保存结果。' }));
        stage('idle');
      }
    }, true);
    const ask = button('只读提问', () => request('ask'));
    const send = button(chat ? '提出修改' : '生成预览', () => request(kind), true);
    function stage(next) {
      phase = next;
      const busy = next === 'generating' || next === 'applying';
      send.disabled = ask.disabled = input.disabled = scope.disabled = chapters.disabled = busy;
      apply.hidden = next !== 'review';
      cancel.disabled = next === 'applying';
      cancel.textContent = next === 'generating' ? '停止' : next === 'review' ? '放弃' : '关闭';
    }
    async function request(action) {
      if (chat && !input.value.trim()) return;
      stage('generating');
      release();
      controller = new AbortController();
      content.textContent = '正在准备候选，原稿保持不变…';
      try {
        await flush();
        if (!dialog.open) return;
        const instruction = input.value.trim();
        const requestBody = {
          kind: action, target, revision: book.project.revision, chapter: chapter?.id || '',
          instruction, words: state.novelWords, scope: scope.value,
          chapter_filter: chat && scope.value === 'book' ? chapters.value.trim() : '',
          history: chat ? thread.slice(-10).join('\n').slice(-6000) : '',
          auto_summary: state.autoSummarize && ['generate', 'continue'].includes(action),
          ...range, ...binding,
        };
        let result;
        if (['outline', 'generate', 'continue', 'rewrite'].includes(action)) {
          const preview = el('pre');
          content.replaceChildren('生成中 · 尚未写入', preview);
          await apiStreamSSE(base + '/preview', requestBody, {
            signal: controller.signal,
            onDelta: chunk => preview.append(chunk),
            onDone: data => { result = data; },
            onError: data => { throw Error(data.message); },
          });
          if (!result) throw Error('连接中断，未写入原稿');
        } else {
          result = await apiJSON(base + '/preview', {
            method: 'POST', signal: controller.signal, body: JSON.stringify(requestBody),
          });
        }
        token = result.token;
        if (!dialog.open) { release(); return; }
        content.replaceChildren();
        const answer = result.proposal.answer;
        if (chat) {
          thread.push('我 · ' + instruction, '助手 · ' + (answer || '请检查下方差异') + (token ? '（待采用）' : ''));
          if (thread.length > 60) thread.splice(0, thread.length - 60);
          draw();
          input.value = '';
        } else if (answer) content.append(el('p', { text: answer }));
        if (token) review(content, result.proposal);
        else if (!chat && !answer) content.textContent = '没有内容变化。';
        stage(token ? 'review' : 'idle');
      } catch (error) {
        content.textContent = error.message;
        stage('idle');
      }
    }
    dialog.oncancel = e => { e.preventDefault(); close(); };
    dialog.append(el('h3', { text: label + ' · ' + book.project.title }));
    if (chat) {
      dialog.append(scope, chapters, transcript, button('清空本页对话', () => { thread.length = 0; draw(); }));
    }
    if (range) dialog.append(el('pre', { text: range.original }));
    if (!immediate) dialog.append(input);
    dialog.append(content, group(chat && ask, !immediate && send, apply, cancel));
    document.body.append(dialog);
    dialog.showModal();
    draw();
    stage('idle');
    if (immediate) request(kind);
  }

  let viewMode = 'write';

  function pane(main) {
    const { project, chapters } = state.activeNovel;
    const ch = active(), index = chapters.indexOf(ch);
    if (!ch && viewMode !== 'settings') viewMode = 'settings';
    badge = el('span', { class: 'book-save-pill', role: 'status', title: '点击立即保存', text: queue.dirty ? '未保存' : '已保存', onclick: safe(flush) });

    async function openTrashDialog() {
      const dialog = el('dialog', { class: 'book-dialog', 'aria-label': '回收站' });
      const listBox = el('div', { class: 'trash-list' }, [el('p', { text: '加载中…' })]);
      dialog.append(el('strong', { text: '回收站（软删除保护）' }), listBox, group(button('关闭', () => dialog.close())));
      dialog.onclose = () => dialog.remove();
      document.body.append(dialog);
      dialog.showModal();
      const refresh = async () => {
        const items = await apiJSON('/trash');
        listBox.replaceChildren();
        if (!items?.length) { listBox.append(el('p', { text: '回收站为空。' })); return; }
        for (const item of items) {
          listBox.append(el('div', { class: 'cast-row' }, [
            el('strong', { text: `[${item.kind === 'novel' ? '小说' : 'RP'}] ${item.title}` }),
            group(
              button('一键还原', safe(async () => { await apiJSON(`/trash/${item.id}/restore`, { method: 'POST' }); await refresh(); await load(project.id, ch?.id, true); }), true),
              button('永久清空', safe(async () => { if (!confirm(`永久清空《${item.title}》？此操作不可撤销。`)) return; await apiJSON(`/trash/${item.id}`, { method: 'DELETE' }); await refresh(); })),
            ),
          ]));
        }
      };
      await refresh();
    }

    function openMoreMenu() {
      const dialog = el('dialog', { class: 'book-dialog', 'aria-label': '更多作品操作' });
      const act = (label, fn, danger = false) => {
        const b = button(label, async () => { dialog.close(); await fn(); });
        if (danger) b.className = 'btn btn-danger btn-sm';
        return b;
      };
      const histSel = el('select', { 'aria-label': '恢复历史版本' }, [el('option', { value: '', text: '加载历史版本…' })]);
      histSel.onchange = safe(() => {
        const target = histSel.value;
        if (target) { dialog.close(); run('restore', '恢复至版本 ' + target, null, Number(target)); }
      });
      dialog.append(
        el('strong', { text: `作品操作 · ${project.title}` }),
        el('div', { class: 'book-menu-group' }, [
          el('span', { class: 'book-menu-label', text: '创作工具' }),
          group(
            act('+ 新增章节', async () => { await flush(); addChapter(project.id, Math.max(0, ...chapters.map(c => c.chapter_no)) + 1); }),
            act('生成总纲', () => run('outline', '生成总纲')),
            act('拆解章节', () => run('split', '拆解章节 · 仅新增')),
          ),
        ]),
        el('div', { class: 'book-menu-group' }, [
          el('span', { class: 'book-menu-label', text: '版本与同步' }),
          group(
            act('撤销上次保存', () => run('undo', '撤销上次保存')),
            act('重新载入', async () => {
              if (queue.dirty && !confirm('放弃未保存的本地修改并重新载入？')) return;
              await load(project.id, ch?.id, true);
            }),
          ),
          histSel,
        ]),
        el('div', { class: 'book-menu-group' }, [
          el('span', { class: 'book-menu-label', text: '作品管理' }),
          group(
            act('导出 MD', async () => { await flush(); el('a', { href: apiUrl(path() + '/export'), download: project.title + '.md' }).click(); }),
            act('复制作品', safe(async () => { await flush(); const cloned = await apiJSON(path() + '/clone', { method: 'POST' }); await load(cloned.project.id, cloned.chapters?.[0]?.id, true); })),
            act('回收站', safe(openTrashDialog)),
          ),
        ]),
        el('div', { class: 'book-menu-group' }, [
          el('span', { class: 'book-menu-label', text: '危险操作' }),
          group(
            act('移入回收站', safe(async () => { if (!confirm(`将作品《${project.title}》移入回收站？（可随时还原）`)) return; await apiJSON(path() + '/trash', { method: 'POST' }); location.reload(); }), true),
          ),
        ]),
        group(button('关闭', () => dialog.close())),
      );
      dialog.onclose = () => dialog.remove();
      document.body.append(dialog);
      dialog.showModal();
      apiJSON(path() + '/history').then(revs => {
        histSel.replaceChildren(
          el('option', { value: '', text: revs?.length ? '选择历史版本恢复…' : '暂无历史版本' }),
          ...(revs || []).map(n => el('option', { value: n, text: '恢复至版本 ' + n })),
        );
      }).catch(() => {});
    }

    function openCatalogDialog() {
      const dialog = el('dialog', { class: 'book-dialog', 'aria-label': '章节目录管理' });
      const search = el('input', { type: 'search', placeholder: '搜索章号、标题或章纲' });
      const listBox = el('div', { style: 'display:flex;flex-direction:column;gap:6px;max-height:50vh;overflow-y:auto;margin:8px 0;' });
      const moveChapter = (idx, delta) => {
        const ids = chapters.map(c => c.id);
        const targetIdx = idx + delta;
        if (targetIdx < 0 || targetIdx >= ids.length) return;
        [ids[idx], ids[targetIdx]] = [ids[targetIdx], ids[idx]];
        dialog.close();
        run('reorder_chapters', delta < 0 ? '上移章节' : '下移章节', null, undefined, { chapter_ids: ids });
      };
      function drawList() {
        const q = search.value.trim();
        const matches = chapters.filter(c => !q || [c.chapter_no, c.title, c.beat_sheet].join(' ').includes(q));
        listBox.replaceChildren();
        for (const c of matches) {
          const idx = chapters.indexOf(c);
          const delBtn = button('删除本章', () => { dialog.close(); run('delete_chapter', `删除第${c.chapter_no}章`, null, undefined, { chapter: c.id, renumber: true }); });
          delBtn.className = 'btn btn-danger btn-sm';
          const upBtn = button('↑', () => moveChapter(idx, -1));
          const downBtn = button('↓', () => moveChapter(idx, 1));
          upBtn.disabled = !idx;
          downBtn.disabled = idx === chapters.length - 1;
          listBox.append(el('div', { class: 'cast-row' }, [
            el('strong', { text: `第${c.chapter_no}章 · ${c.title} (${countWords(c.content_md)}字)`, style: 'cursor:pointer', onclick: () => { dialog.close(); jump(c.id); } }),
            group(upBtn, downBtn, delBtn),
          ]));
        }
      }
      search.oninput = drawList;
      drawList();
      dialog.append(
        el('strong', { text: `章节目录 (${chapters.length}章)` }),
        search,
        listBox,
        group(
          button('+ 新增章节', async () => { dialog.close(); await flush(); addChapter(project.id, Math.max(0, ...chapters.map(c => c.chapter_no)) + 1); }, true),
          button('关闭', () => dialog.close()),
        ),
      );
      dialog.onclose = () => dialog.remove();
      document.body.append(dialog);
      dialog.showModal();
    }

    const header = el('div', { class: 'pane-header book-header' }, [
      button('☰ 作品', () => { state.sidebarOpen = !state.sidebarOpen; render(); }),
      el('div', { style: 'display:flex;align-items:center;gap:6px;min-width:0;flex:1;justify-content:center;' }, [
        el('strong', { text: project.title, style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;' }),
        badge,
      ]),
      group(
        button('✨ AI 助手', () => {
          if (typeof window.__openStoryAssistant === 'function') {
            window.__openStoryAssistant(project.id, ch?.id || '');
          } else {
            run('chat', '作品对话');
          }
        }, true),
        button('⋯', openMoreMenu),
      ),
    ]);

    const body = el('div', { class: 'pane-body book-body' });

    // Three-segment focus switcher (Write | Plan | Settings)
    const segTabs = el('div', { class: 'seg-tabs', role: 'tablist' }, [
      ['write', '✍️ 正文'],
      ['plan', '📝 细纲与摘要'],
      ['settings', '⚙️ 作品设定'],
    ].map(([mode, label]) => {
      const b = el('button', {
        class: 'seg-tab' + (viewMode === mode ? ' active' : ''),
        role: 'tab',
        text: label,
        onclick: () => { viewMode = mode; render(); },
      });
      if (!ch && mode !== 'settings') b.disabled = true;
      return b;
    }));
    body.append(segTabs);

    if (viewMode === 'settings' || !ch) {
      const settingsPanel = castPanel({
        project, chapters, state, el, button, field, group, apiJSON, run,
        propose: (kind, mode, source_id, person, extra = {}) => {
          const labels = {
            local: '保存独立人物',
            linked: '跟随共享更新',
            pinned: '固定当前快照',
            override: '继承并覆盖本书字段',
            resolve: '解决共享卡冲突',
            confirm_legacy: '确认存量引用',
            remove: '解除关联',
          };
          run(kind, labels[mode] || '更新人物关联', null, undefined, { mode, source_id, person, ...extra });
        },
      });
      body.append(
        settingsPanel,
        ...['title', 'premise', 'style_guide', 'bible', 'outline_md'].map(key => field(names[key], bind(project, key, key === 'outline_md' ? 7 : 3))),
      );
      if (!ch) {
        body.append(group(button('+ 新增第1章开始写作', async () => { await flush(); addChapter(project.id, 1); }, true)));
      }
    } else {
      // Compact single-row chapter switcher (prev | select | next | manage)
      const list = el('select', { 'aria-label': '章节目录' },
        chapters.map(c => el('option', { value: c.id, text: `第${c.chapter_no}章 · ${c.title}` })));
      list.value = ch.id;
      list.onchange = safe(async () => {
        const id = list.value;
        list.value = ch.id;
        if (id) await jump(id);
      });
      const prev = button('‹', () => jump(chapters[index - 1].id));
      const next = button('›', () => jump(chapters[index + 1].id));
      prev.disabled = !index;
      next.disabled = index === chapters.length - 1;
      body.append(el('div', { class: 'book-chapter-bar' }, [prev, list, next, button('目录', openCatalogDialog)]));

      if (viewMode === 'plan') {
        const sum = bind(ch, 'summary', 4);
        const summaryLabel = el('span', { text: ch.summary_stale ? '本章摘要（已过期，不参与后续生成）' : '本章摘要' });
        sum.addEventListener('input', () => { ch.summary_stale = false; summaryLabel.textContent = '本章摘要'; });
        const auto = el('input', { type: 'checkbox' });
        auto.checked = state.autoSummarize;
        auto.onchange = () => { state.autoSummarize = auto.checked; };
        body.append(
          field('本章标题', bind(ch, 'title', 1)),
          field('本章细纲', bind(ch, 'beat_sheet', 5)),
          field(summaryLabel, sum),
          group(button('✨ 提取摘要', () => run('summary', '提取摘要'), true), el('label', { class: 'check-item' }, [auto, '生成时自动提取摘要'])),
        );
      } else {
        // Focused Write Mode: Content First (>=65% viewport)
        const text = bind(ch, 'content_md', 18);
        const wordNum = countWords(text.value);
        const count = el('span', { class: 'book-save-pill', text: wordNum + ' 字' });
        const remember = () => positions.set(ch.id, [text.selectionStart, text.selectionEnd, text.scrollTop, body.scrollTop]);
        text.onselect = text.onkeyup = text.onclick = text.onscroll = body.onscroll = remember;
        text.addEventListener('input', () => {
          if (ch.summary && !ch.summary_stale) ch.summary_stale = true;
          count.textContent = countWords(text.value) + ' 字';
          remember();
        });

        if (wordNum === 0) {
          body.append(el('div', { class: 'book-empty-guide' }, [
            el('span', { text: `第${ch.chapter_no}章暂无正文` }),
            group(
              button('✨ 生成本章', () => run('generate', '生成本章'), true),
              button('先让 AI 助手构思', () => window.__openStoryAssistant?.(project.id, ch.id)),
            ),
          ]));
        }

        const words = el('select', { 'aria-label': '目标字数', style: 'width:auto' },
          [1000, 2000, 3000, 4000].map(n => el('option', { value: n, text: '约' + n + '字' })));
        words.value = String(state.novelWords);
        words.onchange = () => { state.novelWords = Number(words.value); };

        const rewrite = button('改写选区', () => {
          const range = rangeFor(text.value, text.selectionStart, text.selectionEnd);
          if (!range) { status('请定位到正文段落，或手动选中待改写内容'); return; }
          const raw = ch.content_md;
          if (raw.includes('\r')) {
            const offset = n => raw.match(/\r\n|[\s\S]/g).slice(0, n).join('').length;
            range.start = offset(range.start);
            range.end = offset(range.end);
            range.original = raw.slice(range.start, range.end);
          }
          run('rewrite', '改写片段', range);
        });

        body.append(
          text,
          group(
            count,
            words,
            button('生成本章', () => run('generate', '生成本章'), wordNum === 0),
            button('续写', () => run('continue', '续写'), wordNum > 0),
            rewrite,
            button('朗读', () => speakText(text.value)),
          ),
        );
        const pos = positions.get(ch.id);
        if (pos) requestAnimationFrame(() => {
          if (!text.isConnected) return;
          text.setSelectionRange(pos[0], pos[1]);
          text.scrollTop = pos[2];
          body.scrollTop = pos[3];
        });
      }
    }
    if (viewMode !== 'plan' || !ch) {
      const ragWrap = el('div', { style: 'margin-top:8px;' });
      mountRagBindingPanel(ragWrap, {
        bindings: project.rag_bindings || [],
        disabled: Boolean(project.rag_disabled),
        novelId: project.id,
        onSave: async (patch) => {
          if (patch.rag_bindings.filter(b => b.role === 'story_memory').length > 1) throw Error('只能选择一个作品记忆库');
          Object.assign(project, patch);
          queue.edit();
          await flush();
          status('知识库绑定已保存');
        },
      });
      const scope = el('details', { class: 'rag-advanced' });
      const info = el('div', { class: 'muted', style: 'overflow-wrap:anywhere' });
      scope.append(el('summary', { text: !ch ? '作品记忆目录' : ch.in_memory ? '本章已纳入作品记忆' : '本章为私有原稿' }), info);
      scope.ontoggle = safe(async () => {
        if (!scope.open) return;
        const m = await apiJSON(path() + '/memory');
        info.textContent = 'RR Folder 仅绑定此目录（*.md）：' + m.path +
          ' · ' + (m.indexed ? '已对账' : '待对账') + ' · ' + (Object.keys(m.files).join('、') || '暂无共享章节');
      });
      const controls = group();
      if (ch) controls.append(button(ch.in_memory ? '撤回本章' : '纳入作品记忆', async () => {
        await flush();
        if (!ch.in_memory && !ch.content_md.trim()) throw Error('请先填写正文');
        if (!confirm(ch.in_memory ? '撤回后需在更新索引时确认清理 RR 旧内容。' : '纳入后 RR 可读取本章及今后的每次保存，是否继续？')) return;
        ch.in_memory = !ch.in_memory;
        changedChapter = ch;
        queue.edit();
        await flush();
        render();
      }));
      controls.append(button('立即更新索引', async () => {
        await flush();
        await memory.update(project.id, true);
      }));
      scope.append(controls);
      const assets = [['outline.md', '总纲'], ['world.md', '世界观和伏笔'],
        ...(project.cast || []).map(person => ['cast/' + person.id + '.md', person.name + '的角色描述'])];
      for (const [key, label] of assets) {
        const cb = el('input', { type: 'checkbox' });
        cb.checked = Boolean(project.memory_documents?.[key]);
        cb.onchange = safe(async () => {
          const enabled = cb.checked;
          if (!confirm(enabled ? '允许 RR 读取' + label + '及后续修改？' : '撤回' + label + '并在下次对账时清理索引？')) {
            cb.checked = !enabled;
            return;
          }
          project.memory_documents = { ...project.memory_documents, [key]: enabled };
          queue.edit();
          await flush();
          render();
        });
        scope.append(el('label', { class: 'check-item' }, [cb, label]));
      }
      ragWrap.append(scope);
      body.append(ragWrap);
    }
    main.append(header, body);
  }
  return { pane, load, flush, safe };
}
