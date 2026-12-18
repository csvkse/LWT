/**
 * 大目录渐进渲染窗口与搜索防抖辅助（纯 ESM，无 Vue 依赖，便于单测）。
 * - progressive 前缀窗口：首屏仅渲染约 120 条，滚动触底按批追加，支持一次性显示全部；
 * - virtual window：已加载前缀超过首屏阈值后仅切片挂载可视区 + overscan，避免 DOM 随 N 线性增长；
 * - 所有窗口操作只影响渲染切片，筛选/排序/预览 siblings 始终基于完整列表。
 */
export const FILE_LIST_WINDOW_DEFAULTS = Object.freeze({
  initialCount: 120,
  batchSize: 120,
  overscan: 12,
  rowHeight: 40,
  virtualThreshold: 80,
  searchDebounceMs: 150,
});

export function normalizeCount(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.floor(n));
}

export function clampRenderedLimit(total, renderedLimit, initialCount = FILE_LIST_WINDOW_DEFAULTS.initialCount) {
  const safeTotal = normalizeCount(total);
  if (safeTotal === 0) return 0;
  const safeInitial = Math.max(1, normalizeCount(initialCount, FILE_LIST_WINDOW_DEFAULTS.initialCount));
  if (renderedLimit === undefined || renderedLimit === null) return Math.min(safeTotal, safeInitial);
  return Math.min(safeTotal, normalizeCount(renderedLimit));
}

/**
 * 计算当前渲染窗口（纯函数）。
 * 首屏前缀阶段渲染完整前缀，超过 initialCount 后启用虚拟切片以限制 DOM 行数。
 */
export function computeListWindow(params = {}) {
  const {
    total = 0,
    renderedLimit,
    scrollTop = 0,
    viewportHeight = 0,
    rowHeight = FILE_LIST_WINDOW_DEFAULTS.rowHeight,
    overscan = FILE_LIST_WINDOW_DEFAULTS.overscan,
    initialCount = FILE_LIST_WINDOW_DEFAULTS.initialCount,
    virtualThreshold = FILE_LIST_WINDOW_DEFAULTS.virtualThreshold,
    virtualize = true,
  } = params;
  const safeTotal = normalizeCount(total);
  const safeInitial = Math.max(1, normalizeCount(initialCount, FILE_LIST_WINDOW_DEFAULTS.initialCount));
  const limit = clampRenderedLimit(safeTotal, renderedLimit, safeInitial);
  const hasMore = limit < safeTotal;
  const remaining = Math.max(0, safeTotal - limit);
  const safeRowHeight = Math.max(1, Number(rowHeight) || FILE_LIST_WINDOW_DEFAULTS.rowHeight);
  const safeOverscan = Math.max(0, normalizeCount(overscan, FILE_LIST_WINDOW_DEFAULTS.overscan));
  const safeScrollTop = Math.max(0, Number(scrollTop) || 0);
  const safeViewport = Math.max(0, Number(viewportHeight) || 0);
  const contentHeight = limit * safeRowHeight;
  const atBottom = limit > 0 && safeScrollTop + safeViewport >= contentHeight - safeRowHeight;
  if (limit === 0) {
    return {
      total: safeTotal, renderedLimit: 0, start: 0, end: 0,
      topPad: 0, bottomPad: 0, hasMore, remaining: safeTotal,
      isVirtualized: false, atBottom: false, contentHeight: 0, scrollTop: safeScrollTop,
    };
  }
  const prefixOnly = virtualize === false || safeTotal <= virtualThreshold || limit <= safeInitial;
  if (prefixOnly) {
    return {
      total: safeTotal, renderedLimit: limit, start: 0, end: limit,
      topPad: 0, bottomPad: 0, hasMore, remaining,
      isVirtualized: false, atBottom, contentHeight, scrollTop: safeScrollTop,
    };
  }
  const maxStart = Math.max(0, limit - 1);
  const start = Math.max(0, Math.min(maxStart, Math.floor(safeScrollTop / safeRowHeight) - safeOverscan));
  const rawEnd = Math.ceil((safeScrollTop + safeViewport) / safeRowHeight) + safeOverscan;
  const end = Math.max(start + 1, Math.min(limit, rawEnd));
  return {
    total: safeTotal, renderedLimit: limit, start, end,
    topPad: start * safeRowHeight,
    bottomPad: Math.max(0, (limit - end) * safeRowHeight),
    hasMore, remaining,
    isVirtualized: true, atBottom, contentHeight, scrollTop: safeScrollTop,
  };
}

/**
 * 大目录渐进窗口控制器（纯状态机，无 Vue 依赖）。
 * reset() 用于目录切换/筛选/排序变化时重置渲染前缀与滚动；
 * onScroll() 在触底时自动追加一批，并返回新的窗口快照。
 */
