import { reactive } from 'vue';
import { http, readUiStorage, writeUiStorage, removeUiStorage } from '../api/client.js';
import { API } from '../config.js';
import { auth } from './auth.js';
import { publishSyncEvent, subscribeSyncEvent } from '../utils/syncBridge.js';
import { applyShortcutsFromUiPrefs } from './shortcuts.js';

export const PLUGIN_ARCHIVED_STORAGE_KEY = 'lwt_plugin_archive_ids';
export const PLUGIN_PREFS_CACHE_KEY = 'lwt_plugin_prefs_cache_v2';
const ARCHIVE_MIGRATED_UI_KEY = 'plugins.archive.migrated';
const SYNC_REFRESH_THROTTLE_MS = 1000;
const MAX_CONCURRENCY = 6;

function normalizeArchivedIds(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const id of value) {
    if (typeof id === 'string' && id.trim() && !out.includes(id)) out.push(id);
  }
  return out;
}

export const pluginPrefsStore = reactive({
  loaded: false,
  loading: false,
  groups: [],
  prefsMap: {},
  archivedIds: [],
  uiPrefs: {
    viewMode: 'card',       // 'card' | 'compact' | 'list'
    sortMode: 'default',    // 'default' | 'frecency' | 'name' | 'state'
    groupByCustom: false,   // 是否按自定义分组折叠展示
    headerMode: 'compact',  // 'compact' | 'expanded'
  },
});

let archiveMigrationMarked = false;
let pendingForce = false;
let syncReloadTimer = null;
let lastSyncReloadAt = 0;

function applyUiPreferences(ui) {
  if (!ui || typeof ui !== 'object') return;
  if (ui['plugins.viewMode'] && ['card', 'compact', 'list'].includes(ui['plugins.viewMode'])) {
    pluginPrefsStore.uiPrefs.viewMode = ui['plugins.viewMode'];
  }
  if (ui['plugins.sortMode'] && ['default', 'frecency', 'name', 'state'].includes(ui['plugins.sortMode'])) {
    pluginPrefsStore.uiPrefs.sortMode = ui['plugins.sortMode'];
  }
  if (ui['plugins.groupByCustom'] !== undefined) {
    pluginPrefsStore.uiPrefs.groupByCustom = ui['plugins.groupByCustom'] === 'true';
  }
  if (ui['plugins.headerMode'] && ['compact', 'expanded'].includes(ui['plugins.headerMode'])) {
    pluginPrefsStore.uiPrefs.headerMode = ui['plugins.headerMode'];
  }
}

function persistPrefsCache() {
  writeUiStorage(PLUGIN_PREFS_CACHE_KEY, { archivedIds: [...pluginPrefsStore.archivedIds], uiPrefs: { ...pluginPrefsStore.uiPrefs } });
}

export function loadArchivedPlugins() {
  const cache = readUiStorage(PLUGIN_PREFS_CACHE_KEY, null);
  const cachedIds = cache && Array.isArray(cache.archivedIds) ? cache.archivedIds : null;
  const source = cachedIds || readUiStorage(PLUGIN_ARCHIVED_STORAGE_KEY, []);
  pluginPrefsStore.archivedIds = normalizeArchivedIds(source);
  if (cache?.uiPrefs) applyUiPreferences(cache.uiPrefs);
  return pluginPrefsStore.archivedIds;
}

export function isPluginArchived(pluginId) {
  if (!pluginId) return false;
  return pluginPrefsStore.archivedIds.includes(pluginId);
}

async function runWithConcurrency(items, limit, worker) {
  let cursor = 0;
  async function next() {
    while (cursor < items.length) await worker(items[cursor++]);
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => next()));
}

async function putUiPrefRaw(key, value) {
  try {
    return await http(API.plugins.uiPreference, { method: 'PUT', body: { key, value: String(value) }, suppressErrorToast: true });
  } catch (error) {
    return { ok: false, message: error?.message || '保存失败' };
  }
}

