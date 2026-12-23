// 唯一请求层：统一 { ok, data, status, message } 返回结构 + 同源 HttpOnly Cookie + 自动错误提示。
// localStorage 仅本文件与 store/auth.js 允许访问（前端架构门禁 rule FE-STORAGE / FE-AUTH-01）。
import { LS_KEYS, getActiveNodeRoute } from '../config.js';
import { toast } from '../store/toast.js';
import { describeApiError, describeRemoteProxyFailure, isNodeMissingResponse, localizeErrorPayload } from './requestErrors.js';
import { buildUrl, isProxiedRequest } from './requestUrl.js';
import { normalizeTerminalTarget, sanitizeRestoredTerminalDirectory } from '../utils/terminalLocation.js';
import { xhrUploadWithProgress } from './uploadTransport.js';
export { describeApiError } from './requestErrors.js';
/** @typedef {{ ok: boolean, status: number, data: *, message?: string }} HttpResult */
/** @typedef {{ method?: 'GET'|'POST'|'PUT'|'DELETE'|'PATCH', params?: Record<string, *>, body?: *, timeoutMs?: number, suppressErrorToast?: boolean, skipUnauthorizedRedirect?: boolean }} HttpRequestOptions */
/** @typedef {{ ok: boolean, status: number, data?: *, message?: string, aborted?: boolean }} StreamPostResult */
export function readUiStorage(key, fallback = null) {
  try { const raw = localStorage.getItem(key); return raw === null ? fallback : JSON.parse(raw); } catch { return fallback; }
}
export function writeUiStorage(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; }
}
export function removeUiStorage(key) {
  try { localStorage.removeItem(key); return true; } catch { return false; }
}
// 同源资源（<img>/<video>/<audio>/<iframe>/HLS）由浏览器自动携带 HttpOnly Cookie，不再向 URL 拼接 ?token=。
export function buildAuthorizedUrl(apiPath, params = {}) {
  return buildUrl(apiPath, { ...(params || {}) });
}
export function readTerminalTabs() {
  try {
    const value = JSON.parse(sessionStorage.getItem('linuxwebtool.terminalTabs') || '[]');
    return Array.isArray(value)
      ? value.filter(t => t && typeof t.sessionId === 'string' && typeof t.id === 'string').slice(0, 16).map(t => ({
        id: t.id,
        title: t.title,
        sessionId: t.sessionId,
        workingDirectory: sanitizeRestoredTerminalDirectory(t.workingDirectory, t.target) || undefined,
        directoryRequest: t.directoryRequest,
        target: normalizeTerminalTarget(t.target),
      }))
      : [];
  } catch { return []; }
}
export function saveTerminalTabs(tabs) {
  try {
    sessionStorage.setItem('linuxwebtool.terminalTabs', JSON.stringify((Array.isArray(tabs) ? tabs : []).map(t => ({
      id: t.id, title: t.title, sessionId: t.sessionId, workingDirectory: t.workingDirectory, directoryRequest: t.directoryRequest,
      target: normalizeTerminalTarget(t.target),
    }))));
  } catch { /* Session storage can be disabled by the browser. */ }
}
const TERMINAL_SEQUENCE_KEY = 'linuxwebtool.terminalSequences';
function readTerminalSequenceMap() {
  try {
    const value = JSON.parse(sessionStorage.getItem(TERMINAL_SEQUENCE_KEY) || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}
export function readTerminalLastSequence(sessionId) {
  if (!sessionId) return 0;
  const value = Number(readTerminalSequenceMap()[sessionId]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}
export function saveTerminalLastSequence(sessionId, sequence) {
  const value = Number(sequence);
  if (!sessionId || !Number.isFinite(value) || value < 0) return false;
  try {
    const map = readTerminalSequenceMap();
    map[sessionId] = Math.floor(value);
    for (const key of Object.keys(map).slice(0, -32)) delete map[key];
    sessionStorage.setItem(TERMINAL_SEQUENCE_KEY, JSON.stringify(map));
    return true;
  } catch { return false; }
}
export function clearTerminalLastSequence(sessionId) {
  if (!sessionId) return false;
  try {
    const map = readTerminalSequenceMap();
    if (!(sessionId in map)) return true;
    delete map[sessionId];
    sessionStorage.setItem(TERMINAL_SEQUENCE_KEY, JSON.stringify(map));
    return true;
  } catch { return false; }
}
let sessionExpiredListener = null;
export function onSessionExpired(listener) {
  sessionExpiredListener = listener;
}
function clearSession() {
  try {
    localStorage.removeItem(LS_KEYS.user);
  } catch { /* ignore */ }
  if (typeof sessionExpiredListener === 'function') {
    try {
      sessionExpiredListener();
    } catch { /* ignore */ }
  }
}
/** @param {string} url @param {HttpRequestOptions} [options={}] @returns {Promise<HttpResult>} 始终 resolve 为 { ok, data, status, message } 信封。 */
export async function http(url, {
  method = 'GET',
  params,
  body,
  timeoutMs = 0,
  signal = null,
  suppressErrorToast = false,
  skipUnauthorizedRedirect = false,
} = {}) {
  const headers = { Accept: 'application/json' };
  const activeNode = getActiveNodeRoute();
  const proxied = isProxiedRequest(url, activeNode);
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json; charset=utf-8';
    payload = JSON.stringify(body);
  }
  const controller = timeoutMs > 0 ? new AbortController() : null;
  let abortCause = '';
  const timeout = controller ? setTimeout(() => { if (!abortCause) abortCause = 'timeout'; controller.abort(); }, timeoutMs) : null;
  // 外部 AbortSignal 与超时控制器合并：取消能立即中断请求，超时仍受 timeoutMs 约束。
  const relayAbort = controller && signal ? () => { if (!abortCause) abortCause = 'external'; try { controller.abort(); } catch { /* ignore */ } } : null;
  if (relayAbort) { if (signal.aborted) relayAbort(); else signal.addEventListener?.('abort', relayAbort, { once: true }); }
  let response, text;
  try {
    response = await fetch(buildUrl(url, params, activeNode), {
      method, headers, body: payload, credentials: 'same-origin',
      ...(controller ? { signal: controller.signal } : signal ? { signal } : {}),
      ...(method === 'GET' ? { cache: 'no-store' } : {}),
    });
    text = await response.text();
  } catch (error) {
    const externallyAborted = abortCause === 'external' || (Boolean(signal?.aborted) && abortCause !== 'timeout') || (!controller && error?.name === 'AbortError');
    if (externallyAborted) return { ok: false, status: 0, data: null, aborted: true, message: '' };
    const timedOut = abortCause === 'timeout' || Boolean(controller?.signal.aborted);
    const message = timedOut ? '请求超时，请检查服务状态后重试' : '网络请求失败，请检查服务是否可达';
    if (!suppressErrorToast) toast.error(message);
    return { ok: false, status: 0, data: null, message, ...(timedOut ? { timedOut: true } : {}) };
  } finally {
    if (timeout !== null) clearTimeout(timeout);
    if (relayAbort) signal?.removeEventListener?.('abort', relayAbort);
  }
  const contentType = response.headers.get('content-type') || '';
  let data = null;
  let parsedJson = true;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    parsedJson = false;
    data = text;
  }
  if (response.status === 401) {
    clearSession();
    if (!skipUnauthorizedRedirect) {
      if (typeof window !== 'undefined' && !window.location.hash.startsWith('#/login')) {
        window.location.hash = '#/login';
      }
      if (!suppressErrorToast) toast.error('登录已失效，请重新登录');
    }
    const msg = (data && (data.message || data.Message)) || '未授权';
    return { ok: false, status: 401, data, message: msg };
  }
  if (!response.ok) {
    const normalized = localizeErrorPayload(data, response.status);
    let message = describeApiError(normalized, response.status);
    if (proxied && (response.status === 502 || response.status === 503 || response.status === 504 || isNodeMissingResponse(response.status, normalized))) {
      message = describeRemoteProxyFailure(activeNode, response.status, normalized, message);
    }
    if (!suppressErrorToast) toast.error(message);
    return { ok: false, status: response.status, data: normalized, message };
  }
  if (response.status === 204) return { ok: true, status: 204, data: null };
  // 2xx 也必须是 JSON；未知 API 被旧服务的 SPA fallback 接管时，不能把 index.html 当业务数据。
  if (!parsedJson || !contentType.toLowerCase().includes('application/json')) {
    const message = '服务器返回了非 JSON 响应，请确认服务版本与 API 地址一致';
    if (!suppressErrorToast) toast.error(message);
    return { ok: false, status: response.status, data: null, message };
  }
  return { ok: true, status: response.status, data };
}

/** @param {string} url @param {Omit<HttpRequestOptions, 'method'>} [options={}] @returns {Promise<HttpResult>} */
export async function httpGet(url, options = {}) {
  return http(url, { ...options, method: 'GET' });
}

/** @param {string} url @param {*} [body=undefined] @param {Omit<HttpRequestOptions, 'method'|'body'>} [options={}] @returns {Promise<HttpResult>} */
export async function httpPost(url, body = undefined, options = {}) {
  return http(url, { ...options, method: 'POST', body });
}

/** @param {string} url @param {*} body @param {{ onEvent?: (eventType: string, data: *) => void, signal?: AbortSignal }} [options={}] @returns {Promise<StreamPostResult>} */
export async function streamPost(url, body, { onEvent = () => {}, signal } = {}) {
  const headers = { Accept: 'text/event-stream', 'Content-Type': 'application/json; charset=utf-8' };
  let response;
  try {
    response = await fetch(buildUrl(url, null, null), {
      method: 'POST',
      headers,
      body: JSON.stringify(body ?? {}),
      credentials: 'same-origin',
      signal,
      cache: 'no-store',
    });
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') return { ok: false, aborted: true, status: 0 };
    return { ok: false, status: 0, message: '网络请求失败，请检查服务是否可达' };
  }
  if (response.status === 401) {
    clearSession();
    if (typeof window !== 'undefined' && !window.location.hash.startsWith('#/login')) window.location.hash = '#/login';
    return { ok: false, status: 401, message: '未授权' };
  }
  if (!response.ok || !response.body) {
    let data = null;
    try { data = await response.json(); } catch { /* 非 JSON 错误响应 */ }
    return { ok: false, status: response.status, data, message: describeApiError(data, response.status) };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let eventType = 'message';
  let dataLines = [];
  const dispatch = () => {
    if (!dataLines.length) { eventType = 'message'; return; }
    const raw = dataLines.join('\n');
    let data = raw;
    try { data = JSON.parse(raw); } catch { /* 保留原始 data 文本 */ }
    onEvent(eventType, data);
    eventType = 'message';
    dataLines = [];
  };
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done }).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (!line) { dispatch(); continue; }
        if (line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        const valueText = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'event') eventType = valueText || 'message';
        if (field === 'data') dataLines.push(valueText);
      }
      if (done) break;
    }
    if (buffer) { if (buffer.startsWith('data:')) dataLines.push(buffer.slice(5).replace(/^ /, '')); }
    dispatch();
    return { ok: true, status: response.status };
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') return { ok: false, aborted: true, status: response.status };
    return { ok: false, status: response.status, message: '流式请求中断' };
  } finally {
    reader.releaseLock();
  }
}

