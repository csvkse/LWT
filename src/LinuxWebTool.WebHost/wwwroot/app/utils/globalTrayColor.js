// 只向托盘输出本地设计令牌，工作台提供的 CSS 字符串不会直接写入 DOM。
import {
  buildWorkbenchPalette, contrastRatio, isColorPreset, mixRgb, parseCssColor, relativeLuminance,
} from './workbenchColor.js';

const surfaces = ['surface-1', 'surface-2', 'surface-3', 'surface-4'];
const texts = ['text-primary', 'text-secondary', 'text-muted'];
const borders = ['border-default', 'border-subtle'];
const black = [0, 0, 0];
const white = [255, 255, 255];

export function readTrayTheme(style) {
  const theme = {};
  for (const key of [...surfaces, ...texts, ...borders, 'action', 'danger', 'success', 'warning']) {
    const channels = style.getPropertyValue('--' + key + '-rgb').trim().split(/\s+/).map(Number);
    if (!validRgb(channels)) return null;
    theme[key] = channels;
  }
  return theme;
}

function validRgb(value) {
  return Array.isArray(value) && value.length === 3 &&
    value.every(n => Number.isFinite(n) && n >= 0 && n <= 255);
}

function sample(value) {
  if (typeof value !== 'string' && !validRgb(value)) return null;
  const color = parseCssColor(value);
  return validRgb(color) ? color : null;
}

function sourceFor(entry) {
  const preset = entry.colorPreset;
  if (!isColorPreset(preset) || preset === 'neutral') return null;
  if (preset !== 'follow') {
    const palette = buildWorkbenchPalette(preset, null);
    return palette && { mode: 'Preset', surface: palette.surface, accent: palette.action };
  }
  const raw = entry.sampledColor;
  const surface = sample(raw?.surface);
  const accent = sample(raw?.accent ?? raw);
  return surface || accent ? { mode: 'Follow', surface, accent } : null;
}

// 同一前景须同时适配面板、行、控件和选中背景。
function readable(color, backgrounds, target, ratio) {
  for (let step = 0; step <= 24; step++) {
    const candidate = mixRgb(color, target, step / 24);
    if (backgrounds.every(bg => contrastRatio(candidate, bg) >= ratio)) return candidate;
  }
  return null;
}

// 工作台色板按表面角色分层。浅色卡片向白色抬升，图标底略微压暗。
function surfacePalette(surface, light) {
  const panel = mixRgb(surface, light ? black : white, 0.025);
  const row = mixRgb(panel, white, light ? 0.55 : 0.045);
  return {
    'surface-4': panel, 'surface-3': row,
    'surface-2': mixRgb(row, light ? black : white, 0.05),
    'surface-1': surface,
  };
}

function buildVars(theme, source, weight) {
  const colors = {};
  const palette = source.surface && surfacePalette(source.surface, relativeLuminance(source.surface) > 0.5);
  const backgrounds = surfaces.map(key =>
    colors[key] = palette ? mixRgb(theme[key], palette[key], weight) : theme[key]);
  const light = relativeLuminance(colors['surface-4']) > 0.5;
  const target = light ? black : white;
  const { accent } = source;
  if (accent) {
    const ink = light ? white : black;
    // 深底上先按比例提升暗色通道，再加少量白色，避免直接混白导致失去色相。
    const peak = Math.max(...accent);
    const lifted = !light && peak > 0 && peak < 190
      ? mixRgb(accent.map(n => n * 190 / peak), white, 0.2) : accent;
    const action = readable(lifted, [...backgrounds, ink], target, 4.5);
    if (!action) return null;
    colors.action = action;
    colors['on-action'] = ink;
    colors['action-hover'] = mixRgb(action, target, 0.06);
    colors['action-active'] = mixRgb(action, target, 0.12);
    for (const fill of [action, colors['action-hover'], colors['action-active']]) {
      if (contrastRatio(fill, ink) < 4.5 || backgrounds.some(bg => contrastRatio(fill, bg) < 3)) return null;
    }
  }
  if (palette) {
    for (const key of borders) {
      const edge = mixRgb(colors['surface-4'], target, key === 'border-default' ? 0.17 : 0.12);
      colors[key] = mixRgb(theme[key], edge, weight);
    }
  }
  backgrounds.push(mixRgb(colors['surface-4'], colors.action || theme.action, 0.1));
  if (contrastRatio(theme.danger, colors['surface-4']) < 4.5 ||
      ['success', 'warning'].some(key => contrastRatio(theme[key], colors['surface-1']) < 3)) return null;
  for (const key of texts) {
    const neutral = mixRgb(colors['surface-4'], target, key === 'text-muted' ? 0.62 : 0.8);
    const text = palette && key !== 'text-primary' ? mixRgb(theme[key], neutral, weight) : theme[key];
    colors[key] = readable(text, backgrounds, target, 4.5);
  }
  if (accent) {
    colors['action-soft'] = readable(colors.action, backgrounds, target, 4.5);
    colors['action-focus'] = readable(colors.action, backgrounds, target, 3);
  }
  const vars = {};
  for (const [key, color] of Object.entries(colors)) {
    if (!color) return null;
    vars['--' + key + '-rgb'] = color.join(' ');
    vars['--' + key] = 'rgb(' + color.join(' ') + ')';
  }
  return vars;
}

export function resolveTrayColor({ open, theme, entry, forcedColors }) {
  const fallback = reason => ({ mode: open ? 'Theme' : 'Closed', sourceId: '', vars: {}, reason });
  if (!open || forcedColors || !theme) return fallback('host');
  if (!entry || entry.minimized || entry.phase !== 'active' || !entry.activePane || entry.activePane === 'terminal') {
    return fallback('inactive');
  }
  const source = sourceFor(entry);
  if (!source) return fallback('no-color');
  const light = relativeLuminance(theme['surface-4']) > 0.5;
  let weight = source.surface && (relativeLuminance(source.surface) > 0.5) !== light ? 0.08 : 0.95;
  for (let attempt = 0; attempt < 4; attempt++, weight /= 2) {
    const vars = buildVars(theme, source, weight);
    if (vars) return { mode: source.mode, sourceId: entry.pluginId, vars, reason: '' };
  }
  return fallback('contrast');
}
