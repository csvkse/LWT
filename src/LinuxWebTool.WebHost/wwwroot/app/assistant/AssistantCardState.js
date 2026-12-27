// 助手消息、思考与工具卡片的纯状态模型（零 Vue 依赖，可供面板与单测复用）。

export const RISK_BADGES = Object.freeze({
  R0: { label: 'R0', title: '只读', cls: 'badge-info' },
  R1: { label: 'R1', title: '低风险 UI', cls: 'badge-action' },
  R2: { label: 'R2', title: '需审批写操作', cls: 'badge-warning' },
  R3: { label: 'R3', title: '高危强确认', cls: 'badge-danger' },
  R4: { label: 'R4', title: '禁止', cls: 'badge-danger' },
});

export function riskMetaOf(risk) {
  const key = String(risk || '').toUpperCase();
  return RISK_BADGES[key] || { label: key || 'R?', title: '未知风险', cls: 'badge-info' };
}

export const PHASE_LABELS = Object.freeze({
  planning: '规划中…',
  thinking: '思考中…',
  streaming: '生成中…',
  executing_tool: '调用工具中…',
  awaiting_approval: '等待你的确认',
  idle: '空闲',
});

export function phaseLabelOf(phase) {
  return PHASE_LABELS[String(phase || '').toLowerCase()] || '处理中…';
}

export function formatDuration(ms) {
  if (ms === null || ms === undefined || ms === '') return '';
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return '';
  if (value < 1000) return `${Math.round(value)}ms`;
  if (value < 10000) return `${(value / 1000).toFixed(1)}s`;
  return `${Math.round(value / 1000)}s`;
}

export function createAssistantMessage(messageId = '') {
  return {
    id: 0,
    messageId,
    role: 'assistant',
    text: '',
    streaming: false,
    cancelled: false,
    thinking: '',
    thinkingStreaming: false,
    toolCards: [],
    durationMs: null,
    usage: null,
  };
}

export function createSummaryMessage(payload = {}) {
  const raw = payload && typeof payload === 'object' ? payload : {};
  return {
    id: 0,
    messageId: '',
    role: 'summary',
    text: '',
    streaming: false,
    cancelled: false,
    thinking: '',
    thinkingStreaming: false,
    toolCards: [],
    durationMs: null,
    usage: null,
    finalized: true,
    summary: {
      summaryId: String(raw.summaryId || ''),
      strategy: String(raw.strategy || ''),
      tokensBefore: Number(raw.tokensBefore) || 0,
      tokensAfter: Number(raw.tokensAfter) || 0,
      coveredTurns: Number(raw.coveredTurns) || 0,
      coveredFromSeq: raw.coveredFromSeq ?? null,
      coveredToSeq: raw.coveredToSeq ?? null,
      createdAt: String(raw.createdAt || raw.ts || ''),
      instructions: String(raw.instructions || ''),
      fallbackFrom: String(raw.fallbackFrom || ''),
      fallbackReason: String(raw.fallbackReason || ''),
      content: String(raw.content ?? raw.summary ?? ''),
    },
  };
}

export function appendAssistantDelta(message, delta) {
  if (!message) return message;
  message.text += String(delta ?? '');
  message.streaming = true;
  return message;
}

export function appendThinkingDelta(message, delta) {
  if (!message) return message;
  message.thinking += String(delta ?? '');
  message.thinkingStreaming = true;
  return message;
}

export function completeAssistantMessage(message, payload = {}) {
  if (!message) return message;
  message.streaming = false;
  message.thinkingStreaming = false;
  if (payload.durationMs !== undefined && payload.durationMs !== null) message.durationMs = Number(payload.durationMs);
  if (payload.usage) message.usage = payload.usage;
  if (payload.limitReached) message.limitReached = true;
  if (payload.doomLoop) message.doomLoop = true;
  if (payload.stepsUsed !== undefined) message.stepsUsed = Number(payload.stepsUsed) || 0;
  if (payload.maxSteps !== undefined) message.maxSteps = Number(payload.maxSteps) || 0;
  if (payload.limitReason) message.limitReason = String(payload.limitReason);
  return message;
}

export function cancelAssistantMessage(message, reason = '') {
  if (!message) return message;
  message.streaming = false;
  message.thinkingStreaming = false;
  message.cancelled = true;
  message.cancelReason = String(reason || '');
  return message;
}

export function createToolCard(event = {}, now = Date.now()) {
  return {
    callId: String(event.callId || ''),
    name: String(event.name || ''),
    title: String(event.title || ''),
    risk: String(event.risk || ''),
    riskReason: String(event.riskReason || ''),
    argsSummary: String(event.argsSummary || ''),
    arguments: event.arguments && typeof event.arguments === 'object' ? event.arguments : {},
    status: 'running',
    startedAt: Number(now) || 0,
    durationMs: null,
    summary: '执行中…',
    preview: '',
    truncated: false,
    error: null,
    approvalStatus: '',
    resultRef: '',
    fullResult: null,
  };
}

