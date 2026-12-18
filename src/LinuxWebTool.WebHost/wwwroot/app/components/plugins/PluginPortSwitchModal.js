import { defineComponent, ref, watch } from 'vue';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { toast } from '../../store/toast.js';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'PluginPortSwitchModal',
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
  emits: ['close', 'switched'],
  setup(props, { emit }) {
    const targetPort = ref(18001);
    const restartIfRunning = ref(true);
    const checking = ref(false);
    const submitting = ref(false);
    const checkResult = ref(null);
    let checkDebounceTimer = null;

    watch(
      () => [props.show, props.plugin],
      ([show, p]) => {
        if (show && p) {
          const current = p.allocatedPort || p.manifest?.network?.port || 18001;
          targetPort.value = current;
          checkResult.value = null;
          triggerPortCheck(current);
        }
      },
      { immediate: true }
    );

    function onPortInput() {
      if (checkDebounceTimer) clearTimeout(checkDebounceTimer);
      checkDebounceTimer = setTimeout(() => {
        if (targetPort.value >= 1024 && targetPort.value <= 65535) {
          triggerPortCheck(targetPort.value);
        } else {
          checkResult.value = {
            isAvailable: false,
            message: '端口号必须在 1024 - 65535 范围内',
          };
        }
      }, 350);
    }

    async function triggerPortCheck(port) {
      if (!props.plugin) return;
      checking.value = true;
      try {
        const res = await http(API.plugins.checkPort(props.plugin.id, port), { method: 'GET' });
        if (res && res.data) {
          checkResult.value = res.data;
        } else {
          checkResult.value = { isAvailable: false, message: res?.message || '探测失败' };
        }
      } catch (err) {
        checkResult.value = { isAvailable: false, message: '端口探测异常: ' + err.message };
      } finally {
        checking.value = false;
      }
    }

    function applyRecommended() {
      if (checkResult.value?.recommendedPort) {
        targetPort.value = checkResult.value.recommendedPort;
        triggerPortCheck(targetPort.value);
      }
    }

    async function handleConfirm() {
      if (!props.plugin) return;
      if (targetPort.value < 1024 || targetPort.value > 65535) {
        toast.error('目标端口必须在 1024 到 65535 范围内');
        return;
      }

      submitting.value = true;
      try {
        const res = await http(API.plugins.switchPort(props.plugin.id), {
          method: 'POST',
          body: {
            newPort: Number(targetPort.value),
            restartIfRunning: Boolean(restartIfRunning.value),
          },
        });

        if (res.ok && res.data?.success) {
          toast.success(res.data.message || `端口已成功切换至 ${targetPort.value}`);
          emit('switched', { plugin: props.plugin, newPort: targetPort.value });
          emit('close');
        } else {
          toast.error(res.message || res.data?.message || '切换端口失败');
        }
      } catch (err) {
        toast.error('请求切换端口异常: ' + err.message);
      } finally {
        submitting.value = false;
      }
    }

    function handleBackdropClick() {
      if (!props.closeOnBackdrop) return;
      if (!submitting.value && !checking.value) emit('close');
    }

    return {
      handleBackdropClick,
      targetPort,
      restartIfRunning,
      checking,
      submitting,
      checkResult,
      onPortInput,
      applyRecommended,
      handleConfirm,
    };
  },
  template: `
    <div v-if="show" class="fixed inset-0 z-dropdown flex items-center justify-center p-4 bg-scrim-strong backdrop-blur-sm" role="dialog" aria-modal="true" aria-label="快速切换微服务端口" @click.self="handleBackdropClick()">
      <div class="panel max-w-md w-full p-5 border border-action/30 bg-surface-1/95 shadow-2xl animate-fade-in flex flex-col gap-4">
        <!-- 弹窗标题 -->
        <div class="flex items-center justify-between border-b border-line-subtle/50 pb-3">
          <div class="flex items-center gap-2">
            <AppIcon class="text-xl" name="shuffle" :size="16" />
            <div>
              <h3 class="font-display font-semibold text-fg-primary text-sm">快速切换微服务端口</h3>
              <p class="text-xs text-fg-secondary font-mono">{{ plugin?.name }} ({{ plugin?.id }})</p>
            </div>
          </div>
          <button @click="$emit('close')" class="text-fg-secondary hover:text-fg-primary text-lg leading-none">&times;</button>
        </div>

        <!-- 端口状态概览 -->
        <div class="bg-surface-2/60 p-3 rounded-lg border border-line-strong/50 flex flex-col gap-1.5 text-xs">
          <div class="flex justify-between items-center">
            <span class="text-fg-secondary">预设配置端口:</span>
            <span class="font-mono text-fg-primary font-medium">:{{ plugin?.manifest?.network?.port || '未定义' }}</span>
          </div>
          <div class="flex justify-between items-center">
            <span class="text-fg-secondary">当前运行端口:</span>
            <span class="font-mono" :class="plugin?.isPortAvoided ? 'text-warning font-semibold' : 'text-action-soft font-medium'">
              {{ plugin?.allocatedPort ? ':' + plugin.allocatedPort : '未分配 (服务已停止)' }}
            </span>
          </div>
          <div v-if="plugin?.isPortAvoided" class="mt-1 p-2 rounded bg-warning/10 border border-warning/30 text-warning text-xs">
            <span class="inline-flex items-start gap-1.5"><AppIcon class="shrink-0 mt-0.5" name="alert" :size="14" /><span>{{ plugin.portConflictReason || '声明目标端口被外部进程占用，系统已自动避让启动。' }}</span></span>
          </div>
        </div>

        <!-- 目标端口输入与实时探活 -->
        <div class="flex flex-col gap-1.5">
          <label class="text-xs font-medium text-fg-secondary">目标端口 (1024 - 65535)</label>
          <div class="flex gap-2">
            <div class="relative flex-1">
              <span class="absolute left-3 top-1/2 -translate-y-1/2 font-mono text-fg-muted text-xs">:</span>
              <input
                v-model.number="targetPort"
                @input="onPortInput"
                type="number"
                min="1024"
                max="65535"
                class="w-full pl-6 pr-3 py-1.5 bg-surface-0 border border-line-subtle/60 rounded text-fg-primary font-mono text-sm focus:border-action focus:outline-none"
                placeholder="例如 18005"
              />
            </div>
            <button
              v-if="checkResult?.recommendedPort && checkResult.recommendedPort !== targetPort"
              @click="applyRecommended()"
              type="button"
              class="px-2.5 py-1.5 bg-action/10 hover:bg-action/20 text-action-soft border border-action/30 rounded text-xs shrink-0 flex items-center gap-1 transition-colors"
              title="一键填入系统推荐的下一个完全空闲端口"
            >
              <AppIcon name="bulb" :size="14" /> 推荐: {{ checkResult.recommendedPort }}
            </button>
          </div>

          <!-- 实时探针结果指示 -->
          <div class="text-xs min-h-[1.25rem] flex items-center gap-1.5">
            <span v-if="checking" class="text-fg-secondary animate-pulse">正在检测端口可用性...</span>
            <template v-else-if="checkResult">
              <span v-if="checkResult.isAvailable" class="text-success flex items-center gap-1">
                <AppIcon name="checkCircle" :size="16" /> {{ checkResult.message || '端口空闲可用' }}
              </span>
              <span v-else class="text-danger flex items-center gap-1">
                <AppIcon name="xCircle" :size="16" /> {{ checkResult.message || '端口不可用' }}
              </span>
            </template>
          </div>
        </div>

        <!-- 选项：自动重启 -->
        <div class="flex items-center gap-2 pt-1 border-t border-line-subtle/30">
          <input
            id="restartIfRunning"
            v-model="restartIfRunning"
            type="checkbox"
            class="rounded bg-surface-0 border-line-subtle/60 text-action focus:ring-0 focus:ring-offset-0"
          />
          <label for="restartIfRunning" class="text-xs text-fg-secondary cursor-pointer select-none">
            保存后自动重启微服务（平滑热重载并同步网关）
          </label>
        </div>

        <!-- 操作按钮 -->
        <div class="flex justify-end gap-2 pt-2 border-t border-line-subtle/50">
          <button
            @click="$emit('close')"
            type="button"
            class="px-3 py-1.5 rounded text-xs text-fg-secondary hover:text-fg-primary hover:bg-surface-2 transition-colors"
          >
            取消
          </button>
          <button
            @click="handleConfirm()"
            :disabled="submitting || (checkResult && !checkResult.isAvailable)"
            type="button"
            class="btn btn-primary btn-xs flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <span v-if="submitting" class="animate-spin text-xs"><AppIcon name="refresh" :size="16" /></span>
            <span>{{ submitting ? '正在切换...' : '确认切换' }}</span>
          </button>
        </div>
      </div>
    </div>
  `,
});
