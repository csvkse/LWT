import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';
import { computed, nextTick, ref } from '../../src/LinuxWebTool.WebHost/wwwroot/app/vendor/vue.esm-browser.prod.js';

const PANE_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/VideoPlayerPane.js', import.meta.url);
const HLS_CLIENT_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoHlsClient.js', import.meta.url);
const VENDOR_HLS_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/vendor/hls.min.js', import.meta.url);
const CONFIG_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/config.js', import.meta.url);
const MAPPER_URL = new URL('../../src/LinuxWebTool.WebHost/MinimalApi/EndpointsMapper.g.cs', import.meta.url);
const SERVICE_URL = new URL('../../src/LinuxWebTool.WebHost/Features/Files/Services/VideoHlsStreamService.cs', import.meta.url);

function syntheticModule(name, values, context) {
  return new vm.SyntheticModule(Object.keys(values), function () {
    for (const [key, value] of Object.entries(values)) this.setExport(key, value);
  }, { identifier: name, context });
}

async function loadHlsClient(window = undefined, request = null) {
  const context = vm.createContext({ console, URL, document: undefined, window, location: undefined, AbortController, setTimeout, clearTimeout, setInterval, clearInterval, Date });
  const vue = syntheticModule('vue', { computed, nextTick, ref }, context);
  const client = syntheticModule('client', { http: request || (async () => ({ ok: true, data: {} })) }, context);
  const config = syntheticModule('config', { API: { files: { hlsSession: '/Files/Hls/Session', hlsStream: '/Files/Hls/Stream' } } }, context);
  const toast = syntheticModule('toast', { toast: { success() {}, error() {} } }, context);
  const prefs = syntheticModule('prefs', {
    readMediaTranscodePrefs: () => ({ enabled: true, allowTranscode: true, profile: 'smooth', autoFallbackOnStall: false }),
  }, context);
  const mod = new vm.SourceTextModule(await readFile(HLS_CLIENT_URL, 'utf8'), { context, identifier: 'hlsClient' });
  await mod.link((s) => {
    if (s === 'vue') return vue;
    if (s === '../../api/client.js') return client;
    if (s === '../../config.js') return config;
    if (s === '../../store/toast.js') return toast;
    if (s === '../settings/mediaTranscodePrefs.js') return prefs;
    throw new Error(`unexpected import ${s}`);
  });
  await mod.evaluate();
  return mod.namespace;
}

test('HLS-01: 原生 HLS 探测、地址解析与本地缓冲命中判定', async () => {
  const { canPlayNativeHls, isLocalSeekReady, resolveHlsPlaylistUrl } = await loadHlsClient();
  assert.equal(canPlayNativeHls({ canPlayType: (m) => (m.includes('mpegurl') ? 'probably' : '') }), true);
  assert.equal(canPlayNativeHls({ canPlayType: () => '' }), false);
  assert.equal(canPlayNativeHls(null), false);

  assert.equal(isLocalSeekReady({ duration: 12, buffered: { length: 0 } }, 5), true);
  assert.equal(isLocalSeekReady({ duration: 12, buffered: { length: 0 } }, 15), false);
  assert.equal(isLocalSeekReady({
    duration: 0,
    buffered: { length: 1, start: () => 2, end: () => 10 },
  }, 5), true);
  assert.equal(isLocalSeekReady({
    duration: 0,
    buffered: { length: 1, start: () => 2, end: () => 10 },
  }, 1), false);
  assert.equal(resolveHlsPlaylistUrl('/api/Files/Hls/Stream?session=abc'), '/api/Files/Hls/Stream?session=abc');
});

