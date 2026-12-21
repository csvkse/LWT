import { ref, nextTick } from 'vue';
import { Terminal } from 'xterm';
import { FitAddon } from '@xterm/addon-fit';
import { http } from '../api/client.js';
import { API } from '../config.js';
import { toast } from '../store/toast.js';
import { useTerminalKeyInput } from './useTerminalKeyInput.js';
import { TERMINAL_THEME } from '../utils/terminalTheme.js';
import {
  attachOsc52Handler,
  copyTextWithFallback,
  extractTerminalBufferText,
} from '../utils/terminalClipboard.js';

// Windows Terminal Campbell 高对比度配色（与主终端保持一致）
export const QUICK_COMMANDS = [
  { label: '系统概况', cmd: 'uname -a && uptime\n' },
  { label: '磁盘占用', cmd: 'df -h\n' },
  { label: '内存状态', cmd: 'free -h\n' },
  { label: '网络地址', cmd: 'ip a || ifconfig\n' },
  { label: 'Docker 容器', cmd: 'docker ps\n' },
  { label: '清屏', cmd: 'clear\n' },
];

const TERMINAL_SIZE = { minCols: 20, maxCols: 500, minRows: 8, maxRows: 200 };

/**
 * SSH 远程交互终端的会话生命周期与移动端输入（组合式函数）。
 *
 * 从 RemoteHostsView 抽离，使该视图保持在 FE-FILE-SIZE-LIMIT 的 2000 行上限内，
 * 并把 xterm 实例、WebSocket 与软键栏状态集中在一处管理。
 *
 * 返回的引用与函数直接供视图模板使用。
 */
