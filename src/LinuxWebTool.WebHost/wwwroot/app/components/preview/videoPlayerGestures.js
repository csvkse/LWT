import { resolveGesture } from './videoPlayerCore.js';

const INTERACTIVE_SELECTOR = 'button, input, select, a, [data-no-tap]';
const DEFAULT_TAP_DELAY = 220;
const DOUBLE_TAP_WINDOW = 220;
const DOUBLE_TAP_DISTANCE = 48;
const BOTTOM_CONTROL_ZONE = 64;
const LONG_PRESS_MS = 350;
const LONG_PRESS_MOVE = 10;

export function createVideoGestures(deps, options = {}) {
  const {
    stageRef, videoRef, locked, unsupported, mediaFailed, currentTime,
    brightness, volume, muted, setBrightness, seekTo, togglePlay, setHud,
  } = deps;
  const tapDelay = Number.isFinite(options.tapDelay) ? Math.max(0, options.tapDelay) : DEFAULT_TAP_DELAY;
  const onSingleTap = options.onSingleTap || deps.onSingleTap;
  const onDoubleTapSeek = options.onDoubleTapSeek || deps.onDoubleTapSeek;
  const onDoubleTapToggle = options.onDoubleTapToggle || deps.onDoubleTapToggle;
  const onLongPressStart = options.onLongPressStart || deps.onLongPressStart;
  const onLongPressEnd = options.onLongPressEnd || deps.onLongPressEnd;

  let gesture = null;
  let tapTimer = 0;
  let lastTap = null;
  let longPressTimer = 0;

  function isLocked() {
    if (typeof deps.isLocked === 'function') return Boolean(deps.isLocked());
    if (typeof locked === 'function') return Boolean(locked());
    return Boolean(locked && typeof locked === 'object' ? locked.value : locked);
  }

  function blocked() {
    return isLocked() || Boolean(unsupported && unsupported.value) || Boolean(mediaFailed && mediaFailed.value);
  }

  function clearPendingTap() {
    if (tapTimer) { clearTimeout(tapTimer); tapTimer = 0; }
    lastTap = null;
  }

  function clearLongPressTimer() {
    if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = 0; }
  }

  function stageRect() {
    const stage = stageRef && stageRef.value;
    const rect = stage && stage.getBoundingClientRect ? stage.getBoundingClientRect() : { width: 1, height: 1 };
    const width = Math.max(1, Number(rect.width) || 1);
    const height = Math.max(1, Number(rect.height) || 1);
    const left = Number.isFinite(Number(rect.left)) ? Number(rect.left) : 0;
    const top = Number.isFinite(Number(rect.top)) ? Number(rect.top) : 0;
    const bottom = Number.isFinite(Number(rect.bottom)) ? Number(rect.bottom) : top + height;
    return { width, height, left, top, bottom };
  }

  function optionsFor(g, event) {
    return {
      dx: (Number(event.clientX) || 0) - g.startX,
      dy: (Number(event.clientY) || 0) - g.startY,
      width: g.width,
      height: g.height,
      duration: g.duration,
      startTime: g.startTime,
      startVolume: g.startVolume,
      startBrightness: g.startBrightness,
      startXRatio: g.startXRatio,
    };
  }

  function handleDoubleTap(event) {
    if (isLocked()) return;
    const x = Number(event.clientX) || 0;
    const rect = stageRect();
    const ratio = (x - rect.left) / rect.width;
    if (ratio < 0.25 && typeof onDoubleTapSeek === 'function') {
      onDoubleTapSeek(-10);
      return;
    }
    if (ratio > 0.75 && typeof onDoubleTapSeek === 'function') {
      onDoubleTapSeek(10);
      return;
    }
    if (typeof onDoubleTapToggle === 'function') {
      onDoubleTapToggle();
      return;
    }
    togglePlay();
  }

  // 轻点延迟触发播放/暂停；300ms 内连续两次轻点（双击）按区域分派并取消悬起的单击。
  function handleTap(event) {
    if (isLocked()) return;
    const x = Number(event.clientX) || 0;
    const y = Number(event.clientY) || 0;
    const now = Date.now();
    if (lastTap && now - lastTap.at <= DOUBLE_TAP_WINDOW
      && Math.hypot(x - lastTap.x, y - lastTap.y) <= DOUBLE_TAP_DISTANCE) {
      clearPendingTap();
      handleDoubleTap(event);
      return;
    }
    if (tapTimer) clearTimeout(tapTimer);
    lastTap = { at: now, x, y };
    tapTimer = setTimeout(() => {
      tapTimer = 0;
      lastTap = null;
      if (isLocked()) return;
      if (typeof onSingleTap === 'function') onSingleTap();
      else togglePlay();
    }, tapDelay);
  }

  function onStagePointerDown(event) {
    if (blocked()) return;
    if (event?.isPrimary === false) return;
    if (event?.target?.closest?.(INTERACTIVE_SELECTOR)) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const startX = Number(event.clientX) || 0;
    const startY = Number(event.clientY) || 0;
    const rect = stageRect();
    if (rect.bottom - startY <= BOTTOM_CONTROL_ZONE) return;
    const video = videoRef && videoRef.value;
    gesture = {
      pointerId: event.pointerId,
      startX,
      startY,
      width: rect.width,
      height: rect.height,
      startTime: Number(currentTime && currentTime.value) || 0,
      startVolume: video && Number.isFinite(Number(video.volume)) ? Number(video.volume) : 1,
      startBrightness: Number(brightness && brightness.value) || 1,
      startXRatio: (startX - rect.left) / rect.width,
      duration: video && Number.isFinite(Number(video.duration)) ? Number(video.duration) : 0,
      moved: false,
      longPressActive: false,
    };
    clearLongPressTimer();
    longPressTimer = setTimeout(() => {
      longPressTimer = 0;
      const active = gesture;
      if (!active || active.moved || active.longPressActive || blocked()) return;
      active.longPressActive = true;
      if (typeof onLongPressStart === 'function') onLongPressStart();
    }, LONG_PRESS_MS);
    try { event.currentTarget?.setPointerCapture?.(event.pointerId); } catch { /* ignore */ }
  }

  function onStagePointerMove(event) {
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    const distance = Math.hypot((Number(event.clientX) || 0) - gesture.startX, (Number(event.clientY) || 0) - gesture.startY);
    if (distance >= LONG_PRESS_MOVE) clearLongPressTimer();
    if (gesture.longPressActive) {
      if (event.cancelable) event.preventDefault();
      return;
    }
    const resolved = resolveGesture(optionsFor(gesture, event));
    if (!resolved.axis) return;
    if (!gesture.moved) clearPendingTap();
    gesture.moved = true;
    if (event.cancelable) event.preventDefault();
    if (resolved.axis === 'brightness' && typeof setBrightness === 'function') setBrightness(resolved.targetBrightness);
    else if (resolved.axis === 'volume') {
      const video = videoRef && videoRef.value;
      if (video) try { video.volume = resolved.targetVolume; video.muted = resolved.targetVolume <= 0; } catch { /* ignore */ }
      if (volume) volume.value = resolved.targetVolume;
      if (muted) muted.value = resolved.targetVolume <= 0;
    }
    setHud({ type: resolved.axis, text: resolved.label, subText: resolved.subLabel || '', percent: resolved.percent });
  }

  function finishLongPress(g) {
    if (!g.longPressActive) return false;
    g.longPressActive = false;
    if (typeof onLongPressEnd === 'function') onLongPressEnd();
    return true;
  }

  function onStagePointerUp(event) {
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    const g = gesture;
    gesture = null;
    clearLongPressTimer();
    try { event.currentTarget?.releasePointerCapture?.(g.pointerId); } catch { /* ignore */ }
    if (finishLongPress(g)) { setHud('', true); return; }
    if (event.type === 'pointercancel') { setHud(''); return; }
    const resolved = resolveGesture(optionsFor(g, event));
    if (g.moved || resolved.axis) {
      if (resolved.axis === 'seek' && !resolved.disabled && !isLocked()) seekTo(resolved.targetTime);
      else if (resolved.axis === 'brightness' && !isLocked() && typeof setBrightness === 'function') setBrightness(resolved.targetBrightness);
      else if (resolved.axis === 'volume' && !isLocked()) {
        const video = videoRef && videoRef.value;
        if (video) {
          try { video.volume = resolved.targetVolume; video.muted = resolved.targetVolume <= 0; } catch { /* ignore */ }
        }
        if (volume) volume.value = resolved.targetVolume;
        if (muted) muted.value = resolved.targetVolume <= 0;
      }
      setHud({ type: resolved.axis, text: resolved.label, subText: resolved.subLabel || '', percent: resolved.percent }, true);
      return;
    }
    if (!isLocked() && !event.target?.closest?.(INTERACTIVE_SELECTOR)) handleTap(event);
  }

  function onLostPointerCapture(event) {
    if (!gesture) return;
    if (event && event.pointerId !== undefined && gesture.pointerId !== event.pointerId) return;
    const g = gesture;
    gesture = null;
    clearLongPressTimer();
    if (finishLongPress(g)) setHud('', true);
  }

  function cancel() {
    const g = gesture;
    gesture = null;
    clearPendingTap();
    clearLongPressTimer();
    if (g) finishLongPress(g);
  }

  return {
    onStagePointerDown, onStagePointerMove, onStagePointerUp, onLostPointerCapture,
    cancel, isLocked,
  };
}
