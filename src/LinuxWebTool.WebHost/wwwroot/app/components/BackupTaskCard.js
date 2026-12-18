import { computed, defineComponent } from 'vue';
import TaskProgressMonitor from './TaskProgressMonitor.js';
import AppIcon from './AppIcon.js';

// 移动端专用备份与同步任务赛博卡片组件（响应式触控友好布局）
export default defineComponent({
  name: 'BackupTaskCard',
  components: { AppIcon, TaskProgressMonitor },
  props: {
    task: { type: Object, required: true },
    progress: { type: Object, default: () => ({}) },
    mode: { type: String, default: 'backup' }, // 'backup' | 'sync'
  },
  emits: ['run', 'cancel', 'resume', 'snapshots', 'records', 'edit', 'delete', 'jump'],
  setup(props, { emit }) {
    const isRunning = computed(() => {
      return props.task.lastRunStatus === 'Running' || Boolean(props.progress?.isRunning);
    });

    const isAutoPaused = computed(() => {
      return props.task.lastRunStatus === 'AutoPaused';
    });

    function formatTime(t) {
      if (!t) return '';
      const d = new Date(t);
      const pad = (x) => String(x).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }

    function onRun() {
      emit('run', props.task);
    }

    function onCancel() {
      emit('cancel', props.task);
    }

    function onResume() {
      emit('resume', props.task);
    }

    function onSnapshots() {
      emit('snapshots', props.task);
    }

    function onRecords() {
      emit('records', props.task.id);
    }

    function onEdit() {
      emit('edit', props.task);
    }

    function onDelete() {
      emit('delete', props.task);
    }

    function onJump(path) {
      if (path) emit('jump', path);
    }

    return {
      isRunning,
      isAutoPaused,
      formatTime,
      onRun,
      onCancel,
      onResume,
      onSnapshots,
      onRecords,
      onEdit,
      onDelete,
      onJump,
    };
  },
  template: `
    <div
      class="panel p-3.5 flex flex-col gap-2.5 transition-colors"
      :class="isRunning ? 'border-action/50 shadow-[0_0_12px_rgba(34,211,238,0.12)]' : ''"
    >
      <!-- 卡片头部：任务标题、模式与状态徽标 -->
      <div class="flex items-start justify-between gap-2">
        <div class="flex items-center gap-2 min-w-0 flex-1">
          <span class="font-display font-semibold text-fg-primary text-sm truncate" :title="task.name">
            {{ task.name }}
          </span>
          <span v-if="!task.enabled" class="badge border-line-strong/60 text-fg-muted shrink-0">停用</span>
          <span class="badge border-action/30 text-action-soft text-xs shrink-0">
            {{ mode === 'sync' ? '直接镜像' : '增量快照' }}
          </span>
        </div>

        <!-- 状态标签 -->
        <div class="shrink-0">
          <span
            v-if="isRunning"
            class="badge border-action/50 bg-action/10 text-action-soft font-medium animate-pulse"
          >
            <AppIcon name="zap" :size="12" /> 运行中 {{ progress?.filePercent ? '(' + progress.filePercent.toFixed(0) + '%)' : '' }}
          </span>
          <span
            v-else-if="isAutoPaused"
            class="badge border-warning/50 bg-warning/10 text-warning font-medium"
            :title="task.autoPausedReason || task.lastRunMessage"
          >
            <AppIcon name="alert" :size="12" /> 自动暂停
          </span>
          <span
            v-else
            class="badge"
            :class="task.lastRunStatus === 'Success'
              ? 'border-success/50 text-success'
              : (task.lastRunStatus === 'Failed' ? 'border-danger/50 text-danger' : 'border-line-strong/50 text-fg-secondary')"
          >
            {{ task.lastRunStatus === 'Success' ? '成功' : (task.lastRunStatus === 'Failed' ? '失败' : (task.lastRunStatus || '未运行')) }}
          </span>
        </div>
      </div>

      <!-- 路径信息：源端 -> 目标端 (支持直达文件管理器) -->
      <div class="bg-surface-sunken rounded p-2 text-xs font-mono space-y-1.5 border border-line-subtle/30">
        <div class="flex items-center justify-between gap-1.5 text-action-soft">
          <div class="flex items-center gap-1.5 min-w-0 truncate" :title="task.sourcePath">
            <span class="text-fg-muted text-xs shrink-0">源端:</span>
            <span class="truncate">{{ task.sourcePath }}</span>
          </div>
          <button
            type="button"
            class="text-xs px-1.5 py-0.5 rounded border border-action/30 text-action-soft hover:bg-action/20 shrink-0 inline-flex items-center gap-1 transition-colors"
            title="在文件管理器中打开源端目录"
            @click.stop="onJump(task.sourcePath)"
          >
            <AppIcon name="folderOpen" :size="14" /> 打开
          </button>
        </div>
        <div class="flex items-center justify-between gap-1.5 text-fg-secondary">
          <div class="flex items-center gap-1.5 min-w-0 truncate" :title="task.targetPath">
            <span class="text-fg-muted text-xs shrink-0">目标:</span>
            <span class="truncate">{{ task.targetPath }}</span>
          </div>
          <button
            type="button"
            class="text-xs px-1.5 py-0.5 rounded border border-line-strong/50 text-fg-secondary hover:bg-surface-3/50 hover:text-fg-primary shrink-0 inline-flex items-center gap-1 transition-colors"
            title="在文件管理器中打开目标目录"
            @click.stop="onJump(task.targetPath)"
          >
            <AppIcon name="folderOpen" :size="14" /> 打开
          </button>
        </div>
      </div>

      <!-- 调度与策略标签 -->
      <div class="flex flex-wrap items-center gap-1.5 text-xs text-fg-secondary">
        <span class="badge border-line-strong bg-surface-1/60 font-mono text-fg-secondary py-0.5">
          <AppIcon name="clock" :size="12" /> {{ task.cronDescription || task.cronExpression }}
        </span>
        <span v-if="mode === 'backup'" class="badge border-line-strong bg-surface-1/60 text-fg-secondary py-0.5">
          GFS: {{ task.keepDays }}天 · {{ task.keepWeeks }}周 · {{ task.keepMonths }}月
        </span>
        <span v-else class="badge border-line-strong bg-surface-1/60 text-fg-secondary py-0.5">
          {{ task.syncDirection === 1 ? '单向镜像' : '单向累加' }}
          {{ task.syncDirection === 1 && task.deleteHandling === 2 ? '(回收站 ' + task.trashRetentionDays + '天)' : '' }}
        </span>
        <span v-if="task.lastRunTime" class="text-fg-muted ml-auto">
          {{ formatTime(task.lastRunTime) }}
        </span>
      </div>

      <!-- 运行期实时进度面板 -->
      <TaskProgressMonitor
        v-if="isRunning"
        :progress="progress"
        variant="card"
      />

      <!-- 移动端触控友好操作按钮条 -->
      <div class="card-actions pt-1 border-t border-line-subtle/40">
        <!-- 主操作按钮 -->
        <button
          v-if="isAutoPaused"
          type="button"
          class="btn btn-xs hit-target border-warning/50 text-warning hover:bg-warning/20"
          @click="onResume()"
        >
          恢复调度
        </button>
        <button
          v-else-if="isRunning"
          type="button"
          class="btn btn-xs hit-target border-danger/50 text-danger hover:bg-danger/20"
          @click="onCancel()"
        >
          终止任务
        </button>
        <button
          v-else
          type="button"
          class="btn btn-xs hit-target btn-primary"
          @click="onRun()"
        >
          {{ mode === 'sync' ? '立即同步' : '立即备份' }}
        </button>

        <!-- 辅助操作按钮 -->
        <button
          v-if="mode === 'backup'"
          type="button"
          class="btn btn-xs hit-target"
          @click="onSnapshots()"
        >
          快照
        </button>
        <button
          type="button"
          class="btn btn-xs hit-target"
          @click="onRecords()"
        >
          记录
        </button>
        <button
          type="button"
          class="btn btn-xs hit-target"
          @click="onEdit()"
        >
          编辑
        </button>
        <button
          type="button"
          class="btn btn-xs hit-target btn-danger"
          @click="onDelete()"
        >
          删除
        </button>
      </div>
    </div>
  `,
});
