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

const APP_ROOT = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/', import.meta.url);
const appUrl = (rel) => new URL(rel, APP_ROOT);
const STRIP_URL = appUrl('components/preview/ImageStripReaderPane.js');
const TRANSLATE_URL = appUrl('components/preview/ImageTranslateOverlay.js');
const IMAGE_URL = appUrl('components/preview/ImagePreviewPane.js');
const MODAL_URL = appUrl('components/FilePreviewModal.js');
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function syntheticModule(name, values, context) {
  return new vm.SyntheticModule(Object.keys(values), function () {
    for (const [key, value] of Object.entries(values)) this.setExport(key, value);
  }, { identifier: name, context });
}
function createStorage(seed = {}) {
  const map = new Map(Object.entries(seed).map(([key, value]) => [key, JSON.stringify(value)]));
  return {
    map,
    readUiStorage: (key, fallback = null) => (map.has(key) ? JSON.parse(map.get(key)) : fallback),
    writeUiStorage: (key, value) => { map.set(key, JSON.stringify(value)); return true; },
  };
}
function createVueModule(context, hooks) {
  return syntheticModule('vue', {
    computed, defineComponent: (value) => value, nextTick, reactive, ref, watch,
    onBeforeUnmount: (fn) => hooks.unmounted.push(fn),
    onMounted: (fn) => hooks.mounted.push(fn),
  }, context);
}
function createBrowserEnv() {
  const winListeners = new Map();
  const docListeners = new Map();
  const track = (map, type, fn, add) => {
    if (!map.has(type)) map.set(type, new Set());
    if (add) map.get(type).add(fn);
    else map.get(type).delete(fn);
  };
  const doc = {
    activeElement: null,
    createElement(tag) {
      if (String(tag).toLowerCase() === 'canvas') {
        return { width: 0, height: 0, getContext: () => ({ drawImage() {} }), toDataURL: () => 'data:image/jpeg;base64,FAKE' };
      }
      return {};
    },
    addEventListener(type, fn) { track(docListeners, type, fn, true); },
    removeEventListener(type, fn) { track(docListeners, type, fn, false); },
  };
  const win = {
    location: { origin: 'http://127.0.0.1:5270', hash: '' },
    addEventListener(type, fn) { track(winListeners, type, fn, true); },
    removeEventListener(type, fn) { track(winListeners, type, fn, false); },
    dispatch(type, event = {}) { for (const fn of [...(winListeners.get(type) || [])]) fn(event); },
  };
  return { win, doc, winListeners, docListeners };
}
function stubIcon(context) {
  return syntheticModule('AppIcon', { default: defineComponent({ name: 'AppIcon', template: '<i></i>' }) }, context);
}

async function evaluateModule(url, context, link, identifier) {
  const mod = new vm.SourceTextModule(await readFile(url, 'utf8'), { context, identifier: identifier || String(url) });
  await mod.link(link);
  await mod.evaluate();
  return mod;
}

