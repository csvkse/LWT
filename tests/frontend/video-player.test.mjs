import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';
import { computed, nextTick, reactive, ref, watch } from '../../src/LinuxWebTool.WebHost/wwwroot/app/vendor/vue.esm-browser.prod.js';
import {
  applyOrientation,
  buildStableMediaKey,
  clampResumeTime,
  collectBufferedRanges,
  collectPlaybackDiagnostics,
  computeBufferAhead,
  createSeekScheduler,
  detectVideoExtension,
  formatPlaybackTime,
  parseStoredProgress,
  probeVideoSupport,
  releaseOrientation,
  resolveGesture,
  videoProgressKey,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoPlayerCore.js';
import { createVideoGestures } from '../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoPlayerGestures.js';
import { hasIcon, getIconPaths, ICON_VIEWBOX, ICON_STROKE_WIDTH } from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/icons.js';
import { PLAY_MODE_META, VIDEO_FIT_META, cycleRotation, computeRotatedVideoStyle } from '../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoPlayerPlayback.js';

const CORE_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoPlayerCore.js', import.meta.url);
const PLAYBACK_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoPlayerPlayback.js', import.meta.url);
const APPICON_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/AppIcon.js', import.meta.url);
const GESTURES_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoPlayerGestures.js', import.meta.url);
const VOLUME_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoPlayerVolume.js', import.meta.url);
const CONTROLLER_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoPlayerController.js', import.meta.url);
const WINDOW_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoPlayerWindow.js', import.meta.url);
const AUTOHIDE_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoPlayerAutoHide.js', import.meta.url);
const PANE_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/VideoPlayerPane.js', import.meta.url);
const MEDIA_PANE_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/MediaPreviewPane.js', import.meta.url);
const MODAL_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/FilePreviewModal.js', import.meta.url);
const DRAG_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/composables/useFloatingDrag.js', import.meta.url);

function syntheticModule(name, values, context) {
  return new vm.SyntheticModule(Object.keys(values), function () {
    for (const [key, value] of Object.entries(values)) this.setExport(key, value);
  }, { identifier: name, context });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function loadControllerModule(options = {}) {
  const storage = options.storage || new Map();
  const hooks = { mounted: [], unmounted: [] };
  const winListeners = new Map();
  const docListeners = new Map();
  const track = (map, type, fn, add) => {
    if (!map.has(type)) map.set(type, new Set());
    if (add) map.get(type).add(fn);
    else map.get(type).delete(fn);
  };
  const win = {
    innerWidth: 800,
    innerHeight: 600,
    screen: { orientation: { lock: async () => {}, unlock() {} } },
    addEventListener(type, fn) { track(winListeners, type, fn, true); },
    removeEventListener(type, fn) { track(winListeners, type, fn, false); },
    setTimeout,
    clearTimeout,
  };
  const doc = {
    activeElement: null,
    fullscreenElement: null,
    pictureInPictureElement: null,
    createElement() {
      return { canPlayType: (mime) => (String(mime).includes('mp4') || String(mime).includes('webm') ? 'probably' : '') };
    },
    addEventListener(type, fn) { track(docListeners, type, fn, true); },
    removeEventListener(type, fn) { track(docListeners, type, fn, false); },
    exitFullscreen() { doc.fullscreenElement = null; },
    exitPictureInPicture: async () => {},
  };
  const context = vm.createContext({ window: win, document: doc, console, setTimeout, clearTimeout });
  const vue = syntheticModule('vue', {
    computed, nextTick, ref, watch,
    defineComponent: (value) => value,
    onMounted: (fn) => hooks.mounted.push(fn),
    onBeforeUnmount: (fn) => hooks.unmounted.push(fn),
  }, context);
  const client = syntheticModule('client', {
    readUiStorage: (key, fallback = null) => (storage.has(key) ? JSON.parse(storage.get(key)) : fallback),
    writeUiStorage: (key, value) => { storage.set(key, JSON.stringify(value)); return true; },
  }, context);
  const toastCalls = [];
  const toastMod = syntheticModule('toast', { toast: { error: (m) => toastCalls.push(['error', m]), success: (m) => toastCalls.push(['success', m]) } }, context);
  const dragMod = syntheticModule('drag', {
    useFloatingDrag: () => ({
      floatStyle: computed(() => null),
      reposition() {}, reset() {}, endDrag() {}, onPointerDown() {}, onPointerMove() {}, onPointerUp() {},
    }),
  }, context);
  const markdownMod = syntheticModule('markdown', { copyToClipboard: async () => true }, context);
  const externalPlayerMod = syntheticModule('externalPlayerLinks', {
    buildExternalPlayerLinks: (mediaUrl) => ({ absoluteUrl: String(mediaUrl || ''), platform: 'other', systemUrl: String(mediaUrl || ''), links: [], platformLinks: [] }),
    launchSystemPlayer: async () => false,
  }, context);

  const load = async (url, identifier) => new vm.SourceTextModule(await readFile(url, 'utf8'), { context, identifier });
  const core = await load(CORE_URL, 'core');
  await core.link(() => { throw new Error('unexpected core import'); });
  await core.evaluate();
  const volumeMod = await load(VOLUME_URL, 'volume');
  await volumeMod.link(() => { throw new Error('unexpected volume import'); });
  await volumeMod.evaluate();
  const gestures = await load(GESTURES_URL, 'gestures');
  await gestures.link((s) => {
    if (s === './videoPlayerCore.js') return core;
    if (s === './videoPlayerVolume.js') return volumeMod;
    throw new Error(`unexpected gestures import ${s}`);
  });
  await gestures.evaluate();
  const autoHide = await load(AUTOHIDE_URL, 'autoHide');
  await autoHide.link((s) => { if (s === 'vue') return vue; throw new Error(`unexpected autoHide import ${s}`); });
  await autoHide.evaluate();
  const playback = await load(PLAYBACK_URL, 'playback');
  await playback.link(() => { throw new Error('unexpected playback static import'); });
  await playback.evaluate();
  const videoWindow = await load(WINDOW_URL, 'window');
  await videoWindow.link((s) => {
    if (s === 'vue') return vue;
    if (s === './videoPlayerCore.js') return core;
    throw new Error(`unexpected window import ${s}`);
  });
  await videoWindow.evaluate();
  const controller = await load(CONTROLLER_URL, 'controller');
  await controller.link((s) => {
    if (s === 'vue') return vue;
    if (s === '../../api/client.js') return client;
    if (s === '../../store/toast.js') return toastMod;
    if (s === '../../composables/useFloatingDrag.js') return dragMod;
    if (s === './videoPlayerCore.js') return core;
    if (s === './videoPlayerPlayback.js') return playback;
    if (s === './videoPlayerGestures.js') return gestures;
    if (s === './videoPlayerVolume.js') return volumeMod;
    if (s === './videoPlayerWindow.js') return videoWindow;
    if (s === './videoPlayerAutoHide.js') return autoHide;
    if (s === '../../utils/markdown.js') return markdownMod;
    if (s === './externalPlayerLinks.js') return externalPlayerMod;
    throw new Error(`unexpected controller import ${s}`);
  });
  await controller.evaluate();
  return {
    storage, hooks, winListeners, docListeners, toastCalls,
    useVideoPlayer: controller.namespace.useVideoPlayer,
    win, doc,
  };
}

function makeFakeVideo(overrides = {}) {
  const video = {
    duration: 120,
    currentTime: 0,
    paused: true,
    muted: false,
    volume: 1,
    playbackRate: 1,
    error: null,
    playCalls: 0,
    pauseCalls: 0,
    loadCalls: 0,
    removedAttr: '',
    play() { this.playCalls += 1; this.paused = false; return Promise.resolve(); },
    pause() { this.pauseCalls += 1; this.paused = true; },
    removeAttribute(name) { this.removedAttr = name; },
    load() { this.loadCalls += 1; },
    ...overrides,
  };
  return video;
}

function makePlayerProps(overrides = {}) {
  return {
    filePath: '/videos/movie.mp4',
    fileName: 'movie.mp4',
    target: 'container',
    mediaUrl: '/api/files/download?path=%2Fvideos%2Fmovie.mp4',
    siblings: [],
    siblingIndex: -1,
    siblingTotal: 0,
    isFullscreen: false,
    ...overrides,
  };
}

function fireKey(env, key, extra = {}) {
  let prevented = false;
  let stopped = false;
  const event = {
    key, code: extra.code || '', preventDefault() { prevented = true; },
    stopPropagation() { stopped = true; }, stopImmediatePropagation() {},
    ...extra,
  };
  for (const fn of [...(env.winListeners.get('keydown') || [])]) fn(event);
  return { prevented, stopped };
}

test('VIDEO-01: 格式探测覆盖 mp4/webm/ogg/mov/mkv/m3u8/flv 与未知扩展降级', () => {
  const never = probeVideoSupport('clip.m3u8', () => '');
  assert.equal(never.supported, false);
  assert.equal(never.reason, 'unsupported');
  assert.match(never.message, /HLS/);
  assert.equal(never.label, 'HLS (m3u8)');
  const flv = probeVideoSupport('clip.flv', () => '');
  assert.equal(flv.supported, false);
  assert.match(flv.message, /FLV/);
  const mkv = probeVideoSupport('Movie.MKV', () => '');
  assert.equal(mkv.supported, false);
  assert.match(mkv.message, /MKV/);
  const mp4 = probeVideoSupport('movie.mp4', (mime) => (mime.includes('video/mp4') ? 'probably' : ''));
  assert.equal(mp4.supported, true);
  assert.equal(mp4.confidence, 'probably');
  assert.equal(mp4.reason, 'native');
  assert.equal(probeVideoSupport('clip.webm', (mime) => (mime === 'video/webm' ? 'maybe' : '')).confidence, 'maybe');
  assert.equal(probeVideoSupport('clip.ogg', (mime) => (mime.includes('video/ogg') ? 'maybe' : '')).supported, true);
  assert.equal(probeVideoSupport('clip.mov', (mime) => (mime === 'video/quicktime' ? 'maybe' : '')).supported, true);
  assert.match(probeVideoSupport('clip.mov', () => '').message, /MOV/);
  const unknown = probeVideoSupport('archive.xyz', () => '');
  assert.equal(unknown.known, false);
  assert.equal(unknown.supported, true);
  assert.equal(unknown.reason, 'unknown-format');
  const unprobed = probeVideoSupport('movie.mp4', null);
  assert.equal(unprobed.supported, true);
  assert.equal(unprobed.probed, false);
  assert.equal(unprobed.reason, 'probe-unavailable');
  assert.equal(detectVideoExtension('C:\\media\\Clip.MP4?token=1'), 'mp4');
  assert.equal(detectVideoExtension('noext'), '');
});

test('VIDEO-02: 锁定时禁用手势/键盘控制且采用透明无模糊锁屏层', async () => {
  const state = { locked: { value: true }, unsupported: { value: false }, mediaFailed: { value: false }, currentTime: { value: 30 } };
  const calls = { seek: 0, play: 0, hud: 0 };
  const video = { volume: 1, duration: 120, muted: false };
  const gestures = createVideoGestures({
    stageRef: { value: { getBoundingClientRect: () => ({ width: 400, height: 300 }) } },
    videoRef: { value: video }, locked: state.locked, unsupported: state.unsupported, mediaFailed: state.mediaFailed,
    currentTime: state.currentTime,
    seekTo: () => { calls.seek += 1; }, togglePlay: () => { calls.play += 1; }, setHud: () => { calls.hud += 1; },
  }, { tapDelay: 5 });
  const target = { closest: () => null };
  const base = { pointerId: 1, pointerType: 'touch', clientX: 100, clientY: 100, target, currentTarget: {}, cancelable: true, preventDefault() {} };
  gestures.onStagePointerDown(base);
  gestures.onStagePointerMove({ ...base, clientX: 220, clientY: 100 });
  gestures.onStagePointerUp(base);
  await sleep(20);
  assert.deepEqual(calls, { seek: 0, play: 0, hud: 0 });
  state.locked.value = false;
  gestures.onStagePointerDown(base);
  gestures.onStagePointerMove({ ...base, clientX: 220, clientY: 100 });
  gestures.onStagePointerUp({ ...base, clientX: 220, clientY: 100 });
  assert.equal(calls.seek, 1);
  assert.equal(calls.play, 0);
  const surface = { value: { getBoundingClientRect: () => ({ width: 400, height: 300 }) } };
  const gestures2 = createVideoGestures({
    stageRef: surface, videoRef: { value: video }, locked: { value: false },
    unsupported: { value: false }, mediaFailed: { value: false }, currentTime: { value: 10 },
    seekTo() {}, togglePlay: () => { calls.play += 1; }, setHud() {},
  }, { tapDelay: 5 });
  const stageEvent = { pointerId: 2, pointerType: 'touch', clientX: 50, clientY: 50, target, currentTarget: {}, cancelable: true, preventDefault() {} };
  gestures2.onStagePointerDown(stageEvent);
  gestures2.onStagePointerUp(stageEvent);
  await sleep(20);
  assert.equal(calls.play, 1, '单击播放/暂停');
  gestures2.onStagePointerDown(stageEvent);
  gestures2.onStagePointerUp(stageEvent);
  gestures2.onStagePointerDown(stageEvent);
  gestures2.onStagePointerUp(stageEvent);
  assert.equal(calls.play, 2, '双击立即切换一次');
  await sleep(20);
  assert.equal(calls.play, 2, '双击取消悬起的单击');

  const paneSource = await readFile(PANE_URL, 'utf8');
  assert.match(paneSource, /class="lwt-vp-lock-layer"[\s\S]*?data-testid="video-lock-overlay"[\s\S]*?class="lwt-vp-unlock-pill"[\s\S]*?aria-label="解锁播放器"/);
  assert.doesNotMatch(paneSource, /backdrop-blur/, '模板禁止 blur 滤镜');
  assert.doesNotMatch(paneSource, /bg-surface-0\/80/, '锁屏禁止黑色遮罩');
  assert.match(paneSource, /data-video-locked/);
  assert.match(paneSource, /data-testid="video-mini-restore"/);
  assert.match(paneSource, /lwt-vp-diag-panel/);
  assert.match(paneSource, /lwt-vp-flash/);
});

test('VIDEO-03: 进度记忆读写、恢复边界与 8 秒持久化节流', async () => {
  assert.equal(videoProgressKey('container', '/videos/a.mp4'), 'lwt.video.progress:container:/videos/a.mp4');
  assert.equal(parseStoredProgress({ time: 42.5, duration: 120 }), 42.5);
  assert.equal(parseStoredProgress('18'), 18);
  assert.equal(parseStoredProgress({ time: -3 }), 0);
  assert.equal(parseStoredProgress(null), 0);
  assert.equal(clampResumeTime(50, 120), 50);
  assert.equal(clampResumeTime(1, 120), 0);
  assert.equal(clampResumeTime(118, 120), 0);
  assert.equal(clampResumeTime(114, 120), 0, '95% 以后不恢复');
  assert.equal(clampResumeTime(42, 0), 42);
  assert.equal(formatPlaybackTime(65), '1:05');
  assert.equal(formatPlaybackTime(3661), '1:01:01');

  const { storage, useVideoPlayer } = await loadControllerModule();
  const props = makePlayerProps();
  const api = useVideoPlayer(props, () => {});
  const key = videoProgressKey('container', props.filePath);
  storage.set(key, JSON.stringify({ time: 42, duration: 120, updatedAt: 1 }));
  const video = makeFakeVideo({ currentTime: 0 });
  api.videoRef.value = video;
  api.onLoadedMetadata({ target: video });
  assert.equal(video.currentTime, 42);
  assert.match(api.restoredNotice.value, /0:42/);
  video.currentTime = 47;
  api.onPause();
  assert.equal(JSON.parse(storage.get(key)).time, 47);

  // timeupdate 2 秒与 5 秒内不重复写入，达到 8 秒阈值才落盘。
  video.currentTime = 49; api.onTimeUpdate({ target: video });
  assert.equal(JSON.parse(storage.get(key)).time, 47);
  video.currentTime = 52; api.onTimeUpdate({ target: video });
  assert.equal(JSON.parse(storage.get(key)).time, 47);
  video.currentTime = 56; api.onTimeUpdate({ target: video });
  assert.equal(JSON.parse(storage.get(key)).time, 56);

  storage.set(key, JSON.stringify({ time: 118, duration: 120, updatedAt: 2 }));
  const tailVideo = makeFakeVideo({ currentTime: 0 });
  api.videoRef.value = tailVideo;
  api.onLoadedMetadata({ target: tailVideo });
  assert.equal(tailVideo.currentTime, 0, '临近结尾不恢复');
  api.onEnded();
  assert.equal(JSON.parse(storage.get(key)).time, 0);
});

test('VIDEO-04: 小窗拖拽边界夹紧与触控指针清理', async () => {
  const listeners = new Map();
  const win = {
    innerWidth: 800, innerHeight: 600,
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    requestAnimationFrame(fn) { fn(); return 1; }, cancelAnimationFrame() {},
    clearTimeout, setTimeout,
    dispatch(type, event) { for (const fn of [...(listeners.get(type) || [])]) fn(event); },
  };
  const hooks = { unmounted: [] };
  const context = vm.createContext({ window: win, setTimeout, clearTimeout });
  const vue = syntheticModule('vue', { computed, ref, watch, onBeforeUnmount: (fn) => hooks.unmounted.push(fn) }, context);
  const mod = new vm.SourceTextModule(await readFile(DRAG_URL, 'utf8'), { context, identifier: 'drag' });
  await mod.link((specifier) => { if (specifier === 'vue') return vue; throw new Error(`unexpected drag import ${specifier}`); });
  await mod.evaluate();
  const el = {
    style: {}, getBoundingClientRect: () => ({ left: 100, top: 100, width: 200, height: 120 }),
    setPointerCapture() {}, hasPointerCapture: () => false, releasePointerCapture() {},
    addEventListener() {}, removeEventListener() {},
  };
  const drag = mod.namespace.useFloatingDrag(ref(el), { margin: 8 });
  const move = (pointerId, clientX, clientY) => win.dispatch('pointermove', { pointerId, clientX, clientY, cancelable: true, preventDefault() {} });
  drag.onPointerDown({ isPrimary: true, pointerType: 'touch', pointerId: 3, clientX: 120, clientY: 130 });
  move(3, 5000, 5000);
  win.dispatch('pointerup', { pointerId: 3 });
  assert.equal(drag.position.value.x, 592);
  assert.equal(drag.position.value.y, 472);
  drag.onPointerDown({ isPrimary: true, pointerType: 'mouse', button: 0, pointerId: 4, clientX: 100, clientY: 100 });
  move(4, -900, -900);
  win.dispatch('pointerup', { pointerId: 4 });
  assert.equal(drag.position.value.x, 8);
  assert.equal(drag.position.value.y, 8);
  assert.equal((listeners.get('pointermove') || new Set()).size, 0);
  drag.onPointerDown({ isPrimary: false, pointerType: 'touch', pointerId: 5, clientX: 0, clientY: 0 });
  assert.equal((listeners.get('pointermove') || new Set()).size, 0, '非主指针忽略');
  hooks.unmounted.forEach((fn) => fn());
  assert.equal((listeners.get('pointermove') || new Set()).size, 0);
});

test('VIDEO-05: 横竖屏锁定优先原生，拒绝/缺失时降级 CSS 旋转', async () => {
  let lockedTarget = '';
  let unlocked = 0;
  const nativeScreen = { orientation: { lock: async (target) => { lockedTarget = target; }, unlock() { unlocked += 1; } } };
  assert.deepEqual(await applyOrientation(nativeScreen, 'landscape'), { mode: 'native', target: 'landscape', cssRotation: 0 });
  assert.equal(lockedTarget, 'landscape');
  releaseOrientation(nativeScreen);
  assert.equal(unlocked, 1);
  const rejecting = { orientation: { lock: async () => { throw new Error('NotAllowedError'); }, unlock() {} } };
  assert.deepEqual(await applyOrientation(rejecting, 'landscape'), { mode: 'css', target: 'landscape', cssRotation: 90 });
  assert.deepEqual(await applyOrientation(rejecting, 'portrait'), { mode: 'css', target: 'portrait', cssRotation: 0 });
  assert.deepEqual(await applyOrientation({ orientation: {} }, 'landscape'), { mode: 'css', target: 'landscape', cssRotation: 90 });
  assert.deepEqual(await applyOrientation(null, 'portrait'), { mode: 'css', target: 'portrait', cssRotation: 0 });
  const throwing = { orientation: { lock: () => { throw new Error('unsupported'); } } };
  assert.deepEqual(await applyOrientation(throwing, 'landscape'), { mode: 'css', target: 'landscape', cssRotation: 90 });
  releaseOrientation({ orientation: { unlock: () => { throw new Error('ignored'); } } });
  releaseOrientation(null);
});

test('VIDEO-06: 播放器锁定控制、资源清理与不支持格式兜底', async () => {
  const env = await loadControllerModule();
  const api = env.useVideoPlayer(makePlayerProps(), () => {});
  env.hooks.mounted.forEach((fn) => fn());
  assert.ok(env.winListeners.get('keydown')?.size > 0);
  assert.ok(env.winListeners.get('resize')?.size > 0);
  assert.ok(env.docListeners.get('fullscreenchange')?.size > 0);
  const video = makeFakeVideo();
  api.videoRef.value = video;
  api.toggleLock();
  assert.equal(api.locked.value, true);
  api.togglePlay();
  api.onSeekInput({ target: { value: 30 } });
  api.toggleMute();
  assert.equal(video.playCalls, 0);
  assert.equal(video.currentTime, 0);
  assert.equal(video.muted, false);
  api.toggleLock();
  assert.equal(api.locked.value, false);
  api.togglePlay();
  assert.equal(video.playCalls, 1);
  api.playbackRate.value = 1.5;
  api.onRateChange();
  assert.equal(video.playbackRate, 1.5);
  env.hooks.unmounted.forEach((fn) => fn());
  assert.equal(env.winListeners.get('keydown')?.size || 0, 0);
  assert.equal(env.winListeners.get('resize')?.size || 0, 0);
  assert.equal(env.docListeners.get('fullscreenchange')?.size || 0, 0);
  assert.ok(video.pauseCalls > 0);
  assert.equal(video.removedAttr, 'src');
  assert.ok(video.loadCalls > 0);

  const fallback = await loadControllerModule();
  const unsupportedApi = fallback.useVideoPlayer(makePlayerProps({ fileName: 'stream.m3u8', filePath: '/videos/stream.m3u8' }), () => {});
  assert.equal(unsupportedApi.unsupported.value, true);
  assert.match(unsupportedApi.probe.value.message, /HLS/);
  unsupportedApi.forceAttempt.value = true;
  assert.equal(unsupportedApi.unsupported.value, false);
});

test('VIDEO-07: 透明锁屏点击唤出解锁，退出全屏自动解锁且不留黑幕', async () => {
  const env = await loadControllerModule();
  const api = env.useVideoPlayer(makePlayerProps(), () => {});
  env.hooks.mounted.forEach((fn) => fn());
  api.videoRef.value = makeFakeVideo();
  api.toggleLock();
  assert.equal(api.locked.value, true);
  assert.equal(api.unlockVisible.value, false);
  api.revealUnlock();
  assert.equal(api.unlockVisible.value, true);
  api.unlockPlayer();
  assert.equal(api.locked.value, false);
  assert.equal(api.unlockVisible.value, false);

  // 原生全屏退出触发 onExitFullscreen 自动解锁并隐藏胶囊。
  api.nativeFullscreen.value = true;
  api.toggleLock();
  api.revealUnlock();
  assert.equal(api.locked.value, true);
  assert.equal(api.unlockVisible.value, true);
  env.doc.fullscreenElement = null;
  for (const fn of [...(env.docListeners.get('fullscreenchange') || [])]) fn();
  await sleep(0);
  assert.equal(api.nativeFullscreen.value, false);
  assert.equal(api.locked.value, false);
  assert.equal(api.unlockVisible.value, false);
  env.hooks.unmounted.forEach((fn) => fn());
});

test('VIDEO-08: F/Escape 阻止冒泡关闭外层弹窗，Escape 优先级为菜单 > 全屏', async () => {
  const modalSource = await readFile(MODAL_URL, 'utf8');
  assert.match(modalSource, /if \(!props\.show \|\| event\.defaultPrevented\) return;/);
  const env = await loadControllerModule();
  const api = env.useVideoPlayer(makePlayerProps(), () => {});
  env.hooks.mounted.forEach((fn) => fn());
  api.videoRef.value = makeFakeVideo({ paused: false });
  api.onPlay();

  const fKey = fireKey(env, 'f');
  assert.equal(fKey.prevented, true);
  assert.equal(fKey.stopped, true);
  assert.equal(api.cssFullscreen.value, true, 'F 进入 CSS 全屏');

  api.toggleMore();
  assert.equal(api.moreOpen.value, true);
  const escMenu = fireKey(env, 'Escape');
  assert.equal(escMenu.prevented, true);
  assert.equal(escMenu.stopped, true);
  assert.equal(api.moreOpen.value, false);
  assert.equal(api.cssFullscreen.value, true, '首次 Escape 仅关闭更多菜单');

  api.toggleLock();
  assert.equal(api.locked.value, true);
  const escFull = fireKey(env, 'Escape');
  assert.equal(escFull.prevented, true);
  assert.equal(escFull.stopped, true);
  assert.equal(api.cssFullscreen.value, false, '全屏锁定态 Escape 退出全屏');
  assert.equal(api.locked.value, false, '全屏锁定态 Escape 同步解锁');

  api.toggleLock();
  assert.equal(api.locked.value, true);
  assert.deepEqual(fireKey(env, ' '), { prevented: false, stopped: false }, '锁定态屏蔽空格');
  assert.deepEqual(fireKey(env, 'ArrowRight'), { prevented: false, stopped: false }, '锁定态屏蔽方向键');
  env.hooks.unmounted.forEach((fn) => fn());
});

test('VIDEO-09: 切换相邻视频保留全屏状态，medaKey 不随 JWT 变化', async () => {
  const env = await loadControllerModule();
  const props = reactive(makePlayerProps());
  const api = env.useVideoPlayer(props, () => {});
  env.hooks.mounted.forEach((fn) => fn());
  api.videoRef.value = makeFakeVideo();
  api.cssFullscreen.value = true;
  api.currentTime.value = 99;
  api.resetMedia();
  assert.equal(api.cssFullscreen.value, true, '切换视频不退出全屏');
  assert.equal(api.fullscreenActive.value, true);
  assert.equal(api.currentTime.value, 0);
  const keyBefore = api.mediaKey.value;
  assert.equal(keyBefore, buildStableMediaKey('/videos/movie.mp4'));
  props.mediaUrl = '/api/files/download?path=%2Fvideos%2Fmovie.mp4&token=renewed.jwt.token';
  assert.equal(api.mediaKey.value, keyBefore, 'JWT 续约不改变稳定 mediaKey');
  props.filePath = '/videos/next.mp4';
  assert.equal(api.mediaKey.value, buildStableMediaKey('/videos/next.mp4'));

  const paneSource = await readFile(PANE_URL, 'utf8');
  assert.match(paneSource, /:key="mediaKey"/);
  const mediaSource = await readFile(MEDIA_PANE_URL, 'utf8');
  assert.match(mediaSource, /const mediaCache = \{ key: '', url: '' \}/);
  assert.match(mediaSource, /watch\(\(\) => \[props\.target, props\.filePath\]/);
  env.hooks.unmounted.forEach((fn) => fn());
});

test('VIDEO-10: createSeekScheduler 合并拖动，进度条松手仅提交最终 seek', async () => {
  const commits = [];
  const scheduler = createSeekScheduler({ delayMs: 20, onCommit: (value) => commits.push(value) });
  scheduler.schedule(10);
  scheduler.schedule(20);
  scheduler.schedule(30);
  await sleep(40);
  assert.deepEqual(commits, [30]);
  scheduler.schedule(40);
  scheduler.commitNow(50);
  await sleep(30);
  assert.deepEqual(commits, [30, 50]);
  scheduler.schedule(60);
  scheduler.cancel();
  await sleep(30);
  assert.deepEqual(commits, [30, 50]);

  const env = await loadControllerModule();
  const api = env.useVideoPlayer(makePlayerProps(), () => {});
  const seeks = [];
  let ct = 0;
  const video = makeFakeVideo({ duration: 100 });
  Object.defineProperty(video, 'currentTime', { get: () => ct, set: (value) => { ct = value; seeks.push(value); }, configurable: true });
  api.videoRef.value = video;
  api.duration.value = 100;
  const surface = {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 8 }),
    setPointerCapture() {}, releasePointerCapture() {},
  };
  const evt = (x) => ({ clientX: x, pointerId: 1, currentTarget: surface, preventDefault() {} });
  api.onProgressDown(evt(100));
  api.onProgressMove(evt(200));
  api.onProgressMove(evt(300));
  assert.equal(seeks.length, 0, '拖动过程不写 currentTime');
  assert.equal(api.scrubTime.value, 75, '仅更新 scrub 预览时间');
  api.onProgressUp(evt(300));
  assert.deepEqual(seeks, [75], '松手仅提交合并后的最终 seek');
  await sleep(180);
  assert.deepEqual(seeks, [75], '防抖计时器已取消');
  api.onProgressMove(evt(200));
  assert.equal(api.hoverPct.value, 50);
  api.onProgressLeave();
  assert.equal(api.hoverPct.value, null);
});

test('VIDEO-11: playing/canplay/seeked 清除缓冲态，progress 更新缓冲条', async () => {
  const env = await loadControllerModule();
  const api = env.useVideoPlayer(makePlayerProps(), () => {});
  const buffered = { length: 1, start: () => 0, end: () => 48 };
  const video = makeFakeVideo({ buffered });
  api.videoRef.value = video;
  api.onBufferingStart();
  assert.equal(api.buffering.value, true);
  api.onPlaying();
  assert.equal(api.buffering.value, false);
  api.onBufferingStart();
  api.onVideoReady({ target: video });
  assert.equal(api.buffering.value, false);
  api.onBufferingStart();
  api.onSeeked({ target: video });
  assert.equal(api.buffering.value, false);
  api.onProgress({ target: video });
  assert.equal(api.bufferedRanges.value.length, 1);
  assert.equal(api.bufferedRanges.value[0].endPct, 40);

  const paneSource = await readFile(PANE_URL, 'utf8');
  assert.match(paneSource, /@playing="onPlaying\(\)"/);
  assert.match(paneSource, /@canplay="onVideoReady\(\$event\)"/);
  assert.match(paneSource, /@canplaythrough="onVideoReady\(\$event\)"/);
  assert.match(paneSource, /@seeked="onPaneSeeked\(\$event\)"/);
  assert.match(paneSource, /@progress="onProgress\(\$event\)"/);
  assert.match(paneSource, /@stalled="onBufferingStart\(\)"/);
});

test('VIDEO-12: 双击左右 ±10s/中间播放暂停、长按 2x 倍速、底部 64px 排除手势', async () => {
  const env = await loadControllerModule();
  const api = env.useVideoPlayer(makePlayerProps(), () => {});
  const seeks = [];
  let ct = 30;
  const video = makeFakeVideo({ duration: 120 });
  Object.defineProperty(video, 'currentTime', { get: () => ct, set: (value) => { ct = value; seeks.push(value); }, configurable: true });
  api.videoRef.value = video;
  api.currentTime.value = 30;
  api.stageRef.value = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 300, bottom: 300 }) };
  const target = { closest: () => null };
  const pointer = (type, x, y, id = 1) => ({
    type, pointerId: id, pointerType: 'touch', clientX: x, clientY: y, isPrimary: true, target, currentTarget: {}, cancelable: true, preventDefault() {},
  });
  const tap = (x, y) => { api.onStagePointerDown(pointer('pointerdown', x, y)); api.onStagePointerUp(pointer('pointerup', x, y)); };

  tap(20, 100); tap(20, 100);
  assert.deepEqual(seeks, [20], '双击左侧后退 10s');
  assert.match(api.flashState.value.label, /-10s/);
  tap(380, 100); tap(380, 100);
  assert.deepEqual(seeks, [20, 30], '双击右侧前进 10s');
  assert.match(api.flashState.value.label, /\+10s/);
  assert.equal(video.playCalls, 0);

  tap(200, 100);
  tap(200, 100);
  assert.equal(video.playCalls, 1, '双击中间播放/暂停');
  // 新契约：播放/暂停不再触发中央瞬态大卡片，保留上一帧 seek 反馈标签。
  assert.doesNotMatch(api.flashState.value.label, /播放|暂停/);

  // 底部 64px 控制栏安全区不触出手势。
  const before = video.playCalls;
  api.onStagePointerDown(pointer('pointerdown', 200, 270, 9));
  api.onStagePointerUp(pointer('pointerup', 200, 270, 9));
  await sleep(330);
  assert.equal(video.playCalls, before, '底部 64px 排除手势');
  assert.deepEqual(seeks, [20, 30]);

  // 长按 450ms 临时 2x 倍速，松手恢复原倍速。
  api.onStagePointerDown(pointer('pointerdown', 200, 150, 11));
  await sleep(480);
  assert.equal(video.playbackRate, 2, '长按进入 2x 倍速');
  api.onStagePointerUp(pointer('pointerup', 200, 150, 11));
  assert.equal(video.playbackRate, 1, '松手恢复原倍速');
  env.hooks.unmounted.forEach((fn) => fn());
});

