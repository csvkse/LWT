import { defineComponent } from 'vue';
import { formatBytes, formatTime } from '../../utils/format.js';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'PluginOperationPanel',
  components: { AppIcon },
  props: {
    operation: { type: Object, default: () => ({}) },
    isPolling: { type: Boolean, default: false },
    progress: { type: Number, default: null },
    progressMessage: { type: String, default: '' },
  },
  emits: ['cancel', 'download-artifact'],
  setup(props, { emit }) {
    function getStatusBadge(status) {
      switch (status) {
        case 'succeeded':
          return { label: '执行成功', class: 'border-success/50 bg-success/10 text-success' };
        case 'running':
          return { label: '正在运行', class: 'border-action/50 bg-action/10 text-action-soft animate-pulse' };
        case 'queued':
          return { label: '排队等待', class: 'border-warning/50 bg-warning/10 text-warning' };
        case 'timedOut':
          return { label: '执行超时', class: 'border-danger/50 bg-danger/10 text-danger' };
        case 'cancelled':
          return { label: '已取消', class: 'border-line-control/50 bg-fg-muted/10 text-fg-secondary' };
        case 'failed':
        default:
          return { label: '执行失败', class: 'border-danger/50 bg-danger/10 text-danger' };
      }
    }

    return {
      getStatusBadge,
      formatBytes,
      formatTime,
    };
  },
  template: `
    <div class="p-4 rounded-lg bg-surface-1/80 border border-line-subtle/50 space-y-3">
      <!-- 头部状态与操作 -->
      <div class="flex items-center justify-between text-xs">
        <div class="flex items-center gap-2">
          <span class="font-mono text-fg-secondary">操作: {{ operation?.operationId }}</span>
          <span
            v-if="operation?.status"
            class="badge text-xs"
            :class="getStatusBadge(operation.status).class"
          >
            {{ getStatusBadge(operation.status).label }}
          </span>
        </div>
        <div class="flex items-center gap-2">
          <span v-if="operation?.createdAtUtc" class="text-xs text-fg-muted">
            {{ formatTime(operation.createdAtUtc) }}
          </span>
          <button
            v-if="['queued', 'running'].includes(operation?.status)"
            type="button"
            class="btn btn-xs border-danger/40 text-danger hover:bg-danger/20"
            @click="$emit('cancel', operation?.operationId)"
          >
            取消
          </button>
        </div>
      </div>

      <!-- 进度指示器 -->
      <div v-if="['queued', 'running'].includes(operation?.status)" class="space-y-1.5">
        <div class="flex items-center justify-between text-xs">
          <span class="text-action-soft flex items-center gap-1.5">
            <span class="w-1.5 h-1.5 rounded-full bg-action animate-ping"></span>
            {{ progressMessage || (operation.status === 'running' ? '正在执行...' : '排队中...') }}
          </span>
          <span v-if="progress != null" class="font-mono text-action font-semibold">{{ progress }}%</span>
        </div>
        <div class="w-full bg-surface-2 rounded-full h-1.5 overflow-hidden">
          <div
            class="bg-action h-1.5 transition-colors duration-300"
            :style="{ width: (progress != null ? progress : 100) + '%' }"
            :class="{ 'animate-pulse': progress == null }"
          ></div>
        </div>
      </div>

      <!-- 结果/消息展示 -->
      <div v-if="operation?.result" class="space-y-2 pt-2 border-t border-line-subtle/30 text-xs">
        <div class="flex items-center justify-between">
          <span class="inline-flex items-center gap-1.5 font-medium" :class="operation.result.status === 'succeeded' ? 'text-success' : 'text-danger'">
            <AppIcon :name="operation.result.status === 'succeeded' ? 'checkCircle' : 'xCircle'" :size="14" />
            {{ operation.result.status === 'succeeded' ? '执行完成' : '执行异常' }}
          </span>
          <span v-if="operation.result.exitCode != null" class="text-xs font-mono text-fg-secondary">
            退出码: {{ operation.result.exitCode }}
          </span>
        </div>

        <div v-if="operation.result.error" class="text-danger bg-danger/10 p-2 rounded border border-danger/30 font-mono text-xs whitespace-pre-wrap">
          {{ operation.result.error }}
        </div>

        <div v-if="operation.result.message && !operation.result.error" class="text-fg-secondary text-xs">
          {{ operation.result.message }}
        </div>

        <pre
          v-if="operation.result.data"
          class="p-2.5 bg-surface-0/90 rounded border border-line-subtle/50 font-mono text-xs text-fg-secondary max-h-48 overflow-y-auto whitespace-pre-wrap select-all"
        >{{ JSON.stringify(operation.result.data, null, 2) }}</pre>

        <!-- 产物列表 -->
        <div v-if="operation.result.artifactRefs && operation.result.artifactRefs.length" class="space-y-1 pt-1">
          <div class="text-xs text-action-soft font-medium inline-flex items-center gap-1.5"><AppIcon name="package" :size="14" /> 产物下载：</div>
          <div class="flex flex-wrap gap-2">
            <button
              v-for="art in operation.result.artifactRefs"
              :key="art.artifactId"
              type="button"
              class="btn btn-xs border-action/40 text-action-soft hover:bg-action/20 flex items-center gap-1 font-mono"
              @click="$emit('download-artifact', operation.operationId, art.artifactId)"
            >
              <span><AppIcon name="save" :size="14" /> {{ art.filename || art.artifactId }}</span>
              <span class="text-xs text-fg-secondary">({{ formatBytes(art.sizeBytes) }})</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  `,
});
