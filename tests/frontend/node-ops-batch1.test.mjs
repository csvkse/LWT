import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { test } from 'node:test';
import { computed, defineComponent, nextTick, reactive, ref, watch } from '../../src/LinuxWebTool.WebHost/wwwroot/app/vendor/vue.esm-browser.prod.js';
import * as config from '../../src/LinuxWebTool.WebHost/wwwroot/app/config.js';

const appBase = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/', import.meta.url);

const VueMock = {
  computed, defineComponent, nextTick, reactive, ref, watch,
  onMounted(fn) { fn(); },
  onUnmounted() {},
};

const AppIconStub = { default: defineComponent({ name: 'AppIcon', template: '<svg></svg>' }) };
const DangerStub = { default: defineComponent({ name: 'DangerConfirmModal', props: ['open', 'action', 'target', 'params', 'title', 'prepareUrl'], template: '<div></div>' }) };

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

async function flushAsync(rounds = 8) {
  await nextTick();
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

function createWindowMock() {
  return {
    location: { origin: 'http://localhost', host: 'localhost', protocol: 'http:' },
    addEventListener() {}, removeEventListener() {},
  };
}

test('NODE-OPS-API-01: config 暴露节点运维与本机模式接口', () => {
  assert.equal(config.API.nodes.opsSummary('n 1'), '/Nodes/n%201/ops/summary');
  assert.equal(config.API.nodes.opsPrepare('n1'), '/Nodes/n1/ops/prepare');
  assert.equal(config.API.nodes.opsRotateToken('n1'), '/Nodes/n1/ops/rotate-token');
  assert.equal(config.API.nodes.opsSwitchMode('n1'), '/Nodes/n1/ops/switch-mode');
  assert.equal(config.API.nodes.opsMaintenance('n1'), '/Nodes/n1/ops/maintenance');
  assert.equal(config.API.nodes.opsRestart('n1'), '/Nodes/n1/ops/restart');
  assert.equal(config.API.nodes.opsPushKernel('n1'), '/Nodes/n1/ops/push-kernel');
  assert.equal(config.API.nodes.opsPullKernel('n1'), '/Nodes/n1/ops/pull-kernel');
  assert.equal(config.API.nodes.opsUpgradeRelease('n1'), '/Nodes/n1/ops/upgrade-release');
  assert.equal(config.API.nodes.opsRollback('n1'), '/Nodes/n1/ops/rollback');
  assert.equal(config.API.nodes.selfMode, '/Nodes/self/mode');
});

test('DangerConfirmModal: prepareUrl 走自定义预检并保留 L2/L3 确认语义', async () => {
  globalThis.window = createWindowMock();
  const requests = [];
  const emitted = [];
  const { component, source } = await loadModule(new URL('components/services/DangerConfirmModal.js', appBase), {
    vue: VueMock,
    '../../api/client.js': {
      http: async (url, options = {}) => {
        requests.push({ url, ...options });
        if (url === '/Nodes/n1/ops/prepare') {
          return {
            ok: true,
            data: {
              confirmToken: 'tok-l3', riskLevel: 'L3', requireTypedTarget: 'edge-1',
              summary: '将节点切换为代理模式', warnings: ['控制台将立即关闭'],
            },
          };
        }
        return { ok: true, data: { riskLevel: 'L2', preview: '旧预检', confirmToken: 'tok-legacy' } };
      },
    },
    '../../config.js': { API: { services: { opsPrepare: '/Services/ops/prepare' } } },
    '../AppIcon.js': AppIconStub,
  });
  const props = reactive({
    open: false, action: 'switch-mode', target: 'edge-1', params: { mode: 'agent' },
    title: '切换模式', scope: 'host', prepareUrl: '/Nodes/n1/ops/prepare',
  });
  const state = component.setup(props, { emit: (event, payload) => emitted.push({ event, payload }) });
  props.open = true;
  await flushAsync();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/Nodes/n1/ops/prepare');
  assert.equal(requests[0].method, 'POST');
  const body = JSON.parse(JSON.stringify(requests[0].body));
  assert.equal(body.action, 'switch-mode');
  assert.equal(body.target, 'edge-1');
  assert.deepEqual(body.params, { mode: 'agent' });
  assert.equal(body.mode, 'agent');
  assert.equal(requests[0].params, undefined, '自定义 prepareUrl 不附带 Services scope 查询参数');
  assert.equal(state.riskLevel.value, 'L3');
  assert.equal(state.previewText.value, '将节点切换为代理模式');
  assert.deepEqual(Array.from(state.warnings.value), ['控制台将立即关闭']);
  assert.match(source, /风险提示/);
  assert.equal(state.canConfirm.value, false);
  state.typedTarget.value = 'edge-1';
  assert.equal(state.canConfirm.value, false, '3 秒冷却期间不得确认');
  state.tickCountdown(); state.tickCountdown(); state.tickCountdown();
  assert.equal(state.canConfirm.value, true);
  state.confirm();
  assert.deepEqual(JSON.parse(JSON.stringify(emitted[0])), {
    event: 'confirm', payload: { confirmToken: 'tok-l3', typedTarget: 'edge-1' },
  });

  props.prepareUrl = '';
  props.open = false;
  await flushAsync();
  props.open = true;
  await flushAsync();
  const legacy = requests[requests.length - 1];
  assert.equal(legacy.url, '/Services/ops/prepare');
  assert.equal(legacy.params.scope, 'host');
  assert.equal(legacy.body.scope, 'host');
  assert.equal(legacy.body.mode, undefined, '默认路径保持原有 body 结构');
});

function baseSummary(overrides = {}) {
  return {
    managedNodeId: 'n1', nodeId: 'remote-1', name: 'edge-1', endpoint: 'http://edge:5271',
    mode: 'full', isModeLockedByEnv: false, maintenancePaused: false, agentInvokeEnabled: true,
    tokenSource: 'file', version: '1.5.0', osArch: 'linux-x64', launcherActive: true,
    canRollback: true, state: 'Idle', currentSlotId: 'slot-a', previousSlotId: 'slot-b',
    hotFrontendSlotId: null, slots: [{ slotId: 'slot-a', version: '1.5.0', isCurrent: true, isPrevious: false, hasDbBackup: false }],
    selfUpdateAvailable: true, message: null,
    ...overrides,
  };
}

async function loadDrawer({ httpHandler, node = { id: 'n1', name: 'edge-1', endpoint: 'http://edge:5271' } }) {
  const requests = [];
  const emitted = [];
  const toasts = [];
  const { component, source } = await loadModule(new URL('components/nodes/NodeOpsDrawer.js', appBase), {
    vue: VueMock,
    '../../api/client.js': {
      http: async (url, options = {}) => {
        requests.push({ url, ...options });
        return httpHandler(url, options);
      },
    },
    '../../config.js': {
      API: {
        nodes: {
          opsSummary: (id) => `/Nodes/${encodeURIComponent(id)}/ops/summary`,
          opsPrepare: (id) => `/Nodes/${encodeURIComponent(id)}/ops/prepare`,
          opsRotateToken: (id) => `/Nodes/${encodeURIComponent(id)}/ops/rotate-token`,
          opsSwitchMode: (id) => `/Nodes/${encodeURIComponent(id)}/ops/switch-mode`,
          opsMaintenance: (id) => `/Nodes/${encodeURIComponent(id)}/ops/maintenance`,
          opsRestart: (id) => `/Nodes/${encodeURIComponent(id)}/ops/restart`,
          opsPushKernel: (id) => `/Nodes/${encodeURIComponent(id)}/ops/push-kernel`,
          opsPullKernel: (id) => `/Nodes/${encodeURIComponent(id)}/ops/pull-kernel`,
          opsUpgradeRelease: (id) => `/Nodes/${encodeURIComponent(id)}/ops/upgrade-release`,
          opsRollback: (id) => `/Nodes/${encodeURIComponent(id)}/ops/rollback`,
          probe: (id) => `/Nodes/${encodeURIComponent(id)}/probe`,
        },
      },
    },
    '../../store/toast.js': { toast: { success: (m) => toasts.push(['success', m]), error: (m) => toasts.push(['error', m]), warning: (m) => toasts.push(['warning', m]) } },
    '../AppIcon.js': AppIconStub,
    '../services/DangerConfirmModal.js': DangerStub,
    './NodeConfigSyncPanel.js': { default: { name: 'NodeConfigSyncPanel' } },
  });
  const props = reactive({ open: true, show: false, node });
  const state = component.setup(props, { emit: (event, payload) => emitted.push({ event, payload }) });
  await flushAsync();
  return { component, source, state, requests, emitted, toasts, props };
}

test('NodeOpsDrawer: 加载远端摘要、模式切换走 L3 预检并刷新节点列表', async () => {
  const { source, state, requests, emitted } = await loadDrawer({
    httpHandler: (url) => {
      if (url.endsWith('/ops/summary')) return { ok: true, data: baseSummary() };
      return { ok: true, data: { success: true, message: '远端节点部署模式已切换为 agent', mode: 'agent' } };
    },
  });
  assert.equal(requests[0].url, '/Nodes/n1/ops/summary');
  assert.equal(state.summary.value.mode, 'full');
  assert.equal(state.dangerPrepareUrl.value, '/Nodes/n1/ops/prepare');
  state.switchMode('agent');
  assert.equal(state.showDanger.value, true);
  assert.equal(state.dangerAction.value, 'switch-mode');
  assert.deepEqual(JSON.parse(JSON.stringify(state.dangerParams.value)), { mode: 'agent' });
  await state.onDangerConfirm({ confirmToken: 'tok-switch', typedTarget: 'edge-1' });
  const post = requests.find((r) => r.url.endsWith('/ops/switch-mode'));
  assert.ok(post);
  assert.equal(post.method, 'POST');
  assert.deepEqual(JSON.parse(JSON.stringify(post.body)), {
    confirmToken: 'tok-switch', typedTarget: 'edge-1', mode: 'agent',
  });
  assert.ok(emitted.some((e) => e.event === 'changed'));
  assert.match(source, /isModeLockedByEnv/);
  assert.match(source, /LWT_DEPLOY_MODE/);
});

test('NodeOpsDrawer: 维护挂起/恢复、无损轮换、重启探活与内核推拉升级回滚', async () => {
  const calls = [];
  const { source, state, emitted } = await loadDrawer({
    httpHandler: (url, options) => {
      calls.push({ url, options });
      if (url.endsWith('/ops/summary')) return { ok: true, data: baseSummary() };
      if (url.endsWith('/probe')) return { ok: true, data: { lastStatus: 'online' } };
      return { ok: true, data: { success: true, message: '完成' } };
    },
  });
  state.toggleMaintenance();
  assert.equal(state.dangerAction.value, 'maintenance');
  assert.deepEqual(JSON.parse(JSON.stringify(state.dangerParams.value)), { paused: true });
  await state.onDangerConfirm({ confirmToken: 'tok-m', typedTarget: null });
  assert.ok(calls.some((c) => c.url.endsWith('/ops/maintenance') && c.options.body.paused === true));

  state.rotateToken();
  assert.equal(state.dangerAction.value, 'rotate-token');
  await state.onDangerConfirm({ confirmToken: 'tok-r', typedTarget: null });
  const rotate = calls.find((c) => c.url.endsWith('/ops/rotate-token'));
  assert.ok(rotate);
  assert.equal(state.feedback.value.type, 'success');
  assert.match(state.feedback.value.text, /完成/);
  assert.equal(source.includes('不展示令牌明文'), true);

  state.pushKernel();
  assert.deepEqual(JSON.parse(JSON.stringify(state.dangerParams.value)), {
    autoActivate: true, updatePolicy: 'WhenIdle', detachPlugins: true,
  });
  await state.onDangerConfirm({ confirmToken: 'tok-push', typedTarget: null });
  const push = calls.find((c) => c.url.endsWith('/ops/push-kernel'));
  assert.equal(push.options.body.autoActivate, true);
  assert.equal(push.options.body.updatePolicy, 'WhenIdle');
  assert.equal(push.options.body.detachPlugins, true);
  assert.ok(emitted.some((e) => e.event === 'changed'));

  state.pullKernel();
  await state.onDangerConfirm({ confirmToken: 'tok-pull', typedTarget: null });
  assert.ok(calls.some((c) => c.url.endsWith('/ops/pull-kernel')));

  state.restartNode();
  assert.equal(state.dangerAction.value, 'restart');
  await state.onDangerConfirm({ confirmToken: 'tok-restart', typedTarget: null });
  assert.ok(calls.some((c) => c.url.endsWith('/ops/restart') && c.options.body.detachPlugins === true));
  await flushAsync(12);
  assert.equal(state.restartNotice.value, '节点已重新在线');
  assert.ok(calls.some((c) => c.url.endsWith('/probe')));

  state.restoreDb.value = true;
  state.rollbackNode();
  assert.equal(state.dangerAction.value, 'rollback');
  assert.deepEqual(JSON.parse(JSON.stringify(state.dangerParams.value)), { restoreDatabase: true });
  await state.onDangerConfirm({ confirmToken: 'tok-rb', typedTarget: null });
  const rb = calls.find((c) => c.url.endsWith('/ops/rollback'));
  assert.equal(rb.options.body.restoreDatabase, true);
  assert.equal(rb.options.body.targetSlotId, 'slot-b');
  assert.equal(source.includes('restoreDatabase'), true);
});

test('NodeOpsDrawer: 无 lwt-launcher 底座时禁用自动激活与槽位回滚', async () => {
  const { source, state } = await loadDrawer({
    httpHandler: () => ({ ok: true, data: baseSummary({ launcherActive: false, canRollback: false }) }),
  });
  assert.equal(state.launcherActive.value, false);
  state.rollbackNode();
  assert.equal(state.showDanger.value, false);
  assert.match(source, /未检测到 lwt-launcher/);
  assert.match(source, /:disabled="busy \|\| !launcherActive \|\| !summary\.canRollback"/);
  assert.match(source, /自动激活/);
  assert.match(source, /空闲窗切换/);
  assert.match(source, /插件保活/);
});

test('NodesView: 接入运维抽屉、防自删与维护挂起徽章', async () => {
  const source = await readFile(new URL('views/NodesView.js', appBase), 'utf8');
  assert.match(source, /import NodeOpsDrawer from '\.\.\/components\/nodes\/NodeOpsDrawer\.js'/);
  assert.match(source, /import DangerConfirmModal from '\.\.\/components\/services\/DangerConfirmModal\.js'/);
  assert.match(source, /<NodeOpsDrawer[\s\S]*?:open="showOps"[\s\S]*?@changed="onNodeChanged\(\)"/);
  assert.match(source, /openOps\(node\)/);
  assert.match(source, /维护挂起/);
  assert.match(source, /isSelfNode\(node\)/);
  assert.match(source, /:disabled="isSelfNode\(node\)"/);
  assert.match(source, /<DangerConfirmModal[\s\S]*?action="delete"[\s\S]*?:prepare-url="deletePrepareUrl"[\s\S]*?@confirm="onDeleteConfirm"/);
  assert.match(source, /API\.nodes\.self/);
});

test('SettingsAgentTab: 展示模式/锁定/维护状态并保护本机代理模式切换', async () => {
  const requests = [];
  const toasts = [];
  const confirms = [];
  const { component, source } = await loadModule(new URL('components/settings/SettingsAgentTab.js', appBase), {
    vue: VueMock,
    '../../api/client.js': {
      http: async (url, options = {}) => {
        requests.push({ url, ...options });
        if (url === '/Nodes/self/agent-config') {
          return { ok: true, data: { nodeId: 'self-1', hostname: 'h1', mode: 'full', agentInvokeEnabled: false, isModeLockedByEnv: false, maintenancePaused: true } };
        }
        if (url === '/Nodes/self/mode') {
          return { ok: true, data: { nodeId: 'self-1', hostname: 'h1', mode: options.body.mode, agentInvokeEnabled: true, isModeLockedByEnv: false, maintenancePaused: false } };
        }
        return { ok: true, data: {} };
      },
    },
    '../../config.js': { API: { nodes: { selfAgentConfig: '/Nodes/self/agent-config', selfMode: '/Nodes/self/mode', selfToken: '/Nodes/self/token', selfTokenRotate: '/Nodes/self/token/rotate' } } },
    '../../store/modal.js': { openConfirm: (opts) => confirms.push(opts) },
    '../../store/toast.js': { toast: { success: (m) => toasts.push(['success', m]), error: (m) => toasts.push(['error', m]), warning() {} } },
    '../../utils/format.js': { copyText: async () => true },
  });
  const state = component.setup({}, { emit() {} });
  await flushAsync();
  assert.equal(state.config.value.mode, 'full');
  assert.equal(state.modeLabel('full'), '完整模式');
  assert.equal(state.modeLabel('agent'), '代理模式');
  assert.match(source, /LWT_DEPLOY_MODE/);
  assert.match(source, /维护挂起中/);

  state.switchMode('agent');
  assert.equal(confirms.length, 0, '未开启令牌时必须阻止切向代理模式');
  assert.ok(toasts.some((t) => t[0] === 'error' && /代理令牌/.test(t[1])));

  state.config.value = { ...state.config.value, agentInvokeEnabled: true };
  state.switchMode('agent');
  assert.equal(confirms.length, 1);
  assert.match(confirms[0].message, /当前 Web 控制台将立即关闭/);
  assert.equal(confirms[0].danger, true);
  await confirms[0].onConfirm();
  const post = requests.find((r) => r.url === '/Nodes/self/mode');
  assert.ok(post);
  assert.equal(post.method, 'POST');
  assert.deepEqual(JSON.parse(JSON.stringify(post.body)), { mode: 'agent' });
  assert.equal(state.config.value.mode, 'agent');
  assert.match(source, /config\.isModeLockedByEnv/);
});
