/**
 * 全局快捷键纯函数工具（按键规范化、物理键位匹配、格式化、录制与保留键校验）。
 * 零 Vue / DOM 状态依赖，供 store/shortcuts.js 与单元测试直接复用。
 */
const MODIFIER_CODES = new Set([
  'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight',
  'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight', 'OSLeft', 'OSRight',
]);
const MODIFIER_ORDER = ['Mod', 'Ctrl', 'Alt', 'Shift'];
const SPECIAL_CODE_LABELS = Object.freeze({
  Space: 'Space',
  Enter: 'Enter',
  Tab: 'Tab',
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
});
const RESERVED_BINDINGS = new Set([
  'Mod+KeyT', 'Mod+KeyW', 'Mod+KeyN', 'Mod+KeyR', 'Mod+KeyQ', 'Mod+KeyL',
  'Mod+Shift+KeyT', 'Mod+Shift+KeyN', 'Mod+Shift+KeyW', 'Mod+Tab',
  'Ctrl+KeyT', 'Ctrl+KeyW', 'Ctrl+KeyN', 'Ctrl+KeyR',
  'Ctrl+Shift+KeyT', 'Ctrl+Shift+KeyN', 'Ctrl+Shift+KeyW', 'Ctrl+Tab',
  'Alt+F4', 'Alt+Tab', 'F5', 'F11', 'F12',
]);

export function detectMac() {
  if (typeof navigator === 'undefined') return false;
  const platform = String(navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || '');
  return /mac/i.test(platform);
}

function isFunctionKey(code) {
  return /^F([1-9]|1[0-2])$/.test(code);
}

function normalizeCode(rawCode, fallbackKey = '') {
  const code = String(rawCode || '').trim();
  if (/^Key[A-Z]$/.test(code) || /^Digit[0-9]$/.test(code) || isFunctionKey(code) || SPECIAL_CODE_LABELS[code]) {
    return code;
  }
  const key = String(fallbackKey || '').trim();
  if (/^[a-zA-Z]$/.test(key)) return `Key${key.toUpperCase()}`;
  if (/^[0-9]$/.test(key)) return `Digit${key}`;
  if (isFunctionKey(key.toUpperCase())) return key.toUpperCase();
  return '';
}

export function normalizeShortcutBinding(raw) {
  if (raw == null) return '';
  const str = String(raw).trim();
  if (!str) return '';
  const parts = str.split('+').map((s) => s.trim()).filter(Boolean);
  const mods = new Set();
  let code = '';
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === 'mod' || lower === '$mod' || lower === 'cmd' || lower === 'meta' || lower === 'command') mods.add('Mod');
    else if (lower === 'ctrl' || lower === 'control') mods.add('Ctrl');
    else if (lower === 'alt' || lower === 'option' || lower === 'opt') mods.add('Alt');
    else if (lower === 'shift') mods.add('Shift');
    else {
      const normalized = normalizeCode(part, part);
      if (!normalized) return '';
      code = normalized;
    }
  }
  if (!code) return '';
  return [...MODIFIER_ORDER.filter((m) => mods.has(m)), code].join('+');
}

function parseBinding(binding) {
  const normalized = normalizeShortcutBinding(binding);
  if (!normalized) return null;
  const parts = normalized.split('+');
  return { normalized, mods: new Set(parts.slice(0, -1)), code: parts[parts.length - 1] };
}

export function formatShortcut(binding, { isMac = detectMac() } = {}) {
  const parsed = parseBinding(binding);
  if (!parsed) return '';
  const labels = [];
  if (parsed.mods.has('Mod')) labels.push(isMac ? '⌘' : 'Ctrl');
  if (parsed.mods.has('Ctrl')) labels.push('Ctrl');
  if (parsed.mods.has('Alt')) labels.push(isMac ? '⌥' : 'Alt');
  if (parsed.mods.has('Shift')) labels.push(isMac ? '⇧' : 'Shift');
  let keyLabel = parsed.code;
  if (parsed.code.startsWith('Key')) keyLabel = parsed.code.slice(3);
  else if (parsed.code.startsWith('Digit')) keyLabel = parsed.code.slice(5);
  else if (SPECIAL_CODE_LABELS[parsed.code]) keyLabel = SPECIAL_CODE_LABELS[parsed.code];
  labels.push(keyLabel);
  return labels.join('+');
}

export function isBrowserReservedShortcut(binding) {
  const normalized = normalizeShortcutBinding(binding);
  return Boolean(normalized && RESERVED_BINDINGS.has(normalized));
}

export function isEditableTarget(el) {
  if (!el) return false;
  const tag = String(el.tagName || '').toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(el.isContentEditable);
}

export function isTerminalTarget(el) {
  if (!el || typeof el.closest !== 'function') return false;
  return Boolean(el.closest('.xterm, [data-terminal-surface="true"]'));
}

export function matchesShortcutEvent(event, binding) {
  if (!event || !binding) return false;
  const parsed = parseBinding(binding);
  if (!parsed) return false;
  const eventCode = normalizeCode(event.code, event.key);
  if (!eventCode || eventCode !== parsed.code) return false;
  if (Boolean(event.altKey) !== parsed.mods.has('Alt')) return false;
  if (Boolean(event.shiftKey) !== parsed.mods.has('Shift')) return false;
  if (parsed.mods.has('Mod')) {
    if (!(event.ctrlKey || event.metaKey)) return false;
  } else {
    if (Boolean(event.ctrlKey) !== parsed.mods.has('Ctrl')) return false;
    if (!parsed.mods.has('Ctrl') && event.metaKey) return false;
  }
  return true;
}

export function recordShortcutFromEvent(event, { isMac = detectMac() } = {}) {
  if (!event) return { pending: true };
  const rawCode = String(event.code || '').trim();
  const rawKey = String(event.key || '');
  if (MODIFIER_CODES.has(rawCode) || ['Shift', 'Control', 'Alt', 'Meta'].includes(rawKey)) {
    return { pending: true };
  }
  const hasMods = Boolean(event.ctrlKey || event.metaKey || event.altKey || event.shiftKey);
  if (!hasMods && (rawCode === 'Escape' || rawKey === 'Escape')) return { cancel: true };
  if (!hasMods && (rawCode === 'Backspace' || rawCode === 'Delete' || rawKey === 'Backspace' || rawKey === 'Delete')) {
    return { clear: true };
  }
  const code = normalizeCode(rawCode, rawKey);
  if (!code) return { error: '不支持该按键，请尝试字母、数字或功能键' };
  if (!Boolean(event.ctrlKey || event.metaKey || event.altKey) && !isFunctionKey(code)) {
    return { error: '请配合 Ctrl / Alt / Cmd 等修饰键使用（或单独使用 F1–F12）' };
  }
  const mods = [];
  if (isMac ? event.metaKey : event.ctrlKey) mods.push('Mod');
  if (isMac && event.ctrlKey) mods.push('Ctrl');
  if (!isMac && event.metaKey) mods.push('Mod');
  if (event.altKey) mods.push('Alt');
  if (event.shiftKey) mods.push('Shift');
  const binding = normalizeShortcutBinding([...MODIFIER_ORDER.filter((m) => mods.includes(m)), code].join('+'));
  if (!binding) return { error: '按键组合无效' };
  if (isBrowserReservedShortcut(binding)) {
    return { error: `${formatShortcut(binding, { isMac })} 为浏览器保留快捷键，可能无法覆盖` };
  }
  return { binding };
}
