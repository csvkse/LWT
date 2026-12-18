// 视频播放器播放控制纯逻辑（零 Vue 依赖，DOM 仅 capture/step 内部按需访问，可被 node --test 直接覆盖）。

export const PLAY_MODES = ['pause', 'loop-one', 'sequence', 'loop-all', 'shuffle'];

export const PLAY_MODE_META = {
  pause: { label: '看完暂停', icon: 'pause' },
  'loop-one': { label: '单个循环', icon: 'repeatOne' },
  sequence: { label: '顺序播放', icon: 'listOrdered' },
  'loop-all': { label: '全部循环', icon: 'repeat' },
  shuffle: { label: '随机播放', icon: 'shuffle' },
};

export function normalizePlayMode(mode) {
  return PLAY_MODES.includes(mode) ? mode : 'pause';
}

export function cyclePlayMode(current) {
  const index = PLAY_MODES.indexOf(normalizePlayMode(current));
  return PLAY_MODES[(index + 1) % PLAY_MODES.length];
}

export function resolveNextIndexOnEnded(mode, currentIndex, total, randomFn = Math.random) {
  const safeTotal = Number.isFinite(total) ? Math.floor(total) : 0;
  const safeIndex = Number.isFinite(currentIndex) ? Math.floor(currentIndex) : 0;
  if (safeTotal <= 1) {
    return normalizePlayMode(mode) === 'pause' ? { action: 'pause' } : { action: 'replay' };
  }
  const normalized = normalizePlayMode(mode);
  if (normalized === 'pause') return { action: 'pause' };
  if (normalized === 'loop-one') return { action: 'replay' };
  if (normalized === 'sequence') {
    return safeIndex + 1 < safeTotal ? { action: 'select', index: safeIndex + 1 } : { action: 'pause' };
  }
  if (normalized === 'loop-all') return { action: 'select', index: (safeIndex + 1) % safeTotal };
  // shuffle：随机选取不等于当前索引的一集
  const raw = Math.floor((Number(randomFn()) || 0) * (safeTotal - 1));
  const bounded = Math.min(Math.max(raw, 0), safeTotal - 2);
  return { action: 'select', index: bounded >= safeIndex ? bounded + 1 : bounded };
}

export const ROTATION_ANGLES = [0, 90, 180, 270];

export function normalizeRotation(deg) {
  const num = Number(deg);
  if (!Number.isFinite(num)) return 0;
  const normalized = ((Math.round(num / 90) * 90) % 360 + 360) % 360;
  return ROTATION_ANGLES.includes(normalized) ? normalized : 0;
}

export function cycleRotation(deg) {
  const index = ROTATION_ANGLES.indexOf(normalizeRotation(deg));
  return ROTATION_ANGLES[(index + 1) % ROTATION_ANGLES.length];
}

export function computeRotatedVideoStyle(deg, stageBox) {
  const angle = normalizeRotation(deg);
  if (angle === 0) return null;
  if (angle === 180) return { transform: 'rotate(180deg)' };
  const width = Number(stageBox && stageBox.width);
  const height = Number(stageBox && stageBox.height);
  if (width > 0 && height > 0) {
    return {
      position: 'absolute',
      left: '50%',
      top: '50%',
      width: `${height}px`,
      height: `${width}px`,
      maxWidth: 'none',
      maxHeight: 'none',
      transform: `translate(-50%, -50%) rotate(${angle}deg)`,
    };
  }
  return { transform: `rotate(${angle}deg)` };
}

export const VIDEO_FIT_MODES = ['contain', 'cover', 'fill'];

export const VIDEO_FIT_META = {
  contain: { label: '适应' },
  cover: { label: '铺满' },
  fill: { label: '拉伸' },
};

export function normalizeVideoFit(fit) {
  return VIDEO_FIT_MODES.includes(fit) ? fit : 'contain';
}

export function cycleVideoFit(fit) {
  const index = VIDEO_FIT_MODES.indexOf(normalizeVideoFit(fit));
  return VIDEO_FIT_MODES[(index + 1) % VIDEO_FIT_MODES.length];
}

function formatMmss(seconds) {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const mm = String(Math.floor(safe / 60)).padStart(2, '0');
  const ss = String(safe % 60).padStart(2, '0');
  return `${mm}${ss}`;
}

function buildScreenshotName(fileName, seconds) {
  const raw = String(fileName || 'video').trim() || 'video';
  const base = raw.replace(/\.[^./\\]+$/, '') || 'video';
  return `${base}-${formatMmss(seconds)}.png`;
}

export async function captureVideoScreenshot(video, fileName) {
  if (!video || !(video.videoWidth > 0) || !(video.videoHeight > 0)) {
    return { ok: false, error: '视频帧尚未就绪' };
  }
  if (typeof document === 'undefined') {
    return { ok: false, error: '截图环境不可用' };
  }
  try {
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return { ok: false, error: '画布初始化失败' };
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const filename = buildScreenshotName(fileName || video.dataset?.fileName || '', video.currentTime);
    const { downloadBlob } = await import('../../api/client.js');
    let blob = null;
    if (typeof canvas.toBlob === 'function') {
      blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    }
    if (!blob) {
      const [head, body] = String(canvas.toDataURL('image/png')).split(',');
      const binary = atob(body || '');
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      blob = new Blob([bytes], { type: head.slice(5).split(';')[0] || 'image/png' });
    }
    const result = downloadBlob(blob, filename);
    return result && result.ok ? { ok: true, filename } : { ok: false, error: '下载触发失败' };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : '截图失败' };
  }
}

export function stepVideoFrame(video, deltaFrames, fps = 30) {
  if (!video) return false;
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  const delta = Number.isFinite(deltaFrames) ? deltaFrames : 0;
  if (!delta) return false;
  const duration = Number.isFinite(video.duration) ? video.duration : 0;
  const next = Math.max(0, Math.min(duration > 0 ? duration : Infinity, (video.currentTime || 0) + delta / safeFps));
  try {
    video.currentTime = next;
    return true;
  } catch {
    return false;
  }
}
