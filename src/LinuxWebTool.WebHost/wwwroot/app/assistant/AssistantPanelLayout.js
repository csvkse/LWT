// 助手面板布局状态：三态（浮窗/dock/全屏）、宽高偏好与左/顶边缘拖拽（仅经 api/client.js 读写）。
import { computed, onUnmounted, ref } from 'vue';
import { readUiStorage, writeUiStorage } from '../api/client.js';

const WIDTH_KEY = 'lwt_ui_assistant_panel_width';
const HEIGHT_KEY = 'lwt_ui_assistant_panel_height';
const LAYOUT_KEY = 'lwt_ui_assistant_panel_layout';
const WIDTH_MIN = 320;
const WIDTH_MAX = 720;
const WIDTH_DEFAULT = 416;
const WIDTH_STEP = 16;
const HEIGHT_MIN = 360;
const HEIGHT_MAX = 1200;
const HEIGHT_STEP = 24;
export const DEFAULT_PANEL_HEIGHT = 'clamp(500px, 74vh, 780px)';
const LAYOUT_VALUES = new Set(['float', 'dock', 'fullscreen']);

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

export function useAssistantPanelLayout({ onOpen } = {}) {
  const open = ref(false);
  const layout = ref(readStoredLayout());
  const width = ref(clampPanelWidth(readUiStorage(WIDTH_KEY, WIDTH_DEFAULT)));
  const height = ref(readStoredHeight());
  const resizing = ref(false);
  let cleanupResize = null;

  const fullscreen = computed(() => layout.value === 'fullscreen');
  const panelStyle = computed(() => {
    if (layout.value === 'fullscreen') return {};
    if (layout.value === 'dock') return { width: `${width.value}px`, maxWidth: '100vw' };
    return { width: `${width.value}px`, maxWidth: 'calc(100vw - 1.5rem)', height: height.value ? `${height.value}px` : DEFAULT_PANEL_HEIGHT };
  });

  function persistWidth() { writeUiStorage(WIDTH_KEY, width.value); }
  function persistHeight() { if (height.value) writeUiStorage(HEIGHT_KEY, height.value); }

  function stopResize() {
    resizing.value = false;
    if (cleanupResize) { cleanupResize(); cleanupResize = null; }
  }

  function trackDrag(onMove, onUp) {
    resizing.value = true;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    cleanupResize = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }

  function startResize(event) {
    if (event?.button !== undefined && event.button !== 0) return;
    if (layout.value === 'fullscreen') return;
    const startX = Number(event?.clientX) || 0;
    const startWidth = width.value;
    trackDrag(
      (moveEvent) => { width.value = clampPanelWidth(startWidth + (startX - (Number(moveEvent?.clientX) || 0))); },
      () => { stopResize(); persistWidth(); },
    );
  }

  function startHeightResize(event) {
    if (event?.button !== undefined && event.button !== 0) return;
    if (layout.value !== 'float') return;
    const startY = Number(event?.clientY) || 0;
    const rect = event?.currentTarget?.parentElement?.getBoundingClientRect?.();
    const fallback = height.value || clampPanelHeight((typeof window !== 'undefined' ? window.innerHeight : 800) * 0.74);
    const startHeight = Number(rect?.height) > 0 ? Number(rect.height) : fallback;
    if (!height.value) height.value = clampPanelHeight(startHeight);
    trackDrag(
      (moveEvent) => {
        const viewportMax = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight - 120 : HEIGHT_MAX;
        height.value = clampPanelHeight(startHeight + (startY - (Number(moveEvent?.clientY) || 0)), viewportMax);
      },
      () => { stopResize(); persistHeight(); },
    );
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
    if (event.key === 'ArrowUp') height.value = clampPanelHeight(current + HEIGHT_STEP);
    else if (event.key === 'ArrowDown') height.value = clampPanelHeight(current - HEIGHT_STEP);
    else if (event.key === 'Home') height.value = HEIGHT_MIN;
    else if (event.key === 'End') height.value = HEIGHT_MAX;
    else return;
    event.preventDefault?.();
    persistHeight();
  }

  function setLayout(next) {
    if (!LAYOUT_VALUES.has(next)) return;
    layout.value = next;
    writeUiStorage(LAYOUT_KEY, next);
  }

  function toggleOpen() {
    open.value = !open.value;
    if (open.value && typeof onOpen === 'function') onOpen();
  }

  function closePanel() { open.value = false; }

  onUnmounted(stopResize);

  return {
    open, layout, fullscreen, width, height, resizing, panelStyle,
    toggleOpen, closePanel, setLayout, startResize, onResizeKeydown,
    startHeightResize, onHeightResizeKeydown, stopResize,
  };
}
