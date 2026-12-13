import { defineComponent } from 'vue';
import { toastState, dismiss } from '../store/toast.js';
import AppIcon from './AppIcon.js';

const TYPE_CLASS = {
  success: 'border-success/50 text-success',
  error: 'border-danger/50 text-danger',
  warning: 'border-warning/50 text-warning',
  info: 'border-action/50 text-action-soft',
};

const TYPE_ICON = { success: 'checkCircle', error: 'xCircle', warning: 'alert', info: 'info' };

export default defineComponent({
  name: 'ToastHost',
  components: { AppIcon },
  data() {
    return { toastState };
  },
  methods: {
    dismiss,
    iconOf(type) {
      return TYPE_ICON[type] || TYPE_ICON.info;
    },
    classOf(type) {
      return TYPE_CLASS[type] || TYPE_CLASS.info;
    },
  },
  template: `
    <div class="fixed top-4 right-4 z-toast flex flex-col gap-2 w-80 max-w-[90vw]">
      <div
        v-for="item in toastState.items"
        :key="item.id"
        class="px-4 py-2.5 flex items-start gap-2 text-sm shadow-lg backdrop-blur rounded-xl border bg-surface-1/95"
        :class="classOf(item.type)"
      >
        <AppIcon class="mt-0.5 shrink-0" :name="iconOf(item.type)" :size="16" />
        <span class="flex-1 break-all text-fg-primary">{{ item.message }}</span>
        <button class="text-fg-muted hover:text-fg-primary" @click="dismiss(item.id)" aria-label="关闭"><AppIcon name="close" :size="16" /></button>
      </div>
    </div>
  `,
});