async function putArchiveState(pluginId, isArchived) {
  try {
    const res = await updatePluginPreference(pluginId, { isArchived }, { suppressErrorToast: true });
    return res && typeof res.ok === 'boolean' ? res : { ok: false, message: '请求失败' };
  } catch (error) {
    return { ok: false, message: error?.message || '网络请求失败' };
  }
}

async function ensureArchiveMigrationMarked() {
  if (archiveMigrationMarked) return;
  const res = await putUiPrefRaw(ARCHIVE_MIGRATED_UI_KEY, 'true');
  if (res?.ok) archiveMigrationMarked = true;
}

function notifyPreferencesChanged(action, entityId) {
  publishSyncEvent('plugin.preferences', { action, entityId: entityId || null });
}

function emptyResult(extra = {}) {
  return { ok: true, changed: 0, failed: 0, failedIds: [], error: '', ...extra };
}

export async function archivePlugins(pluginIds) {
  const incoming = normalizeArchivedIds(Array.isArray(pluginIds) ? pluginIds : []);
  const targets = incoming.filter((id) => !pluginPrefsStore.archivedIds.includes(id));
  if (targets.length === 0) return emptyResult();
  pluginPrefsStore.archivedIds = [...pluginPrefsStore.archivedIds, ...targets];
  persistPrefsCache();
  const failedIds = [];
  let error = '';
  let succeeded = 0;
  await runWithConcurrency(targets, MAX_CONCURRENCY, async (id) => {
    const res = await putArchiveState(id, true);
    if (res.ok) {
      succeeded++;
    } else {
      failedIds.push(id);
      if (!error) error = res.message || '归档写入失败';
    }
  });
  if (failedIds.length > 0) {
    const failedSet = new Set(failedIds);
    pluginPrefsStore.archivedIds = pluginPrefsStore.archivedIds.filter((id) => !failedSet.has(id));
  }
  if (succeeded > 0) {
    await ensureArchiveMigrationMarked();
    notifyPreferencesChanged('archive', targets[0]);
  }
  persistPrefsCache();
  return { ok: failedIds.length === 0, changed: succeeded, failed: failedIds.length, failedIds, error };
}

export async function archivePlugin(pluginId) {
  if (!pluginId) return emptyResult();
  return archivePlugins([pluginId]);
}

export async function batchUnarchivePlugins(pluginIds) {
  if (!Array.isArray(pluginIds) || pluginIds.length === 0) return emptyResult();
  const removeSet = new Set(pluginIds.filter((id) => typeof id === 'string' && id));
  const targets = pluginPrefsStore.archivedIds.filter((id) => removeSet.has(id));
  if (targets.length === 0) return emptyResult();
  pluginPrefsStore.archivedIds = pluginPrefsStore.archivedIds.filter((id) => !removeSet.has(id));
  persistPrefsCache();
  const failedIds = [];
  let error = '';
  let succeeded = 0;
  await runWithConcurrency(targets, MAX_CONCURRENCY, async (id) => {
    const res = await putArchiveState(id, false);
    if (res.ok) {
      succeeded++;
    } else {
      failedIds.push(id);
      if (!error) error = res.message || '恢复写入失败';
    }
  });
  if (failedIds.length > 0) {
    const current = pluginPrefsStore.archivedIds;
    const restore = targets.filter((id) => failedIds.includes(id) && !current.includes(id));
    pluginPrefsStore.archivedIds = [...current, ...restore];
  }
  if (succeeded > 0) {
    await ensureArchiveMigrationMarked();
    notifyPreferencesChanged('unarchive', targets[0]);
  }
  persistPrefsCache();
  return { ok: failedIds.length === 0, changed: succeeded, failed: failedIds.length, failedIds, error };
}

export async function unarchivePlugin(pluginId) {
  if (!pluginId) return emptyResult();
  return batchUnarchivePlugins([pluginId]);
}

