// 唯一请求层：统一 { ok, data, status, message } 返回结构 + Bearer 头 + 自动错误提示。
// localStorage 仅本文件与 store/auth.js 允许访问（前端架构门禁 rule FE-STORAGE）。
import { LS_KEYS, getActiveNodeRoute } from '../config.js';
import { toast } from '../store/toast.js';
import { auth } from '../store/auth.js';
import { describeApiError, describeRemoteProxyFailure, isNodeMissingResponse, localizeErrorPayload } from './requestErrors.js';
import { buildUrl, isProxiedRequest } from './requestUrl.js';
import { normalizeTerminalTarget, sanitizeRestoredTerminalDirectory } from '../utils/terminalLocation.js';
export { describeApiError } from './requestErrors.js';

export function readUiStorage(key, fallback = null) {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function writeUiStorage(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function removeUiStorage(key) {
  try {
    localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function buildAuthorizedUrl(apiPath, params = {}) {
  return buildUrl(apiPath, { ...(params || {}), token: auth.token || undefined });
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

let tokenRenewedListener = null;

export function onTokenRenewed(listener) {
  tokenRenewedListener = listener;
}

function inspectRenewedToken(response) {
  if (!response || !response.headers || response.status === 401) return;
  const renewed = response.headers.get('x-renewed-token');
  if (renewed) {
    localStorage.setItem(LS_KEYS.token, renewed);
    if (typeof tokenRenewedListener === 'function') {
      try {
        tokenRenewedListener(renewed);
      } catch { /* ignore */ }
    }
  }
}

function clearSession() {
  localStorage.removeItem(LS_KEYS.token);
  localStorage.removeItem(LS_KEYS.user);
}

export async function http(url, { method = 'GET', params, body, timeoutMs = 0, suppressErrorToast = false } = {}) {
  const headers = { Accept: 'application/json' };
  const token = localStorage.getItem(LS_KEYS.token);
  const activeNode = getActiveNodeRoute();
  const proxied = isProxiedRequest(url, activeNode);
  if (token) headers.Authorization = `Bearer ${token}`;

  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json; charset=utf-8';
    payload = JSON.stringify(body);
  }

  const controller = timeoutMs > 0 ? new AbortController() : null;
  const timeout = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  let response;
  let text;
  try {
      response = await fetch(buildUrl(url, params, activeNode), {
        method,
        headers,
        body: payload,
        ...(controller ? { signal: controller.signal } : {}),
        ...(method === 'GET' ? { cache: 'no-store' } : {}),
      });
    // Keep the deadline active while consuming the body as well as waiting for headers.
    text = await response.text();
  } catch {
    const message = controller?.signal.aborted
      ? '请求超时，请检查服务状态后重试'
      : '网络请求失败，请检查服务是否可达';
    if (!suppressErrorToast) toast.error(message);
    return { ok: false, status: 0, data: null, message };
  } finally {
    if (timeout !== null) clearTimeout(timeout);
  }

  inspectRenewedToken(response);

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
    if (!window.location.hash.startsWith('#/login')) {
      window.location.hash = '#/login';
    }
    toast.error('登录已失效，请重新登录');
    return { ok: false, status: 401, data, message: '未授权' };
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

export async function httpGet(url, options = {}) {
  return http(url, { ...options, method: 'GET' });
}

export async function httpPost(url, body = undefined, options = {}) {
  return http(url, { ...options, method: 'POST', body });
}

export async function streamPost(url, body, { onEvent = () => {}, signal } = {}) {
  const headers = { Accept: 'text/event-stream', 'Content-Type': 'application/json; charset=utf-8' };
  const token = localStorage.getItem(LS_KEYS.token);
  if (token) headers.Authorization = `Bearer ${token}`;
  let response;
  try {
    response = await fetch(buildUrl(url, null, null), { method: 'POST', headers, body: JSON.stringify(body ?? {}), signal, cache: 'no-store' });
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') return { ok: false, aborted: true, status: 0 };
    return { ok: false, status: 0, message: '网络请求失败，请检查服务是否可达' };
  }
  inspectRenewedToken(response);
  if (response.status === 401) {
    clearSession();
    if (!window.location.hash.startsWith('#/login')) window.location.hash = '#/login';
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
export async function httpUpload(url, { params, file } = {}) {
  const headers = { Accept: 'application/json' };
  const token = localStorage.getItem(LS_KEYS.token);
  if (token) headers.Authorization = `Bearer ${token}`;
  const activeNode = getActiveNodeRoute();
  const proxied = isProxiedRequest(url, activeNode);

  const form = new FormData();
  form.append('file', file);

  let response;
  try {
    response = await fetch(buildUrl(url, params, activeNode), { method: 'POST', headers, body: form });
  } catch {
    toast.error('网络请求失败，请检查服务是否可达');
    return { ok: false, status: 0, data: null, message: '网络请求失败' };
  }

  inspectRenewedToken(response);

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (response.status === 401) {
    clearSession();
    if (!window.location.hash.startsWith('#/login')) {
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
  const token = localStorage.getItem(LS_KEYS.token);
  if (token) headers.Authorization = `Bearer ${token}`;
  const activeNode = getActiveNodeRoute();
  const proxied = isProxiedRequest(url, activeNode);

  let response;
  try {
    response = await fetch(buildUrl(url, params, activeNode), { headers });
  } catch {
    toast.error('网络请求失败，请检查服务是否可达');
    return { ok: false, status: 0, blob: null, filename: '', data: null, message: '网络请求失败' };
  }

  inspectRenewedToken(response);

  if (response.status === 401) {
    clearSession();
    if (!window.location.hash.startsWith('#/login')) {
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

/// 工作台增强偏好读写垫片（localStorage 白名单集中在本文件，供 utils/workbenchEnhancer.js 调用）。
export function readEnhancerPrefs(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function writeEnhancerPrefs(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

/// 轻量静态文本资产读取（自定义 CSS/JS 等）；失败或空响应一律返回空串，由调用方静默降级。
export async function fetchTextAsset(url) {
  if (!url) return '';
  try {
    const response = await fetch(buildUrl(url), { credentials: 'include' });
    if (!response.ok) return '';
    return await response.text();
  } catch {
    return '';
  }
}