async function loadStrip(options = {}) {
  const env = createBrowserEnv();
  const hooks = { mounted: [], unmounted: [] };
  const storage = options.storage || createStorage();
  const events = [];
  const observers = [];
  class FakeIntersectionObserver {
    constructor(callback, config) { this.callback = callback; this.config = config; this.observed = []; this.disconnected = false; observers.push(this); }
    observe(node) { this.observed.push(node); }
    disconnect() { this.disconnected = true; }
  }
  const context = vm.createContext({
    window: env.win, document: env.doc, console, setTimeout, clearTimeout, Date,
    IntersectionObserver: FakeIntersectionObserver,
  });
  const vue = createVueModule(context, hooks);
  const client = syntheticModule('client', {
    buildAuthorizedUrl: (url, params) => `${url}?${new URLSearchParams(params).toString()}`,
    readUiStorage: storage.readUiStorage,
    writeUiStorage: storage.writeUiStorage,
  }, context);
  const api = syntheticModule('config', { API: { files: { download: '/api/files/download', thumbnail: '/api/files/thumbnail' } } }, context);
  const mod = await evaluateModule(STRIP_URL, context, (specifier) => {
    if (specifier === 'vue') return vue;
    if (specifier === '../../api/client.js') return client;
    if (specifier === '../../config.js') return api;
    if (specifier === '../AppIcon.js') return stubIcon(context);
    throw new Error(`unexpected strip import: ${specifier}`);
  }, 'ImageStripReaderPane');
  const siblingList = options.siblings || Array.from({ length: 12 }, (_, i) => ({ path: `/comic/p${String(i + 1).padStart(2, '0')}.png`, name: `p${String(i + 1).padStart(2, '0')}.png` }));
  const props = reactive({
    filePath: siblingList[2].path,
    target: 'container',
    siblings: siblingList,
    initialIndex: options.initialIndex ?? 2,
    initialOffsetRatio: 0,
    fitWidth: 100,
    isFullscreen: false,
  });
  const state = mod.namespace.default.setup(props, { emit: (event, payload) => events.push({ event, payload }) });
  for (const fn of hooks.mounted) await fn();
  await nextTick();
  return { mod, state, props, storage, events, hooks, observers, env };
}

function makeLayoutRoot() {
  const nodes = Array.from({ length: 12 }, (_, index) => ({
    index,
    dataset: { pageIndex: String(index) },
    offsetTop: index * 800,
    offsetHeight: 800,
  }));
  return {
    scrollTop: 0,
    clientHeight: 600,
    scrollHeight: 9600,
    querySelectorAll: (selector) => (selector === '[data-page-index]' ? nodes : []),
    scrollTo({ top }) { this.scrollTop = top; },
    nodes,
  };
}

test('IMAGE-MODE-01: 条漫面板按 siblings 懒加载、离屏释放并同步页码与进度', async () => {
  const pane = await loadStrip();
  try {
    const { state, storage, events, observers } = pane;
    state.scrollRef.value = makeLayoutRoot();
    assert.equal(state.shouldMount(0), false, '初始仅挂载当前页邻近窗口');
    assert.equal(state.shouldMount(1), true);
    assert.equal(state.shouldMount(3), true);
    assert.equal(state.shouldMount(10), false, '远端页面不得一次性挂载');
    assert.equal(observers.length, 1, '应创建 IntersectionObserver');

    observers[0].callback([{ target: { dataset: { pageIndex: '10' } }, isIntersecting: true }]);
    assert.equal(state.shouldMount(10), true, '进入视口邻近区应懒加载');
    state.scrollRef.value.scrollTop = 2500;
    state.onScroll();
    assert.equal(state.activeIndex.value, 3, '滚动后应按顶部位置同步当前页');
    assert.equal(events[events.length - 1].event, 'active-change');
    assert.equal(events[events.length - 1].payload.index, 3);
    observers[0].callback([{ target: { dataset: { pageIndex: '10' } }, isIntersecting: false }]);
    assert.equal(state.shouldMount(10), false, '离屏远端页面应释放');
    const store = JSON.parse(storage.map.get('lwt.image.progress.v1'));
    const record = store['container|/comic'];
    assert.equal(record.path, '/comic/p04.png');
    assert.equal(record.index, 3);
    assert.ok(record.offsetRatio >= 0 && record.offsetRatio <= 1);

    state.goToPage(1, false);
    assert.equal(state.scrollRef.value.scrollTop, 800, '跳页应滚动到目标页顶部');
    state.onPageLoad(3, { target: { naturalWidth: 400, naturalHeight: 1200 } });
    assert.equal(state.pageRatio(3), 3, '加载后应记录真实页面比例');
  } finally {
    pane.hooks.unmounted.forEach((fn) => fn());
  }
});