export async function unarchiveAllPlugins() {
  const ids = [...pluginPrefsStore.archivedIds];
  if (ids.length === 0) return emptyResult();
  return batchUnarchivePlugins(ids);
}

async function migrateLegacyArchive(ui) {
  const migrated = ui?.[ARCHIVE_MIGRATED_UI_KEY] === 'true';
  archiveMigrationMarked = migrated;
  if (migrated || pluginPrefsStore.archivedIds.length > 0) {
    removeUiStorage(PLUGIN_ARCHIVED_STORAGE_KEY);
    return;
  }
  const legacy = normalizeArchivedIds(readUiStorage(PLUGIN_ARCHIVED_STORAGE_KEY, []));
  if (legacy.length === 0) return;
  pluginPrefsStore.archivedIds = [...legacy];
  persistPrefsCache();
  const succeeded = [];
  const failed = [];
  await runWithConcurrency(legacy, MAX_CONCURRENCY, async (id) => {
    const res = await putArchiveState(id, true);
    if (res.ok) succeeded.push(id);
    else failed.push(id);
  });
  const succeededSet = new Set(succeeded);
  pluginPrefsStore.archivedIds = legacy.filter((id) => succeededSet.has(id));
  if (failed.length > 0) {
    writeUiStorage(PLUGIN_ARCHIVED_STORAGE_KEY, failed);
    persistPrefsCache();
    return;
  }
  const markerRes = await putUiPrefRaw(ARCHIVE_MIGRATED_UI_KEY, 'true');
  if (markerRes?.ok) {
    archiveMigrationMarked = true;
    removeUiStorage(PLUGIN_ARCHIVED_STORAGE_KEY);
  }
  persistPrefsCache();
}

loadArchivedPlugins();

export function getPluginPref(pluginId) {
  if (!pluginId) return null;
  return pluginPrefsStore.prefsMap[pluginId] || null;
}

export async function loadPluginPreferences(force = false) {
  if (!auth.authenticated) return;
  if (pluginPrefsStore.loading) {
    if (force) pendingForce = true;
    return;
  }
  if (pluginPrefsStore.loaded && !force) return;
  pluginPrefsStore.loading = true;
  try {
    const res = await http(API.plugins.preferences, { method: 'GET' });
    if (res.ok && res.data) {
      pluginPrefsStore.groups = Array.isArray(res.data.groups) ? res.data.groups : [];
      const map = {};
      const archived = [];
      for (const item of (res.data.pluginPrefs || [])) {
        if (!item?.pluginId) continue;
        map[item.pluginId] = item;
        if (item.isArchived && !archived.includes(item.pluginId)) archived.push(item.pluginId);
      }
      pluginPrefsStore.prefsMap = map;
      pluginPrefsStore.archivedIds = normalizeArchivedIds(archived);
      const ui = res.data.uiPrefs || {};
      applyUiPreferences(ui);
      applyShortcutsFromUiPrefs(ui);
      await migrateLegacyArchive(ui);
      persistPrefsCache();
      pluginPrefsStore.loaded = true;
    }
  } catch {
    // 静默降级至默认内存态，不阻断主视图加载
  } finally {
    pluginPrefsStore.loading = false;
    if (pendingForce) {
      pendingForce = false;
      await loadPluginPreferences(true);
    }
  }
}

export async function setUiPreference(shortKey, value) {
  pluginPrefsStore.uiPrefs[shortKey] = value;
  persistPrefsCache();
  const fullKey = `plugins.${shortKey}`;
  try {
    await http(API.plugins.uiPreference, {
      method: 'PUT',
      body: { key: fullKey, value: String(value) },
    });
  } catch {
    // 忽略瞬时网络错误
  }
}

export async function updatePluginPreference(pluginId, payload, options = {}) {
  const res = await http(API.plugins.pluginPreference(pluginId), { method: 'PUT', body: payload, ...options });
  if (res.ok && res.data) pluginPrefsStore.prefsMap[pluginId] = res.data;
  return res;
}

