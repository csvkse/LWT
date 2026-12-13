import { defineComponent } from 'vue';
import AppIcon from './AppIcon.js';

/** 移动端浮动主操作按钮（FAB）：单一主任务，56×56，置于拇指区。 */
export default defineComponent({
  name: 'Fab',
  components: { AppIcon },
  props: {
    icon: { type: String, default: 'plus' },
    label: { type: String, required: true },
    disabled: { type: Boolean, default: false },
  },
  emits: ['click'],
  setup(props, { emit }) {
    return { onClick: () => { if (!props.disabled) emit('click'); } };
  },
  template: `
    <button
      type="button"
      class="fab"
      :disabled="disabled"
      :aria-label="label"
      :title="label"
      @click="onClick()"
    >
      <AppIcon :name="icon" :size="24" />
    </button>
  `,
});
