// 助手面板布局状态：三态（浮窗/dock/全屏）、自由移动、宽高偏好与防粘连拖拽（仅经 api/client.js 读写）。
import { computed, onUnmounted, ref } from 'vue';
import { readUiStorage, writeUiStorage } from '../api/client.js';

const WIDTH_KEY = 'lwt_ui_assistant_panel_width';
const HEIGHT_KEY = 'lwt_ui_assistant_panel_height';
const LAYOUT_KEY = 'lwt_ui_assistant_panel_layout';
const POSITION_KEY = 'lwt_ui_assistant_panel_pos';
const WIDTH_MIN = 320;
const WIDTH_MAX = 720;
const WIDTH_DEFAULT = 416;
const WIDTH_STEP = 16;
const HEIGHT_MIN = 360;
const HEIGHT_MAX = 1200;
const HEIGHT_STEP = 24;
const VIEWPORT_MARGIN = 8;
const ANCHORED_CHROME_GAP = 92; // md:bottom-20 (80px) + top margin (12px)
export const DEFAULT_PANEL_HEIGHT = 'clamp(500px, 74vh, 780px)';
const LAYOUT_VALUES = new Set(['float', 'dock', 'fullscreen']);
const INTERACTIVE_SELECTOR = 'button, input, select, textarea, a, label, [role="button"], [role="separator"]';

// 浮窗视口安全边距：移动端紧贴底部导航上方 12px，面板 z-modal 高于页面 .fab（z-fab），
// 展开时自然覆盖底层 .fab 而不为其预留 84px 空档；max-height 以 100dvh 减去底缘、安全区与顶缘 12px，任何视口高度下都不会顶出上边缘。
export const FLOAT_PANEL_CLASS = [
  'fixed right-3 z-modal rounded-xl',
  'bottom-[calc(var(--tabbar-height,64px)+env(safe-area-inset-bottom,0px)+0.75rem)]',
  'md:bottom-20',
  'max-h-[calc(100dvh-var(--tabbar-height,64px)-env(safe-area-inset-bottom,0px)-0.75rem-env(safe-area-inset-top,0px)-0.75rem)]',
  'md:max-h-[calc(100dvh-5rem-env(safe-area-inset-top,0px)-0.75rem)]',
].join(' ');
export const DOCK_PANEL_CLASS = 'fixed top-12 right-0 bottom-0 z-modal rounded-none border-l border-line-strong max-h-[100dvh]';
export const FULLSCREEN_PANEL_CLASS = 'fixed inset-0 z-modal w-screen h-[100dvh] rounded-none';

export function resolveAssistantPanelClass(layout) {
  if (layout === 'fullscreen') return FULLSCREEN_PANEL_CLASS;
  if (layout === 'dock') return DOCK_PANEL_CLASS;
  return FLOAT_PANEL_CLASS;
}

export function clampPanelWidth(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return WIDTH_DEFAULT;
  return Math.max(WIDTH_MIN, Math.min(WIDTH_MAX, Math.round(num)));
}

export function clampPanelHeight(value, max = HEIGHT_MAX) {
  const num = Number(value);
  if (!Number.isFinite(num)) return HEIGHT_MIN;
  const upper = Math.max(HEIGHT_MIN, Math.min(HEIGHT_MAX, Math.round(Number(max) || HEIGHT_MAX)));
  return Math.max(HEIGHT_MIN, Math.min(upper, Math.round(num)));
}

export function clampPanelPosition(pos, panelW, panelH, vw, vh, margin = VIEWPORT_MARGIN) {
  if (!pos || !Number.isFinite(Number(pos.x)) || !Number.isFinite(Number(pos.y))) return null;
  const w = Number(panelW) > 0 ? Number(panelW) : WIDTH_DEFAULT;
  const h = Number(panelH) > 0 ? Number(panelH) : HEIGHT_MIN;
  const maxX = Math.max(margin, (Number(vw) || w + margin * 2) - w - margin);
  const maxY = Math.max(margin, (Number(vh) || h + margin * 2) - h - margin);
  return {
    x: Math.round(Math.min(Math.max(margin, Number(pos.x)), maxX)),
    y: Math.round(Math.min(Math.max(margin, Number(pos.y)), maxY)),
  };
}