export function createFileListWindow(options = {}) {
  const initialCount = Math.max(1, normalizeCount(options.initialCount, FILE_LIST_WINDOW_DEFAULTS.initialCount));
  const batchSize = Math.max(1, normalizeCount(options.batchSize, FILE_LIST_WINDOW_DEFAULTS.batchSize));
  const overscan = normalizeCount(options.overscan, FILE_LIST_WINDOW_DEFAULTS.overscan);
  const virtualThreshold = normalizeCount(options.virtualThreshold, FILE_LIST_WINDOW_DEFAULTS.virtualThreshold);
  let total = 0;
  let renderedLimit = 0;
  let scrollTop = 0;
  let viewportHeight = normalizeCount(options.viewportHeight, 560);
  let rowHeight = Math.max(1, normalizeCount(options.rowHeight, FILE_LIST_WINDOW_DEFAULTS.rowHeight));
  let virtualize = options.virtualize !== false;

  function snapshot() {
    return computeListWindow({
      total,
      renderedLimit,
      scrollTop,
      viewportHeight,
      rowHeight,
      overscan,
      initialCount,
      virtualThreshold,
      virtualize,
    });
  }

  function reset(nextTotal = total) {
    total = normalizeCount(nextTotal);
    renderedLimit = Math.min(total, initialCount);
    scrollTop = 0;
    return snapshot();
  }

  function appendBatch(count = batchSize) {
    const step = Math.max(1, normalizeCount(count, batchSize));
    renderedLimit = Math.min(total, renderedLimit + step);
    return snapshot();
  }

  function showAll() {
    renderedLimit = total;
    return snapshot();
  }

  function ensureLoaded(index, buffer = 0) {
    const idx = normalizeCount(index);
    const target = Math.min(total, idx + 1 + normalizeCount(buffer));
    if (target > renderedLimit) renderedLimit = target;
    return snapshot();
  }

  function jumpTop() {
    scrollTop = 0;
    return snapshot();
  }

  function setScroll(nextScrollTop) {
    scrollTop = Math.max(0, Number(nextScrollTop) || 0);
    return snapshot();
  }

  function onScroll(params = {}) {
    if (params.scrollTop !== undefined) scrollTop = Math.max(0, Number(params.scrollTop) || 0);
    if (params.viewportHeight !== undefined) viewportHeight = normalizeCount(params.viewportHeight, viewportHeight);
    if (params.rowHeight !== undefined) rowHeight = Math.max(1, normalizeCount(params.rowHeight, rowHeight));
    if (params.virtualize !== undefined) virtualize = params.virtualize !== false;
    let snap = snapshot();
    if (snap.atBottom && snap.hasMore) {
      renderedLimit = Math.min(total, renderedLimit + batchSize);
      snap = snapshot();
    }
    return snap;
  }

  function slice(list) {
    if (!Array.isArray(list)) return [];
    const snap = snapshot();
    return list.slice(snap.start, snap.end);
  }

  return {
    reset, appendBatch, showAll, ensureLoaded, jumpTop, setScroll, onScroll, snapshot, slice,
    get total() { return total; },
    get renderedLimit() { return renderedLimit; },
    get scrollTop() { return scrollTop; },
    get hasMore() { return renderedLimit < total; },
  };
}

/**
 * 搜索输入防抖 + IME 组合保护辅助。
 * schedule() 在组合输入期间只缓存值不触发；compositionEnd() 后再进入防抖计时。
 */
export function createSearchDebouncer(handler, delay = FILE_LIST_WINDOW_DEFAULTS.searchDebounceMs) {
  const wait = Math.max(0, Number.isFinite(Number(delay)) ? Number(delay) : FILE_LIST_WINDOW_DEFAULTS.searchDebounceMs);
  let timer = null;
  let composing = false;
  let pendingValue;
  let hasPending = false;

  function clearTimer() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function applyPending() {
    timer = null;
    if (!hasPending) return;
    const value = pendingValue;
    hasPending = false;
    handler(value);
  }

  function schedule(value) {
    pendingValue = value;
    hasPending = true;
    clearTimer();
    if (composing) return;
    timer = setTimeout(applyPending, wait);
  }

  function cancel() {
    clearTimer();
    hasPending = false;
  }

  function flush() {
    clearTimer();
    applyPending();
  }

  function compositionStart() {
    composing = true;
    clearTimer();
  }

  function compositionEnd(value) {
    composing = false;
    if (value !== undefined) {
      schedule(value);
      return;
    }
    if (hasPending) schedule(pendingValue);
  }

  return {
    schedule,
    cancel,
    flush,
    compositionStart,
    compositionEnd,
    isComposing: () => composing,
    hasPending: () => hasPending,
  };
}
