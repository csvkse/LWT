import { computed, defineComponent, onActivated, onDeactivated, onMounted, onUnmounted, ref, watch, nextTick } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { http } from '../api/client.js';
import { API } from '../config.js';
import { formatBps, formatBytes, formatTime, formatUptime, usageColor } from '../utils/format.js';
import { USAGE_SERIES, NET_SERIES, DISK_COLORS, CHART_AXIS } from '../utils/chartTheme.js';
import AppIcon from '../components/AppIcon.js';
import ProcessSampleExplorer, {
  PROCESS_SORTS,
  buildResourceSamplePoints,
  sortProcessesBy,
} from '../components/ProcessSampleExplorer.js';
import {
  DEFAULT_HARDWARE_THRESHOLDS,
  HARDWARE_STATUS_META,
  acknowledgeHardwareAlerts,
  evaluateHardwareHealth,
  groupHardwareMetrics,
} from '../utils/hardwareHealth.js';

const RANGES = [
  { label: '1 小时', hours: 1 },
  { label: '6 小时', hours: 6 },
  { label: '24 小时', hours: 24 },
  { label: '7 天', hours: 168 },
];

const VIEW_MODES = [
  { value: 'overview', label: '概览' },
  { value: 'processes', label: '实时进程' },
  { value: 'history', label: '趋势与采样' },
];

const VALID_VIEW_MODES = new Set(VIEW_MODES.map((m) => m.value));

const MOBILE_CHARTS = [
  { value: 'usage', label: '综合' },
  { value: 'net', label: '网卡' },
  { value: 'disk', label: '磁盘' },
];

const CHART_HEIGHT = 180;

const DISK_HEALTH_META = {
  Unknown: { label: '检测中', class: 'border-line-strong/60 text-fg-secondary' },
  Healthy: { label: '正常', class: 'border-success/50 text-success' },
  NotMounted: { label: '未挂载', class: 'border-line-strong/60 text-fg-secondary' },
  ServerUnreachable: { label: '服务器不可达', class: 'border-warning/50 text-warning' },
  Stale: { label: '挂载失效', class: 'border-danger/50 text-danger' },
  Recovering: { label: '恢复中', class: 'border-action/50 text-action-soft' },
  RecoveryFailed: { label: '恢复失败', class: 'border-danger/50 text-danger' },
};

const CHART_OPTIONS = {
  width: 600,
  height: CHART_HEIGHT,
  cursor: { x: true, y: false, lock: false },
  legend: { show: true, live: true },
  scales: { x: { time: true } },
  axes: [
    { stroke: CHART_AXIS.stroke, grid: { stroke: CHART_AXIS.grid }, ticks: { stroke: CHART_AXIS.grid } },
    { stroke: CHART_AXIS.stroke, grid: { stroke: CHART_AXIS.grid }, ticks: { stroke: CHART_AXIS.grid } },
  ],
};

export function deduplicateDiskMounts(disks) {
  const list = Array.isArray(disks) ? disks : [];
  const primary = [];
  const seenKey = new Set();
  for (const d of list) {
    const isAbnormal = d.health !== 'Healthy' || (d.mountStackCount || 1) > 1;
    const key = `${d.fileSystem || ''}|${d.totalBytes || 0}|${d.usedBytes || 0}|${d.usagePercent || 0}`;
    if (isAbnormal || !d.totalBytes || !seenKey.has(key)) {
      primary.push(d);
      if (d.totalBytes) seenKey.add(key);
    }
  }
  return { primary, hiddenCount: Math.max(0, list.length - primary.length) };
}

export function filterAndSortProcesses(currentStatus, sort, keyword = '') {
  if (!currentStatus) return [];
  const seen = new Map();
  for (const p of [...(currentStatus.topCpuProcesses || []), ...(currentStatus.topMemProcesses || [])]) {
    if (!seen.has(p.pid)) seen.set(p.pid, p);
  }
  const kw = String(keyword || '').trim().toLowerCase();
  let list = [...seen.values()];
  if (kw) {
    list = list.filter((p) => String(p.name || '').toLowerCase().includes(kw) || String(p.pid).includes(kw));
  }
  return sortProcessesBy(list, sort);
}