export function applyToolResult(card, payload = {}) {
  if (!card) return card;
  const ok = Boolean(payload.ok);
  card.status = ok ? 'ok' : (payload.error?.code === 'CANCELLED' ? 'cancelled' : 'error');
  if (payload.durationMs !== undefined && payload.durationMs !== null) card.durationMs = Number(payload.durationMs);
  if (payload.summary) card.summary = String(payload.summary);
  else card.summary = ok ? '已完成' : (payload.error?.message || payload.error?.code || '失败');
  if (payload.preview) card.preview = String(payload.preview);
  if (payload.truncated !== undefined) card.truncated = Boolean(payload.truncated);
  if (payload.resultRef) card.resultRef = String(payload.resultRef);
  // Local tool execution emits the full (sanitized) result once; SSE summaries
  // arriving later keep it so the card can still expand the complete payload.
  if (payload.data !== undefined && payload.data !== null) card.fullResult = payload.data;
  card.error = payload.error || null;
  return card;
}

export function applyCancelTool(card, payload = {}) {
  if (!card) return card;
  card.status = 'cancelled';
  card.summary = payload.reason ? `已取消：${payload.reason}` : '已取消';
  return card;
}

export function toolStatusMeta(card) {
  const status = String(card?.status || 'running');
  if (status === 'ok') return { label: '已完成', cls: 'text-success', icon: 'checkCircle' };
  if (status === 'error') return { label: '失败', cls: 'text-danger', icon: 'xCircle' };
  if (status === 'cancelled') return { label: '已取消', cls: 'text-warning', icon: 'stop' };
  if (status === 'awaiting') return { label: '等待确认', cls: 'text-warning', icon: 'shield' };
  if (status === 'denied') return { label: '策略拒绝', cls: 'text-danger', icon: 'shield' };
  return { label: '执行中…', cls: 'text-info', icon: 'refreshCw' };
}

export function historyRecordsToMessages(records = []) {
  const messages = [];
  let seq = 0;
  const findMessage = (messageId) => (messageId ? messages.find((item) => item.messageId === messageId) : null);
  for (const record of Array.isArray(records) ? records : []) {
    if (!record || typeof record !== 'object') continue;
    if (record.kind === 'tool') {
      const card = {
        callId: String(record.callId || ''),
        name: String(record.toolName || ''),
        title: String(record.title || ''),
        risk: String(record.risk || ''),
        riskReason: '',
        argsSummary: String(record.argsSummary || ''),
        arguments: {},
        status: record.ok === true ? 'ok' : (record.ok === false ? 'error' : 'cancelled'),
        durationMs: Number(record.durationMs || 0),
        summary: record.ok === true ? '已完成' : (record.errorMessage || record.errorCode || '失败'),
        preview: String(record.preview || ''),
        truncated: Boolean(record.truncated),
        error: record.ok === false ? { code: record.errorCode || '', message: record.errorMessage || '' } : null,
        approvalStatus: '',
      };
      const target = findMessage(record.messageId) || messages[messages.length - 1];
      if (target && target.role === 'assistant') target.toolCards.push(card);
      else messages.push({ ...createAssistantMessage(''), id: ++seq, role: 'assistant', toolCards: [card] });
      continue;
    }
    if (record.kind === 'summary') {
      const created = createSummaryMessage(record);
      created.id = ++seq;
      messages.push(created);
      continue;
    }
    if (record.kind !== 'message' || (!record.content && !(record.attachments || []).length)) continue;
    const role = record.role === 'user' ? 'user' : 'assistant';
    const existing = role === 'assistant' ? findMessage(record.messageId) : null;
    const attachments = Array.isArray(record.attachments) ? record.attachments.filter((a) => a && typeof a === 'object').map((a) => ({
      id: String(a.id || a.attachmentId || ''),
      attachmentId: String(a.id || a.attachmentId || ''),
      kind: String(a.kind || ''),
      name: String(a.name || ''),
      mime: String(a.mime || ''),
      size: Number(a.size || 0),
      width: Number(a.width || 0),
      height: Number(a.height || 0),
      previewUrl: String(a.previewUrl || ''),
      truncated: Boolean(a.truncated),
    })) : [];
    if (existing) {
      existing.text = String(record.content || '');
      if (record.usage) existing.usage = record.usage;
      if (attachments.length) existing.attachments = attachments;
      continue;
    }
    messages.push({
      id: ++seq,
      role,
      text: String(record.content || ''),
      messageId: record.messageId || '',
      attachments,
      streaming: false,
      cancelled: false,
      thinking: '',
      thinkingStreaming: false,
      toolCards: [],
      durationMs: null,
      usage: record.usage || null,
    });
  }
  return messages;
}