function readStoredHeight() {
  const raw = readUiStorage(HEIGHT_KEY, 0);
  const num = Number(raw);
  if (!Number.isFinite(num) || num < HEIGHT_MIN) return null;
  return clampPanelHeight(num);
}

function readStoredLayout() {
  const raw = readUiStorage(LAYOUT_KEY, 'float');
  return LAYOUT_VALUES.has(raw) ? raw : 'float';
}

function readStoredPosition() {
  const raw = readUiStorage(POSITION_KEY, null);
  if (!raw || typeof raw !== 'object') return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

function viewportSize() {
  if (typeof window === 'undefined') return { vw: 1280, vh: 800 };
  return {
    vw: Number(window.innerWidth) || 1280,
    vh: Number(window.innerHeight) || 800,
  };
}

function lockIframesAndSelection() {
  if (typeof document === 'undefined') return () => {};
  const prevUserSelect = document.body?.style?.userSelect ?? '';
  if (document.body?.style) document.body.style.userSelect = 'none';
  const saved = [];
  if (typeof document.querySelectorAll === 'function') {
    for (const frame of document.querySelectorAll('iframe')) {
      saved.push([frame, frame.style.pointerEvents]);
      frame.style.pointerEvents = 'none';
    }
  }
  return () => {
    if (document.body?.style) document.body.style.userSelect = prevUserSelect;
    for (const [frame, prev] of saved) {
      if (frame?.style) frame.style.pointerEvents = prev;
    }
  };
}

function isInteractiveTarget(target) {
  return Boolean(target && typeof target.closest === 'function' && target.closest(INTERACTIVE_SELECTOR));
}

export function useAssistantPanelLayout({ onOpen } = {}) {
  const open = ref(false);
  const layout = ref(readStoredLayout());
  const width = ref(clampPanelWidth(readUiStorage(WIDTH_KEY, WIDTH_DEFAULT)));
  const height = ref(readStoredHeight());
  const position = ref(readStoredPosition());
  const resizing = ref(false);
  const dragging = ref(false);
  let cleanupDrag = null;
  let lastMovePanelHeight = 0;

  const fullscreen = computed(() => layout.value === 'fullscreen');
  const panelStyle = computed(() => {
    if (layout.value === 'fullscreen') return {};
    if (layout.value === 'dock') return { width: `${width.value}px`, maxWidth: '100vw' };
    const { vw, vh } = viewportSize();
    const base = {
      width: `${width.value}px`,
      maxWidth: 'calc(100vw - 1.5rem)',
      height: height.value ? `${height.value}px` : DEFAULT_PANEL_HEIGHT,
    };
    if (!position.value) return base;
    const estH = height.value || Math.min(780, Math.max(500, vh * 0.74));
    const clamped = clampPanelPosition(position.value, Math.min(width.value, vw - 24), lastMovePanelHeight || estH, vw, vh);
    if (!clamped) return base;
    return {
      ...base,
      left: `${clamped.x}px`,
      top: `${clamped.y}px`,
      right: 'auto',
      bottom: 'auto',
      maxHeight: `calc(100dvh - ${clamped.y + VIEWPORT_MARGIN}px)`,
    };
  });

  function persistWidth() { writeUiStorage(WIDTH_KEY, width.value); }
  function persistHeight() { if (height.value) writeUiStorage(HEIGHT_KEY, height.value); }
  function persistPosition() { writeUiStorage(POSITION_KEY, position.value); }

  function floatHeightMax() {
    const { vh } = viewportSize();
    if (!vh) return HEIGHT_MAX;
    if (position.value) return Math.max(HEIGHT_MIN, Math.min(HEIGHT_MAX, vh - position.value.y - VIEWPORT_MARGIN));
    return Math.max(HEIGHT_MIN, Math.min(HEIGHT_MAX, vh - ANCHORED_CHROME_GAP));
  }

  function stopResize() {
    resizing.value = false;
    dragging.value = false;
    if (cleanupDrag) {
      const fn = cleanupDrag;
      cleanupDrag = null;
      fn();
    }
  }

  function trackDrag(onMove, onUp, sourceEvent = null, { isMove = false } = {}) {
    stopResize();
    resizing.value = !isMove;
    dragging.value = isMove;
    const captureEl = sourceEvent?.currentTarget;
    const pointerId = sourceEvent?.pointerId;
    let captured = false;
    if (captureEl && pointerId !== undefined && typeof captureEl.setPointerCapture === 'function') {
      try {
        captureEl.setPointerCapture(pointerId);
        captured = Boolean(captureEl.hasPointerCapture?.(pointerId));
      } catch {
        captured = false;
      }
    }
    const unlock = lockIframesAndSelection();
    let ended = false;
    const finish = (ev) => {
      if (ended) return;
      if (pointerId !== undefined && ev?.pointerId !== undefined && ev.pointerId !== pointerId) return;
      ended = true;
      onUp?.(ev);
      stopResize();
    };
    const handleMove = (ev) => {
      if (ended) return;
      if (pointerId !== undefined && ev?.pointerId !== undefined && ev.pointerId !== pointerId) return;
      onMove(ev);
    };
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('blur', finish);
    if (captureEl && typeof captureEl.addEventListener === 'function') {
      captureEl.addEventListener('lostpointercapture', finish);
    }
    cleanupDrag = () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('blur', finish);
      if (captureEl && typeof captureEl.removeEventListener === 'function') {
        captureEl.removeEventListener('lostpointercapture', finish);
      }
      if (captured && captureEl && pointerId !== undefined) {
        try {
          if (captureEl.hasPointerCapture?.(pointerId)) captureEl.releasePointerCapture(pointerId);
        } catch { /* ignore */ }
      }
      unlock();
    };
  }

  function startResize(event) {
    if (event?.button !== undefined && event.button !== 0) return;
    if (layout.value === 'fullscreen') return;
    const startX = Number(event?.clientX) || 0;
    const startWidth = width.value;
    trackDrag(
      (moveEvent) => { width.value = clampPanelWidth(startWidth + (startX - (Number(moveEvent?.clientX) || 0))); },
      () => { persistWidth(); },
      event,
    );
  }

  function startHeightResize(event) {
    if (event?.button !== undefined && event.button !== 0) return;
    if (layout.value !== 'float') return;
    const startY = Number(event?.clientY) || 0;
    const panelEl = event?.currentTarget?.parentElement;
    const rect = panelEl?.getBoundingClientRect?.();
    const fallback = height.value || clampPanelHeight((viewportSize().vh || 800) * 0.74, floatHeightMax());
    const startHeight = Number(rect?.height) > 0 ? Number(rect.height) : fallback;
    const startBottom = Number(rect?.bottom) > 0 ? Number(rect.bottom) : 0;
    const hasCustomPos = Boolean(position.value);
    const maxAtStart = hasCustomPos && startBottom > 0
      ? Math.max(HEIGHT_MIN, Math.min(HEIGHT_MAX, Math.round(startBottom - VIEWPORT_MARGIN)))
      : floatHeightMax();
    height.value = clampPanelHeight(startHeight, maxAtStart);
    trackDrag(
      (moveEvent) => {
        const nextH = clampPanelHeight(startHeight + (startY - (Number(moveEvent?.clientY) || 0)), maxAtStart);
        height.value = nextH;
        // 自由定位态下从顶部拖拽需要同步上移 top，保持底边锚定不跳动
        if (hasCustomPos && startBottom > 0) {
          position.value = { x: position.value.x, y: Math.max(VIEWPORT_MARGIN, Math.round(startBottom - nextH)) };
        }
      },
      () => {
        height.value = clampPanelHeight(height.value, maxAtStart);
        persistHeight();
        if (hasCustomPos) persistPosition();
      },
      event,
    );
  }

  function startMove(event) {
    if (event?.button !== undefined && event.button !== 0) return;
    if (layout.value !== 'float') return;
    if (isInteractiveTarget(event?.target)) return;
    const panelEl = event?.currentTarget?.parentElement;
    const rect = panelEl?.getBoundingClientRect?.();
    if (!rect || !(rect.width > 0) || !(rect.height > 0)) return;
    const startX = Number(event?.clientX) || 0;
    const startY = Number(event?.clientY) || 0;
    const originX = rect.left;
    const originY = rect.top;
    const w = rect.width;
    const h = rect.height;
    lastMovePanelHeight = h;
    let moved = false;
    trackDrag(
      (moveEvent) => {
        const dx = (Number(moveEvent?.clientX) || 0) - startX;
        const dy = (Number(moveEvent?.clientY) || 0) - startY;
        if (!moved && Math.hypot(dx, dy) < 3) return;
        moved = true;
        const { vw, vh } = viewportSize();
        position.value = clampPanelPosition({ x: originX + dx, y: originY + dy }, w, h, vw, vh);
      },
      () => {
        lastMovePanelHeight = 0;
        if (moved && position.value) persistPosition();
      },
      event,
      { isMove: true },
    );
  }

  function resetPosition(event) {
    if (event && isInteractiveTarget(event.target)) return;
    if (layout.value !== 'float') return;
    position.value = null;
    lastMovePanelHeight = 0;
    persistPosition();
  }

  function onResizeKeydown(event) {
    if (event.key === 'ArrowLeft') width.value = clampPanelWidth(width.value + WIDTH_STEP);
    else if (event.key === 'ArrowRight') width.value = clampPanelWidth(width.value - WIDTH_STEP);
    else if (event.key === 'Home') width.value = WIDTH_MIN;
    else if (event.key === 'End') width.value = WIDTH_MAX;
    else return;
    event.preventDefault?.();
    persistWidth();
  }

  function onHeightResizeKeydown(event) {
    const current = height.value || clampPanelHeight(500);
    if (event.key === 'ArrowUp') height.value = clampPanelHeight(current + HEIGHT_STEP, floatHeightMax());
    else if (event.key === 'ArrowDown') height.value = clampPanelHeight(current - HEIGHT_STEP, floatHeightMax());
    else if (event.key === 'Home') height.value = HEIGHT_MIN;
    else if (event.key === 'End') height.value = floatHeightMax();
    else return;
    event.preventDefault?.();
    persistHeight();
  }

  function setLayout(next) {
    if (!LAYOUT_VALUES.has(next)) return;
    stopResize();
    layout.value = next;
    writeUiStorage(LAYOUT_KEY, next);
  }

  function toggleOpen() {
    open.value = !open.value;
    if (open.value && typeof onOpen === 'function') onOpen();
    else if (!open.value) stopResize();
  }

  function closePanel() {
    stopResize();
    open.value = false;
  }

  function onWindowResize() {
    if (layout.value !== 'float') return;
    if (height.value) height.value = clampPanelHeight(height.value, floatHeightMax());
    if (position.value) {
      const { vw, vh } = viewportSize();
      position.value = clampPanelPosition(position.value, Math.min(width.value, vw - 24), height.value || 500, vw, vh);
    }
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('resize', onWindowResize);
  }

  onUnmounted(() => {
    stopResize();
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('resize', onWindowResize);
    }
  });

  return {
    open, layout, fullscreen, width, height, position, resizing, dragging, panelStyle,
    toggleOpen, closePanel, setLayout, startResize, onResizeKeydown,
    startHeightResize, onHeightResizeKeydown, startMove, resetPosition, stopResize,
  };
}
