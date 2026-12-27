import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { test } from 'node:test';

import {
  ArchiveFilterStrategy,
  filterPlugins,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/pluginFilterStrategies.js';
import {
  PLUGIN_GOVERNANCE_STATE,
  resolvePluginCapabilities,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/pluginCapabilities.js';
import {
  PLUGIN_BATCH_EXTRA_OPTIONS,
  executePluginBatchAction,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/pluginBatchActions.js';

const appRoot = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/', import.meta.url);
const prefsUrl = new URL('store/pluginPrefs.js', appRoot);
const bridgeUrl = new URL('utils/syncBridge.js', appRoot);

const mockPlugins = [
  { id: 'alpha', name: 'Alpha 网关', profile: 0, state: 2, manifest: { category: 'Gateway', description: '边界网关' } },
  { id: 'beta', name: 'Beta 工具', profile: 1, state: 0, manifest: { category: 'Ops', description: '运维脚本' } },
  { id: 'gamma', name: 'Gamma 服务', profile: 0, state: 0, manifest: { category: 'Backend', description: '后端服务' } },
];

function wait(ms = 10) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function syntheticModule(name, values, context) {
  return new vm.SyntheticModule(Object.keys(values), function () {
    for (const [key, value] of Object.entries(values)) this.setExport(key, value);
  }, { identifier: name, context });
}

function createStorage(initial = {}) {
  const data = new Map();
  for (const [key, value] of Object.entries(initial)) {
    data.set(key, typeof value === 'string' ? value : JSON.stringify(value));
  }
  return {
    data,
    readUiStorage(key, fallback = null) {
      if (!data.has(key)) return fallback;
      try {
        return JSON.parse(data.get(key));
      } catch {
        return fallback;
      }
    },
    writeUiStorage(key, value) {
      data.set(key, JSON.stringify(value));
      return true;
    },
    removeUiStorage(key) {
      data.delete(key);
      return true;
    },
    get(key) {
      return data.has(key) ? JSON.parse(data.get(key)) : undefined;
    },
    has(key) {
      return data.has(key);
    },
  };
}

function createBroadcastHub() {
  const channels = new Map();
  class FakeBroadcastChannel {
    constructor(name) {
      this.name = name;
      this.onmessage = null;
      this.listeners = new Set();
      this.closed = false;
      if (!channels.has(name)) channels.set(name, new Set());
      channels.get(name).add(this);
    }
    addEventListener(type, fn) {
      if (type === 'message') this.listeners.add(fn);
    }
    removeEventListener(type, fn) {
      if (type === 'message') this.listeners.delete(fn);
    }
    postMessage(data) {
      const peers = [...(channels.get(this.name) || [])].filter((peer) => peer !== this && !peer.closed);
      queueMicrotask(() => {
        for (const peer of peers) {
          const event = { data };
          if (typeof peer.onmessage === 'function') peer.onmessage(event);
          for (const fn of [...peer.listeners]) fn(event);
        }
      });
    }
    close() {
      this.closed = true;
      channels.get(this.name)?.delete(this);
    }
  }
  return { channels, FakeBroadcastChannel };
}

function createMockServer(config = {}) {
  const base = { groups: [], pluginPrefs: [], uiPrefs: {}, ...(config.bundle || {}) };
  const state = {
    bundle: JSON.parse(JSON.stringify(base)),
    puts: [],
    uiPuts: [],
    gets: 0,
    active: 0,
    maxActive: 0,
  };
  const failPreference = config.failPreference || (() => false);
  const failUi = config.failUi || (() => false);
  const putDelay = config.putDelay || null;
  const getResponse = config.getResponse || null;

  async function http(url, options = {}) {
    const method = options.method || 'GET';
    if (url === '/Plugins/Preferences' && method === 'GET') {
      state.gets++;
      if (getResponse) return await getResponse(state, state.gets);
      return { ok: true, data: JSON.parse(JSON.stringify(state.bundle)) };
    }
    if (method === 'PUT' && /\/Preference$/.test(url)) {
      const id = decodeURIComponent(url.split('/')[2]);
      const body = JSON.parse(JSON.stringify(options.body || {}));
      state.puts.push({ id, body });
      state.active++;
      state.maxActive = Math.max(state.maxActive, state.active);
      try {
        if (putDelay) await putDelay(id, state);
        if (failPreference(id, body, state)) {
          return { ok: false, status: 500, message: `fail-${id}`, data: null };
        }
        let existing = state.bundle.pluginPrefs.find((p) => p.pluginId === id);
        if (!existing) {
          existing = { pluginId: id };
          state.bundle.pluginPrefs.push(existing);
        }
        existing.isArchived = Boolean(body.isArchived);
        return { ok: true, data: { ...existing, pluginId: id } };
      } finally {
        state.active--;
      }
    }
    if (method === 'PUT' && url === '/Plugins/Preferences/Ui') {
      const body = JSON.parse(JSON.stringify(options.body || {}));
      state.uiPuts.push(body);
      if (failUi(body, state)) return { ok: false, status: 500, message: 'ui-fail', data: null };
      state.bundle.uiPrefs[body.key] = body.value;
      return { ok: true, data: {} };
    }
    return { ok: false, status: 404, message: `unexpected ${method} ${url}`, data: null };
  }
  return { state, http };
}

async function loadPrefsStore({ initialStorage = {}, server, broadcastHub = null } = {}) {
  const storage = createStorage(initialStorage);
  const context = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    ...(broadcastHub ? { BroadcastChannel: broadcastHub.FakeBroadcastChannel } : {}),
  });
  const bridgeModule = new vm.SourceTextModule(await readFile(bridgeUrl, 'utf8'), { context, identifier: 'syncBridge' });
  const prefsModule = new vm.SourceTextModule(await readFile(prefsUrl, 'utf8'), { context, identifier: 'pluginPrefs' });
  const dependencies = {
    vue: { reactive: (obj) => obj },
    '../api/client.js': {
      readUiStorage: storage.readUiStorage,
      writeUiStorage: storage.writeUiStorage,
      removeUiStorage: storage.removeUiStorage,
      http: server.http,
    },
    '../config.js': {
      API: {
        plugins: {
          preferences: '/Plugins/Preferences',
          uiPreference: '/Plugins/Preferences/Ui',
          pluginPreference: (id) => `/Plugins/${id}/Preference`,
        },
      },
    },
    './auth.js': { auth: { authenticated: true } },
    './shortcuts.js': { applyShortcutsFromUiPrefs: () => false },
    '../utils/syncBridge.js': bridgeModule,
  };
  await prefsModule.link((specifier) => {
    if (specifier === '../utils/syncBridge.js') return bridgeModule;
    const values = dependencies[specifier];
    assert.ok(values, `Unexpected dependency: ${specifier}`);
    return syntheticModule(specifier, values, context);
  });
  await bridgeModule.evaluate();
  await prefsModule.evaluate();
  return { ns: prefsModule.namespace, bridge: bridgeModule.namespace, storage, context };
}

test('ARCHIVE-01: 归档/恢复通过 PUT 写入后端、更新缓存并标记迁移', async () => {
  const server = createMockServer();
  const { ns, storage } = await loadPrefsStore({ server });
  await ns.loadPluginPreferences();

  const archived = await ns.archivePlugin('alpha');
  assert.deepEqual({ ok: archived.ok, changed: archived.changed, failed: archived.failed }, { ok: true, changed: 1, failed: 0 });
  assert.deepEqual(server.state.puts, [{ id: 'alpha', body: { isArchived: true } }]);
  assert.deepEqual([...ns.pluginPrefsStore.archivedIds], ['alpha']);
  assert.equal(ns.isPluginArchived('alpha'), true);
  assert.deepEqual(storage.get(ns.PLUGIN_PREFS_CACHE_KEY).archivedIds, ['alpha']);
  assert.deepEqual(server.state.uiPuts, [{ key: 'plugins.archive.migrated', value: 'true' }]);

  const duplicate = await ns.archivePlugin('alpha');
  assert.equal(duplicate.changed, 0, '重复归档不应重复写入后端');
  assert.equal(server.state.puts.length, 1);

  const restored = await ns.unarchivePlugin('alpha');
  assert.deepEqual({ ok: restored.ok, changed: restored.changed }, { ok: true, changed: 1 });
  assert.deepEqual(server.state.puts[1], { id: 'alpha', body: { isArchived: false } });
  assert.deepEqual([...ns.pluginPrefsStore.archivedIds], []);
  assert.deepEqual(storage.get(ns.PLUGIN_PREFS_CACHE_KEY).archivedIds, []);
  assert.equal(server.state.uiPuts.length, 1, '迁移标记已写入后不再重复提交');
});

test('ARCHIVE-02: 后端 bundle 派生 archivedIds 并刷新缓存首屏呈现', async () => {
  const server = createMockServer({
    bundle: {
      pluginPrefs: [
        { pluginId: 'alpha', isArchived: true },
        { pluginId: 'beta', isArchived: false },
        { pluginId: 'gamma', isArchived: true },
      ],
      uiPrefs: { 'plugins.archive.migrated': 'true', 'plugins.viewMode': 'list' },
    },
  });
  const { ns, storage } = await loadPrefsStore({
    server,
    initialStorage: {
      [ 'lwt_plugin_prefs_cache_v2' ]: { archivedIds: ['stale'], uiPrefs: { 'plugins.viewMode': 'compact' } },
    },
  });
  assert.deepEqual([...ns.pluginPrefsStore.archivedIds], ['stale']);
  assert.equal(ns.pluginPrefsStore.uiPrefs.viewMode, 'compact');

  await ns.loadPluginPreferences();
  assert.deepEqual([...ns.pluginPrefsStore.archivedIds], ['alpha', 'gamma']);
  assert.equal(ns.pluginPrefsStore.uiPrefs.viewMode, 'list');
  assert.deepEqual(storage.get(ns.PLUGIN_PREFS_CACHE_KEY).archivedIds, ['alpha', 'gamma']);
});

test('ARCHIVE-03: 加载在途期间收到 force=true 时在当前请求结束后补拉最新数据', async () => {
  let resolveFirst;
  const firstResponse = new Promise((resolve) => { resolveFirst = resolve; });
  const server = createMockServer({
    getResponse(state, count) {
      if (count === 1) return firstResponse;
      return {
        ok: true,
        data: {
          groups: [],
          pluginPrefs: [{ pluginId: 'beta', isArchived: true }],
          uiPrefs: { 'plugins.archive.migrated': 'true' },
        },
      };
    },
  });
  const { ns } = await loadPrefsStore({ server });
  const pending = ns.loadPluginPreferences();
  assert.equal(server.state.gets, 1);
  await ns.loadPluginPreferences(true);
  await ns.loadPluginPreferences(true);
  resolveFirst({
    ok: true,
    data: {
      groups: [],
      pluginPrefs: [{ pluginId: 'alpha', isArchived: true }],
      uiPrefs: { 'plugins.archive.migrated': 'true' },
    },
  });
  await pending;
  assert.equal(server.state.gets, 2, 'pendingForce 必须在首个请求结束后补拉一次');
  assert.deepEqual([...ns.pluginPrefsStore.archivedIds], ['beta']);
});

test('ARCHIVE-04: 批量归档/恢复失败时乐观回滚并返回失败信息，并发上限 6', async () => {
  const server = createMockServer({
    failPreference: (id) => id === 'beta' || id === 'gamma',
    putDelay: () => wait(5),
  });
  const { ns, storage } = await loadPrefsStore({ server });
  await ns.loadPluginPreferences();

  const res = await ns.archivePlugins(['alpha', 'beta', 'gamma']);
  assert.equal(res.ok, false);
  assert.equal(res.changed, 1);
  assert.equal(res.failed, 2);
  assert.deepEqual([...res.failedIds].sort(), ['beta', 'gamma']);
  assert.match(res.error, /fail-beta/);
  assert.deepEqual([...ns.pluginPrefsStore.archivedIds], ['alpha']);
  assert.deepEqual(storage.get(ns.PLUGIN_PREFS_CACHE_KEY).archivedIds, ['alpha']);

  const singleFail = await ns.archivePlugin('beta');
  assert.equal(singleFail.ok, false);
  assert.deepEqual([...ns.pluginPrefsStore.archivedIds], ['alpha']);

  const many = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'];
  const batchRes = await ns.archivePlugins(many);
  assert.equal(batchRes.ok, true);
  assert.equal(batchRes.changed, 8);
  assert.equal(server.state.maxActive, 6, '批量 PUT 并发不得超过 6');

  server.state.puts.length = 0;
  let failGamma = true;
  const restoreFail = createMockServer({
    failPreference: (id) => failGamma && id === 'gamma',
    bundle: {
      pluginPrefs: [
        { pluginId: 'alpha', isArchived: true },
        { pluginId: 'gamma', isArchived: true },
      ],
    },
  });
  const tab = await loadPrefsStore({ server: restoreFail });
  await tab.ns.loadPluginPreferences();
  const unarchiveRes = await tab.ns.batchUnarchivePlugins(['alpha', 'gamma']);
  assert.equal(unarchiveRes.ok, false);
  assert.equal(unarchiveRes.changed, 1);
  assert.deepEqual([...unarchiveRes.failedIds], ['gamma']);
  assert.deepEqual([...tab.ns.pluginPrefsStore.archivedIds], ['gamma']);

  failGamma = false;
  const allRes = await tab.ns.unarchiveAllPlugins();
  assert.equal(allRes.ok, true);
  assert.equal(allRes.changed, 1);
  assert.deepEqual([...tab.ns.pluginPrefsStore.archivedIds], []);
});

test('ARCHIVE-05: 首次迁移将旧本地归档列表逐条写入后端并清理旧键', async () => {
  const server = createMockServer();
  const { ns, storage } = await loadPrefsStore({
    server,
    initialStorage: { lwt_plugin_archive_ids: ['alpha', 'beta'] },
  });
  assert.deepEqual([...ns.pluginPrefsStore.archivedIds], ['alpha', 'beta']);

  await ns.loadPluginPreferences();
  assert.deepEqual(server.state.puts.map((p) => p.id).sort(), ['alpha', 'beta']);
  assert.ok(server.state.puts.every((p) => p.body.isArchived === true));
  assert.deepEqual(server.state.uiPuts, [{ key: 'plugins.archive.migrated', value: 'true' }]);
  assert.equal(storage.has('lwt_plugin_archive_ids'), false);
  assert.deepEqual([...ns.pluginPrefsStore.archivedIds], ['alpha', 'beta']);
  assert.deepEqual(storage.get(ns.PLUGIN_PREFS_CACHE_KEY).archivedIds, ['alpha', 'beta']);
});

test('ARCHIVE-06: 首次迁移部分失败时保留未成功项且不写迁移标记', async () => {
  const server = createMockServer({ failPreference: (id) => id === 'beta' });
  const { ns, storage } = await loadPrefsStore({
    server,
    initialStorage: { lwt_plugin_archive_ids: ['alpha', 'beta'] },
  });
  await ns.loadPluginPreferences();
  assert.deepEqual([...ns.pluginPrefsStore.archivedIds], ['alpha']);
  assert.deepEqual(storage.get('lwt_plugin_archive_ids'), ['beta']);
  assert.equal(server.state.uiPuts.length, 0, '部分失败不应写入迁移标记');
  assert.deepEqual(storage.get(ns.PLUGIN_PREFS_CACHE_KEY).archivedIds, ['alpha']);
});

test('ARCHIVE-07: 服务端已迁移或已有归档时服务端胜出并清理旧本地数据', async () => {
  const migratedServer = createMockServer({
    bundle: { uiPrefs: { 'plugins.archive.migrated': 'true' } },
  });
  const migratedTab = await loadPrefsStore({
    server: migratedServer,
    initialStorage: { lwt_plugin_archive_ids: ['alpha'] },
  });
  await migratedTab.ns.loadPluginPreferences();
  assert.deepEqual([...migratedTab.ns.pluginPrefsStore.archivedIds], []);
  assert.equal(migratedTab.storage.has('lwt_plugin_archive_ids'), false);
  assert.equal(migratedServer.state.puts.length, 0);
  assert.equal(migratedServer.state.uiPuts.length, 0);

  const serverArchived = createMockServer({
    bundle: { pluginPrefs: [{ pluginId: 'beta', isArchived: true }] },
  });
  const archivedTab = await loadPrefsStore({
    server: serverArchived,
    initialStorage: { lwt_plugin_archive_ids: ['alpha'] },
  });
  await archivedTab.ns.loadPluginPreferences();
  assert.deepEqual([...archivedTab.ns.pluginPrefsStore.archivedIds], ['beta']);
  assert.equal(archivedTab.storage.has('lwt_plugin_archive_ids'), false);
  assert.equal(serverArchived.state.puts.length, 0, '旧本地数据必须被忽略，不能覆盖服务端');
});

test('ARCHIVE-08: BroadcastChannel 跨标签广播触发另一标签刷新且本标签不自触发', async () => {
  const hub = createBroadcastHub();
  const server = createMockServer();
  const tab1 = await loadPrefsStore({ server, broadcastHub: hub });
  const tab2 = await loadPrefsStore({ server, broadcastHub: hub });
  await tab1.ns.loadPluginPreferences();
  await tab2.ns.loadPluginPreferences();
  assert.equal(server.state.gets, 2);

  await tab1.ns.archivePlugin('alpha');
  await wait(20);
  assert.equal(server.state.gets, 3, '仅另一标签页触发一次刷新');
  assert.deepEqual([...tab2.ns.pluginPrefsStore.archivedIds], ['alpha']);
  assert.deepEqual([...tab1.ns.pluginPrefsStore.archivedIds], ['alpha']);
});

test('ARCHIVE-09: registerSyncTransport 预留扩展点可接收未来 SSE 推送并触发刷新', async () => {
  const server = createMockServer();
  const { ns, bridge } = await loadPrefsStore({ server });
  await ns.loadPluginPreferences();
  assert.equal(server.state.gets, 1);

  let transportHandler = null;
  let unsubscribed = false;
  const published = [];
  const unregister = bridge.registerSyncTransport({
    subscribe(handler) {
      transportHandler = handler;
      return () => { unsubscribed = true; };
    },
    publish(event) {
      published.push(event);
    },
    dispose() {},
  });
  assert.equal(typeof transportHandler, 'function');

  server.state.bundle.pluginPrefs.push({ pluginId: 'beta', isArchived: true });
  transportHandler({
    topic: 'plugin.preferences',
    action: 'update',
    entityId: 'beta',
    ts: Date.now(),
    sourceId: 'sse-server',
  });
  await wait(10);
  assert.equal(server.state.gets, 2, 'SSE 推送事件应触发强制刷新');
  assert.deepEqual([...ns.pluginPrefsStore.archivedIds], ['beta']);

  const event = bridge.publishSyncEvent('plugin.preferences', { action: 'archive', entityId: 'gamma' });
  assert.equal(event.topic, 'plugin.preferences');
  assert.equal(event.action, 'archive');
  assert.equal(event.entityId, 'gamma');
  assert.equal(typeof event.ts, 'number');
  assert.equal(typeof event.sourceId, 'string');
  assert.equal(published.length, 1);
  await wait(10);
  assert.equal(server.state.gets, 2, '本标签 publish 不得触发自身刷新');

  unregister();
  assert.equal(unsubscribed, true);
});

test('ARCHIVE-10: 主列表默认隐藏已归档插件，归档中心仅展示已归档插件并支持搜索', () => {
  const archivedIds = ['beta'];

  const active = filterPlugins(mockPlugins, { archivedIds });
  assert.deepEqual(active.map((p) => p.id).sort(), ['alpha', 'gamma']);

  const archived = filterPlugins(mockPlugins, { archivedIds, archiveMode: 'archived' });
  assert.deepEqual(archived.map((p) => p.id), ['beta']);

  const searched = filterPlugins(mockPlugins, { archivedIds, archiveMode: 'archived', keyword: '运维' });
  assert.deepEqual(searched.map((p) => p.id), ['beta']);

  const noMatch = filterPlugins(mockPlugins, { archivedIds, archiveMode: 'archived', keyword: '后端' });
  assert.equal(noMatch.length, 0);

  const all = filterPlugins(mockPlugins, { archivedIds, archiveMode: 'all' });
  assert.deepEqual(all.map((p) => p.id).sort(), ['alpha', 'beta', 'gamma']);
});

test('ARCHIVE-11: ArchiveFilterStrategy 在缺省上下文下保持向后兼容', () => {
  const strategy = new ArchiveFilterStrategy();
  assert.equal(strategy.apply(mockPlugins[0], undefined), true);
  assert.equal(strategy.apply(mockPlugins[0], { archivedIds: ['alpha'] }), false);
  assert.equal(strategy.apply(mockPlugins[0], { archivedIds: ['alpha'], archiveMode: 'archived' }), true);
  assert.equal(strategy.apply(mockPlugins[1], { archivedIds: ['alpha'], archiveMode: 'archived' }), false);
});

async function loadPluginsViewModule({ archived = [], httpImpl } = {}) {
  const archivedIds = new Set(archived);
  const calls = [];
  const toastMessages = [];
  const toast = {
    info: (m) => toastMessages.push({ kind: 'info', message: m }),
    success: (m) => toastMessages.push({ kind: 'success', message: m }),
    error: (m) => toastMessages.push({ kind: 'error', message: m }),
    warning: (m) => toastMessages.push({ kind: 'warning', message: m }),
  };
  const pluginPrefsStore = {
    archivedIds: [...archivedIds],
    prefsMap: {},
    uiPrefs: { sortMode: 'default', viewMode: 'card', headerMode: 'compact', groupByCustom: false },
    groups: [],
  };
  const pluginPrefs = {
    pluginPrefsStore,
    loadPluginPreferences: async () => {},
    setUiPreference: async () => true,
    updatePluginPreference: async () => ({ ok: true }),
    togglePluginFavorite: async () => ({ ok: true }),
    trackPluginUsage: () => {},
    batchAssignPluginGroup: async () => ({ updated: 0, failed: 0, skipped: 0 }),
    isPluginArchived: (id) => archivedIds.has(id),
    archivePlugin: async (id) => {
      archivedIds.add(id);
      pluginPrefsStore.archivedIds = [...archivedIds];
      calls.push({ type: 'archive', id });
      return { ok: true, changed: 1, failed: 0 };
    },
    unarchivePlugin: async (id) => {
      archivedIds.delete(id);
      pluginPrefsStore.archivedIds = [...archivedIds];
      return { ok: true, changed: 1, failed: 0 };
    },
    archivePlugins: async (ids) => {
      for (const id of ids) {
        if (!pluginPrefsStore.archivedIds.includes(id)) pluginPrefsStore.archivedIds.push(id);
      }
      return { ok: true, changed: ids.length, failed: 0, failedIds: [] };
    },
    batchUnarchivePlugins: async (ids) => {
      const removeSet = new Set(ids);
      pluginPrefsStore.archivedIds = pluginPrefsStore.archivedIds.filter((id) => !removeSet.has(id));
      return { ok: true, changed: ids.length, failed: 0, failedIds: [] };
    },
    unarchiveAllPlugins: async () => ({ ok: true, changed: 0, failed: 0 }),
  };
  const api = {
    plugins: {
      list: () => '/Plugins?scope=all',
      start: (id) => `/Plugins/${id}/Start`,
      stop: (id) => `/Plugins/${id}/Stop`,
      restart: (id) => `/Plugins/${id}/Restart`,
      setEnabled: (id) => `/Plugins/${id}/Enabled`,
      setAutoStart: (id) => `/Plugins/${id}/AutoStart`,
      delete: (id) => `/Plugins/${id}`,
      action: '/Plugins/Action',
      systemMode: '/Plugins/SystemMode',
      logs: (id) => `/Plugins/${id}/Logs`,
    },
    services: { environment: '/Services/Environment' },
  };
  const http = async (url, options = {}) => {
    calls.push({ type: 'http', method: options.method || 'GET', url });
    if (httpImpl) return httpImpl(url, options, calls);
    if (url === api.plugins.list()) {
      return {
        ok: true,
        data: [{ id: 'alpha', name: 'Alpha 网关', state: 0, autoStart: true, manifest: { category: 'Gateway' } }],
      };
    }
    return { ok: true, data: {} };
  };
  const stubComponent = { default: { name: 'Stub' } };
  const dependencies = {
    vue: {
      computed: (getter) => ({ get value() { return getter(); } }),
      defineComponent: (options) => options,
      nextTick: async () => {},
      onActivated: () => {},
      onDeactivated: () => {},
      onMounted: () => {},
      onUnmounted: () => {},
      ref: (value) => ({ value }),
    },
    'vue-router': { useRouter: () => ({ push: () => {} }) },
    '../api/client.js': { http },
    '../config.js': { API: api },
    '../store/toast.js': { toast },
    '../utils/pluginFilterStrategies.js': { filterPlugins: () => [] },
    '../utils/pluginViewStrategies.js': {
      VIEW_MODE_OPTIONS: [],
      SORT_MODE_OPTIONS: [],
      sortPluginsWithPrefs: () => [],
      groupPluginsForDisplay: () => [],
    },
    '../utils/pluginVisualAdapter.js': { getColorTokenSpec: () => ({ badge: '' }) },
    '../utils/pluginCapabilities.js': { PLUGIN_GOVERNANCE_STATE, resolvePluginCapabilities },
    '../utils/pluginBatchActions.js': { PLUGIN_BATCH_EXTRA_OPTIONS, executePluginBatchAction },
    '../utils/pluginHeaderAdapter.js': {
      ActiveFilterChipsAdapter: { adapt: () => [] },
      HeaderPanelFSM: { isExpanded: () => false, showAdvancedFilters: () => false },
    },
    '../store/pluginPrefs.js': pluginPrefs,
    '../components/plugins/PluginCard.js': stubComponent,
    '../components/plugins/PluginCompactCard.js': stubComponent,
    '../components/plugins/PluginListRow.js': stubComponent,
    '../components/plugins/PluginCustomizeModal.js': stubComponent,
    '../components/plugins/PluginGroupManagerModal.js': stubComponent,
    '../components/plugins/PluginActionModal.js': stubComponent,
    '../components/plugins/PluginWebviewModal.js': stubComponent,
    '../components/plugins/PluginCodeModal.js': stubComponent,
    '../components/plugins/PluginImportModal.js': stubComponent,
    '../components/plugins/PluginLogsDrawer.js': stubComponent,
    '../components/plugins/PluginKvDrawer.js': stubComponent,
    '../components/plugins/PluginConfigDrawer.js': stubComponent,
    '../components/plugins/PluginCreateModal.js': stubComponent,
    '../components/plugins/PluginInstallGuideModal.js': stubComponent,
    '../components/plugins/PluginPortSwitchModal.js': stubComponent,
    '../components/plugins/PluginInvokeDrawer.js': stubComponent,
    '../components/plugins/PluginInspectorSheet.js': stubComponent,
    '../components/plugins/PluginEnvProfilesDrawer.js': stubComponent,
    '../components/AppIcon.js': stubComponent,
    '../components/Fab.js': stubComponent,
  };
  const context = vm.createContext({ console, setTimeout, clearTimeout, queueMicrotask });
  const viewModule = new vm.SourceTextModule(
    await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/views/PluginsView.js', import.meta.url), 'utf8'),
    { context, identifier: 'PluginsView' }
  );
  await viewModule.link((specifier) => {
    const values = dependencies[specifier];
    assert.ok(values, `Unexpected dependency: ${specifier}`);
    return syntheticModule(specifier, values, context);
  });
  await viewModule.evaluate();
  return { view: viewModule.namespace.default, calls, toastMessages, pluginPrefsStore };
}

test('ARCHIVE-12: 归档成功后立即刷新插件运行态并更新提示文案', async () => {
  const { view, calls, toastMessages } = await loadPluginsViewModule();
  const state = view.setup();
  calls.length = 0;

  await state.handleArchive({ id: 'alpha', name: 'Alpha 网关' });

  assert.deepEqual(calls.map((c) => `${c.type}:${c.url || c.id}`), [
    'archive:alpha',
    `http:${'/Plugins?scope=all'}`,
  ], '归档成功后必须立即重新拉取插件列表同步运行/自启状态');
  assert.equal(state.plugins.value[0].state, 0);
  const info = toastMessages.find((t) => t.kind === 'info');
  assert.match(info.message, /已归档并停止运行/);
});

test('ARCHIVE-13: 已归档插件在前端处理器入口直接拦截启动/重启/自启/执行动作', async () => {
  const { view, calls, toastMessages } = await loadPluginsViewModule({ archived: ['alpha'] });
  const state = view.setup();
  const plugin = { id: 'alpha', name: 'Alpha 网关', state: 0, autoStart: true };
  calls.length = 0;

  await state.startPlugin(plugin);
  await state.restartPlugin(plugin);
  await state.toggleAutoStart(plugin);
  state.openAction({ plugin, action: { action: 'default', label: '运行' } });

  assert.equal(calls.filter((c) => c.type === 'http').length, 0, '已归档插件不得发起任何运行/自启请求');
  assert.equal(state.showActionModal.value, false, '已归档插件不得打开动作执行弹窗');
  const warnings = toastMessages.filter((t) => t.kind === 'warning');
  assert.equal(warnings.length, 4);
  assert.ok(warnings.every((t) => t.message.includes('插件已归档，请先取消归档后再运行')));
});

test('ARCHIVE-14: PluginInspectorSheet 在已归档状态禁用运行/重启/自启/动作入口', async () => {
  const emitted = [];
  const toastMessages = [];
  const context = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    queueMicrotask,
  });
  const prefsMap = {};
  const dependencies = {
    '../../store/pluginPrefs.js': {
      pluginPrefsStore: { prefsMap },
      updatePluginPreference: async (id, patch) => {
        prefsMap[id] = patch;
        return { ok: true, data: patch };
      },
    },
    vue: {
      computed: (getter) => ({ get value() { return getter(); } }),
      defineComponent: (options) => options,
      ref: (value) => ({ value }),
      watch: () => {},
    },
    '../../api/client.js': { http: async () => ({ ok: true, data: [] }) },
    '../../config.js': { API: { plugins: { logs: () => '/logs' } } },
    '../../store/toast.js': { toast: { success: () => {}, warning: (m) => toastMessages.push(m), error: () => {} } },
    '../../utils/pluginStateMachine.js': {
      PluginStateMachine: {
        canStart: () => true,
        canStop: () => true,
        canRestart: () => true,
        getStateMeta: () => ({ label: '已停止', color: '' }),
        getRuntimeMeta: () => ({ label: 'Node' }),
      },
    },
    '../../utils/pluginCapabilities.js': { PLUGIN_GOVERNANCE_STATE, resolvePluginCapabilities },
    '../../utils/pluginUrlResolver.js': {
      PluginUrlResolver: {
        hasWebview: () => false,
        hasIndependentHttpGateway: () => false,
      },
    },
    '../../utils/pluginVisualAdapter.js': {
      PluginVisualAdapter: { adapt: () => ({ displayName: 'Alpha', icon: 'A', iconBoxClass: '' }) },
    },
    '../AppIcon.js': { default: { name: 'AppIcon' } },
  };
  const sheetModule = new vm.SourceTextModule(
    await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/plugins/PluginInspectorSheet.js', import.meta.url), 'utf8'),
    { context, identifier: 'PluginInspectorSheet' }
  );
  await sheetModule.link((specifier) => {
    const values = dependencies[specifier];
    assert.ok(values, `Unexpected dependency: ${specifier}`);
    return syntheticModule(specifier, values, context);
  });
  await sheetModule.evaluate();
  const sheet = sheetModule.namespace.default;
  const plugin = {
    id: 'alpha',
    name: 'Alpha',
    state: 0,
    autoStart: true,
    manifest: { enabled: true, customActions: [{ action: 'run', label: '运行' }] },
  };
  const state = sheet.setup(
    { show: true, plugin, initialTab: '概览', archived: true },
    { emit: (event, payload) => emitted.push({ event, payload }) }
  );

  assert.equal(state.isArchived.value, true);
  assert.equal(state.canStart.value, false, '已归档时启动入口必须禁用');
  assert.equal(state.canRestart.value, false, '已归档时重启入口必须禁用');
  assert.equal(state.primaryLabel.value, '已归档，无法运行');

  await state.togglePin();
  assert.deepEqual(prefsMap, {});
  const active = sheet.setup({ plugin, archived: false }, { emit: () => {} });
  await active.togglePin();
  assert.equal(active.pinned.value, true);
  await active.togglePin();
  assert.equal(active.pinned.value, false);

  state.handlePrimary();
  state.handleAction(plugin.manifest.customActions[0]);

  assert.deepEqual(emitted, [], '已归档状态不得触发启动/重启/动作事件');
  assert.equal(toastMessages.length, 2);
  assert.ok(toastMessages.every((m) => m.includes('插件已归档，请先取消归档后再运行')));
});

