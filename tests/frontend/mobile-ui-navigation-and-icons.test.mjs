import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  KEY_ROWS,
  ESC,
  resolveKeySequence,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/terminalKeys.js';
import {
  ICONS,
  ICON_STROKE_WIDTH,
  ICON_VIEWBOX,
  getIconPaths,
  hasIcon,
  listIconNames,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/icons.js';
import {
  NAV_GROUPS,
  PRIMARY_TABS,
  findGroup,
  findParentGroup,
  groupContainsPath,
  isTabActive,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/navGroups.js';

const key = (id) => KEY_ROWS.flat().find((item) => item.id === id);

// ==================== P4：词级精细移动 ====================
test('WORDMOTION-01: Ctrl+← / Ctrl+→ 使用 xterm 修改键编码 ESC[1;5D / ESC[1;5C', () => {
  assert.equal(resolveKeySequence(key('left'), { ctrl: true }), `${ESC}[1;5D`);
  assert.equal(resolveKeySequence(key('right'), { ctrl: true }), `${ESC}[1;5C`);
});

test('WORDMOTION-02: Alt+← / Alt+→ 使用 readline Meta 前缀 ESC b / ESC f', () => {
  assert.equal(resolveKeySequence(key('left'), { alt: true }), `${ESC}b`);
  assert.equal(resolveKeySequence(key('right'), { alt: true }), `${ESC}f`);
});

test('WORDMOTION-03: 无修饰时方向键行为不变（普通模式 CSI）', () => {
  assert.equal(resolveKeySequence(key('left')), `${ESC}[D`);
  assert.equal(resolveKeySequence(key('right')), `${ESC}[C`);
});

test('WORDMOTION-04: 无修饰时方向键行为不变（DECCKM 应用模式 SS3）', () => {
  assert.equal(resolveKeySequence(key('left'), { applicationCursorKeys: true }), `${ESC}OD`);
  assert.equal(resolveKeySequence(key('right'), { applicationCursorKeys: true }), `${ESC}OC`);
});

test('WORDMOTION-05: Ctrl 优先于 DECCKM，修改键编码与终端模式无关', () => {
  assert.equal(
    resolveKeySequence(key('left'), { ctrl: true, applicationCursorKeys: true }),
    `${ESC}[1;5D`,
  );
});

test('WORDMOTION-06: Ctrl+↑ / Ctrl+↓ 同样走修改键编码', () => {
  assert.equal(resolveKeySequence(key('up'), { ctrl: true }), `${ESC}[1;5A`);
  assert.equal(resolveKeySequence(key('down'), { ctrl: true }), `${ESC}[1;5B`);
});

test('WORDMOTION-07: Shift+方向键不改变序列（终端无 shift 语义）', () => {
  assert.equal(resolveKeySequence(key('up'), { shift: true }), `${ESC}[A`);
});

test('WORDMOTION-08: Home/End 不受 Ctrl 影响，保持原有固定序列', () => {
  assert.equal(resolveKeySequence(key('home'), { ctrl: true }), `${ESC}[H`);
  assert.equal(resolveKeySequence(key('end'), { ctrl: true }), `${ESC}[F`);
});

// ==================== P1：图标注册表 ====================
test('ICON-01: 所有图标使用统一 viewBox 与线宽', () => {
  assert.equal(ICON_VIEWBOX, '0 0 24 24');
  assert.equal(ICON_STROKE_WIDTH, 1.5);
});

test('ICON-02: 注册的图标都有非空路径数组', () => {
  for (const name of listIconNames()) {
    const paths = getIconPaths(name);
    assert.ok(Array.isArray(paths), `${name} 应为数组`);
    assert.ok(paths.length > 0, `${name} 至少需要一条路径`);
    for (const d of paths) {
      assert.equal(typeof d, 'string');
      assert.ok(d.length > 0, `${name} 存在空路径`);
    }
  }
});

test('ICON-03: 底部导航与页面骨架所需图标全部已注册', () => {
  for (const name of ['home', 'terminal', 'folder', 'ops', 'network', 'plus', 'upload', 'back', 'close', 'search', 'settings', 'more']) {
    assert.ok(hasIcon(name), `缺少图标 ${name}`);
  }
});

test('ICON-04: 未注册图标返回空数组且不抛错', () => {
  assert.deepEqual(getIconPaths('definitely-not-an-icon'), []);
  assert.equal(hasIcon('definitely-not-an-icon'), false);
});

test('ICON-05: 不允许用字母缩写充当图标（路径数据中不含纯文字拓扑）', () => {
  // 图标以路径数据表达，不是文本节点；这里确认注册表里没有把文本当路径的条目
  for (const [name, paths] of Object.entries(ICONS)) {
    for (const d of paths) {
      assert.ok(!/^[A-Za-z]{1,3}$/.test(d), `${name} 的路径 ${d} 疑似文本缩写`);
    }
  }
});

// ==================== P2：移动端导航结构 ====================
test('NAV-01: 底部导航收敛为 4 个一级目的地', () => {
  assert.equal(PRIMARY_TABS.length, 4);
});

test('NAV-02: 每个底部导航项都有 label、icon 与唯一 key', () => {
  const keys = new Set();
  for (const tab of PRIMARY_TABS) {
    assert.ok(tab.label, '缺少 label');
    assert.ok(tab.icon, `tab ${tab.key} 缺少 icon`);
    assert.ok(hasIcon(tab.icon), `tab ${tab.key} 的 icon ${tab.icon} 未注册`);
    assert.ok(!keys.has(tab.key), `重复的 tab key: ${tab.key}`);
    keys.add(tab.key);
  }
});

test('NAV-03: 4 个目的地覆盖概览、应用、终端与系统', () => {
  assert.deepEqual(PRIMARY_TABS.map((t) => t.key), ['overview', 'apps', 'terminal', 'system']);
  assert.equal(PRIMARY_TABS.find((t) => t.key === 'apps')?.path, '/plugins');
  assert.equal(PRIMARY_TABS.find((t) => t.key === 'system')?.path, '/system');
});

test('NAV-04: 桌面端分组保留 5 大入口并新增远程节点与系统设置子模块（20 项）', () => {
  assert.equal(NAV_GROUPS.length, 5);
  const totalChildren = NAV_GROUPS.reduce((n, g) => n + (g.children ? g.children.length : 0), 0);
  assert.equal(totalChildren, 20);
  assert.equal(groupContainsPath(findGroup('ops'), '/nodes'), true);
});

test('NAV-05: 路径归属判定正确', () => {
  assert.equal(groupContainsPath(findGroup('ops'), '/plugins'), true);
  assert.equal(groupContainsPath(findGroup('ops'), '/ops'), true);
  assert.equal(groupContainsPath(findGroup('ops'), '/logs'), false);
  assert.equal(groupContainsPath(findGroup('storage'), '/files'), true);
  assert.equal(groupContainsPath(findGroup('network'), '/easytier'), true);
});

test('NAV-06: findParentGroup 能定位一级分组', () => {
  assert.equal(findParentGroup('/plugins')?.key, 'ops');
  assert.equal(findParentGroup('/easytier')?.key, 'network');
  assert.equal(findParentGroup('/backup-sync')?.key, 'storage');
  assert.equal(findParentGroup('/logs')?.key, 'security');
  assert.equal(findParentGroup('/not-a-route'), null);
});

test('NAV-07: tab 激活判定覆盖主路径与其收纳的二级页面', () => {
  const terminal = PRIMARY_TABS.find((t) => t.key === 'terminal');
  const apps = PRIMARY_TABS.find((t) => t.key === 'apps');
  const system = PRIMARY_TABS.find((t) => t.key === 'system');
  assert.equal(isTabActive(terminal, '/terminal'), true);
  assert.equal(isTabActive(terminal, '/files'), true);
  assert.equal(isTabActive(apps, '/plugins'), true);
  assert.equal(isTabActive(apps, '/schedules'), true);
  assert.equal(isTabActive(apps, '/terminal'), false);
  assert.equal(isTabActive(system, '/ops'), true);
  assert.equal(isTabActive(system, '/easytier'), true);
});
