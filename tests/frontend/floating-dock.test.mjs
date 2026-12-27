import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { computeKeyboardInset } from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/visualViewport.js';
import vm from 'node:vm';
import { computed, effectScope, nextTick, reactive, ref, watch } from '../../src/LinuxWebTool.WebHost/wwwroot/app/vendor/vue.esm-browser.prod.js';

function syntheticModule(name, values, context) {
  return new vm.SyntheticModule(Object.keys(values), function () {
    for (const [key, value] of Object.entries(values)) this.setExport(key, value);
  }, { identifier: name, context });
}

async function loadStoreModule() {
  const source = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/store/floatingActions.js', import.meta.url), 'utf8');
  const context = vm.createContext({});
  const module = new vm.SourceTextModule(source, { context });
  const vue = syntheticModule('vue', { computed, getCurrentScope: () => null, onScopeDispose: () => {}, reactive }, context);
  await module.link((specifier) => {
    if (specifier === 'vue') return vue;
    throw new Error(`unexpected import ${specifier}`);
  });
  await module.evaluate();
  return module.namespace;
}

async function loadDockModule(storeNamespace, mobile = true, initialStorage = null) {
  const source = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/FloatingActionDock.js', import.meta.url), 'utf8');
  const stateSource = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/composables/useFloatingDockState.js', import.meta.url), 'utf8');
  const win = makeWindow(mobile, initialStorage);
  const context = vm.createContext({ window: win, setTimeout, clearTimeout });
  const module = new vm.SourceTextModule(source, { context });
  const stateModule = new vm.SourceTextModule(stateSource, { context });
  const mounted = [];
  const unmounted = [];
  const activated = [];
  const captured = { dragElRef: null };
  const vueMod = syntheticModule('vue', {
    computed, reactive, ref, watch,
    defineComponent: (options) => options,
    onMounted: (fn) => mounted.push(fn),
    onUnmounted: (fn) => unmounted.push(fn),
    onActivated: (fn) => activated.push(fn),
  }, context);
  const clientMod = syntheticModule('../api/client.js', {
    readUiStorage: (key, fallback = null) => {
      const raw = win.localStorage.getItem(key);
      if (raw === null) return fallback;
      try { return JSON.parse(raw); } catch { return fallback; }
    },
    writeUiStorage: (key, value) => { win.localStorage.setItem(key, JSON.stringify(value)); return true; },
  }, context);
  await stateModule.link((specifier) => {
    if (specifier === 'vue') return vueMod;
    if (specifier === '../api/client.js') return clientMod;
    throw new Error(`unexpected import ${specifier}`);
  });
  const mobileDragSrc = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/composables/useMobileDockDrag.js', import.meta.url), 'utf8');
  const mobileDragModule = new vm.SourceTextModule(mobileDragSrc, { context, identifier: 'useMobileDockDrag.js' });
  await mobileDragModule.link((specifier) => {
    if (specifier === 'vue') return vueMod;
    if (specifier === '../api/client.js') return clientMod;
    throw new Error(`unexpected import ${specifier}`);
  });
  await mobileDragModule.evaluate();
  const deps = {
    vue: vueMod,
    '../utils/visualViewport.js': syntheticModule('visualViewport', { computeKeyboardInset }, context),
    './AppIcon.js': syntheticModule('AppIcon', { default: { name: 'AppIcon' } }, context),
    '../composables/useFloatingDrag.js': syntheticModule('useFloatingDrag', {
      useFloatingDrag: (elRef) => {
        captured.dragElRef = elRef;
        return { floatStyle: computed(() => ({})), isDragging: ref(false), position: ref(null), onPointerDown() {}, onClickCapture() {} };
      },
    }, context),
    '../composables/useFloatingDockState.js': stateModule,
    '../composables/useMobileDockDrag.js': mobileDragModule,
    '../utils/floatingCollision.js': syntheticModule('floatingCollision', { getFloatingCoordinator: () => ({}) }, context),
    '../store/floatingActions.js': syntheticModule('floatingActions', {
      useFloatingActions: () => computed(() => storeNamespace.listFloatingActions()),
    }, context),
  };
  await module.link((specifier) => {
    const dep = deps[specifier];
    if (!dep) throw new Error(`unexpected import ${specifier}`);
    return dep;
  });
  await module.evaluate();
  return { dock: module.namespace.default, mounted, unmounted, activated, win, captured };
}

function makeWindow(mobile, initialStorage = null) {
  const listeners = {};
  const listenerOptions = {};
  const storageMap = new Map(Object.entries(initialStorage || {}));
  return {
    listeners,
    listenerOptions,
    innerWidth: mobile ? 390 : 1280,
    localStorage: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => { storageMap.set(k, String(v)); },
      removeItem: (k) => { storageMap.delete(k); },
    },
    matchMedia: () => ({
      matches: mobile,
      addEventListener() {},
      removeEventListener() {},
    }),
    addEventListener(type, fn, options) { listeners[type] = fn; listenerOptions[type] = options; },
    removeEventListener(type, fn) { if (listeners[type] === fn) delete listeners[type]; },
  };
}

