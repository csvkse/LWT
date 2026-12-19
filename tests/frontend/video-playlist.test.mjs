import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';
import { computed, nextTick, reactive, ref, watch } from '../../src/LinuxWebTool.WebHost/wwwroot/app/vendor/vue.esm-browser.prod.js';
import { hasIcon, getIconPaths, ICON_VIEWBOX, ICON_STROKE_WIDTH } from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/icons.js';
import {
  buildPlaylistItems,
  compareNaturalNames,
  cyclePlaylistSort,
  formatEpisodeIndex,
  getPlaylistEntryExt,
  getPlaylistEntryName,
  getPlaylistEntryPath,
  normalizePlaylistSort,
  summarizeVideoProgress,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoPlaylistCore.js';
import { videoProgressKey } from '../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoPlayerCore.js';

const CORE_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoPlayerCore.js', import.meta.url);
const PLAYLIST_CORE_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoPlaylistCore.js', import.meta.url);
const DRAWER_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/VideoPlaylistDrawer.js', import.meta.url);
const PANE_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/VideoPlayerPane.js', import.meta.url);
const CSS_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/design-system/video-player.css', import.meta.url);
const APPICON_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/AppIcon.js', import.meta.url);

function syntheticModule(name, values, context) {
  return new vm.SyntheticModule(Object.keys(values), function () {
    for (const [key, value] of Object.entries(values)) this.setExport(key, value);
  }, { identifier: name, context });
}

async function loadDrawerModule({ storage = new Map(), innerWidth = 1280 } = {}) {
  const hooks = { mounted: [], unmounted: [] };
  const winListeners = new Map();
  const track = (map, type, fn, add) => {
    if (!map.has(type)) map.set(type, new Set());
    if (add) map.get(type).add(fn);
    else map.get(type).delete(fn);
  };
  const win = {
    innerWidth,
    addEventListener(type, fn, opts) { track(winListeners, type, fn, true); fn.__capture = Boolean(opts); },
    removeEventListener(type, fn) { track(winListeners, type, fn, false); },
  };
  const context = vm.createContext({ window: win, console });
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
  const formatMod = syntheticModule('format', { formatBytes: (n) => `${n} B` }, context);
  const emptyMod = syntheticModule('empty', { default: { name: 'EmptyState' } }, context);
  const iconMod = syntheticModule('icon', { default: { name: 'AppIcon' } }, context);

  const load = async (url, identifier) => new vm.SourceTextModule(await readFile(url, 'utf8'), { context, identifier });
  const core = await load(CORE_URL, 'core');
  await core.link(() => { throw new Error('unexpected core import'); });
  await core.evaluate();
  const plCore = await load(PLAYLIST_CORE_URL, 'plCore');
  await plCore.link((s) => { if (s === './videoPlayerCore.js') return core; throw new Error(`unexpected plCore import ${s}`); });
  await plCore.evaluate();
  const drawer = await load(DRAWER_URL, 'drawer');
  await drawer.link((s) => {
    if (s === 'vue') return vue;
    if (s === '../../api/client.js') return client;
    if (s === '../../utils/format.js') return formatMod;
    if (s === '../AppIcon.js') return iconMod;
    if (s === '../EmptyState.js') return emptyMod;
    if (s === './videoPlayerCore.js') return core;
    if (s === './videoPlaylistCore.js') return plCore;
    throw new Error(`unexpected drawer import ${s}`);
  });
  await drawer.evaluate();
  return { storage, hooks, winListeners, win, Drawer: drawer.namespace.default };
}

test('PLAYLIST-01: 条目归一化、自然排序、倒序与筛选纯逻辑', () => {
  assert.equal(normalizePlaylistSort('invalid'), 'default');
  assert.deepEqual([cyclePlaylistSort('default'), cyclePlaylistSort('natural'), cyclePlaylistSort('reverse')], ['natural', 'reverse', 'default']);
  assert.equal(getPlaylistEntryPath({ filePath: '/v/a.mp4' }), '/v/a.mp4');
  assert.equal(getPlaylistEntryName({ path: '/v/第2集.mp4' }), '第2集.mp4');
  assert.equal(getPlaylistEntryExt({ name: 'demo.mkv', extension: '' }), 'MKV');
  assert.equal(getPlaylistEntryExt({ name: 'demo.mp4', extension: '.mp4' }), 'MP4');
  assert.equal(formatEpisodeIndex(0, 9), '01');
  assert.equal(formatEpisodeIndex(9, 120), '010');
  assert.ok(compareNaturalNames('EP2.mp4', 'EP10.mp4') < 0);

  const siblings = [
    { name: 'EP10.mp4', path: '/v/EP10.mp4', size: 300 },
    { name: 'EP2.mp4', path: '/v/EP2.mp4', size: 200 },
    { name: 'EP1.mp4', path: '/v/EP1.mp4', size: 100 },
  ];
  const natural = buildPlaylistItems({ siblings, currentPath: '/v/EP2.mp4', sortMode: 'natural' });
  assert.deepEqual(natural.map((i) => i.name), ['EP1.mp4', 'EP2.mp4', 'EP10.mp4']);
  assert.equal(natural[1].isCurrent, true);
  assert.equal(natural[1].indexLabel, '02');

  const reversed = buildPlaylistItems({ siblings, currentPath: '/v/EP1.mp4', sortMode: 'reverse' });
  assert.deepEqual(reversed.map((i) => i.name), ['EP1.mp4', 'EP2.mp4', 'EP10.mp4']);

  const filtered = buildPlaylistItems({ siblings, currentPath: '/v/EP1.mp4', sortMode: 'natural', query: ' ep1 ' });
  assert.deepEqual(filtered.map((i) => i.name), ['EP1.mp4', 'EP10.mp4']);
});

test('PLAYLIST-02: 观看进度摘要边界（未看/观看中/已看完/未知时长/重置后保留总时长）', () => {
  assert.deepEqual(summarizeVideoProgress(null), { time: 0, duration: 0, percent: 0, status: 'unwatched', label: '', durationLabel: '' });
  assert.deepEqual(summarizeVideoProgress({ time: 1.5, duration: 120 }), { time: 0, duration: 120, percent: 0, status: 'unwatched', label: '', durationLabel: '2:00' });
  assert.deepEqual(summarizeVideoProgress({ time: 0, duration: 300 }), { time: 0, duration: 300, percent: 0, status: 'unwatched', label: '', durationLabel: '5:00' });
  const watching = summarizeVideoProgress({ time: 60, duration: 200 });
  assert.equal(watching.status, 'watching');
  assert.equal(watching.percent, 30);
  assert.equal(watching.label, '已看 30%');
  assert.equal(watching.durationLabel, '3:20');
  const watched = summarizeVideoProgress({ time: 118, duration: 120 });
  assert.equal(watched.status, 'watched');
  assert.equal(watched.percent, 100);
  assert.equal(watched.label, '已看完');
  const unknownDur = summarizeVideoProgress({ time: 75, duration: 0 });
  assert.equal(unknownDur.status, 'watching');
  assert.equal(unknownDur.percent, 0);
  assert.equal(unknownDur.label, '观至 1:15');
});

test('PLAYLIST-03: 抽屉组件 Escape 捕获优先级、排序持久化、实时进度与移动端选集自动收起', async () => {
  const storage = new Map();
  storage.set(videoProgressKey('container', '/v/2.mp4'), JSON.stringify({ time: 50, duration: 100 }));
  const env = await loadDrawerModule({ storage, innerWidth: 1280 });
  const emitted = [];
  const props = reactive({
    open: true,
    filePath: '/v/1.mp4',
    target: 'container',
    siblings: [
      { name: '1.mp4', path: '/v/1.mp4', size: 10 },
      { name: '2.mp4', path: '/v/2.mp4', size: 20 },
      { name: '3.mp4', path: '/v/3.mp4', size: 30 },
    ],
    siblingIndex: 0,
    playing: true,
    playModeMeta: { label: '顺序播放', icon: 'listOrdered' },
    currentProgress: { time: 45, duration: 90 },
  });
  const api = env.Drawer.setup(props, { emit: (name, payload) => emitted.push([name, payload]) });
  env.hooks.mounted.forEach((fn) => fn());
  assert.equal(api.showSearch.value, false, '少于 6 集时默认隐藏筛选框');
  assert.equal(api.headerCountText.value, '1/3');
  assert.equal(api.items.value[0].progress.percent, 50, '当前集优先使用实时进度');
  assert.equal(api.items.value[1].progress.percent, 50, '其余集从存储读取进度');

  api.toggleSort();
  assert.equal(api.sortMode.value, 'natural');
  assert.equal(JSON.parse(storage.get('lwt.video.playlistSort')), 'natural');

  // Escape 在捕获阶段拦截并仅关闭抽屉
  let prevented = false;
  let stopped = false;
  let immediate = false;
  for (const fn of [...(env.winListeners.get('keydown') || [])]) {
    assert.equal(fn.__capture, true, 'Escape 监听需使用 capture 阶段');
    fn({ key: 'Escape', preventDefault() { prevented = true; }, stopPropagation() { stopped = true; }, stopImmediatePropagation() { immediate = true; } });
  }
  assert.equal(prevented, true);
  assert.equal(stopped, true);
  assert.equal(immediate, true);
  assert.deepEqual(emitted, [['close', undefined]]);

  // 桌面端点击选集不强制关闭抽屉
  emitted.length = 0;
  api.selectItem(api.items.value[1]);
  assert.deepEqual(emitted, [['select-entry', props.siblings[1]]]);

  // 移动端窄屏点击选集后自动关闭抽屉
  env.win.innerWidth = 390;
  emitted.length = 0;
  api.selectItem(api.items.value[2]);
  assert.deepEqual(emitted, [['select-entry', props.siblings[2]], ['close', undefined]]);
  env.hooks.unmounted.forEach((fn) => fn());

  // >=6 集时启用筛选框
  const envMany = await loadDrawerModule();
  const manyProps = reactive({
    open: true,
    filePath: '/v/1.mp4',
    target: 'container',
    siblings: Array.from({ length: 6 }, (_, i) => ({ name: `ep${i + 1}.mp4`, path: `/v/${i + 1}.mp4` })),
    siblingIndex: 0,
    playing: false,
    playModeMeta: { label: '看完暂停', icon: 'pause' },
  });
  const manyApi = envMany.Drawer.setup(manyProps, { emit() {} });
  assert.equal(manyApi.showSearch.value, true);
  manyApi.query.value = 'ep6';
  assert.equal(manyApi.headerCountText.value, '1/6');
  manyApi.clearQuery();
  assert.equal(manyApi.items.value.length, 6);
});

test('PLAYLIST-04: VideoPlayerPane 集成契约、零模糊红线、零缩略图误触发与图标完整性', async () => {
  const paneSource = await readFile(PANE_URL, 'utf8');
  const drawerSource = await readFile(DRAWER_URL, 'utf8');
  const cssSource = await readFile(CSS_URL, 'utf8');

  assert.match(paneSource, /data-testid="video-playlist-toggle"/);
  assert.match(paneSource, /aria-controls="video-playlist-drawer"/);
  assert.match(paneSource, /<VideoPlaylistDrawer\b/);
  assert.doesNotMatch(drawerSource, /backdrop-blur|backdrop-filter/, '播放列表抽屉禁止模糊滤镜（VIDEO-02）');
  assert.doesNotMatch(drawerSource, /\/Files\/Thumbnail|API\.files\.thumbnail/, '禁止对视频列表调用图片缩略图接口（防止 ffmpeg 失败回退整片流）');
  assert.doesNotMatch(cssSource, /backdrop-blur|backdrop-filter/, 'video-player.css 禁止模糊滤镜');
  assert.match(cssSource, /\.lwt-vp-playlist-backdrop\s*\{[\s\S]*?cursor:\s*default;/, '播放列表打开时恢复默认光标');

  const context = vm.createContext({ console });
  const vue = syntheticModule('vue', { defineComponent: (value) => value }, context);
  const icons = syntheticModule('icons', { ICON_VIEWBOX, ICON_STROKE_WIDTH, getIconPaths, hasIcon }, context);
  const mod = new vm.SourceTextModule(await readFile(APPICON_URL, 'utf8'), { context, identifier: 'appIcon' });
  await mod.link((s) => (s === 'vue' ? vue : icons));
  await mod.evaluate();
  const resolveIconPaths = mod.namespace.resolveIconPaths;

  for (const tag of drawerSource.match(/<AppIcon\b[^>]*>/g) || []) {
    const staticName = tag.match(/(?<!:)name="([^"]+)"/);
    if (staticName) {
      assert.ok(hasIcon(staticName[1]), `icons.js 缺少图标 ${staticName[1]}`);
      assert.ok(resolveIconPaths(staticName[1]).length > 0, `图标 ${staticName[1]} path 为空`);
    }
  }
});
