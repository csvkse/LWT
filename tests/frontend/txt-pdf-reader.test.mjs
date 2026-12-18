import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';
import * as readerCore from '../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/txtReaderCore.js';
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

const APP_ROOT = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/', import.meta.url);
const appUrl = (rel) => new URL(rel, APP_ROOT);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const escapeHtml = (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function syntheticModule(name, values, context) {
  return new vm.SyntheticModule(Object.keys(values), function () {
    for (const [key, value] of Object.entries(values)) this.setExport(key, value);
  }, { identifier: name, context });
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

function createStorage() {
  const map = new Map();
  return {
    map,
    readUiStorage: (key, fallback = null) => (map.has(key) ? JSON.parse(map.get(key)) : fallback),
    writeUiStorage: (key, value) => { map.set(key, JSON.stringify(value)); return true; },
  };
}

async function loadTextPane(options = {}) {
  const source = await readFile(appUrl('components/preview/TextPreviewPane.js'), 'utf8');
  const winListeners = new Map();
  const env = {
    win: {
      addEventListener(type, fn) { if (!winListeners.has(type)) winListeners.set(type, new Set()); winListeners.get(type).add(fn); },
      removeEventListener(type, fn) { winListeners.get(type)?.delete(fn); },
      dispatch(type, event = {}) { for (const fn of [...(winListeners.get(type) || [])]) fn(event); },
    },
    doc: { activeElement: null, addEventListener() {}, removeEventListener() {} },
  };
  const hooks = { mounted: [], unmounted: [] };
  const storage = options.storage || createStorage();
  const events = [];
  const context = vm.createContext({ window: env.win, document: env.doc, console, setTimeout, clearTimeout });
  const vue = createVueModule(context, hooks);
  const client = syntheticModule('client', {
    readUiStorage: storage.readUiStorage,
    writeUiStorage: storage.writeUiStorage,
  }, context);
  const toastMod = syntheticModule('toast', { toast: { success() {}, error() {} } }, context);
  const mdMod = syntheticModule('markdown', { escapeHtml, copyToClipboard: async () => true }, context);
  const stub = makeStubLoader(context);
  const coreMod = new vm.SourceTextModule(await readFile(appUrl('components/preview/txtReaderCore.js'), 'utf8'), { context, identifier: 'txtReaderCore' });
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
  const props = reactive({
    mode: 'reader', content: '', loading: false, encoding: 'auto', encodingLabel: '',
    isFullscreen: false, truncated: false, fullProgress: null, filePath: '/books/test.txt', target: 'container',
    ...(options.props || {}),
  });
  const state = mod.namespace.default.setup(props, { emit: (event, payload) => events.push({ event, payload }) });
  hooks.mounted.forEach((fn) => fn());
  return { source, state, props, storage, events, hooks, env };
}

async function loadModal(options = {}) {
  const source = await readFile(appUrl('components/FilePreviewModal.js'), 'utf8');
  const env = {
    win: { addEventListener() {}, removeEventListener() {}, history: { state: {}, pushState() {}, back() {} } },
    doc: { activeElement: null, addEventListener() {}, removeEventListener() {} },
  };
  const hooks = { mounted: [], unmounted: [] };
  const requests = [];
  const events = [];
  const context = vm.createContext({ window: env.win, document: env.doc, TextEncoder, console, setTimeout, clearTimeout });
  const vue = createVueModule(context, hooks);
  const client = syntheticModule('client', {
    http: async (url, init) => {
      requests.push({ url, init });
      return options.httpHandler(url, init, requests.length);
    },
    readUiStorage: (_key, fallback = null) => fallback,
    writeUiStorage: () => true,
  }, context);
  const api = syntheticModule('config', {
    API: new Proxy({}, { get: () => new Proxy({}, { get: () => '/api/stub' }) }),
  }, context);
  const toastMod = syntheticModule('toast', { toast: { success() {}, error() {} } }, context);
  const modalMod = syntheticModule('modal', { openConfirm() {} }, context);
  const formatMod = syntheticModule('format', { formatBytes: (value) => `${value} B` }, context);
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
  return { source, state, props, requests, events, hooks };
}

test('TXT-READER-01: 中英文小说章节识别、误报过滤、切片与上下章导航', () => {
  const sample = [
    '书名：测试小说',
    '第一卷 风起',
    '第一章 初入江湖',
    '正文第一段，他走了很远。',
    '第二章 剑影',
    '第一章中，他转身离开，并没有章节标题。',
    '普通正文一行',
    '【番外】',
    'Chapter 3: The Return',
    'Part II 远方',
    '序章 梦开始',
    '尾声',
    `第一章 ${'长'.repeat(90)}`,
  ].join('\n');
  const { chapters, truncated } = readerCore.detectChapters(sample);
  assert.equal(truncated, false);
  assert.deepEqual(
    chapters.map((c) => [c.title, c.level]),
    [
      ['第一卷 风起', 1],
      ['第一章 初入江湖', 2],
      ['第二章 剑影', 2],
      ['【番外】', 2],
      ['Chapter 3: The Return', 2],
      ['Part II 远方', 1],
      ['序章 梦开始', 2],
      ['尾声', 2],
    ],
  );
  assert.ok(chapters.every((c) => c.line >= 1 && c.start < c.end));
  assert.equal(chapters[0].line, 2);
  const first = readerCore.sliceChapter(sample, chapters, 0);
  assert.match(first, /^第一卷 风起/);
  assert.doesNotMatch(first, /第一章 初入江湖/);
  const second = readerCore.sliceChapter(sample, chapters, 1);
  assert.match(second, /^第一章 初入江湖/);
  assert.match(second, /正文第一段/);
  assert.doesNotMatch(second, /第二章 剑影/);
  assert.equal(readerCore.chapterIndexAtLine(chapters, 1), 0);
  assert.equal(readerCore.chapterIndexAtLine(chapters, chapters[2].line), 2);
  assert.deepEqual(readerCore.chapterNavigation(chapters, 0), { index: 0, prev: -1, next: 1, total: chapters.length });
  assert.deepEqual(readerCore.chapterNavigation(chapters, chapters.length - 1), { index: chapters.length - 1, prev: chapters.length - 2, next: -1, total: chapters.length });
  const nav = readerCore.chapterNavigation(chapters, 1);
  assert.equal(nav.prev, 0);
  assert.equal(nav.next, 2);

  // 无章节平滑降级与超长行/误报过滤
  const plain = readerCore.detectChapters('普通正文第一行。\n第一章 这不是标题，因为句末有标点。\n没有章节的纯文本内容。');
  assert.deepEqual(plain.chapters, []);
  assert.equal(readerCore.sliceChapter('plain text', [], 0), 'plain text');

  // 章节上限保护
  const huge = Array.from({ length: readerCore.READER_MAX_CHAPTERS + 1 }, (_, i) => `第${i + 1}章`).join('\n');
  const capped = readerCore.detectChapters(huge);
  assert.equal(capped.chapters.length, readerCore.READER_MAX_CHAPTERS);
  assert.equal(capped.truncated, true);
});

test('TXT-READER-02: 阅读偏好与进度持久化（LRU 50、主题/字号/行距/滚动位置）', () => {
  const storage = createStorage();
  const io = { readUiStorage: storage.readUiStorage, writeUiStorage: storage.writeUiStorage };
  const defaults = readerCore.loadReaderPrefs(io);
  assert.deepEqual(defaults, { wrap: true, fontSize: 17, lineHeight: 1.8, theme: 'dark', continuous: true, width: 'medium', paginationMode: 'scroll' });
  const saved = readerCore.saveReaderPrefs({ wrap: false, fontSize: 99, lineHeight: 2.1, theme: 'paper' }, io);
  assert.deepEqual(saved, { wrap: false, fontSize: 22, lineHeight: 2.1, theme: 'paper', continuous: true, width: 'medium', paginationMode: 'scroll' });
  assert.equal(storage.map.has(readerCore.READER_PREFS_KEY), true);
  assert.deepEqual(readerCore.loadReaderPrefs(io), saved);
  assert.equal(readerCore.saveReaderPrefs({ theme: 'nope', lineHeight: 9 }, io).theme, 'dark');

  assert.equal(readerCore.readerProgressKey('container', '/a.txt'), 'container|/a.txt');
  readerCore.saveReaderProgress('container', '/books/a.txt', { chapterIndex: 3, scrollTop: 420, percent: 0.4, updatedAt: 100 }, io);
  assert.deepEqual(
    readerCore.loadReaderProgress('container', '/books/a.txt', io),
    { chapterIndex: 3, scrollTop: 420, percent: 0.4, updatedAt: 100 },
  );
  assert.equal(readerCore.loadReaderProgress('host', '/books/a.txt', io), null);

  for (let i = 0; i < 55; i += 1) {
    readerCore.saveReaderProgress('container', `/n${i}.txt`, { chapterIndex: i, scrollTop: i, percent: 0, updatedAt: i + 1 }, io);
  }
  const map = JSON.parse(storage.map.get(readerCore.READER_PROGRESS_KEY));
  assert.equal(Object.keys(map).length, readerCore.READER_MAX_PROGRESS);
  assert.equal(map['container|/n0.txt'], undefined, '最旧进度应被 LRU 淘汰');
  assert.equal(map['container|/n5.txt'], undefined);
  assert.equal(map['container|/n6.txt'].chapterIndex, 6);
  assert.equal(map['container|/n54.txt'].chapterIndex, 54);
  assert.equal(map[readerCore.readerProgressKey('container', '/books/a.txt')].chapterIndex, 3, '较新的历史进度应保留');
});

test('TXT-READER-03: TextPreviewPane 目录切章、主题/行距、进度、全屏事件与移动端查找防截断', async () => {
  const content = '第一章 开始\n内容甲\n第二章 继续\n内容乙\n第三章 结尾\n内容丙';
  const storage = createStorage();
  const pane = await loadTextPane({ storage, props: { mode: 'reader', content, filePath: '/books/a.txt' } });
  try {
    const { state, source, events, props } = pane;
    assert.equal(state.chapters.value.length, 3);
    assert.equal(state.currentChapterTitle.value, '第一章 开始');
    assert.match(state.readerSource.value, /^第一章 开始/);
    assert.doesNotMatch(state.readerSource.value, /内容乙/);

    state.stepChapter(1);
    assert.equal(state.currentIndex.value, 1);
    assert.equal(state.currentChapterTitle.value, '第二章 继续');
    assert.match(state.readerSource.value, /内容乙/);
    state.prevChapter();
    assert.equal(state.currentIndex.value, 0);
    state.goChapter(2);
    assert.equal(state.currentIndex.value, 2);
    const progress = JSON.parse(storage.map.get(readerCore.READER_PROGRESS_KEY));
    assert.equal(progress['container|/books/a.txt'].chapterIndex, 2, '切章应持久化阅读进度');

    state.toggleToc();
    assert.equal(state.tocOpen.value, true);
    state.goChapter(1);
    assert.equal(state.tocOpen.value, false, '点击目录章节后应关闭抽屉');
    state.query.value = '内容乙';
    assert.equal(state.matchCount.value, 1, '查找与匹配数应基于当前章节');
    assert.match(state.highlighted.value, /<mark[^>]*>内容乙<\/mark>/);

    state.setTheme('paper');
    state.setLineHeight('2');
    assert.equal(state.theme.value, 'paper');
    assert.equal(state.lineHeight.value, 2);
    const prefs = JSON.parse(storage.map.get(readerCore.READER_PREFS_KEY));
    assert.equal(prefs.theme, 'paper');
    assert.equal(prefs.lineHeight, 2);
    assert.match(source, /暗夜/);
    assert.match(source, /暖纸/);
    assert.match(source, /墨黑/);

    // 单行顶栏：搜索默认折叠，按需展开；Aa 抽屉按需打开
    assert.equal(state.searchOpen.value, false, '搜索栏默认折叠');
    assert.equal(state.aaOpen.value, false, 'Aa 抽屉默认关闭');
    state.toggleSearch();
    assert.equal(state.searchOpen.value, true, '点击搜索钮应展开单行搜索条');
    state.closeSearch();
    assert.equal(state.searchOpen.value, false);
    state.toggleAa();
    assert.equal(state.aaOpen.value, true, '点击 Aa 应打开排版抽屉');
    state.toggleAa();
    assert.equal(state.aaOpen.value, false);

    state.toggleFullscreen();
    assert.ok(events.some((item) => item.event === 'toggle-fullscreen'), '全屏按钮应通知父级切换沉浸全屏');
    props.isFullscreen = true;
    await nextTick();
    assert.equal(state.showChrome.value, true);
    state.onReaderTap();
    assert.equal(state.showChrome.value, false, '全屏轻触正文应隐藏控制栏');
    state.onReaderTap();
    assert.equal(state.showChrome.value, true);
    props.isFullscreen = false;
    await nextTick();

    state.requestFullLoad();
    assert.ok(events.some((item) => item.event === 'load-full'), '应上报加载完整小说请求');

    // 单行顶栏 + 按需搜索条 + Aa 抽屉 + 紧凑分块细条
    assert.match(source, /data-testid="preview-text-toolbar"/);
    assert.match(source, /data-testid="preview-search-toggle"/);
    assert.match(source, /data-testid="preview-aa-toggle"/);
    assert.match(source, /data-testid="preview-aa-sheet"/);
    assert.match(source, /v-if="searchOpen && isTextMode && showChrome"/);
    assert.match(source, /data-testid="preview-text-search-row"/);
    assert.match(source, /input hit-target w-full min-w-0 flex-1 sm:w-44 sm:flex-none/);
    assert.match(source, /class="lwt-pv-sheet-backdrop"/);
    assert.match(source, /class="lwt-pv-chunk-strip"/);
    assert.match(source, /加载完整小说/);
    assert.match(source, /4MB/);
    // 顶栏不再重复上一章/下一章；章节切换仅归属底部单层章节栏
    const toolbarStart = source.indexOf('data-testid="preview-text-toolbar"');
    const searchStart = source.indexOf('data-testid="preview-text-search-row"');
    const topBar = source.slice(toolbarStart, searchStart);
    assert.doesNotMatch(topBar, /上一章|下一章/);
    assert.match(source, /data-testid="preview-reader-chapter-bar"[\s\S]*上一章[\s\S]*下一章/);
  } finally {
    pane.hooks.unmounted.forEach((fn) => fn());
  }
});

test('PDF-READER-01: PDF 单一轻量子栏、全屏隐藏子栏与弹窗全屏/加载完整小说契约', async () => {
  const pdfSource = await readFile(appUrl('components/preview/PdfPreviewPane.js'), 'utf8');
  const mediaSource = await readFile(appUrl('components/preview/MediaPreviewPane.js'), 'utf8');
  const modalSource = await readFile(appUrl('components/FilePreviewModal.js'), 'utf8');
  assert.equal((pdfSource.match(/preview-toolbar/g) || []).length, 1, 'PDF 面板只保留一条轻量子栏，禁止嵌套工具栏');
  assert.match(pdfSource, /v-if="!isFullscreen"/);
  assert.match(pdfSource, /data-testid="pdf-fullscreen-btn"/);
  assert.match(pdfSource, /全屏阅读 \(F\)/);
  assert.match(pdfSource, /toggle-fullscreen/);
  assert.match(pdfSource, /<iframe[^>]*min-h-0[^>]*border-0/);
  assert.doesNotMatch(pdfSource, /p-2 sm:p-3/, 'PDF 舞台不应保留外层留白');
  assert.match(mediaSource, /<PdfPreviewPane[^>]*:is-fullscreen="isFullscreen"[^>]*@toggle-fullscreen/);
  assert.match(modalSource, /<MediaPreviewPane[^>]*:is-fullscreen="isFullscreen"[^>]*@toggle-fullscreen="toggleModalFullscreen\(\)"/);
  assert.match(modalSource, /<TextPreviewPane[^>]*:is-fullscreen="isFullscreen"[^>]*@toggle-fullscreen="toggleModalFullscreen\(\)"/);
  assert.match(modalSource, /:full-progress="fullProgress"/);
  assert.match(modalSource, /@load-full="loadFull\(\)"/);
  assert.match(modalSource, /4 \* 1024 \* 1024/);
  assert.ok(modalSource.split(/\r?\n/).length <= 320, 'FilePreviewModal.js 应保持 ≤320 行');

  // 弹窗分块自动拉取完整小说：从首页命中继续 loadMore 直至完整或达到 4MB 安全上限
  const modal = await loadModal({
    httpHandler: (url, init, count) => {
      if (count === 1) {
        return { ok: true, data: { content: 'chunk0\n', mode: 'text', isBinary: false, truncated: true, totalBytes: 600000, encoding: 'utf-8', offset: 0, nextOffset: 7 } };
      }
      return { ok: true, data: { content: 'chunk1\n', mode: 'text', isBinary: false, truncated: false, totalBytes: 600000, encoding: 'utf-8', offset: 7, nextOffset: 14 } };
    },
  });
  try {
    modal.props.entry = { path: '/books/novel.txt', name: 'novel.txt', size: 600000 };
    modal.props.show = true;
    await nextTick();
    await flush();
    await flush();
    assert.equal(modal.requests.length, 1);
    assert.equal(modal.state.loaded.value, 'chunk0\n');
    assert.equal(modal.state.truncated.value, true);
    await modal.state.loadFull();
    assert.equal(modal.requests.length, 2, '加载完整小说应按 nextOffset 继续分块拉取');
    assert.equal(modal.requests[1].init.params.offset, 7, '后续分块必须使用服务端 nextOffset');
    assert.equal(modal.state.loaded.value, 'chunk0\nchunk1\n');
    assert.equal(modal.state.truncated.value, false);
    assert.equal(modal.state.fullProgress.value.active, false);
    assert.equal(modal.state.fullProgress.value.capped, false);
    assert.equal(modal.state.fullProgress.value.percent, 100);
  } finally {
    modal.hooks.unmounted.forEach((fn) => fn());
  }
});

test('TXT-READER-04: 连贯滚动滑窗自动续载下一章、上限裁剪与 Aa 开关切换', async () => {
  const { computeChapterWindow, appendNextChapterWindow, READER_WINDOW_MAX } = await import(appUrl('components/preview/txtReaderCore.js'));
  assert.deepEqual(computeChapterWindow(0, 2, 10, 5), [0, 1, 2]);
  assert.deepEqual(computeChapterWindow(0, 6, 10, 5), [2, 3, 4, 5, 6]);
  const r1 = appendNextChapterWindow([0, 1, 2, 3, 4], 10, READER_WINDOW_MAX);
  assert.deepEqual(r1, { indices: [1, 2, 3, 4, 5], appended: 5, trimmedHead: true });
  const rEnd = appendNextChapterWindow([8, 9], 10, READER_WINDOW_MAX);
  assert.equal(rEnd.appended, -1);

  const novel = '第一章 起点\n内容一\n第二章 续载\n内容二\n第三章 终局\n内容三\n';
  const pane = await loadTextPane({ props: { mode: 'reader', content: novel, filePath: '/books/flow.txt' } });
  try {
    assert.equal(pane.state.continuous.value, true);
    assert.deepEqual(Array.from(pane.state.windowIndices.value), [0]);
    // 模拟滚动到距底部 <= 260px 自动续载下一章
    pane.state.readerScrollRef.value = { scrollTop: 800, scrollHeight: 1000, clientHeight: 100 };
    pane.state.onReaderScroll();
    assert.deepEqual(Array.from(pane.state.windowIndices.value), [0, 1], '滚至底部附近应无缝追加下一章');
    assert.equal(pane.state.renderedChapters.value.length, 2);

    // 再次滚到底部继续追加第三章
    pane.state.onReaderScroll();
    assert.deepEqual(Array.from(pane.state.windowIndices.value), [0, 1, 2]);

    // 关闭连贯滚动后退回单章模式并持久化
    pane.state.toggleContinuous();
    assert.equal(pane.state.continuous.value, false);
    assert.deepEqual(Array.from(pane.state.windowIndices.value), [0]);
    pane.state.onReaderScroll();
    assert.deepEqual(Array.from(pane.state.windowIndices.value), [0], '关闭自动续载后滚到底部不再追加');
  } finally {
    pane.hooks.unmounted.forEach((fn) => fn());
  }
});

test('TXT-READER-05: 语义段落/章题、4主题+3版心宽度、底栏进度、键盘导航与仿真翻页模式', async () => {
  const blocks = readerCore.parseChapterBlocks('第一章 起点\n　段落一。\n\n 段落二。 \n');
  assert.equal(blocks.heading, '第一章 起点');
  assert.deepEqual(blocks.paragraphs, ['段落一。', '段落二。']);
  const fallback = readerCore.parseChapterBlocks('正文甲\n正文乙', '第一章 回退');
  assert.equal(fallback.heading, '第一章 回退');
  assert.deepEqual(fallback.paragraphs, ['正文甲', '正文乙']);
  assert.deepEqual(readerCore.computePagedStep(0, 3, -1), { page: 0, chapterDelta: -1 });
  assert.deepEqual(readerCore.computePagedStep(0, 3, 1), { page: 1, chapterDelta: 0 });
  assert.deepEqual(readerCore.computePagedStep(2, 3, 1), { page: 2, chapterDelta: 1 });
  assert.deepEqual(readerCore.computePagedStep(0, 0, 1), { page: 0, chapterDelta: 0 });

  const content = '第一章 起点\n内容甲\n内容乙\n第二章 继续\n内容丙\n第三章 结尾\n内容丁';
  const storage = createStorage();
  const pane = await loadTextPane({ storage, props: { mode: 'reader', content, filePath: '/books/paged.txt' } });
  try {
    const { state, source, env } = pane;
    assert.equal(state.themes.length, 4);
    assert.equal(state.widths.length, 3);
    assert.deepEqual(Array.from(state.widths.map((item) => item.px)), [640, 760, 920]);
    for (const id of ['paper', 'ink', 'light', 'dark']) state.setTheme(id);
    assert.equal(state.theme.value, 'dark');
    assert.equal(JSON.parse(storage.map.get(readerCore.READER_PREFS_KEY)).theme, 'dark');
    assert.match(source, /lwt-pv-chapter-title/);
    assert.match(source, /lwt-pv-para/);
    assert.match(source, /parseChapterBlocks/);

    // 语义段落与安全高亮
    state.query.value = '内容';
    assert.equal(state.renderedChapters.value.length, 1);
    assert.match(state.renderedChapters.value[0].headingHtml, /第一章 起点/);
    assert.equal(state.renderedChapters.value[0].paragraphs.length, 2);
    assert.match(state.renderedChapters.value[0].paragraphs[0], /<mark[^>]*>内容<\/mark>甲/);
    state.query.value = '';

    // 3 档版心宽度写入 --reader-max-w 并持久化
    state.setWidth('narrow');
    assert.equal(state.readerBodyStyle.value['--reader-max-w'], '640px');
    assert.equal(JSON.parse(storage.map.get(readerCore.READER_PREFS_KEY)).width, 'narrow');
    state.setWidth('wide');
    assert.equal(state.readerBodyStyle.value['--reader-max-w'], '920px');
    state.setWidth('bogus');
    assert.equal(state.width.value, 'medium');
    assert.equal(state.readerBodyStyle.value['--reader-max-w'], '760px');

    // 滚动模式底栏进度与键盘切章
    state.scrollRatio.value = 0.5;
    assert.match(state.progressText.value, /^第 1 \/ 3 章 · \d+%$/);
    assert.equal(state.progressPercent.value, 17);
    assert.match(source, /data-testid="preview-reader-progress"/);
    env.win.dispatch('keydown', { key: 'ArrowRight', preventDefault() {} });
    assert.equal(state.currentIndex.value, 1, 'ArrowRight 应切到下一章');
    env.win.dispatch('keydown', { key: 'ArrowLeft', preventDefault() {} });
    assert.equal(state.currentIndex.value, 0, 'ArrowLeft 应切回上一章');
    env.win.dispatch('keydown', { key: 'ArrowRight', target: { tagName: 'INPUT' }, preventDefault() {} });
    assert.equal(state.currentIndex.value, 0, '输入框聚焦时应忽略方向键');

    // 仿真翻页模式
    state.setPaginationMode('paged');
    assert.equal(state.isPaged.value, true);
    assert.equal(JSON.parse(storage.map.get(readerCore.READER_PREFS_KEY)).paginationMode, 'paged');
    assert.equal(state.renderedChapters.value.length, 1, '翻页模式仅渲染当前章');
    state.pagedViewportRef.value = { clientWidth: 300 };
    state.pagedInnerRef.value = { scrollWidth: 950 };
    state.measurePaged();
    assert.equal(state.pageWidth.value, 300);
    assert.equal(state.totalPages.value, 4);
    assert.equal(state.pagedInnerStyle.value.columnWidth, '300px');
    assert.equal(state.pagedInnerStyle.value.transform, 'translateX(0px)');
    assert.equal(state.progressText.value, '第 1 / 3 章 · 1/4 页');

    state.stepPage(1);
    assert.equal(state.currentPage.value, 1);
    assert.equal(state.pagedInnerStyle.value.transform, 'translateX(-300px)');
    assert.equal(state.progressText.value, '第 1 / 3 章 · 2/4 页');

    // 点击左右 30% 翻页、中央 40% 全屏显隐控制栏
    const rect = { left: 0, width: 300 };
    state.onPagedClick({ currentTarget: { getBoundingClientRect: () => rect }, clientX: 250 });
    assert.equal(state.currentPage.value, 2);
    state.onPagedClick({ currentTarget: { getBoundingClientRect: () => rect }, clientX: 30 });
    assert.equal(state.currentPage.value, 1);
    pane.props.isFullscreen = true;
    await nextTick();
    assert.equal(state.showChrome.value, true);
    state.onPagedClick({ currentTarget: { getBoundingClientRect: () => rect }, clientX: 150 });
    assert.equal(state.showChrome.value, false, '全屏点击中央应隐藏控制栏');
    state.onPagedClick({ currentTarget: { getBoundingClientRect: () => rect }, clientX: 150 });
    assert.equal(state.showChrome.value, true);
    pane.props.isFullscreen = false;
    await nextTick();

    // 章节末页继续右翻跨章；首章首页左翻停住
    state.currentPage.value = state.totalPages.value - 1;
    state.stepPage(1);
    assert.equal(state.currentIndex.value, 1, '末页继续翻页应进入下一章');
    assert.equal(state.currentPage.value, 0);
    await nextTick();
    state.pagedInnerRef.value = { scrollWidth: 600 };
    state.measurePaged();
    assert.equal(state.totalPages.value, 2);
    state.stepPage(-1);
    assert.equal(state.currentIndex.value, 0, '首页继续左翻应回到上一章');

    // 键盘在翻页模式下翻页
    state.pagedInnerRef.value = { scrollWidth: 950 };
    state.measurePaged();
    state.currentPage.value = 0;
    env.win.dispatch('keydown', { key: 'ArrowRight', preventDefault() {} });
    assert.equal(state.currentPage.value, 1, 'ArrowRight 在翻页模式应翻到下一页');
    env.win.dispatch('keydown', { key: 'ArrowLeft', preventDefault() {} });
    assert.equal(state.currentPage.value, 0);

    // resize 与字号变化自动重测页数
    state.pagedInnerRef.value = { scrollWidth: 1200 };
    env.win.dispatch('resize', {});
    assert.equal(state.totalPages.value, 4, 'resize 应自动重测页数');
    state.pagedInnerRef.value = { scrollWidth: 1500 };
    state.incFont();
    await nextTick();
    assert.equal(state.totalPages.value, 5, '字号变化应自动重测页数');

    assert.match(source, /lwt-pv-paged-viewport/);
    assert.match(source, /lwt-pv-paged-inner/);
    assert.match(source, /columnWidth: pageWidth\.value \+ 'px'/);
    assert.match(source, /measurePaged/);
    assert.match(source, /computePagedStep/);
    assert.match(source, /preview-pagination-option/);
    assert.match(source, /preview-width-option/);
  } finally {
    pane.hooks.unmounted.forEach((fn) => fn());
  }
});

test('TXT-READER-06: 过滤书首内嵌目录空章，首章直接命中真实正文且短章不满一屏自动续填', async () => {
  const withToc = [
    '目录',
    '第一章 董卓进京独霸大权',
    '第二章 曹操刺董卓',
    '第三章 讨董联盟',
    '',
    '第一章 董卓进京独霸大权',
    '东汉末年，天下大乱，董卓率西凉铁骑入京。',
    '第二章 曹操刺董卓',
    '曹操借七星宝刀行刺董卓未遂，星夜出逃。',
  ].join('\n');
  const detected = readerCore.detectChapters(withToc);
  assert.equal(detected.chapters.length, 2, '书首连续空正文目录行必须被剔除');
  assert.equal(detected.chapters[0].title, '第一章 董卓进京独霸大权');
  const ch0 = readerCore.sliceChapter(withToc, detected.chapters, 0);
  assert.match(ch0, /东汉末年/, '首章切片必须包含真实正文而非空标题');
});
