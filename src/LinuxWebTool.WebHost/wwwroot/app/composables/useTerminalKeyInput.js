import { reactive, ref } from 'vue';
import { applyModifiers, shouldConsumeModifiers } from '../utils/terminalKeys.js';
import { attachKeyboardInset as attachViewportInset } from '../utils/visualViewport.js';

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
 * - 软键盘遮挡高度与可视化视口写入 CSS 变量 --kb-inset / --vv-height / --kb-visible-top。
 *
 * @param {object} options
 * @param {(sequence: string) => boolean} options.send 发送普通按键序列，返回是否已送达
 * @param {() => object|null} options.getTerminal 返回当前 xterm 实例
 * @param {() => void} [options.onBlocked] 终端未连接时的提示回调
 * @param {(metrics: { inset: number, height: number, offsetTop: number }) => void} [options.onViewportChange] 视口变化回调
 */
export function useTerminalKeyInput({ send, getTerminal, onBlocked, onViewportChange }) {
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
    if (shouldConsumeModifiers(modifiers, data, mapped)) resetModifiers();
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

  function clearViewportVars() {
    try {
      const style = typeof document !== 'undefined' ? document.documentElement?.style : null;
      if (!style || typeof style.removeProperty !== 'function') return;
      style.removeProperty('--kb-inset');
      style.removeProperty('--vv-height');
      style.removeProperty('--kb-visible-top');
    } catch { /* 无文档环境 */ }
  }

  function attachKeyboardInset(viewportCallback) {
    detachKeyboardInset();
    const callback = typeof viewportCallback === 'function' ? viewportCallback : onViewportChange;
    const target = typeof document !== 'undefined' ? document.documentElement : null;
    stopKeyboardObserver = attachViewportInset(target, {
      onChange: typeof callback === 'function' ? callback : undefined,
    });
  }

  function detachKeyboardInset() {
    if (stopKeyboardObserver) {
      stopKeyboardObserver();
      stopKeyboardObserver = null;
    }
    clearViewportVars();
  }

  return {
    modifiers,
    showKeyBar,
    applyKeyModifiers,
    toggleModifier,
    resetModifiers,
    applicationCursorKeysActive,
    sendKey,
    paste,
    attachKeyboardInset,
    detachKeyboardInset,
  };
}
