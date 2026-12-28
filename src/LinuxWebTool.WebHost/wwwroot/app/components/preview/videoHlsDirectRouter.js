// 远端转码直连播放路由与自动降级状态机（DirectProbing -> DirectPlaying -> ProxyFallback）
export function isDirectPlaylistSafe(directUrl) {
  const raw = String(directUrl || '').trim();
  if (!raw) return false;
  try {
    const u = new URL(raw, typeof location !== 'undefined' ? location.href : undefined);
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
    onFatalError: () => {
      if (isStale()) return;
      if (allowProxyFallback && !fellBackToProxy && proxyUrl && proxyUrl !== targetUrl) {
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
      onFinalError();
    },
    isStale,
  });

  return attempt(primaryUrl, useDirect);
}
