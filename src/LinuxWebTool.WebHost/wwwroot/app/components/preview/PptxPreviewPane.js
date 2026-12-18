// PPT 演示文稿预览面板：.pptx 离线解析、图片按页懒加载与释放、键盘翻页、备注/缩略图切换与 .ppt 降级提示。
import { computed, defineComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { formatBytes } from '../../utils/format.js';
import AppIcon from '../AppIcon.js';
import EmptyState from '../EmptyState.js';
import { OFFICE_PREVIEW_MAX_BYTES, fetchOfficeArrayBuffer, loadJsZip } from './officeVendorLoader.js';
import { parsePptxArchive } from './pptxCore.js';

const DEFAULT_ASPECT_RATIO = 16 / 9;

const MIME_BY_EXT = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  bmp: 'image/bmp',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  tif: 'image/tiff',
  tiff: 'image/tiff',
});

function mimeOf(path) {
  const match = String(path || '').match(/\.([a-z0-9]+)$/i);
  return (match && MIME_BY_EXT[match[1].toLowerCase()]) || 'application/octet-stream';
}

function zipEntryOf(zip, path) {
  if (!zip || !path) return null;
  try {
    if (typeof zip.file === 'function') return zip.file(path) || zip.file(`/${path}`) || null;
    if (zip.files && typeof zip.files === 'object') return zip.files[path] || zip.files[`/${path}`] || null;
  } catch { /* ignore */ }
  return null;
}

async function objectUrlForEntry(zip, path) {
  if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return '';
  const entry = zipEntryOf(zip, path);
  if (!entry) return '';
  let data = null;
  if (typeof entry.async === 'function') {
    try { data = await entry.async('uint8array'); } catch { return ''; }
  } else if (entry.content instanceof Uint8Array || entry.content instanceof ArrayBuffer || typeof entry.content === 'string') {
    data = entry.content;
  }
  if (!data) return '';
  const blob = data instanceof Blob && (!data.type || data.type === 'application/octet-stream')
    ? new Blob([data], { type: mimeOf(path) })
    : (data instanceof Blob ? data : new Blob([data], { type: mimeOf(path) }));
  try { return URL.createObjectURL(blob); } catch { return ''; }
}