test('VIDEO-13: 缓冲区间、缓冲前瞻、播放诊断与诊断面板定时采集', async () => {
  const buffered = {
    length: 2,
    start: (i) => [0, 40][i],
    end: (i) => [30, 90][i],
  };
  const video = {
    duration: 120, currentTime: 50, videoWidth: 1920, videoHeight: 1080,
    readyState: 4, networkState: 2, playbackRate: 1.25, buffered,
    getVideoPlaybackQuality: () => ({ droppedVideoFrames: 2, totalVideoFrames: 100 }),
  };
  const ranges = collectBufferedRanges(video);
  assert.deepEqual(ranges, [{ startPct: 0, endPct: 25 }, { startPct: 33.33, endPct: 75 }]);
  assert.equal(computeBufferAhead(video, 10), 20);
  assert.equal(computeBufferAhead(video, 50), 40);
  assert.equal(computeBufferAhead({ buffered: { length: 0 } }, 5), 0);
  const diag = collectPlaybackDiagnostics(video, { source: 'test' });
  assert.equal(diag.videoWidth, 1920);
  assert.equal(diag.videoHeight, 1080);
  assert.equal(diag.bufferAhead, 40);
  assert.equal(diag.droppedVideoFrames, 2);
  assert.equal(diag.totalVideoFrames, 100);
  assert.equal(diag.playbackRate, 1.25);
  assert.equal(diag.source, 'test');
  assert.equal(buildStableMediaKey('\\videos\\clip.mp4'), 'lwt.video.media:/videos/clip.mp4');
  assert.equal(buildStableMediaKey('/videos/clip.mp4'), buildStableMediaKey('/videos/clip.mp4'));

  const env = await loadControllerModule();
  const api = env.useVideoPlayer(makePlayerProps(), () => {});
  api.videoRef.value = makeFakeVideo({
    duration: 120, currentTime: 12, videoWidth: 1280, videoHeight: 720, readyState: 4, networkState: 2,
    getVideoPlaybackQuality: () => ({ droppedVideoFrames: 0, totalVideoFrames: 50 }),
  });
  api.toggleDiagnostics();
  assert.equal(api.showDiagnostics.value, true);
  assert.match(api.diagnosticsText.value, /分辨率 1280x720/);
  assert.match(api.diagnosticsText.value, /丢帧 0\/50/);
  api.toggleDiagnostics();
  assert.equal(api.showDiagnostics.value, false);
  env.hooks.unmounted.forEach((fn) => fn());
});

