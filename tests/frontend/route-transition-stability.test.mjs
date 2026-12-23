import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { computed, nextTick, reactive, ref, watch } from '../../src/LinuxWebTool.WebHost/wwwroot/app/vendor/vue.esm-browser.prod.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const appDir = path.join(repoRoot, 'src/LinuxWebTool.WebHost/wwwroot/app');
const viewsDir = path.join(appDir, 'views');

function readApp(rel) {
  return fs.readFileSync(path.join(appDir, rel), 'utf8');
}

function readView(name) {
  return fs.readFileSync(path.join(viewsDir, name), 'utf8');
}

function syntheticModule(name, values, context) {
  return new vm.SyntheticModule(Object.keys(values), function () {
    for (const [key, value] of Object.entries(values)) this.setExport(key, value);
  }, { identifier: name, context });
}

/* ---------------- 1. 路由 scrollBehavior 与 keepAlive 契约 ---------------- */

async function loadRouterConfig() {
  const source = readApp('router/index.js');
  const context = vm.createContext({});
  let captured = null;
  const vueRouter = syntheticModule('vue-router', {
    createRouter(options) {
      captured = options;
      return { options, beforeEach() {}, push() {} };
    },
    createWebHashHistory() { return {}; },
  }, context);
  const auth = syntheticModule('auth', { isLoggedIn: () => true }, context);
  const module = new vm.SourceTextModule(source, { context, identifier: 'router/index.js' });
  await module.link((specifier) => {
    if (specifier === 'vue-router') return vueRouter;
    if (specifier === '../store/auth.js') return auth;
    throw new Error(`unexpected import ${specifier}`);
  });
  await module.evaluate();
  assert.ok(captured, 'createRouter 未被调用');
  return captured;
}

test('ROUTE-01: scrollBehavior 恢复缓存位置，新导航回到顶部', async () => {
  const config = await loadRouterConfig();
  assert.equal(typeof config.scrollBehavior, 'function');
  const saved = { left: 0, top: 240 };
  const normalize = (value) => JSON.parse(JSON.stringify(value));
  assert.deepEqual(normalize(config.scrollBehavior({}, {}, saved)), saved);
  assert.deepEqual(normalize(config.scrollBehavior({ path: '/commands' }, { path: '/' }, null)), { top: 0 });
  assert.deepEqual(normalize(config.scrollBehavior({}, {}, undefined)), { top: 0 });
});

test('ROUTE-02: 高频运维路由声明 keepAlive，避免切页重建与首帧闪烁', async () => {
  const config = await loadRouterConfig();
  const byPath = new Map(config.routes.map((route) => [route.path, route]));
  for (const routePath of [
    '/', '/commands', '/workflows', '/remote-hosts', '/system', '/services',
    '/plugins', '/mounts', '/gateway', '/files', '/terminal',
  ]) {
    const route = byPath.get(routePath);
    assert.ok(route, `缺少路由 ${routePath}`);
    assert.equal(route.meta?.keepAlive, true, `${routePath} 必须声明 meta.keepAlive`);
  }
});

/* ---------------- 2. KeepAlive 轮询暂停 / 恢复 ---------------- */

