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
  const context = vm.createContext({ console, URL, document: undefined, window, location: undefined });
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
