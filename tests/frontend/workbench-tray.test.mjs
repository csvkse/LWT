import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { computed, reactive } from '../../src/LinuxWebTool.WebHost/wwwroot/app/vendor/vue.esm-browser.prod.js';

const appRoot = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/', import.meta.url);

function syntheticModule(name, values, context) {
  return new vm.SyntheticModule(Object.keys(values), function () {
    for (const [key, value] of Object.entries(values)) this.setExport(key, value);
  }, { identifier: name, context });
}

async function loadStoreModules() {
  const context = vm.createContext({ console });
  const vue = syntheticModule('vue', {
    computed,
    reactive,
    getCurrentScope: () => null,
    onScopeDispose: () => {},
  }, context);
  const floatingSource = await readFile(new URL('store/floatingActions.js', appRoot), 'utf8');
  const floatingModule = new vm.SourceTextModule(floatingSource, { context, identifier: 'floatingActions.js' });
  await floatingModule.link((specifier) => {
    if (specifier === 'vue') return vue;
    throw new Error(`unexpected floatingActions import ${specifier}`);
  });
  await floatingModule.evaluate();
  const storeSource = await readFile(new URL('store/workbenchTray.js', appRoot), 'utf8');
  const storeModule = new vm.SourceTextModule(storeSource, { context, identifier: 'workbenchTray.js' });
  await storeModule.link((specifier) => {
    if (specifier === 'vue') return vue;
    if (specifier === './floatingActions.js') return floatingModule;
    throw new Error(`unexpected workbenchTray import ${specifier}`);
  });
  await storeModule.evaluate();
  return { store: storeModule.namespace, floating: floatingModule.namespace };
}

function makeEntry(id, overrides = {}) {
  return {
    pluginId: id,
    title: `${id} 工作区`,
    icon: 'layers',
    entryUrl: `/plugins/${id}/web/`,
    consoleUrl: `/plugins/${id}/console/`,
    workbenchUrl: `/plugins/${id}/web/`,
    workbenchTitle: `${id} 工作台`,
    hasWorkbench: true,
    status: 'running',
    pluginState: 2,
    ...overrides,
  };
}

test('WT-01: open/minimize/restore zero-reload invariant and explicit refresh reloadKey', async () => {
  const { store } = await loadStoreModules();
  store.resetWorkbenchTray();
  const entry = store.openOrActivate(makeEntry('paseo'));
  assert.equal(entry.pluginId, 'paseo');
  assert.equal(entry.title, 'paseo 工作区');
  assert.equal(entry.icon, 'layers');
  assert.equal(entry.entryUrl, '/plugins/paseo/web/');
  assert.equal(entry.status, 'running');
  assert.equal(entry.minimized, false);
  assert.equal(entry.reloadKey, 0);
  assert.equal(entry.revision, 0);
  assert.equal(store.activeEntry.value.pluginId, 'paseo');
  assert.equal(store.trayEntries.value.length, 1);

  store.minimize('paseo');
  assert.equal(entry.minimized, true);
  assert.equal(entry.phase, 'minimized');
  assert.equal(store.activeEntry.value, null);
  assert.equal(store.minimizedCount.value, 1);
  assert.equal(entry.reloadKey, 0, 'minimize must not bump reloadKey');

  const restored = store.restore('paseo');
  assert.equal(restored, entry);
  assert.equal(entry.minimized, false);
  assert.equal(entry.phase, 'active');
  assert.equal(store.activeEntry.value.pluginId, 'paseo');
  assert.equal(entry.reloadKey, 0, 'restore must be zero reload');
  assert.equal(entry.revision, 0);
  assert.equal(entry.entryUrl, '/plugins/paseo/web/');
  assert.equal(entry.consoleEpoch, 0);
  assert.equal(entry.workbenchEpoch, 0);
  assert.equal(store.minimizedCount.value, 0);

  store.refresh('paseo');
  assert.equal(entry.reloadKey, 1, 'refresh must bump reloadKey');
  assert.equal(entry.revision, 1);
  assert.equal(entry.consoleEpoch, 1);
  assert.equal(entry.workbenchEpoch, 1);
  assert.equal(entry.iframeLoading, true);
  assert.equal(entry.entryUrl, '/plugins/paseo/web/', 'refresh must not rewrite frozen URL');

  assert.equal(store.close('paseo'), true);
  assert.equal(store.getEntry('paseo'), null);
  assert.equal(store.trayEntries.value.length, 0);
  assert.equal(store.close('paseo'), false);
});

