import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { test } from 'node:test';
import {
  computed, defineComponent, nextTick, reactive, ref, watch,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/vendor/vue.esm-browser.prod.js';

const appBase = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/', import.meta.url);
const dangerUrl = new URL('components/services/DangerConfirmModal.js', appBase);
const manageUrl = new URL('components/services/DockerManageModal.js', appBase);

const TEST_API = {
  services: {
    opsPrepare: '/Services/ops/prepare',
    dockerInspect: (id) => `/Services/Docker/Containers/${encodeURIComponent(id || '')}/Inspect`,
    dockerResources: (id) => `/Services/Docker/Containers/${encodeURIComponent(id || '')}/Resources`,
    dockerRecreate: (id) => `/Services/Docker/Containers/${encodeURIComponent(id || '')}/Recreate`,
    dockerUpgrade: (id) => `/Services/Docker/Containers/${encodeURIComponent(id || '')}/Upgrade`,
  },
};

function createWindowMock() {
  const listeners = {};
  return {
    listeners,
    location: { origin: 'http://localhost', host: 'localhost', protocol: 'http:' },
    addEventListener(type, handler) { (listeners[type] ||= []).push(handler); },
    removeEventListener(type, handler) {
      listeners[type] = (listeners[type] || []).filter((h) => h !== handler);
    },
  };
}

async function loadModule(url, exportMap, VueImpl) {
  const context = vm.createContext({ window: globalThis.window, setInterval, clearInterval });
  const source = await readFile(url, 'utf8');
  const module = new vm.SourceTextModule(source, { context });
  const entries = {
    vue: VueImpl,
    ...exportMap,
  };
  await module.link((specifier) => {
    const values = entries[specifier];
    assert.ok(values, `Unexpected dependency: ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [name, value] of Object.entries(values)) this.setExport(name, value);
    }, { context });
  });
  await module.evaluate();
  return { component: module.namespace.default, source };
}

const VueMock = {
  computed, defineComponent, nextTick, reactive, ref, watch, onUnmounted() {},
};

const AppIconStub = { default: defineComponent({ name: 'AppIcon', template: '<svg></svg>' }) };

async function flushAsync(rounds = 6) {
  await nextTick();
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

function loadDanger({ open = false, action = 'docker.recreate', target = 'cid-1', params = {}, httpHandler, windowMock }) {
  const requests = [];
  const emitted = [];
  const toasts = [];
  globalThis.window = windowMock || createWindowMock();
  return (async () => {
    const { component, source } = await loadModule(dangerUrl, {
      '../../api/client.js': {
        http: async (url, options = {}) => {
          requests.push({ url, ...options });
          return httpHandler(url, options, requests.length);
        },
      },
      '../../config.js': { API: TEST_API },
      '../AppIcon.js': AppIconStub,
    }, VueMock);
    const props = reactive({ open, action, target, params, title: '测试确认' });
    const state = component.setup(props, { emit: (event, payload) => emitted.push({ event, payload }) });
    return { component, source, props, state, requests, emitted, toasts };
  })();
}

test('config.js 暴露 P0 高危与 Docker 增强路由', async () => {
  globalThis.window = createWindowMock();
  const { API } = await import(new URL('config.js', appBase).href);
  assert.equal(API.services.opsPrepare, '/Services/ops/prepare');
  assert.equal(API.services.dockerInspect('abc/1'), '/Services/Docker/Containers/abc%2F1/Inspect');
  assert.equal(API.services.dockerResources('cid'), '/Services/Docker/Containers/cid/Resources');
  assert.equal(API.services.dockerRecreate('cid'), '/Services/Docker/Containers/cid/Recreate');
  assert.equal(API.services.dockerUpgrade('cid'), '/Services/Docker/Containers/cid/Upgrade');
});

test('DangerConfirmModal: 打开自动调用 ops/prepare', async () => {
  const httpHandler = () => ({
    ok: true,
    data: { riskLevel: 'L2', preview: '影响预览', requireTypedTarget: null, confirmToken: 'tok-1' },
  });
  const { props, state, requests } = await loadDanger({ open: false, httpHandler });
  assert.equal(requests.length, 0);
  props.open = true;
  await flushAsync();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/Services/ops/prepare');
  assert.equal(requests[0].method, 'POST');
  assert.deepEqual(JSON.parse(JSON.stringify(requests[0].body)), { action: 'docker.recreate', target: 'cid-1', params: {} });
  assert.equal(state.profile.value.confirmToken, 'tok-1');
});

test('DangerConfirmModal: L2 必须勾选核对影响后才解锁确认', async () => {
  const { state, emitted } = await loadDanger({
    open: true,
    httpHandler: () => ({
      ok: true,
      data: { riskLevel: 'L2', preview: '将重建容器 cid-1', requireTypedTarget: null, confirmToken: 'tok-l2' },
    }),
  });
  await flushAsync();
  assert.equal(state.riskLevel.value, 'L2');
  assert.equal(state.profile.value.preview, '将重建容器 cid-1');
  assert.equal(state.canConfirm.value, false);
  state.confirm();
  assert.equal(emitted.length, 0);
  state.acknowledged.value = true;
  assert.equal(state.canConfirm.value, true);
  state.confirm();
  assert.deepEqual(JSON.parse(JSON.stringify(emitted[0])), { event: 'confirm', payload: { confirmToken: 'tok-l2', typedTarget: null } });
});

test('DangerConfirmModal: L3 需精确输入目标且 3 秒倒计时结束才解锁', async () => {
  const { state, emitted } = await loadDanger({
    open: true,
    action: 'files.remove',
    target: 'web-prod',
    httpHandler: () => ({
      ok: true,
      data: { riskLevel: 'L3', preview: 'Dry-Run: 删除 web-prod', requireTypedTarget: 'web-prod', confirmToken: 'tok-l3' },
    }),
  });
  await flushAsync();
  assert.equal(state.riskLevel.value, 'L3');
  assert.equal(state.countdown.value, 3);
  state.typedTarget.value = 'web-prod';
  assert.equal(state.canConfirm.value, false, '倒计时期间不得解锁');
  state.tickCountdown();
  state.tickCountdown();
  state.tickCountdown();
  assert.equal(state.countdown.value, 0);
  assert.equal(state.canConfirm.value, true);
  state.typedTarget.value = 'web-pro';
  assert.equal(state.canConfirm.value, false, '目标标识必须精确匹配');
  state.typedTarget.value = 'web-prod ';
  assert.equal(state.canConfirm.value, false, '尾随空格也不允许');
  state.typedTarget.value = 'web-prod';
  assert.equal(state.canConfirm.value, true);
  state.confirm();
  assert.deepEqual(JSON.parse(JSON.stringify(emitted[0])), { event: 'confirm', payload: { confirmToken: 'tok-l3', typedTarget: 'web-prod' } });
});

test('DangerConfirmModal: 取消与 Esc 关闭', async () => {
  const windowMock = createWindowMock();
  const { state, emitted } = await loadDanger({
    open: true,
    windowMock,
    httpHandler: () => ({ ok: true, data: { riskLevel: 'L2', preview: 'p', confirmToken: 'tok' } }),
  });
  await flushAsync();
  assert.ok(windowMock.listeners.keydown?.length >= 1);
  windowMock.listeners.keydown[0]({ key: 'Escape' });
  assert.ok(emitted.some((e) => e.event === 'close'));
  assert.ok(emitted.some((e) => e.event === 'update:open' && e.payload === false));
});

function baseDetail(overrides = {}) {
  return {
    id: 'cid-1',
    name: 'web',
    image: 'nginx:1.25',
    imageId: 'sha256:abcdef0123456789',
    env: [
      { name: 'APP_ENV', value: 'prod', isSensitive: false },
      { name: 'API_KEY', value: '******', isSensitive: true },
    ],
    portBindings: [{ containerPort: 80, protocol: 'tcp', hostPort: '8080', hostIp: '' }],
    binds: ['/data:/data'],
    networkMode: 'bridge',
    restartPolicy: { name: 'unless-stopped', maximumRetryCount: 0 },
    memoryBytes: 512 * 1024 * 1024,
    memorySwapBytes: 1024 * 1024 * 1024,
    nanoCpus: 1500000000,
    pidsLimit: 256,
    privileged: false,
    devices: [],
    isSelfContainer: false,
    ...overrides,
  };
}

async function loadManage({ open = true, container = { id: 'cid-1', names: ['/web'] }, httpHandler }) {
  const requests = [];
  const emitted = [];
  const toasts = [];
  const { component, source } = await loadModule(manageUrl, {
    '../../api/client.js': {
      http: async (url, options = {}) => {
        requests.push({ url, ...options });
        return httpHandler(url, options, requests.length);
      },
    },
    '../../config.js': { API: TEST_API },
    '../../store/toast.js': {
      toast: {
        success: (m) => toasts.push({ type: 'success', m }),
        error: (m) => toasts.push({ type: 'error', m }),
        info: (m) => toasts.push({ type: 'info', m }),
        warning: (m) => toasts.push({ type: 'warning', m }),
      },
    },
    '../AppIcon.js': AppIconStub,
    './DangerConfirmModal.js': {
      default: defineComponent({ name: 'DangerConfirmModal', props: ['open', 'action', 'target', 'params', 'title'], template: '<div></div>' }),
    },
  }, VueMock);
  const props = reactive({ open, container });
  const state = component.setup(props, { emit: (event, payload) => emitted.push({ event, payload }) });
  return { component, source, props, state, requests, emitted, toasts };
}

test('DockerManageModal: 加载 inspect 并渲染 3 个 Tab，敏感环境变量默认掩码', async () => {
  const { source, state, requests } = await loadManage({
    httpHandler: () => ({ ok: true, data: baseDetail() }),
  });
  await flushAsync();
  assert.equal(requests[0].url, '/Services/Docker/Containers/cid-1/Inspect');
  assert.equal(requests[0].method || 'GET', 'GET');
  assert.equal(Array.from(state.TABS, (t) => t.key).join(','), 'resources,params,upgrade');
  assert.equal(state.TABS.length, 3);
  assert.equal(state.resources.value.memoryMb, '512');
  assert.equal(state.resources.value.swapMb, '1024');
  assert.equal(state.resources.value.cpuCores, '1.5');
  assert.equal(state.resources.value.pidsLimit, 256);
  assert.equal(state.resources.value.restartPolicy, 'unless-stopped');
  assert.equal(state.envs.value.length, 2);
  assert.equal(state.envs.value[1].value, '', '敏感项必须以空值提交以保留后端原值');
  assert.equal(state.envs.value[1].isSensitive, true);
  assert.equal(source.includes("type=\"password\"") || source.includes("'password' : 'text'"), true);
  assert.equal(source.includes('placeholder="已掩码保留原值"') || source.includes('已掩码，留空保留原值'), true);
  assert.equal(state.ports.value.length, 1);
  assert.equal(state.binds.value.length, 1);
  assert.equal(state.networkMode.value, 'bridge');
  assert.equal(state.image.value, 'nginx:1.25');
});

test('DockerManageModal: 环境变量/端口/卷挂载支持增删改，硬件限额热更新不重启', async () => {
  const calls = [];
  const { state, emitted } = await loadManage({
    httpHandler: (url, options) => {
      calls.push({ url, options });
      if (url.endsWith('/Inspect')) return { ok: true, data: baseDetail() };
      return { ok: true, data: { success: true, message: '已热更新' } };
    },
  });
  await flushAsync();
  state.addEnv();
  state.envs.value[2].name = 'NEW_FLAG';
  state.envs.value[2].value = 'on';
  state.removeEnv(0);
  state.addPort();
  state.ports.value[1].containerPort = '443';
  state.ports.value[1].protocol = 'tcp';
  state.ports.value[1].hostPort = '8443';
  state.addBind();
  state.binds.value[1] = '/logs:/logs';
  state.resources.value.memoryMb = '1024';
  state.resources.value.cpuCores = '2';
  state.resources.value.pidsLimit = '128';
  state.resources.value.swapMb = '-1';
  await state.saveResources();
  const post = calls.find((c) => c.url.endsWith('/Resources'));
  assert.ok(post);
  assert.equal(post.options.method, 'POST');
  assert.equal(post.options.body.memoryBytes, 1024 * 1024 * 1024);
  assert.equal(post.options.body.memorySwapBytes, -1);
  assert.equal(post.options.body.nanoCpus, 2000000000);
  assert.equal(post.options.body.pidsLimit, 128);
  assert.deepEqual(JSON.parse(JSON.stringify(post.options.body.restartPolicy)), { name: 'unless-stopped', maximumRetryCount: 0 });
  assert.equal(state.feedback.value.type, 'success');
  assert.equal(emitted.length, 0, '硬件热更新不触发列表重建事件');
});

test('DockerManageModal: 自身容器在重建与升级 Tab 显示保护提示并禁用提交', async () => {
  const { source, state } = await loadManage({
    httpHandler: () => ({ ok: true, data: baseDetail({ isSelfContainer: true }) }),
  });
  await flushAsync();
  assert.equal(state.isSelf.value, true);
  assert.equal(source.includes('禁止安全重建'), true);
  assert.equal(source.includes('禁止镜像升级'), true);
  assert.equal(source.includes(':disabled="isSelf || executing"'), true);
  state.openRecreateConfirm();
  assert.equal(state.showDanger.value, false);
  state.openUpgradeConfirm();
  assert.equal(state.showDanger.value, false);
});

test('DockerManageModal: 重建先经 DangerConfirm 双重确认再执行，并携带 confirmToken', async () => {
  const calls = [];
  const { state, emitted } = await loadManage({
    httpHandler: (url, options) => {
      calls.push({ url, options });
      if (url.endsWith('/Inspect')) return { ok: true, data: baseDetail() };
      if (url.endsWith('/Recreate')) return { ok: true, data: { success: true, message: '容器已安全重建' } };
      return { ok: true, data: { success: true } };
    },
  });
  await flushAsync();
  state.openRecreateConfirm();
  assert.equal(state.showDanger.value, true);
  assert.equal(state.dangerAction.value, 'docker.recreate');
  assert.equal(state.dangerParams.value.image, 'nginx:1.25');
  assert.equal(state.dangerParams.value.env.find((e) => e.name === 'API_KEY').value, '');
  assert.equal(state.dangerParams.value.portBindings[0].containerPort, 80);
  assert.deepEqual(state.dangerParams.value.binds, ['/data:/data']);
  assert.equal(state.dangerParams.value.keepBackup, true);
  assert.equal(state.dangerParams.value.stopTimeoutSeconds, 10);
  assert.equal(calls.some((c) => c.url.endsWith('/Recreate')), false, '确认前不得发送重建请求');

  await state.onDangerConfirm({ confirmToken: 'tok-recreate', typedTarget: null });
  const post = calls.find((c) => c.url.endsWith('/Recreate'));
  assert.ok(post);
  assert.equal(post.options.method, 'POST');
  assert.equal(post.options.body.containerId, 'cid-1');
  assert.equal(post.options.body.confirmToken, 'tok-recreate');
  assert.equal(post.options.body.typedTarget, null);
  assert.equal(post.options.body.image, 'nginx:1.25');
  assert.equal(post.options.body.keepBackup, true);
  assert.deepEqual(
    emitted.map((e) => e.event),
    ['updated', 'close'],
  );
});

test('DockerManageModal: 镜像升级经双重确认，清晰反馈已是最新/升级成功/自动回滚', async () => {
  let upgradeCall = 0;
  const calls = [];
  const { state, emitted } = await loadManage({
    httpHandler: (url, options) => {
      calls.push({ url, options });
      if (url.endsWith('/Inspect')) return { ok: true, data: baseDetail() };
      if (url.endsWith('/Upgrade')) {
        upgradeCall += 1;
        if (upgradeCall === 1) {
          return { ok: true, data: { success: true, upgraded: false, message: '已是最新镜像，容器未重启' } };
        }
        if (upgradeCall === 2) {
          return { ok: true, data: { success: true, upgraded: true, message: '镜像已升级并安全重建容器' } };
        }
        return { ok: false, status: 400, data: { success: false, rolledBack: true, message: '启动新容器失败；已自动回滚恢复旧容器' } };
      }
      return { ok: true, data: { success: true } };
    },
  });
  await flushAsync();

  state.openUpgradeConfirm();
  assert.equal(state.showDanger.value, true);
  assert.equal(state.dangerAction.value, 'docker.upgrade');
  assert.deepEqual(JSON.parse(JSON.stringify(state.dangerParams.value)), { image: 'nginx:1.25', keepBackup: true });
  await state.onDangerConfirm({ confirmToken: 'tok-up-1', typedTarget: null });
  assert.match(state.feedback.value.text, /已是最新/);
  assert.equal(calls.filter((c) => c.url.endsWith('/Upgrade')).length, 1);
  assert.equal(calls.find((c) => c.url.endsWith('/Upgrade')).options.body.confirmToken, 'tok-up-1');

  state.openUpgradeConfirm();
  await state.onDangerConfirm({ confirmToken: 'tok-up-2', typedTarget: null });
  assert.match(state.feedback.value.text, /升级成功/);
  assert.ok(emitted.some((e) => e.event === 'updated'));

  state.openUpgradeConfirm();
  await state.onDangerConfirm({ confirmToken: 'tok-up-3', typedTarget: null });
  assert.match(state.feedback.value.text, /已自动回滚/);
  assert.equal(calls.filter((c) => c.url.endsWith('/Upgrade')).length, 3);
});

test('DockerSubmodule 接入 DockerManageModal 并在更新后刷新容器列表', async () => {
  const source = await readFile(new URL('components/services/DockerSubmodule.js', appBase), 'utf8');
  assert.match(source, /import DockerManageModal from '\.\/DockerManageModal\.js'/);
  assert.match(source, /openContainerManage/);
  assert.match(source, /<DockerManageModal[\s\S]*@updated="onContainerUpdated"/);
  assert.match(source, /配置\/升级/);
  const manageBtnMatches = source.match(/openContainerManage\(c\)/g) || [];
  assert.ok(manageBtnMatches.length >= 2, '桌面表格与移动端卡片均应提供配置/升级入口');
});
