import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Opt in with an isolated browser endpoint. No account or paired session needed.
const endpoint = process.env.ORCA_TEST_CDP;
const asset = name => fileURLToPath(new URL('../../plugins/orca/lib/mobile-workbench.' + name, import.meta.url));
const css = readFileSync(asset('css'), 'utf8');
const js = readFileSync(asset('js'), 'utf8');
// 折叠把手必须在折叠/展开间有唯一可见入口，且不得给宿主壳增加行高。
const collapseRule = css.match(/#lwt-mw-collapse\s*\{([^}]*)\}/)?.[1] ?? '';
const barRule = css.match(/#lwt-mw-bar\s*\{([^}]*)\}/)?.[1] ?? '';

test('Orca mobile gate: collapse handle stays 0px extra row height and remembers state', () => {
  // 把手贴边悬浮在顶部第一像素，不是布局流里的新行
  assert.match(collapseRule, /position:\s*fixed/);
  assert.match(collapseRule, /top:\s*var\(--mw-top\)/);
  assert.match(collapseRule, /width:\s*34px/);
  assert.match(collapseRule, /height:\s*14px/);
  assert.match(css, /#lwt-mw-collapse::before\s*\{[^}]*inset:/, 'collapse handle needs an enlarged invisible hit area');
  assert.match(barRule, /position:\s*fixed/, 'toolbar must overlay instead of occupying page rows');
  // 满高只由单一变量驱动，且扣除安全区，避免 100dvh 底部溢出
  assert.match(css, /--mw-height:\s*calc\(var\(--lwt-vvh, 100dvh\) - env\(safe-area-inset-top\) - env\(safe-area-inset-bottom\)\)/);
  assert.match(css, /\.lwt-mw-active #root\s*\{[^}]*height:\s*var\(--mw-height\)/);
  // 零侵入：不得改写上游 .titlebar 等既有样式几何
  assert.doesNotMatch(css, /(^|[\s,}])\.titlebar\s*\{[^}]*padding/);
  // 折叠状态持久化 + 可访问性契约
  assert.match(js, /id = 'lwt-mw-collapse'/);
  assert.match(js, /const COLLAPSE_KEY = 'lwt_mw_collapsed'/);
  assert.match(js, /sessionStorage\.setItem\(COLLAPSE_KEY/);
  assert.match(js, /collapseBtn\.setAttribute\('aria-expanded', String\(!next\)\)/);
  assert.match(js, /html\.classList\.toggle\('lwt-mw-collapsed', next\)/);
  assert.match(js, /classList\.remove\('lwt-mw-active', 'lwt-mw-degraded', 'lwt-mw-open', 'lwt-mw-right', 'lwt-mw-collapsed'\)/);
  // 图标统一等线宽等尺寸 SVG
  const strokes = [...js.matchAll(/stroke-width="([0-9.]+)"/g)].map(m => Number(m[1]));
  assert.ok(strokes.length >= 3);
  for (const s of strokes) assert.ok(s >= 1.6 && s <= 1.8, `icon stroke width must stay visually uniform, got ${s}`);
  const icons = [...js.matchAll(/viewBox="0 0 (\d+) (\d+)"/g)].map(m => `${m[1]}x${m[2]}`);
  assert.deepEqual([...new Set(icons)], ['18x18', '12x12']);
});

test('Orca mobile: touch drawer, terminal events, rotation and DOM fallback', {
  skip: !endpoint && 'Set ORCA_TEST_CDP to run browser checks',
  timeout: 30000
}, async t => {
  const require = createRequire(import.meta.url);
  const { chromium } = require(process.env.ORCA_TEST_PLAYWRIGHT || 'playwright-core');
  const browser = await chromium.connectOverCDP(endpoint);
  t.after(() => browser.close());
  const context = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
  try {
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(4000);
    await page.setContent(`<html class="web-shell"><head>
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <style>body{margin:0}.app-layout{display:flex;height:100dvh}[data-right-sidebar-open]{width:220px;flex-shrink:0}[data-app-left-column]{width:260px}[data-app-page-column]{flex:1}</style>
      </head><body><div id="root"></div></body></html>`);
    if (process.env.ORCA_TEST_CSS) await page.addStyleTag({ path: process.env.ORCA_TEST_CSS });
    await page.addStyleTag({ path: asset('css') });
    await page.addScriptTag({ path: asset('js') });
    await page.waitForSelector('.lwt-mw-degraded', { state: 'attached' });
    await page.locator('#root').evaluate(root => {
      root.innerHTML = `<div class="app-layout"><div data-app-left-column><button data-worktree-card-surface>row</button></div>
        <div data-app-page-column><div class="xterm"><textarea class="xterm-helper-textarea"></textarea></div>
        <pre>${'X'.repeat(200)}</pre></div><aside data-right-sidebar-open></aside></div>`;
    });
    const menu = page.locator('#lwt-mw-bar button').first();
    const row = page.locator('[data-worktree-card-surface]');
    await menu.tap();
    await row.tap();
    await row.waitFor({ state: 'hidden' });
    await menu.tap();
    await page.touchscreen.tap(370, 300);
    await row.waitFor({ state: 'hidden' });
    assert.equal(await page.locator('[data-app-page-column]').evaluate(el => el.clientWidth), 390);
    assert.equal(await page.locator('.app-layout').evaluate(el => el.clientHeight), 844);
    // 折叠把手：贴边悬浮、0 额外行高、可折叠展开并记忆状态
    const collapse = page.locator('#lwt-mw-collapse');
    await collapse.waitFor({ state: 'visible' });
    const handleBox = await collapse.boundingBox();
    assert.equal(Math.round(handleBox.x + handleBox.width / 2), 195, 'collapse handle stays horizontally centered');
    assert.ok(handleBox.height <= 14, 'collapse handle stays a 14px sliver, no extra row height');
    assert.ok(handleBox.y <= 4, 'collapse handle hugs the top edge');
    assert.equal(await collapse.getAttribute('aria-expanded'), 'true');
    await collapse.tap();
    await page.waitForFunction(() => document.documentElement.classList.contains('lwt-mw-collapsed'));
    assert.equal(await collapse.getAttribute('aria-expanded'), 'false');
    const storedCollapsed = await page.evaluate(() => {
      try { return sessionStorage.getItem('lwt_mw_collapsed'); } catch { return null; }
    });
    if (storedCollapsed !== null) assert.equal(storedCollapsed, '1');
    // 折叠后工具栏不可点击（透明澹出 + pointer-events: none），且不占行高
    await page.waitForFunction(() =>
      getComputedStyle(document.querySelector('#lwt-mw-bar')).opacity === '0');

    await collapse.tap();
    await page.waitForFunction(() => !document.documentElement.classList.contains('lwt-mw-collapsed'));
    assert.equal(await collapse.getAttribute('aria-expanded'), 'true');
    const storedExpanded = await page.evaluate(() => {
      try { return sessionStorage.getItem('lwt_mw_collapsed'); } catch { return null; }
    });
    if (storedExpanded !== null) assert.equal(storedExpanded, '0');
    const right = page.locator('[data-right-sidebar-open]');
    await page.getByLabel('打开右侧栏').tap();
    await right.waitFor({ state: 'visible' });
    await page.touchscreen.tap(10, 300);
    await right.waitFor({ state: 'hidden' });
    const terminal = page.locator('textarea');
    await terminal.tap();
    await terminal.evaluate(el => el.addEventListener('keydown', e => { el.dataset.key = e.key; }));
    await page.getByText('Esc', { exact: true }).tap();
    assert.equal(await terminal.getAttribute('data-key'), 'Escape');
    await page.setViewportSize({ width: 844, height: 390 });
    await menu.waitFor({ state: 'detached' });
    assert.ok(await row.isVisible());
    await page.setViewportSize({ width: 360, height: 660 });
    await menu.waitFor();
    assert.equal(await page.locator('#root').evaluate(el => el.clientHeight), 660);
    await page.locator('[data-app-left-column]').evaluate(el => el.remove());
    await menu.waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});
