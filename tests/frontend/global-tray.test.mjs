import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';
import { computed, effectScope, reactive } from '../../src/LinuxWebTool.WebHost/wwwroot/app/vendor/vue.esm-browser.prod.js';

function syntheticModule(name, values, context) {
  return new vm.SyntheticModule(Object.keys(values), function () {
    for (const [k, v] of Object.entries(values)) this.setExport(k, v);
  }, { identifier: name, context });
}

async function loadGlobalTray() {
  const source = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/store/globalTray.js', import.meta.url), 'utf8');
  const context = vm.createContext({});
  const mod = new vm.SourceTextModule(source, { context });
  const scopeCleanups = [];
  const vue = syntheticModule('vue', {
    computed,
    reactive,
    getCurrentScope: () => ({ active: true }),
    onScopeDispose: (fn) => scopeCleanups.push(fn),
  }, context);
  await mod.link((specifier) => {
    if (specifier === 'vue') return vue;
    throw new Error(`unexpected import ${specifier}`);
  });
  await mod.evaluate();
  return { tray: mod.namespace, scopeCleanups };
}

test('GTRAY-01: 注册/覆盖/幂等注销与自定义分区排序', async () => {
  const { tray } = await loadGlobalTray();
  tray.resetGlobalTray();
  const offOld = tray.registerGlobalTrayItem({ id: 'assistant', label: 'AI 助手', icon: 'bot', section: 'tools', priority: 100, order: 10 });
  tray.registerGlobalTrayItem({ id: 'terminal', label: 'Web 终端', icon: 'terminal', section: 'tools', priority: 100, order: 20 });
  tray.registerGlobalTrayItem({ id: 'custom-ext', label: '任务监控', icon: 'activity', section: 'ops', priority: 10, order: 1 });
  tray.registerGlobalTraySection('ops', '运维扩展', 15);

  const groups = tray.listGlobalTrayGroups();
  assert.deepEqual([...groups.map((g) => g.key)], ['tools', 'ops']);
  assert.deepEqual([...groups[0].items.map((i) => i.id)], ['assistant', 'terminal']);
  assert.equal(groups[1].label, '运维扩展');

  // 幂等覆盖注册：旧 unregister 不会误删新项
  const offNew = tray.registerGlobalTrayItem({ id: 'assistant', label: 'AI 助手 Pro', section: 'tools', priority: 100, order: 10 });
  assert.equal(offOld(), false);
  assert.equal(tray.getGlobalTrayItem('assistant').label, 'AI 助手 Pro');
  assert.equal(offNew(), true);
  assert.equal(tray.getGlobalTrayItem('assistant'), null);
  assert.throws(() => tray.registerGlobalTrayItem({ id: 'invalid id!' }), /id/);
});

test('GTRAY-02: 角标数量与状态点严重度聚合（danger > busy > warning）', async () => {
  const { tray } = await loadGlobalTray();
  tray.resetGlobalTray();
  let busyDot = 'bg-warning';
  tray.registerGlobalTrayItem({ id: 'a', label: 'A', badgeCount: 2, badgeDotClass: () => busyDot });
  tray.registerGlobalTrayItem({ id: 'b', label: 'B', badgeCount: () => 3, badgeDotClass: 'bg-action animate-pulse' });

  let status = tray.getAggregatedTrayStatus(null, 1);
  assert.equal(status.badgeCount, 6);
  assert.equal(status.badgeDotClass, 'bg-action animate-pulse');

  busyDot = 'bg-danger';
  status = tray.getAggregatedTrayStatus(null, 0);
  assert.equal(status.badgeCount, 5);
  assert.equal(status.badgeDotClass, 'bg-danger');
});

test('GTRAY-03: Phase 2 原地浮窗状态机与 useGlobalTrayRegistration 自动清理', async () => {
  const { tray, scopeCleanups } = await loadGlobalTray();
  tray.resetGlobalTray();
  tray.openGlobalTray();
  assert.equal(tray.globalTrayOpen.value, true);

  // 打开浮窗时自动收起托盘
  tray.openGlobalOverlay('terminal');
  assert.equal(tray.globalOverlay.value, 'terminal');
  assert.equal(tray.globalTrayOpen.value, false);
  tray.setGlobalOverlayExpanded(true);
  assert.equal(tray.globalOverlayExpanded.value, true);

  // toggle 同一类型关闭并还原展开态
  tray.toggleGlobalOverlay('terminal');
  assert.equal(tray.globalOverlay.value, '');
  assert.equal(tray.globalOverlayExpanded.value, false);

  // 非法类型忽略
  assert.equal(tray.openGlobalOverlay('unknown'), false);

  const scope = effectScope();
  scope.run(() => {
    tray.useGlobalTrayRegistration({ id: 'scoped-tool', label: '临时工具' });
  });
  assert.ok(tray.getGlobalTrayItem('scoped-tool'));
  scopeCleanups.forEach((fn) => fn());
  scope.stop();
  assert.equal(tray.getGlobalTrayItem('scoped-tool'), null);
});

