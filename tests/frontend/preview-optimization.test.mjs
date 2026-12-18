import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';
import {
  computed,
  defineComponent,
  nextTick,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
  watch,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/vendor/vue.esm-browser.prod.js';
import * as previewTypes from '../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/previewTypes.js';
import * as csvCore from '../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/csvCore.js';
import { escapeHtml, renderMarkdown, sanitizeUrl } from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/markdown.js';

const APP_ROOT = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/', import.meta.url);
const appUrl = (rel) => new URL(rel, APP_ROOT);

function syntheticModule(name, values, context) {
  return new vm.SyntheticModule(Object.keys(values), function () {
    for (const [key, value] of Object.entries(values)) this.setExport(key, value);
  }, { identifier: name, context });
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

async function readApp(rel) {
  return readFile(appUrl(rel), 'utf8');
}

function createBrowserEnv() {
  const winListeners = new Map();
  const docListeners = new Map();
  const track = (map, type, fn, add) => {
    if (!map.has(type)) map.set(type, new Set());
    if (add) map.get(type).add(fn);
    else map.get(type).delete(fn);
  };
  const history = {
    state: {}, pushed: [], backCalls: 0,
    pushState(state) { this.state = state; this.pushed.push(state); },
    back() { this.backCalls += 1; this.state = {}; },
  };
  const win = {
    history,
    addEventListener(type, fn) { track(winListeners, type, fn, true); },
    removeEventListener(type, fn) { track(winListeners, type, fn, false); },
    dispatch(type, event = {}) { for (const fn of [...(winListeners.get(type) || [])]) fn(event); },
  };
  const doc = {
    activeElement: null,
    addEventListener(type, fn) { track(docListeners, type, fn, true); },
    removeEventListener(type, fn) { track(docListeners, type, fn, false); },
  };
  return { win, doc, winListeners, docListeners, history };
}

function makeStubLoader(context) {
  return (name) => syntheticModule(name, {
    default: defineComponent({ name, template: '<div></div>' }),
  }, context);
}

function createVueModule(context, hooks) {
  return syntheticModule('vue', {
    computed, defineComponent: (value) => value, nextTick, reactive, ref, watch,
    onBeforeUnmount: (fn) => hooks.unmounted.push(fn),
    onMounted: (fn) => hooks.mounted.push(fn),
  }, context);
}

test('PREVIEW-OPT-01: CSS 预览工具栏契约统一 36px 且无 44px 顶高，模板无 h-8 leading-none 手写', async () => {
  const css = await readApp('design-system/components.css');
  const primitive = await readApp('design-system/tokens.primitive.css');
  assert.match(primitive, /--control-md:\s*36px/);
  assert.match(primitive, /--mobile-control-h:\s*36px/);
  const start = css.indexOf('.preview-toolbar {');
  assert.ok(start >= 0, '缺少 .preview-toolbar 契约');
  const block = css.slice(start, css.indexOf('.workspace-tray-overlay', start));
  assert.match(block, /\.preview-toolbar \.btn[\s\S]*?height:\s*var\(--control-md\)/);
  assert.match(block, /\.preview-toolbar \.input\.hit-target[\s\S]*?height:\s*var\(--control-md\)/);
  assert.match(block, /\.preview-icon-btn[\s\S]*?width:\s*var\(--control-md\)/);
  assert.match(block, /\.preview-toolbar \.preview-select/);
  assert.match(block, /@media \(max-width: 767px\)[\s\S]*?height:\s*var\(--mobile-control-h\)/);
  assert.match(block, /\.preview-toolbar \.btn\.hit-target[\s\S]*?height:\s*var\(--mobile-control-h\)/);
  assert.match(block, /\.preview-toolbar \.input\.hit-target[\s\S]*?height:\s*var\(--mobile-control-h\)/);
  assert.match(block, /\.preview-toolbar \.preview-icon-btn[\s\S]*?height:\s*var\(--mobile-control-h\)/);
  assert.doesNotMatch(block, /44px/, '预览工具栏契约不得出现 44px 顶高');

  const templates = [
    'components/FilePreviewModal.js',
    'components/preview/TextPreviewPane.js',
    'components/preview/EpubPreviewPane.js',
    'components/preview/ArchivePreviewPane.js',
    'components/preview/CsvPreviewPane.js',
    'components/preview/ImagePreviewPane.js',
    'components/preview/PdfPreviewPane.js',
    'components/preview/AudioPreviewPane.js',
    'components/preview/VideoPlayerPane.js',
    'components/preview/PreviewFileNav.js',
    'components/preview/PreviewInfoDrawer.js',
  ];
  for (const rel of templates) {
    const source = await readApp(rel);
    assert.doesNotMatch(source, /h-8\s+leading-none/, `${rel} 不应手写 h-8 leading-none`);
  }
  const modalSource = await readApp('components/FilePreviewModal.js');
  assert.ok(modalSource.split(/\r?\n/).length <= 320, 'FilePreviewModal.js 应保持 ≤320 行');
});

test('PREVIEW-OPT-02: previewTypes 模式能力过滤矩阵', () => {
  const cases = [
    ['/files/photo.jpg', ['auto', 'media', 'hex'], 'media'],
    ['/files/clip.mp4', ['auto', 'media', 'hex'], 'media'],
    ['/files/report.pdf', ['auto', 'media'], 'media'],
    ['/files/song.mp3', ['auto', 'media', 'hex'], 'media'],
    ['/files/notes.txt', ['auto', 'reader', 'text'], 'reader'],
    ['/files/readme.md', ['auto', 'markdown', 'reader', 'text', 'code'], 'markdown'],
    ['/files/data.json', ['auto', 'json', 'code', 'text'], 'json'],
    ['/files/table.csv', ['auto', 'csv', 'text', 'code'], 'csv'],
    ['/files/table.tsv', ['auto', 'csv', 'text', 'code'], 'csv'],
    ['/files/book.epub', ['auto', 'epub'], 'epub'],
    ['/files/archive.zip', ['auto', 'archive'], 'archive'],
    ['/files/archive.tar.gz', ['auto', 'archive'], 'archive'],
    ['/files/app.js', ['auto', 'code', 'text', 'reader'], 'code'],
    ['/files/unknown.bin', ['auto', 'text', 'reader', 'code', 'hex'], 'code'],
  ];
  for (const [path, modes, autoMode] of cases) {
    assert.deepEqual(previewTypes.availableModesFor(path), modes, `${path} 可用模式错误`);
    assert.equal(previewTypes.autoResolvedModeFor(path, { binary: false }), autoMode, `${path} 自动模式错误`);
  }
  assert.deepEqual(previewTypes.availableModesFor('blob.bin', { binary: true }), ['auto', 'hex', 'text']);
  assert.equal(previewTypes.autoResolvedModeFor('blob.bin', { binary: true }), 'hex');
  assert.equal(previewTypes.mediaKindOf('a.PNG'), 'image');
  assert.equal(previewTypes.extraFormatKindOf('a.TAR.GZ'), 'archive');
  assert.equal(previewTypes.requestModeFor('hex'), 'hex');
  assert.equal(previewTypes.autoModeLabel({ fileName: 'report.pdf', mode: 'media', binary: false }), 'PDF');
});

test('PREVIEW-OPT-03: csvCore 引号/换行/分隔符/截断', () => {
  const rows = csvCore.parseCsv('name,note\r\n"a,b","line1\nline2"\r\n"say ""hi""",plain\r\n');
  assert.deepEqual(rows, [['name', 'note'], ['a,b', 'line1\nline2'], ['say "hi"', 'plain']]);
  assert.equal(csvCore.detectDelimiter('a\tb\n1\t2'), '\t');
  assert.equal(csvCore.detectDelimiter('"a,b";c\nd;e'), ',');
  assert.equal(csvCore.resolveDelimiter('a;b\n1;2', ';'), ';');
  assert.equal(csvCore.resolveDelimiter('a\tb', 'tsv'), '\t');
  const parsed = csvCore.parseDelimited('a;b\n1;2\n3;4', ';');
  assert.equal(parsed.delimiter, ';');
  assert.deepEqual(parsed.rows, [['a', 'b'], ['1', '2'], ['3', '4']]);
  const big = ['h1,h2'];
  for (let i = 0; i < 520; i += 1) big.push(`${i},v${i}`);
  const preview = csvCore.buildCsvPreview(big.join('\n'));
  assert.equal(preview.header[0], 'h1');
  assert.equal(preview.body.length, 500);
  assert.equal(preview.truncated, true);
  assert.equal(preview.sourceTruncated, true);
  assert.equal(preview.totalRows, 520);
  const filtered = csvCore.buildCsvPreview('a,b\nx,1\ny,2\nz,3', { query: 'y 2' });
  assert.equal(filtered.filteredBody.length, 1);
  assert.equal(filtered.truncated, false);
});

test('PREVIEW-OPT-04: markdown 安全渲染与 XSS 拦截', () => {
  assert.equal(escapeHtml('<img src=x onerror=1>&"\''), '&lt;img src=x onerror=1&gt;&amp;&quot;&#39;');
  const scriptHtml = renderMarkdown('<script>alert(1)</script>\n\nhello <b>raw</b>');
  assert.doesNotMatch(scriptHtml, /<script/i);
  assert.doesNotMatch(scriptHtml, /<b>raw<\/b>/);
  assert.match(scriptHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  const xss = renderMarkdown('[click](javascript:alert(1)) [data](data:text/html;base64,PHNjcmlwdD4=)');
  assert.doesNotMatch(xss, /javascript:/i);
  assert.doesNotMatch(xss, /data:text\/html/i);
  assert.doesNotMatch(xss, /<a\b/);
  assert.match(xss, /click/);
  const safe = renderMarkdown('[docs](https://example.com/a)\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n```js\nconst x = 1 < 2;\n```');
  assert.match(safe, /href="https:\/\/example\.com\/a"/);
  assert.match(safe, /rel="noopener noreferrer"/);
  assert.match(safe, /<table/);
  assert.match(safe, /<th[^>]*>a<\/th>/);
  assert.match(safe, /<code class="language-js">const x = 1 &lt; 2;<\/code>/);
  assert.equal(sanitizeUrl('java\nscript:alert(1)'), '');
  assert.equal(sanitizeUrl('/files/a.txt'), '/files/a.txt');
  assert.equal(sanitizeUrl('//evil.example/x'), '');
  const quote = renderMarkdown('> quoted **bold**\n\n- one\n- two\n\n1. first\n2. second');
  assert.match(quote, /<blockquote/);
  assert.match(quote, /<strong>bold<\/strong>/);
  assert.match(quote, /<ul/);
  assert.match(quote, /<ol/);
});

 async function loadTextPane(props) {
  const source = await readApp('components/preview/TextPreviewPane.js');
  const env = createBrowserEnv();
  const hooks = { mounted: [], unmounted: [] };
  const context = vm.createContext({ window: env.win, document: env.doc, console, setTimeout, clearTimeout });
  const vue = createVueModule(context, hooks);
  const client = syntheticModule('client', { readUiStorage: (_k, fb = null) => fb, writeUiStorage: () => true }, context);
  const toastMod = syntheticModule('toast', { toast: { success() {}, error() {} } }, context);
  const mdMod = syntheticModule('markdown', { escapeHtml, copyToClipboard: async () => true }, context);
  const stub = makeStubLoader(context);
  const coreMod = new vm.SourceTextModule(await readApp('components/preview/txtReaderCore.js'), { context, identifier: 'txtReaderCore' });
  await coreMod.link(() => { throw new Error('unexpected txtReaderCore import'); });
  await coreMod.evaluate();
  const mod = new vm.SourceTextModule(source, { context, identifier: 'TextPreviewPane' });
  await mod.link((specifier) => {
    if (specifier === 'vue') return vue;
    if (specifier === '../../api/client.js') return client;
    if (specifier === '../../store/toast.js') return toastMod;
    if (specifier === '../../utils/markdown.js') return mdMod;
    if (specifier === '../AppIcon.js') return stub('AppIcon');
    if (specifier === '../EmptyState.js') return stub('EmptyState');
    if (specifier === './txtReaderCore.js') return coreMod;
    throw new Error(`unexpected TextPreviewPane import: ${specifier}`);
  });
  await mod.evaluate();
  const reactiveProps = reactive({ mode: 'reader', content: '', loading: false, encoding: 'auto', encodingLabel: '', ...props });
  const state = mod.namespace.default.setup(reactiveProps, { emit() {} });
  hooks.mounted.forEach((fn) => fn());
  return { source, state, props: reactiveProps, hooks };
}

test('PREVIEW-OPT-05: TextPreviewPane 实体安全高亮（搜索 amp 不破坏 &amp;）', async () => {
  const pane = await loadTextPane({ content: 'a & b amp c <tag>' });
  try {
    pane.state.query.value = 'amp';
    assert.equal(pane.state.matchCount.value, 1);
    assert.equal(
      pane.state.highlighted.value,
      'a &amp; b <mark class="bg-action/20 text-action-soft rounded px-0.5">amp</mark> c &lt;tag&gt;',
    );
    assert.doesNotMatch(pane.state.highlighted.value, /&<mark>/);
    assert.doesNotMatch(pane.state.highlighted.value, /<tag>/);
    pane.state.query.value = '<b>';
    assert.equal(pane.state.highlighted.value.includes('<b>'), false, '搜索词必须转义后再高亮');
    assert.match(pane.source, /highlightSegments\(props\.content, query\.value\)/);
  } finally {
    pane.hooks.unmounted.forEach((fn) => fn());
  }
});

test('PREVIEW-OPT-06: ArchivePreviewPane 条目预览/下载按钮与 Esc 关闭层级', async () => {
  const source = await readApp('components/preview/ArchivePreviewPane.js');
  assert.match(source, /API\.files\.archiveEntry/);
  assert.match(source, /httpDownload/);
  assert.match(source, /download: true/);
  assert.doesNotMatch(source, /buildAuthorizedUrl/);
  assert.match(source, /data-testid="archive-entry-preview"/);
  assert.match(source, /data-testid="archive-entry-binary"/);
  assert.match(source, /entryData\.truncated/);
  assert.match(source, /downloadEntry\(row\)/);
  assert.match(source, /previewEntry\(row\)/);
  assert.doesNotMatch(source, /\bfetch\s*\(/);
  assert.match(source, /stopImmediatePropagation/);
  assert.match(source, /event\.key === 'Escape'/);
  assert.match(source, /closePreviewEntry\(true\)/);

  const env = createBrowserEnv();
  const hooks = { mounted: [], unmounted: [] };
  const requests = [];
  const context = vm.createContext({ window: env.win, document: env.doc, console, setTimeout, clearTimeout });
  const vue = createVueModule(context, hooks);
  const client = syntheticModule('client', {
    http: async (url, init) => {
      requests.push({ url, init });
      if (url.includes('ArchiveEntry')) {
        return { ok: true, data: { entryPath: init.params.entry, size: 5, isBinary: false, truncated: false, content: 'hello' } };
      }
      return { ok: true, data: { format: 'zip', totalEntries: 2, truncated: false, entries: [
        { path: 'dir', isDirectory: true, size: 0 },
        { path: 'a.txt', isDirectory: false, size: 5 },
      ] } };
    },
    httpDownload: async (url, init) => { requests.push({ url, init }); return { ok: true }; },
  }, context);
  const api = syntheticModule('config', {
    API: { files: { archive: '/api/Files/Archive', archiveEntry: '/api/Files/ArchiveEntry' } },
  }, context);
  const formatMod = syntheticModule('format', {
    formatBytes: (value) => `${value} B`,
    formatTime: () => '2026-01-01 00:00:00',
  }, context);
  const toastMod = syntheticModule('toast', {
    toast: { success() {}, error() {} },
  }, context);
  const stub = makeStubLoader(context);
  const mod = new vm.SourceTextModule(source, { context, identifier: 'ArchivePreviewPane' });
  await mod.link((specifier) => {
    if (specifier === 'vue') return vue;
    if (specifier === '../../api/client.js') return client;
    if (specifier === '../../config.js') return api;
    if (specifier === '../../utils/format.js') return formatMod;
    if (specifier === '../../store/toast.js') return toastMod;
    if (specifier === '../AppIcon.js') return stub('AppIcon');
    if (specifier === '../EmptyState.js') return stub('EmptyState');
    throw new Error(`unexpected ArchivePreviewPane import: ${specifier}`);
  });
  await mod.evaluate();
  const props = reactive({ filePath: '/tmp/a.zip', target: 'container' });
  const state = mod.namespace.default.setup(props, { emit() {} });
  hooks.mounted.forEach((fn) => fn());
  try {
    await flush();
    assert.equal(state.entries.value.length, 2);
    assert.equal(state.entries.value[0].isDirectory, true);
    assert.equal(state.entries.value[1].isDirectory, false);

    await state.previewEntry(state.entries.value[1]);
    assert.equal(requests.filter((r) => r.url.includes('ArchiveEntry')).length, 1);
    assert.equal(state.activeEntry.value.path, 'a.txt');
    assert.equal(state.entryData.value.content, 'hello');
    assert.equal(state.entryLoading.value, false);

    let stopped = false;
    let prevented = false;
    state.onWindowKeydown({
      key: 'Escape',
      preventDefault() { prevented = true; },
      stopPropagation() { stopped = true; },
      stopImmediatePropagation() { stopped = true; },
    });
    assert.equal(state.activeEntry.value, null, 'Esc 应关闭条目预览抽屉');
    assert.equal(stopped, true, 'Esc 应阻止冒泡避免关闭外层预览弹窗');
    assert.equal(prevented, true);
    state.onWindowKeydown({ key: 'Escape' });
    assert.equal(state.activeEntry.value, null);
  } finally {
    hooks.unmounted.forEach((fn) => fn());
    assert.equal((env.winListeners.get('keydown') || new Set()).size, 0, '卸载后应移除键盘监听');
  }
});

test('PREVIEW-OPT-07: 视频/音频降级面板转码联动与 AudioPreviewPane 焦点契约', async () => {
  const videoSource = await readApp('components/preview/VideoPlayerPane.js');
  const mediaSource = await readApp('components/preview/MediaPreviewPane.js');
  const audioSource = await readApp('components/preview/AudioPreviewPane.js');
  const modalSource = await readApp('components/FilePreviewModal.js');
  const filesSource = await readApp('views/FilesView.js');
  const transcodeSource = await readApp('views/TranscodeView.js');

  assert.match(videoSource, /emits: \['download', 'select-entry', 'transcode'\]/);
  assert.match(videoSource, /data-testid="video-transcode"/);
  assert.match(videoSource, /data-testid="video-transcode-failed"/);
  assert.ok((videoSource.match(/前往转码/g) || []).length >= 2);
  assert.match(mediaSource, /@transcode="\$emit\('transcode'\)"/);
  assert.match(mediaSource, /action-label="前往转码"/);
  assert.match(modalSource, /@transcode="\$emit\('transcode', entry\)"/);
  assert.match(modalSource, /emits: \['close', 'saved', 'download', 'select-entry', 'transcode'\]/);
  assert.match(filesSource, /@transcode="onPreviewTranscode\(\$event\)"/);
  assert.match(filesSource, /router\.push\(\{ path: '\/transcode'/);
  assert.match(transcodeSource, /route\.query\?\.path/);
  assert.match(transcodeSource, /submitForm\.sourcePath = initialPath/);

  // AudioPreviewPane 按钮全部带 44px 触控热区和 aria-label，且不自行劫持 Esc。
  const buttons = [...audioSource.matchAll(/<button\b[^>]*>/g)].map((m) => m[0]);
  assert.ok(buttons.length >= 4);
  for (const tag of buttons) {
    assert.match(tag, /class="[^"]*\bhit-target\b/, `音频按钮缺少 hit-target: ${tag}`);
    assert.match(tag, /aria-label=/, `音频按钮缺少 aria-label: ${tag}`);
  }
  assert.doesNotMatch(audioSource, /Escape/, '音频面板不应劫持 Esc 关闭层级');
  assert.match(audioSource, /data-testid="audio-controls"/);
  assert.match(audioSource, /preview-toolbar/);
});

test('PREVIEW-OPT-09: PreviewInfoDrawer 文件信息面板焦点/复制/Esc 层级', async () => {
  const source = await readApp('components/preview/PreviewInfoDrawer.js');
  assert.match(source, /data-testid="preview-info-toggle"/);
  assert.match(source, /id="preview-info-drawer"/);
  assert.match(source, /aria-label="复制完整路径"/);
  assert.match(source, /preview-info-path/);
  assert.match(source, /<Teleport to="body">/);
  const env = createBrowserEnv();
  const hooks = { mounted: [], unmounted: [] };
  const copied = [];
  const toasts = [];
  const context = vm.createContext({ window: env.win, document: env.doc, console, setTimeout, clearTimeout });
  const vue = createVueModule(context, hooks);
  const mdMod = syntheticModule('markdown', { copyToClipboard: async (text) => { copied.push(text); return true; } }, context);
  const formatMod = syntheticModule('format', {
    formatBytes: (value) => `${value} B`,
    formatTime: () => '2026-01-01 00:00:00',
  }, context);
  const toastMod = syntheticModule('toast', {
    toast: { success: (m) => toasts.push(['success', m]), error: (m) => toasts.push(['error', m]) },
  }, context);
  const stub = makeStubLoader(context);
  const mod = new vm.SourceTextModule(source, { context, identifier: 'PreviewInfoDrawer' });
  await mod.link((specifier) => {
    if (specifier === 'vue') return vue;
    if (specifier === '../../utils/markdown.js') return mdMod;
    if (specifier === '../../utils/format.js') return formatMod;
    if (specifier === '../../store/toast.js') return toastMod;
    if (specifier === '../AppIcon.js') return stub('AppIcon');
    throw new Error(`unexpected PreviewInfoDrawer import: ${specifier}`);
  });
  await mod.evaluate();
  const props = reactive({
    entry: { name: 'a.txt', path: '/docs/a.txt', size: 2048, modified: '2026-01-01T00:00:00Z', mode: '0644', extension: '.txt' },
    filePath: '/docs/a.txt', target: 'container', isReadOnly: true, mode: 'reader', modeLabel: '阅读',
  });
  const state = mod.namespace.default.setup(props, { emit() {} });
  hooks.mounted.forEach((fn) => fn());
  try {
    assert.equal(state.fileName.value, 'a.txt');
    assert.equal(state.pathText.value, '/docs/a.txt');
    assert.equal(state.sizeText.value, '2048 B');
    assert.match(state.permissionText.value, /只读 \(RO\)/);
    assert.match(state.permissionText.value, /0644/);
    assert.equal(state.mimeText.value, 'text/plain');
    assert.match(state.modeText.value, /阅读/);

    state.closeRef.value = { focus() { this.focused = true; } };
    await state.toggleOpen();
    assert.equal(state.open.value, true);
    assert.equal(state.closeRef.value.focused, true, '打开信息面板应聚焦关闭按钮');
    await state.copyPath();
    assert.deepEqual(copied, ['/docs/a.txt']);
    assert.equal(state.copied.value, true);

    let stopped = false;
    state.onWindowKeydown({
      key: 'Escape',
      preventDefault() {},
      stopPropagation() { stopped = true; },
      stopImmediatePropagation() { stopped = true; },
    });
    assert.equal(state.open.value, false, 'Esc 应优先关闭信息抽屉');
    assert.equal(stopped, true, 'Esc 不得冒泡关闭外层预览弹窗');

    await state.toggleOpen();
    assert.equal(state.open.value, true);
    const only = { focus() { this.focused = true; } };
    state.drawerRef.value = { querySelectorAll: () => [only] };
    env.doc.activeElement = null;
    const tabEvent = { key: 'Tab', shiftKey: false, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} };
    state.onDrawerKeydown(tabEvent);
    assert.equal(only.focused, true, '抽屉内 Tab 应循环回可聚焦项');
    const typing = { tagName: 'INPUT', isContentEditable: false };
    env.doc.activeElement = typing;
    state.closeDrawer(false);
    state.onWindowKeydown({ key: 'i' });
    assert.equal(state.open.value, false, '输入态按 i 不应打开信息面板');
  } finally {
    hooks.unmounted.forEach((fn) => fn());
    assert.equal((env.winListeners.get('keydown') || new Set()).size, 0);
  }
});

async function loadModal() {
  const source = await readApp('components/FilePreviewModal.js');
  const env = createBrowserEnv();
  const hooks = { mounted: [], unmounted: [] };
  const events = [];
  const toasts = [];
  const context = vm.createContext({ window: env.win, document: env.doc, TextEncoder, console, setTimeout, clearTimeout });
  const vue = createVueModule(context, hooks);
  const client = syntheticModule('client', {
    http: async () => ({
      ok: true,
      data: { content: 'alpha\nbeta', mode: 'text', isBinary: false, truncated: false, totalBytes: 11, encoding: 'utf-8', offset: 0, nextOffset: 11 },
    }),
    readUiStorage: (_key, fallback = null) => fallback,
    writeUiStorage: () => true,
  }, context);
  const api = syntheticModule('config', {
    API: new Proxy({}, { get: () => new Proxy({}, { get: () => '/api/stub' }) }),
  }, context);
  const toastMod = syntheticModule('toast', {
    toast: { error: (m) => toasts.push(['error', m]), success: (m) => toasts.push(['success', m]) },
  }, context);
  const modalMod = syntheticModule('modal', { openConfirm() {} }, context);
  const formatMod = syntheticModule('format', { formatBytes: (v) => `${v} B` }, context);
  const stub = makeStubLoader(context);
  const loadEval = async (url, identifier, link) => {
    const m = new vm.SourceTextModule(await readFile(url, 'utf8'), { context, identifier });
    await m.link(link);
    await m.evaluate();
    return m;
  };
  const typesMod = await loadEval(appUrl('components/preview/previewTypes.js'), 'previewTypes', () => { throw new Error('no imports'); });
  const contentMod = await loadEval(appUrl('components/preview/previewContent.js'), 'previewContent', (s) => {
    if (s === 'vue') return vue;
    if (s === '../../api/client.js') return client;
    if (s === '../../config.js') return api;
    throw new Error(`unexpected previewContent import ${s}`);
  });
  const mod = new vm.SourceTextModule(source, { context, identifier: 'FilePreviewModal' });
  await mod.link((specifier) => {
    if (specifier === 'vue') return vue;
    if (specifier === '../api/client.js') return client;
    if (specifier === '../store/toast.js') return toastMod;
    if (specifier === '../store/modal.js') return modalMod;
    if (specifier === '../utils/format.js') return formatMod;
    if (specifier === './AppIcon.js') return stub('AppIcon');
    if (specifier === './CodeEditor.js') return stub('CodeEditor');
    if (specifier === './preview/ExtraFormatPreview.js') return stub('ExtraFormatPreview');
    if (specifier === './preview/MarkdownPreviewPane.js') return stub('MarkdownPreviewPane');
    if (specifier === './preview/MediaPreviewPane.js') return stub('MediaPreviewPane');
    if (specifier === './preview/PreviewFileNav.js') return stub('PreviewFileNav');
    if (specifier === './preview/PreviewInfoDrawer.js') return stub('PreviewInfoDrawer');
    if (specifier === './preview/PreviewStatus.js') return stub('PreviewStatus');
    if (specifier === './preview/PreviewToolbar.js') return stub('PreviewToolbar');
    if (specifier === './preview/TextPreviewPane.js') return stub('TextPreviewPane');
    if (specifier === './preview/previewContent.js') return contentMod;
    if (specifier === './preview/previewTypes.js') return typesMod;
    throw new Error(`unexpected FilePreviewModal import: ${specifier}`);
  });
  await mod.evaluate();
  const props = reactive({ show: false, entry: null, siblings: [], target: 'container', isReadOnly: false });
  const state = mod.namespace.default.setup(props, { emit: (event, payload) => events.push({ event, payload }) });
  hooks.mounted.forEach((fn) => fn());
  return { source, state, props, env, hooks, events };
}

test('PREVIEW-OPT-10: PreviewToolbar Teleport 菜单海拔严格高于预览弹窗 z-sheet 且「更多」可切换', async () => {
  const modalSource = await readApp('components/FilePreviewModal.js');
  const toolbarSource = await readApp('components/preview/PreviewToolbar.js');
  const primitive = await readApp('design-system/tokens.primitive.css');
  const zValue = (name) => {
    const match = primitive.match(new RegExp(`${name}:\\s*(\\d+)`));
    assert.ok(match, `缺少海拔令牌 ${name}`);
    return Number(match[1]);
  };
  const sheetZ = zValue('--z-sheet');
  assert.match(modalSource, /class="fixed inset-0 z-sheet/, 'FilePreviewModal 应保持 z-sheet 海拔');
  assert.match(toolbarSource, /<Teleport to="body">/);
  assert.match(toolbarSource, /@click\.stop="toggleMenu\(\)"/);
  assert.match(toolbarSource, /:aria-expanded="menuOpen \? 'true' : 'false'"/);
  assert.match(toolbarSource, /role="menu"/);
  const tokenMatches = [...toolbarSource.matchAll(/zIndex:\s*'var\((--z-[\w-]+)\)'/g)];
  assert.ok(tokenMatches.length >= 2, '菜单定位必须使用设计系统海拔令牌');
  for (const [, token] of tokenMatches) {
    assert.ok(zValue(token) > sheetZ, `漏洞：${token} (${zValue(token)}) 未高于 --z-sheet (${sheetZ})，Teleport 菜单会被预览弹窗遮挡`);
  }

  const source = toolbarSource;
  const env = createBrowserEnv();
  env.win.innerWidth = 390;
  env.doc.activeElement = null;
  const hooks = { mounted: [], unmounted: [] };
  const events = [];
  const context = vm.createContext({ window: env.win, document: env.doc, console, setTimeout, clearTimeout });
  const vue = createVueModule(context, hooks);
  const stub = makeStubLoader(context);
  const mod = new vm.SourceTextModule(source, { context, identifier: 'PreviewToolbar' });
  await mod.link((specifier) => {
    if (specifier === 'vue') return vue;
    if (specifier === '../AppIcon.js') return stub('AppIcon');
    throw new Error(`unexpected PreviewToolbar import: ${specifier}`);
  });
  await mod.evaluate();
  const props = reactive({ label: '移动端预览操作', moreLabel: '更多操作', menuId: 'preview-mobile-overflow' });
  const state = mod.namespace.default.setup(props, { emit: (event) => events.push(event) });
  try {
    let focused = 0;
    state.triggerRef.value = {
      getBoundingClientRect: () => ({ bottom: 40, right: 390 }),
      contains: () => false,
      focus() { focused += 1; },
    };
    const menuItem = { focus() { this.focused = true; } };
    state.menuRef.value = { contains: () => true, querySelector: () => menuItem, querySelectorAll: () => [menuItem] };
    state.toggleMenu();
    await nextTick();
    await flush();
    assert.equal(state.menuOpen.value, true, '点击「更多」应展开菜单');
    assert.equal(menuItem.focused, true, '展开后应聚焦首个菜单项');
    assert.equal(state.menuStyle.value.position, 'fixed');
    const menuZToken = String(state.menuStyle.value.zIndex).match(/var\((--z-[\w-]+)\)/)?.[1];
    assert.ok(menuZToken && zValue(menuZToken) > sheetZ, '运行时菜单海拔必须高于 z-sheet');
    assert.ok(events.includes('open'));
    assert.equal((env.docListeners.get('pointerdown') || new Set()).size, 1);
    state.toggleMenu();
    assert.equal(state.menuOpen.value, false, '再次点击「更多」应关闭菜单');
    assert.equal((env.docListeners.get('pointerdown') || new Set()).size, 0);
    assert.equal(focused, 1, '关闭菜单应恢复触发器焦点');
    assert.equal(events.filter((e) => e === 'close').length, 1);
    // Esc 从菜单内关闭并阻止冒泡到外层预览弹窗。
    state.toggleMenu();
    state.menuOpen.value = true;
    let stopped = false;
    state.onMenuKeydown({ key: 'Escape', preventDefault() {}, stopPropagation() { stopped = true; }, stopImmediatePropagation() { stopped = true; } });
    assert.equal(state.menuOpen.value, false);
    assert.equal(stopped, true);
  } finally {
    hooks.unmounted.forEach((fn) => fn());
    assert.equal((env.docListeners.get('pointerdown') || new Set()).size, 0, '卸载后应移除 document 监听');
  }
});

test('PREVIEW-OPT-08: FilePreviewModal 焦点陷阱与 Esc 层级（帮助 → 全屏 → 关闭）', async () => {
  const { source, state, props, env, hooks, events } = await loadModal();
  try {
    assert.match(source, /role="dialog" aria-modal="true" aria-labelledby="preview-title"/);
    assert.match(source, /<PreviewFileNav\b/);
    assert.match(source, /<PreviewInfoDrawer\b/);
    assert.match(source, /function trapFocus\(event\)/);
    props.show = true;
    await nextTick();
    await flush();
    let prevented = 0;
    const key = (value, extra = {}) => env.win.dispatch('keydown', { key: value, preventDefault() { prevented += 1; }, ...extra });
    key('f');
    assert.equal(state.isFullscreen.value, true);
    key('?');
    assert.equal(state.helpOpen.value, true);
    key('Escape');
    assert.equal(state.helpOpen.value, false);
    assert.equal(state.isFullscreen.value, true);
    key('Escape');
    assert.equal(state.isFullscreen.value, false);
    assert.equal(events.filter((e) => e.event === 'close').length, 0);
    key('Escape');
    assert.equal(events.filter((e) => e.event === 'close').length, 1);
    props.show = false;
    await nextTick();
    assert.ok(prevented > 0);

    // Tab 焦点陷阱在首尾之间循环
    props.show = true;
    await nextTick();
    const first = { focus() { this.focused = true; } };
    const last = { focus() { this.focused = true; } };
    state.modalRef.value = { querySelectorAll: () => [first, last] };
    env.doc.activeElement = last;
    const tabEvent = { key: 'Tab', shiftKey: false, preventDefault() { this.prevented = true; } };
    env.win.dispatch('keydown', tabEvent);
    assert.equal(first.focused, true);
    assert.equal(tabEvent.prevented, true);
    env.doc.activeElement = first;
    const shiftTab = { key: 'Tab', shiftKey: true, preventDefault() { this.prevented = true; } };
    env.win.dispatch('keydown', shiftTab);
    assert.equal(last.focused, true);

    // 全类型相邻导航组件契约：过滤目录并循环切换
    const stubCtx = vm.createContext({ console });
    const navVue = syntheticModule('vue', { computed, defineComponent: (v) => v }, stubCtx);
    const navIcon = syntheticModule('AppIcon', { default: {} }, stubCtx);
    const nav = new vm.SourceTextModule(await readApp('components/preview/PreviewFileNav.js'), { context: stubCtx });
    await nav.link((s) => (s === 'vue' ? navVue : (s === '../AppIcon.js' ? navIcon : (() => { throw new Error(`unexpected nav import ${s}`); })())));
    await nav.evaluate();
    const navProps = reactive({ filePath: '/d/b.txt', siblings: [{ path: '/d', isDirectory: true }, { path: '/d/a.txt', isDirectory: false }, { path: '/d/b.txt', isDirectory: false }, { path: '/d/c.txt', isDirectory: false }] });
    const selected = [];
    const navState = nav.namespace.default.setup(navProps, { emit: (event, payload) => selected.push([event, payload]) });
    assert.equal(navState.total.value, 3);
    assert.equal(navState.position.value, 2);
    navState.step(1);
    navProps.filePath = selected[0][1].path;
    navState.step(-1);
    navProps.filePath = selected[1][1].path;
    navState.step(-1);
    assert.deepEqual(selected.map(([, p]) => p.path), ['/d/c.txt', '/d/b.txt', '/d/a.txt']);
  } finally {
    hooks.unmounted.forEach((fn) => fn());
  }
});
