// 视频播放器音量控制与 iOS/WebKit 硬件音量锁能力探测（零 Vue 依赖，可被 node --test 直接覆盖）。

export const VIDEO_VOLUME_KEY = 'lwt.video.volume';
export const VIDEO_MUTED_KEY = 'lwt.video.muted';

export function normalizeVolume(value, fallback = 1) {
  const num = Number(value);
  if (!Number.isFinite(num)) return Math.min(1, Math.max(0, Number(fallback) || 0));
  return Math.round(Math.min(1, Math.max(0, num)) * 100) / 100;
}

export function isLikelyHardwareVolumeLocked(nav = typeof navigator !== 'undefined' ? navigator : null) {
  if (!nav) return false;
  const ua = String(nav.userAgent || '');
  // iPhone / iPad / iPod 上所有浏览器均基于 WebKit，Apple 强制锁定 HTMLMediaElement.volume 为只读 1.0。
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  // iPadOS 13+ 默认伪装为 Macintosh，需结合多点触控点数识别。
  const platform = String(nav.platform || '');
  const maxTouch = Number(nav.maxTouchPoints) || 0;
  return (/Macintosh/i.test(ua) || /MacIntel/i.test(platform)) && maxTouch > 1;
}

export function probeVolumeWritable(video, nav = typeof navigator !== 'undefined' ? navigator : null) {
  if (isLikelyHardwareVolumeLocked(nav)) return false;
  if (!video || typeof video !== 'object') return true;
  const prev = Number(video.volume);
  if (!Number.isFinite(prev)) return true;
  const probeTarget = prev > 0.5 ? Math.round((prev - 0.1) * 100) / 100 : Math.round((prev + 0.1) * 100) / 100;
  try {
    video.volume = probeTarget;
    const after = Number(video.volume);
    video.volume = prev;
    if (!Number.isFinite(after)) return true;
    return Math.abs(after - probeTarget) < 0.05;
  } catch {
    return false;
  }
}

export function buildVolumeLockedHud() {
  return {
    type: 'volume',
    text: '请用实体音量键调节',
    subText: 'iOS 仅支持硬件调音或静音',
    percent: null,
  };
}
