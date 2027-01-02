// API + SSE client with subpath & LWT plugin-center Assets mount resolution.

const PLUGIN_ID = 'story-studio';

export function resolveApiBase(pathname = window.location.pathname) {
  let p = typeof pathname === 'string' && pathname ? pathname : '/';
  if (!p.startsWith('/')) p = '/' + p;
  p = p.split('?')[0].split('#')[0];
  const segments = p.split('/').filter(Boolean);
  if (segments[0] === 'api' && segments[1] === 'Plugins' && segments[2] === PLUGIN_ID) {
    return `/plugins/${PLUGIN_ID}/api/`;
  }
  const idx = segments.indexOf(PLUGIN_ID);
  if (idx >= 0) {
    return `/${segments.slice(0, idx + 1).join('/')}/api/`;
  }
  return ['', 'api', ''].join('/');
}

export function apiUrl(path) {
  const base = resolveApiBase();
  const clean = String(path || '').replace(/^\/+/, '');
  return `${base}${clean}`;
}

export async function apiJSON(path, options = {}) {
  const res = await fetch(apiUrl(path), {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = data.code || '';
    err.data = data;
    throw err;
  }
  return data;
}

export async function apiStreamSSE(path, body, { onDelta, onStatus, onRagMeta, onDone, onError, signal } = {}) {
  const res = await fetch(apiUrl(path), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify(body || {}),
    signal,
  });
  if (!res.ok) {
    const t = await res.text();
    let msg = t || `HTTP ${res.status}`;
    try {
      const parsed = t ? JSON.parse(t) : null;
      if (parsed?.error) msg = parsed.error;
      else if (parsed?.message) msg = parsed.message;
    } catch { /* keep raw text */ }
    throw new Error(msg);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let currentEvent = 'message';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const raw of lines) {
      const line = raw.trimEnd();
      if (!line) {
        currentEvent = 'message';
        continue;
      }
      if (line.startsWith('event:')) {
        currentEvent = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        const rawData = line.slice(5).trim();
        if (!rawData) continue;
        let payload = {};
        try { payload = JSON.parse(rawData); } catch { payload = { text: rawData }; }
        if (currentEvent === 'delta' && onDelta) onDelta(payload.text || '');
        else if (currentEvent === 'status' && onStatus) onStatus(payload.text || '');
        else if (currentEvent === 'rag_meta' && onRagMeta) onRagMeta(payload);
        else if (currentEvent === 'done' && onDone) onDone(payload);
        else if (currentEvent === 'error' && onError) onError(payload);
      }
    }
  }
}

// --- External Novel Import API ---

async function parseImportResponse(res) {
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = data.code || '';
    throw err;
  }
  return data;
}

export async function apiUploadNovelFile(file, opts = {}) {
  const fd = new FormData();
  fd.append('file', file);
  for (const key of ['title', 'encoding', 'split_strategy', 'custom_regex', 'max_chunk_words', 'target_mode', 'target_novel_id']) {
    if (opts[key] !== undefined && opts[key] !== null && String(opts[key]).trim() !== '') {
      fd.append(key, String(opts[key]));
    }
  }
  const res = await fetch(apiUrl('/novels/import/upload'), {
    method: 'POST',
    credentials: 'same-origin',
    body: fd,
  });
  return parseImportResponse(res);
}

export async function apiUploadNovelText(payload) {
  return apiJSON('/novels/import/upload', {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  });
}

export async function apiGetImportJob(jobId, page = 1, pageSize = 100) {
  const qs = new URLSearchParams({ page: String(page), page_size: String(pageSize) });
  return apiJSON(`/novels/import/${encodeURIComponent(jobId)}?${qs.toString()}`);
}

export async function apiGetImportChapter(jobId, index) {
  return apiJSON(`/novels/import/${encodeURIComponent(jobId)}/chapters/${encodeURIComponent(String(index))}`);
}

export async function apiReparseImportJob(jobId, opts = {}) {
  return apiJSON(`/novels/import/${encodeURIComponent(jobId)}/reparse`, {
    method: 'POST',
    body: JSON.stringify(opts || {}),
  });
}

export async function apiPatchImportChapter(jobId, patch) {
  return apiJSON(`/novels/import/${encodeURIComponent(jobId)}/chapters`, {
    method: 'PATCH',
    body: JSON.stringify(patch || {}),
  });
}

export async function apiCommitImportJob(jobId, payload = {}) {
  return apiJSON(`/novels/import/${encodeURIComponent(jobId)}/commit`, {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  });
}

export async function apiDeleteImportJob(jobId) {
  return apiJSON(`/novels/import/${encodeURIComponent(jobId)}`, {
    method: 'DELETE',
  });
}

