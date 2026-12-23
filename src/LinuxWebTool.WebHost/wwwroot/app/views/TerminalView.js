import { defineComponent, ref, computed, nextTick, onMounted, onBeforeUnmount, onActivated, onDeactivated, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { Terminal } from 'xterm';
import { FitAddon } from '@xterm/addon-fit';
import { http, readTerminalTabs, saveTerminalTabs, readTerminalLastSequence, saveTerminalLastSequence, clearTerminalLastSequence } from '../api/client.js';
import { API } from '../config.js';
import { toast } from '../store/toast.js';
import { auth } from '../store/auth.js';
import { openConfirm } from '../store/modal.js';
import TerminalKeyBar from '../components/TerminalKeyBar.js';
import { useTerminalKeyInput } from '../composables/useTerminalKeyInput.js';
import { TERMINAL_THEME } from '../utils/terminalTheme.js';
import { attachOsc52Handler, copyTextWithFallback, extractTerminalBufferText } from '../utils/terminalClipboard.js';
import { createSessionListCache, createTerminalSessionsPoller } from '../utils/terminalSessionsPoller.js';
import { normalizeTerminalTarget, normalizeTerminalPath, sanitizeRestoredTerminalDirectory, planTerminalOpen } from '../utils/terminalLocation.js';
import { setTerminalLocation } from '../store/terminalLocation.js';
import AppIcon from '../components/AppIcon.js';
import TerminalSearchBar from '../components/TerminalSearchBar.js';
import TerminalHostTools from '../components/TerminalHostTools.js';
import { searchTerminalBuffer, stepMatchIndex, revealTerminalMatch, clearTerminalSearchSelection } from '../utils/terminalSearch.js';
import { createLatencyProbe, latencyLevel, latencyBadgeClass, formatLatencyMs } from '../utils/terminalLatency.js';

// 交互式输入提示匹配模式（参考 AITool）
const PROMPT_PATTERNS = [
  /press enter/i, /press return/i, /press any key/i, /hit enter/i,
  /\[y\/n\]/i, /\(y\/n\)/i, /\[yes\/no\]/i, /\(yes\/no\)/i, /\by\/n\b/i, /yes\/no/i,
  /password:/i, /passphrase:/i, /token:/i, /continue\?/i, /proceed\?/i,
  /confirm/i, /overwrite/i, /are you sure/i, /select (an option|a number)/i,
  /按(回车|任意键|回车键)/i, /请输入/i, /请选择/i, /是否/i, /确认/i, /继续/i, /密码/i, /口令/i,
];

function detectAwaitingInput(term) {
  if (!term || !term.buffer || !term.buffer.active) return { awaiting: false, hint: '' };
  const buffer = term.buffer.active;
  const length = buffer.length;
  if (length === 0) return { awaiting: false, hint: '' };

  if (buffer.cursorY !== length - 1) return { awaiting: false, hint: '' };

  const line = buffer.getLine(length - 1);
  if (!line) return { awaiting: false, hint: '' };

  const text = line.translateToString(true).trimEnd();
  if (!text || text.length >= term.cols - 1) return { awaiting: false, hint: '' };

  for (const pattern of PROMPT_PATTERNS) {
    if (pattern.test(text)) {
      return { awaiting: true, hint: text };
    }
  }

  return { awaiting: false, hint: '' };
}

const TERMINAL_SIZE = { minCols: 20, maxCols: 500, minRows: 8, maxRows: 200, minHeight: 60 };
const clampTerminalSize = (value, min, max) => Math.min(max, Math.max(min, Math.round(Number(value) || 0)));
const normalizeTerminalSize = (cols, rows) => ({
  cols: clampTerminalSize(cols, TERMINAL_SIZE.minCols, TERMINAL_SIZE.maxCols),
  rows: clampTerminalSize(rows, TERMINAL_SIZE.minRows, TERMINAL_SIZE.maxRows),
});
const WS_CLOSE_HINTS = {
  4401: '登录已失效，请重新登录',
  4404: '终端会话不存在或已结束，可新建会话',
  4409: '终端会话正被其他窗口占用，可尝试接管控制',
  4410: '终端进程已结束，可新建会话',
  4411: '终端会话已被其他窗口接管',
  1000: '终端会话已正常关闭',
  1001: '终端服务已重启或连接已离开',
  1006: '网络连接中断',
  1011: '终端服务内部异常',
  1012: '终端服务正在重启',
  1013: '终端服务暂时不可用',
  4403: '无权限访问该终端会话',
  4408: '终端连接超时',
  4429: '终端会话或连接数已达上限',
};
function describeTerminalClose(code, reason) {
  const hint = WS_CLOSE_HINTS[code] || (code >= 4000 ? `终端连接被拒绝（${code}）` : '网络连接已断开');
  return reason && code >= 4400 ? `${hint}（${reason}）` : hint;
}
const STOP_RETRY_CLOSE_CODES = new Set([4401, 4404, 4410, 4411]);
const MAX_RECONNECT_RETRIES = 3;

const isWindowsClient = typeof navigator !== 'undefined' && (/win/i.test(navigator.platform || '') || /windows/i.test(navigator.userAgent || ''));

const LINUX_COMMANDS = [
  { label: '进程 (top)', cmd: 'top\n' },
  { label: '磁盘 (df -h)', cmd: 'df -h\n' },
  { label: '内存 (free -h)', cmd: 'free -h\n' },
  { label: '容器 (docker ps)', cmd: 'docker ps\n' },
  { label: '网络 (ip a)', cmd: 'ip a\n' },
];

const WINDOWS_COMMANDS = [
  { label: '进程 (Get-Process)', cmd: 'Get-Process | Select-Object -First 15\r' },
  { label: '文件目录 (dir)', cmd: 'dir\r' },
  { label: '驱动磁盘 (Get-PSDrive)', cmd: 'Get-PSDrive -PSProvider FileSystem\r' },
  { label: '网络配置 (ipconfig)', cmd: 'ipconfig\r' },
  { label: '环境变量 (env:)', cmd: 'Get-ChildItem env:\r' },
];

export default defineComponent({
  name: 'TerminalView',
  components: { AppIcon, TerminalKeyBar, TerminalSearchBar, TerminalHostTools },
  setup() {
    const route = useRoute();
    const router = useRouter();
    const requestedDirectory = () => typeof route.query.cwd === 'string' ? route.query.cwd : undefined;
    const directoryRequest = () => typeof route.query.open === 'string' ? route.query.open : requestedDirectory();
    const requestedExec = () => typeof route.query.exec === 'string' ? route.query.exec : undefined;
    const requestedTarget = () => typeof route.query.target === 'string' && route.query.target ? route.query.target : (typeof route.query.mode === 'string' && route.query.mode ? route.query.mode : 'container');
    const requestedName = () => typeof route.query.name === 'string' ? route.query.name : '';
    function formatTabTitle(target, name, index) {
      if (target === 'host') return `[宿主] 终端 ${index}`;
      if (target?.startsWith('docker:')) {
        const cName = name || target.slice(7, 19);
        return `[容器: ${cName}] 终端`;
      }
      return `终端 ${index}`;
    }
    const initialTabId = 'tab-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    const isFullscreen = ref(false);
    const showMobileTools = ref(false);
    const editingSessionId = ref(null);
    const terminalHost = ref(null);
    const showTextView = ref(false);
    const textViewText = ref('');
    const textViewArea = ref(null);
    const showSearch = ref(false);
    const searchQuery = ref('');
    const searchCaseSensitive = ref(false);
    const searchMatches = ref([]);
    const searchActiveIndex = ref(-1);
    const searchBarRef = ref(null);
    const showHostTools = ref(false);
    const latencySnapshot = ref({ state: 'idle', latencyMs: null });

    const latencyLevelValue = computed(() => latencyLevel(latencySnapshot.value.latencyMs));
    const latencyText = computed(() => formatLatencyMs(latencySnapshot.value.latencyMs));

    const latencyProbe = createLatencyProbe({
      send: (payload) => {
        const runtime = tabRuntimes.get(activeTabId.value);
        if (!runtime?.ws || runtime.ws.readyState !== WebSocket.OPEN) return false;
        try {
          runtime.ws.send(JSON.stringify(payload));
          return true;
        } catch { return false; }
      },
      onUpdate: (snapshot) => { latencySnapshot.value = snapshot; },
    });

    function syncLatencyProbe() {
      const runtime = tabRuntimes.get(activeTabId.value);
      const visible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
      if (pageActive && visible && runtime?.ws?.readyState === WebSocket.OPEN) latencyProbe.start();
      else latencyProbe.stop();
    }

    function currentTerminal() {
      return tabRuntimes.get(activeTabId.value)?.term || null;
    }

    function recomputeTerminalSearch({ reveal = true } = {}) {
      const term = currentTerminal();
      if (!term || !searchQuery.value) {
        searchMatches.value = [];
        searchActiveIndex.value = -1;
        if (term) clearTerminalSearchSelection(term);
        return;
      }
      const matches = searchTerminalBuffer(term, searchQuery.value, { caseSensitive: searchCaseSensitive.value });
      searchMatches.value = matches;
      if (!matches.length) {
        searchActiveIndex.value = -1;
        clearTerminalSearchSelection(term);
        return;
      }
      if (searchActiveIndex.value < 0 || searchActiveIndex.value >= matches.length) searchActiveIndex.value = 0;
      if (reveal) revealTerminalMatch(term, matches[searchActiveIndex.value], term.rows || 24);
    }

    function openTerminalSearch() {
      showSearch.value = true;
      nextTick(() => {
        searchBarRef.value?.focus?.();
        recomputeTerminalSearch();
      });
    }

    function closeTerminalSearch() {
      showSearch.value = false;
      searchMatches.value = [];
      searchActiveIndex.value = -1;
      const term = currentTerminal();
      clearTerminalSearchSelection(term);
      try { term?.focus?.(); } catch { /* ignore */ }
    }

    function stepTerminalSearch(backward = false) {
      if (!searchMatches.value.length) {
        recomputeTerminalSearch();
        return;
      }
      searchActiveIndex.value = stepMatchIndex(searchActiveIndex.value, searchMatches.value.length, backward);
      const term = currentTerminal();
      revealTerminalMatch(term, searchMatches.value[searchActiveIndex.value], term?.rows || 24);
    }

    function setSearchCaseSensitive(value) {
      searchCaseSensitive.value = Boolean(value);
      searchActiveIndex.value = 0;
      recomputeTerminalSearch();
    }

    watch(searchQuery, () => {
      searchActiveIndex.value = 0;
      recomputeTerminalSearch();
    });

    function startRename(session) {
      if (!session?.sessionId) return;
      renameDrafts[session.sessionId] = renameDrafts[session.sessionId] || session.name || session.sessionId;
      editingSessionId.value = session.sessionId;
    }

    async function commitRename(session) {
      await renameSession(session);
      editingSessionId.value = null;
    }

    function formatShortTime(ts) {
      if (!ts) return '未输入';
      const d = new Date(ts);
      if (Number.isNaN(d.getTime())) return '—';
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
    }
    const activeCommandSet = ref(isWindowsClient ? 'windows' : 'linux');
    const tabs = ref([
      {
        id: initialTabId,
        title: formatTabTitle(normalizeTerminalTarget(requestedTarget()), requestedName(), 1),
        target: normalizeTerminalTarget(requestedTarget()),
        initialCommand: requestedExec(),
        sessionId: '',
        isConnected: false,
        awaitingInput: null,
        workingDirectory: normalizeTerminalPath(requestedDirectory()),
        directoryRequest: directoryRequest(),
      },
    ]);
    const activeTabId = ref(initialTabId);
    const backgroundSessions = ref([]);
    const showBackground = ref(false);
    const listBusy = ref(false);
    const listError = ref('');
    const capabilities = ref(null);
    const supportBusy = ref(false);
    const supportCheckedAt = ref('');
    const supportError = ref('');
    const isPrivilegedContainer = ref(false);
    const sessionBusy = ref(false);
    const renameDrafts = ref({});
    let disposed = false;
    let pageActive = false;
    let mountedOnce = false;
    const sessionsCache = createSessionListCache({
      loader: () => http(API.terminal.sessions, { method: 'GET' }),
      ttlMs: 3000,
    });

    async function refreshSessions(force = false) {
      if (disposed) return undefined;
      listBusy.value = true;
      try {
        const result = await sessionsCache.get({ force });
        if (disposed) return result;
        if (result.ok && Array.isArray(result.data)) {
          backgroundSessions.value = result.data;
          for (const session of result.data) renameDrafts.value[session.sessionId] ??= session.name;
          for (const tab of tabs.value) {
            const session = result.data.find(s => s.sessionId === tab.sessionId);
            tab.currentWorkingDirectory = session?.workingDirectory;
          }
          syncTerminalLocation();
          listError.value = '';
        } else listError.value = result.message || '会话列表加载失败';
        return result;
      } finally { listBusy.value = false; }
    }

    const sessionsPoller = createTerminalSessionsPoller({
      load: () => refreshSessions(false),
      intervalMs: 5000,
      maxIntervalMs: 30000,
    });

    function syncSessionsAfterEvent() {
      sessionsCache.invalidate();
      if (pageActive) refreshSessions(true);
    }

    function rememberTabs() { saveTerminalTabs(tabs.value); }

    async function refreshSupport(notify = false) {
      if (supportBusy.value || disposed) return;
      supportBusy.value = true;
      supportError.value = '';
      try {
        const [support, envRes] = await Promise.all([
          http(API.terminal.support, { method: 'GET' }),
          http(API.services.environment, { method: 'GET' }).catch(() => null),
        ]);
        if (envRes && envRes.ok && envRes.data) {
          isPrivilegedContainer.value = envRes.data.isPrivilegedContainer === true;
        }
        if (support.ok) {
          capabilities.value = support.data;
          activeCommandSet.value = support.data.platform === 'Windows' ? 'windows' : 'linux';
          supportCheckedAt.value = new Date().toLocaleTimeString();
          if (notify) {
            const message = `环境检测完成：${support.data.platform} · ${support.data.nativePty ? '支持原生 PTY' : '未检测到原生 PTY，当前使用管道模式'}`;
            if (support.data.nativePty) toast.success(message);
            else toast.info(message);
          }
        } else {
          supportError.value = support.message || '环境检测失败，请重试';
        }
      } catch {
        supportError.value = '环境检测失败，请重试';
        if (notify) toast.error(supportError.value);
      } finally { supportBusy.value = false; }
    }

    async function openCurrentDirectory() {
      const id = activeTab.value?.sessionId;
      if (!id) return;
      const details = await http(API.terminal.session(id), { method: 'GET' });
      const path = details.data?.workingDirectory;
      if (!details.ok) return;
      if (!path) { toast.info('当前目录尚未确认，请等待本地 shell 返回提示符'); return; }
      const target = normalizeTerminalTarget(activeTab.value?.target || details.data?.target || 'container');
      const result = await http(API.files.list, { method: 'GET', params: { path, target } });
      if (result.ok) {
        const query = { path: result.data.path, target };
        if (route.query?.embed === '1') query.embed = '1';
        router.push({ path: '/files', query });
      }
      else toast.error(result.message || '目录无法访问');
    }

    async function renameSession(session) {
      if (sessionBusy.value) return;
      sessionBusy.value = true;
      try {
        const name = renameDrafts.value[session.sessionId]?.trim();
        const result = await http(API.terminal.session(session.sessionId), { method: 'PATCH', body: { name } });
        if (result.ok) {
          const tab = tabs.value.find(t => t.sessionId === session.sessionId);
          if (tab) tab.title = name;
          rememberTabs();
          await refreshSessions(true);
        }
      } finally { sessionBusy.value = false; }
    }
    function sendInput(runtime, data) {
      if (runtime?.ws?.readyState === WebSocket.OPEN) runtime.ws.send(JSON.stringify({ type: 'input', data }));
    }

    // 保存终端运行时的非响应式对象
    // tabRuntimes: Map<string, { term, fitAddon, ws, sessionId, containerEl, resizeObserver, awaitingTimer }>
    const tabRuntimes = new Map();

    function scheduleSaveSequence(runtime) {
      if (!runtime?.sessionId) return;
      if (runtime.seqSaveTimer) clearTimeout(runtime.seqSaveTimer);
      runtime.seqSaveTimer = setTimeout(() => {
        runtime.seqSaveTimer = null;
        if (runtime.sessionId) saveTerminalLastSequence(runtime.sessionId, runtime.lastSequence);
      }, 500);
    }

    function sendSafeResize(runtime) {
      if (!runtime?.ws || runtime.ws.readyState !== WebSocket.OPEN) return;
      if (runtime.containerEl && runtime.containerEl.clientHeight < TERMINAL_SIZE.minHeight) return;
      const { cols, rows } = normalizeTerminalSize(runtime.term.cols, runtime.term.rows);
      if (cols === runtime.lastCols && rows === runtime.lastRows) return;
      runtime.lastCols = cols;
      runtime.lastRows = rows;
      runtime.ws.send(JSON.stringify({ type: 'resize', cols, rows }));
    }

    function scheduleViewportFit() {
      const runtime = tabRuntimes.get(activeTabId.value);
      if (!runtime) return;
      if (runtime.viewportFitTimer) clearTimeout(runtime.viewportFitTimer);
      runtime.viewportFitTimer = setTimeout(() => {
        runtime.viewportFitTimer = null;
        if (!tabRuntimes.has(runtime.tabId)) return;
        try { runtime.fitAddon.fit(); } catch { /* Ignore fit during terminal disposal. */ }
        sendSafeResize(runtime);
      }, 150);
    }

    async function copyTextToClipboard(text) {
      const value = text == null ? '' : String(text);
      if (!value) return false;
      const result = await copyTextWithFallback(value);
      if (result.ok) {
        toast.success('已复制');
        return true;
      }
      toast.error('复制失败，请打开文本视图长按复制');
      return false;
    }

    function openTextView() {
      const runtime = tabRuntimes.get(activeTabId.value);
      textViewText.value = extractTerminalBufferText(runtime?.term);
      showTextView.value = true;
    }

    function closeTextView() {
      showTextView.value = false;
    }

    async function copyAllTextView() {
      await copyTextToClipboard(textViewText.value);
    }

    function selectAllTextView() {
      nextTick(() => {
        const el = textViewArea.value;
        if (!el) return;
        try {
          el.focus();
          el.select?.();
          el.setSelectionRange?.(0, el.value.length);
        } catch { /* Ignore selection errors. */ }
      });
    }

    function handleKeyBarCopy() {
      const runtime = tabRuntimes.get(activeTabId.value);
      const term = runtime?.term;
      if (term && term.hasSelection()) {
        const selected = term.getSelection();
        if (selected) {
          void copyTextToClipboard(selected);
          return;
        }
      }
      openTextView();
    }

    function takeOverControl() {
      const runtime = tabRuntimes.get(activeTabId.value);
      const tab = activeTab.value;
      if (!runtime) return;
      runtime.takeoverRequested = true;
      runtime.isReadOnly = false;
      if (tab) tab.isReadOnly = false;
      runtime.retries = 0;
      initTabSession(activeTabId.value);
    }

    // 移动端软键栏：修饰键状态、DECCKM 实时判定与软键盘遮挡联动
    const {
      modifiers: keyModifiers,
      showKeyBar,
      applyKeyModifiers,
      toggleModifier: toggleKeyModifier,
      applicationCursorKeysActive,
      sendKey: sendKeySequence,
      paste: pasteToTerminal,
      attachKeyboardInset,
      detachKeyboardInset,
      resetModifiers,
    } = useTerminalKeyInput({
      send: (sequence) => {
        const runtime = tabRuntimes.get(activeTabId.value);
        if (!runtime?.ws || runtime.ws.readyState !== WebSocket.OPEN) return false;
        sendInput(runtime, sequence);
        return true;
      },
      getTerminal: () => tabRuntimes.get(activeTabId.value)?.term || null,
      onBlocked: () => toast.warning('当前终端未连接，无法发送按键'),
      onViewportChange: () => scheduleViewportFit(),
    });

    const activeTab = computed(() => {
      return tabs.value.find((t) => t.id === activeTabId.value) || tabs.value[0];
    });

    function syncTerminalLocation() {
      const tab = activeTab.value;
      if (!tab) return;
      const dir = normalizeTerminalPath(tab.currentWorkingDirectory || tab.workingDirectory);
      if (!dir) return;
      setTerminalLocation({ path: dir, target: normalizeTerminalTarget(tab.target) });
    }

    watch(
      () => {
        const tab = activeTab.value;
        if (!tab) return '';
        return `${normalizeTerminalTarget(tab.target)}|${normalizeTerminalPath(tab.currentWorkingDirectory || tab.workingDirectory)}`;
      },
      (value) => { if (value) syncTerminalLocation(); },
      { immediate: true },
    );

    const displayedCommands = computed(() => {
      return activeCommandSet.value === 'windows' ? WINDOWS_COMMANDS : LINUX_COMMANDS;
    });

    function createTabRuntime(tabId) {
      if (tabRuntimes.has(tabId)) return tabRuntimes.get(tabId);

      const containerEl = document.createElement('div');
      containerEl.className = 'terminal-xterm-host';
      containerEl.style.display = tabId === activeTabId.value ? 'block' : 'none';

      const term = new Terminal({
        fontFamily: "'Cascadia Mono', 'SF Mono', 'Consolas', 'JetBrains Mono', monospace",
        fontSize: 13,
        lineHeight: 1.25,
        cursorBlink: true,
        cursorStyle: 'block',
        theme: TERMINAL_THEME,
        allowTransparency: false,
        convertEol: true,
      });

      const fitAddon = new FitAddon();
      term.loadAddon(fitAddon);

      // 智能剪贴板 Ctrl+C / Ctrl+V 处理（参考 AITool）
      term.attachCustomKeyEventHandler((event) => {
        const mod = event.ctrlKey || event.metaKey;
        const key = event.key ? event.key.toLowerCase() : '';

        if (mod && key === 'f') {
          event.preventDefault();
          openTerminalSearch();
          return false;
        }

        if (key === 'escape' && showSearch.value) {
          event.preventDefault();
          closeTerminalSearch();
          return false;
        }

        if (mod && key === 'c') {
          if (term.hasSelection()) {
            const selectedText = term.getSelection();
            event.preventDefault();
            void copyTextToClipboard(selectedText);
            return false;
          }
          return true; // 无选中时透传为 SIGINT 中断信号
        }

        if (mod && key === 'v') {
          event.preventDefault();
          if (navigator.clipboard) {
            navigator.clipboard.readText().then((text) => {
              if (text) term.paste(text);
            }).catch(() => {});
          }
          return false;
        }

        return true;
      });

      const runtime = {
        tabId,
        term,
        fitAddon,
        ws: null,
        sessionId: '',
        containerEl,
        resizeObserver: null,
        resizeTimer: null,
        awaitingTimer: null,
        viewportFitTimer: null,
        seqSaveTimer: null,
        isConnecting: false,
        isExited: false,
        isReadOnly: false,
        takeoverRequested: false,
        hadSocketError: false,
        connectionEpoch: 0,
        lastSequence: 0,
        retries: 0,
        reconnectTimer: null,
        reconnectCountdownTimer: null,
        lastCols: 0,
        lastRows: 0,
        osc52Disposable: null,
      };

      runtime.osc52Disposable = attachOsc52Handler(term, {
        onCopied: () => toast.success('已复制'),
        onFailed: () => toast.warning('终端复制请求失败，可打开文本视图手动复制'),
      });

      // 单例绑定用户键盘输入，避免重连时重复注册导致按键重复发送
      term.onData((dataChunk) => {
        if (runtime.ws && runtime.ws.readyState === WebSocket.OPEN) {
          sendInput(runtime, applyKeyModifiers(dataChunk));
        }
      });

      tabRuntimes.set(tabId, runtime);
      return runtime;
    }

    function isCompactTerminalViewport() {
      if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
      return window.matchMedia('(max-width: 767px)').matches;
    }

    async function initTabSession(tabId) {
      const runtime = createTabRuntime(tabId);
      const tab = tabs.value.find((t) => t.id === tabId);
      if (!tab) return;
      if (runtime.isConnecting) return;
      runtime.isConnecting = true;
      const epoch = ++runtime.connectionEpoch;

      try {
        if (runtime.ws) {
          const previous = runtime.ws;
          runtime.ws = null;
          if (previous.readyState !== WebSocket.CLOSED) await new Promise(resolve => {
            const timeout = setTimeout(resolve, 2000);
            previous.addEventListener('close', () => { clearTimeout(timeout); resolve(); }, { once: true });
            try { previous.close(); } catch { clearTimeout(timeout); resolve(); }
          });
        }
        if (runtime.reconnectTimer) clearTimeout(runtime.reconnectTimer);
        if (runtime.reconnectCountdownTimer) { clearInterval(runtime.reconnectCountdownTimer); runtime.reconnectCountdownTimer = null; }
        tab.reconnectIn = 0;
        runtime.sessionId ||= tab.sessionId;

        tab.isConnected = false;
        tab.awaitingInput = null;
        if (!isCompactTerminalViewport()) {
          runtime.term.writeln('\x1b[38;2;56;189;248m[正在连接后台终端...]\x1b[0m');
        }

        try { runtime.fitAddon.fit(); } catch { /* ignore before layout */ }
        const cols = runtime.term.cols > 0 ? runtime.term.cols : (isCompactTerminalViewport() ? 48 : (isFullscreen.value ? 120 : 90));
        const rows = runtime.term.rows > 0 ? runtime.term.rows : (isFullscreen.value ? 36 : 28);

        let res;
        let createdNew = false;
        if (runtime.sessionId) {
          res = await http(API.terminal.session(runtime.sessionId), { method: 'GET' });
          if (!res.ok && (res.status === 404 || !res.data)) {
            // 历史会话失效（服务已重启或后台闲置超时清理），自动清空失效 ID 并降级创建全新终端会话
            runtime.sessionId = '';
            tab.sessionId = '';
            runtime.term.writeln('\x1b[90m[历史会话已结束或服务已重启，正在为您自动创建新终端...]\x1b[0m');
            const fallbackDir = sanitizeRestoredTerminalDirectory(tab.workingDirectory, tab.target) || undefined;
            tab.workingDirectory = fallbackDir;
            res = await http(API.terminal.sessions, {
              method: 'POST',
              body: { columns: cols, rows, workingDirectory: fallbackDir, target: tab.target || "container" },
            });
            createdNew = true;
            if (!res.ok && res.status === 400 && fallbackDir) {
              tab.workingDirectory = undefined;
              res = await http(API.terminal.sessions, {
                method: 'POST',
                body: { columns: cols, rows, target: tab.target || "container" },
              });
            }
          }
        } else {
          const requestedDir = sanitizeRestoredTerminalDirectory(tab.workingDirectory, tab.target) || undefined;
          tab.workingDirectory = requestedDir;
          res = await http(API.terminal.sessions, {
            method: 'POST',
            body: { columns: cols, rows, workingDirectory: requestedDir, target: tab.target || "container" },
          });
          createdNew = true;
        }

        if (disposed || !tabRuntimes.has(tabId) || runtime.connectionEpoch !== epoch) return;
        if (!res.ok || !res.data) {
          runtime.retries = MAX_RECONNECT_RETRIES;
          throw new Error(res.message || '终端会话创建失败，请稍后重试');
        }

        const data = res.data;
        if (data.state === 'Exited') {
          runtime.retries = MAX_RECONNECT_RETRIES;
          runtime.isExited = true;
          runtime.term.writeln(`\r\n\x1b[90m[终端进程已结束，退出码：${data.exitCode ?? 0}]\x1b[0m`);
          tab.isConnected = false;
          syncSessionsAfterEvent();
          return;
        }
        const sessionId = data?.sessionId || data?.SessionId;
        if (!sessionId) {
          throw new Error('未获取到有效的终端会话 ID，请确认服务已更新');
        }

        runtime.sessionId = sessionId;
        tab.sessionId = sessionId;
        tab.workingDirectory = data.workingDirectory;
        if (createdNew) {
          runtime.lastSequence = 0;
          runtime.lastCols = 0;
          runtime.lastRows = 0;
        } else {
          const savedSequence = readTerminalLastSequence(sessionId);
          if (savedSequence > runtime.lastSequence) runtime.lastSequence = savedSequence;
        }

        rememberTabs();
        const ticketResponse = await http(API.terminal.attachment(runtime.sessionId), { method: 'POST' });
        if (disposed || !tabRuntimes.has(tabId) || runtime.connectionEpoch !== epoch) return;
        if (!ticketResponse.ok || !ticketResponse.data?.ticket) throw new Error(ticketResponse.message || '无法取得连接凭据');
        await new Promise(resolve => runtime.term.write('', resolve));
        if (disposed || !tabRuntimes.has(tabId) || runtime.connectionEpoch !== epoch) return;

        const overlay = route.query?.overlay === '1';
        const readOnly = overlay && !runtime.takeoverRequested;
        let wsUrl = API.terminal.ws(runtime.sessionId, ticketResponse.data.ticket, runtime.lastSequence);
        const wsParams = [];
        if (!createdNew && !readOnly) wsParams.push('takeover=1');
        if (readOnly) wsParams.push('readonly=1');
        if (wsParams.length) wsUrl += (wsUrl.includes('?') ? '&' : '?') + wsParams.join('&');
        runtime.isReadOnly = readOnly;
        tab.isReadOnly = readOnly;

        const ws = new WebSocket(wsUrl);
        runtime.ws = ws;
        runtime.hadSocketError = false;

        ws.onopen = () => {
          if (runtime.connectionEpoch !== epoch || runtime.ws !== ws) return;
          tab.isConnected = true;
          runtime.retries = 0;
          tab.reconnectIn = 0;
          if (runtime.reconnectCountdownTimer) { clearInterval(runtime.reconnectCountdownTimer); runtime.reconnectCountdownTimer = null; }
          if (!isCompactTerminalViewport()) {
            runtime.term.writeln('\x1b[38;2;16;185;129m[终端已连接成功]\x1b[0m');
            if (data.workingDirectory) {
              runtime.term.writeln(`\x1b[90m[工作目录: ${data.workingDirectory}]\x1b[0m\r\n`);
            }
          }
          nextTick(() => {
            if (runtime.connectionEpoch !== epoch || runtime.ws !== ws) return;
            try { runtime.fitAddon.fit(); } catch { /* The terminal can be hidden during navigation. */ }
            sendSafeResize(runtime);
            runtime.term.focus();
            if (tab.initialCommand) {
              const cmdToRun = tab.initialCommand;
              tab.initialCommand = null;
              setTimeout(() => {
                if (runtime.connectionEpoch !== epoch || runtime.ws !== ws) return;
                sendInput(runtime, cmdToRun + '\r');
              }, 400);
            }
          });
          syncLatencyProbe();
          if (showSearch.value) recomputeTerminalSearch();
          syncSessionsAfterEvent();
        };

        ws.onmessage = (event) => {
          if (runtime.connectionEpoch !== epoch || runtime.ws !== ws) return;
          let frame;
          try { frame = JSON.parse(event.data); } catch { return; }
          if (frame.type === 'pong') {
            latencyProbe.handlePong(frame);
            return;
          }
          if (frame.truncated) runtime.term.writeln('\r\n\x1b[33m[较早的输出已截断，全屏程序可能需要重新绘制]\x1b[0m');
          if (typeof frame.data === 'string' && frame.sequence > runtime.lastSequence) {
            runtime.term.write(frame.data, () => {
              if (runtime.connectionEpoch !== epoch) return;
              runtime.lastSequence = frame.sequence;
              scheduleSaveSequence(runtime);
            });
          }

          // 防抖检测交互式提示输入（如确认、密码、[y/n]等）
          if (runtime.awaitingTimer) clearTimeout(runtime.awaitingTimer);
          runtime.awaitingTimer = setTimeout(() => {
            const { awaiting, hint } = detectAwaitingInput(runtime.term);
            tab.awaitingInput = awaiting ? hint : null;
          }, 200);
        };

        ws.onerror = () => {
          if (runtime.connectionEpoch !== epoch || runtime.ws !== ws) return;
          runtime.hadSocketError = true;
          tab.isConnected = false;
          tab.awaitingInput = null;
        };

        ws.onclose = (ev) => {
          if (runtime.connectionEpoch !== epoch || runtime.ws !== ws) return;
          tab.isConnected = false;
          tab.awaitingInput = null;
          latencyProbe.stop();
          if (runtime.sessionId && runtime.lastSequence > 0) {
            saveTerminalLastSequence(runtime.sessionId, runtime.lastSequence);
          }
          runtime.term.writeln(`\r\n\x1b[38;2;244;63;94m[${describeTerminalClose(ev.code, ev.reason)}]\x1b[0m`);
          syncSessionsAfterEvent();
          const refused = STOP_RETRY_CLOSE_CODES.has(ev.code) || (runtime.isReadOnly && ev.code >= 4400);
          if (!disposed && !runtime.isExited && !refused && runtime.retries < MAX_RECONNECT_RETRIES && tabRuntimes.has(tabId)) {
            const attempt = runtime.retries;
            runtime.retries += 1;
            const delay = 1000 * (2 ** attempt);
            const seconds = Math.max(1, Math.ceil(delay / 1000));
            tab.reconnectIn = seconds;
            runtime.term.writeln(`\x1b[90m[将在 ${seconds} 秒后自动重连（第 ${attempt + 1}/${MAX_RECONNECT_RETRIES} 次）...]\x1b[0m`);
            const tick = setInterval(() => {
              tab.reconnectIn = Math.max(0, (tab.reconnectIn || 0) - 1);
            }, 1000);
            runtime.reconnectCountdownTimer = tick;
            runtime.reconnectTimer = setTimeout(() => {
              if (runtime.reconnectCountdownTimer) { clearInterval(runtime.reconnectCountdownTimer); runtime.reconnectCountdownTimer = null; }
              if (runtime.reconnectTimer) { clearTimeout(runtime.reconnectTimer); runtime.reconnectTimer = null; }
              tab.reconnectIn = 0;
              initTabSession(tabId);
            }, delay);
          } else if (!disposed && !runtime.isExited && !refused) {
            runtime.term.writeln('\x1b[90m[自动重连已达上限，请点击「重连」或「新建」]\x1b[0m');
          }
        };
      } catch (err) {
        if (disposed || !tabRuntimes.has(tabId) || runtime.connectionEpoch !== epoch) return;
        tab.isConnected = false;
        tab.awaitingInput = null;
        runtime.term.writeln(`\x1b[38;2;244;63;94m[会话建立失败: ${err.message}]\x1b[0m`);
        toast.error(`终端初始化失败: ${err.message}`);
      } finally {
        if (runtime.connectionEpoch === epoch) runtime.isConnecting = false;
      }
    }

    function mountTab(tabId) {
      if (!terminalHost.value) return;
      const runtime = createTabRuntime(tabId);

      if (!terminalHost.value.contains(runtime.containerEl)) {
        terminalHost.value.appendChild(runtime.containerEl);
        runtime.term.open(runtime.containerEl);

        runtime.resizeObserver = new ResizeObserver(() => {
          if (runtime.containerEl.clientWidth === 0 || runtime.containerEl.clientHeight === 0) return;
          if (runtime.resizeTimer) clearTimeout(runtime.resizeTimer);
          runtime.resizeTimer = setTimeout(() => {
            try {
              runtime.fitAddon.fit();
              sendSafeResize(runtime);
            } catch { /* Ignore resize during terminal disposal. */ }
          }, 80);
        });
        runtime.resizeObserver.observe(runtime.containerEl);
      }

      for (const [id, rt] of tabRuntimes.entries()) {
        rt.containerEl.style.display = id === tabId ? 'block' : 'none';
      }

      nextTick(() => {
        try { runtime.fitAddon.fit(); } catch { /* A hidden tab has no measurable dimensions. */ }
        runtime.term.focus();
      });

      if (!runtime.ws || runtime.ws.readyState === WebSocket.CLOSED) {
        initTabSession(tabId);
      }
    }

    function switchTab(tabId) {
      resetModifiers();
      activeTabId.value = tabId;
      mountTab(tabId);
      syncLatencyProbe();
      if (showSearch.value) recomputeTerminalSearch();
    }

    function addTab(workingDirectory, target = 'container', initialCommand = null, name = '') {
      const nextNum = tabs.value.length + 1;
      const newId = `tab-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const normalizedTarget = normalizeTerminalTarget(target);
      const normalizedDir = normalizeTerminalPath(workingDirectory);
      tabs.value.push({
        id: newId,
        title: formatTabTitle(normalizedTarget, name, nextNum),
        target: normalizedTarget,
        initialCommand,
        sessionId: '',
        isConnected: false,
        awaitingInput: null,
        workingDirectory: normalizedDir || undefined,
        directoryRequest: workingDirectory === undefined ? undefined : directoryRequest(),
      });
      switchTab(newId);
    }

    function closeTab(tabId, event) {
      if (event) event.stopPropagation();
      const index = tabs.value.findIndex((t) => t.id === tabId);
      if (index === -1) return;

      const runtime = tabRuntimes.get(tabId);
      if (runtime) {
        tabRuntimes.delete(tabId);
        runtime.connectionEpoch += 1;
        if (runtime.reconnectTimer) clearTimeout(runtime.reconnectTimer);
        if (runtime.reconnectCountdownTimer) { clearInterval(runtime.reconnectCountdownTimer); runtime.reconnectCountdownTimer = null; }
        if (runtime.awaitingTimer) clearTimeout(runtime.awaitingTimer);
        if (runtime.resizeTimer) clearTimeout(runtime.resizeTimer);
        if (runtime.viewportFitTimer) clearTimeout(runtime.viewportFitTimer);
        if (runtime.seqSaveTimer) clearTimeout(runtime.seqSaveTimer);
        if (runtime.ws) {
          try { runtime.ws.close(); } catch { /* Detach is idempotent. */ }
        }
        if (runtime.osc52Disposable) {
          try { runtime.osc52Disposable.dispose(); } catch { /* OSC handler may already be disposed. */ }
          runtime.osc52Disposable = null;
        }
        if (runtime.resizeObserver) {
          runtime.resizeObserver.disconnect();
        }
        try { runtime.term.dispose(); } catch { /* The terminal may already be disposed. */ }
        if (runtime.containerEl && runtime.containerEl.parentElement) {
          runtime.containerEl.parentElement.removeChild(runtime.containerEl);
        }
        if (runtime.sessionId) clearTerminalLastSequence(runtime.sessionId);
      }

      tabs.value.splice(index, 1);
      rememberTabs();

      if (tabs.value.length === 0) {
        activeTabId.value = '';
      } else if (activeTabId.value === tabId) {
        const nextActive = tabs.value[Math.max(0, index - 1)];
        switchTab(nextActive.id);
      }
    }

    function sendCtrlC() {
      const runtime = tabRuntimes.get(activeTabId.value);
      if (!runtime || !runtime.ws || runtime.ws.readyState !== WebSocket.OPEN) return;
      sendInput(runtime, '\x03');
    }

    function clearOutput() {
      const runtime = tabRuntimes.get(activeTabId.value);
      if (!runtime || !runtime.term) return;
      runtime.term.clear();
      runtime.term.focus();
    }

    function reconnectCurrent() {
      const runtime = tabRuntimes.get(activeTabId.value);
      const tab = tabs.value.find(t => t.id === activeTabId.value);
      if (runtime) {
        if (runtime.isConnecting) return;
        runtime.retries = 0;
        if (runtime.isExited) {
          runtime.isExited = false;
          runtime.sessionId = '';
          if (tab) tab.sessionId = '';
        }
      }
      initTabSession(activeTabId.value);
    }

    function focusCurrentTerm() {
      const runtime = tabRuntimes.get(activeTabId.value);
      if (runtime && runtime.term) {
        runtime.term.focus();
      }
    }

    function toggleFullscreen() {
      isFullscreen.value = !isFullscreen.value;
      nextTick(() => {
        const runtime = tabRuntimes.get(activeTabId.value);
        if (runtime) {
          try {
            runtime.fitAddon.fit();
            sendSafeResize(runtime);
          } catch { /* Ignore resize during fullscreen transitions. */ }
          runtime.term.focus();
        }
      });
    }

    function runQuickCommand(cmd) {
      const runtime = tabRuntimes.get(activeTabId.value);
      if (!runtime || !runtime.ws || runtime.ws.readyState !== WebSocket.OPEN) {
        toast.warning('当前终端未连接，无法执行快捷命令');
        return;
      }
      sendInput(runtime, cmd);
      runtime.term.focus();
    }

    function toggleCommandSet() {
      activeCommandSet.value = activeCommandSet.value === 'windows' ? 'linux' : 'windows';
    }

    function attachBackground(session) {
      const normalizedTarget = normalizeTerminalTarget(session.target);
      const normalizedDir = normalizeTerminalPath(session.workingDirectory || session.initialWorkingDirectory);
      const existing = tabs.value.find(t => t.sessionId === session.sessionId);
      if (existing) {
        existing.target = normalizedTarget;
        switchTab(existing.id);
        return;
      }
      const id = 'tab-' + session.sessionId;
      tabs.value.push({
        id,
        title: session.name || formatTabTitle(normalizedTarget, '', tabs.value.length + 1),
        sessionId: session.sessionId,
        target: normalizedTarget,
        workingDirectory: normalizedDir || undefined,
        currentWorkingDirectory: normalizedDir || undefined,
        isConnected: false,
        awaitingInput: null,
      });
      rememberTabs();
      switchTab(id);
    }

    async function changeSessionDirectory(sessionId, workingDirectory, target) {
      const res = await http(API.terminal.changeDirectory(sessionId), {
        method: 'POST',
        body: { workingDirectory: normalizeTerminalPath(workingDirectory), target: normalizeTerminalTarget(target) },
      });
      if (res.ok) return { ok: true };
      // 409 表示会话忙碌/目标不匹配/已退出：由调用方降级为新开标签
      if (res.status === 409) return { ok: false, busy: true };
      toast.error(res.message || '切换终端目录失败');
      return { ok: false, busy: false };
    }

    function applyDirectoryToTab(tab, dir, target, requestToken) {
      if (!tab) return;
      const normalizedDir = normalizeTerminalPath(dir);
      tab.target = normalizeTerminalTarget(target);
      tab.workingDirectory = normalizedDir || tab.workingDirectory;
      tab.currentWorkingDirectory = normalizedDir || tab.currentWorkingDirectory;
      if (requestToken !== undefined) tab.directoryRequest = requestToken;
      rememberTabs();
      syncTerminalLocation();
    }

    async function openInTerminal(dir, target, { forceNew = false, initialCommand = null, name = '' } = {}) {
      const normalizedTarget = normalizeTerminalTarget(target);
      const normalizedDir = normalizeTerminalPath(dir);
      const hasDir = normalizedDir.length > 0;
      const plan = planTerminalOpen({
        dir: hasDir ? normalizedDir : undefined,
        target: normalizedTarget,
        tabs: tabs.value,
        backgroundSessions: backgroundSessions.value,
        forceNew: forceNew || Boolean(initialCommand),
      });

      if (plan.type === 'reuse-tab') {
        const tab = tabs.value.find(t => t.id === plan.tabId);
        if (tab) {
          applyDirectoryToTab(tab, hasDir ? normalizedDir : (tab.currentWorkingDirectory || tab.workingDirectory), normalizedTarget, hasDir ? directoryRequest() : undefined);
          switchTab(tab.id);
          return 'reused';
        }
      }
      if (plan.type === 'attach-session') {
        attachBackground(plan.session);
        const tab = tabs.value.find(t => t.sessionId === plan.session.sessionId);
        applyDirectoryToTab(tab, normalizedDir, normalizedTarget, directoryRequest());
        return 'reused';
      }
      if (plan.type === 'change-directory') {
        const changed = await changeSessionDirectory(plan.sessionId, normalizedDir, normalizedTarget);
        if (changed.ok) {
          if (plan.tabId) {
            const tab = tabs.value.find(t => t.id === plan.tabId);
            applyDirectoryToTab(tab, normalizedDir, normalizedTarget, directoryRequest());
            if (tab) switchTab(tab.id);
          } else {
            attachBackground(plan.session || { sessionId: plan.sessionId, target: normalizedTarget, workingDirectory: normalizedDir });
            const tab = tabs.value.find(t => t.sessionId === plan.sessionId);
            applyDirectoryToTab(tab, normalizedDir, normalizedTarget, directoryRequest());
          }
          return 'changed';
        }
        // 忙碌或失败：继续降级新建标签
      }
      addTab(hasDir ? normalizedDir : undefined, normalizedTarget, initialCommand, name);
      return 'created';
    }

    function endSession(sessionId, tabId) {
      openConfirm({ title: '结束终端', message: '将终止这个终端及其中的任务，是否继续？', confirmText: '结束会话', danger: true,
        onConfirm: async () => {
          const result = await http(API.terminal.session(sessionId), { method: 'DELETE' });
          if (result.ok || result.status === 404) {
            const tab = tabs.value.find(t => t.sessionId === sessionId);
            if (tab) closeTab(tabId || tab.id);
            await refreshSessions(true);
          }
        },
      });
    }

    async function retainSession(session) {
      if (sessionBusy.value) return;
      sessionBusy.value = true;
      try {
        const result = await http(API.terminal.session(session.sessionId), { method: 'PATCH', body: { keepAlive: !session.keepAlive } });
        if (result.ok) await refreshSessions(true);
      } finally { sessionBusy.value = false; }
    }

    function stateText(state) {
      return { RunningAttached: '已连接', RunningDetached: '后台运行', Exited: '已退出' }[state] || state;
    }

    function hasTerminalRouteIntent() {
      return requestedDirectory() !== undefined
        || typeof route.query.open === 'string'
        || requestedExec() !== undefined
        || normalizeTerminalTarget(requestedTarget()) !== 'container'
        || route.query.forceNew === '1';
    }

    let intentInFlight = false;
    let lastHandledRouteIntentKey = '';
    async function handleTerminalRouteIntent() {
      if (route.path !== '/terminal') return;
      if (!hasTerminalRouteIntent()) return;
      const intentKey = [
        route.path,
        requestedDirectory() ?? '',
        typeof route.query.open === 'string' ? route.query.open : '',
        requestedExec() ?? '',
        normalizeTerminalTarget(requestedTarget()),
        route.query.forceNew === '1' ? '1' : '0',
      ].join('|');
      if (intentInFlight && intentKey === lastHandledRouteIntentKey) return;
      if (intentKey && intentKey === lastHandledRouteIntentKey && typeof route.query.open === 'string' && route.query.open) return;
      intentInFlight = true;
      lastHandledRouteIntentKey = intentKey;
      try {
        const exec = requestedExec();
        await openInTerminal(requestedDirectory(), requestedTarget(), {
          forceNew: route.query.forceNew === '1' || exec !== undefined,
          initialCommand: exec ?? null,
          name: requestedName(),
        });
      } finally {
        intentInFlight = false;
      }
    }

    function handleVisibilityChange() {
      if (typeof document === 'undefined') return;
      if (document.visibilityState === 'visible') {
        resetModifiers();
        syncLatencyProbe();
        const runtime = tabRuntimes.get(activeTabId.value);
        const tab = activeTab.value;
        if (!runtime || !tab) return;
        if (!runtime.isConnecting && !runtime.isExited && (!runtime.ws || runtime.ws.readyState === WebSocket.CLOSED)) {
          runtime.retries = 0;
          initTabSession(activeTabId.value);
        }
      } else {
        resetModifiers();
        latencyProbe.stop();
      }
    }

    function handleWindowBlur() {
      resetModifiers();
    }

    onMounted(async () => {
      pageActive = true;
      mountedOnce = true;
      const intent = hasTerminalRouteIntent();
      const saved = readTerminalTabs().map(t => ({
        ...t,
        target: normalizeTerminalTarget(t.target),
        workingDirectory: sanitizeRestoredTerminalDirectory(t.workingDirectory, t.target) || undefined,
        isConnected: false,
        awaitingInput: null,
      }));
      if (saved.length) {
        tabs.value = saved;
        activeTabId.value = saved[0].id;
        if (!intent) mountTab(activeTabId.value);
      } else if (!intent) {
        mountTab(activeTabId.value);
      } else {
        tabs.value = [];
        activeTabId.value = '';
      }
      await refreshSessions(true);
      await refreshSupport();
      if (!disposed) sessionsPoller.start();
      // 软键盘遮挡高度写入 CSS 变量，供 .terminal-keybar 定位；组件卸载时自动解绑。
      attachKeyboardInset();
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', handleVisibilityChange);
      if (typeof window !== 'undefined') window.addEventListener('blur', handleWindowBlur);
      if (intent) await handleTerminalRouteIntent();
    });

    watch(
      () => [route.path, route.query.cwd, route.query.open, route.query.exec, route.query.target, route.query.forceNew],
      () => {
        if (route.path !== '/terminal' || !pageActive) return;
        void handleTerminalRouteIntent();
      },
    );

    onActivated(() => {
      if (!mountedOnce || pageActive) return;
      pageActive = true;
      sessionsPoller.setRouteActive(true);
      syncLatencyProbe();
      void handleTerminalRouteIntent();
      nextTick(() => {
        const runtime = tabRuntimes.get(activeTabId.value);
        if (!runtime) return;
        try { runtime.fitAddon.fit(); } catch { /* The terminal can be hidden during navigation. */ }
      });
    });

    onDeactivated(() => {
      pageActive = false;
      sessionsPoller.setRouteActive(false);
      latencyProbe.stop();
    });

    onBeforeUnmount(() => {
      disposed = true;
      pageActive = false;
      resetModifiers();
      rememberTabs();
      sessionsPoller.dispose();
      latencyProbe.dispose();
      detachKeyboardInset();
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (typeof window !== 'undefined') window.removeEventListener('blur', handleWindowBlur);
      for (const [, runtime] of tabRuntimes.entries()) {
        runtime.connectionEpoch += 1;
        if (runtime.reconnectTimer) clearTimeout(runtime.reconnectTimer);
        if (runtime.reconnectCountdownTimer) { clearInterval(runtime.reconnectCountdownTimer); runtime.reconnectCountdownTimer = null; }
        if (runtime.awaitingTimer) clearTimeout(runtime.awaitingTimer);
        if (runtime.viewportFitTimer) clearTimeout(runtime.viewportFitTimer);
        if (runtime.seqSaveTimer) clearTimeout(runtime.seqSaveTimer);
        if (runtime.ws) {
          try { runtime.ws.close(); } catch { /* The socket may already be closed. */ }
        }
        if (runtime.osc52Disposable) {
          try { runtime.osc52Disposable.dispose(); } catch { /* OSC handler may already be disposed. */ }
          runtime.osc52Disposable = null;
        }
        if (runtime.resizeObserver) {
          runtime.resizeObserver.disconnect();
        }
        try { runtime.term.dispose(); } catch { /* Navigation can race terminal disposal. */ }
      }
      tabRuntimes.clear();
    });

    return {
      isFullscreen,
      showMobileTools,
      editingSessionId,
      startRename,
      commitRename,
      formatShortTime,
      terminalHost,
      tabs,
      activeTabId,
      activeTab,
      activeCommandSet,
      displayedCommands,
      switchTab,
      addTab,
      openInTerminal,
      closeTab,
      sendCtrlC,
      clearOutput,
      reconnectCurrent,
      focusCurrentTerm,
      toggleFullscreen,
      runQuickCommand,
      toggleCommandSet,
      backgroundSessions, showBackground, listBusy, listError, refreshSessions,
      attachBackground, endSession, retainSession, stateText,
      capabilities, supportBusy, supportCheckedAt, supportError, refreshSupport, openCurrentDirectory, renameSession,
      isPrivilegedContainer,
      sessionBusy, renameDrafts,
      // 移动端软键栏
      showKeyBar, keyModifiers,
      toggleKeyModifier, sendKeySequence, pasteToTerminal, applicationCursorKeysActive,
      // 文本视图与接管控制
      showTextView, textViewText, textViewArea,
      openTextView, closeTextView, copyAllTextView, selectAllTextView,
      handleKeyBarCopy, takeOverControl,
      // 终端内搜索 / 延迟 / 主机工具
      showSearch, searchQuery, searchMatches, searchActiveIndex, searchBarRef,
      openTerminalSearch, closeTerminalSearch, stepTerminalSearch, setSearchCaseSensitive,
      latencySnapshot, latencyLevelValue, latencyText, latencyBadgeClass,
      showHostTools,
    };
  },
  template: `
    <div class="space-y-1.5 sm:space-y-3" data-terminal-route="1" :data-fullscreen-overlay="isFullscreen ? 'true' : undefined" :class="{ 'fixed inset-0 z-dropdown p-1.5 sm:p-3 bg-surface-0 flex flex-col space-y-1.5 sm:space-y-2': isFullscreen }">
      <!-- 顶部控制栏与标签页（移动端收口为单行：标签 + 全屏 + 工具折叠，消除三行边框堆叠） -->
      <div class="flex items-center justify-between gap-1.5 sm:flex-wrap sm:gap-2 bg-transparent border-0 p-0 sm:bg-surface-1/90 sm:border sm:border-line-subtle sm:p-2.5 sm:rounded-lg">
        <!-- 标签页列表 -->
        <div class="scroll-fade-x flex items-center gap-1.5 overflow-x-auto no-scrollbar min-w-0 flex-1 py-0.5">
          <button
            v-for="tab in tabs"
            :key="tab.id"
            type="button"
            class="flex items-center gap-1.5 sm:gap-2 px-2.5 sm:px-3 py-1 sm:py-1.5 text-xs font-mono rounded border transition-colors cursor-pointer shrink-0"
            :class="tab.id === activeTabId ? 'bg-surface-2 text-action-soft border-action/50 shadow-sm' : 'bg-surface-0/60 text-fg-secondary border-line-subtle hover:border-line-strong'"
            @click="switchTab(tab.id)"
          >
            <span
              class="w-2 h-2 rounded-full inline-block"
              :class="tab.isConnected ? 'bg-success animate-pulse' : 'bg-danger'"
            ></span>
            <span>{{ tab.title }}</span>
            <span v-if="tab.reconnectIn > 0" class="text-warning font-mono whitespace-nowrap">{{ tab.reconnectIn }}s 后重连</span>
            <span v-if="tab.target === 'host'" class="text-xs px-1 py-0.2 rounded bg-warning/20 text-warning font-mono border border-warning/30">宿主</span>
            <span v-else-if="tab.target?.startsWith('docker:')" class="text-xs px-1 py-0.2 rounded bg-action/20 text-action-soft font-mono border border-action/30">Docker</span>
            <span
              v-if="tabs.length > 1"
              class="ml-1 text-fg-muted hover:text-danger text-sm font-bold leading-none"
              @click="closeTab(tab.id, $event)"
              title="关闭标签页"
            >&times;</span>
          </button>

          <!-- 交互式等待输入提示徽章（参考 AITool） -->
          <span
            v-if="activeTab && activeTab.awaitingInput"
            class="ml-2 px-2 py-0.5 rounded text-xs bg-warning/20 text-warning border border-warning/40 animate-pulse font-mono truncate max-w-[260px] shrink-0"
            :title="activeTab.awaitingInput"
          >
            <AppIcon name="clock" :size="12" class="inline-block align-[-1px]" /> 等待输入: {{ activeTab.awaitingInput }}
          </span>
        </div>

        <!-- 常驻新建入口（固定在标签滚动区右侧，多开标签时永不被挤出视野） -->
        <div class="flex items-center gap-1 shrink-0">
          <button
            type="button"
            class="btn btn-xs font-bold text-action-soft sm:px-2.5 shrink-0 whitespace-nowrap"
            @click="addTab()"
            title="新建容器终端"
            aria-label="新建终端"
          >+<span class="hidden sm:inline"> 新建</span></button>
          <button
            v-if="isPrivilegedContainer"
            type="button"
            class="hidden sm:inline-flex btn btn-xs font-semibold border-warning/40 hover:border-warning text-warning shrink-0 items-center gap-1 whitespace-nowrap"
            @click="addTab(undefined, 'host')"
            title="新建宿主透明穿透终端 (nsenter)"
          >
            <AppIcon name="server" :size="13" />
            <span>+ 宿主终端</span>
          </button>
        </div>

        <!-- 移动端右侧紧凑操作：仅常驻「全屏」与「工具」折叠入口 -->
        <div class="flex sm:hidden items-center gap-1 shrink-0">
          <button
            type="button"
            class="btn btn-xs shrink-0 whitespace-nowrap"
            :class="{ 'btn-primary': isFullscreen }"
            @click="toggleFullscreen()"
          >{{ isFullscreen ? '还原' : '全屏' }}</button>
          <button
            type="button"
            class="btn btn-xs hit-target shrink-0 inline-flex items-center gap-1 whitespace-nowrap"
            data-testid="terminal-switch-files-mobile"
            :disabled="!activeTab || !activeTab.currentWorkingDirectory"
            :title="activeTab && activeTab.currentWorkingDirectory ? '在文件管理打开：' + activeTab.currentWorkingDirectory : '当前目录尚未确认，请等待提示符'"
            aria-label="在文件管理打开当前目录"
            @click="openCurrentDirectory()"
          >
            <AppIcon name="folder" :size="14" />
          </button>
          <button
            type="button"
            data-testid="terminal-mobile-tools-toggle"
            class="btn btn-xs shrink-0 whitespace-nowrap flex items-center gap-1"
            :class="{ 'btn-primary': showMobileTools }"
            :aria-expanded="showMobileTools ? 'true' : 'false'"
            @click="showMobileTools = !showMobileTools"
          >
            <span>工具</span>
            <AppIcon :name="showMobileTools ? 'chevron-up' : 'chevron-down'" :size="12" />
          </button>
        </div>

        <!-- 桌面端完整操作按钮组 -->
        <div class="hidden sm:flex items-center gap-1.5 flex-wrap min-w-0 max-w-full">
          <button type="button" class="btn btn-xs shrink-0 whitespace-nowrap" :class="{ 'btn-primary': isFullscreen }" @click="toggleFullscreen()">{{ isFullscreen ? '还原窗口' : '全屏' }}</button>
          <button type="button" class="btn btn-xs shrink-0 whitespace-nowrap" @click="openTerminalSearch()" title="搜索终端输出 (Ctrl+F)">搜索</button>
          <button type="button" class="btn btn-xs shrink-0 whitespace-nowrap" :disabled="!activeTab || !activeTab.sessionId" @click="showHostTools = !showHostTools" title="查看当前会话目标的进程与网络连接（只读）">主机工具</button>
          <span v-if="latencySnapshot.state === 'ok' && latencyText" class="hidden sm:inline-flex items-center gap-1 badge shrink-0 whitespace-nowrap" :class="latencyBadgeClass(latencyLevelValue)" data-testid="terminal-latency-badge" title="终端往返延迟">延迟 {{ latencyText }}</span>
          <button type="button" class="btn btn-xs shrink-0 whitespace-nowrap" @click="sendCtrlC()" title="发送 SIGINT 中断信号">^C</button>
          <button type="button" class="btn btn-xs shrink-0 whitespace-nowrap" @click="clearOutput()" title="清屏">清屏</button>
          <button type="button" class="btn btn-xs shrink-0 whitespace-nowrap" :disabled="!activeTab" @click="reconnectCurrent()" title="接回同一个终端会话">重连</button>
          <button v-if="activeTab && activeTab.isReadOnly" type="button" class="btn btn-xs btn-primary shrink-0 whitespace-nowrap" @click="takeOverControl()" title="接管终端控制权">接管控制</button>
          <button type="button" class="btn btn-xs shrink-0 whitespace-nowrap" @click="showBackground = !showBackground; refreshSessions(true)">后台终端 ({{ backgroundSessions.length }})</button>
          <button v-if="activeTab && activeTab.sessionId" type="button" class="btn btn-xs btn-danger shrink-0 whitespace-nowrap" @click="endSession(activeTab.sessionId, activeTab.id)">结束会话</button>
          <button v-if="activeTab && activeTab.isConnected" type="button" class="btn btn-xs shrink-0 whitespace-nowrap" @click="closeTab(activeTab.id)">仅断开</button>
          <span class="hidden sm:block w-px h-5 bg-line-subtle/70 shrink-0" aria-hidden="true"></span>
          <button
            type="button"
            class="btn btn-xs hit-target shrink-0 inline-flex items-center gap-1 whitespace-nowrap"
            data-testid="terminal-switch-files"
            :disabled="!activeTab || !activeTab.currentWorkingDirectory"
            :title="activeTab && activeTab.currentWorkingDirectory ? '在文件管理打开：' + activeTab.currentWorkingDirectory : '当前目录尚未确认，请等待提示符'"
            aria-label="在文件管理打开当前目录"
            @click="openCurrentDirectory()"
          >
            <AppIcon name="folder" :size="13" />
            <span>文件</span>
          </button>
        </div>
      </div>

      <!-- 移动端按需展开的工具与快捷指令抽屉（点击「工具」切换，常态零占位） -->
      <div v-if="showMobileTools" data-testid="terminal-mobile-tools-panel" class="sm:hidden panel p-2 space-y-2 text-xs">
        <div class="flex items-center gap-1.5 flex-wrap min-w-0">
          <button v-if="isPrivilegedContainer" type="button" class="btn btn-xs border-warning/40 text-warning flex items-center gap-1" @click="addTab(undefined, 'host'); showMobileTools = false"><AppIcon name="server" :size="12" /> + 宿主终端</button>
          <button type="button" class="btn btn-xs" @click="sendCtrlC(); showMobileTools = false">^C</button>
          <button type="button" class="btn btn-xs" @click="clearOutput(); showMobileTools = false">清屏</button>
          <button type="button" class="btn btn-xs" :disabled="!activeTab" @click="reconnectCurrent(); showMobileTools = false">重连</button>
          <button v-if="activeTab && activeTab.isReadOnly" type="button" class="btn btn-xs btn-primary" @click="takeOverControl(); showMobileTools = false">接管控制</button>
          <button type="button" class="btn btn-xs" @click="showBackground = !showBackground; refreshSessions(true); showMobileTools = false">后台 ({{ backgroundSessions.length }})</button>
          <button v-if="activeTab && activeTab.isConnected" type="button" class="btn btn-xs" @click="closeTab(activeTab.id); showMobileTools = false">仅断开</button>
          <button v-if="activeTab && activeTab.sessionId" type="button" class="btn btn-xs btn-danger" @click="endSession(activeTab.sessionId, activeTab.id); showMobileTools = false">结束会话</button>
        </div>
        <div class="pt-1.5 border-t border-line-subtle/50 flex items-center gap-1.5 flex-wrap min-w-0">
          <button
            type="button"
            class="mobile-chip bg-surface-2 text-fg-secondary border border-line-strong"
            @click="toggleCommandSet()"
          >
            <AppIcon name="settings" :size="12" />{{ activeCommandSet === 'windows' ? 'Win' : 'Linux' }}<AppIcon name="shuffle" :size="11" />
          </button>
          <button
            v-for="item in displayedCommands"
            :key="'m-' + item.label"
            type="button"
            class="mobile-chip bg-surface-2/80 border border-line-strong/60 text-fg-secondary font-mono"
            @click="runQuickCommand(item.cmd); showMobileTools = false"
          >{{ item.label }}</button>
        </div>
      </div>

      <!-- 后台终端管理抽屉/弹层：独立覆盖，不挤压下方实时终端画布 -->
      <Teleport to="body">
        <div
          v-if="showBackground"
          class="fixed inset-0 z-modal bg-scrim-strong backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
          data-scroll-lock="true"
          role="dialog"
          aria-modal="true"
          aria-label="后台终端管理"
          @click.self="showBackground = false"
        >
          <div class="w-full sm:max-w-lg max-h-[80dvh] bg-surface-0 border-t sm:border border-line-subtle sm:rounded-xl shadow-2xl flex flex-col overflow-hidden">
            <div class="px-3.5 py-2.5 bg-surface-1 border-b border-line-subtle/60 flex items-center justify-between gap-2 shrink-0">
              <div class="flex items-center gap-2 min-w-0">
                <AppIcon name="terminal" :size="15" class="text-action-soft shrink-0" />
                <span class="font-semibold text-sm text-fg-primary truncate">后台终端 ({{ backgroundSessions.length }})</span>
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                <button type="button" class="btn btn-xs" :disabled="listBusy" @click="refreshSessions(true)">{{ listBusy ? '刷新中…' : '刷新' }}</button>
                <button type="button" class="btn btn-xs !p-1 text-fg-secondary hover:text-fg-primary" aria-label="关闭后台终端" @click="showBackground = false"><AppIcon name="close" :size="15" /></button>
              </div>
            </div>

            <div class="px-3.5 py-2 text-xs text-fg-muted border-b border-line-subtle/40 shrink-0">
              已使用终端断开后继续后台运行；空会话超时自动清理。
            </div>

            <div class="p-3 overflow-y-auto overscroll-contain space-y-2 flex-1 min-h-0">
              <p v-if="listError" class="text-xs text-danger">{{ listError }}</p>
              <p v-if="!backgroundSessions.length && !listBusy" class="text-xs text-fg-secondary text-center py-6">暂无后台会话</p>

              <div
                v-for="session in backgroundSessions"
                :key="session.sessionId"
                class="rounded-lg bg-surface-1/70 border border-line-subtle/60 p-2.5 space-y-1.5 text-xs"
              >
                <!-- 第 1 行：状态点 + 名称（按需编辑）+ PID + 主操作 -->
                <div class="flex items-center justify-between gap-2">
                  <div v-if="editingSessionId === session.sessionId" class="flex items-center gap-1 flex-1 min-w-0">
                    <input class="input flex-1 min-w-0" v-model="renameDrafts[session.sessionId]" maxlength="80" aria-label="会话名称" @keyup.enter="commitRename(session)" />
                    <button type="button" class="btn btn-xs btn-primary shrink-0" :disabled="sessionBusy" @click="commitRename(session)">保存</button>
                    <button type="button" class="btn btn-xs shrink-0" @click="editingSessionId = null">取消</button>
                  </div>
                  <div v-else class="flex items-center gap-1.5 min-w-0 flex-1">
                    <span class="w-2 h-2 rounded-full shrink-0" :class="session.state === 'Exited' ? 'bg-fg-muted' : (session.state === 'Connected' ? 'bg-success' : 'bg-action')"></span>
                    <span class="font-medium text-fg-primary truncate">{{ renameDrafts[session.sessionId] || session.name || session.sessionId }}</span>
                    <button type="button" class="text-fg-muted hover:text-fg-primary p-0.5 shrink-0" title="重命名" aria-label="重命名" @click="startRename(session)"><AppIcon name="edit" :size="12" /></button>
                    <span class="text-fg-muted font-mono shrink-0">#{{ session.processId }}</span>
                  </div>

                  <div v-if="editingSessionId !== session.sessionId" class="flex items-center gap-1 shrink-0">
                    <button type="button" class="btn btn-xs btn-primary" :disabled="session.state === 'Exited'" @click="attachBackground(session); showBackground = false">连接</button>
                    <button type="button" class="btn btn-xs btn-danger" @click="endSession(session.sessionId)">结束</button>
                  </div>
                </div>

                <!-- 第 2 行：目录 + 状态 + 精简时间 + 保留切换 -->
                <div class="flex items-center justify-between gap-2 text-fg-secondary">
                  <div class="flex items-center gap-1.5 min-w-0 truncate font-mono">
                    <span class="truncate">{{ session.workingDirectory || session.initialWorkingDirectory || '/' }}</span>
                    <span class="text-fg-muted shrink-0">· {{ stateText(session.state) }}</span>
                    <span class="text-fg-muted shrink-0">· {{ formatShortTime(session.createdAt) }}</span>
                    <span v-if="!session.nativePty" class="text-warning shrink-0">· 管道</span>
                    <span v-if="session.bufferTruncated" class="text-warning shrink-0">· 已截断</span>
                  </div>
                  <span v-if="session.hasUserInput && session.state !== 'Exited'" class="text-fg-muted shrink-0">自动保留</span>
                  <button
                    v-else-if="!session.hasUserInput && session.state !== 'Exited'"
                    type="button"
                    class="text-action-soft hover:underline shrink-0"
                    :disabled="sessionBusy"
                    @click="retainSession(session)"
                  >{{ session.keepAlive ? '取消保留' : '保留' }}</button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </Teleport>

      <div v-if="!isFullscreen" class="panel p-2.5 sm:p-3 text-xs space-y-2" :class="{ 'hidden md:block': capabilities && capabilities.nativePty && !supportError }">
        <div class="flex flex-wrap items-center gap-2"><span>终端环境<span v-if="capabilities"> · {{ capabilities.platform }} · {{ capabilities.nativePty ? '支持原生 PTY' : '管道模式' }}</span></span>
          <button class="btn btn-xs" :disabled="supportBusy" @click="refreshSupport(true)">{{ supportBusy ? '检测中…' : '检测环境' }}</button>
          <span v-if="supportCheckedAt" class="text-fg-secondary">上次成功检测 {{ supportCheckedAt }}</span>
        </div>
        <p v-if="supportError" role="alert" class="text-danger">{{ supportError }}</p>
        <p v-if="capabilities" class="hidden md:block text-fg-secondary">{{ capabilities.message }}</p>
      </div>

      <!-- 桌面端快捷常用指令按钮栏（移动端已收纳进「工具」折叠面板） -->
      <div v-if="!isFullscreen" class="hidden sm:flex items-center gap-1.5 flex-wrap text-xs text-fg-secondary px-1">
        <button
          type="button"
          class="shrink-0 whitespace-nowrap text-xs px-2 py-0.5 rounded bg-surface-2 text-fg-secondary border border-line-strong hover:border-action transition-colors cursor-pointer"
          @click="toggleCommandSet()"
          :title="'点击切换快捷指令集（当前：' + (activeCommandSet === 'windows' ? 'Windows' : 'Linux') + '）'"
        >
          <AppIcon name="settings" :size="14" /> {{ activeCommandSet === 'windows' ? 'Windows 指令' : 'Linux 指令' }} <AppIcon name="shuffle" :size="12" />
        </button>
        <button
          v-for="item in displayedCommands"
          :key="item.label"
          type="button"
          class="shrink-0 whitespace-nowrap px-2 py-0.5 rounded bg-surface-2/80 hover:bg-surface-3/80 border border-line-strong/60 text-fg-secondary font-mono text-xs transition-colors cursor-pointer"
          @click="runQuickCommand(item.cmd)"
        >
          {{ item.label }}
        </button>
        <button
          type="button"
          class="shrink-0 whitespace-nowrap px-2 py-0.5 rounded bg-surface-2/80 hover:bg-surface-3/80 border border-line-strong/60 text-fg-secondary font-mono text-xs transition-colors cursor-pointer"
          title="清除当前显示和滚动历史，保留当前光标所在行"
          @click="clearOutput()"
        >清理屏幕</button>
      </div>

      <!-- 终端主显示区域 -->
      <div
        class="relative border border-line-subtle/80 rounded-lg overflow-hidden p-1.5 sm:p-2 bg-terminal shadow-inner cursor-text"
        :class="[isFullscreen ? 'flex-1 w-full min-h-0' : 'terminal-stage-mobile sm:h-[min(650px,65dvh)]', (showKeyBar && isFullscreen) ? 'terminal-keybar-space' : '']"
        @click="focusCurrentTerm()"
      >
        <TerminalSearchBar
          v-if="showSearch"
          ref="searchBarRef"
          :query="searchQuery"
          :match-count="searchMatches.length"
          :active-index="searchActiveIndex"
          @update:query="searchQuery = $event"
          @next="stepTerminalSearch(false)"
          @prev="stepTerminalSearch(true)"
          @close="closeTerminalSearch()"
          @case-change="setSearchCaseSensitive"
        />
        <div ref="terminalHost" class="w-full h-full"></div>
      </div>

      <TerminalHostTools
        v-if="showHostTools && activeTab && activeTab.sessionId"
        :session-id="activeTab.sessionId"
        :target="activeTab.target"
        @close="showHostTools = false"
      />

      <!-- 移动端软键栏（触屏设备显示） -->
      <TerminalKeyBar
        v-if="showKeyBar"
        :modifiers="keyModifiers"
        :application-cursor-keys-getter="applicationCursorKeysActive"
        @toggle-modifier="toggleKeyModifier"
        @key="sendKeySequence"
        @paste="pasteToTerminal"
        @copy="handleKeyBarCopy"
        @open-text-view="openTextView"
      />

      <!-- 终端文本视图（暗色只读，用于长按全选复制与回退场景） -->
      <Teleport to="body">
        <div
          v-if="showTextView"
          class="fixed inset-0 z-modal bg-scrim-strong backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
          data-scroll-lock="true"
          role="dialog"
          aria-modal="true"
          aria-label="终端文本视图"
          @click.self="closeTextView()"
        >
          <div class="w-full sm:max-w-2xl max-h-[85dvh] bg-surface-0 border-t sm:border border-line-subtle sm:rounded-xl shadow-2xl flex flex-col overflow-hidden">
            <div class="px-3.5 py-2.5 bg-surface-1 border-b border-line-subtle/60 flex items-center justify-between gap-2 shrink-0">
              <span class="font-semibold text-sm text-fg-primary truncate">终端文本视图</span>
              <div class="flex items-center gap-1.5 shrink-0">
                <button type="button" class="btn btn-xs" @click="copyAllTextView()">复制全部</button>
                <button type="button" class="btn btn-xs" @click="selectAllTextView()">全选</button>
                <button type="button" class="btn btn-xs" @click="closeTextView()">关闭</button>
              </div>
            </div>
            <div class="p-3 flex-1 min-h-0 overflow-y-auto overscroll-contain">
              <textarea
                ref="textViewArea"
                class="w-full h-[60dvh] max-h-[60dvh] bg-surface-1 text-fg-primary border border-line-subtle rounded-lg p-3 font-mono text-xs leading-relaxed resize-none focus:outline-none"
                readonly
                spellcheck="false"
                aria-label="终端文本内容"
                :value="textViewText"
              ></textarea>
            </div>
          </div>
        </div>
      </Teleport>
    </div>
  `,
});
