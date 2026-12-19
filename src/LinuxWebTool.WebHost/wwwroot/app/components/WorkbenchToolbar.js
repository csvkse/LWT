/**
 * 工作台顶部工具条（展开态精简顶栏 + 收起态右上悬浮胶囊 + Teleport 更多菜单）。
 * - 展开态仅保留高频操作（返回、标题/状态、控制台/工作台切换、增强、刷新、托盘、收起、更多）；
 * - 低频操作（配置、新标签页、最小化回上一页、紧凑高度、重置胶囊位置、危险操作关闭）收进 Teleport 菜单；
 * - 收起态胶囊默认停靠右上角避开上游应用中间标题栏，移除多余 pointermove/up/cancel 模板绑定。
 */
import { computed, defineComponent, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import AppIcon from './AppIcon.js';
import WorkbenchEnhancePopover from './plugins/WorkbenchEnhancePopover.js';

export default defineComponent({
  name: 'WorkbenchToolbar',
  components: { AppIcon, WorkbenchEnhancePopover },
  props: {
    plugin: { type: Object, default: null },
    activeTitle: { type: String, default: '应用工作台' },
    stateLabel: { type: String, default: '未运行' },
    stateDotClass: { type: String, default: 'bg-fg-muted' },
    hasWorkbench: { type: Boolean, default: false },
    isWorkbenchPane: { type: Boolean, default: false },
    enhanceStatus: { type: Object, default: () => ({ status: 'idle' }) },
    trayCount: { type: Number, default: 0 },
    showLoading: { type: Boolean, default: false },
    collapsed: { type: Boolean, default: false },
    compact: { type: Boolean, default: false },
    barHeight: { type: Number, default: 40 },
    hasCustomFloatPos: { type: Boolean, default: false },
    isDraggingFloat: { type: Boolean, default: false },
    floatStyle: { type: Object, default: null },
    setFloatRef: { type: Function, default: null },
  },
  emits: [
    'back', 'minimize', 'close', 'open-tray', 'config', 'reload', 'open-tab',
    'toggle-collapsed', 'toggle-compact', 'reset-float-pos', 'apply-enhance',
    'switch-console', 'switch-workbench', 'float-pointerdown', 'float-click-capture',
  ],
  setup(props, { emit }) {
    const moreOpen = ref(false);
    const moreTriggerRef = ref(null);
    const moreMenuRef = ref(null);
    const menuPos = ref({ top: 44, left: 12 });

    const menuStyle = computed(() => ({
      top: `${menuPos.value.top}px`,
      left: `${menuPos.value.left}px`,
    }));

    function measureMenu() {
      const rect = moreTriggerRef.value?.getBoundingClientRect?.();
      if (!rect || typeof window === 'undefined') return;
      const menuW = 200;
      const vw = Number(window.innerWidth) || 1280;
      const vh = Number(window.innerHeight) || 720;
      const left = Math.min(Math.max(8, rect.right - menuW), Math.max(8, vw - menuW - 8));
      const top = Math.min(rect.bottom + 6, Math.max(8, vh - 260));
      menuPos.value = { top, left };
    }

    function closeMore() {
      moreOpen.value = false;
    }

    function toggleMore() {
      moreOpen.value = !moreOpen.value;
    }

    function runAndClose(eventName) {
      closeMore();
      emit(eventName);
    }

    function onHeaderDblClick(event) {
      const target = event?.target;
      if (target && typeof target.closest === 'function' && target.closest('button, [role="tab"], [role="menu"]')) return;
      emit('toggle-collapsed');
    }

    function onWindowPointerDown(event) {
      if (!moreOpen.value) return;
      const target = event?.target;
      if (moreMenuRef.value?.contains?.(target) || moreTriggerRef.value?.contains?.(target)) return;
      closeMore();
    }

    function onWindowKeydown(event) {
      if (event?.key === 'Escape' && moreOpen.value) {
        event.preventDefault();
        event.stopPropagation();
        closeMore();
      }
    }

    function onViewportChange() {
      if (moreOpen.value) measureMenu();
    }

    function detachListeners() {
      if (typeof window === 'undefined') return;
      window.removeEventListener('pointerdown', onWindowPointerDown, true);
      window.removeEventListener('keydown', onWindowKeydown, true);
      window.removeEventListener('resize', onViewportChange);
    }

    watch(moreOpen, async (open) => {
      detachListeners();
      if (!open || typeof window === 'undefined') return;
      await nextTick();
      measureMenu();
      window.addEventListener('pointerdown', onWindowPointerDown, true);
      window.addEventListener('keydown', onWindowKeydown, true);
      window.addEventListener('resize', onViewportChange);
    });

    watch(() => props.collapsed, () => {
      closeMore();
    });

    onBeforeUnmount(() => {
      detachListeners();
      props.setFloatRef?.(null);
    });

    const bindFloatEl = (el) => props.setFloatRef?.(el || null);

    return {
      moreOpen, moreTriggerRef, moreMenuRef, menuStyle,
      closeMore, toggleMore, runAndClose, onHeaderDblClick, bindFloatEl,
    };
  },
  template: `
    <header
      v-if="!collapsed"
      class="workbench-toolbar shrink-0 max-w-full overflow-hidden px-2 sm:px-2.5 flex items-center justify-between gap-1.5 sm:gap-2 bg-surface-1 border-b border-line-subtle/70 pointer-events-auto transition-colors duration-200 relative"
      :style="{ height: barHeight + 'px' }"
      title="双击空白处可收起为全屏沉浸模式"
      @dblclick="onHeaderDblClick($event)"
    >
      <div class="flex items-center gap-1.5 sm:gap-2 min-w-0 flex-1">
        <button
          type="button"
          data-testid="workbench-back-plugins"
          class="btn btn-ghost btn-xs workbench-toolbar-btn text-fg-secondary hover:text-action-soft flex items-center gap-1 shrink-0"
          title="最小化到托盘并返回插件中心"
          aria-label="最小化到托盘并返回插件中心"
          @click="$emit('back')"
        >
          <AppIcon name="back" :size="14" /><span class="hidden sm:inline whitespace-nowrap">插件中心</span>
        </button>
        <span class="hidden sm:block w-px h-3.5 bg-line-subtle/80 shrink-0" aria-hidden="true"></span>
        <span class="text-xs sm:text-sm font-semibold text-fg-primary truncate min-w-0 flex-1">{{ activeTitle }}</span>
        <span class="hidden md:inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-line-subtle/60 bg-surface-2/60 text-xs text-fg-secondary shrink-0">
          <span class="w-1.5 h-1.5 rounded-full shrink-0" :class="stateDotClass" aria-hidden="true"></span>
          <span class="whitespace-nowrap">{{ stateLabel }}</span>
        </span>
        <span class="md:hidden w-1.5 h-1.5 rounded-full shrink-0" :class="stateDotClass" :title="stateLabel" :aria-label="stateLabel" role="img"></span>
      </div>

      <div class="flex items-center gap-0.5 sm:gap-1 shrink-0">
        <div v-if="hasWorkbench" class="inline-flex items-center rounded-md border border-line-subtle/70 bg-surface-2/50 p-0.5 mr-0.5 shrink-0" role="tablist" aria-label="切换控制台与工作台">
          <button type="button" role="tab" :aria-selected="!isWorkbenchPane" class="text-xs px-2 py-0.5 rounded flex items-center gap-1 transition-colors whitespace-nowrap" :class="!isWorkbenchPane ? 'bg-action/15 text-action-soft font-medium' : 'text-fg-secondary hover:text-fg-primary'" title="切换到插件控制台（不刷新工作台）" @click="$emit('switch-console')">
            <AppIcon name="terminal" :size="13" /><span class="hidden sm:inline">控制台</span>
          </button>
          <button type="button" role="tab" :aria-selected="isWorkbenchPane" class="text-xs px-2 py-0.5 rounded flex items-center gap-1 transition-colors whitespace-nowrap" :class="isWorkbenchPane ? 'bg-action/15 text-action-soft font-medium' : 'text-fg-secondary hover:text-fg-primary'" title="切换到业务工作台（保持保活不刷新）" @click="$emit('switch-workbench')">
            <AppIcon name="layers" :size="13" /><span class="hidden sm:inline">工作台</span>
          </button>
        </div>

        <WorkbenchEnhancePopover :plugin="plugin" :status-info="enhanceStatus" @apply="$emit('apply-enhance')" />

        <button type="button" class="btn btn-ghost btn-xs workbench-toolbar-btn flex items-center gap-1 text-fg-secondary hover:text-fg-primary shrink-0" title="重新加载当前视图 (Alt+Shift+R)" aria-label="重新加载当前视图" @click="$emit('reload')">
          <AppIcon name="refresh" :size="14" /><span class="hidden lg:inline whitespace-nowrap">刷新</span>
        </button>

        <button type="button" data-testid="workbench-open-tray" class="btn btn-ghost btn-xs workbench-toolbar-btn flex items-center gap-1 text-fg-secondary hover:text-action-soft shrink-0" title="打开快捷托盘 / 切换工作台" aria-label="打开快捷托盘或切换工作台" @click="$emit('open-tray')">
          <AppIcon name="tray" :size="14" /><span class="hidden lg:inline whitespace-nowrap">托盘</span><span v-if="trayCount > 1" class="badge !px-1 !py-0 !text-xs border-action/40 text-action-soft font-mono">{{ trayCount }}</span>
        </button>

        <button type="button" class="btn btn-ghost btn-xs workbench-toolbar-btn flex items-center gap-1 text-fg-secondary hover:text-fg-primary shrink-0" title="收起工具条 · 全屏沉浸 (Alt+Shift+F)" aria-label="收起工具条" @click="$emit('toggle-collapsed')">
          <AppIcon name="minimize" :size="14" /><span class="hidden lg:inline whitespace-nowrap">收起</span>
        </button>

        <button
          ref="moreTriggerRef"
          type="button"
          data-testid="workbench-more-btn"
          class="btn btn-ghost btn-xs workbench-toolbar-btn flex items-center justify-center text-fg-secondary hover:text-fg-primary shrink-0"
          :class="{ 'text-action-soft bg-surface-2': moreOpen }"
          aria-haspopup="menu"
          :aria-expanded="moreOpen ? 'true' : 'false'"
          title="更多工作台操作"
          aria-label="更多工作台操作"
          @click="toggleMore()"
        >
          <AppIcon name="more" :size="14" />
        </button>
      </div>

      <div v-if="showLoading" class="workbench-toolbar-progress" aria-hidden="true"></div>
    </header>

    <div
      v-if="collapsed"
      :ref="bindFloatEl"
      data-testid="workbench-collapsed-float"
      class="workbench-capsule fixed z-toast flex items-center gap-0.5 px-1.5 py-0.5 rounded-full border border-line-strong/80 shadow-xl select-none touch-none pointer-events-auto"
      :class="isDraggingFloat ? 'bg-surface-1 opacity-100 cursor-grabbing transition-none' : 'bg-surface-1/85 hover:bg-surface-1 backdrop-blur-md opacity-70 hover:opacity-100 cursor-grab transition-opacity duration-150'"
      :style="floatStyle"
      title="拖拽调整位置（自动记忆）"
      @pointerdown="$emit('float-pointerdown', $event)"
      @click.capture="$emit('float-click-capture', $event)"
    >
      <span class="px-0.5 text-fg-muted flex items-center shrink-0" aria-hidden="true">
        <AppIcon name="more" :size="12" />
      </span>
      <button type="button" data-testid="workbench-expand-toolbar" class="btn btn-ghost btn-xs text-fg-primary hover:text-action-soft flex items-center gap-1 rounded-full shrink-0 whitespace-nowrap" title="展开工作台工具条 (Alt+Shift+F)" aria-label="展开工作台工具条" @click="$emit('toggle-collapsed')">
        <AppIcon name="maximize" :size="14" /><span class="text-xs whitespace-nowrap">展开</span>
      </button>
      <span class="w-px h-3.5 bg-line-subtle/80 shrink-0" aria-hidden="true"></span>
      <button type="button" data-testid="workbench-collapsed-back-plugins" class="btn btn-ghost btn-xs p-1 text-fg-secondary hover:text-action-soft rounded-full shrink-0" title="最小化到托盘并返回插件中心" aria-label="最小化到托盘并返回插件中心" @click="$emit('back')">
        <AppIcon name="back" :size="14" />
      </button>
      <button type="button" data-testid="workbench-collapsed-open-tray" class="btn btn-ghost btn-xs p-1 text-fg-secondary hover:text-action-soft rounded-full shrink-0" title="打开快捷托盘 / 切换工作台" aria-label="打开快捷托盘或切换工作台" @click="$emit('open-tray')">
        <AppIcon name="tray" :size="14" />
      </button>
      <button
        ref="moreTriggerRef"
        type="button"
        data-testid="workbench-collapsed-more-btn"
        class="btn btn-ghost btn-xs p-1 text-fg-secondary hover:text-fg-primary rounded-full shrink-0"
        :class="{ 'text-action-soft bg-surface-2': moreOpen }"
        aria-haspopup="menu"
        :aria-expanded="moreOpen ? 'true' : 'false'"
        title="更多工作台操作"
        aria-label="更多工作台操作"
        @click="toggleMore()"
      >
        <AppIcon name="more" :size="14" />
      </button>
      <span v-if="showLoading" class="workbench-capsule-dot" aria-hidden="true"></span>
    </div>

    <Teleport to="body">
      <div
        v-if="moreOpen"
        ref="moreMenuRef"
        role="menu"
        aria-label="更多工作台操作"
        class="workbench-more-menu"
        data-testid="workbench-more-menu"
        data-assistant-fab="true"
        :style="menuStyle"
      >
        <template v-if="collapsed && hasWorkbench">
          <button v-if="isWorkbenchPane" type="button" role="menuitem" class="workbench-more-item" @click="runAndClose('switch-console')">
            <AppIcon name="terminal" :size="14" /><span>切换到控制台</span>
          </button>
          <button v-else type="button" role="menuitem" class="workbench-more-item" @click="runAndClose('switch-workbench')">
            <AppIcon name="layers" :size="14" /><span>切换到工作台</span>
          </button>
        </template>
        <button v-if="collapsed" type="button" role="menuitem" class="workbench-more-item" @click="runAndClose('reload')">
          <AppIcon name="refresh" :size="14" /><span>刷新当前视图</span>
        </button>
        <button type="button" role="menuitem" class="workbench-more-item" @click="runAndClose('minimize')">
          <AppIcon name="tray" :size="14" /><span>最小化到托盘（回上一页）</span>
        </button>
        <button type="button" role="menuitem" class="workbench-more-item" @click="runAndClose('config')">
          <AppIcon name="settings" :size="14" /><span>插件配置</span>
        </button>
        <button type="button" role="menuitem" class="workbench-more-item" @click="runAndClose('open-tab')">
          <AppIcon name="external" :size="14" /><span>在新标签页打开</span>
        </button>
        <button v-if="!collapsed" type="button" role="menuitem" class="workbench-more-item" @click="runAndClose('toggle-compact')">
          <AppIcon name="layers" :size="14" /><span>{{ compact ? '切回标准顶栏 (40px)' : '切至紧凑顶栏 (36px)' }}</span>
        </button>
        <button v-if="collapsed && hasCustomFloatPos" type="button" role="menuitem" class="workbench-more-item" @click="runAndClose('reset-float-pos')">
          <AppIcon name="refresh" :size="14" /><span>重置胶囊位置</span>
        </button>
        <div class="workbench-more-sep" role="separator"></div>
        <button
          type="button"
          role="menuitem"
          :data-testid="collapsed ? 'workbench-collapsed-close' : 'workbench-close'"
          class="workbench-more-item is-danger"
          title="关闭工作台（不保留后台运行状态）"
          @click="runAndClose('close')"
        >
          <AppIcon name="close" :size="14" /><span>关闭工作台</span>
        </button>
      </div>
    </Teleport>
  `,
});
