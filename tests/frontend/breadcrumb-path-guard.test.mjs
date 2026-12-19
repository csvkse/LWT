import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  buildFileBreadcrumbs,
  normalizeBrowsePath,
  shouldShowBreadcrumbSeparator,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/filePaths.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const appRoot = path.resolve(__dirname, '../../src/LinuxWebTool.WebHost/wwwroot/app');
const require = createRequire(import.meta.url);
const vue = require('../../src/LinuxWebTool.WebHost/wwwroot/app/vendor/vue.esm-browser.prod.js');

function renderBreadcrumbText(breadcrumbs) {
  const tokens = [];
  for (let i = 0; i < breadcrumbs.length; i += 1) {
    if (shouldShowBreadcrumbSeparator(breadcrumbs, i)) tokens.push('/');
    tokens.push(breadcrumbs[i].name);
  }
  return tokens.join(' ');
}

function scanBreadcrumbSeparatorViolations(file, source) {
  const violations = [];
  const tplStart = source.indexOf('template:');
  if (tplStart === -1) return violations;
  const tpl = source.slice(tplStart);
  const usesFileBreadcrumbs = /\b(?:buildFileBreadcrumbs|siteBreadcrumbs)\b/.test(source);
  const loopRe = /<(template|button|div|li|span)\b[^>]*v-for="[^"]*\b(?:crumb|seg)\b[^"]*\bin\s+(breadcrumbs|breadcrumbSegments|crumbs)\b[^"]*"[^>]*>([\s\S]*?)<\/\1>/gi;
  let match;
  while ((match = loopRe.exec(tpl))) {
    const body = match[3];
    const spanRe = /<span\b([^>]*)>\s*\/\s*<\/span>/gi;
    let span;
    while ((span = spanRe.exec(body))) {
      const attrs = span[1];
      const vIf = attrs.match(/\bv-if="([^"]+)"/);
      if (!vIf) {
        violations.push(`${file}: 面包屑分隔符 "/" 缺少 v-if 守卫（根目录会渲染双斜杠 "/ /"）`);
        continue;
      }
      const cond = vIf[1];
      if (usesFileBreadcrumbs && !/\bshouldShowBreadcrumbSeparator\s*\(/.test(cond) && !/\.name\s*!==\s*'\/'|\.endsWith\(\s*'\/'\s*\)/.test(cond)) {
        violations.push(`${file}: 使用 buildFileBreadcrumbs 的面包屑分隔符不能只判断 "${cond}"（根节点 "/" 后会渲染双斜杠）`);
      }
    }
  }
  return violations;
}

