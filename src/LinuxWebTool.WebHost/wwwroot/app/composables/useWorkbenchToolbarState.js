/**
 * 工作台顶部工具条状态持久化（折叠态、紧凑高度、收起胶囊坐标）。
 * 统一经 api/client.js 读写存储（满足 FE-STORAGE 门禁）。
 */
import { computed, reactive } from 'vue';
import { readUiStorage, writeUiStorage } from '../api/client.js';

export const WORKBENCH_TOOLBAR_KEY = 'lwt.workbench.toolbar.v1';
export const WORKBENCH_STANDARD_HEIGHT = 40;
export const WORKBENCH_COMPACT_HEIGHT = 36;

const DEFAULT_STATE = Object.freeze({
  collapsed: false,
  compact: false,
  floatPos: null,
});

function readState() {
  const raw = readUiStorage(WORKBENCH_TOOLBAR_KEY, null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_STATE };
  const fp = raw.floatPos && typeof raw.floatPos === 'object'
    && Number.isFinite(raw.floatPos.x) && Number.isFinite(raw.floatPos.y)
    ? { x: Math.round(raw.floatPos.x), y: Math.round(raw.floatPos.y) }
    : null;
  return {
    collapsed: typeof raw.collapsed === 'boolean' ? raw.collapsed : false,
    compact: typeof raw.compact === 'boolean' ? raw.compact : false,
    floatPos: fp,
  };
}

function writeState(state) {
  writeUiStorage(WORKBENCH_TOOLBAR_KEY, {
    collapsed: Boolean(state.collapsed),
    compact: Boolean(state.compact),
    floatPos: state.floatPos
      ? { x: Math.round(state.floatPos.x), y: Math.round(state.floatPos.y) }
      : null,
  });
}

export function useWorkbenchToolbarState() {
  const state = reactive(readState());

  const barHeight = computed(() => (
    state.compact ? WORKBENCH_COMPACT_HEIGHT : WORKBENCH_STANDARD_HEIGHT
  ));
  const frameTopFor = (isCollapsed) => (isCollapsed ? 0 : barHeight.value);

  function setCollapsed(next) {
    const val = Boolean(next);
    if (state.collapsed === val) return;
    state.collapsed = val;
    writeState(state);
  }

  function setCompact(next) {
    const val = Boolean(next);
    if (state.compact === val) return;
    state.compact = val;
    writeState(state);
  }

  function toggleCompact() {
    setCompact(!state.compact);
  }

  function saveFloatPos(pos) {
    if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return;
    state.floatPos = { x: Math.round(pos.x), y: Math.round(pos.y) };
    writeState(state);
  }

  function resetFloatPos() {
    if (!state.floatPos) return;
    state.floatPos = null;
    writeState(state);
  }

  return {
    state,
    barHeight,
    frameTopFor,
    setCollapsed,
    setCompact,
    toggleCompact,
    saveFloatPos,
    resetFloatPos,
  };
}
