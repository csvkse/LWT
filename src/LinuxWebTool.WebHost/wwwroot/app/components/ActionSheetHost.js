import { defineComponent } from 'vue';
import AppIcon from './AppIcon.js';
import { sheetState, closeSheet, selectSheetAction } from '../store/sheet.js';

/** 移动端底部动作面板：上下文次要动作的收纳容器（Material Bottom Sheet 模式）。 */
export default defineComponent({
  name: 'ActionSheetHost',
  components: { AppIcon },
  setup() {
    return { sheetState, closeSheet, selectSheetAction };
  },
  template: `
    <div v-if="sheetState.current" class="fixed inset-0 z-sheet flex items-end bg-scrim-strong backdrop-blur-sm" @click.self="closeSheet()" role="dialog" aria-modal="true" aria-label="操作菜单">
      <div class="w-full bg-surface-1 border-t border-line-subtle rounded-t-2xl p-3 pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))] flex flex-col gap-1">
        <div class="flex items-center justify-between px-2 py-1.5">
          <span class="text-sm font-medium text-fg-primary">{{ sheetState.current.title }}</span>
          <button type="button" class="btn btn-xs hit-target" aria-label="关闭" @click="closeSheet()">
            <AppIcon name="close" :size="16" />
          </button>
        </div>
        <p v-if="sheetState.current.message" class="px-2 pb-1 text-xs text-fg-muted">{{ sheetState.current.message }}</p>
        <button
          v-for="(action, i) in sheetState.current.actions"
          :key="i"
          type="button"
          class="w-full flex items-center gap-3 px-3 py-3 rounded-lg text-sm text-left transition-colors"
          :class="action.danger ? 'text-danger hover:bg-danger/10' : 'text-fg-primary hover:bg-surface-2/70'"
          :disabled="action.disabled"
          @click="selectSheetAction(action)"
        >
          <AppIcon :name="action.icon || 'more'" :size="18" />
          <span>{{ action.label }}</span>
        </button>
      </div>
    </div>
  `,
});
