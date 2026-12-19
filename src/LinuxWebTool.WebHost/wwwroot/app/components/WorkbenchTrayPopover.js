/**
 * 工作区托盘弹层（Teleport 到 body）：桌面右下浮层 / 移动端底部抽屉。
 * 展示所有保活工作台，支持一键零重载恢复、单个关闭与二段确认的全部关闭。
 */
import { computed, defineComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import AppIcon from './AppIcon.js';
import EmptyState from './EmptyState.js';
import {
  close, closeAll, closeTray, getLastNonWorkbenchPath, minimizedCount, restore, trayEntries,
} from '../store/workbenchTray.js';

const CONFIRM_TIMEOUT_MS = 3000;

export default defineComponent({
  name: 'WorkbenchTrayPopover',
  components: { AppIcon, EmptyState },
  setup() {
    const route = useRoute();
    const router = useRouter();
    const panelRef = ref(null);
    const confirmingAll = ref(false);
    let confirmTimer = null;

    const entries = trayEntries;
    const minimized = minimizedCount;
    const sortedEntries = computed(() => [...entries.value].sort((a, b) => {
      if (a.minimized !== b.minimized) return a.minimized ? -1 : 1;
      return (b.lastActiveAt || 0) - (a.lastActiveAt || 0);
    }));

    function entryTitle(entry) {
      return entry.workbenchTitle || entry.title || entry.pluginName || entry.pluginId;
    }

    function statusText(entry) {
      if (entry.minimized) return '已最小化';
      if (entry.status === 'running') return '运行中';
      if (entry.status === 'stopped') return '已停止';
      return entry.status || '运行中';
    }

    function statusDotClass(entry) {
      if (entry.minimized) return 'bg-warning';
      if (entry.status === 'running' || entry.status === 'ready') return 'bg-success';
      return 'bg-fg-muted';
    }

    function isCurrentWorkbench(pluginId) {
      if (!route || route.name !== 'workbench') return false;
      return String((route.params && route.params.id) || '') === String(pluginId);
    }

    function resetConfirm() {
      confirmingAll.value = false;
      if (confirmTimer) {
        clearTimeout(confirmTimer);
        confirmTimer = null;
      }
    }

    watch(() => entries.value.length, (length) => {
      if (!length) resetConfirm();
    });

    function closePanel() {
      resetConfirm();
      closeTray();
    }

    function restoreEntry(entry) {
      if (!entry) return;
      resetConfirm();
      restore(entry.pluginId);
      closeTray();
      const target = '/workbench/' + encodeURIComponent(entry.pluginId);
      if (route.name === 'workbench' || String(route.path || '').startsWith('/workbench')) router.replace(target);
      else router.push(target);
    }

    function closeEntry(entry) {
      if (!entry) return;
      const pluginId = entry.pluginId;
      const wasCurrent = isCurrentWorkbench(pluginId);
      const fallback = getLastNonWorkbenchPath();
      close(pluginId);
      if (wasCurrent) router.replace(fallback);
    }

    function closeAllEntries() {
      const wasCurrent = Boolean(route && route.name === 'workbench');
      const fallback = getLastNonWorkbenchPath();
      resetConfirm();
      closeAll();
      if (wasCurrent) router.replace(fallback);
    }

    function handleCloseAll() {
      if (!entries.value.length) return;
      if (!confirmingAll.value) {
        confirmingAll.value = true;
        if (confirmTimer) clearTimeout(confirmTimer);
        confirmTimer = setTimeout(() => {
          confirmingAll.value = false;
          confirmTimer = null;
        }, CONFIRM_TIMEOUT_MS);
        return;
      }
      closeAllEntries();
    }

    function handleBackdrop() {
      closePanel();
    }

    function handlePointerDown(event) {
      const target = event && event.target;
      if (panelRef.value && target && typeof panelRef.value.contains === 'function' && panelRef.value.contains(target)) return;
      if (target && typeof target.closest === 'function'
        && target.closest('[data-floating-action="workbench-tray"], [data-floating-dock="true"], [data-workspace-tray="true"]')) return;
      closePanel();
    }

    function handleKeydown(event) {
      if (!event || event.key !== 'Escape') return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      closePanel();
    }

    function restoreFocus() {
      if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return;
      const trigger = document.querySelector('[data-floating-action="workbench-tray"]');
      if (trigger && typeof trigger.focus === 'function') {
        try { trigger.focus(); } catch { /* ignore */ }
      }
    }

    onMounted(() => {
      if (typeof window !== 'undefined') {
        window.addEventListener('pointerdown', handlePointerDown, true);
        window.addEventListener('keydown', handleKeydown, true);
      }
    });

    onBeforeUnmount(() => {
      resetConfirm();
      if (typeof window !== 'undefined') {
        window.removeEventListener('pointerdown', handlePointerDown, true);
        window.removeEventListener('keydown', handleKeydown, true);
      }
      restoreFocus();
    });

    return {
      panelRef,
      confirmingAll,
      sortedEntries,
      minimized,
      entryTitle,
      statusText,
      statusDotClass,
      closePanel,
      restoreEntry,
      closeEntry,
      handleCloseAll,
      handleBackdrop,
    };
  },
  template: `
    <Teleport to="body">
      <div
        class="workspace-tray-overlay fixed inset-0 z-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="工作区托盘"
        data-workspace-tray="true"
        data-scroll-lock="true"
        data-assistant-fab="true"
        @click.self="handleBackdrop()"
        @contextmenu.prevent
      >
        <div ref="panelRef" class="workspace-tray-panel panel panel-raised shadow-2xl flex flex-col">
          <div class="workspace-tray-header flex items-center justify-between gap-2 px-3 py-2 border-b border-line-subtle">
            <div class="flex items-center gap-2 min-w-0">
              <AppIcon name="tray" :size="16" class="text-action-soft" />
              <h3 class="text-xs font-semibold text-fg-primary">工作区托盘</h3>
              <span class="text-xs text-fg-muted whitespace-nowrap">{{ minimized }} 个已最小化</span>
            </div>
            <button type="button" class="btn btn-ghost btn-xs shrink-0" title="关闭工作区托盘" aria-label="关闭工作区托盘" @contextmenu.prevent @selectstart.prevent @dragstart.prevent @click="closePanel()">
              <AppIcon name="close" :size="14" />
            </button>
          </div>

          <div v-if="sortedEntries.length" class="workspace-tray-list flex-1 min-h-0 max-h-[60dvh] overflow-y-auto overscroll-contain p-2 flex flex-col gap-1.5">
            <div v-for="entry in sortedEntries" :key="entry.pluginId" class="workspace-tray-item flex items-center gap-2 rounded-lg border border-line-subtle/70 bg-surface-1/70 px-2.5 py-2" :data-tray-entry="entry.pluginId">
              <span class="w-8 h-8 rounded-md bg-surface-2 border border-line-subtle/70 text-action-soft flex items-center justify-center shrink-0">
                <AppIcon :name="entry.icon || 'layers'" :size="16" />
              </span>
              <div class="flex-1 min-w-0 flex flex-col">
                <span class="text-xs font-medium text-fg-primary truncate">{{ entryTitle(entry) }}</span>
                <span class="flex items-center gap-1.5 text-xs text-fg-muted min-w-0">
                  <span class="w-1.5 h-1.5 rounded-full shrink-0" :class="statusDotClass(entry)" aria-hidden="true"></span>
                  <span class="truncate">{{ statusText(entry) }}</span>
                  <span class="text-fg-muted shrink-0" aria-hidden="true">·</span>
                  <span class="truncate font-mono">{{ entry.pluginId }}</span>
                </span>
              </div>
              <div class="flex items-center gap-1 shrink-0">
                <button type="button" class="btn btn-primary btn-xs hit-target flex items-center gap-1" :aria-label="'打开工作台 ' + entryTitle(entry)" :title="'打开/恢复 ' + entryTitle(entry)" @contextmenu.prevent @selectstart.prevent @dragstart.prevent @click="restoreEntry(entry)">
                  <AppIcon name="maximize" :size="13" /><span class="hidden sm:inline">打开</span>
                </button>
                <button type="button" class="btn btn-ghost btn-xs hit-target" :aria-label="'关闭工作台 ' + entryTitle(entry)" title="关闭工作台" @contextmenu.prevent @selectstart.prevent @dragstart.prevent @click="closeEntry(entry)">
                  <AppIcon name="close" :size="14" />
                </button>
              </div>
            </div>
          </div>
          <div v-else class="workspace-tray-empty p-4">
            <EmptyState icon="tray" title="托盘为空" description="最小化的工作台会保留在这里，随时一键恢复。" />
          </div>

          <div class="workspace-tray-footer border-t border-line-subtle px-3 py-2 flex items-center justify-between gap-2">
            <span class="text-xs text-fg-muted">切换不会刷新 iframe 状态</span>
            <button type="button" class="btn btn-danger btn-xs hit-target shrink-0 flex items-center gap-1" :disabled="!sortedEntries.length" @contextmenu.prevent @selectstart.prevent @dragstart.prevent @click="handleCloseAll()">
              <AppIcon name="trash" :size="13" /><span>{{ confirmingAll ? '确认关闭全部' : '全部关闭 (' + sortedEntries.length + ')' }}</span>
            </button>
          </div>
        </div>
      </div>
    </Teleport>
  `,
});
