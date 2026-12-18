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

const MODAL_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/FilePreviewModal.js', import.meta.url);
const MEDIA_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/MediaPreviewPane.js', import.meta.url);
const IMAGE_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/ImagePreviewPane.js', import.meta.url);
const TEXT_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/TextPreviewPane.js', import.meta.url);
const TXT_CORE_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/txtReaderCore.js', import.meta.url);
const MARKDOWN_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/MarkdownPreviewPane.js', import.meta.url);
const AUDIO_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/AudioPreviewPane.js', import.meta.url);
const PDF_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/PdfPreviewPane.js', import.meta.url);
const VIDEO_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/VideoPlayerPane.js', import.meta.url);
const PREVIEW_TYPES_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/previewTypes.js', import.meta.url);
const PREVIEW_CONTENT_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/previewContent.js', import.meta.url);
const PREVIEW_STATUS_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/PreviewStatus.js', import.meta.url);
const PREVIEW_TOOLBAR_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/PreviewToolbar.js', import.meta.url);
const EXTRA_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/ExtraFormatPreview.js', import.meta.url);

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const escapeHtml = (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function syntheticModule(name, values, context) {
  return new vm.SyntheticModule(Object.keys(values), function () {
    for (const [key, value] of Object.entries(values)) this.setExport(key, value);
  }, { identifier: name, context });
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
    state: {},
    pushed: [],
    backCalls: 0,
    pushState(state) { this.state = state; this.pushed.push(state); },
    back() { this.backCalls += 1; this.state = {}; },
  };
  const win = {
    history,
    openCalls: [],
    open(url, target, features) { this.openCalls.push([url, target, features]); },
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

function createVueModule(context, hooks) {
  return syntheticModule('vue', {
    computed,
    defineComponent: (value) => value,
    nextTick,
    onBeforeUnmount: (fn) => hooks.unmounted.push(fn),
    onMounted: (fn) => hooks.mounted.push(fn),
    reactive,
    ref,
    watch,
  }, context);
}

function makeStubLoader(context, stub) {
  return (name) => syntheticModule(name, {
    default: defineComponent({ name, template: '<div></div>' }),
  }, context);
}

async function loadModal(options = {}) {
  const source = await readFile(MODAL_URL, 'utf8');
  const env = options.env || createBrowserEnv();
  const hooks = { mounted: [], unmounted: [] };
  const requests = [];
  const events = [];
  const confirmCalls = [];
  const toasts = [];
  const context = vm.createContext({
    window: env.win,
    document: env.doc,
    TextEncoder,
    setTimeout,
    clearTimeout,
    console,
  });
  const vue = createVueModule(context, hooks);
  const httpHandler = options.httpHandler || (() => ({
    ok: true,
    data: {
      content: 'alpha\nbeta',
      mode: 'text',
      isBinary: false,
      truncated: false,
      totalBytes: 11,
      encoding: 'utf-8',
      offset: 0,
      nextOffset: 11,
    },
  }));
  const client = syntheticModule('client', {
    http: async (url, init) => {
      requests.push({ url, init });
      return httpHandler(url, init, requests.length);
    },
    readUiStorage: (_key, fallback = null) => fallback,
    writeUiStorage: () => true,
  }, context);
  const api = syntheticModule('config', {
    API: new Proxy({}, { get: () => new Proxy({}, { get: () => '/api/stub' }) }),
  }, context);
  const toastMod = syntheticModule('toast', {
    toast: {
      error(message) { toasts.push(['error', message]); },
      success(message) { toasts.push(['success', message]); },
    },
  }, context);
  const modalMod = syntheticModule('modal', {
    openConfirm: (config) => { confirmCalls.push(config); },
  }, context);
  const formatMod = syntheticModule('format', { formatBytes: (value) => `${value} B` }, context);
  const stub = makeStubLoader(context);
  const typesMod = new vm.SourceTextModule(await readFile(PREVIEW_TYPES_URL, 'utf8'), { context, identifier: 'previewTypes' });
  await typesMod.link(() => { throw new Error('unexpected previewTypes import'); });
  await typesMod.evaluate();
  const contentMod = new vm.SourceTextModule(await readFile(PREVIEW_CONTENT_URL, 'utf8'), { context, identifier: 'previewContent' });
  await contentMod.link((specifier) => {
    if (specifier === 'vue') return vue;
    if (specifier === '../../api/client.js') return client;
    if (specifier === '../../config.js') return api;
    throw new Error(`unexpected previewContent import: ${specifier}`);
  });
  await contentMod.evaluate();
  const mod = new vm.SourceTextModule(source, { context });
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
  const props = reactive({
    show: false,
    entry: null,
    siblings: [],
    target: 'container',
    isReadOnly: false,
    ...(options.props || {}),
  });
  const state = mod.namespace.default.setup(props, {
    emit: (event, payload) => events.push({ event, payload }),
  });
  hooks.mounted.forEach((fn) => fn());
  return { source, state, props, env, hooks, requests, events, confirmCalls, toasts };
}

async function loadTextPane(options = {}) {
  const source = await readFile(TEXT_URL, 'utf8');
  const env = options.env || createBrowserEnv();
  const hooks = { mounted: [], unmounted: [] };
  const storage = options.storage || new Map();
  const copied = [];
  const toasts = [];
  const events = [];
  const context = vm.createContext({ window: env.win, document: env.doc, console, setTimeout, clearTimeout });
  const vue = createVueModule(context, hooks);
  const client = syntheticModule('client', {
    readUiStorage: (key, fallback = null) => (storage.has(key) ? JSON.parse(storage.get(key)) : fallback),
    writeUiStorage: (key, value) => { storage.set(key, JSON.stringify(value)); return true; },
  }, context);
  const toastMod = syntheticModule('toast', {
    toast: { success: (message) => toasts.push(['success', message]), error: (message) => toasts.push(['error', message]) },
  }, context);
  const mdMod = syntheticModule('markdown', {
    escapeHtml,
    copyToClipboard: async (text) => { copied.push(text); return true; },
  }, context);
  const stub = makeStubLoader(context);
  const coreMod = new vm.SourceTextModule(await readFile(TXT_CORE_URL, 'utf8'), { context, identifier: 'txtReaderCore' });
  await coreMod.link(() => { throw new Error('unexpected txtReaderCore import'); });
  await coreMod.evaluate();
  const mod = new vm.SourceTextModule(source, { context });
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
  const props = reactive({ mode: 'reader', content: '', loading: false, encoding: 'auto', encodingLabel: '', ...(options.props || {}) });
  const state = mod.namespace.default.setup(props, { emit: (event, payload) => events.push({ event, payload }) });
  hooks.mounted.forEach((fn) => fn());
  return { source, state, props, env, hooks, storage, copied, toasts, events };
}

async function loadImagePane(options = {}) {
  const source = await readFile(IMAGE_URL, 'utf8');
  const env = options.env || createBrowserEnv();
  const hooks = { mounted: [], unmounted: [] };
  const events = [];
  const context = vm.createContext({
    window: env.win,
    document: env.doc,
    Image: class { set src(value) { this._src = value; } },
    console,
    setTimeout,
    clearTimeout,
  });
  const vue = createVueModule(context, hooks);
  const client = syntheticModule('client', {
    buildAuthorizedUrl: (url, params) => `${url}?${new URLSearchParams(params).toString()}`,
    readUiStorage: () => null,
    writeUiStorage: () => true,
  }, context);
  const api = syntheticModule('config', {
    API: { files: { download: '/api/files/download', thumbnail: '/api/files/thumbnail' } },
  }, context);
  const stub = makeStubLoader(context);
  const stripMod = syntheticModule('ImageStripReaderPane', {
    default: defineComponent({ name: 'ImageStripReaderPane', template: '<div></div>' }),
    readImagePrefs: () => ({ mode: 'single', fitWidth: 100 }),
    writeImagePrefs: (patch = {}) => ({ mode: patch.mode === 'strip' ? 'strip' : 'single', fitWidth: 100 }),
    readImageProgress: () => null,
  }, context);
  const translateMod = syntheticModule('ImageTranslateOverlay', {
    default: defineComponent({ name: 'ImageTranslateOverlay', template: '<div></div>' }),
  }, context);
  const mod = new vm.SourceTextModule(source, { context });
  await mod.link((specifier) => {
    if (specifier === 'vue') return vue;
    if (specifier === '../../api/client.js') return client;
    if (specifier === '../../config.js') return api;
    if (specifier === '../AppIcon.js') return stub('AppIcon');
    if (specifier === '../EmptyState.js') return stub('EmptyState');
    if (specifier === './ImageStripReaderPane.js') return stripMod;
    if (specifier === './ImageTranslateOverlay.js') return translateMod;
    throw new Error(`unexpected ImagePreviewPane import: ${specifier}`);
  });
  await mod.evaluate();
  const props = reactive({
    filePath: '/photos/a.png',
    fileName: 'a.png',
    target: 'container',
    mediaUrl: '/api/files/download?path=%2Fphotos%2Fa.png&target=container&inline=true',
    siblings: [],
    ...(options.props || {}),
  });
  const state = mod.namespace.default.setup(props, { emit: (event, payload) => events.push({ event, payload }) });
  hooks.mounted.forEach((fn) => fn());
  return { source, state, props, env, hooks, events };
}

test('MOBILE-FILE-PREVIEW-01: 弹窗移动端全屏安全区、吸顶两行工具栏、滚动锁与 36px 统一工具条', async () => {
  const { source, state, hooks } = await loadModal();
  const toolbarSource = await readFile(PREVIEW_TOOLBAR_URL, 'utf8');
  const statusSource = await readFile(PREVIEW_STATUS_URL, 'utf8');
  try {
    assert.match(source, /data-scroll-lock="true"/);
    assert.match(source, /:data-fullscreen-overlay="isFullscreen \? 'true' : undefined"/);
    assert.match(source, /h-\[100dvh\]/);
    assert.match(source, /overscroll-contain/);
    assert.match(source, /safe-area-inset-top/);
    assert.match(source, /safe-area-inset-bottom/);
    assert.match(source, /safe-area-inset-left/);
    assert.match(source, /safe-area-inset-right/);
    assert.match(source, /sticky top-0 z-sticky/);
    assert.match(source, /data-testid="preview-swipe-handle"/);
    assert.match(source, /@pointerdown="onSwipeStart\(\$event\)"/);
    assert.match(source, /@pointermove="onSwipeMove\(\$event\)"/);
    assert.match(source, /@pointerup="onSwipeEnd\(\$event\)"/);
    assert.match(source, /@pointercancel="onSwipeCancel\(\)"/);
    assert.match(source, /role="dialog" aria-modal="true" aria-labelledby="preview-title"/);
    assert.match(source, /<h3 id="preview-title"/);
    assert.match(source, /<PreviewToolbar\b/);
    assert.match(source, /<PreviewStatus\b/);
    assert.match(source, /more-label="更多操作"/);
    assert.match(source, /menu-id="preview-mobile-overflow"/);
    assert.match(source, /#overflow="\{ close \}"/);
    assert.match(source, /preview-icon-btn/);
    assert.match(source, /trapFocus\(event\)/);
    assert.match(source, /previousFocus/);
    assert.match(source, /hasMode\('markdown'\)/);
    assert.match(toolbarSource, /<Teleport to="body">/);
    assert.match(toolbarSource, /aria-expanded/);
    assert.match(toolbarSource, /aria-controls/);
    assert.match(statusSource, /role="alert"/);
    assert.match(statusSource, /data-testid="preview-loading"/);
    assert.match(statusSource, /data-testid="preview-truncation-bar"/);
    assert.match(statusSource, /aria-busy="true"/);

    const template = source.slice(source.indexOf('template:'));
    const buttons = [...template.matchAll(/<button\b[^>]*>/g)].map((match) => match[0]);
    assert.ok(buttons.length >= 8, `预览弹窗按钮数量异常: ${buttons.length}`);
    for (const tag of buttons) {
      assert.match(tag, /class="[^"]*\bhit-target\b/, `弹窗按钮缺少 44px 触控热区: ${tag}`);
    }
    for (const select of [...template.matchAll(/<select\b[^>]*>/g)].map((match) => match[0])) {
      assert.match(select, /class="[^"]*\bhit-target\b/, `选择控件缺少 44px 触控热区: ${select}`);
    }
    assert.match(template, /hidden md:flex/);
    assert.match(template, /menu-id="preview-mobile-overflow" class="md:hidden shrink-0"/);
    assert.match(template, /data-testid="preview-exit-fullscreen"/);
    assert.doesNotMatch(template, /<table\b/, '预览弹窗不应引入表格溢出风险');
    assert.doesNotMatch(template, /\bv-for=/, '预览弹窗不应引入无界列表高度风险');
    assert.doesNotMatch(source, /\blocalStorage\b|\bsessionStorage\b|\bfetch\s*\(/);

    const lines = source.split(/\r?\n/).length;
    assert.ok(lines <= 320, `FilePreviewModal.js 超过 320 行目标: ${lines}`);
    assert.match(state.panelStyle.value.paddingLeft, /safe-area-inset-left/);
    assert.match(state.panelStyle.value.paddingRight, /safe-area-inset-right/);
    assert.match(state.panelStyle.value.paddingBottom, /safe-area-inset-bottom/);
    assert.match(state.headerStyle.paddingTop, /safe-area-inset-top/);
  } finally {
    hooks.unmounted.forEach((fn) => fn());
  }
});

test('MOBILE-FILE-PREVIEW-02: 文本分块/截断恢复、reader 换行字号持久化、text 模式查找与实体安全高亮', async () => {
  const httpHandler = (url, init, count) => {
    if (count === 1) {
      return { ok: true, data: { content: 'alpha\nbeta', mode: 'text', isBinary: false, truncated: true, totalBytes: 600000, encoding: 'utf-8', offset: 0, nextOffset: 11 } };
    }
    if (count === 2) {
      return { ok: true, data: { content: 'gamma', mode: 'text', isBinary: false, truncated: false, totalBytes: 600000, encoding: 'utf-8', offset: 11, nextOffset: 16 } };
    }
    return { ok: true, data: { content: 'tail', mode: 'text', isBinary: false, truncated: false, totalBytes: 600000, encoding: 'utf-8', offset: 599996, nextOffset: 600000 } };
  };
  const { source, state: api, props, requests, hooks } = await loadModal({
    props: { show: true, entry: { path: '/logs/app.log', name: 'app.log', size: 600000 } },
    httpHandler,
  });
  const statusSource = await readFile(PREVIEW_STATUS_URL, 'utf8');
  const storage = new Map();
  const text = await loadTextPane({ storage, props: { mode: 'reader', content: 'a & b amp c' } });
  try {
    await flush();
    assert.equal(api.effectiveMode.value, 'reader', '.txt/.log 应默认进入等宽阅读模式');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].init.method, 'GET');
    assert.deepEqual(
      { path: requests[0].init.params.path, mode: requests[0].init.params.mode, offset: requests[0].init.params.offset, maxBytes: requests[0].init.params.maxBytes },
      { path: '/logs/app.log', mode: 'auto', offset: 0, maxBytes: 262144 },
    );
    assert.equal(api.truncated.value, true);
    assert.equal(api.totalBytes.value, 600000);
    assert.equal(api.loaded.value, 'alpha\nbeta');
    assert.equal(api.encodingLabel.value, 'UTF-8');

    api.loadMore();
    await flush();
    assert.equal(requests.length, 2);
    assert.equal(requests[1].init.params.mode, 'text');
    assert.equal(requests[1].init.params.offset, 11, '加载更多必须沿用服务端 nextOffset');
    assert.equal(api.loaded.value, 'alpha\nbetagamma');
    assert.equal(api.truncated.value, false);

    api.truncated.value = true;
    api.loadTail();
    await flush();
    assert.equal(requests.length, 3);
    assert.equal(requests[2].init.params.offset, -1, '跳至尾部应请求负偏移分块');
    assert.equal(api.loaded.value, 'tail');

    // TextPreviewPane：换行/字号默认值与持久化
    const pane = text.state;
    assert.equal(pane.wrap.value, true);
    assert.equal(pane.fontSize.value, 15);
    pane.toggleWrap();
    assert.equal(pane.wrap.value, false);
    assert.equal(JSON.parse(storage.get('lwt.preview.text.wrap')), false);
    pane.toggleWrap();
    assert.equal(pane.wrap.value, true);
    pane.incFont();
    assert.equal(pane.fontSize.value, 16);
    pane.decFont();
    pane.decFont();
    assert.equal(pane.fontSize.value, 14);
    for (let i = 0; i < 10; i += 1) pane.decFont();
    assert.equal(pane.fontSize.value, 12);
    for (let i = 0; i < 20; i += 1) pane.incFont();
    assert.equal(pane.fontSize.value, 22);
    assert.equal(JSON.parse(storage.get('lwt.preview.text.fontSize')), 22);

    // 查找高亮：实体边界不破坏（原文分段后转义）
    pane.query.value = 'amp';
    assert.equal(pane.matchCount.value, 1, '仅统计原文中的 amp，不命中 &amp; 实体内部');
    assert.equal(pane.highlighted.value, 'a &amp; b <mark class="bg-action/20 text-action-soft rounded px-0.5">amp</mark> c');
    assert.doesNotMatch(pane.highlighted.value, /&<mark>/);
    await pane.copyAll();
    assert.equal(text.copied[0], 'a & b amp c');

    // Ctrl/Cmd+F 聚焦查找框（reader/text 均支持）
    let focused = 0;
    pane.searchRef.value = { focus() { focused += 1; }, select() {} };
    let prevented = 0;
    text.env.win.dispatch('keydown', { key: 'f', ctrlKey: true, metaKey: false, preventDefault() { prevented += 1; } });
    await nextTick();
    assert.equal(focused, 1);
    assert.equal(prevented, 1);

    // text 模式也支持查找与复制
    text.props.mode = 'text';
    await nextTick();
    assert.equal(pane.isTextMode.value, true);
    assert.match(text.source, /reader|text/);
    assert.match(text.source, /font-mono/);
    assert.match(text.source, /wrap \? 'whitespace-pre-wrap break-words' : 'whitespace-pre'/);
    assert.match(text.source, /fontSize: fontSize \+ 'px'/);
    assert.match(text.source, /data-testid="preview-text-toolbar"/);
    assert.match(text.source, /换行：开/);
    assert.match(text.source, /复制全文/);
    assert.match(statusSource, /data-testid="preview-truncation-bar"/);
    assert.match(statusSource, /加载更多/);
    assert.match(statusSource, /跳至尾部/);
    assert.match(source, /已截断/);
    assert.equal(props.entry.name, 'app.log');
  } finally {
    text.hooks.unmounted.forEach((fn) => fn());
    hooks.unmounted.forEach((fn) => fn());
  }
});

