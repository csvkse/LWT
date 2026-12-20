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
  shallowRef,
  watch,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/vendor/vue.esm-browser.prod.js';

const APP_ROOT = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/', import.meta.url);
const appUrl = (rel) => new URL(rel, APP_ROOT);
const readApp = (rel) => readFile(appUrl(rel), 'utf8');
const MODAL_URL = appUrl('components/FilePreviewModal.js');
const CODE_EDITOR_URL = appUrl('components/CodeEditor.js');
const BREADCRUMB_SHEET_URL = appUrl('components/files/MobileBreadcrumbSheet.js');
const WINDOW_URL = appUrl('components/preview/videoPlayerWindow.js');
const EXTERNAL_LINKS_URL = appUrl('components/preview/externalPlayerLinks.js');
const TOOLBAR_URL = appUrl('components/preview/PreviewToolbar.js');
const CONTROLLER_URL = appUrl('components/preview/videoPlayerController.js');
const AUTOHIDE_URL = appUrl('components/preview/videoPlayerAutoHide.js');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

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
  const win = {
    innerWidth: 390,
    innerHeight: 844,
    screen: { orientation: { lock: async () => {}, unlock() {} } },
    addEventListener(type, fn) { track(winListeners, type, fn, true); },
    removeEventListener(type, fn) { track(winListeners, type, fn, false); },
    dispatch(type, event = {}) { for (const fn of [...(winListeners.get(type) || [])]) fn(event); },
    setTimeout,
    clearTimeout,
  };
  const doc = {
    activeElement: null,
    addEventListener(type, fn) { track(docListeners, type, fn, true); },
    removeEventListener(type, fn) { track(docListeners, type, fn, false); },
    dispatch(type, event = {}) { for (const fn of [...(docListeners.get(type) || [])]) fn(event); },
  };
  return { win, doc, winListeners, docListeners };
}

function createVueModule(context, hooks = { mounted: [], unmounted: [] }) {
  return syntheticModule('vue', {
    computed,
    defineComponent: (value) => value,
    nextTick,
    onBeforeUnmount: (fn) => hooks.unmounted.push(fn),
    onMounted: (fn) => hooks.mounted.push(fn),
    reactive,
    ref,
    shallowRef,
    watch,
  }, context);
}

function stubLoader(context) {
  return (name) => syntheticModule(name, { default: defineComponent({ name, template: '<div></div>' }) }, context);
}

