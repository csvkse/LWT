// 远端转码直连播放路由与自动降级状态机（DirectProbing -> DirectPlaying -> ProxyFallback）
export function isDirectPlaylistSafe(directUrl) {
  const raw = String(directUrl || '').trim();
  if (!raw) return false;
  try {
    const u = new URL(raw, typeof location !== 'undefined' ? location.href : undefined);
    if (!['http:', 'https:'].includes(u.protocol)) return false;
    if (typeof location !== 'undefined' && location.protocol === 'https:' && u.protocol === 'http:') {
      const h = (u.hostname || '').toLowerCase();
      if (h !== 'localhost' && h !== '127.0.0.1' && h !== '::1') return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function attachWithDirectFallback({
  video, session, attachHlsSource, destroyAttachment, setAttachment, safePlay, isStale, onFinalError, onRouteChange,
}) {
  const proxyUrl = session.proxyPlaylistUrl || session.playlistUrl;
  const rawDirect = String(session.directPlaylistUrl || '').trim();
  const safeDirect = isDirectPlaylistSafe(rawDirect);
  const useDirect = session.playbackRoute === 'direct' && safeDirect;
  const primaryUrl = useDirect ? rawDirect : proxyUrl;
  let fellBackToProxy = false;

  if (useDirect) {
    onRouteChange?.('direct', '');
  } else if (session.playbackRoute === 'direct' && rawDirect && !safeDirect) {
    onRouteChange?.('proxy', 'mixed_content_blocked');
  } else {
    onRouteChange?.(session.playbackRoute || 'proxy', session.fallbackReason || '');
  }

  const attempt = (targetUrl, allowProxyFallback) => attachHlsSource(video, targetUrl, {
    onFatalError: (error) => {
      if (isStale()) return;
      if (error?.type === 'networkError' && allowProxyFallback && !fellBackToProxy && proxyUrl && proxyUrl !== targetUrl) {
        fellBackToProxy = true;
        onRouteChange?.('proxy-fallback', 'direct_network_fallback');
        destroyAttachment();
        attempt(proxyUrl, false).then((fb) => {
          if (isStale() || !fb) { try { fb?.destroy?.(); } catch { /* ignore */ } return; }
          setAttachment(fb);
          safePlay(video);
        }).catch(() => { if (!isStale()) onFinalError(); });
        return;
      }
      onFinalError(error);
    },
    isStale,
  });

  return attempt(primaryUrl, useDirect);
}

export function canPlayNativeHls(videoEl) {
  try {
    const el = videoEl || (typeof document !== 'undefined' && typeof document.createElement === 'function' ? document.createElement('video') : null);
    if (!el || typeof el.canPlayType !== 'function') return false;
    const res = String(el.canPlayType('application/vnd.apple.mpegurl') || el.canPlayType('application/x-mpegURL') || '').trim().toLowerCase();
    // Chromium may report 'maybe' yet fail to demux our authenticated EVENT playlists.
    const mse = typeof window !== 'undefined' && window.MediaSource;
    const preferMse = mse && mse.isTypeSupported?.('video/mp4; codecs="avc1.42E01E"');
    return res === 'probably' || (res === 'maybe' && !preferMse);
  } catch {
    return false;
  }
}
