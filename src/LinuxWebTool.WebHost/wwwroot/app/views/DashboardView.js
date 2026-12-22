import { defineComponent, onActivated, onMounted, reactive } from 'vue';
import { useRouter } from 'vue-router';
import { http } from '../api/client.js';
import { API } from '../config.js';
import { formatDuration, formatTime, sourceMeta, statusMeta } from '../utils/format.js';

export default defineComponent({
  name: 'DashboardView',
  setup() {
    const router = useRouter();
    const data = reactive({
      loading: true,
      commandCount: 0,
      scheduleCount: 0,
      enabledScheduleCount: 0,
      todayExecutions: 0,
      todayFailures: 0,
      recentExecutions: [],
      recentFailures: [],
      nextRuns: [],
    });

    async function load() {
      data.loading = true;
      const result = await http(API.overview);
      data.loading = false;
      if (result.ok) { Object.assign(data, result.data);
      }
    }

    function goHistory() {
      router.push('/history');
    }

    let mountedOnce = false;
    onMounted(() => {
      mountedOnce = true;
      load();
    });

    // KeepAlive 重新激活时轻量刷新概览快照，避免长期停留在旧数据
    onActivated(() => {
      if (mountedOnce && !data.loading) load();
    });

    return { data, load, goHistory, formatTime, formatDuration, sourceMeta, statusMeta };
  },
  template: `
    <div class="flex flex-col gap-4">
      <div class="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div class="panel p-4">
          <div class="text-xs text-fg-muted mb-1">已存指令</div>
          <div class="font-display text-2xl text-action-soft">{{ data.loading ? '—' : data.commandCount }}</div>
        </div>
        <div class="panel p-4">
          <div class="text-xs text-fg-muted mb-1">定时任务（启用/全部）</div>
          <div class="font-display text-2xl text-accent-soft">{{ data.loading ? '—' : data.enabledScheduleCount }}<span class="text-sm text-fg-muted"> / {{ data.loading ? '—' : data.scheduleCount }}</span></div>
        </div>
        <div class="panel p-4">
          <div class="text-xs text-fg-muted mb-1">今日执行</div>
          <div class="font-display text-2xl text-action-soft">{{ data.loading ? '—' : data.todayExecutions }}</div>
        </div>
        <div class="panel p-4">
          <div class="text-xs text-fg-muted mb-1">今日失败</div>
          <div class="font-display text-2xl" :class="data.todayFailures > 0 ? 'text-danger' : 'text-success'">{{ data.loading ? '—' : data.todayFailures }}</div>
        </div>
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div class="panel p-4">
          <div class="flex items-center justify-between mb-3">
            <h3 class="text-sm text-fg-secondary font-medium">最近执行</h3>
            <button class="btn btn-xs" @click="goHistory()">全部历史</button>
          </div>
          <div class="overflow-x-auto card-list-viewport hidden md:block">
            <table class="data-table min-w-[28rem]">
              <thead><tr><th>时间</th><th>名称</th><th>来源</th><th>状态</th><th>耗时</th></tr></thead>
              <tbody>
                <tr v-if="data.loading && !data.recentExecutions.length"><td colspan="5" class="text-fg-muted animate-pulse">加载中…</td></tr>
                <tr v-else-if="!data.recentExecutions.length"><td colspan="5" class="text-fg-muted">暂无执行记录</td></tr>
                <tr v-for="item in data.recentExecutions" :key="item.id">
                  <td class="whitespace-nowrap text-fg-secondary">{{ formatTime(item.startTime) }}</td>
                  <td class="max-w-[8rem] truncate" :title="item.commandText">{{ item.commandName }}</td>
                  <td><span class="badge" :class="sourceMeta(item.source).class">{{ sourceMeta(item.source).label }}</span></td>
                  <td><span class="badge" :class="statusMeta(item.status).class">{{ statusMeta(item.status).label }}</span></td>
                  <td class="whitespace-nowrap text-fg-secondary">{{ formatDuration(item.durationMs) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <div class="md:hidden card-list-viewport flex flex-col gap-2" data-testid="dashboard-recent-mobile">
            <p v-if="data.loading && !data.recentExecutions.length" class="text-fg-muted text-xs animate-pulse">加载中…</p>
            <p v-else-if="!data.recentExecutions.length" class="text-fg-muted text-xs">暂无执行记录</p>
            <div v-for="item in data.recentExecutions" :key="item.id" class="border border-line-subtle/60 rounded-lg px-2.5 py-2 flex flex-col gap-1 min-w-0">
              <div class="flex items-center justify-between gap-2 min-w-0">
                <span class="text-xs font-medium text-fg-primary truncate">{{ item.commandName }}</span>
                <span class="badge shrink-0" :class="statusMeta(item.status).class">{{ statusMeta(item.status).label }}</span>
              </div>
              <div class="flex flex-wrap items-center gap-1.5 text-xs text-fg-muted">
                <span class="badge" :class="sourceMeta(item.source).class">{{ sourceMeta(item.source).label }}</span>
                <span>{{ formatTime(item.startTime) }}</span>
                <span>{{ formatDuration(item.durationMs) }}</span>
              </div>
            </div>
          </div>
        </div>

        <div class="panel p-4">
          <h3 class="text-sm text-fg-secondary font-medium mb-3">最近失败</h3>
          <div class="overflow-x-auto card-list-viewport hidden md:block">
            <table class="data-table min-w-[24rem]">
              <thead><tr><th>时间</th><th>名称</th><th>状态</th><th>退出码</th></tr></thead>
              <tbody>
                <tr v-if="data.loading && !data.recentFailures.length"><td colspan="4" class="text-fg-muted animate-pulse">加载中…</td></tr>
                <tr v-else-if="!data.recentFailures.length"><td colspan="4" class="text-fg-muted">没有失败记录</td></tr>
                <tr v-for="item in data.recentFailures" :key="item.id">
                  <td class="whitespace-nowrap text-fg-secondary">{{ formatTime(item.startTime) }}</td>
                  <td class="max-w-[8rem] truncate" :title="item.commandText">{{ item.commandName }}</td>
                  <td><span class="badge" :class="statusMeta(item.status).class">{{ statusMeta(item.status).label }}</span></td>
                  <td class="text-fg-secondary">{{ item.exitCode ?? '—' }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <div class="md:hidden card-list-viewport flex flex-col gap-2" data-testid="dashboard-failures-mobile">
            <p v-if="data.loading && !data.recentFailures.length" class="text-fg-muted text-xs animate-pulse">加载中…</p>
            <p v-else-if="!data.recentFailures.length" class="text-fg-muted text-xs">没有失败记录</p>
            <div v-for="item in data.recentFailures" :key="item.id" class="border border-line-subtle/60 rounded-lg px-2.5 py-2 flex items-center justify-between gap-2 min-w-0">
              <div class="min-w-0 flex-1">
                <div class="text-xs font-medium text-fg-primary truncate">{{ item.commandName }}</div>
                <div class="text-xs text-fg-muted">{{ formatTime(item.startTime) }} · exit {{ item.exitCode ?? '—' }}</div>
              </div>
              <span class="badge shrink-0" :class="statusMeta(item.status).class">{{ statusMeta(item.status).label }}</span>
            </div>
          </div>
        </div>
      </div>

      <div class="panel p-4">
        <h3 class="text-sm text-fg-secondary font-medium mb-3">即将执行</h3>
        <div class="flex flex-col gap-2 card-list-viewport">
          <p v-if="data.loading && !data.nextRuns.length" class="text-fg-muted text-sm animate-pulse">加载中…</p>
          <p v-else-if="!data.nextRuns.length" class="text-fg-muted text-sm">没有启用中的定时任务</p>
          <div v-for="item in data.nextRuns" :key="item.id"
               class="flex items-center gap-2 sm:gap-3 text-sm border border-line-subtle/60 rounded-lg px-3 py-2 flex-wrap">
            <span class="badge border-accent/50 text-accent-soft font-mono">{{ item.cronExpression }}</span>
            <span class="text-fg-secondary">{{ item.name }}</span>
            <span class="ml-auto text-fg-secondary font-mono text-xs whitespace-nowrap">{{ formatTime(item.nextRunTime) }}</span>
          </div>
        </div>
      </div>
    </div>
  `,
});
