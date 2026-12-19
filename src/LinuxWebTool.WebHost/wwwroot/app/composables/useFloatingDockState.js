/**
 * 悬浮操作坞（FloatingActionDock）折叠、贴边与位置持久化状态。
 *
 * 设计借鉴 iOS AssistiveTouch / Android Edge Panel / 桌面侧边呼出条：
 * - 普通页面默认展开（保持既有桌面垂直堆叠体验），支持一键收起到最近侧边为极细把手；
 * - 工作台 iframe 页面（overWorkbench）默认贴边收起为低透明侧边把手，避免遮盖右下角发送/提交/状态栏；
 * - 状态按 normal / workbench 独立经 api/client.js 持久化，拖拽落点与贴边方向刷新后自动恢复。
 */
import { computed, reactive } from 'vue';
import { readUiStorage, writeUiStorage } from '../api/client.js';

export const DOCK_STATE_STORAGE_KEY = 'lwt.floatingDock.state.v1';

const DEFAULT_STATE = Object.freeze({
  collapsed: false,
  workbenchCollapsed: true,
  edge: 'right',
  x: null,
  y: null,
});

function readPersistedState() {
  const parsed = readUiStorage(DOCK_STATE_STORAGE_KEY, null);
  if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_STATE };
  return {
    collapsed: typeof parsed.collapsed === 'boolean' ? parsed.collapsed : DEFAULT_STATE.collapsed,
    workbenchCollapsed: typeof parsed.workbenchCollapsed === 'boolean'
      ? parsed.workbenchCollapsed
      : DEFAULT_STATE.workbenchCollapsed,
    edge: parsed.edge === 'left' ? 'left' : 'right',
    x: Number.isFinite(parsed.x) ? Math.round(parsed.x) : null,
    y: Number.isFinite(parsed.y) ? Math.round(parsed.y) : null,
  };
}

function writePersistedState(state) {
  writeUiStorage(DOCK_STATE_STORAGE_KEY, {
    collapsed: Boolean(state.collapsed),
    workbenchCollapsed: Boolean(state.workbenchCollapsed),
    edge: state.edge === 'left' ? 'left' : 'right',
    x: Number.isFinite(state.x) ? Math.round(state.x) : null,
    y: Number.isFinite(state.y) ? Math.round(state.y) : null,
  });
}

export function inferDockEdge(x, viewportWidth, width = 44) {
  const vw = Number(viewportWidth) || 0;
  if (vw <= 0 || !Number.isFinite(x)) return 'right';
  const center = x + (Number(width) || 44) / 2;
  return center < vw / 2 ? 'left' : 'right';
}

export function useFloatingDockState(overWorkbenchRef) {
  const state = reactive(readPersistedState());

  const isCollapsed = computed(() => (
    overWorkbenchRef && overWorkbenchRef.value ? state.workbenchCollapsed : state.collapsed
  ));
  const edge = computed(() => state.edge);
  const savedPosition = computed(() => (
    Number.isFinite(state.x) && Number.isFinite(state.y) ? { x: state.x, y: state.y } : null
  ));

  function persist() {
    writePersistedState(state);
  }

  function setCollapsed(next) {
    const value = Boolean(next);
    if (overWorkbenchRef && overWorkbenchRef.value) {
      if (state.workbenchCollapsed === value) return;
      state.workbenchCollapsed = value;
    } else {
      if (state.collapsed === value) return;
      state.collapsed = value;
    }
    persist();
  }

  function toggleCollapsed() {
    setCollapsed(!isCollapsed.value);
  }

  function setEdge(nextEdge) {
    const value = nextEdge === 'left' ? 'left' : 'right';
    if (state.edge === value) return;
    state.edge = value;
    persist();
  }

  function savePosition(pos, viewportWidth, width = 44) {
    if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return;
    state.x = Math.round(pos.x);
    state.y = Math.round(pos.y);
    if (Number(viewportWidth) > 0) {
      state.edge = inferDockEdge(pos.x, viewportWidth, width);
    }
    persist();
  }

  function reset() {
    Object.assign(state, DEFAULT_STATE);
    persist();
  }

  return {
    state,
    isCollapsed,
    edge,
    savedPosition,
    setCollapsed,
    toggleCollapsed,
    setEdge,
    savePosition,
    reset,
  };
}
