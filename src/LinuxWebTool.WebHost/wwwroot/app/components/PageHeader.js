import { defineComponent } from 'vue';
import AppIcon from './AppIcon.js';

/**
 * 移动端页面骨架：返回/标题/右侧操作。
 * 一级页无返回；二级页（集合页、详情页）显示返回。
 */
export default defineComponent({
  name: 'PageHeader',
  components: { AppIcon },
  props: {
    title: { type: String, required: true },
    back: { type: Boolean, default: false },
    backLabel: { type: String, default: '返回' },
  },
  emits: ['back'],
  setup(props, { emit }) {
    return { onBack: () => emit('back') };
  },
  template: `
    <div class="page-header">
      <button
        v-if="back"
        type="button"
        class="btn btn-xs hit-target"
        :aria-label="backLabel"
        @click="onBack()"
      >
        <AppIcon name="back" :size="18" />
      </button>
      <h1 class="page-title truncate min-w-0 flex-1">{{ title }}</h1>
      <div class="flex items-center gap-1 shrink-0">
        <slot name="actions"></slot>
      </div>
    </div>
  `,
});
