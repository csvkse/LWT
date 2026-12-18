// 图片垂直条漫阅读面板：连续滚动、懒加载/离屏释放、页码同步与阅读进度持久化。
import { computed, defineComponent, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { buildAuthorizedUrl, readUiStorage, writeUiStorage } from '../../api/client.js';
import { API } from '../../config.js';
import AppIcon from '../AppIcon.js';

export const IMAGE_PREFS_KEY = 'lwt.image.reader.prefs.v1';
export const IMAGE_PROGRESS_KEY = 'lwt.image.progress.v1';
export const DEFAULT_PAGE_RATIO = 1.4;
const THUMB_WIDTH = 1440;
const MOUNT_BACK = 1;
const MOUNT_AHEAD = 2;
const RELEASE_DISTANCE = 6;
const PROGRESS_LIMIT = 50;

export function normalizeImagePrefs(raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  const width = Number(value.fitWidth);
  return { mode: value.mode === 'strip' ? 'strip' : 'single', fitWidth: Number.isFinite(width) ? Math.min(100, Math.max(40, Math.round(width))) : 100 };
}
export const readImagePrefs = () => normalizeImagePrefs(readUiStorage(IMAGE_PREFS_KEY, null));
export function writeImagePrefs(patch = {}) {
  const next = normalizeImagePrefs({ ...readImagePrefs(), ...(patch || {}) });
  writeUiStorage(IMAGE_PREFS_KEY, next);
  return next;
}
function directoryOf(path) {
  const value = String(path || '');
  const index = value.lastIndexOf('/');
  return index >= 0 ? value.slice(0, index) : '';
}
export const imageProgressBucket = (target, path) => `${target || 'container'}|${directoryOf(path)}`;
export function readImageProgress(target, path) {
  const store = readUiStorage(IMAGE_PROGRESS_KEY, {});
  const bucket = store && typeof store === 'object' ? store[imageProgressBucket(target, path)] : null;
  if (!bucket || typeof bucket !== 'object') return null;
  const index = Number(bucket.index);
  const offsetRatio = Number(bucket.offsetRatio);
  return { path: String(bucket.path || ''), index: Number.isFinite(index) ? Math.max(0, Math.floor(index)) : 0, offsetRatio: Number.isFinite(offsetRatio) ? Math.min(1, Math.max(0, offsetRatio)) : 0, updatedAt: Number(bucket.updatedAt) || 0 };
}
export function saveImageProgress(target, path, patch = {}) {
  const store = readUiStorage(IMAGE_PROGRESS_KEY, {});
  const next = store && typeof store === 'object' ? { ...store } : {};
  const bucket = imageProgressBucket(target, path);
  const index = Number(patch.index);
  const offsetRatio = Number(patch.offsetRatio);
  next[bucket] = { path: String(path || ''), index: Number.isFinite(index) ? Math.max(0, Math.floor(index)) : 0, offsetRatio: Number.isFinite(offsetRatio) ? Math.min(1, Math.max(0, offsetRatio)) : 0, updatedAt: Date.now() };
  const trimmed = Object.fromEntries(Object.entries(next).sort((a, b) => (Number(b[1]?.updatedAt) || 0) - (Number(a[1]?.updatedAt) || 0)).slice(0, PROGRESS_LIMIT));
  writeUiStorage(IMAGE_PROGRESS_KEY, trimmed);
  return trimmed[bucket];
}

export default defineComponent({
  name: 'ImageStripReaderPane',
  components: { AppIcon },
  props: {
    filePath: { type: String, default: '' },
    target: { type: String, default: 'container' },
    siblings: { type: Array, default: () => [] },
    initialIndex: { type: Number, default: 0 },
    initialOffsetRatio: { type: Number, default: 0 },
    fitWidth: { type: Number, default: 100 },
    isFullscreen: { type: Boolean, default: false },
  },
  emits: ['active-change', 'toggle-controls'],
  setup(props, { emit }) {
    const scrollRef = ref(null);
    const pages = computed(() => (props.siblings || []).filter((item) => item && item.path));
    const mounted = reactive({}), failed = reactive({}), fallback = reactive({}), ratios = reactive({});
    const activeIndex = ref(0);
    let observer = null, observedNodes = [], lastSaved = { index: -1, ratio: -1 }, currentRatio = 0, destroyed = false;
    function clampIndex(value) {
      const total = pages.value.length;
      if (!total) return 0;
      const number = Number(value);
      return Math.min(total - 1, Math.max(0, Number.isFinite(number) ? Math.floor(number) : 0));
    }
    const shouldMount = (index) => Boolean(mounted[index]);
    const pageRatio = (index) => (Number(ratios[index]) > 0 ? Number(ratios[index]) : DEFAULT_PAGE_RATIO);
    const pageStyle = (index) => ({ aspectRatio: `1 / ${pageRatio(index)}` });
    const fitStyle = computed(() => ({ width: `${Math.min(100, Math.max(40, Number(props.fitWidth) || 100))}%`, maxWidth: '1120px' }));
    function pageSrc(item, index) {
      const target = props.target || 'container';
      if (fallback[index]) return buildAuthorizedUrl(API.files.download, { path: item.path, target, inline: true });
      return buildAuthorizedUrl(API.files.thumbnail, { path: item.path, target, w: THUMB_WIDTH });
    }
    function mountPage(index) { if (index >= 0 && index < pages.value.length && !mounted[index]) mounted[index] = true; }
    function releasePage(index) { if (mounted[index]) delete mounted[index]; }
    function ensureWindow(center) { for (let i = center - MOUNT_BACK; i <= center + MOUNT_AHEAD; i += 1) mountPage(i); }
    function releaseFar(center) {
      for (const key of Object.keys(mounted)) if (Math.abs(Number(key) - center) > RELEASE_DISTANCE) releasePage(Number(key));
    }
    function pageNodes() {
      const root = scrollRef.value;
      if (!root || typeof root.querySelectorAll !== 'function') return [];
      try { return Array.from(root.querySelectorAll('[data-page-index]')); } catch { return []; }
    }
    function indexOfNode(node) {
      const raw = node?.dataset?.pageIndex ?? node?.getAttribute?.('data-page-index');
      const index = Number(raw);
      return Number.isFinite(index) ? index : -1;
    }
    function offsetTopOf(node) {
      const root = scrollRef.value;
      const rect = node?.getBoundingClientRect?.(), rootRect = root?.getBoundingClientRect?.();
      if (rect && rootRect) return rect.top - rootRect.top + (Number(root?.scrollTop) || 0);
      return Number(node?.offsetTop) || 0;
    }
    function offsetHeightOf(node) {
      const rect = node?.getBoundingClientRect?.() || {};
      const height = Number(node?.offsetHeight) || Number(rect.height) || 0;
      return height > 0 ? height : 1;
    }
    function detachObserver() {
      if (observer && typeof observer.disconnect === 'function') { try { observer.disconnect(); } catch { /* ignore */ } }
      observer = null;
    }
    function onIntersect(entries) {
      for (const entry of entries || []) {
        const index = indexOfNode(entry?.target);
        if (index < 0) continue;
        if (entry.isIntersecting) mountPage(index);
        else if (Math.abs(index - activeIndex.value) > RELEASE_DISTANCE) releasePage(index);
      }
    }
    function attachObserver() {
      detachObserver();
      if (typeof IntersectionObserver !== 'function') return false;
      try {
        observer = new IntersectionObserver(onIntersect, { root: scrollRef.value || null, rootMargin: '600px 0px', threshold: 0.01 });
        for (const node of observedNodes) { try { observer.observe(node); } catch { /* ignore */ } }
        return true;
      } catch { observer = null; return false; }
    }
    function restorePosition() {
      const root = scrollRef.value;
      if (!root) return;
      const node = pageNodes().find((item) => indexOfNode(item) === activeIndex.value);
      const top = node ? offsetTopOf(node) : 0, height = node ? offsetHeightOf(node) : 0;
      const target = Math.max(0, top + height * Math.min(1, Math.max(0, Number(props.initialOffsetRatio) || 0)));
      if (typeof root.scrollTo === 'function') { try { root.scrollTo({ top: target, behavior: 'auto' }); return; } catch { /* ignore */ } }
      root.scrollTop = target;
    }
    function goToPage(index, smooth = true) {
      const next = clampIndex(index);
      activeIndex.value = next;
      ensureWindow(next);
      releaseFar(next);
      const root = scrollRef.value;
      if (root) {
        const node = pageNodes().find((item) => indexOfNode(item) === next);
        const top = node ? offsetTopOf(node) : 0;
        if (typeof root.scrollTo === 'function') { try { root.scrollTo({ top, behavior: smooth ? 'smooth' : 'auto' }); return; } catch { /* ignore */ } }
        root.scrollTop = top;
      }
    }
    function persistProgress(index, offsetRatio, force = false) {
      const entry = pages.value[index];
      if (!entry) return;
      const rounded = Math.round(Math.min(1, Math.max(0, offsetRatio)) * 100) / 100;
      currentRatio = rounded;
      if (!force && lastSaved.index === index && Math.abs(lastSaved.ratio - rounded) < 0.04) return;
      lastSaved = { index, ratio: rounded };
      saveImageProgress(props.target, entry.path, { index, offsetRatio: rounded });
    }
    function computeActive(scrollTop, viewportHeight) {
      const root = scrollRef.value;
      const nodes = pageNodes();
      const probe = scrollTop + Math.max(40, viewportHeight * 0.35);
      if (nodes.length) {
        let best = 0;
        for (const node of nodes) {
          const index = indexOfNode(node);
          if (index < 0) continue;
          const top = offsetTopOf(node);
          if (top <= probe + 1) best = index;
          else break;
        }
        return clampIndex(best);
      }
      const width = Number(root?.clientWidth) || 800;
      return clampIndex(Math.round(scrollTop / Math.max(1, pageRatio(activeIndex.value) * width)));
    }
    function onScroll() {
      if (destroyed) return;
      const root = scrollRef.value;
      const scrollTop = Number(root?.scrollTop) || 0, viewportHeight = Number(root?.clientHeight) || 0;
      const index = computeActive(scrollTop, viewportHeight);
      if (index !== activeIndex.value) {
        activeIndex.value = index;
        ensureWindow(index);
        releaseFar(index);
        emit('active-change', { index, entry: pages.value[index] || null });
      }
      const node = pageNodes().find((item) => indexOfNode(item) === index);
      if (node) persistProgress(index, (scrollTop + viewportHeight * 0.2 - offsetTopOf(node)) / Math.max(1, offsetHeightOf(node)));
      else persistProgress(index, currentRatio);
    }
    function onPageLoad(index, event) {
      const image = event?.target || event?.currentTarget;
      const width = Number(image?.naturalWidth) || 0, height = Number(image?.naturalHeight) || 0;
      if (!width || !height || !(index >= 0 && index < pages.value.length)) return;
      const root = scrollRef.value, before = Number(root?.scrollHeight) || 0;
      ratios[index] = Math.min(20, Math.max(0.05, height / width));
      if (root && index < activeIndex.value) {
        nextTick(() => { if (!destroyed) { const delta = (Number(root.scrollHeight) || before) - before; if (delta) root.scrollTop = (Number(root.scrollTop) || 0) + delta; } });
      }
    }
    function onPageError(index) {
      if (!fallback[index]) { fallback[index] = true; return; }
      if (mounted[index]) delete mounted[index];
      failed[index] = true;
    }
    function retryPage(index) { delete failed[index]; delete fallback[index]; mountPage(index); }
    function onStageClick(event) { if (!event?.target?.closest?.('button')) emit('toggle-controls'); }
    function onKeydown(event) {
      if (event.defaultPrevented || !props.isFullscreen) return;
      if (event.key === 'ArrowDown' || event.key === 'PageDown') { event.preventDefault?.(); goToPage(activeIndex.value + 1, true); }
      else if (event.key === 'ArrowUp' || event.key === 'PageUp') { event.preventDefault?.(); goToPage(activeIndex.value - 1, true); }
    }
    watch(() => props.initialIndex, (value) => {
      const next = clampIndex(value);
      if (next !== activeIndex.value) nextTick(() => goToPage(next, false));
    });
    onMounted(async () => {
      activeIndex.value = clampIndex(props.initialIndex);
      ensureWindow(activeIndex.value);
      await nextTick();
      if (destroyed) return;
      observedNodes = pageNodes();
      attachObserver();
      restorePosition();
    });
    onBeforeUnmount(() => {
      if (!destroyed && pages.value[activeIndex.value]) persistProgress(activeIndex.value, currentRatio, true);
      destroyed = true;
      detachObserver();
      observedNodes = [];
    });

    return {
      scrollRef, pages, activeIndex, shouldMount, pageRatio, pageStyle, fitStyle, pageSrc,
      failed, onScroll, onPageLoad, onPageError, retryPage, onStageClick, goToPage, onKeydown,
    };
  },
  template: `
    <div ref="scrollRef" class="relative w-full h-full flex-1 min-h-0 min-w-0 overflow-y-auto overflow-x-hidden overscroll-contain bg-surface-0 select-none touch-pan-y" data-testid="image-strip-reader" tabindex="0" @scroll.passive="onScroll()" @click="onStageClick($event)" @keydown="onKeydown($event)">
      <div class="mx-auto flex w-full flex-col items-center" :style="fitStyle">
        <div v-for="(item, index) in pages" :key="item.path || index" class="relative flex w-full shrink-0 items-center justify-center bg-surface-1" :data-page-index="index" :data-page-path="item.path" :style="pageStyle(index)">
          <img v-if="shouldMount(index) && !failed[index]" :src="pageSrc(item, index)" class="block h-full w-full object-contain select-none" :alt="item.name || ('第 ' + (index + 1) + ' 页')" draggable="false" @load="onPageLoad(index, $event)" @error="onPageError(index)" />
          <div v-else-if="failed[index]" class="flex flex-col items-center justify-center gap-2 p-4 text-xs text-fg-muted" data-testid="image-strip-error">
            <span>第 {{ index + 1 }} 页加载失败</span>
            <button type="button" class="btn btn-xs hit-target" @click.stop="retryPage(index)"><AppIcon name="refresh" :size="13" /><span>重试</span></button>
          </div>
          <div v-else class="absolute inset-0 flex items-center justify-center text-xs text-fg-muted" aria-hidden="true">第 {{ index + 1 }} 页</div>
        </div>
      </div>
    </div>
  `,
});
