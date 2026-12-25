// Relative API base resolution for subpath hosting.
//
// The console is served behind the LWT ingress at /plugins/local-tts/ (with or
// without a trailing slash and possibly with deep-linked path segments), or via
// the plugin-center static asset mount /api/Plugins/local-tts/Assets/... .
// All requests must stay on the plugin namespace; absolute /api paths break
// under subpath hosting.

const PLUGIN_ID = 'local-tts';

export function resolveApiBase(pathname) {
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

export function resolveUiBase(pathname) {
  const api = resolveApiBase(pathname);
  return api.slice(0, api.length - 'api/'.length);
}

export function routeHref(base, route) {
  const clean = String(route || '').replace(/^#\/?/, '');
  return `${base}#/${clean}`;
}

export function parseRoute(hash) {
  const clean = String(hash || '').replace(/^#\/?/, '');
  const parts = clean.split('/').filter(Boolean);
  if (parts.length === 0) return { name: 'config' };
  if (parts[0] === 'voices') return { name: 'voices', voice: decodeURIComponent(parts[1] || '') };
  if (parts[0] === 'models') return { name: 'models' };
  if (parts[0] === 'status') return { name: 'status' };
  return { name: 'config' };
}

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
    getStatus: () => request('GET', 'status'),
    getSettings: () => request('GET', 'settings'),
    putSettings: (payload) => request('PUT', 'settings', payload),
    getCredentials: () => request('GET', 'credentials'),
    putCredential: (provider, apiKey) => request('PUT', `credentials/${encodeURIComponent(provider)}`, { apiKey }),
    getVoices: () => request('GET', 'voices'),
    synthesize: (payload, opts = {}) => request('POST', 'synthesize', payload, opts),
    preview: (payload, opts = {}) => request('POST', 'preview', payload, opts),
    clearCache: () => request('DELETE', 'cache'),
    logs: () => request('GET', 'logs'),
    getModels: () => request('GET', 'models'),
    downloadModel: (engine, id) => request('POST', `models/${encodeURIComponent(engine)}/download`, { id }),
    activateModel: (engine, id) => request('POST', `models/${encodeURIComponent(engine)}/${encodeURIComponent(id)}/activate`, {}),
    disableModel: (engine, id) => request('POST', `models/${encodeURIComponent(engine)}/${encodeURIComponent(id)}/disable`, {}),
    uninstallModel: (engine, id) => request('DELETE', `models/${encodeURIComponent(engine)}/${encodeURIComponent(id)}`),
    releaseEngine: (engine) => request('POST', `models/${encodeURIComponent(engine)}/release`, {}),
    audioUrl: (audioId) => `${baseUrl}audio/${encodeURIComponent(audioId)}`,
  };
}
