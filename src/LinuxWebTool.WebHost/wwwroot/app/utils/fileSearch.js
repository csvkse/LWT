// 文件管理器跨目录搜索的纯前端编排：防抖、取消旧请求、丢弃迟到响应、截断/降级状态归一化。
export const FILE_SEARCH_DEFAULTS = Object.freeze({
  debounceMs: 180,
  limit: 100,
  minQueryLength: 1,
  maxQueryLength: 256,
});

export function normalizeSearchQuery(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, FILE_SEARCH_DEFAULTS.maxQueryLength);
}

export function buildFileSearchParams({ target = 'container', path = '/', query = '', mode = 'name', match = 'contains', limit = FILE_SEARCH_DEFAULTS.limit, cursor = null, includeHidden = false, caseSensitive = false, refresh = false, liveFallback = true, timeoutMs = 2000 } = {}) {
  const q = normalizeSearchQuery(query);
  const params = {
    target: target || 'container',
    path: path || '/',
    q,
    match: ['exact', 'prefix'].includes(match) ? match : 'contains',
    mode: mode === 'path' ? 'path' : 'name',
    limit: Math.max(1, Math.min(500, Number(limit) || FILE_SEARCH_DEFAULTS.limit)),
    includeHidden: Boolean(includeHidden),
    caseSensitive: Boolean(caseSensitive),
    refresh: Boolean(refresh),
    liveFallback: Boolean(liveFallback),
    timeoutMs: Math.max(100, Math.min(10000, Number(timeoutMs) || 2000)),
  };
  if (cursor) params.cursor = cursor;
  return params;
}

export function normalizeSearchResponse(data, fallback = {}) {
  const raw = data && typeof data === 'object' ? data : {};
  const entries = Array.isArray(raw.entries) ? raw.entries.filter((e) => e && typeof e.path === 'string') : [];
  const index = raw.index && typeof raw.index === 'object' ? raw.index : {};
  const state = String(index.state || 'idle');
  const source = raw.source === 'live' || raw.source === 'cache' ? raw.source : 'index';
  return {
    target: raw.target || fallback.target || 'container',
    root: raw.root || fallback.root || fallback.path || '/',
    query: raw.query || fallback.query || '',
    mode: raw.mode === 'path' ? 'path' : 'name',
    entries,
    total: Math.max(entries.length, Number(raw.total) || 0),
    truncated: Boolean(raw.truncated),
    nextCursor: raw.nextCursor || null,
    tookMs: Math.max(0, Number(raw.tookMs) || 0),
    source,
    timedOut: Boolean(raw.timedOut),
    partial: Boolean(raw.partial) || Boolean(raw.timedOut) || source === 'live' || state === 'partial' || state === 'stale',
    index: {
      state,
      generation: Number(index.generation) || 0,
      builtAtUtc: index.builtAtUtc || null,
      indexedEntries: Number(index.indexedEntries) || 0,
      coverage: index.coverage || (source === 'live' ? 'live' : 'complete'),
      message: index.message || null,
      progressPercent: index.progressPercent == null ? null : Number(index.progressPercent),
      ftsEnabled: Boolean(index.ftsEnabled),
    },
  };
}

export function searchStatusText(result) {
  if (!result) return '';
  const parts = [];
  if (result.source === 'live') parts.push('实时受限搜索（未建索引或索引不可用）');
  else if (result.partial) parts.push('索引结果可能不完整');
  if (result.timedOut) parts.push('已超时，仅显示部分结果');
  if (result.truncated) parts.push('结果已截断，可继续输入缩小范围');
  const st = result.index?.state;
  if (st === 'building') parts.push(`索引构建中${result.index.progressPercent != null ? ` ${result.index.progressPercent}%` : ''}`);
  else if (st === 'stale') parts.push('索引已失效，正在增量刷新');
  else if (st === 'excluded') parts.push(result.index?.message || '该目录不支持索引');
  else if (st === 'error') parts.push(result.index?.message || '索引错误，已回退实时搜索');
  if (result.index?.message && st !== 'excluded' && st !== 'error') parts.push(result.index.message);
  return parts.join(' · ');
}

export function parentPathOf(path) {
  const value = String(path || '/').replace(/\\/g, '/');
  if (!value || value === '/') return '/';
  const idx = value.lastIndexOf('/');
  return idx <= 0 ? '/' : value.slice(0, idx);
}

export function createFileSearchController({ request, onResult, onError, onLoading, debounceMs = FILE_SEARCH_DEFAULTS.debounceMs } = {}) {
  let timer = null;
  let sequence = 0;
  let activeController = null;
  let composing = false;

  function cancel() {
    if (timer !== null) { clearTimeout(timer); timer = null; }
    if (activeController) { try { activeController.abort(); } catch { /* ignore */ } activeController = null; }
    sequence++;
    if (typeof onLoading === 'function') onLoading(false);
  }

  async function run(options) {
    const mySeq = ++sequence;
    if (activeController) { try { activeController.abort(); } catch { /* ignore */ } }
    activeController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const query = normalizeSearchQuery(options?.query);
    if (!query || query.length < Math.max(FILE_SEARCH_DEFAULTS.minQueryLength, Number(options?.minQueryLength) || 1)) {
      if (typeof onLoading === 'function') onLoading(false);
      if (typeof onResult === 'function') onResult(null, { query, cleared: true });
      return null;
    }
    if (typeof onLoading === 'function') onLoading(true);
    try {
      const response = await request({ ...options, query, signal: activeController?.signal });
      if (mySeq !== sequence || activeController?.signal?.aborted) return null;
      if (response?.aborted) return null;
      if (!response || response.ok === false) {
        throw new Error(response?.message || '搜索失败');
      }
      const normalized = normalizeSearchResponse(response.data, { target: options.target, path: options.path, query });
      if (typeof onResult === 'function') onResult(normalized, { query });
      return normalized;
    } catch (error) {
      if (mySeq !== sequence || error?.name === 'AbortError' || activeController?.signal?.aborted) return null;
      if (typeof onError === 'function') onError(error);
      return null;
    } finally {
      if (mySeq === sequence && typeof onLoading === 'function') onLoading(false);
    }
  }

  function schedule(options) {
    cancel();
    const q = normalizeSearchQuery(options?.query);
    if (!q) { cancel(); if (typeof onResult === 'function') onResult(null, { query: '', cleared: true }); return; }
    if (composing) return;
    timer = setTimeout(() => { timer = null; run(options); }, Math.max(0, Number(debounceMs)));
  }

  return {
    schedule,
    run,
    cancel,
    setComposing(value) { composing = Boolean(value); },
    dispose() { composing = false; cancel(); },
    get pending() { return timer !== null; },
  };
}
