import { reactive } from 'vue';
import { http } from '../api/client.js';
import { API } from '../config.js';
import { auth } from './auth.js';

/**
 * 插件中心个性化偏好全局 Store（后端 SQLite 持久化，合规 FE-STORAGE 门禁）
 * - groups: 自定义分组列表
 * - prefsMap: pluginId -> { pluginId, groupId, isFavorite, pinToDock, colorToken, customIcon, alias, sortOrder, useCount, lastUsedAt }
 * - uiPrefs: { viewMode, sortMode, groupByCustom }
 */
export const pluginPrefsStore = reactive({
  loaded: false,
  loading: false,
  groups: [],
  prefsMap: {},
  uiPrefs: {
    viewMode: 'card',       // 'card' | 'compact' | 'list'
    sortMode: 'default',    // 'default' | 'frecency' | 'name' | 'state'
    groupByCustom: false,   // 是否按自定义分组折叠展示
    headerMode: 'compact',  // 'compact' | 'expanded'
  },
});

export function getPluginPref(pluginId) {
  if (!pluginId) return null;
  return pluginPrefsStore.prefsMap[pluginId] || null;
}

export async function loadPluginPreferences(force = false) {
  if (!auth.token) {
    return;
  }
  if (pluginPrefsStore.loading || (pluginPrefsStore.loaded && !force)) {
    return;
  }
  pluginPrefsStore.loading = true;
  try {
    const res = await http(API.plugins.preferences, { method: 'GET' });
    if (res.ok && res.data) {
      pluginPrefsStore.groups = Array.isArray(res.data.groups) ? res.data.groups : [];
      const map = {};
      for (const item of (res.data.pluginPrefs || [])) {
        if (item?.pluginId) {
          map[item.pluginId] = item;
        }
      }
      pluginPrefsStore.prefsMap = map;
      const ui = res.data.uiPrefs || {};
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
      pluginPrefsStore.loaded = true;
    }
  } catch {
    // 静默降级至默认内存态，不阻断主视图加载
  } finally {
    pluginPrefsStore.loading = false;
  }
}

export async function setUiPreference(shortKey, value) {
  pluginPrefsStore.uiPrefs[shortKey] = value;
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

export async function updatePluginPreference(pluginId, payload) {
  const res = await http(API.plugins.pluginPreference(pluginId), {
    method: 'PUT',
    body: payload,
  });
  if (res.ok && res.data) {
    pluginPrefsStore.prefsMap[pluginId] = res.data;
  }
  return res;
}

export async function togglePluginFavorite(pluginId) {
  const cur = getPluginPref(pluginId);
  const nextVal = !(cur?.isFavorite);
  // 乐观更新
  pluginPrefsStore.prefsMap[pluginId] = {
    ...(cur || { pluginId, useCount: 0 }),
    isFavorite: nextVal,
  };
  const res = await updatePluginPreference(pluginId, { isFavorite: nextVal });
  if (!res.ok && cur) {
    pluginPrefsStore.prefsMap[pluginId] = cur;
  }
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

export async function createPluginGroup(payload) {
  const res = await http(API.plugins.groups, { method: 'POST', body: payload });
  if (res.ok && res.data) {
    pluginPrefsStore.groups.push(res.data);
  }
  return res;
}

export async function updatePluginGroup(groupId, payload) {
  const res = await http(API.plugins.groupItem(groupId), { method: 'PUT', body: payload });
  if (res.ok && res.data) {
    const idx = pluginPrefsStore.groups.findIndex((g) => g.id === groupId);
    if (idx >= 0) {
      pluginPrefsStore.groups[idx] = res.data;
    }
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
