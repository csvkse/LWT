import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  KEY_ROWS,
  ESC,
  resolveKeySequence,
  applyModifiers,
  ctrlSequence,
  isModifierItem,
  shouldConsumeModifiers,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/terminalKeys.js';
import { computeKeyboardInset } from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/visualViewport.js';

const key = (id) => KEY_ROWS.flat().find((item) => item.id === id);

test('KEYBAR-01: 方向键在普通模式下发送 CSI 序列', () => {
  assert.equal(resolveKeySequence(key('up'), { applicationCursorKeys: false }), `${ESC}[A`);
  assert.equal(resolveKeySequence(key('down'), { applicationCursorKeys: false }), `${ESC}[B`);
  assert.equal(resolveKeySequence(key('right'), { applicationCursorKeys: false }), `${ESC}[C`);
  assert.equal(resolveKeySequence(key('left'), { applicationCursorKeys: false }), `${ESC}[D`);
});

test('KEYBAR-02: 应用光标键模式 (DECCKM) 下方向键改为 SS3 序列', () => {
  assert.equal(resolveKeySequence(key('up'), { applicationCursorKeys: true }), `${ESC}OA`);
  assert.equal(resolveKeySequence(key('down'), { applicationCursorKeys: true }), `${ESC}OB`);
  assert.equal(resolveKeySequence(key('right'), { applicationCursorKeys: true }), `${ESC}OC`);
  assert.equal(resolveKeySequence(key('left'), { applicationCursorKeys: true }), `${ESC}OD`);
});

test('KEYBAR-03: Home/End 同样跟随 DECCKM', () => {
  assert.equal(resolveKeySequence(key('home'), { applicationCursorKeys: false }), `${ESC}[H`);
  assert.equal(resolveKeySequence(key('end'), { applicationCursorKeys: false }), `${ESC}[F`);
  assert.equal(resolveKeySequence(key('home'), { applicationCursorKeys: true }), `${ESC}OH`);
  assert.equal(resolveKeySequence(key('end'), { applicationCursorKeys: true }), `${ESC}OF`);
});

test('KEYBAR-04: PgUp/PgDn/Del 使用固定序列，不随 DECCKM 变化', () => {
  assert.equal(resolveKeySequence(key('pgup'), { applicationCursorKeys: true }), `${ESC}[5~`);
  assert.equal(resolveKeySequence(key('pgdn'), { applicationCursorKeys: true }), `${ESC}[6~`);
  assert.equal(resolveKeySequence(key('del'), { applicationCursorKeys: true }), `${ESC}[3~`);
});

test('KEYBAR-05: Esc/Tab/Enter 输出基础控制字符', () => {
  assert.equal(resolveKeySequence(key('esc')), ESC);
  assert.equal(resolveKeySequence(key('tab')), '\t');
  assert.equal(resolveKeySequence(key('enter')), '\r');
});

test('KEYBAR-06: Shift+Tab 发送反向制表符', () => {
  assert.equal(resolveKeySequence(key('tab'), { shift: true }), `${ESC}[Z`);
});

test('KEYBAR-07: Ctrl 映射到字母生成 C0 控制字符', () => {
  assert.equal(ctrlSequence('b'), '\x02');
  assert.equal(ctrlSequence('B'), '\x02');
  assert.equal(ctrlSequence('c'), '\x03');
  assert.equal(ctrlSequence('w'), '\x17');
  assert.equal(ctrlSequence(' '), '\x00');
  assert.equal(ctrlSequence('1'), null, '数字没有标准 Ctrl 映射');
});

test('KEYBAR-08: Ctrl 组合修饰键栏的文本键', () => {
  assert.equal(resolveKeySequence(key('slash'), { ctrl: true }), '\x1f');
});

test('KEYBAR-09: Alt 以 ESC 前缀修饰', () => {
  assert.equal(resolveKeySequence(key('esc'), { alt: true }), ESC + ESC);
  assert.equal(resolveKeySequence(key('slash'), { alt: true }), ESC + '/');
});

test('KEYBAR-10: 修饰键本身不产生输入', () => {
  assert.equal(resolveKeySequence(key('ctrl')), null);
  assert.equal(resolveKeySequence(key('alt')), null);
  assert.equal(resolveKeySequence(key('shift')), null);
  assert.equal(isModifierItem(key('ctrl')), true);
  assert.equal(isModifierItem(key('esc')), false);
});

test('KEYBAR-11: 未知键项返回 null', () => {
  assert.equal(resolveKeySequence(null), null);
  assert.equal(resolveKeySequence({ kind: 'unknown' }), null);
});

