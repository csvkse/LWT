// 图片灯箱预览：Teleport 模态、缩放 50%-300%、90° 旋转、多图切换、下载与键盘关闭。
import { computed, defineComponent, onUnmounted, ref, watch } from 'vue';
import AppIcon from '../components/AppIcon.js';
import { buildAuthorizedUrl } from '../api/client.js';
import { toClientPath } from './protocol.js';
import { formatBytes, downloadAttachment } from './AssistantAttachments.js';

export const LIGHTBOX_ZOOM_MIN = 0.5;
export const LIGHTBOX_ZOOM_MAX = 3;
export const LIGHTBOX_ZOOM_STEP = 0.25;

export function clampZoom(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 1;
  const clamped = Math.min(LIGHTBOX_ZOOM_MAX, Math.max(LIGHTBOX_ZOOM_MIN, num));
  return Math.round(clamped * 100) / 100;
}
export function normalizeRotation(degrees) {
  const num = Number(degrees) || 0;
  return ((Math.round(num / 90) * 90) % 360 + 360) % 360;
}
export function stepLightboxIndex(current, delta, total) {
  const count = Math.trunc(Number(total) || 0);
  if (count <= 0) return 0;
  const base = Number.isFinite(Number(current)) ? Math.trunc(Number(current)) : 0;
  return (((base + Math.trunc(Number(delta) || 0)) % count) + count) % count;
}
export function resolveLightboxSrc(item, clientId = '') {
  if (!item) return '';
  if (item.src) return item.src;
  if (item.dataUrl) return item.dataUrl;
  if (item.previewUrl) return buildAuthorizedUrl(toClientPath(item.previewUrl), clientId ? { clientId } : {});
  return '';
}

export function useAssistantLightbox() {
  const open = ref(false);
  const items = ref([]);
  const index = ref(0);
  const zoom = ref(1);
  const rotation = ref(0);
  const current = computed(() => items.value[index.value] || null);
  const hasMultiple = computed(() => items.value.length > 1);

  function resetView() { zoom.value = 1; rotation.value = 0; }
  function openAt(list = [], start = 0) {
    items.value = (Array.isArray(list) ? list : []).filter(Boolean);
    index.value = stepLightboxIndex(start, 0, items.value.length);
    resetView();
    open.value = items.value.length > 0;
  }
  function close() { open.value = false; }
  function next() {
    if (!hasMultiple.value) return;
    index.value = stepLightboxIndex(index.value, 1, items.value.length);
    resetView();
  }
  function prev() {
    if (!hasMultiple.value) return;
    index.value = stepLightboxIndex(index.value, -1, items.value.length);
    resetView();
  }
  function setIndex(value) {
    index.value = stepLightboxIndex(value, 0, items.value.length);
    resetView();
  }
  function zoomBy(delta) { zoom.value = clampZoom(zoom.value + Number(delta || 0)); }
  function setZoom(value) { zoom.value = clampZoom(value); }
  function rotate() { rotation.value = normalizeRotation(rotation.value + 90); }
  return { open, items, index, zoom, rotation, current, hasMultiple, openAt, close, next, prev, setIndex, zoomBy, setZoom, rotate, resetView };
}

