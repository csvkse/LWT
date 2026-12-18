// 上下文控制器：context_usage / context_compacted 事件归并、GET context 初始化与手动压缩。
import { computed, ref } from 'vue';
import { contextTone, contextUsageLabel, formatTokenCount, normalizeContextUsage } from './AssistantContextState.js';

const CONFLICT_MESSAGES = Object.freeze({
  SESSION_LOCKED: '会话已被其他标签页接管，请点击「接管会话」或新建对话',
  SESSION_BUSY: '会话正在处理上一条消息，请稍候再试',
  SESSION_CLOSED: '会话已关闭，请新建对话',
  APPROVAL_MISMATCH: '审批参数不一致（可能已变更），请重新发起操作',
  APPROVAL_EXPIRED: '审批已超时失效，请重新操作',
  APPROVAL_CONSUMED: '该审批已处理，请勿重复提交',
  STRONG_CONFIRM_REQUIRED: '高危操作需要勾选强确认后重试',
});

function errorTextOf(result, fallback = '请求失败') {
  const code = result?.data?.error?.code;
  if (code && CONFLICT_MESSAGES[code]) return `${CONFLICT_MESSAGES[code]}（${code}）`;
  const backendMessage = result?.data?.error?.message;
  if (backendMessage && backendMessage !== `请求失败（${result?.status}）`) return backendMessage;
  if (result?.message) return result.message;
  if (result?.status) return `请求失败（${result.status}）`;
  return fallback;
}

export function useAssistantContext({ getClient, getSessionId, isBusy, appendSummary, onError, onNotice } = {}) {
  const contextUsage = ref(null);
  const compacting = ref(false);
  const contextLabel = computed(() => contextUsageLabel(contextUsage.value));
  const contextToneName = computed(() => contextTone(contextUsage.value));
  const canCompact = computed(() => Boolean(getSessionId?.()) && !isBusy?.() && !compacting.value);
  const compactDisabledReason = computed(() => {
    if (compacting.value) return '正在压缩上下文…';
    if (isBusy?.()) return '助手正在处理消息，完成后再压缩';
    if (!getSessionId?.()) return '会话尚未就绪，暂不可压缩';
    return '压缩上下文';
  });

  function applyCompacted(payload = {}) {
    const base = contextUsage.value || {};
    contextUsage.value = normalizeContextUsage({
      ...base,
      estimatedTokens: payload.tokensAfter ?? base.estimatedTokens,
      contextWindow: payload.contextWindow ?? base.contextWindow,
      usagePct: payload.usagePct ?? base.usagePct,
      summaryId: payload.summaryId ?? base.summaryId,
      lastCompactedAt: payload.compactedAt || payload.createdAt || base.lastCompactedAt,
      compactStrategy: payload.strategy || base.compactStrategy,
    });
  }

  function handleEvent(type, payload = {}) {
    if (type === 'context_usage') {
      contextUsage.value = normalizeContextUsage({ ...(contextUsage.value || {}), ...(payload || {}) });
      return;
    }
    if (type === 'context_compacted') {
      applyCompacted(payload || {});
      appendSummary?.(payload || {});
      onNotice?.(`上下文已压缩：${formatTokenCount(payload?.tokensBefore)} → ${formatTokenCount(payload?.tokensAfter)} tokens`);
      return;
    }
    if (type === 'context_compact_failed') {
      onError?.(payload?.message || '上下文压缩失败，已保留原始历史');
    }
  }

  async function refresh() {
    const client = getClient?.();
    const id = getSessionId?.();
    if (!client || !id || typeof client.getContext !== 'function') return null;
    try {
      const result = await client.getContext(id);
      if (result?.ok && result.data) {
        contextUsage.value = normalizeContextUsage(result.data);
        return contextUsage.value;
      }
    } catch { /* 上下文初始化失败不阻塞对话 */ }
    return null;
  }

  async function compact(instructions = '') {
    if (compacting.value) return false;
    if (isBusy?.()) { onNotice?.('助手正在处理消息，请完成后再压缩上下文'); return false; }
    const client = getClient?.();
    const id = getSessionId?.();
    if (!client || !id || typeof client.compact !== 'function') {
      onError?.('当前会话尚不可压缩');
      return false;
    }
    compacting.value = true;
    try {
      const payload = {};
      const text = String(instructions ?? '').trim();
      if (text) payload.instructions = text;
      const result = await client.compact(id, payload);
      if (!result?.ok) {
        onError?.(errorTextOf(result, '压缩上下文失败'));
        return false;
      }
      const data = result.data || {};
      if (!data.compacted) {
        onNotice?.(data.reason === 'nothing_to_compact' || !data.reason ? '当前上下文无需压缩' : String(data.reason));
        await refresh();
        return false;
      }
      applyCompacted({ ...data, createdAt: data.createdAt || data.compactedAt });
      onNotice?.(`上下文已压缩：${formatTokenCount(data.tokensBefore)} → ${formatTokenCount(data.tokensAfter)} tokens`);
      appendSummary?.({ ...data, createdAt: data.createdAt || data.compactedAt });
      await refresh();
      return true;
    } catch (error) {
      onError?.(error?.message || '压缩上下文失败');
      return false;
    } finally {
      compacting.value = false;
    }
  }

  function reset() {
    contextUsage.value = null;
    compacting.value = false;
  }

  return {
    contextUsage, compacting, contextLabel, contextTone: contextToneName, canCompact, compactDisabledReason,
    refresh, compact, handleEvent, reset, applyCompacted,
  };
}
