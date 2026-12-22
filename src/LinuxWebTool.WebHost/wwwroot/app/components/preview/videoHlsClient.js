// 按需 HLS 流畅播放客户端与 Vue 组合函数：iOS Safari/Edge 原生直放（0 KB），桌面端按需懒加载 vendor/hls.min.js。
import { computed, nextTick, ref } from 'vue';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { toast } from '../../store/toast.js';
import { readMediaTranscodePrefs } from '../settings/mediaTranscodePrefs.js';

let hlsScriptPromise = null;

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

export function loadHlsJs() {
  const win = typeof window !== 'undefined' ? window : null;
  if (win && win.Hls) return Promise.resolve(win.Hls);
  if (hlsScriptPromise) return hlsScriptPromise;

  hlsScriptPromise = new Promise((resolve, reject) => {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
      reject(new Error('当前环境不支持加载 HLS 播放库'));
      return;
    }
    const existing = typeof document.querySelector === 'function'
      ? document.querySelector('script[data-lwt-vendor="hls"]')
      : null;
    const script = existing || document.createElement('script');
    const finish = (ok) => {
      script.removeEventListener?.('load', onLoad);
      script.removeEventListener?.('error', onError);
      if (!ok) { reject(new Error('hls.min.js 加载失败')); return; }
      const ctor = typeof window !== 'undefined' ? window.Hls : null;
      if (ctor) resolve(ctor);
      else reject(new Error('hls.min.js 未暴露全局 Hls 对象'));
    };
    const onLoad = () => finish(true);
    const onError = () => finish(false);
    script.addEventListener?.('load', onLoad);
    script.addEventListener?.('error', onError);
    if (!existing) {
      script.src = './vendor/hls.min.js';
      script.async = true;
      script.dataset.lwtVendor = 'hls';
      const host = document.head || document.body || document.documentElement;
      if (!host || typeof host.appendChild !== 'function') { reject(new Error('无法挂载 HLS 播放脚本')); return; }
      host.appendChild(script);
    }
  }).catch((err) => {
    hlsScriptPromise = null;
    throw err;
  });
  return hlsScriptPromise;
}

export async function startHlsSession({ path, target = 'container', start = 0, profile = 'smooth', replace = '', allowRemux = true, allowTranscode = true, audioIndex = null } = {}) {
  const params = { path, target: target || 'container', start: Math.max(0, Number(start) || 0), profile: profile === 'hd' ? 'hd' : 'smooth', allowRemux: allowRemux ? 'true' : 'false', allowTranscode: allowTranscode ? 'true' : 'false' };
  if (replace) params.replace = replace;
  const idx = Number(audioIndex);
  if (audioIndex !== null && audioIndex !== '' && Number.isInteger(idx) && idx >= 0) params.audioIndex = idx;
  const result = await http(API.files.hlsSession, { method: 'GET', params, timeoutMs: 70000 });
  if (!result || !result.ok || !result.data || !result.data.playlistUrl) throw new Error((result && result.message) || '无法启动流畅播放会话');
  return result.data;
}

export function stopHlsSession(sessionId) {
  if (!sessionId) return Promise.resolve();
  return http(API.files.hlsSession, { method: 'DELETE', params: { session: sessionId } }).catch(() => {});
}
export function resolveHlsPlaylistUrl(playlistUrl) {
  const raw = String(playlistUrl || '').trim();
  if (!raw) return '';
  try {
    const base = typeof location !== 'undefined' && location.href ? location.href : '';
    return base ? new URL(raw, base).href : raw;
  } catch {
    return raw;
  }
}
export function isLocalSeekReady(videoEl, localSec) {
  const target = Number(localSec);
  if (!videoEl || !Number.isFinite(target) || target < 0) return false;
  const dur = Number(videoEl.duration);
  if (Number.isFinite(dur) && dur > 0 && target <= Math.max(0, dur - 0.5)) return true;
  const buffered = videoEl.buffered;
  const len = buffered ? Number(buffered.length) || 0 : 0;
  for (let i = 0; i < len; i += 1) {
    try {
      if (target >= Number(buffered.start(i)) && target <= Number(buffered.end(i)) - 0.25) return true;
    } catch { /* ignore */ }
  }
  return false;
}