async function loadResolveIconPaths() {
  const context = vm.createContext({ console });
  const vue = syntheticModule('vue', { defineComponent: (value) => value }, context);
  const icons = syntheticModule('icons', { ICON_VIEWBOX, ICON_STROKE_WIDTH, getIconPaths, hasIcon }, context);
  const mod = new vm.SourceTextModule(await readFile(APPICON_URL, 'utf8'), { context, identifier: 'appIcon' });
  await mod.link((specifier) => {
    if (specifier === 'vue') return vue;
    if (specifier === '../utils/icons.js') return icons;
    throw new Error(`unexpected AppIcon import ${specifier}`);
  });
  await mod.evaluate();
  return mod.namespace.resolveIconPaths;
}

test('VIDEO-14: VideoPlayerPane 静态/三元/播放模式图标全部已注册且渲染非空 path', async () => {
  const paneSource = await readFile(PANE_URL, 'utf8');
  const resolveIconPaths = await loadResolveIconPaths();
  const names = new Set();
  for (const tag of paneSource.match(/<AppIcon\b[^>]*>/g) || []) {
    const staticName = tag.match(/(?<!:)name="([^"]+)"/);
    if (staticName) names.add(staticName[1]);
    const dynamicName = tag.match(/:name="([^"]+)"/);
    if (dynamicName) for (const match of dynamicName[1].matchAll(/'([A-Za-z][\w-]*)'/g)) names.add(match[1]);
  }
  for (const meta of Object.values(PLAY_MODE_META)) names.add(meta.icon);
  for (const required of ['volume', 'volumeX', 'rotateCw', 'repeat', 'repeatOne', 'listOrdered', 'expand', 'camera', 'shuffle']) {
    assert.ok(names.has(required), `未扫描到图标 ${required}`);
  }
  for (const name of names) {
    const paths = resolveIconPaths(name);
    assert.ok(Array.isArray(paths) && paths.length > 0, `图标 ${name} 未注册或 path 为空`);
    assert.ok(hasIcon(name), `icons.js 缺少图标 ${name}`);
  }
});