test('IMAGE-MODE-02: 条漫滚动点击画面发出控制条显隐信号，失败回退原图后可重试', async () => {
  const pane = await loadStrip();
  try {
    const { state } = pane;
    state.onStageClick({ target: { closest: () => null } });
    assert.equal(pane.events.filter((item) => item.event === 'toggle-controls').length, 1);
    state.onStageClick({ target: { closest: () => ({}) } });
    assert.equal(pane.events.filter((item) => item.event === 'toggle-controls').length, 1, '点击按钮不应触发控制条切换');
    state.onPageError(2);
    assert.match(state.pageSrc(state.pages.value[2], 2), /download/, '缩略图失败应先回退原图');
    state.onPageError(2);
    assert.equal(state.failed[2], true);
    state.retryPage(2);
    assert.equal(state.failed[2], undefined);
    assert.equal(state.shouldMount(2), true);
  } finally {
    pane.hooks.unmounted.forEach((fn) => fn());
  }
});

async function loadImagePane(options = {}) {
  const source = await readFile(IMAGE_URL, 'utf8');
  const env = options.env || createBrowserEnv();
  const hooks = { mounted: [], unmounted: [] };
  const storage = options.storage || createStorage();
  const events = [];
  const context = vm.createContext({
    window: env.win, document: env.doc, console, setTimeout, clearTimeout,
    Image: class { set src(value) { this._src = value; } },
    IntersectionObserver: undefined,
  });
  const vue = createVueModule(context, hooks);
  const client = syntheticModule('client', {
    buildAuthorizedUrl: (url, params) => `${url}?${new URLSearchParams(params).toString()}`,
    readUiStorage: storage.readUiStorage,
    writeUiStorage: storage.writeUiStorage,
  }, context);
  const api = syntheticModule('config', { API: { files: { download: '/api/files/download', thumbnail: '/api/files/thumbnail' } } }, context);
  const stripLink = (specifier) => {
    if (specifier === 'vue') return vue;
    if (specifier === '../../api/client.js') return client;
    if (specifier === '../../config.js') return api;
    if (specifier === '../AppIcon.js') return stubIcon(context);
    throw new Error(`unexpected strip import: ${specifier}`);
  };
  const stripMod = await evaluateModule(STRIP_URL, context, stripLink, 'ImageStripReaderPane');
  const translateMod = syntheticModule('ImageTranslateOverlay', {
    default: defineComponent({ name: 'ImageTranslateOverlay', template: '<div></div>' }),
  }, context);
  const mod = await evaluateModule(IMAGE_URL, context, (specifier) => {
    if (specifier === 'vue') return vue;
    if (specifier === '../../api/client.js') return client;
    if (specifier === '../../config.js') return api;
    if (specifier === '../AppIcon.js') return stubIcon(context);
    if (specifier === '../EmptyState.js') return syntheticModule('EmptyState', { default: defineComponent({ name: 'EmptyState', template: '<div></div>' }) }, context);
    if (specifier === './ImageStripReaderPane.js') return stripMod;
    if (specifier === './ImageTranslateOverlay.js') return translateMod;
    throw new Error(`unexpected ImagePreviewPane import: ${specifier}`);
  }, 'ImagePreviewPane');
  const siblings = options.siblings || Array.from({ length: 5 }, (_, i) => ({ path: `/comic/p0${i + 1}.png`, name: `p0${i + 1}.png` }));
  const props = reactive({
    filePath: '/comic/p02.png', fileName: 'p02.png', target: 'container',
    mediaUrl: '/api/files/download?path=%2Fcomic%2Fp02.png&target=container&inline=true',
    siblings, isFullscreen: false, ...(options.props || {}),
  });
  const state = mod.namespace.default.setup(props, { emit: (event, payload) => events.push({ event, payload }) });
  hooks.mounted.forEach((fn) => fn());
  return { source, state, props, storage, events, hooks };
}