export default defineComponent({
  name: 'AssistantLightbox',
  components: { AppIcon },
  props: {
    open: { type: Boolean, default: false },
    items: { type: Array, default: () => [] },
    index: { type: Number, default: 0 },
    clientId: { type: String, default: '' },
  },
  emits: ['close', 'update:index'],
  setup(props, { emit }) {
    const zoom = ref(1);
    const rotation = ref(0);
    const downloading = ref(false);
    const safeIndex = computed(() => stepLightboxIndex(props.index, 0, props.items?.length || 0));
    const current = computed(() => props.items?.[safeIndex.value] || null);
    const src = computed(() => resolveLightboxSrc(current.value, props.clientId));
    const hasMultiple = computed(() => (props.items?.length || 0) > 1);
    const zoomPercent = computed(() => Math.round(zoom.value * 100));

    function resetView() { zoom.value = 1; rotation.value = 0; }
    function close() { emit('close'); }
    function setIndex(value) { emit('update:index', stepLightboxIndex(value, 0, props.items?.length || 0)); }
    function go(delta) { if (hasMultiple.value) setIndex(safeIndex.value + delta); }
    function zoomBy(delta) { zoom.value = clampZoom(zoom.value + delta); }
    function rotate() { rotation.value = normalizeRotation(rotation.value + 90); }
    async function download() {
      if (!current.value || downloading.value) return;
      downloading.value = true;
      try { await downloadAttachment(current.value, { clientId: props.clientId }); }
      finally { downloading.value = false; }
    }
    function onKeydown(event) {
      if (!props.open || !event) return;
      if (event.key === 'Escape') { event.preventDefault?.(); close(); return; }
      if (event.key === 'ArrowLeft') { event.preventDefault?.(); go(-1); return; }
      if (event.key === 'ArrowRight') { event.preventDefault?.(); go(1); return; }
      if (event.key === '+' || event.key === '=') zoomBy(LIGHTBOX_ZOOM_STEP);
      if (event.key === '-') zoomBy(-LIGHTBOX_ZOOM_STEP);
    }
    function bindWindow(active) {
      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
      if (active) window.addEventListener('keydown', onKeydown);
      else window.removeEventListener('keydown', onKeydown);
    }
    watch(() => [props.open, props.index], resetView);
    watch(() => props.open, (open) => {
      if (open) resetView();
      bindWindow(open);
    });
    onUnmounted(() => bindWindow(false));

    return {
      zoom, rotation, downloading, safeIndex, current, src, hasMultiple, zoomPercent,
      minZoom: LIGHTBOX_ZOOM_MIN, maxZoom: LIGHTBOX_ZOOM_MAX, zoomStep: LIGHTBOX_ZOOM_STEP,
      close, setIndex, go, zoomBy, rotate, resetView, download, formatBytes,
    };
  },
  template: `
    <Teleport to="body">
      <div v-if="open && current" data-fullscreen-overlay="true" class="fixed inset-0 z-sheet bg-scrim-strong flex flex-col" role="dialog" aria-modal="true" aria-label="图片预览" @click.self="close()">
        <header class="flex items-center justify-between gap-2 px-3 py-2 border-b border-line-subtle bg-surface-1 text-fg-primary">
          <div class="min-w-0 flex flex-col flex-1">
            <span class="text-xs font-medium truncate">{{ current.name || '图片预览' }}</span>
            <span class="text-xs text-fg-muted truncate">{{ formatBytes(current.size) }}<span v-if="current.width && current.height"> · {{ current.width }}×{{ current.height }}</span></span>
          </div>
          <div class="flex items-center gap-1 shrink-0">
            <button type="button" class="btn btn-xs" aria-label="缩小" :disabled="zoom <= minZoom" @click="zoomBy(-zoomStep)"><AppIcon name="minimize" :size="14" /></button>
            <span class="text-xs text-fg-secondary tabular-nums w-12 text-center">{{ zoomPercent }}%</span>
            <button type="button" class="btn btn-xs" aria-label="放大" :disabled="zoom >= maxZoom" @click="zoomBy(zoomStep)"><AppIcon name="maximize" :size="14" /></button>
            <button type="button" class="btn btn-xs" aria-label="重置缩放" @click="resetView()"><AppIcon name="refresh" :size="14" /></button>
            <button type="button" class="btn btn-xs" aria-label="旋转 90 度" @click="rotate()"><AppIcon name="rotateCcw" :size="14" /></button>
            <button type="button" class="btn btn-xs" aria-label="下载图片" :disabled="downloading" @click="download()"><AppIcon name="download" :size="14" /></button>
            <button type="button" class="btn btn-xs" aria-label="关闭图片预览" @click="close()"><AppIcon name="close" :size="16" /></button>
          </div>
        </header>
        <div class="relative flex-1 min-h-0 min-w-0 overflow-hidden flex items-center justify-center p-3" @click.self="close()">
          <button v-if="hasMultiple" type="button" class="btn btn-xs absolute left-3 top-1/2 -translate-y-1/2" aria-label="上一张" @click.stop="go(-1)"><AppIcon name="skipBack" :size="16" /></button>
          <img v-if="src" :src="src" :alt="current.name || '图片预览'" draggable="false" class="max-h-full max-w-full object-contain select-none" :style="{ transform: 'scale(' + zoom + ') rotate(' + rotation + 'deg)' }" />
          <div v-else class="text-xs text-fg-muted">附件已过期或不可预览</div>
          <button v-if="hasMultiple" type="button" class="btn btn-xs absolute right-3 top-1/2 -translate-y-1/2" aria-label="下一张" @click.stop="go(1)"><AppIcon name="skipForward" :size="16" /></button>
          <span v-if="hasMultiple" class="absolute bottom-3 text-xs text-fg-secondary tabular-nums">{{ safeIndex + 1 }} / {{ items.length }}</span>
        </div>
      </div>
    </Teleport>
  `,
});
