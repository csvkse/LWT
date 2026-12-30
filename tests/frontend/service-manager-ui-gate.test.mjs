import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const uiDir = path.join(repoRoot, 'plugins/service-manager/ui');
const htmlPath = path.join(uiDir, 'index.html');
const cssPath = path.join(uiDir, 'styles.css');
const jsPath = path.join(uiDir, 'app.js');

const REQUIRED_TOKENS = [
  '--surface-bg',
  '--surface-card',
  '--text-primary',
  '--text-muted',
  '--accent-primary',
  '--border-subtle',
  '--touch-min-mobile',
  '--fab-safe-right',
];

const ALL_FSM_STATES = [
  'Initializing',
  'Healthy',
  'Suspect',
  'Degraded',
  'Unhealthy',
  'CircuitOpen',
  'Recovering',
  'HalfOpen',
  'Maintenance',
  'Orphaned',
];

const ALL_SERVICE_TYPES = [
  'http',
  'https-tls',
  'tcp',
  'dns',
  'postgres',
  'mysql',
  'redis',
  'systemd',
  'docker',
];

export function stripTokenBlocks(css) {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  return withoutComments.replace(
    /(?:^|\n)\s*(?::root|\[data-theme="(?:dark|light)"\])(?:\s*,\s*(?::root|\[data-theme="(?:dark|light)"\]))*\s*\{[^{}]*\}/g,
    '',
  );
}

