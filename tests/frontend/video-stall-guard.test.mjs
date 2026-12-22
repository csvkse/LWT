import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  analyzeVideoStall,
  createStallWatchdog,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoPlayerStallGuard.js';

const PANE_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/VideoPlayerPane.js', import.meta.url);
const CONTROLLER_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoPlayerController.js', import.meta.url);
const CSS_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/design-system/video-player.css', import.meta.url);

test('STALL-01: 高分辨率 WebM 已缓冲但冻帧识别为 decode-stall 并推荐外部播放器', () => {
  const res = analyzeVideoStall({
    paused: false, ended: false, seeking: false, failed: false, unsupported: false,
    readyState: 4, bufferAhead: 45, buffering: false, stalledForMs: 4500,
    videoWidth: 3840, videoHeight: 2160, ext: 'webm',
  });
  assert.equal(res.status, 'decode-stall');
  assert.equal(res.isHighResWebm, true);
  assert.equal(res.recommendExternal, true);
  assert.match(res.message, /WebM|解码/);
  assert.match(res.hint, /Infuse|VLC/);
});

test('STALL-02: 低缓冲停滞识别为 network-stall，短暂缓冲识别为 buffering，暂停/seek 为 ok', () => {
  const net = analyzeVideoStall({
    paused: false, readyState: 2, bufferAhead: 0.4, buffering: true, stalledForMs: 6000,
    videoWidth: 1920, videoHeight: 1080, ext: 'mp4',
  });
  assert.equal(net.status, 'network-stall');
  assert.equal(net.stalledSeconds, 6);
  assert.match(net.message, /6s/);

  const buf = analyzeVideoStall({
    paused: false, readyState: 2, bufferAhead: 0.2, buffering: true, stalledForMs: 1200,
    videoWidth: 1920, videoHeight: 1080, ext: 'mp4',
  });
  assert.equal(buf.status, 'buffering');

  assert.equal(analyzeVideoStall({ paused: true, stalledForMs: 9000 }).status, 'ok');
  assert.equal(analyzeVideoStall({ ended: true, stalledForMs: 9000 }).status, 'ok');
  assert.equal(analyzeVideoStall({ seeking: true, stalledForMs: 2000 }).status, 'ok');
  const seekStall = analyzeVideoStall({ seeking: true, stalledForMs: 5000, videoWidth: 3840, videoHeight: 2160, ext: 'webm' });
  assert.equal(seekStall.status, 'decode-stall');
  assert.match(seekStall.hint, /切换流畅模式/);
  const mp4SeekStall = analyzeVideoStall({ seeking: true, stalledForMs: 5000, videoWidth: 1920, videoHeight: 1080, ext: 'mp4' });
  assert.equal(mp4SeekStall.status, 'network-stall');
});

test('STALL-03: 看门狗检测停滞、dismiss 抑制、进度恢复自动清除与 cleanup', () => {
  let now = 1000;
  let snap = {
    currentTime: 21, paused: false, ended: false, seeking: false, failed: false, unsupported: false,
    readyState: 4, bufferAhead: 40, buffering: false, videoWidth: 3840, videoHeight: 2160, ext: 'webm',
  };
  const seen = [];
  const wd = createStallWatchdog({
    getSnapshot: () => snap,
    onChange: (s) => seen.push(s),
    nowFn: () => now,
  });

  wd.tick();
  assert.equal(seen[seen.length - 1].status, 'ok');
  now = 5500;
  wd.tick();
  assert.equal(seen[seen.length - 1].status, 'decode-stall');
  assert.equal(seen[seen.length - 1].dismissed, false);

  wd.dismiss();
  assert.equal(seen[seen.length - 1].dismissed, true);

  // 播放时间推进后应清除停滞并解除 dismiss
  snap = { ...snap, currentTime: 21.5 };
  now = 6500;
  wd.tick();
  assert.equal(seen[seen.length - 1].status, 'ok');
  assert.equal(seen[seen.length - 1].dismissed, false);

  wd.cleanup();
});

test('STALL-04: 移动端音量/时间戳防重叠契约、playInFlight 超时解锁与重载续播接入', async () => {
  const paneSource = await readFile(PANE_URL, 'utf8');
  const controllerSource = await readFile(CONTROLLER_URL, 'utf8');
  const cssSource = await readFile(CSS_URL, 'utf8');

  assert.match(controllerSource, /function clearPlayLock/);
  assert.match(controllerSource, /3500/);
  assert.match(controllerSource, /function reloadAtCurrentTime/);
  assert.ok(controllerSource.split('\n').length <= 400, 'videoPlayerController.js 不得超过 400 行门禁');

  assert.match(paneSource, /data-testid="video-stall-banner"/);
  assert.match(paneSource, /data-testid="video-stall-reload"/);
  assert.match(paneSource, /data-testid="video-stall-external"/);
  assert.match(paneSource, /data-testid="video-stall-transcode"/);
  assert.doesNotMatch(paneSource, /autoHlsTried/, '看门狗/播放器不得自动触发 HLS 切换');
  assert.doesNotMatch(paneSource, /autoFallbackOnStall/, '不再存在自动卡顿切换流畅流路径');
  assert.match(paneSource, /class="lwt-vp-time shrink-0 tabular-nums whitespace-nowrap"/);
  const mobileMuteMatches = paneSource.match(/lwt-vp-more-item sm:hidden[\s\S]*?toggleMute\(\)/g) || [];
  assert.equal(mobileMuteMatches.length, 1, '移动端更多菜单内仅允许保留一个静音项');

  assert.match(cssSource, /\.lwt-vp-volume-wrap\s*\{[\s\S]*?flex:\s*none;/, '桌面音量容器禁止被 flex 压缩导致覆盖时间戳');
  assert.match(cssSource, /@media \(max-width: 639px\)\s*\{[\s\S]*?\.lwt-vp-volume-wrap[\s\S]*?display:\s*none;/, '窄屏隐藏内联音量避免与时间戳重叠');
  assert.match(cssSource, /@media \(max-width: 639px\)\s*\{[\s\S]*?\.lwt-vp-quality-btn[\s\S]*?display:\s*none;/, '窄屏隐藏内联画质切换避免 320px 溢出');
  assert.match(cssSource, /\.lwt-vp-time\s*\{[\s\S]*?white-space:\s*nowrap;/);
  assert.match(paneSource, /:style="effectiveProgressVars"/, '进度条必须绑定 effectiveProgressVars 避免时间与进度条脱节');
  assert.match(controllerSource, /function skipNextRestore/, '切入 HLS 时必须跳过 restoreProgress 防止双重偏移');
  assert.match(controllerSource, /function onDurationChange[\s\S]*?syncProgressEl/, 'duration 就绪后必须立即同步进度条');
  assert.doesNotMatch(cssSource, /backdrop-blur|backdrop-filter/, '禁止模糊滤镜（VIDEO-02）');
});