async function loadControllerModule() {
  const env = createBrowserEnv();
  const hooks = { mounted: [], unmounted: [] };
  const storage = new Map();
  const toastCalls = [];
  const context = vm.createContext({ window: env.win, document: env.doc, console, setTimeout, clearTimeout });
  const vue = createVueModule(context, hooks);
  const client = syntheticModule('client', {
    readUiStorage: (key, fallback = null) => (storage.has(key) ? JSON.parse(storage.get(key)) : fallback),
    writeUiStorage: (key, value) => { storage.set(key, JSON.stringify(value)); return true; },
  }, context);
  const toastMod = syntheticModule('toast', {
    toast: { error: (message) => toastCalls.push(['error', message]), success: (message) => toastCalls.push(['success', message]) },
  }, context);
  const dragMod = syntheticModule('drag', {
    useFloatingDrag: () => ({
      floatStyle: computed(() => null),
      reposition() {}, reset() {}, endDrag() {}, onPointerDown() {}, onPointerMove() {}, onPointerUp() {},
    }),
  }, context);
  const markdownMod = syntheticModule('markdown', { copyToClipboard: async () => true }, context);
  const externalMod = syntheticModule('externalPlayerLinks', {
    buildExternalPlayerLinks: () => ({ absoluteUrl: '', platform: 'other', systemUrl: '', links: [], platformLinks: [] }),
    launchSystemPlayer: async () => false,
  }, context);
  const coreMod = syntheticModule('core', {
    PLAYBACK_RATES: [0.5, 1, 1.25, 1.5, 2],
    normalizePlaybackRate: (value) => (Number.isFinite(Number(value)) ? Number(value) : 1),
    probeVideoSupport: () => ({ supported: true, probed: false, known: false, ext: 'mp4', label: 'MP4', message: '', mime: 'video/mp4', confidence: 'high' }),
    videoProgressKey: () => 'lwt.video.progress',
    parseStoredProgress: () => null,
    clampResumeTime: () => 0,
    formatPlaybackTime: () => '0:00',
    clampSeekTime: (value) => value,
    createSeekScheduler: () => ({ cancel() {}, schedule() {} }),
    collectBufferedRanges: () => [],
    collectPlaybackDiagnostics: () => ({}),
    buildStableMediaKey: () => 'stable-key',
    formatPlaybackDiagnostics: () => '',
  }, context);
  const playbackMod = syntheticModule('playback', {
    PLAY_MODE_META: { pause: { icon: 'pause', label: '看完暂停' } },
    normalizePlayMode: (value) => value || 'pause',
    cyclePlayMode: () => 'pause',
    resolveNextIndexOnEnded: () => ({ action: 'none' }),
    cycleRotation: () => 0,
    computeRotatedVideoStyle: () => ({}),
    normalizeVideoFit: (value) => value || 'contain',
    cycleVideoFit: () => 'contain',
    VIDEO_FIT_META: { contain: { label: '适应' } },
    captureVideoScreenshot: async () => ({ ok: false }),
    stepVideoFrame: () => {},
  }, context);
  const gesturesMod = syntheticModule('gestures', {
    createVideoGestures: () => ({
      onStagePointerDown() {}, onStagePointerMove() {}, onStagePointerUp() {},
      onLostPointerCapture() {}, cancel() {},
    }),
  }, context);
  const windowMod = syntheticModule('window', {
    createVideoWindow: () => ({
      pip: ref(false),
      syncFullscreen() {}, toggleFullscreen() {}, enterNativeVideoFullscreen: async () => false,
      exitMini() {}, toggleMini() {}, onMiniPointerDown() {}, toggleOrientation() {},
      resetWindow() {}, releaseAll() {}, bindPipEvents: () => () => {},
      exitPipIfNeeded: async () => {}, cleanupOnUnmount: async () => {},
    }),
  }, context);
  const autoHide = new vm.SourceTextModule(await readFile(AUTOHIDE_URL, 'utf8'), { context, identifier: 'autoHide' });
  await autoHide.link((specifier) => {
    if (specifier === 'vue') return vue;
    throw new Error(`unexpected autoHide import ${specifier}`);
  });
  await autoHide.evaluate();
  const volumeMod = new vm.SourceTextModule(
    await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoPlayerVolume.js', import.meta.url), 'utf8'),
    { context, identifier: 'videoPlayerVolume' },
  );
  await volumeMod.link(() => { throw new Error('unexpected volume import'); });
  await volumeMod.evaluate();
  const controller = new vm.SourceTextModule(await readFile(CONTROLLER_URL, 'utf8'), { context, identifier: 'controller' });
  await controller.link((specifier) => {
    if (specifier === 'vue') return vue;
    if (specifier === '../../api/client.js') return client;
    if (specifier === '../../store/toast.js') return toastMod;
    if (specifier === '../../composables/useFloatingDrag.js') return dragMod;
    if (specifier === './videoPlayerCore.js') return coreMod;
    if (specifier === './videoPlayerPlayback.js') return playbackMod;
    if (specifier === './videoPlayerGestures.js') return gesturesMod;
    if (specifier === './videoPlayerWindow.js') return windowMod;
    if (specifier === './videoPlayerAutoHide.js') return autoHide;
    if (specifier === './videoPlayerVolume.js') return volumeMod;
    if (specifier === '../../utils/markdown.js') return markdownMod;
    if (specifier === './externalPlayerLinks.js') return externalMod;
    throw new Error(`unexpected controller import ${specifier}`);
  });
  await controller.evaluate();
  return { useVideoPlayer: controller.namespace.useVideoPlayer, hooks, toastCalls, env };
}

