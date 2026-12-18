import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { test } from 'node:test';
import * as config from '../../src/LinuxWebTool.WebHost/wwwroot/app/config.js';

function syntheticModule(name, exportsObj, context) {
  return new vm.SyntheticModule(Object.keys(exportsObj), function () {
    for (const [k, v] of Object.entries(exportsObj)) this.setExport(k, v);
  }, { context, identifier: name });
}

async function loadClient(fetchImpl, notices = []) {
  const context = vm.createContext({
    fetch: fetchImpl, AbortController, setTimeout, clearTimeout, URLSearchParams,
    localStorage: { getItem: () => '', removeItem() {}, setItem() {} },
    window: { location: { hash: '#/plugins' } },
  });
  const source = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/api/client.js', import.meta.url), 'utf8');
  const client = new vm.SourceTextModule(source, { context });
  await client.link((specifier) => {
    if (specifier.endsWith('config.js')) {
      return syntheticModule('config', {
        API_BASE: '',
        LS_KEYS: { token: 'token', user: 'user', activeNode: 'lwt_active_node' },
        getActiveNodeRoute: () => config.getActiveNodeRoute(),
        resolveRequestPath: (url, node) => config.resolveRequestPath(url, node),
      }, context);
    }
    if (specifier.endsWith('requestUrl.js')) return syntheticModule('requestUrl', {
      buildUrl(url, params, node = config.getActiveNodeRoute()) {
        const resolved = config.resolveRequestPath(url, node);
        const base = resolved === null ? url : resolved;
        if (!params) return base;
        const query = new URLSearchParams(params).toString();
        return base + (query ? `?${query}` : '');
      },
      isProxiedRequest(url, node) { return Boolean(config.resolveRequestPath(url, node)?.includes('/proxy/')); },
    }, context);
    if (specifier.endsWith('requestErrors.js')) return syntheticModule('requestErrors', {
      describeApiError: (data, status) => data?.message || `请求失败（${status}）`,
      describeRemoteProxyFailure: (node, status, data, fallback) => [502, 503, 504].includes(status) ? `远程节点「${node?.name || node?.id}」不可达或转发超时（HTTP ${status}），请在顶栏点击「切回本机」恢复本机操作` : (status === 404 && /远程节点不存在/.test(data?.message || '') ? `远程节点「${node?.name || node?.id}」不存在或已被删除，请在顶栏点击「切回本机」恢复本机操作` : fallback),
      isNodeMissingResponse: (status, data) => status === 404 && /远程节点不存在/.test(data?.message || ''),
      localizeErrorPayload: data => data,
    }, context);
    if (specifier.endsWith('terminalLocation.js')) return syntheticModule('terminalLocation', {
      normalizeTerminalTarget: (target) => String(target || 'container').trim() || 'container',
    }, context);
    if (specifier.endsWith('auth.js')) return syntheticModule('auth', { auth: { token: '' } }, context);
    return syntheticModule('toast', { toast: { error: (message) => notices.push(message) } }, context);
  });
  await client.evaluate();
  return client.namespace;
}

test('NODES-PATH-01: 远程节点路径重写、Local-Only 白名单与防二次重写', () => {
  try {
    config.setActiveNodeRoute(null);
    assert.equal(config.resolveRequestPath('/Overview', null), null, '本机模式相对业务路径沿用 API_BASE 拼接');
    assert.equal(config.resolveRequestPath('/api/Auth/Login', null), '/api/Auth/Login');
    assert.equal(config.isLocalOnlyApiPath('/api/Auth/Check'), true);
    assert.equal(config.isLocalOnlyApiPath('/api/Nodes'), true);
    assert.equal(config.isLocalOnlyApiPath('/api/Nodes/node-1/proxy/api/Files'), true);
    assert.equal(config.isLocalOnlyApiPath('/api/Overview'), false);

    config.setActiveNodeRoute({ id: 'n 1', name: 'Edge', endpoint: 'http://edge:5271', mode: 'agent' });
    const node = config.getActiveNodeRoute();
    assert.equal(config.resolveRequestPath('/Overview', node), '/api/Nodes/n%201/proxy/api/Overview');
    assert.equal(config.resolveRequestPath('/api/Files/Content?path=%2Ftmp', node), '/api/Nodes/n%201/proxy/api/Files/Content?path=%2Ftmp');
    assert.equal(config.resolveRequestPath('/plugins/demo/index', node), '/api/Nodes/n%201/proxy/plugins/demo/index');
    assert.equal(config.resolveRequestPath('/Auth/Login', node), '/api/Auth/Login');
    assert.equal(config.resolveRequestPath('/api/Auth/Check?x=1', node), '/api/Auth/Check?x=1');
    assert.equal(config.resolveRequestPath('/Nodes', node), '/api/Nodes');
    assert.equal(
      config.resolveRequestPath('/api/Nodes/n%201/proxy/api/Files', node),
      '/api/Nodes/n%201/proxy/api/Files',
      '已代理路径不得二次重写',
    );
  } finally {
    config.setActiveNodeRoute(null);
  }
});

