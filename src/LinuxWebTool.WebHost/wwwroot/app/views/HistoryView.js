import { computed, defineComponent, onMounted, reactive, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { http } from '../api/client.js';
import { API } from '../config.js';
import { openConfirm } from '../store/modal.js';
import { toast } from '../store/toast.js';
import { SOURCE_OPTIONS, STATUS_OPTIONS, copyText, formatDuration, formatTime, sourceMeta, statusMeta } from '../utils/format.js';
import AppIcon from '../components/AppIcon.js';

export default defineComponent({
  name: 'HistoryView',
  components: { AppIcon },
  setup() {
    const route = useRoute();
    const items = ref([]);
    const total = ref(0);
    const loading = ref(false);
    const taskId = ref(route.query.taskId || '');
    const workflowId = ref(route.query.workflowId || '');
    const batchId = ref(route.query.batchId || '');
    const detail = ref(null);
    const showMobileTools = ref(false);
    const query = reactive({ page: 1, pageSize: 20, source: '', status: '', keyword: '' });

    async function load() {
      loading.value = true;
      try {
        const result = await http(API.history.list, {
          method: 'GET',
          params: {
            page: query.page,
            pageSize: query.pageSize,
            source: query.source,
            status: query.status,
            taskId: taskId.value || undefined,
            workflowId: workflowId.value || undefined,
            batchId: batchId.value || undefined,
            keyword: query.keyword || undefined,
          },
        });
        if (result.ok) {
          items.value = result.data.items;
          total.value = result.data.total;
        }
      } finally {
        loading.value = false;
      }
    }

    function search() {
      query.page = 1;
      load();
    }

    function clearTaskFilter() {
      taskId.value = '';
      search();
    }

    function clearWorkflowFilter() {
      workflowId.value = '';
      search();
    }

    function clearBatchFilter() {
      batchId.value = '';
      search();
    }

    function clearFilters() {
      query.source = '';
      query.status = '';
      query.keyword = '';
      taskId.value = '';
      workflowId.value = '';
      batchId.value = '';
      search();
    }

    function clearAll() {
      openConfirm({
        title: '清空执行历史',
        message: '将删除全部执行记录（含定时任务日志），确定？',
        confirmText: '全部清空',
        danger: true,
        onConfirm: async () => {
          const result = await http(API.history.clear, { method: 'DELETE' });
          if (result.ok) {
            toast.success('执行历史已清空');
            search();
          }
        },
      });
    }

    function clearOld() {
      openConfirm({
        title: '清理 7 天前的记录',
        message: '将删除 7 天前的执行记录，确定？',
        confirmText: '清理',
        danger: true,
        onConfirm: async () => {
          const result = await http(API.history.clear, { method: 'DELETE', params: { olderThanDays: 7 } });
          if (result.ok) {
            toast.success('旧记录已清理');
            search();
          }
        },
      });
    }

    async function copyDetail() {
      if (detail.value && await copyText([detail.value.output, detail.value.errorOutput].filter(Boolean).join('\n'))) {
        toast.success('已复制输出');
      }
    }

    // 必须用 computed：普通 reactive 对象的 getter 在模板中不会自动解包，会渲染成 {"value": N}。
    const totalPages = computed(() => Math.max(1, Math.ceil(total.value / query.pageSize)));
    function goPage(delta) {
      const next = query.page + delta;
      if (next < 1 || next > totalPages.value) return;
      query.page = next;
      load();
    }

    watch(() => route.query.taskId, (value) => {
      taskId.value = value || '';
      query.page = 1;
      load();
    });

    onMounted(load);

    return {
      items, total, loading, query, taskId, workflowId, batchId, detail, showMobileTools, load, search, clearTaskFilter, clearWorkflowFilter, clearBatchFilter, clearFilters, clearAll, clearOld,
      copyDetail, goPage, totalPages,
      SOURCE_OPTIONS, STATUS_OPTIONS, formatTime, formatDuration, sourceMeta, statusMeta,
    };
  },
  template: `
    <div class="flex flex-col gap-4">
      <!-- 移动端单行工具栏：搜索 + 查询 + 筛选折叠 -->
      <div class="md:hidden panel mobile-toolbar" data-testid="history-mobile-toolbar">
        <input class="input flex-1 min-w-0" v-model="query.keyword" placeholder="搜索名称 / 指令…" aria-label="搜索执行历史" @keyup.enter="search()" />
        <button class="btn btn-xs btn-primary hit-target shrink-0" @click="search()">查询</button>
        <button type="button" class="btn btn-xs hit-target shrink-0 inline-flex items-center gap-1 whitespace-nowrap" :class="showMobileTools ? '!border-action/50 text-action-soft bg-action/10' : ''" :aria-expanded="showMobileTools ? 'true' : 'false'" aria-controls="history-mobile-filters" @click="showMobileTools = !showMobileTools">
          <AppIcon name="sliders" :size="14" /><span>筛选</span>
          <AppIcon :name="showMobileTools ? 'chevron-up' : 'chevron-down'" :size="14" />
        </button>
      </div>
      <div v-if="showMobileTools" id="history-mobile-filters" class="md:hidden panel p-2 flex flex-wrap items-center gap-1.5">
        <select class="input flex-1 min-w-[7rem]" v-model="query.source" aria-label="来源筛选">
          <option v-for="opt in SOURCE_OPTIONS" :key="opt.label" :value="opt.value">{{ opt.label }}</option>
        </select>
        <select class="input flex-1 min-w-[7rem]" v-model="query.status" aria-label="状态筛选">
          <option v-for="opt in STATUS_OPTIONS" :key="opt.label" :value="opt.value">{{ opt.label }}</option>
        </select>
        <button class="btn btn-xs hit-target" @click="clearFilters()">重置</button>
        <button class="btn btn-xs hit-target btn-danger" @click="clearOld()">清理 7 天前</button>
        <button class="btn btn-xs hit-target btn-danger" @click="clearAll()">清空全部</button>
      </div>
      <div class="hidden md:flex panel p-3 flex-wrap items-center gap-2">
        <select class="input !w-28" v-model="query.source">
          <option v-for="opt in SOURCE_OPTIONS" :key="opt.label" :value="opt.value">{{ opt.label }}</option>
        </select>
        <select class="input !w-28" v-model="query.status">
          <option v-for="opt in STATUS_OPTIONS" :key="opt.label" :value="opt.value">{{ opt.label }}</option>
        </select>
        <input class="input !w-56" v-model="query.keyword" placeholder="搜索名称 / 指令…" @keyup.enter="search()" />
        <button class="btn btn-primary" @click="search()">查询</button>
        <button class="btn" @click="clearFilters()">重置</button>
        <span v-if="taskId" class="badge border-accent/50 text-accent-soft">
          任务 {{ taskId.slice(0, 8) }}… <button class="ml-1 hover:text-danger" @click="clearTaskFilter()" aria-label="关闭"><AppIcon name="close" :size="16" /></button>
        </span>
        <span v-if="workflowId" class="badge border-accent/50 text-accent-soft">
          工作流 {{ workflowId.slice(0, 8) }}… <button class="ml-1 hover:text-danger" @click="clearWorkflowFilter()" aria-label="关闭"><AppIcon name="close" :size="16" /></button>
        </span>
        <span v-if="batchId" class="badge border-info/50 text-info">
          批次 {{ batchId.slice(0, 10) }}… <button class="ml-1 hover:text-danger" @click="clearBatchFilter()" aria-label="关闭"><AppIcon name="close" :size="16" /></button>
        </span>
        <div class="ml-auto flex gap-2">
          <button class="btn btn-xs btn-danger" @click="clearOld()">清理 7 天前</button>
          <button class="btn btn-xs btn-danger" @click="clearAll()">清空全部</button>
        </div>
      </div>

      <div class="hidden md:block panel overflow-x-auto">
        <table class="data-table min-w-[62rem]">
          <thead>
            <tr>
              <th class="whitespace-nowrap">时间</th>
              <th class="whitespace-nowrap">来源</th>
              <th class="whitespace-nowrap">执行目标</th>
              <th class="whitespace-nowrap">名称</th>
              <th class="whitespace-nowrap">指令</th>
              <th class="whitespace-nowrap">状态</th>
              <th class="whitespace-nowrap">退出码</th>
              <th class="whitespace-nowrap">耗时</th>
              <th class="whitespace-nowrap">触发者</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!items.length && !loading"><td colspan="9" class="text-fg-muted py-8 text-center">没有执行记录</td></tr>
            <tr v-for="item in items" :key="item.id" class="cursor-pointer" @click="detail = item">
              <td class="whitespace-nowrap text-fg-secondary text-xs">{{ formatTime(item.startTime) }}</td>
              <td><span class="badge" :class="sourceMeta(item.source).class">{{ sourceMeta(item.source).label }}</span></td>
              <td class="whitespace-nowrap text-xs">
                <span v-if="item.targetType === 1" class="badge border-action/50 text-action-soft max-w-[12rem] min-w-0" :title="'远端主机 ID: ' + (item.targetHostId || '')"><AppIcon name="globe" :size="12" /><span class="truncate">{{ item.targetHostName || item.targetHostId || '远端主机' }}</span></span>
                <span v-else class="badge border-line-strong/50 text-fg-secondary"><AppIcon name="server" :size="12" /> 本地</span>
              </td>
              <td class="text-fg-primary font-medium">{{ item.commandName }}</td>
              <td class="max-w-[16rem] truncate font-mono text-xs text-action-soft" :title="item.commandText">{{ item.commandText }}</td>
              <td>
                <span class="badge" :class="statusMeta(item.status).class" :title="item.skipReason || (item.status === 4 ? item.errorOutput : '')">
                  {{ statusMeta(item.status).label }}
                </span>
              </td>
              <td class="text-fg-secondary font-mono">{{ item.exitCode ?? '—' }}</td>
              <td class="whitespace-nowrap text-fg-secondary font-mono text-xs">{{ formatDuration(item.durationMs) }}</td>
              <td class="text-fg-muted text-xs">{{ item.triggerBy }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- 移动端执行历史卡片：无横向滚动 -->
      <div class="md:hidden flex flex-col gap-2 list-viewport" data-testid="history-mobile-list">
        <div v-if="!items.length && !loading" class="panel p-6 text-center text-fg-muted text-xs">没有执行记录</div>
        <button v-for="item in items" :key="item.id" type="button" class="panel p-3 flex flex-col gap-1.5 text-left min-w-0" @click="detail = item">
          <div class="flex items-center justify-between gap-2 min-w-0">
            <span class="font-medium text-fg-primary truncate">{{ item.commandName }}</span>
            <span class="badge shrink-0" :class="statusMeta(item.status).class">{{ statusMeta(item.status).label }}</span>
          </div>
          <div class="font-mono text-xs text-action-soft truncate">{{ item.commandText }}</div>
          <div class="flex flex-wrap items-center gap-1.5 text-xs text-fg-muted">
            <span class="badge" :class="sourceMeta(item.source).class">{{ sourceMeta(item.source).label }}</span>
            <span>{{ formatTime(item.startTime) }}</span>
            <span>{{ formatDuration(item.durationMs) }}</span>
            <span>exit {{ item.exitCode ?? '—' }}</span>
          </div>
        </button>
      </div>

      <div class="flex items-center justify-between text-sm text-fg-muted">
        <span>共 {{ total }} 条</span>
        <div class="flex items-center gap-2">
          <button class="btn btn-xs" :disabled="query.page <= 1" @click="goPage(-1)">上一页</button>
          <span>{{ query.page }} / {{ totalPages }}</span>
          <button class="btn btn-xs" :disabled="query.page >= totalPages" @click="goPage(1)">下一页</button>
        </div>
      </div>

      <div v-if="detail" class="fixed inset-0 z-modal flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="执行详情">
        <div class="panel w-full max-w-3xl p-5 max-h-[90vh] flex flex-col overflow-y-auto">
          <div class="flex items-center gap-2 mb-3 flex-wrap">
            <h3 class="font-display text-base text-action-soft truncate min-w-0 max-w-xs" :title="detail.commandName">{{ detail.commandName }}</h3>
            <span class="badge shrink-0" :class="sourceMeta(detail.source).class">{{ sourceMeta(detail.source).label }}</span>
            <span v-if="detail.targetType === 1" class="badge shrink-0 border-action/50 text-action-soft max-w-[12rem] min-w-0"><AppIcon name="globe" :size="12" /><span class="truncate">{{ detail.targetHostName || detail.targetHostId || '远端主机' }}</span></span>
            <span v-else class="badge shrink-0 border-line-strong/50 text-fg-secondary"><AppIcon name="server" :size="12" /> 本地</span>
            <span v-if="detail.batchId" class="badge shrink-0 border-info/50 text-info">批次: {{ detail.batchId.slice(0, 10) }}… (步 {{ detail.stepOrder }})</span>
            <span v-if="detail.workflowId" class="badge shrink-0 border-accent/50 text-accent-soft">工作流: {{ detail.workflowId.slice(0, 8) }}…</span>
            <span class="badge shrink-0" :class="statusMeta(detail.status).class">{{ statusMeta(detail.status).label }}</span>
            <span class="text-xs text-fg-muted shrink-0">{{ formatTime(detail.startTime) }} · exit {{ detail.exitCode ?? '—' }} · {{ formatDuration(detail.durationMs) }} · by {{ detail.triggerBy }}</span>
            <button class="btn btn-xs ml-auto shrink-0" @click="detail = null" aria-label="关闭"><AppIcon name="close" :size="16" /></button>
          </div>
          <div v-if="detail.skipReason" class="border border-warning/50 bg-warning/10 text-warning text-xs rounded-lg p-2.5 mb-3 font-mono flex items-start gap-1.5">
            <AppIcon class="shrink-0 mt-0.5" name="alert" :size="14" /><span>任务跳过原因：{{ detail.skipReason }}</span>
          </div>
          <div class="font-mono text-xs text-fg-secondary border border-line-subtle rounded-lg px-3 py-2 mb-3 break-all">{{ detail.commandText }}</div>
          <div class="output-block max-h-72 overflow-y-auto whitespace-pre-wrap break-all">{{ detail.output || '(无标准输出)' }}</div>
          <div v-if="detail.errorOutput" class="output-block mt-2 !border-danger/30 text-danger max-h-48 overflow-y-auto whitespace-pre-wrap break-all">{{ detail.errorOutput }}</div>
          <div class="flex justify-end gap-2 mt-4 shrink-0">
            <button class="btn" @click="copyDetail()">复制输出</button>
            <button class="btn btn-primary" @click="detail = null">关闭</button>
          </div>
        </div>
      </div>
    </div>
  `,
});
