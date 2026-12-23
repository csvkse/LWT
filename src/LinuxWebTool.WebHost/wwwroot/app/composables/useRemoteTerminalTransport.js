import { ref, onBeforeUnmount } from 'vue';
import { createLatencyProbe } from '../utils/terminalLatency.js';
import {
  clampTerminalSize,
  encodeInputFrame,
  encodePingFrame,
  encodeResizeFrame,
  parseServerFrame,
  describeTerminalCloseCode,
  shouldAutoReconnect,
  reconnectDelayForAttempt,
} from '../utils/remoteTerminalProtocol.js';

/**
 * 远程终端 WS 传输层：v2 帧协议、ping/pong 延迟探针、resize 节流、断线重连状态机与倒计时。
 * 通过依赖注入（openSession / createSocket / closeSession）保持可单测与零全局状态。
 */
export function useRemoteTerminalTransport(options = {}) {
  const openSession = options.openSession;
  const createSocket = options.createSocket || ((url) => new WebSocket(url));
  const closeSession = options.closeSession || (() => {});
  const onOutput = options.onOutput || (() => {});
  const onStatus = options.onStatus || (() => {});
  const onError = options.onError || (() => {});
  const onClosed = options.onClosed || (() => {});
  const onLatency = options.onLatency || (() => {});
  const setTimeoutFn = options.setTimeoutFn || ((fn, ms) => setTimeout(fn, ms));
  const clearTimeoutFn = options.clearTimeoutFn || ((id) => clearTimeout(id));
  const setIntervalFn = options.setIntervalFn || ((fn, ms) => setInterval(fn, ms));
  const clearIntervalFn = options.clearIntervalFn || ((id) => clearInterval(id));
  const now = options.now || (() => Date.now());
  const resizeThrottleMs = Number(options.resizeThrottleMs) > 0 ? Number(options.resizeThrottleMs) : 120;

  const protocol = ref('v2');
  const latencyState = ref('idle');
  const latencyMs = ref(null);
  const reconnectPending = ref(false);
  const reconnectCountdown = ref(0);
  const autoReconnect = ref(true);

  let socket = null;
  let sessionId = null;
  let generation = 0;
  let manualClose = false;
  let attempt = 0;
  let reconnectTimer = null;
  let countdownTimer = null;
  let resizeTimer = null;
  let pendingResize = null;
  let lastSentResize = null;
  let visibilityHandler = null;

  const latencyProbe = createLatencyProbe({
    send: (payload) => {
      if (socket && socket.readyState === 1) {
        socket.send(encodePingFrame(payload.ts));
        return true;
      }
      return false;
    },
    now,
    setTimeoutFn,
    clearTimeoutFn,
    onUpdate: ({ state, latencyMs: ms }) => {
      latencyState.value = state;
      latencyMs.value = ms;
      onLatency({ state, latencyMs: ms });
    },
  });

  function clearReconnectTimers() {
    if (reconnectTimer != null) { clearTimeoutFn(reconnectTimer); reconnectTimer = null; }
    if (countdownTimer != null) { clearIntervalFn(countdownTimer); countdownTimer = null; }
    reconnectPending.value = false;
    reconnectCountdown.value = 0;
  }

  function clearResizeTimer() {
    if (resizeTimer != null) { clearTimeoutFn(resizeTimer); resizeTimer = null; }
  }

  function detachVisibility() {
    if (visibilityHandler && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', visibilityHandler);
    }
    visibilityHandler = null;
  }

  function attachVisibility() {
    if (typeof document === 'undefined') return;
    visibilityHandler = () => {
      if (document.hidden) latencyProbe.stop();
      else if (socket && socket.readyState === 1) latencyProbe.start();
    };
    document.addEventListener('visibilitychange', visibilityHandler);
  }

  function sendRaw(text) {
    if (!socket || socket.readyState !== 1) return false;
    try {
      socket.send(protocol.value === 'v2' ? encodeInputFrame(text) : String(text));
      return true;
    } catch {
      return false;
    }
  }

  function sendResize(cols, rows) {
    const size = clampTerminalSize(cols, rows);
    pendingResize = size;
    if (resizeTimer != null) return;
    const flush = () => {
      resizeTimer = null;
      const next = pendingResize;
      pendingResize = null;
      if (!next || !socket || socket.readyState !== 1) return;
      if (lastSentResize && lastSentResize.cols === next.cols && lastSentResize.rows === next.rows) return;
      lastSentResize = next;
      try {
        socket.send(protocol.value === 'v2' ? encodeResizeFrame(next.cols, next.rows) : JSON.stringify({ type: 'resize', cols: next.cols, rows: next.rows }));
      } catch { /* ignore */ }
    };
    if (resizeThrottleMs <= 0) { flush(); return; }
    resizeTimer = setTimeoutFn(flush, resizeThrottleMs);
  }

  function scheduleReconnect() {
    clearReconnectTimers();
    if (!autoReconnect.value) return;
    const delay = reconnectDelayForAttempt(attempt);
    attempt += 1;
    reconnectPending.value = true;
    reconnectCountdown.value = Math.max(1, Math.ceil(delay / 1000));
    countdownTimer = setIntervalFn(() => {
      reconnectCountdown.value = Math.max(0, reconnectCountdown.value - 1);
      if (reconnectCountdown.value <= 0) {
        if (countdownTimer != null) { clearIntervalFn(countdownTimer); countdownTimer = null; }
      }
    }, 1000);
    reconnectTimer = setTimeoutFn(() => {
      reconnectTimer = null;
      reconnectPending.value = false;
      reconnectCountdown.value = 0;
      connect({ fromReconnect: true });
    }, delay);
  }

  function teardownSocket({ closeSessionOnServer = true } = {}) {
    clearResizeTimer();
    latencyProbe.stop();
    detachVisibility();
    const ws = socket;
    const sid = sessionId;
    socket = null;
    sessionId = null;
    if (ws) {
      try { ws.close(1000, 'client_closed'); } catch { /* ignore */ }
    }
    if (sid && closeSessionOnServer) {
      try { closeSession(sid); } catch { /* ignore */ }
    }
  }

  async function connect({ fromReconnect = false } = {}) {
    const myGeneration = ++generation;
    manualClose = false;
    if (!fromReconnect) attempt = 0;
    clearReconnectTimers();
    teardownSocket({ closeSessionOnServer: true });
    if (myGeneration !== generation) return;

    onStatus('connecting');
    try {
      const opened = await openSession();
      if (myGeneration !== generation) return;
      if (!opened || !opened.wsUrl) throw new Error('创建远程终端会话失败');
      sessionId = opened.sessionId;
      protocol.value = String(opened.wsUrl).includes('v=2') ? 'v2' : 'v1';
      lastSentResize = null;

      const ws = createSocket(opened.wsUrl);
      socket = ws;

      ws.onopen = () => {
        if (socket !== ws || myGeneration !== generation) return;
        attempt = 0;
        clearReconnectTimers();
        onStatus('connected');
        attachVisibility();
        latencyProbe.start();
        if (pendingResize) sendResize(pendingResize.cols, pendingResize.rows);
        if (typeof opened.onOpen === 'function') opened.onOpen();
      };

      ws.onmessage = (event) => {
        if (socket !== ws || myGeneration !== generation) return;
        const frame = parseServerFrame(event?.data);
        if (!frame) return;
        if (frame.type === 'output') onOutput(frame.data ?? '');
        else if (frame.type === 'pong') latencyProbe.handlePong(frame);
        else if (frame.type === 'exit') onClosed({ code: 4410, reason: frame.reason || 'session_closed', summary: describeTerminalCloseCode(4410, frame.reason) });
      };

      ws.onerror = () => {
        if (socket !== ws || myGeneration !== generation) return;
        onError('WebSocket 终端流连接异常');
      };

      ws.onclose = async (event) => {
        if (socket !== ws || myGeneration !== generation) return;
        socket = null;
        clearResizeTimer();
        latencyProbe.stop();
        detachVisibility();
        const code = typeof event?.code === 'number' ? event.code : 1006;
        const reason = event?.reason || '';
        const summary = describeTerminalCloseCode(code, reason);
        const sid = sessionId;
        sessionId = null;
        if (sid) { try { closeSession(sid); } catch { /* ignore */ } }
        onStatus(code === 1000 ? 'disconnected' : 'error');
        onClosed({ code, reason, summary });
        if (!manualClose && shouldAutoReconnect(code)) {
          scheduleReconnect();
        }
      };
    } catch (err) {
      if (myGeneration !== generation) return;
      onStatus('error');
      onError(err?.message || '初始化终端异常');
      if (!manualClose && autoReconnect.value) scheduleReconnect();
    }
  }

  function disconnect() {
    manualClose = true;
    generation += 1;
    clearReconnectTimers();
    teardownSocket({ closeSessionOnServer: true });
  }

  function reconnectNow() {
    manualClose = false;
    attempt = 0;
    connect({ fromReconnect: false });
  }

  function cancelReconnect() {
    autoReconnect.value = false;
    clearReconnectTimers();
  }

  function isOpen() {
    return Boolean(socket && socket.readyState === 1);
  }

  if (typeof document !== 'undefined' && options.visibility !== false) {
    // 失活时由外层调用 disconnect/suspend 停止全部定时器与探针
  }

  onBeforeUnmount(() => { disconnect(); });

  return {
    protocol,
    latencyState,
    latencyMs,
    reconnectPending,
    reconnectCountdown,
    autoReconnect,
    connect,
    disconnect,
    reconnectNow,
    cancelReconnect,
    sendInput: sendRaw,
    sendResize,
    isOpen,
    getSessionId: () => sessionId,
  };
}
