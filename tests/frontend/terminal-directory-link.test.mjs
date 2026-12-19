import assert from 'node:assert/strict';
import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { test } from 'node:test';
import {
  normalizeTerminalTarget,
  normalizeTerminalPath,
  isRuntimeSlotPath,
  sanitizeRestoredTerminalDirectory,
  planTerminalOpen,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/terminalLocation.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const appRoot = path.join(repoRoot, 'src/LinuxWebTool.WebHost/wwwroot/app');

test('TLINK-01: target 规范化去除 Docker PID 后缀，路径去尾斜杠保留根', () => {
  assert.equal(normalizeTerminalTarget('docker:abc123:4242'), 'docker:abc123');
  assert.equal(normalizeTerminalTarget('Docker:abc123:pi'), 'docker:abc123'.replace('pi', 'pi'));
  assert.equal(normalizeTerminalTarget('DOCKER:abc123:99'), 'docker:abc123');
  assert.equal(normalizeTerminalTarget('host'), 'host');
  assert.equal(normalizeTerminalTarget(''), 'container');
  assert.equal(normalizeTerminalPath('/var/log/'), '/var/log');
  assert.equal(normalizeTerminalPath('/'), '/');
  assert.equal(normalizeTerminalPath(''), '');
});

test('TLINK-02: planTerminalOpen 优先复用同 target 同目录已有标签与后台会话', () => {
  const tabs = [
    { id: 't1', sessionId: 's1', target: 'container', workingDirectory: '/app', currentWorkingDirectory: '/app/' },
    { id: 't2', sessionId: 's2', target: 'docker:abc', workingDirectory: '/root' },
  ];
  const sessions = [
    { sessionId: 's3', target: 'host', workingDirectory: '/etc', state: 'RunningDetached' },
  ];
  assert.equal(planTerminalOpen({ dir: '/app', target: 'container', tabs, backgroundSessions: sessions }).type, 'reuse-tab');
  assert.equal(planTerminalOpen({ dir: '/app', target: 'container', tabs, backgroundSessions: sessions }).tabId, 't1');
  assert.equal(planTerminalOpen({ dir: '/etc', target: 'host', tabs, backgroundSessions: sessions }).type, 'attach-session');
  assert.equal(planTerminalOpen({ dir: '/r', target: 'docker:abc', tabs, backgroundSessions: sessions }).type, 'change-directory');
  assert.equal(planTerminalOpen({ dir: '/app', target: 'container', tabs, backgroundSessions: sessions, forceNew: true }).type, 'new');
  assert.equal(planTerminalOpen({ dir: '/app', target: 'container', tabs: [], backgroundSessions: [{ sessionId: 'sx', target: 'container', workingDirectory: '/app', state: 'RunningDetached' }] }).type, 'attach-session');
  assert.equal(planTerminalOpen({ dir: '/app', target: 'container', tabs: [], backgroundSessions: [{ sessionId: 'sx', target: 'container', workingDirectory: '/app', state: 'Exited' }] }).type, 'new');
});

test('TLINK-03: saveTerminalTabs/readTerminalTabs 持久化 target 并规范化，兼容旧数据', async () => {
  const store = new Map();
  const context = vm.createContext({
    sessionStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    console,
  });
  const locationMod = new vm.SourceTextModule(await readFile(path.join(appRoot, 'utils/terminalLocation.js'), 'utf8'), { context });
  await locationMod.link(() => { throw new Error('terminalLocation has no dependencies'); });
  await locationMod.evaluate();
  const mod = new vm.SourceTextModule(await readFile(path.join(appRoot, 'api/client.js'), 'utf8'), { context });
  const mocks = {
    '../config.js': { LS_KEYS: { token: 't' }, getActiveNodeRoute: () => null },
    '../store/toast.js': { toast: { error() {} } },
    '../store/auth.js': { auth: {} },
    '../utils/terminalLocation.js': locationMod,
    './requestErrors.js': { describeApiError() {}, describeRemoteProxyFailure() {}, isNodeMissingResponse() { return false; }, localizeErrorPayload() {} },
    './requestUrl.js': { buildUrl: (u) => u, isProxiedRequest: () => false },
  };
  await mod.link((specifier) => {
    const values = mocks[specifier];
    if (!values) throw new Error(`Unexpected dependency: ${specifier}`);
    const target = values === locationMod ? locationMod : null;
    if (target) return target;
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    }, { context });
  });
  await mod.evaluate();
  mod.namespace.saveTerminalTabs([{ id: 't1', title: 'T1', sessionId: 's1', workingDirectory: '/app', target: 'docker:abc:411' }]);
  const saved = JSON.parse(store.get('linuxwebtool.terminalTabs'));
  assert.equal(saved[0].target, 'docker:abc', '持久化时必须去除 Docker PID 后缀');
  const restored = mod.namespace.readTerminalTabs();
  assert.equal(restored[0].target, 'docker:abc');
  assert.equal(restored[0].workingDirectory, '/app');
  store.set('linuxwebtool.terminalTabs', JSON.stringify([{ id: 'old', sessionId: 's0', title: 'old' }]));
  assert.equal(mod.namespace.readTerminalTabs()[0].target, 'container', '旧数据缺 target 时兼容回退 container');
});

