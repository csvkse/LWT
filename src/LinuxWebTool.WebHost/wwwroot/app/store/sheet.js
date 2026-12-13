import { reactive } from 'vue';

/**
 * 移动端底部动作面板（Bottom Sheet）状态。
 *
 * 与 modal.js 同构：只是一个响应式状态 + 打开/关闭函数，
 * 渲染由 components/ActionSheetHost.js 承担（挂在 AppLayout）。
 *
 * actions: [{ label, icon?, danger?, disabled?, onSelect() }]
 */
export const sheetState = reactive({ current: null });

export function openSheet({ title = '', message = '', actions = [] } = {}) {
  sheetState.current = { title, message, actions: Array.isArray(actions) ? actions : [] };
}

export function closeSheet() {
  sheetState.current = null;
}

export function selectSheetAction(action) {
  if (!action || action.disabled) return;
  const current = sheetState.current;
  closeSheet();
  if (current && typeof action.onSelect === 'function') {
    action.onSelect();
  }
}