function fakeVideo() {
  return {
    duration: 120,
    currentTime: 0,
    paused: true,
    muted: false,
    volume: 1,
    playbackRate: 1,
    playCalls: 0,
    pauseCalls: 0,
    play() { this.playCalls += 1; this.paused = false; return Promise.resolve(); },
    pause() { this.pauseCalls += 1; this.paused = true; },
    addEventListener() {},
    removeEventListener() {},
  };
}

test('MOBILE-UX5-01: 视频播放/暂停不触发重复 flash 卡片', async () => {
  const loader = await loadControllerModule();
  const props = reactive({
    filePath: '/videos/movie.mp4', fileName: 'movie.mp4', target: 'container',
    mediaUrl: '/api/files/download?path=%2Fvideos%2Fmovie.mp4',
    siblings: [], siblingIndex: -1, siblingTotal: 0, isFullscreen: false,
  });
  const api = loader.useVideoPlayer(props, () => {});
  loader.hooks.mounted.forEach((fn) => fn());
  try {
    const video = fakeVideo();
    api.videoRef.value = video;
    api.duration.value = 120;
    assert.equal(api.flashState.value.visible, false);
    api.togglePlay();
    assert.equal(video.playCalls, 1, '暂停态点击应开始播放');
    api.onPlay();
    api.onPlaying();
    assert.equal(api.flashState.value.visible, false, '播放事件不得弹出重复 flash');
    api.onPause();
    assert.equal(api.flashState.value.visible, false, '暂停事件不得弹出重复 flash');
    assert.equal(api.flashState.value.label, '');
    api.triggerFlash('play', '2x');
    assert.equal(api.flashState.value.visible, true, '显式倍速等反馈仍应显示 flash');
  } finally {
    loader.hooks.unmounted.forEach((fn) => fn());
  }
  const controllerSource = await readFile(CONTROLLER_URL, 'utf8');
  assert.match(controllerSource, /function onPlay\(\) \{ playing\.value = true; autoHide\.scheduleHide\(900\); \}/);
  assert.match(controllerSource, /function onPause\(\) \{ playing\.value = false; persistProgress\(true\); autoHide\.revealControls\(\); \}/);
});

test('MOBILE-UX5-02: AppLayout 遮罩防滑动误关与 PreviewToolbar 原生菜单防误关契约', async () => {
  const layoutSource = await readApp('components/AppLayout.js');
  assert.match(layoutSource, /let mobileBackdropPointerDown = false/);
  assert.match(layoutSource, /function onMobileMenuBackdropPointerDown\(event\)/);
  assert.match(layoutSource, /startedOnBackdrop && event && event\.target === event\.currentTarget/);
  assert.match(layoutSource, /@pointerdown\.self="onMobileMenuBackdropPointerDown\(\$event\)"/);
  assert.match(layoutSource, /@click\.self="onMobileMenuBackdropClick\(\$event\)"/);

  const toolbarSource = await readFile(TOOLBAR_URL, 'utf8');
  assert.match(toolbarSource, /function isNativeSelectEvent\(event\)/);
  assert.match(toolbarSource, /if \(!menuOpen\.value \|\| !event \|\| !listenerReady\) return;/);
  assert.match(toolbarSource, /if \(isNativeSelectEvent\(event\)\) return;/);
  assert.match(toolbarSource, /@pointerdown\.stop/);

  const env = createBrowserEnv();
  const hooks = { mounted: [], unmounted: [] };
  const context = vm.createContext({ window: env.win, document: env.doc, console, setTimeout, clearTimeout });
  const vue = createVueModule(context, hooks);
  const stub = stubLoader(context);
  const mod = new vm.SourceTextModule(toolbarSource, { context, identifier: 'PreviewToolbar' });
  await mod.link((specifier) => {
    if (specifier === 'vue') return vue;
    if (specifier === '../AppIcon.js') return stub('AppIcon');
    throw new Error(`unexpected PreviewToolbar import ${specifier}`);
  });
  await mod.evaluate();
  const props = reactive({ label: '移动端预览操作', moreLabel: '更多操作', menuId: 'preview-mobile-overflow' });
  const state = mod.namespace.default.setup(props, { emit() {} });
  try {
    state.triggerRef.value = { getBoundingClientRect: () => ({ bottom: 40, right: 390 }), contains: () => false };
    state.menuRef.value = { contains: () => false, querySelector: () => null, querySelectorAll: () => [] };
    await state.openMenu();
    await flush();
    assert.equal(state.menuOpen.value, true);
    const selectTarget = { nodeType: 1, closest: (sel) => (sel.includes('select') ? { tagName: 'SELECT' } : null) };
    env.doc.dispatch('pointerdown', { target: selectTarget });
    assert.equal(state.menuOpen.value, true, '原生 select 派发的 pointerdown 不得误关菜单');
    env.doc.dispatch('pointerdown', { target: { nodeType: 1, closest: () => null } });
    assert.equal(state.menuOpen.value, false, '点击菜单与触发器外区域仍应关闭');
  } finally {
    hooks.unmounted.forEach((fn) => fn());
  }
});