async function loadSystemStatusView() {
  const source = readView('SystemStatusView.js');
  const hooks = { mounted: [], unmounted: [], activated: [], deactivated: [] };
  const intervals = new Map();
  const listeners = new Map();
  let nextTimerId = 1;
  const win = {
    setInterval(fn, ms) {
      const id = nextTimerId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) { intervals.delete(id); },
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); },
  };
  const calls = [];
  const viewData = { sampledAt: '2026-01-01T00:00:00Z' };
  const http = async (url) => {
    calls.push(url);
    if (url === '/api/system/current') return { ok: true, data: viewData };
    return { ok: true, data: { system: [], networks: [], disks: [], processes: [] } };
  };
  const context = vm.createContext({ window: win, console });
  const deps = {
    vue: syntheticModule('vue', {
      computed: (fn) => ({ get value() { return fn(); } }),
      defineComponent: (options) => options,
      onMounted: (fn) => hooks.mounted.push(fn),
      onUnmounted: (fn) => hooks.unmounted.push(fn),
      onActivated: (fn) => hooks.activated.push(fn),
      onDeactivated: (fn) => hooks.deactivated.push(fn),
      ref,
      watch,
      nextTick,
    }, context),
    '../api/client.js': syntheticModule('client', { http }, context),
    '../config.js': syntheticModule('config', {
      API: { systemStatus: { current: '/api/system/current', resourceHistory: '/api/system/history' } },
    }, context),
    '../utils/format.js': syntheticModule('format', {
      formatBps: (v) => String(v),
      formatBytes: (v) => String(v),
      formatTime: (v) => String(v),
      formatUptime: (v) => String(v),
      usageColor: () => ({ text: '', bar: '' }),
    }, context),
    '../utils/chartTheme.js': syntheticModule('chartTheme', {
      USAGE_SERIES: [], NET_SERIES: [], DISK_COLORS: [], CHART_AXIS: { stroke: '', grid: '' },
    }, context),
    '../components/AppIcon.js': syntheticModule('AppIcon', { default: { name: 'AppIcon' } }, context),
    '../components/ProcessSampleExplorer.js': syntheticModule('ProcessSampleExplorer', { default: { name: 'ProcessSampleExplorer' }, PROCESS_SORTS: [], buildResourceSamplePoints: () => [], sortProcessesBy: (list) => list || [] }, context),
    '../utils/hardwareHealth.js': syntheticModule('hardwareHealth', {
      DEFAULT_HARDWARE_THRESHOLDS: {},
      HARDWARE_STATUS_META: { ok: {}, warning: {}, critical: {}, acknowledged: {}, unknown: {} },
      acknowledgeHardwareAlerts: (state) => state || { perMetric: {} },
      evaluateHardwareHealth: () => ({ overall: 'unknown', items: [], alerts: [], state: { perMetric: {} } }),
      groupHardwareMetrics: () => ({ gpus: [], temperatures: [], fans: [], disks: [] }),
    }, context),
    'vue-router': syntheticModule('vue-router', { useRouter: () => ({ push() {} }), useRoute: () => ({ query: {}, params: {} }) }, context),
  };
  const module = new vm.SourceTextModule(source, { context, identifier: 'SystemStatusView.js' });
  await module.link((specifier) => {
    const dep = deps[specifier];
    if (!dep) throw new Error(`unexpected import ${specifier}`);
    return dep;
  });
  await module.evaluate();
  return { options: module.namespace.default, hooks, intervals, listeners, calls };
}

