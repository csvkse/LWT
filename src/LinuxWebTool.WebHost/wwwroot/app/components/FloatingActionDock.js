/**
 * 全站唯一右下角悬浮操作渲染宿主（Floating Action Dock）。
 *
 * - 移动端（< 768px）：1 项直接渲染 44px 圆形按钮；>= 2 项收拢为单个 Speed-Dial 触发按钮，
 *   展开带中文标签与图标的垂直动作列表，带轻遮罩并支持点击外部 / Esc 收起。
 * - 桌面端（>= 768px）：垂直有序堆叠全部可见项，统一 gap 与容器级拖拽避让；支持一键贴边收起为极细把手。
 * - 工作台（overWorkbench）默认贴边收起为低透明侧边把手，避免遮盖 iframe 右下角操作控件，点击即可展开。
 * - 根容器带 data-floating-dock 与 data-assistant-fab，供 UI 助手截图 / DOM 快照排除。
 */
import { computed, defineComponent, onActivated, onMounted, onUnmounted, ref, watch } from 'vue';
import { computeKeyboardInset } from '../utils/visualViewport.js';
import AppIcon from './AppIcon.js';
import { useFloatingDrag } from '../composables/useFloatingDrag.js';
import { useFloatingDockState } from '../composables/useFloatingDockState.js';
import { useMobileDockDrag } from '../composables/useMobileDockDrag.js';
import { getFloatingCoordinator } from '../utils/floatingCollision.js';
import { useFloatingActions } from '../store/floatingActions.js';

const MOBILE_QUERY = '(max-width: 767px)';

function detectMobile() {
  if (typeof window === 'undefined') return false;
  if (typeof window.matchMedia === 'function') return window.matchMedia(MOBILE_QUERY).matches;
  return Number(window.innerWidth) < 768;
}

