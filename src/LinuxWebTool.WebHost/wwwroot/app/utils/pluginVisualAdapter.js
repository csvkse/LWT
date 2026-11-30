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
    swatch: 'bg-cyan-400',
    accentBorder: 'border-l-cyan-400',
    iconBox: 'bg-cyan-500/10 border-cyan-500/35 text-cyan-300',
    badge: 'bg-cyan-500/15 border-cyan-500/35 text-cyan-300',
  },
  {
    key: 'emerald',
    label: '翡翠绿',
    swatch: 'bg-emerald-400',
    accentBorder: 'border-l-emerald-400',
    iconBox: 'bg-emerald-500/10 border-emerald-500/35 text-emerald-300',
    badge: 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300',
  },
  {
    key: 'amber',
    label: '琥珀橙',
    swatch: 'bg-amber-400',
    accentBorder: 'border-l-amber-400',
    iconBox: 'bg-amber-500/10 border-amber-500/35 text-amber-300',
    badge: 'bg-amber-500/15 border-amber-500/35 text-amber-300',
  },
  {
    key: 'violet',
    label: '星云紫',
    swatch: 'bg-violet-400',
    accentBorder: 'border-l-violet-400',
    iconBox: 'bg-violet-500/10 border-violet-500/35 text-violet-300',
    badge: 'bg-violet-500/15 border-violet-500/35 text-violet-300',
  },
  {
    key: 'rose',
    label: '玫瑰红',
    swatch: 'bg-rose-400',
    accentBorder: 'border-l-rose-400',
    iconBox: 'bg-rose-500/10 border-rose-500/35 text-rose-300',
    badge: 'bg-rose-500/15 border-rose-500/35 text-rose-300',
  },
  {
    key: 'sky',
    label: '深空蓝',
    swatch: 'bg-sky-400',
    accentBorder: 'border-l-sky-400',
    iconBox: 'bg-sky-500/10 border-sky-500/35 text-sky-300',
    badge: 'bg-sky-500/15 border-sky-500/35 text-sky-300',
  },
  {
    key: 'fuchsia',
    label: '霓虹粉',
    swatch: 'bg-fuchsia-400',
    accentBorder: 'border-l-fuchsia-400',
    iconBox: 'bg-fuchsia-500/10 border-fuchsia-500/35 text-fuchsia-300',
    badge: 'bg-fuchsia-500/15 border-fuchsia-500/35 text-fuchsia-300',
  },
  {
    key: 'slate',
    label: '钛金灰',
    swatch: 'bg-slate-400',
    accentBorder: 'border-l-slate-400',
    iconBox: 'bg-slate-700/40 border-slate-500/40 text-slate-200',
    badge: 'bg-slate-700/50 border-slate-500/40 text-slate-300',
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
