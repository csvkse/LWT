// Multi-Chapter Batch Rewrite Studio (zero-build native ESM)
// Supports multi-chapter range selection, rewrite presets & global instructions,
// auto_stage_all / step_by_step modes, real-time SSE queue progress & streaming preview,
// per-chapter paragraph Diff inspection (ui/diff.js), retry/pause/resume/cancel,
// single or atomic batch apply, and 409 3-way conflict resolution.

import {
  REWRITE_PRESETS,
  apiListRewriteJobs,
  apiCreateRewriteJob,
  apiGetRewriteJob,
  apiDeleteRewriteJob,
  apiControlRewriteJob,
  apiGetRewriteChapterDiff,
  apiRetryRewriteChapter,
  apiApplyRewriteJob,
  apiStreamRewriteJobEvents,
} from './api.js';
import { renderDiffView } from './diff.js';

const MAX_BATCH_CHAPTERS = 50;

const JOB_STATUS_META = {
  queued: { label: '排队中', cls: 'is-running' },
  running: { label: '生成中', cls: 'is-running' },
  paused: { label: '已暂停', cls: 'is-paused' },
  paused_for_review: { label: '待逐章审阅', cls: 'is-review' },
  paused_on_error: { label: '异常暂停', cls: 'is-error' },
  ready_to_apply: { label: '全部待采纳', cls: 'is-review' },
  completed: { label: '已完成', cls: 'is-done' },
  cancelled: { label: '已取消', cls: 'is-muted' },
};

const ITEM_STATUS_META = {
  pending: { label: '排队中', cls: 'is-muted' },
  generating: { label: '生成中', cls: 'is-running' },
  ready_for_review: { label: '待审阅', cls: 'is-review' },
  applied: { label: '已应用', cls: 'is-done' },
  discarded: { label: '已保留现稿', cls: 'is-muted' },
  failed: { label: '失败', cls: 'is-error' },
};

const POLICY_OPTIONS = [
  {
    id: 'auto_stage_all',
    label: '全批自动暂存（推荐）',
    desc: '按章序串行生成所选章节至暂存区，完成后统一 Diff 审阅并一键原子采纳（仅占 1 个撤销槽位）。',
  },
  {
    id: 'step_by_step',
    label: '逐章生成与审阅',
    desc: '每生成完一章自动暂停并展示 Diff，单章采纳后自动推进下一章。',
  },
];