/// 上传文件（multipart/form-data）。路径经 params 传入；文件走 form，不在 headers。返回与 http 一致的 { ok, data, status, message }。
export async function httpUpload(url, { params, file, onProgress, signal } = {}) {
  const headers = { Accept: 'application/json' };
  const activeNode = getActiveNodeRoute();
  const proxied = isProxiedRequest(url, activeNode);

  if (typeof onProgress === 'function' || signal) {
    const targetUrl = buildUrl(url, params, activeNode);
    return xhrUploadWithProgress({
      targetUrl, file, onProgress, signal, activeNode, proxied,
      onUnauthorized: () => {
        clearSession();
        if (typeof window !== 'undefined' && !window.location.hash.startsWith('#/login')) window.location.hash = '#/login';
      },
      notifyError: (message) => toast.error(message),
    });
  }

  let response;
  try {
    response = await fetch(buildUrl(url, params, activeNode), {
      method: 'POST',
      headers,
      body: form,
      credentials: 'same-origin',
    });
  } catch {
    toast.error('网络请求失败，请检查服务是否可达');
    return { ok: false, status: 0, data: null, message: '网络请求失败' };
  }

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (response.status === 401) {
    clearSession();
    if (typeof window !== 'undefined' && !window.location.hash.startsWith('#/login')) {
      window.location.hash = '#/login';
    }
    toast.error('登录已失效，请重新登录');
    return { ok: false, status: 401, data, message: '未授权' };
  }

  if (!response.ok) {
    let message = (data && (data.message || data.Message)) || `上传失败（${response.status}）`;
    if (proxied && (response.status === 502 || response.status === 503 || response.status === 504 || isNodeMissingResponse(response.status, data))) {
      message = describeRemoteProxyFailure(activeNode, response.status, data, message);
    }
    toast.error(message);
    return { ok: false, status: response.status, data, message };
  }
  return { ok: true, status: response.status, data };
}

