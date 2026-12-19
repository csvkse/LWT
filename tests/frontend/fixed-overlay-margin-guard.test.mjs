import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(__dirname, '../../src/LinuxWebTool.WebHost/wwwroot/app');
const foundationsCssPath = path.join(appDir, 'design-system/foundations.css');

function walkJsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'vendor') continue;
      walkJsFiles(full, out);
    } else if (entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

function inspectFixedOverlayClasses(source) {
  const issues = [];
  for (const match of source.matchAll(/class\s*=\s*["']([^"']*)["']/g)) {
    const cls = match[1];
    if (!/\bfixed\b/.test(cls) || !/\binset-0\b/.test(cls)) continue;

    if (/(?:^|\s)!?-?m(?:[trblxy])?-(?!0(?:\s|$))[^\s]+/.test(cls)) {
      issues.push(`fixed inset-0 覆盖层禁止声明非零外边距类: "${cls}"`);
    }
    if (!/\bz-(?:overlay|dropdown|modal|sheet|toast|command)\b/.test(cls)) {
      issues.push(`fixed inset-0 覆盖层必须声明有效海拔类 (z-overlay..z-command): "${cls}"`);
    }
  }
  return issues;
}

test('FIXED-OVERLAY-01: foundations.css 必须声明 .fixed.inset-0 { margin: 0 !important; } 免疫父级 space-y/space-x 偏移', () => {
  const css = fs.readFileSync(foundationsCssPath, 'utf8');
  assert.match(
    css,
    /\.fixed\.inset-0\s*\{[^}]*margin\s*:\s*0\s*!important\s*;/s,
    'foundations.css 缺少 .fixed.inset-0 { margin: 0 !important; } 防偏移兜底规则',
  );
});

test('FIXED-OVERLAY-02: 全站所有 fixed inset-0 弹窗/抽屉/全屏层不得声明非零 margin 且必须声明有效 z-index', () => {
  const files = walkJsFiles(appDir);
  let checkedCount = 0;
  const allIssues = [];

  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    const rel = path.relative(appDir, file).replace(/\\/g, '/');
    for (const match of source.matchAll(/class\s*=\s*["']([^"']*)["']/g)) {
      if (/\bfixed\b/.test(match[1]) && /\binset-0\b/.test(match[1])) {
        checkedCount++;
      }
    }
    for (const issue of inspectFixedOverlayClasses(source)) {
      allIssues.push(`${rel}: ${issue}`);
    }
  }

  assert.ok(checkedCount >= 50, `预期扫描到至少 50 处 fixed inset-0 覆盖层，实际仅找到 ${checkedCount} 处`);
  assert.deepEqual(allIssues, []);
});

test('FIXED-OVERLAY-03: 校验器能够准确拦截违规的非零 margin 或缺失海拔类的覆盖层', () => {
  const badMargin = '<div class="fixed inset-0 mt-4 z-modal bg-scrim-strong"></div>';
  const badZ = '<div class="fixed inset-0 bg-scrim-strong"></div>';
  const good = '<div class="fixed inset-0 !m-0 z-modal bg-scrim-strong"></div>';

  assert.equal(inspectFixedOverlayClasses(badMargin).length, 1);
  assert.equal(inspectFixedOverlayClasses(badZ).length, 1);
  assert.equal(inspectFixedOverlayClasses(good).length, 0);
});

test('FULLSCREEN-SCROLL-LOCK-01: foundations.css 必须声明 html:has([data-fullscreen-overlay="true"]) 锁定宿主滚动条', () => {
  const css = fs.readFileSync(foundationsCssPath, 'utf8');
  assert.match(
    css,
    /html:has\(\[data-fullscreen-overlay="true"\]\)[^{]*\{[^}]*overflow\s*:\s*hidden\s*!important\s*;[^}]*scrollbar-gutter\s*:\s*auto\s*!important\s*;/s,
    'foundations.css 缺少全屏独占模式锁定宿主滚动条与滚动槽的规则',
  );
});

test('FULLSCREEN-SCROLL-LOCK-02: 全站所有具备全屏模式的视图/组件必须绑定 data-fullscreen-overlay', () => {
  const files = walkJsFiles(appDir);
  const fullscreenFiles = [];
  const missingLock = [];

  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    if (/\bisFullscreen\b/.test(source) && /\bfixed\b/.test(source) && /\binset-0\b/.test(source)) {
      const rel = path.relative(appDir, file).replace(/\\/g, '/');
      fullscreenFiles.push(rel);
      if (!/data-fullscreen-overlay/.test(source)) {
        missingLock.push(rel);
      }
    }
  }

  assert.ok(fullscreenFiles.length >= 2, `预期扫描到至少 2 个全屏视图/组件，实际为 ${fullscreenFiles.length}`);
  assert.deepEqual(
    missingLock,
    [],
    `以下全屏组件未绑定 data-fullscreen-overlay，全屏时会露出宿主右侧全局滚动条: ${missingLock.join(', ')}`,
  );
});

test('PLUGIN-DIALOG-LAYER-01: 插件弹窗/抽屉海拔不得低于 z-sheet 且 PluginConfigDrawer 必须 Teleport 到 body 并显式恢复 pointer-events', () => {
  const pluginsDir = path.join(appDir, 'components/plugins');
  const violations = [];
  for (const file of fs.readdirSync(pluginsDir).filter((f) => f.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(pluginsDir, file), 'utf8');
    for (const tag of src.matchAll(/<div\b[^>]*role="dialog"[^>]*>/gi)) {
      if (/\bz-(?:overlay|dropdown)\b/.test(tag[0])) {
        violations.push(`${file}: role="dialog" 海拔过低（不得使用 z-overlay/z-dropdown，会被悬浮坞 81 遮挡）`);
      }
    }
  }
  assert.deepEqual(violations, []);

  const configDrawer = fs.readFileSync(path.join(pluginsDir, 'PluginConfigDrawer.js'), 'utf8');
  assert.match(configDrawer, /<Teleport\s+to="body">/i, 'PluginConfigDrawer 必须 Teleport 到 body，避免陷入 WorkbenchView z-modal 堆叠上下文');
  assert.match(configDrawer, /\bz-sheet\b/, 'PluginConfigDrawer 必须使用 z-sheet (85) 高于工作台悬浮坞 (81)');
  assert.match(configDrawer, /\bpointer-events-auto\b/, 'PluginConfigDrawer 必须显式声明 pointer-events-auto，免疫父级 pointer-events-none');
});
