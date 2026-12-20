/**
 * 全站统一快捷键注册表与 SQLite 偏好同步（零构建 Vanilla ESM + Vue 响应式）。
 *
 * - 纯按键匹配/格式化/录制工具位于 utils/shortcutKeys.js；
 * - 通过现有 GET /api/Plugins/Preferences 与 PUT /api/Plugins/Preferences/Ui（键 ui.shortcuts）跨设备同步；
 * - 本地快速缓存复用 api/client.js 的 readUiStorage / writeUiStorage，严格遵守 FE-STORAGE。
 */
import { reactive } from 'vue';
import { http, readUiStorage, writeUiStorage } from '../api/client.js';
import { API } from '../config.js';
import { auth } from './auth.js';
import { publishSyncEvent, subscribeSyncEvent } from '../utils/syncBridge.js';
import {
  formatShortcut,
  isBrowserReservedShortcut,
  isEditableTarget,
  isTerminalTarget,
  matchesShortcutEvent,
  normalizeShortcutBinding,
  recordShortcutFromEvent,
} from '../utils/shortcutKeys.js';

export {
  formatShortcut,
  isBrowserReservedShortcut,
  isEditableTarget,
  isTerminalTarget,
  matchesShortcutEvent,
  normalizeShortcutBinding,
  recordShortcutFromEvent,
};

export const SHORTCUTS_UI_PREF_KEY = 'ui.shortcuts';
export const SHORTCUTS_CACHE_KEY = 'lwt_shortcuts_cache_v1';

export const SHORTCUT_DEFAULTS = Object.freeze([
  Object.freeze({ id: 'files', label: '文件管理', description: '快速打开文件管理并联动当前目录', defaultKey: 'Alt+KeyF', supportsMode: true, defaultMode: 'page' }),
  Object.freeze({ id: 'terminal', label: 'Web 终端', description: '快速打开交互式终端并联动当前目录', defaultKey: 'Alt+KeyT', supportsMode: true, defaultMode: 'page' }),
  Object.freeze({ id: 'assistant', label: 'AI 助手', description: '原地开启或收起页面智能助手', defaultKey: 'Alt+KeyA', supportsMode: false, defaultMode: 'page' }),
  Object.freeze({ id: 'tray', label: '全局快捷托盘', description: '打开或收起右下角快捷托盘', defaultKey: 'Alt+KeyG', supportsMode: false, defaultMode: 'page' }),
  Object.freeze({ id: 'palette', label: '全局快搜', description: '唤起命令面板搜索插件、页面与节点', defaultKey: 'Mod+KeyK', supportsMode: false, defaultMode: 'page' }),
]);

const VALID_IDS = new Set(SHORTCUT_DEFAULTS.map((item) => item.id));
const VALID_MODES = new Set(['page', 'overlay']);

function buildDefaultBindings() {
  const bindings = {};
  const modes = {};
  for (const item of SHORTCUT_DEFAULTS) {
    bindings[item.id] = item.defaultKey;
    if (item.supportsMode) modes[item.id] = item.defaultMode;
  }
  return { bindings, modes };
}

const initial = buildDefaultBindings();
export const shortcutsState = reactive({
  loaded: false,
  saving: false,
  paused: false,
  error: '',
  ignoreAltInTerminal: false,
  bindings: initial.bindings,
  modes: initial.modes,
});

export function findShortcutConflict(binding, excludeId = '') {
  const normalized = normalizeShortcutBinding(binding);
  if (!normalized) return null;
  for (const item of SHORTCUT_DEFAULTS) {
    if (item.id === excludeId) continue;
    if (normalizeShortcutBinding(shortcutsState.bindings[item.id]) === normalized) return item;
  }
  return null;
}

function serializePayload() {
  return {
    version: 1,
    ignoreAltInTerminal: Boolean(shortcutsState.ignoreAltInTerminal),
    bindings: { ...shortcutsState.bindings },
    modes: { ...shortcutsState.modes },
  };
}

function applyPayload(payload) {
  if (!payload || typeof payload !== 'object') return;
  if (payload.ignoreAltInTerminal !== undefined) shortcutsState.ignoreAltInTerminal = Boolean(payload.ignoreAltInTerminal);
  if (payload.bindings && typeof payload.bindings === 'object') {
    for (const item of SHORTCUT_DEFAULTS) {
      if (!Object.prototype.hasOwnProperty.call(payload.bindings, item.id)) continue;
      const raw = payload.bindings[item.id];
      shortcutsState.bindings[item.id] = raw === '' ? '' : normalizeShortcutBinding(raw);
    }
  }
  if (payload.modes && typeof payload.modes === 'object') {
    for (const item of SHORTCUT_DEFAULTS) {
      if (item.supportsMode && VALID_MODES.has(payload.modes[item.id])) shortcutsState.modes[item.id] = payload.modes[item.id];
    }
  }
}

export function applyShortcutsFromUiPrefs(ui) {
  const raw = ui && typeof ui === 'object' ? ui[SHORTCUTS_UI_PREF_KEY] : '';
  if (!raw || typeof raw !== 'string') return false;
  try {
    applyPayload(JSON.parse(raw));
    writeUiStorage(SHORTCUTS_CACHE_KEY, serializePayload());
    shortcutsState.loaded = true;
    return true;
  } catch {
    return false;
  }
}