/// 下载文件（Blob）。从 Content-Disposition 解析文件名并触发浏览器下载。返回 { ok, blob, filename, data }；失败 { ok:false }。
export async function httpDownload(url, { params } = {}) {
  const headers = { Accept: 'application/json' };
  const activeNode = getActiveNodeRoute();
  const proxied = isProxiedRequest(url, activeNode);

  let response;
  try {
    response = await fetch(buildUrl(url, params, activeNode), {
      headers,
      credentials: 'same-origin',
    });
  } catch {
    toast.error('网络请求失败，请检查服务是否可达');
    return { ok: false, status: 0, blob: null, filename: '', data: null, message: '网络请求失败' };
  }

  if (response.status === 401) {
    clearSession();
    if (typeof window !== 'undefined' && !window.location.hash.startsWith('#/login')) {
      window.location.hash = '#/login';
    }
    toast.error('登录已失效，请重新登录');
    return { ok: false, status: 401, blob: null, filename: '', data: null, message: '未授权' };
  }

  if (!response.ok) {
    let data = null;
    try { data = await response.json(); } catch { /* 非 JSON */ }
    let message = (data && (data.message || data.Message)) || `下载失败（${response.status}）`;
    if (proxied && (response.status === 502 || response.status === 503 || response.status === 504 || isNodeMissingResponse(response.status, data))) {
      message = describeRemoteProxyFailure(activeNode, response.status, data, message);
    }
    toast.error(message);
    return { ok: false, status: response.status, blob: null, filename: '', data, message };
  }

  const blob = await response.blob();
  const filename = parseFilename(response.headers.get('Content-Disposition')) || 'download';
  triggerDownload(blob, filename);
  return { ok: true, status: response.status, blob, filename, data: null };
}

function parseFilename(disposition) {
  if (!disposition) return '';
  const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
  if (utf8) return decodeURIComponent(utf8[1].trim());
  const plain = /filename="?([^";]+)"?/i.exec(disposition);
  return plain ? plain[1].trim() : '';
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

export function downloadBlob(blob, filename = 'download') {
  if (!blob) return { ok: false, message: '无可下载内容' };
  triggerDownload(blob, filename);
  return { ok: true, blob, filename };
}

export function readEnhancerPrefs(key) {
  try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : null; } catch { return null; }
}
export function writeEnhancerPrefs(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; }
}
export async function fetchTextAsset(url) {
  if (!url) return '';
  try {
    const response = await fetch(buildUrl(url), { credentials: 'same-origin' });
    return response.ok ? await response.text() : '';
  } catch { return ''; }
}