export function useRemoteTerminalSession() {
  const showTerminalModal = ref(false);
  const terminalHost = ref(null);
  const terminalSessionId = ref(null);
  const terminalStatus = ref('connecting');
  const terminalError = ref('');
  const terminalContainer = ref(null);

  let termInstance = null;
  let fitAddonInstance = null;
  let wsInstance = null;
  let resizeObserverInstance = null;
  let osc52Disposable = null;
  let lastCols = 0;
  let lastRows = 0;

  const keyInput = useTerminalKeyInput({
    send: (sequence) => {
      if (!wsInstance || wsInstance.readyState !== WebSocket.OPEN) return false;
      wsInstance.send(sequence);
      return true;
    },
    getTerminal: () => termInstance,
    onBlocked: () => toast.info('终端未处于连接状态'),
  });

  function sendQuickCmd(cmd) {
    if (wsInstance && wsInstance.readyState === WebSocket.OPEN) {
      wsInstance.send(cmd);
      if (termInstance) termInstance.focus();
    } else {
      toast.info('终端未处于连接状态');
    }
  }

  function getBufferText() {
    return extractTerminalBufferText(termInstance);
  }

  async function copyTextFeedback(text) {
    if (!text) return false;
    const result = await copyTextWithFallback(text);
    if (result.ok) {
      toast.success('已复制');
      return true;
    }
    toast.error('复制失败，请打开文本视图长按复制');
    return false;
  }

  // 优先复制 xterm 选区（不立即清除选区），无选区时回退复制缓冲区尾部文本。
  async function copySelectionOrHint() {
    const term = termInstance;
    if (!term) {
      toast.info('终端尚未就绪');
      return false;
    }
    let text = '';
    if (typeof term.hasSelection === 'function' && term.hasSelection()) {
      text = term.getSelection() || '';
    }
    if (!text) text = getBufferText();
    if (!text) {
      toast.info('无可复制内容，请先选中终端文本');
      return false;
    }
    return copyTextFeedback(text);
  }

  // 安全尺寸夹取：cols 20..500、rows 8..200，仅在尺寸变化时执行 resize。
  function safeFit() {
    if (!fitAddonInstance || !termInstance || !terminalContainer.value) return null;
    const el = terminalContainer.value;
    if (!(el.clientWidth > 0) || !(el.clientHeight > 0)) return null;
    try {
      fitAddonInstance.fit();
    } catch {
      return null;
    }
    const cols = Math.min(TERMINAL_SIZE.maxCols, Math.max(TERMINAL_SIZE.minCols, Math.round(termInstance.cols || 0)));
    const rows = Math.min(TERMINAL_SIZE.maxRows, Math.max(TERMINAL_SIZE.minRows, Math.round(termInstance.rows || 0)));
    if (cols !== lastCols || rows !== lastRows) {
      lastCols = cols;
      lastRows = rows;
      if (cols !== termInstance.cols || rows !== termInstance.rows) {
        try { termInstance.resize(cols, rows); } catch { /* 终端可能已销毁 */ }
      }
    }
    return { cols, rows };
  }

  function cleanupTerminal() {
    if (resizeObserverInstance) {
      resizeObserverInstance.disconnect();
      resizeObserverInstance = null;
    }
    if (osc52Disposable) {
      try { osc52Disposable.dispose(); } catch { /* 已释放 */ }
      osc52Disposable = null;
    }
    if (wsInstance) {
      const ws = wsInstance;
      wsInstance = null;
      try { ws.close(); } catch { /* 已关闭 */ }
    }
    if (termInstance) {
      try { termInstance.dispose(); } catch { /* 已销毁 */ }
      termInstance = null;
    }
    fitAddonInstance = null;
    lastCols = 0;
    lastRows = 0;

    if (terminalHost.value && terminalSessionId.value) {
      const hid = terminalHost.value.id;
      const sid = terminalSessionId.value;
      http(API.remoteHosts.closeTerminalSession(hid, sid), { method: 'DELETE' }).catch(() => {});
    }
    terminalSessionId.value = null;
  }

  async function initTerminalSession() {
    cleanupTerminal();
    if (!terminalHost.value || !terminalContainer.value) return;

    try {
      termInstance = new Terminal({
        fontFamily: "'Cascadia Mono', 'SF Mono', 'Consolas', 'JetBrains Mono', monospace",
        fontSize: 13,
        lineHeight: 1.25,
        cursorBlink: true,
        cursorStyle: 'block',
        theme: TERMINAL_THEME,
        allowTransparency: false,
        convertEol: true,
      });

      fitAddonInstance = new FitAddon();
      termInstance.loadAddon(fitAddonInstance);
      termInstance.open(terminalContainer.value);
      safeFit();

      osc52Disposable = attachOsc52Handler(termInstance, {
        onCopied: () => toast.success('已复制'),
        onFailed: () => toast.warning('终端复制请求失败，可打开文本视图手动复制'),
      });

      termInstance.writeln('\x1b[36m>>> 正在建立安全远程终端会话 (' + terminalHost.value.host + ':' + terminalHost.value.port + ')...\x1b[0m');

      const sessionRes = await http(API.remoteHosts.terminalSession(terminalHost.value.id), {
        method: 'POST',
        body: {
          columns: termInstance.cols || 80,
          rows: termInstance.rows || 24,
        },
      });

      if (!sessionRes.ok || !sessionRes.data?.sessionId) {
        throw new Error(sessionRes.message || '创建终端会话失败');
      }

      terminalSessionId.value = sessionRes.data.sessionId;

      const wsUrl = API.remoteHosts.ws(terminalHost.value.id, terminalSessionId.value);
      const socket = new WebSocket(wsUrl);
      wsInstance = socket;

      socket.onopen = () => {
        if (wsInstance !== socket || !termInstance) return;
        terminalStatus.value = 'connected';
        terminalError.value = '';
        termInstance.writeln('\x1b[32m>>> 远程会话已就绪。\x1b[0m\r\n');
        termInstance.focus();
      };

      socket.onmessage = (event) => {
        if (wsInstance === socket && termInstance && event.data) {
          termInstance.write(event.data);
        }
      };

      socket.onerror = () => {
        if (wsInstance !== socket) return;
        terminalStatus.value = 'error';
        terminalError.value = 'WebSocket 终端流连接异常';
      };

      socket.onclose = (event) => {
        if (wsInstance !== socket) return;
        wsInstance = null;
        const failed = terminalStatus.value === 'error' || (typeof event?.code === 'number' && event.code !== 1000);
        const codeText = event?.code ? ` (${event.code}${event.reason ? ': ' + event.reason : ''})` : '';
        const summary = failed
          ? `远程终端连接异常断开${codeText}。`
          : '远程终端会话已断开连接。';
        if (failed) {
          terminalStatus.value = 'error';
          if (!terminalError.value) terminalError.value = summary;
        } else {
          terminalStatus.value = 'disconnected';
        }
        if (termInstance) {
          termInstance.writeln(`\r\n\x1b[${failed ? 31 : 33}m>>> ${summary}\x1b[0m`);
        }
      };

      termInstance.onData((data) => {
        if (wsInstance && wsInstance.readyState === WebSocket.OPEN) {
          wsInstance.send(keyInput.applyKeyModifiers(data));
        }
      });

      // 桌面端剪贴板：Ctrl/Cmd+C 复制选中（保留选区），Ctrl/Cmd+V 粘贴。
      // 移动端非安全上下文无 navigator.clipboard，由软键栏的复制/粘贴兜底。
      termInstance.attachCustomKeyEventHandler((event) => {
        const mod = event.ctrlKey || event.metaKey;
        const key = event.key ? event.key.toLowerCase() : '';

        if (mod && key === 'c') {
          if (termInstance.hasSelection()) {
            void copySelectionOrHint();
            event.preventDefault();
            return false;
          }
          return true;
        }

        if (mod && key === 'v') {
          event.preventDefault();
          if (navigator.clipboard) {
            navigator.clipboard.readText().then((text) => {
              if (text && wsInstance && wsInstance.readyState === WebSocket.OPEN) {
                wsInstance.send(text);
              }
            }).catch(() => {});
          }
          return false;
        }
        return true;
      });

      resizeObserverInstance = new ResizeObserver(() => {
        safeFit();
      });
      resizeObserverInstance.observe(terminalContainer.value);
    } catch (err) {
      terminalStatus.value = 'error';
      terminalError.value = err?.message || '初始化终端异常';
      if (termInstance) {
        termInstance.writeln('\r\n\x1b[31m>>> 错误: ' + terminalError.value + '\x1b[0m');
      }
    }
  }

  async function openTerminal(host) {
    terminalHost.value = host;
    terminalStatus.value = 'connecting';
    terminalError.value = '';
    showTerminalModal.value = true;
    await nextTick();
    await initTerminalSession();
    // 软键盘遮挡高度写入 CSS 变量；关闭弹窗时解绑。
    keyInput.attachKeyboardInset();
  }

  function closeTerminalModal() {
    cleanupTerminal();
    keyInput.detachKeyboardInset();
    showTerminalModal.value = false;
    terminalHost.value = null;
  }

  async function reconnectTerminal() {
    await initTerminalSession();
  }

  function disposeTerminal() {
    cleanupTerminal();
    keyInput.detachKeyboardInset();
  }

  // KeepAlive 失活：断开 WS 并销毁 xterm，避免后台保持远程会话与监听
  function suspendTerminal() {
    if (!showTerminalModal.value) return;
    cleanupTerminal();
    keyInput.detachKeyboardInset();
    if (terminalStatus.value === 'connected' || terminalStatus.value === 'connecting') {
      terminalStatus.value = 'disconnected';
    }
  }

  // KeepAlive 重新激活：若终端弹窗仍处于打开状态，重建会话并恢复软键栏监听
  async function resumeTerminal() {
    if (!showTerminalModal.value || !terminalHost.value || terminalSessionId.value) return;
    terminalStatus.value = 'connecting';
    await nextTick();
    await initTerminalSession();
    keyInput.attachKeyboardInset();
  }

  return {
    showTerminalModal,
    terminalHost,
    terminalSessionId,
    terminalStatus,
    terminalError,
    terminalContainer,
    openTerminal,
    closeTerminalModal,
    reconnectTerminal,
    sendQuickCmd,
    disposeTerminal,
    suspendTerminal,
    resumeTerminal,
    QUICK_COMMANDS,
    copySelectionOrHint,
    getBufferText,
    // 移动端软键栏
    keyModifiers: keyInput.modifiers,
    showKeyBar: keyInput.showKeyBar,
    toggleKeyModifier: keyInput.toggleModifier,
    applicationCursorKeysActive: keyInput.applicationCursorKeysActive,
    sendKeySequence: (sequence) => keyInput.sendKey(sequence),
    pasteToTerminal: (text) => keyInput.paste(text),
  };
}
