import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { readUiStorage, writeUiStorage } from '../../api/client.js';
import { toast } from '../../store/toast.js';
import { useFloatingDrag } from '../../composables/useFloatingDrag.js';
import { PLAYBACK_RATES, normalizePlaybackRate, probeVideoSupport, videoProgressKey, parseStoredProgress, clampResumeTime, formatPlaybackTime, clampSeekTime, createSeekScheduler, collectBufferedRanges, collectPlaybackDiagnostics, buildStableMediaKey, formatPlaybackDiagnostics } from './videoPlayerCore.js';
import { PLAY_MODE_META, normalizePlayMode, cyclePlayMode as nextPlayMode, resolveNextIndexOnEnded, cycleRotation as nextRotation, computeRotatedVideoStyle, normalizeVideoFit, cycleVideoFit as nextVideoFit, VIDEO_FIT_META, captureVideoScreenshot, stepVideoFrame } from './videoPlayerPlayback.js';
import { createVideoGestures } from './videoPlayerGestures.js';
import { createVideoWindow } from './videoPlayerWindow.js';
import { VIDEO_VOLUME_KEY, VIDEO_MUTED_KEY, normalizeVolume, isLikelyHardwareVolumeLocked, probeVolumeWritable, buildVolumeLockedHud } from './videoPlayerVolume.js';
import { useVideoPlayerAutoHide } from './videoPlayerAutoHide.js';
import { copyToClipboard } from '../../utils/markdown.js';
import { buildExternalPlayerLinks, launchSystemPlayer } from './externalPlayerLinks.js';
const VIDEO_RATE_KEY = 'lwt.video.playbackRate', VIDEO_MODE_KEY = 'lwt.video.playMode';
const VIDEO_FIT_KEY = 'lwt.video.fit', SAVE_INTERVAL_SECONDS = 8;
function isTypingTarget(el) { const tag = String((el && el.tagName) || '').toLowerCase(); return tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(el && el.isContentEditable === true); }
function videoErrorMessage(video) {
  const code = video && video.error ? video.error.code : 0;
  if (code === 2) return '视频网络加载中断，请检查文件访问权限或网络后重试。';
  if (code === 3) return '视频解码失败：浏览器可能不支持该视频编码或音轨（如 HEVC/AC3）。';
  if (code === 4) return '视频格式或地址不受浏览器支持，请下载原文件使用本地播放器。';
  return '视频播放失败：浏览器可能不支持该格式或编码。';
}
function consumeEvent(e) { if (e && typeof e.preventDefault === 'function') e.preventDefault(); if (e && typeof e.stopPropagation === 'function') e.stopPropagation(); if (e && typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation(); }
export function useVideoPlayer(props, emit) {
  const rootRef = ref(null), stageRef = ref(null), videoRef = ref(null), progressElRef = ref(null);
  const probe = ref({ supported: true, probed: false, known: false, ext: '', label: '', message: '', mime: '', confidence: '' });
  const forceAttempt = ref(false), mediaFailed = ref(false), errorMessage = ref('');
  const buffering = ref(false), playing = ref(false), duration = ref(0), currentTime = ref(0);
  const muted = ref(Boolean(readUiStorage(VIDEO_MUTED_KEY, false))), volume = ref(normalizeVolume(readUiStorage(VIDEO_VOLUME_KEY, 1))), volumeWritable = ref(!isLikelyHardwareVolumeLocked()), brightness = ref(1), locked = ref(false), mini = ref(false);
  const playbackRate = ref(normalizePlaybackRate(readUiStorage(VIDEO_RATE_KEY, 1)));
  const cssFullscreen = ref(false), nativeFullscreen = ref(false), orientationMode = ref('portrait');
  const rotationDeg = ref(0), stageBox = ref({ width: 0, height: 0 });
  const playMode = ref(normalizePlayMode(readUiStorage(VIDEO_MODE_KEY, 'pause')));
  const videoFit = ref(normalizeVideoFit(readUiStorage(VIDEO_FIT_KEY, 'contain')));
  const hud = ref(null), restoredNotice = ref(''), diagnosticsText = ref('');
  const moreOpen = ref(false), showDiagnostics = ref(false), showShortcuts = ref(false), externalOpen = ref(false);
  const externalLinks = computed(() => buildExternalPlayerLinks(props.mediaUrl));
  const scrubTime = ref(null), dragging = ref(false), hoverPct = ref(null), hoverTime = ref(0), bufferedRanges = ref([]);
  let pendingAutoPlay = false, wantPlay = false, playInFlight = null, abortedPlay = false;
  const autoHide = useVideoPlayerAutoHide({
    isPlaying: () => playing.value, isLocked: () => locked.value,
    isMenuOpen: () => moreOpen.value, isScrubbing: () => scrubTime.value !== null,
  });
  const { controlsVisible, unlockVisible, flashState } = autoHide;
  const drag = useFloatingDrag(rootRef, { margin: 8, threshold: 4, anchor: { right: 12, bottom: 12 } });
  const miniStyle = computed(() => (mini.value ? drag.floatStyle.value : null));
  const progressKey = computed(() => videoProgressKey(props.target || 'container', props.filePath));
  const mediaKey = computed(() => buildStableMediaKey(props.filePath));
  const unsupported = computed(() => Boolean(probe.value.known && probe.value.probed && !probe.value.supported && !forceAttempt.value));
  const fullscreenActive = computed(() => cssFullscreen.value || nativeFullscreen.value);
  const playModeMeta = computed(() => PLAY_MODE_META[playMode.value] || PLAY_MODE_META.pause);
  const videoFitMeta = computed(() => VIDEO_FIT_META[videoFit.value] || VIDEO_FIT_META.contain);
  const videoFitClass = computed(() => `lwt-vp-fit-${videoFit.value}`);
  const rootClass = computed(() => ['lwt-vp-root', cssFullscreen.value ? 'is-css-fullscreen' : '', locked.value ? 'is-locked' : '',
    mini.value ? 'is-mini fixed rounded-lg border border-line-strong bg-surface-1 shadow-lg' : '',
    controlsVisible.value ? '' : 'is-controls-hidden'].filter(Boolean).join(' '));
  const stageClass = computed(() => (mini.value ? 'lwt-vp-stage aspect-video flex-none' : 'lwt-vp-stage'));
  const rotatedVideoStyle = computed(() => { const base = computeRotatedVideoStyle(rotationDeg.value, stageBox.value); return brightness.value !== 1 ? { ...base, filter: `brightness(${brightness.value})` } : base; });
  const displayTime = computed(() => (scrubTime.value === null ? currentTime.value : scrubTime.value));
  const progressPct = computed(() => {
    const total = Number(duration.value) || 0;
    return total <= 0 ? 0 : Math.round(Math.min(100, Math.max(0, (Number(displayTime.value) / total) * 100)) * 100) / 100;
  });  const progressVars = computed(() => ({ '--vp-played': `${progressPct.value}%` }));
  const volumePercent = computed(() => Math.round((muted.value ? 0 : volume.value) * 100));
  let activeProgressKey = progressKey.value, lastSavedSecond = -10, waitingCount = 0, stalledCount = 0, pendingSeekUntil = 0, pendingSeekTarget = null, progressPointerId = null, volumeProbed = !volumeWritable.value, skipRestoreOnce = false;
  const SEEK_GUARD_MS = 2500, SEEK_LAND_TOLERANCE_SEC = 1.5;
  let restoreTimer = 0, hudTimer = 0, diagTimer = 0, playLockTimer = 0, reloadResumeTime = 0, stageObserver = null, longPressRate = null, unbindPip = () => {}, unbindMediaStats = () => {};
  const seekScheduler = createSeekScheduler({ delayMs: 150, onCommit: (value) => seekTo(value) });
  const videoOf = (event) => (event && event.target) || videoRef.value;
  const bufferedStyle = (item) => ({ left: `${item.startPct}%`, width: `${Math.max(0, item.endPct - item.startPct)}%` });
  function setHud(payload, autoHideHud = false) {
    hud.value = !payload ? null : (typeof payload === 'string' ? { type: '', text: payload, subText: '', percent: null } : payload);
    if (hudTimer) { clearTimeout(hudTimer); hudTimer = 0; }
    if (autoHideHud && payload && typeof setTimeout === 'function') hudTimer = setTimeout(() => { hud.value = null; hudTimer = 0; }, 650);
  }
  function refreshProbe() {
    let canPlayType = null;
    try {
      const el = typeof document !== 'undefined' && typeof document.createElement === 'function' ? document.createElement('video') : null;
      if (el && typeof el.canPlayType === 'function') canPlayType = (mime) => el.canPlayType(mime);
    } catch { canPlayType = null; }
    probe.value = probeVideoSupport(props.fileName || props.filePath, canPlayType);
  }
  refreshProbe();
  function refreshStageBox() { const stage = stageRef.value, width = Number(stage && stage.clientWidth) || 0, height = Number(stage && stage.clientHeight) || 0; if (stage && width > 0 && height > 0) stageBox.value = { width, height }; }
  function applyVolumeState(video) {
    if (!video) return;
    if (!volumeProbed && video.paused) { volumeProbed = true; if (!probeVolumeWritable(video)) volumeWritable.value = false; }
    try { if (volumeWritable.value) video.volume = normalizeVolume(volume.value); video.muted = Boolean(muted.value); } catch { /* ignore */ }
  }
  function commitVolume(next) {
    const safe = normalizeVolume(next), video = videoRef.value;
    if (!volumeWritable.value) { setHud(buildVolumeLockedHud(), true); return; }
    if (video) { try { video.volume = safe; video.muted = safe <= 0; } catch { /* ignore */ } }
    volume.value = safe; muted.value = safe <= 0; writeUiStorage(VIDEO_VOLUME_KEY, safe); writeUiStorage(VIDEO_MUTED_KEY, muted.value);
  }
  function applyPlaybackRate() { const video = videoRef.value; if (video) { try { video.playbackRate = normalizePlaybackRate(playbackRate.value); } catch { /* ignore */ } } }
  function clearPlayLock(video) { if (playLockTimer) { clearTimeout(playLockTimer); playLockTimer = 0; } if (!video || playInFlight === video) playInFlight = null; }
  function playVideo(video) {
    if (!video || playInFlight === video) return;
    wantPlay = true; playing.value = true; autoHide.revealControls(); playInFlight = video;
    if (playLockTimer) clearTimeout(playLockTimer);
    playLockTimer = setTimeout(() => { playLockTimer = 0; if (playInFlight === video) playInFlight = null; }, 3500);
    const fail = (err) => { clearPlayLock(video); if (err && err.name === 'AbortError') { abortedPlay = true; playing.value = false; return; } abortedPlay = false; wantPlay = false; playing.value = false; };
    try {
      const result = video.play();
      if (result && typeof result.then === 'function') { result.then(() => { clearPlayLock(video); abortedPlay = false; playing.value = Boolean(!video.paused); }).catch(fail); return; }
      clearPlayLock(video); playing.value = true;
    } catch (err) { fail(err); }
  }
  function maybeResumePlayback(video) { if (!video || !wantPlay || !video.paused || video.ended || mediaFailed.value || playInFlight === video) return; playVideo(video); }
  function resumePendingAutoPlay(video) { if (pendingAutoPlay && video) { pendingAutoPlay = false; wantPlay = true; } maybeResumePlayback(video); }
  function persistProgress(force = false) {
    const video = videoRef.value; if (!video || !activeProgressKey) return;
    const time = Number(video.currentTime || 0);
    if (!Number.isFinite(time) || (!force && Math.abs(time - lastSavedSecond) < SAVE_INTERVAL_SECONDS)) return;
    lastSavedSecond = time; const total = Number(video.duration);
    writeUiStorage(activeProgressKey, { time: Math.round(Math.max(0, time) * 10) / 10, duration: Number.isFinite(total) ? total : 0, updatedAt: Date.now() });
  }
  function skipNextRestore() { skipRestoreOnce = true; }
  function restoreProgress(video) {
    if (skipRestoreOnce) { skipRestoreOnce = false; return; }
    if (reloadResumeTime > 0) { const resume = reloadResumeTime; reloadResumeTime = 0; try { video.currentTime = resume; currentTime.value = resume; syncProgressEl(resume); } catch { /* ignore */ } return; }
    if (!activeProgressKey) return;
    const saved = parseStoredProgress(readUiStorage(activeProgressKey, null));
    const total = Number(video.duration), resume = clampResumeTime(saved, Number.isFinite(total) ? total : 0);
    if (resume <= 0) return;
    try { video.currentTime = resume; currentTime.value = resume; syncProgressEl(resume); } catch { return; }
    restoredNotice.value = `已恢复至 ${formatPlaybackTime(resume)}`;
    if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') { if (restoreTimer) window.clearTimeout(restoreTimer); restoreTimer = window.setTimeout(() => { restoredNotice.value = ''; restoreTimer = 0; }, 3500); }
  }
  function releaseVideo() {
    const video = videoRef.value; if (!video) return;
    try { video.pause(); video.removeAttribute('src'); video.load(); } catch { /* ignore */ }
  }
  function stopDiagnostics() { if (diagTimer) { clearTimeout(diagTimer); diagTimer = 0; } }
  function updateDiagnostics() {
    const video = videoRef.value;
    diagnosticsText.value = video ? formatPlaybackDiagnostics(collectPlaybackDiagnostics(video, { waitingCount, stalledCount, rotationDeg: rotationDeg.value, videoFitLabel: videoFitMeta.value.label, playModeLabel: playModeMeta.value.label, volumePercent: volumePercent.value, formatLabel: probe.value.label, ext: probe.value.ext, preload: video.preload || 'metadata' })) : '等待视频元素…';
  }
  async function copyDiagnostics(getText) {
    updateDiagnostics();
    try { if (typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') throw new Error('clipboard unavailable'); await navigator.clipboard.writeText(typeof getText === 'function' ? getText() : diagnosticsText.value); toast.success('诊断信息已复制'); } catch { toast.error('复制失败，请手动选择文本'); }
  }
  function scheduleDiagnostics() {
    if (diagTimer) return;
    updateDiagnostics(); const tick = () => { diagTimer = 0; if (!showDiagnostics.value) return; updateDiagnostics(); diagTimer = setTimeout(tick, 1000); }; diagTimer = setTimeout(tick, 1000);
  }
  function toggleDiagnostics() { showDiagnostics.value = !showDiagnostics.value; if (showDiagnostics.value) scheduleDiagnostics(); else stopDiagnostics(); }
  function toggleShortcuts() { showShortcuts.value = !showShortcuts.value; }
  function reloadAtCurrentTime() {
    const video = videoRef.value; if (!video || !props.mediaUrl) return;
    reloadResumeTime = Math.max(0, Number(video.currentTime) || Number(currentTime.value) || 0);
    clearPlayLock(); wantPlay = true; pendingAutoPlay = true; abortedPlay = false; mediaFailed.value = false; errorMessage.value = ''; buffering.value = true;
    try { video.pause(); video.src = props.mediaUrl; video.load(); } catch { /* ignore */ }
    autoHide.revealControls();
  }
  function resetMedia() {
    persistProgress(true); seekScheduler.cancel(); clearPlayLock(); reloadResumeTime = 0; if (!pendingAutoPlay) wantPlay = false; abortedPlay = false;
    scrubTime.value = null; dragging.value = false; hoverPct.value = null; bufferedRanges.value = [];
    releaseVideo(); activeProgressKey = progressKey.value; lastSavedSecond = -10;
    mediaFailed.value = false; errorMessage.value = ''; buffering.value = false; playing.value = false; waitingCount = 0; stalledCount = 0;
    duration.value = 0; currentTime.value = 0; pendingSeekUntil = 0; pendingSeekTarget = null; progressPointerId = null; syncProgressEl(0); restoredNotice.value = ''; locked.value = false; forceAttempt.value = false; rotationDeg.value = 0;
    autoHide.hideUnlock(); setHud(''); if (windowApi.pip.value) windowApi.exitPipIfNeeded(); refreshProbe(); gestures.cancel(); nextTick(refreshStageBox);
  }
  watch(() => [props.filePath, props.target, props.fileName], () => { resetMedia(); });
  function onLoadedMetadata(event) {
    const video = videoOf(event); if (!video) return;
    mediaFailed.value = false; errorMessage.value = ''; buffering.value = false;
    const total = Number(video.duration); duration.value = Number.isFinite(total) ? total : 0; bufferedRanges.value = collectBufferedRanges(video);
    applyPlaybackRate(); applyVolumeState(video); restoreProgress(video); resumePendingAutoPlay(video);
  }
  function onDurationChange(event, opts = {}) { const total = Number(videoOf(event) && videoOf(event).duration); if (Number.isFinite(total)) { duration.value = total; if (!opts.suppressBarSync) syncProgressEl(currentTime.value); } }
  function syncProgressEl(time) {
    const total = Number(duration.value) || 0, pct = total <= 0 ? 0 : Math.round(Math.min(100, Math.max(0, (Number(time) / total) * 100)) * 100) / 100;
    const el = progressElRef.value; if (el && el.style && typeof el.style.setProperty === 'function') el.style.setProperty('--vp-played', `${pct}%`);
  }
  function resetPlaybackClock(localTime = 0) {
    seekScheduler.cancel(); scrubTime.value = null; dragging.value = false; progressPointerId = null;
    pendingSeekTarget = null; pendingSeekUntil = 0; currentTime.value = Math.max(0, Number(localTime) || 0);
  }
  function isStaleSeekSample(time) {
    if (pendingSeekTarget === null) return false;
    if (Date.now() >= pendingSeekUntil || Math.abs(time - pendingSeekTarget) <= SEEK_LAND_TOLERANCE_SEC) { pendingSeekTarget = null; pendingSeekUntil = 0; return false; }
    return true;
  }
  function onTimeUpdate(event, opts = {}) {
    const video = videoOf(event); if (!video || dragging.value || video.seeking) return;
    const time = Number(video.currentTime); if (!Number.isFinite(time) || isStaleSeekSample(time)) return;
    if (video.paused || Math.floor(time) !== Math.floor(currentTime.value)) currentTime.value = time;
    if (!opts.suppressBarSync) syncProgressEl(time); persistProgress(false);
  }  function onPlay() { playing.value = true; autoHide.scheduleHide(900); }
  function onPlaying() { buffering.value = false; playing.value = true; autoHide.scheduleHide(); }
  function onPause() { playing.value = false; persistProgress(true); autoHide.revealControls(); }
  function onEnded() {
    playing.value = false; wantPlay = false; currentTime.value = duration.value || 0; syncProgressEl(currentTime.value);
    if (activeProgressKey) writeUiStorage(activeProgressKey, { time: 0, duration: duration.value || 0, updatedAt: Date.now() });
    lastSavedSecond = -10; const list = props.siblings || [], next = resolveNextIndexOnEnded(playMode.value, props.siblingIndex, list.length);
    if (next.action === 'replay') { const video = videoRef.value; if (video) { wantPlay = true; try { video.currentTime = 0; } catch { /* ignore */ } playVideo(video); } }
    else if (next.action === 'select' && list[next.index]) { pendingAutoPlay = true; wantPlay = true; emit('select-entry', list[next.index]); }
  }
  function onVideoReady(event) {
    buffering.value = false; mediaFailed.value = false; applyPlaybackRate();
    const video = videoOf(event), total = Number(video && video.duration); if (Number.isFinite(total) && total > 0) duration.value = total;
    if (video) bufferedRanges.value = collectBufferedRanges(video); resumePendingAutoPlay(video);
  }
  function onBufferingStart() { buffering.value = true; }
  function onProgress(event) { const video = videoOf(event); if (!video) return; bufferedRanges.value = collectBufferedRanges(video); if (Number(video.readyState) >= 3) maybeResumePlayback(video); }
  function onSeeked(event, opts = {}) {
    buffering.value = false;
    const video = videoOf(event), time = Number(video && video.currentTime);
    if (Number.isFinite(time) && isStaleSeekSample(time)) return;
    if (!dragging.value && Number.isFinite(time)) { currentTime.value = time; if (!opts.suppressBarSync) syncProgressEl(time); }
    maybeResumePlayback(video);
  }
  function onMediaError(event) { wantPlay = false; playInFlight = null; abortedPlay = false; mediaFailed.value = true; buffering.value = false; playing.value = false; errorMessage.value = videoErrorMessage(videoOf(event)); }
  function onVolumeChange(event) { const video = videoOf(event); if (!video) return; muted.value = Boolean(video.muted); if (volumeWritable.value && Number.isFinite(Number(video.volume))) volume.value = normalizeVolume(video.volume); }
  function setPlaybackRate(next) { playbackRate.value = normalizePlaybackRate(next); writeUiStorage(VIDEO_RATE_KEY, playbackRate.value); applyPlaybackRate(); }
  function onRateChange() { setPlaybackRate(playbackRate.value); }
  function cyclePlaybackRate() {
    const index = PLAYBACK_RATES.indexOf(normalizePlaybackRate(playbackRate.value));
    setPlaybackRate(PLAYBACK_RATES[(index + 1) % PLAYBACK_RATES.length]);
  }
  function rotateVideo() { rotationDeg.value = nextRotation(rotationDeg.value); nextTick(refreshStageBox); }
  function cyclePlayMode() { playMode.value = nextPlayMode(playMode.value); writeUiStorage(VIDEO_MODE_KEY, playMode.value); }
  function cycleVideoFit() { videoFit.value = nextVideoFit(videoFit.value); writeUiStorage(VIDEO_FIT_KEY, videoFit.value); }
  async function takeScreenshot() {
    const result = await captureVideoScreenshot(videoRef.value, props.fileName);
    if (result && result.ok) toast.success('已保存截图');
    else toast.error((result && result.error) || '截图失败');
  }
  function togglePlay() {
    const video = videoRef.value; if (!video || locked.value || unsupported.value) return;
    if (video.paused) playVideo(video);
    else { abortedPlay = false; wantPlay = false; video.pause(); playing.value = false; autoHide.revealControls(); }
  }
  function seekTo(value, opts = {}) {
    const video = videoRef.value; if (!video || locked.value) return;
    const total = Number.isFinite(Number(video.duration)) ? Number(video.duration) : duration.value, next = clampSeekTime(value, total);
    pendingSeekTarget = next; pendingSeekUntil = Date.now() + SEEK_GUARD_MS;
    try { video.currentTime = next; currentTime.value = next; if (!opts.suppressBarSync) syncProgressEl(next); } catch { pendingSeekTarget = null; pendingSeekUntil = 0; }
  }
  function onSeekInput(event) { seekTo(Number(event && event.target ? event.target.value : 0)); }
  function seekVideo(delta) { seekTo(currentTime.value + delta); }
  function adjustVolume(delta) { if (!locked.value) commitVolume(volume.value + delta); }
  function onVolumeInput(event) { if (!locked.value) { const raw = Number(event && event.target ? event.target.value : 0); commitVolume(Number.isFinite(raw) ? raw / 100 : 0); } }
  function toggleMute() { const video = videoRef.value; if (!video || locked.value) return; video.muted = !video.muted; muted.value = Boolean(video.muted); writeUiStorage(VIDEO_MUTED_KEY, muted.value); }
  function toggleLock() {
    locked.value = !locked.value; autoHide.hideUnlock();
    if (locked.value) { gestures.cancel(); setHud(''); } else autoHide.revealControls();
  }
  function unlockPlayer() { locked.value = false; autoHide.hideUnlock(); autoHide.revealControls(); }
  function revealUnlock() { autoHide.revealUnlock(); }
  function toggleMore() { moreOpen.value = !moreOpen.value; if (moreOpen.value) autoHide.pinControls(); else { externalOpen.value = false; autoHide.releasePin(); autoHide.revealControls(); } }
  function closeMore() { if (!moreOpen.value) return; moreOpen.value = false; externalOpen.value = false; autoHide.releasePin(); autoHide.revealControls(); }
  function toggleExternalMenu() { externalOpen.value = !externalOpen.value; }
  async function copyMediaUrl() {
    const ok = await copyToClipboard(externalLinks.value.absoluteUrl);
    if (ok) toast.success('视频直链已复制'); else toast.error('复制失败，请手动复制');
  }
  function openExternalPlayer(url) { if (url) try { if (typeof window !== 'undefined' && window.location) window.location.href = url; } catch { toast.error('无法唤起本地播放器'); } }
  function openSystemPlayer() { return launchSystemPlayer(externalLinks.value, props.fileName || '视频播放'); }
  function onStageClick() { if (moreOpen.value) closeMore(); }
  function onControlsEnter(event) { if (event?.pointerType !== 'touch') autoHide.pinControls(); else autoHide.revealControls(); }
  function onControlsLeave(event) { if (event?.pointerType !== 'touch') autoHide.releasePin(); }
  function onControlsClickCapture(event) { if (!controlsVisible.value || autoHide.isJustRevealed?.()) { event?.preventDefault?.(); event?.stopPropagation?.(); } }
  function onRootLeave(event) { if (event?.pointerType === 'touch' || !playing.value || locked.value || moreOpen.value || dragging.value) return; controlsVisible.value = false; }
  function progressHit(event) {
    const el = event && event.currentTarget, rect = el && el.getBoundingClientRect ? el.getBoundingClientRect() : null, total = Number(duration.value) || 0;
    if (!rect || !rect.width || total <= 0) return null;
    const ratio = Math.min(1, Math.max(0, ((Number(event.clientX) || 0) - rect.left) / rect.width));
    return { ratio, time: ratio * total };
  }
  function onProgressDown(event) {
    if (locked.value) return; const hit = progressHit(event); if (!hit) return;
    if (event.preventDefault) event.preventDefault(); dragging.value = true; progressPointerId = event.pointerId ?? null;
    scrubTime.value = hit.time; syncProgressEl(hit.time); hoverPct.value = Math.round(hit.ratio * 10000) / 100; hoverTime.value = hit.time;
    seekScheduler.schedule(hit.time); try { event.currentTarget?.setPointerCapture?.(event.pointerId); } catch { /* ignore */ } autoHide.pinControls();
  }
  function onProgressMove(event) {
    const hit = progressHit(event); if (!hit) return; hoverPct.value = Math.round(hit.ratio * 10000) / 100; hoverTime.value = hit.time;
    if (!dragging.value || (progressPointerId !== null && event.pointerId !== undefined && event.pointerId !== progressPointerId)) return;
    if (event.preventDefault) event.preventDefault(); scrubTime.value = hit.time; syncProgressEl(hit.time); seekScheduler.schedule(hit.time);
  }
  function onProgressUp(event) {
    if (!dragging.value || (progressPointerId !== null && event?.pointerId !== undefined && event.pointerId !== progressPointerId)) return;
    dragging.value = false; progressPointerId = null; autoHide.releasePin(); try { event?.currentTarget?.releasePointerCapture?.(event.pointerId); } catch { /* ignore */ }
    if (event?.type === 'pointercancel') { seekScheduler.cancel(); scrubTime.value = null; syncProgressEl(currentTime.value); return; }
    const hit = progressHit(event), target = hit ? hit.time : (scrubTime.value === null ? currentTime.value : scrubTime.value);
    scrubTime.value = null; syncProgressEl(target); seekScheduler.commitNow(target);
  }
  function onProgressLeave() { if (!dragging.value) hoverPct.value = null; }
  function togglePictureInPicture() {
    const video = videoRef.value; if (!video) return;
    (async () => { try { if (typeof document !== 'undefined' && document.pictureInPictureElement) await document.exitPictureInPicture(); else if (typeof video.requestPictureInPicture === 'function') await video.requestPictureInPicture(); else toast.error('当前浏览器不支持画中画'); } catch (e) { toast.error(e?.message || '画中画启动失败'); } })();
  }

  const windowApi = createVideoWindow({
    rootRef, videoRef, mini, cssFullscreen, nativeFullscreen, orientationMode, cssRotation: rotationDeg, drag, refreshStageBox,
    onExitFullscreen: () => { locked.value = false; autoHide.hideUnlock(); },
  });
  function flashSeek(delta) { seekVideo(delta); autoHide.triggerFlash(delta >= 0 ? 'chevron-right' : 'chevron-left', `${delta >= 0 ? '+' : ''}${delta}s`); }
  function flashToggle() { togglePlay(); }
  function onSingleTap() { if (moreOpen.value) { closeMore(); return; } if (!controlsVisible.value) { autoHide.revealControls(); return; } if (playing.value) controlsVisible.value = false; }
  function startLongPress() {
    const video = videoRef.value; if (!video || locked.value) return;
    longPressRate = Number.isFinite(Number(video.playbackRate)) ? Number(video.playbackRate) : 1;
    try { video.playbackRate = 2; } catch { /* ignore */ }
    setHud({ type: 'speed', text: '2x 倍速播放中', subText: '', percent: null });
  }
  function endLongPress() { const video = videoRef.value; if (longPressRate !== null && video) try { video.playbackRate = longPressRate; } catch { /* ignore */ } longPressRate = null; setHud(''); }
  const gestures = createVideoGestures({ stageRef, videoRef, locked, unsupported, mediaFailed, controlsVisible, currentTime, brightness, volume, muted, volumeWritable, onVolumeCommit: commitVolume, setBrightness: (v) => { brightness.value = v; }, seekTo, togglePlay, setHud },
    { onSingleTap, onDoubleTapSeek: flashSeek, onDoubleTapToggle: flashToggle, onLongPressStart: startLongPress, onLongPressEnd: endLongPress });
  function onStagePointerDown(event) { closeMore(); gestures.onStagePointerDown(event); }
  function onStagePointerMove(event) { gestures.onStagePointerMove(event); }
  function onStagePointerUp(event) { gestures.onStagePointerUp(event); }
  function onStageLostPointerCapture(event) { gestures.onLostPointerCapture(event); }
  function onActivity(event) { if (event?.pointerType !== 'touch') autoHide.revealControls(); }
  function onKeydown(event) {
    if (isTypingTarget(typeof document !== 'undefined' ? document.activeElement : null)) return;
    const key = String(event.key || ''), lower = key.toLowerCase();
    if (key === 'Escape') {
      if (moreOpen.value) { closeMore(); consumeEvent(event); return; }
      if (fullscreenActive.value) { consumeEvent(event); if (locked.value) unlockPlayer(); windowApi.toggleFullscreen(); return; }
      if (mini.value) { consumeEvent(event); windowApi.exitMini(); }
      return;
    }
    if (locked.value) return;
    const isSpace = key === ' ' || key === 'Spacebar' || event.code === 'Space';
    if (isSpace || lower === 'k') { consumeEvent(event); togglePlay(); }
    else if (key === 'ArrowLeft') { consumeEvent(event); seekVideo(-5); }
    else if (key === 'ArrowRight') { consumeEvent(event); seekVideo(5); }
    else if (lower === 'j') { consumeEvent(event); seekVideo(-10); }
    else if (lower === 'l') { consumeEvent(event); seekVideo(10); }
    else if (key === 'ArrowUp') { consumeEvent(event); adjustVolume(0.1); }
    else if (key === 'ArrowDown') { consumeEvent(event); adjustVolume(-0.1); }
    else if (lower === 'm') { consumeEvent(event); toggleMute(); }
    else if (lower === 'f') { consumeEvent(event); windowApi.toggleFullscreen(); }
    else if (key === ',' || key === '.') {
      const video = videoRef.value;
      if (video && video.paused) { consumeEvent(event); stepVideoFrame(video, key === ',' ? -1 : 1); }
    }
  }
  watch(playing, (isPlay) => {
    const video = videoRef.value;
    if (isPlay) { wantPlay = true; autoHide.scheduleHide(900); return; }
    if (!pendingAutoPlay && !abortedPlay && !(video && video.seeking) && !buffering.value) wantPlay = false;
    autoHide.revealControls();
  });
  function stepSibling(delta) {
    const list = props.siblings || [], index = props.siblingIndex;
    if (list.length < 2 || index < 0) return;
    emit('select-entry', list[(index + delta + list.length) % list.length]);
  }
  function bindMediaStats(el) {
    try { if (typeof unbindMediaStats === 'function') unbindMediaStats(); } catch { /* ignore */ }
    unbindMediaStats = () => {}; if (!el || typeof el.addEventListener !== 'function') return;
    const onWaiting = () => { waitingCount += 1; }, onStalled = () => { stalledCount += 1; };
    const onWebkitBeginFs = () => { nativeFullscreen.value = true; cssFullscreen.value = false; nextTick(refreshStageBox); };
    const onWebkitEndFs = () => { nativeFullscreen.value = false; cssFullscreen.value = false; nextTick(refreshStageBox); };
    el.addEventListener('waiting', onWaiting); el.addEventListener('stalled', onStalled); el.addEventListener('webkitbeginfullscreen', onWebkitBeginFs); el.addEventListener('webkitendfullscreen', onWebkitEndFs);
    unbindMediaStats = () => { if (typeof el.removeEventListener === 'function') { el.removeEventListener('waiting', onWaiting); el.removeEventListener('stalled', onStalled); el.removeEventListener('webkitbeginfullscreen', onWebkitBeginFs); el.removeEventListener('webkitendfullscreen', onWebkitEndFs); } };
  }
  watch(videoRef, (el) => { bindMediaStats(el); try { if (typeof unbindPip === 'function') unbindPip(); } catch { /* ignore */ } unbindPip = (el ? windowApi.bindPipEvents(el) : null) || (() => {}); });
  const addFns = (fn) => { if (typeof window !== 'undefined') { window.addEventListener('keydown', onKeydown, true); window.addEventListener('resize', refreshStageBox); } if (typeof document !== 'undefined') { document.addEventListener('fullscreenchange', windowApi.syncFullscreen); document.addEventListener('webkitfullscreenchange', windowApi.syncFullscreen); } };
  onMounted(() => {
    addFns(); if (typeof ResizeObserver === 'function' && stageRef.value) { stageObserver = new ResizeObserver(refreshStageBox); stageObserver.observe(stageRef.value); }
    nextTick(() => { bindMediaStats(videoRef.value); try { if (typeof unbindPip === 'function') unbindPip(); } catch { /* ignore */ } unbindPip = (videoRef.value ? windowApi.bindPipEvents(videoRef.value) : null) || (() => {}); refreshStageBox(); });
  });
  onBeforeUnmount(() => {
    persistProgress(true); releaseVideo(); if (typeof window !== 'undefined') { window.removeEventListener('keydown', onKeydown, true); window.removeEventListener('resize', refreshStageBox); }
    if (typeof document !== 'undefined') { document.removeEventListener('fullscreenchange', windowApi.syncFullscreen); document.removeEventListener('webkitfullscreenchange', windowApi.syncFullscreen); }
    if (stageObserver) { stageObserver.disconnect(); stageObserver = null; }
    if (restoreTimer) { clearTimeout(restoreTimer); restoreTimer = 0; } if (hudTimer) { clearTimeout(hudTimer); hudTimer = 0; }
    clearPlayLock(); stopDiagnostics();
    try { if (typeof unbindMediaStats === 'function') unbindMediaStats(); } catch { /* ignore */ }
    try { if (typeof unbindPip === 'function') unbindPip(); } catch { /* ignore */ }
    windowApi.cleanupOnUnmount?.(); autoHide.cleanup(); seekScheduler.cancel(); gestures.cancel();
  });

  return {
    rootRef, stageRef, videoRef, progressElRef, probe, forceAttempt, mediaFailed, errorMessage, buffering, playing, duration, currentTime,
    muted, volume, volumeWritable, brightness, playbackRate, playbackRates: PLAYBACK_RATES, locked, mini, cssFullscreen, nativeFullscreen, pipActive: windowApi.pip,
    orientationMode, rotationDeg, playMode, playModeMeta, videoFit, videoFitMeta, videoFitClass, hud, restoredNotice, miniStyle,
    unsupported, fullscreenActive, rootClass, stageClass, rotatedVideoStyle, formatPlaybackTime, mediaKey, moreOpen, showDiagnostics,
    showShortcuts, diagnosticsText, scrubTime, dragging, hoverPct, hoverTime, bufferedRanges, bufferedStyle, displayTime, progressPct,
    progressVars, volumePercent, controlsVisible, unlockVisible, flashState, onLoadedMetadata, onDurationChange, onTimeUpdate, onPlay,
    onPlaying, onPause, onEnded, onVideoReady, onBufferingStart, onProgress, onSeeked, onMediaError, onVolumeChange, onRateChange,
    togglePlay, seekTo, onSeekInput, onVolumeInput, toggleMute, toggleLock, unlockPlayer, revealUnlock, triggerFlash: autoHide.triggerFlash, toggleMore,
    closeMore, onStageClick, onControlsEnter, onControlsLeave, onControlsClickCapture, onRootLeave, onProgressDown, onProgressMove, onProgressUp, onProgressLeave, externalOpen, externalLinks, toggleExternalMenu, copyMediaUrl, openExternalPlayer, openSystemPlayer, enterNativeVideoFullscreen: () => windowApi.enterNativeVideoFullscreen(videoRef.value),
    togglePictureInPicture, toggleDiagnostics, copyDiagnostics, toggleShortcuts, cyclePlaybackRate, rotateVideo, cyclePlayMode, cycleVideoFit,
    takeScreenshot, reloadAtCurrentTime, skipNextRestore, resetPlaybackClock, resetMedia, onActivity, toggleFullscreen: () => windowApi.toggleFullscreen(), toggleMini: windowApi.toggleMini,
    onMiniPointerDown: windowApi.onMiniPointerDown, toggleOrientation: rotateVideo, onStagePointerDown, onStagePointerMove,
    onStagePointerUp, onStageLostPointerCapture, stepSibling, emitDownload: () => emit('download'), }; }
