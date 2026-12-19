/**
 * 工作区托盘 Store（零构建 Vanilla ESM + Vue 响应式）。
 * 管理保活插件工作台条目：openOrActivate / minimize / restore / refresh / close / closeAll / clearOnAuthChange。
 * 显式 refresh 才递增 reloadKey；restore 零重载；超容量仅按 LRU 淘汰最小化条目；并注册 workbench-tray 悬浮动作。
 */
import { computed, reactive } from 'vue';
import { registerFloatingAction, updateFloatingAction, unregisterFloatingAction } from './floatingActions.js';

export const TRAY_ACTION_ID = 'workbench-tray';
export const DEFAULT_MAX_KEPT_ALIVE = 5;
export const MOBILE_MAX_KEPT_ALIVE = 3;

const state = reactive({ entries: {}, order: [], activeId: '', trayOpen: false, lastNonWorkbenchPath: '/plugins' });
let maxKeptAlive = DEFAULT_MAX_KEPT_ALIVE;
let clock = 0;
let notifier = () => {};
let trayActionCleanup = null;
let trayActionToken = 0;
let trayActionOptions = { onOpen: null };

export { state as workbenchTrayState };

function nextTimestamp() { clock = Math.max(Date.now(), clock + 1); return clock; }
function text(value) { return value == null ? '' : String(value).trim(); }

function normalizeInput(input) {
  const src = typeof input === 'string' ? { pluginId: input } : (input || {});
  const plugin = src.plugin || null;
  const pluginId = text(src.pluginId || src.id || (plugin && plugin.id));
  if (!pluginId) return null;
  const consoleUrl = text(src.consoleUrl || src.entryUrl || src.url);
  const workbenchUrl = text(src.workbenchUrl);
  const activePane = src.activePane === 'workbench' ? 'workbench' : (src.activePane === 'console' ? 'console' : '');
  const fallbackUrl = workbenchUrl && !consoleUrl ? workbenchUrl : consoleUrl || workbenchUrl;
  const entryUrl = text(src.entryUrl) || fallbackUrl;
  const title = text(src.title || src.name || src.pluginName || (plugin && plugin.name)) || pluginId;
  const pluginState = Number.isFinite(Number(src.pluginState)) ? Number(src.pluginState) : Number(plugin && plugin.state) || 0;
  const status = text(src.status) || (pluginState === 2 ? 'running' : 'ready');
  const hasWorkbench = src.hasWorkbench !== undefined
    ? Boolean(src.hasWorkbench)
    : Boolean(workbenchUrl && consoleUrl && workbenchUrl !== consoleUrl);
  return {
    pluginId, plugin, pluginName: text(src.pluginName || (plugin && plugin.name)) || title, pluginState, title,
    icon: text(src.icon) || 'layers', entryUrl, consoleUrl, workbenchUrl, workbenchTitle: text(src.workbenchTitle),
    hasWorkbench, activePane: activePane || (workbenchUrl && !consoleUrl ? 'workbench' : 'console'),
    userSwitchedToConsole: Boolean(src.userSwitchedToConsole), consoleMounted: Boolean(src.consoleMounted),
    workbenchMounted: Boolean(src.workbenchMounted), consoleReady: Boolean(src.consoleReady),
    workbenchReady: Boolean(src.workbenchReady), status, bridgeState: text(src.bridgeState) || 'ready',
    colorPreset: text(src.colorPreset) || 'follow', sampledColor: src.sampledColor || null,
    enhanceStatus: src.enhanceStatus || { status: 'idle' }, collapsed: Boolean(src.collapsed),
    frameTop: Number.isFinite(Number(src.frameTop)) ? Number(src.frameTop) : (src.collapsed ? 0 : 40),
    dragging: false, loading: Boolean(src.loading), iframeLoading: Boolean(src.iframeLoading),
    iframeLoadError: text(src.iframeLoadError), loadError: text(src.loadError),
  };
}

