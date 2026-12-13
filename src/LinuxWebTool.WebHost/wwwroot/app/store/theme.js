/**
 * 主题状态（暗色 / 亮色）与持久化。
 *
 * 规则：
 * - 主题只由 `<html data-theme>` 决定，样式层只重映射 `--*-rgb`，无需第二套样式。
 * - 本文件是 localStorage 访问的唯一白名单成员（与 api/client.js、store/auth.js 并列，
 *   已同步进 FE-STORAGE 规则）。
 * - 首次访问无偏好时跟随系统 `prefers-color-scheme`，系统变化时同步更新（除非用户已显式选择）。
 */

export const THEME_KEY = 'lwt_theme';
export const THEME_VALUES = ['dark', 'light'];

const media = typeof window !== 'undefined' && window.matchMedia
  ? window.matchMedia('(prefers-color-scheme: light)')
  : null;

function systemTheme() {
  return media && media.matches ? 'light' : 'dark';
}

function readStored() {
  try {
    const value = localStorage.getItem(THEME_KEY);
    return THEME_VALUES.includes(value) ? value : null;
  } catch {
    return null;
  }
}

let userChosen = readStored() !== null;
let current = readStored() || systemTheme();

export function applyTheme(theme) {
  if (typeof document === 'undefined') return;
  const next = THEME_VALUES.includes(theme) ? theme : 'dark';
  current = next;
  document.documentElement.setAttribute('data-theme', next);
  // 浏览器地址栏 / 移动端状态栏跟随主题底色
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', next === 'light' ? '#f7f9fc' : '#070b11');
}

export function getTheme() {
  return current;
}

export function setTheme(theme, { persist = true } = {}) {
  if (!THEME_VALUES.includes(theme)) return current;
  if (persist) {
    userChosen = true;
    try { localStorage.setItem(THEME_KEY, theme); } catch { /* 隐私模式下忽略 */ }
  }
  applyTheme(theme);
  return current;
}

export function toggleTheme() {
  return setTheme(current === 'dark' ? 'light' : 'dark');
}

/** 初始化：应用当前主题并监听系统偏好（用户显式选择后不再跟随）。 */
export function initTheme() {
  applyTheme(current);
  if (media && typeof media.addEventListener === 'function') {
    media.addEventListener('change', () => {
      if (!userChosen) applyTheme(systemTheme());
    });
  }
  return current;
}