test('WT-02: LRU cap evicts only the oldest minimized entry and never the active entry', async () => {
  const { store } = await loadStoreModules();
  store.resetWorkbenchTray();
  const notices = [];
  store.configureWorkbenchTray({ maxKeptAlive: 2, notifier: (message) => notices.push(message) });

  store.openOrActivate(makeEntry('alpha'));
  store.openOrActivate(makeEntry('beta'));
  store.openOrActivate(makeEntry('gamma'));
  assert.equal(store.getMaxKeptAlive(), 2);
  assert.equal(store.trayEntries.value.length, 2);
  assert.equal(store.getEntry('alpha'), null, 'oldest minimized alpha should be evicted');
  assert.ok(store.getEntry('beta'));
  assert.ok(store.getEntry('gamma'));
  assert.equal(store.activeEntry.value.pluginId, 'gamma');
  assert.equal(notices.length, 1);
  assert.match(notices[0], /alpha/);

  // Active entry is never auto-evicted even when cap is lowered to 1.
  store.setMaxKeptAlive(1);
  assert.equal(store.activeEntry.value.pluginId, 'gamma');
  assert.equal(store.getEntry('beta'), null, 'only minimized entry is evicted');
  assert.ok(store.getEntry('gamma'));
  store.setMaxKeptAlive(store.DEFAULT_MAX_KEPT_ALIVE);
});

test('WT-03: minimizeAll, closeAll, lastNonWorkbenchPath and auth cleanup', async () => {
  const { store } = await loadStoreModules();
  store.resetWorkbenchTray();
  store.openOrActivate(makeEntry('one'));
  store.openOrActivate(makeEntry('two'));
  assert.equal(store.getEntry('one').minimized, true);

  store.setLastNonWorkbenchPath('/files');
  assert.equal(store.getLastNonWorkbenchPath(), '/files');
  store.setLastNonWorkbenchPath('/workbench/one');
  store.setLastNonWorkbenchPath('/login');
  assert.equal(store.getLastNonWorkbenchPath(), '/files', 'workbench/login paths must not be recorded');

  store.minimizeAll();
  assert.equal(store.minimizedCount.value, 2);
  assert.equal(store.activeEntry.value, null);

  store.openTray();
  assert.equal(store.trayOpen.value, true);
  store.closeAll();
  assert.equal(store.trayEntries.value.length, 0);
  assert.equal(store.minimizedCount.value, 0);
  assert.equal(store.trayOpen.value, false);

  store.openOrActivate(makeEntry('three'));
  store.minimize('three');
  store.setLastNonWorkbenchPath('/terminal');
  store.clearOnAuthChange();
  assert.equal(store.trayEntries.value.length, 0, 'auth logout must clear all kept-alive entries');
  assert.equal(store.minimizedCount.value, 0);
  assert.equal(store.trayOpen.value, false);
  assert.equal(store.getLastNonWorkbenchPath(), '/plugins');
});