function createEntry(data) {
  const now = nextTimestamp();
  return {
    id: data.pluginId, pluginId: data.pluginId, phase: 'active', minimized: false,
    revision: 0, reloadKey: 0, consoleReloadKey: 0, workbenchReloadKey: 0, consoleEpoch: 0, workbenchEpoch: 0,
    createdAt: now, lastActiveAt: now, ...data,
  };
}

function mergeMetadata(entry, data) {
  // Metadata refresh must never bump reloadKey/revision or clear ready/mounted state.
  if (data.plugin) entry.plugin = data.plugin;
  if (data.pluginName) entry.pluginName = data.pluginName;
  if (data.pluginState !== undefined) entry.pluginState = data.pluginState;
  if (data.title) entry.title = data.title;
  if (data.icon && data.icon !== 'layers') entry.icon = data.icon;
  if (data.entryUrl) entry.entryUrl = data.entryUrl;
  if (data.consoleUrl) entry.consoleUrl = data.consoleUrl;
  if (data.workbenchUrl) entry.workbenchUrl = data.workbenchUrl;
  if (data.workbenchTitle) entry.workbenchTitle = data.workbenchTitle;
  if (data.status) entry.status = data.status;
  if (data.bridgeState) entry.bridgeState = data.bridgeState;
  if (data.hasWorkbench !== false || data.workbenchUrl) entry.hasWorkbench = data.hasWorkbench;
  if (data.activePane) entry.activePane = data.activePane;
  if (data.consoleMounted) entry.consoleMounted = true;
  if (data.workbenchMounted) entry.workbenchMounted = true;
}

function syncTrayAction() {
  if (!trayActionCleanup) return;
  const count = minimizedCount.value;
  updateFloatingAction(TRAY_ACTION_ID, {
    badgeCount: count,
    ariaLabel: count > 0 ? `工作区托盘，${count} 个已最小化工作台` : '工作区托盘',
    visible: () => minimizedCount.value > 0,
  });
}

function removeEntry(pluginId, { notify = false } = {}) {
  const entry = state.entries[pluginId];
  if (!entry) return false;
  delete state.entries[pluginId];
  state.order = state.order.filter((id) => id !== pluginId);
  if (state.activeId === pluginId) state.activeId = '';
  if (notify) notifier(`已关闭最久未使用的工作区「${entry.title || pluginId}」以释放内存`);
  if (state.order.length === 0) state.trayOpen = false;
  syncTrayAction();
  return true;
}

function activateEntry(entry) {
  for (const id of state.order) {
    const other = id === entry.pluginId ? null : state.entries[id];
    if (other && !other.minimized) { other.minimized = true; other.phase = 'minimized'; }
  }
  entry.minimized = false;
  entry.phase = 'active';
  entry.lastActiveAt = nextTimestamp();
  state.activeId = entry.pluginId;
  state.trayOpen = false;
  syncTrayAction();
}

function evictOverflow() {
  while (state.order.length > maxKeptAlive) {
    const candidates = state.order.map((id) => state.entries[id])
      .filter((entry) => entry && entry.minimized && entry.pluginId !== state.activeId)
      .sort((a, b) => (a.lastActiveAt - b.lastActiveAt) || (a.createdAt - b.createdAt));
    if (candidates.length === 0) break;
    removeEntry(candidates[0].pluginId, { notify: true });
  }
}

export function setTrayNotifier(fn) { notifier = typeof fn === 'function' ? fn : () => {}; }

export function setMaxKeptAlive(limit) {
  const value = Math.floor(Number(limit));
  maxKeptAlive = Number.isFinite(value) && value > 0 ? value : DEFAULT_MAX_KEPT_ALIVE;
  evictOverflow();
  return maxKeptAlive;
}
export const setMaxEntries = setMaxKeptAlive;
export function getMaxKeptAlive() { return maxKeptAlive; }

