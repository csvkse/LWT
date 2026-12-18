// 预览弹窗统一工具栏与移动端单行溢出菜单（Teleport 到 body，支持 Esc 关闭与焦点恢复）。
import { computed, defineComponent, nextTick, onBeforeUnmount, ref } from 'vue';
import AppIcon from '../AppIcon.js';

function menuPositionFor(trigger) {
  if (!trigger || typeof trigger.getBoundingClientRect !== 'function' || typeof window === 'undefined') {
    return { position: 'fixed', right: '8px', top: '56px', zIndex: 'var(--z-toast)' };
  }
  const rect = trigger.getBoundingClientRect();
  const viewportWidth = Number(window.innerWidth) || 0;
  const menuWidth = Math.min(320, Math.max(176, viewportWidth - 16));
  const right = viewportWidth ? Math.max(8, viewportWidth - rect.right) : 8;
  const left = viewportWidth ? Math.min(Math.max(8, rect.right - menuWidth), viewportWidth - menuWidth - 8) : 8;
  return {
    position: 'fixed',
    top: `${Math.round((rect.bottom || 0) + 6)}px`,
    left: `${Math.round(left)}px`,
    right: `${Math.round(right)}px`,
    minWidth: `${Math.round(menuWidth)}px`,
    // 菜单 Teleport 到 body 后脱离弹窗堆叠上下文，必须高于 --z-sheet (85) 才可见。
    zIndex: 'var(--z-toast)',
  };
}

