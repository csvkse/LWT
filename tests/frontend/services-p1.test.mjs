import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { test } from 'node:test';
import {
  computed, defineComponent, nextTick, reactive, ref, watch,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/vendor/vue.esm-browser.prod.js';

const appBase = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/', import.meta.url);

function createWindowMock() {
  return { location: { origin: 'http://localhost', host: 'localhost', protocol: 'http:' } };
}

let cachedApi = null;
async function realApi() {
  if (cachedApi) return cachedApi;
  globalThis.window = globalThis.window || createWindowMock();
  const { API } = await import(new URL('config.js', appBase).href);
  cachedApi = API;
  return API;
}

function apiStub(overrides = {}) {
  const services = new Proxy(overrides, {
    get(target, prop) {
      if (prop in target) return target[prop];
      return (id) => `/Services/${String(prop)}/${encodeURIComponent(id || '')}`;
    },
  });
  return { services };
}

const VueMock = {
  computed, defineComponent, nextTick, reactive, ref, watch,
  onMounted(fn) { fn(); }, onActivated() {}, onUnmounted() {},
};
const AppIconStub = { default: defineComponent({ name: 'AppIcon', template: '<svg></svg>' }) };
const DangerStub = {
  default: defineComponent({
    name: 'DangerConfirmModal',
    props: ['open', 'action', 'target', 'params', 'title'],
    template: '<div></div>',
  }),
};
const toastStub = () => {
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
};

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

async function flushAsync(rounds = 8) {
  await nextTick();
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

async function loadServiceComponent(fileName, { httpHandler, extraExports = {}, API } = {}) {
  const requests = [];
  const emitted = [];
  const t = toastStub();
  const api = API || apiStub();
  const { component, source } = await loadModule(new URL(`components/services/${fileName}`, appBase), {
    vue: VueMock,
    '../../api/client.js': {
      http: async (url, options = {}) => {
        requests.push({ url, ...options });
        return httpHandler(url, options, requests.length);
      },
    },
    '../../config.js': { API: api },
    '../../store/toast.js': { toast: t.toast },
    '../../utils/format.js': {
      formatBytes: (n) => `${Number(n || 0)} B`,
      usageColor: () => ({ text: 'text-fg-primary' }),
    },
    '../ProcessSampleExplorer.js': {
      PROCESS_SORTS: [
        { value: 'cpu', label: '按 CPU' },
        { value: 'mem', label: '按内存' },
      ],
      sortProcessesBy: (list, sort) => {
        const arr = [...(list || [])];
        if (sort === 'mem') arr.sort((a, b) => (b.memBytes || 0) - (a.memBytes || 0));
        else arr.sort((a, b) => (b.cpuPercent || 0) - (a.cpuPercent || 0));
        return arr;
      },
    },
    '../AppIcon.js': AppIconStub,
    './DangerConfirmModal.js': DangerStub,
    ...extraExports,
  });
  const state = component.setup({}, { emit: (event, payload) => emitted.push({ event, payload }) });
  await flushAsync();
  return { component, source, state, requests, emitted, toasts: t.toasts };
}

test('config.js 补齐 P1 全部端点', async () => {
  const API = await realApi();
  assert.equal(API.services.dockerImageUpdates, '/Services/docker/image-updates');
  assert.equal(API.services.dockerImageUpdateScan, '/Services/docker/image-updates/scan');
  assert.equal(API.services.dockerImageUpdateSchedule, '/Services/docker/image-updates/schedule');
  assert.equal(API.services.hostInfo, '/Services/host/info');
  assert.equal(API.services.hostHostname, '/Services/host/hostname');
  assert.equal(API.services.hostTimezone, '/Services/host/timezone');
  assert.equal(API.services.hostSysctl, '/Services/host/sysctl');
  assert.equal(API.services.processDetail(123), '/Services/processes/123/detail');
  assert.equal(API.services.processSignal(123), '/Services/processes/123/signal');
  assert.equal(API.services.processRenice(123), '/Services/processes/123/renice');
  assert.equal(API.services.memoryState, '/Services/memory/state');
  assert.equal(API.services.memorySwappiness, '/Services/memory/swappiness');
  assert.equal(API.services.memoryDropCaches, '/Services/memory/drop-caches');
  assert.equal(API.services.memorySwapfile, '/Services/memory/swapfile');
  assert.equal(API.services.cpuGovernor, '/Services/cpu/governor');
  assert.equal(API.services.proxyConfig, '/Services/proxy/config');
  assert.equal(API.services.proxyTest, '/Services/proxy/test');
});

test('ServicesView MODULE_CATALOG 注册 process / host / memory-cpu / proxy 四个新子模块', async () => {
  const API = await realApi();
  const stubComponent = (name) => ({ default: defineComponent({ name, template: '<div></div>' }) });
  const { component, source } = await loadModule(new URL('views/ServicesView.js', appBase), {
    vue: VueMock,
    'vue-router': { useRoute: () => ({ query: {} }), useRouter: () => ({ replace() {}, push() {} }) },
    '../api/client.js': { http: async () => ({ ok: true, data: { operatingSystem: 'Linux', hasDockerSocket: true } }) },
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
  const state = component.setup({}, { emit() {} });
  const ids = state.allModules.value.map((m) => m.id);
  for (const id of ['process', 'host', 'memory-cpu', 'proxy']) {
    assert.ok(ids.includes(id), `缺少子模块 ${id}`);
  }
  const groups = (state.moduleCatalog.value || state.moduleCatalog).map((g) => g.group);
  assert.ok(groups.includes('主机与内核运维'));
  assert.match(source, /<HostKernelSubmodule[\s\S]*activeModuleId === 'host'/);
  assert.match(source, /<ProcessManagerSubmodule[\s\S]*activeModuleId === 'process'/);
  assert.match(source, /<MemoryCpuSubmodule[\s\S]*activeModuleId === 'memory-cpu'/);
  assert.match(source, /<GlobalProxySubmodule[\s\S]*activeModuleId === 'proxy'/);
});

test('DockerSubmodule 镜像更新扫描闭环：加载报告、手动扫描、定时计划与升级入口', async () => {
  const API = await realApi();
  const report1 = {
    lastCheckedAt: '2026-12-17T03:30:00Z',
    scanning: false,
    schedule: { enabled: true, dailyTime: '03:30' },
    items: [{ containerId: 'c1', status: 'UpdateAvailable' }],
    updateAvailableCount: 1,
  };
  const report2 = {
    ...report1,
    lastCheckedAt: '2026-12-17T10:00:00Z',
    items: [
      { containerId: 'c1', status: 'UpdateAvailable' },
      { containerId: 'c2', status: 'UpToDate' },
      { containerId: 'c3', status: 'UpdateAvailable' },
    ],
    updateAvailableCount: 2,
  };
  const containers = [
    { id: 'c1', names: ['/web'], image: 'nginx:latest', state: 'running', status: 'Up', ports: [] },
    { id: 'c2', names: ['/db'], image: 'postgres:16', state: 'running', status: 'Up', ports: [] },
  ];
  let savedSchedule = { enabled: true, dailyTime: '03:30' };
  const { state, source, requests } = await loadServiceComponent('DockerSubmodule.js', {
    API,
    extraExports: {
      'vue-router': { useRouter: () => ({ push() {} }) },
      '../../store/sheet.js': { openSheet() {} },
      './DockerPrunePanel.js': { default: defineComponent({ name: 'DockerPrunePanel', template: '<div></div>' }) },
      './DockerExecModal.js': { default: defineComponent({ name: 'DockerExecModal', template: '<div></div>' }) },
      './DockerManageModal.js': { default: defineComponent({ name: 'DockerManageModal', template: '<div></div>' }) },
      './DockerScanBar.js': { default: defineComponent({ name: 'DockerScanBar', template: '<div></div>' }) },
      './DockerLogsModal.js': { default: defineComponent({ name: 'DockerLogsModal', template: '<div></div>' }) },
      './dockerFormatters.js': {
        formatContainerState: (s) => String(s || '未知'),
        formatUniquePorts: () => [],
        formatPortsText: () => '-',
        formatBytes: (b) => `${b || 0} B`,
      },
    },
    httpHandler: (url, options) => {
      if (url.includes('/Docker/Containers')) return { ok: true, data: containers };
      if (url === '/Services/docker/image-updates' && (!options.method || options.method === 'GET')) {
        return { ok: true, data: { ...report1, schedule: { ...savedSchedule } } };
      }
      if (url === '/Services/docker/image-updates/scan') return { ok: true, data: report2 };
      if (url === '/Services/docker/image-updates/schedule') {
        savedSchedule = { enabled: options.body.enabled, dailyTime: options.body.dailyTime };
        return { ok: true, data: savedSchedule };
      }
      return { ok: true, data: [] };
    },
  });
  assert.ok(requests.some((r) => r.url === '/Services/docker/image-updates'));
  assert.equal(state.updateReport.value.updateAvailableCount, 1);
  assert.equal(state.hasImageUpdate('c1'), true);
  assert.equal(state.hasImageUpdate('c2'), false);
  assert.equal(state.formatCheckTime(null), '尚未扫描');

  await state.scanImageUpdates();
  const scanReq = requests.find((r) => r.url === '/Services/docker/image-updates/scan');
  assert.ok(scanReq);
  assert.equal(scanReq.method, 'POST');
  assert.equal(state.updateReport.value.updateAvailableCount, 2);
  assert.equal(state.hasImageUpdate('c2'), false);
  assert.equal(state.hasImageUpdate('c3'), true);

  state.schedule.value.enabled = false;
  state.schedule.value.dailyTime = '04:15';
  await state.saveSchedule();
  const schedReq = requests.find((r) => r.url === '/Services/docker/image-updates/schedule');
  assert.ok(schedReq);
  assert.equal(schedReq.method, 'PUT');
  assert.deepEqual(JSON.parse(JSON.stringify(schedReq.body)), { enabled: false, dailyTime: '04:15' });
  assert.equal(state.schedule.value.enabled, false);

  state.openContainerUpgrade(containers[0]);
  assert.equal(state.showManageModal.value, true);
  assert.equal(state.manageInitialTab.value, 'upgrade');
  assert.equal(state.manageContainer.value.id, 'c1');
  state.openContainerManage(containers[1]);
  assert.equal(state.manageInitialTab.value, 'resources');
  assert.match(source, /initial-tab="manageInitialTab"/);
  assert.ok((source.match(/hasImageUpdate\(c\.id\)/g) || []).length >= 2, '桌面与移动端都应有更新徽章');
  assert.ok((source.match(/openContainerUpgrade\(c\)/g) || []).length >= 2);
  assert.match(source, /有更新/);
  const scanBar = await readFile(new URL('components/services/DockerScanBar.js', appBase), 'utf8');
  assert.match(scanBar, /扫描更新/);
  assert.match(scanBar, /可升级/);
  assert.match(scanBar, /每日定时扫描/);
  assert.match(scanBar, /上次扫描/);
});

test('HostKernelSubmodule: 主机名/时区与 sysctl 模板受控提交均走 DangerConfirmModal', async () => {
  const API = await realApi();
  const sysctlData = {
    isSupported: true,
    entries: [
      { key: 'net.core.somaxconn', value: '128', description: '队列', editable: true },
      { key: 'vm.max_map_count', value: '65530', description: '映射', editable: true },
    ],
    allowedKeys: ['net.core.somaxconn', 'vm.max_map_count'],
  };
  const { state, source, requests } = await loadServiceComponent('HostKernelSubmodule.js', {
    API,
    httpHandler: (url, options = {}) => {
      const method = (options.method || 'GET').toUpperCase();
      if (url === '/Services/host/info') {
        return { ok: true, data: { hostname: 'old', staticHostname: 'old', timezone: 'UTC', isSupported: true, ntpEnabled: true } };
      }
      if (url === '/Services/host/sysctl' && method === 'GET') return { ok: true, data: sysctlData };
      if (url === '/Services/host/sysctl' && method === 'PUT') return { ok: true, data: { success: true, message: 'ok' } };
      if (url === '/Services/host/hostname') return { ok: true, data: { success: true, message: '主机名已更新' } };
      if (url === '/Services/host/timezone') return { ok: true, data: { success: true, message: '时区已更新' } };
      return { ok: true, data: { success: true } };
    },
  });
  assert.equal(state.info.value.hostname, 'old');
  assert.equal(state.hostnameInput.value, 'old');
  assert.equal(state.timezoneInput.value, 'UTC');
  assert.equal(state.pendingCount.value, 0);
  state.applyPreset(state.presets[0]);
  assert.equal(state.edits.value['net.core.somaxconn'], '4096');
  assert.equal(state.pendingCount.value, 1);
  state.openSysctlConfirm();
  assert.equal(state.showDanger.value, true);
  assert.deepEqual(JSON.parse(JSON.stringify(state.pendingValues.value)), { 'net.core.somaxconn': '4096' });
  await state.onDangerConfirm({ confirmToken: 'tok-sysctl', typedTarget: null });
  const put = requests.find((r) => r.url === '/Services/host/sysctl' && r.method === 'PUT');
  assert.ok(put);
  assert.deepEqual(JSON.parse(JSON.stringify(put.body)), { values: { 'net.core.somaxconn': '4096' }, confirmToken: 'tok-sysctl', typedTarget: null });

  state.hostnameInput.value = 'new-host';
  await state.saveHostname();
  const hostReq = requests.find((r) => r.url === '/Services/host/hostname');
  assert.equal(hostReq.method, 'PUT');
  assert.equal(hostReq.body.hostname, 'new-host');
  state.timezoneInput.value = 'Asia/Shanghai';
  await state.saveTimezone();
  const tzReq = requests.find((r) => r.url === '/Services/host/timezone');
  assert.equal(tzReq.method, 'PUT');
  assert.equal(tzReq.body.timezone, 'Asia/Shanghai');

  assert.match(source, /import DangerConfirmModal from '\.\/DangerConfirmModal\.js'/);
  assert.match(source, /<DangerConfirmModal[\s\S]*action="host\.sysctl"[\s\S]*@confirm="onDangerConfirm"/);
  assert.match(source, /sysctlEntries/);
  assert.match(source, /presets/);
});

test('ProcessManagerSubmodule: 列表搜索排序、详情抽屉与信号/renice 均经 DangerConfirmModal', async () => {
  const API = await realApi();
  const detail = {
    pid: 123, parentPid: 1, name: 'nginx', state: 'S', commandLine: 'nginx -g daemon off',
    cwd: '/', exe: '/usr/sbin/nginx', user: 'root', rssBytes: 2048, vmSizeBytes: 4096,
    openFiles: [{ fd: 1, target: '/var/log/nginx.log', type: 'file' }],
    protected: false, protectionReason: '', isKernelThread: false,
  };
  const { state, source, requests } = await loadServiceComponent('ProcessManagerSubmodule.js', {
    API,
    httpHandler: (url, options = {}) => {
      const method = (options.method || 'GET').toUpperCase();
      if (url === '/SystemStatus') {
        return { ok: true, data: { topCpuProcesses: [{ pid: 123, name: 'nginx', cpuPercent: 5, memBytes: 2048, memPercent: 1 }], topMemProcesses: [{ pid: 456, name: 'redis', cpuPercent: 1, memBytes: 8192, memPercent: 2 }] } };
      }
      if (url === '/Services/processes/123/detail' && method === 'GET') return { ok: true, data: detail };
      if (url.endsWith('/signal')) return { ok: true, data: { success: true, message: '已发送信号' } };
      if (url.endsWith('/renice')) return { ok: true, data: { success: true, message: '优先级已调整' } };
      return { ok: true, data: {} };
    },
  });
  assert.equal(state.processes.value.length, 2);
  assert.equal(state.filteredProcesses.value[0].pid, 123, '默认按 CPU 排序');
  state.sort.value = 'mem';
  assert.equal(state.filteredProcesses.value[0].pid, 456, '切换按内存排序');
  state.keyword.value = 'nginx';
  assert.equal(state.filteredProcesses.value.length, 1);
  assert.equal(state.filteredProcesses.value[0].pid, 123);

  await state.openProcess(state.processes.value[0]);
  assert.equal(requests.some((r) => r.url === '/Services/processes/123/detail'), true);
  assert.equal(state.detail.value.pid, 123);
  assert.equal(state.detail.value.openFiles.length, 1);
  assert.equal(state.actionsDisabled.value, false);

  state.openSignalConfirm('SIGKILL');
  assert.equal(state.showDanger.value, true);
  assert.equal(state.dangerAction.value, 'process.signal');
  assert.deepEqual(JSON.parse(JSON.stringify(state.dangerParams.value)), { signal: 'SIGKILL' });
  await state.onDangerConfirm({ confirmToken: 'tok-kill', typedTarget: '123' });
  const sigReq = requests.find((r) => r.url === '/Services/processes/123/signal');
  assert.ok(sigReq);
  assert.equal(sigReq.method, 'POST');
  assert.deepEqual(JSON.parse(JSON.stringify(sigReq.body)), { signal: 'SIGKILL', confirmToken: 'tok-kill', typedTarget: '123' });
  assert.equal(state.selectedPid.value, null);

  await state.openProcess(state.processes.value[0]);
  state.niceInput.value = 5;
  state.openReniceConfirm();
  assert.equal(state.dangerAction.value, 'process.renice');
  assert.deepEqual(JSON.parse(JSON.stringify(state.dangerParams.value)), { nice: 5 });
  await state.onDangerConfirm({ confirmToken: 'tok-r', typedTarget: null });
  const reniceReq = requests.find((r) => r.url === '/Services/processes/123/renice');
  assert.ok(reniceReq);
  assert.equal(reniceReq.method, 'POST');
  assert.deepEqual(JSON.parse(JSON.stringify(reniceReq.body)), { nice: 5 });

  assert.match(source, /import DangerConfirmModal from '\.\/DangerConfirmModal\.js'/);
  assert.match(source, /<DangerConfirmModal[\s\S]*:action="dangerAction"[\s\S]*@confirm="onDangerConfirm"/);
  assert.match(source, /role="dialog"/);
  assert.match(source, /aria-modal="true"/);
  assert.match(source, /SIGTERM/);
  assert.match(source, /SIGKILL/);
  assert.match(source, /renice/);
  assert.match(source, /Cmdline/);
  assert.match(source, /CWD/);
});

test('MemoryCpuSubmodule: Swapfile(L3)/drop_caches(L2) 走 DangerConfirmModal，CPU 不支持时只读提示', async () => {
  const API = await realApi();
  const memoryState = {
    memTotalBytes: 8000, memAvailableBytes: 4000, memFreeBytes: 2000,
    swapTotalBytes: 4096, swapFreeBytes: 2048, swapUsedBytes: 2048, swapCachedBytes: 100,
    swappiness: 60, swaps: [{ filename: '/swapfile', type: 'file', sizeBytes: 4096, usedBytes: 2048, priority: -2 }],
    swapfiles: ['/swapfile'], isSupported: true,
  };
  const governor = {
    supported: true, governor: 'powersave', availableGovernors: ['powersave', 'performance'],
    policies: [{ cpu: 'cpu0', governor: 'powersave', curFreqKhz: 2000000 }], message: '',
  };
  const { state, source, requests } = await loadServiceComponent('MemoryCpuSubmodule.js', {
    API,
    httpHandler: (url, options = {}) => {
      const method = (options.method || 'GET').toUpperCase();
      if (url === '/Services/memory/state') return { ok: true, data: memoryState };
      if (url === '/Services/cpu/governor' && method === 'GET') return { ok: true, data: governor };
      if (url === '/Services/cpu/governor' && method === 'PUT') return { ok: true, data: { success: true, message: '已切换' } };
      if (url === '/Services/memory/swappiness') return { ok: true, data: { success: true, message: '已设置' } };
      if (url === '/Services/memory/swapfile') return { ok: true, data: { success: true, message: 'Swapfile 已创建' } };
      if (url === '/Services/memory/drop-caches') return { ok: true, data: { success: true, message: '缓存已释放' } };
      return { ok: true, data: {} };
    },
  });
  assert.equal(state.memory.value.swaps.length, 1);
  assert.equal(state.swappinessInput.value, 60);
  assert.equal(state.governorInput.value, 'powersave');
  state.swappinessInput.value = 20;
  await state.saveSwappiness();
  const swReq = requests.find((r) => r.url === '/Services/memory/swappiness');
  assert.equal(swReq.method, 'PUT');
  assert.deepEqual(JSON.parse(JSON.stringify(swReq.body)), { swappiness: 20 });

  state.openSwapConfirm();
  assert.equal(state.showDanger.value, true);
  assert.equal(state.dangerAction.value, 'memory.swapfile');
  assert.deepEqual(JSON.parse(JSON.stringify(state.dangerParams.value)), { action: 'create', path: '/swapfile', sizeMb: 512 });
  await state.onDangerConfirm({ confirmToken: 'tok-swap', typedTarget: '/swapfile' });
  const swapReq = requests.find((r) => r.url === '/Services/memory/swapfile');
  assert.ok(swapReq);
  assert.equal(swapReq.method, 'POST');
  assert.deepEqual(JSON.parse(JSON.stringify(swapReq.body)), { action: 'create', path: '/swapfile', sizeMb: 512, confirmToken: 'tok-swap', typedTarget: '/swapfile' });

  state.openDropCacheConfirm(2);
  assert.equal(state.dangerAction.value, 'memory.drop_caches');
  assert.deepEqual(JSON.parse(JSON.stringify(state.dangerParams.value)), { level: 2 });
  await state.onDangerConfirm({ confirmToken: 'tok-drop', typedTarget: null });
  const dropReq = requests.find((r) => r.url === '/Services/memory/drop-caches');
  assert.equal(dropReq.method, 'POST');
  assert.deepEqual(JSON.parse(JSON.stringify(dropReq.body)), { level: 2, confirmToken: 'tok-drop', typedTarget: null });

  state.governorInput.value = 'performance';
  await state.saveGovernor();
  const govReq = requests.find((r) => r.url === '/Services/cpu/governor' && r.method === 'PUT');
  assert.ok(govReq);
  assert.deepEqual(JSON.parse(JSON.stringify(govReq.body)), { governor: 'performance' });

  assert.match(source, /import DangerConfirmModal from '\.\/DangerConfirmModal\.js'/);
  assert.match(source, /<DangerConfirmModal[\s\S]*:params="dangerParams"[\s\S]*@confirm="onDangerConfirm"/);
  assert.match(source, /governor\.supported === false/);
  assert.match(source, /未检测到 cpufreq 调频节点/);
});

test('GlobalProxySubmodule: 分层代理、密码留空保留、连通性测试与 L2 双重确认下发', async () => {
  const API = await realApi();
  const cfg = {
    enabled: true, httpProxy: 'http://127.0.0.1:7890', httpsProxy: '', noProxy: 'localhost',
    username: 'user1', hasPassword: true, passwordMask: '******',
    systemEnabled: true, dockerEnabled: true, aptEnabled: false, isSupported: true,
  };
  const { state, source, requests } = await loadServiceComponent('GlobalProxySubmodule.js', {
    API,
    httpHandler: (url, options = {}) => {
      const method = (options.method || 'GET').toUpperCase();
      if (url === '/Services/proxy/config' && method === 'GET') return { ok: true, data: cfg };
      if (url === '/Services/proxy/config' && method === 'PUT') return { ok: true, data: { success: true, message: '已下发' } };
      if (url === '/Services/proxy/test') return { ok: true, data: { success: true, message: 'OK', latencyMs: 88, statusCode: 204 } };
      return { ok: true, data: {} };
    },
  });
  assert.equal(state.config.value.systemEnabled, true);
  assert.equal(state.form.httpProxy, 'http://127.0.0.1:7890');
  assert.equal(state.form.password, '');
  assert.equal(state.form.applySystem, true);
  assert.equal(state.form.applyDocker, true);
  assert.equal(state.form.applyApt, false);

  state.openProxyConfirm();
  assert.equal(state.showDanger.value, true);
  assert.equal(state.pendingPayload.value.password, '', '密码留空必须提交空串以保留后端原密码');
  assert.equal(state.pendingPayload.value.reloadDocker, false);
  assert.deepEqual(Object.keys(state.pendingPayload.value).sort(), [
    'applyApt', 'applyDocker', 'applySystem', 'enabled', 'httpProxy', 'httpsProxy',
    'noProxy', 'password', 'reloadDocker', 'username',
  ]);
  await state.onDangerConfirm({ confirmToken: 'tok-proxy', typedTarget: null });
  const put = requests.find((r) => r.url === '/Services/proxy/config' && r.method === 'PUT');
  assert.ok(put);
  assert.equal(put.body.confirmToken, 'tok-proxy');
  assert.equal(put.body.password, '');
  assert.equal(put.body.httpProxy, 'http://127.0.0.1:7890');

  state.form.password = 'new-secret';
  state.form.reloadDocker = true;
  state.openProxyConfirm();
  assert.equal(state.pendingPayload.value.password, 'new-secret');
  assert.equal(state.pendingPayload.value.reloadDocker, true);

  await state.testProxy();
  const testReq = requests.find((r) => r.url === '/Services/proxy/test');
  assert.ok(testReq);
  assert.equal(testReq.method, 'POST');
  assert.deepEqual(JSON.parse(JSON.stringify(testReq.body)), { url: null });
  assert.equal(state.testResult.value.success, true);
  assert.equal(state.testResult.value.latencyMs, 88);

  state.testUrl.value = 'https://example.com/health';
  await state.testProxy();
  const testReqs = requests.filter((r) => r.url === '/Services/proxy/test');
  assert.deepEqual(JSON.parse(JSON.stringify(testReqs[testReqs.length - 1].body)), { url: 'https://example.com/health' });

  assert.match(source, /import DangerConfirmModal from '\.\/DangerConfirmModal\.js'/);
  assert.match(source, /<DangerConfirmModal[\s\S]*action="proxy\.update"[\s\S]*@confirm="onDangerConfirm"/);
  assert.match(source, /留空保留原密码/);
  assert.match(source, /type="password"/);
});