test('VIDEO-15: 4 方向旋转 0→90→180→270→0 循环、样式计算与 toggleOrientation 兼容', async () => {
  assert.deepEqual([0, 90, 180, 270].map((deg) => cycleRotation(deg)), [90, 180, 270, 0]);
  assert.equal(cycleRotation(360), 90);
  assert.equal(cycleRotation(-90), 0);
  assert.equal(computeRotatedVideoStyle(0, { width: 640, height: 360 }), null);
  assert.deepEqual(computeRotatedVideoStyle(180, { width: 640, height: 360 }), { transform: 'rotate(180deg)' });
  const style90 = computeRotatedVideoStyle(90, { width: 640, height: 360 });
  assert.equal(style90.width, '360px');
  assert.equal(style90.height, '640px');
  assert.equal(style90.position, 'absolute');
  assert.match(style90.transform, /rotate\(90deg\)/);
  assert.deepEqual(computeRotatedVideoStyle(90, null), { transform: 'rotate(90deg)' });
  const env = await loadControllerModule();
  const api = env.useVideoPlayer(makePlayerProps(), () => {});
  env.hooks.mounted.forEach((fn) => fn());
  const angles = [];
  for (let i = 0; i < 4; i += 1) { api.rotateVideo(); angles.push(api.rotationDeg.value); }
  assert.deepEqual(angles, [90, 180, 270, 0]);
  api.rotateVideo();
  assert.equal(api.rotationDeg.value, 90);
  assert.equal(api.flashState.value.visible, false, '菜单栏点击旋转不再弹中央悬浮提示');
  api.toggleOrientation();
  assert.equal(api.rotationDeg.value, 180, 'toggleOrientation 保留兼容并保持顺时针旋转');
  api.rotationDeg.value = 90;
  api.stageRef.value = { clientWidth: 640, clientHeight: 360 };
  for (const fn of [...(env.winListeners.get('resize') || [])]) fn();
  assert.equal(api.rotatedVideoStyle.value.width, '360px');
  assert.match(api.rotatedVideoStyle.value.transform, /rotate\(90deg\)/);
  env.hooks.unmounted.forEach((fn) => fn());
});

