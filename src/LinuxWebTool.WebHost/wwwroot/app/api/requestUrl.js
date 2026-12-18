import { API_BASE, getActiveNodeRoute, resolveRequestPath } from '../config.js';

const API_ORIGIN = API_BASE.endsWith('/api') ? API_BASE.slice(0, -4) : API_BASE;
const ABSOLUTE_URL_RE = /^(?:[a-z][a-z0-9+.-]*:)?\/\//i;
const NODE_PROXY_PATH_RE = /^\/api\/Nodes\/[^/]+\/proxy\//i;

export function buildUrl(url, params, node = getActiveNodeRoute()) {
  const raw = String(url || '');
  let base;
  if (ABSOLUTE_URL_RE.test(raw)) base = raw;
  else {
    const resolved = resolveRequestPath(raw, node);
    base = resolved === null ? API_BASE + raw : API_ORIGIN + resolved;
  }
  if (!params) return base;
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null && value !== '') search.append(key, String(value));
  const query = search.toString();
  return base + (query ? `${base.includes('?') ? '&' : '?'}${query}` : '');
}

export function isProxiedRequest(url, node) {
  if (!node || !node.id) return false;
  const resolved = resolveRequestPath(String(url || ''), node);
  return typeof resolved === 'string' && NODE_PROXY_PATH_RE.test(resolved);
}
