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
  readCapabilitiesSnapshot,
  readMediaTranscodePrefs,
  reconcileTranscodePrefs,
  writeCapabilitiesSnapshot,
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
    const showHardwareDetails = ref(false);
    const showAdvancedTranscode = ref(false);
    // SWR 首屏快照：0ms 渲染上次能力，消除异步探测造成的布局/文案闪烁
    const remoteTest = ref(readCapabilitiesSnapshot());
    const reconciled = computed(() => reconcileTranscodePrefs(prefs.value, remoteTest.value));
    const advancedSummary = computed(() => {
      const segMap = { auto: '智能递增', ramp_segment: '方案A单进程', ramp_two_stage: '方案B双阶段', fast_start: '固定1s', balanced: '固定2s', long_chunk: '固定4s' };
      const hwMap = { auto: '自动硬编', hw_encode_only: '软解+硬编', software: '纯软编' };
      return `${segMap[prefs.value.segmentStrategy] || '智能递增'} · ${(prefs.value.videoCodec || 'h264').toUpperCase()} · ${prefs.value.containerFormat === 'fmp4' ? 'fMP4' : 'TS'} · ${hwMap[prefs.value.hardwarePolicy] || '自动硬编'} · ${prefs.value.throttleAheadSec || 60}s`;
    });
    const remoteHwReady = computed(() => Boolean(remoteConfig.value?.enabled && remoteTest.value?.ok && (remoteTest.value.mediaCodecAvailable || (remoteTest.value.hardwareBackend && remoteTest.value.hardwareBackend !== 'none'))));
    const hevcOptionLabel = computed(() => {
      const h = remoteTest.value?.codecs?.hevc;
      if (!h) return 'HEVC / H.265（高压缩比，自动启用 fMP4）';
      if (h.available && h.hardware) return `HEVC / H.265（硬编就绪 · ${h.encoder} · 自动 fMP4）`;
      if (h.available) return `HEVC / H.265（仅软编 · ${h.encoder} · 自动 fMP4）`;
      return 'HEVC / H.265（当前节点不支持，运行时自动回退 H.264）';
    });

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
      const modeMap = { auto: '智能直连', direct: '强制直连', proxy: '仅代理' };
      const modeLabel = modeMap[remoteConfig.value.playbackMode] || '智能直连';
      if (remoteTest.value && remoteTest.value.ok) {
        return `已启用 · ${modeLabel} · ${remoteTest.value.hardwareEncoder || 'libx264'}（${url} · ${remoteTest.value.latencyMs} ms）`;
      }
      if (remoteTest.value && !remoteTest.value.ok) {
        return `已启用 · ${modeLabel}（${url} · 探测异常：${remoteTest.value.message || '不可达'}）`;
      }
      return `已启用 · ${modeLabel}（${url}）`;
    });

    function savePrefs(patch, message = '已保存媒体转码设置') {
      prefs.value = writeMediaTranscodePrefs({ ...prefs.value, ...patch });
      if (message) toast.success(message);
    }

    function applyRecommended() {
      const rec = recommendation.value;
      const suggestedCap = remoteHwReady.value ? 'original' : (rec.suggestedProfile === 'hd' ? '1080p' : '720p');
      savePrefs({
        allowRemux: rec.suggestedAllowRemux,
        allowTranscode: rec.suggestedAllowTranscode,
        profile: rec.suggestedProfile,
        resolutionCap: suggestedCap,
        autoFallbackOnStall: false,
      }, `已应用推荐：切片${rec.suggestedAllowRemux ? '开' : '关'} · 转码${rec.suggestedAllowTranscode ? '开' : '关'} · ${suggestedCap === 'original' ? '原分辨率（跳过CPU缩放）' : suggestedCap}`);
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
            if (tr && tr.ok && tr.data) {
              const prev = remoteTest.value;
              const unchanged = prev && prev.capabilityHash && prev.capabilityHash === tr.data.capabilityHash && prev.state === tr.data.state;
              if (!unchanged) remoteTest.value = tr.data;
              if (tr.data.ok && !tr.data.stale) writeCapabilitiesSnapshot(tr.data);
            }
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
      cpuSummary, memSummary, gpuSummary, remoteConfig, remoteTest, remoteSummary, reconciled, hevcOptionLabel, remoteHwReady,
      showHardwareDetails, showAdvancedTranscode, advancedSummary,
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
        <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-fg-secondary border-t border-line-subtle pt-2">
          <span class="min-w-0 truncate">远程节点：{{ remoteSummary }}</span>
          <button type="button" class="text-action-soft hover:underline shrink-0" @click="showHardwareDetails = !showHardwareDetails">
            {{ showHardwareDetails ? '收起硬件明细' : '查看硬件明细' }}
          </button>
        </div>
        <dl v-if="showHardwareDetails" class="grid gap-2 sm:grid-cols-2 text-xs border-t border-line-subtle pt-2">
          <div class="min-w-0"><dt class="text-fg-muted">CPU</dt><dd class="text-fg-primary mt-0.5 break-words">{{ cpuSummary }}</dd></div>
          <div class="min-w-0"><dt class="text-fg-muted">内存</dt><dd class="text-fg-primary mt-0.5 tabular-nums">{{ memSummary }}</dd></div>
          <div class="min-w-0 sm:col-span-2"><dt class="text-fg-muted">GPU / 硬编设备</dt><dd class="text-fg-primary mt-0.5 break-words">{{ gpuSummary }}</dd></div>
          <div class="min-w-0 sm:col-span-2"><dt class="text-fg-muted">ffmpeg</dt><dd class="text-fg-primary mt-0.5 break-words">{{ detection ? (detection.available ? (detection.version || '可用') : '未检测到') : '探测中…' }}</dd></div>
        </dl>
        <ul v-if="showHardwareDetails && recommendation.reasons.length" class="space-y-1 text-xs text-fg-secondary border-t border-line-subtle pt-2 max-h-40 overflow-y-auto">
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

        <div v-if="prefs.allowTranscode" class="grid gap-3 sm:grid-cols-2">
          <label class="block">
            <span class="text-xs text-fg-muted mb-1 block">最大分辨率上限（不放大原画）</span>
            <select class="input" :value="prefs.resolutionCap" @change="savePrefs({ resolutionCap: $event.target.value, profile: $event.target.value === '720p' || $event.target.value === '480p' ? 'smooth' : 'hd' })">
              <option value="original">{{ remoteHwReady ? '原分辨率（不缩放 · 跳过 CPU 缩放最快，局域网推荐）' : '原分辨率（4K/2K 不降采样）' }}</option>
              <option value="1080p">1080p（高清均衡）</option>
              <option value="720p">720p（流畅推荐）</option>
              <option value="480p">480p（移动弱网省流）</option>
            </select>
            <p v-if="remoteHwReady && prefs.resolutionCap !== 'original'" class="text-xs text-fg-muted mt-1">
              提示：远端硬编节点选「原分辨率」可跳过 CPU 缩放瓶颈，4K 片源转码速度可提升约 70%（仅公网省流时建议降分辨率）。
            </p>
          </label>
          <label class="block">
            <span class="text-xs text-fg-muted mb-1 block">码率与画质档位（防低码膨胀）</span>
            <select class="input" :value="prefs.bitrateTier" @change="savePrefs({ bitrateTier: $event.target.value })">
              <option value="auto">智能自适应（推荐）</option>
              <option value="saver">省流模式（0.7x 基线码率）</option>
              <option value="balanced">均衡模式（1.0x 基线码率）</option>
              <option value="high">高画质（1.6x 基线码率）</option>
              <option value="extreme">极限原画（2.4x，上限 20Mbps）</option>
            </select>
          </label>
        </div>
        <div v-if="reconciled.notices.length" class="px-3 py-2 rounded-lg border border-warning/40 bg-warning/10 text-warning text-xs">
          {{ reconciled.notices.join('；') }}
        </div>

        <div class="rounded-lg border border-line-subtle bg-surface-2/40 p-3 flex flex-col gap-3">
          <button type="button" class="flex flex-wrap items-center justify-between gap-2 text-left w-full" @click="showAdvancedTranscode = !showAdvancedTranscode">
            <span class="text-xs font-medium text-fg-primary">高级转码参数（切片 / 编码 / 封装 / 硬件 / 节流）</span>
            <span class="text-xs text-fg-muted font-mono">{{ advancedSummary }} · {{ showAdvancedTranscode ? '收起' : '展开' }}</span>
          </button>
          <div v-if="showAdvancedTranscode" class="grid gap-3 sm:grid-cols-2 border-t border-line-subtle pt-3">
            <label class="block">
              <span class="text-xs text-fg-muted mb-1 block">切片策略（起播速度 vs 请求数）</span>
              <select class="input" :disabled="!prefs.allowTranscode && !prefs.allowRemux" :value="prefs.segmentStrategy" @change="savePrefs({ segmentStrategy: $event.target.value })">
                <option value="auto">智能递增切片（TS 1+2+4s / fMP4 2+4s）</option>
                <option value="ramp_segment">方案A：单进程递增（1+2+4s · TS）</option>
                <option value="ramp_two_stage">方案B：双阶段串行接力（2+4s · fMP4）</option>
                <option value="fast_start">极限极速（固定 1s 切片）</option>
                <option value="balanced">均衡切片（固定 2s）</option>
                <option value="long_chunk">省流长片（固定 4s）</option>
              </select>
            </label>
            <label class="block">
              <span class="text-xs text-fg-muted mb-1 block">目标视频编码（HEVC 省 30~40% 带宽）</span>
              <select class="input" :disabled="!prefs.allowTranscode" :value="prefs.videoCodec" @change="savePrefs({ videoCodec: $event.target.value, containerFormat: $event.target.value === 'hevc' ? 'fmp4' : prefs.containerFormat })">
                <option value="h264">H.264 / AVC（全浏览器通用推荐）</option>
                <option value="hevc">{{ hevcOptionLabel }}</option>
              </select>
            </label>
            <label class="block">
              <span class="text-xs text-fg-muted mb-1 block">切片封装格式</span>
              <select class="input" :disabled="(!prefs.allowTranscode && !prefs.allowRemux) || prefs.videoCodec === 'hevc'" :value="prefs.containerFormat" @change="savePrefs({ containerFormat: $event.target.value })">
                <option value="mpegts">MPEG-TS (.ts · 最佳兼容)</option>
                <option value="fmp4">fMP4 (.m4s · 省 ~6% 封装开销 / HEVC 必选)</option>
              </select>
            </label>
            <label class="block">
              <span class="text-xs text-fg-muted mb-1 block">硬件编解码策略</span>
              <select class="input" :disabled="!prefs.allowTranscode" :value="prefs.hardwarePolicy" @change="savePrefs({ hardwarePolicy: $event.target.value })">
                <option value="auto">硬解 + 硬编优先（自动回退）</option>
                <option value="hw_encode_only">软解 + 硬编（防特殊片源花屏）</option>
                <option value="software">纯软件编码（最高兼容兜底）</option>
              </select>
            </label>
            <label class="block sm:col-span-2">
              <span class="text-xs text-fg-muted mb-1 block">远端预缓冲节流窗口（控温/抗抖动）</span>
              <select class="input" :disabled="!prefs.allowTranscode && !prefs.allowRemux" :value="prefs.throttleAheadSec" @change="savePrefs({ throttleAheadSec: Number($event.target.value) })">
                <option :value="30">30 秒（手机/S8 节点省电控温）</option>
                <option :value="60">60 秒（均衡推荐）</option>
                <option :value="120">120 秒（地铁/弱网大缓冲）</option>
              </select>
            </label>
          </div>
        </div>

        <div class="flex flex-col gap-1.5" :class="!prefs.allowTranscode ? 'opacity-60' : ''">
          <label class="text-sm font-medium text-fg-primary">默认播放方案</label>
          <p class="text-xs text-fg-muted">控制打开视频时的默认起播方式；关闭「允许实时转码」时自动回退为原生播放并禁用默认转码。</p>
          <div class="flex flex-wrap gap-2">
            <button type="button" class="btn btn-sm" :class="prefs.defaultPlaybackMode !== 'transcode' ? 'btn-primary' : ''" data-testid="media-default-native" @click="savePrefs({ defaultPlaybackMode: 'native' })">原生播放优先（默认）</button>
            <button type="button" class="btn btn-sm" :disabled="!prefs.allowTranscode" :class="prefs.allowTranscode && prefs.defaultPlaybackMode === 'transcode' ? 'btn-primary' : ''" data-testid="media-default-transcode" @click="savePrefs({ defaultPlaybackMode: 'transcode' })">默认转码/流畅播放（HLS）</button>
          </div>
        </div>

        <div class="flex items-start justify-between gap-3">
          <div class="min-w-0">
            <div class="text-sm font-medium text-fg-primary">卡顿不自动切换</div>
            <p class="text-xs text-fg-muted mt-0.5">播放过程中不因卡顿自动切换模式；仅按上方「默认播放方案」或手动点击「流畅播放 (HLS)」触发。</p>
          </div>
          <span class="badge shrink-0" data-testid="media-auto-fallback">{{ prefs.defaultPlaybackMode === 'transcode' ? '默认转码' : '手动触发' }}</span>
        </div>

        <div class="flex justify-end border-t border-line-subtle pt-3 pr-14 sm:pr-16">
          <button type="button" class="btn btn-xs" @click="resetDefaults()">恢复默认设置</button>
        </div>
      </div>
    </section>
  `,
});