test('NODES-WS-01: 终端与远程主机 WebSocket URL 随当前节点透明经代理转发', () => {
  const prevWindow = globalThis.window;
  try {
    globalThis.window = { location: { protocol: 'http:', host: 'lwt.example.com' } };
    config.setActiveNodeRoute(null);
    assert.equal(
      config.buildActiveNodeWsUrl('/api/terminal/ws/s1?v=2&ticket=t'),
      'ws://lwt.example.com/api/terminal/ws/s1?v=2&ticket=t',
    );
    config.setActiveNodeRoute({ id: 'node-1', name: 'Edge', endpoint: 'http://edge:5271' });
    assert.equal(
      config.buildActiveNodeWsUrl('/api/terminal/ws/s1?v=2&ticket=t'),
      'ws://lwt.example.com/api/Nodes/node-1/proxy/api/terminal/ws/s1?v=2&ticket=t',
    );
    assert.equal(
      config.buildActiveNodeWsUrl('/api/remote-hosts/h1/terminal/ws/s2?token=abc'),
      'ws://lwt.example.com/api/Nodes/node-1/proxy/api/remote-hosts/h1/terminal/ws/s2?token=abc',
    );
  } finally {
    globalThis.window = prevWindow;
    config.setActiveNodeRoute(null);
  }
});

test('NODES-CLIENT-01: client.js 业务请求透明改写，Auth/Nodes 保持本机', async () => {
  const calls = [];
  const client = await loadClient(async (url) => {
    calls.push(url);
    return { status: 200, ok: true, headers: { get: () => 'application/json' }, text: async () => '{}' };
  });
  try {
    config.setActiveNodeRoute({ id: 'node-1', name: 'Edge Node', endpoint: 'http://edge:5271' });
    await client.http('/Overview', { method: 'GET' });
    await client.http('/Auth/Check', { method: 'GET' });
    await client.http('/api/Nodes', { method: 'GET' });
    await client.http('/api/Nodes/node-1/proxy/api/Overview', { method: 'GET' });
    assert.equal(calls[0], '/api/Nodes/node-1/proxy/api/Overview');
    assert.equal(calls[1], '/api/Auth/Check');
    assert.equal(calls[2], '/api/Nodes');
    assert.equal(calls[3], '/api/Nodes/node-1/proxy/api/Overview');
    assert.ok(
      client.buildAuthorizedUrl('/Files/Download', { path: '/tmp/a.txt' }).startsWith('/api/Nodes/node-1/proxy/api/Files/Download?path=%2Ftmp%2Fa.txt'),
      'buildAuthorizedUrl 必须同步走节点代理',
    );
  } finally {
    config.setActiveNodeRoute(null);
  }
});