test('IMAGE-MODE-03: 单页/条漫切换保持当前页、持久化偏好并同步选中的图片', async () => {
  const storage = createStorage();
  const first = await loadImagePane({ storage });
  try {
    assert.equal(first.state.readerMode.value, 'single');
    assert.equal(first.state.fitToggleLabel.value, '1:1');
    first.state.zoomActual();
    assert.equal(first.state.fitToggleLabel.value, '适应', '1:1 状态应显示适应动作');
    first.state.fitImage();
    assert.equal(first.state.fitToggleLabel.value, '1:1');
    first.state.zoomIn();
    assert.equal(first.state.fitToggleLabel.value, '适应', '放大后应显示适应');
    first.state.fitImage();
    first.state.rotateImage();
    assert.equal(first.state.fitToggleLabel.value, '适应', '旋转后应显示适应');
    first.state.toggleReaderMode();
    assert.equal(first.state.readerMode.value, 'strip');
    assert.equal(JSON.parse(storage.map.get('lwt.image.reader.prefs.v1')).mode, 'strip');
    first.state.onStripActive({ index: 3 });
    assert.equal(first.state.stripEntry.value.path, '/comic/p04.png');
    first.state.toggleReaderMode();
    assert.equal(first.state.readerMode.value, 'single');
    assert.equal(first.events[first.events.length - 1].event, 'select-entry');
    assert.equal(first.events[first.events.length - 1].payload.path, '/comic/p04.png');
    assert.equal(JSON.parse(storage.map.get('lwt.image.reader.prefs.v1')).mode, 'single');
  } finally {
    first.hooks.unmounted.forEach((fn) => fn());
  }
  storage.writeUiStorage('lwt.image.reader.prefs.v1', { mode: 'strip', fitWidth: 85 });
  const second = await loadImagePane({ storage, props: { isFullscreen: true } });
  try {
    assert.equal(second.state.readerMode.value, 'strip', '刷新后应恢复条漫模式偏好');
    assert.equal(second.state.stripFitWidth.value, 85);
    assert.equal(second.state.showToolbar.value, true);
    second.state.toggleControls();
    assert.equal(second.state.controlsVisible.value, false, '沉浸全屏单击画面应可隐藏底栏');
    assert.equal(second.state.showToolbar.value, false);
    second.state.toggleControls();
    assert.equal(second.state.showToolbar.value, true);
  } finally {
    second.hooks.unmounted.forEach((fn) => fn());
  }
});

async function loadTranslate(options = {}) {
  const env = createBrowserEnv();
  const hooks = { mounted: [], unmounted: [] };
  const storage = options.storage || createStorage();
  const requests = [];
  const copied = [];
  const context = vm.createContext({
    window: env.win, document: env.doc, console, setTimeout, clearTimeout, Date,
    Image: class {
      constructor() { this.naturalWidth = 800; this.naturalHeight = 1200; }
      set src(value) { this._src = value; Promise.resolve().then(() => { if (typeof this.onload === 'function') this.onload(); }); }
    },
  });
  const vue = createVueModule(context, hooks);
  const client = syntheticModule('client', {
    buildAuthorizedUrl: (url, params) => `${url}?${new URLSearchParams(params).toString()}`,
    readUiStorage: storage.readUiStorage,
    writeUiStorage: storage.writeUiStorage,
    http: async (url, requestOptions) => {
      requests.push({ url, requestOptions });
      if (typeof options.httpHandler === 'function') return options.httpHandler(url, requestOptions, requests.length);
      return { ok: true, data: { choices: [{ message: { content: '```json\n{"source":"こんにちは","translation":"你好"}\n```' } }] } };
    },
  }, context);
  const api = syntheticModule('config', { API: { files: { thumbnail: '/api/files/thumbnail' } } }, context);
  const mdMod = syntheticModule('markdown', { copyToClipboard: async (text) => { copied.push(text); return true; } }, context);
  const mod = await evaluateModule(TRANSLATE_URL, context, (specifier) => {
    if (specifier === 'vue') return vue;
    if (specifier === '../../api/client.js') return client;
    if (specifier === '../../config.js') return api;
    if (specifier === '../../utils/markdown.js') return mdMod;
    if (specifier === '../AppIcon.js') return stubIcon(context);
    throw new Error(`unexpected translate import: ${specifier}`);
  }, 'ImageTranslateOverlay');
  const props = reactive({ filePath: '/comic/p02.png', fileName: 'p02.png', target: 'container' });
  const state = mod.namespace.default.setup(props, { emit() {} });
  hooks.mounted.forEach((fn) => fn());
  return { mod, state, props, storage, requests, copied, hooks, env };
}

