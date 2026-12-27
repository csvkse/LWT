import assert from 'node:assert/strict';
import test from 'node:test';
import {
  WORKBENCH_COLOR_PRESETS, DEFAULT_COLOR_PRESET, parseCssColor, contrastRatio,
  extractDominantColor, extractSurfaceColor, extractWorkbenchColors,
  buildWorkbenchPalette, paletteToCssVars, watchWorkbenchColor,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/workbenchColor.js';

test('COLOR-01: 预设包含默认跟随与其它色彩搭配，默认值为 follow', () => {
  const values = WORKBENCH_COLOR_PRESETS.map((item) => item.value);
  assert.deepEqual(values, ['follow', 'midnight', 'cyber', 'amber', 'neutral']);
  assert.equal(DEFAULT_COLOR_PRESET, 'follow');
  assert.equal(buildWorkbenchPalette('neutral', [30, 60, 90]), null);
  assert.equal(buildWorkbenchPalette('unknown-preset', null), null);
});

test('COLOR-02: 所有静态预设色板文字对比度满足 WCAG 4.5:1', () => {
  for (const preset of ['midnight', 'cyber', 'amber']) {
    const palette = buildWorkbenchPalette(preset, null);
    assert.ok(palette, `${preset} 应生成色板`);
    assert.ok(contrastRatio(palette.fgPrimary, palette.surface) >= 4.5, `${preset} 主文字对比度不足`);
    assert.ok(contrastRatio(palette.fgSecondary, palette.surface) >= 4.5, `${preset} 次文字对比度不足`);
    assert.ok(contrastRatio(palette.fgMuted, palette.surface) >= 4.5, `${preset} 弱化文字对比度不足`);
    assert.ok(contrastRatio(palette.action, palette.surface) >= 4.5, `${preset} 主色对比度不足`);
    assert.ok(contrastRatio(palette.fgPrimary, palette.surface1) >= 4.5, `${preset} 顶栏文字对比度不足`);
  }
});

test('COLOR-03: 跟随模式从采样色派生自适应深浅色板并保持对比度', () => {
  assert.equal(buildWorkbenchPalette('follow', null), null, '无采样时退回中性');

  const dark = buildWorkbenchPalette('follow', [36, 98, 190]);
  assert.ok(dark && dark.light === false);
  assert.ok(contrastRatio(dark.fgPrimary, dark.surface) >= 4.5);
  assert.ok(contrastRatio(dark.action, dark.surface) >= 4.5);

  const light = buildWorkbenchPalette('follow', [244, 235, 210]);
  assert.ok(light && light.light === true);
  assert.ok(contrastRatio(light.fgPrimary, light.surface) >= 4.5);
  assert.ok(contrastRatio(light.fgMuted, light.surface) >= 4.5);

  const vars = paletteToCssVars(dark);
  assert.ok(vars['--surface-0-rgb']);
  assert.ok(vars['--text-primary-rgb']);
  assert.equal(vars['color-scheme'], 'dark');
});

test('COLOR-04: parseCssColor 解析 rgb/rgba/hex 并忽略透明色', () => {
  assert.deepEqual(parseCssColor('rgb(12, 34, 56)'), [12, 34, 56]);
  assert.deepEqual(parseCssColor('rgba(12, 34, 56, 0.9)'), [12, 34, 56]);
  assert.deepEqual(parseCssColor('#0c2238'), [12, 34, 56]);
  assert.equal(parseCssColor('rgba(0, 0, 0, 0)'), null);
  assert.equal(parseCssColor('transparent'), null);
  assert.equal(parseCssColor(''), null);
});

test('COLOR-05: 同源 iframe 主色提取优先主题色/强调色并支持背景色', () => {
  const styles = new Map();
  const body = { style: { backgroundColor: 'rgb(18, 24, 34)' } };
  const root = { style: {} };
  const button = { style: { backgroundColor: 'rgb(37, 99, 235)' } };
  styles.set(body, { backgroundColor: 'rgb(18, 24, 34)', color: 'rgb(230, 235, 245)' });
  styles.set(button, { backgroundColor: 'rgb(37, 99, 235)', color: 'rgb(255, 255, 255)' });
  const doc = {
    documentElement: root,
    body,
    querySelector: (selector) => (selector.includes('theme-color') ? { getAttribute: () => 'rgb(20, 30, 50)' } : null),
    querySelectorAll: () => [button],
  };
  const win = {
    getComputedStyle: (el) => styles.get(el) || {
      backgroundColor: 'rgba(0, 0, 0, 0)',
      color: 'rgb(0, 0, 0)',
      getPropertyValue: () => '',
    },
  };
  const color = extractDominantColor(doc, win);
  assert.ok(Array.isArray(color), '应提取到颜色');
  assert.ok(color[2] >= color[0], '应偏向高饱和蓝色强调色');
});

test('COLOR-06: 跨域 iframe 优雅降级为 cross-origin，不抛异常', () => {
  const iframe = {};
  Object.defineProperty(iframe, 'contentDocument', {
    get() { throw new Error('SecurityError'); },
  });
  const state = watchWorkbenchColor(iframe, { onColor() {} });
  assert.equal(state.status, 'cross-origin');
  assert.equal(typeof state.cleanup, 'function');
  state.cleanup();
});

test('COLOR-07: 同源监听在 DOM/主题变化时防抖更新并正确清理', async () => {
  const root = { style: {} };
  const body = { style: {} };
  let observed = null;
  const observer = {
    observe() {},
    disconnect() { observed.disconnected = true; },
  };
  const view = {
    getComputedStyle: () => ({ backgroundColor: 'rgb(190, 80, 20)', color: 'rgb(255, 255, 255)', getPropertyValue: () => '' }),
    MutationObserver: class {
      constructor(callback) { this.callback = callback; observed = this; }
      observe() {}
      disconnect() { observed.disconnected = true; }
    },
    matchMedia: () => ({ addEventListener() {}, removeEventListener() {} }),
  };
  const doc = { documentElement: root, body, head: null, defaultView: view, querySelector: () => null, querySelectorAll: () => [] };
  const iframe = { contentDocument: doc };
  const colors = [];
  const state = watchWorkbenchColor(iframe, { onColor: (color) => colors.push(color), debounceMs: 1 });
  assert.equal(state.status, 'watching');
  assert.equal(colors.length, 1);
  observed.callback();
  observed.callback();
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(colors.length, 2, '连续变化应合并为一次更新');
  state.cleanup();
  assert.equal(observed.disconnected, true);
});

test('COLOR-08: 深色工作区 (#070b14) 含浅色文字与高饱和按钮时，工具条底色严格跟随深色背景', () => {
  const styles = new Map();
  const root = {};
  const body = {};
  const button = {};
  styles.set(root, { backgroundColor: 'rgba(0, 0, 0, 0)', color: 'rgb(226, 232, 240)', getPropertyValue: () => '' });
  styles.set(body, { backgroundColor: 'rgb(7, 11, 20)', color: 'rgb(226, 232, 240)' });
  styles.set(button, { backgroundColor: 'rgb(56, 189, 248)', color: 'rgb(226, 232, 240)' });
  const doc = {
    documentElement: root,
    body,
    querySelector: () => null,
    querySelectorAll: () => [button],
  };
  const win = { getComputedStyle: (el) => styles.get(el) };
  assert.deepEqual(extractSurfaceColor(doc, win), [7, 11, 20]);
  const sampled = extractWorkbenchColors(doc, win);
  const palette = buildWorkbenchPalette('follow', sampled);
  assert.equal(palette.light, false, '深色背景不能被亮色按钮误判为浅色模式');
  assert.deepEqual(palette.surface, [7, 11, 20]);
  assert.deepEqual(palette.surface1, [7, 11, 20], '工具条底色应直接与工作区一致');
  assert.ok(contrastRatio(palette.fgPrimary, palette.surface1) >= 4.5);
  assert.ok(contrastRatio(palette.action, palette.surface1) >= 4.5);
});

test('显式有彩强调色优先于高频灰白前景', () => {
  const doc = { documentElement: {}, querySelectorAll: () => Array(60).fill({}) };
  const win = { getComputedStyle: () => ({
    color: '#f2f2f2', backgroundColor: '#191919',
    getPropertyValue: key => key === '--colors-accent' ? '#20744a' : '',
  }) };
  assert.deepEqual(extractDominantColor(doc, win), [32, 116, 74]);
});
