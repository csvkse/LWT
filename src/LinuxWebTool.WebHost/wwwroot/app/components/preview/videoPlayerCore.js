// 视频播放器纯逻辑（零 Vue / 零 DOM 依赖，可被 node --test 直接覆盖）。

export const PLAYBACK_RATES = [0.5, 1, 1.25, 1.5, 2];

export const VIDEO_FORMATS = {
  mp4: {
    label: 'MP4',
    mimes: ['video/mp4; codecs="avc1.42E01E, mp4a.40.2"', 'video/mp4'],
  },
  m4v: { label: 'MP4 (M4V)', mimes: ['video/mp4; codecs="avc1.42E01E, mp4a.40.2"', 'video/mp4'] },
  webm: {
    label: 'WebM',
    mimes: ['video/webm; codecs="vp9, opus"', 'video/webm; codecs="vp8, vorbis"', 'video/webm'],
  },
  ogg: {
    label: 'Ogg',
    mimes: ['video/ogg; codecs="theora, vorbis"', 'video/ogg'],
  },
  ogv: { label: 'Ogg 视频', mimes: ['video/ogg; codecs="theora, vorbis"', 'video/ogg'] },
  mov: {
    label: 'MOV',
    mimes: ['video/quicktime', 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"'],
    unsupportedMessage: '当前浏览器不支持 MOV 原生播放，请下载原文件或转换为 MP4 后重试。',
  },
  mkv: {
    label: 'MKV',
    mimes: ['video/x-matroska'],
    unsupportedMessage: '当前浏览器不支持 MKV 原生播放，请下载原文件或转换为 MP4/WebM 后重试。',
  },
  avi: {
    label: 'AVI',
    mimes: ['video/x-msvideo'],
    unsupportedMessage: '当前浏览器不支持 AVI 原生播放，请下载原文件或转换为 MP4 后重试。',
  },
  m3u8: {
    label: 'HLS (m3u8)',
    mimes: ['application/vnd.apple.mpegurl', 'application/x-mpegURL'],
    unsupportedMessage: '当前浏览器不支持原生 HLS (m3u8) 播放，请下载原文件或使用支持 HLS 的浏览器/播放器。',
  },
  flv: {
    label: 'FLV',
    mimes: ['video/x-flv'],
    unsupportedMessage: '当前浏览器不支持原生 FLV 播放（需要 FLV 解码器），请下载原文件后使用本地播放器。',
  },
};

export function detectVideoExtension(fileName) {
  const base = String(fileName || '').split(/[?#]/)[0].split(/[\\/]/).pop() || '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

export function probeVideoSupport(fileName, canPlayType) {
  const ext = detectVideoExtension(fileName);
  const format = VIDEO_FORMATS[ext] || null;
  const label = format ? format.label : (ext ? ext.toUpperCase() : '未知格式');
  if (!format) {
    return {
      ext, label, known: false, probed: false, supported: true,
      mime: '', confidence: '', reason: 'unknown-format', message: '',
    };
  }
  if (typeof canPlayType !== 'function') {
    return {
      ext, label, known: true, probed: false, supported: true,
      mime: format.mimes[0], confidence: '', reason: 'probe-unavailable', message: '',
    };
  }
  let confidence = '';
  let matchedMime = '';
  for (const mime of format.mimes) {
    let result = '';
    try {
      result = String(canPlayType(mime) || '').trim().toLowerCase();
    } catch {
      result = '';
    }
    if (result === 'probably') {
      confidence = 'probably';
      matchedMime = mime;
      break;
    }
    if (result === 'maybe' && !confidence) {
      confidence = 'maybe';
      matchedMime = mime;
    }
  }
  const supported = Boolean(confidence);
  return {
    ext,
    label,
    known: true,
    probed: true,
    supported,
    mime: matchedMime || format.mimes[0],
    confidence,
    reason: supported ? 'native' : 'unsupported',
    message: supported
      ? ''
      : (format.unsupportedMessage || `当前浏览器不支持 ${label} 格式原生播放，请下载原文件或使用支持的浏览器。`),
  };
}

export function normalizePlaybackRate(value) {
  const rate = Number(value);
  return PLAYBACK_RATES.includes(rate) ? rate : 1;
}

export function formatPlaybackTime(value) {
  const total = Number(value);
  if (!Number.isFinite(total) || total <= 0) return '0:00';
  const seconds = Math.floor(total);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function videoProgressKey(target, filePath) {
  return `lwt.video.progress:${target || 'container'}:${filePath || ''}`;
}

export function parseStoredProgress(raw) {
  if (raw && typeof raw === 'object') {
    const time = Number(raw.time);
    return Number.isFinite(time) && time > 0 ? time : 0;
  }
  if (typeof raw === 'number' || typeof raw === 'string') {
    const time = Number(raw);
    return Number.isFinite(time) && time > 0 ? time : 0;
  }
  return 0;
}

export function clampResumeTime(saved, duration) {
  const time = Number(saved);
  if (!Number.isFinite(time) || time < 3) return 0;
  const total = Number(duration);
  if (Number.isFinite(total) && total > 0) {
    if (time >= total - 3 || time / total >= 0.95) return 0;
    return Math.min(time, Math.max(0, total - 0.5));
  }
  return time;
}

export function clampSeekTime(value, duration) {
  const time = Number(value);
  if (!Number.isFinite(time) || time <= 0) return 0;
  const total = Number(duration);
  if (Number.isFinite(total) && total > 0) return Math.min(time, total);
  return time;
}

export function resolveGesture(options = {}) {
  const dx = Number(options.dx) || 0;
  const dy = Number(options.dy) || 0;
  const width = Math.max(1, Number(options.width) || 1);
  const height = Math.max(1, Number(options.height) || 1);
  const threshold = Math.max(0, Number(options.threshold) || 12);
  const maxSeekSeconds = Math.max(1, Number(options.maxSeekSeconds) || 90);
  const startTime = Math.max(0, Number(options.startTime) || 0);
  const rawVolume = options.startVolume === undefined ? 1 : Number(options.startVolume);
  const startVolume = Math.min(1, Math.max(0, Number.isFinite(rawVolume) ? rawVolume : 1));
  const rawBrightness = options.startBrightness === undefined ? 1 : Number(options.startBrightness);
  const startBrightness = Math.min(1.5, Math.max(0.25, Number.isFinite(rawBrightness) ? rawBrightness : 1));
  const startXRatio = options.startXRatio === undefined ? 1 : Number(options.startXRatio);
  if (Math.max(Math.abs(dx), Math.abs(dy)) < threshold) {
    return { axis: null, deltaSeconds: 0, targetTime: startTime, targetVolume: startVolume, targetBrightness: startBrightness, label: '', percent: 0, disabled: false };
  }
  const axis = Math.abs(dx) >= Math.abs(dy) ? 'seek' : (startXRatio < 0.5 ? 'brightness' : 'volume');
  if (axis === 'seek') {
    const duration = Number(options.duration);
    if (!Number.isFinite(duration) || duration <= 0) {
      return { axis: 'seek', deltaSeconds: 0, targetTime: startTime, targetVolume: startVolume, targetBrightness: startBrightness, label: '当前视频不可快进/快退', percent: 0, disabled: true };
    }
    const effMax = options.maxSeekSeconds ? maxSeekSeconds : Math.min(180, Math.max(30, duration * 0.35));
    const rawDelta = (dx / width) * effMax;
    const targetTime = Math.min(duration, Math.max(0, startTime + rawDelta));
    const deltaSeconds = Math.round(targetTime - startTime);
    const sign = deltaSeconds >= 0 ? '+' : '-';
    return { axis: 'seek', deltaSeconds, targetTime, targetVolume: startVolume, targetBrightness: startBrightness, label: `${formatPlaybackTime(targetTime)} / ${formatPlaybackTime(duration)}`, subLabel: `${sign}${Math.abs(deltaSeconds)}s`, percent: duration > 0 ? Math.round((targetTime / duration) * 100) : 0, disabled: false };
  }
  if (axis === 'brightness') {
    const rounded = Math.round(Math.min(1.5, Math.max(0.25, startBrightness - (dy / height) * 1.25)) * 100) / 100;
    return { axis: 'brightness', deltaSeconds: 0, targetTime: startTime, targetVolume: startVolume, targetBrightness: rounded, label: `亮度 ${Math.round(rounded * 100)}%`, percent: Math.round(((rounded - 0.25) / 1.25) * 100), disabled: false };
  }
  const rounded = Math.round(Math.min(1, Math.max(0, startVolume - dy / height)) * 100) / 100;
  return { axis: 'volume', deltaSeconds: 0, targetTime: startTime, targetVolume: rounded, targetBrightness: startBrightness, label: `音量 ${Math.round(rounded * 100)}%`, percent: Math.round(rounded * 100), disabled: false };
}

export async function applyOrientation(screenObj, target) {
  const normalized = target === 'landscape' ? 'landscape' : 'portrait';
  const orientation = screenObj && screenObj.orientation;
  if (orientation && typeof orientation.lock === 'function') {
    try {
      const result = orientation.lock(normalized);
      if (result && typeof result.then === 'function') await result;
      return { mode: 'native', target: normalized, cssRotation: 0 };
    } catch {
      // 锁定被拒绝或无权限（如非全屏），降级为 CSS 旋转。
    }
  }
  return { mode: 'css', target: normalized, cssRotation: normalized === 'landscape' ? 90 : 0 };
}

export function releaseOrientation(screenObj) {
  try {
    const orientation = screenObj && screenObj.orientation;
    if (orientation && typeof orientation.unlock === 'function') orientation.unlock();
  } catch {
    // 忽略解锁失败。
  }
}

export function createSeekScheduler({ delayMs = 150, onCommit } = {}) {
  const wait = Number.isFinite(Number(delayMs)) ? Math.max(0, Number(delayMs)) : 150;
  let timer = 0;
  let pending = null;
  const clear = () => {
    if (timer) { clearTimeout(timer); timer = 0; }
  };
  return {
    schedule(time) {
      pending = Number(time);
      clear();
      timer = setTimeout(() => {
        timer = 0;
        const value = pending;
        pending = null;
        if (typeof onCommit === 'function' && Number.isFinite(value)) onCommit(value);
      }, wait);
    },
    commitNow(time) {
      clear();
      pending = null;
      const value = Number(time);
      if (typeof onCommit === 'function' && Number.isFinite(value)) onCommit(value);
    },
    cancel() {
      clear();
      pending = null;
    },
  };
}

export function collectBufferedSegments(video) {
  const raw = [];
  const buffered = video && video.buffered;
  const length = buffered ? Number(buffered.length) || 0 : 0;
  for (let i = 0; i < length; i += 1) {
    try {
      const start = Number(buffered.start(i));
      const end = Number(buffered.end(i));
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) raw.push({ start, end });
    } catch {
      // 跳过不可读缓冲段。
    }
  }
  return raw;
}

export function collectBufferedRanges(video, options = null) {
  const raw = collectBufferedSegments(video);
  if (!raw.length) return [];
  const offset = Math.max(0, Number(options && options.offsetSec) || 0);
  const overrideDuration = Number(options && options.totalDurationSec);
  const duration = Number(video && video.duration);
  const total = Number.isFinite(overrideDuration) && overrideDuration > 0
    ? overrideDuration
    : (Number.isFinite(duration) && duration > 0 ? duration : Math.max(...raw.map((item) => item.end + offset)));
  if (!Number.isFinite(total) || total <= 0) return [];
  const round = (value) => Math.round(Math.max(0, Math.min(100, value)) * 100) / 100;
  return raw.map(({ start, end }) => ({
    startPct: round(((start + offset) / total) * 100),
    endPct: round(((end + offset) / total) * 100),
  })).filter((item) => item.endPct > item.startPct);
}

export function computeBufferAhead(video, currentTime) {
  const time = currentTime === undefined || currentTime === null
    ? Number(video && video.currentTime)
    : Number(currentTime);
  if (!Number.isFinite(time)) return 0;
  const buffered = video && video.buffered;
  const length = buffered ? Number(buffered.length) || 0 : 0;
  for (let i = 0; i < length; i += 1) {
    try {
      const start = Number(buffered.start(i));
      const end = Number(buffered.end(i));
      if (Number.isFinite(start) && Number.isFinite(end) && time >= start - 0.05 && time <= end + 0.05) {
        return Math.max(0, end - time);
      }
    } catch {
      // 跳过不可读缓冲段。
    }
  }
  return 0;
}

const fpsSamples = typeof WeakMap === 'function' ? new WeakMap() : null;
function estimateFrameRate(video, totalFrames) {
  if (!fpsSamples || !video || typeof video !== 'object') return 0;
  const now = Date.now();
  const prev = fpsSamples.get(video);
  fpsSamples.set(video, { t: now, frames: totalFrames });
  if (!prev || now <= prev.t || totalFrames <= prev.frames) return 0;
  return (totalFrames - prev.frames) / ((now - prev.t) / 1000);
}

export function collectPlaybackDiagnostics(video, extra = {}) {
  const safeNumber = (value, fallback = 0) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
  let quality = null;
  if (video && typeof video.getVideoPlaybackQuality === 'function') {
    try { quality = video.getVideoPlaybackQuality(); } catch { quality = null; }
  }
  const dropped = safeNumber(quality && quality.droppedVideoFrames);
  const totalFrames = safeNumber(quality && quality.totalVideoFrames);
  const diagnostics = {
    videoWidth: safeNumber(video && video.videoWidth),
    videoHeight: safeNumber(video && video.videoHeight),
    renderWidth: safeNumber(video && video.clientWidth),
    renderHeight: safeNumber(video && video.clientHeight),
    readyState: safeNumber(video && video.readyState),
    networkState: safeNumber(video && video.networkState),
    bufferAhead: computeBufferAhead(video, Number(video && video.currentTime)),
    bufferedRanges: collectBufferedRanges(video),
    bufferedSegments: collectBufferedSegments(video),
    playbackRate: safeNumber(video && video.playbackRate, 1),
    droppedVideoFrames: dropped,
    totalVideoFrames: totalFrames,
    corruptedVideoFrames: safeNumber(quality && quality.corruptedVideoFrames),
    droppedRatePct: totalFrames > 0 ? Math.round((dropped / totalFrames) * 10000) / 100 : 0,
    estimatedFps: estimateFrameRate(video, totalFrames),
  };
  return extra && typeof extra === 'object' ? { ...diagnostics, ...extra } : diagnostics;
}

const READY_LABELS = ['无数据', '元数据', '当前数据', '未来数据', '可播'];
const NETWORK_LABELS = ['空', '空闲', '加载中', '无源'];
function formatSegments(list) {
  const segments = Array.isArray(list) ? list : [];
  if (!segments.length) return '无';
  return segments.map((item) => `${(Number(item.start) || 0).toFixed(1)}-${(Number(item.end) || 0).toFixed(1)}s`).join(', ');
}

export function formatPlaybackDiagnostics(d = {}) {
  const num = (value, fallback = 0) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
  const ready = num(d.readyState);
  const net = num(d.networkState);
  const fps = num(d.estimatedFps);
  const lines = [
    `分辨率 ${num(d.videoWidth)}x${num(d.videoHeight)} → 渲染 ${num(d.renderWidth)}x${num(d.renderHeight)}`,
    `帧率 ${fps > 0 ? `${fps.toFixed(1)} fps` : '采样中…'}`,
    `丢帧 ${num(d.droppedVideoFrames)}/${num(d.totalVideoFrames)} (${num(d.droppedRatePct).toFixed(2)}%) 损坏 ${num(d.corruptedVideoFrames)}`,
    `缓冲 ${num(d.bufferAhead).toFixed(1)}s [${formatSegments(d.bufferedSegments)}]`,
    `就绪 ready ${ready}(${READY_LABELS[ready] || '未知'}) / net ${net}(${NETWORK_LABELS[net] || '未知'})`,
    `卡顿 waiting ${num(d.waitingCount)} / stalled ${num(d.stalledCount)}`,
    `播放 ${num(d.playbackRate, 1)}x · 旋转 ${num(d.rotationDeg)}° · 填充 ${d.videoFitLabel || '适应'} · 模式 ${d.playModeLabel || '看完暂停'} · 音量 ${num(d.volumePercent)}%`,
    `格式 ${d.formatLabel || '未知'} · 扩展 ${d.ext || '未知'} · preload ${d.preload || 'metadata'}`,
  ];
  return lines.join('\n');
}

export function buildStableMediaKey(filePath) {
  const normalized = String(filePath === undefined || filePath === null ? '' : filePath)
    .replace(/\\/g, '/')
    .trim();
  return `lwt.video.media:${normalized}`;
}