export async function attachHlsSource(videoEl, playlistUrl, { onFatalError } = {}) {
  if (!videoEl) throw new Error('视频元素尚未就绪');
  const fullUrl = resolveHlsPlaylistUrl(playlistUrl);
  if (!fullUrl) throw new Error('无效的 HLS 播放地址');

  if (canPlayNativeHls(videoEl)) {
    videoEl.src = fullUrl;
    videoEl.load();
    return {
      engine: 'native',
      destroy() {
        try { videoEl.pause(); } catch { /* ignore */ }
      },
    };
  }

  const Hls = await loadHlsJs();
  if (!Hls || typeof Hls.isSupported !== 'function' || !Hls.isSupported()) {
    throw new Error('当前浏览器不支持 HLS 播放（MSE 不可用）');
  }

  const hls = new Hls({
    lowLatencyMode: false, enableWorker: true, backBufferLength: 30,
    maxBufferLength: 30, maxMaxBufferLength: 60, maxBufferSize: 40 * 1000 * 1000,
    // The growing EVENT playlist starts at the requested file offset, not the live edge.
    startPosition: 0, liveSyncDurationCount: 3, liveMaxLatencyDurationCount: Infinity,
    manifestLoadingMaxRetry: 4, fragLoadingMaxRetry: 4, fragLoadingTimeOut: 20000,
  });

  let retryCount = 0, retryTimer = null;
  const RETRY_DELAYS = [500, 1500, 3000];
  hls.on(Hls.Events.FRAG_LOADED, () => { retryCount = 0; });
  hls.on(Hls.Events.ERROR, (_event, data) => {
    if (!data || !data.fatal) return;
    if ((data.type === Hls.ErrorTypes.NETWORK_ERROR || data.type === Hls.ErrorTypes.MEDIA_ERROR) && retryCount < RETRY_DELAYS.length) {
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        try { if (data.type === Hls.ErrorTypes.NETWORK_ERROR) hls.startLoad(); else hls.recoverMediaError(); } catch { /* ignore */ }
      }, RETRY_DELAYS[retryCount++]);
      return;
    }
    if (typeof onFatalError === 'function') onFatalError(data);
  });

  hls.loadSource(fullUrl);
  hls.attachMedia(videoEl);
  return {
    engine: 'hls.js',
    instance: hls,
    destroy() {
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      try { hls.destroy(); } catch { /* ignore */ }
    },
  };
}