test('VIDEO-16: 播放模式循环持久化与 onEnded 五种模式行为（含连播自动播放）', async () => {
  const env = await loadControllerModule();
  const events = [];
  const siblings = [{ filePath: '/a.mp4' }, { filePath: '/b.mp4' }, { filePath: '/c.mp4' }];
  const props = makePlayerProps({ siblings, siblingIndex: 0, siblingTotal: 3 });
  const api = env.useVideoPlayer(props, (name, payload) => events.push([name, payload]));
  env.hooks.mounted.forEach((fn) => fn());
  const video = makeFakeVideo({ currentTime: 100 });
  api.videoRef.value = video; api.duration.value = 100;
  assert.equal(api.playMode.value, 'pause');
  assert.equal(api.playModeMeta.value.label, '看完暂停');
  api.onEnded();
  assert.equal(video.playCalls, 0, 'pause 模式保持停播');
  assert.equal(events.length, 0);
  api.cyclePlayMode();
  assert.equal(api.playMode.value, 'loop-one');
  assert.equal(JSON.parse(env.storage.get('lwt.video.playMode')), 'loop-one');
  assert.equal(api.flashState.value.visible, false, '菜单栏切换播放模式不再弹中央悬浮提示');
  api.onEnded();
  assert.equal(video.currentTime, 0, 'loop-one 重置进度重播');
  assert.equal(video.playCalls, 1);

  api.playMode.value = 'sequence'; video.playCalls = 0; events.length = 0;
  api.onEnded();
  assert.deepEqual(events, [['select-entry', siblings[1]]]);
  const nextVideo = makeFakeVideo();
  api.videoRef.value = nextVideo;
  api.onLoadedMetadata({ target: nextVideo });
  assert.equal(nextVideo.playCalls, 1, 'pendingAutoPlay 在 loadedmetadata 后自动连播');

  api.playMode.value = 'loop-all'; props.siblingIndex = 2; events.length = 0;
  api.onEnded();
  assert.deepEqual(events, [['select-entry', siblings[0]]]);
  const wrapVideo = makeFakeVideo();
  api.videoRef.value = wrapVideo;
  api.onVideoReady({ target: wrapVideo });
  assert.equal(wrapVideo.playCalls, 1, 'pendingAutoPlay 在 canplay/loadeddata 后自动连播');

  api.playMode.value = 'sequence'; props.siblingIndex = 2; events.length = 0;
  api.onEnded();
  assert.equal(events.length, 0, 'sequence 最后一集停播');

  api.playMode.value = 'shuffle'; props.siblingIndex = 0; events.length = 0;
  api.onEnded();
  assert.equal(events.length, 1);
  assert.notEqual(events[0][1].filePath, '/a.mp4', 'shuffle 不选择当前集');
  assert.ok(siblings.includes(events[0][1]));
  env.hooks.unmounted.forEach((fn) => fn());
});

