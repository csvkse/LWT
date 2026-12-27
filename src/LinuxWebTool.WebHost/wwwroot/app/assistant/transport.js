// ui-assistant HTTP + SSE 客户端：tabId 租约、审批绑定、本地工具执行与断线重连。
import { createBackend } from './backend.js';
import { createUiRegistry } from './registry.js';
import {
  ERROR_CODES, isValidMode, RISK, evaluatePolicy, redactString, sanitizeValue, truncateString,
} from './policy.js';
import {
  buildEventsUrl, defaultRequest, parseEventEnvelope, pluginBaseUrl, pluginEndpoint,
} from './protocol.js';
import { createSseLink } from './sse-link.js';
import { createDeliveryTracker } from './transport-delivery.js';
import { createSessionOps } from './transport-session-ops.js';

export { buildEventsUrl, parseEventEnvelope, pluginBaseUrl };

const UI_RISKS = Object.freeze({
  'ui.get_route': RISK.R0, 'ui.snapshot': RISK.R0, 'ui.wait_for': RISK.R0, 'ui.navigate': RISK.R1,
  'ui.click': RISK.R1, 'ui.fill': RISK.R1, 'ui.select': RISK.R1, 'ui.scroll': RISK.R1,
});

function makeTabId() { return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`; }

export function createTransport(options = {}) {
  const request = typeof options.request === 'function' ? options.request : defaultRequest;
  const tabId = String(options.tabId || makeTabId());
  const timers = {
    setTimeout: options.setTimeout || ((fn, ms) => setTimeout(fn, ms)),
    clearTimeout: options.clearTimeout || ((id) => clearTimeout(id)),
  };
  const state = {
    sessionId: null, session: null, state: null,
    mode: isValidMode(options.mode) ? options.mode : 'read_only',
    allowR3: Boolean(options.allowR3), connected: false, offline: false, lastError: null,
  };
  const approvalBindings = new Map();
  const pendingCalls = new Map();
  const cancelledCalls = new Set();
  let link = null;
  let registryInstance = null;
  let backendInstance = null;

  const getMode = typeof options.getMode === 'function' ? options.getMode : () => state.mode;
  const getAllowR3 = typeof options.getAllowR3 === 'function' ? options.getAllowR3 : () => state.allowR3;

  function emit(type, payload) {
    const handlers = link?.getHandlers() || options.handlers || {};
    try { handlers[type]?.(payload); } catch { /* ignore */ }
    try { handlers.onEvent?.(type, payload); } catch { /* ignore */ }
    try { options.onEvent?.(type, payload); } catch { /* ignore */ }
  }

  async function call(pluginUrl, requestOptions = {}) {
    try {
      const result = await request(pluginUrl, requestOptions);
      if (result && result.ok === false) {
        state.lastError = { code: result.data?.error?.code || 'REQUEST_FAILED', message: result.message || 'request failed' };
      }
      return result;
    } catch (error) {
      state.lastError = { code: ERROR_CODES.INTERNAL_ERROR, message: redactString(error?.message || String(error)) };
      return { ok: false, status: 0, data: null, message: state.lastError.message };
    }
  }

  function sessionUrl(sessionId, ...rest) {
    return pluginEndpoint('api', 'sessions', encodeURIComponent(sessionId), ...rest);
  }

  function withClientQuery(path, extra = {}) {
    const params = new URLSearchParams();
    params.set('clientId', tabId);
    for (const [key, value] of Object.entries(extra)) {
      if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
    }
    return `${path}?${params.toString()}`;
  }

  function adoptSession(session) {
    if (!session || typeof session !== 'object') return;
    state.session = session;
    if (session.sessionId) state.sessionId = session.sessionId;
    if (isValidMode(session.mode)) state.mode = session.mode;
    if (session.state) state.state = session.state;
  }

  async function createSession({ mode, title } = {}) {
    const body = { clientId: tabId };
    if (isValidMode(mode)) body.mode = mode;
    if (title) body.title = title;
    const result = await call(pluginEndpoint('api', 'sessions'), { method: 'POST', body });
    if (result?.ok && result.data) adoptSession(result.data);
    return result;
  }
  async function getSession(sessionId = state.sessionId) { return call(withClientQuery(sessionUrl(sessionId), {}), { method: 'GET' }); }
  const ops = createSessionOps({ call, sessionUrl, withClientQuery, tabId, options });
  async function setMode(sessionId, mode) {
    if (!isValidMode(mode)) return { ok: false, status: 400, data: null, message: 'invalid mode' };
    const result = await call(sessionUrl(sessionId, 'mode'), { method: 'PUT', body: { clientId: tabId, mode } });
    if (result?.ok) state.mode = mode;
    return result;
  }
  async function takeover(sessionId = state.sessionId) {
    const result = await call(sessionUrl(sessionId, 'takeover'), { method: 'POST', body: { clientId: tabId } });
    if (result?.ok && result.data) adoptSession(result.data);
    return result;
  }
  function inlineAttachment(att) {
    if (!att || typeof att !== 'object') return null;
    if (att.kind === 'image') {
      const dataUrl = att.dataUrl || (att.data && att.mime ? `data:${att.mime};base64,${att.data}` : '');
      const out = { kind: 'image', name: att.name || 'image', mime: att.mime || 'image/png' };
      if (dataUrl) out.dataUrl = dataUrl;
      if (att.attachmentId) out.attachmentId = att.attachmentId;
      return out.dataUrl || out.attachmentId ? out : null;
    }
    if (att.kind === 'text') {
      const out = { kind: 'text', name: att.name || 'attachment.txt', mime: att.mime || 'text/plain' };
      if (typeof att.text === 'string') out.text = att.text;
      if (att.attachmentId) out.attachmentId = att.attachmentId;
      return out.text !== undefined || out.attachmentId ? out : null;
    }
    return null;
  }
  async function sendMessage(sessionId, text, page, attachments) {
    const body = { clientId: tabId, text: String(text ?? '') };
    if (page && typeof page === 'object') body.page = { route: String(page.route || ''), title: String(page.title || '') };
    if (Array.isArray(attachments)) {
      const inline = attachments.map(inlineAttachment).filter(Boolean);
      if (inline.length) body.attachments = inline;
    } else if (attachments && typeof attachments === 'object') {
      if (Array.isArray(attachments.attachmentIds) && attachments.attachmentIds.length) body.attachmentIds = attachments.attachmentIds.map((id) => String(id));
      if (Array.isArray(attachments.attachments) && attachments.attachments.length) {
        const inline = attachments.attachments.map(inlineAttachment).filter(Boolean);
        if (inline.length) body.attachments = inline;
      }
    }
    return call(sessionUrl(sessionId, 'messages'), { method: 'POST', body });
  }
  async function submitToolResult(sessionId, payload) { return call(sessionUrl(sessionId, 'tool-results'), { method: 'POST', body: { clientId: tabId, ...payload }, timeoutMs: 3000, suppressErrorToast: true }); }

  async function submitApproval(sessionId, approvalId, payload) {
    const body = {
      clientId: tabId,
      callId: payload.callId,
      argsHash: payload.argsHash,
      approved: Boolean(payload.approved),
    };
    if (payload.strongConfirm !== undefined) body.strongConfirm = Boolean(payload.strongConfirm);
    if (payload.reason) body.reason = String(payload.reason);
    return call(sessionUrl(sessionId, 'approvals', encodeURIComponent(approvalId)), { method: 'POST', body });
  }

  async function getStatus() { return call(pluginEndpoint('api', 'status'), { method: 'GET' }); }
  async function getConfig() { return call(pluginEndpoint('api', 'config'), { method: 'GET' }); }
  async function listSessions(limit = 20) {
    const base = pluginEndpoint('api', 'sessions');
    const n = Number(limit);
    const query = Number.isFinite(n) && n > 0 ? `?limit=${Math.trunc(Math.min(100, n))}` : '';
    return call(`${base}${query}`, { method: 'GET' });
  }
  async function getHistory(sessionId = state.sessionId) { return call(withClientQuery(sessionUrl(sessionId, 'history'), {}), { method: 'GET' }); }
  async function cancelTurn(sessionId = state.sessionId) { return call(sessionUrl(sessionId, 'cancel-turn'), { method: 'POST', body: { clientId: tabId } }); }

  function inferRisk(name) {
    if (UI_RISKS[name]) return UI_RISKS[name];
    if (!backendInstance) backendInstance = createBackend({ request });
    try { return backendInstance.riskOf(name) || RISK.R3; } catch { return RISK.R3; }
  }

  function executeDefault(name, args) {
    if (name.startsWith('ui.')) {
      if (!registryInstance) registryInstance = createUiRegistry(options.registryOptions || {});
      return registryInstance.execute(name, args);
    }
    if (!backendInstance) backendInstance = createBackend(options.backendOptions || {});
    return backendInstance.execute(name, args, { enforcePolicy: false });
  }

  const delivery = createDeliveryTracker({ call, sessionUrl, withClientQuery, submitToolResult });

  async function postToolResult(event, ok, data, error, meta) {
    const { sessionId, callId, deliveryId } = event;
    const body = { clientId: tabId, callId, ok: Boolean(ok) };
    if (deliveryId) body.deliveryId = deliveryId;
    if (data !== undefined) body.data = data;
    if (error) body.error = { code: String(error.code || ERROR_CODES.INTERNAL_ERROR), message: truncateString(redactString(String(error.message || '')), 300) };
    if (meta && typeof meta === 'object') body.meta = meta;
    const result = await delivery.sendAndConfirm(event, body, ok, data, error);
    if (!event.probe && sessionId === state.sessionId) emit('tool_result', { callId, ...result });
    return result;
  }

  function sanityData(data) {
    if (data === undefined) return null;
    return sanitizeValue(data, {
      maxDepth: options.maxDepth ?? 6,
      maxArray: options.maxArray ?? 200,
      maxString: options.maxString ?? 2000,
    });
  }

  async function runToolRequest(event) {
    const sessionId = event.sessionId || state.sessionId;
    const callId = event.callId;
    const name = event.name;
    delivery.trace(event, 'received');
    if (event.deliveryId) {
      const seen = await delivery.ackReceived(sessionId, event);
      if (!seen.ok || sessionId !== state.sessionId || cancelledCalls.has(callId)) {
        delivery.trace(event, 'not_executed', seen.status);
        return { ok: false, error: { code: 'DELIVERY_REVOKED' } };
      }
    }
    if (!event.probe) emit('tool_request', event);
    const args = event.arguments && typeof event.arguments === 'object' && !Array.isArray(event.arguments) ? event.arguments : {};
    const risk = event.risk || inferRisk(name);
    const binding = (event.approvalId && approvalBindings.get(event.approvalId)) || approvalBindings.get(`call:${callId}`) || null;
    const argsHash = event.argsHash || binding?.argsHash;
    const decision = evaluatePolicy({
      risk,
      mode: getMode(),
      allowR3: getAllowR3(),
      approvalId: event.approvalId,
      argsHash,
      callId,
      expectedArgsHash: binding?.argsHash,
      expectedCallId: binding?.callId,
      autoApproved: Boolean(event.autoApproved),
    });
    if (!decision.allowed) {

      emit('policy_denied', { callId, name, decision });
      return postToolResult(event, false, undefined, { code: decision.code, message: decision.reason }, { risk, deniedBy: 'client_policy' });
    }
    if (event.approvalId) approvalBindings.delete(event.approvalId);

    const budget = Number.isFinite(Number(event.deadlineMs))
      ? Math.max(100, Math.min(60000, Math.trunc(Number(event.deadlineMs))))
      : (options.toolTimeoutMs || 30000);
    const remaining = event.deliveryId && event.expiresAtMs ? Math.min(budget, event.expiresAtMs - Date.now()) : budget;
    if (remaining <= 0) return postToolResult(event, false, undefined, { code: ERROR_CODES.TOOL_TIMEOUT, message: '请求已过期，未执行' });
    const timeoutMs = event.deliveryId ? remaining - Math.min(2000, Math.floor(remaining / 4)) : remaining;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const cancellation = {};
    const cancelPromise = new Promise((resolve) => { cancellation.resolve = resolve; });
    pendingCalls.set(callId, { cancellation, controller });
    let timer = null;
    const timeoutPromise = new Promise((resolve) => {
      timer = timers.setTimeout(() => {
        try { controller?.abort?.(); } catch { /* ignore */ }
        resolve({ ok: false, error: { code: ERROR_CODES.TOOL_TIMEOUT, message: 'tool execution timed out' } });
      }, timeoutMs);
    });
    const executor = typeof options.executeTool === 'function' ? options.executeTool : executeDefault;
    let result;
    try {
      const context = { callId, signal: controller?.signal };
      result = await Promise.race([
        Promise.resolve().then(() => executor(name, args, context)),
        timeoutPromise,
        cancelPromise,
      ]);
    } catch (error) {
      result = { ok: false, error: { code: ERROR_CODES.INTERNAL_ERROR, message: error?.message || String(error) } };
    } finally {
      if (timer !== null) timers.clearTimeout(timer);
      pendingCalls.delete(callId);
    }
    if (cancelledCalls.has(callId)) {
      cancelledCalls.delete(callId);
      result = { ok: false, error: { code: ERROR_CODES.CANCELLED, message: 'tool cancelled by runtime' } };
    }
    if (!result || typeof result !== 'object') result = { ok: false, error: { code: ERROR_CODES.INTERNAL_ERROR, message: 'empty tool result' } };
    return result.ok
      ? postToolResult(event, true, sanityData(result.data), undefined, result.meta)
      : postToolResult(event, false, undefined, result.error || { code: ERROR_CODES.INTERNAL_ERROR, message: 'tool failed' }, result.meta);
  }

  async function handleEvent(event) {
    if (!event || typeof event !== 'object' || typeof event.type !== 'string') {
      return { ok: false, error: { code: 'INVALID_EVENT', message: 'event must be an object with type' } };
    }
    if (event.sessionId && state.sessionId && event.sessionId !== state.sessionId) {
      emit('protocol_error', { code: ERROR_CODES.SESSION_LOCKED, message: 'event sessionId mismatch' });
      return { ok: false, error: { code: ERROR_CODES.SESSION_LOCKED, message: 'event sessionId mismatch' } };
    }
    switch (event.type) {
      case 'hello':
        adoptSession(event.session || { sessionId: event.sessionId });
        emit('hello', event);
        return { ok: true };
      case 'state':
        state.state = event.state;
        if (state.session) state.session.state = event.state;
        emit('state', event);
        return { ok: true };
      case 'phase': case 'thinking_delta': case 'assistant_delta': case 'turn_completed': case 'turn_end':
      case 'turn_cancelled': case 'tool_result': case 'context_usage': case 'context_compacted':
      case 'context_compact_failed': case 'error':
        emit(event.type, event);
        return { ok: true };
      case 'approval_request': {
        const binding = { approvalId: event.approvalId, callId: event.callId, argsHash: event.argsHash, risk: event.risk };
        approvalBindings.set(event.approvalId, binding);
        approvalBindings.set(`call:${event.callId}`, binding);
        emit('approval_request', event);
        return { ok: true };
      }
      case 'approval_resolved': {
        const binding = approvalBindings.get(event.approvalId);
        if (event.status && event.status !== 'approved') approvalBindings.delete(event.approvalId);
        if (binding && event.status !== 'approved') approvalBindings.delete(`call:${binding.callId}`);
        emit('approval_resolved', event);
        return { ok: true };
      }
      case 'cancel_tool': {
        cancelledCalls.add(event.callId);
        const pending = pendingCalls.get(event.callId);
        if (pending) {
          try { pending.controller?.abort?.(); } catch { /* ignore */ }
          pending.cancellation.resolve({ ok: false, error: { code: ERROR_CODES.CANCELLED, message: event.reason || 'cancelled' } });
        }
        emit('cancel_tool', event);
        return { ok: true };
      }
      case 'cancelled':
        emit('cancelled', event);
        return { ok: true };
      case 'tool_request': {
        if (event.controller && event.controller !== tabId) return { ok: false, error: { code: 'SESSION_LOCKED' } };
        const sessionId = event.sessionId || state.sessionId;
        return delivery.dedupe(sessionId, event, () => runToolRequest({ ...event, sessionId }));
      }
      default:
        return { ok: false, error: { code: 'INVALID_EVENT', message: 'unhandled event type' } };
    }
  }

  function processRaw(raw) {
    const parsed = parseEventEnvelope(raw, state.sessionId || '');
    if (!parsed.ok) {
      emit('protocol_error', parsed.error);
      return Promise.resolve(parsed);
    }
    return handleEvent(parsed.event);
  }

  function connectEvents(sessionId, handlers = {}, connectOptions = {}) {
    state.sessionId = sessionId;
    return link.connect(sessionId, handlers, connectOptions);
  }

  function closeEvents() { link?.close(); }

  function close() {
    closeEvents();
    for (const [callId, pending] of pendingCalls.entries()) {
      try { pending.controller?.abort?.(); } catch { /* ignore */ }
      pending.cancellation.resolve({ ok: false, error: { code: ERROR_CODES.CANCELLED, message: 'transport closed' } });
      pendingCalls.delete(callId);
    }
  }

  link = createSseLink({
    options,
    timers,
    tabId,
    state,
    emit,
    onRaw: processRaw,
  });

  return {
    tabId,
    getDiagnostics: () => delivery.getDiagnostics(),
    getState: () => ({ ...state }),
    createSession,
    getSession,
    ...ops,
    setMode,
    takeover,
    sendMessage,
    submitToolResult,
    submitApproval,
    getStatus,
    getConfig,
    listSessions,
    getHistory,
    cancelTurn,
    connectEvents,
    closeEvents,
    close,
    handleEvent,
    processRaw,
    getMode: () => getMode(),
    setAllowR3: (value) => { state.allowR3 = Boolean(value); },
  };
}
