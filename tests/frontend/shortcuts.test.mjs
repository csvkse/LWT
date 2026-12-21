import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';
import { reactive } from '../../src/LinuxWebTool.WebHost/wwwroot/app/vendor/vue.esm-browser.prod.js';

function syntheticModule(name, values, context) {
  return new vm.SyntheticModule(Object.keys(values), function () {
    for (const [k, v] of Object.entries(values)) this.setExport(k, v);
  }, { identifier: name, context });
}

async function loadShortcuts({ token = 'tok-1', initialUiPrefs = {}, putImpl = null } = {}) {
  const storage = new Map();
  const requests = [];
  const syncEvents = [];
  const syncHandlers = new Map();
  const auth = { authenticated: Boolean(token) };
  const source = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/store/shortcuts.js', import.meta.url), 'utf8');
  const keysSource = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/utils/shortcutKeys.js', import.meta.url), 'utf8');
  const context = vm.createContext({ window: {}, navigator: { platform: 'Win32' }, Date });
  const keysMod = new vm.SourceTextModule(keysSource, { context });
  await keysMod.link(() => { throw new Error('unexpected import in shortcutKeys.js'); });
  const mod = new vm.SourceTextModule(source, { context });

  await mod.link((specifier) => {
    if (specifier === 'vue') return syntheticModule('vue', { reactive }, context);
    if (specifier.endsWith('utils/shortcutKeys.js')) return keysMod;
    if (specifier.endsWith('api/client.js')) {
      return syntheticModule('client', {
        http: async (url, opts = {}) => {
          requests.push({ url, opts });
          if (opts.method === 'PUT' && url === '/Plugins/Preferences/Ui') {
            if (putImpl) return putImpl(opts.body);
            initialUiPrefs[opts.body.key] = opts.body.value;
            return { ok: true, data: { message: 'ok' } };
          }
          if (url === '/Plugins/Preferences') {
            return { ok: true, data: { uiPrefs: { ...initialUiPrefs } } };
          }
          return { ok: false, message: 'unexpected' };
        },
        readUiStorage: (key, fallback = null) => (storage.has(key) ? JSON.parse(storage.get(key)) : fallback),
        writeUiStorage: (key, val) => { storage.set(key, JSON.stringify(val)); return true; },
      }, context);
    }
    if (specifier.endsWith('config.js')) {
      return syntheticModule('config', {
        API: { plugins: { preferences: '/Plugins/Preferences', uiPreference: '/Plugins/Preferences/Ui' } },
      }, context);
    }
    if (specifier.endsWith('auth.js')) return syntheticModule('auth', { auth }, context);
    if (specifier.endsWith('syncBridge.js')) {
      return syntheticModule('syncBridge', {
        publishSyncEvent: (type, payload) => {
          syncEvents.push([type, payload]);
          const handlers = syncHandlers.get(type) || [];
          for (const h of handlers) h(payload);
        },
        subscribeSyncEvent: (type, handler) => {
          if (!syncHandlers.has(type)) syncHandlers.set(type, []);
          syncHandlers.get(type).push(handler);
          return () => {};
        },
      }, context);
    }
    throw new Error(`unexpected import ${specifier}`);
  });
  await mod.evaluate();
  return { ns: mod.namespace, storage, requests, syncEvents, initialUiPrefs, auth };
}