export default defineComponent({
  name: 'FloatingActionDock',
  components: { AppIcon },
  props: { draggable: { type: Boolean, default: true }, overWorkbench: { type: Boolean, default: false } },
  emits: ['dragging-change'],
  setup(props, ctx) {
    // 路由切换瞬间旧页 Fab 先注销、新页 Fab 挂载后注册，actions 会短暂收缩为 1 项
    // （仅剩全局助手），导致移动端从 Speed-Dial 闪回单按钮再切回。数量增长立即生效；
    // 数量从多动作收缩时短暂保持上一帧快照，跨过单帧空窗后再按新状态收敛。
    const rawActions = useFloatingActions();
    const rootRef = ref(null);
    const isMobile = ref(detectMobile());
    const overWorkbenchRef = computed(() => Boolean(props.overWorkbench));
    const dockState = useFloatingDockState(overWorkbenchRef);
    const isCollapsed = dockState.isCollapsed;
    const dockEdge = dockState.edge;
    const scopedRawActions = computed(() => rawActions.value.filter((item) => {
      if (props.overWorkbench && item.id !== 'global-tray' && item.id !== 'workbench-tray') return false;
      if (isMobile.value && item.desktopOnly) return false;
      if (!isMobile.value && item.mobileOnly) return false;
      return true;
    }));
    const actions = ref(scopedRawActions.value);
    const menuOpen = ref(false);
    let settleTimer = null;
    const clearSettleTimer = () => { if (settleTimer && typeof clearTimeout === 'function') clearTimeout(settleTimer); settleTimer = null; };
    const stopActionsWatch = watch(scopedRawActions, (next, prev) => {
      const prevLen = prev ? prev.length : 0;
      if (isMobile.value && next.length < prevLen && prevLen >= 2) {
        if (typeof setTimeout !== 'function') return;
        clearSettleTimer();
        settleTimer = setTimeout(() => { settleTimer = null; actions.value = scopedRawActions.value; }, 180);
        return;
      }
      clearSettleTimer();
      actions.value = next;
    }, { flush: 'sync' });

    const hasGlobalTray = computed(() => actions.value.some((item) => item && item.id === 'global-tray' && !item.disabled));
    const singleAction = computed(() => (actions.value.length === 1 ? actions.value[0] : null));
    const hasMultipleActions = computed(() => actions.value.length >= 2);
    const showSpeedDial = computed(() => isMobile.value && hasMultipleActions.value && !isCollapsed.value);
    const anyBadgeDot = computed(() => actions.value.some((item) => Boolean(item.badgeDotClass)));
    const totalBadgeCount = computed(() => actions.value.reduce((sum, item) => sum + (Number(item && item.badgeCount) || 0), 0));
    const showTuckBtn = computed(() => !isCollapsed.value && (!isMobile.value || overWorkbenchRef.value));

    // 仅桌面端展开态启用拖拽与碰撞协调：移动端与贴边收起态均由 CSS fixed 定位，
    // 防止 translate3d 叠加在 fixed 定位上把按钮或把手推出视口。
    const dragEnabled = computed(() => !isMobile.value && props.draggable && !isCollapsed.value);
    const dragTargetRef = computed(() => (dragEnabled.value ? rootRef.value : null));

    const drag = useFloatingDrag(dragTargetRef, {
      collision: getFloatingCoordinator(),
      collisionId: 'floating-dock',
      priority: 20,
      anchor: { right: 24, bottom: 24 },
      margin: 16,
      threshold: 4,
    });

    // 移动端工作台统一由 JS 写入 108px 基准底距（避免移动端浏览器缓存旧 CSS 的 12px 短屏规则）：
    // - Android resizes-content：layoutHeight 与 vv.height 同步缩小，inset=0，收起/弹出均为 108px；
    // - iOS 等非 resizes-content：用默认阈值 120 叠加真实键盘遮挡 inset + 108px；
    // - 极短屏/横屏（可视高度 < 204px）：限幅防止顶出屏幕上沿。
    const keyboardBottom = ref(null);
    function syncDockViewport() {
      const { innerHeight, visualViewport: vv } = window;
      const layoutHeight = (typeof document !== 'undefined' && document.documentElement?.clientHeight) || innerHeight || 0;
      const height = vv?.height || layoutHeight;
      if (!height || !isMobile.value || vv?.scale > 1.01) {
        keyboardBottom.value = null;
        return;
      }
      const inset = computeKeyboardInset(vv, layoutHeight);
      const clearance = Math.min(108, Math.max(0, Math.floor(height) - 96));
      keyboardBottom.value = inset + clearance;
    }

    const mobileDrag = useMobileDockDrag({
      getRootEl: () => rootRef.value,
      isEnabled: () => isMobile.value && props.draggable,
      onDragStart: () => { clearLongPress(); closeMenu(); },
      onSnapEdge: (edge) => { dockState.setEdge(edge); },
    });
    const dockStyle = computed(() => {
      if (isMobile.value && props.draggable) {
        if (mobileDrag.draggingPos.value || mobileDrag.savedBottom.value !== null || dockEdge.value === 'left') {
          return mobileDrag.resolveMobileStyle(dockEdge.value, isCollapsed.value, overWorkbenchRef.value ? keyboardBottom.value : null);
        }
        return overWorkbenchRef.value && keyboardBottom.value !== null ? { bottom: keyboardBottom.value + 'px', touchAction: 'none' } : null;
      }
      if (isMobile.value && overWorkbenchRef.value && keyboardBottom.value !== null) return { bottom: keyboardBottom.value + 'px' };
      return (isCollapsed.value || isMobile.value || !props.draggable) ? null : drag.floatStyle.value;
    });

    const closeMenu = () => { menuOpen.value = false; };
    const toggleMenu = () => { menuOpen.value = !menuOpen.value; };
    const collapseDock = () => { closeMenu(); dockState.setCollapsed(true); };
    const expandDock = () => { dockState.setCollapsed(false); };

    const DOUBLE_TAP_MS = 220;
    const LONG_PRESS_MS = 450;
    let lastTriggerClickAt = 0;
    let longPressTimer = null;
    let suppressNextTriggerClick = false;

    function findShortcutAction(kind) {
      return actions.value.find((item) => item && !item.disabled && item.shortcut === kind) || null;
    }

    function shortcutHint(kind) {
      if (kind === 'double-tap') return '双击';
      if (kind === 'long-press') return '长按';
      return '';
    }

    function clearLongPress() {
      if (longPressTimer && typeof clearTimeout === 'function') clearTimeout(longPressTimer);
      longPressTimer = null;
    }

    function resetTriggerPressState() {
      clearLongPress();
      suppressNextTriggerClick = false;
      lastTriggerClickAt = 0;
    }

    function isNonPrimaryMouse(event) {
      return Boolean(event && event.pointerType === 'mouse' && typeof event.button === 'number' && event.button !== 0);
    }

    function handleTriggerPointerDown(event) {
      suppressNextTriggerClick = false;
      if (isNonPrimaryMouse(event)) return;
      clearLongPress();
      const lpAction = findShortcutAction('long-press') || (hasGlobalTray.value ? actions.value.find((item) => item && item.id === 'global-tray') : null);
      if (!lpAction || typeof setTimeout !== 'function') return;
      longPressTimer = setTimeout(() => {
        longPressTimer = null;
        suppressNextTriggerClick = true;
        runAction(lpAction);
      }, LONG_PRESS_MS);
    }

    function handleTriggerClick() {
      clearLongPress();
      if (suppressNextTriggerClick) {
        suppressNextTriggerClick = false;
        return;
      }
      const now = Date.now();
      const dblAction = findShortcutAction('double-tap');
      const withinDoubleTap = now - lastTriggerClickAt <= DOUBLE_TAP_MS;
      if (dblAction && withinDoubleTap && menuOpen.value) {
        lastTriggerClickAt = 0;
        runAction(dblAction);
        return;
      }
      lastTriggerClickAt = now;
      toggleMenu();
    }

    function runAction(action) {
      menuOpen.value = false;
      lastTriggerClickAt = 0;
      if (!action || action.disabled) return;
      if (typeof action.onClick === 'function') action.onClick(action);
    }

    function handlePointerDown(event) {
      if (isNonPrimaryMouse(event) || !props.draggable) return;
      if (isMobile.value) { mobileDrag.onPointerDown(event); return; }
      if (!isCollapsed.value) drag.onPointerDown(event);
    }
    const onClickCapture = (event) => (isMobile.value ? mobileDrag.onClickCapture(event) : drag.onClickCapture(event));

    function handleKeydown(event) {
      if (!event || event.key !== 'Escape') return;
      if (menuOpen.value) { closeMenu(); return; }
      if (overWorkbenchRef.value && !isCollapsed.value) collapseDock();
    }

    function handleWindowPointerDown(event) {
      if (!menuOpen.value) return;
      const target = event && event.target;
      const root = rootRef.value;
      if (root && target && typeof root.contains === 'function' && root.contains(target)) return;
      if (target && typeof target.closest === 'function' && target.closest('[data-floating-dock="true"]')) return;
      closeMenu();
    }

    function isFloatingDockEvent(event) {
      const target = event && event.target;
      const root = rootRef.value;
      if (root && target && typeof root.contains === 'function' && root.contains(target)) return true;
      if (target && typeof target.closest === 'function'
        && target.closest('[data-floating-dock="true"], [data-floating-dock-scrim="true"]')) return true;
      if (root && typeof root.getBoundingClientRect === 'function'
        && typeof event.clientX === 'number' && typeof event.clientY === 'number') {
        const rect = root.getBoundingClientRect();
        return event.clientX >= rect.left && event.clientX <= rect.right
          && event.clientY >= rect.top && event.clientY <= rect.bottom;
      }
      return false;
    }

    function handleWindowContextMenu(event) {
      if (!isFloatingDockEvent(event)) return;
      if (event.cancelable !== false && typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
    }

    let mediaQuery = null;
    const onMediaChange = () => { isMobile.value = detectMobile(); };
    const onWindowResize = () => { onMediaChange(); syncDockViewport(); };

    onMounted(() => {
      if (typeof window === 'undefined') return;
      if (typeof window.matchMedia === 'function') {
        mediaQuery = window.matchMedia(MOBILE_QUERY);
        if (typeof mediaQuery.addEventListener === 'function') mediaQuery.addEventListener('change', onMediaChange);
        else if (typeof mediaQuery.addListener === 'function') mediaQuery.addListener(onMediaChange);
      }
      window.addEventListener('resize', onWindowResize);
      window.visualViewport?.addEventListener('resize', syncDockViewport);
      window.visualViewport?.addEventListener('scroll', syncDockViewport);
      syncDockViewport();
      window.addEventListener('keydown', handleKeydown);
      window.addEventListener('pointerdown', handleWindowPointerDown);
      window.addEventListener('contextmenu', handleWindowContextMenu, true);
    });

    onUnmounted(() => {
      clearSettleTimer();
      resetTriggerPressState();
      if (typeof stopActionsWatch === 'function') stopActionsWatch();
      if (typeof window === 'undefined') return;
      if (mediaQuery) {
        if (typeof mediaQuery.removeEventListener === 'function') mediaQuery.removeEventListener('change', onMediaChange);
        else if (typeof mediaQuery.removeListener === 'function') mediaQuery.removeListener(onMediaChange);
        mediaQuery = null;
      }
      window.removeEventListener('resize', onWindowResize);
      window.visualViewport?.removeEventListener('resize', syncDockViewport);
      window.visualViewport?.removeEventListener('scroll', syncDockViewport);
      window.removeEventListener('keydown', handleKeydown);
      window.removeEventListener('pointerdown', handleWindowPointerDown);
      window.removeEventListener('contextmenu', handleWindowContextMenu, true);
    });

    onActivated(() => {
      closeMenu();
      resetTriggerPressState();
    });

    watch(() => actions.value.map((item) => item.id).join('|'), () => {
      if (actions.value.length < 2) menuOpen.value = false;
    });
    watch(isMobile, (mobile) => { if (!mobile) menuOpen.value = false; });
    watch(isCollapsed, (collapsed) => { if (collapsed) menuOpen.value = false; });
    if (drag.position) {
      watch(drag.position, (pos) => {
        if (!pos || isCollapsed.value || isMobile.value || typeof window === 'undefined') return;
        dockState.savePosition(pos, window.innerWidth);
      });
    }
    // 离开桌面拖拽态（切到移动端 / 贴边收起 / 关闭 draggable）时清除协调器写入的行内位移。
    watch(dragEnabled, (active) => { const el = rootRef.value; if (el?.style && !active) el.style.transform = ''; });
    watch(() => Boolean(drag.isDragging.value || mobileDrag.draggingPos.value), (dragging) => ctx?.emit?.('dragging-change', dragging));

    return {
      actions, rootRef, isMobile, menuOpen, singleAction, showSpeedDial, anyBadgeDot, totalBadgeCount,
      isCollapsed, dockEdge, showTuckBtn, dockStyle, runAction, closeMenu, toggleMenu, collapseDock,
      expandDock, shortcutHint, handleTriggerClick, handleTriggerPointerDown, clearLongPress,
      handlePointerDown, onClickCapture,
    };
  },
  template: `
    <div
      v-show="actions.length > 0"
      ref="rootRef"
      class="floating-dock"
      :class="{ 'is-open': showSpeedDial && menuOpen }"
      :data-over-workbench="overWorkbench ? 'true' : undefined"
      :data-dock-collapsed="isCollapsed ? 'true' : undefined"
      :data-dock-edge="dockEdge"
      data-floating-dock="true"
      data-assistant-fab="true"
      :style="dockStyle"
      @pointerdown="handlePointerDown($event)"
      @click.capture="onClickCapture($event)"
      @contextmenu.capture.prevent
      @selectstart.prevent
      @dragstart.prevent
    >
      <button v-if="isCollapsed" type="button" class="floating-dock-handle"
        :aria-label="totalBadgeCount ? '展开悬浮操作，' + totalBadgeCount + ' 项提示' : '展开悬浮操作'"
        title="展开快捷操作" data-floating-dock-handle="true"
        @contextmenu.prevent @selectstart.prevent @dragstart.prevent @click="expandDock()">
        <AppIcon :name="dockEdge === 'left' ? 'chevron-right' : 'chevron-left'" :size="14" />
        <span v-if="anyBadgeDot || totalBadgeCount" class="floating-dock-handle-dot" aria-hidden="true"></span>
      </button>

      <template v-if="!isCollapsed">
        <button v-if="isMobile && singleAction" type="button"
          class="floating-dock-btn floating-dock-single" :class="'is-' + singleAction.variant"
          :disabled="singleAction.disabled" :aria-label="singleAction.ariaLabel" :title="singleAction.label"
          :data-floating-action="singleAction.id" v-bind="singleAction.dataAttrs"
          @contextmenu.prevent @selectstart.prevent @dragstart.prevent @click="runAction(singleAction)">
          <AppIcon :name="singleAction.icon" :size="20" />
          <span v-if="singleAction.badgeDotClass" class="floating-dock-dot" :class="singleAction.badgeDotClass"></span><span v-if="singleAction.badgeCount" class="floating-dock-badge">{{ singleAction.badgeCount }}</span>
        </button>
      </template>

      <template v-if="!isMobile">
        <template v-if="!isCollapsed">
          <button v-for="action in actions" :key="action.id" type="button"
            class="floating-dock-btn" :class="'is-' + action.variant" :disabled="action.disabled"
            :aria-label="action.ariaLabel" :title="action.label" :data-floating-action="action.id"
            v-bind="action.dataAttrs" @contextmenu.prevent @selectstart.prevent @dragstart.prevent
            @click="runAction(action)">
            <AppIcon :name="action.icon" :size="20" />
            <span v-if="action.badgeDotClass" class="floating-dock-dot" :class="action.badgeDotClass"></span><span v-if="action.badgeCount" class="floating-dock-badge">{{ action.badgeCount }}</span>
          </button>
        </template>
      </template>

      <template v-if="showSpeedDial">
        <div v-if="menuOpen" id="floating-dock-menu" class="floating-dock-menu" role="menu"
          aria-label="悬浮操作" data-floating-dock-menu="true">
          <button v-for="action in actions" :key="action.id" type="button"
            class="floating-dock-menu-item" :class="'is-' + action.variant" role="menuitem"
            :disabled="action.disabled" :aria-label="action.ariaLabel" :title="action.label"
            :data-floating-action="action.id" v-bind="action.dataAttrs"
            @contextmenu.prevent @selectstart.prevent @dragstart.prevent @click="runAction(action)">
            <span class="floating-dock-menu-icon"><AppIcon :name="action.icon" :size="18" /></span>
            <span class="floating-dock-menu-label">{{ action.label }}</span>
            <span v-if="shortcutHint(action.shortcut)" class="floating-dock-shortcut">{{ shortcutHint(action.shortcut) }}</span>
            <span v-if="action.badgeDotClass" class="floating-dock-dot" :class="action.badgeDotClass"></span><span v-if="action.badgeCount" class="floating-dock-badge">{{ action.badgeCount }}</span>
          </button>
        </div>
        <button type="button" class="floating-dock-btn floating-dock-trigger is-primary"
          aria-haspopup="menu" aria-controls="floating-dock-menu"
          :aria-expanded="menuOpen ? 'true' : 'false'" :aria-label="menuOpen ? '收起悬浮操作' : '展开悬浮操作'"
          title="单击展开 · 双击快搜 · 长按菜单"
          @contextmenu.prevent @selectstart.prevent @dragstart.prevent
          @pointerdown="handleTriggerPointerDown($event)" @pointerup="clearLongPress()"
          @pointercancel="clearLongPress()" @pointerleave="clearLongPress()" @click="handleTriggerClick()">
          <AppIcon :name="menuOpen ? 'close' : 'more'" :size="20" />
          <span class="floating-dock-count">{{ actions.length }}</span>
          <span v-if="anyBadgeDot" class="floating-dock-indicator" aria-hidden="true"></span>
        </button>
      </template>

      <button v-if="showTuckBtn" type="button" class="floating-dock-tuck-btn"
        aria-label="贴边收起悬浮操作" title="贴边收起，避免遮挡页面内容" data-floating-dock-tuck="true"
        @contextmenu.prevent @selectstart.prevent @dragstart.prevent @click="collapseDock()">
        <AppIcon :name="dockEdge === 'left' ? 'chevron-left' : 'chevron-right'" :size="14" />
      </button>
    </div>

    <Teleport to="body">
      <div v-if="showSpeedDial && menuOpen" class="floating-dock-scrim" data-floating-dock-scrim="true"
        @contextmenu.prevent @selectstart.prevent @dragstart.prevent @click="closeMenu()"></div>
    </Teleport>
  `,
});
