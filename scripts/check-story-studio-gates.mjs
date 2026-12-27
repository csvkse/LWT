#!/usr/bin/env node
/**
 * Static & unit regression gate for plugins/story-studio.
 * Covers G-01 ~ G-06 from docs/plugin-development-guide/17-story-studio-roleplay-novel-plugin-experience-and-gates.md.
 *
 * Usage: node scripts/check-story-studio-gates.mjs
 */
import fs from 'node:fs';
import { execSync } from 'node:child_process';

const root = 'plugins/story-studio';
const failures = [];

function check(id, name, fn) {
  try {
    const detail = fn();
    console.log(`[PASS] ${id} ${name}: ${detail || 'OK'}`);
  } catch (err) {
    failures.push({ id, name, error: err.message });
    console.error(`[FAIL] ${id} ${name}: ${err.message}`);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

// SS-GATE-01: plugin.json manifest & unbuffered SSE ingress
check('SS-GATE-01', 'plugin.json 契约与 unbuffered SSE 路由', () => {
  const manifest = JSON.parse(fs.readFileSync(`${root}/plugin.json`, 'utf8'));
  assert(manifest.manifestVersion === 3, 'manifestVersion must be 3');
  assert(manifest.id === 'story-studio', 'id must be story-studio');
  const route = manifest.ingress?.routes?.[0];
  assert(route?.transport?.mode === 'subpath_proxy', 'route must use subpath_proxy');
  assert(route?.transport?.bufferPolicy === 'unbuffered', 'route must use unbuffered for SSE');
  assert(route?.security?.auth === 'platform_session', 'route must require platform_session');
  return 'manifestV3 + subpath_proxy + unbuffered + platform_session';
});

// SS-GATE-02: Dual-mount API base resolution (G-01)
check('SS-GATE-02', '双入口 API 路由解析（防插件中心 404）', () => {
  const apiJs = fs.readFileSync(`${root}/ui/api.js`, 'utf8');
  const appJs = fs.readFileSync(`${root}/ui/app.js`, 'utf8');
  assert(apiJs.includes('resolveApiBase') && apiJs.includes("segments[0] === 'api' && segments[1] === 'Plugins'"), 'missing Assets mount resolver in api.js');
  assert(!/['"`]\.\/api\//.test(appJs), 'app.js must not hardcode ./api/ paths');
  return 'resolveApiBase present, 0 hardcoded ./api/ paths';
});

// SS-GATE-03: No window.prompt() & XSS-safe innerHTML (G-06)
check('SS-GATE-03', '禁用原生 prompt() 与 XSS 安全门禁', () => {
  for (const file of ['app.js', 'api.js']) {
    const src = fs.readFileSync(`${root}/ui/${file}`, 'utf8');
    assert(!/\bprompt\s*\(/.test(src), `${file} contains forbidden prompt() call`);
    const badInner = src.match(/\.innerHTML\s*=\s*(?!''|""|``)\S+/g);
    assert(!badInner, `${file} assigns non-empty value to innerHTML: ${badInner}`);
  }
  return '0 prompt() calls, 0 unsafe innerHTML assignments';
});

// SS-GATE-04: Mobile responsive & button nowrap (G-04)
check('SS-GATE-04', '移动端响应式与按钮防竖排门禁', () => {
  const css = fs.readFileSync(`${root}/ui/styles.css`, 'utf8');
  assert(css.includes('@media (max-width: 768px)'), 'missing mobile media query');
  assert(/\.btn\s*\{[^}]*white-space:\s*nowrap/.test(css), '.btn must enforce white-space: nowrap');
  return 'mobile media query + .btn nowrap ok';
});

// SS-GATE-05: Touch-aware manual scroll takeover (G-05)
check('SS-GATE-05', '流式生成触摸接管滚动门禁', () => {
  const appJs = fs.readFileSync(`${root}/ui/app.js`, 'utf8');
  assert(appJs.includes('attachSmartScroll') && appJs.includes("'touchstart'"), 'missing touch-aware attachSmartScroll');
  assert(appJs.includes('_preserveScrollTop'), 'missing scroll position preservation across re-render');
  return 'attachSmartScroll + touchstart + scroll preservation ok';
});

// SS-GATE-06: Go vet & unit tests (SSRF, Lorebook, SSE, Card V2 PNG, Summary)
check('SS-GATE-06', 'Go 静态检查与单元测试', () => {
  execSync('go vet ./... && go test ./...', { cwd: root, stdio: 'pipe' });
  return 'go vet & go test PASS';
});

console.log(`\n=== story-studio 回归门禁汇总: ${6 - failures.length}/6 PASS ===`);
if (failures.length > 0) process.exit(1);
