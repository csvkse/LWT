import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { computed, defineComponent, nextTick, ref, watch } from '../../src/LinuxWebTool.WebHost/wwwroot/app/vendor/vue.esm-browser.prod.js';

const appRoot = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/', import.meta.url);

function syntheticModule(name, values, context) {
  return new vm.SyntheticModule(Object.keys(values), function () {
    for (const [key, value] of Object.entries(values)) this.setExport(key, value);
  }, { identifier: name, context });
}

function makeStorage() {
  const data = new Map();
  return {
    data,
    readUiStorage(key, fallback = null) {
      if (!data.has(key)) return fallback;
      return JSON.parse(JSON.stringify(data.get(key)));
    },
    writeUiStorage(key, value) {
      data.set(key, JSON.parse(JSON.stringify(value)));
      return true;
    },
  };
}

function makePlugin(id, { state = 2, extraWebPort = true } = {}) {
  return {
    id,
    name: `${id} 插件`,
    state,
    profile: 0,
    gatewayUrl: `http://localhost:19000`,
    manifest: {
      ui: { entry: 'ui/index.html' },
      network: {
        mode: 'port',
        port: 19000,
        extraPorts: extraWebPort ? [{ name: 'web', port: 19001 }] : [],
      },
      ingress: {
        enabled: true,
        routes: [
          {
            name: `${id}-web`,
            purpose: 'web',
            match: { path: '/' },
            transport: { mode: 'subpath_proxy' },
          },
        ],
      },
    },
  };
}