const PreviewToolbar = defineComponent({
  name: 'PreviewToolbar',
  components: { AppIcon },
  props: {
    label: { type: String, default: '预览工具栏' },
    moreLabel: { type: String, default: '更多操作' },
    menuId: { type: String, default: 'preview-overflow-menu' },
  },
  emits: ['open', 'close'],
  setup(props, { emit }) {
    const menuOpen = ref(false);
    const triggerRef = ref(null);
    const menuRef = ref(null);
    const menuStyle = ref({});
    const controlsId = computed(() => props.menuId);
    let listenerReady = false;

    function detachListeners() {
      listenerReady = false;
      if (typeof window !== 'undefined' && window.removeEventListener) {
        window.removeEventListener('keydown', onWindowKeydown, true);
      }
      if (typeof document !== 'undefined' && document.removeEventListener) {
        document.removeEventListener('pointerdown', onDocumentPointerDown, true);
      }
    }

    function closeMenu(restoreFocus = true) {
      if (!menuOpen.value) return;
      menuOpen.value = false;
      detachListeners();
      emit('close');
      if (restoreFocus) {
        const trigger = triggerRef.value;
        if (trigger && typeof trigger.focus === 'function') trigger.focus();
      }
    }

    async function openMenu() {
      if (menuOpen.value) return;
      menuOpen.value = true;
      menuStyle.value = menuPositionFor(triggerRef.value);
      emit('open');
      if (typeof window !== 'undefined' && window.addEventListener) {
        window.addEventListener('keydown', onWindowKeydown, true);
      }
      if (typeof document !== 'undefined' && document.addEventListener) {
        document.addEventListener('pointerdown', onDocumentPointerDown, true);
      }
      await nextTick();
      const menu = menuRef.value;
      if (menu && typeof menu.querySelector === 'function') {
        const first = menu.querySelector('[role="menuitem"], [role="menuitemcheckbox"], button, a');
        if (first && typeof first.focus === 'function') first.focus();
      }
      if (menuOpen.value) listenerReady = true;
    }

    function toggleMenu() {
      if (menuOpen.value) closeMenu(true);
      else openMenu();
    }

    function onWindowKeydown(event) {
      if (!menuOpen.value || !event) return;
      if (event.key === 'Escape') {
        event.preventDefault?.();
        event.stopPropagation?.();
        event.stopImmediatePropagation?.();
        closeMenu(true);
      }
    }

    function eventInside(event, el) {
      if (!el || !event) return false;
      const target = event.target;
      if (target && typeof el.contains === 'function' && el.contains(target)) return true;
      const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
      return Array.isArray(path) && path.includes(el);
    }

    function isNativeSelectEvent(event) {
      const target = event && event.target;
      if (typeof target === 'string' || !target) return false;
      const el = target.nodeType === 1 ? target : target.parentElement;
      return Boolean(el && typeof el.closest === 'function' && el.closest('select, option, optgroup'));
    }

    function onDocumentPointerDown(event) {
      if (!menuOpen.value || !event || !listenerReady) return;
      if (eventInside(event, menuRef.value)) return;
      if (eventInside(event, triggerRef.value)) return;
      // 移动端原生下拉选择在系统弹层中再次派发 pointerdown，不能据此关闭菜单。
      if (isNativeSelectEvent(event)) return;
      closeMenu(false);
    }

    function focusItemByOffset(delta) {
      const menu = menuRef.value;
      if (!menu || typeof menu.querySelectorAll !== 'function') return;
      const items = Array.from(menu.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"], button, a'))
        .filter((item) => !item.disabled);
      if (!items.length) return;
      const current = typeof document !== 'undefined' ? document.activeElement : null;
      const index = items.indexOf(current);
      const next = (index + delta + items.length) % items.length;
      if (typeof items[next].focus === 'function') items[next].focus();
    }

    function onMenuKeydown(event) {
      if (!menuOpen.value || !event) return;
      if (event.key === 'Escape') {
        event.preventDefault?.();
        event.stopPropagation?.();
        event.stopImmediatePropagation?.();
        closeMenu(true);
      } else if (event.key === 'ArrowDown') {
        event.preventDefault?.();
        event.stopPropagation?.();
        focusItemByOffset(1);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault?.();
        event.stopPropagation?.();
        focusItemByOffset(-1);
      } else if (event.key === 'Tab') {
        event.preventDefault?.();
        event.stopPropagation?.();
        focusItemByOffset(event.shiftKey ? -1 : 1);
      }
    }

    function onMenuClick(event) {
      if (!menuOpen.value || !event) return;
      const target = event.target;
      if (!target || typeof target.closest !== 'function') return;
      if (typeof event.composedPath === 'function' && event.composedPath().some((node) => node && typeof node.matches === 'function' && node.matches('select'))) return;
      if (target.closest('[role="menuitem"], [role="menuitemcheckbox"], button, a')) closeMenu(true);
    }

    onBeforeUnmount(() => {
      detachListeners();
    });

    return {
      menuOpen,
      menuStyle,
      menuRef,
      triggerRef,
      controlsId,
      openMenu,
      closeMenu,
      toggleMenu,
      onWindowKeydown,
      onMenuKeydown,
      onMenuClick,
    };
  },
  template: `
    <div class="preview-toolbar" role="toolbar" :aria-label="label">
      <slot :close="closeMenu"></slot>
      <button
        v-if="$slots.overflow"
        ref="triggerRef"
        type="button"
        class="btn btn-xs hit-target preview-icon-btn"
        data-testid="preview-overflow-trigger"
        :aria-label="moreLabel"
        :title="moreLabel"
        :aria-expanded="menuOpen ? 'true' : 'false'"
        :aria-controls="controlsId"
        @click.stop="toggleMenu()"
      >
        <AppIcon name="more" :size="16" />
      </button>
      <Teleport to="body">
        <div
          v-if="menuOpen"
          :id="controlsId"
          ref="menuRef"
          class="preview-overflow-menu"
          role="menu"
          :aria-label="label"
          :style="menuStyle"
          @pointerdown.stop
          @keydown="onMenuKeydown($event)"
          @click="onMenuClick($event)"
        >
          <slot name="overflow" :close="closeMenu"></slot>
        </div>
      </Teleport>
    </div>
  `,
});

export default PreviewToolbar;
export { PreviewToolbar };
