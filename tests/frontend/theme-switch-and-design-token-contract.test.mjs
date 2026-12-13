import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';

const appDir = path.resolve('src/LinuxWebTool.WebHost/wwwroot/app');

// ---------- 最小 DOM / Storage 桩：theme store 会在模块加载时读取二者 ----------
function createStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    _dump: () => Object.fromEntries(map),
  };
}

function loadThemeModule({ storedTheme = null, prefersLight = false } = {}) {
  const listeners = [];
  const attrs = new Map([['data-theme', 'dark']]);
  const meta = { content: '#070b11' };
  const context = {
    localStorage: createStorage(storedTheme ? { lwt_theme: storedTheme } : {}),
    document: {
      documentElement: {
        setAttribute: (k, v) => attrs.set(k, v),
        getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      },
      querySelector: (sel) => (sel === 'meta[name="theme-color"]' ? { setAttribute: (k, v) => { meta[k] = v; } } : null),
    },
    window: {
      matchMedia: () => ({
        matches: prefersLight,
        addEventListener: (type, fn) => listeners.push(fn),
      }),
    },
    console,
  };
  context.window.localStorage = context.localStorage;
  vm.createContext(context);
  const code = fs.readFileSync(path.join(appDir, 'store/theme.js'), 'utf8')
    // 去掉 ESM 导出语法，改为在 vm 里直接执行
    .replace(/^export const /gm, 'const ')
    .replace(/^export function /gm, 'function ');
  vm.runInContext(code, context, { filename: 'theme.js' });
  return { api: context, attrs, meta, listeners, storage: context.localStorage };
}

// ==================== THEME：状态与持久化 ====================
test('THEME-01: 无持久化偏好时跟随系统 prefers-color-scheme', () => {
  const light = loadThemeModule({ prefersLight: true });
  assert.equal(light.api.initTheme(), 'light');
  assert.equal(light.attrs.get('data-theme'), 'light');

  const dark = loadThemeModule({ prefersLight: false });
  assert.equal(dark.api.initTheme(), 'dark');
  assert.equal(dark.attrs.get('data-theme'), 'dark');
});

test('THEME-02: 显式选择优先于系统偏好，并写入 localStorage', () => {
  const { api, attrs, storage } = loadThemeModule({ prefersLight: true });
  api.initTheme();
  api.setTheme('dark');
  assert.equal(api.getTheme(), 'dark');
  assert.equal(attrs.get('data-theme'), 'dark');
  assert.equal(storage.getItem('lwt_theme'), 'dark');
});

test('THEME-03: 已持久化的偏好覆盖系统偏好', () => {
  const { api } = loadThemeModule({ storedTheme: 'light', prefersLight: false });
  assert.equal(api.initTheme(), 'light');
});

test('THEME-04: toggleTheme 在两种主题间往返且保持幂等语义', () => {
  const { api } = loadThemeModule({ storedTheme: 'dark' });
  api.initTheme();
  assert.equal(api.toggleTheme(), 'light');
  assert.equal(api.toggleTheme(), 'dark');
  assert.equal(api.getTheme(), 'dark');
});

test('THEME-05: 非法主题值被忽略，不污染 data-theme', () => {
  const { api, attrs } = loadThemeModule({ storedTheme: 'dark' });
  api.initTheme();
  api.setTheme('neon');
  assert.equal(api.getTheme(), 'dark');
  assert.equal(attrs.get('data-theme'), 'dark');
});

test('THEME-06: 用户显式选择后不再跟随系统变化', () => {
  const { api, attrs, listeners } = loadThemeModule({ prefersLight: false });
  api.initTheme();
  api.setTheme('light');
  assert.equal(listeners.length, 1);
  listeners[0]();
  assert.equal(attrs.get('data-theme'), 'light');
});

test('THEME-07: theme-color meta 随主题更新', () => {
  const { api, meta } = loadThemeModule({ storedTheme: 'dark' });
  api.initTheme();
  assert.equal(meta.content, '#070b11');
  api.setTheme('light');
  assert.equal(meta.content, '#f7f9fc');
});