test('MOBILE-UX5-03: videoPlayerWindow iPhone 原生全屏方案 + 系统默认打开与按平台外链生成', async () => {
  const hooks = { mounted: [], unmounted: [] };
  const context = vm.createContext({ window: {}, document: {}, console });
  const vue = syntheticModule('vue', { nextTick, ref }, context);
  const core = syntheticModule('videoPlayerCore', {
    applyOrientation: async () => ({ mode: 'css', cssRotation: 0 }),
    releaseOrientation() {},
  }, context);
  const mod = new vm.SourceTextModule(await readFile(WINDOW_URL, 'utf8'), { context, identifier: 'videoPlayerWindow' });
  await mod.link((specifier) => {
    if (specifier === 'vue') return vue;
    if (specifier === './videoPlayerCore.js') return core;
    throw new Error(`unexpected videoPlayerWindow import ${specifier}`);
  });
  await mod.evaluate();
  const { createVideoWindow } = mod.namespace;
  const cssFullscreen = ref(false);
  const nativeFullscreen = ref(false);
  const mini = ref(false);
  const drag = { onPointerDown() {}, reposition() {}, reset() {}, endDrag() {} };
  let refreshCount = 0;
  const win = createVideoWindow({
    rootRef: ref(null), mini, cssFullscreen, nativeFullscreen,
    orientationMode: ref('portrait'), cssRotation: ref(0), drag,
    refreshStageBox: () => { refreshCount += 1; },
  });
  let nativeTakes = 0;
  const video = { webkitEnterFullscreen() { nativeTakes += 1; } };
  await win.toggleFullscreen({}, video);
  assert.equal(nativeFullscreen.value, true, '不支持容器全屏的 iPhone 应进入原生视频全屏');
  assert.equal(cssFullscreen.value, false);
  assert.equal(nativeTakes, 1);
  nativeFullscreen.value = false;
  await win.toggleFullscreen({}, {});
  assert.equal(cssFullscreen.value, true, '无任何原生全屏能力时才降级 CSS 全屏');
  assert.ok(refreshCount >= 2);

  const { buildExternalPlayerLinks } = await import(EXTERNAL_LINKS_URL.href);
  const result = buildExternalPlayerLinks('/api/files/download?path=%2Fvideos%2Fmovie.mp4', 'https://example.com/app/', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)');
  const absolute = 'https://example.com/api/files/download?path=%2Fvideos%2Fmovie.mp4';
  assert.equal(result.absoluteUrl, absolute);
  assert.equal(result.platform, 'ios');
  assert.ok(!result.platformLinks.some((item) => item.id === 'potplayer' || item.id === 'iina'), 'iOS 不应混入桌面播放器');
  const androidRes = buildExternalPlayerLinks('/api/files/download?path=%2Fvideos%2Fmovie.mp4', 'https://example.com/app/', 'Mozilla/5.0 (Linux; Android 14)');
  assert.match(androidRes.systemUrl, /^intent:\/\/example\.com\/api\/files\/download.*action\.VIEW;type=video\/\*;end$/);
  const byId = Object.fromEntries(result.links.map((item) => [item.id, item]));
  for (const id of ['infuse', 'vlc', 'nplayer', 'senplayer']) assert.ok(byId[id], `缺少 ${id} 播放器链接`);
  assert.equal(byId.infuse.url, `infuse://x-callback-url/play?url=${encodeURIComponent(absolute)}`);
  assert.equal(byId.vlc.url, `vlc-x-callback://x-callback-url/stream?url=${encodeURIComponent(absolute)}`);
  assert.equal(byId.nplayer.url, `nplayer-${absolute}`);
  assert.equal(byId.senplayer.url, `senplayer://x-callback-url/play?url=${encodeURIComponent(absolute)}`);
  const vendor = await import(EXTERNAL_LINKS_URL.href);
  assert.equal(vendor.buildExternalPlayerLinks('').links.length, 0);
});

