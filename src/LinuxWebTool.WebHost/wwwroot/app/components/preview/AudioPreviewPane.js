// 音频预览面板：P2-6 自定义轻量控制条（播放/进度/时间/音量/倍速/进度记忆/常驻下载）。
import { computed, defineComponent, ref, watch } from 'vue';
import { readUiStorage, writeUiStorage } from '../../api/client.js';
import { toast } from '../../store/toast.js';
import AppIcon from '../AppIcon.js';
import EmptyState from '../EmptyState.js';
import { PLAYBACK_RATES, clampResumeTime, formatPlaybackTime, parseStoredProgress } from './videoPlayerCore.js';

const RATE_KEY = 'lwt.audio.playbackRate';

export default defineComponent({
  name: 'AudioPreviewPane',
  components: { AppIcon, EmptyState },
  props: {
    filePath: { type: String, default: '' },
    fileName: { type: String, default: '' },
    target: { type: String, default: 'container' },
    mediaUrl: { type: String, default: '' },
  },
  emits: ['download'],
  setup(props, { emit }) {
    const audioRef = ref(null);
    const playing = ref(false);
    const duration = ref(0);
    const currentTime = ref(0);
    const volume = ref(1);
    const muted = ref(false);
    const failed = ref(false);
    const errorMessage = ref('');
    const restoredNotice = ref('');
    const storedRate = Number(readUiStorage(RATE_KEY, 1));
    const rate = ref(PLAYBACK_RATES.includes(storedRate) ? storedRate : 1);
    let lastSavedTime = -10;

    const progressKey = computed(() => `lwt.audio.progress:${props.target || 'container'}:${props.filePath || ''}`);
    const volumePercent = computed(() => Math.round((muted.value ? 0 : volume.value) * 100));
    const durationLabel = computed(() => formatPlaybackTime(duration.value));
    const currentLabel = computed(() => formatPlaybackTime(currentTime.value));

    watch(() => props.filePath, () => {
      playing.value = false;
      duration.value = 0;
      currentTime.value = 0;
      failed.value = false;
      errorMessage.value = '';
      restoredNotice.value = '';
      lastSavedTime = -10;
    });

    function persist(timeOverride) {
      const time = Number.isFinite(Number(timeOverride)) ? Number(timeOverride) : currentTime.value;
      if (!Number.isFinite(time) || time < 0) return;
      lastSavedTime = time;
      writeUiStorage(progressKey.value, { time, duration: duration.value, updatedAt: Date.now() });
    }
    function elapsed() {
      const audio = audioRef.value;
      if (!audio) return;
      currentTime.value = Number(audio.currentTime) || 0;
      if (Number.isFinite(audio.duration) && audio.duration > 0) duration.value = audio.duration;
      if (Math.abs(currentTime.value - lastSavedTime) >= 8) persist(currentTime.value);
    }
    function onLoadedMetadata() {
      const audio = audioRef.value;
      if (!audio) return;
      if (Number.isFinite(audio.duration) && audio.duration > 0) duration.value = audio.duration;
      audio.playbackRate = rate.value;
      const saved = parseStoredProgress(readUiStorage(progressKey.value, null));
      const resume = clampResumeTime(saved, duration.value);
      if (resume > 0) {
        try { audio.currentTime = resume; } catch { /* ignore */ }
        currentTime.value = resume;
        restoredNotice.value = `已恢复至 ${formatPlaybackTime(resume)}`;
      }
      lastSavedTime = resume;
    }
    function onDurationChange() {
      const audio = audioRef.value;
      if (audio && Number.isFinite(audio.duration) && audio.duration > 0) duration.value = audio.duration;
    }
    function onPlay() { playing.value = true; failed.value = false; }
    function onPause() { playing.value = false; persist(currentTime.value); }
    function onEnded() { playing.value = false; currentTime.value = duration.value; persist(0); }
    function onSeeked() {
      const audio = audioRef.value;
      if (audio) currentTime.value = Number(audio.currentTime) || 0;
      persist(currentTime.value);
    }
    function onVolumeChange() {
      const audio = audioRef.value;
      if (!audio) return;
      muted.value = Boolean(audio.muted);
      volume.value = Number.isFinite(audio.volume) ? audio.volume : 1;
    }
    function onMediaError() {
      failed.value = true;
      playing.value = false;
      errorMessage.value = '音频解码失败：浏览器可能不支持该音频编码格式，可下载原文件使用本地播放器。';
    }
    async function togglePlay() {
      const audio = audioRef.value;
      if (!audio) return;
      if (audio.paused) {
        try { await audio.play(); } catch (error) {
          if (error && error.name === 'NotAllowedError') return;
          onMediaError();
        }
      } else {
        audio.pause();
      }
    }
    function onSeekInput(event) {
      const audio = audioRef.value;
      const next = Number(event?.target?.value);
      if (!Number.isFinite(next)) return;
      currentTime.value = Math.max(0, Math.min(duration.value || next, next));
      if (audio) {
        try { audio.currentTime = currentTime.value; } catch { /* ignore */ }
      }
    }
    function onSeekCommit() { persist(currentTime.value); }
    function toggleMute() {
      const audio = audioRef.value;
      if (!audio) return;
      audio.muted = !audio.muted;
      onVolumeChange();
    }
    function onVolumeInput(event) {
      const audio = audioRef.value;
      const next = Number(event?.target?.value);
      if (!audio || !Number.isFinite(next)) return;
      audio.volume = Math.max(0, Math.min(1, next / 100));
      if (audio.muted && audio.volume > 0) audio.muted = false;
      onVolumeChange();
    }
    function cycleRate() {
      const index = PLAYBACK_RATES.indexOf(rate.value);
      rate.value = PLAYBACK_RATES[(index + 1 + PLAYBACK_RATES.length) % PLAYBACK_RATES.length];
      writeUiStorage(RATE_KEY, rate.value);
      const audio = audioRef.value;
      if (audio) audio.playbackRate = rate.value;
      toast.success(`倍速 ${rate.value}x`);
    }

    return {
      audioRef, playing, duration, currentTime, muted, rate, failed, errorMessage, restoredNotice,
      volumePercent, durationLabel, currentLabel,
      formatPlaybackTime, elapsed, onLoadedMetadata, onDurationChange, onPlay, onPause, onEnded, onSeeked,
      onVolumeChange, onMediaError, togglePlay, onSeekInput, onSeekCommit, toggleMute, onVolumeInput, cycleRate,
      emitDownload: () => emit('download'),
    };
  },
  template: `
    <div class="w-full h-full min-h-0 flex flex-col items-center justify-center gap-3 p-3 sm:p-5 overflow-auto">
      <audio ref="audioRef" :key="filePath" :src="mediaUrl" preload="metadata" class="hidden" @loadedmetadata="onLoadedMetadata()" @durationchange="onDurationChange()" @timeupdate="elapsed()" @play="onPlay()" @pause="onPause()" @ended="onEnded()" @seeked="onSeeked()" @volumechange="onVolumeChange()" @error="onMediaError()"></audio>
      <div class="preview-toolbar w-full max-w-xl justify-between text-xs">
        <span class="min-w-0 truncate text-fg-secondary">{{ fileName || '音频' }}</span>
        <button type="button" class="btn btn-xs hit-target" aria-label="下载音频" title="下载音频" @click="emitDownload()"><AppIcon name="download" :size="14" /><span>下载</span></button>
      </div>
      <EmptyState v-if="failed" icon="alert" title="音频解码失败" :description="errorMessage" action-label="下载原文件" @action="emitDownload()" />
      <div v-else class="w-full max-w-xl rounded-lg border border-line-subtle bg-surface-1 p-3 flex flex-col gap-2" data-testid="audio-controls">
        <div class="flex items-center gap-2 min-w-0">
          <button type="button" class="btn btn-xs hit-target preview-icon-btn" :aria-label="playing ? '暂停' : '播放'" :title="playing ? '暂停' : '播放'" @click="togglePlay()"><AppIcon :name="playing ? 'pause' : 'play'" :size="16" /></button>
          <span class="shrink-0 text-xs text-fg-muted tabular-nums">{{ currentLabel }} / {{ durationLabel }}</span>
          <div class="min-w-0 flex-1"><input type="range" class="preview-range" min="0" :max="duration || 0" step="0.1" :value="currentTime" aria-label="播放进度" @input="onSeekInput($event)" @change="onSeekCommit()" /></div>
        </div>
        <div class="preview-toolbar w-full text-xs">
          <button type="button" class="btn btn-xs hit-target preview-icon-btn" :aria-label="muted ? '取消静音' : '静音'" :title="muted ? '取消静音' : '静音'" @click="toggleMute()"><AppIcon :name="muted ? 'volumeX' : 'volume'" :size="16" /></button>
          <div class="w-24 sm:w-28"><input type="range" class="preview-range" min="0" max="100" step="1" :value="volumePercent" aria-label="音量" @input="onVolumeInput($event)" /></div>
          <span class="min-w-0 flex-1 truncate text-fg-muted">{{ restoredNotice || '进度会自动记忆' }}</span>
          <button type="button" class="btn btn-xs hit-target tabular-nums" :aria-label="'切换倍速，当前 ' + rate + 'x'" :title="'切换倍速，当前 ' + rate + 'x'" @click="cycleRate()">{{ rate }}x</button>
        </div>
      </div>
    </div>
  `,
});