test('CAPABILITY-01: 已归档时全部能力位关闭并返回统一 blockReason', () => {
  const plugin = { id: 'alpha', profile: 0, state: 2, manifest: { enabled: true } };
  const caps = resolvePluginCapabilities(plugin, { archived: true });

  assert.equal(caps.governanceState, PLUGIN_GOVERNANCE_STATE.ARCHIVED);
  assert.equal(caps.archived, true);
  assert.equal(caps.canStart, false);
  assert.equal(caps.canRestart, false);
  assert.equal(caps.canExecute, false);
  assert.equal(caps.canToggleAutoStart, false);
  assert.equal(caps.canOpenWorkbench, false);
  assert.equal(caps.blockReason, '插件已归档，请先取消归档后再运行');
});

test('CAPABILITY-02: 未归档时按运行态放行能力位且无拦截文案', () => {
  const stopped = { id: 'alpha', profile: 0, state: 0, manifest: { enabled: true } };
  const stoppedCaps = resolvePluginCapabilities(stopped, { archived: false });
  assert.equal(stoppedCaps.governanceState, PLUGIN_GOVERNANCE_STATE.ACTIVE);
  assert.equal(stoppedCaps.archived, false);
  assert.equal(stoppedCaps.canStart, true);
  assert.equal(stoppedCaps.canRestart, false);
  assert.equal(stoppedCaps.canExecute, true);
  assert.equal(stoppedCaps.canToggleAutoStart, true);
  assert.equal(stoppedCaps.canOpenWorkbench, true);
  assert.equal(stoppedCaps.blockReason, '');

  const running = { id: 'alpha', profile: 0, state: 2, manifest: { enabled: true } };
  const runningCaps = resolvePluginCapabilities(running);
  assert.equal(runningCaps.governanceState, PLUGIN_GOVERNANCE_STATE.ACTIVE);
  assert.equal(runningCaps.canStart, false);
  assert.equal(runningCaps.canRestart, true);
  assert.equal(runningCaps.canExecute, true);
  assert.equal(runningCaps.blockReason, '');
});

