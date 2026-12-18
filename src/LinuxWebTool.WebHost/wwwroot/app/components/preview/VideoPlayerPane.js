import { defineComponent } from 'vue';
import AppIcon from '../AppIcon.js';
import { useVideoPlayer } from './videoPlayerController.js';

export default defineComponent({
  name: 'VideoPlayerPane',
  components: { AppIcon },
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
    return useVideoPlayer(props, emit);
  },
  template: `
    <div ref="rootRef" :class="[rootClass, playing ? 'is-playing' : '']" :style="miniStyle" :data-testid="mini ? 'video-mini-window' : 'video-player'" :data-video-mini="mini ? 'true' : undefined" :data-video-locked="locked ? 'true' : undefined" @pointermove="onActivity($event)" @pointerleave="onRootLeave($event)">
      <div v-if="mini" class="flex items-center justify-between gap-2 px-2 py-1.5 bg-surface-2 border-b border-line-subtle select-none" :class="locked ? 'cursor-default touch-auto' : 'cursor-grab touch-none'" data-testid="video-mini-handle" @pointerdown="!locked && onMiniPointerDown($event)">
        <span class="min-w-0 truncate text-xs text-fg-secondary">{{ fileName || '视频' }}</span>
        <button v-if="!locked" type="button" class="btn btn-xs hit-target" data-testid="video-mini-restore" aria-label="还原小窗" title="还原小窗" @pointerdown.stop @click="toggleMini()">还原</button>
      </div>
      <div ref="stageRef" :class="stageClass" @pointerdown="onStagePointerDown($event)" @pointermove="onStagePointerMove($event)" @pointerup="onStagePointerUp($event)" @pointercancel="onStagePointerUp($event)" @lostpointercapture="onStageLostPointerCapture($event)">
        <video v-if="!unsupported" ref="videoRef" :key="mediaKey" :src="mediaUrl" preload="metadata" playsinline webkit-playsinline :loop="playMode === 'loop-one'" :class="['w-full h-full bg-surface-0', videoFitClass]" :style="rotatedVideoStyle" :aria-label="fileName || '视频播放器'" @loadedmetadata="onLoadedMetadata($event)" @durationchange="onDurationChange($event)" @timeupdate="onTimeUpdate($event)" @loadeddata="onVideoReady($event)" @canplay="onVideoReady($event)" @canplaythrough="onVideoReady($event)" @playing="onPlaying()" @play="onPlay()" @pause="onPause()" @ended="onEnded()" @waiting="onBufferingStart()" @stalled="onBufferingStart()" @seeked="onSeeked($event)" @progress="onProgress($event)" @volumechange="onVolumeChange($event)" @error="onMediaError($event)"></video>
        <div v-if="unsupported" class="absolute inset-0 flex flex-col items-center justify-center gap-2 p-4 text-center text-xs text-fg-secondary" data-testid="video-unsupported">
          <AppIcon name="alert" :size="20" class="text-warning" />
          <p class="max-w-md">{{ probe.message }}</p>
          <p v-if="probe.label" class="text-fg-muted">检测格式：{{ probe.label }}（{{ probe.ext || '未知' }}）</p>
          <div class="flex flex-wrap items-center justify-center gap-2">
            <button type="button" class="btn btn-xs btn-primary hit-target" @click="emitDownload()"><AppIcon name="download" :size="14" /><span>下载原文件</span></button>
            <button type="button" class="btn btn-xs hit-target" data-testid="video-transcode" @click="$emit('transcode')"><AppIcon name="film" :size="14" /><span>前往转码</span></button>
            <button type="button" class="btn btn-xs hit-target" @click="forceAttempt = true">仍尝试播放</button>
          </div>
        </div>
        <div v-if="mediaFailed && !unsupported" class="absolute inset-0 flex flex-col items-center justify-center gap-2 p-4 text-center text-xs text-fg-secondary" data-testid="video-failed">
          <AppIcon name="alert" :size="20" class="text-danger" />
          <p class="max-w-md">{{ errorMessage }}</p>
          <div class="flex flex-wrap items-center justify-center gap-2">
            <button type="button" class="btn btn-xs btn-primary hit-target" @click="emitDownload()"><AppIcon name="download" :size="14" /><span>下载原文件</span></button>
            <button type="button" class="btn btn-xs hit-target" data-testid="video-transcode-failed" @click="$emit('transcode')"><AppIcon name="film" :size="14" /><span>前往转码</span></button>
          </div>
        </div>
        <div v-if="!playing && !mediaFailed && !unsupported && !locked && !flashState.visible" class="absolute inset-0 flex items-center justify-center pointer-events-none" data-no-tap>
          <button type="button" class="lwt-vp-play-ring lwt-vp-big-play pointer-events-auto" data-testid="video-play-ring" aria-label="播放" title="播放" @pointerdown.stop @click="togglePlay()"><AppIcon name="play" :size="24" /></button>
        </div>
        <button v-if="siblingTotal > 1 && !mini && !locked" type="button" class="lwt-vp-nav-btn lwt-vp-nav-prev" aria-label="上一个视频" title="上一个视频" @pointerdown.stop @click.stop="stepSibling(-1)"><AppIcon name="chevron-left" :size="20" /></button>
        <button v-if="siblingTotal > 1 && !mini && !locked" type="button" class="lwt-vp-nav-btn lwt-vp-nav-next" aria-label="下一个视频" title="下一个视频" @pointerdown.stop @click.stop="stepSibling(1)"><AppIcon name="chevron-right" :size="20" /></button>
        <div v-if="hud" class="absolute z-30 pointer-events-none flex flex-col items-center gap-1.5 rounded-xl border border-line-strong bg-surface-0/85 px-3.5 py-2 text-xs text-fg-primary shadow-lg" :class="hud.type === 'speed' ? 'top-3 left-1/2 -translate-x-1/2' : 'top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 min-w-[9.5rem]'" data-testid="video-gesture-hud">
          <div class="flex items-center gap-1.5 font-medium tabular-nums">
            <AppIcon v-if="hud.type === 'brightness'" name="bulb" :size="15" class="text-warning" />
            <AppIcon v-else-if="hud.type === 'volume'" name="volume" :size="15" class="text-action-soft" />
            <AppIcon v-else-if="hud.type === 'speed'" name="play" :size="13" class="text-action-soft" />
            <span>{{ hud.text }}</span>
            <span v-if="hud.subText" class="text-action-soft">{{ hud.subText }}</span>
          </div>
          <div v-if="typeof hud.percent === 'number'" class="w-full h-1 rounded-full bg-surface-3 overflow-hidden">
            <div class="h-full rounded-full bg-action" :style="{ width: Math.min(100, Math.max(0, hud.percent)) + '%' }"></div>
          </div>
        </div>
        <div v-if="buffering && !mediaFailed && !unsupported" class="absolute top-3 right-3 z-20 badge bg-surface-2/90 border-line-strong text-fg-secondary">缓冲中…</div>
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
      <div v-if="!unsupported" class="lwt-vp-controls" @pointerdown.stop="onActivity()" @click.capture="onControlsClickCapture($event)" @pointerenter="onControlsEnter($event)" @pointerleave="onControlsLeave($event)">
        <div ref="progressElRef" class="lwt-vp-progress" :class="dragging ? 'is-dragging' : ''" role="slider" tabindex="0" aria-label="播放进度" :aria-valuemin="0" :aria-valuemax="duration || 0" :aria-valuenow="Math.round(displayTime)" @pointerdown="onProgressDown($event)" @pointermove="onProgressMove($event)" @pointerup="onProgressUp($event)" @pointercancel="onProgressUp($event)" @pointerleave="onProgressLeave()">
          <span v-for="(r, i) in bufferedRanges" :key="i" class="lwt-vp-progress-buffered" :style="bufferedStyle(r)"></span>
          <span class="lwt-vp-progress-played"></span>
          <span class="lwt-vp-progress-thumb"></span>
          <span v-if="hoverPct !== null" class="lwt-vp-progress-tooltip" :style="{ '--vp-tooltip-x': hoverPct + '%' }">{{ formatPlaybackTime(hoverTime) }}</span>
        </div>
        <div class="flex items-center gap-2 w-full min-w-0">
          <button type="button" class="lwt-vp-iconbtn hit-target" :disabled="locked" :aria-label="playing ? '暂停' : '播放'" :title="playing ? '暂停' : '播放'" @click="togglePlay()"><AppIcon :name="playing ? 'pause' : 'play'" :size="16" /></button>
          <div class="lwt-vp-volume-wrap">
            <button type="button" class="lwt-vp-iconbtn hit-target" :disabled="locked" :aria-label="muted ? '取消静音' : '静音'" :title="muted ? '取消静音' : '静音'" @click="toggleMute()"><AppIcon :name="muted ? 'volumeX' : 'volume'" :size="16" /></button>
            <input type="range" class="lwt-vp-volume-slider" min="0" max="100" step="1" :value="volumePercent" :style="{ '--vp-vol': volumePercent + '%' }" :disabled="locked" aria-label="音量" @input="onVolumeInput($event)" />
          </div>
          <span class="shrink-0 text-fg-muted tabular-nums">{{ formatPlaybackTime(displayTime) }} / {{ formatPlaybackTime(duration) }}</span>
          <span class="flex-1"></span>
          <span v-if="!mini && siblingTotal > 1" class="text-fg-muted shrink-0 tabular-nums">{{ siblingIndex >= 0 ? siblingIndex + 1 : 0 }}/{{ siblingTotal }}</span>
          <button type="button" class="lwt-vp-textbtn hit-target tabular-nums" :disabled="locked" aria-label="切换倍速" :title="'倍速 ' + playbackRate + 'x'" @click="cyclePlaybackRate()">{{ playbackRate }}x</button>
          <div class="relative">
            <button type="button" class="lwt-vp-iconbtn hit-target" :disabled="locked" aria-label="更多操作" title="更多操作" :aria-expanded="moreOpen ? 'true' : 'false'" @pointerdown.stop @click.stop="toggleMore()"><AppIcon name="more" :size="16" /></button>
            <div v-if="moreOpen" class="lwt-vp-more-menu" role="menu" @pointerdown.stop @click.stop>
              <template v-if="!externalOpen">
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
      <div v-if="locked" class="lwt-vp-lock-layer" data-testid="video-lock-overlay" data-video-locked="true" @pointerdown.stop @click="revealUnlock()">
        <button type="button" class="lwt-vp-unlock-pill" :class="unlockVisible ? 'is-visible' : ''" aria-label="解锁播放器" title="解锁播放器" @pointerdown.stop @click.stop="unlockPlayer()"><AppIcon name="unlock" :size="16" /><span>点击解锁</span></button>
      </div>
    </div>
  `,
});