test('TLINK-04: TerminalView watcher 增加路由与激活守卫，统一走 openInTerminal 且 ChangeDirectory 不注入 WS', () => {
  const source = fs.readFileSync(path.join(appRoot, 'views/TerminalView.js'), 'utf8');
  assert.match(source, /route\.path !== '\/terminal' \|\| !pageActive/, 'watcher 必须同时检查终端路由与激活态');
  assert.match(source, /sessionsPoller\.setRouteActive\(false\)/, 'deactivate 必须暂停轮询');
  assert.match(source, /watch\(\s*\(\) => \[route\.path/, 'watcher 必须监听 route.path');
  assert.match(source, /async function openInTerminal\(/, '必须提取统一 openInTerminal');
  assert.match(source, /onMounted\(async[\s\S]*?handleTerminalRouteIntent\(\)/, 'onMounted 须调用统一入口');
  assert.match(source, /onActivated\(\(\) => \{[\s\S]*?handleTerminalRouteIntent\(\)/, 'onActivated 须调用统一入口');
  assert.match(source, /watch\([\s\S]*?handleTerminalRouteIntent\(\)/, 'query 变化须调用统一入口');
  assert.match(source, /API\.terminal\.changeDirectory\(/, '同 target 空闲会话必须调用 ChangeDirectory');
  assert.match(source, /res\.status === 409/, '409 忙碌须降级新建标签');
  assert.match(source, /attachBackground[\s\S]*?target: normalizedTarget/, 'attachBackground 必须保留规范化 session.target');
  assert.doesNotMatch(source, /sendInput\([^)]*['"`]cd\s/, '不得通过 WebSocket 盲目发送 cd 命令');
  assert.doesNotMatch(source, /ws\.send\([^)]*cd\s/, '不得通过 WebSocket 盲目发送 cd 命令');
});

test('TLINK-05: FilesTerminalSwitcher 双向携带 cwd/target，切终端带递增 open nonce', () => {
  const source = fs.readFileSync(path.join(appRoot, 'components/FilesTerminalSwitcher.js'), 'utf8')
    + '\n' + fs.readFileSync(path.join(appRoot, 'utils/filesTerminalNav.js'), 'utf8');
  assert.match(source, /query\.cwd = normalizeTerminalPath\(path\)/);
  assert.match(source, /query\.target = normalizeTerminalTarget\(target\)/);
  assert.match(source, /query\.open = Date\.now\(\)[\s\S]*switchSeq/, '重复点击须有单调递增 open nonce');
  assert.match(source, /terminalLocation\.path/, '反向切文件须读取当前终端目录');
  assert.match(source, /terminalLocation\.target/, '反向切文件须携带当前终端 target');
  assert.match(source, /query\.path = normalizeTerminalPath\(dir\)/);
  assert.match(source, /query\.target = normalizeTerminalTarget\(target\)/);
});

test('TLINK-06: 文件管理与终端工具栏互跳按钮统一锚定右侧、常驻且透传 target', () => {
  const filesView = fs.readFileSync(path.join(appRoot, 'views/FilesView.js'), 'utf8');
  const terminalView = fs.readFileSync(path.join(appRoot, 'views/TerminalView.js'), 'utf8');

  // 桌面端：互跳按钮位于各自主操作组最右端（在打包/上传/仅断开之后，带竖线分隔）
  const filesDesktopBar = filesView.match(/<div class="flex flex-wrap items-center gap-1\.5 min-w-0">([\s\S]*?)<\/div>/);
  assert.ok(filesDesktopBar, 'FilesView 应存在桌面主操作按钮组');
  assert.ok(
    filesDesktopBar[1].indexOf('data-testid="files-switch-terminal"') > filesDesktopBar[1].indexOf('triggerUpload()'),
    'FilesView 终端按钮应位于上传按钮最右侧',
  );

  const termDesktopBar = terminalView.match(/<!-- 桌面端完整操作按钮组 -->\s*<div class="hidden sm:flex[^"]*">([\s\S]*?)<\/div>/);
  assert.ok(termDesktopBar, 'TerminalView 应存在桌面主操作按钮组');
  assert.ok(
    termDesktopBar[1].indexOf('data-testid="terminal-switch-files"') > termDesktopBar[1].indexOf('closeTab(activeTab.id)'),
    'TerminalView 文件按钮应位于仅断开按钮最右侧',
  );

  // 常驻渲染 + disabled（禁止 v-if 引起工具栏跳动）
  assert.match(termDesktopBar[1], /:disabled="!activeTab \|\| !activeTab\.currentWorkingDirectory"/);
  assert.doesNotMatch(termDesktopBar[1], /v-if="activeTab && activeTab\.currentWorkingDirectory"/);

  // 移动端：均放在「工具」按钮左侧，一键直达
  const filesMobileIdx = filesView.indexOf('data-testid="files-switch-terminal-mobile"');
  const filesMobileToolsIdx = filesView.indexOf('aria-controls="files-mobile-tools"');
  assert.ok(filesMobileIdx > 0 && filesMobileIdx < filesMobileToolsIdx, 'FilesView 移动端互跳按钮应在工具按钮左侧');

  const termMobileIdx = terminalView.indexOf('data-testid="terminal-switch-files-mobile"');
  const termMobileToolsIdx = terminalView.indexOf('data-testid="terminal-mobile-tools-toggle"');
  assert.ok(termMobileIdx > 0 && termMobileIdx < termMobileToolsIdx, 'TerminalView 移动端互跳按钮应在工具按钮左侧');

  // TerminalView openCurrentDirectory 必须透传 target
  assert.match(terminalView, /async function openCurrentDirectory\(\)[\s\S]*?const target = normalizeTerminalTarget\(/);
  assert.match(terminalView, /async function openCurrentDirectory\(\)[\s\S]*?params: \{ path, target \}/);
  assert.match(terminalView, /async function openCurrentDirectory\(\)[\s\S]*?query\s*[:=]\s*\{\s*path: result\.data\.path,\s*target\b/);
});

test('TLINK-07: 发布槽位路径识别、sessionStorage 恢复清洗与 404 重建 400 降级', async () => {
  const slotDir = '/app/data/runtime/releases/slot-cli-20261219080908-l3-abc/bin';
  assert.equal(isRuntimeSlotPath(slotDir), true);
  assert.equal(isRuntimeSlotPath('/app/data/runtime/releases/slot-1/'), true);
  assert.equal(isRuntimeSlotPath('/root'), false);
  assert.equal(sanitizeRestoredTerminalDirectory(slotDir, 'container'), '');
  assert.equal(sanitizeRestoredTerminalDirectory(slotDir, 'host'), slotDir);
  assert.equal(sanitizeRestoredTerminalDirectory('/root', 'container'), '/root');

  const store = new Map();
  const context = vm.createContext({
    sessionStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    console,
  });
  const locationMod = new vm.SourceTextModule(await readFile(path.join(appRoot, 'utils/terminalLocation.js'), 'utf8'), { context });
  await locationMod.link(() => { throw new Error('terminalLocation has no dependencies'); });
  await locationMod.evaluate();
  const mod = new vm.SourceTextModule(await readFile(path.join(appRoot, 'api/client.js'), 'utf8'), { context });
  const mocks = {
    '../config.js': { LS_KEYS: { token: 't' }, getActiveNodeRoute: () => null },
    '../store/toast.js': { toast: { error() {} } },
    '../store/auth.js': { auth: {} },
    '../utils/terminalLocation.js': locationMod,
    './requestErrors.js': { describeApiError() {}, describeRemoteProxyFailure() {}, isNodeMissingResponse() { return false; }, localizeErrorPayload() {} },
    './requestUrl.js': { buildUrl: (u) => u, isProxiedRequest: () => false },
  };
  await mod.link((specifier) => {
    const values = mocks[specifier];
    if (!values) throw new Error(`Unexpected dependency: ${specifier}`);
    if (values === locationMod) return locationMod;
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    }, { context });
  });
  await mod.evaluate();

  store.set('linuxwebtool.terminalTabs', JSON.stringify([
    { id: 't-slot', sessionId: 's1', title: 'slot', target: 'container', workingDirectory: slotDir },
    { id: 't-ok', sessionId: 's2', title: 'ok', target: 'container', workingDirectory: '/app' },
  ]));
  const restored = mod.namespace.readTerminalTabs();
  assert.equal(restored[0].workingDirectory, undefined, '恢复时必须清洗 container 的旧槽位路径');
  assert.equal(restored[1].workingDirectory, '/app');

  const terminalView = fs.readFileSync(path.join(appRoot, 'views/TerminalView.js'), 'utf8');
  assert.match(terminalView, /sanitizeRestoredTerminalDirectory\(tab\.workingDirectory,\s*tab\.target\)/);
  assert.match(terminalView, /res\.status === 400 && fallbackDir/);
});
