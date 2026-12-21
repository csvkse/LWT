/**
 * 移动端终端软键栏：键位表与转义序列解析（纯函数，无 DOM、无 xterm 依赖）。
 *
 * 正确性核心：vim / tmux / less 会开启 DECCKM（应用光标键模式），此时方向键与
 * Home/End 必须发送 `ESC O x`，普通模式才是 `ESC [ x`。调用方必须在按键瞬间
 * 读取 term.modes.applicationCursorKeysMode 并传入，不得跨会话缓存。
 */

export const ESC = '\x1b';

// 标签用单字符符号，title 保留完整名称：390px 宽的机型上两行键位可完整放下，无需横向滚动。
export const KEY_ROWS = [
  [
    { id: 'esc', label: 'Esc', kind: 'key', sequence: ESC },
    { id: 'tab', label: 'Tab', kind: 'key', sequence: '\t' },
    { id: 'ctrl', label: 'Ctrl', kind: 'modifier', modifier: 'ctrl' },
    { id: 'alt', label: 'Alt', kind: 'modifier', modifier: 'alt' },
    { id: 'shift', label: 'Shift', title: 'Shift', kind: 'modifier', modifier: 'shift' },
    { id: 'left', label: '←', kind: 'cursor', cursor: 'left' },
    { id: 'up', label: '↑', kind: 'cursor', cursor: 'up' },
    { id: 'down', label: '↓', kind: 'cursor', cursor: 'down' },
    { id: 'right', label: '→', kind: 'cursor', cursor: 'right' },
    { id: 'enter', label: '\u23ce', title: 'Enter', kind: 'key', sequence: '\r' },
  ],
  [
    { id: 'home', label: 'Home', title: 'Home', kind: 'homeend', target: 'home' },
    { id: 'end', label: 'End', title: 'End', kind: 'homeend', target: 'end' },
    { id: 'pgup', label: 'PgUp', title: 'Page Up', kind: 'key', sequence: `${ESC}[5~` },
    { id: 'pgdn', label: 'PgDn', title: 'Page Down', kind: 'key', sequence: `${ESC}[6~` },
    { id: 'space', label: '\u7a7a\u683c', title: 'Space', kind: 'key', sequence: ' ' },
    { id: 'del', label: 'Del', title: 'Delete', kind: 'key', sequence: `${ESC}[3~` },
    { id: 'slash', label: '/', kind: 'text', text: '/' },
    { id: 'dash', label: '-', kind: 'text', text: '-' },
    { id: 'pipe', label: '|', kind: 'text', text: '|' },
    { id: 'tilde', label: '~', kind: 'text', text: '~' },
    { id: 'backtick', label: '`', kind: 'text', text: '`' },
  ],
];

const CURSOR_LETTERS = { up: 'A', down: 'B', right: 'C', left: 'D' };
const HOMEEND_LETTERS = { home: 'H', end: 'F' };

// Ctrl 组合的符号映射（与 xterm 一致：Ctrl+[ ESC、Ctrl+\ FS、Ctrl+] GS、Ctrl+^ RS、Ctrl+_/_/- US）
const CTRL_SYMBOLS = {
  '@': '\x00', ' ': '\x00',
  '[': '\x1b', '\\': '\x1c', ']': '\x1d', '^': '\x1e', '_': '\x1f',
  '-': '\x1f', '/': '\x1f', '?': '\x7f',
};

/** Ctrl 组合映射：字母/符号 → C0 控制字符。 */
export function ctrlSequence(char) {
  if (!char || char.length !== 1) return null;
  if (char in CTRL_SYMBOLS) return CTRL_SYMBOLS[char];
  const code = char.toUpperCase().charCodeAt(0);
  if (code >= 64 && code <= 95) return String.fromCharCode(code - 64);
  return null;
}

/**
 * 解析单个键项在给定修饰符与光标键模式下的输出序列。
 * 无法映射（例如修饰键本身）时返回 null，表示不产生输入。
 */
export function resolveKeySequence(item, options = {}) {
  if (!item) return null;
  const { applicationCursorKeys = false, ctrl = false, alt = false, shift = false } = options;

  let base = null;
  if (item.kind === 'cursor') {
    const letter = CURSOR_LETTERS[item.cursor];
    if (!letter) return null;
    // 词级移动（精细移动的第二档粒度）：
    // - Alt+← / Alt+→ 走 readline 的 Meta 前缀（ESC b / ESC f），bash/zsh 通用；
    // - Ctrl+← / Ctrl+→ 走 xterm 修改键编码 ESC [ 1 ; 5 <letter>（modifier = 1 + Ctrl 位 4）。
    // 光标键本身不进入下面的 Ctrl 字符映射与 Alt 前缀分支，避免重复修饰。
    if (alt) {
      if (item.cursor === 'left') return `${ESC}b`;
      if (item.cursor === 'right') return `${ESC}f`;
    }
    if (ctrl) return `${ESC}[1;5${letter}`;
    base = `${ESC}${applicationCursorKeys ? 'O' : '['}${letter}`;
    return base;
  } else if (item.kind === 'homeend') {
    const letter = HOMEEND_LETTERS[item.target];
    if (!letter) return null;
    base = `${ESC}${applicationCursorKeys ? 'O' : '['}${letter}`;
  } else if (item.kind === 'key') {
    base = item.sequence;
  } else if (item.kind === 'text') {
    base = item.text;
  } else {
    return null;
  }

  if (!base) return null;

  if (shift && item.kind !== 'cursor' && item.kind !== 'homeend') {
    if (item.id === 'tab') base = `${ESC}[Z`;
    else if (item.kind === 'text') base = base.toUpperCase();
  }

  if (ctrl) {
    const mapped = ctrlSequence(base);
    if (mapped !== null) base = mapped;
  }

  if (alt) base = ESC + base;

  return base;
}

/**
 * 把一次性修饰键应用到终端原始输入（含软键盘打出的字符）。
 * 仅对单字符输入生效，多字符（IME 组合、粘贴）原样透传，避免破坏输入法。
 */
export function applyModifiers(data, options = {}) {
  const { ctrl = false, alt = false, shift = false } = options;
  if (!data) return data;
  if (!ctrl && !alt && !shift) return data;
  if (data.length !== 1) return data;

  let result = data;
  if (ctrl) {
    const mapped = ctrlSequence(result);
    if (mapped !== null) result = mapped;
  }
  if (shift && /[a-z]/.test(result)) result = result.toUpperCase();
  if (alt) result = ESC + result;
  return result;
}

/**
 * 判断调用方是否应消费（复位）粘滞修饰键。
 * 只要任一修饰键激活且 data 为单字符（含空格），即使映射结果与原始字符相同
 * （例如 Shift+Space），也必须复位修饰键，避免残留影响后续输入。
 */
export function shouldConsumeModifiers(modifiers, data, _mapped) {
  if (!modifiers || typeof data !== 'string' || data.length !== 1) return false;
  return Boolean(modifiers.ctrl || modifiers.alt || modifiers.shift);
}

/** 该键项是否为一次性修饰键。 */
export function isModifierItem(item) {
  return Boolean(item && item.kind === 'modifier');
}
