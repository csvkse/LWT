import { http, readUiStorage, writeUiStorage } from '../api/client.js';
import { API } from '../config.js';
import { normalizeSlashes } from '../utils/filePaths.js';

export const FILE_FAVORITES_STORAGE_KEY = 'lwt_file_favorites_v1';
export const FILE_FAVORITES_MIGRATED_KEY = 'lwt_file_favorites_migrated_v1';
export const MAX_FILE_FAVORITES = 50;
export const MAX_FAVORITE_GROUP_LENGTH = 40;

export function cleanFavoriteGroup(group) {
  if (typeof group !== 'string') return '';
  const collapsed = group.trim().replace(/\s+/g, ' ');
  return collapsed.length > MAX_FAVORITE_GROUP_LENGTH
    ? collapsed.slice(0, MAX_FAVORITE_GROUP_LENGTH).trim()
    : collapsed;
}

/**
 * 规范化收藏路径：统一斜杠、去除多余尾斜杠（保留根目录与盘符根）。
 * 复用 utils/filePaths.js 的 normalizeSlashes，确保与文件管理器导航路径一致。
 */
export function normalizeFavoritePath(path) {
  let value = normalizeSlashes(String(path ?? '').trim());
  if (!value) return '';
  if (value.length > 1) {
    const isDriveRoot = /^[a-zA-Z]:\/$/.test(value);
    if (!isDriveRoot) value = value.replace(/\/+$/, '');
  }
  return value;
}

export function defaultAliasForPath(path) {
  const normalized = normalizeFavoritePath(path);
  if (!normalized || normalized === '/') return '/';
  const driveRoot = normalized.match(/^[a-zA-Z]:\/$/);
  if (driveRoot) return driveRoot[0];
  const parts = normalized.split('/').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : normalized;
}

function cleanAlias(alias, path) {
  const text = typeof alias === 'string' ? alias.trim() : '';
  return text || defaultAliasForPath(path);
}

export function sanitizeFavorites(raw) {
  const list = [];
  const seen = new Set();
  const source = Array.isArray(raw) ? raw : [];
  for (const item of source) {
    const rawPath = typeof item === 'string' ? item : item?.path;
    const path = normalizeFavoritePath(rawPath);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    const group = typeof item === 'string' ? '' : cleanFavoriteGroup(item?.group);
    list.push({
      path,
      alias: cleanAlias(typeof item === 'string' ? '' : item?.alias, path),
      ...(group ? { group } : {}),
    });
    if (list.length >= MAX_FILE_FAVORITES) break;
  }
  return list;
}

export function findFavoriteIndex(list, path) {
  const normalized = normalizeFavoritePath(path);
  if (!normalized || !Array.isArray(list)) return -1;
  return list.findIndex((item) => item && item.path === normalized);
}

export function findFavorite(list, path) {
  const index = findFavoriteIndex(list, path);
  return index === -1 ? null : list[index];
}

export function isFavoritePath(list, path) {
  return findFavoriteIndex(list, path) !== -1;
}

export function addFavorite(list, path, alias = '', group = '') {
  const base = sanitizeFavorites(list);
  const normalized = normalizeFavoritePath(path);
  if (!normalized) return base;
  const cleanedGroup = cleanFavoriteGroup(group);
  const index = base.findIndex((item) => item.path === normalized);
  if (index !== -1) {
    const nextAlias = typeof alias === 'string' && alias.trim() ? alias.trim() : base[index].alias;
    const nextGroup = cleanedGroup || base[index].group || '';
    if (nextAlias === base[index].alias && nextGroup === (base[index].group || '')) return base;
    const next = base.slice();
    next[index] = { path: normalized, alias: nextAlias, ...(nextGroup ? { group: nextGroup } : {}) };
    return next;
  }
  if (base.length >= MAX_FILE_FAVORITES) return base;
  return [...base, { path: normalized, alias: cleanAlias(alias, normalized), ...(cleanedGroup ? { group: cleanedGroup } : {}) }];
}

export function removeFavorite(list, path) {
  const normalized = normalizeFavoritePath(path);
  const base = sanitizeFavorites(list);
  if (!normalized) return base;
  return base.filter((item) => item.path !== normalized);
}

