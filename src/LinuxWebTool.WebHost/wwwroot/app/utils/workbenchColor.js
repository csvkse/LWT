// 工作台动态色彩跟随：预设色板、同源 iframe 主色提取、对比度护栏与平滑监听。
// 纯色彩/数学逻辑集中于此，便于无浏览器环境单元测试（不依赖 DOM 全局）。

export const DEFAULT_COLOR_PRESET = 'follow';

const rgb = (r, g, b) => [r, g, b];

export const WORKBENCH_COLOR_PRESETS = [
  { value: 'follow', label: '跟随工作台', desc: '动态提取同源工作台主色调/背景色；跨域自动退回中性', palette: null },
  { value: 'midnight', label: '暗夜深蓝', desc: '深海蓝夜色外壳', palette: { surface: rgb(12, 21, 38), accent: rgb(96, 165, 250), light: false } },
  { value: 'cyber', label: '赛博青', desc: '冷冽青绿科技感', palette: { surface: rgb(7, 26, 30), accent: rgb(45, 212, 191), light: false } },
  { value: 'amber', label: '暖琥珀', desc: '温暖琥珀夜色', palette: { surface: rgb(30, 20, 9), accent: rgb(251, 191, 36), light: false } },
  { value: 'neutral', label: '极简中性', desc: '不注入外壳色板，使用主题默认令牌', palette: null },
];

const PRESET_MAP = new Map(WORKBENCH_COLOR_PRESETS.map((item) => [item.value, item]));

