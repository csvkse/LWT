import { computed, defineComponent, onUnmounted, ref, watch } from 'vue';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import AppIcon from '../AppIcon.js';

const COOLDOWN_SECONDS = 3;

export default defineComponent({
  name: 'DangerConfirmModal',
  components: { AppIcon },
  props: {
    open: { type: Boolean, default: false },
    action: { type: String, default: '' },
    target: { type: String, default: '' },
    params: { type: Object, default: () => ({}) },
    title: { type: String, default: '' },
    scope: { type: String, default: 'host' },
    prepareUrl: { type: String, default: '' },
  },
  emits: ['close', 'confirm', 'update:open'],
  setup(props, { emit }) {
    const loading = ref(false);
    const error = ref('');
    const profile = ref(null);
    const acknowledged = ref(false);
    const typedTarget = ref('');
    const countdown = ref(0);
    let timer = null;
    let requestSeq = 0;

    function clearTimer() {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    }

    function resetState() {
      clearTimer();
      loading.value = false;
      error.value = '';
      profile.value = null;
      acknowledged.value = false;
      typedTarget.value = '';
      countdown.value = 0;
    }

    const displayTitle = computed(() => props.title || '高危操作确认');
    const customPrepare = computed(() => Boolean(props.prepareUrl));
    const previewText = computed(() => profile.value?.preview || profile.value?.summary || '无预览信息');
    const warnings = computed(() => (Array.isArray(profile.value?.warnings) ? profile.value.warnings : []));
    const effectiveScope = computed(() => (props.scope === 'container' ? 'container' : 'host'));
    const scopeLabel = computed(() => (effectiveScope.value === 'container' ? '[当前容器]' : '[宿主主机]'));
    const riskLevel = computed(() => {
      const raw = String(profile.value?.riskLevel ?? '').toUpperCase();
      if (raw === 'L3' || raw === '3') return 'L3';
      if (raw === 'L2' || raw === '2') return 'L2';
      return raw || 'L2';
    });
    const requireTyped = computed(() => profile.value?.requireTypedTarget ?? props.target ?? '');
    const typedMatched = computed(() => requireTyped.value.length > 0 && typedTarget.value === requireTyped.value);

    const canConfirm = computed(() => {
      if (!profile.value?.confirmToken || loading.value || error.value) return false;
      if (riskLevel.value === 'L3') return typedMatched.value && countdown.value <= 0;
      if (riskLevel.value === 'L2') return acknowledged.value;
      return true;
    });

    function tickCountdown() {
      if (countdown.value > 0) countdown.value -= 1;
      if (countdown.value <= 0) clearTimer();
    }

    function startCountdown() {
      clearTimer();
      countdown.value = COOLDOWN_SECONDS;
      timer = setInterval(tickCountdown, 1000);
    }

    async function prepare() {
      resetState();
      if (!props.action || !props.target) {
        error.value = '缺少高危操作动作或目标';
        return;
      }
      const seq = ++requestSeq;
      loading.value = true;
      try {
        const params = props.params || {};
        const body = { action: props.action, target: props.target, params };
        if (customPrepare.value && props.prepareUrl) {
          // 节点运维预检接口按顶层字段解析 mode/paused/restoreDatabase，同时保留通用 { action, target, params } 契约。
          for (const [key, value] of Object.entries(params)) {
            if (!(key in body)) body[key] = value;
          }
        } else if (props.scope) {
          body.scope = effectiveScope.value;
        }
        const options = { method: 'POST', body, suppressErrorToast: true };
        if (!customPrepare.value) options.params = { scope: effectiveScope.value };
        const res = await http(customPrepare.value && props.prepareUrl ? props.prepareUrl : API.services.opsPrepare, options);
        if (seq !== requestSeq) return;
        if (res.ok && res.data?.confirmToken) {
          profile.value = res.data;
          if (riskLevel.value === 'L3') startCountdown();
        } else {
          error.value = res.message || '高危操作预检失败';
        }
      } catch (err) {
        if (seq !== requestSeq) return;
        error.value = '预检请求异常: ' + err.message;
      } finally {
        if (seq === requestSeq) loading.value = false;
      }
    }

    function close() {
      clearTimer();
      emit('update:open', false);
      emit('close');
    }

    function confirm() {
      if (!canConfirm.value) return;
      emit('confirm', {
        confirmToken: profile.value.confirmToken,
        typedTarget: riskLevel.value === 'L3' ? typedTarget.value : null,
      });
    }

    function onKeydown(event) {
      if (props.open && event.key === 'Escape') close();
    }

    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('keydown', onKeydown);
    }
    onUnmounted(() => {
      clearTimer();
      if (typeof window !== 'undefined' && window.removeEventListener) {
        window.removeEventListener('keydown', onKeydown);
      }
    });

    watch(() => props.open, (isOpen) => {
      if (isOpen) prepare();
      else resetState();
    }, { immediate: true });

    return {
      loading, error, profile, acknowledged, typedTarget, countdown,
      displayTitle, riskLevel, requireTyped, typedMatched, canConfirm,
      effectiveScope, scopeLabel, customPrepare, previewText, warnings,
      tickCountdown, prepare, close, confirm,
    };
  },
  template: `
    <div v-if="open" class="fixed inset-0 z-modal flex items-center justify-center bg-scrim-strong p-4 backdrop-blur-sm" role="dialog" aria-modal="true" :aria-label="displayTitle" @click.self="close()">
      <div class="panel max-w-lg w-full max-h-[90vh] flex flex-col border-danger/50 shadow-2xl">
        <div class="p-3.5 border-b border-line-subtle/50 flex items-center justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <AppIcon class="text-danger" name="alert" :size="16" />
            <span class="font-display font-semibold text-fg-primary text-sm truncate">{{ displayTitle }}</span>
            <span class="badge text-xs shrink-0" :class="effectiveScope === 'container' ? 'border-action/50 text-action-soft bg-action/10' : 'border-warning/50 text-warning bg-warning/10'">{{ scopeLabel }}</span>
            <span v-if="profile" class="badge text-xs shrink-0 border-danger/50 text-danger bg-danger/10">{{ riskLevel }}</span>
          </div>
          <button type="button" class="btn btn-xs shrink-0" @click="close()"><AppIcon name="close" :size="14" /> 取消</button>
        </div>

        <div class="p-4 flex-1 overflow-y-auto flex flex-col gap-3">
          <div class="text-xs text-fg-secondary break-all">
            动作: <span class="font-mono text-fg-primary">{{ action }}</span>
            <span class="mx-1.5 text-fg-muted">|</span>
            目标: <span class="font-mono text-fg-primary">{{ target }}</span>
            <span class="mx-1.5 text-fg-muted">|</span>
            作用域: <span class="font-mono text-fg-primary">{{ scopeLabel }}</span>
          </div>

          <div v-if="loading" class="text-xs text-action text-center py-6 animate-pulse">正在执行高危操作预检...</div>
          <div v-else-if="error" class="panel p-3 border-danger/50 text-danger text-xs break-words">{{ error }}</div>
          <template v-else-if="profile">
            <div v-if="riskLevel === 'L3'" class="panel p-3 border-danger/50 bg-danger/10 text-danger text-xs break-words">
              <div class="font-semibold mb-1">极高危操作警告</div>
              <div>此操作不可逆或影响范围极大，请仔细核对 Dry-Run 预览后手动输入目标标识。</div>
            </div>

            <div class="panel p-3 bg-surface-sunken border-line-subtle/60">
              <div class="text-xs text-fg-muted mb-1">{{ riskLevel === 'L3' ? 'Dry-Run 预览' : '影响面预览' }}</div>
              <pre class="font-mono text-xs text-fg-secondary whitespace-pre-wrap break-words select-text">{{ previewText }}</pre>
            </div>

            <div v-if="warnings.length" class="panel p-3 border-warning/50 bg-warning/10 text-xs text-warning flex flex-col gap-1">
              <div class="font-semibold">风险提示</div>
              <div v-for="(warning, idx) in warnings" :key="idx" class="break-words">{{ warning }}</div>
            </div>

            <label v-if="riskLevel === 'L2'" class="flex items-start gap-2 text-xs text-fg-primary cursor-pointer select-none">
              <input v-model="acknowledged" type="checkbox" class="mt-0.5" />
              <span>我已核对影响并确认执行</span>
            </label>

            <div v-if="riskLevel === 'L3'" class="flex flex-col gap-1.5">
              <label class="text-xs text-fg-secondary">请手动输入目标标识 <span class="font-mono text-danger break-all">{{ requireTyped }}</span></label>
              <input
                v-model="typedTarget"
                type="text"
                class="input font-mono w-full"
                :placeholder="requireTyped"
                autocomplete="off"
                spellcheck="false"
              />
              <div class="flex items-center justify-between gap-2 text-xs">
                <span :class="typedMatched ? 'text-success' : 'text-fg-muted'">{{ typedMatched ? '目标标识已匹配' : '必须与目标标识完全一致' }}</span>
                <span v-if="countdown > 0" class="text-warning">冷却倒计时 {{ countdown }} 秒</span>
              </div>
            </div>
          </template>
        </div>

        <div class="p-3 border-t border-line-subtle/50 flex items-center justify-end gap-2">
          <button type="button" class="btn btn-xs" @click="close()">取消</button>
          <button type="button" class="btn btn-xs btn-danger" :disabled="!canConfirm" @click="confirm()">
            <AppIcon name="check" :size="14" /> 确认执行
          </button>
        </div>
      </div>
    </div>
  `,
});