export function toggleFavorite(list, path, alias = '', group = '') {
  const base = sanitizeFavorites(list);
  if (isFavoritePath(base, path)) return removeFavorite(base, path);
  return addFavorite(base, path, alias, group);
}

export function renameFavorite(list, path, alias) {
  const base = sanitizeFavorites(list);
  const normalized = normalizeFavoritePath(path);
  const index = base.findIndex((item) => item.path === normalized);
  if (index === -1) return base;
  const next = base.slice();
  next[index] = { ...next[index], alias: cleanAlias(alias, normalized) };
  return next;
}

/** 按偏移量调整顺序（offset = -1 上移 / +1 下移），越界时保持原顺序。 */
export function moveFavorite(list, path, offset) {
  const base = sanitizeFavorites(list);
  const index = findFavoriteIndex(base, path);
  if (index === -1) return base;
  const target = index + offset;
  if (target < 0 || target >= base.length || target === index) return base;
  const next = base.slice();
  const [item] = next.splice(index, 1);
  next.splice(target, 0, item);
  return next;
}

/** 将收藏项置顶（移动到列表首位）。 */
export function pinFavorite(list, path) {
  const base = sanitizeFavorites(list);
  const index = findFavoriteIndex(base, path);
  if (index <= 0) return base;
  return reorderFavorite(base, index, 0);
}

export function reorderFavorite(list, fromIndex, toIndex) {
  const base = sanitizeFavorites(list);
  if (!Number.isInteger(fromIndex) || !Number.isInteger(toIndex)) return base;
  if (fromIndex < 0 || fromIndex >= base.length) return base;
  const clamped = Math.max(0, Math.min(base.length - 1, toIndex));
  if (clamped === fromIndex) return base;
  const next = base.slice();
  const [item] = next.splice(fromIndex, 1);
  next.splice(clamped, 0, item);
  return next;
}

/** 按首次出现顺序返回所有非空分组名。 */
export function listFavoriteGroups(list) {
  const groups = [];
  const seen = new Set();
  for (const item of sanitizeFavorites(list)) {
    const g = item.group || '';
    if (g && !seen.has(g)) { seen.add(g); groups.push(g); }
  }
  return groups;
}

/** 设置或清除单个收藏项的所属分组。 */
export function setFavoriteGroup(list, path, group) {
  const base = sanitizeFavorites(list);
  const normalized = normalizeFavoritePath(path);
  const index = base.findIndex((item) => item.path === normalized);
  if (index === -1) return base;
  const cleaned = cleanFavoriteGroup(group);
  if ((base[index].group || '') === cleaned) return base;
  const next = base.slice();
  const updated = { path: base[index].path, alias: base[index].alias };
  if (cleaned) updated.group = cleaned;
  next[index] = updated;
  return next;
}

/** 重命名分组（目标名已存在时自动合并）。 */
export function renameFavoriteGroup(list, oldName, newName) {
  const from = cleanFavoriteGroup(oldName);
  const to = cleanFavoriteGroup(newName);
  if (!from || !to || from === to) return sanitizeFavorites(list);
  return sanitizeFavorites(list).map((item) =>
    item.group === from ? { path: item.path, alias: item.alias, group: to } : item,
  );
}

/** 解散分组：仅清空成员的 group 属性，绝不删除收藏项。 */
export function dissolveFavoriteGroup(list, groupName) {
  const target = cleanFavoriteGroup(groupName);
  if (!target) return sanitizeFavorites(list);
  return sanitizeFavorites(list).map((item) =>
    item.group === target ? { path: item.path, alias: item.alias } : item,
  );
}

/** 将收藏列表聚合成栏位条目：未分组项保持为独立胶囊，分组按首次出现顺序折叠为组胶囊。 */
export function partitionFavoritesForBar(list) {
  const base = sanitizeFavorites(list);
  const entries = [];
  const groupMap = new Map();
  for (const fav of base) {
    if (!fav.group) {
      entries.push({ kind: 'item', key: `item:${fav.path}`, fav });
      continue;
    }
    if (!groupMap.has(fav.group)) {
      const entry = { kind: 'group', key: `group:${fav.group}`, name: fav.group, items: [] };
      groupMap.set(fav.group, entry);
      entries.push(entry);
    }
    groupMap.get(fav.group).items.push(fav);
  }
  return { entries, groups: Array.from(groupMap.keys()) };
}

