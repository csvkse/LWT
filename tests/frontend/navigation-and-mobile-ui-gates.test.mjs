import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const appDir = path.join(repoRoot, 'src/LinuxWebTool.WebHost/wwwroot/app');
const tailwindConfigPath = path.join(appDir, 'tailwind.config.js');
const shellCssPath = path.join(appDir, 'design-system/shell.css');
const foundationsCssPath = path.join(appDir, 'design-system/foundations.css');

const BG_CLASS_RE = /\b(?:[\w-]+:)*bg-(surface|scrim)(?:-([a-z0-9-]+))?(?:\/\d{1,3})?\b/g;
const CLASS_ATTR_RE = /class\s*=\s*["']([^"']*)["']/g;

function walkJsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'vendor' || entry.name === 'node_modules') continue;
      walkJsFiles(full, out);
    } else if (entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

/* ---------- FE-TAILWIND-SEMANTIC-BG ---------- */

function loadSemanticColorRegistry() {
  const source = fs.readFileSync(tailwindConfigPath, 'utf8');
  const sandbox = { window: {} };
  vm.runInNewContext(`${source}\n;`, sandbox);
  const colors = sandbox.window?.tailwind?.config?.theme?.extend?.colors;
  assert.ok(colors, 'tailwind.config.js 未暴露 theme.extend.colors');
  const toKeys = (group) => new Set(Object.keys(colors[group] || {}).map((key) => key.toLowerCase()));
  return { surface: toKeys('surface'), scrim: toKeys('scrim') };
}

function findSemanticBgIssues(source, registry) {
  const issues = [];
  for (const match of source.matchAll(BG_CLASS_RE)) {
    const group = match[1];
    const key = (match[2] || 'default').toLowerCase();
    if (!registry[group].has(key)) {
      issues.push(`未注册语义底色类 "${match[0]}"（${group} 无 "${key}" 色阶）`);
    }
  }
  return issues;
}

/* ---------- FE-FLEX-WRAP-NO-SHRINK0 ---------- */

function findFlexWrapShrinkConflicts(source) {
  const issues = [];
  for (const match of source.matchAll(CLASS_ATTR_RE)) {
    const cls = match[1];
    if (!/\bflex-wrap\b/.test(cls) || !/\bshrink-0\b/.test(cls)) continue;
    if (/\bw-full\b/.test(cls) || /\bmax-w-full\b/.test(cls)) continue;
    issues.push(`flex-wrap 与 shrink-0 同元素冲突: "${cls}"`);
  }
  return issues;
}

/* ---------- FE-STICKY-ANCESTOR-OVERFLOW ---------- */

function findStickyAncestorOverflowIssues(source) {
  const templateMatch = source.match(/template:\s*`([\s\S]*?)`/);
  if (!templateMatch) return [];
  const template = templateMatch[1];
  const rootMatch = template.match(/<([a-z][a-z0-9-]*)\b([^>]*)>/i);
  if (!rootMatch) return [];
  const classMatch = rootMatch[2].match(/\bclass\s*=\s*["']([^"']*)["']/);
  if (!classMatch) return [];
  const rootClass = classMatch[1];
  if (!/\boverflow-x-hidden\b/.test(rootClass)) return [];
  if (!/\bsticky\b/.test(template)) return [];
  return [`根容器使用 overflow-x-hidden 且模板内存在 sticky 元素（"${rootClass}"），sticky 会失效，请改用 overflow-x-clip`];
}

/* ---------- FE-MOBILE-FIXED-BOTTOM-STACK ---------- */

function findKeybarBottomIssues(css) {
  const block = css.match(/\.terminal-keybar\s*\{([\s\S]*?)\}/);
  if (!block) return ['.terminal-keybar 规则缺失'];
  const bottom = block[1].match(/\bbottom\s*:\s*([^;]+);/);
  if (!bottom) return ['.terminal-keybar 缺少 bottom 声明'];
  if (!bottom[1].includes('--tabbar-height')) {
    return [`.terminal-keybar 的 bottom 未计入 --tabbar-height: ${bottom[1].trim()}`];
  }
  return [];
}

function findScrollLockRuleIssues(css) {
  const issues = [];
  if (!/\[data-scroll-lock="true"\]/.test(css)) {
    issues.push('缺少 [data-scroll-lock="true"] 滚动锁选择器');
  }
  if (!/\[data-scroll-lock="true"\][^{]*\{[^}]*overflow\s*:\s*hidden\s*!important/s.test(css)) {
    issues.push('缺少 [data-scroll-lock="true"] { overflow: hidden !important; } 规则');
  }
  return issues;
}

/* ---------- 正负例 ---------- */

test('TAILWIND-SEMANTIC-BG-01: 校验器能拦截未注册色阶、放行已注册色阶', () => {
  const registry = loadSemanticColorRegistry();
  assert.ok(registry.surface.has('sunken'), 'tailwind.config.js 应注册 surface.sunken');
  assert.ok(registry.scrim.has('strong'), 'tailwind.config.js 应注册 scrim.strong');

  const bad = '<div class="bg-surface-sunken-strong"></div><span class="bg-surface-9/50"></span>';
  const good = '<div class="bg-surface-sunken bg-surface-1/95 bg-surface-2 bg-scrim bg-scrim-strong/80"></div>';

  const badIssues = findSemanticBgIssues(bad, registry);
  assert.equal(badIssues.length, 2, badIssues.join('\n'));
  assert.deepEqual(findSemanticBgIssues(good, registry), []);
});

test('TAILWIND-SEMANTIC-BG-02: 全站 app/**/*.js（排除 vendor）不得出现未注册的 bg-surface-*/bg-scrim* 类', () => {
  const registry = loadSemanticColorRegistry();
  const files = walkJsFiles(appDir);
  let checkedCount = 0;
  const allIssues = [];

  for (const file of files) {
    const rel = path.relative(appDir, file).replace(/\\/g, '/');
    if (rel === 'tailwind.config.js') continue;
    const source = fs.readFileSync(file, 'utf8');
    checkedCount += [...source.matchAll(BG_CLASS_RE)].length;
    for (const issue of findSemanticBgIssues(source, registry)) {
      allIssues.push(`${rel}: ${issue}`);
    }
  }

  assert.ok(checkedCount >= 100, `预期扫描到至少 100 处语义底色类，实际仅 ${checkedCount} 处`);
  assert.deepEqual(allIssues, []);
});

test('FLEX-WRAP-NO-SHRINK0-01: 校验器拦截 flex-wrap + shrink-0，放行带 w-full/max-w-full 的组合', () => {
  const bad = '<div class="flex items-center gap-1.5 flex-wrap shrink-0"></div>';
  const good = '<div class="flex items-center gap-1.5 flex-wrap min-w-0"></div>';
  const goodFull = '<div class="flex flex-wrap shrink-0 w-full"></div>';
  const goodMax = '<div class="flex flex-wrap shrink-0 max-w-full"></div>';

  assert.equal(findFlexWrapShrinkConflicts(bad).length, 1);
  assert.deepEqual(findFlexWrapShrinkConflicts(good), []);
  assert.deepEqual(findFlexWrapShrinkConflicts(goodFull), []);
  assert.deepEqual(findFlexWrapShrinkConflicts(goodMax), []);
});

test('FLEX-WRAP-NO-SHRINK0-02: 全站 class="..." 不得在同一元素混用 flex-wrap 与 shrink-0', () => {
  const files = walkJsFiles(appDir);
  let checkedCount = 0;
  const allIssues = [];

  for (const file of files) {
    const rel = path.relative(appDir, file).replace(/\\/g, '/');
    const source = fs.readFileSync(file, 'utf8');
    for (const match of source.matchAll(CLASS_ATTR_RE)) {
      if (/\bflex-wrap\b/.test(match[1])) checkedCount++;
    }
    for (const issue of findFlexWrapShrinkConflicts(source)) {
      allIssues.push(`${rel}: ${issue}`);
    }
  }

  assert.ok(checkedCount >= 30, `预期扫描到至少 30 处 flex-wrap 元素，实际仅 ${checkedCount} 处`);
  assert.deepEqual(allIssues, []);
});

test('STICKY-ANCESTOR-OVERFLOW-01: 校验器拦截根容器 overflow-x-hidden + sticky，放行 overflow-x-clip', () => {
  const bad = 'template: `<div class="min-h-screen overflow-x-hidden"><header class="sticky top-0 z-nav"></header></div>`';
  const good = 'template: `<div class="min-h-screen overflow-x-clip"><header class="sticky top-0 z-nav"></header></div>`';

  assert.equal(findStickyAncestorOverflowIssues(bad).length, 1);
  assert.deepEqual(findStickyAncestorOverflowIssues(good), []);
});

test('STICKY-ANCESTOR-OVERFLOW-02: 布局组件与 AppLayout 根容器不得用 overflow-x-hidden 压制 sticky', () => {
  const layoutFiles = walkJsFiles(appDir).filter((file) => /Layout/i.test(path.basename(file)));
  const allIssues = [];

  for (const file of layoutFiles) {
    const rel = path.relative(appDir, file).replace(/\\/g, '/');
    for (const issue of findStickyAncestorOverflowIssues(fs.readFileSync(file, 'utf8'))) {
      allIssues.push(`${rel}: ${issue}`);
    }
  }

  assert.ok(layoutFiles.length >= 1, `预期扫描到至少 1 个布局组件，实际 ${layoutFiles.length} 个`);
  assert.deepEqual(allIssues, []);
});

test('MOBILE-FIXED-BOTTOM-STACK-01: 校验器拦截未计入 --tabbar-height 的 .terminal-keybar bottom', () => {
  const bad = '.terminal-keybar { position: fixed; bottom: calc(var(--kb-inset, 0px) + env(safe-area-inset-bottom, 0px)); }';
  const good = '.terminal-keybar { position: fixed; bottom: calc(max(var(--kb-inset, 0px), var(--tabbar-height)) + env(safe-area-inset-bottom, 0px)); }';

  assert.equal(findKeybarBottomIssues(bad).length, 1);
  assert.deepEqual(findKeybarBottomIssues(good), []);
});

test('MOBILE-FIXED-BOTTOM-STACK-02: shell.css 的 .terminal-keybar 必须让位于 --tabbar-height', () => {
  const css = fs.readFileSync(shellCssPath, 'utf8');
  assert.deepEqual(findKeybarBottomIssues(css), []);
});

test('MOBILE-FIXED-BOTTOM-STACK-03: 校验器拦截缺失滚动锁规则，foundations.css 必须声明 data-scroll-lock', () => {
  const bad = 'html { overflow-y: scroll; }';
  assert.equal(findScrollLockRuleIssues(bad).length, 2);

  const css = fs.readFileSync(foundationsCssPath, 'utf8');
  assert.deepEqual(findScrollLockRuleIssues(css), []);
});

test('COMPACT-VIEWPORT-SE3-01: 低宽/低高设备（如 iPhone SE3 375×667）必须具备紧凑高度、低高隐底栏与防卡片溢出契约', () => {
  const shellCss = fs.readFileSync(shellCssPath, 'utf8');
  assert.match(shellCss, /@media\s*\(max-width:\s*390px\),\s*\(max-height:\s*700px\)/);
  assert.match(shellCss, /@media\s*\(max-height:\s*700px\)\s*and\s*\(max-width:\s*767px\)/);
  assert.match(shellCss, /html:has\(\[data-fullscreen-overlay="true"\]\)\s*\.terminal-keybar/);

  const pluginCard = fs.readFileSync(path.join(appDir, 'components/plugins/PluginCard.js'), 'utf8');
  assert.match(pluginCard, /border-t border-line-subtle\/\d+\s+flex flex-wrap items-center justify-between/);

  const terminalView = fs.readFileSync(path.join(appDir, 'views/TerminalView.js'), 'utf8');
  assert.match(terminalView, /data-testid="terminal-mobile-tools-toggle"/);
  assert.match(terminalView, /data-testid="terminal-mobile-tools-panel"/);
  assert.match(terminalView, /v-if="!isFullscreen"[^>]*capabilities && capabilities\.nativePty/);
});

test('SCROLL-VIEWPORT-CONFLICT-01: 校验器拦截 list-viewport/overflow-y-auto 与 overflow-hidden 混用，全站零冲突', () => {
  const findConflicts = (src) => {
    const out = [];
    for (const m of src.matchAll(CLASS_ATTR_RE)) {
      const c = m[1];
      if (/\b(?:list-viewport|modal-list-viewport|card-list-viewport|overflow-y-auto|overflow-y-scroll)\b/.test(c) && /\boverflow-(?:hidden|y-hidden)\b/.test(c)) {
        out.push(c);
      }
    }
    return out;
  };

  assert.equal(findConflicts('<div class="list-viewport overflow-hidden"></div>').length, 1);
  assert.equal(findConflicts('<div class="overflow-hidden overflow-y-auto"></div>').length, 1);
  assert.equal(findConflicts('<div class="list-viewport overflow-x-hidden"></div>').length, 0);

  const files = walkJsFiles(appDir);
  const issues = [];
  for (const file of files) {
    const rel = path.relative(appDir, file).replace(/\\/g, '/');
    for (const c of findConflicts(fs.readFileSync(file, 'utf8'))) {
      issues.push(`${rel}: ${c}`);
    }
  }
  assert.deepEqual(issues, []);

  // 动态绑定 viewGridClass 与 list-viewport 共存时，不得返回 overflow-hidden
  const pluginsView = fs.readFileSync(path.join(appDir, 'views/PluginsView.js'), 'utf8');
  assert.doesNotMatch(pluginsView, /mode === 'list'[^;]*\boverflow-hidden\b/);

  // components.css 的 list-viewport 必须声明 overflow-y: auto !important 兜底防覆盖
  const componentsCss = fs.readFileSync(path.join(appDir, 'design-system/components.css'), 'utf8');
  assert.match(componentsCss, /\.list-viewport\s*\{[^}]*overflow-y\s*:\s*auto\s*!important\s*;/s);
});

test('PAGE-HEADER-HEIGHT-01: .page-header 不得复用 --nav-height 撑大上下留白，顶栏 .btn-xs 不得被 md:h-auto 破坏高度对齐', () => {
  const componentsCss = fs.readFileSync(path.join(appDir, 'design-system/components.css'), 'utf8');
  const pageHeaderMatch = componentsCss.match(/\.page-header\s*\{([^}]*)\}/s);
  assert.ok(pageHeaderMatch, 'components.css 缺少 .page-header 规则');
  assert.doesNotMatch(
    pageHeaderMatch[1],
    /min-height\s*:\s*var\(--nav-height\)/,
    '.page-header 禁止使用 --nav-height（56px），否则会造成全站页头上下大空隙',
  );
  assert.match(pageHeaderMatch[1], /min-height\s*:\s*var\(--control-md\)/);

  const appLayout = fs.readFileSync(path.join(appDir, 'components/AppLayout.js'), 'utf8');
  for (const m of appLayout.matchAll(CLASS_ATTR_RE)) {
    const c = m[1];
    if (/\bbtn-xs\b/.test(c)) {
      assert.doesNotMatch(
        c,
        /\bmd:!?h-auto\b/,
        `AppLayout 顶栏 .btn-xs 禁止使用 md:h-auto 破坏高度对齐: "${c}"`,
      );
    }
  }
});
