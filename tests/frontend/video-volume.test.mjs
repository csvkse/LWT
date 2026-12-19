import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isLikelyHardwareVolumeLocked,
  probeVolumeWritable,
  normalizeVolume,
  buildVolumeLockedHud,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoPlayerVolume.js';
import { readFile } from 'node:fs/promises';
import { createVideoGestures, bindDoubleTapZoomGuard } from '../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoPlayerGestures.js';

test('VOL-01: 识别 iPhone SE 3 / iOS Edge / iPadOS 桌面模式为硬件音量锁设备，桌面与 Android 保持可调', () => {
  // iPhone SE 3 (iOS Edge / Safari)
  assert.equal(isLikelyHardwareVolumeLocked({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 EdgiOS/133.0 Safari/604.1', platform: 'iPhone', maxTouchPoints: 5 }), true);
  // iPadOS desktop UA
  assert.equal(isLikelyHardwareVolumeLocked({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15', platform: 'MacIntel', maxTouchPoints: 5 }), true);
  // Desktop & Android
  assert.equal(isLikelyHardwareVolumeLocked({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/134.0', platform: 'Win32', maxTouchPoints: 0 }), false);
  assert.equal(isLikelyHardwareVolumeLocked({ userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/134.0', platform: 'Linux armv8l', maxTouchPoints: 5 }), false);
});

test('VOL-02: probeVolumeWritable 运行时回读识别只读 volume 并原样恢复', () => {
  // 模拟 iOS WebKit：赋值被静默忽略，始终读回 1.0
  const iosVideo = {
    get volume() { return 1; },
    set volume(_v) { /* ignored by WebKit */ },
  };
  assert.equal(probeVolumeWritable(iosVideo, { userAgent: 'Mozilla/5.0 (Linux; Android 14)', platform: 'Linux', maxTouchPoints: 5 }), false);

  // 正常桌面浏览器：回读匹配并恢复原值
  let v = 0.7;
  const desktopVideo = {
    get volume() { return v; },
    set volume(next) { v = next; },
  };
  assert.equal(probeVolumeWritable(desktopVideo, { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', platform: 'Linux', maxTouchPoints: 0 }), true);
  assert.equal(v, 0.7);
});

test('VOL-03: 音量手势以 state volume.value 为起点，避免回跳 100% 且通过 onVolumeCommit 持久化', () => {
  const volume = { value: 0.45 };
  const muted = { value: false };
  const committed = [];
  const huds = [];
  // 即使 video.volume 仍读回 1.0，手势起点仍取 state volume.value = 0.45
  const video = { volume: 1, muted: false, duration: 120 };
  const g = createVideoGestures({
    stageRef: { value: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 300, height: 200, bottom: 200 }) } },
    videoRef: { value: video },
    locked: { value: false },
    unsupported: { value: false },
    mediaFailed: { value: false },
    currentTime: { value: 0 },
    brightness: { value: 1 },
    volume,
    muted,
    volumeWritable: { value: true },
    onVolumeCommit: (next) => { committed.push(next); volume.value = next; },
    setBrightness: () => {},
    seekTo: () => {},
    togglePlay: () => {},
    setHud: (h) => huds.push(h),
  });

  g.onStagePointerDown({ pointerId: 1, clientX: 240, clientY: 100, isPrimary: true, target: {} });
  g.onStagePointerMove({ pointerId: 1, clientX: 240, clientY: 60, cancelable: true, preventDefault() {} });
  assert.ok(committed.length > 0);
  // 从 0.45 上滑 40/200 = +0.20 => 0.65（而不是从 1.00 开始！）
  assert.equal(committed[committed.length - 1], 0.65);
  assert.equal(huds[huds.length - 1].percent, 65);
  assert.equal(normalizeVolume(1.5), 1);
  assert.equal(normalizeVolume(-0.2), 0);
});

test('VOL-04: iOS 硬件音量锁下右半侧竖滑提示实体音量键，不伪造百分比也不误静音', () => {
  const volume = { value: 1 };
  const muted = { value: false };
  let writes = 0;
  const huds = [];
  const video = {
    get volume() { return 1; },
    set volume(_v) { writes += 1; },
    get muted() { return false; },
    set muted(_m) { writes += 1; },
    duration: 120,
  };
  const g = createVideoGestures({
    stageRef: { value: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 300, height: 200, bottom: 200 }) } },
    videoRef: { value: video },
    locked: { value: false },
    unsupported: { value: false },
    mediaFailed: { value: false },
    currentTime: { value: 0 },
    brightness: { value: 1 },
    volume,
    muted,
    volumeWritable: { value: false },
    setBrightness: () => {},
    seekTo: () => {},
    togglePlay: () => {},
    setHud: (h) => huds.push(h),
  });

  g.onStagePointerDown({ pointerId: 2, clientX: 240, clientY: 20, isPrimary: true, target: {} });
  g.onStagePointerMove({ pointerId: 2, clientX: 240, clientY: 190, cancelable: true, preventDefault() {} });
  g.onStagePointerUp({ pointerId: 2, clientX: 240, clientY: 190, type: 'pointerup', target: {} });
  assert.equal(writes, 0, '硬件锁设备上不得写入 video.volume 或误触发 muted');
  assert.equal(muted.value, false);
  const lastHud = huds[huds.length - 1];
  assert.deepEqual(lastHud, buildVolumeLockedHud());
  assert.equal(lastHud.percent, null);
});

test('TOUCH-01: bindDoubleTapZoomGuard 阻断视频舞台双击放大，忽略按钮/输入框/多点触控与慢点击', async () => {
  let handler = null;
  let removed = false;
  const stage = {
    addEventListener: (type, fn, opts) => { assert.equal(type, 'touchend'); assert.equal(opts.passive, false); handler = fn; },
    removeEventListener: (type, fn) => { if (type === 'touchend' && fn === handler) removed = true; },
  };
  let now = 1000;
  const unbind = bindDoubleTapZoomGuard(stage, { nowFn: () => now });
  const makeEvt = (x, y, overrides = {}) => ({
    cancelable: true,
    prevented: false,
    touches: [],
    changedTouches: [{ clientX: x, clientY: y }],
    target: { closest: () => null },
    preventDefault() { this.prevented = true; },
    ...overrides,
  });

  // 快速双击 -> 第二次 preventDefault
  const t1 = makeEvt(120, 120); handler(t1); assert.equal(t1.prevented, false);
  now += 180;
  const t2 = makeEvt(125, 122); handler(t2); assert.equal(t2.prevented, true);

  // 慢点击 (>320ms) -> 不拦截
  now += 500;
  const t3 = makeEvt(120, 120); handler(t3); assert.equal(t3.prevented, false);

  // 按钮点击 -> 不拦截（交由 touch-action: manipulation）
  now += 100;
  const t4 = makeEvt(120, 120, { target: { closest: (sel) => (sel.includes('button') ? {} : null) } });
  handler(t4); assert.equal(t4.prevented, false);

  // 多点触控 -> 不拦截
  now += 100;
  const t5 = makeEvt(120, 120, { touches: [{}] });
  handler(t5); assert.equal(t5.prevented, false);

  unbind();
  assert.equal(removed, true);

  const css = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/design-system/video-player.css', import.meta.url), 'utf8');
  const html = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/index.html', import.meta.url), 'utf8');
  assert.match(css, /touch-action:\s*manipulation;/);
  assert.doesNotMatch(html, /user-scalable=no|maximum-scale=1/, '不得全局禁用 WCAG 无障碍缩放');
});
