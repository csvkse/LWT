// 系统设置 -> 媒体转码：复用 /api/Transcode/DetectFfmpeg 与 /api/SystemStatus 探测硬件并给出推荐配置。
import { computed, defineComponent, onMounted, ref } from 'vue';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { toast } from '../../store/toast.js';
import { formatBytes } from '../../utils/format.js';
import AppIcon from '../AppIcon.js';
import RemoteTranscodeConfigCard from './RemoteTranscodeConfigCard.js';
import {
  DEFAULT_MEDIA_TRANSCODE_PREFS,
  evaluateTranscodeRecommendation,
  readMediaTranscodePrefs,
  writeMediaTranscodePrefs,
} from './mediaTranscodePrefs.js';

const LEVEL_BADGE_CLASS = {
  pending: 'border-line-strong text-fg-muted',
  optimal: 'border-success/50 text-success',
  balanced: 'border-action/50 text-action-soft',
  limited: 'border-warning/50 text-warning',
  unavailable: 'border-danger/50 text-danger',
};

export default defineComponent({
  name: 'SettingsMediaTab',
  components: { AppIcon, RemoteTranscodeConfigCard },
  setup() {
    const prefs = ref(readMediaTranscodePrefs());
    const loading = ref(true);
    const error = ref('');
    const detection = ref(null);
    const systemStatus = ref(null);
    const remoteConfig = ref(null);
    const remoteTest = ref(null);

    const recommendation = computed(() => evaluateTranscodeRecommendation({
      detection: detection.value,
      systemStatus: systemStatus.value,
      loading: loading.value,
      error: error.value,
      remoteConfig: remoteConfig.value,
      remoteTest: remoteTest.value,
    }));
    const badgeClass = computed(() => LEVEL_BADGE_CLASS[recommendation.value.level] || LEVEL_BADGE_CLASS.balanced);
    const cpuSummary = computed(() => {
      const cpu = systemStatus.value?.cpu;
      if (!cpu) return '—';
      const usage = Number.isFinite(Number(cpu.usagePercent)) ? ` · 负载 ${Math.round(Number(cpu.usagePercent))}%` : '';
      return `${cpu.modelName || 'CPU'} (${cpu.coreCount || '?'} 核${usage})`;
    });
    const memSummary = computed(() => {
      const mem = systemStatus.value?.memory;
      if (!mem || !mem.totalBytes) return '—';
      return `${formatBytes(mem.usedBytes || 0)} / ${formatBytes(mem.totalBytes)}`;
    });
    const gpuSummary = computed(() => {
      if (detection.value?.gpuName) {
        return `${detection.value.gpuName}${detection.value.hardwareReady ? '（硬编就绪）' : '（探针未通过）'}`;
      }
      const gpus = recommendation.value.gpus;
      if (gpus.length) {
        const first = gpus[0];
        return `${first.description}${first.isVirtual ? '（虚拟显卡，无硬编直通）' : ''}`;
      }
      return '未检测到独立/直通 GPU（仅 CPU 软编）';
    });

    const remoteSummary = computed(() => {
      if (!remoteConfig.value) return '探测中…';
      if (!remoteConfig.value.enabled) return '未启用（可在「媒体转码 → 远程节点」一键配置）';
      const url = remoteConfig.value.workerUrl || '';
      if (remoteTest.value && remoteTest.value.ok) {
        return `已启用 · ${remoteTest.value.hardwareEncoder || 'libx264'}（${url} · ${remoteTest.value.latencyMs} ms）`;
      }
      if (remoteTest.value && !remoteTest.value.ok) {
        return `已启用（${url} · 探测异常：${remoteTest.value.message || '不可达'}）`;
      }
      return `已启用（${url}）`;
    });

    function savePrefs(patch, message = '已保存媒体转码设置') {
      prefs.value = writeMediaTranscodePrefs({ ...prefs.value, ...patch });
      if (message) toast.success(message);
    }

    function applyRecommended() {
      const rec = recommendation.value;
      savePrefs({
        allowRemux: rec.suggestedAllowRemux,
        allowTranscode: rec.suggestedAllowTranscode,
        profile: rec.suggestedProfile,
        autoFallbackOnStall: Boolean(rec.suggestedAllowRemux || rec.suggestedAllowTranscode),
      }, `已应用推荐：切片${rec.suggestedAllowRemux ? '开' : '关'} · 转码${rec.suggestedAllowTranscode ? '开' : '关'} · ${rec.suggestedProfile === 'hd' ? '1080p' : '720p30'}`);
    }

    function resetDefaults() {
      savePrefs({ ...DEFAULT_MEDIA_TRANSCODE_PREFS }, '已恢复默认设置');
    }

    async function loadHardware() {
      loading.value = true;
      error.value = '';
      try {
        const [detRes, sysRes, remRes] = await Promise.all([
          http(API.transcode.detectFfmpeg, { method: 'GET' }),
          http(API.systemStatus.current, { method: 'GET' }),
          http(API.transcode.remoteConfig, { method: 'GET' }),
        ]);
        if (detRes && detRes.ok) detection.value = detRes.data;
        if (sysRes && sysRes.ok) systemStatus.value = sysRes.data;
        if (remRes && remRes.ok) {
          remoteConfig.value = remRes.data;
          if (remRes.data && remRes.data.enabled) {
            const tr = await http(API.transcode.remoteConfigTest, { method: 'POST', body: {} });
            if (tr && tr.ok) remoteTest.value = tr.data;
          } else {
            remoteTest.value = null;
          }
        }
        if ((!detRes || !detRes.ok) && (!sysRes || !sysRes.ok)) {
          error.value = (detRes && detRes.message) || (sysRes && sysRes.message) || '读取硬件信息失败';
        }
      } catch (err) {
        error.value = err?.message || '读取硬件信息失败';
      } finally {
        loading.value = false;
      }
    }

    onMounted(() => { loadHardware(); });

    return {
      prefs, loading, error, detection, recommendation, badgeClass,
      cpuSummary, memSummary, gpuSummary, remoteConfig, remoteTest, remoteSummary,
      savePrefs, applyRecommended, resetDefaults, loadHardware,
    };
  },
  template: `
    <section class="panel p-4 flex flex-col gap-4 min-w-0" data-testid="settings-media-tab">
      <div class="flex flex-wrap items-start justify-between gap-2">
        <div class="min-w-0">
          <h2 class="text-base font-semibold">媒体播放与转码优化</h2>
          <p class="text-xs text-fg-muted mt-1">控制视频播放器是否允许按需启用实时 HLS 切片转码优化（配置保存在当前浏览器，不影响原文件与只读挂载）。</p>
        </div>
        <button type="button" class="btn btn-sm shrink-0" :disabled="loading" @click="loadHardware()">
          <AppIcon name="refresh" :size="14" /><span>{{ loading ? '探测中…' : '重新探测硬件' }}</span>
        </button>
      </div>

      <div class="rounded-lg border border-line-subtle bg-surface-2/60 p-3 flex flex-col gap-2.5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2 min-w-0 flex-1">
            <span class="badge shrink-0" :class="badgeClass" data-testid="media-rec-badge">{{ recommendation.badge }}</span>
            <span class="text-sm font-medium text-fg-primary break-words leading-snug">{{ recommendation.headline }}</span>
          </div>
          <button type="button" class="btn btn-xs btn-primary shrink-0" :disabled="loading || !detection" data-testid="media-apply-rec" @click="applyRecommended()">应用系统推荐</button>
        </div>
        <div v-if="error" class="text-xs text-danger">{{ error }}</div>
        <dl class="grid gap-2 sm:grid-cols-2 text-xs">
          <div class="min-w-0"><dt class="text-fg-muted">CPU</dt><dd class="text-fg-primary mt-0.5 break-words">{{ cpuSummary }}</dd></div>
          <div class="min-w-0"><dt class="text-fg-muted">内存</dt><dd class="text-fg-primary mt-0.5 tabular-nums">{{ memSummary }}</dd></div>
          <div class="min-w-0 sm:col-span-2"><dt class="text-fg-muted">GPU / 硬编设备</dt><dd class="text-fg-primary mt-0.5 break-words">{{ gpuSummary }}</dd></div>
          <div class="min-w-0 sm:col-span-2"><dt class="text-fg-muted">ffmpeg</dt><dd class="text-fg-primary mt-0.5 break-words">{{ detection ? (detection.available ? (detection.version || '可用') : '未检测到') : '探测中…' }}</dd></div>
          <div class="min-w-0 sm:col-span-2">
            <dt class="text-fg-muted">远程转码节点</dt>
            <dd class="mt-0.5 break-words" :class="remoteConfig && remoteConfig.enabled ? (remoteTest && remoteTest.ok ? 'text-success font-medium' : 'text-warning') : 'text-fg-secondary'">{{ remoteSummary }}</dd>
          </div>
        </dl>
        <ul v-if="recommendation.reasons.length" class="space-y-1 text-xs text-fg-secondary border-t border-line-subtle pt-2 max-h-40 overflow-y-auto">
          <li v-for="(reason, idx) in recommendation.reasons" :key="idx">· {{ reason }}</li>
        </ul>
      </div>

      <RemoteTranscodeConfigCard @updated="loadHardware()" />

      <div class="border-t border-line-subtle pt-3 flex flex-col gap-3">
        <div class="flex items-start justify-between gap-3">
          <div class="min-w-0">
            <div class="text-sm font-medium text-fg-primary">允许无损切片（Remux HLS）</div>
            <p class="text-xs text-fg-muted mt-0.5">仅重封装 1080p 以内 H.264 + AAC（如常见 MKV / MP4），几乎不占用 CPU，建议常开。</p>
          </div>
          <button type="button" class="btn btn-sm shrink-0" :class="prefs.allowRemux ? 'btn-primary' : ''" role="switch" :aria-checked="prefs.allowRemux ? 'true' : 'false'" data-testid="media-allow-remux" @click="savePrefs({ allowRemux: !prefs.allowRemux })">
            {{ prefs.allowRemux ? '已开启' : '已关闭' }}
          </button>
        </div>

        <div class="flex items-start justify-between gap-3">
          <div class="min-w-0">
            <div class="text-sm font-medium text-fg-primary">允许实时转码（Transcode HLS）</div>
            <p class="text-xs text-fg-muted mt-0.5">对 VP9 / HEVC / Opus / 4K 等视频实时重编码为 H.264 + AAC，消耗较高 CPU；关闭后将仅允许无损切片或唤起外部硬解播放器。</p>
          </div>
          <button type="button" class="btn btn-sm shrink-0" :class="prefs.allowTranscode ? 'btn-primary' : ''" role="switch" :aria-checked="prefs.allowTranscode ? 'true' : 'false'" data-testid="media-allow-transcode" @click="savePrefs({ allowTranscode: !prefs.allowTranscode })">
            {{ prefs.allowTranscode ? '已开启' : '已关闭' }}
          </button>
        </div>

        <div class="flex flex-col gap-1.5" :class="!prefs.allowTranscode ? 'opacity-60' : ''">
          <label class="text-sm font-medium text-fg-primary">默认转码画质档位</label>
          <div class="flex flex-wrap gap-2">
            <button type="button" class="btn btn-sm" :disabled="!prefs.allowTranscode" :class="prefs.profile === 'smooth' ? 'btn-primary' : ''" data-testid="media-profile-smooth" @click="savePrefs({ profile: 'smooth' })">流畅 720p30（推荐，低带宽）</button>
            <button type="button" class="btn btn-sm" :disabled="!prefs.allowTranscode" :class="prefs.profile === 'hd' ? 'btn-primary' : ''" data-testid="media-profile-hd" @click="savePrefs({ profile: 'hd' })">高清 1080p（高算力）</button>
          </div>
        </div>

        <div class="flex items-start justify-between gap-3" :class="(!prefs.allowRemux && !prefs.allowTranscode) ? 'opacity-60' : ''">
          <div class="min-w-0">
            <div class="text-sm font-medium text-fg-primary">卡顿提示优先推荐流畅模式</div>
            <p class="text-xs text-fg-muted mt-0.5">当检测到画面冻帧或加载停滞时，在救生卡片首位置顶「切换流畅模式」。</p>
          </div>
          <button type="button" class="btn btn-sm shrink-0" :disabled="!prefs.allowRemux && !prefs.allowTranscode" :class="prefs.autoFallbackOnStall ? 'btn-primary' : ''" role="switch" :aria-checked="prefs.autoFallbackOnStall ? 'true' : 'false'" data-testid="media-auto-fallback" @click="savePrefs({ autoFallbackOnStall: !prefs.autoFallbackOnStall })">
            {{ prefs.autoFallbackOnStall ? '已开启' : '已关闭' }}
          </button>
        </div>

        <div class="flex justify-end border-t border-line-subtle pt-3 pr-14 sm:pr-16">
          <button type="button" class="btn btn-xs" @click="resetDefaults()">恢复默认设置</button>
        </div>
      </div>
    </section>
  `,
});
