// 终端会话列表请求去重、短 TTL 缓存与可见性/路由感知轮询。
// 纯函数模块：不依赖 Vue，便于在 tests/frontend 中以 Node 直接回归。

export function createSessionListCache({ loader, ttlMs = 3000, now = () => Date.now() } = {}) {
  let inFlight = null;
  let cached = null;

  async function get({ force = false } = {}) {
    if (force) cached = null;
    if (!force && cached && now() - cached.at < ttlMs) return cached.result;
    if (inFlight) return inFlight;

    inFlight = (async () => {
      try {
        const result = await loader();
        if (result && result.ok) cached = { at: now(), result };
        return result;
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  }

  function invalidate() {
    cached = null;
  }

  return { get, invalidate };
}

export function createTerminalSessionsPoller({
  load,
  intervalMs = 5000,
  maxIntervalMs = 30000,
  visibilityTarget = typeof document !== 'undefined' ? document : null,
  setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
  clearTimeoutFn = (id) => clearTimeout(id),
} = {}) {
  let timer = null;
  let started = false;
  let routeActive = true;
  let failures = 0;
  let running = false;
  let disposed = false;

  function isVisible() {
    return !visibilityTarget || visibilityTarget.visibilityState !== 'hidden';
  }

  function allowed() {
    return started && !disposed && routeActive && isVisible();
  }

  function clearTimer() {
    if (timer !== null) {
      clearTimeoutFn(timer);
      timer = null;
    }
  }

  function nextDelay() {
    if (failures <= 0) return intervalMs;
    return Math.min(intervalMs * (2 ** failures), maxIntervalMs);
  }

  function schedule(delay = nextDelay()) {
    clearTimer();
    if (!allowed()) return;
    timer = setTimeoutFn(tick, delay);
  }

  async function run() {
    if (!allowed() || running) return;
    running = true;
    let ok = false;
    try {
      const result = await load();
      ok = !(result && result.ok === false);
    } catch {
      ok = false;
    } finally {
      running = false;
    }
    if (!allowed()) return;
    failures = ok ? 0 : Math.min(failures + 1, 5);
    schedule();
  }

  function tick() {
    timer = null;
    run();
  }

  function wake() {
    if (!allowed()) {
      clearTimer();
      return;
    }
    clearTimer();
    run();
  }

  function onVisibilityChange() {
    if (isVisible()) wake();
    else clearTimer();
  }

  function start() {
    if (started || disposed) return;
    started = true;
    failures = 0;
    visibilityTarget?.addEventListener?.('visibilitychange', onVisibilityChange);
    schedule(intervalMs);
  }

  function stop() {
    started = false;
    clearTimer();
    visibilityTarget?.removeEventListener?.('visibilitychange', onVisibilityChange);
  }

  function setRouteActive(active) {
    const next = !!active;
    if (routeActive === next) return;
    routeActive = next;
    if (!started) return;
    if (routeActive) wake();
    else clearTimer();
  }

  function dispose() {
    disposed = true;
    stop();
  }

  return { start, stop, setRouteActive, dispose };
}
