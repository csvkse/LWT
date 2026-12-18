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
    '../../utils/format.js': { formatBytes: (n) => `${Number(n || 0)} B` },
    '../AppIcon.js': AppIconStub,
    './DangerConfirmModal.js': DangerStub,
    ...extraExports,
  });
  const state = component.setup({}, { emit: (event, payload) => emitted.push({ event, payload }) });
  await flushAsync();
  return { component, source, state, requests, emitted, toasts: t.toasts };
}

function stubComponent(name) {
  return { default: defineComponent({ name, template: '<div></div>' }) };
}

test('config.js 补齐 P2 磁盘与网络运维全部端点', async () => {
  const API = await realApi();
  assert.equal(API.services.disksTopology, '/Services/disks/topology');
  assert.equal(API.services.diskSmart('sda1'), '/Services/disks/sda1/smart');
  assert.equal(API.services.diskMountToggle, '/Services/disks/mount-toggle');
  assert.equal(API.services.networkInterfaces, '/Services/network/interfaces');
  assert.equal(API.services.networkApply, '/Services/network/apply');
  assert.equal(API.services.networkPending, '/Services/network/pending');
  assert.equal(API.services.networkConfirmCommit, '/Services/network/confirm-commit');
  assert.equal(API.services.networkRevertNow, '/Services/network/revert-now');
});

test('ServicesView MODULE_CATALOG 注册 disk 子模块并挂载 DiskManagementSubmodule', async () => {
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
  const disk = state.allModules.value.find((m) => m.id === 'disk');
  assert.ok(disk, '缺少 disk 子模块');
  assert.equal(disk.name, '磁盘与分区');
  assert.equal(disk.icon, 'disk');
  assert.match(source, /<DiskManagementSubmodule[\s\S]*activeModuleId === 'disk'/);
});

test('DiskManagementSubmodule: 块设备层级、系统盘保护、SMART 降级与挂载 L2 双重确认', async () => {
  const API = await realApi();
  const pushed = [];
  const topology = {
    isSupported: true,
    message: '',
    devices: [
      {
        name: 'sda', kname: 'sda', type: 'disk', sizeBytes: 1073741824, fsType: '', uuid: '',
        mountPoint: '', model: 'TestDisk', isSystemDisk: false, isMounted: false,
        children: [
          { name: 'sda1', kname: 'sda1', type: 'part', sizeBytes: 536870912, fsType: 'ext4', uuid: 'uuid-1', mountPoint: '', model: '', isSystemDisk: false, isMounted: false, children: [] },
          { name: 'sda2', kname: 'sda2', type: 'part', sizeBytes: 536870912, fsType: '', uuid: '', mountPoint: '', model: '', isSystemDisk: false, isMounted: false, children: [] },
        ],
      },
      {
        name: 'sdb', kname: 'sdb', type: 'disk', sizeBytes: 2147483648, fsType: 'ext4', uuid: 'uuid-sys',
        mountPoint: '/', model: 'SystemDisk', isSystemDisk: true, isMounted: true, children: [],
      },
    ],
  };
  const { state, source, requests } = await loadServiceComponent('DiskManagementSubmodule.js', {
    API,
    extraExports: {
      'vue-router': { useRouter: () => ({ push: (to) => pushed.push(to) }) },
      './DiskPartitionModal.js': stubComponent('DiskPartitionModal'),
    },
    httpHandler: (url, options = {}) => {
      const method = (options.method || 'GET').toUpperCase();
      if (url === '/Services/disks/topology' && method === 'GET') return { ok: true, data: topology };
      if (url.startsWith('/Services/disks/') && url.endsWith('/smart')) {
        return { ok: true, data: { device: 'sda1', supported: false, healthy: false, message: 'smartctl not installed', attributes: [] } };
      }
      if (url === '/Services/disks/mount-toggle') {
        return { ok: true, data: { success: true, message: '分区已挂载' } };
      }
      return { ok: true, data: {} };
    },
  });
  assert.equal(state.rows.value.length, 4, '应展开父磁盘与子分区');
  const sda1 = state.rows.value.find((r) => r.kname === 'sda1');
  const sdb = state.rows.value.find((r) => r.kname === 'sdb');
  assert.equal(state.canToggle(sda1), true);
  assert.equal(state.canToggle(sdb), false, '系统盘必须受保护不可挂载/卸载');

  await state.toggleSmart(sda1);
  assert.equal(state.smartDevice.value, 'sda1');
  assert.equal(requests.some((r) => r.url === '/Services/disks/sda1/smart'), true);
  assert.equal(state.smart.value.supported, false);
  assert.match(source, /宿主机不支持 SMART 体检/);
  assert.match(source, /系统盘（受保护）/);

  state.openMount(sda1);
  assert.equal(state.showMountPointModal.value, true);
  state.mountForm.mountPoint = '/mnt/data';
  state.confirmMountPoint();
  assert.equal(state.showDanger.value, true);
  assert.deepEqual(JSON.parse(JSON.stringify(state.dangerParams.value)), {
    device: 'sda1', mountPoint: '/mnt/data', action: 'mount',
  });
  await state.onDangerConfirm({ confirmToken: 'tok-mount', typedTarget: null });
  const mountReq = requests.find((r) => r.url === '/Services/disks/mount-toggle');
  assert.ok(mountReq);
  assert.equal(mountReq.method, 'POST');
  assert.deepEqual(JSON.parse(JSON.stringify(mountReq.body)), {
    device: 'sda1', mountPoint: '/mnt/data', action: 'mount', confirmToken: 'tok-mount', typedTarget: null,
  });

  state.goMounts();
  assert.deepEqual(JSON.parse(JSON.stringify(pushed[0])), { path: '/mounts' });
  assert.match(source, /<DangerConfirmModal[\s\S]*action="disk\.mount_toggle"[\s\S]*@confirm="onDangerConfirm"/);
  assert.match(source, /挂载管理/);
});

