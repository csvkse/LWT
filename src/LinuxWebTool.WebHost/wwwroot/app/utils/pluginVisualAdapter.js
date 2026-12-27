/**
 * 插件中心视觉主题适配器（Adapter Pattern）
 *
 * 将只读 manifest 默认元数据 + SQLite 用户个性化偏好（色板、图标、别名、分组）
 * 统一适配为标准化的暗黑赛博视觉描述符，禁止任意颜色注入，保障 WCAG 对比度。
 */

export const CYBER_COLOR_PALETTE = [
  {
    key: 'cyan',
    label: '赛博青',
    swatch: 'bg-action',
    accentBorder: 'border-l-action',
    iconBox: 'bg-action/10 border-action/35 text-action-soft',
    badge: 'bg-action/15 border-action/35 text-action-soft',
  },
  {
    key: 'emerald',
    label: '翡翠绿',
    swatch: 'bg-success',
    accentBorder: 'border-l-success',
    iconBox: 'bg-success/10 border-success/35 text-success',
    badge: 'bg-success/15 border-success/35 text-success',
  },
  {
    key: 'amber',
    label: '琥珀橙',
    swatch: 'bg-warning',
    accentBorder: 'border-l-warning',
    iconBox: 'bg-warning/10 border-warning/35 text-warning',
    badge: 'bg-warning/15 border-warning/35 text-warning',
  },
  {
    key: 'violet',
    label: '星云紫',
    swatch: 'bg-accent',
    accentBorder: 'border-l-accent',
    iconBox: 'bg-accent/10 border-accent/35 text-accent-soft',
    badge: 'bg-accent/15 border-accent/35 text-accent-soft',
  },
  {
    key: 'rose',
    label: '玫瑰红',
    swatch: 'bg-danger',
    accentBorder: 'border-l-danger',
    iconBox: 'bg-danger/10 border-danger/35 text-danger',
    badge: 'bg-danger/15 border-danger/35 text-danger',
  },
  {
    key: 'sky',
    label: '深空蓝',
    swatch: 'bg-info',
    accentBorder: 'border-l-action',
    iconBox: 'bg-info/10 border-info/35 text-info',
    badge: 'bg-info/15 border-info/35 text-info',
  },
  {
    key: 'fuchsia',
    label: '霓虹粉',
    swatch: 'bg-accent',
    accentBorder: 'border-l-danger',
    iconBox: 'bg-accent/10 border-accent/35 text-accent-soft',
    badge: 'bg-accent/15 border-accent/35 text-accent-soft',
  },
  {
    key: 'slate',
    label: '钛金灰',
    swatch: 'bg-fg-muted',
    accentBorder: 'border-l-line-control',
    iconBox: 'bg-surface-3/40 border-line-control/40 text-fg-primary',
    badge: 'bg-surface-3/50 border-line-control/40 text-fg-secondary',
  },
];

const PALETTE_MAP = Object.fromEntries(CYBER_COLOR_PALETTE.map((c) => [c.key, c]));

export function getColorTokenSpec(key, fallbackKey = 'cyan') {
  return PALETTE_MAP[key] || PALETTE_MAP[fallbackKey] || CYBER_COLOR_PALETTE[0];
}

export class PluginVisualAdapter {
  static adapt(plugin, pref, groups = []) {
    const isResident = plugin?.profile === 0;
    const defaultColorKey = isResident ? 'amber' : 'cyan';
    const effectiveColorKey = pref?.colorToken || defaultColorKey;
    const colorSpec = getColorTokenSpec(effectiveColorKey, defaultColorKey);

    const group = pref?.groupId ? groups.find((g) => g.id === pref.groupId) || null : null;
    const groupColorSpec = group ? getColorTokenSpec(group.colorToken, 'cyan') : null;

    const defaultIcon = plugin?.ui?.icon || plugin?.manifest?.icon || (isResident ? '⚡' : '🔌');
    const icon = pref?.customIcon || defaultIcon;
    const displayName = pref?.alias || plugin?.name || plugin?.id || '';

    return {
      displayName,
      rawName: plugin?.name || '',
      hasAlias: Boolean(pref?.alias && pref.alias !== plugin?.name),
      icon,
      colorKey: colorSpec.key,
      hasCustomColor: Boolean(pref?.colorToken),
      accentBorderClass: pref?.colorToken ? `border-l-[3px] ${colorSpec.accentBorder}` : '',
      iconBoxClass: colorSpec.iconBox,
      badgeClass: colorSpec.badge,
      isFavorite: Boolean(pref?.isFavorite),
      pinToDock: Boolean(pref?.pinToDock),
      group,
      groupBadgeClass: groupColorSpec ? groupColorSpec.badge : '',
    };
  }
}

export function selectQuickTools(plugins, { prefsMap, groups }, isArchived) {
  const pinned = [];
  const favorites = [];
  for (const plugin of plugins) {
    const pref = prefsMap[plugin.id];
    if (!pref || isArchived(plugin.id)) continue;
    if (pref.pinToDock) pinned.push(plugin);
    else if (pref.isFavorite && favorites.length < 6) favorites.push(plugin);
  }
  return (pinned.length ? pinned : favorites).map(plugin => ({
    plugin,
    visual: PluginVisualAdapter.adapt(plugin, prefsMap[plugin.id], groups),
  }));
}
