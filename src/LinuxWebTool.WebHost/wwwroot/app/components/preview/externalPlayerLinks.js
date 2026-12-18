// 将媒体直链解析为绝对 URL，提供系统默认打开（Android Intent / iOS Share / 直链）及按平台筛选的外部播放器链接。
const PLAYER_DEFINITIONS = [
  { id: 'infuse', label: 'Infuse', platforms: ['ios', 'macos'], build: (url) => `infuse://x-callback-url/play?url=${encodeURIComponent(url)}` },
  { id: 'vlc', label: 'VLC', platforms: ['ios', 'android', 'macos', 'windows'], build: (url) => `vlc-x-callback://x-callback-url/stream?url=${encodeURIComponent(url)}` },
  { id: 'nplayer', label: 'nPlayer', platforms: ['ios', 'android'], build: (url) => `nplayer-${url}` },
  { id: 'senplayer', label: 'SenPlayer', platforms: ['ios'], build: (url) => `senplayer://x-callback-url/play?url=${encodeURIComponent(url)}` },
  { id: 'iina', label: 'IINA', platforms: ['macos'], build: (url) => `iina://weblink?url=${encodeURIComponent(url)}` },
  { id: 'potplayer', label: 'PotPlayer', platforms: ['windows'], build: (url) => `potplayer://${url}` },
];

export function detectExternalPlatform(userAgent) {
  const ua = String(userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '')).toLowerCase();
  if (/iphone|ipad|ipod/.test(ua)) return 'ios';
  if (/android/.test(ua)) return 'android';
  if (/macintosh|mac os x/.test(ua)) return 'macos';
  if (/windows/.test(ua)) return 'windows';
  return 'other';
}

export function resolveAbsoluteMediaUrl(mediaUrl, baseUrl) {
  const raw = String(mediaUrl || '').trim();
  if (!raw) return '';
  const base = baseUrl || (typeof location !== 'undefined' && location && location.href ? location.href : '');
  try {
    return base ? new URL(raw, base).href : new URL(raw).href;
  } catch {
    return raw;
  }
}

export function buildAndroidIntentUrl(absoluteUrl) {
  try {
    const parsed = new URL(absoluteUrl);
    const scheme = parsed.protocol.replace(':', '') || 'http';
    const body = `${parsed.host}${parsed.pathname}${parsed.search}${parsed.hash}`;
    return `intent://${body}#Intent;scheme=${scheme};action=android.intent.action.VIEW;type=video/*;end`;
  } catch {
    return '';
  }
}

export function buildExternalPlayerLinks(mediaUrl, baseUrl, userAgent) {
  const absoluteUrl = resolveAbsoluteMediaUrl(mediaUrl, baseUrl);
  const platform = detectExternalPlatform(userAgent);
  if (!absoluteUrl) return { absoluteUrl: '', platform, systemUrl: '', links: [], platformLinks: [] };
  const links = PLAYER_DEFINITIONS.map((player) => ({
    id: player.id,
    label: player.label,
    url: player.build(absoluteUrl),
    platforms: player.platforms,
  }));
  const filtered = links.filter((item) => item.platforms.includes(platform));
  const platformLinks = filtered.length ? filtered : links;
  const systemUrl = platform === 'android' ? (buildAndroidIntentUrl(absoluteUrl) || absoluteUrl) : absoluteUrl;
  return { absoluteUrl, platform, systemUrl, links, platformLinks };
}

export async function launchSystemPlayer(info, title = '视频播放') {
  if (!info || !info.absoluteUrl) return false;
  if (info.platform === 'android' && typeof window !== 'undefined' && window.location) {
    window.location.href = info.systemUrl || info.absoluteUrl;
    return true;
  }
  if (info.platform === 'ios' && typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    try {
      await navigator.share({ title: title || '视频播放', url: info.absoluteUrl });
      return true;
    } catch (error) {
      if (error?.name === 'AbortError') return false;
    }
  }
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(info.absoluteUrl, '_blank', 'noopener,noreferrer');
    return true;
  }
  return false;
}
