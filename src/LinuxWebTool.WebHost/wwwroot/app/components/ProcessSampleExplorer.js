import { computed, defineComponent, ref, watch } from 'vue';
import { formatBps, formatBytes, formatTime, usageColor } from '../utils/format.js';
import AppIcon from './AppIcon.js';

export const PROCESS_SORTS = [
  { value: 'cpu', label: '按 CPU' },
  { value: 'mem', label: '按内存' },
  { value: 'diskRead', label: '磁盘读' },
  { value: 'diskWrite', label: '磁盘写' },
  { value: 'netSend', label: '网络发' },
  { value: 'netRecv', label: '网络收' },
];

export function sortProcessesBy(procs, sort) {
  const list = [...(procs || [])];
  if (sort === 'cpu') list.sort((a, b) => b.cpuPercent - a.cpuPercent);
  else if (sort === 'mem') list.sort((a, b) => b.memBytes - a.memBytes);
  else if (sort === 'diskRead') list.sort((a, b) => b.diskReadBps - a.diskReadBps);
  else if (sort === 'diskWrite') list.sort((a, b) => b.diskWriteBps - a.diskWriteBps);
  else if (sort === 'netSend') list.sort((a, b) => b.netSentBps - a.netSentBps);
  else if (sort === 'netRecv') list.sort((a, b) => b.netRecvBps - a.netRecvBps);
  return list;
}

/**
 * 将历史系统/磁盘/网络/进程采样行组装为采样点列表（时间倒序，最新置顶）。
 * 整机采样（60s）与进程采样（10~30m）时间戳可能存在毫秒/秒级偏移，
 * 因此在精确毫秒未命中时按 ±60s 容差匹配最近的整机采样点，避免整机 CPU/内存摘要丢失。
 */
export function buildResourceSamplePoints(systemRows, diskRows, netRows, processRows) {
  const byTime = new Map();
  const sysList = (systemRows || [])
    .map((r) => ({ ts: new Date(r.time).getTime(), row: r }))
    .filter((item) => Number.isFinite(item.ts))
    .sort((a, b) => a.ts - b.ts);

  const ensurePoint = (time) => {
    const key = new Date(time).getTime();
    if (!byTime.has(key)) byTime.set(key, { ts: key, time, processes: [], disks: [], networks: [], system: null });
    return byTime.get(key);
  };

  for (const r of systemRows || []) ensurePoint(r.time).system = r;
  for (const r of diskRows || []) ensurePoint(r.time).disks.push(r);
  for (const r of netRows || []) ensurePoint(r.time).networks.push(r);
  for (const r of processRows || []) ensurePoint(r.time).processes.push(r);

  const findNearestSystem = (ts) => {
    let best = null;
    let bestDiff = 60_000;
    for (const item of sysList) {
      const diff = Math.abs(item.ts - ts);
      if (diff <= bestDiff) {
        bestDiff = diff;
        best = item.row;
      }
    }
    return best;
  };

  return [...byTime.values()]
    .filter((p) => p.processes.length > 0)
    .map((p) => (p.system ? p : { ...p, system: findNearestSystem(p.ts) }))
    .sort((a, b) => b.ts - a.ts);
}

function shortClock(isoTime) {
  const full = formatTime(isoTime);
  const parts = String(full || '').split(' ');
  return parts.length > 1 ? parts[1] : full;
}

