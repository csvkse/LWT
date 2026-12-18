import { defineComponent } from 'vue';
import { ICON_VIEWBOX, ICON_STROKE_WIDTH, getIconPaths } from '../utils/icons.js';

// 组件级补充图标：图标注册表未收录时兜底，保证按钮图标不会渲染为空白。
const SUPPLEMENTAL_ICON_PATHS = Object.freeze({
  camera: ['M4 8h3l1.5-2h7L17 8h3v11H4z', 'M12 11a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z'],
});

export function resolveIconPaths(name) {
  const registered = getIconPaths(name);
  if (Array.isArray(registered) && registered.length) return registered;
  return SUPPLEMENTAL_ICON_PATHS[name] || [];
}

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
      paths: () => resolveIconPaths(props.name),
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