export function useVideoHls({ props, player, onResetStall }) {
  const transcodePrefs = ref(readMediaTranscodePrefs());
  const hlsActive = ref(false);
  const hlsLoading = ref(false);
  const hlsSessionId = ref('');
  const hlsMode = ref('');
  const hlsStartOffset = ref(0);
  const hlsDuration = ref(0);
  const hlsScrubTime = ref(null);
  const hlsPendingSeekTime = ref(null);
  const hlsDragging = ref(false);
  const hlsAudioIndex = ref(-1);
  const hlsSeekMs = ref(null);
  let hlsSeekStartedAt = 0;
  let hlsPointerId = null;
  let hlsAttachment = null;
  let hlsEpoch = 0;
  function markSeekStart() { hlsSeekStartedAt = Date.now(); hlsSeekMs.value = null; }
  function markSeekEnd() {
    if (!hlsSeekStartedAt) return;
    hlsSeekMs.value = Math.max(0, Date.now() - hlsSeekStartedAt);
    hlsSeekStartedAt = 0;
  }
  function setAudioIndex(index) {
    const idx = Number(index);
    const next = Number.isInteger(idx) && idx >= 0 ? idx : -1;
    const changed = next !== hlsAudioIndex.value;
    hlsAudioIndex.value = next;
    if (changed && hlsActive.value && !hlsLoading.value) enterHlsMode(effectiveDisplayTime.value);
  }

  const transcodeEnabled = computed(() => Boolean(transcodePrefs.value.allowRemux || transcodePrefs.value.allowTranscode));
  const hlsProfile = computed(() => (transcodePrefs.value.profile === 'hd' ? 'hd' : 'smooth'));
  const showStallHls = computed(() => Boolean((transcodePrefs.value.allowRemux || transcodePrefs.value.allowTranscode) && transcodePrefs.value.autoFallbackOnStall));
  function refreshTranscodePrefs() {
    transcodePrefs.value = readMediaTranscodePrefs();
  }

  const effectiveDuration = computed(() => (hlsActive.value && hlsDuration.value > 0 ? hlsDuration.value : player.duration.value));
  const effectiveDisplayTime = computed(() => {
    if (hlsActive.value && hlsScrubTime.value !== null) return hlsScrubTime.value;
    if (hlsActive.value && hlsPendingSeekTime.value !== null) return hlsPendingSeekTime.value;
    const base = hlsActive.value ? hlsStartOffset.value + player.displayTime.value : player.displayTime.value;
    const total = Number(effectiveDuration.value) || 0;
    return total > 0 ? Math.min(total, Math.max(0, base)) : Math.max(0, base);
  });
  const effectiveProgressVars = computed(() => {
    const total = Number(effectiveDuration.value) || 0;
    const pct = total <= 0 ? 0 : Math.round(Math.min(100, Math.max(0, (Number(effectiveDisplayTime.value) / total) * 100)) * 100) / 100;
    return { '--vp-played': `${pct}%` };
  });
  function syncHlsProgressBar(globalTime) {
    const el = player.progressElRef.value;
    const total = Number(effectiveDuration.value) || 0;
    if (!el || !el.style || typeof el.style.setProperty !== 'function' || total <= 0) return;
    const pct = Math.round(Math.min(100, Math.max(0, (Number(globalTime) / total) * 100)) * 100) / 100;
    el.style.setProperty('--vp-played', `${pct}%`);
  }
  function destroyHlsAttachment() {
    if (hlsAttachment) { try { hlsAttachment.destroy(); } catch { /* ignore */ } hlsAttachment = null; }
  }
  function exitHlsMode({ restoreOriginal = true } = {}) {
    hlsEpoch += 1;
    const oldSession = hlsSessionId.value;
    hlsSessionId.value = '';
    hlsActive.value = false;
    hlsLoading.value = false;
    hlsMode.value = '';
    hlsStartOffset.value = 0;
    hlsDuration.value = 0;
    hlsScrubTime.value = null;
    hlsPendingSeekTime.value = null;
    hlsDragging.value = false;
    hlsSeekMs.value = null;
    hlsSeekStartedAt = 0;
    hlsPointerId = null;
    destroyHlsAttachment();
    if (oldSession) stopHlsSession(oldSession);
    if (restoreOriginal) {
      if (typeof onResetStall === 'function') onResetStall();
      nextTick(() => {
        const video = player.videoRef.value;
        if (video && props.mediaUrl && !player.unsupported.value) {
          try { video.src = props.mediaUrl; video.load(); } catch { /* ignore */ }
        }
      });
    }
  }

  async function enterHlsMode(seekSeconds = null) {
    refreshTranscodePrefs();
    if (!transcodeEnabled.value) {
      toast.error('已在「系统设置 → 媒体转码」中关闭转码优化');
      return;
    }
    const token = (hlsEpoch += 1);
    const currentGlobal = seekSeconds !== null
      ? Math.max(0, Number(seekSeconds) || 0)
      : Math.max(0, Number(effectiveDisplayTime.value) || 0);
    const prevSession = hlsSessionId.value;
    // The server retires replace immediately, before the next playlist is ready.
    if (prevSession) { destroyHlsAttachment(); hlsSessionId.value = ''; }
    hlsLoading.value = true;
    if (typeof onResetStall === 'function') onResetStall();
    try {
      const session = await startHlsSession({
        path: props.filePath,
        target: props.target || 'container',
        start: currentGlobal,
        profile: hlsProfile.value,
        replace: prevSession,
        allowRemux: Boolean(transcodePrefs.value.allowRemux),
        allowTranscode: Boolean(transcodePrefs.value.allowTranscode),
        audioIndex: hlsAudioIndex.value >= 0 ? hlsAudioIndex.value : null,
      });
      if (token !== hlsEpoch) { stopHlsSession(session.sessionId); return; }
      hlsSessionId.value = session.sessionId;
      hlsMode.value = session.mode || 'transcode';
      hlsStartOffset.value = Number(session.startOffset) || 0;
      hlsDuration.value = Number(session.duration) || player.duration.value || 0;
      hlsActive.value = true;
      // 切换新 HLS 分片会话时归零底层播放时钟，避免叠加旧会话 currentTime 导致前跳后回退。
      player.resetPlaybackClock?.(0);
      if (player.forceAttempt && typeof player.forceAttempt === 'object') player.forceAttempt.value = true;
      player.mediaFailed.value = false;
      player.errorMessage.value = '';
      await nextTick();
      if (token !== hlsEpoch) return;
      const video = player.videoRef.value;
      if (!video) throw new Error('视频元素尚未就绪');
      // HLS 流从 startOffset 起点开始切片，local 0s 已对应目标时间，避免 onLoadedMetadata 再次叠加 restoreProgress。
      player.skipNextRestore?.();
      hlsAttachment = await attachHlsSource(video, session.playlistUrl, {
        onFatalError: () => { if (token === hlsEpoch) toast.error('流畅流出现异常，可点击重载续播'); },
      });
      hlsPendingSeekTime.value = null;
      syncHlsProgressBar(hlsStartOffset.value);
      try { await video.play(); } catch { /* 浏览器拦截自动播放时由用户点击播放 */ }
      if (!prevSession) {
        const msg = session.mode === 'remux'
          ? '已开启流畅模式（秒级无损重封装）'
          : (session.mode === 'remux-audio' ? '已开启流畅模式（视频无损 + 音频转 AAC）' : '已开启流畅模式（HLS 秒级快跳）');
        toast.success(msg);
      }
    } catch (err) {
      if (token === hlsEpoch) { hlsPendingSeekTime.value = null; toast.error(err?.message || '流畅模式启动失败'); }
    } finally {
      if (token === hlsEpoch) hlsLoading.value = false;
    }
  }
  function toggleSmoothMode() {
    if (hlsLoading.value) return;
    if (hlsActive.value) exitHlsMode({ restoreOriginal: true });
    else enterHlsMode(null);
  }
  function progressRatio(event) {
    const el = event && event.currentTarget;
    const rect = el && el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    const total = Number(effectiveDuration.value) || 0;
    if (!rect || !rect.width || total <= 0) return null;
    const ratio = Math.min(1, Math.max(0, ((Number(event.clientX) || 0) - rect.left) / rect.width));
    return { ratio, time: ratio * total };
  }
  function onPaneProgressDown(event) {
    if (!hlsActive.value) { player.onProgressDown(event); return; }
    if (player.locked.value) return;
    const hit = progressRatio(event);
    if (!hit) return;
    if (event.preventDefault) event.preventDefault();
    hlsDragging.value = true;
    hlsPointerId = event.pointerId ?? null;
    hlsScrubTime.value = hit.time;
    player.hoverPct.value = Math.round(hit.ratio * 10000) / 100;
    player.hoverTime.value = hit.time;
    syncHlsProgressBar(hit.time);
    try { event.currentTarget?.setPointerCapture?.(event.pointerId); } catch { /* ignore */ }
  }
  function onPaneProgressMove(event) {
    if (!hlsActive.value) { player.onProgressMove(event); return; }
    const hit = progressRatio(event);
    if (!hit) return;
    player.hoverPct.value = Math.round(hit.ratio * 10000) / 100;
    player.hoverTime.value = hit.time;
    if (!hlsDragging.value || (hlsPointerId !== null && event.pointerId !== undefined && event.pointerId !== hlsPointerId)) return;
    if (event.preventDefault) event.preventDefault();
    hlsScrubTime.value = hit.time;
    syncHlsProgressBar(hit.time);
  }
  function onPaneProgressUp(event) {
    if (!hlsActive.value) { player.onProgressUp(event); return; }
    if (!hlsDragging.value || (hlsPointerId !== null && event?.pointerId !== undefined && event.pointerId !== hlsPointerId)) return;
    hlsDragging.value = false;
    hlsPointerId = null;
    try { event?.currentTarget?.releasePointerCapture?.(event.pointerId); } catch { /* ignore */ }
    if (event?.type === 'pointercancel') { hlsScrubTime.value = null; syncHlsProgressBar(effectiveDisplayTime.value); return; }
    const targetSec = hlsScrubTime.value === null ? effectiveDisplayTime.value : hlsScrubTime.value;
    hlsScrubTime.value = null;
    const localSec = targetSec - hlsStartOffset.value;
    markSeekStart();
    if (localSec >= 0 && isLocalSeekReady(player.videoRef.value, localSec)) {
      hlsPendingSeekTime.value = null;
      player.seekTo(localSec, { suppressBarSync: true });
      syncHlsProgressBar(targetSec);
    } else {
      // 跨分片重建 HLS 会话期间锁住目标进度条，防止回跳到旧播放点。
      hlsPendingSeekTime.value = targetSec;
      syncHlsProgressBar(targetSec);
      enterHlsMode(targetSec);
    }
  }
  function onPaneTimeUpdate(event) {
    player.onTimeUpdate(event, { suppressBarSync: hlsActive.value });
    if (hlsActive.value && !hlsLoading.value && hlsPendingSeekTime.value === null) markSeekEnd();
    if (hlsActive.value && !hlsDragging.value && hlsPendingSeekTime.value === null) syncHlsProgressBar(effectiveDisplayTime.value);
  }
  function onPaneSeeked(event) {
    player.onSeeked(event, { suppressBarSync: hlsActive.value });
    if (hlsActive.value && !hlsLoading.value && hlsPendingSeekTime.value === null) markSeekEnd();
    if (hlsActive.value && !hlsDragging.value && hlsPendingSeekTime.value === null) syncHlsProgressBar(effectiveDisplayTime.value);
  }
  function onPaneDurationChange(event) {
    player.onDurationChange(event, { suppressBarSync: hlsActive.value });
    if (hlsActive.value && !hlsDragging.value && hlsPendingSeekTime.value === null) syncHlsProgressBar(effectiveDisplayTime.value);
  }
  function onPaneMediaError(event) {
    if (hlsLoading.value) return;
    player.onMediaError(event);
  }

  return {
    transcodeEnabled, hlsProfile, showStallHls, refreshTranscodePrefs,
    hlsActive, hlsLoading, hlsSessionId, hlsMode, hlsDragging, hlsStartOffset, hlsAudioIndex, hlsSeekMs, setAudioIndex,
    effectiveDuration, effectiveDisplayTime, effectiveProgressVars,
    exitHlsMode, enterHlsMode, toggleSmoothMode,
    onPaneProgressDown, onPaneProgressMove, onPaneProgressUp,
    onPaneTimeUpdate, onPaneSeeked, onPaneDurationChange, onPaneMediaError,
  };
}