export default defineComponent({
  name: 'ProcessSampleExplorer',
  components: { AppIcon },
  props: {
    points: { type: Array, default: () => [] },
    selectedTs: { type: Number, default: null },
  },
  emits: ['select'],
  setup(props, { emit }) {
    const processSort = ref('cpu');
    const envExpanded = ref(false);

    const activePoint = computed(() => {
      if (!props.points.length) return null;
      if (props.selectedTs != null) {
        const hit = props.points.find((p) => p.ts === props.selectedTs);
        if (hit) return hit;
      }
      return props.points[0];
    });

    const sortedActiveProcesses = computed(() => (
      activePoint.value ? sortProcessesBy(activePoint.value.processes, processSort.value) : []
    ));

    watch(() => props.points, (list) => {
      if (!list.length) return;
      if (props.selectedTs == null || !list.some((p) => p.ts === props.selectedTs)) {
        emit('select', list[0].ts);
      }
    }, { immediate: true });

    function selectPoint(point) {
      emit('select', point.ts);
    }

    function metricBarWidth(proc) {
      if (processSort.value === 'mem') return `${Math.min(100, Math.max(2, proc.memPercent || 0))}%`;
      return `${Math.min(100, Math.max(2, proc.cpuPercent || 0))}%`;
    }

    return {
      PROCESS_SORTS,
      processSort,
      envExpanded,
      activePoint,
      sortedActiveProcesses,
      selectPoint,
      metricBarWidth,
      shortClock,
      formatBps,
      formatBytes,
      formatTime,
      usageColor,
    };
  },
  template: `
    <div class="panel p-3 sm:p-4" data-testid="process-sample-explorer">
      <div class="flex items-center justify-between gap-2 mb-3 flex-wrap">
        <div>
          <h3 class="text-sm text-fg-secondary font-medium">进程占用采样点</h3>
          <p class="hidden sm:block text-xs text-fg-muted mt-0.5">按时间倒序排列（最新置顶）；左侧选择时点，右侧即时查看 Top 进程与资源快照。</p>
        </div>
        <span v-if="points.length" class="badge border-line-control/50 text-fg-secondary">{{ points.length }} 个采样点</span>
      </div>

      <p v-if="!points.length" class="text-fg-muted text-xs py-6 text-center border border-dashed border-line-subtle/60 rounded-lg">暂无进程采样数据</p>

      <div v-else class="grid grid-cols-1 lg:grid-cols-[18rem_1fr] gap-3 sm:gap-4 items-start">
        <!-- 移动端：单行横向滑动时间胶囊条，消除双重纵向滚动 -->
        <div class="lg:hidden flex items-center gap-1.5 overflow-x-auto pb-1 scroll-fade-x" role="listbox" aria-label="移动端采样点切换" data-testid="mobile-sample-pills">
          <button
            v-for="p in points"
            :key="'m-' + p.ts"
            type="button"
            role="option"
            :aria-selected="activePoint && activePoint.ts === p.ts ? 'true' : 'false'"
            class="shrink-0 border rounded-lg px-2.5 py-1.5 text-xs font-mono transition-colors flex items-center gap-1.5 whitespace-nowrap"
            :class="activePoint && activePoint.ts === p.ts ? 'border-action bg-action/10 text-fg-primary' : 'border-line-subtle/60 text-fg-secondary'"
            @click="selectPoint(p)"
          >
            <span>{{ shortClock(p.time) }}</span>
            <span v-if="p.system" :class="usageColor(p.system.cpuUsage).text">{{ p.system.cpuUsage.toFixed(0) }}%</span>
          </button>
        </div>

        <!-- 桌面端：左侧 Master 采样点列表 -->
        <div class="hidden lg:flex flex-col gap-1.5 max-h-[26rem] overflow-y-auto pr-1" role="listbox" aria-label="采样点列表">
          <button
            v-for="p in points"
            :key="p.ts"
            type="button"
            role="option"
            :aria-selected="activePoint && activePoint.ts === p.ts ? 'true' : 'false'"
            class="w-full text-left border rounded-lg px-3 py-2 transition-colors flex flex-col gap-1"
            :class="activePoint && activePoint.ts === p.ts ? 'border-action bg-action/10' : 'border-line-subtle/60 hover:border-action-hover/60 hover:bg-surface-2/50'"
            @click="selectPoint(p)"
          >
            <div class="flex items-center justify-between gap-2 text-xs">
              <span class="font-mono text-fg-primary truncate">{{ formatTime(p.time) }}</span>
              <span class="text-fg-muted shrink-0">{{ p.processes.length }} 进程</span>
            </div>
            <div v-if="p.system" class="flex items-center gap-2 text-xs font-mono">
              <span :class="usageColor(p.system.cpuUsage).text">CPU {{ p.system.cpuUsage.toFixed(1) }}%</span>
              <span class="text-fg-muted">·</span>
              <span :class="usageColor(p.system.memUsage).text">内存 {{ p.system.memUsage.toFixed(1) }}%</span>
            </div>
          </button>
        </div>

        <div v-if="activePoint" class="min-w-0 flex flex-col gap-3 border border-line-subtle/50 rounded-lg p-3 bg-surface-1/40">
          <div class="flex items-center justify-between gap-2 flex-wrap border-b border-line-subtle/40 pb-2">
            <div class="flex items-center gap-1.5 sm:gap-2 flex-wrap text-xs">
              <span class="font-mono text-fg-primary font-medium">{{ formatTime(activePoint.time) }}</span>
              <template v-if="activePoint.system">
                <span class="badge border-action/40 text-action-soft font-mono">CPU {{ activePoint.system.cpuUsage.toFixed(1) }}%</span>
                <span class="badge border-accent/40 text-accent-soft font-mono">内存 {{ activePoint.system.memUsage.toFixed(1) }}%</span>
                <span v-if="activePoint.system.netRecvBps || activePoint.system.netSentBps" class="font-mono text-fg-muted">
                  <span class="text-success">↓{{ formatBps(activePoint.system.netRecvBps) }}</span>
                  <span class="text-warning ml-1">↑{{ formatBps(activePoint.system.netSentBps) }}</span>
                </span>
              </template>
            </div>
            <button
              v-if="activePoint.disks.length || activePoint.networks.length"
              type="button"
              class="btn btn-xs hit-target inline-flex items-center gap-1 whitespace-nowrap"
              :aria-expanded="envExpanded ? 'true' : 'false'"
              @click="envExpanded = !envExpanded"
            >
              <span>磁盘({{ activePoint.disks.length }}) / 网卡({{ activePoint.networks.length }})</span>
              <AppIcon :name="envExpanded ? 'chevron-up' : 'chevron-down'" :size="12" />
            </button>
          </div>

          <div v-if="envExpanded && (activePoint.disks.length || activePoint.networks.length)" class="grid grid-cols-1 md:grid-cols-2 gap-3 p-2.5 rounded-lg bg-surface-2/40 border border-line-subtle/40">
            <div v-if="activePoint.disks.length" class="min-w-0">
              <div class="text-xs text-fg-muted mb-1.5">磁盘挂载点</div>
              <div class="flex flex-col gap-1 max-h-40 overflow-y-auto pr-1">
                <div v-for="d in activePoint.disks" :key="d.mount" class="flex items-center justify-between gap-2 text-xs hover:bg-surface-2/60 rounded px-1.5 py-0.5">
                  <span class="font-mono text-action-soft truncate min-w-0" :title="d.mount">{{ d.mount }}</span>
                  <span class="font-mono text-fg-secondary shrink-0">{{ d.usagePercent.toFixed(1) }}% · {{ formatBytes(d.usedBytes) }}/{{ formatBytes(d.totalBytes) }}</span>
                </div>
              </div>
            </div>
            <div v-if="activePoint.networks.length" class="min-w-0">
              <div class="text-xs text-fg-muted mb-1.5">网卡速率</div>
              <div class="flex flex-col gap-1">
                <div v-for="n in activePoint.networks" :key="n.name" class="flex items-center justify-between gap-2 text-xs hover:bg-surface-2/60 rounded px-1.5 py-0.5">
                  <span class="font-mono text-action-soft truncate">{{ n.name }}</span>
                  <span class="font-mono shrink-0"><span class="text-success">↓{{ formatBps(n.recvBytesPerSec) }}</span> <span class="text-warning ml-1">↑{{ formatBps(n.sentBytesPerSec) }}</span></span>
                </div>
              </div>
            </div>
          </div>

          <div class="flex items-center justify-between gap-2 flex-wrap">
            <span class="text-xs text-fg-secondary font-medium">当时的 Top 进程（{{ sortedActiveProcesses.length }}）</span>
            <div class="flex items-center gap-1 flex-wrap">
              <button
                v-for="s in PROCESS_SORTS"
                :key="s.value"
                type="button"
                class="btn btn-xs"
                :class="processSort === s.value ? 'btn-primary' : ''"
                @click="processSort = s.value"
              >{{ s.label }}</button>
            </div>
          </div>

          <div class="flex flex-col gap-1 max-h-80 overflow-y-auto pr-1">
            <div
              v-for="proc in sortedActiveProcesses"
              :key="proc.pid"
              class="rounded px-2 py-1.5 border-b border-line-subtle/30 hover:bg-surface-2/60 transition-colors"
            >
              <div class="flex items-center justify-between gap-3 text-xs">
                <span class="text-fg-primary truncate min-w-0" :title="proc.name">{{ proc.name }} <span class="text-fg-muted font-mono">({{ proc.pid }})</span></span>
                <span class="font-mono text-action-soft shrink-0">{{ proc.cpuPercent.toFixed(1) }}% · {{ formatBytes(proc.memBytes) }} ({{ proc.memPercent.toFixed(1) }}%)</span>
              </div>
              <div class="h-1 bg-surface-3 rounded mt-1 overflow-hidden">
                <div class="h-full rounded bg-action" :style="{ width: metricBarWidth(proc) }"></div>
              </div>
              <div v-if="proc.diskReadBps || proc.diskWriteBps || proc.netSentBps || proc.netRecvBps" class="flex flex-wrap justify-between gap-2 text-xs text-fg-muted mt-1">
                <span v-if="proc.diskReadBps || proc.diskWriteBps" class="truncate font-mono">
                  磁盘 <span class="text-success">↓{{ formatBps(proc.diskReadBps) }}</span> <span class="text-warning ml-1">↑{{ formatBps(proc.diskWriteBps) }}</span>
                </span>
                <span v-if="proc.netSentBps || proc.netRecvBps" class="font-mono">
                  网络 <span class="text-success">↓{{ formatBps(proc.netRecvBps) }}</span> <span class="text-warning ml-1">↑{{ formatBps(proc.netSentBps) }}</span>
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  `,
});
