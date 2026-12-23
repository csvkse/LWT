// 图片预览面板：单页缩放/平移/旋转/双指/相邻切换 + 垂直条漫 + 翻译阅读入口与单行底栏。
import { computed, defineComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { buildAuthorizedUrl } from '../../api/client.js';
import { API } from '../../config.js';
import AppIcon from '../AppIcon.js';
import EmptyState from '../EmptyState.js';
import ImageStripReaderPane, { readImagePrefs, writeImagePrefs, readImageProgress } from './ImageStripReaderPane.js';
import ImageTranslateOverlay from './ImageTranslateOverlay.js';

function isTypingTarget(el) {
  if (!el) return false;
  const tag = String(el.tagName || '').toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable === true;
}
const SWIPE_NAV_DISTANCE = 50;
const SWIPE_NAV_RATIO = 1.2;
const TAP_SLOP = 6;

export default defineComponent({
  name: 'ImagePreviewPane',
  components: { AppIcon, EmptyState, ImageStripReaderPane, ImageTranslateOverlay },
  props: {
    filePath: { type: String, default: '' },
    fileName: { type: String, default: '' },
    target: { type: String, default: 'container' },
    mediaUrl: { type: String, default: '' },
    siblings: { type: Array, default: () => [] },
    isFullscreen: { type: Boolean, default: false },
  },
  emits: ['download', 'select-entry', 'toggle-fullscreen', 'controls-change'],
  setup(props, { emit }) {
    const imageStageRef = ref(null);
    const imageElRef = ref(null);
    const imageZoom = ref(1);
    const imageRotate = ref(0);
    const imagePan = ref({ x: 0, y: 0 });
    const imageActualSize = ref(false);
    const useOriginalImage = ref(false);
    const imageLoading = ref(false);
    const showLoading = ref(false);
    const displayedSrc = ref('');
    const imageFailed = ref(false);
    const imageDragging = ref(false);
    const imageSize = ref('');
    const prefs = readImagePrefs();
    const readerMode = ref(prefs.mode);
    const stripFitWidth = ref(prefs.fitWidth);
    const controlsVisible = ref(true);
    const translateOpen = ref(false);
    const stripIndex = ref(0);
    const stripOffsetRatio = ref(0);
    let dragOrigin = { x: 0, y: 0, panX: 0, panY: 0 };
    let swipeCandidate = null;
    let pressStart = null;
    const activePointers = new Map();
    let pinchStart = { distance: 0, zoom: 1 };
    const preloaded = new Set();
    let loadSeq = 0;
    let loadingTimer = null;

    const thumbnailUrl = computed(() => buildAuthorizedUrl(API.files.thumbnail, { path: props.filePath, target: props.target || 'container', w: 1920 }));
    const imageSrc = computed(() => (useOriginalImage.value ? props.mediaUrl : thumbnailUrl.value));
    const renderedSrc = computed(() => displayedSrc.value || imageSrc.value);
    const siblingIndex = computed(() => (props.siblings || []).findIndex((item) => item && item.path === props.filePath));
    const siblingTotal = computed(() => (props.siblings || []).length);
    const readerPages = computed(() => {
      const list = (props.siblings || []).filter((item) => item && !item.isDirectory && item.path);
      return list.length ? list : (props.filePath ? [{ path: props.filePath, name: props.fileName }] : []);
    });
    const readerIndex = computed(() => {
      const index = readerPages.value.findIndex((item) => item.path === props.filePath);
      return index >= 0 ? index : 0;
    });
    const stripEntry = computed(() => readerPages.value[stripIndex.value] || readerPages.value[readerIndex.value] || null);
    const displayIndex = computed(() => (readerMode.value === 'strip' ? stripIndex.value : siblingIndex.value));
    const displayTotal = computed(() => (readerMode.value === 'strip' ? readerPages.value.length : siblingTotal.value));
    const translatePath = computed(() => (readerMode.value === 'strip' && stripEntry.value ? stripEntry.value.path : props.filePath));
    const translateName = computed(() => (readerMode.value === 'strip' && stripEntry.value ? (stripEntry.value.name || String(stripEntry.value.path || '').split('/').pop() || '') : props.fileName));
    const showToolbar = computed(() => !props.isFullscreen || controlsVisible.value);
    const isFitState = computed(() => !imageActualSize.value && imageZoom.value <= 1.01 && imageRotate.value === 0);
    const fitToggleLabel = computed(() => (isFitState.value ? '1:1' : '适应'));
    const fitToggleTitle = computed(() => (isFitState.value ? '1:1 原始像素 (1)' : '适应窗口 (0)'));
    const imageStyle = computed(() => ({
      transform: `translate(${imagePan.value.x}px, ${imagePan.value.y}px) scale(${imageZoom.value}) rotate(${imageRotate.value}deg)`,
      transition: imageDragging.value ? 'none' : 'transform 0.12s ease',
      cursor: imageDragging.value ? 'grabbing' : 'grab',
      userSelect: 'none',
    }));

    function initStripPosition() {
      let index = readerIndex.value;
      const saved = readImageProgress(props.target, props.filePath);
      if (saved && saved.path === props.filePath) index = Math.min(readerPages.value.length - 1, Math.max(0, Number(saved.index) || 0));
      else if (saved && saved.path) {
        const savedIndex = readerPages.value.findIndex((item) => item.path === saved.path);
        if (savedIndex >= 0 && readerPages.value[index]?.path !== props.filePath) index = savedIndex;
      }
      stripIndex.value = Math.max(0, index);
      stripOffsetRatio.value = saved && saved.path === props.filePath ? Math.min(1, Math.max(0, Number(saved.offsetRatio) || 0)) : 0;
    }
    if (readerMode.value === 'strip') initStripPosition();
    else stripIndex.value = readerIndex.value;

    function toggleReaderMode() {
      const next = readerMode.value === 'strip' ? 'single' : 'strip';
      if (next === 'strip') {
        initStripPosition();
        controlsVisible.value = true;
      } else {
        const entry = readerPages.value[stripIndex.value];
        controlsVisible.value = true;
        reset();
        if (entry && entry.path && entry.path !== props.filePath) emit('select-entry', entry);
      }
      readerMode.value = next;
      writeImagePrefs({ mode: next, fitWidth: stripFitWidth.value });
    }
    function onStripActive(payload) {
      const index = Number(payload?.index);
      if (Number.isFinite(index)) stripIndex.value = Math.min(readerPages.value.length - 1, Math.max(0, index));
    }
    function toggleControls() { if (props.isFullscreen) controlsVisible.value = !controlsVisible.value; }

    const pointerPoints = () => Array.from(activePointers.values());
    const pointerDistance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) || 1;
    function resetPointers() {
      activePointers.clear();
      swipeCandidate = null;
      pinchStart = { distance: 0, zoom: 1 };
      imageDragging.value = false;
      pressStart = null;
    }
    const canSwipeSiblings = () => imageZoom.value <= 1.01 && !imageActualSize.value && siblingTotal.value > 1;
    function preloadAdjacent() {
      const list = props.siblings || [];
      const idx = siblingIndex.value;
      if (idx < 0 || list.length < 2) return;
      for (const item of [list[(idx + 1) % list.length], list[(idx - 1 + list.length) % list.length]]) {
        if (!item?.path || item.path === props.filePath) continue;
        const url = buildAuthorizedUrl(API.files.thumbnail, { path: item.path, target: props.target || 'container', w: 1920 });
        if (preloaded.has(url)) continue;
        if (preloaded.size > 40) preloaded.clear();
        preloaded.add(url);
        const img = new Image();
        img.src = url;
      }
    }
    function clearLoadingTimer() { if (loadingTimer) { clearTimeout(loadingTimer); loadingTimer = null; } }
    function scheduleLoadingIndicator(seq) {
      clearLoadingTimer();
      loadingTimer = setTimeout(() => { if (seq === loadSeq && imageLoading.value) showLoading.value = true; }, 180);
    }
    function loadImageSource(src, { resetTransform = false, allowFallback = false } = {}) {
      const seq = ++loadSeq;
      imageLoading.value = true; showLoading.value = false; imageFailed.value = false;
      if (!src) { clearLoadingTimer(); imageLoading.value = false; displayedSrc.value = ''; return; }
      if (typeof Image !== 'function') {
        clearLoadingTimer();
        if (resetTransform) { imageZoom.value = 1; imageRotate.value = 0; imagePan.value = { x: 0, y: 0 }; imageActualSize.value = false; }
        displayedSrc.value = src;
        return;
      }
      scheduleLoadingIndicator(seq);
      const loader = new Image();
      const commit = () => {
        if (seq !== loadSeq) return;
        clearLoadingTimer();
        if (resetTransform) { imageZoom.value = 1; imageRotate.value = 0; imagePan.value = { x: 0, y: 0 }; imageActualSize.value = false; }
        displayedSrc.value = src; imageLoading.value = false; showLoading.value = false; imageFailed.value = false;
        if (loader.naturalWidth) imageSize.value = `${loader.naturalWidth} × ${loader.naturalHeight}`;
        clampCurrentPan();
      };
      loader.onload = () => { if (typeof loader.decode === 'function') loader.decode().then(commit, commit); else commit(); };
      loader.onerror = () => {
        if (seq !== loadSeq) return;
        if (allowFallback && !useOriginalImage.value && props.mediaUrl && props.mediaUrl !== src) {
          useOriginalImage.value = true;
          loadImageSource(props.mediaUrl, { resetTransform, allowFallback: false });
          return;
        }
        clearLoadingTimer(); imageLoading.value = false; showLoading.value = false; imageFailed.value = true;
      };
      loader.src = src;
      if (loader.complete && loader.naturalWidth > 0) commit();
    }
    function reset() {
      resetPointers();
      useOriginalImage.value = false;
      preloadAdjacent();
      loadImageSource(thumbnailUrl.value, { resetTransform: true, allowFallback: true });
    }
    watch(() => [props.filePath, props.mediaUrl], (_next, previous) => {
      if (readerMode.value === 'strip') {
        if (previous !== undefined) { stripIndex.value = readerIndex.value; stripOffsetRatio.value = 0; }
      } else reset();
    }, { immediate: true });
    watch(() => props.isFullscreen, () => { controlsVisible.value = true; nextTick(() => clampCurrentPan()); });

    function clampPan(nextX, nextY) {
      const stage = imageStageRef.value;
      const img = imageElRef.value;
      if (!stage || !img) return { x: nextX, y: nextY };
      const baseW = img.offsetWidth, baseH = img.offsetHeight;
      if (!baseW || !baseH) return { x: 0, y: 0 };
      const swapped = Math.abs(imageRotate.value) % 180 === 90;
      const effW = (swapped ? baseH : baseW) * imageZoom.value;
      const effH = (swapped ? baseW : baseH) * imageZoom.value;
      const maxX = Math.max(0, (effW - stage.clientWidth) / 2);
      const maxY = Math.max(0, (effH - stage.clientHeight) / 2);
      return { x: Math.max(-maxX, Math.min(maxX, nextX)), y: Math.max(-maxY, Math.min(maxY, nextY)) };
    }
    const clampCurrentPan = () => { imagePan.value = clampPan(imagePan.value.x, imagePan.value.y); };
    const clampZoom = (value) => Math.min(4, Math.max(0.25, Math.round(value * 100) / 100));
    function maybeUpgrade(nextZoom) {
      if (nextZoom > 1.1 && !useOriginalImage.value) { useOriginalImage.value = true; loadImageSource(props.mediaUrl, { resetTransform: false, allowFallback: false }); }
    }
    function zoomIn() { const next = clampZoom(imageZoom.value * 1.25); imageZoom.value = next; maybeUpgrade(next); clampCurrentPan(); }
    function zoomOut() { imageZoom.value = clampZoom(imageZoom.value / 1.25); clampCurrentPan(); }
    function rotateImage() { imageRotate.value = (imageRotate.value + 90) % 360; clampCurrentPan(); }
    function zoomActual() {
      imageActualSize.value = true; imageZoom.value = 1; imagePan.value = { x: 0, y: 0 };
      if (!useOriginalImage.value) { useOriginalImage.value = true; loadImageSource(props.mediaUrl, { resetTransform: false, allowFallback: false }); }
    }
    function fitImage() { imageActualSize.value = false; imageZoom.value = 1; imageRotate.value = 0; imagePan.value = { x: 0, y: 0 }; }
    function toggleImageOriginal() { useOriginalImage.value = !useOriginalImage.value; loadImageSource(imageSrc.value, { resetTransform: false, allowFallback: !useOriginalImage.value }); }
    function toggleActualOrFit() { if (imageActualSize.value || imageZoom.value > 1.01) fitImage(); else zoomActual(); }

    function onImageWheel(event) {
      if (imageFailed.value) return;
      if (event.ctrlKey || event.metaKey) {
        const next = clampZoom(imageZoom.value * (event.deltaY < 0 ? 1.1 : 1 / 1.1));
        imageZoom.value = next; maybeUpgrade(next); clampCurrentPan();
        return;
      }
      const nextX = imagePan.value.x - (event.deltaX || 0) - (event.shiftKey ? event.deltaY : 0);
      const nextY = imagePan.value.y - (event.shiftKey ? 0 : event.deltaY);
      imagePan.value = clampPan(nextX, nextY);
    }
    function onImagePointerDown(event) {
      if (imageFailed.value || (typeof event.button === 'number' && event.button > 0)) return;
      if (event.target?.closest?.('button')) return;
      activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      try { event.currentTarget?.setPointerCapture?.(event.pointerId); } catch { /* ignore */ }
      imageDragging.value = true;
      if (activePointers.size >= 2) {
        swipeCandidate = null;
        const [a, b] = pointerPoints();
        pinchStart = { distance: pointerDistance(a, b), zoom: imageZoom.value };
        return;
      }
      dragOrigin = { x: event.clientX, y: event.clientY, panX: imagePan.value.x, panY: imagePan.value.y };
      pressStart = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
      swipeCandidate = event.pointerType === 'touch' && canSwipeSiblings()
        ? { id: event.pointerId, x: event.clientX, y: event.clientY, lastX: event.clientX, lastY: event.clientY, panX: imagePan.value.x, panY: imagePan.value.y, active: false }
        : null;
    }
    function onImagePointerMove(event) {
      const tracked = activePointers.get(event.pointerId);
      if (!tracked) return;
      tracked.x = event.clientX; tracked.y = event.clientY;
      if (pressStart && pressStart.id === event.pointerId && (Math.abs(event.clientX - pressStart.x) > TAP_SLOP || Math.abs(event.clientY - pressStart.y) > TAP_SLOP)) pressStart.moved = true;
      if (activePointers.size >= 2) {
        swipeCandidate = null;
        const [a, b] = pointerPoints();
        const next = clampZoom(pinchStart.zoom * (pointerDistance(a, b) / (pinchStart.distance || 1)));
        if (next !== imageZoom.value) { imageZoom.value = next; maybeUpgrade(next); clampCurrentPan(); }
        return;
      }
      if (swipeCandidate && swipeCandidate.id === event.pointerId) {
        const dx = event.clientX - swipeCandidate.x;
        const dy = event.clientY - swipeCandidate.y;
        swipeCandidate.lastX = event.clientX; swipeCandidate.lastY = event.clientY;
        if (!swipeCandidate.active && canSwipeSiblings() && Math.abs(dx) > SWIPE_NAV_DISTANCE && Math.abs(dx) > Math.abs(dy) * SWIPE_NAV_RATIO) {
          swipeCandidate.active = true;
          imagePan.value = { x: swipeCandidate.panX, y: swipeCandidate.panY };
        }
        if (swipeCandidate.active) { if (event.cancelable) event.preventDefault(); return; }
      }
      if (!imageDragging.value) return;
      imagePan.value = clampPan(dragOrigin.panX + event.clientX - dragOrigin.x, dragOrigin.panY + event.clientY - dragOrigin.y);
    }
    function onImagePointerUp(event) {
      activePointers.delete(event.pointerId);
      try { event.currentTarget?.releasePointerCapture?.(event.pointerId); } catch { /* ignore */ }
      if (activePointers.size >= 2) return;
      if (activePointers.size === 1) {
        swipeCandidate = null;
        const [p] = pointerPoints();
        dragOrigin = { x: p.x, y: p.y, panX: imagePan.value.x, panY: imagePan.value.y };
        return;
      }
      const candidate = swipeCandidate && swipeCandidate.id === event.pointerId ? swipeCandidate : null;
      const press = pressStart && pressStart.id === event.pointerId ? pressStart : null;
      swipeCandidate = null; pressStart = null;
      if (candidate && event?.type !== 'pointercancel' && canSwipeSiblings()) {
        const x = Number.isFinite(event?.clientX) ? event.clientX : candidate.lastX;
        const y = Number.isFinite(event?.clientY) ? event.clientY : candidate.lastY;
        const dx = x - candidate.x, dy = y - candidate.y;
        if (Math.abs(dx) > SWIPE_NAV_DISTANCE && Math.abs(dx) > Math.abs(dy) * SWIPE_NAV_RATIO) {
          imagePan.value = { x: candidate.panX, y: candidate.panY };
          imageDragging.value = false; pinchStart = { distance: 0, zoom: imageZoom.value };
          stepSibling(dx < 0 ? 1 : -1);
          return;
        }
      }
      if (press && !press.moved && event?.type !== 'pointercancel' && props.isFullscreen) toggleControls();
      pinchStart = { distance: 0, zoom: imageZoom.value };
      imageDragging.value = false;
    }
    function onImageLoad(event) {
      clearLoadingTimer(); imageLoading.value = false; showLoading.value = false; imageFailed.value = false;
      const el = event && event.target;
      if (el && el.naturalWidth) imageSize.value = `${el.naturalWidth} × ${el.naturalHeight}`;
      clampCurrentPan();
    }
    function onImageError() {
      if (!useOriginalImage.value) { useOriginalImage.value = true; loadImageSource(props.mediaUrl, { resetTransform: false, allowFallback: false }); return; }
      clearLoadingTimer(); imageLoading.value = false; showLoading.value = false; imageFailed.value = true;
    }
    function stepSibling(delta) {
      const list = props.siblings || [];
      const index = siblingIndex.value;
      if (index < 0 || list.length < 2) return;
      emit('select-entry', list[(index + delta + list.length) % list.length]);
    }
    function onKeydown(event) {
      if (event.defaultPrevented || isTypingTarget(document.activeElement)) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (readerMode.value === 'strip') return;
      const key = String(event.key);
      if (key === 'ArrowLeft') { event.preventDefault(); stepSibling(-1); }
      else if (key === 'ArrowRight') { event.preventDefault(); stepSibling(1); }
      else if (key === '0') { event.preventDefault(); toggleActualOrFit(); }
      else if (key === '1') { event.preventDefault(); zoomActual(); }
      else if (key === '+' || key === '=') { event.preventDefault(); zoomIn(); }
      else if (key === '-') { event.preventDefault(); zoomOut(); }
      else if (key === 'r' || key === 'R') { event.preventDefault(); rotateImage(); }
    }
    function onResize() { clampCurrentPan(); }
    watch(() => showToolbar.value, (visible) => { emit('controls-change', visible); }, { immediate: true });
    onMounted(() => { window.addEventListener('keydown', onKeydown); window.addEventListener('resize', onResize); });
    onBeforeUnmount(() => {
      window.removeEventListener('keydown', onKeydown); window.removeEventListener('resize', onResize);
      clearLoadingTimer(); loadSeq += 1; resetPointers();
    });

    return {
      imageStageRef, imageElRef, imageSrc, renderedSrc, displayedSrc, imageZoom, imageRotate, imagePan, imageActualSize, useOriginalImage, imageLoading, showLoading, imageFailed, imageDragging, imageSize,
      siblingIndex, siblingTotal, readerPages, readerIndex, stripIndex, stripOffsetRatio, stripEntry, displayIndex, displayTotal, readerMode, stripFitWidth, controlsVisible, translateOpen, translatePath, translateName, showToolbar, fitToggleLabel, fitToggleTitle, imageStyle,
      zoomIn, zoomOut, rotateImage, zoomActual, fitImage, toggleImageOriginal, toggleActualOrFit, toggleReaderMode, onStripActive, toggleControls,
      onImageWheel, onImagePointerDown, onImagePointerMove, onImagePointerUp, onImageLoad, onImageError, stepSibling,
      emitDownload: () => emit('download'),
    };
  },
  template: `
    <div class="relative w-full h-full flex-1 min-h-0 min-w-0 flex flex-col overflow-hidden gap-0 p-0" :class="isFullscreen ? 'gap-0 p-0' : ''">
      <ImageStripReaderPane v-if="readerMode === 'strip'" :file-path="filePath" :target="target" :siblings="readerPages" :initial-index="stripIndex" :initial-offset-ratio="stripOffsetRatio" :fit-width="stripFitWidth" :is-fullscreen="isFullscreen" @active-change="onStripActive($event)" @toggle-controls="toggleControls()" />
      <div v-else ref="imageStageRef" class="lwt-pv-media-stage w-full min-w-0 touch-none" :class="isFullscreen ? 'rounded-none border-0' : 'rounded-none border-0'" @wheel.prevent="onImageWheel($event)" @pointerdown="onImagePointerDown($event)" @pointermove="onImagePointerMove($event)" @pointerup="onImagePointerUp($event)" @pointercancel="onImagePointerUp($event)" @dblclick="toggleActualOrFit()">
        <div v-if="imageFailed" class="p-4"><EmptyState icon="image" title="图片加载失败" description="浏览器可能不支持该格式（如 HEIC/TIFF）或文件不可访问。" action-label="下载原图" @action="emitDownload()" /></div>
        <img ref="imageElRef" v-show="!imageFailed && renderedSrc" :src="renderedSrc" :style="imageStyle" :class="imageActualSize ? 'block max-w-none max-h-none pointer-events-none' : 'block max-w-full max-h-full object-contain pointer-events-none'" alt="图片预览" draggable="false" @load="onImageLoad($event)" @error="onImageError()" />
        <div v-if="showLoading" class="pointer-events-none absolute top-3 right-3 z-20 inline-flex items-center gap-1.5 rounded-full bg-surface-2/90 px-2.5 py-1 text-xs text-fg-secondary shadow-sm" role="status" aria-live="polite" data-testid="image-loading-badge">
          <span class="w-3.5 h-3.5 rounded-full border-2 border-action border-t-transparent animate-spin"></span>
          <span>加载中…</span>
        </div>
        <button v-if="siblingTotal > 1" type="button" class="hidden sm:inline-flex absolute left-2 top-1/2 -translate-y-1/2 z-30 preview-icon-btn hit-target rounded-full bg-surface-2/80" aria-label="上一张" title="上一张" @click.stop="stepSibling(-1)"><AppIcon name="chevron-left" :size="18" /></button>
        <button v-if="siblingTotal > 1" type="button" class="hidden sm:inline-flex absolute right-2 top-1/2 -translate-y-1/2 z-30 preview-icon-btn hit-target rounded-full bg-surface-2/80" aria-label="下一张" title="下一张" @click.stop="stepSibling(1)"><AppIcon name="chevron-right" :size="18" /></button>
      </div>
      <span v-if="displayTotal > 1 && showToolbar" class="lwt-pv-counter sm:hidden pointer-events-none tabular-nums" data-testid="image-mobile-counter">{{ displayIndex >= 0 ? displayIndex + 1 : 0 }} / {{ displayTotal }}</span>
      <div v-show="showToolbar" class="preview-toolbar min-w-0 shrink-0 flex-nowrap items-center justify-center overflow-hidden bg-transparent pointer-events-none" :class="isFullscreen ? 'absolute inset-x-0 bottom-0 z-30 px-2 py-2 pointer-events-none' : 'absolute inset-x-0 bottom-3 z-30 px-2 pointer-events-none'" :style="isFullscreen ? 'padding-bottom: calc(0.5rem + env(safe-area-inset-bottom, 0px));' : ''" data-testid="image-toolbar">
        <div class="ds-capsule pointer-events-auto shrink-0 max-w-full" role="toolbar" aria-label="图片预览控制">
          <span class="ds-capsule__item pointer-events-none shrink-0 tabular-nums" aria-hidden="true">{{ Math.round(imageZoom * 100) }}%</span>
          <span class="text-fg-muted hidden md:inline-block shrink-0 px-1 text-xs tabular-nums">{{ imageSize || '—' }}</span>
          <span class="ds-capsule__sep shrink-0" aria-hidden="true"></span>
          <button type="button" class="ds-capsule__item shrink-0" :class="imageActualSize ? 'is-active' : ''" data-testid="image-fit-toggle" :aria-pressed="imageActualSize ? 'true' : 'false'" :aria-label="fitToggleTitle" :title="fitToggleTitle" @click="toggleActualOrFit()"><AppIcon :name="imageActualSize ? 'minimize' : 'maximize'" :size="14" /><span>{{ fitToggleLabel }}</span></button>
          <button type="button" class="ds-capsule__item hidden sm:inline-flex shrink-0" aria-label="缩小" title="缩小 (-)" @click="zoomOut()"><AppIcon name="zoomOut" :size="16" /></button>
          <button type="button" class="ds-capsule__item hidden sm:inline-flex shrink-0" aria-label="放大" title="放大 (+)" @click="zoomIn()"><AppIcon name="zoomIn" :size="16" /></button>
          <button type="button" class="ds-capsule__item shrink-0" aria-label="旋转 90°" title="旋转 90° (R)" @click="rotateImage()"><AppIcon name="rotateCw" :size="16" /></button>
          <span class="ds-capsule__sep shrink-0" aria-hidden="true"></span>
          <button type="button" class="ds-capsule__item shrink-0" :class="readerMode === 'strip' ? 'is-active' : ''" data-testid="image-reader-mode" :aria-pressed="readerMode === 'strip' ? 'true' : 'false'" :aria-label="readerMode === 'strip' ? '切换为单页模式' : '切换为条漫垂直滚动模式'" :title="readerMode === 'strip' ? '切换为单页模式' : '条漫垂直滚动模式'" @click="toggleReaderMode()"><AppIcon :name="readerMode === 'strip' ? 'image' : 'book'" :size="16" /></button>
          <button type="button" class="ds-capsule__item is-accent shrink-0" :class="translateOpen ? 'is-active' : ''" data-testid="image-translate-btn" :aria-pressed="translateOpen ? 'true' : 'false'" aria-label="AI 翻译阅读" title="AI 翻译阅读" @click="translateOpen = !translateOpen"><AppIcon name="globe" :size="16" /></button>
          <button type="button" class="ds-capsule__item shrink-0" :class="useOriginalImage ? 'is-active' : ''" data-testid="image-quality" :aria-pressed="useOriginalImage ? 'true' : 'false'" :aria-label="useOriginalImage ? '切换为缩略图' : '加载原图'" :title="useOriginalImage ? '当前为原图，点击切换缩略图' : '当前为缩略图，点击加载原图'" @click="toggleImageOriginal()"><AppIcon name="image" :size="14" /><span class="hidden sm:inline">{{ useOriginalImage ? '原图' : '缩略图' }}</span></button>
          <span v-if="displayTotal > 1" class="text-fg-muted hidden sm:inline-block shrink-0 px-1 text-xs text-center tabular-nums">{{ displayIndex >= 0 ? displayIndex + 1 : 0 }} / {{ displayTotal }}</span>
          <button v-if="!isFullscreen" type="button" class="ds-capsule__item shrink-0" data-testid="image-fullscreen-btn" aria-label="全屏预览 (F)" title="全屏预览 (F)" @click="$emit('toggle-fullscreen')"><AppIcon name="expand" :size="16" /></button>
        </div>
      </div>
      <ImageTranslateOverlay v-if="translateOpen" :key="translatePath" :file-path="translatePath" :file-name="translateName" :target="target" @close="translateOpen = false" />
    </div>
  `,
});
