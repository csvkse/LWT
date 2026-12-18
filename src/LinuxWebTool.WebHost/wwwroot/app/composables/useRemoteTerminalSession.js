import { ref, nextTick } from 'vue';
import { Terminal } from 'xterm';
import { FitAddon } from '@xterm/addon-fit';
import { http } from '../api/client.js';
import { API } from '../config.js';
import { auth } from '../store/auth.js';
import { toast } from '../store/toast.js';
import { useTerminalKeyInput } from './useTerminalKeyInput.js';
import { TERMINAL_THEME } from '../utils/terminalTheme.js';

// Windows Terminal Campbell 高对比度配色（与主终端保持一致）
export const QUICK_COMMANDS = [
  { label: '系统概况', cmd: 'uname -a && uptime\n' },
  { label: '磁盘占用', cmd: 'df -h\n' },
  { label: '内存状态', cmd: 'free -h\n' },
  { label: '网络地址', cmd: 'ip a || ifconfig\n' },
  { label: 'Docker 容器', cmd: 'docker ps\n' },
  { label: '清屏', cmd: 'clear\n' },
];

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

  function cleanupTerminal() {
    if (resizeObserverInstance) {
      resizeObserverInstance.disconnect();
      resizeObserverInstance = null;
    }
    if (wsInstance) {
      try { wsInstance.close(); } catch { /* 已关闭 */ }
      wsInstance = null;
    }
    if (termInstance) {
      try { termInstance.dispose(); } catch { /* 已销毁 */ }
      termInstance = null;
    }
    fitAddonInstance = null;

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
      fitAddonInstance.fit();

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

      const wsUrl = API.remoteHosts.ws(terminalHost.value.id, terminalSessionId.value, auth.token);
      wsInstance = new WebSocket(wsUrl);

      wsInstance.onopen = () => {
        terminalStatus.value = 'connected';
        termInstance.writeln('\x1b[32m>>> 远程会话已就绪。\x1b[0m\r\n');
        termInstance.focus();
      };

      wsInstance.onmessage = (event) => {
        if (termInstance && event.data) {
          termInstance.write(event.data);
        }
      };

      wsInstance.onerror = () => {
        terminalStatus.value = 'error';
        terminalError.value = 'WebSocket 终端流连接异常';
        if (termInstance) {
          termInstance.writeln('\r\n\x1b[31m>>> 终端网络通道发生异常。\x1b[0m');
        }
      };

      wsInstance.onclose = () => {
        terminalStatus.value = 'disconnected';
        if (termInstance) {
          termInstance.writeln('\r\n\x1b[33m>>> 远程终端会话已断开连接。\x1b[0m');
        }
      };

      termInstance.onData((data) => {
        if (wsInstance && wsInstance.readyState === WebSocket.OPEN) {
          wsInstance.send(keyInput.applyKeyModifiers(data));
        }
      });

      // 桌面端剪贴板：Ctrl/Cmd+C 复制选中，Ctrl/Cmd+V 粘贴。
      // 移动端非安全上下文无 navigator.clipboard，由软键栏的粘贴兜底。
      termInstance.attachCustomKeyEventHandler((event) => {
        const mod = event.ctrlKey || event.metaKey;
        const key = event.key ? event.key.toLowerCase() : '';

        if (mod && key === 'c') {
          if (termInstance.hasSelection()) {
            const selectedText = termInstance.getSelection();
            if (navigator.clipboard && selectedText) {
              navigator.clipboard.writeText(selectedText).catch(() => {});
            }
            termInstance.clearSelection();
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
        if (fitAddonInstance && termInstance && terminalContainer.value?.clientWidth > 0) {
          try {
            fitAddonInstance.fit();
          } catch { /* 隐藏时无尺寸 */ }
        }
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
    // 移动端软键栏
    keyModifiers: keyInput.modifiers,
    showKeyBar: keyInput.showKeyBar,
    toggleKeyModifier: keyInput.toggleModifier,
    applicationCursorKeysActive: keyInput.applicationCursorKeysActive,
    sendKeySequence: (sequence) => keyInput.sendKey(sequence),
    pasteToTerminal: (text) => keyInput.paste(text),
  };
}
