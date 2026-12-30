import { buildRelativeApiPath } from './state.js';

export class ApiError extends Error {
  constructor(status, code, message, retryable) {
    super(message || code || `HTTP ${status}`);
    this.status = status;
    this.code = code || 'HTTP_ERROR';
    this.retryable = Boolean(retryable);
    this.sessionExpired = status === 401;
  }
}

export async function apiRequest(path, options = {}, onSessionExpired = null) {
  const url = buildRelativeApiPath(path);
  const headers = { ...(options.headers || {}) };
  let body = options.body;
  if (body !== undefined && typeof body !== 'string') {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const resp = await fetch(url, {
    method: options.method || 'GET',
    headers,
    body,
    credentials: 'same-origin',
  });
  let payload = null;
  const ct = resp.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    payload = await resp.json().catch(() => null);
  }
  if (!resp.ok) {
    if (resp.status === 401 && typeof onSessionExpired === 'function') {
      onSessionExpired();
    }
    const errObj = payload && payload.error ? payload.error : {};
    throw new ApiError(resp.status, errObj.code, errObj.message || resp.statusText, errObj.retryable);
  }
  return payload;
}

export function fileDownloadUrl(fileId) {
  return buildRelativeApiPath(`files/${encodeURIComponent(fileId)}/content`);
}