test('VIDEO-17: 画面填充模式循环持久化与 Pane 绑定（含 loop/画面填充/悬停事件）', async () => {
  const env = await loadControllerModule();
  const api = env.useVideoPlayer(makePlayerProps(), () => {});
  assert.equal(api.videoFit.value, 'contain');
  assert.equal(api.videoFitClass.value, 'lwt-vp-fit-contain');
  assert.equal(api.videoFitMeta.value.label, '适应');
  assert.deepEqual(Object.keys(VIDEO_FIT_META), ['contain', 'cover', 'fill']);
  const seen = [];
  for (let i = 0; i < 3; i += 1) { api.cycleVideoFit(); seen.push(api.videoFit.value); }
  assert.deepEqual(seen, ['cover', 'fill', 'contain']);
  api.cycleVideoFit();
  assert.equal(api.videoFitClass.value, 'lwt-vp-fit-cover');
  assert.equal(JSON.parse(env.storage.get('lwt.video.fit')), 'cover');
  assert.equal(api.flashState.value.visible, false, '菜单栏切换画面填充不再弹中央悬浮提示');
  const paneSource = await readFile(PANE_URL, 'utf8');
  assert.match(paneSource, /@pointerleave="onRootLeave\(\$event\)"/);
  assert.match(paneSource, /:loop="playMode === 'loop-one'"/);
  assert.match(paneSource, /:class="\['w-full h-full lwt-vp-video', videoFitClass\]"/);
  assert.match(paneSource, /@pointerenter="onControlsEnter\(\$event\)"/);
  assert.match(paneSource, /@pointerleave="onControlsLeave\(\$event\)"/);
});

test('VIDEO-18: 更多菜单项点击后不调用 closeMore，仅锁定与小窗关闭菜单', async () => {
  const env = await loadControllerModule();
  const api = env.useVideoPlayer(makePlayerProps(), () => {});
  env.hooks.mounted.forEach((fn) => fn());
  api.toggleMore();
  assert.equal(api.moreOpen.value, true);
  api.rotateVideo(); api.cyclePlayMode(); api.cycleVideoFit(); api.toggleDiagnostics(); api.toggleShortcuts();
  assert.equal(api.moreOpen.value, true, '功能点击后菜单保持展开');
  api.toggleLock();
  assert.equal(api.locked.value, true);
  api.closeMore();
  assert.equal(api.moreOpen.value, false);
  env.hooks.unmounted.forEach((fn) => fn());

  const paneSource = await readFile(PANE_URL, 'utf8');
  const menu = (paneSource.match(/<div v-if="moreOpen"[\s\S]*?<\/div>/) || [''])[0];
  assert.ok(menu.length > 0);
  const chunks = menu.split('<button').slice(1);
  const chunkOf = (needle) => chunks.find((chunk) => chunk.includes(needle)) || '';
  for (const action of ['rotateVideo()', 'cyclePlayMode()', 'cycleVideoFit()', 'takeScreenshot()', 'togglePictureInPicture()', 'toggleDiagnostics()', 'toggleShortcuts()']) {
    const chunk = chunkOf(action);
    assert.ok(chunk.includes(action), `缺少菜单操作 ${action}`);
    assert.doesNotMatch(chunk, /closeMore\(\)/, `${action} 不应自动关闭菜单`);
  }
  assert.match(chunkOf('toggleLock()'), /closeMore\(\)/);
  assert.match(chunkOf('toggleMini()'), /closeMore\(\)/);
  assert.match(menu, /旋转画面 · \{\{ rotationDeg \}\}°/);
  assert.match(menu, /播放模式 · \{\{ playModeMeta\.label \}\}/);
  assert.match(menu, /画面填充 · \{\{ videoFitMeta\.label \}\}/);
  assert.match(menu, /截取当前画面/);
  assert.match(menu, /:name="playModeMeta\.icon"/);
  assert.match(paneSource, /, \/ \. 逐帧/);
});

