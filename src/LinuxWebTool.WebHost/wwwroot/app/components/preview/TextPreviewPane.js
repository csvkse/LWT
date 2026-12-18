// 文本类预览面板：reader 章节阅读/护眼主题/全屏沉浸，text 查找高亮，json 折叠，hex 只读展示。
import { computed, defineComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { readUiStorage, writeUiStorage } from '../../api/client.js';
import { toast } from '../../store/toast.js';
import { copyToClipboard, escapeHtml } from '../../utils/markdown.js';
import AppIcon from '../AppIcon.js';
import EmptyState from '../EmptyState.js';
import {
  READER_LINE_HEIGHTS, READER_PAGINATION_MODES, READER_PREFS_KEY, READER_THEMES, READER_WIDTHS, READER_WINDOW_MAX,
  appendNextChapterWindow, chapterIndexAtLine, chapterNavigation, computeChapterWindow, computePagedStep, detectChapters,
  loadReaderPrefs, loadReaderProgress, parseChapterBlocks, saveReaderPrefs, saveReaderProgress, sliceChapter,
} from './txtReaderCore.js';

const WRAP_KEY = 'lwt.preview.text.wrap', FONT_KEY = 'lwt.preview.text.fontSize';
const THEME_LABELS = Object.freeze({ dark: '暗夜', paper: '暖纸', ink: '墨黑', light: '柔白' });
function highlightSegments(text, query) {
  const source = String(text ?? ''), raw = String(query ?? '').trim();
  if (!raw) return escapeHtml(source);
  const re = new RegExp(raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  const out = []; let last = 0, match;
  while ((match = re.exec(source)) !== null) {
    if (match.index > last) out.push(escapeHtml(source.slice(last, match.index)));
    out.push('<mark class="bg-action/20 text-action-soft rounded px-0.5">' + escapeHtml(match[0]) + '</mark>');
    last = match.index + match[0].length;
    if (match[0].length === 0) re.lastIndex += 1;
  }
  if (last < source.length) out.push(escapeHtml(source.slice(last)));
  return out.join('');
}
function analyzeJson(text) {
  try { const formatted = JSON.stringify(JSON.parse(text), null, 2); return { valid: true, error: '', formatted, lines: formatted.split('\n') }; } catch (error) { return { valid: false, error: error?.message || 'JSON 语法无效', formatted: String(text ?? ''), lines: String(text ?? '').split('\n') }; }
}
function foldPairs(lines) { const pairs = new Map(), stack = []; lines.forEach((line, index) => { let inString = false, escaped = false; for (const ch of line) { if (inString) { if (escaped) escaped = false; else if (ch === '\\') escaped = true; else if (ch === '"') inString = false; } else if (ch === '"') inString = true; else if (ch === '{' || ch === '[') stack.push({ index, ch }); else if (ch === '}' || ch === ']') { const open = stack.pop(); if (open && open.index < index) pairs.set(open.index, index); } } }); return pairs; }

export default defineComponent({
  name: 'TextPreviewPane',
  components: { AppIcon, EmptyState },
  props: {
    mode: { type: String, default: 'reader' }, content: { type: String, default: '' }, loading: { type: Boolean, default: false },
    encoding: { type: String, default: 'auto' }, encodingLabel: { type: String, default: '' }, isFullscreen: { type: Boolean, default: false },
    truncated: { type: Boolean, default: false }, fullProgress: { type: Object, default: null }, filePath: { type: String, default: '' },
    target: { type: String, default: 'container' },
  },
  emits: ['change-encoding', 'toggle-fullscreen', 'load-full', 'controls-change'],
  setup(props, { emit }) {
    const io = { readUiStorage, writeUiStorage };
    const query = ref('');
    const searchRef = ref(null), readerScrollRef = ref(null), pagedViewportRef = ref(null), pagedInnerRef = ref(null);
    const collapsed = ref({});
    const storedPrefs = loadReaderPrefs(io);
    const hasStoredPrefs = readUiStorage(READER_PREFS_KEY, null) != null;
    const legacyWrap = readUiStorage(WRAP_KEY, true);
    const legacyFontRaw = readUiStorage(FONT_KEY, null);
    const storedFont = Number(legacyFontRaw);
    const wrap = ref(legacyWrap !== false);
    const fontFallback = hasStoredPrefs ? storedPrefs.fontSize : 15;
    const fontSize = ref(Math.min(22, Math.max(12, Number.isFinite(storedFont) && legacyFontRaw !== null ? storedFont : fontFallback)));
    const lineHeight = ref(storedPrefs.lineHeight), theme = ref(storedPrefs.theme), width = ref(storedPrefs.width);
    const continuous = ref(storedPrefs.continuous !== false), paginationMode = ref(storedPrefs.paginationMode);
    const tocOpen = ref(false), searchOpen = ref(false), aaOpen = ref(false), chromeVisible = ref(true);
    const currentChapter = ref(0), windowEnd = ref(0);
    const pageWidth = ref(0), totalPages = ref(1), currentPage = ref(0), scrollRatio = ref(0);
    const isTextMode = computed(() => props.mode === 'reader' || props.mode === 'text');
    const isReaderMode = computed(() => props.mode === 'reader');
    const chapters = computed(() => detectChapters(props.content).chapters);
    const currentIndex = computed(() => {
      const total = chapters.value.length;
      return total ? Math.min(Math.max(0, currentChapter.value), total - 1) : 0;
    });
    const isPaged = computed(() => Boolean(isReaderMode.value && chapters.value.length && paginationMode.value === 'paged'));
    const navigation = computed(() => chapterNavigation(chapters.value, currentIndex.value));
    const currentChapterTitle = computed(() => (chapters.value.length ? chapters.value[currentIndex.value].title : '正文'));
    const readerSource = computed(() => (isReaderMode.value && chapters.value.length
      ? sliceChapter(props.content, chapters.value, currentIndex.value) : props.content));
    const highlighted = computed(() => (readerSource.value === props.content ? highlightSegments(props.content, query.value) : highlightSegments(readerSource.value, query.value)));
    const windowIndices = computed(() => {
      const total = chapters.value.length;
      if (!isReaderMode.value || !total) return [];
      if (!continuous.value) return [currentIndex.value];
      return computeChapterWindow(currentIndex.value, Math.max(currentIndex.value, windowEnd.value), total, READER_WINDOW_MAX);
    });
    const displayIndices = computed(() => (isPaged.value ? [currentIndex.value] : windowIndices.value));
    const renderedChapters = computed(() => displayIndices.value.map((idx) => {
      const title = chapters.value[idx]?.title || `第 ${idx + 1} 章`;
      const blocks = parseChapterBlocks(sliceChapter(props.content, chapters.value, idx), title);
      return { index: idx, title, headingHtml: highlightSegments(blocks.heading, query.value), paragraphs: blocks.paragraphs.map((p) => highlightSegments(p, query.value)) };
    }));
    const hasMoreInFlow = computed(() => Boolean(!isPaged.value && isReaderMode.value && continuous.value && windowIndices.value.length && windowIndices.value[windowIndices.value.length - 1] < chapters.value.length - 1));
    const matchCount = computed(() => {
      const raw = query.value.trim();
      if (!raw) return 0;
      const matches = String(readerSource.value ?? '').match(new RegExp(raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'));
      return matches ? matches.length : 0;
    });
    const json = computed(() => {
      const result = analyzeJson(props.content);
      return { ...result, pairs: result.valid ? foldPairs(result.lines) : new Map() };
    });
    const visibleJsonLines = computed(() => {
      const { lines, pairs } = json.value, out = []; let hideUntil = -1;
      for (let i = 0; i < lines.length; i += 1) {
        if (i <= hideUntil) continue;
        const foldable = pairs.has(i) && pairs.get(i) > i, isCollapsed = Boolean(collapsed.value[i]) && foldable;
        if (isCollapsed) hideUntil = pairs.get(i);
        out.push({ index: i, text: lines[i], html: escapeHtml(lines[i]), foldable, collapsed: isCollapsed });
      }
      return out;
    });
    const copyPayload = computed(() => (props.mode === 'json' && json.value.valid ? json.value.formatted : props.content));
    const showChrome = computed(() => !props.isFullscreen || chromeVisible.value);
    const widthPx = computed(() => (READER_WIDTHS.find((item) => item.id === width.value) || READER_WIDTHS[1]).px);
    const themeStyle = computed(() => {
      const bg = { dark: 'surface-0', paper: 'warning-surface', ink: 'sunken', light: 'surface-2' }[theme.value] || 'surface-0';
      return { backgroundColor: `rgb(var(--${bg}-rgb))`, color: `rgb(var(--${theme.value === 'dark' ? 'text-secondary' : 'text-primary'}-rgb))` };
    });
    const readerBodyStyle = computed(() => ({ fontSize: fontSize + 'px', lineHeight: lineHeight.value, '--reader-max-w': widthPx.value + 'px' }));
    const pagedInnerStyle = computed(() => ({ columnWidth: pageWidth.value + 'px', maxWidth: 'none', width: pageWidth.value ? pageWidth.value + 'px' : '100%', height: '100%', transform: `translateX(${-(currentPage.value * pageWidth.value)}px)` }));
    const progressPercent = computed(() => {
      const total = chapters.value.length;
      if (!total) return 0;
      const ratio = isPaged.value ? currentIndex.value + (totalPages.value > 1 ? currentPage.value / totalPages.value : 0) : currentIndex.value + scrollRatio.value;
      return Math.min(100, Math.max(0, Math.round((ratio / total) * 100)));
    });
    const progressText = computed(() => {
      const total = chapters.value.length, prefix = `第 ${currentIndex.value + 1} / ${total} 章 · `;
      return isPaged.value ? `${prefix}${currentPage.value + 1}/${totalPages.value} 页` : `${prefix}${progressPercent.value}%`;
    });
    const fullLoadText = computed(() => {
      const progress = props.fullProgress, pct = Number.isFinite(Number(progress?.percent)) ? Number(progress.percent) : 0;
      if (!progress) return '文件较大已分块加载（上限 4MB）';
      if (progress.active) return `正在分块加载完整小说 ${pct}%…`;
      if (progress.capped) return `已加载至 4MB 安全上限（${pct}%）`;
      return `已加载完整小说（${pct}%）`;
    });
    const showChunkStrip = computed(() => {
      const progress = props.fullProgress;
      if (!isTextMode.value || !props.truncated) return false;
      return !(progress && !progress.active && !progress.capped && Number(progress.percent) >= 100);
    });
    const themeLabel = (id) => THEME_LABELS[id] || THEME_LABELS.dark;

    let progressTimer = null, restored = false;
    const savedProgress = loadReaderProgress(props.target || 'container', props.filePath || '', io);
    if (savedProgress) { currentChapter.value = savedProgress.chapterIndex; windowEnd.value = savedProgress.chapterIndex; }
    watch(() => props.content, () => {
      collapsed.value = {};
      if (restored || !props.content) return;
      restored = true;
      if (!savedProgress || !isReaderMode.value) return;
      const list = chapters.value;
      if (list.length) {
        const clamped = Math.min(Math.max(0, savedProgress.chapterIndex), list.length - 1);
        currentChapter.value = clamped; windowEnd.value = clamped;
      }
      nextTick(() => {
        const el = readerScrollRef.value;
        if (el && typeof el.scrollTop === 'number') el.scrollTop = savedProgress.scrollTop;
      });
    }, { immediate: true });
    watch(() => props.isFullscreen, (next) => { if (!next) chromeVisible.value = true; });
    watch(() => showChrome.value, (visible) => { emit('controls-change', visible); }, { immediate: true });
    watch([fontSize, lineHeight, width, theme, wrap, paginationMode, currentIndex, () => windowIndices.value.length], () => {
      currentPage.value = Math.min(currentPage.value, Math.max(0, totalPages.value - 1));
      nextTick(isPaged.value ? measurePaged : fillShortViewport);
    });

    function persistPrefs() {
      saveReaderPrefs({ wrap: wrap.value, fontSize: fontSize.value, lineHeight: lineHeight.value, theme: theme.value, continuous: continuous.value, width: width.value, paginationMode: paginationMode.value }, io);
    }
    function toggleWrap() { wrap.value = !wrap.value; writeUiStorage(WRAP_KEY, wrap.value); persistPrefs(); }
    function toggleContinuous() { continuous.value = !continuous.value; windowEnd.value = currentIndex.value; persistPrefs(); }
    function setFont(next) { fontSize.value = Math.min(22, Math.max(12, next)); writeUiStorage(FONT_KEY, fontSize.value); persistPrefs(); }
    function decFont() { setFont(fontSize.value - 1); } function incFont() { setFont(fontSize.value + 1); }
    function setLineHeight(value) { const next = Number(value); lineHeight.value = Number.isFinite(next) ? Math.min(2.2, Math.max(1.4, next)) : 1.7; persistPrefs(); }
    function setTheme(value) { theme.value = READER_THEMES.some((item) => item.id === value) ? value : 'dark'; persistPrefs(); }
    function setWidth(value) { width.value = READER_WIDTHS.some((item) => item.id === value) ? value : 'medium'; persistPrefs(); }
    function setPaginationMode(value) { paginationMode.value = value === 'paged' ? 'paged' : 'scroll'; persistPrefs(); if (isPaged.value) nextTick(measurePaged); }
    function toggleFold(index) { collapsed.value = { ...collapsed.value, [index]: !collapsed.value[index] }; }
    function focusSearch() { searchOpen.value = true; nextTick(() => { const input = searchRef.value; if (input?.focus) { input.focus(); input.select?.(); } }); }
    function toggleSearch() { if (searchOpen.value) { searchOpen.value = false; return; } focusSearch(); }
    function closeSearch() { searchOpen.value = false; } function toggleAa() { aaOpen.value = !aaOpen.value; }
    async function copyAll() { const ok = await copyToClipboard(copyPayload.value); toast[ok ? 'success' : 'error'](ok ? '已复制全文' : '复制失败'); }
    function currentProgress() {
      const el = readerScrollRef.value;
      const scrollTop = el && typeof el.scrollTop === 'number' ? el.scrollTop : 0;
      const max = el ? Math.max(1, (Number(el.scrollHeight) || 0) - (Number(el.clientHeight) || 0)) : 1;
      return { chapterIndex: currentIndex.value, scrollTop, percent: isPaged.value ? progressPercent.value / 100 : Math.min(1, scrollTop / max), updatedAt: Date.now() };
    }
    function flushProgress() {
      if (progressTimer) { clearTimeout(progressTimer); progressTimer = null; }
      if (!isReaderMode.value) return;
      saveReaderProgress(props.target || 'container', props.filePath || '', currentProgress(), io);
    }
    function measurePaged() {
      if (!isPaged.value) return;
      const vp = pagedViewportRef.value, inner = pagedInnerRef.value;
      const widthValue = Number(vp?.clientWidth) || 0;
      pageWidth.value = widthValue;
      if (!widthValue) { totalPages.value = 1; currentPage.value = 0; return; }
      const scrollWidth = Number(inner?.scrollWidth) || widthValue;
      const pages = Math.max(1, Math.ceil(scrollWidth / widthValue));
      totalPages.value = pages;
      if (currentPage.value >= pages) currentPage.value = pages - 1;
    }
    function stepPage(delta) {
      if (!isPaged.value) return;
      const res = computePagedStep(currentPage.value, totalPages.value, delta);
      if (res.chapterDelta) {
        const nav = navigation.value, target = res.chapterDelta < 0 ? nav.prev : nav.next;
        if (target < 0) return;
        goChapter(target);
        if (res.chapterDelta < 0) currentPage.value = Math.max(0, totalPages.value - 1);
        nextTick(measurePaged);
        return;
      }
      if (res.page !== currentPage.value) { currentPage.value = res.page; flushProgress(); }
    }
    function onPagedClick(event) {
      const el = event?.currentTarget, rect = el?.getBoundingClientRect?.();
      const widthValue = Number(rect?.width) || Number(el?.clientWidth) || 1, left = Number(rect?.left) || 0;
      const pos = ((Number(event?.clientX) || 0) - left) / widthValue;
      if (pos < 0.3) stepPage(-1);
      else if (pos > 0.7) stepPage(1);
      else if (props.isFullscreen) onReaderTap();
    }
    function loadNextChapterInFlow() {
      if (!isReaderMode.value || !continuous.value || !chapters.value.length) return false;
      const res = appendNextChapterWindow(windowIndices.value, chapters.value.length, READER_WINDOW_MAX);
      if (res.appended < 0) return false;
      const el = readerScrollRef.value;
      const firstSec = res.trimmedHead && el?.querySelector ? el.querySelector('[data-reader-chapter]') : null;
      const trimHeight = firstSec ? Number(firstSec.offsetHeight) || 0 : 0;
      windowEnd.value = res.appended;
      if (res.trimmedHead && el && trimHeight > 0) nextTick(() => { el.scrollTop = Math.max(0, (Number(el.scrollTop) || 0) - trimHeight); });
      return true;
    }
    function syncActiveChapterFromScroll(el) {
      if (!el?.querySelectorAll || !continuous.value || windowIndices.value.length <= 1) return;
      const nodes = el.querySelectorAll('[data-reader-chapter]'), top = (Number(el.scrollTop) || 0) + 80;
      let active = currentChapter.value;
      for (const node of nodes) {
        if ((Number(node.offsetTop) || 0) <= top) active = Number(node.getAttribute('data-reader-chapter'));
        else break;
      }
      if (Number.isInteger(active) && active !== currentChapter.value) currentChapter.value = active;
    }
    function onReaderScroll() {
      const el = readerScrollRef.value;
      if (el && isReaderMode.value && continuous.value && chapters.value.length) {
        syncActiveChapterFromScroll(el);
        const remain = (Number(el.scrollHeight) || 0) - (Number(el.scrollTop) || 0) - (Number(el.clientHeight) || 0);
        if (remain <= 260) loadNextChapterInFlow();
      }
      if (el) {
        const max = Math.max(1, (Number(el.scrollHeight) || 0) - (Number(el.clientHeight) || 0));
        scrollRatio.value = Math.max(0, Math.min(1, (Number(el.scrollTop) || 0) / max));
      }
      if (progressTimer) return;
      progressTimer = setTimeout(() => { progressTimer = null; flushProgress(); }, 300);
    }
    function fillShortViewport() {
      const el = readerScrollRef.value;
      if (el && !isPaged.value && isReaderMode.value && continuous.value && hasMoreInFlow.value && (Number(el.clientHeight) || 0) > 0 && (Number(el.scrollHeight) || 0) <= (Number(el.clientHeight) || 0) + 80 && loadNextChapterInFlow()) nextTick(fillShortViewport);
    }
    function goChapter(index) {
      const total = chapters.value.length; if (!total) return;
      const nextIdx = Math.min(total - 1, Math.max(0, Math.floor(Number(index) || 0)));
      currentChapter.value = nextIdx; windowEnd.value = nextIdx; tocOpen.value = false; currentPage.value = 0; scrollRatio.value = 0;
      const el = readerScrollRef.value; if (el && typeof el.scrollTop === 'number') el.scrollTop = 0;
      nextTick(isPaged.value ? measurePaged : fillShortViewport); flushProgress();
    }
    function stepChapter(delta) { const nav = navigation.value; if (delta < 0 && nav.prev >= 0) goChapter(nav.prev); else if (delta > 0 && nav.next >= 0) goChapter(nav.next); }
    function prevChapter() { stepChapter(-1); } function nextChapter() { stepChapter(1); }
    function toggleToc() { tocOpen.value = !tocOpen.value; } function toggleFullscreen() { emit('toggle-fullscreen'); }
    function onReaderTap() { if (isReaderMode.value && props.isFullscreen) chromeVisible.value = !chromeVisible.value; } function requestFullLoad() { emit('load-full'); }
    function onResize() { if (isPaged.value) measurePaged(); }
    function onKeydown(event) {
      if (!isTextMode.value) return;
      const key = String(event?.key || '');
      if ((event.ctrlKey || event.metaKey) && key.toLowerCase() === 'f') { event.preventDefault(); focusSearch(); return; }
      const target = event?.target, tag = String(target?.tagName || '').toLowerCase();
      const activeTag = String(typeof document !== 'undefined' ? document?.activeElement?.tagName || '' : '').toLowerCase();
      if (['input', 'textarea', 'select'].includes(tag) || target?.isContentEditable || ['input', 'textarea', 'select'].includes(activeTag)) return;
      if (!isReaderMode.value || !chapters.value.length) return;
      if (key === 'ArrowLeft') { event.preventDefault?.(); if (isPaged.value) stepPage(-1); else stepChapter(-1); }
      else if (key === 'ArrowRight') { event.preventDefault?.(); if (isPaged.value) stepPage(1); else stepChapter(1); }
    }
    onMounted(() => { window.addEventListener('keydown', onKeydown); window.addEventListener('resize', onResize); if (isPaged.value) nextTick(measurePaged); });
    onBeforeUnmount(() => { window.removeEventListener('keydown', onKeydown); window.removeEventListener('resize', onResize); flushProgress(); });

    return {
      query, searchRef, readerScrollRef, pagedViewportRef, pagedInnerRef, wrap, fontSize, lineHeight, theme, continuous, width, paginationMode, isTextMode, isReaderMode, isPaged,
      chapters, currentIndex, currentChapterTitle, navigation, readerSource, highlighted, renderedChapters, windowIndices, hasMoreInFlow, matchCount, json, visibleJsonLines,
      showChrome, themeStyle, readerBodyStyle, pagedInnerStyle, pageWidth, totalPages, currentPage, scrollRatio, progressPercent, progressText, tocOpen, searchOpen, aaOpen, chromeVisible,
      fullLoadText, showChunkStrip, themes: READER_THEMES, widths: READER_WIDTHS, paginationModes: READER_PAGINATION_MODES, lineHeights: READER_LINE_HEIGHTS, themeLabel,
      toggleWrap, toggleContinuous, decFont, incFont, setLineHeight, setTheme, setWidth, setPaginationMode, toggleFold, copyAll, focusSearch, toggleSearch, closeSearch, toggleAa,
      onReaderScroll, onReaderTap, loadNextChapterInFlow, goChapter, stepChapter, stepPage, measurePaged, onPagedClick, prevChapter, nextChapter, toggleToc, toggleFullscreen, requestFullLoad, chapterIndexAtLine,
      onThemeChange: (event) => setTheme(event?.target?.value), onLineHeightChange: (event) => setLineHeight(event?.target?.value), onEncodingChange: (event) => emit('change-encoding', event?.target?.value || 'auto'),
    };
  },
  template: `
    <div class="relative flex h-full min-h-0 min-w-0 flex-col bg-surface-0 text-fg-secondary" :data-reader-theme="theme">
      <div v-if="mode !== 'hex' && showChrome" class="preview-toolbar w-full shrink-0 flex-nowrap items-center gap-1 px-3 sm:px-4 py-1.5 border-b border-line-subtle bg-surface-1 text-xs" data-testid="preview-text-toolbar">
        <template v-if="isTextMode">
          <button type="button" class="btn btn-xs hit-target preview-icon-btn lwt-pv-ghost-btn shrink-0" data-testid="preview-search-toggle" :aria-expanded="searchOpen ? 'true' : 'false'" aria-controls="preview-text-search-row" aria-label="查找关键词" title="查找 (Ctrl+F)" @click="toggleSearch()"><AppIcon name="search" :size="14" /></button>
          <button type="button" class="btn btn-xs hit-target preview-icon-btn lwt-pv-ghost-btn shrink-0" data-testid="preview-aa-toggle" :aria-expanded="aaOpen ? 'true' : 'false'" aria-controls="preview-aa-sheet" aria-label="排版设置" title="排版设置" @click="toggleAa()">Aa</button>
          <button v-if="isReaderMode && !isFullscreen" type="button" class="btn btn-xs hit-target preview-icon-btn lwt-pv-ghost-btn shrink-0" aria-label="全屏沉浸阅读 (F)" title="全屏沉浸阅读 (F)" @click="toggleFullscreen()"><AppIcon name="maximize" :size="14" /></button>
        </template>
        <template v-else>
          <select :value="encoding" @change="onEncodingChange($event)" class="input hit-target preview-select shrink-0" aria-label="文件编码">
            <option value="auto">{{ encodingLabel ? '自动 (' + encodingLabel + ')' : '自动检测' }}</option>
            <option value="utf-8">UTF-8</option><option value="gb18030">GB18030 (GBK)</option><option value="utf-16le">UTF-16LE</option><option value="utf-16be">UTF-16BE</option><option value="big5">Big5</option>
          </select>
          <span class="badge shrink-0" :class="json.valid ? 'border-success/50 text-success' : 'border-danger/50 text-danger'">{{ json.valid ? 'JSON 有效' : 'JSON 语法错误' }}</span>
          <span v-if="!json.valid" class="min-w-0 flex-1 truncate text-danger" :title="json.error">{{ json.error }}</span>
          <button type="button" class="btn btn-xs hit-target shrink-0 sm:ml-auto" @click="copyAll()"><AppIcon name="copy" :size="14" /><span>复制</span></button>
        </template>
      </div>
      <div v-if="searchOpen && isTextMode && showChrome" id="preview-text-search-row" data-testid="preview-text-search-row" class="flex w-full shrink-0 min-w-0 items-center gap-1 border-b border-line-subtle bg-surface-1 px-3 py-1 text-xs">
        <input ref="searchRef" v-model="query" type="text" class="input hit-target w-full min-w-0 flex-1 sm:w-44 sm:flex-none" placeholder="查找关键词 (Ctrl+F)" aria-label="查找关键词" />
        <span v-if="query.trim()" class="shrink-0 whitespace-nowrap text-fg-muted tabular-nums">{{ matchCount }} 处匹配</span>
        <button type="button" class="btn btn-xs hit-target preview-icon-btn lwt-pv-ghost-btn shrink-0" aria-label="关闭查找" title="关闭查找" @click="closeSearch()"><AppIcon name="close" :size="14" /></button>
      </div>
      <div v-if="aaOpen && isTextMode && showChrome" id="preview-aa-sheet" data-testid="preview-aa-sheet" class="lwt-pv-sheet-backdrop" role="dialog" aria-modal="true" aria-label="排版设置" @click.self="aaOpen = false">
        <div class="lwt-pv-sheet" @click.stop>
          <div class="lwt-pv-sheet__row"><span class="lwt-pv-sheet__label">排版设置</span><button type="button" class="btn btn-xs hit-target preview-icon-btn lwt-pv-ghost-btn" aria-label="关闭排版设置" title="关闭" @click="aaOpen = false"><AppIcon name="close" :size="14" /></button></div>
          <div class="lwt-pv-sheet__row"><span class="lwt-pv-sheet__label">编码</span><select :value="encoding" @change="onEncodingChange($event)" class="input hit-target preview-select" aria-label="文件编码"><option value="auto">{{ encodingLabel ? '自动 (' + encodingLabel + ')' : '自动检测' }}</option><option value="utf-8">UTF-8</option><option value="gb18030">GB18030 (GBK)</option><option value="utf-16le">UTF-16LE</option><option value="utf-16be">UTF-16BE</option><option value="big5">Big5</option></select></div>
          <div v-if="isReaderMode" class="lwt-pv-sheet__row"><span class="lwt-pv-sheet__label">阅读主题</span><div class="flex flex-wrap items-center gap-1"><button v-for="item in themes" :key="item.id" type="button" class="btn btn-xs hit-target" :aria-pressed="theme === item.id ? 'true' : 'false'" @click="setTheme(item.id)">{{ themeLabel(item.id) }}</button></div></div>
          <div v-if="isReaderMode" class="lwt-pv-sheet__row"><span class="lwt-pv-sheet__label">版心宽度</span><div class="flex items-center gap-1"><button v-for="item in widths" :key="item.id" type="button" class="btn btn-xs hit-target" data-testid="preview-width-option" :aria-pressed="width === item.id ? 'true' : 'false'" @click="setWidth(item.id)">{{ item.label }}</button></div></div>
          <div v-if="isReaderMode" class="lwt-pv-sheet__row"><span class="lwt-pv-sheet__label">阅读模式</span><div class="flex items-center gap-1"><button v-for="item in paginationModes" :key="item.id" type="button" class="btn btn-xs hit-target" data-testid="preview-pagination-option" :aria-pressed="paginationMode === item.id ? 'true' : 'false'" @click="setPaginationMode(item.id)">{{ item.label }}</button></div></div>
          <div class="lwt-pv-sheet__row"><span class="lwt-pv-sheet__label">字号</span><div class="flex items-center gap-1"><button type="button" class="btn btn-xs hit-target preview-icon-btn" aria-label="减小字号" title="减小字号" @click="decFont()">A-</button><span class="min-w-12 text-center text-fg-muted tabular-nums">{{ fontSize }}px</span><button type="button" class="btn btn-xs hit-target preview-icon-btn" aria-label="增大字号" title="增大字号" @click="incFont()">A+</button></div></div>
          <div v-if="isReaderMode" class="lwt-pv-sheet__row"><span class="lwt-pv-sheet__label">行距</span><select :value="lineHeight" @change="onLineHeightChange($event)" class="input hit-target preview-select" aria-label="行距"><option v-for="value in lineHeights" :key="value" :value="value">{{ value }} 倍行距</option></select></div>
          <div class="lwt-pv-sheet__row"><span class="lwt-pv-sheet__label">自动换行</span><button type="button" class="btn btn-xs hit-target" :aria-pressed="wrap ? 'true' : 'false'" @click="toggleWrap()">{{ wrap ? '换行：开' : '换行：关' }}</button></div>
          <div v-if="isReaderMode" class="lwt-pv-sheet__row"><span class="lwt-pv-sheet__label">连贯滚动</span><button type="button" class="btn btn-xs hit-target" data-testid="preview-continuous-toggle" :aria-pressed="continuous ? 'true' : 'false'" @click="toggleContinuous()">{{ continuous ? '自动续载：开' : '自动续载：关' }}</button></div>
          <div class="lwt-pv-sheet__row"><span class="lwt-pv-sheet__label">{{ isReaderMode ? '阅读内容' : '文本内容' }}</span><button type="button" class="btn btn-xs hit-target" @click="copyAll()"><AppIcon name="copy" :size="14" /><span>复制全文</span></button></div>
        </div>
      </div>
      <div v-if="tocOpen && isReaderMode" id="preview-reader-toc" class="absolute inset-y-0 left-0 z-dropdown flex w-72 max-w-[85%] flex-col border-r border-line-subtle bg-surface-1" role="dialog" aria-modal="true" aria-label="章节目录">
        <div class="flex shrink-0 items-center justify-between gap-2 border-b border-line-subtle px-3 py-2">
          <span class="text-xs font-medium text-fg-primary">目录（{{ chapters.length }} 章）</span>
          <button type="button" class="btn btn-xs hit-target preview-icon-btn lwt-pv-ghost-btn shrink-0" aria-label="关闭目录" title="关闭目录" @click="tocOpen = false"><AppIcon name="close" :size="14" /></button>
        </div>
        <div class="flex-1 min-h-0 overflow-y-auto overscroll-contain p-1">
          <button v-for="chapter in chapters" :key="chapter.index" type="button" class="preview-overflow-item hit-target w-full text-left" :class="chapter.index === currentIndex ? 'text-action-soft' : ''" :style="{ paddingLeft: (chapter.level === 1 ? 8 : 18) + 'px' }" @click="goChapter(chapter.index)">{{ chapter.title }}</button>
        </div>
      </div>
      <div v-if="isPaged" ref="pagedViewportRef" class="lwt-pv-paged-viewport flex-1 min-h-0" data-testid="preview-reader-paged" :style="themeStyle" @click="onPagedClick($event)">
        <div ref="pagedInnerRef" class="lwt-pv-paged-inner lwt-pv-reader-body text-fg-secondary" :class="wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'" :style="[readerBodyStyle, pagedInnerStyle, themeStyle]">
          <template v-for="sec in renderedChapters" :key="sec.index"><h2 class="lwt-pv-chapter-title" v-html="sec.headingHtml"></h2><p v-for="(p, pi) in sec.paragraphs" :key="pi" class="lwt-pv-para" v-html="p"></p></template>
        </div>
      </div>
      <div v-else ref="readerScrollRef" class="flex-1 min-h-0 overflow-auto overscroll-contain" :style="isTextMode ? themeStyle : undefined" @scroll="onReaderScroll()" @click="onReaderTap()">
        <EmptyState v-if="!loading && !content" icon="file" title="文件为空" description="当前文件没有可预览的内容。" />
        <template v-else-if="isReaderMode && chapters.length">
          <section v-for="(sec, idx) in renderedChapters" :key="sec.index" :data-reader-chapter="sec.index">
            <div v-if="idx > 0" class="lwt-pv-chapter-divider"><span class="truncate">{{ sec.title }}</span></div>
            <div class="lwt-pv-reader-body text-fg-secondary" :class="wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'" :style="[readerBodyStyle, themeStyle]">
              <h2 class="lwt-pv-chapter-title" v-html="sec.headingHtml"></h2>
              <p v-for="(p, pi) in sec.paragraphs" :key="pi" class="lwt-pv-para" v-html="p"></p>
            </div>
          </section>
          <button v-if="hasMoreInFlow" type="button" class="lwt-pv-chapter-more" data-testid="reader-load-next-flow" @click="loadNextChapterInFlow()">继续下滑自动加载下一章…</button>
        </template>
        <template v-else-if="isTextMode">
          <pre class="text-fg-secondary" :class="[isReaderMode ? 'lwt-pv-reader-body' : 'p-4 font-mono leading-relaxed', wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre']" :style="{ fontSize: fontSize + 'px', lineHeight: lineHeight, ...themeStyle }" v-html="highlighted"></pre>
        </template>
        <template v-else-if="mode === 'json'">
          <div v-if="json.valid" class="p-4 font-mono text-xs text-fg-secondary leading-relaxed">
            <div v-for="line in visibleJsonLines" :key="line.index" class="flex items-start gap-1">
              <span class="w-8 shrink-0 text-right text-fg-muted tabular-nums select-none">{{ line.index + 1 }}</span>
              <button v-if="line.foldable" type="button" class="preview-json-fold inline-flex shrink-0 items-center text-fg-muted" :aria-expanded="line.collapsed ? 'false' : 'true'" :aria-label="line.collapsed ? '展开节点' : '折叠节点'" @click="toggleFold(line.index)"><AppIcon :name="line.collapsed ? 'chevron-right' : 'chevron-down'" :size="12" /></button>
              <span v-else class="w-3 shrink-0"></span>
              <code class="min-w-0 whitespace-pre" v-html="line.html"></code>
            </div>
          </div>
          <pre v-else class="p-4 font-mono text-xs text-danger whitespace-pre-wrap break-words">{{ content }}</pre>
        </template>
        <template v-else>
          <pre class="p-4 font-mono text-xs text-fg-secondary leading-relaxed whitespace-pre">{{ content }}</pre>
        </template>
      </div>
      <div v-if="showChunkStrip && showChrome" class="lwt-pv-chunk-strip" data-testid="txt-full-load-bar">
        <span class="min-w-0 truncate" :title="fullLoadText">{{ fullLoadText }}</span>
        <button type="button" class="lwt-pv-chunk-strip__link" :disabled="Boolean(fullProgress && fullProgress.active)" @click="requestFullLoad()">{{ fullProgress && fullProgress.active ? '分块加载中…' : '加载完整小说' }}</button>
      </div>
      <div v-if="isReaderMode && chapters.length && showChrome" class="flex shrink-0 items-center gap-1 border-t border-line-subtle bg-surface-1 px-2 py-1 text-xs" data-testid="preview-reader-chapter-bar">
        <button type="button" class="btn btn-xs hit-target lwt-pv-ghost-btn shrink-0" :aria-expanded="tocOpen ? 'true' : 'false'" aria-controls="preview-reader-toc" aria-label="目录" title="目录" @click="toggleToc()"><AppIcon name="book" :size="14" /><span>目录</span></button>
        <button type="button" class="btn btn-xs hit-target lwt-pv-ghost-btn shrink-0" :disabled="navigation.prev < 0" @click="prevChapter()">上一章</button>
        <span class="min-w-0 flex-1 truncate text-center text-fg-primary" :title="currentChapterTitle">{{ currentChapterTitle }}</span>
        <span class="shrink-0 text-fg-muted tabular-nums" data-testid="preview-reader-progress">{{ progressText }}</span>
        <button type="button" class="btn btn-xs hit-target lwt-pv-ghost-btn shrink-0" :disabled="navigation.next < 0" @click="nextChapter()">下一章</button>
      </div>
    </div>
  `,
});
