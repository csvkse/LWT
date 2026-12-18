// 工作台增强/色彩偏好远端持久化（后端 workspace_ui_pref 按插件维度存储）。
// 所有网络与本地存储访问统一走 api/client.js（FE-NO-FETCH / FE-STORAGE）。
import { API } from '../config.js';
import { http, readEnhancerPrefs, writeEnhancerPrefs } from '../api/client.js';

export const WORKBENCH_PENDING_SYNC_KEY = 'lwt_workbench_enhancer_sync_v1';

function readPendingMap() {
  const raw = readEnhancerPrefs(WORKBENCH_PENDING_SYNC_KEY);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return raw;
}

function writePendingMap(map) {
  writeEnhancerPrefs(WORKBENCH_PENDING_SYNC_KEY, map);
}

export function getPendingWorkbenchPatch(pluginId) {
  const key = String(pluginId || '');
  if (!key) return null;
  const patch = readPendingMap()[key];
  return patch && typeof patch === 'object' ? patch : null;
}

export function markPendingWorkbenchPatch(pluginId, patch) {
  const key = String(pluginId || '');
  if (!key) return;
  const map = readPendingMap();
  map[key] = patch && typeof patch === 'object' ? patch : {};
  writePendingMap(map);
}

export function clearPendingWorkbenchPatch(pluginId) {
  const key = String(pluginId || '');
  if (!key) return;
  const map = readPendingMap();
  if (!(key in map)) return;
  delete map[key];
  writePendingMap(map);
}

export async function fetchRemoteWorkbenchPatch(pluginId) {
  const key = String(pluginId || '');
  if (!key) return { ok: false, patch: null };
  try {
    const res = await http(API.plugins.workbenchPreference(key), { method: 'GET', suppressErrorToast: true, timeoutMs: 4000 });
    if (!res.ok || !res.data) return { ok: false, patch: null };
    const raw = res.data.configJson;
    if (!raw) return { ok: true, patch: null };
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return { ok: true, patch: parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null };
  } catch {
    return { ok: false, patch: null };
  }
}

export async function saveRemoteWorkbenchPatch(pluginId, patch) {
  const key = String(pluginId || '');
  if (!key) return false;
  try {
    const body = { configJson: JSON.stringify(patch && typeof patch === 'object' ? patch : {}) };
    const res = await http(API.plugins.workbenchPreference(key), { method: 'PUT', body, suppressErrorToast: true, timeoutMs: 4000 });
    return Boolean(res && res.ok);
  } catch {
    return false;
  }
}