test('IMAGE-MODE-04: 翻译阅读未配置时友好提示、可复制指南且不发请求', async () => {
  const overlay = await loadTranslate();
  try {
    const { state } = overlay;
    assert.equal(state.needsConfig.value, true, '未配置端点和模型时应提示配置');
    assert.match(state.hint, /AI 网关助手/);
    await state.copyGuide();
    assert.equal(state.copied.value, true);
    assert.match(overlay.copied[0], /翻译阅读未配置/);
    assert.match(overlay.copied[0], /\/plugins\/ai-gateway\/v1\/chat\/completions/);
    await state.translate(false);
    assert.match(state.error.value, /翻译阅读未配置/);
    assert.equal(overlay.requests.length, 0, '未配置时不得发送图片请求');
    state.form.endpoint = 'https://evil.example/v1/chat/completions';
    state.form.model = 'vision';
    state.saveConfig();
    assert.match(state.error.value, /同源路径/);
    assert.equal(state.configured.value, false, '应拒绝跨域端点避免泄露登录凭据');
  } finally {
    overlay.hooks.unmounted.forEach((fn) => fn());
  }
});

test('IMAGE-MODE-05: 翻译阅读经统一 http() 发送多模态请求、展示对照卡片并缓存译文', async () => {
  const overlay = await loadTranslate();
  try {
    const { state, storage, requests } = overlay;
    state.form.endpoint = '/plugins/ai-gateway/v1/chat/completions';
    state.form.model = 'vision-alias';
    state.saveConfig();
    assert.equal(state.configured.value, true);
    assert.equal(JSON.parse(storage.map.get('lwt.image.translate.config.v1')).model, 'vision-alias');
    await state.translate(false);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/../plugins/ai-gateway/v1/chat/completions', '同源插件路径应经 http() 正确转发');
    assert.equal(requests[0].requestOptions.method, 'POST');
    assert.equal(requests[0].requestOptions.suppressErrorToast, true);
    const content = requests[0].requestOptions.body.messages[0].content;
    assert.match(content[1].image_url.url, /^data:image\/jpeg;base64,/, '应发送图片数据而非带令牌的地址');
    assert.match(content[0].text, /翻译为中文/);
    assert.equal(state.error.value, '');
    assert.equal(state.result.value.source, 'こんにちは');
    assert.equal(state.result.value.translation, '你好');
    await state.translate(false);
    assert.equal(requests.length, 1, '相同语言与页面的译文应命中缓存');
    assert.equal(state.result.value.cached, true);
    state.lang.value = 'en';
    state.onLangChange();
    assert.equal(state.result.value, null, '切换语言后应清空当前译文');
    await state.translate(false);
    assert.equal(requests.length, 2);
    assert.match(requests[1].requestOptions.body.messages[0].content[0].text, /翻译为英文/);
    const parsed = overlay.mod.namespace.parseTranslationPayload({ translation: '直译', source: '原文' });
    assert.equal(parsed.source, '原文');
    assert.equal(parsed.translation, '直译');
  } finally {
    overlay.hooks.unmounted.forEach((fn) => fn());
  }
});

