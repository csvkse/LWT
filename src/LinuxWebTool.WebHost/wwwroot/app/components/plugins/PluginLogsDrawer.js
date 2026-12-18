import { defineComponent, onUnmounted, ref, watch } from 'vue';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { toast } from '../../store/toast.js';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'PluginLogsDrawer',
  components: { AppIcon },
  props: {
    closeOnBackdrop: { type: Boolean, default: true },
    show: {
      type: Boolean,
      default: false,
    },
    plugin: {
      type: Object,
      default: null,
    },
  },
  emits: ['close'],
  setup(props, { emit }) {
    const loading = ref(false);
    const logs = ref([]);
    const autoRefresh = ref(true);
    let timer = null;

    watch(
      () => [props.show, props.plugin],
      ([show, p]) => {
        if (show && p) {
          fetchLogs();
          startTimer();
        } else {
          stopTimer();
        }
      },
      { immediate: true }
    );

    function startTimer() {
      stopTimer();
      timer = setInterval(() => {
        if (autoRefresh.value) {
          fetchLogs(false);
        }
      }, 2000);
    }

    function stopTimer() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    }

    onUnmounted(() => {
      stopTimer();
    });

    async function fetchLogs(showSpinner = true) {
      if (!props.plugin) return;
      if (showSpinner) loading.value = true;
      try {
        const res = await http(API.plugins.logs(props.plugin.id, 200));
        if (res.ok && Array.isArray(res.data)) {
          logs.value = res.data;
        }
      } catch (err) {
        if (showSpinner) toast.error('获取日志异常: ' + err.message);
      } finally {
        if (showSpinner) loading.value = false;
      }
    }

    function clearViewer() {
      logs.value = [];
    }

    function handleClose() {
      stopTimer();
      emit('close');
    }

    return {
      loading,
      logs,
      autoRefresh,
      fetchLogs,
      clearViewer,
      handleClose,
    };
  },
  template: `
    <div v-if="show && plugin" class="fixed inset-0 z-dropdown flex items-center justify-end bg-scrim backdrop-blur-sm" role="dialog" aria-modal="true" aria-label="插件运行日志" @click.self="closeOnBackdrop && handleClose()">
      <div class="panel w-full max-w-2xl h-full p-0 flex flex-col border-l border-action/40 rounded-none shadow-2xl">
        <!-- 抽屉头部 -->
        <div class="px-4 py-3 bg-surface-1 border-b border-line-subtle/60 flex items-center justify-between shrink-0">
          <div class="flex items-center gap-2 min-w-0">
            <AppIcon class="text-lg" name="book" :size="16" />
            <div class="min-w-0">
              <div class="font-display font-semibold text-fg-primary text-sm truncate">
                运行日志 - {{ plugin.name }}
              </div>
              <div class="text-xs text-fg-secondary font-mono truncate">
                ID: {{ plugin.id }} | 状态: {{ plugin.state === 2 ? '运行中' : '空闲' }}
              </div>
            </div>
          </div>

          <div class="flex items-center gap-2">
            <label class="flex items-center gap-1.5 text-xs text-fg-secondary cursor-pointer select-none">
              <input
                v-model="autoRefresh"
                type="checkbox"
                class="rounded bg-surface-1 border-line-strong text-action"
              />
              <span>自动刷新</span>
            </label>
            <button
              type="button"
              class="btn btn-ghost btn-xs p-1 text-fg-secondary hover:text-fg-primary"
              title="清空日志面板"
              @click="clearViewer()"
            >
              清空
            </button>
            <button
              type="button"
              class="btn btn-ghost btn-xs p-1 text-fg-secondary hover:text-fg-primary"
              @click="handleClose()"
             aria-label="关闭"><AppIcon name="close" :size="16" /></button>
          </div>
        </div>

        <!-- 日志内容滚动区 -->
        <div class="flex-1 p-3 bg-surface-0 overflow-y-auto font-mono text-xs space-y-1 select-text">
          <div v-if="loading && logs.length === 0" class="text-fg-muted italic py-4 text-center">
            正在读取日志...
          </div>
          <div v-else-if="logs.length === 0" class="text-fg-muted italic py-4 text-center">
            暂无日志输出记录
          </div>
          <div
            v-for="(line, idx) in logs"
            :key="idx"
            class="text-fg-secondary leading-relaxed break-all border-b border-line-subtle/50 pb-0.5"
            :class="{
              'text-danger': line.includes('[ERR]') || line.includes('Error') || line.includes('Exception'),
              'text-warning': line.includes('[WARN]') || line.includes('Warning'),
              'text-action-soft': line.includes('[SYS]'),
            }"
          >
            {{ line }}
          </div>
        </div>

        <!-- 底部状态 -->
        <div class="px-4 py-2 bg-surface-1 border-t border-line-subtle/40 text-xs text-fg-secondary flex items-center justify-between shrink-0">
          <span>共 {{ logs.length }} 行日志</span>
          <button
            type="button"
            class="btn btn-ghost btn-xs text-action hover:underline"
            @click="fetchLogs(true)"
          >
            手动刷新
          </button>
        </div>
      </div>
    </div>
  `,
});