test('NetworkFirewallSubmodule: 60 秒倒计时确认/回滚与网卡 L3 强确认下发', async () => {
  const API = await realApi();
  let pendingEnabled = true;
  let pendingTx = 'tx-1';
  const topology = {
    isSupported: true,
    message: '',
    protocolStack: 'netplan',
    defaultGateways: ['192.0.2.1'],
    interfaces: [
      {
        name: 'eth0', state: 'UP', isUp: true, isLoopback: false, macAddress: '00:11:22:33:44:55',
        mtu: 1500, ipv4Addresses: ['192.0.2.10/24'], ipv6Addresses: [], defaultGateway: '192.0.2.1',
        hasDefaultRoute: true, isProbeInterface: false,
      },
      {
        name: 'lo', state: 'UNKNOWN', isUp: true, isLoopback: true, macAddress: '',
        mtu: 65536, ipv4Addresses: ['127.0.0.1/8'], ipv6Addresses: [], defaultGateway: '',
        hasDefaultRoute: false, isProbeInterface: false,
      },
    ],
  };
  const { state, source, requests } = await loadServiceComponent('NetworkFirewallSubmodule.js', {
    API,
    extraExports: {
      './NetworkConfigModal.js': stubComponent('NetworkConfigModal'),
      './NetworkPendingBanner.js': stubComponent('NetworkPendingBanner'),
      './NetworkInterfacesPanel.js': stubComponent('NetworkInterfacesPanel'),
      './NetworkFirewallRulesPanel.js': stubComponent('NetworkFirewallRulesPanel'),
    },
    httpHandler: (url, options = {}) => {
      const method = (options.method || 'GET').toUpperCase();
      if (url === '/Services/Config/Network') return { ok: true, data: [] };
      if (url === '/Services/Config/Dns') return { ok: true, data: { nameservers: ['1.1.1.1'], searchDomains: [], sourceDescription: 'systemd' } };
      if (url === '/Services/Config/Firewall') return { ok: true, data: { isInstalled: true, isActive: true, backendType: 'ufw', rules: [] } };
      if (url === '/Services/network/interfaces' && method === 'GET') return { ok: true, data: topology };
      if (url === '/Services/network/pending' && method === 'GET') {
        return {
          ok: true,
          data: pendingEnabled
            ? { hasPending: true, transactionId: pendingTx, interface: 'eth0', action: 'static', status: 'Pending', revertAtUtc: null, remainingSeconds: 60 }
            : { hasPending: false, transactionId: '', interface: '', action: '', status: '', revertAtUtc: null, remainingSeconds: 0 },
        };
      }
      if (url === '/Services/network/confirm-commit') return { ok: true, data: { success: true, message: '已确认保留', transactionId: options.body?.transactionId, status: 'Committed' } };
      if (url === '/Services/network/revert-now') return { ok: true, data: { success: true, message: '已回滚', transactionId: options.body?.transactionId, status: 'Reverted' } };
      if (url === '/Services/network/apply') {
        return { ok: true, data: { success: true, message: '已下发', transactionId: 'tx-apply', interface: 'eth0', action: 'static', rollbackSeconds: 60 } };
      }
      return { ok: true, data: {} };
    },
  });
  assert.equal(state.topology.value.isSupported, true);
  assert.equal(state.pending.value.transactionId, 'tx-1');
  assert.equal(state.remaining.value, 60);
  state.tickPending();
  assert.equal(state.remaining.value, 59, '60 秒倒计时应逐秒递减');
  const bannerSource = await readFile(new URL('components/services/NetworkPendingBanner.js', appBase), 'utf8');
  assert.match(bannerSource, /60 秒倒计时确认/);
  assert.match(bannerSource, /确认保留配置/);
  assert.match(bannerSource, /立即回滚/);

  pendingEnabled = false;
  await state.confirmPending();
  const confirmReq = requests.find((r) => r.url === '/Services/network/confirm-commit');
  assert.ok(confirmReq);
  assert.equal(confirmReq.method, 'POST');
  assert.deepEqual(JSON.parse(JSON.stringify(confirmReq.body)), { transactionId: 'tx-1' });
  assert.equal(state.pending.value, null);

  pendingEnabled = true;
  pendingTx = 'tx-2';
  await state.loadData();
  assert.equal(state.pending.value.transactionId, 'tx-2');
  pendingEnabled = false;
  await state.revertPending();
  const revertReq = requests.find((r) => r.url === '/Services/network/revert-now');
  assert.ok(revertReq);
  assert.equal(revertReq.method, 'POST');
  assert.deepEqual(JSON.parse(JSON.stringify(revertReq.body)), { transactionId: 'tx-2' });
  assert.equal(state.pending.value, null);

  const eth0 = state.topoInterfaces?.value
    ? state.topoInterfaces.value.find((i) => i.name === 'eth0')
    : topology.interfaces[0];
  state.openInterfaceConfig(eth0);
  assert.equal(state.showConfigModal.value, true);
  assert.equal(state.configForm.ipv4Address, '192.0.2.10/24');
  assert.equal(state.configForm.gateway, '192.0.2.1');
  assert.equal(state.configForm.dnsServers, '1.1.1.1');
  state.submitInterfaceConfig({
    interface: 'eth0', action: 'static', ipv4Address: '192.0.2.20/24', gateway: '192.0.2.1', dnsServers: ['8.8.8.8'],
  });
  assert.equal(state.showDanger.value, true);
  assert.equal(state.dangerTarget.value, 'eth0');
  assert.equal(state.showConfigModal.value, false);

  await state.onDangerConfirm({ confirmToken: 'tok-net', typedTarget: 'eth0' });
  const applyReq = requests.find((r) => r.url === '/Services/network/apply');
  assert.ok(applyReq);
  assert.equal(applyReq.method, 'POST');
  assert.deepEqual(JSON.parse(JSON.stringify(applyReq.body)), {
    interface: 'eth0', action: 'static', ipv4Address: '192.0.2.20/24', gateway: '192.0.2.1', dnsServers: ['8.8.8.8'],
    confirmToken: 'tok-net', typedTarget: 'eth0',
  });
  assert.equal(state.pending.value.transactionId, 'tx-apply');
  assert.equal(state.remaining.value, 60);
  state.stopPendingTimer();

  assert.match(source, /<DangerConfirmModal[\s\S]*action="network\.apply"[\s\S]*@confirm="onDangerConfirm"/);
  assert.match(source, /<NetworkConfigModal[\s\S]*@submit="submitInterfaceConfig\(\$event\)"/);
  assert.match(source, /<NetworkPendingBanner[\s\S]*@confirm="confirmPending\(\)"[\s\S]*@revert="revertPending\(\)"/);
});