test('VIDEO-19: 锁定态根节点附带 is-locked 类，截图失败提示错误', async () => {
  const env = await loadControllerModule();
  const api = env.useVideoPlayer(makePlayerProps(), () => {});
  env.hooks.mounted.forEach((fn) => fn());
  assert.doesNotMatch(api.rootClass.value, /is-locked/);
  api.toggleLock();
  assert.equal(api.locked.value, true);
  assert.match(api.rootClass.value, /is-locked/);
  api.unlockPlayer();
  assert.doesNotMatch(api.rootClass.value, /is-locked/);
  api.videoRef.value = makeFakeVideo({ videoWidth: 0, videoHeight: 0 });
  await api.takeScreenshot();
  assert.deepEqual(env.toastCalls[0], ['error', '视频帧尚未就绪']);
  env.hooks.unmounted.forEach((fn) => fn());
});

test('VIDEO-20: playing 自动隐藏、onRootLeave 立即收起、暂停态逐帧与进度条直写', async () => {
  const env = await loadControllerModule();
  const api = env.useVideoPlayer(makePlayerProps(), () => {});
  env.hooks.mounted.forEach((fn) => fn());
  const video = makeFakeVideo({ paused: true, currentTime: 10, duration: 100 });
  api.videoRef.value = video; api.duration.value = 100;
  api.onActivity();
  assert.equal(api.controlsVisible.value, true);
  api.onRootLeave();
  assert.equal(api.controlsVisible.value, true, '暂停时不隐藏');
  api.onPlay();
  assert.equal(api.controlsVisible.value, true);
  await sleep(1050);
  assert.equal(api.controlsVisible.value, false, '点击播放后约 0.9s 迅速自动隐藏导航条');
  api.onStagePointerDown({ pointerId: 1, pointerType: 'touch', clientX: 200, clientY: 120 });
  api.onStagePointerMove({ pointerId: 1, pointerType: 'touch', clientX: 260, clientY: 120 });
  api.onActivity({ pointerType: 'touch' });
  api.onPlaying();
  assert.equal(api.controlsVisible.value, false, '播放中左右/上下滑动及 seek 恢复 playing 均不得弹出导航条');
  api.onActivity();
  assert.equal(api.controlsVisible.value, true);
  api.onRootLeave({ pointerType: 'touch' });
  assert.equal(api.controlsVisible.value, true, '移动端触摸抬起 pointerleave 不得立即隐藏控制栏');
  api.onRootLeave();
  assert.equal(api.controlsVisible.value, false, '播放中移出根节点立即隐藏');
  api.onActivity();
  assert.equal(api.controlsVisible.value, true, '唤醒控制栏');
  let blocked = false;
  api.onControlsClickCapture({ preventDefault() { blocked = true; }, stopPropagation() { blocked = true; } });
  assert.equal(blocked, true, '控制栏刚从隐藏唤醒时应拦截同源 click 穿透防误触全屏');
  const brightGesture = resolveGesture({ dx: 0, dy: -80, width: 400, height: 400, startBrightness: 1, startXRatio: 0.25 });
  assert.equal(brightGesture.axis, 'brightness', '左半屏上下滑动应识别为亮度手势');
  assert.ok(brightGesture.targetBrightness > 1);
  assert.match(brightGesture.label, /^亮度 \d+%$/);
  const volGesture = resolveGesture({ dx: 0, dy: -80, width: 400, height: 400, startVolume: 0.5, startXRatio: 0.75 });
  assert.equal(volGesture.axis, 'volume', '右半屏上下滑动应识别为音量手势');
  assert.ok(volGesture.targetVolume > 0.5);
  api.onPause();
  assert.equal(api.controlsVisible.value, true);

  fireKey(env, '.', {});
  assert.ok(Math.abs(video.currentTime - (10 + 1 / 30)) < 1e-6, '. 前进一帧');
  fireKey(env, ',', {});
  assert.ok(Math.abs(video.currentTime - (10 + 1 / 30 - 1 / 30)) < 1e-6, ', 后退一帧');
  video.paused = false;
  const before = video.currentTime;
  fireKey(env, '.', {});
  assert.equal(video.currentTime, before, '播放中不逐帧');
  const styleProps = {};
  api.progressElRef.value = { style: { setProperty(key, value) { styleProps[key] = value; } } };
  video.currentTime = 50;
  api.onTimeUpdate({ target: video });
  assert.equal(styleProps['--vp-played'], '50%');
  env.hooks.unmounted.forEach((fn) => fn());
});

