import { computed, defineComponent, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { http, httpUpload, httpDownload, readUiStorage, writeUiStorage } from '../api/client.js';
import { API } from '../config.js';
import { openConfirm } from '../store/modal.js';
import { toast } from '../store/toast.js';
import { buildFileBreadcrumbs, shouldShowBreadcrumbSeparator } from '../utils/filePaths.js';
import { formatTime as fmtLocalTime } from '../utils/format.js';
import { createFileListWindow, createSearchDebouncer, FILE_LIST_WINDOW_DEFAULTS } from '../utils/fileListWindow.js';
import { buildFileSearchParams, createFileSearchController, FILE_SEARCH_DEFAULTS, normalizeSearchQuery, parentPathOf, searchStatusText } from '../utils/fileSearch.js';
import FilePreviewModal from '../components/FilePreviewModal.js';
import FileFavoritesBar from '../components/FileFavoritesBar.js';
import MobileBreadcrumbSheet from '../components/files/MobileBreadcrumbSheet.js';
import FileOpsModals from '../components/files/FileOpsModals.js';
import FilePropertiesModal from '../components/files/FilePropertiesModal.js';
import FileClipboardBar from '../components/files/FileClipboardBar.js';
import FileRowMenu from '../components/files/FileRowMenu.js';
import CopyPathButton from '../components/files/CopyPathButton.js';
import { useFileOps, isArchiveName, joinRemotePath } from '../composables/useFileOps.js';
import { useFilesDragDrop } from '../composables/useFilesDragDrop.js';
import { filesClipboard, setFilesClipboard, clearFilesClipboard, canPasteToTarget, clipboardModeLabel } from '../store/filesClipboard.js';
import AppIcon from '../components/AppIcon.js';
import {
  addFavorite, createFavoritesPersister, defaultAliasForPath, isFavoritePath, normalizeFavoritePath,
  loadFavorites, moveFavorite, pinFavorite, removeFavorite, renameFavorite,
  renameFavoriteGroup, reorderFavorite, setFavoriteGroup, dissolveFavoriteGroup,
  saveFavorites, syncFavoritesFromServer, toggleFavorite,
} from '../store/fileFavorites.js';
import Fab from '../components/Fab.js';
import PageHeader from '../components/PageHeader.js';
import { openSheet } from '../store/sheet.js';

const TABS_STORAGE_KEY = 'lwt_files_tabs_v1';
const LARGE_DOWNLOAD_BYTES = 50 * 1024 * 1024;
const FILTER_DEBOUNCE_MS = FILE_LIST_WINDOW_DEFAULTS.searchDebounceMs;
const ROW_HEIGHT = FILE_LIST_WINDOW_DEFAULTS.rowHeight;
const MOBILE_ROW_HEIGHT = 60;
const OVERSCAN = FILE_LIST_WINDOW_DEFAULTS.overscan;
const VIRTUAL_THRESHOLD = FILE_LIST_WINDOW_DEFAULTS.virtualThreshold;
const INITIAL_RENDER_COUNT = FILE_LIST_WINDOW_DEFAULTS.initialCount;
const BATCH_RENDER_COUNT = FILE_LIST_WINDOW_DEFAULTS.batchSize;
const fileCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

// 会话级内存记忆状态（保持 SPA 路由切换时记忆，且遵守 FE-STORAGE 架构门禁）
const targetMemory = {
  container: '/',
  host: '/',
};
let lastActiveTarget = 'container';
let tabSeed = 1;

function nextTabId() {
  return `ftab-${Date.now().toString(36)}-${tabSeed++}`;
}

function labelForPath(path) {
  if (!path || path === '/') return '/';
  const parts = String(path).split('/').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '/';
}

export default defineComponent({
  name: 'FilesView',
  components: { FilePreviewModal, FileFavoritesBar, MobileBreadcrumbSheet, FileOpsModals, FilePropertiesModal, FileClipboardBar, FileRowMenu, CopyPathButton, AppIcon, Fab, PageHeader },
  setup() {
    const route = useRoute();
    const router = useRouter();

    const currentPath = ref('/');
    const attemptedPath = ref('/');
    const entries = shallowRef([]);
    const breadcrumbs = ref([]);
    const isRoot = ref(true);
    const loading = ref(false);
    const loadError = ref('');
    const directoryReady = ref(false);
    const virtualRoot = ref(false);
    const isReadOnly = ref(false);

    // 目标环境源调度状态机
    const isPrivilegedContainer = ref(false);
    const activeTarget = ref(lastActiveTarget || 'container');
    const focusedItem = ref(typeof route.query.focus === 'string' ? route.query.focus : '');

    // 多路径多标签 + 可选持久化
    const tabs = ref([{ id: nextTabId(), target: activeTarget.value, path: '/', label: '/' }]);
    const activeTabId = ref(tabs.value[0].id);
    const persistTabs = ref(false);

    // 路径直达输入
    const editingPath = ref(false);
    const showMobileBreadcrumbs = ref(false);
    const pathInput = ref('/');
    const pathInputRef = ref(null);

    // 筛选、隐藏文件与排序
    const filterText = ref('');
    const debouncedFilter = ref('');
    const filterDebouncer = createSearchDebouncer((value) => {
      debouncedFilter.value = value;
    }, FILTER_DEBOUNCE_MS);
    const showHidden = ref(true);
    const sortKey = ref('name'); // 'name' | 'size' | 'modified'
    const sortAsc = ref(true);

    // 跨目录快速搜索（保留当前目录过滤，独立结果面板与索引状态）
    const globalSearchOpen = ref(false);
    const searchQuery = ref('');
    const searchMode = ref('name');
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

    // 虚拟滚动视口状态 + 大目录渐进渲染窗口控制器
    const listViewportRef = ref(null);
    const scrollTop = ref(0);
    const viewportHeight = ref(560);
    const rowHeight = ROW_HEIGHT;
    const isMobileViewport = ref(false);
    const listWindow = createFileListWindow({
      initialCount: INITIAL_RENDER_COUNT,
      batchSize: BATCH_RENDER_COUNT,
      overscan: OVERSCAN,
      rowHeight: ROW_HEIGHT,
      virtualThreshold: VIRTUAL_THRESHOLD,
    });
    const windowState = shallowRef(listWindow.snapshot());
    let scrollRaf = null;
    let pendingScrollTop = 0;

    // 移动端紧凑工具条折叠态与操作展开行
    const showMobileTools = ref(false);
    const showMobileMoreTools = ref(false);
    const expandedEntryPath = ref('');

    // 上传状态
    const uploadingCount = ref(0);

    // 统一文件预览弹窗
    const showPreview = ref(false);
    const previewEntry = ref(null);

    // 下载状态
    const downloadingPath = ref('');
    const isDownloadingCurrent = computed(() => downloadingPath.value === currentPath.value);

    // 新建文件夹 / 新建文件 / 重命名
    const showMkdir = ref(false);
    const mkdirName = ref('');
    const showNewFile = ref(false);
    const newFileName = ref('');
    const showRename = ref(false);
    const renameName = ref('');
    const renamePath = ref('');

    // 上传
    const uploadInput = ref(null);
    const uploadPath = ref('');

    const dirName = computed(() => breadcrumbs.value.at(-1)?.name || '/');
    const containerDisplayName = computed(() => {
      if (!activeTarget.value?.startsWith('docker:')) return '';
      return (route.query.name || activeTarget.value.slice(7, 19));
    });

    // 排序只依赖 entries/排序键，筛选与隐藏切换不触发重新排序
    const sortedEntries = computed(() => {
      const list = entries.value;
      if (list.length <= 1) return list;
      const dir = sortAsc.value ? 1 : -1;
      const key = sortKey.value;
      const sorted = list.slice();
      if (key === 'size') {
        sorted.sort((a, b) => {
          if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
          return ((a.size || 0) - (b.size || 0)) * dir;
        });
      } else if (key === 'modified') {
        sorted.sort((a, b) => {
          if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
          return fileCollator.compare(a._sortModified || '', b._sortModified || '') * dir;
        });
      } else {
        sorted.sort((a, b) => {
          if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
          return fileCollator.compare(a._sortName || '', b._sortName || '') * dir;
        });
      }
      return sorted;
    });

    const filteredEntries = computed(() => {
      const list = sortedEntries.value;
      const q = debouncedFilter.value.trim().toLowerCase();
      if (!q && showHidden.value) return list;
      return list.filter((entry) => {
        if (!showHidden.value && entry.name && entry.name.startsWith('.')) return false;
        if (q && !(entry._nameLower || '').includes(q)) return false;
        return true;
      });
    });

    const isVirtualized = computed(() => windowState.value.isVirtualized);
    const visibleEntries = computed(() => {
      const list = filteredEntries.value;
      const { start, end } = windowState.value;
      if (end <= start) return [];
      return list.slice(start, end);
    });
    const topPad = computed(() => windowState.value.topPad);
    const bottomPad = computed(() => windowState.value.bottomPad);
    const totalEntryCount = computed(() => filteredEntries.value.length);
    const renderedEntryCount = computed(() => visibleEntries.value.length);
    const loadedEntryCount = computed(() => windowState.value.renderedLimit);
    const remainingEntryCount = computed(() => windowState.value.remaining);
    const hasMoreEntries = computed(() => windowState.value.hasMore);

    function effectiveRowHeight() {
      return isMobileViewport.value ? MOBILE_ROW_HEIGHT : ROW_HEIGHT;
    }

    function syncWindowForCurrentScroll(nextTop = scrollTop.value) {
      const next = Math.max(0, Number(nextTop) || 0);
      scrollTop.value = next;
      windowState.value = listWindow.onScroll({
        scrollTop: next,
        viewportHeight: viewportHeight.value,
        rowHeight: effectiveRowHeight(),
        virtualize: !isMobileViewport.value,
      });
    }

    function resetListScroll() {
      if (scrollRaf !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(scrollRaf);
      }
      scrollRaf = null;
      pendingScrollTop = 0;
      scrollTop.value = 0;
      windowState.value = listWindow.reset(filteredEntries.value.length);
      if (listViewportRef.value) listViewportRef.value.scrollTop = 0;
      nextTick(() => {
        if (listViewportRef.value) listViewportRef.value.scrollTop = 0;
      });
    }

    function onListScroll(event) {
      const el = event?.target;
      if (!el) return;
      pendingScrollTop = Math.max(0, el.scrollTop || 0);
      if (typeof requestAnimationFrame === 'function') {
        if (scrollRaf !== null) return;
        scrollRaf = requestAnimationFrame(() => {
          scrollRaf = null;
          syncWindowForCurrentScroll(pendingScrollTop);
        });
        return;
      }
      syncWindowForCurrentScroll(pendingScrollTop);
    }

    function updateViewportHeight() {
      const el = listViewportRef.value;
      if (el && el.clientHeight > 0 && el.clientHeight !== viewportHeight.value) {
        viewportHeight.value = el.clientHeight;
        if (filteredEntries.value.length) syncWindowForCurrentScroll(scrollTop.value);
      }
    }

    function updateMobileViewport() {
      if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
        const next = window.matchMedia('(max-width: 767px)').matches;
        if (next !== isMobileViewport.value) {
          isMobileViewport.value = next;
          const snap = listWindow.onScroll({
            scrollTop: scrollTop.value,
            viewportHeight: viewportHeight.value,
            rowHeight: effectiveRowHeight(),
            virtualize: !next,
          });
          if (filteredEntries.value.length) windowState.value = snap;
        }
      }
    }

    function loadMoreEntries() {
      windowState.value = listWindow.appendBatch();
    }

    function showAllEntries() {
      windowState.value = listWindow.showAll();
    }

    function scrollListToTop() {
      if (scrollRaf !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(scrollRaf);
      }
      scrollRaf = null;
      pendingScrollTop = 0;
      scrollTop.value = 0;
      windowState.value = listWindow.jumpTop();
      if (listViewportRef.value) listViewportRef.value.scrollTop = 0;
    }

    function onFilterCompositionStart() {
      filterDebouncer.compositionStart();
    }

    function onFilterCompositionEnd(event) {
      filterDebouncer.compositionEnd(event?.target?.value);
    }

    function onViewportResize() {
      updateMobileViewport();
      updateViewportHeight();
    }

    function toggleMobileTools() {
      showMobileTools.value = !showMobileTools.value;
      if (!showMobileTools.value) {
        showMobileMoreTools.value = false;
        expandedEntryPath.value = '';
      }
    }

    function toggleMobileMoreTools() {
      showMobileMoreTools.value = !showMobileMoreTools.value;
    }

    function toggleEntryActions(entry) {
      expandedEntryPath.value = expandedEntryPath.value === entry.path ? '' : entry.path;
    }

    function setSortKey(key) {
      if (sortKey.value !== key) {
        sortKey.value = key;
        sortAsc.value = true;
      }
    }

    function onSortSelectChange(event) {
      setSortKey(event?.target?.value || 'name');
    }

    watch(filterText, (val) => {
      filterDebouncer.schedule(val);
    });

    watch(searchQuery, () => {
      if (globalSearchOpen.value) scheduleGlobalSearch();
    });
    watch([searchMode, searchCaseSensitive, searchIncludeHidden], () => {
      if (globalSearchOpen.value) scheduleGlobalSearch();
    });

    watch([debouncedFilter, showHidden, sortKey, sortAsc], () => {
      expandedEntryPath.value = '';
      resetListScroll();
    });
    function saveTabsIfNeeded() {
      if (!persistTabs.value) return;
      writeUiStorage(TABS_STORAGE_KEY, {
        persist: true,
        activeTabId: activeTabId.value,
        tabs: tabs.value.map((t) => ({ id: t.id, target: t.target, path: t.path, label: t.label })),
      });
    }

    function syncActiveTabMeta() {
      const tab = tabs.value.find((t) => t.id === activeTabId.value);
      if (tab) {
        tab.target = activeTarget.value;
        tab.path = currentPath.value;
        tab.label = labelForPath(currentPath.value);
      }
      saveTabsIfNeeded();
    }

    function togglePersistTabs() {
      persistTabs.value = !persistTabs.value;
      if (persistTabs.value) {
        saveTabsIfNeeded();
        toast.info('已开启多标签持久化');
      } else {
        writeUiStorage(TABS_STORAGE_KEY, { persist: false });
        toast.info('已关闭多标签持久化（仅当前会话保留）');
      }
    }

    function restoreSavedTabs() {
      const saved = readUiStorage(TABS_STORAGE_KEY, null);
      if (!saved || saved.persist !== true || !Array.isArray(saved.tabs) || saved.tabs.length === 0) return false;
      persistTabs.value = true;
      const valid = saved.tabs
        .filter((t) => t && typeof t.path === 'string')
        .slice(0, 12)
        .map((t) => ({
          id: t.id || nextTabId(),
          target: (t.target === 'host' && isPrivilegedContainer.value) || String(t.target || '').startsWith('docker:')
            ? t.target
            : 'container',
          path: t.path || '/',
          label: labelForPath(t.path || '/'),
        }));
      if (!valid.length) return false;
      tabs.value = valid;
      const active = valid.find((t) => t.id === saved.activeTabId) || valid[0];
      activeTabId.value = active.id;
      return true;
    }

    async function selectTab(tabId) {
      const targetTab = tabs.value.find((t) => t.id === tabId);
      if (!targetTab) return;
      activeTabId.value = targetTab.id;
      activeTarget.value = targetTab.target;
      lastActiveTarget = targetTab.target;
      saveTabsIfNeeded();
      await goPath(targetTab.path);
    }

    async function openInNewTab(path = currentPath.value, target = activeTarget.value, forceNew = false) {
      const normalized = path || '/';
      if (!forceNew) {
        const existing = tabs.value.find((t) => t.target === target && t.path === normalized);
        if (existing) {
          await selectTab(existing.id);
          return;
        }
      }
      const tab = { id: nextTabId(), target, path: normalized, label: labelForPath(normalized) };
      tabs.value.push(tab);
      activeTabId.value = tab.id;
      activeTarget.value = target;
      lastActiveTarget = target;
      saveTabsIfNeeded();
      await goPath(normalized);
    }

    async function closeTab(tabId) {
      if (tabs.value.length <= 1) return;
      const idx = tabs.value.findIndex((t) => t.id === tabId);
      if (idx === -1) return;
      const closingActive = activeTabId.value === tabId;
      tabs.value.splice(idx, 1);
      if (closingActive) {
        const next = tabs.value[Math.max(0, idx - 1)] || tabs.value[0];
        await selectTab(next.id);
      } else {
        saveTabsIfNeeded();
      }
    }

    function applyFocus(name) {
      if (!name) return;
      focusedItem.value = name;
      const list = filteredEntries.value;
      const idx = list.findIndex((entry) => entry.name === name);
      if (idx >= 0) windowState.value = listWindow.ensureLoaded(idx);
      const el = listViewportRef.value;
      const rowH = effectiveRowHeight();
      const virtualMode = list.length > VIRTUAL_THRESHOLD && !isMobileViewport.value && el;
      if (virtualMode && idx >= 0) {
        const targetTop = Math.max(0, idx * ROW_HEIGHT - Math.max(0, viewportHeight.value / 2 - ROW_HEIGHT / 2));
        el.scrollTop = targetTop;
        syncWindowForCurrentScroll(targetTop);
      }
      nextTick(() => {
        const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(name)
          : String(name).replace(/["\\]/g, '\\$&');
        const scope = listViewportRef.value || document;
        const rows = scope.querySelectorAll(`[data-entry-name="${escaped}"]`);
        const visibleRows = Array.from(rows).filter((node) => node.offsetParent !== null);
        const row = visibleRows[0] || rows[0];
        if (row) {
          row.scrollIntoView({ behavior: virtualMode ? 'auto' : 'smooth', block: virtualMode ? 'nearest' : 'center' });
        }
      });
    }

    function toggleSort(key) {
      if (sortKey.value === key) {
        sortAsc.value = !sortAsc.value;
      } else {
        sortKey.value = key;
        sortAsc.value = true;
      }
    }

    function toggleHidden() {
      showHidden.value = !showHidden.value;
    }

    function startEditPath() {
      pathInput.value = currentPath.value || '/';
      editingPath.value = true;
      nextTick(() => {
        pathInputRef.value?.focus();
        pathInputRef.value?.select();
      });
    }

    function cancelEditPath() {
      editingPath.value = false;
    }

    function openMobileBreadcrumbs() {
      showMobileBreadcrumbs.value = true;
    }

    function onMobileBreadcrumbNavigate(path) {
      if (path) goPath(path);
    }

    async function submitPathInput() {
      const raw = pathInput.value.trim();
      editingPath.value = false;
      if (!raw || raw === currentPath.value) return;
      await goPath(raw);
    }

    async function load(path) {
      const target = path ?? (loadError.value ? attemptedPath.value : currentPath.value);
      attemptedPath.value = target;
      loading.value = true;
      loadError.value = '';
      try {
        let result = await http(API.files.list, {
          method: 'GET',
          params: { path: target, target: activeTarget.value },
        });

        if (!result.ok && result.status === 404 && target && target !== '/' && target.includes('/')) {
          const lastSlash = target.lastIndexOf('/');
          const parentDir = lastSlash <= 0 ? '/' : target.slice(0, lastSlash);
          const fileName = target.slice(lastSlash + 1);
          if (fileName) {
            const fallbackResult = await http(API.files.list, {
              method: 'GET',
              params: { path: parentDir, target: activeTarget.value },
            });
            if (fallbackResult.ok && fallbackResult.data) {
              result = fallbackResult;
              applyFocus(fileName);
            }
          }
        }

        if (result.ok && result.data && Array.isArray(result.data.entries)) {
          currentPath.value = result.data.path;
          entries.value = enrichEntries(result.data.entries);
          resetListScroll();
          breadcrumbs.value = buildFileBreadcrumbs(result.data.path);
          isRoot.value = result.data.isRoot === true;
          virtualRoot.value = result.data.isVirtualRoot === true;
          isReadOnly.value = result.data.isReadOnly === true;
          if (virtualRoot.value) breadcrumbs.value[0].name = '磁盘';
          directoryReady.value = true;
          targetMemory[activeTarget.value] = currentPath.value;
          syncActiveTabMeta();
          if (route.query.focus || focusedItem.value) {
            applyFocus(String(route.query.focus || focusedItem.value));
          }
          return true;
        }
        loadError.value = result.message || '目录加载失败';
        entries.value = [];
        isReadOnly.value = false;
        directoryReady.value = false;
      } catch (e) {
        loadError.value = e?.message || '目录加载失败';
        entries.value = [];
        isReadOnly.value = false;
        directoryReady.value = false;
      } finally {
        loading.value = false;
      }
      return false;
    }

    // 跨目录搜索编排：请求防抖 + AbortController 取消旧请求 + 丢弃迟到响应
    const globalSearchController = createFileSearchController({
      debounceMs: FILE_SEARCH_DEFAULTS.debounceMs,
      request: ({ target, path, query, mode, limit, cursor, includeHidden, caseSensitive, refresh, liveFallback, timeoutMs, signal }) => http(API.files.search, {
        method: 'GET',
        params: buildFileSearchParams({ target, path, query, mode, limit, cursor, includeHidden, caseSensitive, refresh, liveFallback, timeoutMs }),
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
        limit: FILE_SEARCH_DEFAULTS.limit,
        includeHidden: searchIncludeHidden.value,
        caseSensitive: searchCaseSensitive.value,
        liveFallback: true,
        timeoutMs: 2000,
        ...overrides,
      };
    }

    function scheduleGlobalSearch() {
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
      const result = await http(API.files.indexStatus, {
        method: 'GET',
        params: { target: activeTarget.value, path: currentPath.value || '/' },
        suppressErrorToast: true,
      });
      if (result.ok && result.data?.index) {
        searchIndex.value = result.data.index;
        if (!searchQuery.value.trim()) {
          const normalized = { index: result.data.index, source: 'index', entries: [], query: '' };
          searchStatus.value = searchStatusText({ ...normalized, partial: false, timedOut: false, truncated: false, source: 'index' });
        }
      }
    }

    async function toggleGlobalSearch() {
      globalSearchOpen.value = !globalSearchOpen.value;
      if (globalSearchOpen.value) {
        await refreshSearchIndexStatus();
        if (normalizeSearchQuery(searchQuery.value)) scheduleGlobalSearch();
      } else {
        globalSearchController.cancel();
      }
    }

    function closeGlobalSearch() {
      globalSearchController.cancel();
      globalSearchOpen.value = false;
    }

    async function buildSearchIndex() {
      const root = currentPath.value || '/';
      const run = async () => {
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
          searchIndex.value = result.data.index || searchIndex.value;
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

    // 路径收藏夹：本地缓存首屏，后端持久化跨设备一致
    const favorites = ref(loadFavorites());
    const favoritesSyncing = ref(false);
    const favoritesPersister = createFavoritesPersister();
    const isCurrentFavorite = computed(() => isFavoritePath(favorites.value, currentPath.value));

    async function syncFavoritesState() {
      favoritesSyncing.value = true;
      try {
        const result = await syncFavoritesFromServer();
        favorites.value = result.favorites;
        if (result.error) toast.error(`${result.error}，当前显示本地缓存`);
      } catch (e) {
        toast.error(`${e?.message || '收藏夹同步失败'}，当前显示本地缓存`);
      } finally {
        favoritesSyncing.value = false;
      }
    }

    function applyFavorites(next) {
      const saved = saveFavorites(next);
      favorites.value = saved;
      favoritesPersister.persist(saved, (message) => {
        toast.error(`${message}，已暂存本地`);
      });
    }

    function isEntryFavorite(entry) {
      return Boolean(entry?.isDirectory && isFavoritePath(favorites.value, entry.path));
    }

    function toggleCurrentFavorite(path = currentPath.value) {
      if (!path) return;
      const existed = isFavoritePath(favorites.value, path);
      applyFavorites(toggleFavorite(favorites.value, path, defaultAliasForPath(path)));
      if (existed) toast.info('已取消收藏当前路径');
      else toast.success('已收藏当前路径');
    }

    function toggleEntryFavorite(entry) {
      if (!entry?.isDirectory || !entry.path) return;
      const existed = isEntryFavorite(entry);
      applyFavorites(toggleFavorite(favorites.value, entry.path, entry.name || defaultAliasForPath(entry.path)));
      if (existed) toast.info(`已取消收藏「${entry.name}」`);
      else toast.success(`已收藏目录「${entry.name}」`);
    }

    const renameFavoritePath = ({ path, alias }) => { if (path) { applyFavorites(renameFavorite(favorites.value, path, alias)); toast.success('已更新收藏别名'); } };
    const removeFavoritePath = (path) => { if (path) { applyFavorites(removeFavorite(favorites.value, path)); toast.info('已删除收藏'); } };
    const moveFavoritePath = ({ path, offset }) => { if (path) applyFavorites(moveFavorite(favorites.value, path, offset)); };
    const pinFavoritePath = (path) => { if (path) applyFavorites(pinFavorite(favorites.value, path)); };
    const reorderFavoritePath = ({ fromIndex, toIndex }) => applyFavorites(reorderFavorite(favorites.value, fromIndex, toIndex));
    const setFavoriteGroupPath = ({ path, group }) => { if (path) applyFavorites(setFavoriteGroup(favorites.value, path, group)); };
    const renameFavoriteGroupName = ({ oldName, newName }) => { applyFavorites(renameFavoriteGroup(favorites.value, oldName, newName)); toast.success('已重命名分组'); };
    const dissolveFavoriteGroupName = (groupName) => { applyFavorites(dissolveFavoriteGroup(favorites.value, groupName)); toast.info(`已解散分组「${groupName}」，收藏项已移回未分组`); };

    async function navigateFavorite(path) {
      if (!path || loading.value) return;
      try {
        await goPath(path);
        if (loadError.value) {
          toast.error(loadError.value);
        } else if (currentPath.value !== normalizeFavoritePath(path)) {
          toast.info('目标目录不可访问，已返回可访问目录');
        }
      } catch (e) {
        toast.error(e?.message || '目录跳转失败');
      }
    }

    async function goPath(path) {
      if (await load(path)) {
        const query = { path: currentPath.value, target: activeTarget.value };
        if (route.query?.embed === '1') query.embed = '1';
        router.replace({ path: '/files', query });
      }
    }

    async function switchTarget(newTarget) {
      if (activeTarget.value === newTarget) return;
      if (newTarget === 'host' && !isPrivilegedContainer.value) return;

      targetMemory[activeTarget.value] = currentPath.value;
      activeTarget.value = newTarget;
      lastActiveTarget = newTarget;

      const restoredPath = targetMemory[newTarget] || '/';
      await goPath(restoredPath);
    }

    // 默认复用同目录已有终端（不附加随机 open 参数，避免重复新建 PTY）
    function openTerminal(path = currentPath.value) {
      if (!directoryReady.value || (virtualRoot.value && path === currentPath.value) || loading.value || loadError.value) return;
      const query = { cwd: path };
      if (activeTarget.value === 'host') {
        query.target = 'host';
      } else if (activeTarget.value?.startsWith('docker:')) {
        query.target = activeTarget.value;
        if (route.query.name) query.name = route.query.name;
      }
      if (route.query?.embed === '1') query.embed = '1';
      router.push({ path: '/terminal', query });
    }

    function goUp() {
      const parts = breadcrumbs.value;
      if (parts.length > 1) goPath(parts[parts.length - 2].path);
    }

    function formatBytes(n) {
      if (!n || n <= 0) return '—';
      const units = ['B', 'KB', 'MB', 'GB', 'TB'];
      let v = n;
      let i = 0;
      while (v >= 1024 && i < units.length - 1) {
        v /= 1024;
        i++;
      }
      return v.toFixed(i === 0 ? 0 : 1) + ' ' + units[i];
    }

    function formatTime(t) {
      const text = fmtLocalTime(t);
      return text === '—' ? '—' : text.slice(0, 16);
    }

    function iconFor(entry) {
      if (entry.isDirectory) return 'folder';
      const ext = (entry.extension || '').toLowerCase();
      if (['.mp4', '.mkv', '.mov', '.avi', '.webm', '.mp3', '.flac', '.wav', '.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg', '.pdf'].includes(ext)) {
        return 'eye';
      }
      return 'file';
    }


    function enrichEntries(list) {
      return list.map((entry) => {
        const nameLower = String(entry.name || '').toLowerCase();
        return {
          ...entry,
          _nameLower: nameLower,
          _sortName: nameLower,
          _sortModified: String(entry.modified || ''),
          _sizeText: entry.isDirectory ? '—' : formatBytes(entry.size),
          _timeText: formatTime(entry.modified),
          _icon: iconFor(entry),
        };
      });
    }

    // 默认交互：点击目录进入目录，点击任意文件默认打开统一预览弹窗（不再直接下载）
    function openEntry(entry) {
      if (entry.isDirectory) {
        goPath(entry.path);
      } else {
        previewEntry.value = entry;
        showPreview.value = true;
      }
    }

    function closePreview() {
      showPreview.value = false;
      previewEntry.value = null;
    }

    function onSelectPreviewEntry(entry) {
      previewEntry.value = entry;
    }

    function onPreviewTranscode(entry) {
      const path = entry?.path || previewEntry.value?.path || '';
      const target = activeTarget.value;
      closePreview();
      router.push({ path: '/transcode', query: { ...(path ? { path } : {}), ...(target && target !== 'container' ? { target } : {}) } });
    }

    // 下载单文件 / 目录打包
    async function downloadEntry(entry) {
      if (!entry || !entry.path) return;
      const p = entry.path;
      downloadingPath.value = p;
      try {
        await httpDownload(API.files.download, {
          params: { path: p, target: activeTarget.value },
        });
      } catch (e) {
        toast.error(e?.message || '下载失败');
      } finally {
        downloadingPath.value = '';
      }
    }

    // 打包目录与大文件（>50MB）下载前二次确认，防误触
    function confirmAndDownload(entry) {
      if (!entry || !entry.path) return;
      if (entry.isDirectory) {
        openConfirm({
          title: '打包下载目录',
          message: `确定将目录「${entry.path}」打包为 ZIP 并下载？大目录打包可能耗时较长并占用磁盘与带宽。`,
          confirmText: '开始打包下载',
          onConfirm: () => downloadEntry(entry),
        });
        return;
      }
      if ((entry.size || 0) > LARGE_DOWNLOAD_BYTES) {
        openConfirm({
          title: '下载大文件确认',
          message: `文件「${entry.name}」大小为 ${formatBytes(entry.size)}，确定开始下载？`,
          confirmText: '继续下载',
          onConfirm: () => downloadEntry(entry),
        });
        return;
      }
      downloadEntry(entry);
    }

    function downloadCurrent() {
      if (isRoot.value || !directoryReady.value) return;
      confirmAndDownload({ path: currentPath.value, name: dirName.value, isDirectory: true });
    }

    // 多选、剪贴板与批量文件操作弹窗
    const selectedPaths = ref([]);
    const rowMenuPath = ref('');
    const rowMenuAnchor = ref(null);
    const opsModal = ref({ show: false, kind: '', items: [] });
    const propertiesModal = ref({ show: false, entry: null });
    const openProperties = (entry) => { if (entry?.path) propertiesModal.value = { show: true, entry }; };
    const closeProperties = () => { propertiesModal.value = { show: false, entry: null }; };
    const openDiskExplorer = async (entry) => {
      closeProperties();
      try {
        const res = await http(API.plugins.list(), { method: 'GET' });
        const list = Array.isArray(res?.data) ? res.data : (res?.data?.items || res?.data?.plugins || []);
        const p = list.find((item) => (item?.id || item?.manifest?.id) === 'disk-explorer');
        if (!p || p.state !== 2) {
          toast.warning('「磁盘空间透视镜」未运行或已归档，请先在插件中心取消归档并启动');
          return;
        }
      } catch { /* fall through */ }
      router.push({ path: '/workbench/disk-explorer', query: entry?.path ? { path: entry.path } : {} });
    };
    const {
      busy: fileOpsBusy, conflict: fileConflict,
      copy: copyPaths, move: movePaths, paste: pasteClipboard,
      link: linkPath, extract: extractArchive, compress: compressPaths, resolveConflict,
    } = useFileOps({ getTarget: () => activeTarget.value, getDirectory: () => currentPath.value, reload: () => load() });
    const hasClipboard = computed(() => filesClipboard.paths.length > 0);
    const clipboardCount = computed(() => filesClipboard.paths.length);
    const clipboardModeText = computed(() => clipboardModeLabel());
    const canPasteHere = computed(() => hasClipboard.value && canPasteToTarget(activeTarget.value));
    const selectedEntries = computed(() => entries.value.filter((e) => selectedPaths.value.includes(e.path)));
    const allFilteredSelected = computed(() => filteredEntries.value.length > 0 && selectedPaths.value.length === filteredEntries.value.length);
    const rowMenuEntry = computed(() => entries.value.find((e) => e.path === rowMenuPath.value) || null);
    const isSelected = (path) => selectedPaths.value.includes(path);
    const isArchiveEntry = (entry) => Boolean(entry && !entry.isDirectory && isArchiveName(entry.name));
    function toggleSelect(entry, checked) {
      if (!entry?.path) return;
      const set = new Set(selectedPaths.value);
      if (checked === undefined ? set.has(entry.path) : !checked) set.delete(entry.path);
      else set.add(entry.path);
      selectedPaths.value = [...set];
    }
    function toggleSelectAll() {
      const all = filteredEntries.value;
      selectedPaths.value = selectedPaths.value.length === all.length && all.length > 0 ? [] : all.map((e) => e.path);
    }
    function clearSelection() { selectedPaths.value = []; }
    function openOpsModal(kind, items) {
      if (!items?.length) return;
      opsModal.value = { show: true, kind, items };
    }
    function closeOpsModal() { opsModal.value = { show: false, kind: '', items: [] }; }
    function toggleRowMenu(entry, event) {
      if (rowMenuPath.value === entry.path && (!event || event.type !== 'contextmenu')) {
        rowMenuPath.value = '';
        rowMenuAnchor.value = null;
        return;
      }
      rowMenuPath.value = entry.path;
      if (event && event.type === 'contextmenu') {
        rowMenuAnchor.value = { right: event.clientX + 160, bottom: event.clientY, top: event.clientY };
      } else if (event?.currentTarget?.getBoundingClientRect) {
        const r = event.currentTarget.getBoundingClientRect();
        rowMenuAnchor.value = { right: r.right, bottom: r.bottom, top: r.top };
      } else {
        rowMenuAnchor.value = null;
      }
    }
    function closeRowMenu() { rowMenuPath.value = ''; rowMenuAnchor.value = null; }
    function setClipboardEntries(items, mode) {
      const list = (items || []).filter((e) => e?.path);
      if (!list.length) return;
      setFilesClipboard({ target: activeTarget.value, mode, paths: list.map((e) => e.path), sourceDirectory: currentPath.value });
      toast.info(`${mode === 'cut' ? '已剪切' : '已复制'} ${list.length} 项`);
    }
    function copySelected(mode, single) {
      const list = single ? [single] : selectedEntries.value;
      setClipboardEntries(list, mode);
      if (!single) clearSelection();
    }
    function moveSelected(single) {
      const list = single ? [single] : selectedEntries.value;
      openOpsModal('move', list);
    }
    function compressSelected(single) {
      const list = single ? [single] : selectedEntries.value;
      openOpsModal('compress', list);
    }
    async function pasteTo(destinationDirectory = null) {
      const ok = await pasteClipboard(destinationDirectory ?? currentPath.value);
      if (ok) clearSelection();
    }
    async function onMoveSubmitted(payload) {
      const ok = await movePaths(payload.sourcePaths, payload.destinationDirectory, { conflictPolicy: payload.conflictPolicy });
      closeOpsModal();
      if (ok) clearSelection();
    }
    async function onLinkSubmitted(payload) {
      const ok = await linkPath(payload);
      if (ok) closeOpsModal();
    }
    async function onExtractSubmitted(payload) {
      const ok = await extractArchive(payload);
      if (ok) closeOpsModal();
    }
    async function onCompressSubmitted(payload) {
      const ok = await compressPaths(payload);
      if (ok) { closeOpsModal(); clearSelection(); }
    }
    function resolveConflictChoice(policy) { resolveConflict(policy); }

    // 新建文件夹
    function openMkdir() {
      if (isReadOnly.value) return;
      mkdirName.value = '';
      showMkdir.value = true;
    }

    async function createMkdir() {
      const name = mkdirName.value.trim();
      if (!name || isReadOnly.value) return;
      const base = currentPath.value === '/' ? '' : currentPath.value;
      const newPath = `${base}/${name}`;
      try {
        const result = await http(API.files.mkdir, {
          method: 'POST',
          body: { path: newPath, target: activeTarget.value },
        });
        if (result.ok) {
          toast.success('已创建文件夹');
          showMkdir.value = false;
          await load();
        } else {
          toast.error(result.message || '创建失败');
        }
      } finally {
        showMkdir.value = false;
      }
    }

    // 新建空文件
    function openNewFile() {
      if (isReadOnly.value) return;
      newFileName.value = '';
      showNewFile.value = true;
    }

    async function createNewFile() {
      const name = newFileName.value.trim();
      if (!name || isReadOnly.value) return;
      const base = currentPath.value === '/' ? '' : currentPath.value;
      const newPath = `${base}/${name}`;
      try {
        const result = await http(API.files.content, {
          method: 'POST',
          body: { path: newPath, content: '', target: activeTarget.value },
        });
        if (result.ok) {
          toast.success('已创建文件');
          showNewFile.value = false;
          await load();
          const created = entries.value.find((e) => e.path === newPath);
          if (created) openEntry(created);
        } else {
          toast.error(result.message || '创建文件失败');
        }
      } finally {
        showNewFile.value = false;
      }
    }

    // 重命名
    function renameEntry(entry) {
      if (isReadOnly.value) return;
      renamePath.value = entry.path;
      renameName.value = entry.name;
      showRename.value = true;
    }

    async function saveRename() {
      const newName = renameName.value.trim();
      if (!newName) return;
      const parent = renamePath.value.slice(0, renamePath.value.lastIndexOf('/')) || '';
      const newPath = parent === '' ? `/${newName}` : `${parent}/${newName}`;
      try {
        const result = await http(API.files.rename, {
          method: 'POST',
          body: { from: renamePath.value, to: newPath, target: activeTarget.value },
        });
        if (result.ok) {
          toast.success('已重命名');
          showRename.value = false;
          await load();
        } else {
          toast.error(result.message || '重命名失败');
        }
      } finally {
        showRename.value = false;
      }
    }

    // 删除
    function removeEntry(entry) {
      const isDir = entry.isDirectory;
      const targetLabel = activeTarget.value === 'host' ? ' [宿主文件]' : '';
      openConfirm({
        title: `删除${isDir ? '文件夹' : '文件'}${targetLabel}`,
        message: `确定删除「${entry.name}」？${activeTarget.value === 'host' ? '该操作直接作用于物理宿主机，' : ''}此操作不可撤销。`,
        confirmText: '删除',
        danger: true,
        onConfirm: async () => {
          const parentPath = currentPath.value;
          const result = await http(API.files.remove(), {
            method: 'DELETE',
            params: { path: entry.path, target: activeTarget.value },
          });
          if (result.ok) {
            toast.success('已删除');
            await load(parentPath);
          } else if (result && result.data && result.data.needRecursive) {
            openConfirm({
              title: `递归删除文件夹${targetLabel}`,
              message: `「${entry.name}」非空，继续将删除其中所有内容。继续？`,
              confirmText: '强制删除',
              danger: true,
              onConfirm: async () => {
                const r2 = await http(API.files.remove(), {
                  method: 'DELETE',
                  params: { path: entry.path, recursive: true, target: activeTarget.value },
                });
                if (r2.ok) {
                  toast.success('已删除');
                  await load(parentPath);
                }
              },
            });
          }
        },
      });
    }

    // 上传（支持多文件与拖拽）
    function openActionSheet() {
      if (virtualRoot.value || isReadOnly.value) return;
      openSheet({
        title: '新建或上传',
        actions: [
          { label: '新建文件', icon: 'file', onSelect: openNewFile },
          { label: '新建文件夹', icon: 'folder', onSelect: openMkdir },
          { label: '上传文件', icon: 'upload', onSelect: triggerUpload },
        ],
      });
    }

    function triggerUpload() {
      if (isReadOnly.value) return;
      uploadPath.value = currentPath.value;
      if (uploadInput.value) uploadInput.value.click();
    }

    async function uploadFiles(fileList) {
      const files = Array.from(fileList || []).filter(Boolean);
      if (!files.length || isReadOnly.value || virtualRoot.value) return;
      uploadingCount.value = files.length;
      let okCount = 0;
      try {
        for (const file of files) {
          try {
            const result = await httpUpload(API.files.upload(), {
              params: { path: currentPath.value, target: activeTarget.value },
              file,
            });
            if (result.ok) okCount++;
          } catch {
            // continue remaining files
          }
        }
        if (okCount === files.length) {
          toast.success(files.length > 1 ? `已上传 ${okCount} 个文件` : '上传成功');
        } else if (okCount > 0) {
          toast.info(`已上传 ${okCount}/${files.length} 个文件`);
        } else {
          toast.error('上传失败');
        }
        await load();
      } finally {
        uploadingCount.value = 0;
      }
    }

    async function onUpload(e) {
      const files = e.target.files;
      await uploadFiles(files);
      e.target.value = '';
    }

    async function uploadDroppedItems(items, baseDestDir = currentPath.value) {
      const list = Array.isArray(items) ? items.filter((it) => it && it.file) : [];
      if (!list.length || isReadOnly.value || virtualRoot.value) return;
      uploadingCount.value = list.length;
      const ensuredDirs = new Set();
      let okCount = 0;
      try {
        for (const { file, relativeDir } of list) {
          const destDir = relativeDir ? joinRemotePath(baseDestDir, relativeDir) : baseDestDir;
          if (relativeDir && !ensuredDirs.has(destDir)) {
            await http(API.files.mkdir, { method: 'POST', body: { path: destDir, target: activeTarget.value } }).catch(() => null);
            ensuredDirs.add(destDir);
          }
          try {
            const result = await httpUpload(API.files.upload(), { params: { path: destDir, target: activeTarget.value }, file });
            if (result.ok) okCount++;
          } catch { /* continue remaining files */ }
        }
        if (okCount === list.length) toast.success(list.length > 1 ? `已上传 ${okCount} 个文件` : '上传成功');
        else if (okCount > 0) toast.info(`已上传 ${okCount}/${list.length} 个文件`);
        else toast.error('上传失败');
        await load();
      } finally {
        uploadingCount.value = 0;
      }
    }

    const dnd = useFilesDragDrop({
      getTarget: () => activeTarget.value,
      getCurrentPath: () => currentPath.value,
      getSelectedPaths: () => selectedPaths.value,
      isReadOnly: () => isReadOnly.value,
      isVirtualRoot: () => virtualRoot.value,
      getViewportEl: () => listViewportRef.value,
      onMove: async (paths, dest) => { if (await movePaths(paths, dest)) clearSelection(); },
      onCopy: async (paths, dest) => { if (await copyPaths(paths, dest)) clearSelection(); },
      onUploadDropped: uploadDroppedItems,
    });
    const favDropClass = (path) => dnd.zoneClass('favorite', `favorite:${path}`);

    function goHome() {
      goPath('/');
    }

    async function syncFromRoute() {
      const qTarget = route.query.target;
      const qPath = route.query.path;
      const qFocus = route.query.focus;
      if (typeof qFocus === 'string') {
        focusedItem.value = qFocus;
      }

      const candidateTarget = (typeof qTarget === 'string' && qTarget) ? qTarget : (lastActiveTarget || 'container');
      if (candidateTarget.startsWith('docker:')) {
        activeTarget.value = candidateTarget;
      } else if (candidateTarget === 'host' && isPrivilegedContainer.value) {
        activeTarget.value = 'host';
      } else {
        activeTarget.value = 'container';
      }
      lastActiveTarget = activeTarget.value;

      const activeTab = tabs.value.find((t) => t.id === activeTabId.value);
      const start = (typeof qPath === 'string' && qPath)
        ? qPath
        : (activeTab?.path || (activeTarget.value === 'host' ? targetMemory.host : targetMemory.container));

      await load(start || '/');
    }

    onMounted(() => {
      onViewportResize();
      window.addEventListener('resize', onViewportResize);
    });

    onBeforeUnmount(() => {
      window.removeEventListener('resize', onViewportResize);
      filterDebouncer.cancel();
      if (scrollRaf !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(scrollRaf);
      scrollRaf = null;
    });
    onMounted(async () => {
      void syncFavoritesState();
      try {
        const envRes = await http(API.services.environment, { method: 'GET' }).catch(() => null);
        if (envRes && envRes.ok && envRes.data) {
          isPrivilegedContainer.value = envRes.data.isPrivilegedContainer === true;
        }
      } catch {
        // ignore
      }

      const restored = restoreSavedTabs();
      if (restored && !route.query.path) {
        const active = tabs.value.find((t) => t.id === activeTabId.value) || tabs.value[0];
        activeTarget.value = active.target;
        lastActiveTarget = active.target;
        await load(active.path || '/');
        return;
      }

      await syncFromRoute();
    });

    watch(
      () => [route.path, route.query.path, route.query.target, route.query.focus],
      async ([newRoutePath, newPath, newTarget, newFocus]) => {
        if (newRoutePath !== '/files') return;
        if (!directoryReady.value) return;
        if (typeof newFocus === 'string') {
          focusedItem.value = newFocus;
        }
        if (newTarget && newTarget !== activeTarget.value) {
          await syncFromRoute();
        } else if (newPath && newPath !== currentPath.value) {
          await load(newPath);
        } else if (focusedItem.value) {
          applyFocus(focusedItem.value);
        }
      },
    );

    return {
      currentPath, entries, filteredEntries, breadcrumbs, isRoot, loading, loadError, dirName, shouldShowBreadcrumbSeparator,
      containerDisplayName, directoryReady, virtualRoot, isReadOnly, openTerminal,
      isPrivilegedContainer, activeTarget, switchTarget, focusedItem,
      tabs, activeTabId, persistTabs, selectTab, openInNewTab, closeTab, togglePersistTabs,
      editingPath, pathInput, pathInputRef, startEditPath, cancelEditPath, submitPathInput, showMobileBreadcrumbs, openMobileBreadcrumbs, onMobileBreadcrumbNavigate,
      filterText, showHidden, sortKey, sortAsc, toggleSort, toggleHidden,
      globalSearchOpen, searchQuery, searchMode, searchCaseSensitive, searchIncludeHidden, searchResults,
      searchLoading, searchError, searchStatus, searchIndex, searchTookMs, searchTruncated, searchNextCursor, searchSource,
      toggleGlobalSearch, closeGlobalSearch, scheduleGlobalSearch, onSearchCompositionStart, onSearchCompositionEnd,
      refreshSearchIndexStatus, buildSearchIndex, clearSearchIndex, loadMoreSearchResults, openSearchResult,
      listViewportRef, onListScroll, visibleEntries, isVirtualized, topPad, bottomPad, rowHeight,
      totalEntryCount, renderedEntryCount, loadedEntryCount, remainingEntryCount, hasMoreEntries,
      loadMoreEntries, showAllEntries, scrollListToTop, onFilterCompositionStart, onFilterCompositionEnd,
      uploadingCount, dnd, favDropClass,
      dragOver: dnd.isViewportDragOver, dragBannerText: dnd.dragBannerText, activeZone: dnd.activeZone,
      onDragEnter: dnd.onViewportDragEnter, onDragOver: dnd.onViewportDragOver,
      onDragLeave: dnd.onViewportDragLeave, onDrop: dnd.onViewportDrop,
      showPreview, previewEntry, closePreview, onSelectPreviewEntry, onPreviewTranscode,
      showMkdir, mkdirName, showNewFile, newFileName, showRename, renameName, renamePath, uploadInput,
      downloadingPath, isDownloadingCurrent,
      load, goPath, goUp, goHome, formatBytes, formatTime, iconFor, openEntry,
      openMkdir, createMkdir, openNewFile, createNewFile, renameEntry, saveRename, removeEntry,
      openActionSheet, triggerUpload, onUpload, downloadEntry, confirmAndDownload, downloadCurrent,
      favorites, favoritesSyncing, isCurrentFavorite, isEntryFavorite, toggleCurrentFavorite, toggleEntryFavorite,
      renameFavoritePath, removeFavoritePath, moveFavoritePath, pinFavoritePath, reorderFavoritePath,
      setFavoriteGroupPath, renameFavoriteGroupName, dissolveFavoriteGroupName, navigateFavorite,
      isMobileViewport, showMobileTools, toggleMobileTools, showMobileMoreTools, toggleMobileMoreTools, expandedEntryPath, toggleEntryActions, setSortKey, onSortSelectChange,
      selectedPaths, selectedEntries, allFilteredSelected, isSelected, isArchiveEntry, toggleSelect, toggleSelectAll, clearSelection,
      filesClipboard, hasClipboard, clipboardCount, clipboardModeText, canPasteHere, clearFilesClipboard,
      rowMenuPath, rowMenuAnchor, rowMenuEntry, toggleRowMenu, closeRowMenu,
      opsModal, propertiesModal, openProperties, closeProperties, openDiskExplorer, fileOpsBusy, fileConflict, openOpsModal, closeOpsModal,
      copySelected, moveSelected, compressSelected, pasteTo,
      onMoveSubmitted, onLinkSubmitted, onExtractSubmitted, onCompressSubmitted, resolveConflictChoice,
    };
  },
  template: `
    <div class="flex flex-col gap-3">
      <!-- 移动端紧凑工具条：返回上一级 / 当前路径 / 刷新 / 工具折叠 -->
      <div class="md:hidden panel mobile-toolbar" data-testid="files-mobile-toolbar">
        <button
          type="button"
          class="btn btn-xs hit-target shrink-0"
          :disabled="isRoot || loading"
          title="返回上一级"
          aria-label="返回上一级"
          @click="goUp()"
        >
          <AppIcon name="arrowUp" :size="16" />
        </button>
        <div v-if="editingPath" class="flex-1 min-w-0">
          <input
            v-model="pathInput"
            type="text"
            class="input font-mono w-full"
            placeholder="输入完整路径回车跳转"
            aria-label="输入完整路径"
            @keyup.enter="submitPathInput()"
            @keyup.esc="cancelEditPath()"
            @blur="cancelEditPath()"
          />
        </div>
        <div v-else class="flex-1 min-w-0 flex items-center gap-1">
          <button
            type="button"
            class="flex-1 min-w-0 flex items-center gap-1.5 text-left"
            title="点击跳转目录层级"
            aria-label="打开目录层级跳转"
            data-testid="files-mobile-path-trigger"
            @click="openMobileBreadcrumbs()"
          >
            <AppIcon :name="activeTarget === 'host' ? 'server' : (activeTarget.startsWith('docker:') ? 'box' : 'folder')" :size="14" class="shrink-0 text-action-soft" />
            <span class="font-mono text-xs text-action-soft truncate">{{ currentPath }}</span>
            <AppIcon name="chevron-down" :size="12" class="shrink-0 text-fg-muted" />
          </button>
          <button
            type="button"
            class="btn btn-ghost p-0.5 hit-target text-fg-muted hover:text-action-soft shrink-0"
            title="手动输入路径跳转"
            aria-label="手动输入路径"
            data-testid="files-mobile-path-edit"
            @click="startEditPath()"
          >
            <AppIcon name="edit" :size="13" />
          </button>
        </div>
        <button
          type="button"
          class="btn btn-xs hit-target shrink-0"
          :disabled="loading"
          title="刷新"
          aria-label="刷新"
          @click="load()"
        >
          <AppIcon name="refresh" :size="16" />
        </button>
        <button
          type="button"
          class="btn btn-xs hit-target shrink-0 inline-flex items-center gap-1 whitespace-nowrap"
          data-testid="files-switch-terminal-mobile"
          :disabled="!directoryReady || virtualRoot || loading || !!loadError"
          :title="currentPath ? '在终端打开：' + currentPath : '切换到终端'"
          aria-label="在终端打开当前目录"
          @click="openTerminal()"
        >
          <AppIcon name="terminal" :size="14" />
        </button>
        <button
          type="button"
          class="btn btn-xs hit-target shrink-0 inline-flex items-center gap-1 whitespace-nowrap"
          :class="showMobileTools ? '!border-action/50 text-action-soft bg-action/10' : ''"
          :aria-expanded="showMobileTools ? 'true' : 'false'"
          aria-controls="files-mobile-tools"
          @click="toggleMobileTools()"
        >
          <AppIcon name="sliders" :size="14" />
          <span>工具</span>
          <AppIcon :name="showMobileTools ? 'chevron-up' : 'chevron-down'" :size="14" />
        </button>
      </div>

      <!-- 桌面端工具区：保持原有完整体验 -->
      <div class="hidden md:flex md:flex-col gap-3">
      <div class="flex items-center gap-2 flex-wrap">
        <PageHeader title="文件管理器" class="hidden md:flex shrink-0 mr-auto whitespace-nowrap" />

        <div v-if="isPrivilegedContainer" class="flex items-center h-[var(--control-sm)] bg-surface-1/80 border border-line-strong/60 rounded-lg p-0.5 shrink-0 text-xs">
          <button
            type="button"
            class="h-full px-2.5 rounded-md transition-colors flex items-center gap-1 font-medium whitespace-nowrap"
            :class="activeTarget === 'container' ? 'bg-action/20 text-action-soft border border-action/40' : 'text-fg-secondary hover:text-fg-primary border border-transparent'"
            @click="switchTarget('container')"
            title="浏览当前容器内部文件"
          >
            <AppIcon name="box" :size="14" />
            <span>当前容器</span>
          </button>
          <button
            type="button"
            class="h-full px-2.5 rounded-md transition-colors flex items-center gap-1 font-medium whitespace-nowrap"
            :class="activeTarget === 'host' ? 'bg-warning/20 text-warning border border-warning/40 shadow-sm' : 'text-fg-secondary hover:text-fg-primary border border-transparent'"
            @click="switchTarget('host')"
            title="穿透至物理宿主机根文件系统 (nsenter)"
          >
            <AppIcon name="server" :size="14" />
            <span>宿主主机 (nsenter穿透)</span>
          </button>
        </div>

        <span v-if="isPrivilegedContainer" class="hidden md:block w-px h-5 bg-line-subtle/70 shrink-0" aria-hidden="true"></span>

        <div class="flex flex-wrap items-center gap-1.5 min-w-0">
          <button type="button" class="btn btn-xs hit-target" :disabled="!directoryReady || virtualRoot || isRoot || loading || !!loadError || isDownloadingCurrent" @click="downloadCurrent()">{{ isDownloadingCurrent ? '打包中…' : '打包当前目录' }}</button>
          <button type="button" class="hidden md:inline-flex btn btn-xs hit-target" :disabled="virtualRoot || isReadOnly" @click="openNewFile()"><AppIcon name="file" :size="14" /> 新建文件</button>
          <button type="button" class="hidden md:inline-flex btn btn-xs hit-target" :disabled="virtualRoot || isReadOnly" @click="openMkdir()"><AppIcon name="plus" :size="14" /> 新建文件夹</button>
          <button type="button" class="hidden md:inline-flex btn btn-xs btn-primary hit-target" :disabled="virtualRoot || isReadOnly || uploadingCount > 0" @click="triggerUpload()"><AppIcon name="upload" :size="14" /> {{ uploadingCount > 0 ? '上传中…' : '上传' }}</button>
          <span class="hidden md:block w-px h-5 bg-line-subtle/70 shrink-0" aria-hidden="true"></span>
          <button
            type="button"
            class="btn btn-xs hit-target shrink-0 inline-flex items-center gap-1 whitespace-nowrap"
            data-testid="files-switch-terminal"
            :disabled="!directoryReady || virtualRoot || loading || !!loadError"
            :title="currentPath ? '在终端打开：' + currentPath : '切换到终端'"
            aria-label="在终端打开当前目录"
            @click="openTerminal()"
          >
            <AppIcon name="terminal" :size="13" />
            <span>终端</span>
          </button>
        </div>
      </div>

      <!-- 多路径多标签栏 + 可选持久化开关 -->
      <div class="flex items-center gap-1.5 bg-surface-1/70 border border-line-subtle/70 rounded-lg px-2 py-1.5 overflow-x-auto no-scrollbar">
        <div class="flex items-center gap-1 min-w-0 flex-1 overflow-x-auto no-scrollbar">
          <div
            v-for="tab in tabs"
            :key="tab.id"
            class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs border transition-colors shrink-0 cursor-pointer max-w-[14rem]"
            :class="[tab.id === activeTabId ? 'bg-action/15 text-action-soft border-action/40 font-medium' : 'bg-surface-0/40 text-fg-secondary border-transparent hover:bg-surface-2/60 hover:text-fg-primary', dnd.zoneClass('tab', 'tab:' + tab.id)]"
            :title="(tab.target === 'host' ? '[宿主] ' : '[容器] ') + tab.path"
            @click="selectTab(tab.id)"
            @dragover="dnd.onZoneDragOver({ kind: 'tab', key: 'tab:' + tab.id, path: tab.path, target: tab.target }, $event)"
            @dragleave="dnd.onZoneDragLeave('tab:' + tab.id, $event)"
            @drop="dnd.onZoneDrop({ kind: 'tab', key: 'tab:' + tab.id, path: tab.path, target: tab.target }, $event)"
          >
            <AppIcon :name="tab.target === 'host' ? 'server' : 'folder'" :size="12" class="shrink-0" />
            <span class="font-mono truncate">{{ tab.label }}</span>
            <button
              v-if="tabs.length > 1"
              type="button"
              class="ml-0.5 text-fg-muted hover:text-danger rounded p-0.5 shrink-0"
              title="关闭标签"
              aria-label="关闭标签"
              @click.stop="closeTab(tab.id)"
            >
              <AppIcon name="close" :size="11" />
            </button>
          </div>
          <button
            type="button"
            class="btn btn-ghost btn-xs text-fg-secondary hover:text-action-soft shrink-0"
            title="新建路径标签"
            aria-label="新建路径标签"
            @click="openInNewTab(currentPath, activeTarget, true)"
          >
            <AppIcon name="plus" :size="13" />
          </button>
        </div>
        <button
          type="button"
          class="btn btn-xs shrink-0 flex items-center gap-1 whitespace-nowrap"
          :class="persistTabs ? '!border-action/50 !text-action-soft bg-action/10' : 'text-fg-muted'"
          :title="persistTabs ? '已开启持久化：刷新页面保留标签' : '未持久化：仅当前会话保留标签'"
          @click="togglePersistTabs()"
        >
          <AppIcon name="pin" :size="12" />
          <span>{{ persistTabs ? '记住标签: 开' : '记住标签: 关' }}</span>
        </button>
      </div>
      </div>

      <div v-if="activeTarget === 'host'" class="panel !border-warning/40 bg-warning/10 text-warning text-xs px-3.5 py-1.5 flex items-center gap-2">
        <AppIcon class="animate-pulse" name="alert" :size="16" />
        <span class="font-medium">宿主主机穿透视图 (nsenter)</span>
        <span class="text-warning text-xs">— 所有写/删操作直接作用于物理宿主机，系统核心关键目录受策略保护。</span>
      </div>

      <div v-if="activeTarget.startsWith('docker:')" class="panel !border-action/40 bg-action/10 text-action-soft text-xs px-3.5 py-1.5 flex items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <AppIcon class="animate-pulse" name="box" :size="16" />
          <span class="font-medium">Docker 容器文件系统视图：{{ containerDisplayName }}</span>
          <span class="text-action-soft text-xs">— 实时隔离访问容器根文件系统 (VFS /proc/root)</span>
        </div>
        <button type="button" class="btn btn-xs hover:border-action-hover" @click="switchTarget('container')">返回主容器</button>
      </div>

      <!-- 桌面端路径导航 + 直达输入 + 当前目录过滤（与收藏夹） -->
      <div class="hidden md:flex md:flex-col gap-3">
      <div class="panel p-2.5 flex items-center gap-2 flex-wrap">
        <button type="button" class="btn btn-xs shrink-0" @click="goHome()" :title="activeTarget === 'host' ? '宿主根目录' : '容器根目录'">
          <AppIcon :name="activeTarget === 'host' ? 'server' : 'home'" :size="14" />
        </button>
        <button type="button" class="btn btn-xs shrink-0" @click="goUp()" :disabled="isRoot"><AppIcon name="arrowUp" :size="14" /> 上一级</button>

        <div v-if="editingPath" class="flex items-center gap-1.5 flex-1 min-w-[14rem]">
          <input
            ref="pathInputRef"
            v-model="pathInput"
            type="text"
            class="input font-mono flex-1 min-w-0"
            placeholder="输入完整路径回车跳转，如 /var/log"
            @keyup.enter="submitPathInput()"
            @keyup.esc="cancelEditPath()"
            @blur="cancelEditPath()"
          />
        </div>
        <div v-else class="flex items-center gap-1 flex-1 min-w-[10rem] cursor-text" title="双击或点右侧图标手动输入路径" @dblclick="startEditPath()">
          <div class="text-xs text-action-soft font-mono flex items-center gap-1.5 flex-1 min-w-0 overflow-x-auto no-scrollbar py-0.5">
            <template v-for="(crumb, i) in breadcrumbs" :key="crumb.path">
              <span v-if="shouldShowBreadcrumbSeparator(breadcrumbs, i)" class="text-fg-muted shrink-0">/</span>
              <button type="button" class="px-1 rounded border border-transparent hover:text-action-soft whitespace-nowrap shrink-0 transition-colors" :class="dnd.zoneClass('crumb', 'crumb:' + crumb.path)" @click="goPath(crumb.path)" @dragover="dnd.onZoneDragOver({ kind: 'crumb', key: 'crumb:' + crumb.path, path: crumb.path, target: activeTarget }, $event)" @dragleave="dnd.onZoneDragLeave('crumb:' + crumb.path, $event)" @drop="dnd.onZoneDrop({ kind: 'crumb', key: 'crumb:' + crumb.path, path: crumb.path, target: activeTarget }, $event)">{{ crumb.name }}</button>
            </template>
          </div>
          <button type="button" class="btn btn-ghost p-0.5 text-fg-muted hover:text-action-soft shrink-0" title="手动输入路径跳转" aria-label="手动输入路径" @click="startEditPath()">
            <AppIcon name="edit" :size="12" />
          </button>
          <CopyPathButton :path="currentPath" :disabled="virtualRoot || loading || !!loadError" :size="12" test-id="files-copy-path" />
        </div>

        <button
          type="button"
          class="btn btn-xs shrink-0 inline-flex items-center gap-1"
          :class="isCurrentFavorite ? '!border-warning/50 text-warning bg-warning/10' : 'text-fg-secondary'"
          :disabled="virtualRoot || loading || !!loadError"
          :title="isCurrentFavorite ? '取消收藏当前路径' : '收藏当前路径'"
          :aria-pressed="isCurrentFavorite ? 'true' : 'false'"
          @click="toggleCurrentFavorite()"
        >
          <AppIcon name="star" :size="13" />
          <span class="hidden sm:inline">{{ isCurrentFavorite ? '已收藏' : '收藏' }}</span>
        </button>

        <span v-if="isReadOnly" class="badge border-warning/50 text-warning !text-[0.65rem] shrink-0" title="当前目录位于只读 (ro) 挂载点">只读 (RO)</span>

        <div class="flex items-center gap-1.5 shrink-0 ml-auto">
          <input
            v-model="filterText"
            type="text"
            class="input w-32 sm:w-44"
            placeholder="过滤当前目录…"
            aria-label="过滤当前目录"
            @compositionstart="onFilterCompositionStart()"
            @compositionend="onFilterCompositionEnd($event)"
          />
          <button
            type="button"
            class="btn btn-xs shrink-0 inline-flex items-center gap-1"
            :class="globalSearchOpen ? '!border-action/50 text-action-soft bg-action/10' : 'text-fg-secondary'"
            title="跨目录搜索文件名/路径"
            aria-label="跨目录搜索"
            :aria-expanded="globalSearchOpen ? 'true' : 'false'"
            aria-controls="files-search-panel"
            data-testid="files-global-search-toggle"
            @click="toggleGlobalSearch()"
          >
            <AppIcon name="search" :size="13" />
            <span class="hidden lg:inline">全局搜索</span>
          </button>
          <button
            type="button"
            class="btn btn-xs shrink-0"
            :class="showHidden ? 'text-fg-secondary' : '!border-action/40 text-action-soft'"
            title="切换显示隐藏文件（. 开头）"
            @click="toggleHidden()"
          >{{ showHidden ? '含隐藏' : '已隐藏.' }}</button>
          <button type="button" class="btn btn-xs shrink-0" @click="load()">刷新</button>
        </div>
      </div>

      <FileFavoritesBar
        :favorites="favorites"
        :syncing="favoritesSyncing"
        :current-path="currentPath"
        :disabled="virtualRoot || loading"
        :drop-zone-class="favDropClass"
        @navigate="navigateFavorite($event)"
        @rename="renameFavoritePath($event)"
        @remove="removeFavoritePath($event)"
        @move="moveFavoritePath($event)"
        @pin="pinFavoritePath($event)"
        @reorder="reorderFavoritePath($event)"
        @set-group="setFavoriteGroupPath($event)"
        @rename-group="renameFavoriteGroupName($event)"
        @dissolve-group="dissolveFavoriteGroupName($event)"
        @fav-dragover="(fav, ev) => dnd.onZoneDragOver({ kind: 'favorite', key: 'favorite:' + fav.path, path: fav.path, target: activeTarget }, ev)"
        @fav-dragleave="(fav, ev) => dnd.onZoneDragLeave('favorite:' + fav.path, ev)"
        @fav-drop="(fav, ev) => dnd.onZoneDrop({ kind: 'favorite', key: 'favorite:' + fav.path, path: fav.path, target: activeTarget }, ev)"
      />
      </div>

      <!-- 移动端折叠工具面板：展开后首行展示收藏夹，其下依次为目标切换、actions、标签与过滤排序 -->
      <div v-if="showMobileTools" id="files-mobile-tools" class="md:hidden panel p-2.5 flex flex-col gap-2.5" data-testid="files-mobile-tools">
        <FileFavoritesBar
          :favorites="favorites"
          :syncing="favoritesSyncing"
          :current-path="currentPath"
          :disabled="virtualRoot || loading"
          @navigate="navigateFavorite($event)"
          @rename="renameFavoritePath($event)"
          @remove="removeFavoritePath($event)"
          @move="moveFavoritePath($event)"
          @pin="pinFavoritePath($event)"
          @reorder="reorderFavoritePath($event)"
          @set-group="setFavoriteGroupPath($event)"
          @rename-group="renameFavoriteGroupName($event)"
          @dissolve-group="dissolveFavoriteGroupName($event)"
        />

        <div class="rounded-lg border border-line-subtle bg-surface-1/75 overflow-hidden" data-testid="files-mobile-more-card">
          <div class="flex items-center gap-1.5 px-2 py-1.5" :class="showMobileMoreTools ? 'border-b border-line-subtle bg-surface-2/40' : ''">
            <button type="button" class="btn btn-xs hit-target shrink-0" @click="goHome()" title="回到根目录" aria-label="回到根目录">
              <AppIcon :name="activeTarget === 'host' ? 'server' : 'home'" :size="14" />
            </button>
            <button
              type="button"
              class="btn btn-xs hit-target shrink-0 inline-flex items-center gap-1"
              :class="isCurrentFavorite ? '!border-warning/50 text-warning bg-warning/10' : 'text-fg-secondary'"
              :disabled="virtualRoot || loading || !!loadError"
              :aria-pressed="isCurrentFavorite ? 'true' : 'false'"
              @click="toggleCurrentFavorite()"
            >
              <AppIcon name="star" :size="13" />
              <span>{{ isCurrentFavorite ? '已收藏' : '收藏' }}</span>
            </button>
            <button v-if="!virtualRoot" type="button" class="btn btn-xs btn-primary hit-target shrink-0" :disabled="isReadOnly || uploadingCount > 0" @click="triggerUpload()">
              <AppIcon name="upload" :size="13" />
              <span>{{ uploadingCount > 0 ? '上传中…' : '上传' }}</span>
            </button>
            <button v-if="!virtualRoot" type="button" class="btn btn-xs hit-target shrink-0" :disabled="isReadOnly" title="新建文件夹" aria-label="新建文件夹" @click="openMkdir()">
              <AppIcon name="plus" :size="13" />
              <span class="hidden min-[380px]:inline">目录</span>
            </button>
            <CopyPathButton :path="currentPath" :disabled="virtualRoot || loading || !!loadError" variant="toolbar" :size="13" test-id="files-copy-path-mobile" />
            <button
              type="button"
              class="btn btn-ghost btn-xs hit-target shrink-0 ml-auto inline-flex items-center gap-1 text-fg-secondary"
              :class="showMobileMoreTools ? 'text-action-soft bg-action/10' : ''"
              data-testid="files-mobile-more-toggle"
              :aria-expanded="showMobileMoreTools ? 'true' : 'false'"
              aria-controls="files-mobile-more-tools"
              @click="toggleMobileMoreTools()"
            >
              <span>{{ showMobileMoreTools ? '收起' : '更多' }}</span>
              <AppIcon :name="showMobileMoreTools ? 'chevron-up' : 'chevron-down'" :size="14" />
            </button>
          </div>

          <div v-if="showMobileMoreTools" id="files-mobile-more-tools" class="flex flex-col gap-2.5 p-2.5 bg-surface-0/35" data-testid="files-mobile-more-tools">
            <input
              v-model="filterText"
              type="text"
              class="input w-full"
              placeholder="过滤当前目录…"
              aria-label="过滤当前目录"
              @compositionstart="onFilterCompositionStart()"
              @compositionend="onFilterCompositionEnd($event)"
            />
            <button
              type="button"
              class="btn btn-xs hit-target shrink-0 inline-flex items-center gap-1"
              :class="globalSearchOpen ? '!border-action/50 text-action-soft bg-action/10' : 'text-fg-secondary'"
              aria-label="跨目录搜索"
              :aria-expanded="globalSearchOpen ? 'true' : 'false'"
              aria-controls="files-search-panel"
              data-testid="files-global-search-toggle-mobile"
              @click="toggleGlobalSearch()"
            >
              <AppIcon name="search" :size="13" />
              <span>跨目录搜索</span>
            </button>

            <div class="flex flex-wrap items-center gap-1.5">
              <span v-if="isReadOnly" class="badge border-line-subtle bg-surface-2 text-fg-muted shrink-0" title="当前目录位于只读 (ro) 挂载点">只读 (RO)</span>
              <select
                class="input w-auto"
                :value="sortKey"
                aria-label="排序字段"
                @change="onSortSelectChange($event)"
              >
                <option value="name">按名称</option>
                <option value="size">按大小</option>
                <option value="modified">按时间</option>
              </select>
              <button type="button" class="btn btn-xs hit-target shrink-0" :title="sortAsc ? '升序，点击切换降序' : '降序，点击切换升序'" @click="toggleSort(sortKey)">
                {{ sortAsc ? '升序' : '降序' }}
              </button>
              <button
                type="button"
                class="btn btn-xs shrink-0"
                :class="showHidden ? 'text-fg-secondary' : '!border-action/40 text-action-soft'"
                title="切换显示隐藏文件（. 开头）"
                @click="toggleHidden()"
              >{{ showHidden ? '含隐藏' : '已隐藏.' }}</button>
            </div>

            <div class="flex flex-wrap items-center gap-1.5 pt-2 border-t border-line-subtle/60">
              <button type="button" class="btn btn-xs hit-target" :disabled="!directoryReady || virtualRoot || isRoot || loading || !!loadError || isDownloadingCurrent" @click="downloadCurrent()">{{ isDownloadingCurrent ? '打包中…' : '打包当前目录' }}</button>
              <button v-if="!virtualRoot" type="button" class="btn btn-xs hit-target" :disabled="isReadOnly" @click="openNewFile()"><AppIcon name="file" :size="14" /> 新建文件</button>
            </div>

            <div class="flex items-center gap-1.5 pt-2 border-t border-line-subtle/60 overflow-x-auto no-scrollbar">
              <div class="flex items-center gap-1 min-w-0 flex-1 overflow-x-auto no-scrollbar">
                <div
                  v-for="tab in tabs"
                  :key="'m-' + tab.id"
                  class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs border transition-colors shrink-0 cursor-pointer max-w-[10rem]"
                  :class="tab.id === activeTabId ? 'bg-action/15 text-action-soft border-action/40 font-medium' : 'bg-surface-1/60 text-fg-secondary border-transparent'"
                  :title="(tab.target === 'host' ? '[宿主] ' : '[容器] ') + tab.path"
                  @click="selectTab(tab.id)"
                >
                  <AppIcon :name="tab.target === 'host' ? 'server' : 'folder'" :size="12" class="shrink-0" />
                  <span class="font-mono truncate">{{ tab.label }}</span>
                  <button
                    v-if="tabs.length > 1"
                    type="button"
                    class="ml-0.5 text-fg-muted hover:text-danger rounded p-0.5 shrink-0"
                    title="关闭标签"
                    aria-label="关闭标签"
                    @click.stop="closeTab(tab.id)"
                  >
                    <AppIcon name="close" :size="12" />
                  </button>
                </div>
                <button
                  type="button"
                  class="btn btn-ghost btn-xs text-fg-secondary shrink-0"
                  title="新建路径标签"
                  aria-label="新建路径标签"
                  @click="openInNewTab(currentPath, activeTarget, true)"
                >
                  <AppIcon name="plus" :size="13" />
                </button>
              </div>
              <button
                type="button"
                class="btn btn-xs shrink-0 flex items-center gap-1 whitespace-nowrap"
                :class="persistTabs ? '!border-action/50 !text-action-soft bg-action/10' : 'text-fg-muted'"
                @click="togglePersistTabs()"
              >
                <AppIcon name="bookmark" :size="12" />
                <span>{{ persistTabs ? '记忆开' : '记忆关' }}</span>
              </button>
            </div>

            <div v-if="isPrivilegedContainer" class="flex items-center gap-1 pt-2 border-t border-line-subtle/60 text-xs">
              <button
                type="button"
                class="flex-1 min-w-0 h-8 px-2 rounded-md transition-colors flex items-center justify-center gap-1 font-medium"
                :class="activeTarget === 'container' ? 'bg-action/20 text-action-soft border border-action/40' : 'text-fg-secondary hover:text-fg-primary border border-line-subtle/60'"
                @click="switchTarget('container')"
                title="浏览当前容器内部文件"
              >
                <AppIcon name="box" :size="14" class="shrink-0" />
                <span class="truncate">当前容器</span>
              </button>
              <button
                type="button"
                class="flex-1 min-w-0 h-8 px-2 rounded-md transition-colors flex items-center justify-center gap-1 font-medium"
                :class="activeTarget === 'host' ? 'bg-warning/20 text-warning border border-warning/40 shadow-sm' : 'text-fg-secondary hover:text-fg-primary border border-line-subtle/60'"
                @click="switchTarget('host')"
                title="穿透至物理宿主机根文件系统 (nsenter)"
              >
                <AppIcon name="server" :size="14" class="shrink-0" />
                <span class="truncate">宿主主机 (nsenter穿透)</span>
              </button>
            </div>
          </div>
        </div>
      </div>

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

      <div v-if="loadError" class="panel !border-danger/40 bg-danger/5 text-danger text-xs px-4 py-3 flex items-center gap-3">
        <span>{{ loadError }}</span>
        <button type="button" class="btn btn-xs ml-auto" @click="load()">重试</button>
      </div>

      <div v-if="entries.length || loading || filterText" class="flex items-center justify-between gap-2 px-2.5 py-1 rounded-lg border border-line-subtle bg-surface-1/60 text-xs text-fg-muted min-w-0" data-testid="files-render-status">
        <span class="min-w-0 truncate tabular-nums" data-testid="files-render-count">
          <span class="hidden sm:inline">已渲染 </span>{{ renderedEntryCount }} / {{ totalEntryCount }} 项<span v-if="loadedEntryCount !== renderedEntryCount" data-testid="files-loaded-count"> · 已载 {{ loadedEntryCount }}</span>
        </span>
        <div class="flex items-center gap-1 shrink-0">
          <button v-if="hasMoreEntries" type="button" class="btn btn-ghost btn-xs text-action-soft" data-testid="files-load-more" @click="loadMoreEntries()">+ 更多</button>
          <button v-if="hasMoreEntries" type="button" class="btn btn-ghost btn-xs text-fg-secondary" data-testid="files-show-all" :title="'加载剩余全部 ' + remainingEntryCount + ' 项'" @click="showAllEntries()">全部</button>
          <button v-if="renderedEntryCount > 0" type="button" class="btn btn-ghost btn-xs text-fg-muted" data-testid="files-scroll-top" title="回到顶部" aria-label="回到顶部" @click="scrollListToTop()"><AppIcon name="arrowUp" :size="14" /><span class="hidden sm:inline ml-0.5">顶部</span></button>
        </div>
      </div>

      <FileClipboardBar
        :selected-count="selectedPaths.length"
        :has-clipboard="hasClipboard"
        :clipboard-count="clipboardCount"
        :clipboard-mode-text="clipboardModeText"
        :clipboard-source-dir="filesClipboard.sourceDirectory"
        :clipboard-target="filesClipboard.target"
        :can-paste="canPasteHere"
        :is-read-only="isReadOnly"
        :virtual-root="virtualRoot"
        :busy="fileOpsBusy"
        @copy="copySelected('copy')"
        @cut="copySelected('cut')"
        @move="moveSelected()"
        @compress="compressSelected()"
        @clear-selection="clearSelection()"
        @paste="pasteTo()"
        @clear-clipboard="clearFilesClipboard()"
      />

      <Teleport to="body">
        <div v-if="activeZone && dragBannerText" class="fixed bottom-6 left-1/2 -translate-x-1/2 z-toast pointer-events-none panel px-4 py-2 text-xs text-center font-medium shadow-2xl whitespace-nowrap max-w-[90vw] truncate" :class="activeZone.allowed ? 'text-action-soft !border-action/50 bg-surface-1' : 'text-danger !border-danger/50 bg-surface-1'" data-testid="files-drag-banner">{{ dragBannerText }}</div>
      </Teleport>
      <div ref="listViewportRef" class="panel list-viewport md:overflow-x-auto md:pb-0 transition-colors" :class="dragOver ? '!border-action ring-2 ring-action/30 bg-action/5' : ''" @scroll="onListScroll($event)" @dragenter="onDragEnter($event)" @dragover="onDragOver($event)" @dragleave="onDragLeave($event)" @drop="onDrop($event)">
        <table class="hidden md:table data-table min-w-[48rem]">
          <thead><tr>
            <th class="w-8 pr-0"><input v-if="!virtualRoot" type="checkbox" class="accent-action" :checked="allFilteredSelected" aria-label="全选" @change="toggleSelectAll()" /></th>
            <th class="cursor-pointer select-none" @click="toggleSort('name')">名称 <span v-if="sortKey==='name'" class="text-action-soft text-[0.65rem]">{{ sortAsc?'ASC':'DESC' }}</span></th>
            <th class="cursor-pointer select-none" @click="toggleSort('size')">大小 <span v-if="sortKey==='size'" class="text-action-soft text-[0.65rem]">{{ sortAsc?'ASC':'DESC' }}</span></th>
            <th class="cursor-pointer select-none" @click="toggleSort('modified')">修改时间 <span v-if="sortKey==='modified'" class="text-action-soft text-[0.65rem]">{{ sortAsc?'ASC':'DESC' }}</span></th>
            <th class="text-right">操作</th>
          </tr></thead>
          <tbody>
            <tr v-if="!filteredEntries.length && !loading && !loadError"><td colspan="5" class="text-fg-muted py-8 text-center">{{ filterText ? '没有匹配的文件或目录' : (dirName === '/' ? '根目录为空' : '此目录为空') }}</td></tr>
            <tr v-if="isVirtualized" :style="{ height: topPad + 'px' }" aria-hidden="true"><td colspan="5" class="!p-0 !border-0"></td></tr>
            <tr v-for="entry in visibleEntries" :key="entry.path"
                :data-entry-name="entry.name"
                :style="{ height: rowHeight + 'px' }"
                :draggable="!virtualRoot"
                class="transition cursor-pointer"
                :class="[focusedItem === entry.name ? 'bg-action/15 ring-1 ring-action-focus shadow-sm' : (isSelected(entry.path) ? 'bg-action/10' : 'hover:bg-action/5'), entry.isDirectory ? dnd.zoneClass('folder', 'folder:' + entry.path) : '']"
                @click="openEntry(entry)"
                @contextmenu.prevent="!virtualRoot && toggleRowMenu(entry, $event)"
                @dragstart="dnd.onRowDragStart(entry, $event)"
                @dragend="dnd.onRowDragEnd()"
                @dragover="entry.isDirectory && dnd.onZoneDragOver({ kind: 'folder', key: 'folder:' + entry.path, path: entry.path, target: activeTarget }, $event)"
                @dragleave="entry.isDirectory && dnd.onZoneDragLeave('folder:' + entry.path, $event)"
                @drop="entry.isDirectory && dnd.onZoneDrop({ kind: 'folder', key: 'folder:' + entry.path, path: entry.path, target: activeTarget }, $event)">
              <td class="w-8 pr-0" @click.stop>
                <input v-if="!virtualRoot" type="checkbox" class="accent-action cursor-pointer" :checked="isSelected(entry.path)" :aria-label="'选择 ' + entry.name" @change="toggleSelect(entry, $event.target.checked)" />
              </td>
              <td>
                <div class="flex items-center gap-1.5 min-w-0">
                  <AppIcon :name="entry._icon" :size="14" class="shrink-0" :class="entry.isDirectory ? 'text-warning' : 'text-fg-muted'" />
                  <span class="font-mono text-xs truncate" :class="entry.isDirectory ? 'text-action-soft' : 'text-fg-secondary'">{{ entry.name }}</span>
                  <span v-if="entry.isSymlink" class="badge !border-line-strong/40 text-fg-secondary !text-[0.6rem] !py-0 !px-1 shrink-0" title="符号链接">链接</span>
                </div>
              </td>
              <td class="text-xs text-fg-muted whitespace-nowrap">{{ entry.isDirectory ? '—' : entry._sizeText }}</td>
              <td class="text-xs text-fg-muted whitespace-nowrap">{{ entry._timeText }}</td>
              <td class="text-right whitespace-nowrap text-xs" @click.stop>
                <div class="inline-flex items-center gap-1.5">
                  <button v-if="entry.isDirectory" type="button" class="btn btn-xs" title="在新标签页打开此目录" @click="openInNewTab(entry.path, activeTarget)">新标签</button>
                  <button v-if="entry.isDirectory" type="button" class="btn btn-xs inline-flex items-center gap-1" :class="isEntryFavorite(entry) ? '!border-warning/50 text-warning' : ''" :title="isEntryFavorite(entry) ? '取消收藏此目录' : '收藏此目录路径'" @click="toggleEntryFavorite(entry)">
                    <AppIcon name="star" :size="12" />
                    <span>{{ isEntryFavorite(entry) ? '已收藏' : '收藏' }}</span>
                  </button>
                  <button v-if="entry.isDirectory" type="button" class="btn btn-xs" @click="openTerminal(entry.path)">在终端打开</button>
                  <button v-if="!entry.isDirectory" type="button" class="btn btn-xs" @click="openEntry(entry)">预览</button>
                  <button v-if="!virtualRoot" type="button" class="btn btn-xs" :disabled="downloadingPath === entry.path" @click="confirmAndDownload(entry)">{{ downloadingPath === entry.path ? '下载中…' : (entry.isDirectory ? '打包下载' : '下载') }}</button>
                  <button v-if="!virtualRoot" type="button" class="btn btn-xs" :data-testid="'files-row-more-' + entry.name" :aria-expanded="rowMenuPath === entry.path ? 'true' : 'false'" aria-haspopup="menu" @click="toggleRowMenu(entry, $event)">更多</button>
                </div>
              </td>
            </tr>
            <tr v-if="isVirtualized" :style="{ height: bottomPad + 'px' }" aria-hidden="true">
              <td colspan="5" class="!p-0 !border-0"></td>
            </tr>
          </tbody>
        </table>
        <!-- 移动端零横向滚动紧凑列表（两行卡片 + 行内展开操作） -->
        <div class="md:hidden divide-y divide-line-subtle/40" data-testid="files-mobile-list">
          <div v-if="!filteredEntries.length && !loading && !loadError" class="text-fg-muted py-8 text-center text-xs">{{ filterText ? '没有匹配的文件或目录' : (dirName === '/' ? '根目录为空' : '此目录为空') }}</div>
          <template v-for="entry in visibleEntries" :key="'m-' + entry.path">
            <div
              :data-entry-name="entry.name"
              class="px-2.5 py-2 flex items-center gap-2 transition cursor-pointer"
              :class="focusedItem === entry.name ? 'bg-action/15' : 'active:bg-action/10'"
              @click="openEntry(entry)"
            >
              <input v-if="!virtualRoot" type="checkbox" class="accent-action shrink-0" :checked="isSelected(entry.path)" :aria-label="'选择 ' + entry.name" @click.stop @change="toggleSelect(entry, $event.target.checked)" />
              <AppIcon :name="entry._icon" :size="16" class="shrink-0" :class="entry.isDirectory ? 'text-warning' : 'text-fg-muted'" />
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-1.5 min-w-0">
                  <span class="font-mono text-xs truncate" :class="entry.isDirectory ? 'text-action-soft' : 'text-fg-secondary'">{{ entry.name }}</span>
                  <span v-if="entry.isSymlink" class="badge border-line-strong/40 text-fg-secondary shrink-0">链接</span>
                </div>
                <div class="mt-0.5 flex items-center gap-2 text-xs text-fg-muted">
                  <span v-if="entry.isDirectory" class="text-warning">目录</span>
                  <span v-else>{{ entry._sizeText }}</span>
                  <span class="truncate">{{ entry._timeText }}</span>
                </div>
              </div>
              <button
                type="button"
                class="btn btn-xs hit-target shrink-0 inline-flex items-center gap-1 whitespace-nowrap"
                :aria-expanded="expandedEntryPath === entry.path ? 'true' : 'false'"
                :aria-label="'操作 ' + entry.name"
                @click.stop="toggleEntryActions(entry)"
              >
                <span>操作</span>
                <AppIcon :name="expandedEntryPath === entry.path ? 'chevron-up' : 'chevron-down'" :size="14" />
              </button>
            </div>
            <div v-if="expandedEntryPath === entry.path" class="px-2.5 pb-2.5 flex flex-wrap items-center gap-1.5 bg-surface-0/40" @click.stop>
              <button v-if="entry.isDirectory" type="button" class="btn btn-xs hit-target" @click="openInNewTab(entry.path, activeTarget)">新标签</button>
              <button v-if="entry.isDirectory" type="button" class="btn btn-xs hit-target inline-flex items-center gap-1" :class="isEntryFavorite(entry) ? '!border-warning/50 text-warning' : ''" @click="toggleEntryFavorite(entry)">
                <AppIcon name="star" :size="12" />
                <span>{{ isEntryFavorite(entry) ? '已收藏' : '收藏' }}</span>
              </button>
              <button v-if="entry.isDirectory" type="button" class="btn btn-xs hit-target" @click="openTerminal(entry.path)">在终端打开</button>
              <button v-if="!entry.isDirectory" type="button" class="btn btn-xs hit-target" @click="openEntry(entry)">预览</button>
              <button v-if="!virtualRoot" type="button" class="btn btn-xs hit-target" :disabled="downloadingPath === entry.path" @click="confirmAndDownload(entry)">{{ downloadingPath === entry.path ? '下载中…' : (entry.isDirectory ? '打包下载' : '下载') }}</button>
              <button v-if="!virtualRoot" type="button" class="btn btn-xs hit-target" @click="copySelected('copy', entry)">复制</button>
              <button v-if="!virtualRoot" type="button" class="btn btn-xs hit-target" :disabled="isReadOnly" @click="copySelected('cut', entry)">剪切</button>
              <button v-if="!virtualRoot" type="button" class="btn btn-xs hit-target" :disabled="isReadOnly" @click="moveSelected(entry)">移动到</button>
              <button v-if="!virtualRoot && entry.isDirectory && canPasteHere" type="button" class="btn btn-xs btn-primary hit-target" :disabled="isReadOnly" @click="pasteTo(entry.path)">粘贴到此</button>
              <button v-if="!virtualRoot" type="button" class="btn btn-xs hit-target" @click="openOpsModal('link', [entry])">链接</button>
              <button v-if="!virtualRoot" type="button" class="btn btn-xs hit-target" @click="compressSelected(entry)">压缩</button>
              <button v-if="!virtualRoot && isArchiveEntry(entry)" type="button" class="btn btn-xs btn-primary hit-target" @click="openOpsModal('extract', [entry])">解压</button>
              <button v-if="!virtualRoot" type="button" class="btn btn-xs hit-target" @click="openProperties(entry)">属性</button>
              <button v-if="!virtualRoot" type="button" class="btn btn-xs hit-target" :disabled="isReadOnly" @click="renameEntry(entry)">重命名</button>
              <button v-if="!virtualRoot" type="button" class="btn btn-xs btn-danger hit-target" :disabled="isReadOnly" @click="removeEntry(entry)">删除</button>
            </div>
          </template>
        </div>
      </div>

      <!-- 统一多类型文件预览弹窗 -->
      <FilePreviewModal
        :show="showPreview"
        :entry="previewEntry"
        :siblings="filteredEntries"
        :target="activeTarget"
        :is-read-only="isReadOnly"
        @close="closePreview()"
        @select-entry="onSelectPreviewEntry($event)"
        @transcode="onPreviewTranscode($event)"
        @saved="load()"
        @download="confirmAndDownload($event)"
      />

      <MobileBreadcrumbSheet
        :show="showMobileBreadcrumbs"
        :breadcrumbs="breadcrumbs"
        :current-path="currentPath"
        @close="showMobileBreadcrumbs = false"
        @navigate="onMobileBreadcrumbNavigate($event)"
        @edit-path="startEditPath()"
      />

      <!-- 移动端主操作 -->
      <Fab icon="plus" label="新建或上传" :disabled="virtualRoot || isReadOnly" @click="openActionSheet()" />

      <!-- 新建文件夹弹窗 -->
      <div v-if="showMkdir" class="fixed inset-0 z-sheet flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="新建文件夹">
        <div class="panel w-full max-w-sm p-5 max-h-[90vh] overflow-y-auto">
          <div class="flex items-center gap-2 mb-4">
            <h3 class="font-display text-base text-action-soft">新建文件夹</h3>
            <span v-if="activeTarget === 'host'" class="badge border-warning/50 text-warning !text-[0.65rem] ml-auto">宿主</span>
          </div>
          <input class="input font-mono" v-model="mkdirName" placeholder="文件夹名称" @keyup.enter="createMkdir()" />
          <div class="flex justify-end gap-2 mt-5">
            <button type="button" class="btn" @click="showMkdir = false">取消</button>
            <button type="button" class="btn btn-primary" @click="createMkdir()">创建</button>
          </div>
        </div>
      </div>

      <!-- 新建文件弹窗 -->
      <div v-if="showNewFile" class="fixed inset-0 z-sheet flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="新建文件">
        <div class="panel w-full max-w-sm p-5 max-h-[90vh] overflow-y-auto">
          <div class="flex items-center gap-2 mb-4">
            <h3 class="font-display text-base text-action-soft">新建文件</h3>
            <span v-if="activeTarget === 'host'" class="badge border-warning/50 text-warning !text-[0.65rem] ml-auto">宿主</span>
          </div>
          <input class="input font-mono" v-model="newFileName" placeholder="文件名，如 notes.md 或 .env" @keyup.enter="createNewFile()" />
          <div class="flex justify-end gap-2 mt-5">
            <button type="button" class="btn" @click="showNewFile = false">取消</button>
            <button type="button" class="btn btn-primary" @click="createNewFile()">创建</button>
          </div>
        </div>
      </div>

      <!-- 重命名弹窗 -->
      <div v-if="showRename" class="fixed inset-0 z-sheet flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="重命名">
        <div class="panel w-full max-w-sm p-5 max-h-[90vh] overflow-y-auto">
          <div class="flex items-center gap-2 mb-4">
            <h3 class="font-display text-base text-action-soft">重命名</h3>
            <span v-if="activeTarget === 'host'" class="badge border-warning/50 text-warning !text-[0.65rem] ml-auto">宿主</span>
          </div>
          <input class="input font-mono" v-model="renameName" placeholder="新名称" @keyup.enter="saveRename()" />
          <div class="flex justify-end gap-2 mt-5">
            <button type="button" class="btn" @click="showRename = false">取消</button>
            <button type="button" class="btn btn-primary" @click="saveRename()">重命名</button>
          </div>
        </div>
      </div>

      <FileRowMenu
        :show="!!rowMenuEntry"
        :entry="rowMenuEntry"
        :anchor-rect="rowMenuAnchor"
        :is-archive="isArchiveEntry(rowMenuEntry)"
        :is-read-only="isReadOnly"
        :virtual-root="virtualRoot"
        :can-paste-here="canPasteHere"
        @close="closeRowMenu()"
        @copy="copySelected('copy', $event)"
        @cut="copySelected('cut', $event)"
        @move="moveSelected($event)"
        @paste-into="pasteTo($event.path)"
        @link="openOpsModal('link', [$event])"
        @compress="compressSelected($event)"
        @extract="openOpsModal('extract', [$event])"
        @properties="openProperties($event)"
        @rename="renameEntry($event)"
        @remove="removeEntry($event)"
      />

      <FileOpsModals
        :show="opsModal.show"
        :kind="opsModal.kind"
        :target="activeTarget"
        :current-path="currentPath"
        :items="opsModal.items"
        :favorites="favorites"
        :conflict="fileConflict"
        :busy="fileOpsBusy"
        :is-read-only="isReadOnly"
        @close="closeOpsModal()"
        @move="onMoveSubmitted($event)"
        @link="onLinkSubmitted($event)"
        @extract="onExtractSubmitted($event)"
        @compress="onCompressSubmitted($event)"
        @resolve-conflict="resolveConflictChoice($event)"
      />

      <FilePropertiesModal
        :show="propertiesModal.show"
        :entry="propertiesModal.entry"
        :target="activeTarget"
        :is-read-only="isReadOnly"
        @close="closeProperties()"
        @updated="load()"
        @open-disk-explorer="openDiskExplorer($event)"
      />

      <input type="file" multiple ref="uploadInput" class="hidden" @change="onUpload($event)" />
    </div>
  `,
});