test('DOCK-01: 注册 / 更新 / 幂等注销与优先级排序', async () => {
  const store = await loadStoreModule();
  store.resetFloatingActions();
  store.registerFloatingAction({ id: 'low', label: '低', priority: 1, order: 10 });
  const offOldHigh = store.registerFloatingAction({ id: 'high-late', label: '高后', priority: 20, order: 20 });
  store.registerFloatingAction({ id: 'high-early', label: '高先', priority: 20, order: 5 });
  assert.deepEqual([...store.listFloatingActions().map((item) => item.id)], ['high-early', 'high-late', 'low']);

  assert.equal(store.updateFloatingAction('low', { priority: 50, label: '更新后' }), true);
  assert.equal(store.getFloatingAction('low').label, '更新后');
  assert.deepEqual([...store.listFloatingActions().map((item) => item.id)], ['low', 'high-early', 'high-late']);

  // 同 id 覆盖注册：旧 unregister 不会误删新项。
  const offNew = store.registerFloatingAction({ id: 'high-late', label: '覆盖', priority: 30 });
  assert.equal(offOldHigh(), false);
  assert.ok(store.getFloatingAction('high-late'));
  assert.equal(offNew(), true);
  assert.equal(store.getFloatingAction('high-late'), null);
  assert.equal(offNew(), false);
  assert.equal(store.unregisterFloatingAction('low'), true);
  assert.equal(store.unregisterFloatingAction('low'), false);

  assert.throws(() => store.registerFloatingAction({ id: '非法 id!' }), /id/);
});

test('DOCK-02: 路由过滤与 visible 函数控制显隐', async () => {
  const store = await loadStoreModule();
  store.resetFloatingActions();
  store.registerFloatingAction({ id: 'files-only', route: '/files', label: '文件' });
  store.registerFloatingAction({ id: 'wildcard', route: '/ops*', label: '运维' });
  store.registerFloatingAction({ id: 'fn', visible: (path) => path === '/terminal', label: '终端' });
  store.setFloatingActionRoutePath('/files');
  assert.deepEqual([...store.listFloatingActions().map((item) => item.id)], ['files-only']);
  store.setFloatingActionRoutePath('/ops/gateway');
  assert.deepEqual([...store.listFloatingActions().map((item) => item.id)], ['wildcard']);
  store.setFloatingActionRoutePath('/terminal');
  assert.deepEqual([...store.listFloatingActions().map((item) => item.id)], ['fn']);
});

test('DOCK-03: 移动端单动作直触执行，多动作折叠为 Speed-Dial 并支持展开 / Esc / 遮罩收起', async () => {
  const store = await loadStoreModule();
  store.resetFloatingActions();
  const { dock, mounted, unmounted, win } = await loadDockModule(store, true);
  {
    const clicked = [];
    store.registerFloatingAction({ id: 'only', label: '新建插件', icon: 'plus', onClick: (a) => clicked.push(a.id) });
    const view = dock.setup({ draggable: true });
    mounted.forEach((fn) => fn());
    assert.equal(view.isMobile.value, true);
    assert.equal(view.singleAction.value.id, 'only');
    assert.equal(view.showSpeedDial.value, false);
    view.runAction(view.singleAction.value);
    assert.deepEqual(clicked, ['only']);

    store.registerFloatingAction({ id: 'assistant', label: 'UI 助手', priority: 15, badgeDotClass: 'bg-danger' });
    assert.equal(view.singleAction.value, null);
    assert.equal(view.showSpeedDial.value, true);
    assert.equal(view.menuOpen.value, false);
    assert.equal(view.anyBadgeDot.value, true);

    view.toggleMenu();
    assert.equal(view.menuOpen.value, true);
    // 选中菜单项后自动收起并触发回调。
    view.runAction(view.actions.value.find((item) => item.id === 'only'));
    assert.equal(view.menuOpen.value, false);
    assert.deepEqual(clicked, ['only', 'only']);

    // ESC 收起。
    view.toggleMenu();
    assert.equal(view.menuOpen.value, true);
    win.listeners.keydown({ key: 'Escape' });
    assert.equal(view.menuOpen.value, false);
    // 外部点击遮罩收起。
    view.toggleMenu();
    view.closeMenu();
    assert.equal(view.menuOpen.value, false);

    // 禁用项不触发。
    store.updateFloatingAction('only', { disabled: true });
    view.runAction(view.actions.value.find((item) => item.id === 'only'));
    assert.deepEqual(clicked, ['only', 'only']);

    // 模板契约：移动端单动作按钮与 Speed-Dial 菜单 / 遮罩。
    assert.match(dock.template, /v-if="isMobile && singleAction"/);
    assert.match(dock.template, /template v-if="showSpeedDial"/);
    assert.match(dock.template, /role="menu"/);
    assert.match(dock.template, /floating-dock-scrim[\s\S]*?@click="closeMenu\(\)"/);
    assert.match(dock.template, /data-floating-dock="true"/);
    assert.match(dock.template, /data-assistant-fab="true"/);

    unmounted.forEach((fn) => fn());
  }
  store.resetFloatingActions();
});

