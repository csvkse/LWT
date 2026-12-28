import { computed, defineComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import AppIcon from '../AppIcon.js';
import VideoPlaylistDrawer from './VideoPlaylistDrawer.js';
import { useVideoPlayer } from './videoPlayerController.js';
import { collectBufferedRanges, computeBufferAhead } from './videoPlayerCore.js';
import { createStallWatchdog } from './videoPlayerStallGuard.js';
import { bindDoubleTapZoomGuard } from './videoPlayerGestures.js';
import { fetchHlsDiagnostics, fetchMediaTracks, fetchMediaSubtitle, formatHlsDiagnostics, shiftWebVtt } from './videoMediaDiagnostics.js';
import { useVideoHls } from './videoHlsClient.js';

export default defineComponent({
  name: 'VideoPlayerPane',
  components: { AppIcon, VideoPlaylistDrawer },
  props: {
    filePath: { type: String, default: '' },
    fileName: { type: String, default: '' },
    target: { type: String, default: 'container' },
    mediaUrl: { type: String, default: '' },
    siblings: { type: Array, default: () => [] },
    siblingIndex: { type: Number, default: -1 },
    siblingTotal: { type: Number, default: 0 },
    isFullscreen: { type: Boolean, default: false },
  },
  emits: ['download', 'select-entry', 'transcode'],
  setup(props, { emit }) {
    const player = useVideoPlayer(props, emit);
    const playlistOpen = ref(false);
    const playlistBtnRef = ref(null);
    const stallState = ref({ status: 'ok', stalledSeconds: 0, message: '', hint: '', isHighResWebm: false, recommendExternal: false, dismissed: false });
    const primaryExternalPlayer = computed(() => {
      const links = player.externalLinks.value?.platformLinks || [];
      return links.length ? links[0] : null;
    });
    const showStallBanner = computed(() => (
      !player.mini.value
      && !player.locked.value
      && !player.unsupported.value
      && !player.mediaFailed.value
      && !stallState.value.dismissed
      && (stallState.value.status === 'decode-stall' || stallState.value.status === 'network-stall')
    ));
    const stallWatchdog = createStallWatchdog({
      intervalMs: 1000,
      getSnapshot: () => {
        const video = player.videoRef.value;
        if (!video) return null;
        return {
          currentTime: video.currentTime,
          paused: Boolean(video.paused) && !player.playing.value,
          ended: Boolean(video.ended),
          seeking: Boolean(video.seeking),
          failed: player.mediaFailed.value,
          unsupported: player.unsupported.value && !hlsActive.value,
          readyState: video.readyState,
          buffering: player.buffering.value,
          bufferAhead: computeBufferAhead(video, Number(video.currentTime)),
          videoWidth: video.videoWidth,
          videoHeight: video.videoHeight,
          ext: player.probe.value?.ext || '',
        };
      },
      onChange: (next) => { stallState.value = next; },
    });
    const hls = useVideoHls({ props, player, onResetStall: () => stallWatchdog.reset() });
    const { hlsActive, hlsSessionId, hlsLoading, hlsPhaseLabel, hlsRequestMs, hlsPopupBusy, hlsOriginalPlaying, effectiveDisplayTime, exitHlsMode, enterHlsMode, cancelHlsRequest } = hls;
    function reloadFromStall() {
      stallWatchdog.reset();
      if (hlsActive.value) enterHlsMode(effectiveDisplayTime.value);
      else player.reloadAtCurrentTime();
    }
    function dismissStallBanner() {
      stallWatchdog.dismiss();
    }
    function togglePlaylist() {
      if (player.locked.value || player.mini.value || props.siblingTotal <= 1) return;
      if (!playlistOpen.value) player.closeMore();
      playlistOpen.value = !playlistOpen.value;
    }
    function closePlaylist(restoreFocus = true) {
      if (!playlistOpen.value) return;
      playlistOpen.value = false;
      if (restoreFocus) {
        nextTick(() => {
          const btn = playlistBtnRef.value;
          if (btn && typeof btn.focus === 'function') btn.focus();
        });
      }
    }
    function selectPlaylistEntry(entry) {
      emit('select-entry', entry);
    }
    watch(() => [player.locked.value, player.mini.value, props.siblingTotal], ([isLocked, isMini, total]) => {
      if (isLocked || isMini || total <= 1) playlistOpen.value = false;
    });
    watch(() => [props.filePath, props.target], () => {
      stallWatchdog.reset();
      if (hlsActive.value || hlsSessionId.value) exitHlsMode({ restoreOriginal: false });
    });
    // 流畅播放（HLS）仅允许用户手动触发，禁止在 unsupported/mediaFailed 时自动启动转码会话。
    let unbindZoomGuard = () => {};
    watch(() => player.stageRef.value, (el) => {
      unbindZoomGuard();
      unbindZoomGuard = el ? bindDoubleTapZoomGuard(el) : () => {};
    });
    onMounted(() => {
      stallWatchdog.start();
      if (player.stageRef.value) unbindZoomGuard = bindDoubleTapZoomGuard(player.stageRef.value);
    });
    onBeforeUnmount(() => {
      unbindZoomGuard();
      stallWatchdog.cleanup();
      exitHlsMode({ restoreOriginal: false });
    });
    // Direct playback bypasses LWT segment reads. Keep the lease alive only during playback.
    watch(hlsSessionId, (id, _, cleanup) => {
      if (!id) return;
      let lastPosition = -1;
      const timer = setInterval(() => {
        const video = player.videoRef.value;
        if (!video || video.ended || video.currentTime === lastPosition) return;
        lastPosition = video.currentTime;
        fetchHlsDiagnostics(id, true).catch(() => {});
      }, 15000);
      cleanup(() => clearInterval(timer));
    });
    const diagnostic = ref(null);
    watch([player.showDiagnostics, hlsSessionId], ([open, id], _, cleanup) => {
      diagnostic.value = null;
      if (!open || !id) return;
      let disposed = false, timer;
      cleanup(() => { disposed = true; clearTimeout(timer); });
      async function refresh() {
        const data = await fetchHlsDiagnostics(id).catch(() => null);
        if (disposed) return;
        diagnostic.value = data;
        timer = setTimeout(refresh, 2500);
      }
      refresh();
    }, { immediate: true });
    const tracks = ref(null), subtitle = ref(-1), trackError = ref('');
    const source = computed(() => ({ path: props.filePath, target: props.target || 'container' }));
    watch(source, (file) => {
      tracks.value = null;
      subtitle.value = -1;
      trackError.value = '';
      hls.hlsAudioIndex.value = -1;
      hls.refreshTranscodePrefs?.();
      if (file?.path && hls.defaultPlaybackMode?.value === 'transcode' && !hlsActive.value && !hlsLoading.value) {
        enterHlsMode(0);
      }
    }, { immediate: true });
    watch([player.moreOpen, source], async ([open, file], _, cleanup) => {
      if (!open || !file.path || file.target !== 'container' || tracks.value) return;
      let disposed = false;
      cleanup(() => { disposed = true; });
      const result = await fetchMediaTracks(file).catch(() => null);
      if (!disposed) tracks.value = result;
    });
    const subtitleText = ref('');
    watch([subtitle, source], async ([index, file], _, cleanup) => {
      subtitleText.value = '';
      trackError.value = '';
      if (index < 0) return;
      let disposed = false;
      cleanup(() => { disposed = true; });
      const text = await fetchMediaSubtitle({ ...file, index }).catch(() => '');
      if (disposed) return;
      if (text.trimStart().startsWith('WEBVTT')) subtitleText.value = text;
      else trackError.value = '字幕提取失败，请尝试外部播放器';
    });
    watch([player.videoRef, subtitleText, hls.hlsStartOffset, hlsSessionId, hlsActive],
      ([video, text, offset, id, active], _, cleanup) => {
        if (!video || !text) return;
        const blob = new Blob([shiftWebVtt(text, active ? offset : 0)], { type: 'text/vtt' });
        const track = document.createElement('track');
        track.kind = 'subtitles';
        track.label = '内封字幕';
        track.src = URL.createObjectURL(blob);
        video.appendChild(track);
        track.track.mode = 'showing';
        cleanup(() => { track.remove(); URL.revokeObjectURL(track.src); });
      }, { flush: 'post' });
    function selectAudio(event) {
      hls.setAudioIndex(event.target.value);
      if (!hlsActive.value) enterHlsMode(effectiveDisplayTime.value);
    }
    const fullDiagnosticsText = computed(() => {
      const base = player.diagnosticsText.value || '';
      const lines = [
        '--- HLS / 远程转码状态 ---',
        `HLS 模式: ${hlsActive.value ? '已启用' : '未启用（原生直连）'}`,
        `转码模式: ${hls.hlsMode.value || '—'} · 清晰档: ${hls.hlsProfile.value || '—'}`,
        `会话 ID: ${hlsSessionId.value || '—'}`,
        `允许切片/转码: ${hls.transcodeEnabled.value ? '已开启' : '未开启'}`,
      ];
      if (hlsActive.value) lines.push(formatHlsDiagnostics(diagnostic.value, {
        bufferAhead: computeBufferAhead(player.videoRef.value, player.videoRef.value?.currentTime || 0),
        seekMs: hls.hlsSeekMs.value,
        playbackRoute: hls.hlsPlaybackRoute?.value || '',
        playbackFallbackReason: hls.hlsPlaybackFallbackReason?.value || '',
      }));
      return base ? `${base}\n\n${lines.join('\n')}` : lines.join('\n');
    });
    const effectiveBufferedRanges = computed(() => {
      const base = player.bufferedRanges.value;
      if (!hlsActive.value) return base;
      const total = Number(hls.effectiveDuration.value) || 0;
      return total > 0 ? collectBufferedRanges(player.videoRef.value, { offsetSec: hls.hlsStartOffset.value, totalDurationSec: total }) : [];
    });
    return {
      ...player,
      ...hls,
      bufferedRanges: effectiveBufferedRanges,
      diagnosticsText: fullDiagnosticsText,
      tracks, subtitle, selectAudio, trackError,
      copyDiagnostics: () => player.copyDiagnostics(() => fullDiagnosticsText.value),
      playlistOpen,
      playlistBtnRef,
      stallState,
      primaryExternalPlayer,
      showStallBanner,
      reloadFromStall,
      dismissStallBanner,
      togglePlaylist,
      closePlaylist,
      selectPlaylistEntry,
    };
  },
  template: `
    <div ref="rootRef" :class="[rootClass, playing ? 'is-playing' : '']" :style="miniStyle" :data-testid="mini ? 'video-mini-window' : 'video-player'" :data-video-mini="mini ? 'true' : undefined" :data-video-locked="locked ? 'true' : undefined" @dblclick.prevent @pointermove="onActivity($event)" @pointerleave="onRootLeave($event)">
      <div v-if="mini" class="flex items-center justify-between gap-2 px-2 py-1.5 bg-surface-2 border-b border-line-subtle select-none" :class="locked ? 'cursor-default touch-auto' : 'cursor-grab touch-none'" data-testid="video-mini-handle" @pointerdown="!locked && onMiniPointerDown($event)">
        <span class="min-w-0 truncate text-xs text-fg-secondary">{{ fileName || '视频' }}</span>
        <button v-if="!locked" type="button" class="btn btn-xs hit-target" data-testid="video-mini-restore" aria-label="还原小窗" title="还原小窗" @pointerdown.stop @click="toggleMini()">还原</button>
      </div>
      <div ref="stageRef" :class="stageClass" @pointerdown="onStagePointerDown($event)" @pointermove="onStagePointerMove($event)" @pointerup="onStagePointerUp($event)" @pointercancel="onStagePointerUp($event)" @lostpointercapture="onStageLostPointerCapture($event)">
        <video v-if="!unsupported || hlsActive" ref="videoRef" :key="mediaKey" :src="hlsActive ? undefined : mediaUrl" preload="metadata" playsinline webkit-playsinline :loop="playMode === 'loop-one'" :class="['w-full h-full lwt-vp-video', videoFitClass]" :style="rotatedVideoStyle" :aria-label="fileName || '视频播放器'" @loadedmetadata="onLoadedMetadata($event)" @durationchange="onPaneDurationChange($event)" @timeupdate="onPaneTimeUpdate($event)" @loadeddata="onVideoReady($event)" @canplay="onVideoReady($event)" @canplaythrough="onVideoReady($event)" @playing="onPlaying()" @play="onPlay()" @pause="onPause()" @ended="onEnded()" @waiting="onBufferingStart()" @stalled="onBufferingStart()" @seeked="onPaneSeeked($event)" @progress="onProgress($event)" @volumechange="onVolumeChange($event)" @error="onPaneMediaError($event)"></video>
        <div v-if="unsupported && !hlsActive" class="absolute inset-0 flex flex-col items-center justify-center gap-2 p-4 text-center text-xs text-fg-secondary" data-testid="video-unsupported">
          <AppIcon name="alert" :size="20" class="text-warning" />
          <p class="max-w-md">{{ probe.message }}</p>
          <p v-if="probe.label" class="text-fg-muted">检测格式：{{ probe.label }}（{{ probe.ext || '未知' }}）</p>
          <div class="flex flex-wrap items-center justify-center gap-2">
            <button v-if="transcodeEnabled" type="button" class="btn btn-xs btn-primary hit-target" data-testid="video-hls-unsupported" :disabled="hlsLoading" @click="enterHlsMode(0)"><AppIcon name="zap" :size="14" /><span>{{ hlsLoading ? '正在启动流畅流…' : '流畅播放 (HLS)' }}</span></button>
            <button type="button" class="btn btn-xs hit-target" @click="emitDownload()"><AppIcon name="download" :size="14" /><span>下载原文件</span></button>
            <button type="button" class="btn btn-xs hit-target" data-testid="video-transcode" @click="$emit('transcode')"><AppIcon name="film" :size="14" /><span>前往转码</span></button>
            <button type="button" class="btn btn-xs hit-target" @click="forceAttempt = true">仍尝试播放</button>
          </div>
        </div>
        <div v-if="mediaFailed && (!unsupported || hlsActive)" class="absolute inset-0 flex flex-col items-center justify-center gap-2 p-4 text-center text-xs text-fg-secondary" data-testid="video-failed">
          <AppIcon name="alert" :size="20" class="text-danger" />
          <p class="max-w-md">{{ errorMessage }}</p>
          <div class="flex flex-wrap items-center justify-center gap-2">
            <button v-if="transcodeEnabled" type="button" class="btn btn-xs btn-primary hit-target" data-testid="video-hls-failed" :disabled="hlsLoading" @click="enterHlsMode(0)"><AppIcon name="zap" :size="14" /><span>{{ hlsLoading ? '正在启动流畅流…' : '流畅播放 (HLS)' }}</span></button>
            <button type="button" class="btn btn-xs hit-target" @click="emitDownload()"><AppIcon name="download" :size="14" /><span>下载原文件</span></button>
            <button type="button" class="btn btn-xs hit-target" data-testid="video-transcode-failed" @click="$emit('transcode')"><AppIcon name="film" :size="14" /><span>前往转码</span></button>
          </div>
        </div>
        <div v-if="!playing && !mediaFailed && !unsupported && !locked && !flashState.visible" class="absolute inset-0 flex items-center justify-center pointer-events-none" data-no-tap>
          <button type="button" class="lwt-vp-play-ring lwt-vp-big-play pointer-events-auto" data-testid="video-play-ring" aria-label="播放" title="播放" @pointerdown.stop @click="togglePlay()"><AppIcon name="play" :size="24" /></button>
        </div>
        <button v-if="siblingTotal > 1 && !mini && !locked" type="button" class="lwt-vp-nav-btn lwt-vp-nav-prev" aria-label="上一个视频" title="上一个视频" @pointerdown.stop @click.stop="stepSibling(-1)"><AppIcon name="chevron-left" :size="20" /></button>
        <button v-if="siblingTotal > 1 && !mini && !locked" type="button" class="lwt-vp-nav-btn lwt-vp-nav-next" aria-label="下一个视频" title="下一个视频" @pointerdown.stop @click.stop="stepSibling(1)"><AppIcon name="chevron-right" :size="20" /></button>
        <div v-if="hud" class="lwt-vp-hud" :class="hud.type === 'speed' ? 'is-speed' : 'is-center'" data-testid="video-gesture-hud">
          <div class="flex items-center justify-center gap-1.5 font-medium tabular-nums whitespace-nowrap">
            <AppIcon v-if="hud.type === 'brightness'" name="bulb" :size="15" class="text-warning shrink-0" />
            <AppIcon v-else-if="hud.type === 'volume'" name="volume" :size="15" class="lwt-vp-hud-accent shrink-0" />
            <AppIcon v-else-if="hud.type === 'speed'" name="play" :size="13" class="lwt-vp-hud-accent shrink-0" />
            <span>{{ hud.text }}</span>
            <span v-if="hud.subText && typeof hud.percent === 'number'" class="lwt-vp-hud-accent">{{ hud.subText }}</span>
          </div>
          <div v-if="hud.subText && typeof hud.percent !== 'number'" class="lwt-vp-hud-sub whitespace-nowrap">{{ hud.subText }}</div>
          <div v-if="typeof hud.percent === 'number'" class="w-full h-1 rounded-full lwt-vp-hud-track overflow-hidden">
            <div class="h-full rounded-full bg-action" :style="{ width: Math.min(100, Math.max(0, hud.percent)) + '%' }"></div>
          </div>
        </div>
        <div v-if="showStallBanner" class="lwt-vp-stall-banner" data-testid="video-stall-banner" role="status" aria-live="polite" @pointerdown.stop @click.stop>
          <div class="flex items-start gap-2 min-w-0">
            <AppIcon name="alert" :size="15" class="text-warning shrink-0 mt-0.5" />
            <div class="min-w-0 flex-1">
              <div class="font-medium text-fg-primary leading-snug">{{ stallState.message }}</div>
              <div v-if="stallState.hint" class="text-fg-secondary leading-snug mt-0.5">{{ stallState.hint }}</div>
            </div>
            <button type="button" class="lwt-vp-stall-close hit-target" aria-label="关闭卡顿提示" title="关闭提示" @click="dismissStallBanner()"><AppIcon name="close" :size="14" /></button>
          </div>
          <div class="flex flex-wrap items-center gap-1.5 mt-2">
            <button v-if="!hlsActive && showStallHls" type="button" class="btn btn-xs btn-primary hit-target" data-testid="video-stall-hls" :disabled="hlsLoading" @click="enterHlsMode(effectiveDisplayTime)"><AppIcon name="zap" :size="13" /><span>{{ hlsLoading ? '启动流畅中…' : '切换流畅模式' }}</span></button>
            <button type="button" class="btn btn-xs hit-target" data-testid="video-stall-reload" @click="reloadFromStall()"><AppIcon name="refresh" :size="13" /><span>重载续播</span></button>
            <button v-if="primaryExternalPlayer" type="button" class="btn btn-xs hit-target" data-testid="video-stall-external" @click="openExternalPlayer(primaryExternalPlayer.url)"><AppIcon name="external" :size="13" /><span>{{ primaryExternalPlayer.label }} 播放</span></button>
            <button type="button" class="btn btn-xs hit-target" data-testid="video-stall-transcode" @click="$emit('transcode')"><AppIcon name="film" :size="13" /><span>转码 MP4</span></button>
          </div>
        </div>
        <div v-if="hlsLoading && !showStallBanner" class="absolute top-3 right-3 z-20 inline-flex items-center gap-1.5 badge bg-surface-2/90 border-line-strong text-fg-secondary" data-testid="video-hls-progress" role="status" aria-live="polite"><span class="lwt-vp-spinner" aria-hidden="true"></span><span>{{ hlsOriginalPlaying ? '原画播放中，正在切换 · ' : '' }}{{ hlsPhaseLabel || '等待会话' }}{{ hlsRequestMs > 0 ? ' · ' + hlsRequestMs + 's' : '' }}</span><button type="button" class="lwt-vp-textbtn hit-target" data-testid="video-hls-cancel" @pointerdown.stop @click.stop="cancelHlsRequest()">取消</button></div>
        <div v-if="(buffering || hlsLoading) && !hlsLoading && !showStallBanner && !mediaFailed && (!unsupported || hlsActive)" class="absolute top-3 right-3 z-20 inline-flex items-center gap-1.5 badge bg-surface-2/90 border-line-strong text-fg-secondary"><span class="lwt-vp-spinner" aria-hidden="true"></span><span>缓冲中…</span></div>
        <div v-if="restoredNotice" class="absolute bottom-3 left-1/2 -translate-x-1/2 z-30 badge bg-surface-2/90 border-line-strong text-fg-secondary pointer-events-none" data-testid="video-restored">{{ restoredNotice }}</div>
        <div class="lwt-vp-flash" :class="flashState.visible ? 'is-visible' : ''" data-testid="video-flash" aria-hidden="true">
          <AppIcon :name="flashState.icon || 'play'" :size="24" />
          <span v-if="flashState.label" class="lwt-vp-flash-label">{{ flashState.label }}</span>
        </div>
      </div>
      <div v-if="showDiagnostics" class="lwt-vp-diag-panel" data-testid="video-diag-panel">
        <button type="button" class="lwt-vp-diag-copy" aria-label="复制诊断信息" title="复制诊断信息" @click.stop="copyDiagnostics()"><AppIcon name="copy" :size="12" /><span>复制</span></button>
        <button type="button" class="lwt-vp-diag-close" aria-label="关闭诊断面板" title="关闭诊断面板" @click.stop="toggleDiagnostics()"><AppIcon name="close" :size="14" /></button>
        <span class="lwt-vp-diag-text">{{ diagnosticsText }}</span>
      </div>
      <div v-if="showShortcuts" class="lwt-vp-diag-panel" data-testid="video-shortcuts-panel">空格/K 播放暂停 · ←/→ 5s · J/L 10s · , / . 逐帧 · ↑/↓ 音量 · M 静音 · F 全屏 · Esc 退出
        <button type="button" class="lwt-vp-diag-close" aria-label="关闭快捷键说明" title="关闭快捷键说明" @click.stop="toggleShortcuts()"><AppIcon name="close" :size="14" /></button>
      </div>
      <div v-if="!unsupported || hlsActive" class="lwt-vp-controls" @pointerdown.stop="onActivity()" @click.capture="onControlsClickCapture($event)" @pointerenter="onControlsEnter($event)" @pointerleave="onControlsLeave($event)">
        <div ref="progressElRef" class="lwt-vp-progress" :class="(dragging || hlsDragging) ? 'is-dragging' : ''" :style="effectiveProgressVars" role="slider" tabindex="0" aria-label="播放进度" :aria-valuemin="0" :aria-valuemax="effectiveDuration || 0" :aria-valuenow="Math.round(effectiveDisplayTime)" @pointerdown="onPaneProgressDown($event)" @pointermove="onPaneProgressMove($event)" @pointerup="onPaneProgressUp($event)" @pointercancel="onPaneProgressUp($event)" @pointerleave="onProgressLeave()">
          <span v-for="(r, i) in bufferedRanges" :key="i" class="lwt-vp-progress-buffered" :style="bufferedStyle(r)"></span>
          <span class="lwt-vp-progress-played"></span>
          <span class="lwt-vp-progress-thumb"></span>
          <span v-if="hoverPct !== null" class="lwt-vp-progress-tooltip" :style="{ '--vp-tooltip-x': hoverPct + '%' }">{{ formatPlaybackTime(hoverTime) }}</span>
        </div>
        <div class="flex items-center gap-1 sm:gap-2 w-full min-w-0">
          <button type="button" class="lwt-vp-iconbtn hit-target shrink-0" :disabled="locked" :aria-label="playing ? '暂停' : '播放'" :title="playing ? '暂停' : '播放'" @click="togglePlay()"><AppIcon :name="playing ? 'pause' : 'play'" :size="16" /></button>
          <div class="lwt-vp-volume-wrap">
            <button type="button" class="lwt-vp-iconbtn hit-target" :disabled="locked" :aria-label="muted ? '取消静音' : '静音'" :title="muted ? '取消静音' : '静音'" @click="toggleMute()"><AppIcon :name="muted ? 'volumeX' : 'volume'" :size="16" /></button>
            <input type="range" class="lwt-vp-volume-slider" min="0" max="100" step="1" :value="volumePercent" :style="{ '--vp-vol': volumePercent + '%' }" :disabled="locked || !volumeWritable" :title="volumeWritable ? '音量 ' + volumePercent + '%' : '当前设备仅支持系统音量键调节'" aria-label="音量" @input="onVolumeInput($event)" />
          </div>
          <span class="lwt-vp-time shrink-0 tabular-nums whitespace-nowrap">{{ formatPlaybackTime(effectiveDisplayTime) }} / {{ formatPlaybackTime(effectiveDuration) }}</span>
          <span class="flex-1 min-w-0"></span>
          <button ref="playlistBtnRef" v-if="!mini && siblingTotal > 1" type="button" class="lwt-vp-textbtn lwt-vp-playlist-btn hit-target shrink-0 tabular-nums" :class="playlistOpen ? 'is-active' : ''" :disabled="locked" :aria-expanded="playlistOpen ? 'true' : 'false'" aria-controls="video-playlist-drawer" aria-label="打开播放列表" title="播放列表 / 选集" data-testid="video-playlist-toggle" @pointerdown.stop @click.stop="togglePlaylist()"><AppIcon name="listOrdered" :size="15" /><span>{{ siblingIndex >= 0 ? siblingIndex + 1 : 0 }}/{{ siblingTotal }}</span></button>
          <button v-if="!mini && transcodeEnabled" type="button" class="lwt-vp-textbtn lwt-vp-quality-btn hit-target shrink-0" :class="hlsActive ? 'is-active' : ''" :disabled="locked || hlsLoading" :aria-label="hlsActive ? '当前流畅模式，点击切回原画' : '切换为流畅模式 (HLS 快跳)'" :title="hlsActive ? '流畅 HLS（' + (hlsMode === 'remux' ? '无损重封装' : (hlsMode === 'remux-audio' ? '视频无损+音频转AAC' : '实时转码')) + '），点击切回原画' : '开启流畅模式 (HLS 秒级快跳)'" data-testid="video-quality-toggle" @click="toggleSmoothMode()">{{ hlsLoading ? '…' : (hlsActive ? '流畅' : '原画') }}</button>
          <button type="button" class="lwt-vp-textbtn hit-target tabular-nums" :disabled="locked" aria-label="切换倍速" :title="'倍速 ' + playbackRate + 'x'" @click="cyclePlaybackRate()">{{ playbackRate }}x</button>
          <div class="relative">
            <button type="button" class="lwt-vp-iconbtn hit-target" :disabled="locked" aria-label="更多操作" title="更多操作" :aria-expanded="moreOpen ? 'true' : 'false'" @pointerdown.stop @click.stop="toggleMore()"><AppIcon name="more" :size="16" /></button>
            <div v-if="moreOpen" class="lwt-vp-more-menu" role="menu" @pointerdown.stop @click.stop>
              <template v-if="!externalOpen">
                <button type="button" class="lwt-vp-more-item sm:hidden" role="menuitem" @pointerdown.stop @click.stop="toggleMute()"><span>{{ muted ? '取消静音' : '静音' }}<template v-if="!volumeWritable"> · 音量用实体键</template></span><AppIcon :name="muted ? 'volumeX' : 'volume'" :size="14" /></button>
                <template v-if="tracks">
                  <label v-if="tracks.audio.length > 1" class="lwt-vp-more-item" @pointerdown.stop @click.stop>
                    音轨
                    <select class="max-w-36 bg-transparent" :value="hlsAudioIndex" :disabled="hlsLoading || !transcodeEnabled" @change="selectAudio($event)">
                      <option value="-1">{{ transcodeEnabled ? '默认音轨' : '请先开启流畅模式' }}</option>
                      <option v-for="a in tracks.audio" :key="a.index" :value="a.index">{{ a.index + 1 }} · {{ a.title || a.language || a.codec }}</option>
                    </select>
                  </label>
                  <label v-if="tracks.subtitles.length" class="lwt-vp-more-item" @pointerdown.stop @click.stop>
                    字幕
                    <select class="max-w-36 bg-transparent" v-model.number="subtitle" @click.stop>
                      <option :value="-1">关闭</option>
                      <option v-for="s in tracks.subtitles" :key="s.index" :value="s.index" :disabled="!s.supported">{{ s.index + 1 }} · {{ s.title || s.language || s.codec }}{{ s.supported ? '' : '（需外部播放器）' }}</option>
                    </select>
                  </label>
                  <span v-if="trackError" role="status">{{ trackError }}</span>
                </template>
                <button v-if="transcodeEnabled || hlsActive" type="button" class="lwt-vp-more-item" :class="hlsActive ? 'is-active' : ''" role="menuitemcheckbox" :aria-checked="hlsActive ? 'true' : 'false'" data-testid="video-more-hls" @pointerdown.stop @click.stop="toggleSmoothMode(); closeMore()"><span>{{ hlsActive ? '切回原画播放' : '流畅模式 (HLS 快跳)' }}</span><AppIcon name="zap" :size="14" /></button>
                <button type="button" class="lwt-vp-more-item" role="menuitem" @pointerdown.stop @click.stop="reloadFromStall(); closeMore()"><span>重载续播</span><AppIcon name="refresh" :size="14" /></button>
                <button type="button" class="lwt-vp-more-item" role="menuitem" @pointerdown.stop @click.stop="rotateVideo()"><span>旋转画面 · {{ rotationDeg }}°</span><AppIcon name="rotateCw" :size="14" /></button>
                <button type="button" class="lwt-vp-more-item" role="menuitem" @pointerdown.stop @click.stop="cyclePlayMode()"><span>播放模式 · {{ playModeMeta.label }}</span><AppIcon :name="playModeMeta.icon" :size="14" /></button>
                <button type="button" class="lwt-vp-more-item" role="menuitem" @pointerdown.stop @click.stop="cycleVideoFit()"><span>画面填充 · {{ videoFitMeta.label }}</span><AppIcon name="expand" :size="14" /></button>
                <button type="button" class="lwt-vp-more-item" role="menuitem" @pointerdown.stop @click.stop="takeScreenshot()"><span>截取当前画面</span><AppIcon name="camera" :size="14" /></button>
                <button type="button" class="lwt-vp-more-item" role="menuitem" @pointerdown.stop @click.stop="toggleLock(); closeMore()"><span>锁定屏幕</span><AppIcon name="lock" :size="14" /></button>
                <button v-if="!mini" type="button" class="lwt-vp-more-item" role="menuitem" @pointerdown.stop @click.stop="toggleMini(); closeMore()"><span>小窗播放</span><AppIcon name="minimize" :size="14" /></button>
                <button type="button" class="lwt-vp-more-item" :class="pipActive ? 'is-active' : ''" role="menuitemcheckbox" :aria-checked="pipActive ? 'true' : 'false'" @pointerdown.stop @click.stop="togglePictureInPicture()"><span>{{ pipActive ? '退出画中画' : '画中画' }}</span><AppIcon name="camera" :size="14" /></button>
                <button type="button" class="lwt-vp-more-item" :class="showDiagnostics ? 'is-active' : ''" role="menuitemcheckbox" :aria-checked="showDiagnostics ? 'true' : 'false'" @pointerdown.stop @click.stop="toggleDiagnostics()"><span>播放诊断</span><AppIcon name="activity" :size="14" /></button>
                <button type="button" class="lwt-vp-more-item" :class="showShortcuts ? 'is-active' : ''" role="menuitem" @pointerdown.stop @click.stop="toggleShortcuts()"><span>快捷键说明</span><AppIcon name="command" :size="14" /></button>
                <div class="lwt-vp-more-sep" role="separator"></div>
                <button type="button" class="lwt-vp-more-item" role="menuitem" @pointerdown.stop @click.stop="toggleExternalMenu()"><span>外部打开</span><AppIcon name="chevron-right" :size="14" /></button>
              </template>
              <template v-else>
                <button type="button" class="lwt-vp-more-item is-active" role="menuitem" @pointerdown.stop @click.stop="toggleExternalMenu()"><AppIcon name="chevron-left" :size="14" /><span>返回菜单</span></button>
                <div class="lwt-vp-more-sep" role="separator"></div>
                <button type="button" class="lwt-vp-more-item" role="menuitem" @pointerdown.stop @click.stop="openSystemPlayer(); closeMore()"><span>系统默认打开</span><AppIcon name="external" :size="14" /></button>
                <button type="button" class="lwt-vp-more-item" role="menuitem" @pointerdown.stop @click.stop="copyMediaUrl(); closeMore()"><span>复制播放直链</span><AppIcon name="copy" :size="14" /></button>
                <div v-if="externalLinks.platformLinks.length" class="lwt-vp-more-sep" role="separator"></div>
                <button v-for="player in externalLinks.platformLinks" :key="player.id" type="button" class="lwt-vp-more-item" role="menuitem" @pointerdown.stop @click.stop="openExternalPlayer(player.url); closeMore()"><span>{{ player.label }}</span><AppIcon name="play" :size="14" /></button>
              </template>
            </div>
          </div>
          <button type="button" class="lwt-vp-iconbtn hit-target" :disabled="locked" :aria-label="fullscreenActive ? '退出全屏' : '全屏'" :title="fullscreenActive ? '退出全屏' : '全屏'" @click="toggleFullscreen()"><AppIcon :name="fullscreenActive ? 'minimize' : 'maximize'" :size="16" /></button>
        </div>
      </div>
      <VideoPlaylistDrawer
        v-if="!mini && siblingTotal > 1"
        :open="playlistOpen"
        :file-path="filePath"
        :target="target"
        :siblings="siblings"
        :sibling-index="siblingIndex"
        :playing="playing"
        :play-mode-meta="playModeMeta"
        :current-progress="{ time: effectiveDisplayTime, duration: effectiveDuration }"
        @close="closePlaylist()"
        @select-entry="selectPlaylistEntry($event)"
        @cycle-play-mode="cyclePlayMode()"
        @step="stepSibling($event)"
      />
      <div v-if="locked" class="lwt-vp-lock-layer" data-testid="video-lock-overlay" data-video-locked="true" @pointerdown.stop @click="revealUnlock()">
        <button type="button" class="lwt-vp-unlock-pill" :class="unlockVisible ? 'is-visible' : ''" aria-label="解锁播放器" title="解锁播放器" @pointerdown.stop @click.stop="unlockPlayer()"><AppIcon name="unlock" :size="16" /><span>点击解锁</span></button>
      </div>
    </div>
  `,
});