export function findCssGateIssues(css, fileLabel = 'styles.css') {
  const issues = [];
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');

  if (/!important\b/i.test(withoutComments)) {
    issues.push(`${fileLabel}: 禁止使用 !important`);
  }

  const componentCss = stripTokenBlocks(css);
  const rawColorRe = /(#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\()/g;
  for (const match of componentCss.matchAll(rawColorRe)) {
    issues.push(`${fileLabel}: 组件样式中禁止硬编码色值 "${match[0]}"`);
  }

  if (!/\[data-theme="dark"\]/.test(withoutComments)) {
    issues.push(`${fileLabel}: 缺少 [data-theme="dark"] 主题定义`);
  }
  if (!/\[data-theme="light"\]/.test(withoutComments)) {
    issues.push(`${fileLabel}: 缺少 [data-theme="light"] 主题定义`);
  }

  for (const token of REQUIRED_TOKENS) {
    if (!withoutComments.includes(token)) {
      issues.push(`${fileLabel}: 缺少必需语义令牌 ${token}`);
    }
  }

  if (!/\[hidden\]\s*\{[^}]*display\s*:\s*none\s*;?/s.test(withoutComments)) {
    issues.push(`${fileLabel}: 缺少 [hidden] { display: none; } 防隐藏穿帮守卫`);
  }
  if (!/\.is-embedded\b/.test(withoutComments)) {
    issues.push(`${fileLabel}: 缺少 .is-embedded 嵌入式适配样式`);
  }
  if (!/\.is-embedded\s+\.toast\b/.test(withoutComments)) {
    issues.push(`${fileLabel}: 缺少 .is-embedded .toast 悬浮球避让样式`);
  }
  if (!/:focus-visible\b/.test(withoutComments)) {
    issues.push(`${fileLabel}: 缺少 :focus-visible 焦点环样式`);
  }
  if (!/@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/.test(withoutComments)) {
    issues.push(`${fileLabel}: 缺少 prefers-reduced-motion 降动效守卫`);
  }
  if (!/max-height\s*:\s*min\(\s*70vh\s*,\s*640px\s*\)/.test(withoutComments)) {
    issues.push(`${fileLabel}: 缺少 max-height: min(70vh, 640px) 视口高度约束`);
  }
  if (!/scrollbar-gutter\s*:\s*stable\b/.test(withoutComments)) {
    issues.push(`${fileLabel}: 缺少 scrollbar-gutter: stable`);
  }
  if (!/scroll-padding-top\s*:\s*8px\b/.test(withoutComments)) {
    issues.push(`${fileLabel}: 缺少首卡顶部安全缓冲 scroll-padding-top: 8px`);
  }
  if (!/min-height\s*:\s*0\b/.test(withoutComments)) {
    issues.push(`${fileLabel}: 缺少 flex 子项 min-height: 0 约束`);
  }
  if (!/--touch-min-mobile\s*:\s*44px\b/.test(withoutComments)) {
    issues.push(`${fileLabel}: 缺少移动端触控目标 >=44px 基线`);
  }
  if (!/font-size\s*:\s*16px\b/.test(withoutComments)) {
    issues.push(`${fileLabel}: 缺少输入框 font-size: 16px 防 iOS 缩放基线`);
  }
  if (!/touch-action\s*:\s*manipulation\b/.test(withoutComments)) {
    issues.push(`${fileLabel}: 缺少 touch-action: manipulation`);
  }
  if (/minmax\(\s*(?:[3-9]\d{2}|[1-9]\d{3,})px\s*,\s*1fr\s*\)/.test(withoutComments)) {
    issues.push(`${fileLabel}: 存在裸 minmax(>=300px, 1fr) 宽网格`);
  }
  if (!/\.service-card\s*\{[^}]*min-width\s*:\s*0\b/s.test(withoutComments)) {
    issues.push(`${fileLabel}: .service-card 缺少 min-width: 0`);
  }
  if (!/\.service-title\s*\{[^}]*overflow-wrap\s*:\s*anywhere\b/s.test(withoutComments)) {
    issues.push(`${fileLabel}: .service-title 缺少 overflow-wrap: anywhere`);
  }
  if (!/\.service-meta\s*\{[^}]*overflow-wrap\s*:\s*anywhere\b/s.test(withoutComments)) {
    issues.push(`${fileLabel}: .service-meta 缺少 overflow-wrap: anywhere`);
  }

  return issues;
}

export function findHtmlAndJsGateIssues(html, js) {
  const issues = [];

  if (/<style\b/i.test(html)) {
    issues.push('index.html: 禁止残留内联 <style> 块，应拆至 styles.css');
  }
  if (/<script(?![^>]*\bsrc=)[^>]*>/i.test(html)) {
    issues.push('index.html: 禁止残留内联 <script> 块，应拆至 app.js');
  }
  if (!/<link[^>]+href=["']styles\.css["']/i.test(html)) {
    issues.push('index.html: 未引入 styles.css');
  }
  if (!/<script[^>]+src=["']app\.js["']/i.test(html)) {
    issues.push('index.html: 未引入 app.js');
  }
  if (/\son[a-z]+\s*=/i.test(html)) {
    issues.push('index.html: 禁止内联 on* 事件属性');
  }
  if (/🧩/.test(html)) {
    issues.push('index.html: 禁止使用彩色 Emoji 标题图标，应改用内联 SVG');
  }
  if (!/<svg\b/i.test(html)) {
    issues.push('index.html: 缺少内联 SVG 图标');
  }
  if (!/<dialog\b/i.test(html)) {
    issues.push('index.html: 缺少原生 <dialog>（添加服务/高危确认/底部抽屉）');
  }
  if (!/<details\b/i.test(html)) {
    issues.push('index.html: 缺少折叠 <details>（原始配置与状态 JSON）');
  }
  if (!/data-mode=["']list["']/.test(html)) {
    issues.push('index.html: 缺少 data-mode="list" 钻取状态容器');
  }

  if (/\b(?:window\.)?(?:prompt|confirm)\s*\(/.test(js)) {
    issues.push('app.js: 禁止使用 window.prompt() / window.confirm()');
  }
  if (/\.innerHTML\s*=/.test(js)) {
    issues.push('app.js: 禁止使用 innerHTML 拼接 DOM，须改用 DOM API / textContent');
  }
  if (/\bonclick\s*=/i.test(js)) {
    issues.push('app.js: 禁止生成内联 onclick= 属性');
  }
  if (!/lwt_theme/.test(js)) {
    issues.push('app.js: 缺少宿主 localStorage["lwt_theme"] 主题同步');
  }
  if (!/window\.self\s*!==\s*window\.top/.test(js)) {
    issues.push('app.js: 缺少 window.self !== window.top 嵌入态检测');
  }
  if (!/LWT_NAVIGATE/.test(js)) {
    issues.push('app.js: 缺少嵌入式跨插件 postMessage LWT_NAVIGATE 桥接');
  }
  if (!/inFlightActions/.test(js) || !/new Set\(/.test(js)) {
    issues.push('app.js: 缺少服务启停/重启/删除防连点锁（inFlightActions Set）');
  }
  if (!/new Map\(/.test(js)) {
    issues.push('app.js: 缺少键值增量 DOM 映射（Map）');
  }
  if (!/250/.test(js)) {
    issues.push('app.js: 缺少 250ms SSE 帧合并节流');
  }
  if (!/\/action/.test(js)) {
    issues.push('app.js: 未接入 /api/services/{id}/action 受控生命周期接口');
  }

  for (const state of ALL_FSM_STATES) {
    if (!js.includes(state)) {
      issues.push(`app.js: 缺少 FSM 状态映射 "${state}"`);
    }
  }
  for (const type of ALL_SERVICE_TYPES) {
    if (!js.includes(type)) {
      issues.push(`app.js: 缺少服务协议类型 "${type}"`);
    }
  }

  return issues;
}

test('SM-UI-GATE-01: 拆分文件存在且 app.js 语法合法', () => {
  assert.ok(fs.existsSync(htmlPath), 'plugins/service-manager/ui/index.html 必须存在');
  assert.ok(fs.existsSync(cssPath), 'plugins/service-manager/ui/styles.css 必须存在');
  assert.ok(fs.existsSync(jsPath), 'plugins/service-manager/ui/app.js 必须存在');

  execFileSync(process.execPath, ['--check', jsPath], { stdio: 'pipe' });
});

test('SM-UI-GATE-02: styles.css 满足零裸色值、零 !important、双主题、嵌入态、视口边界与 a11y 门禁', () => {
  const css = fs.readFileSync(cssPath, 'utf8');
  const issues = findCssGateIssues(css, 'plugins/service-manager/ui/styles.css');
  assert.deepEqual(issues, [], issues.join('\n'));
});

test('SM-UI-GATE-03: index.html 与 app.js 满足零内联事件、零 innerHTML XSS、防连点锁与核心契约', () => {
  const html = fs.readFileSync(htmlPath, 'utf8');
  const js = fs.readFileSync(jsPath, 'utf8');
  const issues = findHtmlAndJsGateIssues(html, js);
  assert.deepEqual(issues, [], issues.join('\n'));
});

test('SM-UI-GATE-04: 门禁检查器正反例自测', () => {
  const badCss = `
    :root { --surface-bg: #000; }
    .btn { color: #fff !important; background: rgba(0, 0, 0, 0.5); }
    .grid { grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); }
  `;
  const badCssIssues = findCssGateIssues(badCss, 'bad.css');
  assert.ok(badCssIssues.some((m) => m.includes('!important')));
  assert.ok(badCssIssues.some((m) => m.includes('#fff')));
  assert.ok(badCssIssues.some((m) => m.includes('rgba(')));
  assert.ok(badCssIssues.some((m) => m.includes('minmax')));
  assert.ok(badCssIssues.some((m) => m.includes('[hidden]')));

  const badHtml = '<style>body{}</style><button onclick="x()">🧩</button><script>alert(1)</script>';
  const badJs = 'grid.innerHTML = x; window.prompt("a"); window.confirm("b");';
  const badHtmlJsIssues = findHtmlAndJsGateIssues(badHtml, badJs);
  assert.ok(badHtmlJsIssues.some((m) => m.includes('<style>')));
  assert.ok(badHtmlJsIssues.some((m) => m.includes('on*')));
  assert.ok(badHtmlJsIssues.some((m) => m.includes('Emoji')));
  assert.ok(badHtmlJsIssues.some((m) => m.includes('innerHTML')));
  assert.ok(badHtmlJsIssues.some((m) => m.includes('window.prompt')));
});