test('VIDEO-21: 低干扰播放环、无框控制按钮、禁止模糊滤镜与图片悬浮胶囊契约', async () => {
  const paneSource = await readFile(PANE_URL, 'utf8');
  const cssSource = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/design-system/video-player.css', import.meta.url), 'utf8');
  const imageSource = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/ImagePreviewPane.js', import.meta.url), 'utf8');

  assert.match(paneSource, /class="lwt-vp-play-ring lwt-vp-big-play/, '中央播放按钮应使用低干扰播放环');
  assert.doesNotMatch(paneSource, /btn btn-primary lwt-vp-big-play/, '不得保留高饱和实心主色大圆钮');
  assert.doesNotMatch(paneSource, /backdrop-blur|backdrop-filter/, '视频模板禁止模糊滤镜');
  assert.match(paneSource, /:class="\[rootClass, playing \? 'is-playing' : ''\]"/, '播放态应暴露 is-playing 以便播放环隐身');
  assert.match(paneSource, /class="lwt-vp-iconbtn hit-target"[^>]*aria-label="更多操作"/, '更多按钮应使用无框图标按钮');
  assert.match(paneSource, /class="lwt-vp-iconbtn hit-target"[^>]*:aria-label="fullscreenActive/, '全屏按钮应使用无框图标按钮');
  assert.match(paneSource, /class="lwt-vp-textbtn hit-target tabular-nums"[^>]*aria-label="切换倍速"/, '倍速按钮应使用无框文本按钮');
  assert.match(paneSource, /@playing="onPlaying\(\)"/);
  assert.match(paneSource, /@pointerdown="onStagePointerDown\(\$event\)"/);
  assert.match(paneSource, /@pointerup="onStagePointerUp\(\$event\)"/);

  assert.match(cssSource, /\.lwt-vp-play-ring\s*\{[\s\S]*?background: rgb\(var\(--vp-canvas-rgb\) \/ 0\.62\)/);
  assert.match(cssSource, /\.lwt-vp-root\.is-playing \.lwt-vp-play-ring\s*\{[\s\S]*?opacity: 0/);
  assert.match(cssSource, /\.lwt-vp-root \.lwt-vp-iconbtn\s*\{[\s\S]*?background: transparent/);
  assert.doesNotMatch(cssSource, /backdrop-filter|backdrop-blur/, '视频样式禁止模糊滤镜（VIDEO-02）');

  assert.match(imageSource, /class="lwt-pv-media-stage[^"]*"/, '图片舞台应使用全出血无框舞台');
  assert.match(imageSource, /class="ds-capsule pointer-events-auto/, '底部控制应收敛为单一 ds-capsule 悬浮胶囊');
  assert.match(imageSource, /class="ds-capsule__item is-accent shrink-0"/, 'AI 翻译按钮应使用 Violet accent');
  assert.match(imageSource, /:class="translateOpen \? 'is-active' : ''"[^>]*data-testid="image-translate-btn"/, 'AI 翻译激活态应高亮');
  assert.doesNotMatch(imageSource, /<img[^>]*:key=/, '图片预览禁止 <img :key> 触发闪屏');
});

test('VIDEO-22: wantPlay 意图态在切集/AbortError/缓冲就绪后续播，主动暂停不误播', async () => {
  // (a) 切集 pendingAutoPlay 经 resetMedia 仍保留，canplay 自动起播。
  const env = await loadControllerModule();
  const events = [];
  const siblings = [{ filePath: '/a.mp4' }, { filePath: '/b.mp4' }];
  const props = makePlayerProps({ siblings, siblingIndex: 0, siblingTotal: 2 });
  const api = env.useVideoPlayer(props, (name, payload) => events.push([name, payload]));
  env.hooks.mounted.forEach((fn) => fn());
  api.playMode.value = 'sequence';
  api.videoRef.value = makeFakeVideo({ currentTime: 100 });
  api.duration.value = 100;
  api.onEnded();
  assert.deepEqual(events, [['select-entry', siblings[1]]]);
  api.resetMedia();
  const next = makeFakeVideo({ readyState: 3 });
  api.videoRef.value = next;
  api.onVideoReady({ target: next });
  assert.equal(next.playCalls, 1, 'resetMedia 后 wantPlay 仍在 canplay 自动起播');
  env.hooks.unmounted.forEach((fn) => fn());

  // (b1) play() AbortError 保留意图，seeked 自动续播。
  const env2 = await loadControllerModule();
  const api2 = env2.useVideoPlayer(makePlayerProps(), () => {});
  env2.hooks.mounted.forEach((fn) => fn());
  let attempts = 0;
  const aborted = makeFakeVideo({
    readyState: 1,
    play() {
      this.playCalls += 1; attempts += 1; this.paused = false;
      if (attempts === 1) { this.paused = true; return Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }
      return Promise.resolve();
    },
  });
  api2.videoRef.value = aborted;
  api2.togglePlay();
  await sleep(0);
  assert.equal(aborted.playCalls, 1);
  assert.equal(aborted.paused, true, 'AbortError 后保持暂停等待就绪');
  assert.equal(api2.playing.value, false);
  api2.onSeeked({ target: aborted });
  assert.equal(aborted.playCalls, 2, 'seeked 后自动续播');
  await sleep(0);
  assert.equal(aborted.paused, false);
  assert.equal(api2.playing.value, true);
  env2.hooks.unmounted.forEach((fn) => fn());

  // (b2) 缓冲达到 readyState>=3 时 progress 自动续播。
  const env3 = await loadControllerModule();
  const api3 = env3.useVideoPlayer(makePlayerProps(), () => {});
  env3.hooks.mounted.forEach((fn) => fn());
  let bufferedAttempts = 0;
  const buffered = makeFakeVideo({
    readyState: 2,
    play() {
      this.playCalls += 1; bufferedAttempts += 1; this.paused = false;
      if (bufferedAttempts === 1) { this.paused = true; return Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }
      return Promise.resolve();
    },
  });
  api3.videoRef.value = buffered;
  api3.togglePlay();
  await sleep(0);
  buffered.readyState = 3;
  api3.onProgress({ target: buffered });
  assert.equal(buffered.playCalls, 2, 'readyState>=3 的 progress 自动续播');
  await sleep(0);
  assert.equal(buffered.paused, false);
  env3.hooks.unmounted.forEach((fn) => fn());

  // (c) 用户主动暂停清除意图，canplay/seeked/progress 不误播。
  const env4 = await loadControllerModule();
  const api4 = env4.useVideoPlayer(makePlayerProps(), () => {});
  env4.hooks.mounted.forEach((fn) => fn());
  const userVideo = makeFakeVideo({ readyState: 4, seeking: false });
  api4.videoRef.value = userVideo;
  api4.togglePlay();
  assert.equal(userVideo.playCalls, 1);
  api4.togglePlay();
  assert.equal(api4.playing.value, false);
  api4.onPause();
  api4.onVideoReady({ target: userVideo });
  api4.onSeeked({ target: userVideo });
  api4.onProgress({ target: userVideo });
  await sleep(0);
  assert.equal(userVideo.playCalls, 1, '主动暂停后不得误自动播放');
  assert.equal(api4.playing.value, false);
  env4.hooks.unmounted.forEach((fn) => fn());

  // NotAllowedError 清除意图并回退播放态。
  const env5 = await loadControllerModule();
  const api5 = env5.useVideoPlayer(makePlayerProps(), () => {});
  env5.hooks.mounted.forEach((fn) => fn());
  const blocked = makeFakeVideo({
    play() { this.playCalls += 1; return Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' })); },
  });
  api5.videoRef.value = blocked;
  api5.togglePlay();
  await sleep(0);
  assert.equal(api5.playing.value, false);
  api5.onVideoReady({ target: blocked });
  assert.equal(blocked.playCalls, 1, 'NotAllowedError 后不自动重试');
  env5.hooks.unmounted.forEach((fn) => fn());
});

test('VIDEO-23: 进度条 seek 锁定防旧 timeupdate/seeked 回退，pointercancel 还原', async () => {
  const env = await loadControllerModule();
  const api = env.useVideoPlayer(makePlayerProps(), () => {});
  const styleProps = {};
  api.progressElRef.value = { style: { setProperty(k, v) { styleProps[k] = v; } } };
  let ct = 10;
  const video = makeFakeVideo({ duration: 100 });
  Object.defineProperty(video, 'currentTime', { get: () => ct, set: (v) => { ct = v; }, configurable: true });
  api.videoRef.value = video;
  api.duration.value = 100;

  api.seekTo(90);
  assert.equal(api.currentTime.value, 90);
  assert.equal(styleProps['--vp-played'], '90%');

  // 模拟旧的 timeupdate 与旧的 mid-drag seeked（60s）在 90s 落地前抵达
  ct = 10;
  api.onTimeUpdate({ target: video });
  assert.equal(api.currentTime.value, 90, '旧 timeupdate 不得回退进度条');
  assert.equal(styleProps['--vp-played'], '90%');
  ct = 60;
  api.onSeeked({ target: video });
  assert.equal(api.currentTime.value, 90, '过期 seeked 不得回退进度条');
  assert.equal(styleProps['--vp-played'], '90%');

  // 真正落到目标附近关键帧（89.2s）后正常接受并解锁
  ct = 89.2;
  api.onSeeked({ target: video });
  assert.equal(api.currentTime.value, 89.2);
  assert.equal(styleProps['--vp-played'], '89.2%');

  // suppressBarSync=true 时（HLS 全局坐标模式）不写入局部 --vp-played
  styleProps['--vp-played'] = '77%';
  ct = 5;
  api.seekTo(5, { suppressBarSync: true });
  api.onSeeked({ target: video }, { suppressBarSync: true });
  assert.equal(styleProps['--vp-played'], '77%', 'HLS 模式下不得用局部时间覆盖全局进度条');

  // pointercancel 取消拖动并恢复当前进度
  const surface = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 8 }), setPointerCapture() {}, releasePointerCapture() {} };
  api.onProgressDown({ clientX: 200, pointerId: 9, currentTarget: surface, preventDefault() {} });
  api.onProgressUp({ type: 'pointercancel', clientX: 40, pointerId: 9, currentTarget: surface });
  assert.equal(api.scrubTime.value, null);
  assert.equal(styleProps['--vp-played'], '5%');
  env.hooks.unmounted.forEach((fn) => fn());
});
