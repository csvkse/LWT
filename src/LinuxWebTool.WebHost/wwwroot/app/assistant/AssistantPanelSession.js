// 助手会话控制器：SSE 事件归并、上下文占用/压缩、斜杠指令、阶段/计时/停止、历史、审批与编辑重试。
import { computed, onUnmounted, ref } from 'vue';
import { createTransport } from './transport.js';
import { isValidMode } from './policy.js';
import { useAssistantHistory } from './AssistantPanelHistory.js';
import { useAssistantContext } from './AssistantPanelContext.js';
import { parseSlashCommand, executeSlashCommand, slashHelpText } from './AssistantCommands.js';
import { readActiveSessionId, writeActiveSessionId, clearActiveSessionId } from './AssistantSessionStorage.js';
import { useAssistantAttachments } from './AssistantPanelAttachments.js';
import {
  appendAssistantDelta, appendThinkingDelta, applyCancelTool, applyToolResult, cancelAssistantMessage,
  completeAssistantMessage, createAssistantMessage, createSummaryMessage, createToolCard,
  formatDuration, historyRecordsToMessages, phaseLabelOf,
} from './AssistantCardState.js';
const BUSY_STATES = new Set(['PLANNING', 'THINKING', 'EXECUTING_TOOL', 'STREAMING', 'AWAITING_APPROVAL']);
const MODE_LABELS = Object.freeze({ read_only: '只读模式', read_write: '读写模式', auto_approve: '无限制模式' });
const MODE_ORDER = Object.freeze(['read_only', 'read_write', 'auto_approve']);
function errorTextOf(result, fallback = '请求失败') { return result?.data?.error?.message || result?.message || fallback; }
export function useAssistantSession(options = {}) {
  const mode = ref('read_only'); const allowR3 = ref(false);
  const messages = ref([]); const input = ref('');
  const busy = ref(false); const connecting = ref(false);
  const status = ref('idle'); const connection = ref('idle');
  const offline = ref(false); const locked = ref(false);
  const errorText = ref(''); const noticeText = ref('');
  const pendingApproval = ref(null); const strongConfirm = ref(false);
  const approvalBusy = ref(false); const autoApproveConfirm = ref(false);
  const sessionId = ref(''); const phase = ref('idle'); const clientId = ref('');
  const elapsedMs = ref(0); const stopping = ref(false);
  const editingId = ref(null); const editText = ref('');
  const queuedMessages = ref([]);
  let queueSeq = 0; let drainScheduled = false; let transport = null;
  let messageSeq = 0; let turnStartedAt = 0; let elapsedTimer = null; let context = null;
  const statusLabel = computed(() => {
    if (offline.value) return '离线';
    if (connecting.value || status.value === 'connecting') return '连接中…';
    if (connection.value === 'reconnecting' || connection.value === 'disconnected') return '连接中断，正在重连';
    if (busy.value) return phaseLabelOf(phase.value);
    return status.value === 'ready' ? (MODE_LABELS[mode.value] || '只读模式') : '未连接';
  });
  const phaseText = computed(() => (busy.value ? phaseLabelOf(phase.value) : ''));
  const elapsedLabel = computed(() => formatDuration(elapsedMs.value));
  const canApprove = computed(() => Boolean(pendingApproval.value) && !approvalBusy.value && (!pendingApproval.value.strongConfirm || strongConfirm.value));
  function startTimer() { turnStartedAt = Date.now(); elapsedMs.value = 0; if (elapsedTimer === null) elapsedTimer = setInterval(() => { elapsedMs.value = Date.now() - turnStartedAt; }, 200); }
  function stopTimer() { if (elapsedTimer !== null) { clearInterval(elapsedTimer); elapsedTimer = null; } }
  function setPhase(next) { if (next) phase.value = String(next); }
  function setOffline(message) { offline.value = true; status.value = 'offline'; errorText.value = message || '助手插件不可用，主界面不受影响'; }
  function lastAssistant(messageId = '') {
    if (messageId) {
      const matched = messages.value.find((item) => item.role === 'assistant' && item.messageId === messageId);
      if (matched) return matched;
    }
    const list = messages.value;
    let lastUserIdx = -1;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i]?.role === 'user') { lastUserIdx = i; break; }
    }
    for (let i = list.length - 1; i > lastUserIdx; i -= 1) {
      if (list[i]?.role === 'assistant' && !list[i].finalized) return list[i];
    }
    const created = { ...createAssistantMessage(messageId), id: ++messageSeq };
    messages.value.push(created);
    return created;
  }
  function findToolCard(callId) {
    for (const msg of messages.value) {
      const card = (msg.toolCards || []).find((item) => item.callId === callId);
      if (card) return card;
    }
    return null;
  }
  function finishTurn({ drain = false } = {}) {
    busy.value = false; stopping.value = false; setPhase('idle'); stopTimer();
    if (drain) scheduleDrain();
  }
  function finalizeUnfinished(mode = 'complete') {
    const item = [...messages.value].reverse().find((m) => m.role === 'assistant' && !m.finalized);
    if (!item) return;
    if (mode === 'cancel') cancelAssistantMessage(item, 'cancelled');
    else completeAssistantMessage(item, {});
    item.finalized = true;
  }
  function scheduleDrain() {
    if (drainScheduled) return;
    drainScheduled = true;
    new Promise((resolve) => setTimeout(resolve, 80)).then(async () => {
      drainScheduled = false;
      if (busy.value || connecting.value || offline.value || !queuedMessages.value.length) return;
      const item = queuedMessages.value.shift();
      await sendText(item.text, { attachments: item.attachments || [] });
    });
  }
  function handleTransportEvent(type, payload) {
    switch (type) {
      case 'hello':
        status.value = 'ready'; offline.value = false;
        if (payload?.session?.sessionId) { sessionId.value = payload.session.sessionId; writeActiveSessionId(sessionId.value); }
        if (isValidMode(payload?.session?.mode)) mode.value = payload.session.mode;
        if (payload?.session?.state && BUSY_STATES.has(payload.session.state)) {
          busy.value = true; if (elapsedTimer === null) startTimer();
        } else if (payload?.session?.state) { finalizeUnfinished('complete'); busy.value = false; stopping.value = false; setPhase('idle'); stopTimer(); }
        break;
      case 'connection':
        connection.value = payload?.status || 'idle';
        if (payload?.status === 'connected') { offline.value = false; errorText.value = ''; }
        if (payload?.status === 'unsupported') setOffline(payload?.message || '浏览器不支持 SSE 连接');
        break;
      case 'state':
        busy.value = BUSY_STATES.has(payload?.state);
        const phases = { PLANNING: 'planning', STREAMING: 'streaming', EXECUTING_TOOL: 'executing_tool', AWAITING_APPROVAL: 'awaiting_approval' };
        if (phases[payload?.state]) setPhase(phases[payload.state]);
        if (payload?.state === 'IDLE' || payload?.state === 'COMPLETED' || payload?.state === 'CANCELLED' || payload?.state === 'ERROR') {
          setPhase('idle'); stopTimer();
          finalizeUnfinished(payload?.state === 'CANCELLED' || payload?.reason ? 'cancel' : 'complete');
        }
        break;
      case 'phase':
        if (payload?.phase) { setPhase(payload.phase); if (payload.phase !== 'idle') busy.value = true; }
        break;
      case 'thinking_delta': { const msg = lastAssistant(payload?.messageId); appendThinkingDelta(msg, payload?.delta); if (!msg.text) setPhase('thinking'); break; }
      case 'assistant_delta': { const msg = lastAssistant(payload?.messageId); appendAssistantDelta(msg, payload?.delta); setPhase('streaming'); break; }
      case 'turn_completed': case 'turn_end': {
        const msg = lastAssistant(payload?.messageId);
        completeAssistantMessage(msg, payload || {}); msg.finalized = true; finishTurn({ drain: true });
        break;
      }
      case 'turn_cancelled': { const msg = lastAssistant(payload?.messageId); cancelAssistantMessage(msg, payload?.reason); msg.finalized = true; finishTurn({ drain: false }); break; }
      case 'tool_request': lastAssistant().toolCards.push(createToolCard(payload || {})); setPhase('executing_tool'); break;
      case 'tool_result': applyToolResult(findToolCard(payload?.callId), payload || {}); break;
      case 'cancel_tool': applyCancelTool(findToolCard(payload?.callId), payload || {}); break;
      case 'approval_request': {
        pendingApproval.value = payload; strongConfirm.value = false; busy.value = true; setPhase('awaiting_approval');
        const card = findToolCard(payload?.callId);
        if (card && card.status === 'running') { card.status = 'awaiting'; card.summary = '等待确认'; }
        break;
      }
      case 'approval_resolved': {
        pendingApproval.value = null; strongConfirm.value = false;
        const card = findToolCard(payload?.callId);
        if (card && card.status === 'awaiting') {
          card.approvalStatus = payload?.status || '';
          card.status = payload?.status === 'approved' ? 'running' : 'denied';
          card.summary = payload?.status || '';
        }
        break;
      }
      case 'context_usage': case 'context_compacted': case 'context_compact_failed': context?.handleEvent(type, payload || {}); break;
      case 'policy_denied': errorText.value = `本地策略拒绝 ${payload?.name || '工具'}：${payload?.decision?.reason || payload?.decision?.code || 'POLICY_DENIED'}`; break;
      case 'error': errorText.value = payload?.message || payload?.code || '助手运行错误'; if (!payload?.callId) { finalizeUnfinished('complete'); finishTurn({ drain: false }); } break;
      case 'cancelled': finishTurn(); errorText.value = `会话已取消：${payload?.reason || 'cancelled'}`; break;
      default: break;
    }
  }
  function ensureTransport() {
    if (transport) return transport;
    try {
      const factory = typeof options.createTransport === 'function' ? options.createTransport : createTransport;
      transport = factory({ getMode: () => mode.value, getAllowR3: () => allowR3.value, onEvent: handleTransportEvent });
      clientId.value = transport?.tabId || '';
    } catch (error) { setOffline(error?.message || '助手模块初始化失败'); transport = null; }
    return transport;
  }
  function appendSummary(payload) {
    const summaryId = String(payload?.summaryId || '');
    if (summaryId && messages.value.some((m) => m.role === 'summary' && m.summary?.summaryId === summaryId)) return;
    messages.value.push({ ...createSummaryMessage(payload || {}), id: ++messageSeq });
  }
  async function ensureSession() {
    if (connecting.value || sessionId.value) return Boolean(sessionId.value);
    const client = ensureTransport();
    if (!client) return false;
    connecting.value = true; status.value = 'connecting'; errorText.value = ''; locked.value = false;
    try {
      const config = await client.getConfig();
      if (config?.ok && config.data) { allowR3.value = Boolean(config.data.allowR3); client.setAllowR3(allowR3.value); }
      const storedId = readActiveSessionId();
      if (storedId && typeof client.resume === 'function') {
        try {
          const resumed = await client.resume(storedId);
          if (resumed?.ok && resumed.data) {
            sessionId.value = resumed.data.sessionId || storedId; writeActiveSessionId(sessionId.value);
            const resumedMode = isValidMode(resumed.data.mode) ? resumed.data.mode : '';
            if (resumedMode) mode.value = resumedMode;
            try {
              if (typeof client.getHistory === 'function') {
                const hist = await client.getHistory(sessionId.value);
                if (hist?.ok && hist.data) applyHistory(hist.data);
              }
            } catch { /* 历史加载失败不阻塞恢复会话 */ }
            if (resumedMode) mode.value = resumedMode;
            status.value = 'ready'; offline.value = false; client.connectEvents(sessionId.value, {}, {}); context?.refresh(); return true;
          }
        } catch { /* stale stored session: fall back to creating a new one */ }
      }
      const created = await client.createSession({ mode: mode.value, title: 'UI Assistant' });
      if (!created?.ok || !created.data?.sessionId) {
        if (created?.data?.error?.code === 'SESSION_LOCKED') locked.value = true;
        setOffline(errorTextOf(created, '创建助手会话失败')); return false;
      }
      sessionId.value = created.data.sessionId; writeActiveSessionId(sessionId.value);
      status.value = 'ready'; offline.value = false; client.connectEvents(sessionId.value, {}, {}); context?.refresh(); return true;
    } catch (error) { setOffline(error?.message || '助手连接失败'); return false; }
    finally { connecting.value = false; }
  }
  async function retryConnection() { sessionId.value = ''; offline.value = false; errorText.value = ''; status.value = 'idle'; await ensureSession(); }
  async function takeoverSession() {
    const client = ensureTransport();
    if (!client || !sessionId.value) return;
    const result = await client.takeover(sessionId.value);
    if (result?.ok) { locked.value = false; errorText.value = ''; client.connectEvents(sessionId.value, {}, {}); }
    else errorText.value = errorTextOf(result, '接管会话失败');
  }
  function currentPage() {
    const route = typeof window !== 'undefined' && window.location ? (window.location.hash || '#/') : '#/';
    const title = typeof document !== 'undefined' ? (document.title || '') : '';
    return { route, title };
  }
  async function sendText(text, { appendUser = true, attachments = [] } = {}) {
    const value = String(text ?? '').trim();
    const list = Array.isArray(attachments) ? attachments : [];
    if ((!value && !list.length) || busy.value || connecting.value) return false;
    const ready = await ensureSession();
    if (!ready || !transport) return false;
    let sendPayload; let displayAtts = list;
    if (list.length) {
      const prepared = await attachmentsCtl.uploadList(sessionId.value, transport, list);
      if (!prepared.ok) { errorText.value = prepared.message || '附件上传失败'; return false; }
      sendPayload = prepared.ids.length ? { attachmentIds: prepared.ids } : { attachments: prepared.inline };
      displayAtts = prepared.display;
    }
    if (appendUser) messages.value.push({ id: ++messageSeq, role: 'user', text: value, messageId: '', attachments: displayAtts });
    input.value = ''; busy.value = true; stopping.value = false; errorText.value = ''; noticeText.value = '';
    setPhase('planning'); startTimer();
    const result = await transport.sendMessage(sessionId.value, value, currentPage(), sendPayload);
    if (!result?.ok) {
      finishTurn();
      if (result?.data?.error?.code === 'SESSION_LOCKED') locked.value = true;
      errorText.value = errorTextOf(result, '消息发送失败');
    }
    return Boolean(result?.ok);
  }
  async function runSlash(raw) {
    const parsed = parseSlashCommand(raw);
    return executeSlashCommand(parsed, {
      onHelp: () => { noticeText.value = slashHelpText(); },
      onClear: async () => { await newConversation(); },
      onCompact: async (args) => { if (await ensureSession()) await context.compact(args); },
      onMode: async (args) => {
        if (!isValidMode(args)) { errorText.value = '模式无效，可选 read_only / read_write / auto_approve'; return; }
        if (args === 'auto_approve') autoApproveConfirm.value = true; else await commitMode(args);
      },
      onExport: async (args) => {
        const ready = await ensureSession(); const client = ensureTransport();
        if (!ready || !client || typeof client.exportSession !== 'function') { errorText.value = '当前会话不可导出'; return; }
        const fmt = String(args || 'md').toLowerCase() === 'json' ? 'json' : 'md';
        try {
          const result = await client.exportSession(sessionId.value, fmt);
          if (result?.ok === false) errorText.value = errorTextOf(result, '导出会话失败');
          else noticeText.value = `已导出会话（${fmt === 'json' ? 'JSON' : 'Markdown'}）`;
        } catch (error) { errorText.value = error?.message || '导出会话失败'; }
      },
      onError: (message) => { errorText.value = message; },
    });
  }
  async function send() {
    const value = String(input.value ?? '').trim();
    const list = attachmentsCtl.snapshot();
    if ((!value && !list.length) || connecting.value || offline.value) return;
    if (value && !list.length && parseSlashCommand(value)?.isCommand) { input.value = ''; await runSlash(value); return; }
    if (busy.value) {
      queuedMessages.value.push({ id: ++queueSeq, text: value, attachments: list });
      input.value = ''; attachmentsCtl.clear(); return;
    }
    const ok = await sendText(value, { attachments: list });
    if (ok) attachmentsCtl.clear();
  }
  async function applyPreset(prompt) {
    input.value = String(prompt ?? '');
    await send();
  }
  function removeQueued(id) { queuedMessages.value = queuedMessages.value.filter((item) => item.id !== id); } function clearQueue() { queuedMessages.value = []; }
  function startEdit(msg) { if (busy.value) return; editingId.value = msg.id; editText.value = msg.text; } function cancelEdit() { editingId.value = null; editText.value = ''; }
  function applyHistory(view) {
    const mapped = historyRecordsToMessages(view.messages || []);
    messageSeq = 0;
    messages.value = mapped.map((entry) => ({ ...entry, id: ++messageSeq }));
    if (isValidMode(view.mode)) mode.value = view.mode;
  }
  const history = useAssistantHistory({
    getClient: ensureTransport,
    getSessionId: () => sessionId.value,
    applyHistory,
    clearSession: () => { sessionId.value = ''; status.value = 'idle'; clearActiveSessionId(); },
    onError: (message) => { errorText.value = message; },
    cancelEdit,
  });
  context = useAssistantContext({
    getClient: ensureTransport,
    getSessionId: () => sessionId.value,
    isBusy: () => busy.value || connecting.value,
    appendSummary,
    onError: (message) => { errorText.value = message; },
    onNotice: (message) => { errorText.value = ''; noticeText.value = message; },
  });
  const attachmentsCtl = useAssistantAttachments({
    onError: (message) => { errorText.value = message; },
    onNotice: (message) => { errorText.value = ''; noticeText.value = message; },
  });
  async function compactContext(instructions = '') { return context.compact(instructions); }
  async function saveEdit() {
    const text = String(editText.value || '').trim();
    if (!text || busy.value) return;
    const index = messages.value.findIndex((item) => item.id === editingId.value);
    if (index < 0) { cancelEdit(); return; }
    messages.value[index].text = text; messages.value.splice(index + 1); cancelEdit();
    await sendText(text, { appendUser: false });
  }
  async function retryMessage(msg) {
    if (busy.value) return;
    const index = messages.value.findIndex((item) => item.id === msg.id);
    if (index < 0) return;
    let userIndex = index;
    while (userIndex >= 0 && messages.value[userIndex].role !== 'user') userIndex -= 1;
    if (userIndex < 0) return;
    const text = messages.value[userIndex].text;
    messages.value.splice(index);
    await sendText(text, { appendUser: false });
  }
  async function stopTurn() {
    if (!sessionId.value || !transport || stopping.value) return;
    stopping.value = true;
    try {
      const result = await transport.cancelTurn(sessionId.value);
      if (!result?.ok) { errorText.value = errorTextOf(result, '停止生成失败'); return; }
      const last = [...messages.value].reverse().find((item) => item.role === 'assistant' && !item.finalized);
      if (last) { cancelAssistantMessage(last, 'user_cancelled'); last.finalized = true; }
      finishTurn({ drain: false });
    } finally { stopping.value = false; }
  }
  async function newConversation() {
    if (connecting.value) return;
    const oldId = sessionId.value;
    try { transport?.closeEvents(); } catch { /* ignore */ }
    if (oldId && transport) { try { await transport.deleteSession(oldId); } catch { /* ignore */ } }
    clearActiveSessionId();
    sessionId.value = ''; messages.value = []; queuedMessages.value = []; pendingApproval.value = null; attachmentsCtl.clear();
    errorText.value = ''; noticeText.value = ''; context?.reset();
    mode.value = 'read_only'; autoApproveConfirm.value = false;
    history.historyOpen.value = false; cancelEdit(); finishTurn(); status.value = 'idle';
    await ensureSession();
  }
  async function commitMode(next) {
    if (!isValidMode(next) || next === mode.value) return;
    const previous = mode.value; mode.value = next;
    if (!sessionId.value || !transport) return;
    try {
      const result = await transport.setMode(sessionId.value, next);
      if (!result?.ok) { mode.value = previous; errorText.value = errorTextOf(result, '切换会话模式失败'); }
    } catch (error) { mode.value = previous; errorText.value = error?.message || '切换会话模式失败'; }
  }
  async function toggleMode() {
    if (busy.value || connecting.value) return;
    const next = MODE_ORDER[(MODE_ORDER.indexOf(mode.value) + 1) % MODE_ORDER.length];
    if (next === 'auto_approve') { autoApproveConfirm.value = true; return; }
    await commitMode(next);
  }
  async function confirmAutoApprove() { autoApproveConfirm.value = false; await commitMode('auto_approve'); } function cancelAutoApprove() { autoApproveConfirm.value = false; }
  async function resolveApproval(approved) {
    const approval = pendingApproval.value;
    if (!approval || approvalBusy.value || !transport || !sessionId.value) return;
    if (approved && approval.strongConfirm && !strongConfirm.value) { errorText.value = 'R3 高危操作需要勾选强确认'; return; }
    approvalBusy.value = true;
    try {
      const result = await transport.submitApproval(sessionId.value, approval.approvalId, {
        callId: approval.callId, argsHash: approval.argsHash, approved, strongConfirm: approved && Boolean(strongConfirm.value),
      });
      if (!result?.ok) errorText.value = errorTextOf(result, '审批提交失败');
      else pendingApproval.value = null;
    } finally { approvalBusy.value = false; }
  }
  onUnmounted(() => { stopTimer(); try { transport?.close(); } catch { /* ignore */ } transport = null; });
  return {
    mode, messages, input, queuedMessages, busy, connecting, offline, locked, errorText, noticeText,
    pendingApproval, strongConfirm, approvalBusy, autoApproveConfirm, sessionId, phase, stopping, status, connection,
    historyOpen: history.historyOpen, historyItems: history.historyItems, historyLoading: history.historyLoading,
    editingId, editText, statusLabel, phaseText, elapsedLabel, canApprove, clientId,
    pendingAttachments: attachmentsCtl.pending, attachmentUploading: attachmentsCtl.uploading,
    addAttachmentFiles: attachmentsCtl.addFiles, removeAttachment: attachmentsCtl.remove,
    addSiteFile: attachmentsCtl.addSiteFile, captureScreenshot: attachmentsCtl.captureScreen,
    contextUsage: context.contextUsage, compacting: context.compacting, canCompact: context.canCompact,
    ensureSession, toggleMode, confirmAutoApprove, cancelAutoApprove, send, applyPreset, compactContext, resolveApproval,
    retryConnection, takeoverSession, startEdit, cancelEdit, saveEdit, retryMessage, stopTurn, newConversation,
    removeQueued, clearQueue,
    toggleHistory: history.toggleHistory, refreshHistory: history.refreshHistory, selectHistory: history.selectHistory,
  };
}