test('MOBILE-UX5-04: CodeEditor 默认开启 wordWrap、动态切换并绑定 Alt+Z', async () => {
  const source = await readFile(CODE_EDITOR_URL, 'utf8');
  assert.match(source, /wordWrap:\s*\{ type: Boolean, default: true \}/);
  assert.match(source, /wordWrap: props\.wordWrap \? 'on' : 'off'/);
  assert.match(source, /updateOptions\(\{ wordWrap: value \? 'on' : 'off' \}\)/);
  assert.match(source, /KeyMod\.Alt \| monaco\.KeyCode\.KeyZ/);
  assert.match(source, /emit\('toggle-word-wrap'\)/);

  const hooks = { mounted: [], unmounted: [] };
  const context = vm.createContext({ console });
  const vue = createVueModule(context, hooks);
  const created = [];
  const updates = [];
  const commands = [];
  const monaco = {
    KeyMod: { CtrlCmd: 1, Alt: 2 },
    KeyCode: { KeyS: 10, KeyZ: 20 },
    editor: {
      create(host, options) {
        created.push(options);
        return {
          updateOptions(patch) { updates.push(patch); },
          onDidChangeModelContent() { return { dispose() {} }; },
          addCommand(key, fn) { commands.push({ key, fn }); },
          getValue: () => options.value,
          setValue() {},
          getModel: () => ({ dispose() {} }),
          dispose() {},
        };
      },
      setModelLanguage() {},
    },
  };
  const loaderMod = syntheticModule('monacoLoader', {
    loadMonaco: async () => monaco,
    ensureLanguageRegistered: async () => {},
  }, context);
  const langMod = syntheticModule('monacoLanguages', { languageForPath: () => 'javascript' }, context);
  const themeMod = syntheticModule('monacoTheme', { MONACO_THEME_NAME: 'lwt', defineMonacoTheme() {} }, context);
  const mod = new vm.SourceTextModule(source, { context, identifier: 'CodeEditor' });
  await mod.link((specifier) => {
    if (specifier === 'vue') return vue;
    if (specifier === '../utils/monacoLoader.js') return loaderMod;
    if (specifier === '../utils/monacoLanguages.js') return langMod;
    if (specifier === '../utils/monacoTheme.js') return themeMod;
    throw new Error(`unexpected CodeEditor import ${specifier}`);
  });
  await mod.evaluate();
  const config = mod.namespace.default;
  assert.equal(config.props.wordWrap.type.name, 'Boolean');
  assert.equal(config.props.wordWrap.default, true);
  const props = reactive({ modelValue: 'const a = 1;', path: '/src/a.js', readOnly: false, wordWrap: true });
  const events = [];
  const state = config.setup(props, { emit: (event, payload) => events.push([event, payload]) });
  try {
    state.host.value = {};
    state.mount();
    await flush();
    await flush();
    await flush();
    assert.equal(created.length, 1);
    assert.equal(created[0].wordWrap, 'on', 'CodeEditor 默认应开启自动换行');
    props.wordWrap = false;
    await nextTick();
    assert.equal(updates.at(-1).wordWrap, 'off', '关闭 wordWrap 应动态更新 Monaco');
    props.wordWrap = true;
    await nextTick();
    assert.equal(updates.at(-1).wordWrap, 'on', '重新开启 wordWrap 应动态更新 Monaco');
    const altZ = commands.find((item) => item.key === 22);
    assert.ok(altZ, '应绑定 Alt+Z 快捷键');
    altZ.fn();
    assert.deepEqual(events.at(-1), ['toggle-word-wrap', undefined]);
  } finally {
    hooks.unmounted.forEach((fn) => fn());
  }
});

