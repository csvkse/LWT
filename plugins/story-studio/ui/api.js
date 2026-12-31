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
    throw new Error(data.error || `HTTP ${res.status}`);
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
    throw new Error(t || `HTTP ${res.status}`);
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
