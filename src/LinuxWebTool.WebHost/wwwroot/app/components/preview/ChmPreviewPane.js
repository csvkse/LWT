// CHM 预览面板：FSM 抗抖动切页、移动端抽屉目录/桌面双栏、资源鉴权重写、字号/舞台切换与快捷键支持。
import { computed, defineComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { buildAuthorizedUrl, http, readUiStorage, writeUiStorage } from '../../api/client.js';
import { API } from '../../config.js';
import AppIcon from '../AppIcon.js';
import EmptyState from '../EmptyState.js';
import { CHM_FSM_STATES, createChmPreviewFsm } from './useChmPreviewFsm.js';

const CHM_IMG_STYLE = 'max-width:100%;height:auto;vertical-align:middle';

function escapeAttr(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

function flattenToc(nodes, depth = 0, prefix = '', out = []) {
  for (let i = 0; i < (nodes || []).length; i += 1) {
    const node = nodes[i];
    const id = prefix ? `${prefix}.${i}` : String(i);
    out.push({
      id,
      title: String(node.title || node.topic || '未命名'),
      topic: node.topic || '',
      depth,
    });
    if (Array.isArray(node.children) && node.children.length) {
      flattenToc(node.children, depth + 1, id, out);
    }
  }
  return out;
}

function detectDesktop() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  return window.matchMedia('(min-width: 768px)').matches;
}

export default defineComponent({
  name: 'ChmPreviewPane',
  components: { AppIcon, EmptyState },
  props: {
    filePath: { type: String, default: '' },
    fileName: { type: String, default: '' },
    target: { type: String, default: 'container' },
  },
  setup(props) {
    const fsmState = ref(CHM_FSM_STATES.IDLE);
    const bookTitle = ref('');
    const encoding = ref('');
    const tocNodes = ref([]);
    const flatTopics = ref([]);
    const currentTopic = ref('');
    const topicTitle = ref('');
    const topicHtml = ref('');
    const prevTopic = ref(null);
    const nextTopic = ref(null);
    const errorMsg = ref('');

    const isDesktop = ref(detectDesktop());
    const showToc = ref(isDesktop.value ? readUiStorage('lwt.chm.tocOpen', true) !== false : false);
    const tocQuery = ref('');
    const debouncedQuery = ref('');
    const tocLimit = ref(250);
    const fontSize = ref(15);
    const stageTheme = ref('light');
    const scrollRef = ref(null);
    const tocBtnRef = ref(null);
    let mediaQuery = null;
    let queryTimer = null;

    const progressKey = () => 'lwt.chm.progress:' + (props.filePath || '');

    function rewriteChmAssets(html) {
      const path = props.filePath;
      const target = props.target || 'container';
      return String(html || '').replace(/<img\b[^>]*>/gi, (tag) => {
        let out = tag;
        const attr = tag.match(/\bdata-chm-asset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
        if (attr) {
          const rawEntry = (attr[1] || attr[2] || attr[3] || '').replace(/&amp;/g, '&');
          const url = escapeAttr(buildAuthorizedUrl(API.files.chmAsset, { path, target, entry: rawEntry }));
          out = /\bsrc\s*=/i.test(out)
            ? out.replace(/\bsrc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, `src="${url}"`)
            : out.replace(/\s*\/?>$/, (end) => ` src="${url}"${end}`);
        }
        return out
          .replace(/\bstyle\s*=\s*("[^"]*"|'[^']*')/i, '')
          .replace(/\s*\/?>$/, (end) => ` decoding="async" style="${CHM_IMG_STYLE}"${end}`);
      });
    }

    const fsm = createChmPreviewFsm({
      softDelayMs: 150,
      async fetchMeta(path, signal) {
        const res = await http(API.files.chmMeta, {
          method: 'GET',
          params: { path, target: props.target || 'container' },
          signal,
        });
        if (!res.ok || !res.data) throw new Error(res.message || 'CHM 元数据读取失败');
        return res.data;
      },
      async fetchTopic(path, topic, signal) {
        const res = await http(API.files.chmTopic, {
          method: 'GET',
          params: { path, target: props.target || 'container', topic },
          signal,
        });
        if (!res.ok || !res.data) throw new Error(res.message || 'CHM 页面读取失败');
        return res.data;
      },
      onChange(snap) {
        fsmState.value = snap.state;
        bookTitle.value = snap.title;
        encoding.value = snap.encoding;
        tocNodes.value = snap.toc;
        flatTopics.value = snap.flatTopics;
        currentTopic.value = snap.currentTopic;
        topicTitle.value = snap.topicTitle;
        prevTopic.value = snap.prevTopic;
        nextTopic.value = snap.nextTopic;
        errorMsg.value = snap.error;
        if (snap.state === CHM_FSM_STATES.READY) {
          topicHtml.value = rewriteChmAssets(snap.topicHtml);
          writeUiStorage(progressKey(), snap.currentTopic);
        } else if (snap.state === CHM_FSM_STATES.IDLE || snap.state === CHM_FSM_STATES.LOADING_META) {
          topicHtml.value = '';
        }
      },
    });

    const flatTocItems = computed(() => flattenToc(tocNodes.value));
    const filteredTocItems = computed(() => {
      const q = debouncedQuery.value.trim().toLowerCase();
      if (!q) return flatTocItems.value;
      return flatTocItems.value.filter((item) => item.title.toLowerCase().includes(q));
    });
    const visibleTocItems = computed(() => filteredTocItems.value.slice(0, tocLimit.value));
    const hasMoreToc = computed(() => filteredTocItems.value.length > tocLimit.value);
    function loadMoreToc() { tocLimit.value += 250; }

    const isMetaLoading = computed(() => fsmState.value === CHM_FSM_STATES.LOADING_META);
    const isHardTopicLoading = computed(() => fsmState.value === CHM_FSM_STATES.LOADING_TOPIC);
    const isLoadingOverlay = computed(() => fsmState.value === CHM_FSM_STATES.LOADING_TOPIC_SOFT || (isHardTopicLoading.value && Boolean(topicHtml.value)));
    const showSkeleton = computed(() => (isMetaLoading.value || isHardTopicLoading.value) && !topicHtml.value);
    const isError = computed(() => fsmState.value === CHM_FSM_STATES.ERROR_META || fsmState.value === CHM_FSM_STATES.ERROR_TOPIC);
    const isEmpty = computed(() => fsmState.value === CHM_FSM_STATES.EMPTY);
    const canPrev = computed(() => Boolean(prevTopic.value));
    const canNext = computed(() => Boolean(nextTopic.value));
    const stageIsLight = computed(() => stageTheme.value === 'light');
    const pageIndicator = computed(() => {
      const total = flatTopics.value.length;
      if (!total) return '';
      const idx = flatTopics.value.findIndex((t) => t === currentTopic.value);
      return idx >= 0 ? `${idx + 1} / ${total}` : `${total} 页`;
    });
    const contentStyle = computed(() => ({
      fontSize: `${fontSize.value}px`,
      lineHeight: '1.7',
    }));

    async function scrollToHashOrTop(hash = '') {
      await nextTick();
      const container = scrollRef.value;
      if (!container) return;
      if (hash) {
        const escaped = hash.replace(/"/g, '\\"');
        const targetEl = container.querySelector(`[id="${escaped}"], [name="${escaped}"]`);
        if (targetEl && typeof targetEl.scrollIntoView === 'function') {
          targetEl.scrollIntoView({ block: 'start' });
          return;
        }
      }
      container.scrollTop = 0;
    }

    async function selectTopic(topic, hash = '') {
      if (!topic) return;
      if (!isDesktop.value) showToc.value = false;
      const ok = await fsm.selectTopic(topic);
      if (ok) await scrollToHashOrTop(hash);
    }

    function goPrev() { if (prevTopic.value) selectTopic(prevTopic.value); }
    function goNext() { if (nextTopic.value) selectTopic(nextTopic.value); }
    function retry() { fsm.retry(); }
    function toggleToc() {
      showToc.value = !showToc.value;
      if (isDesktop.value) writeUiStorage('lwt.chm.tocOpen', showToc.value);
      if (!showToc.value) nextTick(() => tocBtnRef.value?.focus?.());
    }
    function closeToc() {
      if (!showToc.value) return;
      showToc.value = false;
      nextTick(() => tocBtnRef.value?.focus?.());
    }
    function toggleStage() { stageTheme.value = stageIsLight.value ? 'dark' : 'light'; }
    function decFont() { fontSize.value = Math.max(12, fontSize.value - 1); }
    function incFont() { fontSize.value = Math.min(24, fontSize.value + 1); }

    function onBodyClick(event) {
      const link = event?.target?.closest ? event.target.closest('a[data-chm-topic], a[data-chm-hash]') : null;
      if (!link) return;
      event.preventDefault();
      const topic = link.getAttribute('data-chm-topic') || '';
      const hash = link.getAttribute('data-chm-hash') || '';
      if (topic) selectTopic(topic, hash);
      else if (hash) scrollToHashOrTop(hash);
    }

    function onKeydown(event) {
      if (event.defaultPrevented) return;
      if (!isDesktop.value && showToc.value && event.key === 'Escape') {
        event.preventDefault?.();
        event.stopPropagation?.();
        event.stopImmediatePropagation?.();
        closeToc();
        return;
      }
      const node = event.target;
      const tag = node && node.tagName ? String(node.tagName).toLowerCase() : '';
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || (node && node.isContentEditable)) return;
      if (event.key === 'ArrowLeft' && canPrev.value) { event.preventDefault(); goPrev(); }
      else if (event.key === 'ArrowRight' && canNext.value) { event.preventDefault(); goNext(); }
    }

    function onMediaChange(e) {
      const nextDesktop = Boolean(e.matches);
      if (nextDesktop === isDesktop.value) return;
      isDesktop.value = nextDesktop;
      showToc.value = nextDesktop ? readUiStorage('lwt.chm.tocOpen', true) !== false : false;
    }

    watch(tocQuery, (val) => {
      if (queryTimer) clearTimeout(queryTimer);
      if (!val) { debouncedQuery.value = ''; tocLimit.value = 250; return; }
      queryTimer = setTimeout(() => { debouncedQuery.value = val; tocLimit.value = 250; }, 120);
    });

    watch(() => props.filePath, (nextPath) => {
      tocLimit.value = 250;
      if (!nextPath) { fsm.reset(); return; }
      const saved = String(readUiStorage(progressKey(), '') || '');
      fsm.openFile(nextPath, saved).then((ok) => { if (ok) scrollToHashOrTop(); });
    }, { immediate: true });

    onMounted(() => {
      window.addEventListener('keydown', onKeydown, true);
      if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
        mediaQuery = window.matchMedia('(min-width: 768px)');
        mediaQuery.addEventListener?.('change', onMediaChange);
      }
    });
    onBeforeUnmount(() => {
      window.removeEventListener('keydown', onKeydown, true);
      mediaQuery?.removeEventListener?.('change', onMediaChange);
      if (queryTimer) clearTimeout(queryTimer);
      fsm.dispose();
    });

    return {
      bookTitle, encoding, filteredTocItems, visibleTocItems, hasMoreToc, currentTopic, topicTitle, topicHtml, errorMsg,
      isDesktop, showToc, tocQuery, fontSize, scrollRef, tocBtnRef,
      isLoadingOverlay, showSkeleton, isError, isEmpty,
      canPrev, canNext, stageIsLight, pageIndicator, contentStyle,
      selectTopic, goPrev, goNext, retry, toggleToc, closeToc, toggleStage, decFont, incFont, onBodyClick, loadMoreToc,
    };
  },
  template: `
    <div class="relative h-full min-h-0 flex flex-col overflow-hidden bg-surface-0" data-testid="chm-preview-pane">
      <div class="preview-toolbar flex-none px-3 py-2 border-b border-line-subtle bg-surface-1 text-xs" data-testid="chm-toolbar">
        <button ref="tocBtnRef" type="button" class="btn btn-xs hit-target preview-icon-btn" :aria-label="showToc ? '收起目录' : '展开目录'" :title="showToc ? '收起目录' : '展开目录'" :aria-expanded="showToc ? 'true' : 'false'" @click="toggleToc()"><AppIcon name="book" :size="16" /></button>
        <div class="min-w-0 flex-1">
          <div class="font-display text-sm text-action-soft truncate">{{ bookTitle || fileName || 'CHM 文档' }}</div>
          <div class="text-fg-muted truncate">{{ topicTitle || currentTopic || '目录浏览' }}</div>
        </div>
        <button type="button" class="hidden md:inline-flex btn btn-xs hit-target preview-icon-btn" :disabled="!canPrev" aria-label="上一页" title="上一页" @click="goPrev()"><AppIcon name="chevron-left" :size="16" /></button>
        <button type="button" class="hidden md:inline-flex btn btn-xs hit-target preview-icon-btn" :disabled="!canNext" aria-label="下一页" title="下一页" @click="goNext()"><AppIcon name="chevron-right" :size="16" /></button>
        <button type="button" class="btn btn-xs hit-target" data-testid="chm-stage-toggle" @click="toggleStage()">{{ stageIsLight ? '亮色' : '暗色' }}</button>
        <button type="button" class="btn btn-xs hit-target preview-icon-btn" aria-label="减小字号" title="减小字号" @click="decFont()">A-</button>
        <span class="hidden sm:inline text-fg-muted tabular-nums shrink-0">{{ fontSize }}px</span>
        <button type="button" class="btn btn-xs hit-target preview-icon-btn" aria-label="增大字号" title="增大字号" @click="incFont()">A+</button>
      </div>

      <div class="relative flex-1 min-h-0 flex overflow-hidden">
        <div v-if="isLoadingOverlay" class="absolute top-0 left-0 right-0 h-0.5 bg-action/20 animate-pulse pointer-events-none z-10" data-testid="chm-soft-progress"></div>

        <aside v-if="isDesktop && showToc" class="w-64 lg:w-72 flex-none border-r border-line-subtle bg-surface-1 flex flex-col min-h-0" data-testid="chm-toc">
          <div class="p-2 border-b border-line-subtle flex-none">
            <input v-model="tocQuery" type="search" class="input input-xs w-full" placeholder="筛选目录..." aria-label="筛选目录" />
          </div>
          <div class="flex-1 min-h-0 overflow-y-auto overscroll-contain p-1.5">
            <EmptyState v-if="!filteredTocItems.length" title="无匹配目录" description="尝试清空筛选关键词" />
            <div v-else class="space-y-0.5">
              <button
                v-for="item in visibleTocItems"
                :key="item.id"
                type="button"
                class="w-full text-left px-2 py-1.5 rounded text-xs truncate transition-colors"
                :class="item.topic && item.topic === currentTopic ? 'bg-action/15 text-action-soft font-medium' : 'text-fg-secondary hover:bg-surface-2'"
                :style="{ paddingLeft: (8 + Math.min(item.depth, 5) * 12) + 'px' }"
                :disabled="!item.topic"
                :title="item.title"
                @click="selectTopic(item.topic)"
              >{{ item.title }}</button>
              <button v-if="hasMoreToc" type="button" class="btn btn-xs w-full mt-1" @click="loadMoreToc()">加载更多目录 ({{ visibleTocItems.length }} / {{ filteredTocItems.length }})</button>
            </div>
          </div>
        </aside>

        <div v-if="!isDesktop && showToc" class="absolute inset-0 z-overlay flex justify-start" role="dialog" aria-modal="true" aria-label="CHM 目录" data-testid="chm-toc-drawer">
          <div class="absolute inset-0 bg-scrim" @click="closeToc()"></div>
          <aside class="relative w-72 max-w-[85vw] h-full min-h-0 flex flex-col bg-surface-1 border-r border-line-subtle shadow-lg">
            <div class="flex items-center justify-between gap-2 px-3 py-2 border-b border-line-subtle flex-none">
              <span class="text-xs font-medium text-fg-primary truncate">目录 ({{ filteredTocItems.length }})</span>
              <button type="button" class="btn btn-xs hit-target preview-icon-btn" aria-label="关闭目录" @click="closeToc()"><AppIcon name="x" :size="14" /></button>
            </div>
            <div class="p-2 border-b border-line-subtle flex-none">
              <input v-model="tocQuery" type="search" class="input input-xs w-full" placeholder="筛选目录..." aria-label="筛选目录" />
            </div>
            <div class="flex-1 min-h-0 overflow-y-auto overscroll-contain p-1.5">
              <EmptyState v-if="!filteredTocItems.length" title="无匹配目录" description="尝试清空筛选关键词" />
              <div v-else class="space-y-0.5">
                <button
                  v-for="item in visibleTocItems"
                  :key="item.id"
                  type="button"
                  class="w-full text-left px-2 py-2 rounded text-xs truncate transition-colors"
                  :class="item.topic && item.topic === currentTopic ? 'bg-action/15 text-action-soft font-medium' : 'text-fg-secondary hover:bg-surface-2'"
                  :style="{ paddingLeft: (8 + Math.min(item.depth, 4) * 12) + 'px' }"
                  :disabled="!item.topic"
                  :title="item.title"
                  @click="selectTopic(item.topic)"
                >{{ item.title }}</button>
                <button v-if="hasMoreToc" type="button" class="btn btn-xs w-full mt-1" @click="loadMoreToc()">加载更多目录 ({{ visibleTocItems.length }} / {{ filteredTocItems.length }})</button>
              </div>
            </div>
          </aside>
        </div>

        <div ref="scrollRef" class="flex-1 min-h-0 min-w-0 overflow-y-auto overscroll-contain px-3 py-3 sm:px-6 sm:py-5 bg-surface-0" :data-theme="stageIsLight ? 'light' : 'dark'" data-testid="chm-stage" @click="onBodyClick($event)">
          <div v-if="showSkeleton" class="max-w-3xl mx-auto space-y-3 py-6" data-testid="chm-skeleton">
            <div class="h-6 w-2/5 rounded bg-surface-2 animate-pulse"></div>
            <div class="h-4 w-full rounded bg-surface-2 animate-pulse"></div>
            <div class="h-4 w-5/6 rounded bg-surface-2 animate-pulse"></div>
            <div class="h-4 w-4/6 rounded bg-surface-2 animate-pulse"></div>
          </div>
          <EmptyState v-else-if="isError" title="CHM 加载失败" :description="errorMsg || '请重试'">
            <template #action>
              <button type="button" class="btn btn-xs btn-primary" @click="retry()">重试</button>
            </template>
          </EmptyState>
          <EmptyState v-else-if="isEmpty" title="CHM 文档为空" description="未在归档中发现可预览的 HTML 主题页面" />
          <article v-else class="lwt-chm-prose max-w-4xl mx-auto break-words text-fg-primary overflow-x-auto" :style="contentStyle" v-html="topicHtml"></article>
        </div>
      </div>

      <div class="md:hidden flex-none flex items-center justify-between gap-2 px-3 py-1.5 border-t border-line-subtle bg-surface-1 text-xs" data-testid="chm-mobile-nav">
        <button type="button" class="btn btn-xs hit-target" :disabled="!canPrev" @click="goPrev()">上一页</button>
        <button type="button" class="btn btn-xs hit-target text-fg-muted" @click="toggleToc()">目录 {{ pageIndicator }}</button>
        <button type="button" class="btn btn-xs hit-target" :disabled="!canNext" @click="goNext()">下一页</button>
      </div>
    </div>
  `,
});