export function configureWorkbenchTray(options = {}) {
  if (options.maxKeptAlive !== undefined || options.maxEntries !== undefined) {
    setMaxKeptAlive(options.maxKeptAlive !== undefined ? options.maxKeptAlive : options.maxEntries);
  } else if (options.mobile !== undefined) {
    maxKeptAlive = options.mobile ? MOBILE_MAX_KEPT_ALIVE : DEFAULT_MAX_KEPT_ALIVE;
  }
  if (typeof options.notifier === 'function') setTrayNotifier(options.notifier);
  return maxKeptAlive;
}

export function getEntry(pluginId) { return state.entries[text(pluginId)] || null; }
export function hasEntry(pluginId) { return Boolean(getEntry(pluginId)); }

export function openOrActivate(input) {
  const data = normalizeInput(input);
  if (!data) return null;
  const existing = state.entries[data.pluginId];
  if (existing) { mergeMetadata(existing, data); activateEntry(existing); return existing; }
  const entry = createEntry(data);
  state.entries[entry.pluginId] = entry;
  state.order.push(entry.pluginId);
  activateEntry(entry);
  evictOverflow();
  return state.entries[data.pluginId] || entry;
}

export function minimize(pluginId) {
  const id = text(pluginId);
  const entry = state.entries[id];
  if (!entry) return null;
  if (!entry.minimized) {
    entry.minimized = true;
    entry.phase = 'minimized';
    entry.lastActiveAt = nextTimestamp();
  }
  if (state.activeId === id) state.activeId = '';
  syncTrayAction();
  return entry;
}

export function minimizeAll() {
  let changed = false;
  for (const id of state.order) {
    const entry = state.entries[id];
    if (entry && !entry.minimized) {
      entry.minimized = true;
      entry.phase = 'minimized';
      entry.lastActiveAt = nextTimestamp();
      changed = true;
    }
  }
  state.activeId = '';
  if (changed) syncTrayAction();
}

export function restore(pluginId) {
  const entry = state.entries[text(pluginId)];
  if (!entry) return null;
  // Zero reload invariant: restoring only toggles visibility state.
  activateEntry(entry);
  return entry;
}

export function activateFromRoute(pluginId) {
  const id = text(pluginId);
  const entry = state.entries[id];
  if (!entry) return null;
  if (entry.minimized || state.activeId !== id) activateEntry(entry);
  else state.trayOpen = false;
  return entry;
}

export function refresh(pluginId, pane = '') {
  const entry = state.entries[text(pluginId)];
  if (!entry) return null;
  entry.revision = (entry.revision || 0) + 1;
  entry.reloadKey = (entry.reloadKey || 0) + 1;
  if (!pane || pane === 'console') {
    entry.consoleReloadKey = (entry.consoleReloadKey || 0) + 1;
    entry.consoleEpoch = (entry.consoleEpoch || 0) + 1;
    entry.consoleReady = false;
  }
  if (!pane || pane === 'workbench') {
    entry.workbenchReloadKey = (entry.workbenchReloadKey || 0) + 1;
    entry.workbenchEpoch = (entry.workbenchEpoch || 0) + 1;
    entry.workbenchReady = false;
  }
  entry.iframeLoading = true;
  entry.iframeLoadError = '';
  return entry;
}
export const reloadPane = refresh;

export function updateEntry(pluginId, patch = {}) {
  const entry = getEntry(pluginId);
  if (!entry || !patch || typeof patch !== 'object') return null;
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'pluginId' || key === 'id' || key === 'reloadKey' || key === 'revision') continue;
    entry[key] = value;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'minimized')) {
    entry.phase = patch.minimized ? 'minimized' : 'active';
    if (patch.minimized) {
      if (state.activeId === entry.pluginId) state.activeId = '';
    } else {
      activateEntry(entry);
    }
    syncTrayAction();
  }
  return entry;
}