function clampByte(value) {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function clampUnit(value) {
  return Math.max(0, Math.min(1, value));
}

export function isColorPreset(value) {
  return PRESET_MAP.has(String(value || ''));
}

function parseHexColor(hex) {
  const body = hex.slice(1);
  if (![3, 4, 6, 8].includes(body.length)) return null;
  const step = body.length <= 4 ? 1 : 2;
  const read = (index) => {
    const part = body.slice(index * step, index * step + step);
    const value = parseInt(step === 1 ? part + part : part, 16);
    return Number.isFinite(value) ? value : NaN;
  };
  const channels = [read(0), read(1), read(2)];
  if (channels.some((value) => Number.isNaN(value))) return null;
  if (body.length >= 4) {
    const alpha = step === 1 ? read(3) / 255 : parseInt(body.slice(6, 8), 16) / 255;
    if (Number.isFinite(alpha) && alpha < 0.12) return null;
  }
  return channels;
}

function parseHslColor(text) {
  const match = text.match(/^hsla?\(\s*([\d.]+)(?:deg)?\s*[, ]\s*([\d.]+)%\s*[, ]\s*([\d.]+)%(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i);
  if (!match) return null;
  const h = ((Number(match[1]) % 360) + 360) % 360;
  const s = clampUnit(Number(match[2]) / 100);
  const l = clampUnit(Number(match[3]) / 100);
  const alphaRaw = match[4];
  if (alphaRaw) {
    const alpha = alphaRaw.endsWith('%') ? Number(alphaRaw.slice(0, -1)) / 100 : Number(alphaRaw);
    if (Number.isFinite(alpha) && alpha < 0.12) return null;
  }
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const sector = Math.floor(h / 60) % 6;
  const table = [[c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x]][sector];
  return table.map((value) => clampByte((value + m) * 255));
}

export function parseCssColor(value) {
  if (Array.isArray(value) && value.length >= 3) {
    return [clampByte(value[0]), clampByte(value[1]), clampByte(value[2])];
  }
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  if (!text || text === 'transparent' || text === 'none' || text === 'inherit' || text === 'currentcolor') return null;
  if (text.startsWith('#')) return parseHexColor(text);
  if (text.startsWith('hsl')) return parseHslColor(text);
  const match = text.match(/^rgba?\(([^)]+)\)$/);
  if (!match) return null;
  const parts = match[1].split(/[,\s/]+/).filter(Boolean);
  if (parts.length < 3) return null;
  const channel = (part) => (part.endsWith('%') ? (Number(part.slice(0, -1)) / 100) * 255 : Number(part));
  const channels = [channel(parts[0]), channel(parts[1]), channel(parts[2])];
  if (channels.some((item) => !Number.isFinite(item))) return null;
  if (parts[3] !== undefined) {
    const alpha = parts[3].endsWith('%') ? Number(parts[3].slice(0, -1)) / 100 : Number(parts[3]);
    if (Number.isFinite(alpha) && alpha < 0.12) return null;
  }
  return channels.map(clampByte);
}

export function mixRgb(a, b, ratio) {
  const t = clampUnit(ratio);
  return [0, 1, 2].map((index) => clampByte(a[index] * (1 - t) + b[index] * t));
}

export function relativeLuminance(color) {
  const channels = color.map((value) => {
    const x = clampUnit(value / 255);
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

export function contrastRatio(a, b) {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

export function ensureContrast(color, background, minRatio) {
  const source = color.map(clampByte);
  if (contrastRatio(source, background) >= minRatio) return source;
  let best = source;
  let bestRatio = contrastRatio(source, background);
  for (const target of [rgb(255, 255, 255), rgb(0, 0, 0)]) {
    for (let step = 1; step <= 24; step += 1) {
      const candidate = mixRgb(source, target, step / 24);
      const ratio = contrastRatio(candidate, background);
      if (ratio >= minRatio) return candidate;
      if (ratio > bestRatio) {
        best = candidate;
        bestRatio = ratio;
      }
    }
  }
  return best;
}

function saturation(color) {
  const max = Math.max(...color);
  const min = Math.min(...color);
  return max === 0 ? 0 : (max - min) / max;
}

function scoreCandidate(color, weight) {
  const lum = relativeLuminance(color);
  const sat = saturation(color);
  let score = weight * (0.35 + sat * 1.4);
  if (lum > 0.97 || lum < 0.02) score *= 0.12;
  return score;
}

export function extractDominantColor(doc, win) {
  if (!doc) return null;
  const view = win || doc.defaultView || null;
  const getStyle = (el) => {
    if (!el) return null;
    try {
      if (view && typeof view.getComputedStyle === 'function') return view.getComputedStyle(el);
      if (typeof getComputedStyle === 'function') return getComputedStyle(el);
    } catch { /* ignore */ }
    return null;
  };
  const buckets = new Map();
  const add = (raw, weight) => {
    const color = parseCssColor(raw);
    if (!color) return;
    const key = color.map((value) => Math.round(value / 16)).join(',');
    const current = buckets.get(key);
    if (current) {
      current.weight += weight;
      current.rgb = mixRgb(current.rgb, color, weight / (current.weight + weight));
    } else {
      buckets.set(key, { rgb: color, weight });
    }
  };

  try {
    const meta = doc.querySelector?.("meta[name='theme-color']");
    if (meta) add(meta.getAttribute('content'), 3);
    const rootStyle = getStyle(doc.documentElement);
    for (const name of ['--primary', '--accent', '--brand', '--theme-color', '--color-primary', '--color-accent', '--vscode-focusBorder', '--background', '--bg']) {
      const value = rootStyle?.getPropertyValue?.(name);
      if (value) add(value, 4);
    }
    if (rootStyle) add(rootStyle.backgroundColor, 2);
    if (doc.body) add(getStyle(doc.body)?.backgroundColor, 2.5);
    const nodes = doc.querySelectorAll
      ? Array.from(doc.querySelectorAll('header, nav, main, [role="banner"], button, a, [class*="primary"], [class*="accent"], [style*="background"]')).slice(0, 80)
      : [];
    for (const el of nodes) {
      const style = getStyle(el);
      if (!style) continue;
      let weight = 1;
      try {
        if (typeof el.getBoundingClientRect === 'function') {
          const rect = el.getBoundingClientRect();
          const area = Math.max(0, rect.width) * Math.max(0, rect.height);
          if (area > 0) weight += Math.min(8, area / 20000);
        }
      } catch { /* ignore */ }
      add(style.backgroundColor, weight);
      add(style.color, weight * 0.35);
    }
  } catch {
    return null;
  }

  let best = null;
  let bestScore = 0;
  for (const entry of buckets.values()) {
    const score = scoreCandidate(entry.rgb, entry.weight);
    if (score > bestScore) {
      best = entry.rgb;
      bestScore = score;
    }
  }
  return best;
}

function isOpaqueColor(raw) {
  return Boolean(parseCssColor(raw));
}

/**
 * Extract the actual workspace surface (background) color without letting
 * bright text foregrounds or saturated buttons hijack the toolbar background.
 */
export function extractSurfaceColor(doc, win) {
  if (!doc) return null;
  const view = win || doc.defaultView || null;
  const getStyle = (el) => {
    if (!el) return null;
    try {
      if (view && typeof view.getComputedStyle === 'function') return view.getComputedStyle(el);
      if (typeof getComputedStyle === 'function') return getComputedStyle(el);
    } catch { /* ignore */ }
    return null;
  };
  try {
    const meta = doc.querySelector?.("meta[name='theme-color']");
    const metaColor = meta ? parseCssColor(meta.getAttribute('content')) : null;
    if (metaColor) return metaColor;

    // Prefer the page's own header/banner background so the outer toolbar blends seamlessly.
    const topBar = doc.querySelector?.('header, [role="banner"], nav');
    if (topBar) {
      const topStyle = getStyle(topBar);
      const topBg = topStyle ? parseCssColor(topStyle.backgroundColor) : null;
      if (topBg && isOpaqueColor(topStyle.backgroundColor)) return topBg;
    }

    // Fall back to explicit body / documentElement background (no dark-luminance penalty!).
    const bodyBg = doc.body ? parseCssColor(getStyle(doc.body)?.backgroundColor) : null;
    if (bodyBg) return bodyBg;
    const rootStyle = getStyle(doc.documentElement);
    const rootBg = rootStyle ? parseCssColor(rootStyle.backgroundColor) : null;
    if (rootBg) return rootBg;

    for (const name of ['--surface-0', '--surface-1', '--bg', '--background', '--panel']) {
      const value = rootStyle?.getPropertyValue?.(name);
      const parsed = value ? parseCssColor(value) : null;
      if (parsed) return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

export function extractWorkbenchColors(doc, win) {
  const surface = extractSurfaceColor(doc, win);
  const accent = extractDominantColor(doc, win);
  if (!surface && !accent) return null;
  return { surface, accent };
}

function derivePalette({ surface, accent, light, blendSurfaceLift = 0.05 }) {
  const base = surface.map(clampByte);
  const desiredFg = light ? rgb(12, 22, 34) : rgb(244, 248, 255);
  const fgPrimary = ensureContrast(desiredFg, base, 7);
  const fgSecondary = ensureContrast(mixRgb(fgPrimary, base, 0.18), base, 4.5);
  const fgMuted = ensureContrast(mixRgb(fgPrimary, base, 0.36), base, 4.5);
  const action = ensureContrast(accent, base, 4.5);
  const actionHover = ensureContrast(mixRgb(action, rgb(255, 255, 255), light ? 0.04 : 0.14), base, 4.5);
  const actionSoft = ensureContrast(mixRgb(action, fgPrimary, 0.32), base, 4.5);
  const borderSubtle = mixRgb(base, fgPrimary, 0.14);
  const borderDefault = mixRgb(base, fgPrimary, 0.24);
  const borderStrong = mixRgb(base, fgPrimary, 0.36);
  const borderControl = ensureContrast(mixRgb(base, fgPrimary, 0.46), base, 3);
  return {
    light,
    surface: base,
    surface1: blendSurfaceLift > 0 ? mixRgb(base, light ? rgb(0, 0, 0) : rgb(255, 255, 255), blendSurfaceLift) : base,
    surface2: mixRgb(base, light ? rgb(0, 0, 0) : rgb(255, 255, 255), 0.08),
    surface3: mixRgb(base, light ? rgb(0, 0, 0) : rgb(255, 255, 255), 0.13),
    surface4: mixRgb(base, light ? rgb(0, 0, 0) : rgb(255, 255, 255), 0.18),
    fgPrimary,
    fgSecondary,
    fgMuted,
    fgDisabled: fgMuted,
    action,
    actionHover,
    actionActive: action,
    actionSoft,
    actionFocus: action,
    accent: action,
    accentSoft: actionSoft,
    borderSubtle,
    borderDefault,
    borderStrong,
    borderControl,
  };
}

export function buildWorkbenchPalette(preset, sampledColor) {
  const key = isColorPreset(preset) ? preset : DEFAULT_COLOR_PRESET;
  const entry = PRESET_MAP.get(key);
  if (!entry || key === 'neutral') return null;
  if (key === 'follow') {
    if (sampledColor && typeof sampledColor === 'object' && !Array.isArray(sampledColor)) {
      const surface = parseCssColor(sampledColor.surface);
      const accent = parseCssColor(sampledColor.accent);
      if (surface) {
        const light = relativeLuminance(surface) > 0.55;
        return derivePalette({
          light,
          surface,
          accent: accent || (light ? rgb(37, 99, 235) : rgb(56, 189, 248)),
          blendSurfaceLift: 0,
        });
      }
      if (!accent) return null;
      const lum = relativeLuminance(accent);
      if (lum > 0.55) {
        return derivePalette({
          light: true,
          surface: mixRgb(accent, rgb(255, 255, 255), 0.80),
          accent: mixRgb(accent, rgb(12, 30, 48), 0.2),
        });
      }
      return derivePalette({
        light: false,
        surface: mixRgb(accent, rgb(8, 13, 22), 0.72),
        accent,
      });
    }
    const source = parseCssColor(sampledColor);
    if (!source) return null;
    const lum = relativeLuminance(source);
    if (lum > 0.55) {
      return derivePalette({
        light: true,
        surface: mixRgb(source, rgb(255, 255, 255), 0.80),
        accent: mixRgb(source, rgb(12, 30, 48), 0.2),
      });
    }
    return derivePalette({
      light: false,
      surface: mixRgb(source, rgb(8, 13, 22), 0.72),
      accent: source,
    });
  }
  return derivePalette({ light: Boolean(entry.palette.light), surface: entry.palette.surface, accent: entry.palette.accent });
}

const triple = (color) => color.map(clampByte).join(' ');

export function paletteToCssVars(palette) {
  if (!palette) return null;
  const solid = (color) => `rgb(${triple(color)})`;
  return {
    '--surface-0-rgb': triple(palette.surface),
    '--surface-1-rgb': triple(palette.surface1),
    '--surface-2-rgb': triple(palette.surface2),
    '--surface-3-rgb': triple(palette.surface3),
    '--surface-4-rgb': triple(palette.surface4),
    '--surface-0': solid(palette.surface),
    '--surface-1': solid(palette.surface1),
    '--surface-2': solid(palette.surface2),
    '--surface-3': solid(palette.surface3),
    '--surface-4': solid(palette.surface4),
    '--border-subtle-rgb': triple(palette.borderSubtle),
    '--border-default-rgb': triple(palette.borderDefault),
    '--border-strong-rgb': triple(palette.borderStrong),
    '--border-control-rgb': triple(palette.borderControl),
    '--border-subtle': solid(palette.borderSubtle),
    '--border-default': solid(palette.borderDefault),
    '--border-strong': solid(palette.borderStrong),
    '--border-control': solid(palette.borderControl),
    '--text-primary-rgb': triple(palette.fgPrimary),
    '--text-secondary-rgb': triple(palette.fgSecondary),
    '--text-muted-rgb': triple(palette.fgMuted),
    '--text-disabled-rgb': triple(palette.fgDisabled),
    '--text-primary': solid(palette.fgPrimary),
    '--text-secondary': solid(palette.fgSecondary),
    '--text-muted': solid(palette.fgMuted),
    '--action-rgb': triple(palette.action),
    '--action-hover-rgb': triple(palette.actionHover),
    '--action-active-rgb': triple(palette.actionActive),
    '--action-soft-rgb': triple(palette.actionSoft),
    '--action-focus-rgb': triple(palette.actionFocus),
    '--action': solid(palette.action),
    '--action-hover': solid(palette.actionHover),
    '--action-soft': solid(palette.actionSoft),
    '--action-focus': solid(palette.actionFocus),
    '--accent-rgb': triple(palette.accent),
    '--accent-soft-rgb': triple(palette.accentSoft),
    '--accent': solid(palette.accent),
    '--accent-soft': solid(palette.accentSoft),
    'color-scheme': palette.light ? 'light' : 'dark',
  };
}

export function watchWorkbenchColor(iframe, options = {}) {
  const { onColor, debounceMs = 240 } = options;
  const state = { status: 'idle', cleanup() {} };
  let doc = null;
  try {
    doc = iframe && iframe.contentDocument ? iframe.contentDocument : null;
  } catch {
    doc = null;
  }
  if (!doc || !doc.documentElement) {
    state.status = 'cross-origin';
    return state;
  }
  const view = doc.defaultView || (typeof window !== 'undefined' ? window : null);
  let disposed = false;
  let timer = null;
  let observer = null;
  const sample = () => {
    if (disposed) return;
    try {
      if (typeof onColor === 'function') onColor(extractWorkbenchColors(doc, view));
    } catch { /* 提取失败静默退回中性 */ }
  };
  const schedule = () => {
    if (disposed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      sample();
    }, Math.max(0, Number(debounceMs) || 0));
  };
  sample();
  try {
    const Observer = view?.MutationObserver || (typeof MutationObserver !== 'undefined' ? MutationObserver : null);
    if (Observer) {
      observer = new Observer(schedule);
      observer.observe(doc.documentElement, {
        attributes: true,
        attributeFilter: ['class', 'style', 'data-theme', 'data-color-mode'],
      });
      if (doc.body) {
        observer.observe(doc.body, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
      }
      if (doc.head) {
        observer.observe(doc.head, { childList: true, subtree: true });
      }
    }
  } catch { /* 观察器不可用时保留初次采样结果 */ }
  let media = null;
  const onMediaChange = () => schedule();
  try {
    media = view?.matchMedia?.('(prefers-color-scheme: dark)') || null;
    media?.addEventListener?.('change', onMediaChange);
  } catch { /* ignore */ }
  state.status = 'watching';
  state.cleanup = () => {
    disposed = true;
    if (timer) clearTimeout(timer);
    timer = null;
    try { observer?.disconnect(); } catch { /* ignore */ }
    try { media?.removeEventListener?.('change', onMediaChange); } catch { /* ignore */ }
  };
  return state;
}
