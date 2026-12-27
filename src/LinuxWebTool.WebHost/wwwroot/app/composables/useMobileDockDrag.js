import { onUnmounted, ref } from 'vue';
import { readUiStorage, writeUiStorage } from '../api/client.js';

const STORAGE_KEY = 'lwt.floatingDock.mobilePos.v1';
const DRAG_THRESHOLD = 8;
const EDGE_MARGIN = 16;
const CLICK_SUPPRESS_MS = 120;

function readSavedBottom() {
  const raw = readUiStorage(STORAGE_KEY, null);
  const val = raw && typeof raw === 'object' ? Number(raw.bottom) : NaN;
  return Number.isFinite(val) && val >= 12 ? Math.round(val) : null;
}

function writeSavedBottom(bottom) {
  if (!Number.isFinite(bottom)) return;
  writeUiStorage(STORAGE_KEY, { bottom: Math.round(bottom) });
}

export function useMobileDockDrag(options = {}) {
  const {
    getRootEl,
    isEnabled,
    onDragStart,
    onSnapEdge,
  } = options;

  const savedBottom = ref(readSavedBottom());
  const draggingPos = ref(null);
  let active = null;
  let suppressClick = false;
  let clickTimer = 0;

  function clearClickTimer() {
    if (clickTimer && typeof clearTimeout === 'function') clearTimeout(clickTimer);
    clickTimer = 0;
  }

  function cleanupListeners() {
    if (typeof window === 'undefined') return;
    window.removeEventListener('pointermove', onPointerMove, true);
    window.removeEventListener('pointerup', onPointerEnd, true);
    window.removeEventListener('pointercancel', onPointerEnd, true);
  }

  function viewportSize() {
    const w = (typeof document !== 'undefined' && document.documentElement?.clientWidth) || window.innerWidth || 390;
    const h = window.visualViewport?.height
      || (typeof document !== 'undefined' && document.documentElement?.clientHeight)
      || window.innerHeight || 667;
    return { w, h };
  }

  function onPointerMove(event) {
    if (!active || event.pointerId !== active.pointerId) return;
    const dx = event.clientX - active.startX;
    const dy = event.clientY - active.startY;
    if (!active.moved) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      active.moved = true;
      if (typeof onDragStart === 'function') onDragStart();
      try { active.el?.setPointerCapture?.(event.pointerId); } catch { /* ignore */ }
    }
    if (event.cancelable !== false && typeof event.preventDefault === 'function') event.preventDefault();
    const { w, h } = viewportSize();
    const left = Math.min(Math.max(8, active.startLeft + dx), Math.max(8, w - active.width - 8));
    const bottom = Math.min(Math.max(12, active.startBottom - dy), Math.max(12, h - active.height - 12));
    active.lastLeft = left;
    active.lastBottom = bottom;
    draggingPos.value = { left: Math.round(left), bottom: Math.round(bottom) };
  }

  function onPointerEnd(event) {
    if (!active || (event && event.pointerId !== active.pointerId)) return;
    const finished = active;
    active = null;
    cleanupListeners();
    try { finished.el?.releasePointerCapture?.(finished.pointerId); } catch { /* ignore */ }
    draggingPos.value = null;
    if (!finished.moved) return;

    suppressClick = true;
    clearClickTimer();
    if (typeof setTimeout === 'function') {
      clickTimer = setTimeout(() => { suppressClick = false; clickTimer = 0; }, CLICK_SUPPRESS_MS);
    }

    const { w } = viewportSize();
    const edge = (finished.lastLeft + finished.width / 2) < w / 2 ? 'left' : 'right';
    const nextBottom = Math.round(finished.lastBottom);
    savedBottom.value = nextBottom;
    writeSavedBottom(nextBottom);
    if (typeof onSnapEdge === 'function') onSnapEdge(edge, nextBottom);
  }

  function onPointerDown(event) {
    if (typeof window === 'undefined') return;
    if (typeof isEnabled === 'function' && !isEnabled()) return;
    if (event.pointerType === 'mouse' && typeof event.button === 'number' && event.button !== 0) return;
    const el = typeof getRootEl === 'function' ? getRootEl() : null;
    if (!el || typeof el.getBoundingClientRect !== 'function') return;
    const rect = el.getBoundingClientRect();
    const { h } = viewportSize();
    active = {
      el,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startLeft: rect.left,
      startBottom: Math.max(12, h - rect.bottom),
      width: rect.width || 44,
      height: rect.height || 44,
      lastLeft: rect.left,
      lastBottom: Math.max(12, h - rect.bottom),
      moved: false,
    };
    window.addEventListener('pointermove', onPointerMove, true);
    window.addEventListener('pointerup', onPointerEnd, true);
    window.addEventListener('pointercancel', onPointerEnd, true);
  }

  function onClickCapture(event) {
    if (!suppressClick) return;
    suppressClick = false;
    clearClickTimer();
    if (typeof event.preventDefault === 'function') event.preventDefault();
    if (typeof event.stopPropagation === 'function') event.stopPropagation();
  }

  function resolveMobileStyle(edge, collapsed, fallbackBottom) {
    if (draggingPos.value) {
      return {
        left: draggingPos.value.left + 'px',
        right: 'auto',
        bottom: draggingPos.value.bottom + 'px',
        touchAction: 'none',
      };
    }
    const style = { touchAction: 'none' };
    if (edge === 'left') {
      style.left = collapsed ? '0px' : EDGE_MARGIN + 'px';
      style.right = 'auto';
    }
    if (savedBottom.value !== null) {
      const { h } = viewportSize();
      const clamped = Math.min(Math.max(12, savedBottom.value), Math.max(12, Math.floor(h) - 96));
      style.bottom = clamped + 'px';
    } else if (fallbackBottom !== null) {
      style.bottom = fallbackBottom + 'px';
    }
    return style;
  }

  onUnmounted(() => {
    cleanupListeners();
    clearClickTimer();
    active = null;
  });

  return {
    savedBottom,
    draggingPos,
    onPointerDown,
    onClickCapture,
    resolveMobileStyle,
  };
}
