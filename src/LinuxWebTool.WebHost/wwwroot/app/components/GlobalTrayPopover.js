/**
 * 全局快捷托盘弹层（Teleport to body）。
 *
 * - 桌面端：锚定右下角的紧凑浮动面板，分「快捷工具」「扩展功能」「系统与快捷」与「后台工作区」分区；
 * - 移动端：底部弹出 Sheet（带轻遮罩、44px 触控热区、@click.self 与 Esc 关闭）；
 * - 聚合 workbenchTray：仅在存在已最小化/保活工作台时显示工作区分区，零重载恢复或二段确认全部关闭；
 * - 支持原地浮窗（终端/文件）与整页直达双动作。
 */
import { computed, defineComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import AppIcon from './AppIcon.js';
import GlobalTrayPinnedFlyout, { loadQuickTools, quickPlugins, quickPluginsLoaded } from './GlobalTrayPinnedFlyout.js';
import { auth } from '../store/auth.js';
import { toast } from '../store/toast.js';
import { pluginPrefsStore, trackPluginUsage } from '../store/pluginPrefs.js';
import { PluginUrlResolver } from '../utils/pluginUrlResolver.js';
import { PluginVisualAdapter } from '../utils/pluginVisualAdapter.js';
import {
  closeGlobalTray,
  listGlobalTrayGroups,
  openGlobalOverlay,
} from '../store/globalTray.js';
import { getShortcutHint } from '../store/shortcuts.js';
import {
  close as closeWb,
  closeAll as closeAllWb,
  getLastNonWorkbenchPath,
  minimizedCount,
  restore as restoreWb,
  trayEntries as wbEntries,
} from '../store/workbenchTray.js';

const CONFIRM_TIMEOUT_MS = 3000;

export default defineComponent({
  name: 'GlobalTrayPopover',
  components: { AppIcon, GlobalTrayPinnedFlyout },
  emits: ['open-palette'],
  setup(_props, { emit }) {
    const route = useRoute();
    const router = useRouter();
    const panelRef = ref(null);
    const confirmingAll = ref(false);
    const pinnedOpen = ref(false);
    let confirmTimer = null;

    function togglePinnedOpen() {
      if (!pinnedTools.value.length) return;
      pinnedOpen.value = !pinnedOpen.value;
    }

    const pinnedTools = computed(() => {
      const pinned = [];
      const favs = [];
      for (const p of quickPlugins.value) {
        const pref = pluginPrefsStore.prefsMap[p.id];
        if (!pref) continue;
        const visual = PluginVisualAdapter.adapt(p, pref, pluginPrefsStore.groups);
        if (pref.pinToDock) pinned.push({ plugin: p, visual });
        else if (pref.isFavorite) favs.push({ plugin: p, visual });
      }
      return pinned.length > 0 ? pinned : favs.slice(0, 6);
    });

    function launchPinnedTool(item) {
      const p = item?.plugin;
      if (!p) return;
      closePanel();
      trackPluginUsage(p.id);
      if (PluginUrlResolver.hasWebview(p)) {
        const target = '/workbench/' + encodeURIComponent(p.id);
        if (route?.name === 'workbench' || String(route?.path || '').startsWith('/workbench')) router.replace(target); else router.push(target);
        return;
      }
      if (PluginUrlResolver.hasIndependentHttpGateway(p) && p.state === 2) {
        PluginUrlResolver.openPluginGateway(p, auth.token, toast);
        return;
      }
      router.push('/plugins');
    }

    const ctx = computed(() => ({ route, router, closeTray: closeGlobalTray }));
    const groups = computed(() => listGlobalTrayGroups(ctx.value));
    const hasWorkbenches = computed(() => wbEntries.value.length > 0);
    const wbMinimized = minimizedCount;
    const sortedWorkbenches = computed(() => [...wbEntries.value].sort((a, b) => {
      if (a.minimized !== b.minimized) return a.minimized ? -1 : 1;
      return (b.lastActiveAt || 0) - (a.lastActiveAt || 0);
    }));

    function wbTitle(entry) {
      return entry.workbenchTitle || entry.title || entry.pluginName || entry.pluginId;
    }

    function wbStatusText(entry) {
      if (entry.minimized) return '已最小化';
      if (entry.status === 'running') return '运行中';
      if (entry.status === 'stopped') return '已停止';
      return entry.status || '运行中';
    }

    function wbStatusDot(entry) {
      if (entry.minimized) return 'bg-warning';
      if (entry.status === 'running' || entry.status === 'ready') return 'bg-success';
      return 'bg-fg-muted';
    }

    function resetConfirm() {
      confirmingAll.value = false;
      if (confirmTimer) { clearTimeout(confirmTimer); confirmTimer = null; }
    }

    watch(() => wbEntries.value.length, (len) => { if (!len) resetConfirm(); });

    function closePanel() {
      pinnedOpen.value = false;
      resetConfirm();
      closeGlobalTray();
    }

    function triggerItem(item) {
      if (!item || item.disabled) return;
      if (!item.keepTrayOpen) closePanel();
      if (typeof item.onClick === 'function') item.onClick(ctx.value);
    }

    function triggerOverlay(item) {
      if (!item || item.disabled || !item.supportsOverlay) return;
      closePanel();
      if (typeof item.onOverlay === 'function') item.onOverlay(ctx.value);
      else openGlobalOverlay(item.id);
    }

    function openPalette() {
      closePanel();
      emit('open-palette');
    }

    function restoreWorkbench(entry) {
      if (!entry) return;
      resetConfirm();
      restoreWb(entry.pluginId);
      closePanel();
      const target = '/workbench/' + encodeURIComponent(entry.pluginId);
      if (route?.name === 'workbench' || String(route?.path || '').startsWith('/workbench')) router.replace(target); else router.push(target);
    }

    function closeWorkbench(entry) {
      if (!entry) return;
      const id = entry.pluginId;
      const wasCurrent = route?.name === 'workbench' && String(route.params?.id || '') === String(id);
      const fallback = getLastNonWorkbenchPath();
      closeWb(id);
      if (wasCurrent) router.replace(fallback);
    }

    function handleCloseAllWb() {
      if (!wbEntries.value.length) return;
      if (!confirmingAll.value) {
        confirmingAll.value = true;
        if (confirmTimer) clearTimeout(confirmTimer);
        confirmTimer = setTimeout(() => { confirmingAll.value = false; confirmTimer = null; }, CONFIRM_TIMEOUT_MS);
        return;
      }
      const wasCurrent = route?.name === 'workbench';
      const fallback = getLastNonWorkbenchPath();
      resetConfirm();
      closeAllWb();
      if (wasCurrent) router.replace(fallback);
    }

    function handlePointerDown(event) {
      const target = event && event.target;
      if (panelRef.value && target && typeof panelRef.value.contains === 'function' && panelRef.value.contains(target)) return;
      if (target && typeof target.closest === 'function'
        && target.closest('[data-floating-action="global-tray"], [data-floating-dock="true"], [data-global-tray="true"], [data-tray-pinned-flyout="true"]')) return;
      closePanel();
    }

    function handleKeydown(event) {
      if (!event || event.key !== 'Escape') return;
      event.preventDefault?.();
      event.stopPropagation?.();
      if (pinnedOpen.value) { pinnedOpen.value = false; return; }
      closePanel();
    }

    function restoreFocus() {
      if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return;
      const trigger = document.querySelector('[data-floating-action="global-tray"]');
      if (trigger && typeof trigger.focus === 'function') {
        try { trigger.focus(); } catch { /* ignore */ }
      }
    }

    onMounted(() => {
      loadQuickTools();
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

    const paletteHint = computed(() => getShortcutHint('palette'));
    const quickHintSummary = computed(() => {
      const parts = [
        getShortcutHint('assistant'),
        getShortcutHint('terminal'),
        getShortcutHint('files'),
      ].filter(Boolean);
      return parts.length ? `${parts.join(' / ')} 直达` : '可在系统设置配置快捷键';
    });

    return {
      panelRef,
      groups,
      hasWorkbenches,
      wbMinimized,
      sortedWorkbenches,
      confirmingAll,
      wbTitle,
      wbStatusText,
      wbStatusDot,
      closePanel,
      triggerItem,
      triggerOverlay,
      openPalette,
      restoreWorkbench,
      closeWorkbench,
      handleCloseAllWb,
      pinnedTools,
      quickPluginsLoaded,
      pinnedOpen,
      togglePinnedOpen,
      launchPinnedTool,
      paletteHint,
      quickHintSummary,
    };
  },
  template: `
    <Teleport to="body">
      <div
        class="workspace-tray-overlay fixed inset-0 z-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="全局快捷托盘"
        data-global-tray="true"
        data-assistant-fab="true"
        @click.self="closePanel()"
        @contextmenu.prevent
      >
        <div ref="panelRef" class="workspace-tray-panel global-tray-panel panel panel-raised shadow-2xl flex flex-col">
          <div class="flex items-center justify-between gap-2 px-3 py-2 border-b border-line-subtle shrink-0">
            <div class="flex items-center gap-2 min-w-0">
              <AppIcon name="tray" :size="16" class="text-action-soft shrink-0" />
              <h3 class="text-xs font-semibold text-fg-primary truncate">全局快捷托盘</h3>
              <span v-if="wbMinimized > 0" class="badge border-warning/40 text-warning shrink-0">{{ wbMinimized }} 后台</span>
            </div>
            <button type="button" class="btn btn-ghost btn-xs hit-target shrink-0" aria-label="关闭全局快捷托盘" @click="closePanel()">
              <AppIcon name="close" :size="14" />
            </button>
          </div>

          <div class="global-tray-body flex-1 min-h-0 overflow-y-auto overscroll-contain p-2.5 flex flex-col gap-3">
            <section v-for="group in groups" :key="group.key" class="flex flex-col gap-1.5" :data-tray-section="group.key">
              <div class="px-1 text-xs font-medium text-fg-muted tracking-wide">{{ group.label }}</div>
              <div class="grid grid-cols-1 gap-1.5">
                <div
                  v-for="item in group.items"
                  :key="item.id"
                  class="flex items-center gap-2 rounded-lg border px-2.5 py-2 transition-colors"
                  :class="item.active ? 'border-action/50 bg-action/10' : 'border-line-subtle/70 bg-surface-1/70 hover:border-line-strong'"
                  :data-tray-item="item.id"
                >
                  <button
                    type="button"
                    class="flex-1 min-w-0 flex items-center gap-2.5 text-left cursor-pointer disabled:opacity-40"
                    :disabled="item.disabled"
                    :aria-label="item.label"
                    @click="triggerItem(item)"
                  >
                    <span class="relative w-8 h-8 rounded-md bg-surface-2 border border-line-subtle/70 flex items-center justify-center shrink-0" :class="item.active ? 'text-action-soft border-action/40' : 'text-fg-secondary'">
                      <AppIcon :name="item.icon" :size="16" />
                      <span v-if="item.badgeDotClass" class="w-2 h-2 rounded-full absolute -top-0.5 -right-0.5 border border-surface-1" :class="item.badgeDotClass"></span>
                    </span>
                    <div class="flex-1 min-w-0">
                      <div class="flex items-center gap-1.5 min-w-0">
                        <span class="text-xs font-medium text-fg-primary truncate">{{ item.label }}</span>
                        <span v-if="item.active" class="text-xs text-action-soft shrink-0">当前</span>
                        <span v-if="item.badgeCount > 0" class="badge border-action/40 text-action-soft shrink-0">{{ item.badgeCount }}</span>
                      </div>
                      <div v-if="item.description" class="text-xs text-fg-muted truncate">{{ item.description }}</div>
                    </div>
                  </button>
                  <div class="flex items-center gap-1 shrink-0">
                    <span v-if="item.shortcutHint" class="hidden sm:inline text-xs text-fg-muted font-mono px-1.5 py-0.5 rounded bg-surface-2 border border-line-subtle/60">{{ item.shortcutHint }}</span>
                    <button
                      v-if="item.supportsOverlay"
                      type="button"
                      class="btn btn-ghost btn-xs hit-target"
                      :data-tray-overlay-btn="item.id"
                      :title="'浮窗打开' + item.label"
                      :aria-label="'浮窗打开' + item.label"
                      @click.stop="triggerOverlay(item)"
                    >
                      <AppIcon name="external" :size="13" />
                    </button>
                  </div>
                </div>
              </div>
            </section>

            <section v-if="pinnedTools.length > 0 || !quickPluginsLoaded" class="flex flex-col gap-1.5 pt-2 border-t border-line-subtle/60" data-tray-section="pinned-tools">
              <button
                type="button"
                class="global-tray-pinned-toggle w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-md border text-xs font-medium tracking-wide cursor-pointer transition-colors disabled:opacity-60 disabled:cursor-default"
                :class="pinnedOpen ? 'border-action/40 bg-surface-2/80 text-fg-primary' : 'border-transparent text-fg-muted hover:text-fg-primary hover:bg-surface-2/60'"
                :disabled="!pinnedTools.length"
                :aria-expanded="pinnedOpen.toString()"
                aria-haspopup="menu"
                data-tray-pinned-toggle="true"
                @click="togglePinnedOpen()"
              >
                <span class="truncate">{{ pinnedTools.length > 0 ? '固定工具 (' + pinnedTools.length + ')' : '固定工具' }}</span>
                <AppIcon :name="pinnedOpen ? 'chevron-right' : 'chevron-left'" :size="14" class="hidden md:inline shrink-0" />
                <AppIcon :name="pinnedOpen ? 'chevron-down' : 'chevron-right'" :size="14" class="md:hidden shrink-0" />
              </button>
              <div v-if="pinnedOpen" class="md:hidden flex flex-wrap gap-1.5 max-h-36 overflow-y-auto" data-tray-pinned-list="true">
                <button
                  v-for="item in pinnedTools"
                  :key="item.plugin.id"
                  type="button"
                  class="btn btn-xs hit-target inline-flex items-center gap-1 max-w-full"
                  :title="item.visual.displayName"
                  @click="launchPinnedTool(item)"
                >
                  <span class="text-sm leading-none shrink-0">{{ item.visual.icon }}</span>
                  <span class="truncate max-w-[8rem]">{{ item.visual.displayName }}</span>
                </button>
              </div>
            </section>

            <section v-if="hasWorkbenches" class="flex flex-col gap-1.5 pt-2 border-t border-line-subtle/60" data-tray-section="workbenches">
              <div class="flex items-center justify-between gap-2 px-1">
                <span class="text-xs font-medium text-fg-muted">后台工作区 ({{ sortedWorkbenches.length }})</span>
                <button type="button" class="text-xs text-danger hover:underline shrink-0" @click="handleCloseAllWb()">
                  {{ confirmingAll ? '确认全部关闭' : '全部关闭' }}
                </button>
              </div>
              <div class="flex flex-col gap-1.5 max-h-[30dvh] overflow-y-auto">
                <div v-for="entry in sortedWorkbenches" :key="entry.pluginId" class="flex items-center gap-2 rounded-lg border border-line-subtle/70 bg-surface-1/70 px-2.5 py-1.5" :data-tray-entry="entry.pluginId">
                  <span class="w-7 h-7 rounded-md bg-surface-2 border border-line-subtle/70 text-action-soft flex items-center justify-center shrink-0">
                    <AppIcon :name="entry.icon || 'layers'" :size="14" />
                  </span>
                  <div class="flex-1 min-w-0">
                    <div class="text-xs font-medium text-fg-primary truncate">{{ wbTitle(entry) }}</div>
                    <div class="flex items-center gap-1 text-xs text-fg-muted min-w-0">
                      <span class="w-1.5 h-1.5 rounded-full shrink-0" :class="wbStatusDot(entry)"></span>
                      <span class="truncate">{{ wbStatusText(entry) }}</span>
                    </div>
                  </div>
                  <div class="flex items-center gap-1 shrink-0">
                    <button type="button" class="btn btn-primary btn-xs hit-target" :aria-label="'打开工作台 ' + wbTitle(entry)" @click="restoreWorkbench(entry)">打开</button>
                    <button type="button" class="btn btn-ghost btn-xs hit-target" :aria-label="'关闭工作台 ' + wbTitle(entry)" @click="closeWorkbench(entry)">
                      <AppIcon name="close" :size="13" />
                    </button>
                  </div>
                </div>
              </div>
            </section>
          </div>

          <div class="border-t border-line-subtle px-3 py-2 flex items-center justify-between gap-2 shrink-0 bg-surface-1/60">
            <button type="button" class="btn btn-ghost btn-xs hit-target inline-flex items-center gap-1.5 text-fg-secondary" @click="openPalette()">
              <AppIcon name="search" :size="13" />
              <span>全局快搜</span>
              <span v-if="paletteHint" class="hidden sm:inline text-fg-muted font-mono">{{ paletteHint }}</span>
            </button>
            <span class="text-xs text-fg-muted truncate">{{ quickHintSummary }}</span>
          </div>
        </div>
        <GlobalTrayPinnedFlyout
          v-if="pinnedOpen && pinnedTools.length > 0"
          :items="pinnedTools"
          @launch="launchPinnedTool"
          @close="pinnedOpen = false"
        />
      </div>
    </Teleport>
  `,
});