export async function togglePluginFavorite(pluginId) {
  const cur = getPluginPref(pluginId);
  const nextVal = !(cur?.isFavorite);
  pluginPrefsStore.prefsMap[pluginId] = {
    ...(cur || { pluginId, useCount: 0 }),
    isFavorite: nextVal,
  };
  const res = await updatePluginPreference(pluginId, { isFavorite: nextVal });
  if (!res.ok && cur) pluginPrefsStore.prefsMap[pluginId] = cur;
  return res;
}

export async function trackPluginUsage(pluginId) {
  if (!pluginId) return;
  const cur = getPluginPref(pluginId) || { pluginId, useCount: 0 };
  pluginPrefsStore.prefsMap[pluginId] = {
    ...cur,
    useCount: (cur.useCount || 0) + 1,
    lastUsedAt: new Date().toISOString(),
  };
  try {
    await http(API.plugins.trackUsage(pluginId), { method: 'POST' });
  } catch {
    // 埋点不阻断交互
  }
}

export async function batchAssignPluginGroup(pluginIds, groupId) {
  const targetGroupId = groupId || null;
  const uniqueIds = Array.from(new Set((Array.isArray(pluginIds) ? pluginIds : []).filter((id) => typeof id === 'string' && id.trim())));
  const queue = [];
  let skipped = 0;
  for (const pid of uniqueIds) {
    const current = pluginPrefsStore.prefsMap[pid]?.groupId || null;
    if (current === targetGroupId) {
      skipped++;
      continue;
    }
    queue.push(pid);
  }
  const total = queue.length;
  let updated = 0;
  let failed = 0;
  let cursor = 0;
  async function worker() {
    while (cursor < queue.length) {
      const pid = queue[cursor++];
      try {
        const res = await updatePluginPreference(pid, { groupId: targetGroupId, clearGroup: !targetGroupId });
        if (res?.ok) updated++;
        else failed++;
      } catch {
        failed++;
      }
    }
  }
  const workers = Array.from({ length: Math.min(MAX_CONCURRENCY, queue.length) }, () => worker());
  await Promise.all(workers);
  return { ok: failed === 0, total, updated, skipped, failed };
}

export async function createPluginGroup(payload) {
  const res = await http(API.plugins.groups, { method: 'POST', body: payload });
  if (res.ok && res.data) pluginPrefsStore.groups.push(res.data);
  return res;
}

export async function updatePluginGroup(groupId, payload) {
  const res = await http(API.plugins.groupItem(groupId), { method: 'PUT', body: payload });
  if (res.ok && res.data) {
    const idx = pluginPrefsStore.groups.findIndex((g) => g.id === groupId);
    if (idx >= 0) pluginPrefsStore.groups[idx] = res.data;
  }
  return res;
}

export async function deletePluginGroup(groupId) {
  const res = await http(API.plugins.groupItem(groupId), { method: 'DELETE' });
  if (res.ok) {
    pluginPrefsStore.groups = pluginPrefsStore.groups.filter((g) => g.id !== groupId);
    for (const pid of Object.keys(pluginPrefsStore.prefsMap)) {
      if (pluginPrefsStore.prefsMap[pid]?.groupId === groupId) {
        pluginPrefsStore.prefsMap[pid] = { ...pluginPrefsStore.prefsMap[pid], groupId: null };
      }
    }
  }
  return res;
}

subscribeSyncEvent('plugin.preferences', () => {
  const now = Date.now();
  const delay = Math.max(0, SYNC_REFRESH_THROTTLE_MS - (now - lastSyncReloadAt));
  if (delay === 0) {
    lastSyncReloadAt = now;
    loadPluginPreferences(true);
    return;
  }
  if (syncReloadTimer) return;
  syncReloadTimer = setTimeout(() => {
    syncReloadTimer = null;
    lastSyncReloadAt = Date.now();
    loadPluginPreferences(true);
  }, delay);
});
