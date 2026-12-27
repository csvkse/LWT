// SSE 连接生命周期：EventSource 订阅、心跳看门狗与指数退避重连。
import { RECONNECT_DELAYS, SSE_EVENT_TYPES, buildEventsUrl } from './protocol.js';

export function createSseLink({ options, timers, tabId, state, emit, onRaw }) {
  let active = null;
  let reconnectTimer = null;
  let heartbeatTimer = null;

  function resetHeartbeat() {
    if (!active || !options.heartbeatTimeoutMs) return;
    if (heartbeatTimer !== null) timers.clearTimeout(heartbeatTimer);
    heartbeatTimer = timers.setTimeout(() => {
      heartbeatTimer = null;
      if (!active || active.manual) return;
      state.connected = false;
      state.offline = true;
      emit('connection', { status: 'heartbeat_timeout' });
      closeSource(active);
      scheduleReconnect(active);
    }, options.heartbeatTimeoutMs);
  }

  function closeSource(target) {
    if (!target) return;
    if (target.es) {
      try { target.es.onopen = null; target.es.onerror = null; } catch { /* ignore */ }
      try { target.es.close?.(); } catch { /* ignore */ }
      target.es = null;
    }
  }

  function scheduleReconnect(target) {
    if (!target || target.manual || reconnectTimer !== null) return;
    const delays = Array.isArray(options.reconnectDelays) && options.reconnectDelays.length ? options.reconnectDelays : RECONNECT_DELAYS;
    const delay = delays[Math.min(target.attempt, delays.length - 1)];
    target.attempt += 1;
    emit('connection', { status: 'reconnecting', delay, attempt: target.attempt });
    reconnectTimer = timers.setTimeout(() => {
      reconnectTimer = null;
      if (!active || active !== target || target.manual) return;
      openSource(target);
    }, delay);
  }

  function openSource(target) {
    const EventSourceImpl = target.EventSourceImpl || options.EventSourceImpl || (typeof globalThis !== 'undefined' ? globalThis.EventSource : null);
    if (typeof EventSourceImpl !== 'function') {
      state.offline = true;
      emit('connection', { status: 'unsupported', message: 'EventSource is unavailable' });
      return;
    }
    let source;
    try {
      source = new EventSourceImpl(buildEventsUrl(target.sessionId, tabId) + (options.delivery === false ? '' : '&delivery=1'));
    } catch {
      state.offline = true;
      scheduleReconnect(target);
      return;
    }
    target.es = source;
    source.onopen = () => {
      if (active !== target || target.manual || target.es !== source) return;
      target.attempt = 0;
      state.connected = true;
      state.offline = false;
      emit('connection', { status: 'connected' });
      resetHeartbeat();
    };
    source.onerror = () => {
      if (active !== target || target.manual || target.es !== source) return;
      state.connected = false;
      state.offline = true;
      emit('connection', { status: 'disconnected' });
      closeSource(target);
      scheduleReconnect(target);
    };
    const deliver = (messageEvent) => {
      if (active !== target || target.manual || target.es !== source) return;
      resetHeartbeat();
      onRaw(messageEvent?.data);
    };
    source.onmessage = deliver;
    if (typeof source.addEventListener === 'function') {
      for (const type of SSE_EVENT_TYPES) source.addEventListener(type, deliver);
    }
  }

  function connect(sessionId, handlers = {}, connectOptions = {}) {
    close();
    active = { sessionId, handlers, attempt: 0, manual: false, es: null, EventSourceImpl: connectOptions.EventSourceImpl };
    openSource(active);
    return active;
  }

  function close() {
    if (active) active.manual = true;
    if (reconnectTimer !== null) {
      timers.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (heartbeatTimer !== null) {
      timers.clearTimeout(heartbeatTimer);
      heartbeatTimer = null;
    }
    closeSource(active);
    active = null;
    state.connected = false;
  }

  return {
    connect,
    close,
    getHandlers: () => active?.handlers || null,
    getActive: () => active,
  };
}