test('WT-04: FloatingActionDock tray action registration, live badge count and visibility', async () => {
  const { store, floating } = await loadStoreModules();
  store.resetWorkbenchTray();
  floating.resetFloatingActions();
  const cleanup = store.registerTrayFloatingAction();
  assert.equal(typeof cleanup, 'function');

  // Visible only when tray has minimized workbenches.
  assert.equal(floating.listFloatingActions().some((item) => item.id === 'workbench-tray'), false);
  assert.equal(floating.getFloatingAction('workbench-tray').badgeCount, 0);

  store.openOrActivate(makeEntry('alpha'));
  store.minimize('alpha');
  let visible = floating.listFloatingActions().find((item) => item.id === 'workbench-tray');
  assert.ok(visible, 'tray action must be visible once a workbench is minimized');
  assert.equal(visible.badgeCount, 1);
  assert.equal(visible.icon, 'tray');
  assert.equal(visible.label, '工作区托盘');
  assert.match(visible.ariaLabel, /1/);

  store.openOrActivate(makeEntry('beta'));
  store.minimize('beta');
  visible = floating.getFloatingAction('workbench-tray');
  assert.equal(visible.badgeCount, 2, 'badgeCount must update reactively');

  store.restore('alpha');
  visible = floating.getFloatingAction('workbench-tray');
  assert.equal(visible.badgeCount, 1, 'restoring one entry decreases badgeCount');
  assert.equal(visible.onClick !== null, true);
  visible.onClick();
  assert.equal(store.trayOpen.value, true, 'tray action click opens the tray');

  store.closeAll();
  assert.equal(floating.listFloatingActions().some((item) => item.id === 'workbench-tray'), false);
  assert.equal(floating.getFloatingAction('workbench-tray').badgeCount, 0);
  cleanup();
  assert.equal(floating.getFloatingAction('workbench-tray'), null);
  floating.resetFloatingActions();
});

test('WT-05: floatingActions normalizes badgeCount and FloatingActionDock renders it in all entry types', async () => {
  const { floating } = await loadStoreModules();
  floating.resetFloatingActions();
  floating.registerFloatingAction({ id: 'badge-test', label: '托盘', badgeCount: 3 });
  assert.equal(floating.getFloatingAction('badge-test').badgeCount, 3);
  floating.updateFloatingAction('badge-test', { label: '托盘更新' });
  assert.equal(floating.getFloatingAction('badge-test').badgeCount, 3, 'update must preserve badgeCount');
  floating.registerFloatingAction({ id: 'badge-invalid', label: '非法', badgeCount: -5 });
  assert.equal(floating.getFloatingAction('badge-invalid').badgeCount, 0);
  floating.resetFloatingActions();

  const dockSource = await readFile(new URL('components/FloatingActionDock.js', appRoot), 'utf8');
  assert.match(dockSource, /singleAction\.badgeCount/);
  assert.match(dockSource, /class="floating-dock-badge"/);
  assert.ok((dockSource.match(/floating-dock-badge/g) || []).length >= 3, 'mobile single, desktop stack and Speed-Dial must render badgeCount');
});

