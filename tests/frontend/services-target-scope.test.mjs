import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { test } from 'node:test';
import {
  computed, defineComponent, nextTick, reactive, ref, watch,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/vendor/vue.esm-browser.prod.js';

const appBase = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/', import.meta.url);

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

let cachedApi = null;
async function realApi() {
  if (cachedApi) return cachedApi;
  globalThis.window = globalThis.window || createWindowMock();
  const { API } = await import(new URL('config.js', appBase).href);
  cachedApi = API;
  return API;
}

const VueMock = {
  computed, defineComponent, nextTick, reactive, ref, watch,
  onMounted(fn) { fn(); }, onActivated() {}, onUnmounted() {},
};
const AppIconStub = { default: defineComponent({ name: 'AppIcon', template: '<svg></svg>' }) };
const DangerStub = {
  default: defineComponent({
    name: 'DangerConfirmModal',
    props: ['open', 'action', 'target', 'params', 'title', 'scope'],
    template: '<div></div>',
  }),
};

function toastStub() {
  const toasts = [];
  return {
    toasts,
    toast: {
      success: (m) => toasts.push({ type: 'success', m }),
      error: (m) => toasts.push({ type: 'error', m }),
      warning: (m) => toasts.push({ type: 'warning', m }),
      info: (m) => toasts.push({ type: 'info', m }),
    },
  };
}

async function loadModule(url, exportMap) {
  const context = vm.createContext({ window: globalThis.window || createWindowMock(), setInterval, clearInterval });
  const source = await readFile(url, 'utf8');
  const module = new vm.SourceTextModule(source, { context });
  await module.link((specifier) => {
    const values = exportMap[specifier];
    assert.ok(values, `Unexpected dependency: ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [name, value] of Object.entries(values)) this.setExport(name, value);
    }, { context });
  });
  await module.evaluate();
  return { component: module.namespace.default, source };
}

async function flushAsync(rounds = 10) {
  await nextTick();
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

function stubComponent(name) {
  return { default: defineComponent({ name, template: '<div></div>' }) };
}

test('EnvironmentBanner: 仅容器环境渲染容器/宿主分段切换器并透传 update:targetScope', async () => {
  const { component, source } = await loadModule(new URL('components/services/EnvironmentBanner.js', appBase), {
    vue: VueMock,
    '../AppIcon.js': AppIconStub,
  });
  assert.match(source, /isDockerContainer/);
  assert.match(source, /宿主主机/);
  assert.match(source, /当前容器/);
  assert.match(source, /当前作用域：容器自身/);
  assert.match(source, /v-if="env\.isDockerContainer"/);
  assert.match(source, /v-if="effectiveScope !== 'container'"/);
  assert.match(source, /容器自身视图/);

  const emitted = [];
  const props = reactive({ env: { isDockerContainer: true }, loading: false, targetScope: 'host' });
  const state = component.setup(props, { emit: (event, payload) => emitted.push({ event, payload }) });
  assert.equal(state.effectiveScope.value, 'host');
  state.setTargetScope('container');
  assert.deepEqual(emitted.pop(), { event: 'update:targetScope', payload: 'container' });
  props.targetScope = 'container';
  assert.equal(state.effectiveScope.value, 'container');
  assert.equal(component.emits.includes('update:targetScope'), true);
});

test('ServicesView: ?scope= 路由双向同步、宿主专属模块提示条与子模块透传', async () => {
  const API = await realApi();
  const replaceCalls = [];
  const route = reactive({ query: { module: 'docker', scope: 'container' } });
  const envScopes = [];
  const { component, source } = await loadModule(new URL('views/ServicesView.js', appBase), {
    vue: VueMock,
    'vue-router': {
      useRoute: () => route,
      useRouter: () => ({ replace: (loc) => replaceCalls.push(loc), push() {} }),
    },
    '../api/client.js': {
      http: async (url, opts) => {
        if (url === API.services.environment) envScopes.push(opts?.params?.scope);
        return { ok: true, data: { operatingSystem: 'Linux', hasDockerSocket: true, isDockerContainer: true } };
      },
    },
    '../config.js': { API },
    '../store/toast.js': { toast: toastStub().toast },
    '../components/services/EnvironmentBanner.js': stubComponent('EnvironmentBanner'),
    '../components/services/SystemdSubmodule.js': stubComponent('SystemdSubmodule'),
    '../components/services/DockerSubmodule.js': stubComponent('DockerSubmodule'),
    '../components/services/SshSubmodule.js': stubComponent('SshSubmodule'),
    '../components/services/SambaSubmodule.js': stubComponent('SambaSubmodule'),
    '../components/services/NetworkFirewallSubmodule.js': stubComponent('NetworkFirewallSubmodule'),
    '../components/services/HostKernelSubmodule.js': stubComponent('HostKernelSubmodule'),
    '../components/services/ProcessManagerSubmodule.js': stubComponent('ProcessManagerSubmodule'),
    '../components/services/MemoryCpuSubmodule.js': stubComponent('MemoryCpuSubmodule'),
    '../components/services/GlobalProxySubmodule.js': stubComponent('GlobalProxySubmodule'),
    '../components/services/DiskManagementSubmodule.js': stubComponent('DiskManagementSubmodule'),
    '../components/services/PackageManagerSubmodule.js': stubComponent('PackageManagerSubmodule'),
    '../components/AppIcon.js': AppIconStub,
  });
  assert.match(source, /:target-scope="targetScope"/);
  assert.match(source, /@update:target-scope="setTargetScope"/);
  assert.match(source, /visibleModuleCatalog/);
  for (const tag of ['HostKernelSubmodule', 'ProcessManagerSubmodule', 'MemoryCpuSubmodule', 'GlobalProxySubmodule', 'PackageManagerSubmodule']) {
    assert.match(source, new RegExp(`<${tag}[\\s\\S]{0,200}:target-scope="targetScope"`));
  }

  const state = component.setup({}, { emit() {} });
  assert.equal(state.targetScope.value, 'container');
  assert.equal(state.activeModuleId.value, 'host', '容器态应自动从仅宿主机模块切到 host');
  assert.equal(envScopes[0], 'container', '初始加载环境画像应携带当前 scope');
  const containerIds = state.allModules.value.map((m) => m.id);
  for (const id of ['docker', 'systemd', 'disk', 'ssh', 'samba']) {
    assert.equal(containerIds.includes(id), false, `容器视图应直接隐藏宿主机专属模块 ${id}`);
  }
  for (const id of ['host', 'process', 'memory-cpu', 'packages', 'network', 'proxy']) {
    assert.equal(containerIds.includes(id), true, `容器视图应保留支持的模块 ${id}`);
  }

  route.query.scope = 'host';
  await flushAsync();
  assert.equal(state.targetScope.value, 'host');
  assert.equal(state.allModules.value.some((m) => m.id === 'docker'), true, '切回宿主机应恢复全部模块');

  state.activeModuleId.value = 'docker';
  state.setTargetScope('container');
  assert.equal(state.targetScope.value, 'container');
  assert.equal(state.activeModuleId.value, 'host', '从 docker 切到容器时应自动切到 host');
  assert.equal(envScopes[envScopes.length - 1], 'container', '切换作用域时应同步刷新顶部环境状态栏');
  const last = replaceCalls[replaceCalls.length - 1];
  assert.equal(last.path, '/services');
  assert.equal(last.query.scope, 'container');
  assert.equal(last.query.module, 'host');
});

test('DangerConfirmModal: scope prop 透传到 ops/prepare 并展示作用域徽章', async () => {
  const requests = [];
  const emitted = [];
  globalThis.window = createWindowMock();
  const { component, source } = await loadModule(new URL('components/services/DangerConfirmModal.js', appBase), {
    vue: VueMock,
    '../../api/client.js': {
      http: async (url, options = {}) => {
        requests.push({ url, ...options });
        return { ok: true, data: { riskLevel: 'L2', preview: '预览', confirmToken: 'tok-1' } };
      },
    },
    '../../config.js': { API: { services: { opsPrepare: '/Services/ops/prepare' } } },
    '../AppIcon.js': AppIconStub,
  });
  assert.match(source, /\[宿主主机\]/);
  assert.match(source, /\[当前容器\]/);
  assert.match(source, /scopeLabel/);

  const props = reactive({ open: false, action: 'host.sysctl', target: 'sysctl', params: { a: 1 }, title: '测试', scope: 'container' });
  const state = component.setup(props, { emit: (event, payload) => emitted.push({ event, payload }) });
  props.open = true;
  await flushAsync();
  assert.equal(state.effectiveScope.value, 'container');
  assert.equal(state.scopeLabel.value, '[当前容器]');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/Services/ops/prepare');
  assert.equal(requests[0].params.scope, 'container');
  assert.equal(requests[0].body.scope, 'container');

  props.scope = 'host';
  props.open = false;
  await flushAsync();
  props.open = true;
  await flushAsync();
  const hostReq = requests[requests.length - 1];
  assert.equal(hostReq.params.scope, 'host');
  assert.equal(hostReq.body.scope, 'host');
  assert.equal(state.scopeLabel.value, '[宿主主机]');
});

async function loadService(fileName, { props = {}, httpHandler, extraExports = {} } = {}) {
  const API = await realApi();
  const requests = [];
  const toasts = toastStub();
  const { component, source } = await loadModule(new URL(`components/services/${fileName}`, appBase), {
    vue: VueMock,
    '../../api/client.js': {
      http: async (url, options = {}) => {
        requests.push({ url, ...options });
        return httpHandler ? httpHandler(url, options) : { ok: true, data: {} };
      },
    },
    '../../config.js': { API },
    '../../store/toast.js': { toast: toasts.toast },
    '../../utils/format.js': { formatBytes: (n) => `${Number(n || 0)} B`, usageColor: () => ({ text: '' }) },
    '../AppIcon.js': AppIconStub,
    './DangerConfirmModal.js': DangerStub,
    ...extraExports,
  });
  const state = component.setup(props, { emit() {} });
  await flushAsync();
  return { component, source, state, requests, toasts };
}

test('P1/P3 子模块：请求携带 scope 且监听 targetScope 自动重载', async () => {
  const cases = [
    {
      file: 'HostKernelSubmodule.js',
      handler: (url) => {
        if (url === '/Services/host/info') return { ok: true, data: { hostname: 'h1', isSupported: true } };
        if (url === '/Services/host/sysctl') return { ok: true, data: { entries: [], isSupported: true, readOnlyReason: '内核参数仅宿主机可修改' } };
        return { ok: true, data: {} };
      },
      probe: '/Services/host/info',
      extra: { extraExports: {} },
      assertContainer: (state, source) => {
        assert.equal(state.isContainer.value, true);
        assert.match(source, /内核参数仅宿主机可修改|readOnlyReason/);
        assert.match(source, /:scope="effectiveScope"/);
      },
    },
    {
      file: 'ProcessManagerSubmodule.js',
      handler: () => ({ ok: true, data: { topCpuProcesses: [], topMemProcesses: [] } }),
      probe: '/SystemStatus',
      extra: { extraExports: { '../ProcessSampleExplorer.js': { PROCESS_SORTS: [{ value: 'cpu', label: 'CPU' }], sortProcessesBy: (l) => l } } },
      assertContainer: (state, source) => {
        assert.match(source, /:scope="effectiveScope"/);
      },
    },
    {
      file: 'MemoryCpuSubmodule.js',
      handler: (url) => {
        if (url === '/Services/memory/state') return { ok: true, data: { swaps: [], swapfiles: [], isSupported: true } };
        if (url === '/Services/cpu/governor') return { ok: true, data: { supported: false, availableGovernors: [], policies: [] } };
        return { ok: true, data: {} };
      },
      probe: '/Services/memory/state',
      extra: { extraExports: {} },
      assertContainer: (state, source) => {
        assert.equal(state.isContainer.value, true);
        assert.match(source, /当前处于容器视图：Swapfile/);
        assert.match(source, /:scope="effectiveScope"/);
      },
    },
    {
      file: 'GlobalProxySubmodule.js',
      handler: () => ({ ok: true, data: { enabled: false, isSupported: true } }),
      probe: '/Services/proxy/config',
      extra: { extraExports: {} },
      assertContainer: (state, source) => {
        assert.equal(state.isContainer.value, true);
        assert.doesNotMatch(source, /Docker Daemon 代理配置仅宿主机支持/);
        assert.match(source, /v-if="!isContainer"[^>]*>Docker/);
        assert.match(source, /:scope="effectiveScope"/);
      },
    },
    {
      file: 'PackageManagerSubmodule.js',
      handler: (url) => {
        if (url === '/Services/packages/status') return { ok: true, data: { manager: 'apt', supported: true } };
        if (url.startsWith('/Services/packages/list')) return { ok: true, data: { items: [], total: 0, supported: true } };
        return { ok: true, data: {} };
      },
      probe: '/Services/packages/status',
      extra: { extraExports: {} },
      assertContainer: (state, source) => {
        assert.match(source, /:scope="effectiveScope"/);
      },
    },
  ];

  for (const c of cases) {
    const props = reactive({ targetScope: 'host' });
    const { source, state, requests } = await loadService(c.file, {
      props,
      httpHandler: c.handler,
      ...(c.extra || {}),
    });
    const initial = requests.find((r) => r.url === c.probe);
    assert.ok(initial, `${c.file} 初始请求缺失`);
    assert.equal(initial.params?.scope, 'host', `${c.file} 初始请求应带 scope=host`);

    const before = requests.length;
    props.targetScope = 'container';
    await flushAsync();
    const refreshed = requests.slice(before).find((r) => r.url === c.probe);
    assert.ok(refreshed, `${c.file} 切换 targetScope 后应自动重载`);
    assert.equal(refreshed.params?.scope, 'container', `${c.file} 重载请求应带 scope=container`);

    c.assertContainer(state, source);
  }
});
