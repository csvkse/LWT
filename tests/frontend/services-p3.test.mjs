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

async function flushAsync(rounds = 10) {
  await nextTick();
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

function stubComponent(name) {
  return { default: defineComponent({ name, template: '<div></div>' }) };
}

async function loadComponent(fileName, { props = {}, httpHandler, extraExports = {}, API } = {}) {
  const requests = [];
  const emitted = [];
  const t = toastStub();
  const api = API || await realApi();
  const { component, source } = await loadModule(new URL(`components/services/${fileName}`, appBase), {
    vue: VueMock,
    '../../api/client.js': {
      http: async (url, options = {}) => {
        requests.push({ url, ...options });
        return httpHandler ? httpHandler(url, options, requests.length) : { ok: true, data: {} };
      },
    },
    '../../config.js': { API: api },
    '../../store/toast.js': { toast: t.toast },
    '../../utils/format.js': { formatBytes: (n) => `${Number(n || 0)} B` },
    '../AppIcon.js': AppIconStub,
    './DangerConfirmModal.js': DangerStub,
    ...extraExports,
  });
  const state = component.setup(props, { emit: (event, payload) => emitted.push({ event, payload }) });
  await flushAsync();
  return { component, source, state, requests, emitted, toasts: t.toasts };
}

test('config.js 补齐 P3 磁盘分区/格式化与系统软件管理端点', async () => {
  const API = await realApi();
  assert.equal(API.services.diskPartition, '/Services/disks/partition');
  assert.equal(API.services.diskFormat, '/Services/disks/format');
  assert.equal(API.services.packagesStatus, '/Services/packages/status');
  assert.equal(
    API.services.packagesList({ query: 'nginx', filter: 'upgradable', limit: 50, offset: 10 }),
    '/Services/packages/list?query=nginx&filter=upgradable&limit=50&offset=10',
  );
  assert.equal(API.services.packagesList({ filter: 'all' }), '/Services/packages/list');
  assert.equal(API.services.packagesAction, '/Services/packages/action');
});

test('ServicesView 注册 packages（系统软件管理）并挂载 PackageManagerSubmodule', async () => {
  const API = await realApi();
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
  const packages = state.allModules.value.find((m) => m.id === 'packages');
  assert.ok(packages, '缺少 packages 子模块');
  assert.equal(packages.name, '系统软件管理');
  assert.equal(packages.icon, 'package');
  assert.match(source, /<PackageManagerSubmodule[\s\S]*activeModuleId === 'packages'/);
});

test('DiskPartitionModal: 系统盘/已挂载禁用，白名单文件系统与 L3 强确认提交', async () => {
  const API = await realApi();
  const systemTarget = {
    name: 'sda', kname: 'sda', path: '/dev/sda', type: 'disk', isSystemDisk: true, isMounted: true, children: [],
  };
  const blocked = await loadComponent('DiskPartitionModal.js', {
    API,
    props: { open: true, mode: 'partition', target: systemTarget },
  });
  assert.match(blocked.state.disabledReason.value, /系统盘/);
  blocked.state.openDanger();
  assert.equal(blocked.state.showDanger.value, false, '系统盘不得打开 L3 确认弹窗');
  assert.match(blocked.source, /<DangerConfirmModal[\s\S]*:action="dangerAction"[\s\S]*@confirm="onDangerConfirm"/);
  assert.match(blocked.source, /L3 强确认/);

  const partitionTarget = {
    name: 'sdb', kname: 'sdb', path: '/dev/sdb', type: 'disk', isSystemDisk: false, isMounted: false, children: [],
  };
  const part = await loadComponent('DiskPartitionModal.js', {
    API,
    props: { open: true, mode: 'partition', target: partitionTarget },
    httpHandler: (url) => {
      if (url === '/Services/disks/partition') return { ok: true, data: { success: true, message: '分区完成' } };
      return { ok: true, data: {} };
    },
  });
  assert.equal(part.state.disabledReason.value, '');
  part.state.form.sizeMb = '1024';
  part.state.openDanger();
  assert.equal(part.state.showDanger.value, true);
  assert.equal(part.state.dangerAction.value, 'disk.partition');
  assert.equal(part.state.dangerTarget.value, '/dev/sdb');
  assert.deepEqual(JSON.parse(JSON.stringify(part.state.dangerParams.value)), {
    device: '/dev/sdb', partitionTable: 'gpt', sizeMb: 1024,
  });
  await part.state.onDangerConfirm({ confirmToken: 'tok-p', typedTarget: '/dev/sdb' });
  const pReq = part.requests.find((r) => r.url === '/Services/disks/partition');
  assert.ok(pReq);
  assert.equal(pReq.method, 'POST');
  assert.deepEqual(JSON.parse(JSON.stringify(pReq.body)), {
    device: '/dev/sdb', partitionTable: 'gpt', sizeMb: 1024, confirmToken: 'tok-p', typedTarget: '/dev/sdb',
  });
  assert.equal(part.emitted.some((e) => e.event === 'done'), true);

  const formatTarget = {
    name: 'sdb1', kname: 'sdb1', path: '/dev/sdb1', type: 'part', isSystemDisk: false, isMounted: false,
    parentIsSystemDisk: false, children: [],
  };
  const fmt = await loadComponent('DiskPartitionModal.js', {
    API,
    props: { open: true, mode: 'format', target: formatTarget },
    httpHandler: (url) => {
      if (url === '/Services/disks/format') return { ok: true, data: { success: true, message: '格式化完成' } };
      return { ok: true, data: {} };
    },
  });
  fmt.state.form.fileSystem = 'bogus';
  fmt.state.openDanger();
  assert.equal(fmt.state.showDanger.value, false, '非白名单文件系统必须被拒绝');
  fmt.state.form.fileSystem = 'xfs';
  fmt.state.form.label = 'data_1';
  fmt.state.openDanger();
  assert.equal(fmt.state.dangerAction.value, 'disk.format');
  assert.equal(fmt.state.dangerTarget.value, '/dev/sdb1');
  assert.deepEqual(JSON.parse(JSON.stringify(fmt.state.dangerParams.value)), {
    device: '/dev/sdb1', fileSystem: 'xfs', label: 'data_1',
  });
  await fmt.state.onDangerConfirm({ confirmToken: 'tok-f', typedTarget: '/dev/sdb1' });
  const fReq = fmt.requests.find((r) => r.url === '/Services/disks/format');
  assert.ok(fReq);
  assert.deepEqual(JSON.parse(JSON.stringify(fReq.body)), {
    device: '/dev/sdb1', fileSystem: 'xfs', label: 'data_1', confirmToken: 'tok-f', typedTarget: '/dev/sdb1',
  });

  const mountedTarget = {
    name: 'sdc1', kname: 'sdc1', path: '/dev/sdc1', type: 'part', isSystemDisk: false, isMounted: true,
    mountPoint: '/mnt/data', children: [],
  };
  const mounted = await loadComponent('DiskPartitionModal.js', {
    API, props: { open: true, mode: 'format', target: mountedTarget },
  });
  assert.match(mounted.state.disabledReason.value, /已挂载/);
  const systemChild = await loadComponent('DiskPartitionModal.js', {
    API,
    props: { open: true, mode: 'format', target: { ...formatTarget, parentIsSystemDisk: true } },
  });
  assert.match(systemChild.state.disabledReason.value, /系统盘/);
});

test('DiskManagementSubmodule 接入 DiskPartitionModal 并暴露分区/格式化入口守卫', async () => {
  const API = await realApi();
  const topology = {
    isSupported: true,
    message: '',
    devices: [
      {
        name: 'sdb', kname: 'sdb', path: '/dev/sdb', type: 'disk', sizeBytes: 2147483648, fsType: '', uuid: '',
        mountPoint: '', model: 'DataDisk', isSystemDisk: false, isMounted: false,
        children: [
          { name: 'sdb1', kname: 'sdb1', path: '/dev/sdb1', type: 'part', sizeBytes: 1073741824, fsType: 'ext4', uuid: '', mountPoint: '', model: '', isSystemDisk: false, isMounted: false, children: [] },
        ],
      },
      {
        name: 'sda', kname: 'sda', path: '/dev/sda', type: 'disk', sizeBytes: 1073741824, fsType: 'ext4', uuid: '',
        mountPoint: '/', model: 'SystemDisk', isSystemDisk: true, isMounted: true, children: [],
      },
    ],
  };
  const { state, source } = await loadComponent('DiskManagementSubmodule.js', {
    API,
    extraExports: {
      'vue-router': { useRouter: () => ({ push() {} }) },
      './DiskPartitionModal.js': stubComponent('DiskPartitionModal'),
    },
    httpHandler: (url, options = {}) => {
      if (url === '/Services/disks/topology' && (options.method || 'GET') === 'GET') return { ok: true, data: topology };
      return { ok: true, data: {} };
    },
  });
  const sdb = state.rows.value.find((r) => r.kname === 'sdb');
  const sdb1 = state.rows.value.find((r) => r.kname === 'sdb1');
  const sda = state.rows.value.find((r) => r.kname === 'sda');
  assert.equal(state.canPartition(sdb), true);
  assert.equal(state.canFormat(sdb1), true);
  assert.equal(state.canPartition(sda), false, '系统盘禁止分区');
  assert.equal(state.canFormat(sda), false, '系统盘禁止格式化');
  assert.match(state.partitionReason(sda), /系统盘/);
  assert.equal(sdb1.parentIsSystemDisk, false);
  state.openPartition(sdb);
  assert.equal(state.showPartitionModal.value, true);
  assert.equal(state.partitionMode.value, 'partition');
  state.closePartitionModal();
  state.openFormat(sdb1);
  assert.equal(state.partitionMode.value, 'format');
  assert.equal(state.partitionTarget.value.kname, 'sdb1');
  assert.match(source, /<DiskPartitionModal[\s\S]*:mode="partitionMode"[\s\S]*@done="onPartitionDone\(\)"/);
  assert.match(source, /分区/);
  assert.match(source, /格式化/);
});

test('PackageManagerSubmodule: 不支持时只读降级，支持 apt 时列表/筛选/刷新/安装升级卸载确认', async () => {
  const API = await realApi();
  const degraded = await loadComponent('PackageManagerSubmodule.js', {
    API,
    httpHandler: (url) => {
      if (url === '/Services/packages/status') {
        return { ok: true, data: { manager: 'none', supported: false, installedCount: 0, upgradableCount: 0, message: '未找到 apt/dnf/apk' } };
      }
      if (url.startsWith('/Services/packages/list')) {
        return { ok: true, data: { items: [], total: 0, offset: 0, limit: 100, supported: false, manager: 'none', message: '未找到包管理器' } };
      }
      return { ok: true, data: {} };
    },
  });
  assert.equal(degraded.state.supported.value, false);
  assert.equal(degraded.state.managerLabel.value, '未检测到');
  assert.match(degraded.source, /只读降级状态/);
  assert.equal(degraded.requests.some((r) => r.method === 'POST'), false, '降级态不得发起写请求');

  const pkg = {
    name: 'nginx', installedVersion: '1.24.0', candidateVersion: '1.26.0', description: 'web server', upgradable: true,
  };
  const installed = await loadComponent('PackageManagerSubmodule.js', {
    API,
    httpHandler: (url, options = {}) => {
      if (url === '/Services/packages/status') {
        return { ok: true, data: { manager: 'apt', supported: true, installedCount: 2, upgradableCount: 1, message: '' } };
      }
      if (url.startsWith('/Services/packages/list')) {
        return { ok: true, data: { items: [pkg], total: 1, offset: 0, limit: 100, supported: true, manager: 'apt', message: '' } };
      }
      if (url === '/Services/packages/action') {
        const action = options.body?.action;
        return { ok: true, data: { success: true, message: `${action} ok`, output: `output:${action}` } };
      }
      return { ok: true, data: {} };
    },
  });
  assert.equal(installed.state.supported.value, true);
  assert.equal(installed.state.managerLabel.value, 'apt');
  assert.equal(installed.state.items.value.length, 1);
  assert.match(installed.source, /<DangerConfirmModal[\s\S]*:action="dangerAction"[\s\S]*@confirm="onDangerConfirm"/);
  assert.match(installed.source, /可升级/);
  assert.match(installed.source, /命令输出日志/);
  assert.match(installed.source, /md:hidden/);

  installed.state.searchQuery.value = 'ng';
  await installed.state.setFilter('upgradable');
  const filtered = installed.requests.filter((r) => r.url.startsWith('/Services/packages/list')).pop();
  assert.equal(filtered.url, '/Services/packages/list?query=ng&filter=upgradable&limit=100&offset=0');
  assert.equal(filtered.method, 'GET');

  await installed.state.refreshIndex();
  const indexReq = installed.requests.find((r) => r.url === '/Services/packages/action' && r.body?.action === 'update-index');
  assert.ok(indexReq);
  assert.equal(indexReq.body.confirmToken, undefined, '刷新索引为 L1，不经过危险确认');
  assert.equal(installed.state.logs.value.length >= 1, true);
  installed.state.toggleLogs();
  assert.equal(installed.state.showLogs.value, true);

  installed.state.installName.value = '--force';
  installed.state.openInstall();
  assert.equal(installed.state.showDanger.value, false, '非法包名不得打开确认弹窗');
  installed.state.installName.value = 'htop';
  installed.state.openInstall();
  assert.equal(installed.state.dangerAction.value, 'packages.install');
  assert.equal(installed.state.dangerTitle.value.includes('L2'), true);
  assert.deepEqual(JSON.parse(JSON.stringify(installed.state.dangerParams.value)), { action: 'install', packageName: 'htop' });
  await installed.state.onDangerConfirm({ confirmToken: 'tok-i', typedTarget: null });
  const installReq = installed.requests.filter((r) => r.url === '/Services/packages/action').find((r) => r.body?.action === 'install');
  assert.ok(installReq);
  assert.deepEqual(JSON.parse(JSON.stringify(installReq.body)), {
    action: 'install', packageName: 'htop', confirmToken: 'tok-i', typedTarget: null,
  });
  assert.equal(installed.state.installName.value, '');

  installed.state.openUpgrade(pkg);
  assert.equal(installed.state.dangerAction.value, 'packages.upgrade');
  assert.equal(installed.state.dangerTarget.value, 'nginx');
  assert.equal(installed.state.dangerTitle.value.includes('L2'), true);
  await installed.state.onDangerConfirm({ confirmToken: 'tok-u', typedTarget: null });
  const upgradeReq = installed.requests.filter((r) => r.url === '/Services/packages/action').find((r) => r.body?.action === 'upgrade');
  assert.ok(upgradeReq);
  assert.deepEqual(JSON.parse(JSON.stringify(upgradeReq.body)), {
    action: 'upgrade', packageName: 'nginx', confirmToken: 'tok-u', typedTarget: null,
  });

  installed.state.openRemove(pkg);
  assert.equal(installed.state.dangerAction.value, 'packages.remove');
  assert.equal(installed.state.dangerTarget.value, 'nginx');
  assert.equal(installed.state.dangerTitle.value.includes('L3'), true);
  await installed.state.onDangerConfirm({ confirmToken: 'tok-r', typedTarget: 'nginx' });
  const removeReq = installed.requests.filter((r) => r.url === '/Services/packages/action').find((r) => r.body?.action === 'remove');
  assert.ok(removeReq);
  assert.deepEqual(JSON.parse(JSON.stringify(removeReq.body)), {
    action: 'remove', packageName: 'nginx', confirmToken: 'tok-r', typedTarget: 'nginx',
  });
});