test('DOCK-04: 桌面端垂直堆叠全部可见项且不渲染 Speed-Dial', async () => {
  const store = await loadStoreModule();
  store.resetFloatingActions();
  const { dock } = await loadDockModule(store, false);
  {
    store.registerFloatingAction({ id: 'a', label: 'A' });
    store.registerFloatingAction({ id: 'b', label: 'B', priority: 20 });
    const view = dock.setup({ draggable: true });
    assert.equal(view.isMobile.value, false);
    assert.equal(view.showSpeedDial.value, false);
    assert.deepEqual([...view.actions.value.map((item) => item.id)], ['b', 'a']);
    assert.match(dock.template, /<template v-if="!isMobile">/);
    assert.match(dock.template, /v-for="action in actions"/);
  }
  store.resetFloatingActions();
});

test('DOCK-05: Fab 声明式适配器在 mounted 注册、updated 更新、beforeUnmount 自动注销', async () => {
  const store = await loadStoreModule();
  store.resetFloatingActions();
  const source = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/Fab.js', import.meta.url), 'utf8');
  const context = vm.createContext({});
  const module = new vm.SourceTextModule(source, { context });
  const hooks = { mounted: [], updated: [], beforeUnmount: [] };
  const route = reactive({ path: '/plugins' });
  const deps = {
    vue: syntheticModule('vue', {
      defineComponent: (options) => options,
      onMounted: (fn) => hooks.mounted.push(fn),
      onUpdated: (fn) => hooks.updated.push(fn),
      onBeforeUnmount: (fn) => hooks.beforeUnmount.push(fn),
    }, context),
    'vue-router': syntheticModule('vue-router', { useRoute: () => route }, context),
    '../store/floatingActions.js': syntheticModule('floatingActions', {
      registerFloatingAction: store.registerFloatingAction,
      updateFloatingAction: store.updateFloatingAction,
      unregisterFloatingAction: store.unregisterFloatingAction,
    }, context),
  };
  await module.link((specifier) => deps[specifier]);
  await module.evaluate();
  const Fab = module.namespace.default;
  const props = reactive({ icon: 'plus', label: '新建插件', disabled: false });
  const clicks = [];
  Fab.setup(props, { emit: (name) => clicks.push(name) });
  assert.equal(Fab.template, undefined, 'Fab 不应再渲染独立 DOM');
  assert.equal(Fab.render ? Fab.render() : null, null);
  hooks.mounted.forEach((fn) => fn());
  const registered = store.getFloatingAction('page-fab:-plugins');
  assert.ok(registered, 'Fab 挂载后应注册页面级动作');
  assert.equal(registered.label, '新建插件');
  registered.onClick();
  assert.deepEqual(clicks, ['click']);
  // 路由离开时隐藏，回到该路由时恢复。
  route.path = '/terminal';
  assert.equal(store.listFloatingActions().some((item) => item.id === 'page-fab:-plugins'), false);
  route.path = '/plugins';
  assert.equal(store.listFloatingActions().some((item) => item.id === 'page-fab:-plugins'), true);
  // 属性变化后 onUpdated 同步更新描述符。
  props.label = '导入插件';
  props.disabled = true;
  hooks.updated.forEach((fn) => fn());
  const updated = store.getFloatingAction('page-fab:-plugins');
  assert.equal(updated.label, '导入插件');
  assert.equal(updated.disabled, true);
  const before = clicks.length;
  updated.onClick();
  assert.equal(clicks.length, before, '禁用状态不触发点击');
  // 卸载自动注销。
  hooks.beforeUnmount.forEach((fn) => fn());
  assert.equal(store.getFloatingAction('page-fab:-plugins'), null);
});

test('DOCK-07: 移动端不注册碰撞协调器（避免 translate3d 叠加 fixed 把悬浮按钮推出视口）', async () => {
  const store = await loadStoreModule();
  store.resetFloatingActions();
  const { dock, captured } = await loadDockModule(store, true);
  store.registerFloatingAction({ id: 'only', label: '新建' });
  const view = dock.setup({ draggable: true });
  const fakeEl = { style: { transform: '' } };
  view.rootRef.value = fakeEl;
  await nextTick();
  assert.equal(view.isMobile.value, true);
  assert.equal(captured.dragElRef.value, null, '移动端不应把根元素交给拖拽/碰撞协调器');
  assert.equal(view.dockStyle.value, null, '移动端应保持 CSS fixed 定位');

  // 切到桌面端后才启用拖拽目标；再切回移动端必须清掉残留行内 transform。
  view.isMobile.value = false;
  await nextTick();
  assert.ok(captured.dragElRef.value, '桌面端应把根元素交给拖拽/碰撞协调器');
  fakeEl.style.transform = 'translate3d(322px, 514px, 0)';
  view.isMobile.value = true;
  await nextTick();
  assert.equal(captured.dragElRef.value, null);
  assert.equal(fakeEl.style.transform, '', '移动端不得残留协调器位移');
  store.resetFloatingActions();
});

