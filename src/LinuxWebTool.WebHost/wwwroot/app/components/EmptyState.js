import { defineComponent } from 'vue';
import AppIcon from './AppIcon.js';

/** 统一空态：图标 + 主文案 + 说明 + 可选引导动作（Nielsen #10 帮助与文档 / 错误恢复）。 */
export default defineComponent({
  name: 'EmptyState',
  components: { AppIcon },
  props: {
    icon: { type: String, default: 'file' },
    title: { type: String, required: true },
    description: { type: String, default: '' },
    actionLabel: { type: String, default: '' },
  },
  emits: ['action'],
  setup(props, { emit }) {
    return { onAction: () => emit('action') };
  },
  template: `
    <div class="empty-state">
      <AppIcon :name="icon" :size="48" class="empty-state-icon" />
      <p class="empty-state-title">{{ title }}</p>
      <p v-if="description" class="empty-state-desc">{{ description }}</p>
      <button
        v-if="actionLabel"
        type="button"
        class="btn btn-primary btn-xs hit-target px-4"
        @click="onAction()"
      >{{ actionLabel }}</button>
      <slot></slot>
    </div>
  `,
});