export async function apiStreamImportEvents(jobId, { onProgress, onDone, onError, signal } = {}) {
  const res = await fetch(apiUrl(`/novels/import/${encodeURIComponent(jobId)}/events`), {
    method: 'GET',
    credentials: 'same-origin',
    headers: { Accept: 'text/event-stream' },
    signal,
  });
  if (!res.ok) {
    const t = await res.text();
    let msg = t || `HTTP ${res.status}`;
    try {
      const parsed = t ? JSON.parse(t) : null;
      if (parsed?.error) msg = parsed.error;
      else if (parsed?.message) msg = parsed.message;
    } catch { /* keep raw text */ }
    throw new Error(msg);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let currentEvent = 'message';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const raw of lines) {
      const line = raw.trimEnd();
      if (!line) { currentEvent = 'message'; continue; }
      if (line.startsWith('event:')) {
        currentEvent = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        const rawData = line.slice(5).trim();
        if (!rawData) continue;
        let payload = {};
        try { payload = JSON.parse(rawData); } catch { payload = { text: rawData }; }
        if (currentEvent === 'progress' && onProgress) onProgress(payload);
        else if (currentEvent === 'done' && onDone) onDone(payload);
        else if (currentEvent === 'error' && onError) onError(payload);
      }
    }
  }
}

// --- Post-Import AI Reverse-Engineering (Enrich) API ---

export async function apiStartImportEnrich(jobId, payload = {}) {
  const key = encodeURIComponent(jobId || payload?.novel_id || 'novel');
  return apiJSON(`/novels/import/${key}/enrich`, {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  });
}

export async function apiGetImportEnrich(jobId, { enrichId = '', novelId = '' } = {}) {
  const key = encodeURIComponent(jobId || novelId || 'novel');
  const qs = new URLSearchParams();
  if (enrichId) qs.set('enrich_id', enrichId);
  if (novelId) qs.set('novel_id', novelId);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return apiJSON(`/novels/import/${key}/enrich${suffix}`, { cache: 'no-store' });
}

export async function apiApplyImportEnrich(jobId, payload = {}) {
  const key = encodeURIComponent(jobId || 'novel');
  return apiJSON(`/novels/import/${key}/enrich/apply`, {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  });
}

export async function apiRetryImportEnrich(jobId, enrichId = '') {
  const key = encodeURIComponent(jobId || 'novel');
  const qs = enrichId ? `?enrich_id=${encodeURIComponent(enrichId)}` : '';
  return apiJSON(`/novels/import/${key}/enrich/retry${qs}`, {
    method: 'POST',
  });
}

export async function apiCancelImportEnrich(jobId, enrichId = '') {
  const key = encodeURIComponent(jobId || 'novel');
  const qs = enrichId ? `?enrich_id=${encodeURIComponent(enrichId)}` : '';
  return apiJSON(`/novels/import/${key}/enrich/cancel${qs}`, {
    method: 'POST',
  });
}

// --- Chapter / Selection Rewrite API ---

export const REWRITE_PRESETS = [
  {
    id: 'polish_prose',
    label: '去 AI 味 / 润色',
    desc: '保留全部情节与对白骨架，消除模板腔与说教感，增强五感描写与具象动作。',
  },
  {
    id: 'pacing_tighten',
    label: '紧缩节奏',
    desc: '压缩重复内心独白与无效过场，拉高冲突密度与叙事推进效率。',
  },
  {
    id: 'expand_scene',
    label: '细节扩写',
    desc: '放慢关键节拍，充实环境光影、肢体动作、心理暗流与微表情。',
  },
  {
    id: 'shift_pov',
    label: '视角转换',
    desc: '按要求切换叙事视角（如第一/第三人称互转），严格维护信息差与称谓一致。',
  },
  {
    id: 'dialogue_vivid',
    label: '对白重塑',
    desc: '结合人物性格强化口癖、潜台词与性格反差，用对话推动冲突。',
  },
  {
    id: 'plot_revision',
    label: '剧情重构',
    desc: '严格按照本章细纲与修改指令重构剧情走向，自然对齐前后文衔接锚点。',
  },
];

export async function apiStreamChapterRewrite(novelId, payload, callbacks = {}) {
  return apiStreamSSE(`/novels/${encodeURIComponent(novelId)}/preview`, {
    kind: 'chapter_rewrite',
    ...(payload || {}),
  }, callbacks);
}

export async function apiApplyNovelReview(novelId, token) {
  return apiJSON(`/novels/${encodeURIComponent(novelId)}/apply`, {
    method: 'POST',
    body: JSON.stringify({ token }),
  });
}

export async function apiDiscardNovelReview(novelId, token) {
  if (!token) return;
  return apiJSON(`/novels/${encodeURIComponent(novelId)}/preview`, {
    method: 'DELETE',
    body: JSON.stringify({ token }),
  });
}

// --- Multi-Chapter Batch Rewrite Job API ---

