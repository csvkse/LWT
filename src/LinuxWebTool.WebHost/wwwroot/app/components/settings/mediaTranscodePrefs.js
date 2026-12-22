// 媒体播放：HLS 切片（Remux）与实时转码（Transcode）独立偏好及硬件推荐纯逻辑。
import { readUiStorage, writeUiStorage } from '../../api/client.js';

export const MEDIA_TRANSCODE_PREFS_KEY = 'lwt.video.transcodePrefs';

export const DEFAULT_MEDIA_TRANSCODE_PREFS = Object.freeze({
  allowRemux: true,
  allowTranscode: true,
  profile: 'smooth',
  autoFallbackOnStall: true,
});

const VIRTUAL_GPU_RE = /\b(qxl|vmware|virtualbox|bochs|cirrus|virtio|llvmpipe|hyper-v|microsoft basic)\b/i;

export function normalizeMediaTranscodePrefs(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const hasLegacyEnabled = typeof src.enabled === 'boolean';
  const allowRemux = typeof src.allowRemux === 'boolean'
    ? src.allowRemux
    : (hasLegacyEnabled ? src.enabled : DEFAULT_MEDIA_TRANSCODE_PREFS.allowRemux);
  const allowTranscode = typeof src.allowTranscode === 'boolean'
    ? src.allowTranscode
    : (hasLegacyEnabled ? src.enabled : DEFAULT_MEDIA_TRANSCODE_PREFS.allowTranscode);
  const profile = src.profile === 'hd' ? 'hd' : 'smooth';
  const autoFallbackOnStall = typeof src.autoFallbackOnStall === 'boolean'
    ? src.autoFallbackOnStall
    : DEFAULT_MEDIA_TRANSCODE_PREFS.autoFallbackOnStall;
  return { allowRemux, allowTranscode, enabled: Boolean(allowRemux || allowTranscode), profile, autoFallbackOnStall };
}

export function readMediaTranscodePrefs() {
  return normalizeMediaTranscodePrefs(readUiStorage(MEDIA_TRANSCODE_PREFS_KEY, DEFAULT_MEDIA_TRANSCODE_PREFS));
}

export function writeMediaTranscodePrefs(next) {
  const normalized = normalizeMediaTranscodePrefs(next);
  writeUiStorage(MEDIA_TRANSCODE_PREFS_KEY, normalized);
  return normalized;
}

export function extractGpuDevices(hardware) {
  const list = Array.isArray(hardware) ? hardware : [];
  return list
    .filter((item) => item && (item.isGpu === true || /\b(vga|display|3d controller|gpu|graphic card|graphics)\b/i.test(String(item.description || ''))))
    .map((item) => {
      const desc = String(item.description || item.name || '').trim();
      return {
        name: String(item.name || '').trim(),
        description: desc,
        isVirtual: VIRTUAL_GPU_RE.test(desc),
      };
    });
}