test('MOBILE-FILE-PREVIEW-02B: JSON 合法/语法错误提示与轻量折叠', async () => {
  const pane = await loadTextPane({ props: { mode: 'json', content: '{\n  "a": { "b": 1 },\n  "c": [1, 2]\n}' } });
  try {
    const state = pane.state;
    assert.equal(state.json.value.valid, true);
    const foldable = state.visibleJsonLines.value.filter((line) => line.foldable);
    assert.ok(foldable.length >= 1, 'JSON 对象/数组应提供折叠按钮');
    const before = state.visibleJsonLines.value.length;
    const openIndex = foldable[0].index;
    state.toggleFold(openIndex);
    assert.ok(state.visibleJsonLines.value.length < before, '折叠后应隐藏子节点行');
    const collapsedLine = state.visibleJsonLines.value.find((line) => line.index === openIndex);
    assert.equal(collapsedLine.collapsed, true);
    state.toggleFold(openIndex);
    assert.equal(state.visibleJsonLines.value.length, before);
    assert.match(pane.source, /JSON 有效/);
    assert.match(pane.source, /JSON 语法错误/);
    assert.match(pane.source, /aria-expanded/);

    pane.props.content = '{ broken json';
    await nextTick();
    assert.equal(state.json.value.valid, false);
    assert.ok(state.json.value.error.length > 0);
  } finally {
    pane.hooks.unmounted.forEach((fn) => fn());
  }
});

