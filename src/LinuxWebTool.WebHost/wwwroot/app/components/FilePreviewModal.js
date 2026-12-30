import { computed, defineComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { toast } from '../store/toast.js';
import { openConfirm } from '../store/modal.js';
import { formatBytes } from '../utils/format.js';
import { readUiStorage, writeUiStorage } from '../api/client.js';
import AppIcon from './AppIcon.js'; import CodeEditor from './CodeEditor.js';
import ExtraFormatPreview from './preview/ExtraFormatPreview.js'; import MarkdownPreviewPane from './preview/MarkdownPreviewPane.js';
import MediaPreviewPane from './preview/MediaPreviewPane.js'; import PreviewFileNav from './preview/PreviewFileNav.js';
import PreviewInfoDrawer from './preview/PreviewInfoDrawer.js'; import PreviewStatus from './preview/PreviewStatus.js';
import PreviewToolbar from './preview/PreviewToolbar.js';
import TextPreviewPane from './preview/TextPreviewPane.js';
import { usePreviewContent } from './preview/previewContent.js';
import { autoModeLabel as resolveAutoModeLabel, autoResolvedModeFor, availableModesFor, mediaKindOf } from './preview/previewTypes.js';
const SWIPE_CLOSE_DISTANCE = 80; const HISTORY_MARKER = '__lwtPreviewModal';
function isTypingTarget(el) {
  if (!el) return false;
  const tag = String(el.tagName || '').toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable === true;
}
const needsTextContent = (targetMode) => !['media', 'epub', 'chm', 'archive', 'docx', 'excel', 'pptx'].includes(targetMode);
export default defineComponent({
  name: 'FilePreviewModal',
  components: { AppIcon, CodeEditor, ExtraFormatPreview, MarkdownPreviewPane, MediaPreviewPane, PreviewFileNav, PreviewInfoDrawer, PreviewStatus, PreviewToolbar, TextPreviewPane },
  props: {
    show: { type: Boolean, default: false },
    entry: { type: Object, default: null },
    siblings: { type: Array, default: () => [] },
    target: { type: String, default: 'container' },
    isReadOnly: { type: Boolean, default: false },
  },
  emits: ['close', 'saved', 'download', 'select-entry', 'transcode'],
  setup(props, { emit }) {
    const mode = ref('auto');
    const isFullscreen = ref(false), fullscreenChromeVisible = ref(true), helpOpen = ref(false), editorFailed = ref(false), swipeOffset = ref(0), fullProgress = ref(null);
    const codeWordWrap = ref(readUiStorage('lwt.preview.codeWrap', true) !== false);
    const modalRef = ref(null), infoDrawerRef = ref(null);
    let swipeState = null, historyActive = false, previousFocus = null, modalNativeFs = false;
    const filePath = computed(() => props.entry?.path || '');
    const fileName = computed(() => props.entry?.name || filePath.value.split('/').filter(Boolean).pop() || '');
    const mediaKind = computed(() => mediaKindOf(fileName.value));
    const mediaSiblings = computed(() => {
      const kind = mediaKind.value;
      return kind !== 'image' && kind !== 'video'
        ? []
        : (props.siblings || []).filter((item) => item && !item.isDirectory && mediaKindOf(item.name || item.path) === kind);
    });
    const pc = usePreviewContent({
      filePath: () => filePath.value,
      target: () => props.target || 'container',
      isReadOnly: () => props.isReadOnly,
    });
    const loaded = pc.loaded;
    const offset = pc.offset;
    const truncated = pc.truncated;
    const totalBytes = pc.totalBytes;
    const binary = pc.binary;
    const loading = pc.loading;
    const saving = pc.saving;
    const error = pc.error;
    const dirty = pc.dirty;
    const codeValue = pc.codeValue;
    const encoding = pc.encoding;
    const detectedEncoding = pc.detectedEncoding;
    const totalSize = computed(() => totalBytes.value || props.entry?.size || 0);
    const autoResolvedMode = computed(() => autoResolvedModeFor(fileName.value, { binary: binary.value }));
    const effectiveMode = computed(() => (mode.value !== 'auto' ? mode.value : autoResolvedMode.value));
    const autoModeLabel = computed(() => resolveAutoModeLabel({ fileName: fileName.value, mode: autoResolvedMode.value, binary: binary.value }));
    const availableModes = computed(() => availableModesFor(fileName.value, { binary: binary.value }));
    const hasMode = (value) => availableModes.value.includes(value);
    const encodingLabel = computed(() => (detectedEncoding.value || '').toUpperCase());
    const codeReadOnly = computed(() => props.isReadOnly || truncated.value || binary.value || saving.value);
    const canSave = computed(() => effectiveMode.value === 'code' && !binary.value && pc.canSave.value);
    const showSave = computed(() => effectiveMode.value === 'code' && !binary.value);
    const isExtraMode = computed(() => ['epub', 'chm', 'archive', 'csv', 'html', 'docx', 'excel', 'pptx'].includes(effectiveMode.value));
    const showBinaryBar = computed(() => binary.value && !['text', 'media', 'epub', 'chm', 'archive', 'docx', 'excel', 'pptx'].includes(effectiveMode.value));
    const textPaneMode = computed(() => {
      if (effectiveMode.value === 'text') return 'text';
      if (effectiveMode.value === 'hex' || binary.value) return 'hex';
      return effectiveMode.value;
    });
    const panelStyle = computed(() => ({
      paddingLeft: 'env(safe-area-inset-left, 0px)', paddingRight: 'env(safe-area-inset-right, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)',
      transform: swipeOffset.value ? `translateY(${swipeOffset.value}px)` : undefined, transition: swipeOffset.value ? 'none' : 'transform 0.16s ease',
    }));
    const headerStyle = { paddingTop: 'calc(0.375rem + env(safe-area-inset-top, 0px))' };
    function reloadFrom(startOffset) {
      fullProgress.value = null; editorFailed.value = false;
      pc.clearLoaded();
      const next = effectiveMode.value;
      if (needsTextContent(next)) pc.loadContent(next, false, startOffset);
    }
    function start() {
      mode.value = 'auto';
      encoding.value = 'auto';
      detectedEncoding.value = '';
      pc.totalBytes.value = props.entry?.size || 0;
      editorFailed.value = false; helpOpen.value = false; fullProgress.value = null;
      pc.clearLoaded();
      const next = effectiveMode.value;
      if (needsTextContent(next)) pc.loadContent(next, false, 0);
    }
    function onModeChange() { reloadFrom(0); }
    function onEncodingChange(value) { encoding.value = value || 'auto'; reloadFrom(0); }
    function switchHex() { mode.value = 'hex'; reloadFrom(0); }
    function loadMore() { if (!loading.value && truncated.value) pc.loadMore(); }
    function loadTail() { if (!loading.value) pc.loadTail(); }
    async function loadFull() {
      if (loading.value || !truncated.value) return;
      const cap = Math.min(totalBytes.value || 4 * 1024 * 1024, 4 * 1024 * 1024);
      const sync = (active, capped = false) => { const percent = !active && !capped ? 100 : Math.min(100, Math.round((offset.value / Math.max(1, cap)) * 100)); fullProgress.value = { active, capped, loaded: offset.value, total: cap, percent }; };
      sync(true);
      while (truncated.value && !loading.value && offset.value < cap) { if (!(await pc.loadMore())) break; sync(true); }
      const capped = truncated.value; sync(false, capped);
      if (capped) toast.error('已加载至 4MB 安全上限');
    }
    function onCodeInput(value) { pc.onInput(value); } function onTextareaInput(event) { pc.onInput(event?.target?.value ?? ''); }
    function onEditorError(message) { editorFailed.value = true; toast.error(message || '代码编辑器加载失败，已回退为纯文本编辑'); }
    async function save() {
      if (!canSave.value || saving.value) return;
      const ok = await pc.save();
      if (ok) { toast.success('已保存'); emit('saved'); }
      else toast.error(pc.saveError.value || '保存失败');
    }
    async function retry() { if (pc.saveError.value) { await save(); return; } await pc.retry(); }
    const modalFsEl = () => (typeof document !== 'undefined' ? (document.fullscreenElement || document.webkitFullscreenElement || null) : null);
    const isModalFs = () => { const cur = modalFsEl(); return Boolean(cur && (cur === modalRef.value || cur === document.documentElement)); };
    const exitModalNativeFs = () => { if (isModalFs()) try { (document.exitFullscreen || document.webkitExitFullscreen)?.call(document)?.catch?.(() => {}); } catch { /* ignore */ } modalNativeFs = false; };
    const onModalFsChange = () => { const on = isModalFs(); if (on) modalNativeFs = true; else if (modalNativeFs) { modalNativeFs = false; isFullscreen.value = false; } };
    function reqFs(el) { const fn = el && (el.requestFullscreen || el.webkitRequestFullscreen); if (typeof fn !== 'function') return Promise.reject(); try { return Promise.resolve(fn.length > 0 ? fn.call(el, { navigationUI: 'hide' }) : fn.call(el)); } catch (e) { return Promise.reject(e); } }
    function toggleModalFullscreen() { const next = !isFullscreen.value; isFullscreen.value = next; fullscreenChromeVisible.value = true; if (!next) { exitModalNativeFs(); return; } const docEl = typeof document !== 'undefined' ? document.documentElement : null; reqFs(docEl || modalRef.value).catch(() => reqFs(modalRef.value)).then(() => { if (isModalFs()) modalNativeFs = true; }, () => {}); }
    function toggleCodeWordWrap() { codeWordWrap.value = !codeWordWrap.value; writeUiStorage('lwt.preview.codeWrap', codeWordWrap.value); }
    function emitDownload() { emit('download', props.entry); }
    function openInfoDrawer() { const drawer = infoDrawerRef.value; if (drawer && typeof drawer.toggleOpen === 'function') drawer.toggleOpen(); }
    function onSelectEntry(entry) { emit('select-entry', entry); }
    function pushPreviewHistory() { if (historyActive || typeof window === 'undefined' || !window.history) return; try { window.history.pushState({ ...(window.history.state || {}), [HISTORY_MARKER]: true }, ''); historyActive = true; } catch { historyActive = false; } }
    function releasePreviewHistory() { if (!historyActive || typeof window === 'undefined' || !window.history) return; historyActive = false; try { window.history.back(); } catch { /* ignore */ } }
    function resetSwipe() { swipeState = null; swipeOffset.value = 0; }
    function onSwipeStart(event) {
      if (!props.show || event.pointerType !== 'touch' || swipeState) return;
      const target = event.target;
      if (isTypingTarget(target) || target?.closest?.('button, a, select, input, textarea, [role="button"]')) return;
      swipeState = { id: event.pointerId, x: event.clientX, y: event.clientY };
      try { event.currentTarget?.setPointerCapture?.(event.pointerId); } catch { /* ignore */ }
    }
    function onSwipeMove(event) {
      if (!swipeState || event.pointerId !== swipeState.id) return;
      const dx = event.clientX - swipeState.x;
      const dy = event.clientY - swipeState.y;
      if (dy <= 0 || Math.abs(dx) > dy) { swipeOffset.value = 0; return; }
      if (event.cancelable) event.preventDefault();
      swipeOffset.value = Math.min(240, dy);
    }
    function onSwipeEnd(event) {
      if (!swipeState || (event && event.pointerId !== swipeState.id)) return;
      try { event?.currentTarget?.releasePointerCapture?.(event.pointerId); } catch { /* ignore */ }
      const shouldClose = swipeOffset.value >= SWIPE_CLOSE_DISTANCE;
      resetSwipe();
      if (shouldClose) handleClose();
    }
    function onSwipeCancel() { resetSwipe(); }
    function onPopState() {
      if (!props.show || !historyActive) return;
      if (dirty.value) { historyActive = false; pushPreviewHistory(); handleClose(); return; }
      historyActive = false;
      handleClose();
    }
    function restoreFocus() { const target = previousFocus; previousFocus = null; if (target && typeof target.focus === 'function') target.focus(); }
    function handleClose() {
      if (dirty.value) {
        openConfirm({
          title: '放弃未保存的修改',
          message: `「${fileName.value}」还有未保存的修改，关闭将丢失这些内容。继续？`,
          confirmText: '放弃修改', danger: true,
          onConfirm: () => { dirty.value = false; isFullscreen.value = false; emit('close'); },
        });
        return;
      }
      isFullscreen.value = false;
      emit('close');
    }
    function focusables() {
      const root = modalRef.value;
      if (!root || typeof root.querySelectorAll !== 'function') return [];
      const selector = 'a[href],button:not([disabled]),textarea:not([disabled]),input:not([disabled]),select:not([disabled]),iframe,[tabindex]:not([tabindex="-1"])';
      return Array.from(root.querySelectorAll(selector)).filter((el) => !el.hidden && el.getAttribute?.('aria-hidden') !== 'true');
    }
    function trapFocus(event) {
      const items = focusables();
      if (!items.length) { event.preventDefault(); return; }
      const active = typeof document !== 'undefined' ? document.activeElement : null;
      const index = items.indexOf(active);
      if (event.shiftKey) {
        if (index <= 0) { event.preventDefault(); items[items.length - 1].focus?.(); }
      } else if (index === -1 || index === items.length - 1) {
        event.preventDefault(); items[0].focus?.();
      }
    }
    function onKeydown(event) {
      if (!props.show || event.defaultPrevented) return;
      if ((event.ctrlKey || event.metaKey) && String(event.key).toLowerCase() === 's') { event.preventDefault(); save(); return; }
      if (event.key === 'Escape') {
        event.preventDefault();
        if (helpOpen.value) { helpOpen.value = false; return; }
        if (isFullscreen.value) { isFullscreen.value = false; exitModalNativeFs(); return; }
        handleClose();
        return;
      }
      if (event.key === 'Tab') { trapFocus(event); return; }
      if (isTypingTarget(document.activeElement)) return;
      if (event.key === '?' && !event.ctrlKey && !event.metaKey && !event.altKey) { event.preventDefault(); helpOpen.value = !helpOpen.value; return; }
      if (String(event.key).toLowerCase() === 'f' && !event.ctrlKey && !event.metaKey && !event.altKey) { event.preventDefault(); toggleModalFullscreen(); }
    }
    watch(() => [props.show, filePath.value], () => {
      if (props.show) {
        previousFocus = typeof document !== 'undefined' ? document.activeElement : null;
        pushPreviewHistory(); resetSwipe(); start();
        nextTick(() => {
          const root = modalRef.value;
          if (root && typeof root.focus === 'function') root.focus();
        });
      } else {
        releasePreviewHistory(); resetSwipe(); isFullscreen.value = false; exitModalNativeFs(); helpOpen.value = false; restoreFocus();
      }
    }, { immediate: true });
    watch(binary, () => { if (mode.value !== 'auto' && !availableModes.value.includes(mode.value)) mode.value = 'auto'; });
    onMounted(() => { window.addEventListener('keydown', onKeydown); window.addEventListener('popstate', onPopState); document.addEventListener?.('fullscreenchange', onModalFsChange); document.addEventListener?.('webkitfullscreenchange', onModalFsChange); });
    onBeforeUnmount(() => { window.removeEventListener('keydown', onKeydown); window.removeEventListener('popstate', onPopState); document.removeEventListener?.('fullscreenchange', onModalFsChange); document.removeEventListener?.('webkitfullscreenchange', onModalFsChange); exitModalNativeFs(); releasePreviewHistory(); restoreFocus(); });
    return {
      mode, isFullscreen, fullscreenChromeVisible, fullProgress, helpOpen, editorFailed, swipeOffset, modalRef, infoDrawerRef, filePath, fileName, totalSize,
      mediaKind, mediaSiblings, loaded, offset, truncated, totalBytes, binary, loading, saving, error, dirty,
      codeValue, effectiveMode, autoModeLabel, availableModes, hasMode, encoding, encodingLabel, codeReadOnly, showBinaryBar,
      canSave, showSave, isExtraMode, textPaneMode, panelStyle, headerStyle, codeWordWrap,
      start, onModeChange, onEncodingChange, switchHex, loadMore, loadTail, onCodeInput, onTextareaInput, onEditorError,
      save, retry, loadFull, handleClose, emitDownload, openInfoDrawer, toggleModalFullscreen, toggleCodeWordWrap, onSelectEntry,
      onSwipeStart, onSwipeMove, onSwipeEnd, onSwipeCancel, formatBytes,
    };
  },
  template: `
    <div v-if="show" data-scroll-lock="true" data-testid="file-preview-modal" :data-fullscreen-overlay="isFullscreen ? 'true' : undefined" class="fixed inset-0 z-sheet flex items-center justify-center overscroll-none" :class="[isFullscreen ? 'p-0 bg-surface-0' : 'p-0 sm:p-4', effectiveMode === 'media' && mediaKind === 'video' ? 'bg-surface-0/90' : 'bg-scrim-strong']" role="dialog" aria-modal="true" aria-labelledby="preview-title" @click.self="handleClose()">
      <div ref="modalRef" tabindex="-1" class="panel relative box-border flex flex-col overflow-hidden overscroll-contain max-h-[100dvh] min-w-0 outline-none" :style="panelStyle" :class="isFullscreen ? 'w-screen h-[100dvh] max-w-none max-h-none rounded-none border-0' : 'w-full h-[100dvh] max-h-[100dvh] sm:h-[88vh] sm:max-w-5xl sm:max-h-[92vh] rounded-none sm:rounded-lg'">
        <button v-if="isFullscreen" v-show="fullscreenChromeVisible" type="button" class="absolute btn btn-xs hit-target lwt-pv-exit-fs" data-testid="preview-exit-fullscreen" aria-label="退出沉浸全屏 (F / Esc)" title="退出沉浸全屏 (F / Esc)" @click="toggleModalFullscreen()"><AppIcon name="minimize" :size="16" /></button>
        <div v-show="!isFullscreen" class="w-full shrink-0 sticky top-0 z-sticky flex flex-wrap md:flex-nowrap items-center gap-x-2 gap-y-1 sm:gap-2 px-2.5 sm:px-4 py-1.5 sm:py-2.5 border-b border-line-subtle bg-surface-1 min-w-0 touch-none" :style="headerStyle" data-testid="preview-topbar" @pointerdown="onSwipeStart($event)" @pointermove="onSwipeMove($event)" @pointerup="onSwipeEnd($event)" @pointercancel="onSwipeCancel()">
          <div class="md:hidden basis-full flex justify-center -mt-0.5" aria-hidden="true" data-testid="preview-swipe-handle"><span class="w-9 h-1 rounded-full bg-line-strong/80"></span></div>
          <div class="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2 order-1">
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-1.5 min-w-0">
                <h3 id="preview-title" class="font-display font-medium text-sm md:text-base text-fg-primary truncate" :title="fileName || '文件预览'">{{ fileName || '文件预览' }}</h3>
                <span v-if="isReadOnly" class="hidden sm:inline-flex badge shrink-0 border-line-subtle bg-surface-2 text-fg-muted">只读</span>
                <span v-if="truncated && !['media', 'epub', 'chm', 'archive', 'docx', 'excel', 'pptx'].includes(effectiveMode)" class="badge shrink-0 border-danger/40 text-danger">已截断</span>
              </div>
              <div class="hidden sm:flex items-center gap-1.5 text-xs text-fg-muted mt-0.5 min-w-0">
                <span class="truncate min-w-0" :title="filePath">{{ filePath }}</span>
                <span v-if="totalSize" class="shrink-0 tabular-nums">· {{ formatBytes(totalSize) }}</span>
              </div>
            </div>
            <PreviewFileNav v-if="!(effectiveMode === 'media' && (mediaKind === 'image' || mediaKind === 'video'))" :file-path="filePath" :siblings="siblings" @select-entry="onSelectEntry($event)" />
            <PreviewToolbar label="移动端预览操作" more-label="更多操作" menu-id="preview-mobile-overflow" class="md:hidden shrink-0">
              <button v-if="showSave" type="button" class="btn btn-primary btn-xs hit-target shrink-0" :disabled="!canSave" @click="save()">{{ saving ? '保存中…' : '保存' }}</button>
              <template #overflow="{ close }">
                <div class="px-2 py-1.5 border-b border-line-subtle"><select v-model="mode" @change="onModeChange(); close()" class="input hit-target w-full" aria-label="打开方式">
                  <option value="auto">自动 ({{ autoModeLabel }})</option><option v-if="hasMode('media')" value="media">媒体预览</option><option v-if="hasMode('code')" value="code">代码编辑器</option><option v-if="hasMode('text')" value="text">纯文本</option><option v-if="hasMode('reader')" value="reader">阅读模式</option>
                  <option v-if="hasMode('markdown')" value="markdown">Markdown</option><option v-if="hasMode('json')" value="json">JSON</option><option v-if="hasMode('csv')" value="csv">表格预览</option><option v-if="hasMode('html')" value="html">网页预览</option><option v-if="hasMode('docx')" value="docx">Word 文档</option><option v-if="hasMode('excel')" value="excel">Excel 表格</option><option v-if="hasMode('pptx')" value="pptx">PPT 演示</option><option v-if="hasMode('epub')" value="epub">EPUB 阅读</option><option v-if="hasMode('chm')" value="chm">CHM 文档</option><option v-if="hasMode('archive')" value="archive">压缩包清单</option><option v-if="hasMode('hex')" value="hex">十六进制</option>
                </select></div>
                <button v-if="effectiveMode === 'code'" type="button" class="preview-overflow-item hit-target" role="menuitem" data-testid="preview-word-wrap-overflow" :aria-pressed="codeWordWrap ? 'true' : 'false'" @click="toggleCodeWordWrap(); close()"><span>自动换行：{{ codeWordWrap ? '开' : '关' }}</span><AppIcon name="listOrdered" :size="14" /></button>
                <button type="button" class="preview-overflow-item hit-target" role="menuitem" data-testid="preview-info-overflow" @click="openInfoDrawer(); close()"><span>文件信息</span><AppIcon name="info" :size="14" /></button>
                <button type="button" class="preview-overflow-item hit-target" role="menuitem" @click="toggleModalFullscreen(); close()"><span>{{ isFullscreen ? '退出全屏' : '沉浸全屏' }}</span><AppIcon :name="isFullscreen ? 'minimize' : 'maximize'" :size="14" /></button>
                <button type="button" class="preview-overflow-item hit-target" role="menuitem" @click="emitDownload(); close()"><span>下载</span><AppIcon name="download" :size="14" /></button>
                <button type="button" class="preview-overflow-item hit-target" role="menuitem" @click="helpOpen = true; close()"><span>快捷键说明 (?)</span><AppIcon name="command" :size="14" /></button>
              </template>
            </PreviewToolbar>
            <button type="button" class="btn btn-xs hit-target preview-icon-btn lwt-pv-ghost-btn shrink-0 md:hidden" aria-label="关闭" title="关闭" @click="handleClose()"><AppIcon name="close" :size="16" /></button>
          </div>
          <PreviewToolbar label="预览操作" class="hidden md:flex order-2">
            <select v-model="mode" @change="onModeChange()" class="input hit-target preview-select" aria-label="打开方式">
              <option value="auto">自动 ({{ autoModeLabel }})</option>
              <option v-if="hasMode('media')" value="media">媒体预览</option><option v-if="hasMode('code')" value="code">代码编辑器</option><option v-if="hasMode('text')" value="text">纯文本</option><option v-if="hasMode('reader')" value="reader">阅读模式</option>
              <option v-if="hasMode('markdown')" value="markdown">Markdown</option><option v-if="hasMode('json')" value="json">JSON</option><option v-if="hasMode('csv')" value="csv">表格预览</option><option v-if="hasMode('html')" value="html">网页预览</option><option v-if="hasMode('docx')" value="docx">Word 文档</option><option v-if="hasMode('excel')" value="excel">Excel 表格</option><option v-if="hasMode('pptx')" value="pptx">PPT 演示</option><option v-if="hasMode('epub')" value="epub">EPUB 阅读</option><option v-if="hasMode('chm')" value="chm">CHM 文档</option>
              <option v-if="hasMode('archive')" value="archive">压缩包清单</option><option v-if="hasMode('hex')" value="hex">十六进制</option>
            </select>
            <button v-if="effectiveMode === 'code'" type="button" class="btn btn-xs hit-target lwt-pv-ghost-btn shrink-0" data-testid="preview-word-wrap-toggle" :aria-pressed="codeWordWrap ? 'true' : 'false'" @click="toggleCodeWordWrap()"><span>自动换行：{{ codeWordWrap ? '开' : '关' }}</span></button>
            <button v-if="showSave" type="button" class="btn btn-primary btn-xs hit-target shrink-0" :disabled="!canSave" @click="save()">{{ saving ? '保存中…' : '保存' }}</button>
            <span class="h-4 w-px bg-line-subtle shrink-0" aria-hidden="true"></span>
            <PreviewInfoDrawer ref="infoDrawerRef" :entry="entry" :file-path="filePath" :target="target" :is-read-only="isReadOnly" :mode="effectiveMode" :mode-label="autoModeLabel" />
            <button type="button" class="btn btn-xs hit-target preview-icon-btn lwt-pv-ghost-btn shrink-0" :aria-label="isFullscreen ? '退出全屏 (F / Esc)' : '沉浸全屏 (F)'" :title="isFullscreen ? '退出全屏 (F / Esc)' : '沉浸全屏 (F)'" @click="toggleModalFullscreen()"><AppIcon :name="isFullscreen ? 'minimize' : 'maximize'" :size="16" /></button>
            <button type="button" class="btn btn-xs hit-target lwt-pv-ghost-btn shrink-0" title="下载文件" @click="emitDownload()"><AppIcon name="download" :size="14" /><span>下载</span></button>
          </PreviewToolbar>
          <button type="button" class="btn btn-xs hit-target preview-icon-btn lwt-pv-ghost-btn shrink-0 hidden md:inline-flex order-2" aria-label="关闭" title="关闭 (Esc)" @click="handleClose()"><AppIcon name="close" :size="16" /></button>
        </div>
        <PreviewStatus :loading="loading" :error="error" :binary="binary" :show-binary="showBinaryBar" :mode="effectiveMode" :truncated="effectiveMode === 'reader' ? false : truncated" :offset="offset" :total-bytes="totalBytes" :total-size="totalSize" @retry="retry()" @download="emitDownload()" @switch-hex="switchHex()" @load-more="loadMore()" @load-tail="loadTail()">
          <div class="flex-1 min-h-0 min-w-0 flex flex-col overflow-hidden">
            <ExtraFormatPreview v-if="isExtraMode" :kind="effectiveMode" :file-path="filePath" :target="target" :raw-text="loaded" :file-name="fileName" :total-size="totalSize" @download="emitDownload()" />
            <MediaPreviewPane v-else-if="effectiveMode === 'media'" :file-path="filePath" :file-name="fileName" :target="target" :media-kind="mediaKind" :siblings="mediaSiblings" :is-fullscreen="isFullscreen" @download="emitDownload()" @select-entry="onSelectEntry($event)" @transcode="$emit('transcode', entry)" @toggle-fullscreen="toggleModalFullscreen()" @controls-change="fullscreenChromeVisible = $event !== false" />
            <div v-else-if="effectiveMode === 'code'" class="flex h-full min-h-[40vh] flex-col">
              <CodeEditor v-if="!editorFailed" :model-value="codeValue" :path="filePath" :read-only="codeReadOnly" :word-wrap="codeWordWrap" @update:model-value="onCodeInput($event)" @editor-error="onEditorError($event)" @save="save()" @toggle-word-wrap="toggleCodeWordWrap()" />
              <textarea v-else :value="codeValue" :readonly="codeReadOnly" @input="onTextareaInput($event)" class="input w-full h-full min-h-[40vh] font-mono bg-surface-1 border-0 rounded-none resize-none p-4" :class="codeWordWrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'" spellcheck="false"></textarea>
            </div>
            <MarkdownPreviewPane v-else-if="effectiveMode === 'markdown'" :content="loaded" :loading="loading" />
            <TextPreviewPane v-else :mode="textPaneMode" :content="loaded" :loading="loading" :encoding="encoding" :encoding-label="encodingLabel" :is-fullscreen="isFullscreen" :truncated="truncated" :full-progress="fullProgress" :file-path="filePath" :target="target" @change-encoding="onEncodingChange($event)" @toggle-fullscreen="toggleModalFullscreen()" @load-full="loadFull()" @controls-change="fullscreenChromeVisible = $event !== false" />
          </div>
        </PreviewStatus>
      </div>
      <div v-if="helpOpen" class="fixed inset-0 z-sheet flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="快捷键说明" @click.self="helpOpen = false">
        <div class="absolute inset-0 bg-scrim" @click="helpOpen = false"></div>
        <div class="panel relative w-full max-w-sm max-h-[80dvh] overflow-auto p-4">
          <div class="mb-2 flex items-center justify-between gap-2"><h4 class="font-display text-sm text-action-soft">快捷键说明</h4><button type="button" class="btn btn-xs hit-target preview-icon-btn" aria-label="关闭快捷键说明" title="关闭快捷键说明" @click="helpOpen = false"><AppIcon name="close" :size="16" /></button></div>
          <ul class="space-y-1.5 text-xs text-fg-secondary">
            <li><kbd>Esc</kbd> 关闭菜单/目录 → 退出全屏 → 关闭弹窗</li><li><kbd>F</kbd> 切换弹窗全屏</li><li><kbd>Ctrl/Cmd + S</kbd> 保存代码修改</li>
            <li><kbd>?</kbd> 打开/关闭本说明</li><li><kbd>I</kbd> 切换文件信息</li><li><kbd>Ctrl/Cmd + F</kbd> 聚焦文本查找框</li><li><kbd>← / →</kbd> 图片/EPUB/视频 上下一项</li>
            <li><kbd>+ / - / 0 / 1 / R</kbd> 图片缩放/适应/1:1/旋转</li>
          </ul>
        </div>
      </div>
    </div>
  `,
});