test('SHORTCUTS-01: 默认含全部 5 项且按 KeyboardEvent.code 匹配（兼容 macOS Option 特殊字符）', async () => {
  const { ns } = await loadShortcuts();
  assert.deepEqual(
    JSON.parse(JSON.stringify(ns.SHORTCUT_DEFAULTS.map((x) => x.id))),
    ['files', 'terminal', 'assistant', 'tray', 'palette'],
  );
  assert.equal(ns.getShortcut('files'), 'Alt+KeyF');
  assert.equal(ns.getShortcut('terminal'), 'Alt+KeyT');
  assert.equal(ns.getShortcut('palette'), 'Mod+KeyK');
  assert.equal(ns.formatShortcut('Alt+KeyF', { isMac: false }), 'Alt+F');
  assert.equal(ns.formatShortcut('Alt+KeyF', { isMac: true }), '⌥+F');
  assert.equal(ns.formatShortcut('Mod+KeyK', { isMac: true }), '⌘+K');

  // macOS Option+F 输出 key='ƒ'，但 code='KeyF' 仍精准命中
  assert.equal(ns.matchesShortcutEvent({ code: 'KeyF', key: 'ƒ', altKey: true, ctrlKey: false, metaKey: false, shiftKey: false }, 'Alt+KeyF'), true);
  assert.equal(ns.matchesShortcutEvent({ code: 'KeyT', key: '†', altKey: true, ctrlKey: false, metaKey: false, shiftKey: false }, 'Alt+KeyT'), true);
  assert.equal(ns.matchesShortcutEvent({ code: 'KeyK', key: 'k', altKey: false, ctrlKey: true, metaKey: false, shiftKey: false }, 'Mod+KeyK'), true);
  assert.equal(ns.matchesShortcutEvent({ code: 'KeyK', key: 'k', altKey: false, ctrlKey: false, metaKey: true, shiftKey: false }, 'Mod+KeyK'), true);
});

test('SHORTCUTS-02: 录制校验拦截浏览器保留键与裸字母键，并支持取消/清空', async () => {
  const { ns } = await loadShortcuts();
  assert.equal(ns.recordShortcutFromEvent({ code: 'ShiftLeft', key: 'Shift', shiftKey: true }).pending, true);
  assert.equal(ns.recordShortcutFromEvent({ code: 'Escape', key: 'Escape' }).cancel, true);
  assert.equal(ns.recordShortcutFromEvent({ code: 'Backspace', key: 'Backspace' }).clear, true);
  assert.ok(ns.recordShortcutFromEvent({ code: 'KeyF', key: 'f' }).error);
  assert.ok(ns.recordShortcutFromEvent({ code: 'KeyT', key: 't', ctrlKey: true }, { isMac: false }).error);
  assert.ok(ns.recordShortcutFromEvent({ code: 'F12', key: 'F12' }).error);
  assert.equal(ns.recordShortcutFromEvent({ code: 'KeyF', key: 'F', altKey: true, shiftKey: true }, { isMac: false }).binding, 'Alt+Shift+KeyF');
  assert.equal(ns.recordShortcutFromEvent({ code: 'F9', key: 'F9' }).binding, 'F9');
});

