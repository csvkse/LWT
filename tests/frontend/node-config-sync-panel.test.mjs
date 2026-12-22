import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { test } from 'node:test';
import { computed, defineComponent, nextTick, reactive, ref, watch } from '../../src/LinuxWebTool.WebHost/wwwroot/app/vendor/vue.esm-browser.prod.js';

const appBase = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/', import.meta.url);

const VueMock = {
  computed, defineComponent, nextTick, reactive, ref, watch,
  onMounted(fn) { fn(); },
  onUnmounted() {},
};

const AppIconStub = { default: defineComponent({ name: 'AppIcon', template: '<svg></svg>' }) };
const DangerStub = { default: defineComponent({ name: 'DangerConfirmModal', template: '<div></div>' }) };

const NodeApi = {
  configSyncLocalCatalog: '/Nodes/config-sync/local-catalog',
  configSyncRemoteCatalog: (id) => `/Nodes/${encodeURIComponent(id)}/config-sync/remote-catalog`,
  configSyncSnapshots: (id, direction) => `/Nodes/${encodeURIComponent(id)}/config-sync/snapshots?direction=${encodeURIComponent(direction)}`,
  configSyncPreview: (id) => `/Nodes/${encodeURIComponent(id)}/config-sync/preview`,
  configSyncRollback: (id) => `/Nodes/${encodeURIComponent(id)}/config-sync/rollback`,
  configSyncRuntimeStream: (id) => `/Nodes/${encodeURIComponent(id)}/config-sync/runtime-stream`,
  configSyncApply: (id) => `/Nodes/${encodeURIComponent(id)}/config-sync/apply`,
};

function syntheticModule(values, context) {
  return new vm.SyntheticModule(Object.keys(values), function () {
    for (const [name, value] of Object.entries(values)) this.setExport(name, value);
  }, { context });
}

async function loadModule(url, deps) {
  const context = vm.createContext({
    window: globalThis.window,
    setInterval, clearInterval, setTimeout, clearTimeout,
  });
  const source = await readFile(url, 'utf8');
  const module = new vm.SourceTextModule(source, { context });
  await module.link((specifier) => {
    const values = deps[specifier];
    assert.ok(values, `Unexpected dependency: ${specifier}`);
    return syntheticModule(values, context);
  });
  await module.evaluate();
  return { component: module.namespace.default, source };
}