async function listJsFiles(dir, out = []) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'vendor' || entry.name === 'node_modules') continue;
      await listJsFiles(full, out);
    } else if (entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

test('BREADCRUMB-01: shouldShowBreadcrumbSeparator prevents duplicate slashes on Unix, Windows, and UNC paths', () => {
  const cases = [
    ['/', '/'],
    ['/app', '/ app'],
    ['/app/data', '/ app / data'],
    ['/data/lwt/works/', '/ data / lwt / works'],
    ['//app//data', '/ app / data'],
    ['C:/', '磁盘 / C:/'],
    ['C:/Users/foo', '磁盘 / C:/ Users / foo'],
    ['//server/share/dir', '磁盘 / //server/share/ dir'],
  ];
  for (const [input, expected] of cases) {
    const crumbs = buildFileBreadcrumbs(input);
    const rendered = renderBreadcrumbText(crumbs);
    assert.equal(rendered, expected, `unexpected breadcrumb rendering for ${input}`);
    for (let i = 1; i < crumbs.length; i += 1) {
      if (String(crumbs[i - 1].name).endsWith('/')) {
        assert.equal(
          shouldShowBreadcrumbSeparator(crumbs, i),
          false,
          `separator must not follow trailing-slash crumb "${crumbs[i - 1].name}" for ${input}`,
        );
      }
    }
  }
});

test('BREADCRUMB-02: normalizeBrowsePath cleans redundant slashes while preserving roots', () => {
  assert.equal(normalizeBrowsePath(''), '/');
  assert.equal(normalizeBrowsePath('   '), '/');
  assert.equal(normalizeBrowsePath('/'), '/');
  assert.equal(normalizeBrowsePath('///app//data///'), '/app/data');
  assert.equal(normalizeBrowsePath('var/log/'), '/var/log');
  assert.equal(normalizeBrowsePath('C:\\'), 'C:/');
  assert.equal(normalizeBrowsePath('C:\\Users\\demo\\'), 'C:/Users/demo');
  assert.equal(normalizeBrowsePath('\\\\server\\share\\folder\\'), '//server/share/folder');
  assert.equal(normalizeBrowsePath('//server/share'), '//server/share/');
});

test('BREADCRUMB-03: no view, component, or assistant module renders unguarded breadcrumb "/" separators', async () => {
  const dirs = ['views', 'components', 'assistant'].map((name) => path.join(appRoot, name));
  const violations = [];
  for (const dir of dirs) {
    for (const file of await listJsFiles(dir)) {
      const rel = path.relative(appRoot, file).replace(/\\/g, '/');
      const src = await fs.readFile(file, 'utf8');
      violations.push(...scanBreadcrumbSeparatorViolations(rel, src));
    }
  }
  assert.deepEqual(violations, []);
});

test('BREADCRUMB-04: FilePicker matches FilesView path UX without duplicate header path', async () => {
  const filePickerSrc = await fs.readFile(path.join(appRoot, 'components/FilePicker.js'), 'utf8');
  const assistantPickerSrc = await fs.readFile(path.join(appRoot, 'assistant/AssistantSiteFilePicker.js'), 'utf8');
  const filesViewSrc = await fs.readFile(path.join(appRoot, 'views/FilesView.js'), 'utf8');

  for (const [name, src] of [
    ['components/FilePicker.js', filePickerSrc],
    ['assistant/AssistantSiteFilePicker.js', assistantPickerSrc],
    ['views/FilesView.js', filesViewSrc],
  ]) {
    assert.match(src, /shouldShowBreadcrumbSeparator\(/, `${name} must use shouldShowBreadcrumbSeparator`);
  }

  // FilePicker 头部不再重复展示 currentPath（统一收敛到下方交互式面包屑栏）
  const headerBlock = filePickerSrc.match(/<h3[\s\S]*?<button[^>]*aria-label="关闭"/)?.[0] || '';
  assert.ok(headerBlock.length > 0, 'FilePicker header block must exist');
  assert.doesNotMatch(headerBlock, /\{\{\s*currentPath\s*\}\}/, 'FilePicker header must not duplicate currentPath');

  assert.match(filePickerSrc, /goHome\(\)/);
  assert.match(filePickerSrc, /:disabled="isRoot \|\| loading"/);
  assert.match(filePickerSrc, /startEditPath\(\)/);
  assert.match(filePickerSrc, /submitPathInput\(\)/);
  assert.match(filePickerSrc, /cancelEditPath\(\)/);
  assert.match(filePickerSrc, /aria-label="路径面包屑"/);
});

async function loadFilePickerModule(httpImpl) {
  const source = await fs.readFile(path.join(appRoot, 'components/FilePicker.js'), 'utf8');
  const context = vm.createContext({ console });
  const module = new vm.SourceTextModule(source, { context });
  const deps = {
    vue: {
      computed: vue.computed,
      defineComponent: (opts) => opts,
      nextTick: async () => {},
      onMounted: () => {},
      ref: vue.ref,
      watch: vue.watch,
    },
    '../api/client.js': { http: httpImpl },
    '../config.js': { API: { files: { list: '/Files' }, services: { environment: '/Services/Environment' } } },
    '../store/toast.js': { toast: { success() {}, error() {}, info() {} } },
    '../utils/filePaths.js': {
      buildFileBreadcrumbs,
      inferExcludeRuleOptions: () => ({ options: [] }),
      normalizeBrowsePath,
      shouldShowBreadcrumbSeparator,
    },
    '../utils/format.js': {
      formatBytes: (n) => `${n} B`,
      formatTime: (t) => String(t || ''),
    },
    './AppIcon.js': { default: { name: 'AppIcon' } },
  };
  await module.link((spec) => {
    const exports = deps[spec];
    assert.ok(exports, `unexpected import in FilePicker.js: ${spec}`);
    return new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [k, v] of Object.entries(exports)) this.setExport(k, v);
    }, { context });
  });
  await module.evaluate();
  return module.namespace.default;
}