export function evaluateTranscodeRecommendation({ detection = null, systemStatus = null, loading = false, error = '', remoteConfig = null, remoteTest = null } = {}) {
  const gpus = extractGpuDevices(systemStatus?.hardware);
  if (!detection && loading) {
    return {
      level: 'pending',
      badge: '探测中',
      headline: '正在检测硬件与 ffmpeg…',
      suggestedAllowRemux: DEFAULT_MEDIA_TRANSCODE_PREFS.allowRemux,
      suggestedAllowTranscode: DEFAULT_MEDIA_TRANSCODE_PREFS.allowTranscode,
      suggestedEnabled: true,
      suggestedProfile: DEFAULT_MEDIA_TRANSCODE_PREFS.profile,
      gpus,
      onlyVirtualGpu: false,
      hasHighCpuLoad: false,
      reasons: [],
    };
  }
  if (!detection && error) {
    return {
      level: 'unavailable',
      badge: '探测失败',
      headline: '未能读取硬件信息，请点击重新探测',
      suggestedAllowRemux: DEFAULT_MEDIA_TRANSCODE_PREFS.allowRemux,
      suggestedAllowTranscode: DEFAULT_MEDIA_TRANSCODE_PREFS.allowTranscode,
      suggestedEnabled: true,
      suggestedProfile: DEFAULT_MEDIA_TRANSCODE_PREFS.profile,
      gpus,
      onlyVirtualGpu: false,
      hasHighCpuLoad: false,
      reasons: [String(error)],
    };
  }

  const ffmpegAvailable = Boolean(detection && detection.available);
  const hwReady = Boolean(detection && detection.hardwareReady && Array.isArray(detection.hwBackends) && detection.hwBackends.length > 0);
  const hwBackends = Array.isArray(detection?.hwBackends) ? detection.hwBackends : [];
  const cpu = systemStatus?.cpu || {};
  const memory = systemStatus?.memory || {};
  const cores = Math.max(0, Number(cpu.coreCount) || 0);
  const cpuUsage = Number(cpu.usagePercent);
  const totalBytes = Math.max(0, Number(memory.totalBytes) || 0);
  const totalGiB = totalBytes > 0 ? totalBytes / (1024 * 1024 * 1024) : 0;
  const onlyVirtualGpu = gpus.length > 0 && gpus.every((g) => g.isVirtual);
  const hasHighCpuLoad = Number.isFinite(cpuUsage) && cpuUsage >= 80;

  const reasons = [];
  const remoteHwReady = Boolean(remoteConfig?.enabled && remoteTest?.ok);
  if (remoteHwReady) {
    const enc = remoteTest.hardwareEncoder || 'libx264';
    const backend = remoteTest.hardwareBackend || 'remote';
    reasons.push(`已启用远程转码节点（${remoteConfig.workerUrl}），实测延迟 ${remoteTest.latencyMs} ms，编码器 ${enc}（${backend}）。`);
    if (!hwReady) {
      reasons.push('本机未启用本地硬件加速，远端离线或异常时将自动回退本机 FFmpeg 兜底。');
    }
    return {
      level: 'optimal',
      badge: '远程硬编就绪',
      headline: '已由远程转码节点接管，推荐开启切片与 1080p 实时转码',
      suggestedAllowRemux: true,
      suggestedAllowTranscode: true,
      suggestedEnabled: true,
      suggestedProfile: 'hd',
      gpus,
      onlyVirtualGpu,
      hasHighCpuLoad,
      reasons,
    };
  }
  if (!ffmpegAvailable) {
    reasons.push('未检测到可用的 ffmpeg，切片（Remux）与实时转码均不可用。');
    reasons.push('建议保持关闭，直接使用浏览器直连播放或一键唤起外部播放器（Infuse / VLC / PotPlayer）。');
    return {
      level: 'unavailable',
      badge: '不可用',
      headline: '建议关闭切片与实时转码',
      suggestedAllowRemux: false,
      suggestedAllowTranscode: false,
      suggestedEnabled: false,
      suggestedProfile: 'smooth',
      gpus,
      onlyVirtualGpu,
      hasHighCpuLoad,
      reasons,
    };
  }

  if (hwReady) {
    reasons.push(`硬件编码探针已通过：${hwBackends.join(' / ')}${detection.gpuName ? `（${detection.gpuName}）` : ''}。`);
    reasons.push('推荐同时开启「无损切片」与「实时转码（高清 1080p）」。');
    if (hasHighCpuLoad) reasons.push(`当前 CPU 负载较高（${Math.round(cpuUsage)}%），重任务期间可切换至「流畅 720p30」。`);
    return {
      level: 'optimal',
      badge: '推荐双开 · 硬件加速',
      headline: '推荐开启无损切片 + 实时转码（高清 1080p）',
      suggestedAllowRemux: true,
      suggestedAllowTranscode: true,
      suggestedEnabled: true,
      suggestedProfile: 'hd',
      gpus,
      onlyVirtualGpu,
      hasHighCpuLoad,
      reasons,
    };
  }

  if (onlyVirtualGpu) {
    reasons.push(`仅检测到虚拟显示设备（${gpus[0].description}），无物理 GPU 直通，无法使用 VAAPI / NVENC 硬编。`);
  } else if (gpus.length === 0) {
    reasons.push('未检测到可用 GPU 硬编设备，实时转码将使用 CPU 软编（libx264）。');
  } else {
    reasons.push('硬件编码器探针未通过，实时转码将自动回退 CPU 软编（libx264）。');
  }

  if (cores >= 4 && totalGiB >= 3.5) {
    reasons.push(`当前 ${cores} 核 CPU / ${totalGiB.toFixed(1)} GiB 内存：无损切片几乎零 CPU 建议常开；1080p MKV 软编接近实时，4K60 VP9 建议优先外部硬解（Infuse / VLC）。`);
    if (hasHighCpuLoad) reasons.push(`注意：当前 CPU 负载偏高（${Math.round(cpuUsage)}%），若需保底流畅建议保留「无损切片」、按需关闭「实时转码」。`);
    return {
      level: 'balanced',
      badge: '推荐双开 · 流畅档',
      headline: '推荐开启无损切片 + 实时转码（流畅 720p30）',
      suggestedAllowRemux: true,
      suggestedAllowTranscode: true,
      suggestedEnabled: true,
      suggestedProfile: 'smooth',
      gpus,
      onlyVirtualGpu,
      hasHighCpuLoad,
      reasons,
    };
  }

  reasons.push(`当前计算资源偏弱（${cores || '未知'} 核 / ${totalGiB > 0 ? totalGiB.toFixed(1) + ' GiB' : '未知内存'}）：建议仅开启「无损切片（Remux）」，关闭「实时转码」防止占满 CPU。`);
  return {
    level: 'limited',
    badge: '推荐仅切片 · 算力有限',
    headline: '推荐开启无损切片、关闭实时转码',
    suggestedAllowRemux: true,
    suggestedAllowTranscode: false,
    suggestedEnabled: true,
    suggestedProfile: 'smooth',
    gpus,
    onlyVirtualGpu,
    hasHighCpuLoad,
    reasons,
  };
}
