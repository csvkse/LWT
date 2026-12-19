// 工作台动态色彩纯数学与 CSS 颜色解析工具（从 workbenchColor.js 拆分，保持单模块 <= 400 行）。

export const rgb = (r, g, b) => [r, g, b];

export function clampByte(value) {
  return Math.max(0, Math.min(255, Math.round(value)));
}

export function clampUnit(value) {
  return Math.max(0, Math.min(1, value));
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

export function saturation(color) {
  const max = Math.max(...color);
  const min = Math.min(...color);
  return max === 0 ? 0 : (max - min) / max;
}
