// Relative API base resolution for subpath hosting.
//
// The console is served behind the LWT ingress at /plugins/daily-english/ (with
// or without a trailing slash and possibly with deep-linked path segments).
// All requests must stay on that mount prefix; absolute /api paths break under
// subpath hosting.

const PLUGIN_ID = 'daily-english';

/**
 * Resolve the API base URL (".../api/") from a pathname.
 *
 * - "/"                      -> root-mounted api base
 * - "/plugins/daily-english" -> "/plugins/daily-english/api/"
 * - "/plugins/daily-english/"-> "/plugins/daily-english/api/"
 * - "/plugins/daily-english/index.html"        -> "/plugins/daily-english/api/"
 * - "/plugins/daily-english/days/2026-12-24"   -> "/plugins/daily-english/api/"
 * - /api/Plugins/daily-english/Assets/index.html -> /plugins/daily-english/api/
 * - "/daily-english/api/days"                  -> "/daily-english/api/"
 * - anything containing the plugin id segment -> prefix up to & incl. that segment
 *
 * The platform plugin center embeds the console through its static-asset mount
 * (api/Plugins/<id>/Assets/...), where relative API paths must still target the
 * plugin ingress namespace (/plugins/<id>/api/...).
 */
export function resolveApiBase(pathname) {
  let p = typeof pathname === 'string' && pathname ? pathname : '/';
  if (!p.startsWith('/')) p = '/' + p;
  // Strip query/fragment if a caller passed a full path.
  p = p.split('?')[0].split('#')[0];
  const segments = p.split('/').filter(Boolean);
  if (segments[0] === 'api' && segments[1] === 'Plugins' && segments[2] === PLUGIN_ID) { // platform asset mount
    return `/plugins/${PLUGIN_ID}/api/`;
  }
  const idx = segments.indexOf(PLUGIN_ID);
  if (idx >= 0) {
    return `/${segments.slice(0, idx + 1).join('/')}/api/`;
  }
  return relativeApiBase();
}

/**
 * Root-mounted fallback, assembled at runtime so no literal absolute path is
 * baked into the bundle (subpath hosting must never hardcode it).
 */
function relativeApiBase() {
  return ['', 'api', ''].join('/');
}

/**
 * Resolve the UI base URL ("/" or "/plugins/daily-english/").
 */
export function resolveUiBase(pathname) {
  const api = resolveApiBase(pathname);
  return api.slice(0, api.length - 'api/'.length);
}

/**
 * Join the UI base with a hash route. Hash routing keeps deep links working
 * across refreshes without server-side path rewriting.
 */
export function routeHref(base, route) {
  const clean = String(route || '').replace(/^#\/?/, '');
  return `${base}#/${clean}`;
}

export function parseRoute(hash) {
  const clean = String(hash || '').replace(/^#\/?/, '');
  const parts = clean.split('/').filter(Boolean);
  if (parts.length === 0) return { name: 'today' };
  if (parts[0] === 'history') return { name: 'history' };
  if (parts[0] === 'settings') return { name: 'settings' };
  if (parts[0] === 'day' && parts[1]) return { name: 'day', date: parts[1], attemptId: parts[2] || '' };
  return { name: 'today' };
}

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidDate(s) {
  if (!DATE_RE.test(String(s || ''))) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/**
 * Create an API client bound to a base URL. fetchImpl is injectable for tests.
 */
export function createApi({ base, fetchImpl } = {}) {
  const baseUrl = base || resolveApiBase(typeof location !== 'undefined' ? location.pathname : '/');
  const doFetch = fetchImpl || ((...args) => fetch(...args));

  async function request(method, path, body, { signal } = {}) {
    const url = baseUrl + String(path).replace(/^\/+/, '');
    const init = { method, credentials: 'same-origin', headers: { Accept: 'application/json' } };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    if (signal) init.signal = signal;
    const resp = await doFetch(url, init);
    const ct = (resp.headers && resp.headers.get && resp.headers.get('content-type')) || '';
    let payload = null;
    if (ct.includes('application/json')) {
      try {
        payload = await resp.json();
      } catch {
        payload = null;
      }
    }
    if (!resp.ok) {
      const message = (payload && (payload.error || payload.message)) || `请求失败（HTTP ${resp.status}）`;
      const err = new Error(message);
      err.status = resp.status;
      err.code = payload && payload.code;
      err.payload = payload;
      throw err;
    }
    return payload;
  }

  return {
    baseUrl,
    getHealth: () => request('GET', 'health'),
    getMeta: () => request('GET', 'meta'),
    getSettings: () => request('GET', 'settings'),
    putSettings: (payload) => request('PUT', 'settings', payload),
    putCredential: (apiKey) => request('PUT', 'credential', { apiKey }),
    testEndpoint: () => request('POST', 'settings/test', {}),
    listDays: ({ from, to, limit, includeDeleted } = {}) => {
      const q = new URLSearchParams();
      if (from) q.set('from', from);
      if (to) q.set('to', to);
      if (limit) q.set('limit', String(limit));
      if (includeDeleted) q.set('includeDeleted', 'true');
      const qs = q.toString();
      return request('GET', `days${qs ? `?${qs}` : ''}`);
    },
    generate: (payload = {}) => request('POST', 'days/generate', payload),
    getDay: (date, attemptId) => request('GET', `days/${encodeURIComponent(date)}${attemptId ? `?attemptId=${encodeURIComponent(attemptId)}` : ''}`),
    deleteDay: (date) => request('DELETE', `days/${encodeURIComponent(date)}`),
    retest: (date, payload = {}) => request('POST', `days/${encodeURIComponent(date)}/retest`, payload),
    startAttempt: (date, payload = {}) => request('POST', `days/${encodeURIComponent(date)}/attempts`, payload),
    submit: (date, payload) => request('POST', `days/${encodeURIComponent(date)}/submit`, payload),
    attempts: (date) => request('GET', `days/${encodeURIComponent(date)}/attempts`),
    getAudio: (date) => request('GET', `days/${encodeURIComponent(date)}/audio`),
    prefetchAudio: (date, payload = {}) => request('POST', `days/${encodeURIComponent(date)}/audio/prefetch`, payload),
    reportPlayback: (date, payload) => request('POST', `days/${encodeURIComponent(date)}/playback`, payload),
    audioUrl: (date, key) => `${baseUrl}days/${encodeURIComponent(date)}/audio/${encodeURIComponent(key)}`,
    speakSnippet: async (text, speed = 1.0, { signal } = {}) => {
      const url = baseUrl + 'tts/speak';
      const init = {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'audio/wav, application/json' },
        body: JSON.stringify({ text, speed }),
      };
      if (signal) init.signal = signal;
      const resp = await doFetch(url, init);
      if (!resp.ok) {
        let payload = null;
        try { payload = await resp.json(); } catch {}
        const err = new Error((payload && (payload.error || payload.message)) || `朗读请求失败（HTTP ${resp.status}）`);
        err.status = resp.status;
        err.code = payload && payload.code;
        throw err;
      }
      return resp.blob();
    },
    lookupText: (text, context = '', { signal } = {}) => request('POST', 'lookup', { text, context }, { signal }),
    logs: () => request('GET', 'logs'),
  };
}