test('DOCK-06: useFloatingActionRegistration 在 scope 销毁时自动反注册', async () => {
  const store = await loadStoreModule();
  // 重新加载带真实 onScopeDispose 的 store，验证 scope 清理。
  const source = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/store/floatingActions.js', import.meta.url), 'utf8');
  const context = vm.createContext({});
  const module = new vm.SourceTextModule(source, { context });
  const scopeCleanups = [];
  const vue = syntheticModule('vue', { computed, reactive, getCurrentScope: () => ({ active: true }), onScopeDispose: (fn) => scopeCleanups.push(fn) }, context);
  await module.link((specifier) => { if (specifier === 'vue') return vue; throw new Error(specifier); });
  await module.evaluate();
  const scope = effectScope();
  let registration;
  scope.run(() => {
    registration = module.namespace.useFloatingActionRegistration({ id: 'scoped', label: '作用域动作' });
  });
  assert.ok(module.namespace.getFloatingAction('scoped'));
  registration.update({ label: '更新' });
  assert.equal(module.namespace.getFloatingAction('scoped').label, '更新');
  scopeCleanups.forEach((fn) => fn());
  scope.stop();
  assert.equal(module.namespace.getFloatingAction('scoped'), null);
  store.resetFloatingActions();
});

test('DOCK-08: Speed-Dial 展开时提升层级至 --z-dropdown (70)，严格高于遮罩 --z-overlay (60)', async () => {
  const dockSource = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/FloatingActionDock.js', import.meta.url), 'utf8');
  const css = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/design-system/components.css', import.meta.url), 'utf8');
  assert.match(dockSource, /:class="\{\s*'is-open':\s*showSpeedDial && menuOpen\s*\}"/, '展开菜单时根元素需挂载 is-open');
  assert.match(css, /\.floating-dock\.is-open\s*\{\s*z-index:\s*var\(--z-dropdown\);/, '展开态层级必须高于遮罩 --z-overlay');
  assert.match(css, /\.floating-dock-scrim\s*\{[\s\S]*?z-index:\s*var\(--z-overlay\);/, '遮罩层级保持 --z-overlay');
});

test('DOCK-09: mobileOnly 动作（含 Fab 页面新建按钮）仅移动端显示，桌面端自动过滤', async () => {
  const store = await loadStoreModule();
  store.resetFloatingActions();
  store.registerFloatingAction({ id: 'assistant', label: 'UI 助手', priority: 100 });
  store.registerFloatingAction({ id: 'page-fab:-files', label: '新建或上传', priority: 10, mobileOnly: true });

  const { dock: desktopDock } = await loadDockModule(store, false);
  const desktopView = desktopDock.setup({ draggable: true });
  assert.deepEqual([...desktopView.actions.value.map((i) => i.id)], ['assistant'], '桌面端应过滤 mobileOnly 新建按钮');

  const { dock: mobileDock } = await loadDockModule(store, true);
  const mobileView = mobileDock.setup({ draggable: true });
  assert.deepEqual([...mobileView.actions.value.map((i) => i.id)], ['assistant', 'page-fab:-files'], '移动端保留页面新建按钮');
  assert.equal(mobileView.showSpeedDial.value, true);

  const fabSource = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/Fab.js', import.meta.url), 'utf8');
  assert.match(fabSource, /mobileOnly:\s*\{\s*type:\s*Boolean,\s*default:\s*true\s*\}/, 'Fab 默认仅移动端显示');
  store.resetFloatingActions();
});

test('DOCK-10: pinBottom 动作始终固定在列表最下方（全局快搜 -> 菜单导航贴近触发按钮）', async () => {
  const store = await loadStoreModule();
  store.resetFloatingActions();
  store.registerFloatingAction({ id: 'low-height-nav', label: '菜单导航', priority: 999, order: 20, pinBottom: true, shortcut: 'double-tap' });
  store.registerFloatingAction({ id: 'low-height-search', label: '全局快搜', priority: 999, order: 10, pinBottom: true, shortcut: 'long-press' });
  store.registerFloatingAction({ id: 'low-prio-normal', label: '普通低优先级', priority: -50 });
  store.registerFloatingAction({ id: 'ui-assistant', label: 'UI 通用助手', priority: 20 });
  store.registerFloatingAction({ id: 'page-fab', label: '新建', priority: 50 });

  assert.deepEqual(
    [...store.listFloatingActions().map((i) => i.id)],
    ['page-fab', 'ui-assistant', 'low-prio-normal', 'low-height-search', 'low-height-nav'],
    'pinBottom 项必须排在所有普通项之后，并按 order 保持 全局快搜 -> 菜单导航 顺序',
  );
  store.resetFloatingActions();
});

test('DOCK-11: Speed-Dial 单击即时展开、双击窗口内第二击直达全局快搜并收起、长按直达菜单导航', async () => {
  const store = await loadStoreModule();
  store.resetFloatingActions();
  const fired = [];
  store.registerFloatingAction({ id: 'assistant', label: 'UI 通用助手', priority: 20, onClick: () => fired.push('assistant') });
  store.registerFloatingAction({ id: 'low-height-search', label: '全局快搜', order: 10, pinBottom: true, shortcut: 'double-tap', onClick: () => fired.push('search') });
  store.registerFloatingAction({ id: 'low-height-nav', label: '菜单导航', order: 20, pinBottom: true, shortcut: 'long-press', onClick: () => fired.push('nav') });

  const { dock } = await loadDockModule(store, true);
  const view = dock.setup({ draggable: true });
  assert.equal(view.showSpeedDial.value, true);
  assert.equal(view.shortcutHint('double-tap'), '双击');
  assert.equal(view.shortcutHint('long-press'), '长按');

  // 第 1 次点击立即展开，不再被双击窗口延迟；220ms 内第 2 次点击转为双击动作（全局快搜）并收起。
  view.handleTriggerClick();
  assert.equal(view.menuOpen.value, true, '首次点击必须即时展开菜单');
  view.handleTriggerClick();
  assert.equal(view.menuOpen.value, false, '双击触发快捷动作后应收起菜单');
  assert.deepEqual(fired, ['search']);

  // 超过 220ms 窗口后再单击：展开菜单；再次单击立即收起。
  await new Promise((resolve) => setTimeout(resolve, 250));
  view.handleTriggerClick();
  assert.equal(view.menuOpen.value, true, '单击应展开菜单');
  await new Promise((resolve) => setTimeout(resolve, 250));
  view.handleTriggerClick();
  assert.equal(view.menuOpen.value, false, '展开态单击应立即收起菜单');

  // 长按 >= 450ms：触发长按（菜单导航），且后续松手产生的 click 被抑制不误展开菜单。
  view.handleTriggerPointerDown();
  await new Promise((resolve) => setTimeout(resolve, 480));
  assert.deepEqual(fired, ['search', 'nav']);
  assert.equal(view.menuOpen.value, false);
  view.handleTriggerClick();
  assert.equal(view.menuOpen.value, false, '长按后的尾随 click 必须被抑制');

  store.resetFloatingActions();
});

test('DOCK-12: 悬浮按钮长按屏蔽原生右键菜单 / 文本选中 / 拖拽 / callout，且忽略鼠标非主键', async () => {
  const css = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/design-system/components.css', import.meta.url), 'utf8');
  const dockSource = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/FloatingActionDock.js', import.meta.url), 'utf8');

  for (const selector of ['.floating-dock-btn', '.floating-dock-menu-item']) {
    const block = css.match(new RegExp(`\\${selector}\\s*\\{([\\s\\S]*?)\\}`));
    assert.ok(block, `${selector} 规则必须存在`);
    for (const prop of [
      'user-select: none;',
      '-webkit-user-select: none;',
      '-webkit-touch-callout: none;',
      '-webkit-tap-highlight-color: transparent;',
      'touch-action: manipulation;',
    ]) {
      assert.ok(block[1].includes(prop), `${selector} 必须包含 ${prop}`);
    }
  }

  // 模板所有按钮均阻止 contextmenu / selectstart / dragstart 默认行为。
  const buttonOpenTags = dockSource.match(/<button[\s\S]*?>/g) || [];
  assert.ok(buttonOpenTags.length >= 4, '应存在触发按钮、单动作按钮、桌面按钮与菜单项按钮');
  for (const tag of buttonOpenTags) {
    assert.match(tag, /@contextmenu\.prevent/, '按钮必须绑定 @contextmenu.prevent');
    assert.match(tag, /@selectstart\.prevent/, '按钮必须绑定 @selectstart.prevent');
    assert.match(tag, /@dragstart\.prevent/, '按钮必须绑定 @dragstart.prevent');
  }

  const store = await loadStoreModule();
  store.resetFloatingActions();
  const fired = [];
  store.registerFloatingAction({ id: 'assistant', label: 'UI 通用助手', priority: 20 });
  store.registerFloatingAction({ id: 'low-height-nav', label: '菜单导航', order: 20, pinBottom: true, shortcut: 'long-press', onClick: () => fired.push('nav') });
  const { dock } = await loadDockModule(store, true);
  const view = dock.setup({ draggable: true });
  view.handleTriggerPointerDown({ pointerType: 'mouse', button: 2 });
  await new Promise((resolve) => setTimeout(resolve, 480));
  assert.deepEqual(fired, [], '鼠标非主键 pointerdown 不应触发长按快捷动作');
  store.resetFloatingActions();
});

test('DOCK-13: 悬浮坞根容器统一拦截右键菜单，覆盖所有入口（Fab / 助手 / 全局快搜 / 菜单导航 / 遮罩）', async () => {
  const root = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/', import.meta.url);
  const dockSource = await readFile(new URL('components/FloatingActionDock.js', root), 'utf8');
  const assistantSource = await readFile(new URL('assistant/AssistantPanel.js', root), 'utf8');
  const fabSource = await readFile(new URL('components/Fab.js', root), 'utf8');
  const switcherSource = await readFile(new URL('components/FilesTerminalSwitcher.js', root), 'utf8');
  const css = await readFile(new URL('design-system/components.css', root), 'utf8');
  const indexHtml = await readFile(new URL('index.html', root), 'utf8');

  // 根容器统一绑定，事件冒泡覆盖子节点（AppIcon svg、badge dot、count、菜单容器间隙与按钮）。
  const rootOpenTag = dockSource.match(/<div\s+v-show="actions\.length > 0"[\s\S]*?\n    >/);
  assert.ok(rootOpenTag, '悬浮坞根容器必须存在');
  for (const mod of ['@contextmenu.capture.prevent', '@selectstart.prevent', '@dragstart.prevent']) {
    assert.ok(rootOpenTag[0].includes(mod), `悬浮坞根容器必须绑定 ${mod}`);
  }
  assert.ok(rootOpenTag[0].indexOf('@contextmenu.capture.prevent') > rootOpenTag[0].indexOf('data-floating-dock="true"'));
  assert.ok(rootOpenTag[0].includes('@pointerdown="handlePointerDown($event)"'), '根容器拖拽入口保持不变');

  // Teleport 到 body 的遮罩独立于根容器，必须单独绑定。
  const scrimTag = dockSource.match(/<div\s+v-if="showSpeedDial && menuOpen"\s+class="floating-dock-scrim"[\s\S]*?<\/div>/);
  assert.ok(scrimTag, '遮罩节点必须存在');
  assert.match(scrimTag[0], /@contextmenu\.prevent/, 'Teleport 遮罩必须绑定 @contextmenu.prevent');
  assert.match(scrimTag[0], /@selectstart\.prevent/);
  assert.match(scrimTag[0], /@dragstart\.prevent/);

  // 所有悬浮按钮入口（单动作、桌面堆叠、Speed-Dial 菜单项、触发按钮）均位于根容器内。
  const buttonTags = dockSource.match(/<button[\s\S]*?>/g) || [];
  assert.ok(buttonTags.length >= 4, '应覆盖全部四类悬浮按钮入口');
  for (const tag of buttonTags) {
    assert.match(tag, /@contextmenu\.prevent/);
  }

  // 助手按钮 / Fab / 文件终端切换均注册到 dock，不独立渲染悬浮按钮 DOM。
  assert.match(assistantSource, /useFloatingActionRegistration\(\{[\s\S]*?id:\s*'ui-assistant'/);
  assert.doesNotMatch(assistantSource, /data-assistant-fab|floating-dock-btn/, '助手面板不得自渲染独立悬浮按钮');
  assert.match(fabSource, /render\(\)\s*\{\s*return null;\s*\}/, 'Fab 只注册 dock 动作，零 DOM');
  assert.match(switcherSource, /render\(\)\s*\{\s*return null;\s*\}/, 'FilesTerminalSwitcher 只注册 dock 动作，零 DOM');

  // 根容器与遮罩 CSS：禁止文本选中 / 长按 callout / 点击高亮，保留触控优化。
  for (const [selector, label] of [['.floating-dock', '根容器'], ['.floating-dock-scrim', '遮罩']]) {
    const block = css.match(new RegExp(`\\${selector}\\s*\\{([\\s\\S]*?)\\}`));
    assert.ok(block, `${label}规则必须存在`);
    for (const prop of ['user-select: none;', '-webkit-user-select: none;', '-webkit-touch-callout: none;', 'touch-action: manipulation;']) {
      assert.ok(block[1].includes(prop), `${label}必须包含 ${prop}`);
    }
  }
  assert.ok(css.match(/\.floating-dock\s*\{[\s\S]*?-webkit-tap-highlight-color:\s*transparent;/), '根容器必须关闭点击高亮');

  // CSS 有改动时 index.html 全部 design-system 链接必须带同一递增版本号。
  const versions = [...indexHtml.matchAll(/design-system\/[^"]+\.css\?v=([^"]+)/g)].map((m) => m[1]);
  assert.ok(versions.length >= 5, '所有 design-system 样式链接都必须带 ?v= 版本');
  assert.equal(new Set(versions).size, 1, '全部 design-system 样式链接版本号必须一致');
});

test('DOCK-14: 首次单击即时展开，suppressClick 每次 pointerdown 重置，外部 pointerdown 收起且排除 dock 自身与 KeepAlive 激活清理', async () => {
  const store = await loadStoreModule();
  store.resetFloatingActions();
  const fired = [];
  store.registerFloatingAction({ id: 'assistant', label: 'UI 通用助手', priority: 20 });
  store.registerFloatingAction({ id: 'low-height-search', label: '全局快搜', order: 10, pinBottom: true, shortcut: 'double-tap', onClick: () => fired.push('search') });
  store.registerFloatingAction({ id: 'low-height-nav', label: '菜单导航', order: 20, pinBottom: true, shortcut: 'long-press', onClick: () => fired.push('nav') });

  const { dock, mounted, unmounted, activated, win } = await loadDockModule(store, true);
  const view = dock.setup({ draggable: true });
  mounted.forEach((fn) => fn());
  const trigger = { closest: () => null };
  const insideRoot = { id: 'dock-child' };
  view.rootRef.value = { contains: (target) => target === insideRoot, getBoundingClientRect: () => ({ left: 300, top: 500, right: 344, bottom: 544 }) };

  // 首次点击立即展开。
  view.handleTriggerClick();
  assert.equal(view.menuOpen.value, true, '首次点击必须立即展开');
  // dock 自身 pointerdown 不关闭。
  win.listeners.pointerdown({ target: insideRoot });
  assert.equal(view.menuOpen.value, true, 'dock 内部 pointerdown 不得误关菜单');
  assert.equal(typeof win.listeners.pointerdown, 'function', '必须注册 window 级 pointerdown 外点监听');
  // 外部 pointerdown 关闭。
  win.listeners.pointerdown({ target: { closest: () => null } });
  assert.equal(view.menuOpen.value, false, '外部 pointerdown 应关闭菜单');

  // 长按触发后若未产生尾随 click，下一次 pointerdown 必须重置 suppress 标志，首次点击仍能展开。
  view.handleTriggerPointerDown({ pointerType: 'touch', button: 0 });
  await new Promise((resolve) => setTimeout(resolve, 480));
  assert.deepEqual(fired, ['nav']);
  view.handleTriggerPointerDown({ pointerType: 'touch', button: 0 });
  view.clearLongPress();
  view.handleTriggerClick();
  assert.equal(view.menuOpen.value, true, 'pointerdown 重置 suppressClick 后首次点击应展开');

  // 路由 KeepAlive 重新激活时清理残留展开态。
  activated.forEach((fn) => fn());
  assert.equal(view.menuOpen.value, false, 'KeepAlive activated 应清理残留展开态');

  unmounted.forEach((fn) => fn());
  store.resetFloatingActions();
});

test('DOCK-15: 右键屏蔽覆盖触发器，根容器 capture 阶段拦截且 window 级 contextmenu 仅屏蔽悬浮区域', async () => {
  const dockSource = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/FloatingActionDock.js', import.meta.url), 'utf8');
  const rootOpenTag = dockSource.match(/<div\s+v-show="actions\.length > 0"[\s\S]*?\n    >/);
  assert.ok(rootOpenTag, '悬浮坞根容器必须存在');
  assert.match(rootOpenTag[0], /@contextmenu\.capture\.prevent/, '根容器需在 capture 阶段阻止 contextmenu');

  const store = await loadStoreModule();
  store.resetFloatingActions();
  store.registerFloatingAction({ id: 'assistant', label: 'UI 通用助手', priority: 20 });
  store.registerFloatingAction({ id: 'files', label: '文件', priority: 10 });

  const { dock, mounted, unmounted, win } = await loadDockModule(store, true);
  const view = dock.setup({ draggable: true });
  mounted.forEach((fn) => fn());
  assert.equal(win.listenerOptions.contextmenu, true, 'window 级 contextmenu 监听必须处于 capture 阶段');

  const triggerEl = { closest: (selector) => (selector.includes('floating-dock') ? {} : null) };
  const rootEl = {
    contains: (target) => target === triggerEl,
    getBoundingClientRect: () => ({ left: 300, top: 500, right: 344, bottom: 544 }),
  };
  view.rootRef.value = rootEl;

  function fireContextMenu(init) {
    const event = {
      target: init.target || null,
      clientX: init.clientX,
      clientY: init.clientY,
      cancelable: true,
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; },
      stopImmediatePropagation() { this.propagationStopped = true; },
    };
    win.listeners.contextmenu(event);
    return event;
  }

  // 触发器（含 svg/徽标/文本子节点）右键/长按：命中 dock.contains 或 closest 均被拦截。
  assert.equal(fireContextMenu({ target: triggerEl }).defaultPrevented, true, '触发器区域右键必须被屏蔽');
  const childTarget = { closest: () => null };
  view.rootRef.value = { contains: (target) => target === childTarget, getBoundingClientRect: () => ({}) };
  assert.equal(fireContextMenu({ target: childTarget }).defaultPrevented, true, '根容器子节点（svg/徽标）右键必须被屏蔽');
  // 坐标命中根容器包围盒（事件目标逃逸时兜底）。
  view.rootRef.value = rootEl;
  assert.equal(fireContextMenu({ target: { closest: () => null }, clientX: 320, clientY: 520 }).defaultPrevented, true, '包围盒内右键必须被屏蔽');
  // Teleport 遮罩。
  const scrimTarget = { closest: (selector) => (selector.includes('floating-dock-scrim') ? {} : null) };
  assert.equal(fireContextMenu({ target: scrimTarget }).defaultPrevented, true, '遮罩区域右键必须被屏蔽');
  // 悬浮区域之外的 contextmenu 不受影响。
  const outside = fireContextMenu({ target: { closest: () => null }, clientX: 10, clientY: 10 });
  assert.equal(outside.defaultPrevented, false, '悬浮区域外不得阻止原生右键菜单');
  assert.equal(outside.propagationStopped, false, '悬浮区域外不得阻断事件传播');

  unmounted.forEach((fn) => fn());
  assert.equal(win.listeners.contextmenu, undefined, '卸载后需移除 window 级 contextmenu 监听');
  store.resetFloatingActions();
});

test('DOCK-16: 工作台默认贴边收起避免遮盖，普通桌面页支持一键收起并持久化状态', async () => {
  const store = await loadStoreModule();
  store.resetFloatingActions();
  store.registerFloatingAction({ id: 'global-tray', label: '快捷托盘', badgeCount: 2, priority: 20 });
  store.registerFloatingAction({ id: 'workbench-tray', label: '工作区托盘', priority: 10 });

  // 工作台默认收起为贴边把手，不注册拖拽协调器，Escape 可收起展开态。
  const wb = await loadDockModule(store, false);
  const wbView = wb.dock.setup({ draggable: true, overWorkbench: true });
  wb.mounted.forEach((fn) => fn());
  assert.equal(wbView.isCollapsed.value, true, '工作台页面应默认贴边收起');
  assert.equal(wbView.dockEdge.value, 'right');
  assert.equal(wbView.totalBadgeCount.value, 2);
  assert.equal(wbView.dockStyle.value, null, '收起态不得叠加拖拽 transform');
  assert.equal(wb.captured.dragElRef.value, null);

  wbView.expandDock();
  assert.equal(wbView.isCollapsed.value, false);
  assert.equal(JSON.parse(wb.win.localStorage.getItem('lwt.floatingDock.state.v1')).workbenchCollapsed, false);

  wb.win.listeners.keydown({ key: 'Escape' });
  assert.equal(wbView.isCollapsed.value, true, '工作台展开态按 Escape 应贴边收起');
  wb.unmounted.forEach((fn) => fn());

  // 普通桌面页默认展开，点击收起按钮后状态持久化并可在新实例恢复。
  const normal = await loadDockModule(store, false);
  const normalView = normal.dock.setup({ draggable: true, overWorkbench: false });
  assert.equal(normalView.isCollapsed.value, false, '普通桌面页默认保持展开');
  assert.equal(normalView.showTuckBtn.value, true);
  normalView.collapseDock();
  assert.equal(normalView.isCollapsed.value, true);

  const persistedRaw = normal.win.localStorage.getItem('lwt.floatingDock.state.v1');
  const restored = await loadDockModule(store, false, { 'lwt.floatingDock.state.v1': persistedRaw });
  const restoredView = restored.dock.setup({ draggable: true, overWorkbench: false });
  assert.equal(restoredView.isCollapsed.value, true, '刷新后应恢复贴边收起状态');
  store.resetFloatingActions();
});

test('移动工作台键盘避让兼容布局缩小、可视视口平移、复位和缩放', async () => {
  const dock = await loadDockModule(await loadStoreModule());
  const { win } = dock;
  const events = {};
  win.innerHeight = 800;
  const vv = win.visualViewport = {
    height: 800, offsetTop: 0, scale: 1,
    addEventListener(key, fn) { events[key] = fn; },
    removeEventListener(key) { delete events[key]; },
  };
  const props = reactive({ draggable: true, overWorkbench: true });
  const view = dock.dock.setup(props);
  dock.mounted.forEach(fn => fn());
  view.expandDock();
  assert.equal(view.dockStyle.value.bottom, '108px');
  // Android resizes-content：即使工具栏差值 40px（<=120），也不叠加额外 inset，与收起态同为 108px
  win.innerHeight = 520;
  vv.height = 480;
  win.listeners.resize();
  assert.equal(view.dockStyle.value.bottom, '108px');
  // iOS 可视视口缩小 + 顶部平移：叠加真实键盘遮挡 inset + 108px
  win.innerHeight = 800;
  vv.offsetTop = 50;
  events.scroll();
  assert.equal(view.dockStyle.value.bottom, '378px');
  props.overWorkbench = false;
  assert.equal(view.dockStyle.value, null);
  props.overWorkbench = true;
  vv.scale = 2;
  events.resize();
  assert.equal(view.dockStyle.value, null);
  vv.scale = 1;
  vv.offsetTop = 0;
  vv.height = win.innerHeight = 170;
  win.listeners.resize();
  assert.ok(parseInt(view.dockStyle.value.bottom) <= 78);
  vv.height = win.innerHeight = 800;
  events.resize();
  assert.equal(view.dockStyle.value.bottom, '108px');
  dock.unmounted.forEach(fn => fn());
  assert.deepEqual(events, {});
  assert.equal(win.listeners.resize, undefined);
});