// ==================== ARIA / 颜色令牌：源码契约 ====================
function readApp(rel) {
  return fs.readFileSync(path.join(appDir, rel), 'utf8');
}

function walk(dir, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'vendor' || entry.name === 'node_modules') continue;
      walk(full, files);
    } else if (entry.name.endsWith('.js')) files.push(full);
  }
  return files;
}

test('ARIA-01: 所有模态覆盖层都具备 dialog 语义与可访问名称', () => {
  const problems = [];
  for (const file of walk(appDir)) {
    const content = fs.readFileSync(file, 'utf8');
    const tpl = (content.match(/template:\s*`([\s\S]*?)`/) || [])[1];
    if (!tpl) continue;
    const overlays = tpl.match(/<div\b[^>]*class="[^"]*fixed inset-0[^"]*"[^>]*>/g) || [];
    for (const tag of overlays) {
      // 全屏容器（:class 动态切换）不是模态
      if (/:\s*class=/.test(tag) && !/bg-scrim/.test(tag)) continue;
      if (!/role="dialog"/.test(tag)) problems.push(`${path.relative(appDir, file)}: 缺 role`);
      else if (!/aria-modal="true"/.test(tag)) problems.push(`${path.relative(appDir, file)}: 缺 aria-modal`);
      else if (!/aria-label(?:ledby)?=/.test(tag)) problems.push(`${path.relative(appDir, file)}: 缺可访问名`);
    }
  }
  assert.deepEqual(problems, []);
});

test('ARIA-02: 对话框可访问名不使用组件类名兜底', () => {
  const offenders = [];
  for (const file of walk(appDir)) {
    const content = fs.readFileSync(file, 'utf8');
    const own = (content.match(/name:\s*'([^']+)'/) || [])[1];
    if (!own) continue;
    if (new RegExp(`aria-label="${own}"`).test(content)) offenders.push(path.relative(appDir, file));
  }
  assert.deepEqual(offenders, []);
});

test('COLOR-01: 业务代码不再使用调色板 / 纯白纯黑工具类', () => {
  const palette = /(?<![\w-])(?:[\w-]+:)*(?:text|bg|border|border-[xytrblse]|ring|from|via|to|divide|placeholder|fill|stroke|outline|decoration|caret|accent|shadow)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}(?:\/\d{1,3})?(?![\w-])/;
  const bw = /(?<![\w-])(?:[\w-]+:)*(?:text|bg|border|ring|from|via|to|divide|placeholder|fill|stroke|outline|decoration|caret|accent|shadow)-(?:white|black)(?:\/\d{1,3})?(?![\w-])/;
  const offenders = [];
  for (const file of walk(appDir)) {
    const rel = path.relative(appDir, file).replace(/\\/g, '/');
    if (rel.startsWith('design-system/') || rel === 'tailwind.config.js') continue;
    const content = fs.readFileSync(file, 'utf8');
    if (palette.test(content)) offenders.push(`${rel}: 调色板类`);
    if (bw.test(content)) offenders.push(`${rel}: 纯白/纯黑类`);
  }
  assert.deepEqual(offenders, []);
});

test('COLOR-02: 遮罩与沉入面走语义类，不再使用 bg-black/*', () => {
  const offenders = [];
  for (const file of walk(appDir)) {
    const rel = path.relative(appDir, file).replace(/\\/g, '/');
    if (rel.startsWith('design-system/') || rel === 'tailwind.config.js') continue;
    const content = fs.readFileSync(file, 'utf8');
    // 允许注释中提到 bg-black（文档说明），只检查 class 属性内的真实用法
    const classAttrs = content.match(/class(?:Name)?="[^"]*"/g) || [];
    if (classAttrs.some((c) => /\bbg-black\//.test(c))) offenders.push(rel);
  }
  assert.deepEqual(offenders, []);
});

test('LOGO-01: 品牌标渲染 AppIcon brand，不再用 LWT 文字块', () => {
  const layout = readApp('components/AppLayout.js');
  assert.match(layout, /<AppIcon name="brand"/);
  assert.doesNotMatch(layout, />\s*LWT\s*</);
});