export async function apiListRewriteJobs(novelId, limit = 10) {
  const qs = limit > 0 ? `?limit=${encodeURIComponent(String(limit))}` : '';
  return apiJSON(`/novels/${encodeURIComponent(novelId)}/rewrite-jobs${qs}`);
}

export async function apiCreateRewriteJob(novelId, payload = {}) {
  return apiJSON(`/novels/${encodeURIComponent(novelId)}/rewrite-jobs`, {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  });
}

export async function apiGetRewriteJob(novelId, jobId) {
  return apiJSON(`/novels/${encodeURIComponent(novelId)}/rewrite-jobs/${encodeURIComponent(jobId)}`);
}

export async function apiDeleteRewriteJob(novelId, jobId) {
  return apiJSON(`/novels/${encodeURIComponent(novelId)}/rewrite-jobs/${encodeURIComponent(jobId)}`, {
    method: 'DELETE',
  });
}

export async function apiControlRewriteJob(novelId, jobId, action) {
  return apiJSON(`/novels/${encodeURIComponent(novelId)}/rewrite-jobs/${encodeURIComponent(jobId)}/control`, {
    method: 'POST',
    body: JSON.stringify({ action }),
  });
}

export async function apiGetRewriteChapterDiff(novelId, jobId, chapterId) {
  return apiJSON(
    `/novels/${encodeURIComponent(novelId)}/rewrite-jobs/${encodeURIComponent(jobId)}/chapters/${encodeURIComponent(chapterId)}/diff`,
  );
}

export async function apiRetryRewriteChapter(novelId, jobId, chapterId, payload = {}) {
  return apiJSON(
    `/novels/${encodeURIComponent(novelId)}/rewrite-jobs/${encodeURIComponent(jobId)}/chapters/${encodeURIComponent(chapterId)}/retry`,
    {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    },
  );
}

export async function apiApplyRewriteJob(novelId, jobId, payload = {}) {
  return apiJSON(`/novels/${encodeURIComponent(novelId)}/rewrite-jobs/${encodeURIComponent(jobId)}/apply`, {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  });
}

export async function apiStreamRewriteJobEvents(
  novelId,
  jobId,
  {
    onSnapshot,
    onChapterStart,
    onDelta,
    onRagMeta,
    onChapterReady,
    onChapterError,
    onJobPaused,
    onJobDone,
    onJobCancelled,
    onEvent,
    signal,
  } = {},
) {
  const res = await fetch(
    apiUrl(`/novels/${encodeURIComponent(novelId)}/rewrite-jobs/${encodeURIComponent(jobId)}/events`),
    {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'text/event-stream' },
      signal,
    },
  );
  if (!res.ok) {
    const t = await res.text();
    let data = {};
    try { data = t ? JSON.parse(t) : {}; } catch { data = { raw: t }; }
    const err = new Error(data.error || data.message || t || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = data.code || '';
    err.data = data;
    throw err;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let currentEvent = 'message';
  let dataLines = [];

  const dispatch = () => {
    if (!dataLines.length) {
      currentEvent = 'message';
      return;
    }
    const rawData = dataLines.join('\n').trim();
    const ev = currentEvent;
    dataLines = [];
    currentEvent = 'message';
    if (!rawData) return;
    let payload = {};
    try { payload = JSON.parse(rawData); } catch { payload = { text: rawData }; }

    if (onEvent) onEvent(ev, payload);
    if (ev === 'snapshot' && onSnapshot) onSnapshot(payload);
    else if (ev === 'chapter_start' && onChapterStart) onChapterStart(payload);
    else if (ev === 'delta' && onDelta) onDelta(payload);
    else if (ev === 'rag_meta' && onRagMeta) onRagMeta(payload);
    else if (ev === 'chapter_ready' && onChapterReady) onChapterReady(payload);
    else if (ev === 'chapter_error' && onChapterError) onChapterError(payload);
    else if (ev === 'job_paused' && onJobPaused) onJobPaused(payload);
    else if (ev === 'job_done' && onJobDone) onJobDone(payload);
    else if (ev === 'job_cancelled' && onJobCancelled) onJobCancelled(payload);
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const raw of lines) {
      const line = raw.trimEnd();
      if (!line) {
        dispatch();
        continue;
      }
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) {
        currentEvent = line.slice(6).trim() || 'message';
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
  }
  buf += decoder.decode();
  if (buf.trim()) {
    const line = buf.trimEnd();
    if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  dispatch();
}

// --- Novel Memory KB Quick-Setup & Auto-Sync Settings API ---

export async function apiQuickSetupMemoryKB(novelId, payload = {}) {
  return apiJSON(`/novels/${encodeURIComponent(novelId)}/memory/quick-setup`, {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  });
}

export async function apiUpdateMemorySettings(novelId, payload = {}) {
  return apiJSON(`/novels/${encodeURIComponent(novelId)}/memory/settings`, {
    method: 'PATCH',
    body: JSON.stringify(payload || {}),
  });
}