test('WT-06: persistent iframe host is mounted outside RouterView/KeepAlive and keeps stable iframe keys', async () => {
  const layoutSource = await readFile(new URL('components/AppLayout.js', appRoot), 'utf8');
  const template = layoutSource.match(/template:\s*`([\s\S]*?)`/)[1];
  const routerStart = template.indexOf('<router-view');
  const routerEnd = template.indexOf('</router-view>');
  const hostIndex = template.indexOf('<WorkbenchTrayHost');
  assert.ok(routerStart >= 0 && routerEnd > routerStart, 'AppLayout must keep router-view');
  assert.ok(hostIndex > routerEnd, 'WorkbenchTrayHost must be mounted outside router-view');
  const keepAliveBlock = template.slice(template.indexOf('<KeepAlive'), template.indexOf('</KeepAlive>'));
  assert.ok(keepAliveBlock.length > 0 && !keepAliveBlock.includes('WorkbenchTrayHost'), 'host must not be inside KeepAlive');
  assert.match(layoutSource, /<keep-?alive\b/i, 'FE-KEEPALIVE-ROUTE must remain satisfied');

  const hostSource = await readFile(new URL('components/WorkbenchTrayHost.js', appRoot), 'utf8');
  const iframeTags = hostSource.match(/<iframe\b[\s\S]*?>/g) || [];
  assert.ok(iframeTags.length >= 1, 'host must render iframe elements');
  for (const tag of iframeTags) {
    assert.match(tag, /pointer-events-none/, 'every iframe must bind pointer-events-none drag guard');
    assert.match(tag, /entry\.pluginId \+ ':' \+ entry\.reloadKey/, 'iframe key must be stable and driven by reloadKey');
  }
  assert.match(hostSource, /data-workbench-frame-host="true"/);
  assert.match(hostSource, /data-assistant-fab="true"/);
  assert.match(hostSource, /postPluginEnvToFrame|usePluginIframeBridge/);
  assert.doesNotMatch(hostSource, /window\.addEventListener\s*\(\s*['"]message['"]/);
  assert.match(hostSource, /clearOnAuthChange\(/, 'auth state change must clear kept-alive entries');
  assert.match(hostSource, /watch\(\(\) => auth\.authenticated/);

  const css = await readFile(new URL('design-system/components.css', appRoot), 'utf8');
  const frameCss = css.slice(css.indexOf('.workbench-frame-host'), css.indexOf('.workspace-tray-overlay'));
  assert.match(frameCss, /\.workbench-frame-slot\s*\{[\s\S]*?visibility:\s*hidden;/);
  assert.match(frameCss, /\.workbench-frame-slot\.is-active\s*\{[\s\S]*?visibility:\s*visible;/);
  assert.doesNotMatch(frameCss, /display:\s*none/, 'minimized iframes must not use display:none');
});

test('WT-07: WorkbenchView, tray popover and assistant exclusion static contracts', async () => {
  const viewSource = await readFile(new URL('views/WorkbenchView.js', appRoot), 'utf8');
  const toolbarSource = await readFile(new URL('components/WorkbenchToolbar.js', appRoot), 'utf8');
  assert.doesNotMatch(viewSource, /<iframe\b/, 'WorkbenchView must not render iframes itself');
  assert.match(toolbarSource, /最小化到托盘/);
  assert.match(viewSource, /usePluginIframeBridge/);
  assert.doesNotMatch(viewSource, /window\.addEventListener\s*\(\s*['"]message['"]/);
  assert.match(viewSource, /handleMinimizeToTray/);
  assert.match(viewSource, /restoreEntry|restore as/);
  assert.match(viewSource, /refreshEntry|refresh as/);

  const popoverSource = await readFile(new URL('components/WorkbenchTrayPopover.js', appRoot), 'utf8');
  assert.match(popoverSource, /<Teleport\s+to="body">/i);
  assert.match(popoverSource, /role="dialog"/);
  assert.match(popoverSource, /aria-modal="true"/);
  assert.match(popoverSource, /aria-label="工作区托盘"/);
  assert.match(popoverSource, /@click\.self="handleBackdrop\(\)"/);
  assert.match(popoverSource, /data-assistant-fab="true"/);
  assert.match(popoverSource, /data-workspace-tray="true"/);
  assert.match(popoverSource, /EmptyState/);
  assert.match(popoverSource, /全部关闭/);
  assert.match(popoverSource, /确认关闭全部/);

  const screenshot = await readFile(new URL('assistant/AssistantScreenshot.js', appRoot), 'utf8');
  const registry = await readFile(new URL('assistant/registry-dom.js', appRoot), 'utf8');
  for (const source of [screenshot, registry]) {
    assert.match(source, /data-workbench-frame-host/);
    assert.match(source, /data-workspace-tray/);
  }
  const icons = await readFile(new URL('utils/icons.js', appRoot), 'utf8');
  assert.match(icons, /\btray:\s*\[/);
});

test('WT-09: 返回插件中心默认最小化到托盘，关闭按钮显式销毁', async () => {
  const viewSource = await readFile(new URL('views/WorkbenchView.js', appRoot), 'utf8');
  const backFn = viewSource.match(/function handleBack\(\)\s*\{([\s\S]*?)\n    \}/);
  assert.ok(backFn, 'WorkbenchView 应定义 handleBack');
  assert.match(backFn[1], /minimizeEntry\(id\)/, 'handleBack 必须最小化到托盘');
  assert.match(backFn[1], /minimizeAll\(\)/, 'handleBack 必须确保全部工作台最小化避免逐个返回');
  assert.doesNotMatch(backFn[1], /closeTrayEntry/, 'handleBack 不得直接销毁托盘条目');
  assert.match(backFn[1], /router\.replace\('\/plugins'\)/, 'handleBack 使用 replace 避免堆叠历史');

  const closeFn = viewSource.match(/function handleClose\(\)\s*\{([\s\S]*?)\n    \}/);
  assert.ok(closeFn, 'WorkbenchView 应定义 handleClose');
  assert.match(closeFn[1], /closeTrayEntry\(id\)/, 'handleClose 必须销毁托盘条目');
  assert.match(closeFn[1], /router\.replace\('\/plugins'\)/, 'handleClose 使用 replace 避免堆叠历史');

  const trayPopoverSrc = await readFile(new URL('components/WorkbenchTrayPopover.js', appRoot), 'utf8');
  assert.match(trayPopoverSrc, /router\.replace\(target\)/, '多工作台切换时须使用 replace 避免返回逐个退栈');

  const toolbarSource = await readFile(new URL('components/WorkbenchToolbar.js', appRoot), 'utf8');
  assert.match(viewSource, /<WorkbenchToolbar[\s\S]*?@back="handleBack\(\)"/);
  assert.match(viewSource, /<WorkbenchToolbar[\s\S]*?@close="handleClose\(\)"/);
  assert.match(toolbarSource, /data-testid="workbench-back-plugins"[\s\S]*?@click="\$emit\('back'\)"/);
  assert.match(toolbarSource, /data-testid="workbench-collapsed-back-plugins"[\s\S]*?@click="\$emit\('back'\)"/);
  assert.match(toolbarSource, /workbench-collapsed-close[\s\S]*?@click="runAndClose\('close'\)"/);
  assert.match(viewSource, /@click="handleClose\(\)">返回插件中心<\/button>/, '错误兜底页返回应彻底关闭');
});

test('WT-10: WorkbenchToolbar 拆分精简、Teleport 更多菜单、右上默认锚点与状态持久化契约', async () => {
  const toolbarSource = await readFile(new URL('components/WorkbenchToolbar.js', appRoot), 'utf8');
  const viewSource = await readFile(new URL('views/WorkbenchView.js', appRoot), 'utf8');
  const stateSource = await readFile(new URL('composables/useWorkbenchToolbarState.js', appRoot), 'utf8');

  // 收起态不再绑定多余的 pointermove/pointerup/pointercancel（由 useFloatingDrag 统一接管 window 事件）。
  assert.doesNotMatch(toolbarSource, /@pointermove|@pointerup|@pointercancel/);
  // 低频与危险操作收进 Teleport role="menu" 菜单，保证高于 iframe 且防误触。
  assert.match(toolbarSource, /<Teleport\s+to="body">[\s\S]*?role="menu"/);
  assert.match(toolbarSource, /workbench-more-sep/);
  assert.match(toolbarSource, /is-danger/);
  assert.match(toolbarSource, /workbench-toolbar-progress/);
  // 胶囊默认右上停靠避开中间标题栏，且持久化折叠态/紧凑态/坐标。
  assert.match(viewSource, /anchor:\s*\{\s*right:\s*16,\s*top:\s*8\s*\}/);
  assert.match(viewSource, /useWorkbenchToolbarState\(\)/);
  assert.match(stateSource, /readUiStorage|writeUiStorage/);
  assert.doesNotMatch(stateSource, /\blocalStorage\b|\bsessionStorage\b/);
  // 显式「最小化到托盘」入口已接入模板。
  assert.match(toolbarSource, /runAndClose\('minimize'\)/);
  assert.match(viewSource, /@minimize="handleMinimizeToTray\(\)"/);
});

test('WT-08: non-view module size budgets stay within 400 lines', async () => {
  for (const rel of [
    'store/workbenchTray.js',
    'components/WorkbenchTrayHost.js',
    'components/WorkbenchTrayPopover.js',
    'components/WorkbenchToolbar.js',
    'composables/useWorkbenchToolbarState.js',
    'composables/useFloatingDockState.js',
    'components/AppLayout.js',
    'components/FloatingActionDock.js',
    'utils/workbenchFrameRegistry.js',
  ]) {
    const source = await readFile(new URL(rel, appRoot), 'utf8');
    const lines = source.split(/\r?\n/).length;
    assert.ok(lines <= 400, `${rel} has ${lines} lines (>400)`);
    assert.equal(source.includes('\r'), false, `${rel} must be LF-only`);
  }
});