async function flushAsync(rounds = 10) {
  await nextTick();
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

const catalogData = {
  domains: [
    { id: 'mounts', label: '挂载目录' },
    { id: 'plugins-config', label: '插件配置' },
    { id: 'network-identity', label: '网络身份' },
  ],
  pluginVolumes: [
    { pluginId: 'cloudcli', sizeBytes: 1024, isHeavyRuntime: false },
    { pluginId: 'paseo', sizeBytes: 2048 * 1024, isHeavyRuntime: true },
  ],
};

const snapshotsData = [
  { snapshotId: 'snap-1', mode: 'merge', sizeBytes: 4096 },
];

async function setupPanel({ handler, node = { id: 'n1', name: 'edge-1' } }) {
  const requests = [];
  const toasts = [];
  const http = async (url, options = {}) => {
    requests.push({ url, ...options });
    return handler(url, options);
  };
  assert.equal(typeof http, 'function');
  assert.equal(http.get, undefined);
  assert.equal(http.post, undefined);
  const { component, source } = await loadModule(new URL('components/nodes/NodeConfigSyncPanel.js', appBase), {
    vue: VueMock,
    '../../api/client.js': { http },
    '../../config.js': { API: { nodes: NodeApi } },
    '../../store/toast.js': {
      toast: {
        success: (m) => toasts.push(['success', m]),
        error: (m) => toasts.push(['error', m]),
        warning: (m) => toasts.push(['warning', m]),
      },
    },
    '../AppIcon.js': AppIconStub,
    '../services/DangerConfirmModal.js': DangerStub,
  });
  const props = reactive({ node });
  const state = component.setup(props, { emit() {} });
  await flushAsync();
  return { component, source, state, requests, toasts, props };
}

function defaultHandler(url, options = {}) {
  if (url === NodeApi.configSyncLocalCatalog || url.includes('/config-sync/remote-catalog')) {
    return { ok: true, status: 200, data: catalogData };
  }
  if (url.includes('/config-sync/snapshots')) {
    return { ok: true, status: 200, data: snapshotsData };
  }
  if (url.includes('/config-sync/preview')) {
    return {
      ok: true,
      status: 200,
      data: {
        planDigest: 'digest-123456',
        totalAdds: 2, totalUpdates: 1, totalDeletes: 0, totalConflicts: 1, totalUnchanged: 3,
        domains: [{ domain: 'mounts', label: '挂载目录', adds: 2, updates: 1, deletes: 0, conflicts: 1, fileBytes: 128 }],
        warnings: [],
      },
    };
  }
  if (url.includes('/config-sync/rollback')) {
    return { ok: true, status: 200, data: { message: '回滚成功' } };
  }
  if (url.includes('/config-sync/runtime-stream')) {
    return { ok: true, status: 200, data: { message: '流式同步完成' } };
  }
  if (url.includes('/config-sync/apply')) {
    return { ok: true, status: 200, data: { message: '配置同步完成' } };
  }
  if (options.method === 'POST') return { ok: true, status: 200, data: {} };
  return { ok: false, status: 404, data: null, message: `unexpected ${url}` };
}

test('NodeConfigSyncPanel: 仅调用可调用 http，GET 解包目录与快照信封', async () => {
  const { source, state, requests, toasts } = await setupPanel({ handler: defaultHandler });
  assert.equal(requests.length, 2);
  const catReq = requests.find((r) => r.url === NodeApi.configSyncLocalCatalog);
  const snapReq = requests.find((r) => r.url.includes('/config-sync/snapshots'));
  assert.ok(catReq, '应请求本地目录');
  assert.equal(catReq.method, 'GET');
  assert.equal(catReq.body, undefined);
  assert.equal(catReq.suppressErrorToast, true);
  assert.ok(snapReq, '应请求快照列表');
  assert.equal(snapReq.method, 'GET');
  assert.equal(snapReq.suppressErrorToast, true);
  assert.match(snapReq.url, /direction=push/);

  assert.deepEqual(JSON.parse(JSON.stringify(state.catalog.value)), catalogData);
  assert.deepEqual(JSON.parse(JSON.stringify(state.snapshots.value)), snapshotsData);
  assert.equal(state.lightweightPlugins.value.length, 1);
  assert.equal(state.heavyPlugins.value.length, 1);
  assert.equal(toasts.length, 0, '成功加载不应产生错误 Toast');
  assert.doesNotMatch(source, /\bhttp\.(get|post|put|delete|patch)\s*\(/);

  state.direction.value = 'pull';
  await flushAsync();
  const remoteReq = requests.find((r) => r.url === NodeApi.configSyncRemoteCatalog('n1'));
  assert.ok(remoteReq, '切换拉取方向后应请求远端目录');
  assert.equal(remoteReq.method, 'GET');
  const pullSnapReq = requests.filter((r) => r.url.includes('/config-sync/snapshots')).at(-1);
  assert.match(pullSnapReq.url, /direction=pull/);
});

test('NodeConfigSyncPanel: Dry-Run 与确认操作使用 POST/body 并解包 res.data', async () => {
  const { state, requests, toasts } = await setupPanel({ handler: defaultHandler });
  assert.equal(state.preview.value, null, 'res.ok === false 或初始状态下不应有预览');

  state.selectedScopes.value = ['mounts'];
  state.selectedPluginIds.value = ['cloudcli'];
  state.includeRuntime.value = true;
  await state.runPreview();
  const previewReq = requests.find((r) => r.url === NodeApi.configSyncPreview('n1'));
  assert.ok(previewReq);
  assert.equal(previewReq.method, 'POST');
  assert.deepEqual(JSON.parse(JSON.stringify(previewReq.body)), {
    direction: 'push', mode: 'merge', scopes: ['mounts'], pluginIds: ['cloudcli'],
    includeSecrets: true, includeNetworkIdentity: false, includeAdmin: false,
    conflictDecisions: [],
  });
  assert.equal(state.preview.value.planDigest, 'digest-123456');
  assert.equal(state.preview.value.totalAdds, 2);
  assert.equal(state.preview.value.domains[0].domain, 'mounts');
  assert.equal(state.conflictItems.value.length, 0, '预览无冲突项时应为空');

  state.openApplyConfirm();
  assert.equal(state.showDanger.value, true);
  await state.onDangerConfirm({ confirmToken: 'tok-apply' });
  const applyReq = requests.find((r) => r.url === NodeApi.configSyncApply('n1'));
  assert.ok(applyReq);
  assert.equal(applyReq.method, 'POST');
  assert.equal(applyReq.body.confirmToken, 'tok-apply');
  assert.equal(applyReq.body.expectedPlanDigest, 'digest-123456');
  assert.deepEqual(JSON.parse(JSON.stringify(applyReq.body.scopes)), ['mounts']);
  assert.equal(applyReq.body.includeRuntime, true);
  assert.equal(state.resultMsg.value.type, 'success');
  assert.equal(state.resultMsg.value.text, '配置同步完成');
  assert.equal(state.preview.value, null);
  assert.ok(toasts.some(([level, msg]) => level === 'success' && msg === '配置同步完成'));

  state.openRuntimeStreamConfirm();
  await state.onDangerConfirm({ confirmToken: 'tok-runtime' });
  const runtimeReq = requests.find((r) => r.url === NodeApi.configSyncRuntimeStream('n1'));
  assert.ok(runtimeReq);
  assert.equal(runtimeReq.method, 'POST');
  assert.deepEqual(JSON.parse(JSON.stringify(runtimeReq.body)), {
    direction: 'push', includeRuntime: true, includeRootAgents: false,
    runtimePluginIds: ['cloudcli'], confirmToken: 'tok-runtime',
  });
  assert.equal(state.resultMsg.value.text, '流式同步完成');

  state.openRollbackConfirm('snap-1');
  await state.onDangerConfirm({ confirmToken: 'tok-rollback' });
  const rollbackReq = requests.find((r) => r.url === NodeApi.configSyncRollback('n1'));
  assert.ok(rollbackReq);
  assert.equal(rollbackReq.method, 'POST');
  assert.deepEqual(JSON.parse(JSON.stringify(rollbackReq.body)), {
    snapshotId: 'snap-1', direction: 'push', confirmToken: 'tok-rollback',
    restartAffectedPlugins: true,
  });
  assert.equal(state.resultMsg.value.text, '回滚成功');
});

test('NodeConfigSyncPanel: 信封 ok=false 不覆盖业务状态且不抛 is not a function', async () => {
  let failCatalog = false;
  let failSnapshots = false;
  let failPreview = false;
  let failRollback = false;
  let nextCatalog = catalogData;
  const handler = (url, options) => {
    if (url === NodeApi.configSyncLocalCatalog) {
      if (failCatalog) return { ok: false, status: 500, data: null, message: '目录服务不可用' };
      return { ok: true, status: 200, data: nextCatalog };
    }
    if (url.includes('/config-sync/snapshots')) {
      if (failSnapshots) return { ok: false, status: 503, data: null, message: '快照服务不可用' };
      return { ok: true, status: 200, data: snapshotsData };
    }
    if (url.includes('/config-sync/preview')) {
      if (failPreview) return { ok: false, status: 400, data: null, message: '预检被拒绝' };
      return defaultHandler(url, options);
    }
    if (url.includes('/config-sync/rollback')) {
      if (failRollback) return { ok: false, status: 409, data: null, message: '快照不存在' };
      return defaultHandler(url, options);
    }
    return defaultHandler(url, options);
  };
  const { state, requests, toasts } = await setupPanel({ handler });
  const originalCatalog = state.catalog.value;
  const originalSnapshots = state.snapshots.value;

  failCatalog = true;
  await assert.doesNotReject(() => state.loadCatalogAndSnapshots());
  assert.equal(state.catalog.value, originalCatalog, '目录失败不应覆盖原有目录');
  assert.equal(state.snapshots.value, originalSnapshots, '目录失败不应覆盖原有快照');
  assert.ok(toasts.some(([level, msg]) => level === 'error' && msg.includes('目录服务不可用')));
  assert.ok(!toasts.some(([, msg]) => /is not a function/.test(msg)));
  const failedCatReq = requests.filter((r) => r.url === NodeApi.configSyncLocalCatalog).at(-1);
  assert.equal(failedCatReq.suppressErrorToast, true, '由 catch 统一提示，避免重复错误 Toast');

  failCatalog = false;
  failSnapshots = true;
  const updatesCatalog = { domains: [{ id: 'ops', label: '运维' }], pluginVolumes: [] };
  nextCatalog = updatesCatalog;
  await state.loadCatalogAndSnapshots();
  assert.deepEqual(JSON.parse(JSON.stringify(state.catalog.value)), updatesCatalog);
  assert.deepEqual(JSON.parse(JSON.stringify(state.snapshots.value)), [], '快照 ok=false 时应清空为数组');

  failSnapshots = false;
  failPreview = true;
  await assert.doesNotReject(() => state.runPreview());
  assert.equal(state.preview.value, null, '预检失败不应写入预览');
  assert.equal(state.resultMsg.value.type, 'error');
  assert.ok(state.resultMsg.value.text.includes('预检被拒绝'));

  failPreview = false;
  await state.runPreview();
  assert.equal(state.preview.value.planDigest, 'digest-123456');
  failRollback = true;
  state.openRollbackConfirm('missing-snap');
  await state.onDangerConfirm({ confirmToken: 'tok-fail' });
  assert.equal(state.resultMsg.value.type, 'error');
  assert.ok(state.resultMsg.value.text.includes('快照不存在'));
  assert.ok(state.preview.value, '失败回滚不应清空已有预览');
  assert.ok(toasts.some(([level, msg]) => level === 'error' && msg.includes('快照不存在')));
  assert.ok(!toasts.some(([, msg]) => /is not a function/.test(msg)));
});