function defaultEl(tag, attrs = {}, children = []) {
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

function defaultCountWords(text) {
  return String(text || '').replace(/\s+/g, '').length;
}

function isTerminalStatus(status) {
  return status === 'completed' || status === 'cancelled';
}

function isWorkerActiveStatus(status) {
  return status === 'queued' || status === 'running';
}

function formatPolicyLabel(policy) {
  if (policy === 'step_by_step' || policy === 'review_each') return '逐章审阅';
  return '全批暂存';
}

function formatJobTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function parseChapterRangeExpr(expr, chapters) {
  const raw = String(expr || '').trim();
  const matched = new Set();
  const skippedEmpty = [];
  if (!raw) return { ids: [], skippedEmpty, invalidTokens: [] };

  const byNo = new Map();
  for (const ch of chapters || []) {
    byNo.set(Number(ch.chapter_no), ch);
  }
  const invalidTokens = [];
  const tokens = raw.split(/[,，、\s]+/).filter(Boolean);
  for (const tok of tokens) {
    const rangeMatch = tok.match(/^(\d+)\s*[-~～到至]\s*(\d+)$/);
    if (rangeMatch) {
      let start = Number(rangeMatch[1]);
      let end = Number(rangeMatch[2]);
      if (start > end) [start, end] = [end, start];
      for (const ch of chapters || []) {
        const no = Number(ch.chapter_no);
        if (no >= start && no <= end) {
          if (ch.content_md && ch.content_md.trim()) matched.add(ch.id);
          else skippedEmpty.push(no);
        }
      }
      continue;
    }
    if (/^\d+$/.test(tok)) {
      const no = Number(tok);
      const ch = byNo.get(no);
      if (!ch) {
        invalidTokens.push(tok);
      } else if (ch.content_md && ch.content_md.trim()) {
        matched.add(ch.id);
      } else {
        skippedEmpty.push(no);
      }
      continue;
    }
    invalidTokens.push(tok);
  }
  const ordered = (chapters || []).filter(c => matched.has(c.id)).map(c => c.id);
  return { ids: ordered, skippedEmpty, invalidTokens };
}

function summarizeJobProgress(job) {
  const items = job?.items || [];
  const total = items.length;
  let pending = 0;
  let generating = 0;
  let ready = 0;
  let applied = 0;
  let discarded = 0;
  let failed = 0;
  for (const it of items) {
    if (it.status === 'pending') pending++;
    else if (it.status === 'generating') generating++;
    else if (it.status === 'ready_for_review') ready++;
    else if (it.status === 'applied') applied++;
    else if (it.status === 'discarded') discarded++;
    else if (it.status === 'failed') failed++;
  }
  const generatedCount = ready + applied + discarded;
  const pct = total > 0 ? Math.round((generatedCount / total) * 100) : 0;
  return { total, pending, generating, ready, applied, discarded, failed, generatedCount, pct };
}

export function openBatchRewriteStudio({
  novel,
  getNovel,
  el = defaultEl,
  countWords = defaultCountWords,
  flush,
  onApplied,
  setStatus,
  initialChapterIds = [],
  activeChapterId = '',
  onOpenChange,
} = {}) {
  const currentNovel = () => (typeof getNovel === 'function' ? getNovel() : novel);
  if (!currentNovel()?.project) return null;

  const currentProject = () => currentNovel().project;
  const currentChapters = () => currentNovel().chapters || [];
  const getNonEmptyChapterIds = () => new Set(
    currentChapters().filter(c => c.content_md && c.content_md.trim()).map(c => c.id),
  );

  // Dialog shell
  const dialog = el('dialog', {
    class: 'book-dialog rws-dialog',
    'aria-label': `批量重写工作室 · ${currentProject().title}`,
  });

  // View & job state
  let mode = 'loading'; // 'loading' | 'setup' | 'job'
  let recentJobs = [];
  let activeJob = null;
  let selectedChapterId = '';
  let busyAction = false;
  let bannerError = '';
  let bannerNotice = '';
  let sseController = null;
  let sseJobId = '';

  // Setup form state
  const initNonEmpty = getNonEmptyChapterIds();
  const setupSelected = new Set(
    (initialChapterIds || []).filter(id => initNonEmpty.has(id)).slice(0, MAX_BATCH_CHAPTERS),
  );
  if (setupSelected.size === 0 && activeChapterId && initNonEmpty.has(activeChapterId)) {
    setupSelected.add(activeChapterId);
  }
  const setupPresets = new Set();
  const setupNotes = new Map(); // chId -> string
  let setupPolicy = 'auto_stage_all';
  let setupGlobalInstruction = '';
  let setupPreserveConstraints = '';
  let setupTargetWords = 0;
  let setupUseNextAnchor = true;
  let setupAutoSummary = false;
  let setupRangeText = '';
  let setupFilterText = '';
  let setupShowNotes = false;
  let lockConflictJobId = '';

  // Job review & live stream state
  const selectedApplyIds = new Set();
  const streamBuffers = new Map(); // chId -> accumulated text
  const ragMetaMap = new Map(); // chId -> meta
  const diffCache = new Map(); // `${jobId}:${chId}:${attempts}` -> diff payload
  const diffLoading = new Set();
  const retryNotes = new Map(); // chId -> draft note
  const retryPresets = new Map(); // chId -> Set<string>
  const diffPrefs = { mode: 'paragraph', layout: 'inline', onlyChanges: false };
  let inspectComparePair = 'base_vs_candidate'; // 'base_vs_candidate' | 'base_vs_current' | 'current_vs_candidate'

  // Live streaming DOM refs (for O(1) token append without re-rendering whole dialog)
  let liveStreamChId = '';
  let liveStreamPre = null;
  let liveStreamStatusEl = null;
  let liveStreamFollow = true;
  const cardStreamCountEls = new Map();

  // 409 Conflict resolution state
  let conflictState = null;
  // conflictState = { chapterIds: string[], conflicts: RewriteConflictChapter[], choices: Map<chId, 'candidate'|'keep_current'>, activeIdx: number, compareTab: string }

  const headerArea = el('div', { class: 'rws-header' });
  const alertArea = el('div', { class: 'rws-alerts' });
  const bodyArea = el('div', { class: 'rws-body' });
  const footerArea = el('div', { class: 'btn-group rws-footer' });

  dialog.append(headerArea, alertArea, bodyArea, footerArea);

  function notify(msg) {
    if (typeof setStatus === 'function') setStatus(msg);
  }

  function stopSSE() {
    if (sseController) {
      sseController.abort();
      sseController = null;
    }
    sseJobId = '';
  }

  function closeStudio() {
    if (busyAction) return;
    const stillRunning = activeJob && isWorkerActiveStatus(activeJob.status);
    stopSSE();
    if (dialog.open) dialog.close();
    dialog.remove();
    if (typeof onOpenChange === 'function') onOpenChange(false);
    if (stillRunning) {
      notify('批量重写任务仍在后台运行，可随时重新打开「批量重写」查看进度');
    }
  }

  dialog.oncancel = ev => {
    ev.preventDefault();
    closeStudio();
  };

  function syncSelectedApplyIds(job, selectNewlyReady = false) {
    if (!job?.items) {
      selectedApplyIds.clear();
      return;
    }
    const readySet = new Set(
      job.items.filter(it => it.status === 'ready_for_review').map(it => it.chapter_id),
    );
    for (const id of Array.from(selectedApplyIds)) {
      if (!readySet.has(id)) selectedApplyIds.delete(id);
    }
    if (selectNewlyReady) {
      for (const id of readySet) selectedApplyIds.add(id);
    }
  }

  function pickDefaultInspectChapter(job) {
    if (!job?.items?.length) return '';
    if (selectedChapterId && job.items.some(it => it.chapter_id === selectedChapterId)) {
      return selectedChapterId;
    }
    const generating = job.items.find(it => it.status === 'generating');
    if (generating) return generating.chapter_id;
    const ready = job.items.find(it => it.status === 'ready_for_review');
    if (ready) return ready.chapter_id;
    const failed = job.items.find(it => it.status === 'failed');
    if (failed) return failed.chapter_id;
    return job.items[0].chapter_id;
  }

  function invalidateDiffCacheFor(jobId, chapterId) {
    for (const key of Array.from(diffCache.keys())) {
      if (key.startsWith(`${jobId}:${chapterId}:`)) diffCache.delete(key);
    }
  }

  async function refreshRecentJobs() {
    try {
      const data = await apiListRewriteJobs(currentProject().id, 10);
      recentJobs = Array.isArray(data?.items) ? data.items : [];
    } catch {
      recentJobs = [];
    }
  }

  async function refreshActiveJob(jobId, { selectAllReady = false } = {}) {
    const job = await apiGetRewriteJob(currentProject().id, jobId);
    activeJob = job;
    syncSelectedApplyIds(job, selectAllReady);
    selectedChapterId = pickDefaultInspectChapter(job);
    await refreshRecentJobs();
    renderAll();
    return job;
  }

  function subscribeJobEvents(jobId) {
    if (!dialog.open) return;
    if (sseJobId === jobId && sseController) return;
    stopSSE();
    sseJobId = jobId;
    sseController = new AbortController();
    const signal = sseController.signal;

    apiStreamRewriteJobEvents(currentProject().id, jobId, {
      signal,
      onSnapshot: snap => {
        if (!dialog.open || signal.aborted) return;
        activeJob = snap;
        syncSelectedApplyIds(snap, selectedApplyIds.size === 0);
        selectedChapterId = pickDefaultInspectChapter(snap);
        renderAll();
      },
      onChapterStart: payload => {
        if (!dialog.open || signal.aborted || !activeJob) return;
        const chId = payload.chapter_id;
        streamBuffers.set(chId, '');
        ragMetaMap.delete(chId);
        activeJob.status = 'running';
        if (typeof payload.index === 'number') activeJob.current_index = payload.index;
        const item = activeJob.items?.find(it => it.chapter_id === chId);
        if (item) {
          item.status = 'generating';
          item.error = '';
          item.attempts = (item.attempts || 0) + 1;
        }
        invalidateDiffCacheFor(activeJob.id, chId);
        // Auto-focus generating chapter if user wasn't viewing a ready_for_review chapter
        const curItem = activeJob.items?.find(it => it.chapter_id === selectedChapterId);
        if (!curItem || curItem.status === 'pending' || curItem.status === 'generating' || curItem.status === 'applied') {
          selectedChapterId = chId;
        }
        renderAll();
      },
      onRagMeta: payload => {
        if (!dialog.open || signal.aborted) return;
        if (payload?.chapter_id && payload.meta) {
          ragMetaMap.set(payload.chapter_id, payload.meta);
          if (selectedChapterId === payload.chapter_id) renderInspector();
        }
      },
      onDelta: payload => {
        if (!dialog.open || signal.aborted) return;
        const chId = payload?.chapter_id;
        const chunk = payload?.text || '';
        if (!chId || !chunk) return;
        const nextText = (streamBuffers.get(chId) || '') + chunk;
        streamBuffers.set(chId, nextText);
        const words = countWords(nextText);

        const badgeEl = cardStreamCountEls.get(chId);
        if (badgeEl && badgeEl.isConnected) {
          badgeEl.textContent = `生成中 · ${words} 字`;
        }
        if (liveStreamChId === chId && liveStreamPre && liveStreamPre.isConnected) {
          liveStreamPre.append(chunk);
          if (liveStreamStatusEl && liveStreamStatusEl.isConnected) {
            liveStreamStatusEl.textContent = `正在流式重写 · 实时 ${words} 字 · 原稿未改动…`;
          }
          if (liveStreamFollow) {
            liveStreamPre.scrollTop = liveStreamPre.scrollHeight;
          }
        }
      },
      onChapterReady: payload => {
        if (!dialog.open || signal.aborted || !activeJob) return;
        const chId = payload.chapter_id;
        const item = activeJob.items?.find(it => it.chapter_id === chId);
        if (item) {
          item.status = 'ready_for_review';
          item.candidate_words = payload.candidate_words || countWords(streamBuffers.get(chId) || '');
          item.candidate_summary = payload.candidate_summary || '';
          item.error = '';
        }
        selectedApplyIds.add(chId);
        invalidateDiffCacheFor(activeJob.id, chId);
        renderAll();
      },
      onChapterError: payload => {
        if (!dialog.open || signal.aborted || !activeJob) return;
        const chId = payload.chapter_id;
        const item = activeJob.items?.find(it => it.chapter_id === chId);
        if (item) {
          item.status = 'failed';
          item.error = payload.error || '生成失败';
        }
        activeJob.status = 'paused_on_error';
        activeJob.error = payload.error || '章节生成失败';
        selectedChapterId = chId;
        renderAll();
      },
      onJobPaused: async payload => {
        if (!dialog.open || signal.aborted) return;
        stopSSE();
        try {
          await refreshActiveJob(jobId);
          if (payload?.status === 'paused_for_review') {
            bannerNotice = '当前章已生成完毕，审阅并采纳后将自动推进下一章。';
            renderAlerts();
          }
        } catch (err) {
          bannerError = err.message;
          renderAlerts();
        }
      },
      onJobDone: async () => {
        if (!dialog.open || signal.aborted) return;
        stopSSE();
        try {
          await refreshActiveJob(jobId, { selectAllReady: true });
          bannerNotice = activeJob?.status === 'completed'
            ? '本批次重写作业已全部完成。'
            : '全部章节候选已生成至暂存区，请审阅 Diff 后点击一键原子应用。';
          renderAlerts();
        } catch (err) {
          bannerError = err.message;
          renderAlerts();
        }
      },
      onJobCancelled: async () => {
        if (!dialog.open || signal.aborted) return;
        stopSSE();
        try {
          await refreshActiveJob(jobId);
          bannerNotice = '批量重写作业已终止，未采纳的章节原稿保持不变。';
          renderAlerts();
        } catch (err) {
          bannerError = err.message;
          renderAlerts();
        }
      },
    }).catch(err => {
      if (signal.aborted || !dialog.open) return;
      stopSSE();
      // Sync authoritative job state after unexpected stream drop
      refreshActiveJob(jobId).catch(() => {});
      bannerError = `进度推送连接中断：${err?.message || '网络异常'}（可点击「刷新状态」同步）`;
      renderAlerts();
    });
  }

  async function openExistingJob(jobId) {
    stopSSE();
    conflictState = null;
    bannerError = '';
    bannerNotice = '';
    lockConflictJobId = '';
    mode = 'job';
    try {
      const job = await refreshActiveJob(jobId, { selectAllReady: true });
      if (isWorkerActiveStatus(job.status)) {
        subscribeJobEvents(job.id);
      }
    } catch (err) {
      bannerError = `加载作业失败：${err.message}`;
      mode = 'setup';
      renderAll();
    }
  }

  async function handleStartJob() {
    if (busyAction) return;
    bannerError = '';
    bannerNotice = '';
    lockConflictJobId = '';

    const chapters = currentChapters();
    const orderedIds = chapters.filter(c => setupSelected.has(c.id)).map(c => c.id);
    if (orderedIds.length === 0) {
      bannerError = '请至少选择一个包含正文的章节。';
      renderAlerts();
      return;
    }
    if (orderedIds.length > MAX_BATCH_CHAPTERS) {
      bannerError = `单次批量重写最多支持 ${MAX_BATCH_CHAPTERS} 章，当前已选 ${orderedIds.length} 章。`;
      renderAlerts();
      return;
    }

    busyAction = true;
    renderAll();
    try {
      if (typeof flush === 'function') {
        await flush();
      }
      if (!dialog.open) return;

      const project = currentProject();
      const chapterNotes = {};
      for (const chId of orderedIds) {
        const note = (setupNotes.get(chId) || '').trim();
        if (note) chapterNotes[chId] = note;
      }

      const payload = {
        revision: project.revision,
        chapter_ids: orderedIds,
        review_policy: setupPolicy,
        presets: Array.from(setupPresets),
        global_instruction: setupGlobalInstruction.trim(),
        preserve_constraints: setupPreserveConstraints.trim(),
        target_words: Number(setupTargetWords) || 0,
        use_next_anchor: Boolean(setupUseNextAnchor),
        auto_summary: Boolean(setupAutoSummary),
        chapter_notes: chapterNotes,
      };

      const job = await apiCreateRewriteJob(project.id, payload);
      activeJob = job;
      mode = 'job';
      conflictState = null;
      selectedApplyIds.clear();
      streamBuffers.clear();
      ragMetaMap.clear();
      selectedChapterId = job.items?.[0]?.chapter_id || '';
      await refreshRecentJobs();
      busyAction = false;
      renderAll();
      subscribeJobEvents(job.id);
      notify(`已启动批量重写作业（共 ${job.items?.length || 0} 章）`);
    } catch (err) {
      busyAction = false;
      if (err?.status === 409 && err?.code === 'BOOK_MUTATION_LOCKED' && err?.data?.active_job_id) {
        lockConflictJobId = err.data.active_job_id;
        bannerError = err.message || '作品已有活跃的批量重写作业，请先查看或终止该作业。';
      } else {
        bannerError = err?.message || '启动批量重写失败';
      }
      renderAll();
    }
  }

  async function handleControl(action) {
    if (!activeJob || busyAction) return;
    if (action === 'cancel' && !confirm('确定终止当前批量重写任务？未应用的章节原稿不会改变。')) return;
    busyAction = true;
    bannerError = '';
    bannerNotice = '';
    renderAll();
    try {
      const updated = await apiControlRewriteJob(currentProject().id, activeJob.id, action);
      activeJob = updated;
      syncSelectedApplyIds(updated);
      await refreshRecentJobs();
      busyAction = false;
      if (action === 'resume' && isWorkerActiveStatus(updated.status)) {
        bannerNotice = '已恢复批量重写队列，正在继续生成…';
        renderAll();
        subscribeJobEvents(updated.id);
      } else {
        if (action === 'pause' || action === 'cancel') stopSSE();
        bannerNotice = action === 'pause'
          ? '已暂停批量重写队列，已生成的章节候选全部保留。'
          : action === 'cancel'
            ? '批量重写任务已终止。'
            : '状态已更新。';
        renderAll();
      }
    } catch (err) {
      busyAction = false;
      bannerError = err?.message || '控制指令执行失败';
      renderAll();
    }
  }

  async function handleDeleteJob(jobId) {
    if (busyAction) return;
    if (!confirm('确认删除该批量重写作业记录及暂存候选文件？已应用到正文的内容不受影响。')) return;
    busyAction = true;
    bannerError = '';
    bannerNotice = '';
    renderAll();
    try {
      if (sseJobId === jobId) stopSSE();
      await apiDeleteRewriteJob(currentProject().id, jobId);
      await refreshRecentJobs();
      if (activeJob?.id === jobId) {
        activeJob = null;
        conflictState = null;
        mode = 'setup';
      }
      busyAction = false;
      bannerNotice = '已清理作业记录。';
      renderAll();
    } catch (err) {
      busyAction = false;
      bannerError = err?.message || '删除作业失败';
      renderAll();
    }
  }

  async function handleRetryChapter(chapterId) {
    if (!activeJob || busyAction) return;
    busyAction = true;
    bannerError = '';
    bannerNotice = '';
    conflictState = null;
    renderAll();
    try {
      const noteText = retryNotes.has(chapterId)
        ? retryNotes.get(chapterId)
        : (activeJob.items?.find(it => it.chapter_id === chapterId)?.chapter_note || '');
      const extraPresets = Array.from(retryPresets.get(chapterId) || []);
      const payload = {
        chapter_note: noteText,
        ...(extraPresets.length ? { presets: extraPresets } : {}),
      };
      const updated = await apiRetryRewriteChapter(currentProject().id, activeJob.id, chapterId, payload);
      activeJob = updated;
      selectedChapterId = chapterId;
      streamBuffers.set(chapterId, '');
      invalidateDiffCacheFor(updated.id, chapterId);
      syncSelectedApplyIds(updated);
      busyAction = false;
      bannerNotice = '已重新入队单章重写，正在生成新候选…';
      renderAll();
      subscribeJobEvents(updated.id);
    } catch (err) {
      busyAction = false;
      bannerError = err?.message || '单章重试失败';
      renderAll();
    }
  }

  async function handleApplyChapters(chapterIds, forceResolve = null) {
    if (!activeJob || busyAction) return;
    const ids = (chapterIds || []).filter(Boolean);
    if (!ids.length) {
      bannerError = '请至少勾选一个「待审阅」章节后再应用。';
      renderAlerts();
      return;
    }
    busyAction = true;
    bannerError = '';
    bannerNotice = '';
    renderAll();
    try {
      const payload = { chapter_ids: ids };
      if (forceResolve && Object.keys(forceResolve).length > 0) {
        payload.force_resolve = forceResolve;
      }
      const res = await apiApplyRewriteJob(currentProject().id, activeJob.id, payload);
      activeJob = res.job;
      conflictState = null;
      for (const id of ids) invalidateDiffCacheFor(activeJob.id, id);
      syncSelectedApplyIds(activeJob);
      await refreshRecentJobs();

      const appliedCount = (res.chapters || []).length;
      const rpSessions = res.affected_rp_sessions || [];

      if (typeof onApplied === 'function') {
        await onApplied({
          job: res.job,
          project: res.project,
          chapters: res.chapters || [],
          appliedChapterIds: ids,
          affectedRPSessions: rpSessions,
        });
      }

      const rpHint = rpSessions.length
        ? ` · 提示：${rpSessions.length} 个衍生 RP 会话基于改写章节创建，可按需核对剧情衔接`
        : '';
      if (appliedCount > 0) {
        bannerNotice = `已原子应用 ${appliedCount} 章重写结果（消耗 1 个撤销槽位，可在「更多操作」中一键撤销）${rpHint}`;
      } else {
        bannerNotice = `已处理冲突并保留当前手稿${rpHint}`;
      }

      busyAction = false;
      if (isWorkerActiveStatus(activeJob.status)) {
        // step_by_step mode automatically wakes next chapter!
        const nextPending = activeJob.items?.find(it => it.status === 'generating' || it.status === 'pending');
        if (nextPending) selectedChapterId = nextPending.chapter_id;
        renderAll();
        subscribeJobEvents(activeJob.id);
      } else {
        renderAll();
      }
    } catch (err) {
      busyAction = false;
      if (err?.status === 409 && err?.code === 'REWRITE_CONFLICT' && Array.isArray(err?.data?.conflict_chapters)) {
        const conflicts = err.data.conflict_chapters;
        conflictState = {
          chapterIds: ids,
          conflicts,
          choices: new Map(),
          activeIdx: 0,
          compareTab: 'current_vs_candidate',
        };
        bannerError = err.message || `检测到 ${conflicts.length} 个章节在重写期间被修改，请逐一选择解决策略。`;
        renderAll();
        return;
      }
      bannerError = err?.message || '应用重写失败';
      renderAll();
    }
  }

  async function ensureChapterDiff(job, item) {
    if (!job || !item) return null;
    const cacheKey = `${job.id}:${item.chapter_id}:${item.attempts || 0}`;
    if (diffCache.has(cacheKey)) return diffCache.get(cacheKey);
    if (diffLoading.has(cacheKey)) return null;
    diffLoading.add(cacheKey);
    try {
      const diff = await apiGetRewriteChapterDiff(currentProject().id, job.id, item.chapter_id);
      diffCache.set(cacheKey, diff);
      if (dialog.open && activeJob?.id === job.id && selectedChapterId === item.chapter_id) {
        renderInspector();
      }
      return diff;
    } catch (err) {
      if (dialog.open && activeJob?.id === job.id && selectedChapterId === item.chapter_id) {
        diffCache.set(cacheKey, { _error: err?.message || '加载 Diff 失败' });
        renderInspector();
      }
      return null;
    } finally {
      diffLoading.delete(cacheKey);
    }
  }

  // --- Render Functions ---

  function renderHeader() {
    headerArea.replaceChildren();
    const titleWrap = el('div', { class: 'rw-title-wrap' }, [
      el('h3', { text: `📚 批量重写工作室 · ${currentProject().title}` }),
    ]);
    if (mode === 'job' && activeJob) {
      const meta = JOB_STATUS_META[activeJob.status] || { label: activeJob.status, cls: 'is-muted' };
      titleWrap.append(
        el('span', { class: `rws-badge ${meta.cls}`, text: meta.label }),
        el('span', { class: 'rw-orig-pill', text: formatPolicyLabel(activeJob.review_policy) }),
      );
    }

    const rightControls = el('div', { class: 'btn-group' });
    if (recentJobs.length > 0) {
      const jobSelect = el('select', {
        class: 'rws-job-select',
        'aria-label': '切换历史或活跃批量重写作业',
      }, [
        el('option', { value: '__new__', text: '＋ 新建批量重写任务' }),
        ...recentJobs.map(j => {
          const st = JOB_STATUS_META[j.status]?.label || j.status;
          const prog = summarizeJobProgress(j);
          const timeStr = formatJobTime(j.updated_at || j.created_at);
          return el('option', {
            value: j.id,
            text: `[${st}] ${prog.generatedCount}/${prog.total}章 · ${timeStr || j.id.slice(-6)}`,
          });
        }),
      ]);
      jobSelect.value = mode === 'job' && activeJob ? activeJob.id : '__new__';
      jobSelect.disabled = busyAction;
      jobSelect.onchange = () => {
        if (jobSelect.value === '__new__') {
          stopSSE();
          conflictState = null;
          bannerError = '';
          bannerNotice = '';
          mode = 'setup';
          renderAll();
        } else {
          openExistingJob(jobSelect.value);
        }
      };
      rightControls.append(jobSelect);
    }

    headerArea.append(titleWrap, rightControls);
  }

  function renderAlerts() {
    alertArea.replaceChildren();
    if (bannerError) {
      const errNodes = [el('span', { text: bannerError })];
      if (lockConflictJobId) {
        const jumpBtn = el('button', {
          type: 'button',
          class: 'btn btn-sm btn-primary',
          text: '查看该活跃作业',
          onclick: () => openExistingJob(lockConflictJobId),
        });
        errNodes.push(jumpBtn);
      }
      alertArea.append(el('div', { class: 'rw-error-banner rws-alert-row', role: 'alert' }, errNodes));
    }
    if (bannerNotice) {
      alertArea.append(el('div', { class: 'rws-notice-banner', role: 'status', text: bannerNotice }));
    }
  }

  function renderSetupView() {
    bodyArea.replaceChildren();
    const chapters = currentChapters();
    const nonEmptyChapterIds = getNonEmptyChapterIds();
    const hasActiveUnfinished = recentJobs.find(j => !isTerminalStatus(j.status));
    if (hasActiveUnfinished) {
      const st = JOB_STATUS_META[hasActiveUnfinished.status]?.label || hasActiveUnfinished.status;
      bodyArea.append(el('div', { class: 'rws-resume-banner' }, [
        el('span', { text: `当前作品存在未结束的批量重写作业（${st}，共 ${hasActiveUnfinished.items?.length || 0} 章），同一作品同时仅允许 1 个活跃写作业。` }),
        el('button', {
          type: 'button',
          class: 'btn btn-sm btn-primary',
          text: '进入该作业',
          onclick: () => openExistingJob(hasActiveUnfinished.id),
        }),
      ]));
    }

    // Section 1: Chapter range multi-select
    const rangeInput = el('input', {
      type: 'text',
      placeholder: '按章号快速选择，如 1-5, 8, 10-12',
      'aria-label': '章节范围表达式',
    });
    rangeInput.value = setupRangeText;
    rangeInput.oninput = () => { setupRangeText = rangeInput.value; };

    const applyRangeBtn = el('button', {
      type: 'button',
      class: 'btn btn-sm',
      text: '应用范围',
      onclick: () => {
        const res = parseChapterRangeExpr(rangeInput.value, chapters);
        bannerError = '';
        bannerNotice = '';
        if (!res.ids.length) {
          bannerError = res.skippedEmpty.length
            ? `范围匹配的章节正文均为空（第 ${res.skippedEmpty.join('、')} 章），无法加入重写队列。`
            : '未匹配到有效章节，请输入如 1-5, 8。';
          renderAlerts();
          return;
        }
        setupSelected.clear();
        for (const id of res.ids.slice(0, MAX_BATCH_CHAPTERS)) setupSelected.add(id);
        const notes = [];
        if (res.ids.length > MAX_BATCH_CHAPTERS) notes.push(`超出上限，已截取前 ${MAX_BATCH_CHAPTERS} 章`);
        if (res.skippedEmpty.length) notes.push(`已自动跳过无正文的第 ${res.skippedEmpty.join('、')} 章`);
        if (res.invalidTokens.length) notes.push(`忽略无效项：${res.invalidTokens.join('、')}`);
        if (notes.length) bannerNotice = notes.join('；');
        renderAll();
      },
    });
    rangeInput.onkeydown = ev => {
      if (ev.key === 'Enter') { ev.preventDefault(); applyRangeBtn.click(); }
    };

    const filterInput = el('input', {
      type: 'search',
      placeholder: '筛选章节标题/章号…',
      'aria-label': '筛选章节',
    });
    filterInput.value = setupFilterText;
    filterInput.oninput = () => {
      setupFilterText = filterInput.value;
      drawSetupChapterList();
    };

    const selectAllBtn = el('button', {
      type: 'button',
      class: 'btn btn-sm',
      text: '全选有正文',
      onclick: () => {
        setupSelected.clear();
        for (const ch of chapters) {
          if (nonEmptyChapterIds.has(ch.id) && setupSelected.size < MAX_BATCH_CHAPTERS) {
            setupSelected.add(ch.id);
          }
        }
        renderAll();
      },
    });

    const selectFromActiveBtn = el('button', {
      type: 'button',
      class: 'btn btn-sm',
      text: '从当前章起选',
      onclick: () => {
        const startIdx = Math.max(0, chapters.findIndex(c => c.id === activeChapterId));
        setupSelected.clear();
        for (let i = startIdx; i < chapters.length && setupSelected.size < MAX_BATCH_CHAPTERS; i++) {
          if (nonEmptyChapterIds.has(chapters[i].id)) setupSelected.add(chapters[i].id);
        }
        renderAll();
      },
    });

    const clearSelBtn = el('button', {
      type: 'button',
      class: 'btn btn-sm',
      text: '清空选择',
      onclick: () => {
        setupSelected.clear();
        renderAll();
      },
    });

    const toggleNotesCb = el('input', { type: 'checkbox' });
    toggleNotesCb.checked = setupShowNotes;
    toggleNotesCb.onchange = () => {
      setupShowNotes = toggleNotesCb.checked;
      drawSetupChapterList();
    };

    const selectedSummaryEl = el('span', { class: 'rw-orig-pill' });
    const chapterListBox = el('div', { class: 'rws-chapter-picker' });

    function updateSelectedSummary() {
      let totalWords = 0;
      for (const ch of chapters) {
        if (setupSelected.has(ch.id)) totalWords += countWords(ch.content_md);
      }
      selectedSummaryEl.textContent = `已选 ${setupSelected.size} / ${nonEmptyChapterIds.size} 章（上限 ${MAX_BATCH_CHAPTERS}）· 共 ${totalWords} 字`;
    }

    function drawSetupChapterList() {
      chapterListBox.replaceChildren();
      updateSelectedSummary();
      const q = setupFilterText.trim().toLowerCase();
      const visible = chapters.filter(c => !q || `${c.chapter_no} ${c.title} ${c.volume || ''}`.toLowerCase().includes(q));
      if (!visible.length) {
        chapterListBox.append(el('div', { class: 'rw-empty-hint', text: '无匹配章节。' }));
        return;
      }
      for (const ch of visible) {
        const hasBody = nonEmptyChapterIds.has(ch.id);
        const checked = setupSelected.has(ch.id);
        const cb = el('input', { type: 'checkbox' });
        cb.checked = checked;
        cb.disabled = !hasBody || busyAction;
        cb.onchange = () => {
          if (cb.checked) {
            if (setupSelected.size >= MAX_BATCH_CHAPTERS) {
              cb.checked = false;
              bannerError = `单次最多选择 ${MAX_BATCH_CHAPTERS} 章。`;
              renderAlerts();
              return;
            }
            setupSelected.add(ch.id);
          } else {
            setupSelected.delete(ch.id);
          }
          updateSelectedSummary();
          renderFooter();
          if (setupShowNotes) drawSetupChapterList();
        };

        const metaBadges = [
          el('span', { class: 'rws-ch-words', text: hasBody ? `${countWords(ch.content_md)} 字` : '无正文' }),
        ];
        if (ch.in_memory) metaBadges.push(el('span', { class: 'rws-tag-mem', text: '记忆库' }));

        const rowHead = el('label', { class: 'rws-ch-pick-row' + (checked ? ' is-selected' : '') + (!hasBody ? ' is-disabled' : '') }, [
          cb,
          el('span', { class: 'rws-ch-pick-title', text: `第${ch.chapter_no}章 · ${ch.title}` }),
          el('span', { class: 'rws-ch-pick-meta' }, metaBadges),
        ]);

        if (setupShowNotes && checked) {
          const noteInput = el('input', {
            type: 'text',
            class: 'rws-ch-note-input',
            placeholder: `第${ch.chapter_no}章补充要求（选填，不影响批次 Prefix Cache）…`,
            'aria-label': `第${ch.chapter_no}章补充要求`,
          });
          noteInput.value = setupNotes.get(ch.id) || '';
          noteInput.disabled = busyAction;
          noteInput.oninput = () => setupNotes.set(ch.id, noteInput.value);
          chapterListBox.append(el('div', { class: 'rws-ch-pick-wrap' }, [rowHead, noteInput]));
        } else {
          chapterListBox.append(rowHead);
        }
      }
    }
    drawSetupChapterList();

    const chapterSection = el('div', { class: 'rw-config' }, [
      el('div', { class: 'rws-section-head' }, [
        el('span', { class: 'rw-label', text: '1. 选择重写章节范围（按章序串行接力，自动传递前章重写后尾段与摘要）' }),
        selectedSummaryEl,
      ]),
      el('div', { class: 'rws-range-bar' }, [
        rangeInput,
        applyRangeBtn,
        filterInput,
      ]),
      el('div', { class: 'btn-group' }, [
        selectAllBtn,
        selectFromActiveBtn,
        clearSelBtn,
        el('label', { class: 'check-item rw-check' }, [toggleNotesCb, '显示单章补充说明']),
      ]),
      chapterListBox,
    ]);

    // Section 2: Presets, global instructions & policy
    const presetWrap = el('div', { class: 'rw-presets', role: 'group', 'aria-label': '重写维度预设' });
    for (const preset of REWRITE_PRESETS) {
      const isAct = setupPresets.has(preset.id);
      const chip = el('button', {
        type: 'button',
        class: 'rw-preset-chip' + (isAct ? ' active' : ''),
        text: preset.label,
        title: preset.desc,
        'aria-pressed': isAct ? 'true' : 'false',
        onclick: () => {
          if (busyAction) return;
          if (setupPresets.has(preset.id)) setupPresets.delete(preset.id);
          else setupPresets.add(preset.id);
          const now = setupPresets.has(preset.id);
          chip.classList.toggle('active', now);
          chip.setAttribute('aria-pressed', now ? 'true' : 'false');
        },
      });
      chip.disabled = busyAction;
      presetWrap.append(chip);
    }

    const globalInstInput = el('textarea', {
      rows: 2,
      placeholder: '本批次全局重写指令，例如：统一压低抒情腔、增强画面细节与行动感、强化主角隐忍气质…',
      'aria-label': '全局重写指令',
    });
    globalInstInput.value = setupGlobalInstruction;
    globalInstInput.disabled = busyAction;
    globalInstInput.oninput = () => { setupGlobalInstruction = globalInstInput.value; };

    const preserveInput = el('textarea', {
      rows: 2,
      placeholder: '本批次硬性保留约束：不得删改的关键剧情点、人物关系、道具与伏笔…',
      'aria-label': '硬性保留约束',
    });
    preserveInput.value = setupPreserveConstraints;
    preserveInput.disabled = busyAction;
    preserveInput.oninput = () => { setupPreserveConstraints = preserveInput.value; };

    const policyCards = el('div', { class: 'rws-policy-grid', role: 'radiogroup', 'aria-label': '批量审阅模式' },
      POLICY_OPTIONS.map(opt => {
        const selected = setupPolicy === opt.id;
        const radio = el('input', { type: 'radio', name: 'rws-policy', value: opt.id });
        radio.checked = selected;
        radio.disabled = busyAction;
        radio.onchange = () => {
          if (radio.checked) {
            setupPolicy = opt.id;
            renderSetupView();
          }
        };
        return el('label', { class: 'rws-policy-card' + (selected ? ' active' : '') }, [
          el('div', { class: 'rws-policy-title' }, [radio, el('strong', { text: opt.label })]),
          el('span', { class: 'rws-policy-desc', text: opt.desc }),
        ]);
      }),
    );

    const anchorCb = el('input', { type: 'checkbox' });
    anchorCb.checked = setupUseNextAnchor;
    anchorCb.disabled = busyAction;
    anchorCb.onchange = () => { setupUseNextAnchor = anchorCb.checked; };

    const sumCb = el('input', { type: 'checkbox' });
    sumCb.checked = setupAutoSummary;
    sumCb.disabled = busyAction;
    sumCb.onchange = () => { setupAutoSummary = sumCb.checked; };

    const targetWordsSel = el('select', { class: 'rw-words-select', 'aria-label': '单章目标篇幅' }, [
      el('option', { value: '0', text: '自动篇幅（贴近各章原字数）' }),
      ...[1500, 2500, 3500, 5000, 6000].map(n => el('option', { value: String(n), text: `约 ${n} 字 / 章` })),
    ]);
    targetWordsSel.value = String(setupTargetWords);
    targetWordsSel.disabled = busyAction;
    targetWordsSel.onchange = () => { setupTargetWords = Number(targetWordsSel.value) || 0; };

    const configSection = el('div', { class: 'rw-config' }, [
      el('div', { class: 'rw-field-block' }, [
        el('span', { class: 'rw-label', text: '2. 重写维度预设（可多选，整批共享静态系统前缀以命中 Prefix Cache）' }),
        presetWrap,
      ]),
      el('div', { class: 'rw-inputs-grid' }, [
        el('label', { class: 'book-field' }, ['全局重写指令', globalInstInput]),
        el('label', { class: 'book-field' }, ['必须保留的剧情点 / 约束', preserveInput]),
      ]),
      el('div', { class: 'rw-field-block' }, [
        el('span', { class: 'rw-label', text: '3. 执行与审阅模式' }),
        policyCards,
      ]),
      el('div', { class: 'rw-options-row' }, [
        el('label', { class: 'check-item rw-check' }, [anchorCb, '参考下一章开头防剧情断层']),
        el('label', { class: 'check-item rw-check' }, [sumCb, '每章重写后同步生成新摘要']),
        targetWordsSel,
      ]),
    ]);

    bodyArea.append(chapterSection, configSection);
  }

  let inspectorContainer = null;

  function renderConflictOverlay() {
    const cs = conflictState;
    const panel = el('div', { class: 'rws-conflict-panel' });
    const conflicts = cs.conflicts || [];
    const cur = conflicts[cs.activeIdx] || conflicts[0];

    const resolvedCount = conflicts.filter(c => cs.choices.has(c.chapter_id)).length;
    const head = el('div', { class: 'rws-conflict-head' }, [
      el('div', { class: 'rws-conflict-title-wrap' }, [
        el('strong', { text: `⚠ 检测到 ${conflicts.length} 个章节发生三方并发冲突（HTTP 409）` }),
        el('span', {
          class: 'rw-orig-pill',
          text: `已决策 ${resolvedCount} / ${conflicts.length}`,
        }),
      ]),
      el('div', { class: 'btn-group' }, [
        el('button', {
          type: 'button',
          class: 'btn btn-sm',
          text: '全部采用重写候选',
          onclick: () => {
            for (const c of conflicts) cs.choices.set(c.chapter_id, 'candidate');
            renderAll();
          },
        }),
        el('button', {
          type: 'button',
          class: 'btn btn-sm',
          text: '全部保留当前手稿',
          onclick: () => {
            for (const c of conflicts) cs.choices.set(c.chapter_id, 'keep_current');
            renderAll();
          },
        }),
        el('button', {
          type: 'button',
          class: 'btn btn-sm',
          text: '返回队列审阅',
          onclick: () => {
            conflictState = null;
            bannerError = '';
            renderAll();
          },
        }),
      ]),
    ]);

    const tabs = el('div', { class: 'rws-conflict-tabs', role: 'tablist' },
      conflicts.map((c, idx) => {
        const choice = cs.choices.get(c.chapter_id);
        const tag = choice === 'candidate'
          ? '采用候选'
          : choice === 'keep_current'
            ? '保留现稿'
            : '待选择';
        const isActive = idx === cs.activeIdx;
        return el('button', {
          type: 'button',
          role: 'tab',
          class: 'rws-conflict-tab' + (isActive ? ' active' : '') + (choice ? ' is-resolved' : ''),
          'aria-selected': isActive ? 'true' : 'false',
          onclick: () => {
            cs.activeIdx = idx;
            renderAll();
          },
        }, [
          el('span', { text: `第${c.chapter_no}章 · ${c.title}` }),
          el('span', { class: 'rws-conflict-tag', text: tag }),
        ]);
      }),
    );

    panel.append(head, tabs);

    if (cur) {
      const choice = cs.choices.get(cur.chapter_id) || '';
      const infoRow = el('div', { class: 'rw-cand-info' }, [
        el('span', {
          text: `第${cur.chapter_no}章《${cur.title}》：基线 v${cur.base_revision} (${countWords(cur.base)}字) → 当前磁盘手稿 v${cur.current_revision} (${countWords(cur.current)}字) · 重写候选 (${countWords(cur.candidate)}字)${cur.reason ? ' · ' + cur.reason : ''}`,
        }),
      ]);

      const choiceBar = el('div', { class: 'rws-conflict-choice-bar', role: 'radiogroup', 'aria-label': '冲突解决选项' }, [
        ...[
          {
            val: 'candidate',
            title: '采用重写候选（覆盖当前手稿）',
            desc: '以本次 AI 批量重写结果为准写入磁盘，原手稿仍可通过「撤销上次保存」恢复。',
          },
          {
            val: 'keep_current',
            title: '保留当前手稿（跳过本章重写）',
            desc: '保留你在重写期间手动编辑的最新手稿，本章重写候选标记为已放弃。',
          },
        ].map(opt => {
          const r = el('input', { type: 'radio', name: `conflict-${cur.chapter_id}`, value: opt.val });
          r.checked = choice === opt.val;
          r.onchange = () => {
            if (r.checked) {
              cs.choices.set(cur.chapter_id, opt.val);
              renderAll();
            }
          };
          return el('label', { class: 'rws-policy-card' + (choice === opt.val ? ' active' : '') }, [
            el('div', { class: 'rws-policy-title' }, [r, el('strong', { text: opt.title })]),
            el('span', { class: 'rws-policy-desc', text: opt.desc }),
          ]);
        }),
      ]);

      const compareTabs = el('div', { class: 'rws-compare-tabs', role: 'tablist' }, [
        ['current_vs_candidate', '当前手稿 vs 重写候选'],
        ['base_vs_current', '基线原稿 vs 当前手稿（手动改动）'],
        ['base_vs_candidate', '基线原稿 vs 重写候选（AI 改动）'],
        ['three_col', '三方原文并排对比'],
      ].map(([key, label]) => el('button', {
        type: 'button',
        role: 'tab',
        class: 'btn btn-sm diff-toggle-btn' + (cs.compareTab === key ? ' active' : ''),
        'aria-selected': cs.compareTab === key ? 'true' : 'false',
        text: label,
        onclick: () => {
          cs.compareTab = key;
          renderAll();
        },
      })));

      const compareStage = el('div', { class: 'rws-conflict-stage' });
      if (cs.compareTab === 'three_col') {
        compareStage.append(el('div', { class: 'rws-three-col' }, [
          el('div', { class: 'rws-three-col-card' }, [
            el('div', { class: 'rws-three-col-head', text: `基线原稿 · v${cur.base_revision} (${countWords(cur.base)}字)` }),
            el('pre', { class: 'rws-three-col-body', text: cur.base || '（空）' }),
          ]),
          el('div', { class: 'rws-three-col-card is-current' }, [
            el('div', { class: 'rws-three-col-head', text: `当前手稿 · v${cur.current_revision} (${countWords(cur.current)}字)` }),
            el('pre', { class: 'rws-three-col-body', text: cur.current || '（空）' }),
          ]),
          el('div', { class: 'rws-three-col-card is-candidate' }, [
            el('div', { class: 'rws-three-col-head', text: `重写候选 (${countWords(cur.candidate)}字)` }),
            el('pre', { class: 'rws-three-col-body', text: cur.candidate || '（空）' }),
          ]),
        ]));
      } else {
        let leftText = cur.current;
        let rightText = cur.candidate;
        let leftLabel = `当前手稿 (v${cur.current_revision})`;
        let rightLabel = '重写候选';
        if (cs.compareTab === 'base_vs_current') {
          leftText = cur.base;
          rightText = cur.current;
          leftLabel = `基线原稿 (v${cur.base_revision})`;
          rightLabel = `当前手稿 (v${cur.current_revision})`;
        } else if (cs.compareTab === 'base_vs_candidate') {
          leftText = cur.base;
          rightText = cur.candidate;
          leftLabel = `基线原稿 (v${cur.base_revision})`;
          rightLabel = '重写候选';
        }
        compareStage.append(renderDiffView(leftText || '', rightText || '', {
          el,
          mode: diffPrefs.mode,
          layout: diffPrefs.layout,
          onlyChanges: diffPrefs.onlyChanges,
          beforeLabel: leftLabel,
          afterLabel: rightLabel,
          onStateChange: next => {
            diffPrefs.mode = next.mode;
            diffPrefs.layout = next.layout;
            diffPrefs.onlyChanges = next.onlyChanges;
          },
        }));
      }

      panel.append(infoRow, choiceBar, compareTabs, compareStage);
    }

    return panel;
  }

  function renderRetryBox(item) {
    if (!activeJob || isTerminalStatus(activeJob.status) || item.status === 'applied') return null;
    const chId = item.chapter_id;
    const noteVal = retryNotes.has(chId) ? retryNotes.get(chId) : (item.chapter_note || '');
    const presetSet = retryPresets.get(chId) || new Set();
    if (!retryPresets.has(chId)) retryPresets.set(chId, presetSet);

    const noteInput = el('textarea', {
      rows: 2,
      placeholder: '补充本章重写要求或纠偏指令（选填，不破坏整批 Prefix Cache）…',
      'aria-label': '单章重试补充指令',
    });
    noteInput.value = noteVal;
    noteInput.disabled = busyAction;
    noteInput.oninput = () => retryNotes.set(chId, noteInput.value);

    const chipRow = el('div', { class: 'rw-presets' });
    for (const preset of REWRITE_PRESETS) {
      const act = presetSet.has(preset.id);
      const chip = el('button', {
        type: 'button',
        class: 'rw-preset-chip' + (act ? ' active' : ''),
        text: preset.label,
        title: preset.desc,
        'aria-pressed': act ? 'true' : 'false',
        onclick: () => {
          if (busyAction) return;
          if (presetSet.has(preset.id)) presetSet.delete(preset.id);
          else presetSet.add(preset.id);
          const now = presetSet.has(preset.id);
          chip.classList.toggle('active', now);
          chip.setAttribute('aria-pressed', now ? 'true' : 'false');
        },
      });
      chip.disabled = busyAction;
      chipRow.append(chip);
    }

    const retryBtn = el('button', {
      type: 'button',
      class: 'btn btn-sm' + (item.status === 'failed' ? ' btn-primary' : ''),
      text: item.status === 'failed' ? '🔄 立即重试本章' : '🔄 调整指令并重写本章',
      onclick: () => handleRetryChapter(chId),
    });
    retryBtn.disabled = busyAction;

    return el('details', { class: 'rws-retry-fold', open: item.status === 'failed' ? '' : undefined }, [
      el('summary', { text: item.status === 'failed' ? '单章失败重试与指令调整' : '不满意本版？调整本章指令并重新生成' }),
      el('div', { class: 'rws-retry-body' }, [
        chipRow,
        noteInput,
        el('div', { class: 'btn-group' }, [retryBtn]),
      ]),
    ]);
  }

  function renderInspector() {
    if (!inspectorContainer || !activeJob) return;
    inspectorContainer.replaceChildren();
    liveStreamChId = '';
    liveStreamPre = null;
    liveStreamStatusEl = null;

    const item = activeJob.items?.find(it => it.chapter_id === selectedChapterId) || activeJob.items?.[0];
    if (!item) {
      inspectorContainer.append(el('div', { class: 'rw-empty-hint', text: '请选择左侧章节查看生成进度或段落 Diff。' }));
      return;
    }

    const stMeta = ITEM_STATUS_META[item.status] || { label: item.status, cls: 'is-muted' };
    const workerBusy = isWorkerActiveStatus(activeJob.status);

    const headActions = el('div', { class: 'btn-group' });
    if (item.status === 'ready_for_review' && !isTerminalStatus(activeJob.status)) {
      const applyOneBtn = el('button', {
        type: 'button',
        class: 'btn btn-sm btn-primary',
        text: '✓ 采纳本章',
        title: workerBusy ? '队列正在生成其他章节，请等待当前阶段完成或先暂停后再采纳' : '原子提交本章重写结果',
        onclick: () => handleApplyChapters([item.chapter_id]),
      });
      applyOneBtn.disabled = busyAction || workerBusy;
      headActions.append(applyOneBtn);
    }

    const inspHead = el('div', { class: 'rws-inspector-head' }, [
      el('div', { class: 'rw-title-wrap' }, [
        el('strong', { text: `第${item.chapter_no}章 · ${item.title}` }),
        el('span', { class: `rws-badge ${stMeta.cls}`, text: stMeta.label }),
        item.attempts > 0 ? el('span', { class: 'rw-orig-pill', text: `第 ${item.attempts} 次生成` }) : null,
      ]),
      headActions,
    ]);
    inspectorContainer.append(inspHead);

    if (item.status === 'generating') {
      const buf = streamBuffers.get(item.chapter_id) || '';
      const words = countWords(buf);
      liveStreamChId = item.chapter_id;
      liveStreamFollow = true;
      liveStreamStatusEl = el('div', {
        class: 'rw-stream-status',
        text: `正在流式重写 · 实时 ${words} 字 · 原稿未改动…`,
      });
      inspectorContainer.append(liveStreamStatusEl);

      const ragMeta = ragMetaMap.get(item.chapter_id);
      if (ragMeta?.status === 'hit' && ragMeta.hits?.length) {
        inspectorContainer.append(el('div', {
          class: 'rw-cand-info',
          text: `已检索知识库参考 ${ragMeta.hits.length} 条（已自动排除本章旧稿）`,
        }));
      }

      liveStreamPre = el('pre', { class: 'rw-stream-preview', text: buf || '等待模型输出首个片段…' });
      liveStreamPre.addEventListener('scroll', () => {
        const dist = liveStreamPre.scrollHeight - liveStreamPre.scrollTop - liveStreamPre.clientHeight;
        liveStreamFollow = dist <= 24;
      }, { passive: true });
      inspectorContainer.append(liveStreamPre);
      if (buf) liveStreamPre.scrollTop = liveStreamPre.scrollHeight;
      return;
    }

    if (item.status === 'failed') {
      inspectorContainer.append(el('div', {
        class: 'rw-error-banner',
        role: 'alert',
        text: `本章重写失败：${item.error || '未知错误'}`,
      }));
      const retryBox = renderRetryBox(item);
      if (retryBox) inspectorContainer.append(retryBox);
      return;
    }

    if (item.status === 'pending') {
      inspectorContainer.append(el('div', {
        class: 'rw-empty-hint',
        text: workerBusy
          ? '本章正在队列中等待前序章节完成，完成后将自动接力重写。'
          : '本章尚未生成。可点击上方「继续」按序推进，或在下方调整本章指令立即重试。',
      }));
      if (item.chapter_note) {
        inspectorContainer.append(el('div', { class: 'rw-cand-info', text: `单章补充指令：${item.chapter_note}` }));
      }
      const retryBox = renderRetryBox(item);
      if (retryBox) inspectorContainer.append(retryBox);
      return;
    }

    // ready_for_review / applied / discarded -> load & render diff via ui/diff.js
    const cacheKey = `${activeJob.id}:${item.chapter_id}:${item.attempts || 0}`;
    const diff = diffCache.get(cacheKey);
    if (!diff) {
      inspectorContainer.append(el('div', { class: 'rw-empty-hint', text: '正在加载本章分段 Diff…' }));
      ensureChapterDiff(activeJob, item);
      return;
    }
    if (diff._error) {
      inspectorContainer.append(
        el('div', { class: 'rw-error-banner', text: diff._error }),
        el('button', {
          type: 'button',
          class: 'btn btn-sm',
          text: '重新加载 Diff',
          onclick: () => {
            diffCache.delete(cacheKey);
            renderInspector();
          },
        }),
      );
      return;
    }

    if (diff.has_conflict && item.status === 'ready_for_review') {
      inspectorContainer.append(el('div', {
        class: 'rw-error-banner',
        text: `⚠ 磁盘手稿已发生变化（基线 v${diff.base_revision} → 当前 v${diff.current_revision}），采纳本章时将自动弹出三方冲突解决面板。`,
      }));
      const pairBar = el('div', { class: 'rws-compare-tabs' }, [
        ['base_vs_candidate', '基线 vs 重写候选'],
        ['base_vs_current', '基线 vs 当前手稿'],
        ['current_vs_candidate', '当前手稿 vs 重写候选'],
      ].map(([key, label]) => el('button', {
        type: 'button',
        class: 'btn btn-sm diff-toggle-btn' + (inspectComparePair === key ? ' active' : ''),
        text: label,
        onclick: () => {
          inspectComparePair = key;
          renderInspector();
        },
      })));
      inspectorContainer.append(pairBar);
    } else {
      inspectComparePair = 'base_vs_candidate';
    }

    if (diff.candidate_summary || item.candidate_summary) {
      inspectorContainer.append(el('details', { class: 'rw-summary-fold' }, [
        el('summary', { text: '同步生成的新摘要预览' }),
        el('p', { text: diff.candidate_summary || item.candidate_summary }),
      ]));
    }

    let leftText = diff.base || '';
    let rightText = diff.candidate || '';
    let leftLabel = `基线原稿 (v${diff.base_revision})`;
    let rightLabel = '重写候选';
    if (diff.has_conflict && inspectComparePair === 'base_vs_current') {
      leftText = diff.base || '';
      rightText = diff.current || '';
      rightLabel = `当前手稿 (v${diff.current_revision})`;
    } else if (diff.has_conflict && inspectComparePair === 'current_vs_candidate') {
      leftText = diff.current || '';
      rightText = diff.candidate || '';
      leftLabel = `当前手稿 (v${diff.current_revision})`;
    }

    inspectorContainer.append(renderDiffView(leftText, rightText, {
      el,
      mode: diffPrefs.mode,
      layout: diffPrefs.layout,
      onlyChanges: diffPrefs.onlyChanges,
      beforeLabel: leftLabel,
      afterLabel: rightLabel,
      onStateChange: next => {
        diffPrefs.mode = next.mode;
        diffPrefs.layout = next.layout;
        diffPrefs.onlyChanges = next.onlyChanges;
      },
    }));

    const retryBox = renderRetryBox(item);
    if (retryBox) inspectorContainer.append(retryBox);
  }

  function renderJobView() {
    bodyArea.replaceChildren();
    cardStreamCountEls.clear();
    if (!activeJob) {
      bodyArea.append(el('div', { class: 'rw-empty-hint', text: '暂无活跃作业。' }));
      return;
    }

    const prog = summarizeJobProgress(activeJob);
    const workerBusy = isWorkerActiveStatus(activeJob.status);
    const terminal = isTerminalStatus(activeJob.status);

    // Top Progress & Control Bar
    const statusLine = `已完成 ${prog.generatedCount} / ${prog.total} 章` +
      `（待审阅 ${prog.ready} · 已应用 ${prog.applied}` +
      (prog.failed ? ` · 失败 ${prog.failed}` : '') +
      `）· Prefix Cache 命中友好 · ${formatPolicyLabel(activeJob.review_policy)}`;

    const ctrlBtns = [];
    if (workerBusy) {
      const pauseBtn = el('button', {
        type: 'button',
        class: 'btn btn-sm',
        text: '⏸ 暂停',
        onclick: () => handleControl('pause'),
      });
      pauseBtn.disabled = busyAction;
      ctrlBtns.push(pauseBtn);
    } else if (!terminal && (prog.pending > 0 || prog.failed > 0)) {
      const resumeLabel = activeJob.status === 'paused_on_error' ? '▶ 断点续跑' : '▶ 继续';
      const resumeBtn = el('button', {
        type: 'button',
        class: 'btn btn-sm btn-primary',
        text: resumeLabel,
        onclick: () => handleControl('resume'),
      });
      resumeBtn.disabled = busyAction;
      ctrlBtns.push(resumeBtn);
    }

    if (!terminal) {
      const cancelBtn = el('button', {
        type: 'button',
        class: 'btn btn-sm btn-danger',
        text: '⏹ 终止',
        onclick: () => handleControl('cancel'),
      });
      cancelBtn.disabled = busyAction;
      ctrlBtns.push(cancelBtn);
    }

    const refreshBtn = el('button', {
      type: 'button',
      class: 'btn btn-sm',
      text: '🔄 刷新',
      onclick: async () => {
        if (busyAction) return;
        try {
          const j = await refreshActiveJob(activeJob.id);
          if (isWorkerActiveStatus(j.status)) subscribeJobEvents(j.id);
        } catch (err) {
          bannerError = err.message;
          renderAlerts();
        }
      },
    });
    refreshBtn.disabled = busyAction;
    ctrlBtns.push(refreshBtn);

    if (terminal) {
      const delBtn = el('button', {
        type: 'button',
        class: 'btn btn-sm btn-danger',
        text: '🗑 删除记录',
        onclick: () => handleDeleteJob(activeJob.id),
      });
      delBtn.disabled = busyAction;
      ctrlBtns.push(delBtn);
    }

    const progressFill = el('div', {
      class: 'rws-progress-fill' + (prog.failed > 0 ? ' has-error' : activeJob.status === 'completed' ? ' is-done' : ''),
    });
    progressFill.style.width = `${prog.pct}%`;

    const progressCard = el('div', { class: 'rws-progress-card' }, [
      el('div', { class: 'rws-progress-top' }, [
        el('div', { class: 'rws-progress-meta' }, [
          el('strong', { text: statusLine }),
          activeJob.presets?.length
            ? el('span', {
                class: 'rws-sub-meta',
                text: '维度：' + activeJob.presets.map(id => REWRITE_PRESETS.find(p => p.id === id)?.label || id).join(' / '),
              })
            : null,
        ]),
        el('div', { class: 'btn-group' }, ctrlBtns),
      ]),
      el('div', { class: 'rws-progress-track', role: 'progressbar', 'aria-valuenow': prog.pct, 'aria-valuemin': 0, 'aria-valuemax': 100 }, [
        progressFill,
      ]),
      activeJob.error
        ? el('div', { class: 'rw-error-banner', text: `作业提示：${activeJob.error}` })
        : null,
    ]);
    bodyArea.append(progressCard);

    if (conflictState) {
      bodyArea.append(renderConflictOverlay());
      return;
    }

    // Main Split Workspace: Left Queue Cards + Right Inspector
    const queueList = el('div', { class: 'rws-queue-list' });
    const readyItems = (activeJob.items || []).filter(it => it.status === 'ready_for_review');

    const queueHeader = el('div', { class: 'rws-queue-head' }, [
      el('strong', { text: `章节队列 (${activeJob.items?.length || 0} 章)` }),
      readyItems.length > 0
        ? el('button', {
            type: 'button',
            class: 'btn btn-sm',
            text: selectedApplyIds.size === readyItems.length ? '取消全选待审阅' : `全选待审阅 (${readyItems.length})`,
            onclick: () => {
              if (selectedApplyIds.size === readyItems.length) selectedApplyIds.clear();
              else for (const it of readyItems) selectedApplyIds.add(it.chapter_id);
              renderAll();
            },
          })
        : null,
    ]);

    for (const item of activeJob.items || []) {
      const stMeta = ITEM_STATUS_META[item.status] || { label: item.status, cls: 'is-muted' };
      const isSelectedInspect = item.chapter_id === selectedChapterId;
      const canCheck = item.status === 'ready_for_review' && !terminal;

      const cb = el('input', { type: 'checkbox' });
      cb.checked = canCheck && selectedApplyIds.has(item.chapter_id);
      cb.disabled = !canCheck || busyAction;
      cb.onclick = ev => ev.stopPropagation();
      cb.onchange = () => {
        if (cb.checked) selectedApplyIds.add(item.chapter_id);
        else selectedApplyIds.delete(item.chapter_id);
        renderFooter();
        // Update select-all button label cleanly
        renderJobView();
      };

      const statusBadge = el('span', { class: `rws-badge ${stMeta.cls}`, text: stMeta.label });
      if (item.status === 'generating') {
        const curWords = countWords(streamBuffers.get(item.chapter_id) || '');
        if (curWords > 0) statusBadge.textContent = `生成中 · ${curWords} 字`;
        cardStreamCountEls.set(item.chapter_id, statusBadge);
      } else if (item.status === 'ready_for_review' && item.candidate_words > 0) {
        statusBadge.textContent = `待审阅 · ${item.candidate_words} 字`;
      }

      const cardActions = el('div', { class: 'btn-group rws-card-actions' });
      if (item.status === 'failed' && !terminal) {
        const retryBtn = el('button', {
          type: 'button',
          class: 'btn btn-sm btn-primary',
          text: '重试',
          onclick: ev => {
            ev.stopPropagation();
            handleRetryChapter(item.chapter_id);
          },
        });
        retryBtn.disabled = busyAction;
        cardActions.append(retryBtn);
      } else if (item.status === 'ready_for_review' && !terminal) {
        const applyBtn = el('button', {
          type: 'button',
          class: 'btn btn-sm btn-primary',
          text: '采纳',
          title: workerBusy ? '请等待当前生成结束或暂停后再采纳' : '单章采纳',
          onclick: ev => {
            ev.stopPropagation();
            handleApplyChapters([item.chapter_id]);
          },
        });
        applyBtn.disabled = busyAction || workerBusy;
        cardActions.append(applyBtn);
      }

      const card = el('div', {
        class: 'rws-queue-card' + (isSelectedInspect ? ' active' : '') + ` state-${item.status}`,
        onclick: () => {
          selectedChapterId = item.chapter_id;
          renderJobView();
        },
      }, [
        el('div', { class: 'rws-card-top' }, [
          el('div', { class: 'rws-card-left' }, [
            cb,
            el('span', { class: 'rws-card-title', text: `第${item.chapter_no}章 · ${item.title}` }),
          ]),
          statusBadge,
        ]),
        item.error
          ? el('div', { class: 'rws-card-err', text: item.error })
          : null,
        cardActions.childNodes.length ? cardActions : null,
      ]);
      queueList.append(card);
    }

    const leftCol = el('div', { class: 'rws-queue-col' }, [queueHeader, queueList]);
    inspectorContainer = el('div', { class: 'rws-inspector-col' });
    bodyArea.append(el('div', { class: 'rws-split-workspace' }, [leftCol, inspectorContainer]));
    renderInspector();
  }

  function renderFooter() {
    footerArea.replaceChildren();

    if (mode === 'setup') {
      const startBtn = el('button', {
        type: 'button',
        class: 'btn btn-sm btn-primary',
        text: busyAction
          ? '正在保存草稿并启动…'
          : `🚀 启动批量重写（${setupSelected.size} 章）`,
        onclick: () => handleStartJob(),
      });
      startBtn.disabled = busyAction || setupSelected.size === 0;
      const closeBtn = el('button', {
        type: 'button',
        class: 'btn btn-sm',
        text: '关闭',
        onclick: () => closeStudio(),
      });
      closeBtn.disabled = busyAction;
      footerArea.append(startBtn, closeBtn);
      return;
    }

    if (mode === 'job' && activeJob) {
      if (conflictState) {
        const totalConflicts = conflictState.conflicts.length;
        const resolved = conflictState.conflicts.filter(c => conflictState.choices.has(c.chapter_id)).length;
        const allResolved = resolved === totalConflicts && totalConflicts > 0;
        const submitResolveBtn = el('button', {
          type: 'button',
          class: 'btn btn-sm btn-primary',
          text: allResolved
            ? `✓ 确认冲突方案并提交应用（${conflictState.chapterIds.length} 章）`
            : `请先为所有冲突章节选择处理方案（${resolved}/${totalConflicts}）`,
          onclick: () => {
            const forceResolve = {};
            for (const [chId, choice] of conflictState.choices.entries()) {
              forceResolve[chId] = choice;
            }
            handleApplyChapters(conflictState.chapterIds, forceResolve);
          },
        });
        submitResolveBtn.disabled = busyAction || !allResolved;
        const backBtn = el('button', {
          type: 'button',
          class: 'btn btn-sm',
          text: '取消解决',
          onclick: () => {
            conflictState = null;
            bannerError = '';
            renderAll();
          },
        });
        backBtn.disabled = busyAction;
        footerArea.append(submitResolveBtn, backBtn);
        return;
      }

      const workerBusy = isWorkerActiveStatus(activeJob.status);
      const terminal = isTerminalStatus(activeJob.status);
      const readyItems = (activeJob.items || []).filter(it => it.status === 'ready_for_review');
      const selectedIds = readyItems.filter(it => selectedApplyIds.has(it.chapter_id)).map(it => it.chapter_id);

      if (!terminal && readyItems.length > 0) {
        const targetIds = selectedIds.length > 0 ? selectedIds : readyItems.map(it => it.chapter_id);
        const isAllReady = targetIds.length === readyItems.length;
        const applyBatchBtn = el('button', {
          type: 'button',
          class: 'btn btn-sm btn-primary',
          text: isAllReady
            ? `✓ 一键原子应用全部待审阅章节（${targetIds.length} 章）`
            : `✓ 原子应用所选章节（${targetIds.length} 章）`,
          title: workerBusy ? '请等待当前生成阶段完成或先暂停后再应用' : '单次事务提交，仅占 1 个撤销槽位',
          onclick: () => handleApplyChapters(targetIds),
        });
        applyBatchBtn.disabled = busyAction || workerBusy;
        footerArea.append(applyBatchBtn);
      }

      if (terminal) {
        const newJobBtn = el('button', {
          type: 'button',
          class: 'btn btn-sm btn-primary',
          text: '＋ 发起新一轮批量重写',
          onclick: () => {
            activeJob = null;
            mode = 'setup';
            bannerError = '';
            bannerNotice = '';
            renderAll();
          },
        });
        footerArea.append(newJobBtn);
      }

      const closeBtn = el('button', {
        type: 'button',
        class: 'btn btn-sm',
        text: workerBusy ? '最小化（后台继续）' : '关闭',
        onclick: () => closeStudio(),
      });
      closeBtn.disabled = busyAction;
      footerArea.append(closeBtn);
      return;
    }

    footerArea.append(el('button', {
      type: 'button',
      class: 'btn btn-sm',
      text: '关闭',
      onclick: () => closeStudio(),
    }));
  }

  function renderAll() {
    renderHeader();
    renderAlerts();
    if (mode === 'loading') {
      bodyArea.replaceChildren(el('div', { class: 'rw-empty-hint', text: '正在加载批量重写任务状态…' }));
    } else if (mode === 'setup') {
      renderSetupView();
    } else {
      renderJobView();
    }
    renderFooter();
  }

  // Mount & initialize
  document.body.append(dialog);
  dialog.showModal();
  if (typeof onOpenChange === 'function') onOpenChange(true);
  renderAll();

  (async () => {
    await refreshRecentJobs();
    if (!dialog.open) return;
    // If user explicitly passed multiple pre-selected chapters from catalog AND there is no active unfinished job, go straight to setup.
    // If an unfinished job exists, open it automatically so author can monitor/resume/apply it without hitting 409 lock.
    const unfinished = recentJobs.find(j => !isTerminalStatus(j.status));
    if (unfinished) {
      await openExistingJob(unfinished.id);
    } else {
      mode = 'setup';
      renderAll();
    }
  })();

  return { close: closeStudio };
}
