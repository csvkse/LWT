import { ref, nextTick } from 'vue';
import { Terminal } from 'xterm';
import { FitAddon } from '@xterm/addon-fit';
import { http } from '../api/client.js';
import { API } from '../config.js';
import { toast } from '../store/toast.js';
import { useTerminalKeyInput } from './useTerminalKeyInput.js';
import { useRemoteTerminalTransport } from './useRemoteTerminalTransport.js';
import { useRemoteTerminalSearch } from './useRemoteTerminalSearch.js';
import { TERMINAL_THEME } from '../utils/terminalTheme.js';
import { clampTerminalSize } from '../utils/remoteTerminalProtocol.js';
import {
  attachOsc52Handler,
  copyTextWithFallback,
  extractTerminalBufferText,
} from '../utils/terminalClipboard.js';

export const QUICK_COMMANDS = [
  { label: '系统概况', cmd: 'uname -a && uptime\n' },
  { label: '磁盘占用', cmd: 'df -h\n' },
  { label: '内存状态', cmd: 'free -h\n' },
  { label: '网络地址', cmd: 'ip a || ifconfig\n' },
  { label: 'Docker 容器', cmd: 'docker ps\n' },
  { label: '清屏', cmd: 'clear\n' },
];

export function useRemoteTerminalSession() {
  const showTerminalModal = ref(false);
  const terminalHost = ref(null);
  const terminalSessionId = ref(null);
  const terminalStatus = ref('connecting');
  const terminalError = ref('');
  const terminalContainer = ref(null);

  let termInstance = null;
  let fitAddonInstance = null;
  let resizeObserverInstance = null;
  let osc52Disposable = null;
  let lastCols = 0;
  let lastRows = 0;

  const transport = useRemoteTerminalTransport({
    openSession: async () => {
      const res = await http(API.remoteHosts.terminalSession(terminalHost.value.id), {
        method: 'POST',
        body: { columns: termInstance?.cols || 80, rows: termInstance?.rows || 24 },
      });
      if (!res.ok || !res.data?.sessionId) {
        throw new Error(res.message || '创建终端会话失败');
      }
      const sid = res.data.sessionId;
      terminalSessionId.value = sid;
      const url = API.remoteHosts.wsV2
        ? API.remoteHosts.wsV2(terminalHost.value.id, sid)
        : API.remoteHosts.ws(terminalHost.value.id, sid);
      return {
        sessionId: sid,
        wsUrl: url,
        onOpen: () => {
          terminalError.value = '';
          termInstance?.writeln('\x1b[32m>>> 远程会话已就绪。\x1b[0m\r\n');
          termInstance?.focus();
          safeFit();
        },
      };
    },
    closeSession: (sid) => {
      if (!terminalHost.value) return;
      http(API.remoteHosts.closeTerminalSession(terminalHost.value.id, sid), { method: 'DELETE' }).catch(() => {});
      if (terminalSessionId.value === sid) terminalSessionId.value = null;
    },
    onOutput: (data) => {
      if (termInstance && data) termInstance.write(data);
    },
    onStatus: (status) => {
      terminalStatus.value = status;
    },
    onError: (message) => {
      terminalStatus.value = 'error';
      terminalError.value = message;
      termInstance?.writeln(`\r\n\x1b[31m>>> 错误: ${message}\x1b[0m`);
    },
    onClosed: ({ code, summary }) => {
      if (code !== 1000) {
        terminalStatus.value = 'error';
        terminalError.value = terminalError.value || summary;
      } else if (terminalStatus.value !== 'disconnected') {
        terminalStatus.value = 'disconnected';
      }
      termInstance?.writeln(`\r\n\x1b[${code === 1000 ? 33 : 31}m>>> ${summary}\x1b[0m`);
    },
  });

  const search = useRemoteTerminalSearch(() => termInstance);

  const keyInput = useTerminalKeyInput({
    send: (sequence) => transport.sendInput(sequence),
    getTerminal: () => termInstance,
    onBlocked: () => toast.info('终端未处于连接状态'),
  });

  function sendQuickCmd(cmd) {
    if (transport.sendInput(cmd)) {
      termInstance?.focus();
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

  // 安全尺寸夹取：cols 20..500、rows 8..200，变化时经传输层节流下发 resize 帧。
  function safeFit() {
    if (!fitAddonInstance || !termInstance || !terminalContainer.value) return null;
    const el = terminalContainer.value;
    if (!(el.clientWidth > 0) || !(el.clientHeight > 0)) return null;
    try {
      fitAddonInstance.fit();
    } catch {
      return null;
    }
    const { cols, rows } = clampTerminalSize(termInstance.cols || 80, termInstance.rows || 24);
    if (cols !== lastCols || rows !== lastRows) {
      lastCols = cols;
      lastRows = rows;
      if (cols !== termInstance.cols || rows !== termInstance.rows) {
        try { termInstance.resize(cols, rows); } catch { /* 终端可能已销毁 */ }
      }
    }
    transport.sendResize(cols, rows);
    return { cols, rows };
  }

  function cleanupTerminal() {
    search.reset();
    if (resizeObserverInstance) {
      resizeObserverInstance.disconnect();
      resizeObserverInstance = null;
    }
    if (osc52Disposable) {
      try { osc52Disposable.dispose(); } catch { /* 已释放 */ }
      osc52Disposable = null;
    }
    transport.disconnect();
    if (termInstance) {
      try { termInstance.dispose(); } catch { /* 已销毁 */ }
      termInstance = null;
    }
    fitAddonInstance = null;
    lastCols = 0;
    lastRows = 0;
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

      termInstance.onData((data) => {
        transport.sendInput(keyInput.applyKeyModifiers(data));
      });

      termInstance.attachCustomKeyEventHandler((event) => {
        const mod = event.ctrlKey || event.metaKey;
        const key = event.key ? event.key.toLowerCase() : '';

        if (mod && key === 'f') {
          event.preventDefault();
          search.openSearch();
          return false;
        }

        if (mod && key === 'c') {
          if (termInstance?.hasSelection()) {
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
              if (text) transport.sendInput(text);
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

      await transport.connect();
    } catch (err) {
      transport.disconnect();
      terminalStatus.value = 'error';
      terminalError.value = err?.message || '初始化终端异常';
      termInstance?.writeln('\r\n\x1b[31m>>> 错误: ' + terminalError.value + '\x1b[0m');
    }
  }

  async function openTerminal(host) {
    terminalHost.value = host;
    terminalStatus.value = 'connecting';
    terminalError.value = '';
    showTerminalModal.value = true;
    await nextTick();
    await initTerminalSession();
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

  function suspendTerminal() {
    if (!showTerminalModal.value) return;
    cleanupTerminal();
    keyInput.detachKeyboardInset();
    if (terminalStatus.value === 'connected' || terminalStatus.value === 'connecting') {
      terminalStatus.value = 'disconnected';
    }
  }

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
    keyModifiers: keyInput.modifiers,
    showKeyBar: keyInput.showKeyBar,
    toggleKeyModifier: keyInput.toggleModifier,
    applicationCursorKeysActive: keyInput.applicationCursorKeysActive,
    sendKeySequence: (sequence) => keyInput.sendKey(sequence),
    pasteToTerminal: (text) => keyInput.paste(text),
    latencyState: transport.latencyState,
    latencyMs: transport.latencyMs,
    reconnectPending: transport.reconnectPending,
    reconnectCountdown: transport.reconnectCountdown,
    autoReconnect: transport.autoReconnect,
    reconnectNow: transport.reconnectNow,
    cancelReconnect: transport.cancelReconnect,
    searchOpen: search.searchOpen,
    searchQuery: search.searchQuery,
    searchCaseSensitive: search.searchCaseSensitive,
    searchMatches: search.searchMatches,
    searchActiveIndex: search.searchActiveIndex,
    openSearch: search.openSearch,
    closeSearch: search.closeSearch,
    setSearchQuery: search.setQuery,
    setSearchCaseSensitive: search.setCaseSensitive,
    stepSearch: search.step,
  };
}