test('IMAGE-MODE-06: 图片底栏单行、无重复退出按钮、全屏去边与模板契约', async () => {
  const imageSource = await readFile(IMAGE_URL, 'utf8');
  const stripSource = await readFile(STRIP_URL, 'utf8');
  const translateSource = await readFile(TRANSLATE_URL, 'utf8');
  const modalSource = await readFile(MODAL_URL, 'utf8');
  assert.ok(stripSource.split(/\r?\n/).length <= 300, 'ImageStripReaderPane.js 应保持 ≤300 行');
  assert.ok(translateSource.split(/\r?\n/).length <= 260, 'ImageTranslateOverlay.js 应保持 ≤260 行');
  assert.ok(imageSource.split(/\r?\n/).length <= 390, 'ImagePreviewPane.js 应保持 ≤390 行');
  const toolbarStart = imageSource.indexOf('data-testid="image-toolbar"');
  const toolbar = imageSource.slice(imageSource.lastIndexOf('<div', toolbarStart), imageSource.indexOf('<ImageTranslateOverlay', toolbarStart));
  assert.match(toolbar, /flex-nowrap/);
  assert.doesNotMatch(toolbar, /\bflex-wrap\b/, '底栏不得 flex-wrap 折行');
  assert.doesNotMatch(toolbar, /overflow-x-auto/, '底栏不得横向滚动裁切');
  assert.match(toolbar, /overflow-hidden/);
  assert.ok((toolbar.match(/shrink-0/g) || []).length >= 8, '底栏子项应 shrink-0 固定收缩');
  assert.equal((imageSource.match(/<AppIcon name="rotateCw"/g) || []).length, 1, '只应保留一个旋转图标按钮');
  assert.doesNotMatch(toolbar, /<AppIcon name="refresh"/, '合并后不得保留重复圆形箭头图标');
  assert.match(toolbar, /data-testid="image-fit-toggle"/);
  assert.match(toolbar, /v-if="!isFullscreen"[^>]*data-testid="image-fullscreen-btn"/, '全屏态应隐藏底栏重复退出按钮');
  assert.equal((imageSource.match(/preview-exit-fullscreen/g) || []).length, 0, '图片底栏不得自行渲染退出全屏按钮');
  assert.equal((modalSource.match(/data-testid="preview-exit-fullscreen"/g) || []).length, 1, '全屏退出入口仅由弹窗持有');
  assert.match(imageSource, /:class="isFullscreen \? 'rounded-none border-0'/, '全屏态图片舞台应去边');
  assert.match(imageSource, /isFullscreen \? 'gap-0 p-0'/, '全屏态应去掉外边距');
  const zoomOutBtn = toolbar.match(/<button[^>]*aria-label="缩小"[^>]*>/)?.[0] || '';
  const zoomInBtn = toolbar.match(/<button[^>]*aria-label="放大"[^>]*>/)?.[0] || '';
  assert.match(zoomOutBtn, /hidden sm:inline-flex/, '移动端底栏应隐藏桌面专用缩小按钮，避免 375px 9 项超宽裁切');
  assert.match(zoomInBtn, /hidden sm:inline-flex/, '移动端底栏应隐藏桌面专用放大按钮，避免 375px 9 项超宽裁切');
  assert.match(imageSource, /:class="isFullscreen \? 'absolute inset-x-0 bottom-0 z-30 px-2 py-2/, '全屏态底栏应透明悬浮且保留独立左右与上下内边距');
  assert.match(imageSource, /padding-bottom: calc\(0\.5rem \+ env\(safe-area-inset-bottom/, '全屏态底栏应保留底部安全区留白');
  assert.match(translateSource, /env\(safe-area-inset-bottom/, '翻译浮层底部应保留安全区间距');
});

test('IMAGE-MODE-07: ImagePreviewPane 点击单页画面在沉浸全屏切换底栏显隐', async () => {
  const pane = await loadImagePane({ props: { isFullscreen: true } });
  try {
    const { state } = pane;
    assert.equal(state.controlsVisible.value, true);
    const event = (overrides = {}) => ({
      pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100,
      target: { closest: () => null }, currentTarget: { setPointerCapture() {}, releasePointerCapture() {} },
      ...overrides,
    });
    state.onImagePointerDown(event());
    state.onImagePointerUp(event());
    assert.equal(state.controlsVisible.value, false, '全屏单击画面应收起底栏');
    state.onImagePointerDown(event({ pointerId: 2 }));
    state.onImagePointerUp(event({ pointerId: 2 }));
    assert.equal(state.controlsVisible.value, true, '再次单击应呼出底栏');
    assert.equal(state.showToolbar.value, true);
    await flush();
  } finally {
    pane.hooks.unmounted.forEach((fn) => fn());
  }
});