test('SHORTCUTS-03: 冲突检测、暂停录制态、输入框/终端避让与 SQLite 持久化同步', async () => {
  const { ns, requests, syncEvents, initialUiPrefs } = await loadShortcuts();

  // 与终端默认 Alt+KeyT 冲突时拒绝修改
  const conflictRes = await ns.updateShortcut('files', 'Alt+KeyT');
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.conflict.id, 'terminal');
  assert.equal(ns.getShortcut('files'), 'Alt+KeyF');

  // 修改文件快捷键为 Alt+Shift+KeyF，打开方式切为 overlay，写入 ui.shortcuts
  const okRes = await ns.updateShortcut('files', 'Alt+Shift+KeyF');
  assert.equal(okRes.ok, true);
  const modeRes = await ns.setShortcutMode('files', 'overlay');
  assert.equal(modeRes.ok, true);
  assert.equal(ns.getShortcutMode('files'), 'overlay');
  assert.ok(initialUiPrefs['ui.shortcuts']);
  const saved = JSON.parse(initialUiPrefs['ui.shortcuts']);
  assert.equal(saved.bindings.files, 'Alt+Shift+KeyF');
  assert.equal(saved.modes.files, 'overlay');
  assert.ok(requests.some((r) => r.opts.method === 'PUT' && r.url === '/Plugins/Preferences/Ui' && r.opts.body.key === 'ui.shortcuts'));
  assert.ok(syncEvents.some(([type]) => type === 'ui.shortcuts'));

  // 暂停录制态阻断触发
  ns.setShortcutsPaused(true);
  assert.equal(ns.shouldTriggerShortcut({ code: 'KeyF', altKey: true, shiftKey: true, target: {} }, 'files'), false);
  ns.setShortcutsPaused(false);
  assert.equal(ns.shouldTriggerShortcut({ code: 'KeyF', altKey: true, shiftKey: true, target: {} }, 'files'), true);

  // 输入框内自动屏蔽
  assert.equal(ns.shouldTriggerShortcut({ code: 'KeyF', altKey: true, shiftKey: true, target: { tagName: 'INPUT' } }, 'files'), false);

  // 开启终端避让后，聚焦 .xterm 时忽略 Alt+*
  await ns.setIgnoreAltInTerminal(true);
  const termTarget = { tagName: 'TEXTAREA', isContentEditable: false, closest: (sel) => (sel.includes('.xterm') ? {} : null) };
  // 非 INPUT/TEXTAREA 的终端容器节点（模拟 xterm canvas/div）
  const termDiv = { tagName: 'DIV', isContentEditable: false, closest: (sel) => (sel.includes('.xterm') ? {} : null) };
  assert.equal(ns.shouldTriggerShortcut({ code: 'KeyF', altKey: true, shiftKey: true, target: termDiv }, 'files'), false);
  assert.equal(ns.shouldTriggerShortcut({ code: 'KeyF', altKey: true, shiftKey: true, target: termTarget }, 'files'), false);

  // 全新实例从 SQLite uiPrefs 加载，验证跨设备同步
  const second = await loadShortcuts({ initialUiPrefs });
  await second.ns.loadShortcuts({ force: true });
  assert.equal(second.ns.getShortcut('files'), 'Alt+Shift+KeyF');
  assert.equal(second.ns.getShortcutMode('files'), 'overlay');
  assert.equal(second.ns.shortcutsState.ignoreAltInTerminal, true);

  // 禁用与恢复全部默认
  await second.ns.updateShortcut('files', '');
  assert.equal(second.ns.getShortcut('files'), '');
  await second.ns.resetAllShortcuts();
  assert.equal(second.ns.getShortcut('files'), 'Alt+KeyF');
  assert.equal(second.ns.getShortcutMode('files'), 'page');
  assert.equal(second.ns.shortcutsState.ignoreAltInTerminal, false);
});

test('SHORTCUTS-04: 消费者单一真相源与设置页签契约', async () => {
  const root = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/', import.meta.url);
  const [settingsView, settingsTab, trayHost, trayPopover, layout, palette, pluginPrefs, controller] = await Promise.all([
    'views/SettingsView.js',
    'components/settings/SettingsShortcutsTab.js',
    'components/GlobalTrayHost.js',
    'components/GlobalTrayPopover.js',
    'components/AppLayout.js',
    'components/CommandPalette.js',
    'store/pluginPrefs.js',
  ].map((p) => readFile(new URL(p, root), 'utf8')).concat([
    readFile(new URL('../../src/LinuxWebTool.WebHost/Features/Plugins/Routes/PluginsController.Preferences.cs', import.meta.url), 'utf8'),
  ]));

  // 设置页移除快捷按钮、新增 shortcuts 页签
  assert.doesNotMatch(settingsView, /data-settings-quick=/);
  assert.match(settingsView, /id: 'shortcuts', label: '快捷键'/);
  assert.match(settingsTab, /data-shortcuts-list="true"/);
  assert.match(settingsTab, /data-shortcut-ignore-alt-terminal="true"/);
  // 消费者统一走 shortcuts store，不再硬编码 Alt+A/T/F / Ctrl+K
  assert.match(trayHost, /shouldTriggerShortcut\(event, 'files'\)/);
  assert.match(trayHost, /getShortcutMode\('terminal'\)/);
  assert.doesNotMatch(trayPopover, /Alt\+A\/T\/F 直达/);
  assert.match(layout, /shouldTriggerShortcut\(e, 'palette'\)/);
  assert.doesNotMatch(palette, /Ctrl\+K \/ Cmd\+K/);
  assert.match(pluginPrefs, /applyShortcutsFromUiPrefs\(ui\)/);
  // 后端允许 ui. 前缀并限制长度
  assert.match(controller, /key\.StartsWith\("ui\.", StringComparison\.OrdinalIgnoreCase\)/);
});