export async function saveShortcuts() {
  const payload = serializePayload();
  writeUiStorage(SHORTCUTS_CACHE_KEY, payload);
  shortcutsState.error = '';
  if (!auth.authenticated) return { ok: true, localOnly: true };
  shortcutsState.saving = true;
  try {
    const res = await http(API.plugins.uiPreference, {
      method: 'PUT',
      body: { key: SHORTCUTS_UI_PREF_KEY, value: JSON.stringify(payload) },
      suppressErrorToast: true,
    });
    if (!res.ok) {
      shortcutsState.error = res.message || '保存快捷键到服务端失败';
      return { ok: false, message: shortcutsState.error };
    }
    publishSyncEvent('ui.shortcuts', { at: Date.now() });
    return { ok: true };
  } catch (err) {
    shortcutsState.error = err?.message || '保存快捷键失败';
    return { ok: false, message: shortcutsState.error };
  } finally {
    shortcutsState.saving = false;
  }
}

let inFlightLoad = null;
export async function loadShortcuts({ force = false } = {}) {
  const cached = readUiStorage(SHORTCUTS_CACHE_KEY, null);
  if (cached && !shortcutsState.loaded) applyPayload(cached);
  if (!auth.authenticated || (shortcutsState.loaded && !force)) return shortcutsState;
  if (inFlightLoad && !force) return inFlightLoad;
  inFlightLoad = (async () => {
    try {
      const res = await http(API.plugins.preferences, { method: 'GET', suppressErrorToast: true });
      if (res.ok && res.data?.uiPrefs) applyShortcutsFromUiPrefs(res.data.uiPrefs);
      shortcutsState.loaded = true;
    } catch {
      // 保留本地缓存或默认快捷键，不阻塞页面
    } finally {
      inFlightLoad = null;
    }
    return shortcutsState;
  })();
  return inFlightLoad;
}

export const getShortcut = (id) => (VALID_IDS.has(id) ? (shortcutsState.bindings[id] || '') : '');
export const getShortcutHint = (id, opts) => formatShortcut(getShortcut(id), opts);
export const getShortcutMode = (id) => (VALID_MODES.has(shortcutsState.modes[id]) ? shortcutsState.modes[id] : 'page');
export const setShortcutsPaused = (paused) => { shortcutsState.paused = Boolean(paused); };
export const isShortcutsPaused = () => Boolean(shortcutsState.paused);

export async function updateShortcut(id, binding) {
  if (!VALID_IDS.has(id)) return { ok: false, message: '未知快捷键项' };
  const normalized = binding === '' ? '' : normalizeShortcutBinding(binding);
  if (binding !== '' && !normalized) return { ok: false, message: '按键组合无效' };
  const conflict = normalized ? findShortcutConflict(normalized, id) : null;
  if (conflict) return { ok: false, message: `与「${conflict.label}」冲突`, conflict };
  shortcutsState.bindings[id] = normalized;
  return saveShortcuts();
}

export async function setShortcutMode(id, mode) {
  const meta = SHORTCUT_DEFAULTS.find((item) => item.id === id);
  if (!meta?.supportsMode || !VALID_MODES.has(mode)) return { ok: false, message: '无效触发模式' };
  shortcutsState.modes[id] = mode;
  return saveShortcuts();
}

export async function setIgnoreAltInTerminal(enabled) {
  shortcutsState.ignoreAltInTerminal = Boolean(enabled);
  return saveShortcuts();
}

export async function resetShortcut(id) {
  const meta = SHORTCUT_DEFAULTS.find((item) => item.id === id);
  if (!meta) return { ok: false, message: '未知快捷键项' };
  const conflict = meta.defaultKey ? findShortcutConflict(meta.defaultKey, id) : null;
  if (conflict) return { ok: false, message: `默认键与「${conflict.label}」冲突`, conflict };
  shortcutsState.bindings[id] = meta.defaultKey;
  if (meta.supportsMode) shortcutsState.modes[id] = meta.defaultMode;
  return saveShortcuts();
}

export async function resetAllShortcuts() {
  const defaults = buildDefaultBindings();
  Object.assign(shortcutsState.bindings, defaults.bindings);
  Object.assign(shortcutsState.modes, defaults.modes);
  shortcutsState.ignoreAltInTerminal = false;
  return saveShortcuts();
}

export function shouldTriggerShortcut(event, id) {
  if (shortcutsState.paused || !event) return false;
  const binding = getShortcut(id);
  if (!binding || !matchesShortcutEvent(event, binding)) return false;
  if (isEditableTarget(event.target)) return false;
  if (shortcutsState.ignoreAltInTerminal && binding.includes('Alt+') && isTerminalTarget(event.target)) return false;
  return true;
}

if (typeof window !== 'undefined') {
  const cached = readUiStorage(SHORTCUTS_CACHE_KEY, null);
  if (cached) applyPayload(cached);
  subscribeSyncEvent('ui.shortcuts', () => {
    const next = readUiStorage(SHORTCUTS_CACHE_KEY, null);
    if (next) applyPayload(next);
  });
}