test('MOBILE-FILE-PREVIEW-03: 顶部下滑手势按阈值关闭、忽略交互控件与其他指针', async () => {
  const { state: api, events, hooks } = await loadModal({
    props: { show: true, entry: { path: '/docs/readme.md', name: 'readme.md', size: 8 } },
  });
  try {
    await flush();
    let prevented = 0;
    const capture = { set: 0, release: 0 };
    const currentTarget = {
      setPointerCapture() { capture.set += 1; },
      releasePointerCapture() { capture.release += 1; },
    };
    const target = { closest: () => null };
    const makeEvent = (overrides = {}) => ({
      pointerType: 'touch',
      pointerId: 1,
      clientX: 100,
      clientY: 100,
      target,
      currentTarget,
      cancelable: true,
      preventDefault() { prevented += 1; },
      ...overrides,
    });

    api.onSwipeStart(makeEvent());
    assert.equal(capture.set, 1);
    api.onSwipeMove(makeEvent({ clientY: 150 }));
    assert.equal(api.swipeOffset.value, 50);
    api.onSwipeEnd(makeEvent({ clientY: 150 }));
    assert.equal(api.swipeOffset.value, 0);
    assert.equal(events.filter((item) => item.event === 'close').length, 0, '未达阈值不关闭');
    assert.match(api.panelStyle.value.transition, /transform/);

    api.onSwipeStart(makeEvent({ pointerId: 2, clientY: 100 }));
    api.onSwipeMove(makeEvent({ pointerId: 2, clientX: 130, clientY: 220 }));
    assert.ok(api.swipeOffset.value >= 80);
    assert.ok(prevented > 0);
    assert.match(api.panelStyle.value.transform, /translateY\(/);
    api.onSwipeEnd(makeEvent({ pointerId: 2, clientY: 220 }));
    assert.equal(api.swipeOffset.value, 0);
    assert.equal(events.filter((item) => item.event === 'close').length, 1, '达到阈值应关闭');
    assert.equal(capture.release, 2, '每次手势结束均应释放指针捕获');

    const interactiveTarget = { closest: (selector) => (String(selector).includes('button') ? {} : null) };
    api.onSwipeStart(makeEvent({ pointerId: 3, target: interactiveTarget }));
    api.onSwipeMove(makeEvent({ pointerId: 3, clientY: 300 }));
    assert.equal(api.swipeOffset.value, 0, '按钮/选择框起手不得触发下滑关闭');
    api.onSwipeEnd(makeEvent({ pointerId: 3, clientY: 300 }));

    api.onSwipeStart(makeEvent({ pointerId: 4, pointerType: 'mouse' }));
    api.onSwipeMove(makeEvent({ pointerId: 4, clientY: 300 }));
    assert.equal(api.swipeOffset.value, 0, '鼠标拖动不触发下滑关闭');

    api.onSwipeStart(makeEvent({ pointerId: 5, clientX: 100, clientY: 100 }));
    api.onSwipeMove(makeEvent({ pointerId: 5, clientX: 260, clientY: 120 }));
    assert.equal(api.swipeOffset.value, 0, '横向滑动不得触发下滑关闭');
    api.onSwipeMove(makeEvent({ pointerId: 5, clientX: 100, clientY: 180 }));
    assert.equal(api.swipeOffset.value, 80);
    api.onSwipeCancel();
    assert.equal(api.swipeOffset.value, 0);
  } finally {
    hooks.unmounted.forEach((fn) => fn());
  }
});

test('MOBILE-FILE-PREVIEW-04: 浏览器返回键关闭弹窗，普通关闭与取消后同步历史记录', async () => {
  const env = createBrowserEnv();
  const { state: api, props, events, confirmCalls, hooks, env: loadedEnv } = await loadModal({
    env,
    props: { entry: { path: '/src/app.js', name: 'app.js', size: 10 } },
  });
  try {
    await flush();
    props.show = true;
    await nextTick();
    await flush();
    assert.equal(loadedEnv.history.pushed.length, 1);
    assert.equal(loadedEnv.history.pushed[0].__lwtPreviewModal, true, '打开弹窗应压入历史标记');

    loadedEnv.history.state = { base: true };
    loadedEnv.win.dispatch('popstate');
    assert.equal(events.filter((item) => item.event === 'close').length, 1, '浏览器返回应触发关闭');
    props.show = false;
    await nextTick();
    assert.equal(loadedEnv.history.backCalls, 0, '返回键已消费历史，不得重复 back');

    props.show = true;
    await nextTick();
    await flush();
    assert.equal(loadedEnv.history.pushed.length, 2);
    api.handleClose();
    assert.equal(events.filter((item) => item.event === 'close').length, 2);
    props.show = false;
    await nextTick();
    assert.equal(loadedEnv.history.backCalls, 1, '按钮/手势关闭需弹出预览历史标记');

    props.entry = { path: '/docs/note.txt', name: 'note.txt', size: 12 };
    props.show = true;
    await nextTick();
    await flush();
    api.onCodeInput('dirty');
    assert.equal(api.dirty.value, true);
    loadedEnv.history.state = { base: true };
    loadedEnv.win.dispatch('popstate');
    assert.equal(confirmCalls.length, 1, '返回键遇到未保存修改应保留脏态确认');
    assert.equal(events.filter((item) => item.event === 'close').length, 2, '确认前不得直接关闭');
    confirmCalls[0].onConfirm();
    assert.equal(events.filter((item) => item.event === 'close').length, 3);
  } finally {
    hooks.unmounted.forEach((fn) => fn());
  }
});

test('MOBILE-FILE-PREVIEW-04B: 键盘 Esc 层级、F 全屏、? 帮助、Tab 焦点循环与打开聚焦', async () => {
  const env = createBrowserEnv();
  let modalFocusCalls = 0;
  let restoreCalls = 0;
  const triggerEl = { focus() { restoreCalls += 1; } };
  env.doc.activeElement = triggerEl;
  const { state: api, props, events, env: loadedEnv, hooks } = await loadModal({
    env,
    props: { show: false, entry: { path: '/docs/note.txt', name: 'note.txt', size: 12 } },
  });
  try {
    await flush();
    api.modalRef.value = { focus() { modalFocusCalls += 1; }, querySelectorAll: () => [] };
    props.show = true;
    await nextTick();
    await flush();
    assert.equal(modalFocusCalls, 1, '打开弹窗应聚焦弹窗根容器而非关闭按钮，避免移动端蓝色焦点框');
    assert.equal(api.modalRef.value.focus !== undefined, true);
    let prevented = 0;
    const key = (value, extra = {}) => {
      const event = { key: value, preventDefault() { prevented += 1; }, ...extra };
      loadedEnv.win.dispatch('keydown', event);
      return event;
    };
    key('f');
    assert.equal(api.isFullscreen.value, true, 'F 切换弹窗全屏');
    key('?');
    assert.equal(api.helpOpen.value, true, '? 打开快捷键帮助');
    key('Escape');
    assert.equal(api.helpOpen.value, false, 'Esc 先关闭帮助浮层');
    assert.equal(api.isFullscreen.value, true, '帮助关闭不退出全屏');
    key('Escape');
    assert.equal(api.isFullscreen.value, false, '再次 Esc 退出弹窗全屏');
    assert.equal(events.filter((item) => item.event === 'close').length, 0);
    key('Escape');
    assert.equal(events.filter((item) => item.event === 'close').length, 1, '最后 Esc 关闭弹窗');
    props.show = false;
    await nextTick();
    assert.equal(restoreCalls, 1, '关闭后应恢复触发元素焦点');
    assert.match(api.panelStyle.value.paddingLeft, /safe-area-inset-left/);
    assert.ok(prevented > 0);

    // Tab 焦点陷阱首尾循环（重新打开弹窗）
    props.show = true;
    await nextTick();
    const first = { focus() { this.focused = true; } };
    const last = { focus() { this.focused = true; } };
    const root = {
      querySelectorAll: () => [first, last],
    };
    api.modalRef.value = root;
    env.doc.activeElement = last;
    const tabEvent = { key: 'Tab', shiftKey: false, preventDefault() { this.prevented = true; } };
    loadedEnv.win.dispatch('keydown', tabEvent);
    assert.equal(first.focused, true, '末项 Tab 应循环回首项');
    assert.equal(tabEvent.prevented, true);
    env.doc.activeElement = first;
    const shiftTab = { key: 'Tab', shiftKey: true, preventDefault() { this.prevented = true; } };
    loadedEnv.win.dispatch('keydown', shiftTab);
    assert.equal(last.focused, true, '首项 Shift+Tab 应循环到末项');
  } finally {
    hooks.unmounted.forEach((fn) => fn());
  }
});

test('MOBILE-FILE-PREVIEW-05: 图片双指缩放/拖动/快捷键、PDF/音频/视频子面板接入与统一工具条', async () => {
  const media = await loadImagePane({
    props: { siblings: [{ path: '/photos/a.png' }, { path: '/photos/b.png' }] },
  });
  try {
    const { state: pane, hooks, env } = media;
    pane.imageStageRef.value = { clientWidth: 400, clientHeight: 300 };
    pane.imageElRef.value = { offsetWidth: 800, offsetHeight: 600 };
    pane.imageLoading.value = false;
    const pointerEvent = (overrides = {}) => ({
      pointerId: 1,
      pointerType: 'touch',
      button: 0,
      clientX: 100,
      clientY: 100,
      target: { closest: () => null },
      currentTarget: { setPointerCapture() {}, releasePointerCapture() {} },
      ...overrides,
    });

    pane.onImagePointerDown(pointerEvent({ pointerId: 1, clientX: 100, clientY: 100 }));
    pane.onImagePointerDown(pointerEvent({ pointerId: 2, clientX: 200, clientY: 100 }));
    pane.onImagePointerMove(pointerEvent({ pointerId: 2, clientX: 300, clientY: 100 }));
    assert.equal(pane.imageZoom.value, 2, '双指张开应按距离比例放大图片');
    assert.equal(pane.useOriginalImage.value, true, '放大超过 1.1 倍应切到原图');
    assert.equal(pane.imageDragging.value, true);
    pane.onImagePointerUp(pointerEvent({ pointerId: 1 }));
    pane.onImagePointerUp(pointerEvent({ pointerId: 2 }));
    assert.equal(pane.imageDragging.value, false, '所有指针抬起后结束拖拽');

    pane.fitImage();
    assert.equal(pane.imageZoom.value, 1);
    pane.onImagePointerDown(pointerEvent({ pointerId: 3, clientX: 100, clientY: 100 }));
    pane.onImagePointerMove(pointerEvent({ pointerId: 3, clientX: 150, clientY: 130 }));
    assert.match(pane.imageStyle.value.transform, /translate\(50px, 30px\)/, '单指拖动应平移图片');
    pane.onImagePointerUp(pointerEvent({ pointerId: 3 }));

    // 未放大状态下移动端单指左右滑动切图（水平位移 > 50px 且明显大于垂直位移）
    media.props.siblings = [{ path: '/photos/a.png' }, { path: '/photos/b.png' }, { path: '/photos/c.png' }];
    const swipeBefore = media.events.filter((item) => item.event === 'select-entry').length;
    const swipe = (pointerId, fromX, toX, fromY = 100, toY = 105) => {
      pane.onImagePointerDown(pointerEvent({ pointerId, clientX: fromX, clientY: fromY }));
      pane.onImagePointerMove(pointerEvent({ pointerId, clientX: toX, clientY: toY }));
      pane.onImagePointerUp(pointerEvent({ pointerId, clientX: toX, clientY: toY }));
    };
    pane.fitImage();
    swipe(10, 250, 170);
    assert.equal(media.events.filter((item) => item.event === 'select-entry').length, swipeBefore + 1, '左滑应切换到下一张');
    assert.equal(media.events[media.events.length - 1].payload.path, '/photos/b.png');
    swipe(11, 100, 190);
    assert.equal(media.events.filter((item) => item.event === 'select-entry').length, swipeBefore + 2, '右滑应切换到上一张');
    assert.equal(media.events[media.events.length - 1].payload.path, '/photos/c.png');
    assert.equal(pane.imagePan.value.x, 0, '滑动切图不应残留横向平移偏移');
    assert.equal(pane.imagePan.value.y, 0, '滑动切图不应残留纵向平移偏移');
    swipe(12, 250, 170, 100, 210);
    assert.equal(media.events.filter((item) => item.event === 'select-entry').length, swipeBefore + 2, '纵向更大的手势不应触发切图');
    pane.zoomIn();
    swipe(13, 250, 150);
    assert.equal(media.events.filter((item) => item.event === 'select-entry').length, swipeBefore + 2, '放大状态不应触发滑动切图');
    pane.fitImage();

    // 快捷键 + / - / 0 / 1 / R / 左右切换
    const press = (key) => {
      let prevented = 0;
      env.win.dispatch('keydown', { key, preventDefault() { prevented += 1; }, ctrlKey: false, metaKey: false, altKey: false });
      return prevented;
    };
    assert.ok(press('+') > 0);
    assert.equal(pane.imageZoom.value, 1.25, '+ 放大');
    press('-');
    assert.equal(pane.imageZoom.value, 1, '- 缩小');
    press('r');
    assert.equal(pane.imageRotate.value, 90, 'R 旋转 90°');
    press('1');
    assert.equal(pane.imageActualSize.value, true, '1 切换 1:1');
    press('0');
    assert.equal(pane.imageActualSize.value, false, '0 适应窗口');
    press('ArrowRight');
    assert.equal(media.events.filter((item) => item.event === 'select-entry').length, swipeBefore + 3, '→ 切换下一张');

    assert.match(media.source, /touch-none/);
    assert.match(media.source, /@pointerdown="onImagePointerDown\(\$event\)"/);
    assert.match(media.source, /@pointermove="onImagePointerMove\(\$event\)"/);
    assert.match(media.source, /@pointerup="onImagePointerUp\(\$event\)"/);
    assert.match(media.source, /@pointercancel="onImagePointerUp\(\$event\)"/);
    assert.match(media.source, /class="preview-toolbar/);
    assert.match(media.source, /data-testid="image-toolbar"/);
    assert.doesNotMatch(media.source, /overflow-x-auto/, '移动端图片工具栏不得使用横向滚动容器');
    assert.match(media.source, /flex-nowrap/, '移动端图片工具栏应保持单行不换行');
    assert.doesNotMatch(media.source, /\bflex-wrap\b/, '移动端图片底栏不得折行产生孤儿按钮');
    assert.match(media.source, /flex-nowrap items-center justify-center/, '图片工具栏应单行居中对齐');
    assert.match(media.source, /data-testid="image-fit-toggle"/, '1:1 与适应窗口应合并为单一双态按钮');
    assert.doesNotMatch(media.source, /<AppIcon name="refresh"/, '图片底栏不得保留重复的圆形箭头重置图标');
    assert.match(media.source, /data-testid="image-reader-mode"/);
    assert.match(media.source, /data-testid="image-translate-btn"/);
    assert.match(media.source, /v-if="!isFullscreen"[^>]*data-testid="image-fullscreen-btn"/, '全屏态下底栏不得重复渲染退出全屏按钮');
    assert.match(media.source, /preview-icon-btn/);
    assert.match(media.source, /:aria-pressed=/);
    assert.match(media.source, /原图/);
    assert.match(media.source, /缩略图/);
    assert.match(media.source, /<AppIcon name="chevron-left"/);
    assert.match(media.source, /<AppIcon name="zoomIn"/);
    assert.doesNotMatch(media.source, /‹|›/);
    assert.doesNotMatch(media.source, /h-8\s+leading-none/);
  } catch (error) {
    media.hooks.unmounted.forEach((fn) => fn());
    throw error;
  }

  const routerSource = await readFile(MEDIA_URL, 'utf8');
  const pdfSource = await readFile(PDF_URL, 'utf8');
  const audioSource = await readFile(AUDIO_URL, 'utf8');
  const videoSource = await readFile(VIDEO_URL, 'utf8');
  assert.match(routerSource, /const mediaCache = \{ key: '', url: '' \}/);
  assert.match(routerSource, /<PdfPreviewPane\b/);
  assert.match(routerSource, /<ImagePreviewPane\b/);
  assert.match(routerSource, /<AudioPreviewPane\b/);
  assert.match(routerSource, /<VideoPlayerPane\b/);
  assert.match(pdfSource, /<iframe/);
  assert.match(pdfSource, /新标签页打开/);
  assert.match(pdfSource, /preview-toolbar/);
  assert.match(pdfSource, /aria-expanded/);
  assert.match(audioSource, /preview-toolbar/);
  assert.match(audioSource, /preview-range/);
  assert.match(audioSource, /togglePlay/);
  assert.match(audioSource, /toggleMute/);
  assert.match(audioSource, /cycleRate/);
  assert.match(audioSource, /formatPlaybackTime/);
  assert.match(audioSource, /parseStoredProgress/);
  assert.match(audioSource, /clampResumeTime/);
  assert.match(audioSource, /readUiStorage/);
  assert.match(audioSource, /writeUiStorage/);
  assert.match(audioSource, /下载原文件/);
  assert.doesNotMatch(audioSource, /<audio[^>]*\bcontrols\b/, '音频应使用自定义控制条而非原生 controls');
  assert.match(audioSource, /data-testid="audio-controls"/);
  assert.match(videoSource, /lwt-vp-big-play/);
  assert.match(videoSource, /useVideoPlayer\(props, emit\)/);
});

test('MOBILE-FILE-PREVIEW-06: 文件类型路由覆盖 PDF/图片/视频/音频/文本与视频控制器接入', async () => {
  const modal = await loadModal();
  try {
    const cases = [
      ['/files/report.pdf', 'report.pdf', 'pdf', 'media'],
      ['/files/photo.jpg', 'photo.jpg', 'image', 'media'],
      ['/files/movie.mp4', 'movie.mp4', 'video', 'media'],
      ['/files/song.mp3', 'song.mp3', 'audio', 'media'],
      ['/files/notes.txt', 'notes.txt', '', 'reader'],
    ];
    for (const [path, name, kind, mode] of cases) {
      modal.props.entry = { path, name, size: 1024 };
      await nextTick();
      if (mode === 'media') {
        assert.equal(modal.state.mediaKind.value, kind, `${name} 媒体类型识别错误`);
      } else {
        assert.equal(modal.state.mediaKind.value, '', `${name} 不应误判为媒体`);
      }
      assert.equal(modal.state.effectiveMode.value, mode, `${name} 默认预览模式错误`);
      assert.ok(modal.state.availableModes.value.includes('auto'), `${name} 打开方式应包含自动`);
      if (kind === 'pdf') {
        assert.deepEqual(Array.from(modal.state.availableModes.value), ['auto', 'media'], '.pdf 仅提供自动与媒体预览');
      }
      if (name === 'notes.txt') {
        assert.deepEqual(Array.from(modal.state.availableModes.value), ['auto', 'reader', 'text'], '.txt 不显示媒体/EPUB 等无效模式');
      }
    }
    const videoSource = await readFile(VIDEO_URL, 'utf8');
    const markdownSource = await readFile(MARKDOWN_URL, 'utf8');
    const extraSource = await readFile(EXTRA_URL, 'utf8');
    assert.match(videoSource, /useVideoPlayer\(props, emit\)/);
    assert.match(modal.source, /<MediaPreviewPane\b/);
    assert.match(modal.source, /<TextPreviewPane\b/);
    assert.match(modal.source, /<MarkdownPreviewPane\b/);
    assert.match(markdownSource, /renderMarkdown/);
    assert.match(markdownSource, /copyToClipboard/);
    assert.match(extraSource, /<EpubPreviewPane\b/);
    assert.match(extraSource, /<ArchivePreviewPane\b/);
    assert.match(extraSource, /<CsvPreviewPane\b/);
  } finally {
    modal.hooks.unmounted.forEach((fn) => fn());
  }
});


test('MOBILE-FILE-PREVIEW-07: 移动端文件信息抽屉经「更多」溢出菜单可达且仅挂载单实例', async () => {
  const { source, state, hooks } = await loadModal({ props: { show: false } });
  try {
    assert.equal((source.match(/<PreviewInfoDrawer\b/g) || []).length, 1, 'PreviewInfoDrawer 只能挂载单实例，避免重复监听 I 快捷键');
    assert.match(source, /ref="infoDrawerRef"/);
    assert.match(source, /data-testid="preview-info-overflow"/);
    assert.match(source, /@click="openInfoDrawer\(\); close\(\)"/);
    let toggled = 0;
    state.infoDrawerRef.value = { toggleOpen() { toggled += 1; } };
    state.openInfoDrawer();
    assert.equal(toggled, 1, '移动端「文件信息」菜单项应能打开同一个信息抽屉');
  } finally {
    hooks.unmounted.forEach((fn) => fn());
  }
});