function isTypingTarget(target) {
  if (!target || typeof target !== 'object') return false;
  const tag = String(target.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable === true;
}

export default defineComponent({
  name: 'PptxPreviewPane',
  components: { AppIcon, EmptyState },
  props: {
    filePath: { type: String, default: '' },
    fileName: { type: String, default: '' },
    target: { type: String, default: 'container' },
    totalSize: { type: [Number, String], default: 0 },
  },
  emits: ['download'],
  setup(props, { emit }) {
    const loading = ref(false);
    const error = ref('');
    const forceLoad = ref(false);
    const slides = ref([]);
    const aspectRatio = ref(DEFAULT_ASPECT_RATIO);
    const currentIndex = ref(0);
    const slideImages = ref([]);
    const showNotes = ref(false);
    const showThumbs = ref(true);
    const hasLoaded = ref(false);

    let activeController = null;
    let requestSeq = 0;
    let imageSeq = 0;
    let mounted = false;
    let lastSource = '';
    let zipRef = null;
    const objectUrls = new Set();
    const imageCache = new Map();

    const displayName = computed(() => String(props.fileName || props.filePath || ''));
    const isLegacyPpt = computed(() => /\.ppt$/i.test(displayName.value.trim()));
    const totalBytes = computed(() => {
      const value = Number(props.totalSize);
      return Number.isFinite(value) && value > 0 ? value : 0;
    });
    const maxMegabytes = Math.round(OFFICE_PREVIEW_MAX_BYTES / (1024 * 1024));
    const overLimit = computed(() => !isLegacyPpt.value && !forceLoad.value && totalBytes.value > OFFICE_PREVIEW_MAX_BYTES);
    const sizeGuardText = computed(() => `文件大小 ${formatBytes(totalBytes.value)} 超过 ${maxMegabytes}MB 预览上限，直接加载可能导致浏览器卡顿或内存溢出。可下载后本地查看，或确认仍要加载。`);
    const slideCount = computed(() => slides.value.length);
    const currentSlide = computed(() => slides.value[currentIndex.value] || null);
    const canPrev = computed(() => currentIndex.value > 0);
    const canNext = computed(() => currentIndex.value < slides.value.length - 1);
    const slideStyle = computed(() => ({ '--lwt-pptx-ratio': String(aspectRatio.value || DEFAULT_ASPECT_RATIO) }));

    const emitDownload = () => emit('download');

    function revokeUrl(url) {
      if (!url) return;
      try {
        if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
      } catch { /* ignore */ }
    }

    function revokeAllUrls() {
      for (const url of objectUrls) revokeUrl(url);
      objectUrls.clear();
      imageCache.clear();
    }

    function resetData() {
      imageSeq += 1;
      revokeAllUrls();
      zipRef = null;
      slides.value = [];
      aspectRatio.value = DEFAULT_ASPECT_RATIO;
      currentIndex.value = 0;
      slideImages.value = [];
      hasLoaded.value = false;
    }

    function cancelActive() {
      if (!activeController) return;
      try { activeController.abort(); } catch { /* ignore */ }
      activeController = null;
    }

    async function ensureSlideImages(index) {
      const slide = slides.value[index] || null;
      const token = ++imageSeq;
      if (!slide || !slide.imageEntries || !slide.imageEntries.length) {
        slideImages.value = [];
        return;
      }
      if (imageCache.has(index)) {
        slideImages.value = imageCache.get(index);
        return;
      }
      slideImages.value = [];
      const created = [];
      for (const path of slide.imageEntries) {
        let url = '';
        try { url = await objectUrlForEntry(zipRef, path); } catch { url = ''; }
        if (token !== imageSeq) {
          revokeUrl(url);
          return;
        }
        if (url) created.push(url);
      }
      for (const url of created) objectUrls.add(url);
      imageCache.set(index, created);
      if (token === imageSeq && currentIndex.value === index) slideImages.value = created;
    }

    async function loadDocument() {
      cancelActive();
      const seq = ++requestSeq;
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      activeController = controller;
      error.value = '';
      loading.value = false;
      resetData();
      if (isLegacyPpt.value || overLimit.value || !props.filePath) return;
      loading.value = true;
      const stale = () => seq !== requestSeq || Boolean(controller && controller.signal && controller.signal.aborted);
      try {
        const JSZip = await loadJsZip();
        if (stale()) return;
        if (!JSZip || typeof JSZip.loadAsync !== 'function') throw new Error('PPTX 解析组件不可用');
        const buffer = await fetchOfficeArrayBuffer(props.filePath, props.target || 'container', { signal: controller ? controller.signal : undefined });
        if (stale()) return;
        const zip = await JSZip.loadAsync(buffer);
        if (stale()) return;
        const parsed = await parsePptxArchive(zip);
        if (stale()) return;
        const list = parsed && Array.isArray(parsed.slides) ? parsed.slides : [];
        const ratio = Number(parsed && parsed.aspectRatio);
        zipRef = zip;
        slides.value = list;
        aspectRatio.value = Number.isFinite(ratio) && ratio > 0 ? ratio : DEFAULT_ASPECT_RATIO;
        currentIndex.value = 0;
        hasLoaded.value = true;
        if (list.length) await ensureSlideImages(0);
      } catch (err) {
        if (stale() || (err && err.name === 'AbortError')) return;
        error.value = (err && err.message) || 'PPT 演示文稿加载失败';
        resetData();
      } finally {
        if (seq === requestSeq) {
          loading.value = false;
          if (activeController === controller) activeController = null;
        }
      }
    }

    function syncAndLoad() {
      const key = `${props.filePath}|${props.target || 'container'}`;
      if (key !== lastSource) {
        lastSource = key;
        forceLoad.value = false;
        showNotes.value = false;
        showThumbs.value = true;
      }
      if (mounted) loadDocument();
    }

    function confirmForceLoad() {
      forceLoad.value = true;
      loadDocument();
    }
    function goTo(index) {
      const count = slides.value.length;
      if (!count) return;
      const next = Math.max(0, Math.min(count - 1, index));
      if (next === currentIndex.value) return;
      currentIndex.value = next;
      ensureSlideImages(next);
    }
    function prevSlide() { goTo(currentIndex.value - 1); }
    function nextSlide() { goTo(currentIndex.value + 1); }
    function toggleNotes() { showNotes.value = !showNotes.value; }
    function toggleThumbs() { showThumbs.value = !showThumbs.value; }

    function onKeydown(event) {
      if (!event || event.defaultPrevented) return;
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (isTypingTarget(event.target)) return;
      if (!slides.value.length || loading.value || error.value) return;
      if (event.key === 'ArrowLeft') {
        if (!canPrev.value) return;
        event.preventDefault();
        prevSlide();
      } else if (event.key === 'ArrowRight') {
        if (!canNext.value) return;
        event.preventDefault();
        nextSlide();
      }
    }

    watch(() => [props.filePath, props.target, props.totalSize], syncAndLoad);
    onMounted(() => {
      mounted = true;
      syncAndLoad();
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('keydown', onKeydown);
      }
    });
    onBeforeUnmount(() => {
      mounted = false;
      cancelActive();
      requestSeq += 1;
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('keydown', onKeydown);
      }
      resetData();
    });

    return {
      loading, error, forceLoad, slides, currentIndex, slideImages, showNotes, showThumbs, hasLoaded,
      isLegacyPpt, totalBytes, overLimit, sizeGuardText, slideCount, currentSlide, canPrev, canNext, slideStyle,
      emitDownload, loadDocument, confirmForceLoad, goTo, prevSlide, nextSlide, toggleNotes, toggleThumbs,
    };
  },
  template: `
    <div class="lwt-pv-pptx h-full min-h-0 min-w-0 flex flex-col overflow-hidden" data-testid="pptx-preview-pane">
      <div v-if="isLegacyPpt" class="p-4" data-testid="pptx-legacy-notice">
        <EmptyState icon="file" title="暂不支持 .ppt 在线预览" description="旧版 .ppt 为二进制格式，浏览器端无法安全解析。请下载后使用 PowerPoint/WPS 打开，或另存为 .pptx 后重试。" action-label="下载文件" @action="emitDownload()" />
      </div>
      <div v-else-if="overLimit" class="p-4" data-testid="pptx-size-guard">
        <EmptyState icon="alert" title="文件过大，暂不加载预览" :description="sizeGuardText" action-label="仍要加载预览" @action="confirmForceLoad()">
          <button type="button" class="btn btn-xs hit-target" @click="emitDownload()"><AppIcon name="download" :size="14" /><span>下载文件</span></button>
        </EmptyState>
      </div>
      <template v-else>
        <div class="lwt-pv-pptx-bar" data-testid="pptx-toolbar">
          <div class="flex items-center gap-1">
            <button type="button" class="btn btn-xs hit-target" :disabled="!canPrev" aria-label="上一页" title="上一页" data-testid="pptx-prev" @click="prevSlide()"><AppIcon name="arrowRight" :size="14" class="lwt-pv-pptx-flip" /></button>
            <span class="lwt-pv-pptx-counter" data-testid="pptx-counter">{{ slideCount ? (currentIndex + 1) + ' / ' + slideCount : '0 / 0' }}</span>
            <button type="button" class="btn btn-xs hit-target" :disabled="!canNext" aria-label="下一页" title="下一页" data-testid="pptx-next" @click="nextSlide()"><AppIcon name="arrowRight" :size="14" /></button>
          </div>
          <div class="flex items-center gap-1 ml-auto">
            <button type="button" class="btn btn-xs hit-target" :class="showNotes ? 'btn-primary' : ''" :aria-pressed="showNotes ? 'true' : 'false'" title="切换演讲者备注" data-testid="pptx-notes-toggle" @click="toggleNotes()">备注</button>
            <button type="button" class="btn btn-xs hit-target" :class="showThumbs ? 'btn-primary' : ''" :aria-pressed="showThumbs ? 'true' : 'false'" title="切换幻灯片缩略图" data-testid="pptx-thumbs-toggle" @click="toggleThumbs()">缩略图</button>
            <button type="button" class="btn btn-xs hit-target" title="下载文件" data-testid="pptx-download" @click="emitDownload()"><AppIcon name="download" :size="14" /><span>下载</span></button>
          </div>
        </div>
        <div v-if="loading" class="p-4 text-xs text-fg-muted" aria-busy="true" role="status" data-testid="pptx-loading">加载中…</div>
        <div v-else-if="error" class="p-4">
          <EmptyState icon="alert" title="PPT 演示文稿预览失败" :description="error" action-label="重试" @action="loadDocument()">
            <button type="button" class="btn btn-xs hit-target" @click="emitDownload()"><AppIcon name="download" :size="14" /><span>下载文件</span></button>
          </EmptyState>
        </div>
        <template v-else-if="hasLoaded">
          <div v-if="!slideCount" class="p-4" data-testid="pptx-empty">
            <EmptyState icon="file" title="无幻灯片内容" description="未在演示文稿中解析到可展示的幻灯片。" action-label="下载文件" @action="emitDownload()" />
          </div>
          <template v-else>
            <div class="lwt-pv-pptx-stage" data-testid="pptx-stage">
              <article v-if="currentSlide" class="lwt-pv-pptx-slide bounded-list" :style="slideStyle" data-testid="pptx-slide">
                <h2 v-if="currentSlide.title" class="lwt-pv-pptx-title">{{ currentSlide.title }}</h2>
                <div v-if="currentSlide.paragraphs && currentSlide.paragraphs.length" class="lwt-pv-pptx-paragraphs">
                  <p v-for="(paragraph, pi) in currentSlide.paragraphs" :key="pi">{{ paragraph }}</p>
                </div>
                <div v-for="(rows, ti) in currentSlide.tables" :key="'t' + ti" class="lwt-pv-pptx-table-wrap overflow-x-auto">
                  <table class="lwt-pv-pptx-table">
                    <tbody>
                      <tr v-for="(row, ri) in rows" :key="ri">
                        <td v-for="(cell, ci) in row" :key="ci">{{ cell }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                <div v-if="slideImages.length" class="lwt-pv-pptx-images">
                  <img v-for="(src, ii) in slideImages" :key="src" :src="src" :alt="'幻灯片图片 ' + (ii + 1)" class="lwt-pv-pptx-image" loading="lazy" />
                </div>
              </article>
            </div>
            <div v-if="showNotes" class="lwt-pv-pptx-notes" data-testid="pptx-notes">
              <template v-if="currentSlide && currentSlide.notes">{{ currentSlide.notes }}</template>
              <span v-else class="text-fg-muted">本页无备注</span>
            </div>
            <div v-if="showThumbs" class="lwt-pv-pptx-thumbs" role="tablist" aria-label="幻灯片缩略图" data-testid="pptx-thumbs">
              <button v-for="(slide, idx) in slides" :key="idx" type="button" role="tab" class="lwt-pv-pptx-thumb" :class="idx === currentIndex ? 'is-active' : ''" :aria-selected="idx === currentIndex ? 'true' : 'false'" :aria-label="'第 ' + (idx + 1) + ' 页'" @click="goTo(idx)">
                <span class="lwt-pv-pptx-thumb__num">{{ idx + 1 }}</span>
                <span class="lwt-pv-pptx-thumb__title">{{ slide.title || '无标题' }}</span>
              </button>
            </div>
          </template>
        </template>
      </template>
    </div>
  `,
});
