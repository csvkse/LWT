/**
 * 终端配色（xterm.js 运行时主题）。
 *
 * 为什么是裸 Hex：xterm 用 canvas 渲染，主题值必须是可解析的具体颜色，
 * 传入 `var(--x)` 不会被解析。因此这是设计文档 §10.3 允许的「受控例外」：
 * 数据/画布类颜色集中在本文件统一管理，业务视图不得内联色值。
 *
 * 取值：Windows Terminal Campbell 方案，在暗色背景下对 ANSI 16 色有足够对比度。
 * 与设计系统的对应关系：
 *   background → surface-0  #070b11 的终端专用加深版本（纯黑更利于阅读等宽文本）
 *   cursor     → action     #22c6e0 附近的冷色高亮
 */
export const TERMINAL_THEME = {
  background: '#0c0c0c',
  foreground: '#cccccc',
  cursor: '#38bdf8',
  cursorAccent: '#0c0c0c',
  selectionBackground: 'rgba(56, 189, 248, 0.28)',
  black: '#0c0c0c',
  red: '#c50f1f',
  green: '#13a10e',
  yellow: '#c19c00',
  blue: '#0037da',
  magenta: '#881798',
  cyan: '#3a96dd',
  white: '#cccccc',
  brightBlack: '#767676',
  brightRed: '#e74856',
  brightGreen: '#16c60c',
  brightYellow: '#f9f1a5',
  brightBlue: '#3b78ff',
  brightMagenta: '#b4009e',
  brightCyan: '#61d6d6',
  brightWhite: '#f2f2f2',
};

/** 终端容器底色，与 TERMINAL_THEME.background 保持一致（供 CSS 类 bg-terminal 参考）。 */
export const TERMINAL_BACKGROUND = TERMINAL_THEME.background;
