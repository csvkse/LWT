import { defineComponent, computed } from 'vue';
import AppIcon from '../AppIcon.js';
import { formatTime, formatBytes, formatDuration } from '../../utils/format.js';
import { HARDWARE_STATUS_META } from '../../utils/hardwareHealth.js';
import { summarizeRemoteSnapshot, metricBadgeClass, metricPercent, describeRemoteSnapshotIssue, describeMetricsErrorCode, formatRemoteWarnings } from '../../utils/remoteMetrics.js';

export default defineComponent({
  name: 'RemoteHostMonitorPanel',
  components: { AppIcon },
  props: {
    host: { type: Object, required: true },
    snapshot: { type: Object, default: null },
    health: { type: Object, default: null },
    loading: { type: Boolean, default: false },
    error: { type: String, default: '' },
  },
  emits: ['close', 'refresh', 'acknowledge'],
  setup(props, { emit }) {
    const summary = computed(() => props.snapshot?.summary || summarizeRemoteSnapshot(props.snapshot));
    const issueText = computed(() => describeRemoteSnapshotIssue(props.snapshot));
    const warningsText = computed(() => formatRemoteWarnings(summary.value.warnings));
    const diagnosticsTitle = computed(() => (summary.value.diagnostics?.length ? summary.value.diagnostics.join('; ') : ''));
    const overallMeta = computed(() => HARDWARE_STATUS_META[props.health?.overall || 'unknown'] || HARDWARE_STATUS_META.unknown);
    const cpuPct = computed(() => metricPercent(summary.value.cpu));
    const memPct = computed(() => metricPercent(summary.value.memory));

    function close() { emit('close'); }
    function refresh() { emit('refresh'); }
    function acknowledge(ids) { emit('acknowledge', ids); }

    return { summary, issueText, warningsText, diagnosticsTitle, overallMeta, cpuPct, memPct, metricBadgeClass, describeMetricsErrorCode, formatTime, formatBytes, formatDuration, close, refresh, acknowledge };
  },
  template: `
    <div class="fixed inset-0 z-dropdown flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-2 sm:p-4" role="dialog" aria-modal="true" aria-label="远程主机硬件监控" data-testid="remote-host-monitor-panel" data-backdrop-dismiss="locked">
      <div class="panel w-full max-w-4xl h-[85vh] flex flex-col border-line-strong shadow-2xl overflow-hidden">
        <div class="flex items-center justify-between gap-2 px-4 py-2.5 bg-surface-1 border-b border-line-subtle shrink-0">
          <div class="flex items-center gap-2 min-w-0 text-xs">
            <AppIcon name="activity" :size="16" />
            <span class="font-semibold text-fg-primary truncate">{{ host?.name }}</span>
            <span class="font-mono text-fg-secondary truncate hidden sm:inline">{{ host?.host }}</span>
            <span class="badge" :class="overallMeta.badgeClass">健康: {{ overallMeta.label }}</span>
            <span v-if="summary.stale" class="badge border-warning/50 text-warning">数据过期</span>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <button type="button" class="btn btn-secondary btn-xs" :disabled="loading" @click="refresh()">
              <span v-if="loading" class="animate-spin"><AppIcon name="refresh" :size="14" /></span>
              <span v-else><AppIcon name="refresh" :size="14" /></span>
            </button>
            <button type="button" class="text-fg-secondary hover:text-fg-primary text-lg px-2 cursor-pointer" aria-label="关闭监控面板" @click="close()">×</button>
          </div>
        </div>
        <div class="flex-1 min-h-0 overflow-y-auto p-4 flex flex-col gap-4 text-xs">
          <div v-if="error" class="p-3 rounded bg-danger/10 border border-danger/40 text-danger">{{ error }}</div>
          <div v-if="snapshot?.disabled" class="p-3 rounded bg-surface-1 border border-line-subtle text-fg-secondary">当前主机未启用监控采集（或监控服务已关闭）。</div>
          <div v-else-if="!summary.hasData" class="p-6 rounded bg-surface-1 border border-line-subtle flex flex-col items-center gap-2 text-fg-muted text-center" data-testid="remote-monitor-empty">
            <div class="text-fg-secondary">
              暂无远程指标数据{{ summary.errorCode ? '（' + describeMetricsErrorCode(summary.errorCode) + '）' : '' }}，请确认主机在线且为 Linux/Android 系统。
            </div>
            <div v-if="issueText" class="text-warning break-words max-w-xl">失败原因: {{ issueText }}</div>
            <div v-if="summary.warnings?.length" class="text-fg-muted break-words max-w-xl">警告: {{ summary.warnings.join(', ') }}</div>
            <div v-if="summary.sampledAt" class="text-fg-muted">
              采样: {{ formatTime(summary.sampledAt) }}<span v-if="summary.durationMs != null"> · 耗时: {{ formatDuration(summary.durationMs) }}</span>
            </div>
            <button type="button" class="btn btn-secondary btn-xs" :disabled="loading" @click="refresh()">重试</button>
          </div>
          <template v-else>
            <div v-if="health?.alerts?.length" class="p-3 rounded bg-danger/10 border border-danger/40 flex flex-col gap-2">
              <div class="flex items-center justify-between">
                <span class="text-danger font-semibold">当前告警 ({{ health.alerts.length }})</span>
                <button type="button" class="btn btn-secondary btn-xs" @click="acknowledge([])">确认全部</button>
              </div>
              <div v-for="alert in health.alerts" :key="alert.id" class="flex items-center justify-between gap-2 text-danger">
                <span>{{ alert.name }}: {{ alert.value }}{{ alert.unit }} ({{ alert.level }})</span>
                <button type="button" class="btn btn-xs" @click="acknowledge([alert.id])">确认</button>
              </div>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div class="p-3 rounded border border-line-subtle bg-surface-1">
                <div class="text-fg-secondary">CPU 使用率</div>
                <div class="text-lg font-semibold font-mono" :class="metricBadgeClass(cpuPct)">{{ cpuPct != null ? cpuPct + '%' : '—' }}</div>
                <div class="text-fg-muted">{{ summary.cpu?.detail || '' }}</div>
              </div>
              <div class="p-3 rounded border border-line-subtle bg-surface-1">
                <div class="text-fg-secondary">内存使用率</div>
                <div class="text-lg font-semibold font-mono" :class="metricBadgeClass(memPct)">{{ memPct != null ? memPct + '%' : '—' }}</div>
                <div class="text-fg-muted">{{ formatBytes(summary.memory?.used) }} / {{ formatBytes(summary.memory?.total) }}</div>
              </div>
              <div class="p-3 rounded border border-line-subtle bg-surface-1">
                <div class="text-fg-secondary">系统负载 / 运行时长</div>
                <div class="text-lg font-semibold font-mono">{{ summary.load?.value ?? '—' }}</div>
                <div class="text-fg-muted">{{ summary.uptime ? Math.round(summary.uptime.value) + ' 秒' : '—' }} · {{ summary.hostName || host?.name }}</div>
              </div>
            </div>
            <div v-if="summary.disks.length" class="flex flex-col gap-1">
              <span class="font-semibold text-fg-primary">磁盘</span>
              <div class="max-h-60 overflow-y-auto flex flex-col gap-1">
                <div v-for="disk in summary.disks" :key="disk.id" class="flex items-center justify-between gap-2 p-2 rounded border border-line-subtle bg-surface-1">
                  <span class="font-mono truncate">{{ disk.name }} <span class="text-fg-muted">{{ disk.detail }}</span></span>
                  <span class="font-mono" :class="metricBadgeClass(disk.value)">{{ Math.round(disk.value || 0) }}% ({{ formatBytes(disk.used) }} / {{ formatBytes(disk.total) }})</span>
                </div>
              </div>
            </div>
            <div v-if="summary.temperatures.length || summary.gpus.length" class="flex flex-col gap-1">
              <span class="font-semibold text-fg-primary">温度 / GPU</span>
              <div class="flex flex-wrap gap-2">
                <span v-for="temp in summary.temperatures" :key="temp.id" class="badge border-line-strong" :class="metricBadgeClass(temp.value)">
                  {{ temp.name }} {{ temp.value }}{{ temp.unit }}
                </span>
                <span v-for="gpu in summary.gpus" :key="gpu.id" class="badge border-line-strong" :class="metricBadgeClass(gpu.value)">
                  GPU {{ gpu.name }} {{ gpu.value }}%
                </span>
              </div>
            </div>
            <div v-if="summary.networks.length" class="flex flex-col gap-1">
              <span class="font-semibold text-fg-primary">网络接口</span>
              <div class="max-h-48 overflow-y-auto flex flex-col gap-1">
                <div v-for="net in summary.networks" :key="net.id" class="flex items-center justify-between p-2 rounded border border-line-subtle bg-surface-1 font-mono">
                  <span>{{ net.name }}</span>
                  <span class="text-fg-secondary">RX {{ formatBytes(net.value) }} · TX {{ formatBytes(net.used) }}</span>
                </div>
              </div>
            </div>
            <div class="text-fg-muted flex flex-wrap gap-2 border-t border-line-subtle/60 pt-2">
              <span v-if="summary.sampledAt">采样: {{ formatTime(summary.sampledAt) }}</span>
              <span v-if="summary.durationMs != null" :title="summary.diagnostics?.length ? summary.diagnostics.join('; ') : undefined">耗时: {{ formatDuration(summary.durationMs) }}</span>
              <span v-if="summary.errorCode" class="text-warning">{{ describeMetricsErrorCode(summary.errorCode) }}</span>
              <span v-if="issueText" class="text-warning">诊断: {{ issueText }}</span>
              <span v-if="warningsText">部分指标受权限或环境限制不可读：{{ warningsText }}</span>
              <span v-else-if="summary.partial">部分指标缺失</span>
            </div>
          </template>
        </div>
      </div>
    </div>
  `,
});
