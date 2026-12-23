/**
 * 终端延迟探针状态机（idle / pending / ok / timeout）。
 * - 仅通过注入的 send 发送 v=2 控制帧 {"type":"ping","ts":...}
 * - 超时或服务端不支持时降级隐藏（不显示假数据）
 * - stop() 清理全部定时器，无泄漏
 */

export const PING_INTERVAL_MS = 5000;
export const PING_TIMEOUT_MS = 5000;

export function latencyLevel(rttMs) {
  if (typeof rttMs !== 'number' || !Number.isFinite(rttMs) || rttMs < 0) return 'unknown';
  if (rttMs < 100) return 'good';
  if (rttMs < 200) return 'warn';
  return 'bad';
}

export function latencyBadgeClass(level) {
  if (level === 'good') return 'border-success/50 text-success';
  if (level === 'warn') return 'border-warning/50 text-warning';
  if (level === 'bad') return 'border-danger/50 text-danger';
  return 'border-line-subtle/60 text-fg-muted';
}

export function formatLatencyMs(rttMs) {
  if (typeof rttMs !== 'number' || !Number.isFinite(rttMs) || rttMs < 0) return '';
  return `${Math.round(rttMs)} ms`;
}

/**
 * @param {{
 *   send: (payload: {type: 'ping', ts: number}) => boolean|void,
 *   intervalMs?: number,
 *   timeoutMs?: number,
 *   now?: () => number,
 *   setTimeoutFn?: typeof setTimeout,
 *   clearTimeoutFn?: typeof clearTimeout,
 *   onUpdate?: (snapshot: {state: string, latencyMs: number|null}) => void,
 * }} options
 */
export function createLatencyProbe(options = {}) {
  const send = typeof options.send === 'function' ? options.send : () => false;
  const intervalMs = Number(options.intervalMs) > 0 ? Number(options.intervalMs) : PING_INTERVAL_MS;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : PING_TIMEOUT_MS;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const setTimeoutFn = options.setTimeoutFn || ((fn, ms) => setTimeout(fn, ms));
  const clearTimeoutFn = options.clearTimeoutFn || ((id) => clearTimeout(id));
  const onUpdate = typeof options.onUpdate === 'function' ? options.onUpdate : () => {};

  let running = false;
  let pendingTs = null;
  let nextTimer = null;
  let timeoutTimer = null;
  let state = { state: 'idle', latencyMs: null };

  function emit(next) {
    state = next;
    onUpdate({ ...state });
  }

  function clearTimer(id) {
    if (id != null) clearTimeoutFn(id);
  }

  function clearAllTimers() {
    clearTimer(nextTimer); nextTimer = null;
    clearTimer(timeoutTimer); timeoutTimer = null;
  }

  function scheduleNext() {
    if (!running) return;
    clearTimer(nextTimer);
    nextTimer = setTimeoutFn(() => { nextTimer = null; ping(); }, intervalMs);
  }

  function ping() {
    if (!running) return;
    const ts = now();
    let sent = false;
    try { sent = send({ type: 'ping', ts }) !== false; } catch { sent = false; }
    if (!sent) {
      pendingTs = null;
      emit({ state: 'idle', latencyMs: null });
      scheduleNext();
      return;
    }
    pendingTs = ts;
    emit({ state: 'pending', latencyMs: state.latencyMs });
    timeoutTimer = setTimeoutFn(() => {
      timeoutTimer = null;
      if (!running) return;
      pendingTs = null;
      emit({ state: 'timeout', latencyMs: null });
      scheduleNext();
    }, timeoutMs);
  }

  function handlePong(frame) {
    if (!running || frame?.type !== 'pong') return false;
    if (pendingTs == null) return false;
    if (frame.ts != null && Number(frame.ts) !== pendingTs) return false;
    clearTimer(timeoutTimer); timeoutTimer = null;
    const latencyMs = Math.max(0, now() - pendingTs);
    pendingTs = null;
    emit({ state: 'ok', latencyMs });
    scheduleNext();
    return true;
  }

  function start() {
    if (running) return;
    running = true;
    clearAllTimers();
    emit({ state: 'pending', latencyMs: null });
    ping();
  }

  function stop() {
    running = false;
    pendingTs = null;
    clearAllTimers();
    emit({ state: 'idle', latencyMs: null });
  }

  function dispose() { stop(); }

  return {
    start,
    stop,
    dispose,
    handlePong,
    getState: () => ({ ...state }),
    isRunning: () => running,
  };
}