test('MOBILE-UX5-05: MobileBreadcrumbSheet 多级父目录跳转、手输/复制入口与 FilesView 移动端路径栏接入', async () => {
  const source = await readFile(BREADCRUMB_SHEET_URL, 'utf8');
  assert.match(source, /<Teleport to="body">/);
  assert.match(source, /role="dialog"/);
  assert.match(source, /aria-modal="true"/);
  assert.match(source, /class="fixed inset-0 z-toast/);
  assert.match(source, /@pointerdown\.self="onBackdropPointerDown\(\$event\)"/);
  assert.match(source, /@click\.self="onBackdropClick\(\$event\)"/);
  assert.match(source, /data-testid="breadcrumb-manual-input"/);
  assert.match(source, /data-testid="breadcrumb-copy-path"/);
  assert.match(source, /v-for="\(crumb, index\) in breadcrumbs"/);
  assert.match(source, /:disabled="isCurrent\(crumb, index\)"/);
  assert.match(source, /class="lwt-tree" role="tree"/);
  assert.match(source, /class="lwt-tree-row hit-target w-full text-left"/);
  assert.match(source, /:class="isCurrent\(crumb, index\) \? 'is-current' : ''"/);
  assert.match(source, /class="lwt-tree-rail"/);
  const filesCss = await readApp('components/files/files.css');
  assert.match(filesCss, /\.lwt-tree-row[\s\S]*?min-height:\s*44px/);
  assert.match(filesCss, /\.lwt-tree-row\.is-current\s*\{[\s\S]*?rgb\(var\(--action-rgb\) \/ 0\.14\)/);
  assert.match(filesCss, /\.lwt-tree-row\.is-current::before[\s\S]*?width:\s*3px/);

  const hooks = { mounted: [], unmounted: [] };
  const copied = [];
  const toasts = [];
  const context = vm.createContext({ window: createBrowserEnv().win, document: {}, console, setTimeout, clearTimeout });
  const env = createBrowserEnv();
  const ctx = vm.createContext({ window: env.win, document: env.doc, console });
  const vue = createVueModule(ctx, hooks);
  const mdMod = syntheticModule('markdown', {
    copyToClipboard: async (text) => { copied.push(text); return true; },
  }, ctx);
  const toastMod = syntheticModule('toast', {
    toast: { success: (m) => toasts.push(['success', m]), error: (m) => toasts.push(['error', m]) },
  }, ctx);
  const stub = stubLoader(ctx);
  const mod = new vm.SourceTextModule(source, { context: ctx, identifier: 'MobileBreadcrumbSheet' });
  await mod.link((specifier) => {
    if (specifier === 'vue') return vue;
    if (specifier === '../../utils/markdown.js') return mdMod;
    if (specifier === '../../store/toast.js') return toastMod;
    if (specifier === '../AppIcon.js') return stub('AppIcon');
    throw new Error(`unexpected MobileBreadcrumbSheet import ${specifier}`);
  });
  await mod.evaluate();
  const breadcrumbs = [
    { name: '/', path: '/' },
    { name: 'data', path: '/data' },
    { name: 'lwt', path: '/data/lwt' },
    { name: 'rd', path: '/data/lwt/rd' },
    { name: 'r755', path: '/data/lwt/rd/r755' },
  ];
  const props = reactive({ show: true, breadcrumbs, currentPath: '/data/lwt/rd/r755' });
  const events = [];
  const state = mod.namespace.default.setup(props, { emit: (event, payload) => events.push([event, payload]) });
  hooks.mounted.forEach((fn) => fn());
  try {
    assert.equal(state.isCurrent(breadcrumbs[4], 4), true, '当前目录应高亮并禁用');
    assert.equal(state.isCurrent(breadcrumbs[3], 3), false);
    state.navigate(breadcrumbs[4]);
    assert.equal(events.length, 0, '当前目录不可重复点击跳转');
    state.navigate(breadcrumbs[1]);
    assert.deepEqual(events.slice(0, 2), [['navigate', '/data'], ['close', undefined]], '点击父级应跳转并关闭面板');
    events.length = 0;
    state.requestEditPath();
    assert.deepEqual(events, [['edit-path', undefined], ['close', undefined]]);
    await state.copyCurrent();
    assert.deepEqual(copied, ['/data/lwt/rd/r755']);
    assert.deepEqual(toasts.at(-1), ['success', '已复制当前路径']);
    events.length = 0;
    const outside = { target: 'x' };
    const backdrop = { target: 'x' };
    backdrop.currentTarget = 'x';
    state.onBackdropPointerDown({ target: 'other', currentTarget: 'backdrop' });
    state.onBackdropClick(backdrop);
    assert.equal(events.length, 0, '非遮罩按下后抬起不得误关');
    state.onBackdropPointerDown(backdrop);
    state.onBackdropClick(backdrop);
    assert.deepEqual(events, [['close', undefined]], '安全遮罩点击关闭');
    events.length = 0;
    let stopped = false;
    env.win.dispatch('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() { stopped = true; } });
    assert.deepEqual(events, [['close', undefined]], 'Esc 关闭');
    assert.equal(stopped, true);
    void outside;
  } finally {
    hooks.unmounted.forEach((fn) => fn());
  }

  const filesView = await readApp('views/FilesView.js');
  assert.match(filesView, /import MobileBreadcrumbSheet from '\.\.\/components\/files\/MobileBreadcrumbSheet\.js'/);
  assert.match(filesView, /data-testid="files-mobile-path-trigger"[\s\S]*?@click="openMobileBreadcrumbs\(\)"/);
  assert.match(filesView, /data-testid="files-mobile-path-edit"[\s\S]*?@click="startEditPath\(\)"/);
  assert.match(filesView, /@click="goUp\(\)"/);
  assert.match(filesView, /<MobileBreadcrumbSheet[\s\S]*?:show="showMobileBreadcrumbs"[\s\S]*?:breadcrumbs="breadcrumbs"[\s\S]*?:current-path="currentPath"[\s\S]*?@close="showMobileBreadcrumbs = false"[\s\S]*?@navigate="onMobileBreadcrumbNavigate\(\$event\)"[\s\S]*?@edit-path="startEditPath\(\)"/);
  assert.ok((await readApp('views/FilesView.js')).split(/\r?\n/).length <= 2000, 'FilesView.js 需保持 ≤2000 行');
  const modalSource = await readFile(MODAL_URL, 'utf8');
  assert.ok(modalSource.split(/\r?\n/).length <= 320, 'FilePreviewModal.js 需保持 ≤320 行');
  assert.match(modalSource, /codeWordWrap = ref\(readUiStorage\('lwt\.preview\.codeWrap', true\) !== false\)/);
  assert.match(modalSource, /:word-wrap="codeWordWrap"/);
  assert.match(modalSource, /data-testid="preview-word-wrap-toggle"/);
  assert.match(modalSource, /data-testid="preview-word-wrap-overflow"/);
  assert.match(modalSource, /自动换行：\{\{ codeWordWrap \? '开' : '关' \}\}/);
  assert.match(modalSource, /:class="codeWordWrap \? 'whitespace-pre-wrap break-words' : 'whitespace-pre'"/);
  const textPane = await readApp('components/preview/TextPreviewPane.js');
  assert.match(textPane, /readUiStorage\(WRAP_KEY, true\)/);
  assert.match(textPane, /const wrap = ref\(legacyWrap !== false\)/);
  assert.match(textPane, /wrap \? 'whitespace-pre-wrap break-words' : 'whitespace-pre'/);
});