export function loadFavorites() {
  return sanitizeFavorites(readUiStorage(FILE_FAVORITES_STORAGE_KEY, []));
}

export function saveFavorites(list) {
  const sanitized = sanitizeFavorites(list);
  writeUiStorage(FILE_FAVORITES_STORAGE_KEY, sanitized);
  return sanitized;
}

function isFavoritesMigrated() {
  return readUiStorage(FILE_FAVORITES_MIGRATED_KEY, false) === true;
}

function markFavoritesMigrated() {
  writeUiStorage(FILE_FAVORITES_MIGRATED_KEY, true);
}

/** 从后端拉取收藏列表（失败时返回 ok=false，由调用方回退本地缓存）。 */
export async function fetchFavoritesRemote() {
  const result = await http(API.files.favorites, { method: 'GET', suppressErrorToast: true, timeoutMs: 10000 });
  if (!result?.ok) {
    return { ok: false, favorites: [], message: result?.message || '收藏夹加载失败' };
  }
  const raw = Array.isArray(result.data) ? result.data : result.data?.favorites;
  return { ok: true, favorites: sanitizeFavorites(raw), message: '' };
}

/** 整体保存收藏列表到后端（返回服务端规范化后的列表）。 */
export async function saveFavoritesRemote(list) {
  const payload = sanitizeFavorites(list);
  const result = await http(API.files.favorites, {
    method: 'PUT',
    body: { favorites: payload },
    suppressErrorToast: true,
    timeoutMs: 10000,
  });
  if (!result?.ok) {
    return { ok: false, favorites: payload, message: result?.message || '收藏夹保存失败' };
  }
  const raw = Array.isArray(result.data) ? result.data : result.data?.favorites;
  return { ok: true, favorites: Array.isArray(raw) ? sanitizeFavorites(raw) : payload, message: '' };
}

/**
 * 进入文件页时的收藏同步：
 * - 后端失败：回退本地缓存（error 提供提示文案）；
 * - 后端为空且本地有历史收藏且未迁移：一次性整体迁移到后端；
 * - 其他情况：以服务端为准并刷新本地缓存。
 */
export async function syncFavoritesFromServer({
  fetchRemote = fetchFavoritesRemote,
  saveRemote = saveFavoritesRemote,
  loadLocal = loadFavorites,
  saveLocal = saveFavorites,
  migrated = isFavoritesMigrated,
  markMigrated = markFavoritesMigrated,
} = {}) {
  const local = loadLocal();
  const remote = await fetchRemote();
  if (!remote.ok) {
    return { favorites: local, source: 'local', error: remote.message || '收藏夹同步失败' };
  }

  if (remote.favorites.length === 0 && local.length > 0 && !migrated()) {
    const migratedResult = await saveRemote(local);
    if (!migratedResult.ok) {
      return { favorites: local, source: 'local', error: migratedResult.message || '收藏夹迁移失败' };
    }
    markMigrated();
    return { favorites: saveLocal(migratedResult.favorites), source: 'migrated', error: '' };
  }

  markMigrated();
  return { favorites: saveLocal(remote.favorites), source: 'remote', error: '' };
}

/** 串行化收藏持久化请求，保证快速连续操作按顺序到达后端且不丢失最后一次修改。 */
export function createFavoritesPersister({
  saveRemote = saveFavoritesRemote,
  saveLocal = saveFavorites,
} = {}) {
  let tail = Promise.resolve();
  return {
    persist(list, onError) {
      const local = saveLocal(list);
      tail = tail.then(async () => {
        try {
          const result = await saveRemote(local);
          if (!result.ok && typeof onError === 'function') {
            onError(result.message || '收藏夹保存失败');
          }
          return result;
        } catch (error) {
          const result = { ok: false, favorites: local, message: error?.message || '收藏夹保存失败' };
          if (typeof onError === 'function') onError(result.message);
          return result;
        }
      });
      return tail;
    },
    get pending() {
      return tail;
    },
  };
}
