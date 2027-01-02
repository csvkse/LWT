import { memoryQueue } from './memory.js';
import { castPanel } from './cast.js';
import {
  apiJSON,
  apiUrl,
  apiStreamSSE,
  REWRITE_PRESETS,
  apiStreamChapterRewrite,
  apiApplyNovelReview,
  apiDiscardNovelReview,
  apiStartImportEnrich,
  apiGetImportEnrich,
  apiApplyImportEnrich,
  apiRetryImportEnrich,
  apiCancelImportEnrich,
  apiQuickSetupMemoryKB,
  apiUpdateMemorySettings,
} from './api.js';
import { rangeFor, drafts, comparison } from './novel.js';
import { renderDiffView } from './diff.js';
import { openBatchRewriteStudio } from './rewrite-studio.js';
import {
  mountRagBindingPanel,
  showRagToast,
  formatQuickSetupSummary,
} from './rag-panel.js?v=20270101';

const names = {
  title: '标题', premise: '简介', style_guide: '文风', outline_md: '总纲', bible: '人物、世界观和伏笔',
  beat_sheet: '章纲', summary: '摘要', content_md: '正文',
};

export function workbench({ state, el, render, setStatus, countWords, speakText, addChapter, openImport }) {
  const positions = new Map(), threads = new Map(), recent = new Map();
  const enrichJobs = new Map(), enrichTimers = new Map();
  let navigation = 0, changedChapter, badge, compose = false, rewriteStudioOpen = false;
  const path = () => '/novels/' + state.activeNovel.project.id;
  const active = () => state.activeNovel.chapters.find(c => c.id === state.activeChapterId);

  const ENRICH_PHASE_LABELS = {
    queued: '排队中',
    chapters: '逐章提取摘要与章纲',
    map: '卷级提要汇总（Map）',
    reduce: '设定与大纲归约（Reduce）',
    review: '草案待审阅',
    applied: '已应用',
    cancelled: '已取消',
    failed: '解析失败',
  };

  function postImportKey(novelId) {
    return 'story-studio:post-import:' + novelId;
  }

  function readPostImportGuide(novelId) {
    if (!novelId) return null;
    try {
      const raw = sessionStorage.getItem(postImportKey(novelId));
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }

  function writePostImportGuide(novelId, patch) {
    if (!novelId) return null;
    const next = { ...(readPostImportGuide(novelId) || {}), ...patch };
    try { sessionStorage.setItem(postImportKey(novelId), JSON.stringify(next)); } catch { /* ignore */ }
    return next;
  }

  function stopEnrichPoll(novelId) {
    const t = enrichTimers.get(novelId);
    if (t) {
      clearTimeout(t);
      enrichTimers.delete(novelId);
    }
  }

  async function refreshEnrichJob(novelId, { silent = true, onUpdate } = {}) {
    if (!novelId) return null;
    const guide = readPostImportGuide(novelId);
    const prev = enrichJobs.get(novelId);
    try {
      const job = await apiGetImportEnrich(guide?.importJobId || novelId, {
        enrichId: prev?.id || guide?.enrichJobId || '',
        novelId,
      });
      if (job?.id) {
        enrichJobs.set(novelId, job);
        if (guide && guide.enrichJobId !== job.id) {
          writePostImportGuide(novelId, { enrichJobId: job.id });
        }
        if (job.status === 'queued' || job.status === 'running') {
          scheduleEnrichPoll(novelId, onUpdate);
        } else {
          stopEnrichPoll(novelId);
        }
        if (onUpdate) onUpdate(job);
        else if (state.activeNovel?.project?.id === novelId) render();
      }
      return job;
    } catch (err) {
      stopEnrichPoll(novelId);
      if (!silent) throw err;
      return null;
    }
  }

  function scheduleEnrichPoll(novelId, onUpdate) {
    stopEnrichPoll(novelId);
    const timer = setTimeout(async () => {
      enrichTimers.delete(novelId);
      await refreshEnrichJob(novelId, { silent: true, onUpdate });
    }, 2000);
    enrichTimers.set(novelId, timer);
  }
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
    refreshEnrichJob(id, { silent: true });
  }
  // Re-read only the open chapter. A dirty editor always wins over a refresh.
  let checking = false;
  async function refreshExternal() {
    const book = state.activeNovel;
    if (checking || !book || document.hidden || !badge?.isConnected || compose || rewriteStudioOpen) return;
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
    const diff = (label, before, after, useRichDiff = false) => {
      if ((before || '') === (after || '')) return;
      if (useRichDiff || String(before || '').includes('\n') || String(after || '').includes('\n')) {
        dialog.append(
          el('strong', { text: label }),
          renderDiffView(before || '', after || '', {
            el,
            mode: 'paragraph',
            layout: 'inline',
            beforeLabel: '原稿',
            afterLabel: '候选',
          }),
        );
        return;
      }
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
        diff((old ? '' : '新增 ') + '第' + ch.chapter_no + '章 · ' + names[key], old?.[key], ch[key], key === 'content_md');
      }
    }
    for (const id of proposal.remove || []) {
      const ch = detail.chapters.find(c => c.id === id);
      dialog.append(el('strong', { text: '撤销新增章节 · ' + ch.title + '（' + countWords(ch.content_md) + '字）' }));
    }
  }

  function buildPresetChips(selectedSet, onToggle) {
    const wrap = el('div', { class: 'rw-presets', role: 'group', 'aria-label': '重写维度预设' });
    const btns = [];
    for (const preset of REWRITE_PRESETS) {
      const chip = el('button', {
        type: 'button',
        class: 'rw-preset-chip' + (selectedSet.has(preset.id) ? ' active' : ''),
        text: preset.label,
        title: preset.desc,
        'aria-pressed': selectedSet.has(preset.id) ? 'true' : 'false',
        onclick: () => {
          if (selectedSet.has(preset.id)) selectedSet.delete(preset.id);
          else selectedSet.add(preset.id);
          const activeNow = selectedSet.has(preset.id);
          chip.classList.toggle('active', activeNow);
          chip.setAttribute('aria-pressed', activeNow ? 'true' : 'false');
          if (onToggle) onToggle();
        },
      });
      btns.push(chip);
      wrap.append(chip);
    }
    return {
      node: wrap,
      setDisabled: disabled => { for (const b of btns) b.disabled = disabled; },
    };
  }

  function openChapterRewriteDialog(ch, chapterIndex) {
    const book = state.activeNovel;
    const project = book.project;
    const origContent = ch.content_md || '';
    const origWords = countWords(origContent);
    const nextChapter = book.chapters[chapterIndex + 1] || null;
    const hasNextAnchor = Boolean(nextChapter && nextChapter.content_md && nextChapter.content_md.trim());
    const MAX_CANDIDATES = 3;

    const dialog = el('dialog', {
      class: 'book-dialog rw-dialog',
      'aria-label': `重写本章 · 第${ch.chapter_no}章 ${ch.title}`,
    });

    const selectedPresets = new Set();
    const candidates = [];
    let versionSeq = 0;
    let activeIdx = -1;
    let phase = 'idle'; // 'idle' | 'generating' | 'review' | 'applying'
    let controller = null;
    let lastError = '';
    const diffPrefs = { mode: 'paragraph', layout: 'inline', onlyChanges: false };

    const presetControl = buildPresetChips(selectedPresets);
    const instructionInput = el('textarea', {
      rows: 2,
      placeholder: '补充重写指令，例如：强化雨夜压迫感、压低说教感、加强人物交锋张力…',
      'aria-label': '重写指令',
    });
    const preserveInput = el('textarea', {
      rows: 2,
      placeholder: '必须保留的剧情点、关键道具、伏笔线索或对白（选填）…',
      'aria-label': '保留约束',
    });

    const anchorCb = el('input', { type: 'checkbox' });
    anchorCb.checked = hasNextAnchor;
    anchorCb.disabled = !hasNextAnchor;
    const anchorLabelText = hasNextAnchor
      ? `衔接下一章开头锚点（第${nextChapter.chapter_no}章 · ${nextChapter.title}）`
      : '衔接下一章开头锚点（无下一章正文）';

    const autoSumCb = el('input', { type: 'checkbox' });
    autoSumCb.checked = false;

    const targetWordsSel = el('select', { 'aria-label': '目标篇幅', class: 'rw-words-select' }, [
      el('option', { value: '0', text: `自动篇幅（原稿 ${origWords} 字）` }),
      ...[1500, 2500, 3500, 5000, 6000].map(n => el('option', { value: String(n), text: `约 ${n} 字` })),
    ]);

    const candBar = el('div', { class: 'rw-cand-bar' });
    const stageArea = el('div', { class: 'rw-stage' });

    const releaseTokens = (excludeToken = null) => {
      for (const item of candidates) {
        if (item.token && item.token !== excludeToken) {
          apiDiscardNovelReview(project.id, item.token).catch(() => {});
          item.token = null;
        }
      }
    };

    const generateBtn = button('✨ 生成重写预览', () => generateCandidate(), true);
    const applyBtn = button('✓ 采纳当前候选', () => applyActiveCandidate(), true);
    const cancelBtn = button('关闭', () => handleCancel());

    function updateControls() {
      const busy = phase === 'generating' || phase === 'applying';
      presetControl.setDisabled(busy);
      instructionInput.disabled = busy;
      preserveInput.disabled = busy;
      anchorCb.disabled = busy || !hasNextAnchor;
      autoSumCb.disabled = busy;
      targetWordsSel.disabled = busy;

      generateBtn.disabled = busy;
      if (candidates.length === 0) {
        generateBtn.textContent = '✨ 生成重写预览';
        generateBtn.title = '';
      } else {
        generateBtn.textContent = '🔄 换一版重新生成';
        generateBtn.title = candidates.length >= MAX_CANDIDATES
          ? `最多保留 ${MAX_CANDIDATES} 版候选，再次生成将自动替换最早一版`
          : `当前已保留 ${candidates.length}/${MAX_CANDIDATES} 版候选`;
      }

      const activeCand = activeIdx >= 0 ? candidates[activeIdx] : null;
      applyBtn.hidden = !activeCand;
      applyBtn.disabled = busy || !activeCand;
      if (activeCand) applyBtn.textContent = `✓ 采纳候选 #${activeCand.version}`;

      cancelBtn.disabled = phase === 'applying';
      cancelBtn.textContent = phase === 'generating'
        ? '停止生成'
        : candidates.length > 0 ? '放弃全部候选' : '关闭';
    }

    function drawCandidateBar() {
      candBar.replaceChildren();
      if (!candidates.length) {
        candBar.hidden = true;
        return;
      }
      candBar.hidden = false;
      const tabsWrap = el('div', { class: 'rw-cand-tabs', role: 'tablist', 'aria-label': '重写候选列表' });
      candidates.forEach((cand, idx) => {
        const isCurrent = idx === activeIdx;
        const presetTag = cand.presets.length
          ? REWRITE_PRESETS.find(p => p.id === cand.presets[0])?.label || cand.presets[0]
          : '自由重写';
        const tabBtn = el('button', {
          type: 'button',
          role: 'tab',
          class: 'rw-cand-tab' + (isCurrent ? ' active' : ''),
          'aria-selected': isCurrent ? 'true' : 'false',
          onclick: () => {
            if (phase === 'generating' || phase === 'applying') return;
            activeIdx = idx;
            lastError = '';
            drawCandidateBar();
            drawStage();
            updateControls();
          },
        }, [
          el('span', { class: 'rw-cand-title', text: `候选 #${cand.version}` }),
          el('span', { class: 'rw-cand-meta', text: `${cand.wordCount}字 · ${presetTag}` }),
        ]);

        const removeBtn = el('button', {
          type: 'button',
          class: 'rw-cand-remove',
          title: `移除候选 #${cand.version}`,
          'aria-label': `移除候选 #${cand.version}`,
          text: '×',
          onclick: ev => {
            ev.stopPropagation();
            if (phase === 'generating' || phase === 'applying') return;
            const [removed] = candidates.splice(idx, 1);
            if (removed?.token) apiDiscardNovelReview(project.id, removed.token).catch(() => {});
            if (!candidates.length) {
              activeIdx = -1;
              phase = 'idle';
            } else if (activeIdx >= candidates.length) {
              activeIdx = candidates.length - 1;
            }
            drawCandidateBar();
            drawStage();
            updateControls();
          },
        });

        tabsWrap.append(el('div', { class: 'rw-cand-item' + (isCurrent ? ' active' : '') }, [tabBtn, removeBtn]));
      });
      candBar.append(
        tabsWrap,
        el('span', { class: 'rw-cand-counter', text: `已保留 ${candidates.length} / ${MAX_CANDIDATES} 版` }),
      );
    }

    function drawStage() {
      stageArea.replaceChildren();
      if (lastError) {
        stageArea.append(el('div', { class: 'rw-error-banner', role: 'alert', text: lastError }));
      }
      const cand = activeIdx >= 0 ? candidates[activeIdx] : null;
      if (!cand) {
        stageArea.append(el('div', {
          class: 'rw-empty-hint',
          text: '选择重写维度预设或填写指令后，点击「生成重写预览」开始流式重写。采纳前原稿不会改动，最多可保留 3 版候选进行段落 Diff 对比。',
        }));
        return;
      }

      const metaParts = [];
      if (cand.presets.length) {
        const namesList = cand.presets.map(id => REWRITE_PRESETS.find(p => p.id === id)?.label || id);
        metaParts.push('维度：' + namesList.join(' / '));
      }
      if (cand.useNextAnchor) metaParts.push('已衔接下章锚点');
      if (cand.ragMeta?.status === 'hit' && cand.ragMeta.hits?.length) {
        metaParts.push(`已参考知识库 ${cand.ragMeta.hits.length} 条（已排除本章旧稿）`);
      }
      if (metaParts.length) {
        stageArea.append(el('div', { class: 'rw-cand-info', text: metaParts.join(' · ') }));
      }
      if (cand.summary && cand.autoSummary) {
        stageArea.append(el('details', { class: 'rw-summary-fold' }, [
          el('summary', { text: '同步生成的新摘要预览' }),
          el('p', { text: cand.summary }),
        ]));
      }

      stageArea.append(renderDiffView(origContent, cand.content, {
        el,
        mode: diffPrefs.mode,
        layout: diffPrefs.layout,
        onlyChanges: diffPrefs.onlyChanges,
        beforeLabel: `当前原稿`,
        afterLabel: `候选 #${cand.version}`,
        onStateChange: next => {
          diffPrefs.mode = next.mode;
          diffPrefs.layout = next.layout;
          diffPrefs.onlyChanges = next.onlyChanges;
        },
      }));
    }

    async function generateCandidate() {
      if (phase === 'generating' || phase === 'applying') return;
      phase = 'generating';
      lastError = '';
      updateControls();

      controller = new AbortController();
      let streamedText = '';
      let ragMeta = null;

      const streamStatus = el('div', {
        class: 'rw-stream-status',
        text: '正在流式重写本章 · 0 字 · 原稿保持不变…',
      });
      const ragPill = el('div', { class: 'rw-cand-info', hidden: '' });
      const streamPre = el('pre', { class: 'rw-stream-preview' });
      let followStream = true;
      streamPre.addEventListener('scroll', () => {
        const dist = streamPre.scrollHeight - streamPre.scrollTop - streamPre.clientHeight;
        followStream = dist <= 24;
      }, { passive: true });
      stageArea.replaceChildren(streamStatus, ragPill, streamPre);

      try {
        await flush();
        if (!dialog.open) return;

        const presets = Array.from(selectedPresets);
        const instruction = instructionInput.value.trim();
        const preserveConstraints = preserveInput.value.trim();
        const useNextAnchor = hasNextAnchor && anchorCb.checked;
        const autoSummary = autoSumCb.checked;
        const targetWords = Number(targetWordsSel.value) || 0;

        const requestBody = {
          chapter: ch.id,
          revision: project.revision,
          presets,
          instruction,
          preserve_constraints: preserveConstraints,
          use_next_anchor: useNextAnchor,
          auto_summary: autoSummary,
          target_words: targetWords,
        };

        let result = null;
        await apiStreamChapterRewrite(project.id, requestBody, {
          signal: controller.signal,
          onRagMeta: meta => {
            ragMeta = meta;
            if (meta?.status === 'hit' && meta.hits?.length) {
              ragPill.hidden = false;
              ragPill.textContent = `已检索知识库参考 ${meta.hits.length} 条（已自动排除本章旧稿）`;
            }
          },
          onDelta: chunk => {
            if (!chunk) return;
            streamedText += chunk;
            streamPre.append(chunk);
            streamStatus.textContent = `正在流式重写本章 · 实时 ${countWords(streamedText)} 字 · 原稿保持不变…`;
            if (followStream) streamPre.scrollTop = streamPre.scrollHeight;
          },
          onDone: data => { result = data; },
          onError: data => { throw Error(data?.message || data?.error || '重写生成失败'); },
        });

        if (!dialog.open) {
          if (result?.token) apiDiscardNovelReview(project.id, result.token).catch(() => {});
          return;
        }
        if (!result) throw Error('连接中断，未写入原稿');
        if (!result.token) {
          lastError = '生成结果与当前原稿无变化。';
          phase = candidates.length ? 'review' : 'idle';
          drawCandidateBar();
          drawStage();
          updateControls();
          return;
        }

        const rewrittenChapter = (result.proposal?.chapters || []).find(c => c.id === ch.id)
          || result.proposal?.chapters?.[0];
        const rewrittenContent = rewrittenChapter?.content_md ?? streamedText;

        if (candidates.length >= MAX_CANDIDATES) {
          const evicted = candidates.shift();
          if (evicted?.token) apiDiscardNovelReview(project.id, evicted.token).catch(() => {});
        }
        const cand = {
          version: ++versionSeq,
          token: result.token,
          proposal: result.proposal,
          content: rewrittenContent,
          summary: rewrittenChapter?.summary || '',
          autoSummary,
          presets,
          instruction,
          preserveConstraints,
          useNextAnchor,
          ragMeta,
          wordCount: countWords(rewrittenContent),
        };
        candidates.push(cand);
        activeIdx = candidates.length - 1;
        phase = 'review';
        drawCandidateBar();
        drawStage();
        updateControls();
      } catch (error) {
        if (!dialog.open) return;
        lastError = error?.name === 'AbortError'
          ? '已停止本次生成，原稿未改动。'
          : (error?.message || '重写生成失败');
        phase = candidates.length ? 'review' : 'idle';
        drawCandidateBar();
        drawStage();
        updateControls();
      } finally {
        controller = null;
      }
    }

    async function applyActiveCandidate() {
      const cand = activeIdx >= 0 ? candidates[activeIdx] : null;
      if (!cand || !cand.token || phase === 'generating' || phase === 'applying') return;
      phase = 'applying';
      lastError = '';
      updateControls();
      try {
        await apiApplyNovelReview(project.id, cand.token);
        const appliedVersion = cand.version;
        const appliedToken = cand.token;
        cand.token = null;
        releaseTokens(appliedToken);
        candidates.length = 0;
        activeIdx = -1;
        await load(project.id, ch.id);
        phase = 'idle';
        dialog.close();
        dialog.remove();
        status(`已采纳候选 #${appliedVersion} 整章重写 · 可在更多操作中撤销上次保存`);
      } catch (error) {
        lastError = `${error.message}。若候选已过期或章节被其他窗口修改，请重新载入或重新生成。`;
        phase = candidates.length ? 'review' : 'idle';
        drawStage();
        updateControls();
      }
    }

    function closeDialog() {
      if (phase === 'applying') return;
      controller?.abort();
      controller = null;
      releaseTokens();
      candidates.length = 0;
      activeIdx = -1;
      dialog.close();
      dialog.remove();
    }

    function handleCancel() {
      if (phase === 'generating') {
        controller?.abort();
        return;
      }
      closeDialog();
    }

    dialog.oncancel = e => {
      e.preventDefault();
      handleCancel();
    };

    const headerRow = el('div', { class: 'rw-header' }, [
      el('div', { class: 'rw-title-wrap' }, [
        el('h3', { text: `🔄 重写本章 · 第${ch.chapter_no}章 ${ch.title}` }),
        el('span', { class: 'rw-orig-pill', text: `原稿 ${origWords} 字` }),
      ]),
    ]);

    const formSection = el('div', { class: 'rw-config' }, [
      el('div', { class: 'rw-field-block' }, [
        el('span', { class: 'rw-label', text: '重写维度预设（可多选）' }),
        presetControl.node,
      ]),
      el('div', { class: 'rw-inputs-grid' }, [
        field('重写指令', instructionInput),
        field('必须保留的剧情点 / 保留约束', preserveInput),
      ]),
      el('div', { class: 'rw-options-row' }, [
        el('label', { class: 'check-item rw-check' }, [anchorCb, anchorLabelText]),
        el('label', { class: 'check-item rw-check' }, [autoSumCb, '重写后同步更新本章摘要']),
        targetWordsSel,
      ]),
    ]);

    const footerRow = el('div', { class: 'btn-group rw-footer' }, [
      generateBtn,
      applyBtn,
      cancelBtn,
    ]);

    dialog.append(headerRow, formSection, candBar, stageArea, footerRow);
    document.body.append(dialog);
    dialog.showModal();
    drawCandidateBar();
    drawStage();
    updateControls();
  }

  function run(kind, label, range, target, binding) {
    const immediate = !!binding || ['undo', 'summary', 'restore'].includes(kind);
    const book = state.activeNovel, chapter = active(), base = path();
    let thread;
    const chat = kind === 'chat';
    const isSelectionRewrite = kind === 'rewrite';
    const dialog = el('dialog', { class: 'book-dialog', 'aria-label': label });
    const content = el('div', { class: 'book-results' });
    const input = el('textarea', { rows: 3, placeholder: chat ? '例如：林舟的身世在哪些章节出现？' : '补充要求，例如保留对白、调整节奏…' });
    const selRewritePresets = new Set();
    const selPresetControl = isSelectionRewrite ? buildPresetChips(selRewritePresets) : null;
    const selPreserveInput = isSelectionRewrite
      ? el('input', { placeholder: '可选：必须保留的对白或细节约束', 'aria-label': '保留约束' })
      : null;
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
      if (selPresetControl) selPresetControl.setDisabled(busy);
      if (selPreserveInput) selPreserveInput.disabled = busy;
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
          ...(isSelectionRewrite ? {
            presets: Array.from(selRewritePresets),
            preserve_constraints: selPreserveInput?.value.trim() || '',
          } : {}),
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
    if (selPresetControl) dialog.append(selPresetControl.node);
    if (selPreserveInput) dialog.append(selPreserveInput);
    if (!immediate) dialog.append(input);
    dialog.append(content, group(chat && ask, !immediate && send, apply, cancel));
    document.body.append(dialog);
    dialog.showModal();
    draw();
    stage('idle');
    if (immediate) request(kind);
  }

  async function launchBatchRewrite(initialChapterIds = []) {
    await flush();
    const book = state.activeNovel;
    if (!book?.project) return;
    openBatchRewriteStudio({
      novel: book,
      getNovel: () => state.activeNovel,
      el,
      countWords,
      flush,
      setStatus: status,
      initialChapterIds,
      activeChapterId: active()?.id || '',
      onOpenChange: isOpen => { rewriteStudioOpen = isOpen; },
      onApplied: async ({ project: savedProj, chapters: appliedChapters, appliedChapterIds, affectedRPSessions }) => {
        const prevBook = state.activeNovel;
        const appliedIdSet = new Set(appliedChapterIds || []);
        const hadInMemory = (appliedChapters || []).some(c => c.in_memory)
          || (prevBook?.chapters || []).some(c => appliedIdSet.has(c.id) && c.in_memory);
        const novelId = savedProj?.id || prevBook?.project?.id;
        if (novelId) {
          await load(novelId, active()?.id, true);
        }
        const freshBook = state.activeNovel;
        const nowInMemory = hadInMemory
          || (freshBook?.chapters || []).some(c => appliedIdSet.has(c.id) && c.in_memory);
        if (nowInMemory && freshBook?.project?.rag_bindings?.some(b => b.role === 'story_memory')) {
          memory.schedule(freshBook.project.id);
        }
        const appliedCount = (appliedChapters || []).length;
        const rpMsg = affectedRPSessions?.length ? ` · 提示：影响 ${affectedRPSessions.length} 个衍生 RP 会话` : '';
        status(appliedCount > 0
          ? `批量重写已采纳 ${appliedCount} 章 · 可在更多操作中撤销上次保存${rpMsg}`
          : `已处理批量重写冲突${rpMsg}`);
      },
    });
  }

  function openImportEnrichDialog() {
    const book = state.activeNovel;
    if (!book?.project) return;
    const project = book.project;
    const chapters = book.chapters || [];
    const guide = readPostImportGuide(project.id);
    const importJobId = guide?.importJobId || project.id;

    const dialog = el('dialog', {
      class: 'book-dialog enrich-dialog',
      'aria-label': 'AI 逆向解析与设定审阅',
    });

    const ui = {
      job: enrichJobs.get(project.id) || null,
      showConfig: !enrichJobs.get(project.id),
      rangePreset: 'first:10',
      customRange: '',
      skipExisting: true,
      genOutline: true,
      genBible: true,
      busy: false,
      error: '',
      // Review form state (bound once proposal arrives)
      proposalBoundId: '',
      mergeMode: 'replace',
      applyChapters: true,
      applyOutline: true,
      applyBible: true,
      applyPremise: false,
      applyStyleGuide: false,
      outlineDraft: '',
      bibleDraft: '',
      premiseDraft: '',
      styleDraft: '',
    };

    function bindProposalDefaults(job) {
      const p = job?.proposal;
      if (!p) return;
      const sig = `${job.id}:${job.updated_at || ''}:${p.chapter_updates?.length || 0}`;
      if (ui.proposalBoundId === sig) return;
      ui.proposalBoundId = sig;
      ui.applyChapters = (p.chapter_updates || []).length > 0;
      ui.applyOutline = Boolean(p.outline_md);
      ui.applyBible = Boolean(p.bible);
      ui.applyPremise = Boolean(p.premise) && !String(p.existing_premise || '').trim();
      ui.applyStyleGuide = Boolean(p.style_guide) && !String(p.existing_style_guide || '').trim();
      ui.outlineDraft = p.outline_md || '';
      ui.bibleDraft = p.bible || '';
      ui.premiseDraft = p.premise || '';
      ui.styleDraft = p.style_guide || '';
    }

    if (ui.job) bindProposalDefaults(ui.job);

    let localPoll = null;
    function stopLocalPoll() {
      if (localPoll) { clearTimeout(localPoll); localPoll = null; }
    }
    function scheduleLocalPoll() {
      stopLocalPoll();
      localPoll = setTimeout(async () => {
        localPoll = null;
        if (!dialog.open) return;
        const fresh = await refreshEnrichJob(project.id, { silent: true, onUpdate: () => {} });
        if (fresh) {
          ui.job = fresh;
          bindProposalDefaults(fresh);
          draw();
          if (fresh.status === 'queued' || fresh.status === 'running') scheduleLocalPoll();
        }
      }, 2000);
    }

    function closeDialog() {
      stopLocalPoll();
      dialog.close();
      dialog.remove();
      if (state.activeNovel?.project?.id === project.id) render();
    }

    dialog.oncancel = e => { e.preventDefault(); if (!ui.busy) closeDialog(); };

    async function startEnrich() {
      if (ui.busy) return;
      const chapterRange = ui.rangePreset === 'custom' ? ui.customRange.trim() : ui.rangePreset;
      if (ui.rangePreset === 'custom' && !chapterRange) {
        ui.error = '请填写自定义章节范围，例如 1-20 或 1,3,5-10。';
        draw();
        return;
      }
      ui.busy = true;
      ui.error = '';
      draw();
      try {
        await flush();
        const job = await apiStartImportEnrich(importJobId, {
          novel_id: project.id,
          chapter_range: chapterRange,
          skip_existing_summary: ui.skipExisting,
          generate_outline: ui.genOutline,
          generate_bible: ui.genBible,
        });
        ui.job = job;
        ui.showConfig = false;
        ui.proposalBoundId = '';
        enrichJobs.set(project.id, job);
        writePostImportGuide(project.id, { enrichJobId: job.id, dismissed: false });
        status('已启动 AI 逆向解析后台任务');
        scheduleEnrichPoll(project.id);
        scheduleLocalPoll();
      } catch (err) {
        ui.error = err.message || '启动 AI 逆向解析失败';
      } finally {
        ui.busy = false;
        draw();
      }
    }

    async function cancelEnrich() {
      if (ui.busy || !ui.job?.id) return;
      ui.busy = true;
      ui.error = '';
      draw();
      try {
        const job = await apiCancelImportEnrich(importJobId, ui.job.id);
        ui.job = job;
        enrichJobs.set(project.id, job);
        stopLocalPoll();
        stopEnrichPoll(project.id);
        status('已取消 AI 逆向解析');
      } catch (err) {
        ui.error = err.message || '取消失败';
      } finally {
        ui.busy = false;
        draw();
      }
    }

    async function retryEnrich() {
      if (ui.busy || !ui.job?.id) return;
      ui.busy = true;
      ui.error = '';
      draw();
      try {
        const job = await apiRetryImportEnrich(importJobId, ui.job.id);
        ui.job = job;
        ui.proposalBoundId = '';
        enrichJobs.set(project.id, job);
        status('正在重试失败章节的逆向解析…');
        scheduleEnrichPoll(project.id);
        scheduleLocalPoll();
      } catch (err) {
        ui.error = err.message || '重试失败';
      } finally {
        ui.busy = false;
        draw();
      }
    }

    async function applyEnrich() {
      if (ui.busy || !ui.job?.id || !ui.job.proposal) return;
      ui.busy = true;
      ui.error = '';
      draw();
      try {
        await flush();
        const curRev = state.activeNovel?.project?.revision || project.revision;
        const payload = {
          enrich_id: ui.job.id,
          expected_revision: curRev,
          apply_chapters: ui.applyChapters,
          apply_outline: ui.applyOutline,
          apply_bible: ui.applyBible,
          apply_premise: ui.applyPremise,
          apply_style_guide: ui.applyStyleGuide,
          merge_mode: ui.mergeMode,
        };
        if (ui.applyOutline) payload.outline_md = ui.outlineDraft;
        if (ui.applyBible) payload.bible = ui.bibleDraft;
        if (ui.applyPremise) payload.premise = ui.premiseDraft;
        if (ui.applyStyleGuide) payload.style_guide = ui.styleDraft;

        const res = await apiApplyImportEnrich(importJobId, payload);
        if (res?.enrich_job) {
          ui.job = res.enrich_job;
          enrichJobs.set(project.id, res.enrich_job);
        }
        await load(project.id, active()?.id, true);
        closeDialog();
        status(`已应用 AI 逆向解析设定（更新 ${res?.updated_chapters?.length || 0} 章摘要）· 可在更多操作中撤销上次保存`);
      } catch (err) {
        ui.error = (err.message || '应用逆向解析结果失败') + '（若期间有编辑，请关闭后重新载入再试）';
        ui.busy = false;
        draw();
      }
    }

    function drawConfigSection() {
      const rangeSel = el('select', { 'aria-label': '逆向解析范围' }, [
        el('option', { value: 'first:10', text: `前 10 章（推荐 · 共 ${chapters.length} 章）` }),
        el('option', { value: 'first:20', text: '前 20 章' }),
        el('option', { value: 'all', text: `全部章节（共 ${chapters.length} 章）` }),
        el('option', { value: 'custom', text: '自定义章号范围（如 1-15, 20-25）' }),
      ]);
      rangeSel.value = ui.rangePreset;
      rangeSel.disabled = ui.busy;
      rangeSel.onchange = () => { ui.rangePreset = rangeSel.value; draw(); };

      const customIn = ui.rangePreset === 'custom'
        ? el('input', {
            placeholder: '例如：1-20 或 1,3,5-10',
            value: ui.customRange,
            oninput: e => { ui.customRange = e.target.value; },
          })
        : null;

      const mkCheck = (checked, labelText, onChange) => {
        const cb = el('input', { type: 'checkbox' });
        cb.checked = checked;
        cb.disabled = ui.busy;
        cb.onchange = () => onChange(cb.checked);
        return el('label', { class: 'check-item' }, [cb, labelText]);
      };

      const startBtn = button(ui.busy ? '启动中…' : '🧠 启动 AI 逆向解析', startEnrich, true);
      startBtn.disabled = ui.busy || chapters.length === 0;

      return el('div', { class: 'enrich-config-box' }, [
        el('p', {
          class: 'muted',
          text: '后台逐章提取摘要与章纲，并通过分层 Map-Reduce 反推总纲与设定集（Bible）。所有产出均以审阅草案呈现，绝不静默覆盖已有设定。',
        }),
        field('解析章节范围', rangeSel),
        customIn ? field('自定义章号区间', customIn) : null,
        el('div', { class: 'enrich-checks' }, [
          mkCheck(ui.genOutline, '反推作品总纲（outline_md）', v => { ui.genOutline = v; }),
          mkCheck(ui.genBible, '反推人物/世界观与伏笔（bible）', v => { ui.genBible = v; }),
          mkCheck(ui.skipExisting, '跳过已有摘要与章纲的章节', v => { ui.skipExisting = v; }),
        ]),
        group(
          startBtn,
          ui.job ? button('返回任务状态', () => { ui.showConfig = false; draw(); }) : null,
          button('关闭', closeDialog),
        ),
      ].filter(Boolean));
    }

    function drawProposalReview(job) {
      const p = job.proposal;
      if (!p) return null;
      bindProposalDefaults(job);

      const mergeSel = el('select', { 'aria-label': '合并策略', style: 'width:auto' }, [
        el('option', { value: 'replace', text: '替换现有字段（推荐）' }),
        el('option', { value: 'append', text: '追加至现有内容之后' }),
      ]);
      mergeSel.value = ui.mergeMode;
      mergeSel.disabled = ui.busy;
      mergeSel.onchange = () => { ui.mergeMode = mergeSel.value; };

      const mkToggle = (checked, labelText, onChange) => {
        const cb = el('input', { type: 'checkbox' });
        cb.checked = checked;
        cb.disabled = ui.busy;
        cb.onchange = () => { onChange(cb.checked); draw(); };
        return el('label', { class: 'check-item' }, [cb, labelText]);
      };

      const fieldBlock = (title, checked, onCheck, draftVal, onInput, existingVal, rows = 6) => {
        if (!draftVal && !existingVal) return null;
        const ta = el('textarea', { rows, 'aria-label': title });
        ta.value = draftVal;
        ta.disabled = ui.busy || !checked;
        ta.oninput = () => onInput(ta.value);
        const nodes = [
          mkToggle(checked, title, onCheck),
          ta,
        ];
        if (String(existingVal || '').trim() && String(draftVal || '').trim()) {
          nodes.push(el('details', { class: 'enrich-diff-fold' }, [
            el('summary', { text: '对比现有内容与反推草案' }),
            renderDiffView(existingVal, draftVal, {
              el, mode: 'paragraph', layout: 'inline', beforeLabel: '现有', afterLabel: '反推草案',
            }),
          ]));
        }
        return el('div', { class: 'enrich-review-field' }, nodes);
      };

      const chUpdates = p.chapter_updates || [];
      const chSection = chUpdates.length
        ? el('div', { class: 'enrich-review-field' }, [
            mkToggle(ui.applyChapters, `更新 ${chUpdates.length} 章的摘要（summary）与章纲（beat_sheet）`, v => { ui.applyChapters = v; }),
            el('details', { class: 'enrich-diff-fold' }, [
              el('summary', { text: `预览提取的章节摘要（${chUpdates.length} 章）` }),
              el('div', { class: 'enrich-ch-preview-list' }, chUpdates.map(u =>
                el('div', { class: 'enrich-ch-preview-item' }, [
                  el('strong', { text: `第${u.chapter_no}章 · ${u.title}` }),
                  u.summary ? el('div', { class: 'enrich-ch-sum', text: '摘要：' + u.summary }) : null,
                  u.beat_sheet ? el('div', { class: 'enrich-ch-beat', text: '章纲：' + u.beat_sheet }) : null,
                ].filter(Boolean)),
              )),
            ]),
          ])
        : null;

      const applyBtn = button(ui.busy ? '正在应用…' : '✓ 确认应用所选设定', applyEnrich, true);
      const anySelected = ui.applyChapters || ui.applyOutline || ui.applyBible || ui.applyPremise || ui.applyStyleGuide;
      applyBtn.disabled = ui.busy || !anySelected;

      return el('div', { class: 'enrich-review-section' }, [
        el('div', { class: 'enrich-review-head' }, [
          el('strong', { text: '审阅反推设定草案（可直接微调后再应用）' }),
          el('div', { class: 'enrich-merge-row' }, [el('span', { class: 'muted', text: '写入方式：' }), mergeSel]),
        ]),
        chSection,
        fieldBlock('应用反推总纲（outline_md）', ui.applyOutline, v => { ui.applyOutline = v; }, ui.outlineDraft, v => { ui.outlineDraft = v; }, p.existing_outline_md, 7),
        fieldBlock('应用反推设定与伏笔（bible）', ui.applyBible, v => { ui.applyBible = v; }, ui.bibleDraft, v => { ui.bibleDraft = v; }, p.existing_bible, 7),
        fieldBlock('应用反推简介（premise）', ui.applyPremise, v => { ui.applyPremise = v; }, ui.premiseDraft, v => { ui.premiseDraft = v; }, p.existing_premise, 3),
        fieldBlock('应用反推文风指南（style_guide）', ui.applyStyleGuide, v => { ui.applyStyleGuide = v; }, ui.styleDraft, v => { ui.styleDraft = v; }, p.existing_style_guide, 3),
        group(applyBtn, button('稍后审阅', closeDialog)),
      ].filter(Boolean));
    }

    function drawJobSection(job) {
      const total = Math.max(1, job.total_chapters || (job.items || []).length || 1);
      const done = job.completed_chapters || 0;
      const failed = job.failed_chapters || 0;
      const pct = Math.min(100, Math.round((done / total) * 100));
      const isRunning = job.status === 'queued' || job.status === 'running';
      const canRetry = job.status === 'partial_enriched' || job.status === 'failed' || failed > 0;
      const phaseText = ENRICH_PHASE_LABELS[job.phase] || job.phase || job.status;

      const statusBar = el('div', { class: 'enrich-progress' }, [
        el('div', { class: 'enrich-progress-meta' }, [
          el('span', { class: `import-badge ${job.status === 'ready_for_review' || job.status === 'applied' ? 'ok' : (failed > 0 || job.status === 'failed' ? 'danger' : 'warn')}`, text: phaseText }),
          el('span', { text: `进度：${done} / ${job.total_chapters || 0} 章${failed ? `（失败 ${failed} 章）` : ''}` }),
        ]),
        el('div', { class: 'import-progress-track' }, [
          el('div', { class: 'import-progress-fill', style: `width:${isRunning ? Math.max(10, pct) : pct}%` }),
        ]),
        job.error ? el('div', { class: 'error-banner', text: job.error }) : null,
      ].filter(Boolean));

      const itemsList = (job.items || []).length
        ? el('details', { class: 'enrich-diff-fold', open: isRunning ? '' : undefined }, [
            el('summary', { text: `章节解析明细（${job.items.length} 章）` }),
            el('div', { class: 'enrich-ch-list' }, job.items.map(it => {
              const tagMap = { pending: '排队', running: '解析中…', done: '已完成', skipped: '已跳过', failed: '失败' };
              return el('div', { class: `enrich-ch-row is-${it.status}` }, [
                el('span', { text: `第${it.chapter_no}章 · ${it.title}` }),
                el('span', { class: 'enrich-ch-status', text: it.error ? `失败：${it.error}` : (tagMap[it.status] || it.status) }),
              ]);
            })),
          ])
        : null;

      const actionButtons = [];
      if (isRunning) {
        const cancelBtn = button('停止解析', cancelEnrich);
        cancelBtn.disabled = ui.busy;
        actionButtons.push(cancelBtn);
      } else {
        if (canRetry) {
          const retryBtn = button('重试失败章节', retryEnrich, !job.proposal);
          retryBtn.disabled = ui.busy;
          actionButtons.push(retryBtn);
        }
        actionButtons.push(button('发起新一轮解析', () => { ui.showConfig = true; draw(); }));
      }
      if (!job.proposal || job.status === 'applied') {
        actionButtons.push(button('关闭', closeDialog));
      }

      const nodes = [statusBar, itemsList];
      if (job.proposal && job.status !== 'applied') {
        nodes.push(drawProposalReview(job));
      }
      if (actionButtons.length) {
        nodes.push(group(...actionButtons));
      }
      return el('div', { class: 'enrich-job-body' }, nodes.filter(Boolean));
    }

    function draw() {
      const header = el('div', { class: 'import-wizard-header' }, [
        el('h3', { text: `🧠 AI 逆向解析 · ${project.title}` }),
        el('button', {
          type: 'button',
          class: 'btn btn-sm',
          text: '✕',
          'aria-label': '关闭',
          onclick: () => { if (!ui.busy) closeDialog(); },
        }),
      ]);
      const errNode = ui.error ? el('div', { class: 'error-banner', role: 'alert', text: ui.error }) : null;
      const content = ui.showConfig || !ui.job ? drawConfigSection() : drawJobSection(ui.job);
      dialog.replaceChildren(...[header, errNode, content].filter(Boolean));
    }

    document.body.append(dialog);
    dialog.showModal();
    draw();

    if (ui.job && (ui.job.status === 'queued' || ui.job.status === 'running')) {
      scheduleLocalPoll();
    } else if (!ui.job) {
      refreshEnrichJob(project.id, { silent: true, onUpdate: () => {} }).then(found => {
        if (found && dialog.open) {
          ui.job = found;
          ui.showConfig = false;
          bindProposalDefaults(found);
          draw();
          if (found.status === 'queued' || found.status === 'running') scheduleLocalPoll();
        }
      });
    }
  }

  function openMemoryIncludeDialog() {
    const book = state.activeNovel;
    if (!book?.project) return;
    const project = book.project;
    const chapters = book.chapters || [];
    const getMemoryBinding = () => (project.rag_bindings || []).find(b => b.role === 'story_memory');
    const hasMemoryKB = () => Boolean(getMemoryBinding());

    const dialog = el('dialog', {
      class: 'book-dialog mem-guide-dialog',
      'aria-label': '按需勾选章节纳入 memory/ 与 RAG 对账',
    });

    const selectedChapterIds = new Set(chapters.filter(c => c.in_memory).map(c => c.id));
    const docFlags = {
      'outline.md': Boolean(project.memory_documents?.['outline.md']),
      'world.md': Boolean(project.memory_documents?.['world.md']),
    };
    let autoSyncMemory = Boolean(project.auto_sync_memory);
    let search = '';
    let busy = false;
    let quickSetupBusy = false;
    let syncSettingBusy = false;
    let confirmSelectAll = false;
    let errorMsg = '';

    function closeDialog() {
      if (busy || quickSetupBusy) return;
      dialog.close();
      dialog.remove();
    }

    dialog.oncancel = e => { e.preventDefault(); closeDialog(); };

    async function handleQuickSetupMemoryKB() {
      if (busy || quickSetupBusy) return;
      quickSetupBusy = true;
      errorMsg = '';
      draw();
      try {
        await flush();
        const res = await apiQuickSetupMemoryKB(project.id, { auto_sync_memory: autoSyncMemory });
        if (res?.project) {
          Object.assign(project, res.project);
        } else if (res?.kb_id) {
          const nextBindings = (project.rag_bindings || []).filter(b => b.role !== 'story_memory' && b.kb_id !== res.kb_id);
          nextBindings.push({ kb_id: res.kb_id, kb_name: res.kb_name || res.kb_id, role: 'story_memory' });
          project.rag_bindings = nextBindings;
        }
        autoSyncMemory = Boolean(project.auto_sync_memory);
        const msg = formatQuickSetupSummary(res);
        showRagToast(msg, res?.reconcile_status === 'error' ? 'warn' : 'ok');
        status(msg);
        render();
      } catch (err) {
        errorMsg = err?.message || '一键创建作品记忆知识库失败';
        showRagToast(errorMsg, 'err');
      } finally {
        quickSetupBusy = false;
        draw();
      }
    }

    async function handleToggleAutoSync(nextVal) {
      if (syncSettingBusy) return;
      const prevVal = autoSyncMemory;
      autoSyncMemory = nextVal;
      syncSettingBusy = true;
      errorMsg = '';
      draw();
      try {
        await flush();
        const res = await apiUpdateMemorySettings(project.id, { auto_sync_memory: nextVal });
        if (res?.project) Object.assign(project, res.project);
        project.auto_sync_memory = Boolean(res?.auto_sync_memory ?? nextVal);
        autoSyncMemory = Boolean(project.auto_sync_memory);
        const msg = autoSyncMemory
          ? '已开启：章节增/改/删将自动同步到作品记忆知识库'
          : '已关闭：章节增/改/删自动同步';
        showRagToast(msg, 'ok');
        status(msg);
      } catch (err) {
        autoSyncMemory = prevVal;
        errorMsg = err?.message || '保存自动同步开关失败';
        showRagToast(errorMsg, 'err');
      } finally {
        syncSettingBusy = false;
        draw();
      }
    }

    function getFilteredChapters() {
      const q = search.trim().toLowerCase();
      return chapters.filter(c => !q || `${c.chapter_no} ${c.title || ''} ${c.volume || ''}`.toLowerCase().includes(q));
    }

    function selectAllNonEmpty(targetChapters) {
      for (const ch of targetChapters) {
        if (!String(ch.content_md || '').trim()) continue;
        selectedChapterIds.add(ch.id);
      }
      confirmSelectAll = false;
      draw();
    }

    function requestSelectAllChapters() {
      if (chapters.length > 100) {
        confirmSelectAll = true;
        draw();
        return;
      }
      selectAllNonEmpty(chapters);
    }

    async function saveMemoryScope({ reconcileNow = false } = {}) {
      if (busy) return;
      busy = true;
      errorMsg = '';
      draw();
      try {
        await flush();
        const curBook = state.activeNovel;
        const curProject = curBook.project;
        const curChapters = curBook.chapters || [];
        const changedChapters = [];
        for (const ch of curChapters) {
          const want = selectedChapterIds.has(ch.id);
          if (Boolean(ch.in_memory) !== want) {
            if (want && !String(ch.content_md || '').trim()) continue;
            changedChapters.push({ ...ch, in_memory: want });
          }
        }
        const nextDocs = {
          ...(curProject.memory_documents || {}),
          'outline.md': docFlags['outline.md'],
          'world.md': docFlags['world.md'],
        };
        const docsChanged =
          Boolean(curProject.memory_documents?.['outline.md']) !== docFlags['outline.md'] ||
          Boolean(curProject.memory_documents?.['world.md']) !== docFlags['world.md'];

        if (changedChapters.length || docsChanged) {
          const nextProj = { ...curProject, memory_documents: nextDocs };
          const data = await apiJSON('/novels/' + curProject.id + '/draft', {
            method: 'PUT',
            body: JSON.stringify({ project: nextProj, chapters: changedChapters }),
          });
          curProject.revision = data.project.revision;
          curProject.documents_hash = data.project.documents_hash;
          curProject.memory_documents = data.project.memory_documents || nextDocs;
          for (const saved of data.chapters || []) {
            const target = curChapters.find(c => c.id === saved.id);
            if (target) Object.assign(target, saved);
          }
        }

        const inMemCount = curChapters.filter(c => c.in_memory).length;
        if (reconcileNow) {
          if (!curProject.rag_bindings?.some(b => b.role === 'story_memory')) {
            busy = false;
            closeDialog();
            render();
            status(`已保存 memory/ 范围（${inMemCount} 章）· 请先在下方知识库面板绑定「作品记忆」知识库后再触发对账`);
            return;
          }
          await memory.update(curProject.id, true);
          busy = false;
          closeDialog();
          render();
          status(`已纳入 ${inMemCount} 章至 memory/ 并完成 ReferenceRAG 对账`);
          return;
        }

        busy = false;
        closeDialog();
        render();
        status(`已更新 memory/ 范围（当前共 ${inMemCount} 章纳入记忆）`);
      } catch (err) {
        busy = false;
        errorMsg = err.message || '更新 memory/ 失败';
        draw();
      }
    }

    function selectFirstN(n) {
      let picked = 0;
      for (const ch of chapters) {
        if (picked >= n) break;
        if (!String(ch.content_md || '').trim()) continue;
        selectedChapterIds.add(ch.id);
        picked++;
      }
      draw();
    }

    function draw() {
      const header = el('div', { class: 'import-wizard-header' }, [
        el('h3', { text: '📚 按需纳入 memory/ 与 ReferenceRAG 对账' }),
        el('button', {
          type: 'button',
          class: 'btn btn-sm',
          text: '✕',
          'aria-label': '关闭',
          onclick: closeDialog,
        }),
      ]);

      const notice = el('div', {
        class: 'import-rag-privacy-note',
        text: '默认全部导入章节仅存于私有原稿区（private/），不会自动暴露给 ReferenceRAG，以避免打爆知识库限流或泄露私稿。请按需勾选关键章节与设定文档纳入 memory/。',
      });

      const memBinding = getMemoryBinding();
      const quickSetupBtn = button(
        quickSetupBusy ? '⚡ 正在创建并关联…' : '⚡ 一键创建并关联作品记忆知识库',
        handleQuickSetupMemoryKB,
        !memBinding,
      );
      quickSetupBtn.disabled = busy || quickSetupBusy;
      quickSetupBtn.dataset.quickSetupMemoryKb = '1';

      const kbBar = el('div', { class: 'mem-guide-kb-bar' }, [
        el('div', { class: 'mem-guide-kb-info' }, [
          el('span', {
            class: `import-badge ${memBinding ? 'ok' : ''}`,
            text: memBinding ? `已关联作品记忆库：${memBinding.kb_name || memBinding.kb_id}` : '尚未关联作品记忆知识库',
          }),
        ]),
        quickSetupBtn,
      ]);

      const autoSyncCb = el('input', { type: 'checkbox', 'data-auto-sync-memory': '1' });
      autoSyncCb.checked = autoSyncMemory;
      autoSyncCb.disabled = busy || quickSetupBusy || syncSettingBusy;
      autoSyncCb.onchange = () => handleToggleAutoSync(autoSyncCb.checked);
      const autoSyncRow = el('label', { class: 'mem-guide-autosync' }, [
        autoSyncCb,
        el('span', {
          class: 'mem-guide-autosync-text',
          text: '章节增/改/删自动同步到作品记忆知识库',
        }),
        el('span', {
          class: 'muted mem-guide-autosync-note',
          text: syncSettingBusy ? '保存中…' : (autoSyncMemory ? '已开启 · 实时持久化' : '已关闭 · 仅手动对账'),
        }),
      ]);

      const docChecks = el('div', { class: 'mem-guide-docs' }, [
        ['outline.md', '作品总纲（outline.md）'],
        ['world.md', '世界观与伏笔（world.md）'],
      ].map(([key, labelText]) => {
        const cb = el('input', { type: 'checkbox' });
        cb.checked = docFlags[key];
        cb.disabled = busy;
        cb.onchange = () => { docFlags[key] = cb.checked; };
        return el('label', { class: 'check-item' }, [cb, labelText]);
      }));

      const searchIn = el('input', {
        type: 'search',
        placeholder: '筛选章号或标题…',
        value: search,
        oninput: e => { search = e.target.value; drawList(); },
      });

      const selectAllBtn = button('全选全部章节', requestSelectAllChapters);
      selectAllBtn.disabled = busy || !chapters.length;
      const selectFilteredBtn = button('全选当前筛选', () => selectAllNonEmpty(getFilteredChapters()));
      selectFilteredBtn.disabled = busy || !chapters.length;
      const clearBtn = button('清空', () => {
        selectedChapterIds.clear();
        confirmSelectAll = false;
        draw();
      });
      clearBtn.disabled = busy;

      const quickBar = el('div', { class: 'mem-guide-toolbar' }, [
        el('span', { class: 'import-badge', text: `已勾选 ${selectedChapterIds.size} / ${chapters.length} 章` }),
        group(
          selectAllBtn,
          selectFilteredBtn,
          button('前 5 章', () => selectFirstN(5)),
          button('前 10 章', () => selectFirstN(10)),
          clearBtn,
        ),
      ]);

      const nonEmptyTotal = chapters.filter(c => Boolean(String(c.content_md || '').trim())).length;
      const confirmBanner = confirmSelectAll ? el('div', { class: 'mem-guide-confirm', role: 'alertdialog' }, [
        el('div', {
          class: 'mem-guide-confirm-text',
          text: `当前作品共 ${chapters.length} 章（有效正文 ${nonEmptyTotal} 章），全选后首次全量向量化可能需要几分钟，确认全选全部章节吗？`,
        }),
        group(
          button('确认全选全部章节', () => selectAllNonEmpty(chapters), true),
          button('取消', () => { confirmSelectAll = false; draw(); }),
        ),
      ]) : null;

      const listBox = el('div', { class: 'mem-guide-list' });
      const drawList = () => {
        const filtered = getFilteredChapters();
        listBox.replaceChildren();
        if (!filtered.length) {
          listBox.append(el('div', { class: 'import-empty-box', text: '没有匹配的章节。' }));
          return;
        }
        for (const c of filtered) {
          const hasBody = Boolean(String(c.content_md || '').trim());
          const cb = el('input', { type: 'checkbox', 'aria-label': `纳入第${c.chapter_no}章` });
          cb.checked = hasBody && selectedChapterIds.has(c.id);
          cb.disabled = busy || !hasBody;
          cb.onchange = () => {
            if (cb.checked) selectedChapterIds.add(c.id);
            else selectedChapterIds.delete(c.id);
            quickBar.firstChild.textContent = `已勾选 ${selectedChapterIds.size} / ${chapters.length} 章`;
          };
          listBox.append(el('label', { class: `mem-guide-row ${cb.checked ? 'is-picked' : ''}` }, [
            cb,
            el('span', { class: 'mem-guide-ch-title', text: `第${c.chapter_no}章 · ${c.title || '未命名'} (${countWords(c.content_md)}字)` }),
            el('span', {
              class: `import-badge ${c.in_memory ? 'ok' : ''}`,
              text: !hasBody ? '空正文' : (c.in_memory ? '已在 memory/' : 'private/'),
            }),
          ]));
        }
      };
      drawList();

      const saveOnlyBtn = button(busy ? '保存中…' : '仅保存纳入范围', () => saveMemoryScope({ reconcileNow: false }));
      saveOnlyBtn.disabled = busy || quickSetupBusy;
      const saveAndRagBtn = button(
        busy ? '处理中…' : (hasMemoryKB() ? '✓ 保存并立即 RAG 对账' : '✓ 保存（需先绑定知识库）'),
        () => saveMemoryScope({ reconcileNow: true }),
        true,
      );
      saveAndRagBtn.disabled = busy || quickSetupBusy;

      dialog.replaceChildren(...[
        header,
        notice,
        kbBar,
        autoSyncRow,
        errorMsg ? el('div', { class: 'error-banner', role: 'alert', text: errorMsg }) : null,
        docChecks,
        searchIn,
        quickBar,
        confirmBanner,
        listBox,
        group(saveAndRagBtn, saveOnlyBtn, button('取消', closeDialog)),
      ].filter(Boolean));
    }

    document.body.append(dialog);
    dialog.showModal();
    draw();
  }

  function renderPostImportBanner(project, chapters) {
    const guide = readPostImportGuide(project.id);
    const job = enrichJobs.get(project.id);
    const jobVisible = job && ['queued', 'running', 'ready_for_review', 'partial_enriched', 'failed'].includes(job.status);
    const guideVisible = guide && !guide.dismissed;
    if (!guideVisible && !jobVisible) return null;

    const inMemCount = chapters.filter(c => c.in_memory).length;
    let headline = '';
    let subtext = '';
    const actions = [];

    if (job && (job.status === 'queued' || job.status === 'running')) {
      const phaseLabel = ENRICH_PHASE_LABELS[job.phase] || job.phase || '解析中';
      headline = `🧠 AI 逆向解析进行中 · ${phaseLabel}（${job.completed_chapters || 0}/${job.total_chapters || 0} 章）`;
      subtext = '完成后将生成可审阅的摘要、总纲与设定草案，不会静默覆盖原稿。';
      actions.push(button('查看进度', openImportEnrichDialog, true));
    } else if (job && job.status === 'ready_for_review') {
      headline = `✨ AI 逆向解析已完成（${job.completed_chapters || 0}/${job.total_chapters || 0} 章），设定草案待审阅`;
      subtext = '请审阅并确认应用反推的总纲、Bible 与章节摘要。';
      actions.push(button('✨ 审阅并应用草案', openImportEnrichDialog, true));
    } else if (job && (job.status === 'partial_enriched' || job.status === 'failed')) {
      headline = `⚠️ AI 逆向解析部分完成（成功 ${job.completed_chapters || 0} / 失败 ${job.failed_chapters || 0} 章）`;
      subtext = job.error || '可重试失败章节，或先审阅已生成的草案。';
      actions.push(button('查看 / 重试失败章', openImportEnrichDialog, true));
    } else {
      const importedLabel = guide?.importedCount
        ? `已入库 ${guide.importedCount} 章${guide.skippedCount ? `（跳过重复 ${guide.skippedCount} 章）` : ''}`
        : `共 ${chapters.length} 章`;
      headline = job?.status === 'applied'
        ? `✅ AI 逆向解析设定已应用 · 当前 ${inMemCount}/${chapters.length} 章已纳入 memory/`
        : `📥 导入完成（${importedLabel}）· 默认全部存于 private/，未自动暴露给 RAG`;
      subtext = '建议先一键触发 AI 逆向解析提取摘要与大纲/Bible，再按需勾选章节纳入 memory/ 触发 ReferenceRAG 对账。';
      actions.push(button('🧠 一键 AI 逆向解析', openImportEnrichDialog, job?.status !== 'applied'));
    }

    actions.push(button(
      inMemCount > 0 ? `📚 管理 memory/ 对账（已选 ${inMemCount} 章）` : '📚 勾选章节纳入 memory/ 对账',
      openMemoryIncludeDialog,
      job?.status === 'applied',
    ));

    const canDismiss = !job || !['queued', 'running'].includes(job.status);
    if (canDismiss) {
      actions.push(el('button', {
        type: 'button',
        class: 'btn btn-sm import-guide-close',
        text: '✕',
        title: '收起引导条（随时可在「⋯ 更多操作」中再次打开）',
        'aria-label': '收起导入后引导条',
        onclick: () => {
          writePostImportGuide(project.id, { dismissed: true });
          if (job && job.status !== 'queued' && job.status !== 'running') {
            enrichJobs.delete(project.id);
          }
          render();
        },
      }));
    }

    return el('div', {
      class: `import-guide-banner ${job?.status === 'ready_for_review' ? 'is-ready' : ''} ${job?.status === 'failed' || job?.status === 'partial_enriched' ? 'is-warn' : ''}`,
      role: 'region',
      'aria-label': '导入后引导与 AI 逆向解析',
    }, [
      el('div', { class: 'import-guide-text' }, [
        el('strong', { text: headline }),
        el('span', { class: 'import-guide-sub', text: subtext }),
      ]),
      el('div', { class: 'btn-group import-guide-actions' }, actions),
    ]);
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
            openImport ? act('📥 导入章节（追加至本书）', async () => {
              await flush();
              openImport({
                defaultTargetMode: 'append_existing',
                defaultTargetNovelId: project.id,
                defaultTargetNovelTitle: project.title,
              });
            }) : null,
            act('📚 批量重写', () => launchBatchRewrite()),
            act('🧠 AI 逆向解析（摘要/大纲/Bible）', openImportEnrichDialog),
            act('📚 按需纳入 memory/ 与 RAG 对账', openMemoryIncludeDialog),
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
      const selectedIds = new Set();
      const batchBtn = button('📚 批量重写所选', async () => {
        if (!selectedIds.size) return;
        const ids = chapters.filter(c => selectedIds.has(c.id)).map(c => c.id);
        dialog.close();
        await launchBatchRewrite(ids);
      });
      const updateBatchBtn = () => {
        batchBtn.disabled = selectedIds.size === 0;
        batchBtn.textContent = selectedIds.size > 0
          ? `📚 批量重写所选 (${selectedIds.size})`
          : '📚 批量重写所选';
      };
      updateBatchBtn();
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
          const hasBody = Boolean(c.content_md && c.content_md.trim());
          const pickCb = el('input', {
            type: 'checkbox',
            'aria-label': `选择第${c.chapter_no}章批量重写`,
            title: hasBody ? '勾选参与批量重写' : '正文为空，无法重写',
          });
          pickCb.style.width = 'auto';
          pickCb.disabled = !hasBody;
          pickCb.checked = hasBody && selectedIds.has(c.id);
          pickCb.onchange = () => {
            if (pickCb.checked) selectedIds.add(c.id);
            else selectedIds.delete(c.id);
            updateBatchBtn();
          };
          const delBtn = button('删除本章', () => { dialog.close(); run('delete_chapter', `删除第${c.chapter_no}章`, null, undefined, { chapter: c.id, renumber: true }); });
          delBtn.className = 'btn btn-danger btn-sm';
          const upBtn = button('↑', () => moveChapter(idx, -1));
          const downBtn = button('↓', () => moveChapter(idx, 1));
          upBtn.disabled = !idx;
          downBtn.disabled = idx === chapters.length - 1;
          listBox.append(el('div', { class: 'cast-row' }, [
            el('div', { class: 'rws-catalog-left' }, [
              pickCb,
              el('strong', { text: `第${c.chapter_no}章 · ${c.title} (${countWords(c.content_md)}字)`, style: 'cursor:pointer', onclick: () => { dialog.close(); jump(c.id); } }),
            ]),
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
          batchBtn,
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
    const guideBanner = renderPostImportBanner(project, chapters);
    if (guideBanner) body.append(guideBanner);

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

        const rewriteChapter = button('🔄 重写本章', async () => {
          if (!ch.content_md || !ch.content_md.trim()) {
            status('当前章节正文为空，请先写作或生成本章');
            return;
          }
          await flush();
          openChapterRewriteDialog(ch, index);
        });

        const batchRewrite = button('📚 批量重写', () => launchBatchRewrite(ch ? [ch.id] : []));

        body.append(
          text,
          group(
            count,
            words,
            button('生成本章', () => run('generate', '生成本章'), wordNum === 0),
            button('续写', () => run('continue', '续写'), wordNum > 0),
            rewrite,
            rewriteChapter,
            batchRewrite,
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
        onQuickSetup: async () => {
          await flush();
          const res = await apiQuickSetupMemoryKB(project.id, { auto_sync_memory: true });
          if (res?.project) Object.assign(project, res.project);
          return res;
        },
        onNotify: (msg) => status(msg),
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
