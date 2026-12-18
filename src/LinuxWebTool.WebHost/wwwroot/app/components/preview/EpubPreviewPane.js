// EPUB 阅读面板：元数据/章节/目录/字号/进度记忆/键盘切章，统一工具栏与 EmptyState。
import { computed, defineComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { buildAuthorizedUrl, http, readUiStorage, writeUiStorage } from '../../api/client.js';
import { API } from '../../config.js';
import AppIcon from '../AppIcon.js';
import EmptyState from '../EmptyState.js';

const EPUB_IMG_STYLE = 'max-width:100%;height:auto;display:block;margin:0.75rem auto';

async function fetchJson(endpoint, params) {
  const result = await http(endpoint, { method: 'GET', params });
  if (!result.ok || !result.data) throw new Error(result.message || '读取失败');
  return result.data;
}
function firstValue(source, keys, fallback = '') {
  if (!source) return fallback;
  for (const key of keys) {
    const value = source[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return fallback;
}
function escapeAttr(value) { return String(value ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;'); }
function normalizeChapters(meta) {
  const list = firstValue(meta, ['chapters', 'Chapters', 'toc', 'Toc', 'items', 'Items'], []);
  if (!Array.isArray(list)) return [];
  return list.map((item, index) => {
    if (typeof item === 'string') return { id: item, title: item, index };
    const id = firstValue(item, ['id', 'Id', 'href', 'Href', 'path', 'Path', 'index', 'Index'], index);
    const title = firstValue(item, ['title', 'Title', 'name', 'Name', 'label', 'Label'], `第 ${index + 1} 章`);
    return { id, title: String(title), index };
  });
}

export default defineComponent({
  name: 'EpubPreviewPane',
  components: { AppIcon, EmptyState },
  props: {
    filePath: { type: String, default: '' },
    target: { type: String, default: 'container' },
  },
  setup(props) {
    const metaLoading = ref(false);
    const metaError = ref('');
    const bookTitle = ref('');
    const author = ref('');
    const chapters = ref([]);
    const chapterIndex = ref(0);
    const chapterHtml = ref('');
    const chapterError = ref('');
    const chapterLoading = ref(false);
    const showToc = ref(false);
    const fontSize = ref(16);
    const scrollRef = ref(null);
    const tocBtnRef = ref(null);
    const tocRef = ref(null);

    const chapterTitle = computed(() => {
      const chapter = chapters.value[chapterIndex.value];
      return (chapter && String(chapter.title)) || author.value || '';
    });
    const canPrev = computed(() => chapterIndex.value > 0);
    const canNext = computed(() => chapterIndex.value < chapters.value.length - 1);
    const progressKey = () => 'lwt.epub.progress:' + (props.filePath || '');

    function rewriteEpubImages(html) {
      const path = props.filePath;
      const target = props.target || 'container';
      return String(html || '').replace(/<img\b[^>]*>/gi, (tag) => {
        let out = tag;
        const attr = tag.match(/\bdata-epub-entry\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
        if (attr) {
          const rawEntry = (attr[1] || attr[2] || attr[3] || '').replace(/&amp;/g, '&');
          const url = escapeAttr(buildAuthorizedUrl(API.files.epubAsset, { path, target, entry: rawEntry }));
          out = /\bsrc\s*=/i.test(out)
            ? out.replace(/\bsrc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, `src="${url}"`)
            : out.replace(/\s*\/?>$/, (end) => ` src="${url}"${end}`);
        }
        return out.replace(/\bstyle\s*=\s*("[^"]*"|'[^']*')/i, '').replace(/\s*\/?>$/, (end) => ` style="${EPUB_IMG_STYLE}"${end}`);
      });
    }

    async function loadChapter(index) {
      const list = chapters.value;
      if (!list.length) { chapterHtml.value = ''; return; }
      const next = Math.max(0, Math.min(list.length - 1, Number(index) || 0));
      chapterIndex.value = next;
      chapterLoading.value = true;
      chapterError.value = '';
      try {
        const data = await fetchJson(API.files.epubChapter, {
          path: props.filePath, target: props.target || 'container', chapter: list[next].id, index: next,
        });
        const html = firstValue(
          data && data.chapter ? data.chapter : data,
          ['html', 'Html', 'content', 'Content', 'body', 'Body', 'xhtml', 'Xhtml'],
          typeof data === 'string' ? data : '',
        );
        chapterHtml.value = rewriteEpubImages(html);
        writeUiStorage(progressKey(), next);
        await nextTick();
        if (scrollRef.value) scrollRef.value.scrollTop = 0;
      } catch (error) {
        chapterError.value = error?.message || '章节加载失败';
        chapterHtml.value = '';
      } finally {
        chapterLoading.value = false;
      }
    }

    async function loadEpub() {
      metaLoading.value = true;
      metaError.value = '';
      chapterError.value = '';
      chapterHtml.value = '';
      chapters.value = [];
      chapterIndex.value = 0;
      showToc.value = false;
      try {
        const meta = await fetchJson(API.files.epubMeta, { path: props.filePath, target: props.target || 'container' });
        bookTitle.value = String(firstValue(meta, ['title', 'Title', 'bookTitle', 'BookTitle', 'name', 'Name'], '未命名书籍'));
        author.value = String(firstValue(meta, ['author', 'Author', 'creator', 'Creator'], ''));
        chapters.value = normalizeChapters(meta);
        const stored = Number(readUiStorage(progressKey(), 0));
        const maxIndex = Math.max(0, chapters.value.length - 1);
        const start = Math.max(0, Math.min(maxIndex, Number.isFinite(stored) ? stored : 0));
        if (chapters.value.length) await loadChapter(start);
      } catch (error) {
        metaError.value = error?.message || 'EPUB 元数据读取失败';
      } finally {
        metaLoading.value = false;
      }
    }
    function retry() {
      if (metaError.value || !chapters.value.length) loadEpub();
      else loadChapter(chapterIndex.value);
    }
    function toggleToc() {
      showToc.value = !showToc.value;
      if (!showToc.value) nextTick(() => { if (tocBtnRef.value && tocBtnRef.value.focus) tocBtnRef.value.focus(); });
    }
    function decFont() { fontSize.value = Math.max(12, fontSize.value - 1); }
    function incFont() { fontSize.value = Math.min(24, fontSize.value + 1); }
    function selectChapter(index) { showToc.value = false; loadChapter(index); }
    function goChapter(delta) {
      const next = chapterIndex.value + delta;
      if (chapterLoading.value || next < 0 || next >= chapters.value.length) return;
      loadChapter(next);
    }
    function onBodyClick(event) {
      const trigger = event && event.target && event.target.closest ? event.target.closest('[data-epub-nav]') : null;
      if (trigger) goChapter(trigger.getAttribute('data-epub-nav') === 'prev' ? -1 : 1);
    }
    function onKeydown(event) {
      if (event.defaultPrevented) return;
      if (showToc.value) {
        if (event.key === 'Escape') {
          event.preventDefault?.();
          event.stopPropagation?.();
          event.stopImmediatePropagation?.();
          toggleToc();
        } else if (event.key === 'Tab') {
          const root = tocRef.value;
          const items = root && typeof root.querySelectorAll === 'function' ? Array.from(root.querySelectorAll('button:not([disabled]),a[href]')) : [];
          if (items.length) {
            const active = typeof document !== 'undefined' ? document.activeElement : null;
            const index = items.indexOf(active);
            const next = event.shiftKey ? (index <= 0 ? items.length - 1 : index - 1) : (index === -1 || index === items.length - 1 ? 0 : index + 1);
            event.preventDefault?.();
            if (items[next] && typeof items[next].focus === 'function') items[next].focus();
          }
        }
        return;
      }
      if (!chapters.value.length) return;
      const node = event.target;
      const tag = node && node.tagName ? String(node.tagName).toLowerCase() : '';
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || (node && node.isContentEditable)) return;
      if (event.key === 'ArrowLeft') { event.preventDefault(); goChapter(-1); }
      else if (event.key === 'ArrowRight') { event.preventDefault(); goChapter(1); }
    }
    watch(() => props.filePath, () => loadEpub(), { immediate: true });
    onMounted(() => window.addEventListener('keydown', onKeydown, true));
    onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown, true));

    return {
      metaLoading, metaError, bookTitle, author, chapters, chapterIndex, chapterTitle, chapterHtml, chapterLoading, chapterError,
      canPrev, canNext, scrollRef, tocBtnRef, tocRef, showToc, fontSize,
      loadChapter, goChapter, selectChapter, onBodyClick, toggleToc, decFont, incFont, retry,
    };
  },
  template: `
    <div class="relative h-full min-h-0 flex flex-col overflow-hidden">
      <div class="preview-toolbar flex-none px-3 py-2 border-b border-line-subtle bg-surface-1 text-xs" data-testid="epub-toolbar">
        <button ref="tocBtnRef" type="button" class="btn btn-xs hit-target preview-icon-btn" :aria-label="showToc ? '关闭目录' : '打开目录'" :title="showToc ? '关闭目录' : '打开目录'" :aria-expanded="showToc ? 'true' : 'false'" @click="toggleToc()"><AppIcon name="book" :size="16" /></button>
        <div class="min-w-0 flex-1"><div class="font-display text-sm text-action-soft truncate">{{ bookTitle || 'EPUB' }}</div><div class="text-fg-muted truncate">{{ chapters.length ? chapterTitle : '无章节' }}</div></div>
        <button type="button" class="btn btn-xs hit-target preview-icon-btn" aria-label="减小字号" title="减小字号" @click="decFont()">A-</button>
        <span class="text-fg-muted tabular-nums shrink-0">{{ fontSize }}px</span>
        <button type="button" class="btn btn-xs hit-target preview-icon-btn" aria-label="增大字号" title="增大字号" @click="incFont()">A+</button>
      </div>
      <div ref="scrollRef" class="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 py-4 sm:px-6">
        <div v-if="(metaLoading || chapterLoading) && !chapterHtml" class="p-4 text-xs text-fg-muted" aria-busy="true" role="status">加载中…</div>
        <EmptyState v-else-if="metaError || chapterError" icon="alert" title="EPUB 读取失败" :description="metaError || chapterError" action-label="重试" @action="retry()" />
        <EmptyState v-else-if="!chapters.length" icon="book" title="暂无章节" description="该 EPUB 未提供可阅读章节或目录为空。" action-label="重新读取" @action="retry()" />
        <article v-else-if="chapterHtml" class="epub-body max-w-[46rem] mx-auto leading-relaxed text-fg-secondary break-words transition-opacity" :class="chapterLoading ? 'opacity-60' : 'opacity-100'" :aria-busy="chapterLoading ? 'true' : undefined" :style="{ fontSize: fontSize + 'px' }" @click="onBodyClick($event)" v-html="chapterHtml"></article>
        <EmptyState v-else icon="file" title="暂无章节内容" description="当前章节没有可显示的内容。" />
      </div>
      <div class="preview-toolbar shrink-0 px-3 py-2 border-t border-line-subtle bg-surface-1 text-xs">
        <button type="button" class="btn btn-xs hit-target flex-1 justify-center" :disabled="!canPrev || chapterLoading" @click="goChapter(-1)"><AppIcon name="chevron-left" :size="14" /><span>上一章</span></button>
        <button type="button" class="btn btn-xs hit-target justify-center" :aria-expanded="showToc ? 'true' : 'false'" @click="toggleToc()"><span class="truncate">{{ chapters.length ? '目录 · 第 ' + (chapterIndex + 1) + ' / ' + chapters.length + ' 章' : '目录' }}</span></button>
        <button type="button" class="btn btn-xs hit-target flex-1 justify-center" :disabled="!canNext || chapterLoading" @click="goChapter(1)"><span>下一章</span><AppIcon name="chevron-right" :size="14" /></button>
      </div>
      <div v-if="showToc" class="absolute inset-0 flex justify-start">
        <div class="absolute inset-0 bg-scrim" @click="toggleToc()"></div>
        <aside ref="tocRef" class="relative w-72 max-w-[85vw] h-full min-h-0 flex flex-col bg-surface-1 border-r border-line-subtle">
          <div class="shrink-0 flex items-center justify-between gap-2 px-3 py-2 border-b border-line-subtle">
            <span class="font-display text-sm text-fg-primary">目录</span>
            <button type="button" class="btn btn-xs hit-target preview-icon-btn" aria-label="关闭目录" title="关闭目录" @click="toggleToc()"><AppIcon name="chevron-left" :size="16" /></button>
          </div>
          <div class="flex-1 min-h-0 overflow-y-auto list-viewport p-2">
            <div v-if="chapters.length" class="flex flex-col gap-1">
              <button v-for="(ch, i) in chapters" :key="i" type="button" class="btn btn-xs hit-target justify-start text-left" :class="i === chapterIndex ? 'btn-primary' : ''" @click="selectChapter(i)">{{ ch.title }}</button>
            </div>
            <EmptyState v-else icon="book" title="暂无目录" description="该 EPUB 未提供目录结构。" />
          </div>
        </aside>
      </div>
    </div>
  `,
});