test('BREADCRUMB-05: FilePicker normalizes paths, handles virtualRoot, avoids duplicate open loads, and supports direct path edit', async () => {
  const calls = [];
  const comp = await loadFilePickerModule(async (_url, opts) => {
    const requested = opts?.params?.path ?? '/';
    calls.push(requested);
    if (requested === '/__virtual__') {
      return { ok: true, data: { path: '/', isVirtualRoot: true, entries: [] } };
    }
    return { ok: true, data: { path: requested, isVirtualRoot: false, entries: [] } };
  });

  const props = vue.reactive({
    show: false,
    mode: 'folder',
    startPath: '//data//lwt///',
    basePath: '',
    title: '选择目标文件夹',
    target: 'container',
    allowTargetSwitch: true,
    closeOnBackdrop: true,
  });
  const ctx = comp.setup(props, { emit() {} });

  // 同时更新 startPath 和 show（模拟 BackupSyncView.openPickerFor）仅触发一次 load
  props.startPath = '/data/lwt/';
  props.show = true;
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls, ['/data/lwt']);
  assert.equal(ctx.isRoot.value, false);
  assert.equal(renderBreadcrumbText(ctx.breadcrumbs.value), '/ data / lwt');

  // 手动输入规范化路径并提交
  ctx.startEditPath();
  assert.equal(ctx.editingPath.value, true);
  assert.equal(ctx.pathInput.value, '/data/lwt');
  ctx.pathInput.value = '  //etc//nginx/  ';
  await ctx.submitPathInput();
  assert.equal(ctx.editingPath.value, false);
  assert.equal(ctx.currentPath.value, '/etc/nginx');
  assert.equal(renderBreadcrumbText(ctx.breadcrumbs.value), '/ etc / nginx');

  // goHome 回到根目录且 isRoot=true，渲染单个 "/"
  ctx.goHome();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctx.currentPath.value, '/');
  assert.equal(ctx.isRoot.value, true);
  assert.equal(renderBreadcrumbText(ctx.breadcrumbs.value), '/');

  // virtualRoot 根节点标签显示为 "磁盘"
  await ctx.load('/__virtual__');
  assert.equal(ctx.virtualRoot.value, true);
  assert.equal(ctx.breadcrumbs.value[0].name, '磁盘');
});

test('BREADCRUMB-06: edit-path button stays outside overflow-x-auto breadcrumb scroller and embed=1 survives navigation', async () => {
  const filesViewSrc = await fs.readFile(path.join(appRoot, 'views/FilesView.js'), 'utf8');
  const filePickerSrc = await fs.readFile(path.join(appRoot, 'components/FilePicker.js'), 'utf8');
  const terminalViewSrc = await fs.readFile(path.join(appRoot, 'views/TerminalView.js'), 'utf8');

  for (const [name, src] of [
    ['views/FilesView.js', filesViewSrc],
    ['components/FilePicker.js', filePickerSrc],
  ]) {
    const scrollers = [...src.matchAll(/<div\b[^>]*overflow-x-auto[^>]*>([\s\S]*?)<\/div>/gi)];
    for (const m of scrollers) {
      if (m[1].includes('breadcrumbs')) {
        assert.doesNotMatch(
          m[1],
          /aria-label="手动输入路径"/,
          `${name}: 编辑路径按钮不得放在 overflow-x-auto 面包屑滚动容器内，避免长路径时被裁切遮挡`,
        );
      }
    }
  }

  assert.match(filesViewSrc, /if\s*\(route\.query\?\.embed\s*===\s*'1'\)\s*query\.embed\s*=\s*'1'/, 'FilesView must preserve embed=1 on route navigation');
  assert.match(terminalViewSrc, /if\s*\(route\.query\?\.embed\s*===\s*'1'\)\s*query\.embed\s*=\s*'1'/, 'TerminalView must preserve embed=1 when jumping to Files');
});