test('KEEPALIVE-01: SystemStatusView 首帧 loading=true，失活停止轮询与 resize，激活后恢复并刷新', async () => {
  const { options, hooks, intervals, listeners, calls } = await loadSystemStatusView();
  const exposed = options.setup();
  assert.equal(hooks.mounted.length, 1);
  assert.equal(hooks.activated.length, 1);
  assert.equal(hooks.deactivated.length, 1);
  assert.equal(exposed.loading.value, true, '首帧必须处于 loading 态，避免布局空白跳动');

  await hooks.mounted[0]();
  assert.equal(exposed.loading.value, false);
  assert.equal(intervals.size, 1, '挂载后应启动 10s 轮询');
  assert.ok(listeners.has('resize'), '挂载后应绑定 resize 监听');
  const callsAfterMount = calls.length;

  hooks.deactivated[0]();
  assert.equal(intervals.size, 0, 'KeepAlive 失活后必须清理轮询定时器');
  assert.equal(listeners.has('resize'), false, 'KeepAlive 失活后必须移除 resize 监听');

  hooks.activated[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(intervals.size, 1, '重新激活后应恢复轮询');
  assert.ok(listeners.has('resize'), '重新激活后应恢复 resize 监听');
  assert.ok(calls.length > callsAfterMount, '重新激活后应刷新系统状态数据');

  hooks.unmounted[0]();
  assert.equal(intervals.size, 0);
  assert.equal(listeners.size, 0);
});

test('KEEPALIVE-02: SmbMountsView / RemoteHostsView 补齐失活暂停与激活恢复钩子', () => {
  const mounts = readView('SmbMountsView.js');
  assert.match(mounts, /onDeactivated\s*\(/, 'SmbMountsView 缺少 onDeactivated');
  assert.match(mounts, /onActivated\s*\(/, 'SmbMountsView 缺少 onActivated');
  assert.match(mounts, /function stopPolling\s*\(/, 'SmbMountsView 缺少 stopPolling');
  assert.match(mounts, /stopPolling\(\)[\s\S]{0,200}onActivated|onDeactivated[\s\S]*?stopPolling\(\)/, 'SmbMountsView 失活时必须停止轮询');
  assert.match(mounts, /onDeactivated[\s\S]*?suspended\s*=\s*true[\s\S]*?stopPolling\(\)/, 'SmbMountsView 失活必须暂停任务等待循环并停表');
  assert.match(mounts, /onActivated[\s\S]*?suspended\s*=\s*false[\s\S]*?startPolling\(\)/, 'SmbMountsView 激活必须恢复轮询');
  assert.doesNotMatch(mounts, /async function load\s*\(\)\s*\{\s*if\s*\(\s*loading\.value\b/, 'SmbMountsView 首帧 loading=true 时不得用 loading.value 自锁 load()');
  assert.match(mounts, /let loadInFlight\s*=\s*false;[\s\S]{0,120}if\s*\(\s*loadInFlight\b/, 'SmbMountsView load() 需使用独立 loadInFlight 防重入');

  const hosts = readView('RemoteHostsView.js');
  const composable = readApp('composables/useRemoteTerminalSession.js');
  assert.match(hosts, /onDeactivated\s*\(/, 'RemoteHostsView 缺少 onDeactivated');
  assert.match(hosts, /onActivated\s*\(/, 'RemoteHostsView 缺少 onActivated');
  assert.match(hosts, /onDeactivated[\s\S]*?suspendTerminal\(\)/, 'RemoteHostsView 失活必须挂起交互终端 WS');
  assert.match(hosts, /onActivated[\s\S]*?resumeTerminal\(\)/, 'RemoteHostsView 激活必须恢复交互终端');
  assert.match(composable, /function suspendTerminal\s*\(/, '终端组合式函数缺少 suspendTerminal');
  assert.match(composable, /suspendTerminal[\s\S]*?cleanupTerminal\(\)/, 'suspendTerminal 必须关闭 WS 并销毁 xterm');
  assert.match(composable, /function resumeTerminal\s*\(/, '终端组合式函数缺少 resumeTerminal');
});

test('KEEPALIVE-03: 无定时器缓存视图在重新激活时按需刷新快照', () => {
  for (const [file, pattern] of [
    ['DashboardView.js', /onActivated[\s\S]*?load\(\)/],
    ['ServicesView.js', /onActivated[\s\S]*?loadEnvironment\(\)/],
    ['CommandsView.js', /onActivated[\s\S]*?loadCommands\(\)/],
    ['WorkflowsView.js', /onActivated[\s\S]*?loadWorkflows\(\)/],
    ['GatewayView.js', /onActivated[\s\S]*?loadCurrent\(\)/],
  ]) {
    const source = readView(file);
    assert.match(source, /onActivated\s*\(/, `${file} 缺少 onActivated`);
    assert.match(source, pattern, `${file} 重新激活后未触发轻量刷新`);
  }
});

/* ---------------- 3. 首帧不误闪空态 ---------------- */

test('EMPTY-01: 列表视图 loading 初值为 true，首帧不渲染空态卡片', () => {
  for (const [file, declaration] of [
    ['CommandsView.js', /const loading = ref\(true\);/],
    ['WorkflowsView.js', /const loading = ref\(true\);/],
    ['RemoteHostsView.js', /const loading = ref\(true\);/],
    ['GatewayView.js', /const loading = ref\(true\);/],
    ['SmbMountsView.js', /const loading = ref\(true\);/],
    ['SystemStatusView.js', /const loading = ref\(true\);/],
    ['ServicesView.js', /const envLoading = ref\(true\);/],
  ]) {
    assert.match(readView(file), declaration, `${file} loading 初值必须为 true`);
  }
  const dashboard = readView('DashboardView.js');
  assert.match(dashboard, /loading:\s*true/, 'DashboardView 初始必须处于 loading 态');
  for (const marker of ['暂无执行记录', '没有失败记录', '没有启用中的定时任务']) {
    const idx = dashboard.indexOf(marker);
    assert.ok(idx >= 0, `DashboardView 缺少占位 ${marker}`);
    const before = dashboard.slice(Math.max(0, idx - 260), idx);
    assert.match(before, /v-(?:if|else-if)="data\.loading(?:\s*&&[^"]*)?"/, `DashboardView「${marker}」前必须门禁 loading`);
  }
});

test('EMPTY-02: 加载中占位先于空态分支，且主列表先于元数据发起加载', () => {
  const commands = readView('CommandsView.js');
  assert.ok(
    commands.indexOf('loading && !filteredCommands.length') > 0
      && commands.indexOf('loading && !filteredCommands.length') < commands.indexOf('<EmptyState'),
    'CommandsView 加载占位必须早于 EmptyState',
  );
  const commandsMount = commands.match(/onMounted\(\(\) => \{([\s\S]*?)\}\);/);
  assert.ok(commandsMount, 'CommandsView 缺少 onMounted');
  const body = commandsMount[1];
  assert.ok(body.indexOf('loadCommands()') > 0, 'CommandsView onMounted 必须加载指令');
  assert.ok(body.indexOf('loadCommands()') < body.indexOf('loadGroups()'), 'CommandsView 应优先加载主列表');

  const workflows = readView('WorkflowsView.js');
  assert.ok(
    workflows.indexOf('loading && filteredWorkflows.length === 0') > 0
      && workflows.indexOf('loading && filteredWorkflows.length === 0') < workflows.indexOf('暂无匹配的工作流编排'),
    'WorkflowsView 加载占位必须早于空态文案',
  );
  const wfMount = workflows.match(/onMounted\(\(\) => \{([\s\S]*?)\}\);/);
  assert.ok(wfMount, 'WorkflowsView 缺少 onMounted');
  assert.ok(wfMount[1].indexOf('loadWorkflows()') > 0, 'WorkflowsView onMounted 必须加载工作流');

  const hosts = readView('RemoteHostsView.js');
  assert.ok(
    hosts.indexOf('remote-hosts-loading') > 0
      && hosts.indexOf('remote-hosts-loading') < hosts.indexOf('title="暂无匹配的远程主机资产"'),
    'RemoteHostsView 加载占位必须早于空态卡片',
  );
  const mounts = readView('SmbMountsView.js');
  assert.ok(
    mounts.indexOf('loading && !items.length') > 0
      && mounts.indexOf('loading && !items.length') < mounts.indexOf('暂无挂载配置'),
    'SmbMountsView 加载占位必须早于空态文案',
  );
  const gateway = readView('GatewayView.js');
  assert.ok(gateway.indexOf('min-h-[12rem]') > 0, 'GatewayView 占位需保持首帧高度稳定');
});

/* ---------------- 4. 路由空闲预加载与 Tailwind 预热 ---------------- */

async function loadRoutePreload() {
  const source = readApp('utils/routePreload.js');
  const imported = [];
  const nodes = [];
  const bodyChildren = [];
  const doc = {
    body: {
      appendChild(node) {
        bodyChildren.push(node);
        node.isConnected = true;
        return node;
      },
    },
    createElement(tag) {
      return {
        tagName: tag,
        id: '',
        className: '',
        attrs: {},
        isConnected: false,
        style: { cssText: '' },
        setAttribute(key, value) { this.attrs[key] = value; },
      };
    },
  };
  const win = {
    requestIdleCallback(cb) { setTimeout(cb, 0); return 1; },
  };
  const context = vm.createContext({
    window: win,
    document: doc,
    setTimeout,
    clearTimeout,
    console,
  });
  const modules = new Map();
  function viewModule(specifier) {
    if (modules.has(specifier)) return modules.get(specifier);
    const template = '<div class="p-4 text-action-soft"><span :class="ok ? \'bg-success text-success\' : \'bg-danger\'"></span></div>';
    const mod = new vm.SyntheticModule(['default'], function () {
      this.setExport('default', { template });
    }, { identifier: specifier, context });
    modules.set(specifier, mod);
    return mod;
  }
  const module = new vm.SourceTextModule(source, {
    context,
    identifier: 'routePreload.js',
    importModuleDynamically: async (specifier) => {
      imported.push(specifier);
      const mod = viewModule(specifier);
      await mod.evaluate();
      return mod;
    },
  });
  await module.link(() => { throw new Error('static import 不应存在'); });
  await module.evaluate();
  return {
    scheduleRoutePreload: module.namespace.scheduleRoutePreload,
    imported,
    bodyChildren,
    nodes,
  };
}

test('PRELOAD-01: 登录后空闲预加载高频路由 ESM 并生成 Tailwind 离屏预热节点', async () => {
  const { scheduleRoutePreload, imported, bodyChildren } = await loadRoutePreload();
  scheduleRoutePreload();
  scheduleRoutePreload(); // 幂等：重复调度不得二次启动
  for (let i = 0; i < 60; i++) {
    if (bodyChildren.length && bodyChildren[0].className) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(imported.length, 8, `应预加载 8 个高频视图，实际 ${imported.length}`);
  for (const view of ['DashboardView', 'CommandsView', 'WorkflowsView', 'RemoteHostsView', 'SmbMountsView', 'GatewayView', 'ServicesView', 'SystemStatusView']) {
    assert.ok(imported.some((spec) => spec.includes(view)), `缺少高频视图预加载: ${view}`);
  }
  assert.equal(bodyChildren.length, 1, '应只创建一个离屏预热节点');
  const node = bodyChildren[0];
  assert.equal(node.id, 'lwt-tailwind-prewarm');
  assert.equal(node.attrs['aria-hidden'], 'true');
  const tokens = new Set(node.className.split(/\s+/));
  for (const token of ['p-4', 'text-action-soft', 'bg-success', 'text-success', 'bg-danger']) {
    assert.ok(tokens.has(token), `预热节点缺少 Tailwind 类: ${token}`);
  }
  assert.ok(node.style.cssText.includes('left:-9999px'), '预热节点必须离屏常驻，避免抢占布局');
});

test('PRELOAD-02: AppLayout 登录后非公开路由触发空闲预热', () => {
  const layout = readApp('components/AppLayout.js');
  assert.match(layout, /watch\(isPublic,\s*\(pub\)\s*=>\s*\{\s*if\s*\(!pub\)\s*scheduleRoutePreload\(\);\s*\}/);
  assert.match(layout, /scheduleRoutePreload\(\)/);
  const preload = readApp('utils/routePreload.js');
  assert.match(preload, /requestIdleCallback/);
  assert.match(preload, /lwt-tailwind-prewarm/);
});

/* ---------------- 5. 悬浮坞切页稳定 ---------------- */

test('DOCK-01: 悬浮坞在路由切换瞬间保留多动作快照，避免 Speed-Dial 闪回单按钮', () => {
  const dock = readApp('components/FloatingActionDock.js');
  assert.match(dock, /next\.length < prevLen && prevLen >= 2/, '缺少多动作收缩稳定窗口');
  assert.match(dock, /settleTimer = setTimeout\([\s\S]*?180\);/, '收缩稳定窗口应为 180ms');
  assert.match(dock, /if \(isMobile\.value && next\.length < prevLen && prevLen >= 2\)/, '收缩分支必须按 prev 长度判断');
  assert.match(dock, /actions\.value = next;/, '增长时立即生效，不等稳定窗口');
  assert.match(dock, /settleTimer = setTimeout\(\(\) => \{ settleTimer = null; actions\.value = scopedRawActions\.value; \}, 180\)/);
});

test('DOCK-02: 路由 afterEach 驱动悬浮坞过滤列表更新并支持解除绑定', async () => {
  const source = readApp('store/floatingActions.js');
  const context = vm.createContext({});
  const vue = syntheticModule('vue', {
    computed,
    getCurrentScope: () => null,
    onScopeDispose: () => {},
    reactive,
  }, context);
  const module = new vm.SourceTextModule(source, { context, identifier: 'floatingActions.js' });
  await module.link((specifier) => {
    if (specifier === 'vue') return vue;
    throw new Error(`unexpected import ${specifier}`);
  });
  await module.evaluate();
  const store = module.namespace;
  store.resetFloatingActions();
  store.registerFloatingAction({ id: 'files-dock', route: '/files', label: '文件' });
  store.registerFloatingAction({ id: 'ops-dock', route: '/ops*', label: '运维' });
  let afterEachHook = null;
  let removed = false;
  const router = {
    currentRoute: { value: { path: '/files' } },
    afterEach(fn) {
      afterEachHook = fn;
      return () => { removed = true; };
    },
  };
  const unbind = store.bindFloatingActionRouter(router);
  assert.deepEqual([...store.listFloatingActions().map((item) => item.id)], ['files-dock']);
  afterEachHook({ path: '/ops/gateway' });
  assert.deepEqual([...store.listFloatingActions().map((item) => item.id)], ['ops-dock']);
  unbind();
  assert.equal(removed, true, '解除绑定必须注销 afterEach 钩子');
});
