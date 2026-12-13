import { defineComponent } from 'vue';
import { ICON_VIEWBOX, ICON_STROKE_WIDTH, getIconPaths } from '../utils/icons.js';

/**
 * 单色描边图标：stroke 走 currentColor，随文本颜色自适应。
 * 视觉尺寸由 size 控制；可点击场景请由外层保证命中区 ≥ 44px（--hit-min）。
 */
export default defineComponent({
  name: 'AppIcon',
  props: {
    name: { type: String, required: true },
    size: { type: [Number, String], default: 20 },
    // 无障碍名称；省略时图标视为装饰，对读屏隐藏
    label: { type: String, default: '' },
  },
  setup(props) {
    return {
      viewBox: ICON_VIEWBOX,
      strokeWidth: ICON_STROKE_WIDTH,
      paths: () => getIconPaths(props.name),
    };
  },
  template: `
    <svg
      :width="size"
      :height="size"
      :viewBox="viewBox"
      fill="none"
      stroke="currentColor"
      :stroke-width="strokeWidth"
      stroke-linecap="round"
      stroke-linejoin="round"
      :aria-hidden="label ? 'false' : 'true'"
      :role="label ? 'img' : undefined"
      :aria-label="label || undefined"
      class="app-icon shrink-0"
    >
      <template v-for="(d, i) in paths()" :key="i">
        <path :d="d"></path>
      </template>
    </svg>
  `,
});