test('ARCHIVE-15: PluginsView 已移除主列表归档冗余提示条，并接入批量归档与归档中心批量恢复', async () => {
  const source = await readFile(
    new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/views/PluginsView.js', import.meta.url),
    'utf8'
  );
  assert.equal(source.includes('保持主列表整洁'), false, '主列表冗余归档横幅应已移除');
  assert.equal(source.includes('> 批量分组'), false, '入口按钮应更名为批量操作');
  assert.ok(source.includes('批量操作'), '应存在批量操作入口');
  assert.ok(source.includes('applyBatchArchive()'), '批量操作栏应接入批量归档');
  assert.ok(source.includes('applyBatchAction('), '批量操作栏应接入统一批量动作');
  assert.ok(source.includes('handleBatchRestoreArchived()'), '归档中心应接入批量恢复');
  assert.ok(source.includes('toggleArchivedSelect(p.id)'), '归档中心列表项应支持勾选');
});

test('BATCH-01: executePluginBatchAction 按能力矩阵过滤已归档与非适用插件并汇总结果', async () => {
  const called = [];
  const list = [
    { id: 'svc-stopped', profile: 0, state: 0, autoStart: false, manifest: { enabled: true } },
    { id: 'svc-running', profile: 0, state: 2, autoStart: true, manifest: { enabled: true } },
    { id: 'svc-archived', profile: 0, state: 0, autoStart: false, manifest: { enabled: true } },
    { id: 'oneshot-task', profile: 1, state: 0, manifest: { enabled: true } },
  ];
  const ctx = {
    API: {
      plugins: {
        start: (id) => `/Plugins/${id}/Start`,
        stop: (id) => `/Plugins/${id}/Stop`,
        restart: (id) => `/Plugins/${id}/Restart`,
        setAutoStart: (id, v) => `/Plugins/${id}/SetAutoStart?autoStart=${v}`,
      },
    },
    http: async (url) => {
      called.push(url);
      return { ok: true };
    },
    isArchived: (id) => id === 'svc-archived',
    prefsMap: { 'svc-running': { isFavorite: true } },
    updatePluginPreference: async (id, payload) => {
      called.push({ id, payload });
      return { ok: true };
    },
  };

  const startRes = await executePluginBatchAction('start', list, ctx);
  assert.equal(startRes.ok, true);
  assert.equal(startRes.succeeded, 1);
  assert.equal(startRes.skipped, 3);
  assert.deepEqual(called, ['/Plugins/svc-stopped/Start']);

  called.length = 0;
  const favRes = await executePluginBatchAction('favorite', list, ctx);
  assert.equal(favRes.ok, true);
  assert.equal(favRes.succeeded, 3);
  assert.equal(favRes.skipped, 1);
  assert.equal(favRes.reloadPlugins, false);
});
