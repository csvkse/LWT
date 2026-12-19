/**
 * 全局快捷托盘宿主（零 DOM 容器，挂载于 AppLayout）：
 * - 向唯一 FloatingActionDock 注册单颗「global-tray」触发球，聚合全部角标与状态点；
 * - 内置注册 AI 助手（原地开/收）、Web 终端、文件管理三项核心工具（支持目录联动 + Phase 2 浮窗）；
 * - 绑定全局快捷键：Alt+A（AI 助手）、Alt+T（终端）、Alt+F（文件管理）、Alt+G（开关托盘）。
 */
import { defineComponent, onBeforeUnmount, onMounted, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import GlobalTrayPopover from './GlobalTrayPopover.js';
import { loadQuickTools } from './GlobalTrayPinnedFlyout.js';
import GlobalQuickOverlay from './GlobalQuickOverlay.js';
import {
  GLOBAL_TRAY_ACTION_ID,
  closeGlobalOverlay,
  closeGlobalTray,
  getAggregatedTrayStatus,
  globalTrayOpen,
  openGlobalOverlay,
  registerGlobalTrayItem,
  toggleGlobalTray,
  updateGlobalTrayItem,
} from '../store/globalTray.js';
import {
  getShortcutHint,
  getShortcutMode,
  shouldTriggerShortcut,
  shortcutsState,
} from '../store/shortcuts.js';
import {
  registerFloatingAction,
  unregisterFloatingAction,
  updateFloatingAction,
} from '../store/floatingActions.js';
import { assistantPanelState, toggleAssistantPanel } from '../store/assistantPanelState.js';
import { terminalLocation } from '../store/terminalLocation.js';
import { minimizedCount as wbMinimizedCount } from '../store/workbenchTray.js';
import { buildFilesSwitchQuery, buildTerminalSwitchQuery } from '../utils/filesTerminalNav.js';

export default defineComponent({
  name: 'GlobalTrayHost',
  components: { GlobalTrayPopover, GlobalQuickOverlay },
  emits: ['open-palette'],
  setup(_props, { emit }) {
    const route = useRoute();
    const router = useRouter();
    const cleanups = [];
    let unregisterDock = null;

    function goTerminal() {
      closeGlobalOverlay();
      const query = route.path === '/files'
        ? buildTerminalSwitchQuery({
          path: typeof route.query.path === 'string' ? route.query.path : '',
          target: typeof route.query.target === 'string' ? route.query.target : '',
        })
        : (terminalLocation.path
          ? buildTerminalSwitchQuery({ path: terminalLocation.path, target: terminalLocation.target })
          : {});
      router.push({ path: '/terminal', query });
    }

    function goFiles() {
      closeGlobalOverlay();
      const query = route.path === '/terminal'
        ? buildFilesSwitchQuery({
          storedPath: terminalLocation.path,
          storedTarget: terminalLocation.target,
          queryCwd: typeof route.query.cwd === 'string' ? route.query.cwd : '',
          queryTarget: typeof route.query.target === 'string' ? route.query.target : '',
        })
        : (terminalLocation.path
          ? buildFilesSwitchQuery({ storedPath: terminalLocation.path, storedTarget: terminalLocation.target })
          : {});
      router.push({ path: '/files', query });
    }

    function syncDockButton() {
      if (!unregisterDock) return;
      const status = getAggregatedTrayStatus({ route, router }, wbMinimizedCount.value);
      const countText = status.badgeCount > 0 ? `，${status.badgeCount} 项状态提示` : '';
      updateFloatingAction(GLOBAL_TRAY_ACTION_ID, {
        badgeCount: status.badgeCount,
        badgeDotClass: status.badgeDotClass,
        ariaLabel: (globalTrayOpen.value ? '收起全局快捷托盘' : '打开全局快捷托盘') + countText,
        variant: globalTrayOpen.value ? 'primary' : 'accent',
      });
    }

    function onKeydown(event) {
      if (!event || event.defaultPrevented) return;
      if (shouldTriggerShortcut(event, 'assistant')) {
        event.preventDefault?.();
        closeGlobalTray();
        toggleAssistantPanel();
      } else if (shouldTriggerShortcut(event, 'terminal')) {
        event.preventDefault?.();
        closeGlobalTray();
        if (getShortcutMode('terminal') === 'overlay') openGlobalOverlay('terminal');
        else goTerminal();
      } else if (shouldTriggerShortcut(event, 'files')) {
        event.preventDefault?.();
        closeGlobalTray();
        if (getShortcutMode('files') === 'overlay') openGlobalOverlay('files');
        else goFiles();
      } else if (shouldTriggerShortcut(event, 'tray')) {
        event.preventDefault?.();
        toggleGlobalTray();
      }
    }

    function syncShortcutHints() {
      updateGlobalTrayItem('assistant', { shortcutHint: getShortcutHint('assistant') });
      updateGlobalTrayItem('terminal', { shortcutHint: getShortcutHint('terminal') });
      updateGlobalTrayItem('files', { shortcutHint: getShortcutHint('files') });
    }

    onMounted(() => {
      cleanups.push(registerGlobalTrayItem({
        id: 'assistant',
        label: 'AI 助手',
        description: '原地开启/收起页面智能助手',
        icon: 'bot',
        section: 'tools',
        priority: 100,
        order: 10,
        shortcutHint: getShortcutHint('assistant'),
        active: () => assistantPanelState.open,
        badgeDotClass: () => assistantPanelState.badgeDotClass,
        onClick: () => { toggleAssistantPanel(); },
      }));

      cleanups.push(registerGlobalTrayItem({
        id: 'terminal',
        label: 'Web 终端',
        description: '直达或浮窗打开（复用目录）',
        icon: 'terminal',
        section: 'tools',
        priority: 100,
        order: 20,
        shortcutHint: getShortcutHint('terminal'),
        supportsOverlay: true,
        active: () => route.path === '/terminal',
        onClick: () => goTerminal(),
        onOverlay: () => openGlobalOverlay('terminal'),
      }));

      cleanups.push(registerGlobalTrayItem({
        id: 'files',
        label: '文件管理',
        description: '直达或浮窗浏览（同步目录）',
        icon: 'folder',
        section: 'tools',
        priority: 100,
        order: 30,
        shortcutHint: getShortcutHint('files'),
        supportsOverlay: true,
        active: () => route.path === '/files',
        onClick: () => goFiles(),
        onOverlay: () => openGlobalOverlay('files'),
      }));

      unregisterDock = registerFloatingAction({
        id: GLOBAL_TRAY_ACTION_ID,
        label: '快捷托盘',
        ariaLabel: '打开全局快捷托盘',
        icon: 'tray',
        variant: 'accent',
        priority: 20,
        order: 1,
        badgeCount: 0,
        badgeDotClass: '',
        visible: true,
        onClick: () => toggleGlobalTray(),
      });

      syncDockButton();
      loadQuickTools();
      if (typeof window !== 'undefined') window.addEventListener('keydown', onKeydown);
    });

    watch(
      () => [globalTrayOpen.value, assistantPanelState.open, assistantPanelState.badgeDotClass, wbMinimizedCount.value, route.path],
      () => syncDockButton(),
    );
    watch(
      () => [shortcutsState.bindings.assistant, shortcutsState.bindings.terminal, shortcutsState.bindings.files],
      () => syncShortcutHints(),
    );

    onBeforeUnmount(() => {
      if (typeof window !== 'undefined') window.removeEventListener('keydown', onKeydown);
      while (cleanups.length) {
        const fn = cleanups.pop();
        try { fn(); } catch { /* ignore */ }
      }
      if (unregisterDock) {
        try { unregisterDock(); } catch { /* ignore */ }
        try { unregisterFloatingAction(GLOBAL_TRAY_ACTION_ID); } catch { /* ignore */ }
        unregisterDock = null;
      }
    });

    return {
      trayOpen: globalTrayOpen,
      onOpenPalette: () => emit('open-palette'),
    };
  },
  template: `
    <GlobalTrayPopover v-if="trayOpen" @open-palette="onOpenPalette()" />
    <GlobalQuickOverlay />
  `,
});
