// 复制当前路径按钮：点击后调用 copyToClipboard，并短暂切换为对勾反馈。
import { defineComponent, onBeforeUnmount, ref } from 'vue';
import { copyToClipboard } from '../../utils/markdown.js';
import { toast } from '../../store/toast.js';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'CopyPathButton',
  components: { AppIcon },
  props: {
    path: { type: String, default: '/' },
    disabled: { type: Boolean, default: false },
    variant: { type: String, default: 'icon' }, // 'icon' | 'toolbar'
    size: { type: Number, default: 12 },
    testId: { type: String, default: 'files-copy-path' },
  },
  setup(props) {
    const copied = ref(false);
    let timer = null;

    async function copy() {
      if (props.disabled) return false;
      const target = String(props.path || '/').trim() || '/';
      const ok = await copyToClipboard(target);
      if (!ok) {
        toast.error('复制路径失败');
        return false;
      }
      copied.value = true;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        copied.value = false;
        timer = null;
      }, 1500);
      toast.success(`已复制路径：${target}`);
      return true;
    }

    onBeforeUnmount(() => {
      if (timer) clearTimeout(timer);
      timer = null;
    });

    return { copied, copy };
  },
  template: `
    <button
      type="button"
      :class="variant === 'toolbar'
        ? ['btn btn-xs hit-target shrink-0 inline-flex items-center gap-1', copied ? '!border-success/50 text-success bg-success/10' : 'text-fg-secondary']
        : ['btn btn-ghost p-0.5 shrink-0 transition-colors', copied ? 'text-success' : 'text-fg-muted hover:text-action-soft']"
      :disabled="disabled"
      :title="copied ? '已复制当前路径' : '复制当前路径'"
      aria-label="复制当前路径"
      :data-testid="testId"
      @click.stop="copy()"
    >
      <AppIcon :name="copied ? 'check' : 'copy'" :size="size" />
      <span v-if="variant === 'toolbar'" class="hidden min-[420px]:inline">{{ copied ? '已复制' : '复制路径' }}</span>
    </button>
  `,
});
