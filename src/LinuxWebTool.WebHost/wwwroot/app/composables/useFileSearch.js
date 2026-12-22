import { ref, watch, onBeforeUnmount } from 'vue';
import { http } from '../api/client.js';
import { API } from '../config.js';
import { openConfirm } from '../store/modal.js';
import { toast } from '../store/toast.js';
import { buildFileSearchParams, createFileSearchController, FILE_SEARCH_DEFAULTS, normalizeSearchQuery, parentPathOf, searchStatusText } from '../utils/fileSearch.js';

export function useFileSearch({activeTarget, currentPath, focusedItem, goPath, applyFocus, enrichEntries}) {
    const globalSearchOpen = ref(false);
    const searchQuery = ref('');
    const searchMode = ref('name');
    const searchMatch = ref('contains');
    const searchCaseSensitive = ref(false);
    const searchIncludeHidden = ref(false);
    const searchResults = ref([]);
    const searchLoading = ref(false);
    const searchError = ref('');
    const searchStatus = ref('');
    const searchIndex = ref(null);
    const searchTookMs = ref(0);
    const searchTruncated = ref(false);
    const searchNextCursor = ref(null);
    const searchSource = ref('index');
    let searchRequestSeq = 0;
    let statusSeq = 0;
    let statusTimer;
    function stopStatus() {
      statusSeq++;
      clearTimeout(statusTimer);
    }
    watch(searchQuery, () => {
      if (globalSearchOpen.value) scheduleGlobalSearch();
    });
    watch([searchMode, searchMatch, searchCaseSensitive, searchIncludeHidden], () => {
      if (globalSearchOpen.value) scheduleGlobalSearch();
    });
    // 跨目录搜索编排：请求防抖 + AbortController 取消旧请求 + 丢弃迟到响应
    const globalSearchController = createFileSearchController({
      debounceMs: FILE_SEARCH_DEFAULTS.debounceMs,
      request: ({ target, path, query, mode, match, limit, cursor, includeHidden, caseSensitive, refresh, liveFallback, timeoutMs, signal }) => http(API.files.search, {
        method: 'GET',
        params: buildFileSearchParams({ target, path, query, mode, match, limit, cursor, includeHidden, caseSensitive, refresh, liveFallback, timeoutMs }),
        signal,
        suppressErrorToast: true,
      }),
      onLoading: (value) => { searchLoading.value = value; },
      onResult: (result, meta) => {
        if (meta?.cleared || !result) {
          searchResults.value = [];
          searchStatus.value = '';
          searchIndex.value = null;
          searchTruncated.value = false;
          searchNextCursor.value = null;
          searchTookMs.value = 0;
          searchError.value = '';
          return;
        }
        searchResults.value = enrichEntries(result.entries);
        searchIndex.value = result.index;
        searchTruncated.value = result.truncated;
        searchNextCursor.value = result.nextCursor;
        searchTookMs.value = result.tookMs;
        searchSource.value = result.source;
        searchStatus.value = searchStatusText(result);
        searchError.value = '';
      },
      onError: (error) => {
        searchError.value = error?.message || '跨目录搜索失败';
        searchResults.value = [];
        searchStatus.value = '';
      },
    });

    function currentSearchOptions(overrides = {}) {
      return {
        target: activeTarget.value,
        path: currentPath.value || '/',
        query: normalizeSearchQuery(searchQuery.value),
        mode: searchMode.value,
        match: searchMatch.value,
        limit: FILE_SEARCH_DEFAULTS.limit,
        includeHidden: searchIncludeHidden.value,
        caseSensitive: searchCaseSensitive.value,
        liveFallback: true,
        timeoutMs: 2000,
        ...overrides,
      };
    }

    function scheduleGlobalSearch() {
      searchRequestSeq++;
      searchNextCursor.value = null;
      globalSearchController.schedule(currentSearchOptions());
    }

    function onSearchCompositionStart() {
      globalSearchController.setComposing(true);
    }

    function onSearchCompositionEnd(event) {
      globalSearchController.setComposing(false);
      searchQuery.value = event?.target?.value ?? searchQuery.value;
      scheduleGlobalSearch();
    }

    async function refreshSearchIndexStatus() {
      if (!globalSearchOpen.value) return;
      stopStatus();
      const id = statusSeq;
      const wasBuilding = searchIndex.value?.state === 'building';
      const result = await http(API.files.indexStatus, {
        method: 'GET',
        params: { target: activeTarget.value, path: currentPath.value || '/' },
        suppressErrorToast: true,
      });
      if (!globalSearchOpen.value || id !== statusSeq) return;
      if (!result.ok) { searchError.value = result.message || '读取索引状态失败'; return; }
      if (result.data?.index) {
        searchIndex.value = result.data.index;
        if (searchIndex.value.state === 'building') {
          statusTimer = setTimeout(refreshSearchIndexStatus, 1200);
        } else if (wasBuilding && searchQuery.value.trim()) scheduleGlobalSearch();
        if (!searchQuery.value.trim()) {
          const normalized = { index: result.data.index, source: 'index', entries: [], query: '' };
          searchStatus.value = searchStatusText({ ...normalized, partial: false, timedOut: false, truncated: false, source: 'index' });
        }
      }
    }

    async function toggleGlobalSearch() {
      if (globalSearchOpen.value) { closeGlobalSearch(); return; }
      globalSearchOpen.value = true;
      if (globalSearchOpen.value) {
        await refreshSearchIndexStatus();
        if (normalizeSearchQuery(searchQuery.value)) scheduleGlobalSearch();
      }
    }

    function closeGlobalSearch() {
      stopStatus();
      searchRequestSeq++;
      globalSearchController.cancel();
      globalSearchOpen.value = false;
    }

    async function buildSearchIndex() {
      const root = currentPath.value || '/';
      const target = activeTarget.value;
      const run = async () => {
        if (!globalSearchOpen.value || root !== currentPath.value || target !== activeTarget.value) return;
        const result = await http(API.files.indexEnsure, {
          method: 'POST',
          body: {
            path: root,
            target: activeTarget.value,
            force: true,
            includeHidden: searchIncludeHidden.value,
            allowRoot: root === '/',
          },
          suppressErrorToast: true,
        });
        if (result.ok && result.data) {
          searchIndex.value = { state: 'building' };
          refreshSearchIndexStatus();
          searchStatus.value = result.data.message || (result.data.accepted ? '已开始后台建立索引' : '索引任务已处理');
          toast.info(result.data.message || (result.data.accepted ? '已开始后台建立索引' : '索引任务已处理'));
        } else {
          toast.error(result.message || '建立索引失败');
        }
      };
      if (root === '/') {
        openConfirm({
          title: '显式授权根目录索引',
          message: '你正在为根目录 / 建立后台文件名索引，可能遍历大量文件并占用磁盘与 IO。确定继续？',
          confirmText: '授权并建立索引',
          onConfirm: run,
        });
        return;
      }
      await run();
    }

    async function clearSearchIndex() {
      const result = await http(API.files.indexClear, {
        method: 'DELETE',
        params: { target: activeTarget.value, path: currentPath.value || '/' },
        suppressErrorToast: true,
      });
      if (result.ok) {
        stopStatus();
        searchRequestSeq++;
        globalSearchController.cancel();
        searchResults.value = [];
        searchNextCursor.value = null;
        searchTruncated.value = false;
        searchStatus.value = '索引已清除';
        searchIndex.value = null;
        toast.info('已清除该目录索引');
      } else {
        toast.error(result.message || '清除索引失败');
      }
    }

    async function loadMoreSearchResults() {
      const cursor = searchNextCursor.value;
      if (!cursor || searchLoading.value) return;
      const seq = ++searchRequestSeq;
      searchLoading.value = true;
      try {
        const result = await http(API.files.search, {
          method: 'GET',
          params: buildFileSearchParams(currentSearchOptions({ cursor })),
          suppressErrorToast: true,
        });
        if (seq !== searchRequestSeq || !result.ok || !result.data) return;
        const entries = Array.isArray(result.data.entries) ? result.data.entries : [];
        searchResults.value = searchResults.value.concat(enrichEntries(entries));
        searchNextCursor.value = result.data.nextCursor || null;
        searchTruncated.value = Boolean(result.data.truncated);
        searchStatus.value = searchStatusText(result.data);
      } finally {
        if (seq === searchRequestSeq) searchLoading.value = false;
      }
    }

    async function openSearchResult(entry) {
      if (!entry?.path) return;
      const target = entry.isDirectory ? entry.path : parentPathOf(entry.path);
      const focusName = entry.isDirectory ? '' : entry.name;
      closeGlobalSearch();
      if (focusName) focusedItem.value = focusName;
      await goPath(target);
      if (focusName && currentPath.value === target) applyFocus(focusName);
    }

    watch([activeTarget, currentPath], () => {
      closeGlobalSearch();
      searchResults.value = [];
      searchNextCursor.value = null;
      searchStatus.value = '';
      searchError.value = '';
    });
    onBeforeUnmount(() => { stopStatus(); globalSearchController.dispose(); });
    return {
      globalSearchOpen, searchQuery, searchMode, searchMatch, searchCaseSensitive, searchIncludeHidden, searchResults,
      searchLoading, searchError, searchStatus, searchIndex, searchTookMs, searchTruncated, searchNextCursor, searchSource,
      toggleGlobalSearch, closeGlobalSearch, scheduleGlobalSearch, onSearchCompositionStart, onSearchCompositionEnd,
      refreshSearchIndexStatus, buildSearchIndex, clearSearchIndex, loadMoreSearchResults, openSearchResult,
    };
}
export const searchPanel = `
      <div v-if="globalSearchOpen" id="files-search-panel" class="panel p-2.5 flex flex-col gap-2" data-testid="files-search-panel">
        <div class="flex flex-wrap items-center gap-1.5 min-w-0">
          <span class="text-xs font-medium text-fg-secondary shrink-0">跨目录搜索</span>
          <span class="font-mono text-xs text-fg-muted truncate min-w-0" :title="currentPath">{{ activeTarget }}:{{ currentPath }}</span>
          <button type="button" class="btn btn-ghost btn-xs ml-auto shrink-0" aria-label="关闭跨目录搜索" @click="closeGlobalSearch()">
            <AppIcon name="x" :size="13" />
          </button>
        </div>
        <div class="flex flex-wrap items-center gap-1.5">
          <input
            v-model="searchQuery"
            type="text"
            class="input flex-1 min-w-[10rem]"
            placeholder="搜索文件名或路径（支持子串）…"
            aria-label="跨目录搜索"
            data-testid="files-search-input"
            @compositionstart="onSearchCompositionStart()"
            @compositionend="onSearchCompositionEnd($event)"
          />
          <select v-model="searchMode" class="input w-auto" aria-label="搜索模式" data-testid="files-search-mode">
            <option value="name">文件名</option>
            <option value="path">路径</option>
          </select>
          <select v-model="searchMatch" class="input w-auto" aria-label="匹配方式">
            <option value="contains">包含</option><option value="prefix">前缀</option><option value="exact">精确</option>
          </select>
          <button type="button" class="btn btn-xs shrink-0" :class="searchCaseSensitive ? '!border-action/50 text-action-soft' : ''" :aria-pressed="searchCaseSensitive ? 'true' : 'false'" @click="searchCaseSensitive = !searchCaseSensitive">区分大小写</button>
          <button type="button" class="btn btn-xs shrink-0" :class="searchIncludeHidden ? '!border-action/50 text-action-soft' : ''" :aria-pressed="searchIncludeHidden ? 'true' : 'false'" @click="searchIncludeHidden = !searchIncludeHidden">含隐藏</button>
        </div>
        <div class="flex flex-wrap items-center gap-1.5 text-xs text-fg-muted">
          <button type="button" class="btn btn-xs shrink-0" :disabled="loading || searchLoading" @click="buildSearchIndex()">建立索引</button>
          <button type="button" class="btn btn-xs shrink-0" @click="refreshSearchIndexStatus()">索引状态</button>
          <button type="button" class="btn btn-xs shrink-0" @click="clearSearchIndex()">清除索引</button>
          <span v-if="searchIndex" class="shrink-0">状态：{{ searchIndex.state }}<span v-if="searchIndex.indexedEntries"> · {{ searchIndex.indexedEntries }} 条</span></span>
          <span v-if="searchTookMs" class="shrink-0 tabular-nums">{{ searchTookMs }} ms</span>
          <span v-if="searchSource === 'live'" class="badge border-warning/50 text-warning !text-[0.65rem] shrink-0">实时受限</span>
        </div>
        <div v-if="searchLoading || searchStatus || searchError" class="text-xs min-w-0 truncate" :class="searchError ? 'text-danger' : 'text-fg-muted'" data-testid="files-search-status">
          {{ searchError || (searchLoading ? '搜索中…' : searchStatus) }}
        </div>
        <div v-if="searchResults.length" class="flex flex-col divide-y divide-line-subtle/40 max-h-[50dvh] overflow-y-auto" data-testid="files-search-results">
          <button
            v-for="entry in searchResults"
            :key="'sr-' + entry.path"
            type="button"
            class="flex items-center gap-2 px-1.5 py-1.5 text-left hover:bg-action/5 min-w-0"
            :title="entry.path"
            data-testid="files-search-result-item"
            @click="openSearchResult(entry)"
          >
            <AppIcon :name="entry._icon" :size="14" class="shrink-0" :class="entry.isDirectory ? 'text-warning' : 'text-fg-muted'" />
            <span class="min-w-0 flex-1">
              <span class="block font-mono text-xs truncate" :class="entry.isDirectory ? 'text-action-soft' : 'text-fg-secondary'">{{ entry.name }}</span>
              <span class="block font-mono text-[0.65rem] text-fg-muted truncate">{{ entry.path }}</span>
            </span>
            <span class="text-xs text-fg-muted shrink-0">{{ entry.isDirectory ? '目录' : entry._sizeText }}</span>
          </button>
        </div>
        <div v-if="searchTruncated && searchNextCursor" class="flex items-center justify-end gap-1.5">
          <button type="button" class="btn btn-xs" :disabled="searchLoading" data-testid="files-search-more" @click="loadMoreSearchResults()">加载更多</button>
        </div>
      </div>
`;
