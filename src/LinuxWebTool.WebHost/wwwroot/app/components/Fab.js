import { defineComponent, onBeforeUnmount, onMounted, onUpdated } from 'vue';
import { useRoute } from 'vue-router';
import {
  registerFloatingAction,
  unregisterFloatingAction,
  updateFloatingAction,
} from '../store/floatingActions.js';

let fallbackSequence = 0;

/**
 * 页面级主悬浮动作声明式适配器（零 DOM）：
 * 挂载时向全站 FloatingActionDock 注册，属性变化时更新，卸载时自动注销。
 * 视图无需改动，继续以 <Fab icon label :disabled @click /> 使用即可自动接入统一底座。
 */
export default defineComponent({
  name: 'Fab',
  props: {
    icon: { type: String, default: 'plus' },
    label: { type: String, required: true },
    disabled: { type: Boolean, default: false },
    mobileOnly: { type: Boolean, default: true },
  },
  emits: ['click'],
  setup(props, { emit }) {
    let route = null;
    try { route = useRoute(); } catch { route = null; }
    const basePath = route && route.path ? String(route.path) : '';
    const safeKey = (basePath || props.label || 'page').replace(/[^A-Za-z0-9._:-]/g, '-');
    const id = basePath ? `page-fab:${safeKey}` : `page-fab:${safeKey}:${++fallbackSequence}`;
    let active = false;

    function buildDescriptor() {
      return {
        id,
        label: props.label,
        icon: props.icon,
        disabled: props.disabled,
        variant: 'primary',
        priority: 10,
        order: 10,
        mobileOnly: props.mobileOnly !== false,
        ariaLabel: props.label,
        dataAttrs: { 'data-page-fab': basePath || 'true' },
        visible: () => (!basePath || !route || route.path === basePath),
        onClick: () => {
          if (!props.disabled) emit('click');
        },
      };
    }

    onMounted(() => {
      registerFloatingAction(buildDescriptor());
      active = true;
    });

    onUpdated(() => {
      if (active) updateFloatingAction(id, buildDescriptor());
    });

    onBeforeUnmount(() => {
      if (!active) return;
      active = false;
      unregisterFloatingAction(id);
    });
  },
  render() {
    return null;
  },
});
