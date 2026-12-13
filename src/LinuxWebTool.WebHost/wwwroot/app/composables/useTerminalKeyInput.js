import { reactive, ref } from 'vue';
import { applyModifiers } from '../utils/terminalKeys.js';
import { observeKeyboardInset } from '../utils/visualViewport.js';

/** 触屏设备判定：粗指针或无 hover 能力时展示软键栏。 */
export function isCoarsePointer() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(pointer: coarse)').matches || window.matchMedia('(hover: none)').matches;
  } catch { return false; }
}

/**
 * 移动端终端软键栏输入状态机（供 TerminalView 与 RemoteHostsView 共用）。
 *
 * - 修饰键为一次性语义：组合生效后立即清零，避免污染后续输入；
 * - DECCKM 在按键瞬间经 getTerminal() 实时读取，vim/tmux 切换程序后立即生效；
 * - 软键盘遮挡高度写入 CSS 变量 --kb-inset，由 .terminal-keybar 消费。
 *
 * @param {object} options
 * @param {(sequence: string) => boolean} options.send 发送普通按键序列，返回是否已送达
 * @param {() => object|null} options.getTerminal 返回当前 xterm 实例
 * @param {() => void} [options.onBlocked] 终端未连接时的提示回调
 */
export function useTerminalKeyInput({ send, getTerminal, onBlocked }) {
  const modifiers = reactive({ ctrl: false, alt: false, shift: false });
  const showKeyBar = ref(isCoarsePointer());
  let stopKeyboardObserver = null;

  function resetModifiers() {
    modifiers.ctrl = false;
    modifiers.alt = false;
    modifiers.shift = false;
  }

  /** 包装 term.onData：让软键盘打出的字符参与 Ctrl/Alt/Shift 组合。 */
  function applyKeyModifiers(data) {
    if (!(modifiers.ctrl || modifiers.alt || modifiers.shift)) return data;
    const mapped = applyModifiers(data, modifiers);
    if (mapped !== data) resetModifiers();
    return mapped;
  }

  function toggleModifier(name) {
    if (!name || !(name in modifiers)) return;
    const next = !modifiers[name];
    resetModifiers();
    modifiers[name] = next;
  }

  function applicationCursorKeysActive() {
    try { return Boolean(getTerminal()?.modes?.applicationCursorKeysMode); } catch { return false; }
  }

  function sendKey(sequence) {
    if (!sequence) return;
    const delivered = send(sequence);
    if (delivered === false) {
      if (typeof onBlocked === 'function') onBlocked();
      return;
    }
    resetModifiers();
    try { getTerminal()?.focus(); } catch { /* 终端可能已销毁 */ }
  }

  function paste(text) {
    if (!text) return;
    const terminal = getTerminal();
    if (!terminal) return;
    resetModifiers();
    // term.paste 走 bracketed paste，vim 中不会触发自动缩进连锁。
    try { terminal.paste(text); terminal.focus(); } catch { /* 终端可能已销毁 */ }
  }

  function attachKeyboardInset() {
    detachKeyboardInset();
    stopKeyboardObserver = observeKeyboardInset((inset) => {
      try { document.documentElement.style.setProperty('--kb-inset', `${inset}px`); } catch { /* 无文档环境 */ }
    });
  }

  function detachKeyboardInset() {
    if (stopKeyboardObserver) { stopKeyboardObserver(); stopKeyboardObserver = null; }
    try { document.documentElement.style.setProperty('--kb-inset', '0px'); } catch { /* 无文档环境 */ }
  }

  return {
    modifiers,
    showKeyBar,
    applyKeyModifiers,
    toggleModifier,
    applicationCursorKeysActive,
    sendKey,
    paste,
    attachKeyboardInset,
    detachKeyboardInset,
  };
}