async function bootWorkbench({
  plugin,
  storage = makeStorage(),
  routeParams = { id: plugin.id },
  httpImpl = async () => ({ ok: true, data: plugin }),
  awaitMount = true,
} = {}) {
  const timers = new Map();
  let timerId = 0;
  const hooks = {};
  const route = { params: routeParams };
  const router = { push() {} };
  const bridgeOptions = {};
  const win = {
    location: new URL(`http://localhost/app/#/workbench/${plugin.id}`),
    addEventListener() {},
    removeEventListener() {},
    setTimeout() { return 0; },
    clearTimeout() {},
  };
  const context = vm.createContext({
    URL,
    console,
    window: win,
    setTimeout(callback) {
      const id = ++timerId;
      timers.set(id, callback);
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
  });
  const configModule = syntheticModule('config', {
    API: {
      plugins: {
        item: (id) => `/Plugins/${id}`,
        asset: (id, file) => `/api/Plugins/${id}/Assets/${file}`,
        gatewayUrl: (id) => `/plugins/${id}/`,
      },
    },
  }, context);
  const clientModule = syntheticModule('client', {
    http: httpImpl,
    readUiStorage: storage.readUiStorage,
    writeUiStorage: storage.writeUiStorage,
  }, context);
  const resolverSource = await readFile(new URL('utils/pluginUrlResolver.js', appRoot), 'utf8');
  const resolverModule = new vm.SourceTextModule(resolverSource, { context, identifier: 'pluginUrlResolver.js' });
  await resolverModule.link((specifier) => {
    if (specifier === '../config.js') return configModule;
    throw new Error(`unexpected resolver import ${specifier}`);
  });
  await resolverModule.evaluate();

  const watchReal = watch;
  const deps = {
    vue: syntheticModule('vue', {
      computed,
      defineComponent,
      ref,
      watch: watchReal,
      onActivated: (callback) => { hooks.activated = callback; },
      onBeforeUnmount: (callback) => { hooks.unmount = callback; },
      onMounted: (callback) => { hooks.mount = callback; },
    }, context),
    'vue-router': syntheticModule('vue-router', {
      useRoute: () => route,
      useRouter: () => router,
    }, context),
    '../api/client.js': clientModule,
    '../config.js': configModule,
    '../utils/pluginUrlResolver.js': resolverModule,
    '../store/auth.js': syntheticModule('auth', { auth: { authenticated: true } }, context),
    '../store/toast.js': syntheticModule('toast', {
      toast: { warning() {}, error() {}, success() {}, info() {} },
    }, context),
    '../utils/workbenchEnhancer.js': syntheticModule('workbenchEnhancer', {
      applyWorkbenchEnhancers: async () => ({ status: 'applied', cleanup() {} }),
      readPluginColorPreset: () => 'follow',
      syncPluginWorkbenchPrefs: async () => ({ perPluginWorkbench: {} }),
    }, context),
    '../utils/workbenchColor.js': syntheticModule('workbenchColor', {
      buildWorkbenchPalette: () => null,
      paletteToCssVars: () => null,
      watchWorkbenchColor: () => ({ status: 'watching', cleanup() {} }),
    }, context),
    '../composables/useFloatingDrag.js': syntheticModule('useFloatingDrag', {
      useFloatingDrag: () => ({
        isDragging: ref(false),
        floatStyle: ref(''),
        reset() {},
        reposition() {},
        onPointerDown() {},
        onPointerMove() {},
        onPointerUp() {},
        onClickCapture() {},
      }),
    }, context),
    '../composables/usePluginIframeBridge.js': syntheticModule('usePluginIframeBridge', {
      usePluginIframeBridge: (options) => {
        Object.assign(bridgeOptions, options);
        return { postPluginEnv: () => true, handleMessage() {} };
      },
    }, context),
    '../components/AppIcon.js': syntheticModule('AppIcon', { default: {} }, context),
    '../components/plugins/PluginConfigDrawer.js': syntheticModule('PluginConfigDrawer', { default: {} }, context),
    '../components/plugins/WorkbenchEnhancePopover.js': syntheticModule('WorkbenchEnhancePopover', { default: {} }, context),
    '../components/WorkbenchToolbar.js': syntheticModule('WorkbenchToolbar', { default: {} }, context),
    '../store/workbenchTray.js': (() => {
      const trayMap = new Map();
      const entriesRef = ref([]);
      const sync = () => { entriesRef.value = Array.from(trayMap.values()); };
      return syntheticModule('workbenchTray', {
        openOrActivate: (input) => {
          const id = String(input?.pluginId || '');
          const cur = {
            ...(trayMap.get(id) || { pluginId: id, activePane: 'console', consoleUrl: '', workbenchUrl: '', consoleReady: false, workbenchReady: false, iframeLoading: false, iframeLoadError: '', colorPreset: 'follow', sampledColor: null, enhanceStatus: { status: 'idle' }, minimized: false, reloadKey: 0 }),
            ...(input || {}),
            minimized: false,
          };
          trayMap.set(id, cur);
          sync();
          return cur;
        },
        updateEntry: (id, patch = {}) => {
          const key = String(id || '');
          const prev = trayMap.get(key);
          if (!prev) return null;
          const next = { ...prev, ...patch };
          trayMap.set(key, next);
          sync();
          return next;
        },
        minimize: (id) => { const key = String(id || ''); const cur = trayMap.get(key); if (cur) { trayMap.set(key, { ...cur, minimized: true }); sync(); } },
        minimizeAll: () => { for (const [k, v] of trayMap) trayMap.set(k, { ...v, minimized: true }); sync(); },
        close: (id) => { trayMap.delete(String(id || '')); sync(); },
        refresh: () => {},
        restore: (id) => { const key = String(id || ''); const cur = trayMap.get(key); if (cur) { const next = { ...cur, minimized: false }; trayMap.set(key, next); sync(); return next; } return null; },
        activateFromRoute: (id) => entriesRef.value.find((e) => e.pluginId === String(id || '')) || null,
        getEntry: (id) => entriesRef.value.find((e) => e.pluginId === String(id || '')) || null,
        hasEntry: (id) => entriesRef.value.some((e) => e.pluginId === String(id || '')),
        getLastNonWorkbenchPath: () => '/plugins',
        trayEntries: entriesRef,
        minimizedEntries: ref([]),
        minimizedCount: ref(0),
        trayCount: ref(0),
        activeEntry: ref(null),
        trayOpen: ref(false),
      }, context);
    })(),
    '../store/globalTray.js': syntheticModule('globalTray', {
      toggleGlobalTray() {},
    }, context),
    '../utils/workbenchFrameRegistry.js': syntheticModule('workbenchFrameRegistry', {
      applyActiveEnhance: () => ({ status: 'ok', cleanup() {} }),
      getActiveIframe: () => null,
    }, context),
    '../composables/useWorkbenchToolbarState.js': syntheticModule('useWorkbenchToolbarState', {
      useWorkbenchToolbarState: () => ({
        state: { collapsed: false, compact: false, floatPos: null },
        barHeight: ref(40),
        frameTopFor: (collapsed) => (collapsed ? 0 : 40),
        setCollapsed() {},
        toggleCollapsed() {},
        setCompact() {},
        toggleCompact() {},
        setFloatPos() {},
        resetFloatPos() {},
      }),
    }, context),
  };
  const source = await readFile(new URL('views/WorkbenchView.js', appRoot), 'utf8');
  const module = new vm.SourceTextModule(source, { context, identifier: 'WorkbenchView.js' });
  await module.link((specifier) => {
    if (!deps[specifier]) throw new Error(`unexpected WorkbenchView import ${specifier}`);
    return deps[specifier];
  });
  await module.evaluate();

  const hostDeps = {
    ...deps,
    './WorkbenchTrayPopover.js': syntheticModule('WorkbenchTrayPopover', { default: {} }, context),
    '../composables/usePluginIframeBridge.js': syntheticModule('usePluginIframeBridgeHost', {
      postPluginEnvToFrame: () => true,
    }, context),
    '../composables/useVisualViewport.js': syntheticModule('useVisualViewport', {
      useVisualViewport: () => ({ height: ref(720), top: ref(0) }),
    }, context),
    '../utils/workbenchFrameRegistry.js': syntheticModule('workbenchFrameRegistryHost', {
      disposeAllFrameControllers() {},
      getFrameController: () => null,
      getFrameElement: () => null,
      registerFrameController() {},
      setFrameElement() {},
      unregisterFrameController() {},
    }, context),
    '../store/workbenchTray.js': deps['../store/workbenchTray.js'],
  };
  const trayMod = deps['../store/workbenchTray.js'];
  const trayStoreRef = {
    activeEntry: trayMod.namespace.activeEntry,
    activateFromRoute: trayMod.namespace.activateFromRoute,
    clearOnAuthChange() {},
    getEntry: trayMod.namespace.getEntry,
    minimizeAll: trayMod.namespace.minimizeAll,
    registerTrayFloatingAction() {},
    setLastNonWorkbenchPath() {},
    setTrayNotifier() {},
    trayEntries: trayMod.namespace.trayEntries,
    trayOpen: trayMod.namespace.trayOpen,
    updateEntry: trayMod.namespace.updateEntry,
  };
  hostDeps['../store/workbenchTray.js'] = syntheticModule('workbenchTrayHost', trayStoreRef, context);
  const hostSource = await readFile(new URL('components/WorkbenchTrayHost.js', appRoot), 'utf8');
  const hostModule = new vm.SourceTextModule(hostSource, { context, identifier: 'WorkbenchTrayHost.js' });
  await hostModule.link((specifier) => {
    if (!hostDeps[specifier]) throw new Error(`unexpected WorkbenchTrayHost import ${specifier}`);
    return hostDeps[specifier];
  });
  await hostModule.evaluate();
  const hostVm = hostModule.namespace.default.setup({ trayHosted: true });

  const component = module.namespace.default;
  const setupResult = component.setup();
  const mountPromise = typeof hooks.mount === 'function' ? hooks.mount() : Promise.resolve();
  if (awaitMount) await mountPromise;
  await nextTick();
  return { vm: setupResult, hostVm, hooks, timers, bridgeOptions, storage, mountPromise };
}

function fakeFrame({ href, contentType = 'text/html', title = '', text = '' } = {}) {
  return {
    contentDocument: { contentType, title, body: { innerText: text } },
    contentWindow: {
      location: { href },
      postMessage() {},
    },
  };
}

test('WB-01: 运行中的工作台插件首次打开直达工作台，不挂载控制台 iframe（无闪烁）', async () => {
  const plugin = makePlugin('web-vscode');
  const { vm: view } = await bootWorkbench({ plugin });
  assert.equal(view.activePane.value, 'workbench');
  assert.equal(view.workbenchUrl.value, '/plugins/web-vscode/');
  assert.equal(view.activeEntry.value.workbenchMounted, true);
  assert.equal(view.activeEntry.value.consoleMounted, false, '不得先挂载控制台 iframe');
  assert.equal(view.iframeLoading.value, true);
});

test('WB-02: 插件未运行时仍落到控制台，不强行进入工作台', async () => {
  const plugin = makePlugin('dsh', { state: 1 });
  const { vm: view } = await bootWorkbench({ plugin });
  assert.equal(view.activePane.value, 'console');
  assert.equal(view.activeEntry.value.consoleMounted, true);
  assert.equal(view.activeEntry.value.workbenchMounted, false);
});

test('WB-03: 仅控制台 Webview 的普通插件（无独立 web 端口）保持控制台行为', async () => {
  const plugin = makePlugin('ai-gateway', { state: 2, extraWebPort: false });
  const { vm: view } = await bootWorkbench({ plugin });
  assert.equal(view.activePane.value, 'console');
  assert.equal(view.activeEntry.value.consoleMounted, true);
  assert.equal(view.workbenchUrl.value, '');
});

test('WB-04: 工作台 URL 加载失败（502/503/未运行）自动回退控制台', async () => {
  const plugin = makePlugin('web-vscode');
  const { vm: view, hostVm } = await bootWorkbench({ plugin });
  assert.equal(view.activePane.value, 'workbench');
  const frame = fakeFrame({
    href: 'http://localhost/plugins/web-vscode/',
    contentType: 'application/json',
    text: '{"message":"插件后端服务访问失败"}',
  });
  hostVm.handleIframeLoad(view.activeEntry.value, 'workbench', { currentTarget: frame });
  await nextTick();
  assert.equal(view.activePane.value, 'console');
  assert.equal(view.activeEntry.value.consoleMounted, true);
  assert.equal(view.activeEntry.value.workbenchMounted, false);
  assert.equal(view.workbenchUrl.value, '/plugins/web-vscode/');
});

test('WB-05: 工作台加载超时自动回退控制台，不无限 loading', async () => {
  const plugin = makePlugin('dsh');
  const { vm: view, timers } = await bootWorkbench({ plugin });
  assert.equal(view.activePane.value, 'workbench');
  const timeoutCallbacks = [...timers.values()];
  assert.ok(timeoutCallbacks.length > 0, '应设置加载超时定时器');
  timeoutCallbacks[timeoutCallbacks.length - 1]();
  await nextTick();
  assert.equal(view.activePane.value, 'console');
  assert.equal(view.activeEntry.value.consoleMounted, true);
});

test('WB-06: 手动切到控制台不被自动跳转抢回，切回工作台保活不刷新', async () => {
  const plugin = makePlugin('dsh');
  const { vm: view, bridgeOptions } = await bootWorkbench({ plugin });
  const initialReloadKey = view.activeEntry.value.reloadKey;
  view.switchToConsole();
  await nextTick();
  assert.equal(view.activePane.value, 'console');
  bridgeOptions.onOpenWorkbench({
    url: '/plugins/dsh/',
    title: 'DeepSeek Harness 工作台',
    auto: true,
    pluginId: 'dsh',
  });
  await nextTick();
  assert.equal(view.activePane.value, 'console', '自动跳转不得抢回控制台');
  view.switchToWorkbench();
  await nextTick();
  assert.equal(view.activePane.value, 'workbench');
  assert.equal(view.activeEntry.value.reloadKey, initialReloadKey, '切回工作台不得重建 iframe');
});

test('WB-07: 动态工作台 URL 经 readUiStorage/writeUiStorage 持久化，刷新后一步直达', async () => {
  const storage = makeStorage();
  const plugin = makePlugin('ai-gateway', { state: 2, extraWebPort: false });
  const first = await bootWorkbench({ plugin, storage });
  first.bridgeOptions.onOpenWorkbench({
    url: '/plugins/ai-gateway/custom/',
    title: 'AI 网关工作台',
    auto: false,
    pluginId: 'ai-gateway',
  });
  await nextTick();
  assert.equal(first.vm.activePane.value, 'workbench');
  assert.ok(storage.data.size > 0, '工作台 URL 必须经存储封装持久化');

  const second = await bootWorkbench({ plugin, storage });
  assert.equal(second.vm.activePane.value, 'workbench');
  assert.equal(second.vm.workbenchUrl.value, '/plugins/ai-gateway/custom/');
  assert.equal(second.vm.activeEntry.value.consoleMounted, false);
});

test('WB-08: 已持久化工作台 URL（/plugins/paseo/web/）优先于静态推导 /plugins/paseo/', async () => {
  const storage = makeStorage();
  storage.writeUiStorage('lwt_workbench_entries', {
    paseo: { url: '/plugins/paseo/web/', title: 'Paseo 工作台' },
  });
  const plugin = makePlugin('paseo');
  const { vm: view } = await bootWorkbench({ plugin, storage });
  assert.equal(view.activePane.value, 'workbench');
  assert.equal(view.workbenchUrl.value, '/plugins/paseo/web/');
  assert.equal(view.workbenchTitle.value, 'Paseo 工作台');
  assert.equal(view.activeEntry.value.consoleMounted, false);
});

test('WB-09: 首帧插件信息未就绪时保持中性加载态，不闪现“插件控制台”文案或空态', async () => {
  const plugin = makePlugin('paseo');
  let resolveHttp;
  const deferred = new Promise((resolve) => { resolveHttp = resolve; });
  const { vm: view, mountPromise } = await bootWorkbench({
    plugin,
    httpImpl: () => deferred,
    awaitMount: false,
  });
  assert.equal(view.plugin.value, null);
  assert.equal(view.loading.value, true);
  assert.equal(view.activeUrl.value, '');
  assert.equal(view.loadingText.value, '正在加载应用工作台...');
  assert.doesNotMatch(view.loadingText.value, /插件控制台/);

  resolveHttp({ ok: true, data: plugin });
  await mountPromise;
  await nextTick();
  assert.equal(view.loading.value, false);
  assert.equal(view.plugin.value.id, 'paseo');
  assert.equal(view.workbenchUrl.value, '/plugins/paseo/');
});