test('KEYBAR-12: applyModifiers 只处理单字符，多字符原样透传', () => {
  assert.equal(applyModifiers('b', { ctrl: true }), '\x02');
  assert.equal(applyModifiers('x', { alt: true }), `${ESC}x`);
  assert.equal(applyModifiers('a', { shift: true }), 'A');
  assert.equal(applyModifiers('你好', { ctrl: true }), '你好');
  assert.equal(applyModifiers('abc', { alt: true }), 'abc');
  assert.equal(applyModifiers('b', {}), 'b');
});

test('KEYBAR-13: 键位表为两行且包含全部必需键', () => {
  assert.equal(KEY_ROWS.length, 2);
  const ids = new Set(KEY_ROWS.flat().map((item) => item.id));
  for (const id of ['esc', 'tab', 'ctrl', 'alt', 'shift', 'left', 'up', 'down', 'right', 'enter',
    'home', 'end', 'pgup', 'pgdn', 'del']) {
    assert.ok(ids.has(id), `缺少键 ${id}`);
  }
});

test('KEYBAR-14: 软键盘遮挡高度计算忽略捏合缩放并设置阈值', () => {
  assert.equal(computeKeyboardInset({ height: 600, offsetTop: 0, scale: 1 }, 800), 200);
  assert.equal(computeKeyboardInset({ height: 600, offsetTop: 0, scale: 2 }, 800), 0);
  assert.equal(computeKeyboardInset({ height: 790, offsetTop: 0, scale: 1 }, 800), 0, '小于阈值视为浏览器工具栏');
  assert.equal(computeKeyboardInset(null, 800), 0);
});

test('KEYBAR-16: Shift 与扩展行标签改为清晰文字并保留 title', () => {
  const shift = key('shift');
  assert.equal(shift.label, 'Shift');
  assert.equal(shift.title, 'Shift');
  assert.equal(key('home').label, 'Home');
  assert.equal(key('home').title, 'Home');
  assert.equal(key('end').label, 'End');
  assert.equal(key('end').title, 'End');
  assert.equal(key('pgup').label, 'PgUp');
  assert.equal(key('pgup').title, 'Page Up');
  assert.equal(key('pgdn').label, 'PgDn');
  assert.equal(key('pgdn').title, 'Page Down');
});

test('KEYBAR-17: 扩展行包含空格键且不占用主行', () => {
  const space = key('space');
  assert.deepEqual(space, {
    id: 'space',
    label: '空格',
    title: 'Space',
    kind: 'key',
    sequence: ' ',
  });
  assert.equal(KEY_ROWS[0].some((item) => item.id === 'space'), false);
  assert.equal(KEY_ROWS[1].some((item) => item.id === 'space'), true);
  assert.equal(resolveKeySequence(space), ' ');
  assert.equal(ctrlSequence(' '), '\x00');
});

test('KEYBAR-18: shouldConsumeModifiers 在单字符含空格时消费任意激活修饰键', () => {
  assert.equal(shouldConsumeModifiers({ shift: true }, ' ', ' '), true, 'Shift+Space 即使映射相同也需复位');
  assert.equal(shouldConsumeModifiers({ ctrl: true }, ' ', '\x00'), true, 'Ctrl+Space 需复位');
  assert.equal(shouldConsumeModifiers({ alt: true }, 'a', `${ESC}a`), true);
  assert.equal(shouldConsumeModifiers({ shift: true }, 'a', 'A'), true);
  assert.equal(shouldConsumeModifiers({}, ' ', ' '), false, '无修饰键不消费');
  assert.equal(shouldConsumeModifiers({ shift: true }, 'ab', 'ab'), false, '多字符不消费');
  assert.equal(shouldConsumeModifiers({ shift: true }, '你好', '你好'), false);
  assert.equal(shouldConsumeModifiers(null, 'a', 'a'), false);
  assert.equal(shouldConsumeModifiers({ shift: false, ctrl: false, alt: false }, 'a', 'a'), false);
});

test('KEYBAR-15: TerminalKeyBar 默认单行显示常用键 + 更多/收起详情开关，扩展键与粘贴收纳在详情区', () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const keybarSource = fs.readFileSync(
    path.resolve(__dirname, '../../src/LinuxWebTool.WebHost/wwwroot/app/components/TerminalKeyBar.js'),
    'utf8',
  );
  assert.match(keybarSource, /const expanded = ref\(false\)/);
  assert.match(keybarSource, /data-testid="keybar-primary-row"/);
  assert.match(keybarSource, /data-testid="keybar-toggle-detail"/);
  assert.match(keybarSource, /v-if="expanded"/);
  assert.match(keybarSource, /data-testid="keybar-detail-row"/);
  assert.match(keybarSource, /@click="toggleExpanded\(\)"/);
});