test('HLS-02: 前后端路由、API 归属、AOT 序列化与文件行数契约', async () => {
  const [pane, client, config, mapper, service, vendor] = await Promise.all([
    readFile(PANE_URL, 'utf8'),
    readFile(HLS_CLIENT_URL, 'utf8'),
    readFile(CONFIG_URL, 'utf8'),
    readFile(MAPPER_URL, 'utf8'),
    readFile(SERVICE_URL, 'utf8'),
    readFile(VENDOR_HLS_URL, 'utf8'),
  ]);

  assert.ok(vendor.length > 100000, '自托管 hls.min.js 应完整存在');
  assert.match(config, /hlsSession:\s*'\/Files\/Hls\/Session'/);
  assert.match(config, /hlsStream:\s*'\/Files\/Hls\/Stream'/);
  assert.match(mapper, /group_FilesController\.MapGet\("Hls\/Session"/);
  assert.match(mapper, /group_FilesController\.MapGet\("Hls\/Stream"/);
  assert.match(mapper, /group_FilesController\.MapDelete\("Hls\/Session"/);
  assert.match(service, /ResolveMode/);
  assert.match(service, /"remux-audio"/);
  assert.doesNotMatch(service, /if \(string\.Equals\(profile, "hd", StringComparison\.OrdinalIgnoreCase\)\) return false;/, 'hd 档不得跳过 1080p H.264+AAC 无损切片');
  assert.match(service, /\(mode == "remux" \|\| mode == "remux-audio"\) && !allowRemux/);
  assert.match(client, /remux-audio/);
  assert.match(pane, /remux-audio/);
  assert.match(service, /ShouldRemux/);
  assert.match(service, /independent_segments\+temp_file/);
  assert.match(service, /MaxConcurrentSessions = 2/);
  assert.match(service, /SessionIdRegex/);
  assert.match(service, /SegmentFileRegex/);

  assert.match(pane, /data-testid="video-hls-unsupported"/);
  assert.match(pane, /data-testid="video-hls-failed"/);
  assert.match(pane, /data-testid="video-stall-hls"/);
  assert.match(pane, /data-testid="video-quality-toggle"/);
  assert.match(pane, /data-testid="video-more-hls"/);
  assert.doesNotMatch(pane, /autoHlsTried/, '禁止自动识别失败后自动启动 HLS');
  assert.doesNotMatch(pane, /autoFallbackOnStall/, '播放器不再依赖自动卡顿切换开关');
  assert.match(pane, /@click="enterHlsMode\(0\)"[\s\S]*data-testid="video-hls-unsupported"|data-testid="video-hls-unsupported"[\s\S]*@click="enterHlsMode\(0\)"/, '不支持提示页仅保留手动点击入口');
  assert.doesNotMatch(pane, /backdrop-blur|backdrop-filter/);
  assert.doesNotMatch(client, /\bfetch\(/, '禁止绕过 api/client.js 调用 fetch');
  assert.match(pane, /@seeked="onPaneSeeked\(\$event\)"/, 'HLS 模式必须经 onPaneSeeked 维护全局进度条坐标');
  assert.match(pane, /@durationchange="onPaneDurationChange\(\$event\)"/, 'HLS 模式必须经 onPaneDurationChange 防止切分片 durationchange 将进度条归零');
  assert.match(client, /hlsPendingSeekTime/, '跨分片重建 HLS 会话期间应锁定目标进度条');
  assert.match(client, /resetPlaybackClock/, '切换 HLS 分片会话时应归零底层播放时钟');
  assert.ok(pane.split('\n').length <= 400);
  assert.ok(client.split('\n').length <= 400);
});

test('HLS-03: 原生支持不确定时优先 MSE，从请求的首片开始播放', async () => {
  const el = { canPlayType: () => 'maybe' };
  assert.equal((await loadHlsClient()).canPlayNativeHls(el), true);
  const probed = [];
  class Hls {
    static isSupported() { return true; }
    static Events = {};
    constructor(options) { this.options = options; this.source = ''; }
    on() {}
    attachMedia() {}
    loadSource(url) { this.source = url; }
  }
  const client = await loadHlsClient({
    Hls,
    MediaSource: { isTypeSupported: (mime) => { probed.push(mime); return true; } },
  });
  assert.equal(client.canPlayNativeHls(el), false);
  assert.ok(probed.some((m) => m.includes('video/mp4') && m.includes('avc1')), 'MSE 能力探测应检查 H.264/MP4 编解码器');
  const result = await client.attachHlsSource(el, 'https://example.com/media.m3u8');
  assert.equal(result.engine, 'hls.js');
  assert.equal(result.instance.source, 'https://example.com/media.m3u8');
  assert.equal(result.instance.options.startPosition, 0);
  assert.equal(result.instance.options.liveMaxLatencyDurationCount, Infinity);
  assert.ok(result.instance.options.liveSyncDurationCount >= 3);
  assert.equal(result.instance.options.lowLatencyMode, false);

  class UnsupportedHls {
    static isSupported() { return false; }
    static Events = {};
    constructor() { throw new Error('MSE 不可用时不得构造 Hls 实例'); }
  }
  const unsupported = await loadHlsClient({ Hls: UnsupportedHls, MediaSource: { isTypeSupported: () => true } });
  await assert.rejects(() => unsupported.attachHlsSource(el, 'https://example.com/media.m3u8'), /MSE 不可用/);
});

test('HLS-04: 重建前停止旧会话请求并保留 replace 参数', async () => {
  const events = [];
  const client = await loadHlsClient(undefined, async (_, { params }) => {
    events.push(params.replace || 'start');
    return { ok: true, data: { sessionId: params.replace ? 'new' : 'old', playlistUrl: '/playlist', duration: 200 } };
  });
  const video = { canPlayType: () => 'probably', load() {}, play() {}, pause() { events.push('stop'); } };
  const player = { videoRef: ref(video), progressElRef: ref(null), mediaFailed: ref(false), errorMessage: ref('') };
  const hls = client.useVideoHls({ props: { filePath: '/example.webm' }, player });
  await hls.enterHlsMode(0);
  await hls.enterHlsMode(30);
  assert.deepEqual(events, ['start', 'stop', 'old']);
  assert.equal(hls.hlsSessionId.value, 'new');
});

test('HLS-05: 初始化及播放失败/不支持不会自动建立 HLS 会话，仅手动调用生效', async () => {
  let calls = 0;
  const client = await loadHlsClient(undefined, async () => {
    calls += 1;
    return { ok: true, data: { sessionId: 'manual', playlistUrl: '/playlist', duration: 200 } };
  });
  const video = { canPlayType: () => 'probably', load() {}, play() {}, pause() {} };
  const player = {
    videoRef: ref(video), progressElRef: ref(null),
    mediaFailed: ref(false), unsupported: ref(false), errorMessage: ref(''),
  };
  const hls = client.useVideoHls({ props: { filePath: '/example.webm' }, player });
  assert.equal(calls, 0, '初始化不得自动启动转码会话');
  player.mediaFailed.value = true;
  player.unsupported.value = true;
  await nextTick();
  assert.equal(calls, 0, '原画失败/不支持不得自动切换到 HLS');
  player.mediaFailed.value = false;
  player.unsupported.value = false;
  await nextTick();
  assert.equal(calls, 0);
  await hls.enterHlsMode(0);
  assert.equal(calls, 1, '用户手动触发仍可启动 HLS');
  assert.equal(hls.hlsActive.value, true);
});

test('HLS-06: 请求中取消会透传 AbortSignal 并立即恢复可操作，晚到响应不写入状态', async () => {
  let receivedSignal = null;
  let resolveRequest;
  const stopped = [];
  const client = await loadHlsClient(undefined, (_, options) => {
    receivedSignal = options.signal;
    if (options.method === 'DELETE') { stopped.push(options.params.session); return Promise.resolve({ ok: true }); }
    return new Promise((resolve) => { resolveRequest = resolve; });
  });
  const video = { canPlayType: () => 'probably', load() {}, play: () => Promise.resolve(), pause() {} };
  const player = {
    videoRef: ref(video), progressElRef: ref(null), mediaUrl: '',
    duration: ref(100), displayTime: ref(12), playing: ref(true),
    mediaFailed: ref(false), errorMessage: ref(''), unsupported: ref(false),
  };
  const hls = client.useVideoHls({ props: { filePath: '/a.mp4', mediaUrl: '/raw/a.mp4' }, player });
  const pending = hls.enterHlsMode(null);
  assert.equal(hls.hlsLoading.value, true);
  assert.equal(hls.hlsPhase.value, 'requesting');
  assert.ok(receivedSignal, '启动请求必须携带 AbortSignal');
  hls.cancelHlsRequest();
  assert.equal(receivedSignal.aborted, true, '取消必须中止进行中的请求');
  assert.equal(hls.hlsLoading.value, false);
  assert.equal(hls.hlsPhase.value, 'canceled');
  resolveRequest({ ok: true, data: { sessionId: 'late-session', playlistUrl: '/late.m3u8', duration: 100 } });
  await pending;
  assert.equal(hls.hlsActive.value, false, '取消后的晚到响应不得激活流畅模式');
  assert.equal(hls.hlsSessionId.value, '');
  assert.deepEqual(stopped, ['late-session'], '晚到创建的会话必须被清理');
});

test('HLS-07: 切文件后旧请求晚到不得覆盖新文件，挂载失败恢复原画位置', async () => {
  const pending = [];
  const stopped = [];
  const client = await loadHlsClient(undefined, (_, options) => {
    if (options.method === 'DELETE') { stopped.push(options.params.session); return Promise.resolve({ ok: true }); }
    return new Promise((resolve) => pending.push({ filePath: options.params.path, resolve }));
  });
  const video = { canPlayType: () => 'probably', load() {}, play: () => Promise.resolve(), pause() {}, currentTime: 0, src: '' };
  const player = {
    videoRef: ref(video), progressElRef: ref(null), duration: ref(100), displayTime: ref(15), playing: ref(true),
    mediaFailed: ref(false), errorMessage: ref(''), unsupported: ref(false), forceAttempt: ref(false),
    resetPlaybackClock: () => {}, skipNextRestore: () => {},
  };
  const props = { filePath: '/old.mp4', mediaUrl: '/raw/old.mp4' };
  const hls = client.useVideoHls({ props, player });
  const oldRequest = hls.enterHlsMode(5);
  props.filePath = '/new.mp4';
  hls.exitHlsMode({ restoreOriginal: false });
  const newRequest = hls.enterHlsMode(0);
  assert.equal(pending.length, 2);
  pending[1].resolve({ ok: true, data: { sessionId: 'new-s', playlistUrl: '/new.m3u8', duration: 100 } });
  await newRequest;
  pending[0].resolve({ ok: true, data: { sessionId: 'old-s', playlistUrl: '/old.m3u8', duration: 100 } });
  await oldRequest;
  assert.equal(hls.hlsSessionId.value, 'new-s', '旧文件响应不得覆盖新会话');
  assert.deepEqual(stopped, ['old-s'], '旧文件晚到会话应被停止');
});

test('HLS-08: 挂载失败与自动播放被拦截不误报成功，失败后可恢复原画', async () => {
  let rejectPlay = false;
  const client = await loadHlsClient(undefined, async () => ({ ok: true, data: { sessionId: 's1', playlistUrl: '/p.m3u8', duration: 100 } }));
  const video = {
    canPlayType: () => 'probably', load() { this.loaded = true; }, pause() {},
    play: () => (rejectPlay ? Promise.reject(new Error('NotAllowedError')) : Promise.resolve()),
    currentTime: 0, src: '',
  };
  const player = {
    videoRef: ref(video), progressElRef: ref(null), duration: ref(100), displayTime: ref(20), playing: ref(true),
    mediaFailed: ref(false), errorMessage: ref(''), unsupported: ref(false), forceAttempt: ref(false),
    resetPlaybackClock: () => {}, skipNextRestore: () => {},
  };
  const hls = client.useVideoHls({ props: { filePath: '/a.mp4', mediaUrl: '/raw/a.mp4' }, player });
  rejectPlay = true;
  await hls.enterHlsMode(null);
  assert.equal(hls.hlsActive.value, true);
  assert.equal(hls.hlsPhase.value, 'waiting-user', '自动播放被拦截应等待用户播放而非冒充可播');
  rejectPlay = false;

  // 挂载阶段失败：使用不支持 MSE 的 Hls 构造路径，需回退原画与当时位置。
  const failing = await loadHlsClient({ Hls: class { static isSupported() { return false; } static Events = {} }, MediaSource: { isTypeSupported: () => false } }, async (_, options) => {
    if (options.method === 'DELETE') return { ok: true };
    return { ok: true, data: { sessionId: 'bad', playlistUrl: '/bad.m3u8', duration: 100 } };
  });
  video.src = ''; video.canPlayType = () => '';
  const hls2 = failing.useVideoHls({ props: { filePath: '/b.mp4', mediaUrl: '/raw/b.mp4' }, player });
  const before = Date.now();
  await hls2.enterHlsMode(33);
  assert.equal(hls2.hlsFailed.value, true);
  assert.equal(hls2.hlsPhase.value, 'failed');
  assert.equal(hls2.hlsActive.value, false);
  await nextTick();
  assert.equal(video.src, '/raw/b.mp4', '挂载失败应恢复原画直连');
  assert.ok(Date.now() - before < 2000, '失败恢复必须快速完成');
});
