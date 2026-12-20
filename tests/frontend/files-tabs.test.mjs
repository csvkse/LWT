import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { test } from 'node:test';
import {
  computed,
  defineComponent,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
  watch,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/vendor/vue.esm-browser.prod.js';

const viewUrl = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/views/FilesView.js', import.meta.url);

const stubComponent = (name) => defineComponent({ name, template: '<div></div>' });

async function loadView() {
  const source = await readFile(viewUrl, 'utf8');
  const route = { query: {} };
  const router = { calls: [], replace(location) { this.calls.push(location); } };
  const requests = [];
  const context = vm.createContext({});
  const view = new vm.SourceTextModule(source, { context });

  const api = new Proxy({}, {
    get: () => new Proxy({}, { get: () => '/api/stub' }),
  });

  const exportsByModule = {
    vue: {
      computed,
      defineComponent,
      nextTick,
      onBeforeUnmount,
      onMounted,
      ref,
      shallowRef,
      watch,
    },
    'vue-router': {
      useRoute: () => route,
      useRouter: () => router,
    },
    '../api/client.js': {
      http: async (url, options = {}) => {
        const path = options.params?.path || '/';
        requests.push({ url, options });
        return {
          ok: true,
          data: { path, entries: [], isRoot: path === '/', isVirtualRoot: false, isReadOnly: false },
        };
      },
      httpUpload: async () => ({ ok: true }),
      httpDownload: async () => {},
      readUiStorage: (_key, fallback = null) => fallback,
      writeUiStorage: () => true,
    },
    '../config.js': { API: api },
    '../store/modal.js': { openConfirm() {} },
    '../store/toast.js': { toast: { info() {}, success() {}, error() {} } },
    '../utils/filePaths.js': {
      buildFileBreadcrumbs: (path) => [{ name: '/', path: '/' }, { name: path, path }],
      shouldShowBreadcrumbSeparator: (crumbs, i) => i > 0 && !String(crumbs[i - 1]?.name ?? '').endsWith('/'),
    },
    '../utils/fileListWindow.js': {
      FILE_LIST_WINDOW_DEFAULTS: {
        initialCount: 120, batchSize: 120, overscan: 12, rowHeight: 40, virtualThreshold: 80, searchDebounceMs: 150,
      },
      createSearchDebouncer: () => ({
        schedule() {}, cancel() {}, flush() {}, compositionStart() {}, compositionEnd() {},
      }),
      createFileListWindow: () => {
        let total = 0;
        let limit = 0;
        let scrollTop = 0;
        const snap = () => ({
          total, renderedLimit: limit, start: 0, end: limit, topPad: 0, bottomPad: 0,
          hasMore: limit < total, remaining: Math.max(0, total - limit), isVirtualized: false, atBottom: false,
        });
        return {
          snapshot: snap,
          reset(nextTotal = total) { total = Number(nextTotal) || 0; limit = Math.min(total, 120); scrollTop = 0; return snap(); },
          onScroll(params = {}) { if (params.scrollTop !== undefined) scrollTop = params.scrollTop; return snap(); },
          appendBatch() { limit = Math.min(total, limit + 120); return snap(); },
          showAll() { limit = total; return snap(); },
          ensureLoaded(index) { limit = Math.min(total, Math.max(limit, (Number(index) || 0) + 1)); return snap(); },
          jumpTop() { scrollTop = 0; return snap(); },
          setScroll(nextTop) { scrollTop = nextTop; return snap(); },
          slice(list) { return (list || []).slice(0, limit); },
        };
      },
    },
    '../components/FilePreviewModal.js': { default: stubComponent('FilePreviewModal') },
    '../components/FileFavoritesBar.js': { default: stubComponent('FileFavoritesBar') },
    '../components/files/MobileBreadcrumbSheet.js': { default: stubComponent('MobileBreadcrumbSheet') },
    '../components/AppIcon.js': { default: stubComponent('AppIcon') },
    '../components/Fab.js': { default: stubComponent('Fab') },
    '../components/PageHeader.js': { default: stubComponent('PageHeader') },
    '../store/fileFavorites.js': {
      addFavorite: (list, path) => [...list, { path, alias: path }],
      createFavoritesPersister: () => ({ save() {}, sync() {} }),
      defaultAliasForPath: (path) => path,
      isFavoritePath: () => false,
      normalizeFavoritePath: (path) => path,
      loadFavorites: () => [],
      moveFavorite: (list) => list,
      pinFavorite: (list) => list,
      removeFavorite: (list) => list,
      renameFavorite: (list) => list,
      renameFavoriteGroup: (list) => list,
      reorderFavorite: (list) => list,
      setFavoriteGroup: (list) => list,
      dissolveFavoriteGroup: (list) => list,
      saveFavorites: (list) => list,
      syncFavoritesFromServer: async () => [],
      toggleFavorite: (list, path) => [...list, { path, alias: path }],
    },
    '../store/sheet.js': { openSheet() {} },
    '../utils/format.js': { formatTime: (v) => (v ? String(v) : '—') },
    '../components/files/FileOpsModals.js': { default: { name: 'FileOpsModals' } },
    '../components/files/FilePropertiesModal.js': { default: { name: 'FilePropertiesModal' } },
    '../components/files/FileClipboardBar.js': { default: { name: 'FileClipboardBar' } },
    '../components/files/FileRowMenu.js': { default: { name: 'FileRowMenu' } },
    '../components/files/CopyPathButton.js': { default: { name: 'CopyPathButton' } },
    '../composables/useFileOps.js': {
      useFileOps: () => ({
        opModal: { value: null }, propsModal: { value: null },
        canPaste: { value: false }, pasteInto: async () => {},
        openOpsModal() {}, closeOpsModal() {}, openPropsModal() {}, closePropsModal() {},
        copySelected() {}, cutSelected() {}, deleteSelected() {},
      }),
      isArchiveName: () => false,
      joinRemotePath: (a, b) => `${a}/${b}`.replace(/\/+/g, '/'),
    },
    '../store/filesClipboard.js': {
      filesClipboard: { paths: [], mode: 'copy', sourceTarget: null, sourceDir: '' },
      setFilesClipboard() {}, clearFilesClipboard() {},
      canPasteToTarget: () => false, clipboardModeLabel: () => '',
    },
    '../composables/useFilesDragDrop.js': {
      useFilesDragDrop: () => ({
        dragging: { value: false }, dropTarget: { value: '' },
        onDragStart() {}, onDragOver() {}, onDragLeave() {}, onDrop() {}, onDragEnd() {},
      }),
    },
  };

  await view.link((specifier) => {
    const values = exportsByModule[specifier];
    assert.ok(values, `Unexpected dependency: ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    }, { context });
  });
  await view.evaluate();

  const state = view.namespace.default.setup();
  return { source, state, requests, router };
}

function plusButtonClickExpression(source) {
  const marker = source.indexOf('aria-label="新建路径标签"');
  assert.ok(marker > 0, '新增标签按钮必须存在 aria-label="新建路径标签"');
  const start = source.lastIndexOf('<button', marker);
  const end = source.indexOf('>', marker);
  const tag = source.slice(start, end + 1);
  const match = tag.match(/@click="([^"]+)"/);
  assert.ok(match, '新增标签按钮必须绑定 @click 事件');
  return match[1];
}

async function triggerPlusClick(source, state) {
  const expression = plusButtonClickExpression(source);
  const evalContext = {};
  for (const [key, value] of Object.entries(state)) {
    evalContext[key] = value && typeof value === 'object' && '__v_isRef' in value ? value.value : value;
  }
  const result = vm.runInNewContext(expression, evalContext);
  await result;
  await nextTick();
}

test('FTAB-01: 点击 + 按钮在当前路径与活动标签相同时仍新增标签并切换', async () => {
  const { source, state } = await loadView();
  assert.equal(state.tabs.value.length, 1);
  const originalTab = state.tabs.value[0];

  await triggerPlusClick(source, state);

  assert.equal(state.tabs.value.length, 2, '+ 按钮必须创建新标签，不能复用已有同路径标签');
  const activeTab = state.tabs.value.find((tab) => tab.id === state.activeTabId.value);
  assert.ok(activeTab, '新标签必须成为活动标签');
  assert.notEqual(activeTab.id, originalTab.id);
  assert.equal(activeTab.path, '/');
  assert.equal(activeTab.target, 'container');
  assert.equal(state.tabs.value[0].id, originalTab.id, '原标签必须保留');
});

test('FTAB-02: 从子目录点击 + 按钮新增同路径独立标签并保持原标签状态', async () => {
  const { source, state } = await loadView();
  await state.goPath('/data/logs');
  assert.equal(state.currentPath.value, '/data/logs');
  assert.equal(state.tabs.value.length, 1);
  const originalId = state.tabs.value[0].id;

  await triggerPlusClick(source, state);

  assert.equal(state.tabs.value.length, 2);
  assert.notEqual(state.activeTabId.value, originalId);
  const activeTab = state.tabs.value.find((tab) => tab.id === state.activeTabId.value);
  assert.equal(activeTab.path, '/data/logs');
  assert.equal(activeTab.label, 'logs');
  assert.equal(state.tabs.value[0].id, originalId);
  assert.equal(state.tabs.value[0].path, '/data/logs');
});

test('FTAB-03: 目录“新标签”去重路径、标签切换与关闭行为不受影响', async () => {
  const { state } = await loadView();
  await state.openInNewTab('/srv', 'container');
  assert.equal(state.tabs.value.length, 2);
  const srvTabId = state.activeTabId.value;

  await state.openInNewTab('/srv', 'container');
  assert.equal(state.tabs.value.length, 2, '同路径同目标打开应复用已有标签');
  assert.equal(state.activeTabId.value, srvTabId);

  await state.selectTab(state.tabs.value[0].id);
  assert.equal(state.activeTabId.value, state.tabs.value[0].id);
  assert.equal(state.currentPath.value, '/');

  await state.closeTab(state.tabs.value[0].id);
  assert.equal(state.tabs.value.length, 1);
  assert.equal(state.tabs.value[0].id, srvTabId);
  assert.equal(state.activeTabId.value, srvTabId, '关闭活动标签后应切换到剩余标签');
  assert.equal(state.currentPath.value, '/srv');
});
