import { castPanel } from './cast.js';
import { apiJSON, apiUrl, apiStreamSSE } from './api.js';
import { rangeFor, drafts, comparison } from './novel.js';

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
  const queue = drafts(async () => {
    const { project } = state.activeNovel;
    const chapter = changedChapter, serial = queue.serial;
    const data = await apiJSON(path() + '/draft', {
      method: 'PUT', body: JSON.stringify({ project, chapters: chapter ? [chapter] : [] }),
    });
    project.revision = data.project.revision;
    if (chapter) {
      chapter.revision = data.chapters[0].revision;
      if (queue.serial === serial) changedChapter = null;
    }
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
    Object.assign(state.novels.find(n => n.id === id) || {}, detail.project);
    select(chapterId || recent.get(id));
  }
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

  function pane(main) {
    const { project, chapters } = state.activeNovel;
    const ch = active(), index = chapters.indexOf(ch);
    badge = el('span', { role: 'status', text: queue.dirty ? '未保存' : '已保存' });
    const header = el('div', { class: 'pane-header book-header' }, [
      button('☰ 作品', () => { state.sidebarOpen = !state.sidebarOpen; render(); }),
      el('strong', { text: project.title + ' · ' + chapters.length + '章 · ' + chapters.reduce((n, c) => n + countWords(c.content_md), 0) + '字' }),
      button('作品对话', () => run('chat', '作品对话'), true),
    ]);
    const body = el('div', { class: 'pane-body book-body' });
    const history = el('select', { 'aria-label': '恢复历史版本', style: 'width:auto' });
    const resetHistory = () => history.replaceChildren(el('option', { value: '', text: '恢复历史版本…' }));
    resetHistory();
    history.onchange = safe(() => {
      const target = history.value;
      history.value = '';
      if (target) run('restore', '恢复至版本 ' + target, null, Number(target));
    });
    const showHistory = button('历史版本', async () => {
      await flush();
      const revisions = await apiJSON(path() + '/history');
      if (!revisions.length) { status('暂无历史版本'); return; }
      resetHistory();
      history.append(...revisions.map(n => el('option', { value: n, text: '版本 ' + n })));
      showHistory.replaceWith(history);
      history.focus();
    });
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
    body.append(group(
      button('新增章节', async () => { await flush(); addChapter(project.id, Math.max(0, ...chapters.map(c => c.chapter_no)) + 1); }),
      button('生成总纲', () => run('outline', '生成总纲')),
      button('拆解章节', () => run('split', '拆解章节 · 仅新增')),
      button('撤销上次保存', () => run('undo', '撤销上次保存')),
      showHistory, button('导出 MD', async () => { await flush(); el('a', { href: apiUrl(path() + '/export'), download: project.title + '.md' }).click(); }),
      button('复制作品', safe(async () => { await flush(); const cloned = await apiJSON(path() + '/clone', { method: 'POST' }); await load(cloned.project.id, cloned.chapters?.[0]?.id, true); })),
      button('移入回收站', safe(async () => { if (!confirm(`将作品《${project.title}》移入回收站？（可随时还原）`)) return; await apiJSON(path() + '/trash', { method: 'POST' }); location.reload(); })),
      button('回收站', safe(openTrashDialog)),
    ));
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
    const settings = el('details', { class: 'card-box' }, [
      el('summary', { text: '作品总纲 · 人物与世界观 · 文风' }),
      settingsPanel,
      ...['title', 'premise', 'style_guide', 'bible', 'outline_md'].map(key => field(names[key], bind(project, key, key === 'outline_md' ? 7 : 3))),
    ]);
    settings.open = !ch;
    body.append(settings);
    const save = group(badge, button('立即保存', flush), button('重新载入', async () => {
      if (queue.dirty && !confirm('放弃未保存的本地修改并重新载入？')) return;
      await load(project.id, ch?.id, true);
    }));
    body.append(save);
    if (ch) {
      const search = el('input', { type: 'search', placeholder: '搜索章号、标题或章纲' });
      const list = el('select', { 'aria-label': '章节目录' });
      function filter() {
        const matches = chapters.filter(c => [c.chapter_no, c.title, c.beat_sheet].join(' ').includes(search.value.trim()));
        list.replaceChildren(el('option', { value: '', text: matches.length ? '选择章节' : '没有匹配章节' }),
          ...matches.map(c => el('option', { value: c.id, text: '第' + c.chapter_no + '章 · ' + c.title })));
        list.value = matches.includes(ch) ? ch.id : '';
      }
      search.oninput = filter;
      filter();
      list.onchange = safe(async () => {
        const id = list.value;
        list.value = ch.id;
        if (id) await jump(id);
      });
      const prev = button('上一章', () => jump(chapters[index-1].id));
      const next = button('下一章', () => jump(chapters[index+1].id));
      prev.disabled = !index;
      next.disabled = index === chapters.length - 1;
      const moveChapter = (delta) => {
        const ids = chapters.map(c => c.id);
        const targetIdx = index + delta;
        if (targetIdx < 0 || targetIdx >= ids.length) return;
        [ids[index], ids[targetIdx]] = [ids[targetIdx], ids[index]];
        run('reorder_chapters', delta < 0 ? '上移本章' : '下移本章', null, undefined, { chapter_ids: ids });
      };
      const moveUp = button('上移', () => moveChapter(-1));
      const moveDown = button('下移', () => moveChapter(1));
      moveUp.disabled = !index;
      moveDown.disabled = index === chapters.length - 1;
      const delChapter = button('删除本章', () => run('delete_chapter', `删除第${ch.chapter_no}章`, null, undefined, { chapter: ch.id, renumber: true }));
      const text = bind(ch, 'content_md', 16);
      const count = el('span', { text: countWords(text.value) + ' 字' });
      const remember = () => positions.set(ch.id, [text.selectionStart, text.selectionEnd, text.scrollTop, body.scrollTop]);
      text.onselect = text.onkeyup = text.onclick = text.onscroll = body.onscroll = remember;
      const sum = bind(ch, 'summary', 2);
      const summaryLabel = el('span', { text: ch.summary_stale ? '本章摘要（已过期，不参与后续生成）' : '本章摘要' });
      sum.addEventListener('input', () => { ch.summary_stale = false; summaryLabel.textContent = '本章摘要'; });
      text.addEventListener('input', () => {
        if (ch.summary && !ch.summary_stale) {
          ch.summary_stale = true;
          sum.placeholder = '正文已变化，请重新提取或修改摘要';
          summaryLabel.textContent = '本章摘要（已过期，不参与后续生成）';
        }
        count.textContent = countWords(text.value) + ' 字';
        remember();
      });
      const words = el('select', { 'aria-label': '目标字数', style: 'width:auto' },
        [1000, 2000, 3000, 4000].map(n => el('option', { value: n, text: '约' + n + '字' })));
      words.value = String(state.novelWords);
      words.onchange = () => { state.novelWords = Number(words.value); };
      const auto = el('input', { type: 'checkbox' });
      auto.checked = state.autoSummarize;
      auto.onchange = () => { state.autoSummarize = auto.checked; };
      const rewrite = button('改写本段 / 选区', () => {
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
      }, true);
      body.append(el('div', { class: 'book-nav' }, [search, prev, list, next, moveUp, moveDown, delChapter]),
        field('本章标题', bind(ch, 'title', 1)), field('本章细纲', bind(ch, 'beat_sheet', 2)),
        group(count, rewrite, button('朗读', () => speakText(text.value))), text,
        group(words, button('生成本章', () => run('generate', '生成本章')), button('续写', () => run('continue', '续写')),
          el('label', { class: 'check-item' }, [auto, '生成时提取摘要'])),
        field(summaryLabel, sum), group(button('提取摘要', () => run('summary', '提取摘要')), button('保存章节', flush)));
      const pos = positions.get(ch.id);
      if (pos) requestAnimationFrame(() => {
        if (!text.isConnected) return;
        text.setSelectionRange(pos[0], pos[1]);
        text.scrollTop = pos[2];
        body.scrollTop = pos[3];
      });
    }
    main.append(header, body);
  }
  return { pane, load, flush, safe };
}