test('GTRAY-04: 单球聚合契约（AppLayout 传入 tray-hosted，无重复浮球）', async () => {
  const root = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/', import.meta.url);
  const layout = await readFile(new URL('components/AppLayout.js', root), 'utf8');
  const host = await readFile(new URL('components/GlobalTrayHost.js', root), 'utf8');
  const popover = await readFile(new URL('components/GlobalTrayPopover.js', root), 'utf8');
  const overlay = await readFile(new URL('components/GlobalQuickOverlay.js', root), 'utf8');

  assert.match(layout, /<FilesTerminalSwitcher :tray-hosted="true" \/>/);
  assert.match(layout, /<WorkbenchTrayHost v-if="showChrome" :tray-hosted="true" \/>/);
  assert.match(layout, /<AssistantPanel v-if="showChrome" :tray-hosted="true" \/>/);
  assert.match(layout, /<GlobalTrayHost v-if="showChrome"/);
  assert.match(layout, /route\.query\?\.embed === '1'/);

  assert.match(host, /id: GLOBAL_TRAY_ACTION_ID/);
  assert.match(host, /id: 'assistant'/);
  assert.match(host, /id: 'terminal'/);
  assert.match(host, /id: 'files'/);
  assert.match(popover, /data-global-tray="true"/);
  assert.match(popover, /data-assistant-fab="true"/);
  assert.match(popover, /role="dialog"/);
  assert.match(overlay, /data-global-overlay="true"/);
  assert.match(overlay, /data-assistant-fab="true"/);
  assert.match(overlay, /role="dialog"/);
});

test('GTRAY-05: 固定工具采用紧凑主面板 + 桌面端左侧弹出子菜单 + 首帧预加载占位', async () => {
  const host = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/GlobalTrayHost.js', import.meta.url), 'utf8');
  const popover = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/GlobalTrayPopover.js', import.meta.url), 'utf8');
  const flyout = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/GlobalTrayPinnedFlyout.js', import.meta.url), 'utf8');
  const css = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/design-system/components.css', import.meta.url), 'utf8');
  assert.match(host, /loadQuickTools\(\)/);
  assert.match(popover, /pinnedTools\.length > 0 \|\| !quickPluginsLoaded/);
  assert.match(popover, /global-tray-body/);
  assert.match(popover, /GlobalTrayPinnedFlyout/);
  assert.match(popover, /data-tray-pinned-toggle="true"/);
  assert.match(popover, /aria-haspopup="menu"/);
  assert.match(popover, /:aria-expanded="pinnedOpen\.toString\(\)"/);
  assert.match(popover, /chevron-left/);
  assert.match(popover, /data-tray-pinned-list="true"/);
  assert.match(flyout, /export const quickPlugins = ref\(\[\]\)/);
  assert.match(flyout, /export const quickPluginsLoaded = ref\(false\)/);
  assert.match(flyout, /export async function loadQuickTools/);
  assert.match(flyout, /data-tray-pinned-flyout="true"/);
  assert.match(flyout, /grid-cols-2/);
  assert.doesNotMatch(css, /\.global-tray-panel\s*\{[^}]*height:\s*min\(28rem/);
  assert.match(css, /\.global-tray-pinned-flyout\s*\{/);
  assert.match(css, /\.global-tray-body\s*\{[^}]*scrollbar-gutter:\s*stable/);
  assert.match(css, /\.global-tray-pinned-toggle:focus-visible/);
});

test('归档过滤先于固定优先和收藏限额，恢复后保留固定状态', async () => {
  const { selectQuickTools } = await import('../../src/LinuxWebTool.WebHost/wwwroot/app/utils/pluginVisualAdapter.js');
  const plugins = Array.from({ length: 9 }, (_, i) => ({ id: String(i) }));
  const prefsMap = Object.fromEntries(plugins.map(({ id }) => [id, { pinToDock: id === '0', isFavorite: true }]));
  const archived = reactive(new Set(['0', '1']));
  const ids = computed(() => selectQuickTools(plugins, { prefsMap, groups: [] }, id => archived.has(id)).map(item => item.plugin.id));
  assert.deepEqual(ids.value, ['2', '3', '4', '5', '6', '7']);
  plugins.forEach(p => archived.add(p.id));
  assert.deepEqual(ids.value, []);
  archived.delete('0');
  assert.deepEqual(ids.value, ['0']);
});