test('NODES-CLIENT-02: 远程节点 502/503/504 与节点不存在给出中文提示并引导切回本机', async () => {
  const notices = [];
  let status = 502;
  let body = JSON.stringify({ message: '远程节点转发失败: ConnectionRefused' });
  const client = await loadClient(async () => ({
    status, ok: false, headers: { get: () => 'application/json' }, text: async () => body,
  }), notices);
  try {
    config.setActiveNodeRoute({ id: 'node-1', name: 'Edge Node', endpoint: 'http://edge:5271' });
    const unavailable = await client.http('/Overview', { method: 'GET' });
    assert.equal(unavailable.ok, false);
    assert.match(unavailable.message, /远程节点「Edge Node」不可达或转发超时（HTTP 502）/);
    assert.match(unavailable.message, /切回本机/);
    assert.equal(notices[0], unavailable.message);

    status = 404;
    body = JSON.stringify({ message: '远程节点不存在' });
    const missing = await client.http('/Overview', { method: 'GET' });
    assert.equal(missing.ok, false);
    assert.match(missing.message, /远程节点「Edge Node」不存在或已被删除/);
    assert.match(missing.message, /切回本机/);
  } finally {
    config.setActiveNodeRoute(null);
  }
});

async function loadActiveNodeStore(initialPersisted = null, listResponse = []) {
  const storage = new Map();
  if (initialPersisted) storage.set('lwt_active_node', JSON.parse(JSON.stringify(initialPersisted)));
  const routes = [];
  const httpCalls = [];
  const context = vm.createContext({});
  const vueStub = {
    reactive: (obj) => obj,
    computed: (getter) => ({ get value() { return getter(); } }),
  };
  const clientStub = {
    http: async (url, options) => { httpCalls.push({ url, options }); return { ok: true, data: listResponse }; },
    readUiStorage: (key, fallback = null) => (storage.has(key) ? storage.get(key) : fallback),
    writeUiStorage: (key, value) => { storage.set(key, JSON.parse(JSON.stringify(value))); return true; },
    removeUiStorage: (key) => { storage.delete(key); return true; },
  };
  const configStub = {
    API: { nodes: { list: '/Nodes' } },
    LS_KEYS: { activeNode: 'lwt_active_node' },
    setActiveNodeRoute: (node) => routes.push(node),
  };
  const source = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/store/activeNode.js', import.meta.url), 'utf8');
  const mod = new vm.SourceTextModule(source, { context });
  const deps = {
    vue: syntheticModule('vue', vueStub, context),
    '../api/client.js': syntheticModule('client', clientStub, context),
    '../config.js': syntheticModule('config', configStub, context),
    './toast.js': syntheticModule('toast', { toast: { error() {}, success() {} } }, context),
  };
  await mod.link((specifier) => deps[specifier]);
  await mod.evaluate();
  return { ns: mod.namespace, storage, routes, httpCalls };
}

test('NODES-STORE-01: 当前节点持久化读写、刷新同步与一键切回本机', async () => {
  const { ns, storage, routes, httpCalls } = await loadActiveNodeStore(
    { id: 'node-1', name: 'Edge Node', endpoint: 'http://edge:5271', mode: 'agent', version: '1.0.0' },
  );
  assert.equal(ns.activeNode.value.id, 'node-1');
  assert.equal(ns.activeNode.value.name, 'Edge Node');
  assert.equal(routes.at(-1).id, 'node-1');

  ns.setActiveNode({ id: 'node-2', name: 'Lab Node', endpoint: 'http://lab:5270', mode: 'full', version: '2.0.0' });
  assert.equal(ns.activeNode.value.id, 'node-2');
  assert.equal(storage.get('lwt_active_node').name, 'Lab Node');
  assert.equal(routes.at(-1).id, 'node-2');

  const nodes = await ns.refreshNodes({ silent: true });
  assert.ok(Array.isArray(nodes));
  assert.equal(httpCalls[0].url, '/Nodes');

  ns.resetToLocal();
  assert.equal(ns.activeNode.value, null);
  assert.equal(storage.has('lwt_active_node'), false);
  assert.equal(routes.at(-1), null);
});

test('NODES-WIRING-01: 路由、导航与顶栏切换器已接入', async () => {
  const router = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/router/index.js', import.meta.url), 'utf8');
  const nav = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/utils/navGroups.js', import.meta.url), 'utf8');
  const layout = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/AppLayout.js', import.meta.url), 'utf8');
  assert.match(router, /path:\s*'\/nodes'/);
  assert.match(router, /views\/NodesView\.js/);
  assert.match(nav, /path:\s*'\/nodes'/);
  assert.match(nav, /label:\s*'远程节点'/);
  assert.match(layout, /<NodeSwitcher\s*\/>/);
});
