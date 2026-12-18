// Word 文档预览面板：.docx 离线渲染、缩放/适应、护眼反色、大文件保护与 .doc 降级提示。
import { computed, defineComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { formatBytes } from '../../utils/format.js';
import AppIcon from '../AppIcon.js';
import EmptyState from '../EmptyState.js';
import { OFFICE_PREVIEW_MAX_BYTES, fetchOfficeArrayBuffer, loadDocxPreview } from './officeVendorLoader.js';

const ZOOM_MIN = 50;
const ZOOM_MAX = 200;
const ZOOM_STEP = 25;
const DOCX_RENDER_OPTIONS = Object.freeze({
  inWrapper: true,
  ignoreWidth: false,
  ignoreHeight: false,
  breakPages: true,
  useBase64URL: true,
});

export default defineComponent({
  name: 'DocxPreviewPane',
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
    const zoom = ref(100);
    const inverted = ref(false);
    const forceLoad = ref(false);
    const bodyEl = ref(null);
    const stageEl = ref(null);
    const renderKey = ref(0);

    let activeController = null;
    let requestSeq = 0;
    let mounted = false;
    let lastSource = '';

    const displayName = computed(() => String(props.fileName || props.filePath || ''));
    const isLegacyDoc = computed(() => /\.doc$/i.test(displayName.value.trim()));
    const totalBytes = computed(() => {
      const value = Number(props.totalSize);
      return Number.isFinite(value) && value > 0 ? value : 0;
    });
    const maxMegabytes = Math.round(OFFICE_PREVIEW_MAX_BYTES / (1024 * 1024));
    const overLimit = computed(() => !isLegacyDoc.value && !forceLoad.value && totalBytes.value > OFFICE_PREVIEW_MAX_BYTES);
    const sizeGuardText = computed(() => `文件大小 ${formatBytes(totalBytes.value)} 超过 ${maxMegabytes}MB 预览上限，直接加载可能导致浏览器卡顿或内存溢出。可下载后本地查看，或确认仍要加载。`);
    const paperStyle = computed(() => {
      const style = {};
      if (zoom.value !== 100) style.zoom = String(zoom.value / 100);
      if (inverted.value) style.filter = 'invert(1) hue-rotate(180deg)';
      return style;
    });

    const emitDownload = () => emit('download');

    function cancelActive() {
      if (!activeController) return;
      try { activeController.abort(); } catch { /* ignore */ }
      activeController = null;
    }

    function resetBody() {
      const el = bodyEl.value;
      if (el) el.innerHTML = '';
      renderKey.value += 1;
    }

    async function loadDocument() {
      cancelActive();
      const seq = ++requestSeq;
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      activeController = controller;
      error.value = '';
      loading.value = false;
      resetBody();
      if (isLegacyDoc.value || overLimit.value || !props.filePath) return;
      loading.value = true;
      const stale = () => seq !== requestSeq || Boolean(controller && controller.signal && controller.signal.aborted);
      try {
        const { docx } = await loadDocxPreview();
        if (stale()) return;
        if (!docx || typeof docx.renderAsync !== 'function') throw new Error('Word 预览组件不可用');
        const buffer = await fetchOfficeArrayBuffer(props.filePath, props.target || 'container', { signal: controller ? controller.signal : undefined });
        if (stale()) return;
        await nextTick();
        const target = bodyEl.value;
        if (!target) throw new Error('预览容器尚未就绪');
        await docx.renderAsync(buffer, target, null, DOCX_RENDER_OPTIONS);
        if (stale()) return;
      } catch (err) {
        if (stale() || (err && err.name === 'AbortError')) return;
        error.value = (err && err.message) || 'Word 文档加载失败';
        const el = bodyEl.value;
        if (el) el.innerHTML = '';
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
        zoom.value = 100;
        inverted.value = false;
      }
      if (mounted) loadDocument();
    }

    function confirmForceLoad() {
      forceLoad.value = true;
      loadDocument();
    }
    function zoomBy(delta) {
      zoom.value = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom.value + delta));
    }
    function resetZoom() { zoom.value = 100; }
    function toggleInvert() { inverted.value = !inverted.value; }
    async function fitWidth() {
      const el = bodyEl.value;
      const stage = stageEl.value;
      if (!el || !stage) { resetZoom(); return; }
      const previous = zoom.value;
      zoom.value = 100;
      await nextTick();
      const page = el.querySelector ? (el.querySelector('section.docx') || el.querySelector('.docx') || el.querySelector('section')) : null;
      const pageWidth = page ? (page.getBoundingClientRect ? page.getBoundingClientRect().width : 0) || page.offsetWidth || 0 : 0;
      const stageWidth = stage.clientWidth || 0;
      if (!pageWidth || !stageWidth) { zoom.value = previous; return; }
      const next = Math.round(((stageWidth - 24) / pageWidth) * 100);
      zoom.value = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, next));
    }

    watch(() => [props.filePath, props.target, props.totalSize], syncAndLoad);
    onMounted(() => {
      mounted = true;
      syncAndLoad();
    });
    onBeforeUnmount(() => {
      mounted = false;
      cancelActive();
      requestSeq += 1;
      const el = bodyEl.value;
      if (el) el.innerHTML = '';
    });

    return {
      loading, error, zoom, inverted, forceLoad, bodyEl, stageEl, renderKey,
      isLegacyDoc, totalBytes, overLimit, sizeGuardText, paperStyle,
      emitDownload, loadDocument, confirmForceLoad, zoomBy, resetZoom, toggleInvert, fitWidth,
    };
  },
  template: `
    <div class="h-full min-h-0 min-w-0 flex flex-col overflow-hidden">
      <div v-if="isLegacyDoc" class="p-4" data-testid="docx-legacy-notice">
        <EmptyState icon="file" title="暂不支持 .doc 在线预览" description="旧版 .doc 为二进制格式，浏览器端无法安全解析。请下载后使用 Word/WPS 打开，或另存为 .docx 后重试。" action-label="下载文件" @action="emitDownload()" />
      </div>
      <div v-else-if="overLimit" class="p-4" data-testid="docx-size-guard">
        <EmptyState icon="alert" title="文件过大，暂不加载预览" :description="sizeGuardText" action-label="仍要加载预览" @action="confirmForceLoad()">
          <button type="button" class="btn btn-xs hit-target" @click="emitDownload()"><AppIcon name="download" :size="14" /><span>下载文件</span></button>
        </EmptyState>
      </div>
      <template v-else>
        <div class="flex flex-none flex-wrap items-center gap-1.5 px-3 py-2 border-b border-line-subtle bg-surface-1 text-xs" data-testid="docx-toolbar">
          <div class="flex items-center gap-1">
            <button type="button" class="btn btn-xs hit-target" aria-label="缩小" title="缩小" data-testid="docx-zoom-out" @click="zoomBy(-25)">-</button>
            <button type="button" class="btn btn-xs hit-target tabular-nums" aria-label="重置缩放" title="重置为 100%" data-testid="docx-zoom-value" @click="resetZoom()">{{ zoom }}%</button>
            <button type="button" class="btn btn-xs hit-target" aria-label="放大" title="放大" data-testid="docx-zoom-in" @click="zoomBy(25)">+</button>
            <button type="button" class="btn btn-xs hit-target" title="适应宽度" data-testid="docx-zoom-fit" @click="fitWidth()">适应</button>
          </div>
          <div class="flex items-center gap-1 ml-auto">
            <button type="button" class="btn btn-xs hit-target" :class="inverted ? 'btn-primary' : ''" :aria-pressed="inverted ? 'true' : 'false'" title="切换护眼反色" data-testid="docx-invert" @click="toggleInvert()">护眼反色</button>
            <button type="button" class="btn btn-xs hit-target" title="下载文件" data-testid="docx-download" @click="emitDownload()"><AppIcon name="download" :size="14" /><span>下载</span></button>
          </div>
        </div>
        <div v-if="loading" class="p-4 text-xs text-fg-muted" aria-busy="true" role="status" data-testid="docx-loading">加载中…</div>
        <div v-else-if="error" class="p-4">
          <EmptyState icon="alert" title="Word 文档预览失败" :description="error" action-label="重试" @action="loadDocument()">
            <button type="button" class="btn btn-xs hit-target" @click="emitDownload()"><AppIcon name="download" :size="14" /><span>下载文件</span></button>
          </EmptyState>
        </div>
        <div v-show="!loading && !error" ref="stageEl" class="flex-1 min-h-0 overflow-auto bg-surface-0 list-viewport" data-testid="docx-stage">
          <div :key="renderKey" ref="bodyEl" class="min-w-full" :style="paperStyle" :data-inverted="inverted ? 'true' : 'false'" :data-zoom="zoom" data-testid="docx-body"></div>
        </div>
      </template>
    </div>
  `,
});
