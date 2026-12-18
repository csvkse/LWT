import { reactive } from 'vue';

// AI 助手面板跨模块控制句柄：由 AssistantPanel 挂载时绑定，供全局快捷托盘原位切换并同步运行状态。
const state = reactive({
  open: false,
  badgeDotClass: '',
  statusLabel: 'AI 助手',
  available: false,
});

let controller = null;

export function bindAssistantPanelController(ctrl) {
  controller = ctrl && typeof ctrl === 'object' ? ctrl : null;
  state.available = Boolean(controller);
  return () => {
    if (controller === ctrl) {
      controller = null;
      state.available = false;
      state.open = false;
      state.badgeDotClass = '';
    }
  };
}

export function syncAssistantPanelState({ open, badgeDotClass, statusLabel } = {}) {
  if (open !== undefined) state.open = Boolean(open);
  if (badgeDotClass !== undefined) state.badgeDotClass = String(badgeDotClass || '');
  if (statusLabel !== undefined) state.statusLabel = String(statusLabel || 'AI 助手');
}

export function toggleAssistantPanel() {
  if (controller && typeof controller.toggleOpen === 'function') {
    controller.toggleOpen();
    return true;
  }
  return false;
}

export function closeAssistantPanel() {
  if (controller && typeof controller.closePanel === 'function') {
    controller.closePanel();
    return true;
  }
  return false;
}

export { state as assistantPanelState };