export function close(pluginId) { return removeEntry(text(pluginId)); }

export function closeAll() {
  for (const id of state.order.slice()) removeEntry(id);
  state.activeId = '';
  state.trayOpen = false;
  syncTrayAction();
  return true;
}

export function clearOnAuthChange() {
  closeAll();
  state.lastNonWorkbenchPath = '/plugins';
  return true;
}

export function openTray() {
  if (state.order.length === 0) return false;
  state.trayOpen = true;
  return true;
}
export function closeTray() { state.trayOpen = false; }
export function toggleTray() {
  if (state.trayOpen) { state.trayOpen = false; return false; }
  return openTray();
}

export function setLastNonWorkbenchPath(path) {
  const value = text(path);
  if (!value || value === '/workbench' || value.startsWith('/workbench/') || value.startsWith('/login')) return;
  state.lastNonWorkbenchPath = value;
}
export function getLastNonWorkbenchPath() { return state.lastNonWorkbenchPath || '/plugins'; }

export function resetWorkbenchTray() {
  if (trayActionCleanup) trayActionCleanup();
  for (const id of state.order.slice()) removeEntry(id);
  state.entries = {};
  state.order = [];
  state.activeId = '';
  state.trayOpen = false;
  state.lastNonWorkbenchPath = '/plugins';
  clock = 0;
  maxKeptAlive = DEFAULT_MAX_KEPT_ALIVE;
  notifier = () => {};
  trayActionOptions = { onOpen: null };
}

export const trayEntries = computed(() => state.order.map((id) => state.entries[id]).filter(Boolean));
export const minimizedEntries = computed(() => trayEntries.value.filter((entry) => entry.minimized));
export const minimizedCount = computed(() => minimizedEntries.value.length);
export const trayCount = computed(() => trayEntries.value.length);
export const activeEntry = computed(() => (state.activeId ? state.entries[state.activeId] || null : null));
export const trayOpen = computed({
  get: () => state.trayOpen,
  set: (value) => { state.trayOpen = Boolean(value); },
});

export function buildTrayActionDescriptor() {
  const count = minimizedCount.value;
  return {
    id: TRAY_ACTION_ID,
    label: '工作区托盘',
    ariaLabel: count > 0 ? `工作区托盘，${count} 个已最小化工作台` : '工作区托盘',
    icon: 'tray',
    variant: 'secondary',
    priority: 14,
    order: 30,
    visible: () => minimizedCount.value > 0,
    badgeCount: count,
    onClick: () => {
      if (typeof trayActionOptions.onOpen === 'function') trayActionOptions.onOpen();
      else openTray();
    },
  };
}

export function registerTrayFloatingAction(options = {}) {
  trayActionOptions = { onOpen: typeof options.onOpen === 'function' ? options.onOpen : trayActionOptions.onOpen };
  if (options.dockButton === false) {
    return () => {};
  }
  if (trayActionCleanup) { syncTrayAction(); return trayActionCleanup; }
  const token = ++trayActionToken;
  const unregister = registerFloatingAction(buildTrayActionDescriptor());
  const cleanup = () => {
    if (trayActionToken !== token) return;
    trayActionToken += 1;
    trayActionCleanup = null;
    try { unregister(); } catch { /* ignore */ }
    try { unregisterFloatingAction(TRAY_ACTION_ID); } catch { /* ignore */ }
  };
  trayActionCleanup = cleanup;
  syncTrayAction();
  return cleanup;
}

export function useWorkbenchTray() {
  return {
    state, trayEntries, minimizedEntries, minimizedCount, trayCount, activeEntry, trayOpen,
    openOrActivate, minimize, minimizeAll, restore, activateFromRoute, refresh, reloadPane, updateEntry,
    close, closeAll, clearOnAuthChange, openTray, closeTray, toggleTray,
    setLastNonWorkbenchPath, getLastNonWorkbenchPath, getEntry, hasEntry,
  };
}