export default defineComponent({
  name: 'SystemStatusView',
  components: { AppIcon, ProcessSampleExplorer },
  setup() {
    const route = useRoute();
    const router = useRouter();
    const resolveTabFromQuery = (q) => {
      const val = typeof q === 'string' ? q.trim() : '';
      return VALID_VIEW_MODES.has(val) ? val : 'overview';
    };
    const status = ref(null);
    const loading = ref(true);
    const autoRefresh = ref(true);
    const viewMode = ref(resolveTabFromQuery(route.query?.tab));
    const mobileChartTab = ref('usage');
    const historyRange = ref(6);
    const usageChartEl = ref(null);
    const netChartEl = ref(null);
    const diskChartEl = ref(null);
    const processPoints = ref([]);
    const selectedPointTs = ref(null);
    const overviewProcessSort = ref('cpu');
    const processQuery = ref('');
    const hardwareExpanded = ref(false);
    const showAllDisks = ref(false);
    const hardwareHealth = ref({ overall: 'unknown', items: [], alerts: [] });
    let hardwarePrevState = { perMetric: {} };
    let lastHardwareMetrics = [];
    let visibilityBound = false;
    let pageVisible = typeof document === 'undefined' ? true : document.visibilityState !== 'hidden';
    let usageChart = null;
    let netChart = null;
    let diskChart = null;
    let refreshTimer = null;
    let resizeTimer = null;
    let lastHistoryData = null;

    const gpuHardware = computed(() => (status.value?.hardware || []).filter((h) => h.isGpu));
    const groupedHardware = computed(() => groupHardwareMetrics(status.value?.hardwareMetrics || []));
    const hardwareOverallMeta = computed(() => HARDWARE_STATUS_META[hardwareHealth.value.overall] || HARDWARE_STATUS_META.unknown);
    const hardwareAlertSummary = computed(() => (hardwareHealth.value.alerts || []).map((a) => `${a.name}${a.value != null ? ' ' + a.value + a.unit : ''}`).join(' · '));
    const metricStatusById = computed(() => {
      const map = {};
      for (const item of hardwareHealth.value.items || []) map[item.id] = item;
      return map;
    });

    function updateHardwareHealth(metrics) {
      lastHardwareMetrics = Array.isArray(metrics) ? metrics : [];
      const result = evaluateHardwareHealth(lastHardwareMetrics, DEFAULT_HARDWARE_THRESHOLDS, hardwarePrevState);
      hardwarePrevState = result.state;
      hardwareHealth.value = result;
    }

    function acknowledgeHardwareAlertsInMemory() {
      hardwarePrevState = acknowledgeHardwareAlerts(hardwarePrevState);
      updateHardwareHealth(lastHardwareMetrics);
    }

    function hardwareItemStatus(id) {
      return metricStatusById.value[id] || { status: 'ok', level: 'ok' };
    }

    function hardwareStatusMeta(status) {
      return HARDWARE_STATUS_META[status] || HARDWARE_STATUS_META.unknown;
    }
    const visibleHardware = computed(() => {
      const list = status.value?.hardware || [];
      return hardwareExpanded.value ? list : gpuHardware.value;
    });

    const diskSummary = computed(() => deduplicateDiskMounts(status.value?.disks || []));
    const visibleDisks = computed(() => (
      showAllDisks.value ? (status.value?.disks || []) : diskSummary.value.primary
    ));
    const swapPercent = computed(() => {
      const total = status.value?.memory?.swapTotalBytes || 0;
      const used = status.value?.memory?.swapUsedBytes || 0;
      return total > 0 ? Math.min(100, (used / total) * 100) : 0;
    });

    const filteredProcesses = computed(() => filterAndSortProcesses(status.value, overviewProcessSort.value, processQuery.value));

    function diskHealthMeta(disk) {
      return DISK_HEALTH_META[disk?.health] || DISK_HEALTH_META.Unknown;
    }

    async function load() {
      loading.value = true;
      try {
        const result = await http(API.systemStatus.current);
        if (result.ok) {
          status.value = result.data;
          updateHardwareHealth(result.data?.hardwareMetrics || []);
        }
      } finally {
        loading.value = false;
      }
    }

    function toPoints(rows) {
      return rows.map((r) => new Date(r.time).getTime() / 1000);
    }

    function renderUsageChart(rows) {
      const el = usageChartEl.value;
      if (!el || !el.clientWidth || typeof window.uPlot === 'undefined') return;
      const times = toPoints(rows);
      const data = [
        times,
        rows.map((r) => r.cpuUsage),
        rows.map((r) => r.memUsage),
        rows.map((r) => r.diskRootUsage),
      ];
      const options = {
        ...CHART_OPTIONS,
        width: el.clientWidth,
        series: USAGE_SERIES,
        axes: [
          CHART_OPTIONS.axes[0],
          { ...CHART_OPTIONS.axes[1], values: (_u, vals) => vals.map((v) => `${Math.round(v)}%`) },
        ],
      };
      if (usageChart) usageChart.destroy();
      usageChart = new window.uPlot(options, data, el);
    }

    function renderNetChart(rows) {
      const el = netChartEl.value;
      if (!el || !el.clientWidth || typeof window.uPlot === 'undefined') return;
      const times = toPoints(rows);
      const data = [
        times,
        rows.map((r) => r.recvBytesPerSec / 1024),
        rows.map((r) => r.sentBytesPerSec / 1024),
      ];
      const options = {
        ...CHART_OPTIONS,
        width: el.clientWidth,
        series: NET_SERIES,
        axes: [
          CHART_OPTIONS.axes[0],
          { ...CHART_OPTIONS.axes[1], values: (_u, vals) => vals.map((v) => `${v.toFixed(0)} KB/s`) },
        ],
      };
      if (netChart) netChart.destroy();
      netChart = new window.uPlot(options, data, el);
    }

    function renderDiskChart(rows) {
      const el = diskChartEl.value;
      if (!el || !el.clientWidth || typeof window.uPlot === 'undefined') return;
      const mounts = [...new Set(rows.map((r) => r.mount))];
      if (!mounts.length) {
        if (diskChart) diskChart.destroy();
        diskChart = null;
        return;
      }
      const times = [...new Set(rows.map((r) => new Date(r.time).getTime() / 1000))].sort((a, b) => a - b);
      const series = [{}, ...mounts.map((m, i) => ({ label: m, stroke: DISK_COLORS[i % DISK_COLORS.length], width: 1.5 }))];
      const data = [times];
      for (const mount of mounts) {
        const byTime = new Map(rows.filter((r) => r.mount === mount).map((r) => [new Date(r.time).getTime() / 1000, r.usagePercent]));
        data.push(times.map((t) => byTime.get(t) ?? null));
      }
      const options = {
        ...CHART_OPTIONS,
        width: el.clientWidth,
        series,
        axes: [
          CHART_OPTIONS.axes[0],
          { ...CHART_OPTIONS.axes[1], values: (_u, vals) => vals.map((v) => `${Math.round(v)}%`) },
        ],
      };
      if (diskChart) diskChart.destroy();
      diskChart = new window.uPlot(options, data, el);
    }

    function renderAllCharts(data) {
      if (!data || viewMode.value !== 'history') return;
      renderUsageChart(data.system || []);
      renderNetChart(data.networks || []);
      renderDiskChart(data.disks || []);
    }

    async function loadHistory() {
      const result = await http(API.systemStatus.resourceHistory, { params: { hours: historyRange.value } });
      if (result.ok) {
        lastHistoryData = result.data;
        processPoints.value = buildResourceSamplePoints(
          lastHistoryData.system,
          lastHistoryData.disks,
          lastHistoryData.networks,
          lastHistoryData.processes,
        );
        if (selectedPointTs.value == null || !processPoints.value.some((p) => p.ts === selectedPointTs.value)) {
          selectedPointTs.value = processPoints.value.length ? processPoints.value[0].ts : null;
        }
        await nextTick();
        renderAllCharts(lastHistoryData);
      }
    }

    function setRange(hours) {
      historyRange.value = hours;
      loadHistory();
    }

    let active = false;
    let mountedOnce = false;
    let resizeBound = false;

    function stopPolling() {
      if (refreshTimer) {
        window.clearInterval(refreshTimer);
        refreshTimer = null;
      }
    }

    function startPolling() {
      stopPolling();
      if (!active || !autoRefresh.value || !pageVisible) return;
      refreshTimer = window.setInterval(() => {
        load();
        if (viewMode.value === 'history') loadHistory();
      }, 10000);
    }

    function resizeCharts() {
      if (usageChart && usageChartEl.value?.clientWidth) usageChart.setSize({ width: usageChartEl.value.clientWidth, height: CHART_HEIGHT });
      if (netChart && netChartEl.value?.clientWidth) netChart.setSize({ width: netChartEl.value.clientWidth, height: CHART_HEIGHT });
      if (diskChart && diskChartEl.value?.clientWidth) diskChart.setSize({ width: diskChartEl.value.clientWidth, height: CHART_HEIGHT });
    }

    // 窗口宽度变化时仅原地调整图表尺寸，不再重复请求后端历史接口
    function handleResize() {
      if (!active) return;
      if (resizeTimer) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        resizeTimer = null;
        resizeCharts();
      }, 120);
    }

    function bindResize() {
      if (resizeBound) return;
      window.addEventListener('resize', handleResize);
      resizeBound = true;
    }

    function unbindResize() {
      if (!resizeBound) return;
      window.removeEventListener('resize', handleResize);
      resizeBound = false;
    }

    function handleVisibilityChange() {
      if (typeof document === 'undefined') return;
      pageVisible = document.visibilityState !== 'hidden';
      if (!pageVisible) {
        stopPolling();
        return;
      }
      if (active && autoRefresh.value) {
        startPolling();
        load();
        if (viewMode.value === 'history') loadHistory();
      }
    }

    function bindVisibility() {
      if (visibilityBound || typeof document === 'undefined') return;
      document.addEventListener('visibilitychange', handleVisibilityChange);
      visibilityBound = true;
    }

    function unbindVisibility() {
      if (!visibilityBound || typeof document === 'undefined') return;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      visibilityBound = false;
    }

    watch(autoRefresh, (enabled) => {
      if (enabled) startPolling();
      else stopPolling();
    });

    watch(() => route.query?.tab, (tab) => {
      if (route.path !== '/system') return;
      const next = resolveTabFromQuery(tab);
      if (next !== viewMode.value) viewMode.value = next;
    });

    watch(viewMode, async (mode) => {
      if (route.path === '/system') {
        const curTab = typeof route.query?.tab === 'string' ? route.query.tab : '';
        const targetTab = mode === 'overview' ? '' : mode;
        if (curTab !== targetTab) {
          const nextQuery = { ...route.query };
          if (targetTab) nextQuery.tab = targetTab;
          else delete nextQuery.tab;
          router.replace({ path: '/system', query: nextQuery }).catch(() => {});
        }
      }
      if (mode === 'history') {
        if (!lastHistoryData) {
          await loadHistory();
        } else {
          await nextTick();
          renderAllCharts(lastHistoryData);
        }
      }
    });

    watch(mobileChartTab, async () => {
      if (viewMode.value !== 'history' || !lastHistoryData) return;
      await nextTick();
      renderAllCharts(lastHistoryData);
    });

    async function refreshOnActivate() {
      await load();
      if (viewMode.value === 'history') await loadHistory();
    }

    onMounted(async () => {
      active = true;
      mountedOnce = true;
      await refreshOnActivate();
      startPolling();
      bindResize();
      bindVisibility();
    });

    onActivated(() => {
      if (!mountedOnce || active) return;
      active = true;
      bindResize();
      bindVisibility();
      startPolling();
      refreshOnActivate();
    });

    onDeactivated(() => {
      active = false;
      stopPolling();
      unbindResize();
      unbindVisibility();
    });

    onUnmounted(() => {
      active = false;
      stopPolling();
      unbindResize();
      unbindVisibility();
      if (resizeTimer) window.clearTimeout(resizeTimer);
      if (usageChart) usageChart.destroy();
      if (netChart) netChart.destroy();
      if (diskChart) diskChart.destroy();
    });

    return {
      status, loading, autoRefresh, viewMode, VIEW_MODES, mobileChartTab, MOBILE_CHARTS,
      historyRange, usageChartEl, netChartEl, diskChartEl,
      processPoints, selectedPointTs, PROCESS_SORTS,
      overviewProcessSort, processQuery, filteredProcesses,
      hardwareExpanded, gpuHardware, visibleHardware,
      hardwareHealth, hardwareOverallMeta, hardwareAlertSummary, groupedHardware, hardwareStatusMeta, hardwareItemStatus,
      acknowledgeHardwareAlertsInMemory,
      showAllDisks, diskSummary, visibleDisks, swapPercent,
      load, loadHistory, setRange, RANGES, diskHealthMeta,
      formatBps, formatBytes, formatTime, formatUptime, usageColor,
    };
  },
  template: `
    <div class="flex flex-col gap-3 sm:gap-4">
      <div class="hidden md:flex items-center gap-2 flex-wrap">
        <h2 class="text-sm text-fg-secondary">系统状态 <span v-if="status" class="text-fg-muted">（采样于 {{ formatTime(status.sampledAt) }}）</span></h2>
        <div class="flex items-center gap-1 ml-2" role="tablist" aria-label="系统状态视图切换">
          <button v-for="m in VIEW_MODES" :key="m.value" type="button" role="tab" :aria-selected="viewMode === m.value ? 'true' : 'false'"
                  class="btn btn-xs" :class="viewMode === m.value ? 'btn-primary' : ''" @click="viewMode = m.value">{{ m.label }}</button>
        </div>
        <div class="ml-auto flex items-center gap-2">
          <label class="flex items-center gap-1.5 text-xs text-fg-secondary">
            <input type="checkbox" v-model="autoRefresh" class="accent-action" /> 10s 自动刷新
          </label>
          <button type="button" class="btn btn-xs" :disabled="loading" @click="load()"><AppIcon name="refresh" :size="16" />{{ loading ? '采集中…' : ' 立即刷新' }}</button>
        </div>
      </div>

      <div class="md:hidden panel mobile-toolbar" data-testid="system-status-mobile-toolbar">
        <label class="flex items-center gap-1.5 text-xs text-fg-secondary shrink-0 whitespace-nowrap">
          <input type="checkbox" v-model="autoRefresh" class="accent-action" /> 10s 自动刷新
        </label>
        <span class="flex-1 min-w-0 text-right text-xs text-fg-muted truncate" :title="status ? '采样于 ' + formatTime(status.sampledAt) : ''">{{ status ? formatTime(status.sampledAt) : '' }}</span>
        <button type="button" class="btn btn-xs hit-target shrink-0 inline-flex items-center gap-1 whitespace-nowrap" :disabled="loading" :title="status ? '采样于 ' + formatTime(status.sampledAt) : '立即刷新'" @click="load()"><AppIcon name="refresh" :size="14" />{{ loading ? '采集中…' : '刷新' }}</button>
      </div>
      <div class="md:hidden flex items-center gap-1.5" role="tablist" aria-label="移动端视图切换">
        <button v-for="m in VIEW_MODES" :key="'m-' + m.value" type="button" role="tab" :aria-selected="viewMode === m.value ? 'true' : 'false'"
                class="btn btn-xs hit-target flex-1" :class="viewMode === m.value ? 'btn-primary' : ''" @click="viewMode = m.value">{{ m.label }}</button>
      </div>

      <p v-if="!status && loading" class="text-fg-muted text-sm panel p-8 min-h-[12rem] flex items-center justify-center text-center animate-pulse">采集系统状态中…</p>

      <template v-if="status">
        <div
          v-if="hardwareHealth.alerts.length"
          class="panel p-2.5 sm:p-3 flex items-center justify-between gap-2 flex-wrap border-warning/40"
          role="alert"
          data-testid="hardware-alerts-bar"
        >
          <div class="flex items-center gap-2 min-w-0 text-xs">
            <AppIcon name="warning" :size="14" class="text-warning shrink-0" />
            <span class="text-fg-primary font-medium shrink-0">硬件告警 ({{ hardwareHealth.alerts.length }})</span>
            <span class="text-fg-secondary truncate">{{ hardwareAlertSummary }}</span>
          </div>
          <button type="button" class="btn btn-xs shrink-0" @click="acknowledgeHardwareAlertsInMemory()" title="确认告警（仅当前页面内存态，不持久化）">确认告警</button>
        </div>

        <!-- 概览分页：桌面一屏看完，移动端紧凑四宫格 + 双列信息 -->
        <template v-if="viewMode === 'overview'">
          <div class="grid grid-cols-2 lg:grid-cols-4 gap-2.5 sm:gap-3">
            <div class="panel p-3 sm:p-4 flex flex-col">
              <div class="text-xs text-fg-muted mb-1">CPU 使用率</div>
              <div class="font-display text-xl sm:text-2xl tabular-nums" :class="usageColor(status.cpu.usagePercent).text">{{ status.cpu.usagePercent.toFixed(1) }}%</div>
              <div class="text-xs text-fg-muted mt-1 truncate">{{ status.cpu.coreCount }} 核 · 负载 {{ status.cpu.load1.toFixed(2) }}</div>
              <div class="h-1.5 bg-surface-3 rounded mt-2 overflow-hidden">
                <div class="h-full rounded transition-colors" :class="usageColor(status.cpu.usagePercent).bar" :style="{ width: Math.min(100, status.cpu.usagePercent) + '%' }"></div>
              </div>
            </div>
            <div class="panel p-3 sm:p-4 flex flex-col">
              <div class="text-xs text-fg-muted mb-1">内存使用率</div>
              <div class="font-display text-xl sm:text-2xl tabular-nums" :class="usageColor(status.memory.usagePercent).text">{{ status.memory.usagePercent.toFixed(1) }}%</div>
              <div class="text-xs text-fg-muted mt-1 truncate">{{ formatBytes(status.memory.usedBytes) }} / {{ formatBytes(status.memory.totalBytes) }}</div>
              <div class="h-1.5 bg-surface-3 rounded mt-2 overflow-hidden">
                <div class="h-full rounded transition-colors" :class="usageColor(status.memory.usagePercent).bar" :style="{ width: Math.min(100, status.memory.usagePercent) + '%' }"></div>
              </div>
            </div>
            <div class="panel p-3 sm:p-4 flex flex-col">
              <div class="text-xs text-fg-muted mb-1">根分区使用率</div>
              <div class="font-display text-xl sm:text-2xl tabular-nums" :class="usageColor(status.disks.length ? status.disks[0].usagePercent : 0).text">
                {{ status.disks.length ? status.disks[0].usagePercent.toFixed(1) + '%' : '—' }}
              </div>
              <div class="text-xs text-fg-muted mt-1 truncate">{{ status.disks.length ? status.disks[0].mount : '—' }}</div>
              <div class="h-1.5 bg-surface-3 rounded mt-2 overflow-hidden">
                <div class="h-full rounded transition-colors" :class="usageColor(status.disks.length ? status.disks[0].usagePercent : 0).bar" :style="{ width: Math.min(100, status.disks.length ? status.disks[0].usagePercent : 0) + '%' }"></div>
              </div>
            </div>
            <div class="panel p-3 sm:p-4 flex flex-col">
              <div class="text-xs text-fg-muted mb-1">运行时长</div>
              <div class="font-display text-lg sm:text-2xl leading-tight tabular-nums whitespace-nowrap text-action-soft">{{ formatUptime(status.host.uptimeSeconds) }}</div>
              <div class="text-xs text-fg-muted mt-1 truncate" :title="status.host.osName">{{ status.host.osName }}</div>
            </div>
          </div>

          <div class="grid grid-cols-1 lg:grid-cols-2 gap-3 sm:gap-4 items-start">
            <div class="flex flex-col gap-3 sm:gap-4 min-w-0">
              <div class="panel p-3 sm:p-4 flex flex-col gap-2">
                <h3 class="text-sm text-fg-secondary font-medium">CPU 与 Swap</h3>
                <div class="text-xs text-fg-muted font-mono truncate" :title="status.cpu.modelName">{{ status.cpu.modelName }}</div>
                <div class="flex gap-4 text-xs text-fg-secondary flex-wrap">
                  <span>核心 <span class="text-fg-primary">{{ status.cpu.coreCount }}</span></span>
                  <span>负载 <span class="text-fg-primary font-mono">{{ status.cpu.load1.toFixed(2) }} / {{ status.cpu.load5.toFixed(2) }} / {{ status.cpu.load15.toFixed(2) }}</span></span>
                </div>
                <div class="pt-1 border-t border-line-subtle/40">
                  <div class="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-xs text-fg-muted mb-1 pr-10 md:pr-0"><span>内存 / Swap</span>
                    <span class="text-right font-mono">{{ status.memory.swapTotalBytes > 0 ? formatBytes(status.memory.swapUsedBytes) + ' / ' + formatBytes(status.memory.swapTotalBytes) + ' (' + swapPercent.toFixed(0) + '%)' : 'Swap 未启用' }}</span></div>
                  <div class="h-1.5 bg-surface-3 rounded overflow-hidden">
                    <div class="h-full rounded bg-accent transition-colors" :style="{ width: swapPercent + '%' }"></div>
                  </div>
                </div>
              </div>

              <div class="panel p-3 sm:p-4">
                <div class="flex items-center justify-between gap-2 mb-2.5">
                  <h3 class="text-sm text-fg-secondary font-medium">磁盘挂载点</h3>
                  <button
                    v-if="diskSummary.hiddenCount > 0"
                    type="button"
                    class="btn btn-xs"
                    @click="showAllDisks = !showAllDisks"
                  >{{ showAllDisks ? '隐藏同源卷' : '显示全部 (' + status.disks.length + ')' }}</button>
                </div>
                <div class="max-h-80 overflow-y-auto pr-1 flex flex-col gap-2.5">
                  <p v-if="!visibleDisks.length" class="text-fg-muted text-sm">未采集到磁盘信息</p>
                  <div v-for="disk in visibleDisks" :key="disk.mount">
                    <div class="flex items-center justify-between gap-2 text-xs mb-1">
                      <div class="flex items-center gap-1.5 min-w-0">
                        <span class="font-mono text-action-soft truncate" :title="disk.mount + ' (' + disk.fileSystem + ')'">{{ disk.mount }}</span>
                        <span class="hidden sm:inline text-fg-muted shrink-0">({{ disk.fileSystem }})</span>
                        <span class="badge shrink-0" :class="diskHealthMeta(disk).class">{{ diskHealthMeta(disk).label }}</span>
                        <span v-if="(disk.mountStackCount || 1) > 1"
                              class="badge shrink-0 text-warning border-warning/40 bg-warning/10"
                              :title="'内核检测到该路径存在 ' + disk.mountStackCount + ' 层重复挂载（当前仅顶层生效），建议在磁盘挂载管理页执行卸载/重挂以清理残留层'">
                          叠挂 ×{{ disk.mountStackCount }}
                        </span>
                      </div>
                      <span v-if="disk.health === 'Healthy' && disk.totalBytes > 0" class="shrink-0 font-mono" :class="usageColor(disk.usagePercent).text">
                        <span class="hidden sm:inline">{{ formatBytes(disk.usedBytes) }} / {{ formatBytes(disk.totalBytes) }} · </span>{{ disk.usagePercent }}%
                      </span>
                    </div>
                    <div v-if="disk.health === 'Healthy' && disk.totalBytes > 0" class="h-1.5 bg-surface-3 rounded overflow-hidden">
                      <div class="h-full rounded transition-colors" :class="usageColor(disk.usagePercent).bar" :style="{ width: Math.min(100, disk.usagePercent) + '%' }"></div>
                    </div>
                    <p v-if="disk.error" class="mt-1 text-xs text-danger truncate" :title="disk.error">{{ disk.error }}</p>
                  </div>
                </div>
              </div>
            </div>

            <div class="flex flex-col gap-3 sm:gap-4 min-w-0">
              <div class="panel p-3 sm:p-4">
                <h3 class="text-sm text-fg-secondary font-medium mb-2.5">网卡速率</h3>
                <div class="flex flex-col gap-2">
                  <p v-if="!status.networks.length" class="text-fg-muted text-sm">当前环境不采集网络数据</p>
                  <div v-for="net in status.networks" :key="net.name"
                       class="flex items-center justify-between gap-2 flex-wrap text-xs border border-line-subtle/60 rounded-lg px-3 py-2">
                    <div class="flex items-center gap-3 min-w-0">
                      <span class="font-mono text-action-soft truncate" :title="net.name">{{ net.name }}</span>
                      <span class="text-success whitespace-nowrap">↓ {{ formatBps(net.recvBytesPerSec) }}</span>
                      <span class="text-warning whitespace-nowrap">↑ {{ formatBps(net.sentBytesPerSec) }}</span>
                    </div>
                    <span class="text-fg-muted whitespace-nowrap text-xs">累计 ↓{{ formatBytes(net.totalRecvBytes) }} ↑{{ formatBytes(net.totalSentBytes) }}</span>
                  </div>
                </div>
              </div>

              <div v-if="status.hardwareMetrics && status.hardwareMetrics.length" class="panel p-3 sm:p-4" data-testid="hardware-health-panel">
                <div class="flex items-center justify-between gap-2 mb-2.5">
                  <h3 class="text-sm text-fg-secondary font-medium">硬件健康</h3>
                  <span class="badge shrink-0" :class="hardwareOverallMeta.badgeClass">{{ hardwareOverallMeta.label }}</span>
                </div>
                <div v-if="groupedHardware.gpus.length" class="mb-2.5">
                  <div class="text-xs text-fg-muted mb-1">GPU</div>
                  <div class="flex flex-col gap-1.5 max-h-40 overflow-y-auto pr-1">
                    <div v-for="g in groupedHardware.gpus" :key="g.id" class="rounded border border-line-subtle/60 px-2 py-1.5 text-xs">
                      <div class="flex items-center justify-between gap-2">
                        <span class="text-fg-primary truncate font-mono" :title="g.name">{{ g.name }}</span>
                        <span class="badge shrink-0" :class="hardwareStatusMeta(hardwareItemStatus(g.id).status).badgeClass">{{ hardwareItemStatus(g.id).status === 'acknowledged' ? '已确认' : (g.value != null ? g.value + '%' : '—') }}</span>
                      </div>
                      <div class="flex items-center justify-between gap-2 text-fg-muted mt-1">
                        <span class="font-mono">显存 {{ g.used != null ? g.used : '—' }} / {{ g.total != null ? g.total : '—' }} MB</span>
                        <span v-if="g.detail" class="truncate">{{ g.detail }}</span>
                      </div>
                    </div>
                  </div>
                </div>
                <div v-if="groupedHardware.temperatures.length" class="mb-2.5">
                  <div class="text-xs text-fg-muted mb-1">温度</div>
                  <div class="flex flex-col gap-1 max-h-40 overflow-y-auto pr-1">
                    <div v-for="t in groupedHardware.temperatures" :key="t.id" class="flex items-center justify-between gap-2 text-xs py-0.5">
                      <span class="text-fg-secondary truncate" :title="t.name">{{ t.name }}</span>
                      <span class="font-mono shrink-0" :class="hardwareItemStatus(t.id).status === 'critical' || hardwareItemStatus(t.id).status === 'acknowledged' ? 'text-danger' : (hardwareItemStatus(t.id).status === 'warning' ? 'text-warning' : 'text-fg-primary')">{{ t.value != null ? t.value + '°C' : '—' }}</span>
                    </div>
                  </div>
                </div>
                <div v-if="groupedHardware.fans.length" class="mb-2.5">
                  <div class="text-xs text-fg-muted mb-1">风扇</div>
                  <div class="flex flex-col gap-1 max-h-40 overflow-y-auto pr-1">
                    <div v-for="f in groupedHardware.fans" :key="f.id" class="flex items-center justify-between gap-2 text-xs py-0.5">
                      <span class="text-fg-secondary truncate" :title="f.name">{{ f.name }}</span>
                      <span class="font-mono text-fg-primary shrink-0">{{ f.value != null ? Math.round(f.value) + ' RPM' : '—' }}</span>
                    </div>
                  </div>
                </div>
                <div v-if="groupedHardware.disks.length">
                  <div class="text-xs text-fg-muted mb-1">磁盘健康</div>
                  <div class="flex flex-col gap-1 max-h-40 overflow-y-auto pr-1">
                    <div v-for="d in groupedHardware.disks" :key="d.id" class="flex items-center justify-between gap-2 text-xs py-0.5">
                      <span class="text-fg-secondary truncate font-mono" :title="d.name">{{ d.name }}</span>
                      <span class="badge shrink-0" :class="hardwareStatusMeta(hardwareItemStatus(d.id).status).badgeClass">{{ hardwareStatusMeta(hardwareItemStatus(d.id).status).label }}</span>
                    </div>
                  </div>
                </div>
              </div>

              <div class="panel p-3 sm:p-4">
                <h3 class="text-sm text-fg-secondary font-medium mb-2">主机信息</h3>
                <div class="grid grid-cols-[4.5rem_1fr] gap-x-2.5 gap-y-1.5 text-xs">
                  <span class="text-fg-muted">主机名</span><span class="text-fg-primary truncate">{{ status.host.hostName }}</span>
                  <span class="text-fg-muted">系统</span><span class="text-fg-primary truncate" :title="status.host.osName">{{ status.host.osName }}</span>
                  <span class="text-fg-muted">内核</span><span class="text-fg-primary font-mono truncate">{{ status.host.kernelVersion }}</span>
                  <span class="text-fg-muted">架构</span><span class="text-fg-primary">{{ status.host.architecture }}</span>
                </div>
                <div v-if="status.hardware && status.hardware.length" class="mt-3 border-t border-line-subtle/40 pt-2.5">
                  <div class="flex items-center justify-between gap-2 text-xs text-fg-muted mb-2 flex-wrap">
                    <div class="flex items-center gap-1.5">
                      <span>硬件设备</span>
                      <span class="badge border-accent/50 text-accent-soft">{{ gpuHardware.length }} GPU</span>
                      <span class="badge border-line-control/40 text-fg-secondary">{{ status.hardware.length }} 项</span>
                    </div>
                    <button
                      v-if="status.hardware.length > gpuHardware.length"
                      type="button"
                      class="btn btn-xs inline-flex items-center gap-1"
                      :aria-expanded="hardwareExpanded ? 'true' : 'false'"
                      @click="hardwareExpanded = !hardwareExpanded"
                    >
                      <span>{{ hardwareExpanded ? '收起设备' : '展开全部' }}</span>
                      <AppIcon :name="hardwareExpanded ? 'chevron-up' : 'chevron-down'" :size="12" />
                    </button>
                  </div>
                  <div v-if="visibleHardware.length" class="flex flex-col gap-1 max-h-56 overflow-y-auto pr-1">
                    <div v-for="h in visibleHardware" :key="h.type + h.name"
                         class="flex items-center gap-2 text-xs py-1 border-b border-line-subtle/20"
                         :class="h.isGpu ? 'text-accent-soft bg-accent/10 rounded px-1.5' : 'text-fg-secondary'">
                      <AppIcon class="shrink-0" :name="h.isGpu ? 'cpu' : (h.type === 'usb' ? 'plug' : 'box')" :size="14" />
                      <span class="font-mono truncate min-w-0 flex-1" :title="h.name">{{ h.name }}</span>
                      <span class="text-xs truncate max-w-[55%] shrink-0 text-right" :title="h.description">
                        <span v-if="h.isGpu" class="text-accent-soft">{{ h.description }}</span>
                        <template v-else>{{ h.description }}</template>
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </template>

        <!-- 实时进程分页：专注全宽列表 + 搜索过滤 + 6 维排序 -->
        <template v-if="viewMode === 'processes'">
          <div class="panel p-3 sm:p-4">
            <div class="flex items-center gap-2 mb-3 flex-wrap">
              <h3 class="text-sm text-fg-secondary font-medium">实时进程 TOP <span class="text-xs text-fg-muted font-normal">（{{ filteredProcesses.length }}）</span></h3>
              <input v-model="processQuery" type="search" class="input min-w-0 w-full sm:w-52" placeholder="搜索进程名或 PID…" aria-label="搜索进程" />
              <div class="sm:ml-auto flex gap-1.5 flex-wrap">
                <button v-for="s in PROCESS_SORTS" :key="s.value" type="button" class="btn btn-xs"
                        :class="overviewProcessSort === s.value ? 'btn-primary' : ''"
                        @click="overviewProcessSort = s.value">{{ s.label }}</button>
              </div>
            </div>
            <div v-if="filteredProcesses.length" class="hidden md:grid md:grid-cols-[minmax(0,1fr)_5.5rem_9.5rem_12rem] gap-3 px-2 py-1.5 text-xs text-fg-muted border-b border-line-subtle/60">
              <span>进程 (PID)</span>
              <span class="text-right">CPU</span>
              <span class="text-right">内存</span>
              <span class="text-right">磁盘 · 网络 I/O</span>
            </div>
            <div class="flex flex-col gap-1 card-list-viewport">
              <div v-for="p in filteredProcesses" :key="'o' + p.pid"
                   class="rounded px-2 py-1.5 border-b border-line-subtle/40 hover:bg-surface-2/60 transition-colors">
                <div class="hidden md:grid md:grid-cols-[minmax(0,1fr)_5.5rem_9.5rem_12rem] gap-3 items-center text-xs">
                  <span class="text-fg-primary truncate" :title="p.name">{{ p.name }} <span class="text-fg-muted font-mono">({{ p.pid }})</span></span>
                  <span class="font-mono text-right" :class="usageColor(p.cpuPercent).text">{{ p.cpuPercent.toFixed(1) }}%</span>
                  <span class="font-mono text-right text-action-soft">{{ formatBytes(p.memBytes) }} <span class="text-fg-muted">({{ p.memPercent.toFixed(1) }}%)</span></span>
                  <span class="font-mono text-right text-fg-muted truncate">
                    <template v-if="p.diskReadBps || p.diskWriteBps">
                      <span class="text-success">↓{{ formatBps(p.diskReadBps) }}</span> <span class="text-warning">↑{{ formatBps(p.diskWriteBps) }}</span>
                    </template>
                    <template v-else-if="p.netRecvBps || p.netSentBps">
                      <span class="text-success">↓{{ formatBps(p.netRecvBps) }}</span> <span class="text-warning">↑{{ formatBps(p.netSentBps) }}</span>
                    </template>
                    <template v-else>—</template>
                  </span>
                </div>
                <div class="md:hidden">
                  <div class="flex justify-between gap-2 text-xs">
                    <span class="text-fg-primary truncate">{{ p.name }} <span class="text-fg-muted font-mono">({{ p.pid }})</span></span>
                    <span class="font-mono text-action-soft shrink-0">{{ p.cpuPercent.toFixed(1) }}% · {{ formatBytes(p.memBytes) }}</span>
                  </div>
                  <div v-if="p.diskReadBps || p.diskWriteBps || p.netSentBps || p.netRecvBps"
                       class="flex justify-between text-xs text-fg-muted mt-0.5">
                    <span v-if="p.diskReadBps || p.diskWriteBps" class="truncate">
                      磁盘 <span class="text-success">↓{{ formatBps(p.diskReadBps) }}</span> <span class="text-warning">↑{{ formatBps(p.diskWriteBps) }}</span>
                    </span>
                    <span v-if="p.netSentBps || p.netRecvBps" class="font-mono">
                      网络 <span class="text-success">↓{{ formatBps(p.netRecvBps) }}</span> <span class="text-warning">↑{{ formatBps(p.netSentBps) }}</span>
                    </span>
                  </div>
                </div>
              </div>
              <p v-if="!filteredProcesses.length" class="text-fg-muted text-xs py-6 text-center">无匹配进程</p>
            </div>
          </div>
        </template>

        <!-- 趋势与采样分页：桌面端紧凑并排副图，移动端单图切换 + 横向采样胶囊 -->
        <template v-if="viewMode === 'history'">
          <div class="panel p-3 sm:p-4">
            <div class="flex items-center gap-2 mb-2.5 flex-wrap">
              <h3 class="text-sm text-fg-secondary font-medium">历史趋势</h3>
              <div class="flex md:hidden items-center gap-1" role="tablist" aria-label="移动端图表切换">
                <button v-for="c in MOBILE_CHARTS" :key="c.value" type="button" role="tab" :aria-selected="mobileChartTab === c.value ? 'true' : 'false'"
                        class="btn btn-xs" :class="mobileChartTab === c.value ? 'btn-primary' : ''" @click="mobileChartTab = c.value">{{ c.label }}</button>
              </div>
              <div class="ml-auto flex gap-1">
                <button v-for="range in RANGES" :key="range.hours" type="button" class="btn btn-xs"
                        :class="historyRange === range.hours ? 'btn-primary' : ''"
                        @click="setRange(range.hours)">{{ range.label }}</button>
              </div>
            </div>

            <div :class="mobileChartTab === 'usage' ? 'block' : 'hidden md:block'">
              <div class="text-xs text-fg-muted mb-1">CPU / 内存 / 根分区（悬停查看任意时点数值）</div>
              <div ref="usageChartEl" class="w-full"></div>
            </div>

            <div class="grid grid-cols-1 lg:grid-cols-2 gap-3 sm:gap-4 mt-3">
              <div :class="mobileChartTab === 'net' ? 'block' : 'hidden md:block'" class="min-w-0">
                <div class="text-xs text-fg-muted mb-1">网卡速率（KB/s）</div>
                <div ref="netChartEl" class="w-full"></div>
              </div>
              <div :class="mobileChartTab === 'disk' ? 'block' : 'hidden md:block'" class="min-w-0">
                <div class="text-xs text-fg-muted mb-1">磁盘挂载点使用率（%）</div>
                <div ref="diskChartEl" class="w-full"></div>
              </div>
            </div>

            <p class="text-xs text-fg-muted mt-2">整机 60s 采样；基线 30 分钟，异常（CPU≥80% 或 内存≥85%）时 10 分钟；保留 7 天。</p>
          </div>

          <ProcessSampleExplorer
            :points="processPoints"
            :selected-ts="selectedPointTs"
            @select="selectedPointTs = $event"
          />
        </template>
      </template>
    </div>
  `,
});
