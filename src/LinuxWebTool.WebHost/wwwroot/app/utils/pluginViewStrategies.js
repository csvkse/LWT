/**
 * 插件中心视图模式策略与排序/分组适配器（Strategy & Adapter Pattern）
 */
import { getPluginStateWeight } from './pluginFilterStrategies.js';

export const VIEW_MODE_OPTIONS = [
  { key: 'card', label: '卡片', icon: '▦', desc: '完整信息与多动作标准视图' },
  { key: 'compact', label: '瓷砖', icon: '⊞', desc: '高密度紧凑瓷砖（单屏查看更多）' },
  { key: 'list', label: '列表', icon: '☰', desc: '单行高密度运维巡检表格' },
];

export const SORT_MODE_OPTIONS = [
  { key: 'default', label: '默认（收藏+运行优先）' },
  { key: 'frecency', label: '高频常用（Frecency）' },
  { key: 'name', label: '名称排序（A-Z）' },
  { key: 'state', label: '仅按运行状态' },
];

export function computeFrecencyScore(pref) {
  if (!pref) return 0;
  const favBonus = pref.isFavorite ? 1000 : 0;
  const count = Number(pref.useCount || 0);
  if (count <= 0 && !pref.lastUsedAt) return favBonus;
  let hoursAgo = 24;
  if (pref.lastUsedAt) {
    const ms = Date.now() - Date.parse(pref.lastUsedAt);
    if (!Number.isNaN(ms) && ms >= 0) {
      hoursAgo = ms / 3600000;
    }
  }
  return favBonus + (count * 10) / (1 + hoursAgo * 0.1);
}

export function sortPluginsWithPrefs(plugins, sortMode = 'default', prefsMap = {}) {
  if (!Array.isArray(plugins)) return [];
  return [...plugins].sort((a, b) => {
    const pa = prefsMap[a.id];
    const pb = prefsMap[b.id];

    if (sortMode === 'frecency') {
      const sa = computeFrecencyScore(pa);
      const sb = computeFrecencyScore(pb);
      if (sa !== sb) return sb - sa;
    } else if (sortMode === 'name') {
      const na = String(pa?.alias || a.name || a.id || '');
      const nb = String(pb?.alias || b.name || b.id || '');
      const cmp = na.localeCompare(nb, 'zh-CN');
      if (cmp !== 0) return cmp;
    } else if (sortMode === 'default') {
      const fa = pa?.isFavorite ? 1 : 0;
      const fb = pb?.isFavorite ? 1 : 0;
      if (fa !== fb) return fb - fa;
    }

    const wa = getPluginStateWeight(a);
    const wb = getPluginStateWeight(b);
    if (wa !== wb) return wa - wb;
    return String(a.id || '').localeCompare(String(b.id || ''));
  });
}

/**
 * 分组视图适配器：将过滤排序后的插件列表聚合为自定义分组分段（自动隐藏空分组）
 */
export function groupPluginsForDisplay(plugins, groups = [], prefsMap = {}) {
  const sections = [];
  const groupBuckets = new Map();
  for (const g of groups) {
    groupBuckets.set(g.id, { group: g, items: [] });
  }
  const ungrouped = [];

  for (const p of plugins) {
    const gid = prefsMap[p.id]?.groupId;
    if (gid && groupBuckets.has(gid)) {
      groupBuckets.get(gid).items.push(p);
    } else {
      ungrouped.push(p);
    }
  }

  for (const bucket of groupBuckets.values()) {
    if (bucket.items.length > 0) {
      sections.push({
        key: bucket.group.id,
        title: bucket.group.name,
        icon: bucket.group.icon || '📁',
        colorToken: bucket.group.colorToken || 'cyan',
        group: bucket.group,
        items: bucket.items,
      });
    }
  }

  if (ungrouped.length > 0) {
    sections.push({
      key: '__ungrouped__',
      title: '未分组插件',
      icon: '🧩',
      colorToken: 'slate',
      group: null,
      items: ungrouped,
    });
  }

  return sections;
}
