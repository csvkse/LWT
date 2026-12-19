// 视频卡顿/冻帧检测纯逻辑（零 Vue 依赖，可被 node --test 直接覆盖）。

export const DECODE_STALL_MS = 4000;
export const NETWORK_STALL_MS = 5000;
export const SEEK_STALL_MS = 4500;
export const BUFFER_AHEAD_DECODE_THRESHOLD = 2;

export function analyzeVideoStall(snapshot = {}) {
  const paused = Boolean(snapshot.paused);
  const ended = Boolean(snapshot.ended);
  const seeking = Boolean(snapshot.seeking);
  const failed = Boolean(snapshot.failed);
  const unsupported = Boolean(snapshot.unsupported);
  const readyState = Number(snapshot.readyState) || 0;
  const bufferAhead = Math.max(0, Number(snapshot.bufferAhead) || 0);
  const buffering = Boolean(snapshot.buffering);
  const stalledForMs = Math.max(0, Number(snapshot.stalledForMs) || 0);
  const videoWidth = Math.max(0, Number(snapshot.videoWidth) || 0);
  const videoHeight = Math.max(0, Number(snapshot.videoHeight) || 0);
  const ext = String(snapshot.ext || '').toLowerCase();
  const isHighResWebm = (ext === 'webm' || ext === 'mkv') && Math.max(videoWidth, videoHeight) >= 2560;
  const isHighBitrateOr4k = Math.max(videoWidth, videoHeight) >= 2560;

  if (paused || ended || failed || unsupported) {
    return { status: 'ok', stalledSeconds: 0, message: '', hint: '', isHighResWebm, recommendExternal: false };
  }

  const stalledSeconds = Math.floor(stalledForMs / 1000);
  if (seeking) {
    if (stalledForMs < SEEK_STALL_MS) {
      return { status: 'ok', stalledSeconds: 0, message: '', hint: '', isHighResWebm, recommendExternal: false };
    }
    return {
      status: isHighResWebm ? 'decode-stall' : 'network-stall',
      stalledSeconds,
      message: isHighResWebm
        ? `定位/跳转已卡住 ${stalledSeconds}s（高分辨率 WebM 解码瓶颈）`
        : `跳转加载已停滞 ${stalledSeconds}s`,
      hint: isHighResWebm
        ? '建议点击「切换流畅模式」秒级定位，或使用 Infuse / VLC 硬解。'
        : '可尝试「切换流畅模式」或「重载续播」恢复。',
      isHighResWebm,
      recommendExternal: isHighResWebm || isHighBitrateOr4k,
    };
  }
  const hasEnoughBuffer = bufferAhead >= BUFFER_AHEAD_DECODE_THRESHOLD || readyState >= 3;

  if (hasEnoughBuffer && stalledForMs >= DECODE_STALL_MS) {
    const message = isHighResWebm
      ? '已缓冲但画面停滞（高分辨率 WebM 易触发解码瓶颈）'
      : (isHighBitrateOr4k ? '已缓冲但画面停滞（4K 高码率可能超出设备硬解能力）' : '已缓冲但画面似乎卡住了');
    const hint = isHighResWebm
      ? '建议点击「外部播放」用 Infuse / VLC 硬解，或「转码 MP4」获得更流畅体验。'
      : '可尝试「重载续播」恢复解码，或切换外部播放器播放。';
    return {
      status: 'decode-stall',
      stalledSeconds,
      message,
      hint,
      isHighResWebm,
      recommendExternal: true,
    };
  }

  if (!hasEnoughBuffer && stalledForMs >= NETWORK_STALL_MS) {
    return {
      status: 'network-stall',
      stalledSeconds,
      message: `加载停滞已超过 ${stalledSeconds}s`,
      hint: '可能是当前网络/VPN 抖动或视频码率过高，可尝试「重载续播」或外部播放器。',
      isHighResWebm,
      recommendExternal: isHighResWebm || isHighBitrateOr4k,
    };
  }

  if (buffering || (!hasEnoughBuffer && stalledForMs >= 800)) {
    return {
      status: 'buffering',
      stalledSeconds,
      message: '缓冲中…',
      hint: '',
      isHighResWebm,
      recommendExternal: false,
    };
  }

  return { status: 'ok', stalledSeconds: 0, message: '', hint: '', isHighResWebm, recommendExternal: false };
}

export function createStallWatchdog({
  intervalMs = 1000,
  getSnapshot = () => null,
  onChange = () => {},
  nowFn = () => Date.now(),
} = {}) {
  let timer = 0;
  let lastTime = -1;
  let stalledSince = 0;
  let dismissed = false;
  let lastKey = 'ok:0:false';

  function emit(state) {
    const visibleState = dismissed && (state.status === 'decode-stall' || state.status === 'network-stall')
      ? { ...state, dismissed: true }
      : { ...state, dismissed: false };
    const key = `${visibleState.status}:${visibleState.dismissed ? 1 : 0}:${visibleState.message}`;
    if (key === lastKey) return;
    lastKey = key;
    onChange(visibleState);
  }

  function tick() {
    const snap = getSnapshot();
    if (!snap || snap.paused || snap.ended || snap.failed || snap.unsupported) {
      lastTime = -1;
      stalledSince = 0;
      emit(analyzeVideoStall({ ...(snap || {}), stalledForMs: 0 }));
      return;
    }

    const ct = Number(snap.currentTime);
    const now = nowFn();
    if (!snap.seeking && Number.isFinite(ct) && lastTime >= 0 && Math.abs(ct - lastTime) >= 0.05) {
      lastTime = ct;
      stalledSince = 0;
      dismissed = false;
      emit(analyzeVideoStall({ ...snap, stalledForMs: 0 }));
      return;
    }

    if (Number.isFinite(ct) && lastTime < 0) {
      lastTime = ct;
      stalledSince = now;
    } else if (!stalledSince) {
      stalledSince = now;
    }

    const stalledForMs = Math.max(0, now - stalledSince);
    emit(analyzeVideoStall({ ...snap, stalledForMs }));
  }

  function start() {
    if (timer) return;
    timer = setInterval(tick, Math.max(250, Number(intervalMs) || 1000));
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = 0;
    }
  }

  function reset() {
    lastTime = -1;
    stalledSince = 0;
    dismissed = false;
    lastKey = 'ok:0:false';
    onChange({ status: 'ok', stalledSeconds: 0, message: '', hint: '', isHighResWebm: false, recommendExternal: false, dismissed: false });
  }

  function dismiss() {
    dismissed = true;
    tick();
  }

  function cleanup() {
    stop();
    reset();
  }

  return { start, stop, tick, reset, dismiss, cleanup };
}
