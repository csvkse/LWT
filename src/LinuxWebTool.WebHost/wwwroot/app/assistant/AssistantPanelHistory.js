// 历史会话控制器：拉取摘要、恢复会话、重命名、彻底删除、导出与分支。
import { ref } from 'vue';
import { normalizeHistoryTitle } from './AssistantHistoryState.js';

function errorTextOf(result, fallback = '请求失败') {
  return result?.data?.error?.message || result?.message || fallback;
}

export function useAssistantHistory({
  getClient, getSessionId, applyHistory, clearSession, onError, cancelEdit,
  resumeSession, onNotice, onDeletedCurrent, isBusy,
}) {
  const historyOpen = ref(false);
  const historyItems = ref([]);
  const historyLoading = ref(false);

  async function refreshHistory() {
    const client = getClient();
    if (!client) { historyItems.value = []; return; }
    historyLoading.value = true;
    try {
      const result = await client.listSessions(20);
      if (result?.ok && Array.isArray(result.data)) historyItems.value = result.data;
      else onError(errorTextOf(result, '加载历史会话失败'));
    } finally {
      historyLoading.value = false;
    }
  }

  async function toggleHistory() {
    historyOpen.value = !historyOpen.value;
    if (historyOpen.value) await refreshHistory();
  }

  async function selectHistory(item) {
    const client = getClient();
    if (!client || !item?.sessionId) return;
    if (isBusy?.()) { onError('当前轮次运行中，无法切换会话'); return; }
    historyLoading.value = true;
    try {
      if (typeof resumeSession === 'function') {
        const resumed = await resumeSession(item.sessionId);
        if (!resumed?.ok) { onError(errorTextOf(resumed, '恢复会话失败')); return; }
        historyOpen.value = false;
        cancelEdit?.();
        return;
      }
      const result = await client.getHistory(item.sessionId);
      if (!result?.ok || !result.data) { onError(errorTextOf(result, '加载历史详情失败')); return; }
      applyHistory(result.data);
      if (item.sessionId !== getSessionId()) {
        try { client.closeEvents(); } catch { /* ignore */ }
        clearSession?.();
      }
      historyOpen.value = false;
      cancelEdit?.();
    } finally {
      historyLoading.value = false;
    }
  }

  async function renameHistory({ item, title } = {}) {
    const client = getClient();
    if (!client || !item?.sessionId) return { ok: false, message: '会话不存在' };
    const checked = normalizeHistoryTitle(title);
    if (!checked.ok) { onError(checked.message); return { ok: false, message: checked.message }; }
    const result = await client.renameSession(item.sessionId, checked.title);
    if (!result?.ok) { onError(errorTextOf(result, '重命名会话失败')); return result; }
    historyItems.value = historyItems.value.map((entry) => (entry.sessionId === item.sessionId ? { ...entry, title: checked.title } : entry));
    onNotice?.(`已重命名会话：${checked.title}`);
    return result;
  }

  async function deleteHistory(item) {
    const client = getClient();
    if (!client || !item?.sessionId) return { ok: false, message: '会话不存在' };
    const result = await client.deleteSession(item.sessionId, { purge: true });
    if (!result?.ok) { onError(errorTextOf(result, '删除会话失败')); return result; }
    historyItems.value = historyItems.value.filter((entry) => entry.sessionId !== item.sessionId);
    onNotice?.('已删除会话及其历史记录');
    if (item.sessionId === getSessionId() && typeof onDeletedCurrent === 'function') await onDeletedCurrent();
    return result;
  }

  async function exportHistory({ item, format } = {}) {
    const client = getClient();
    if (!client || !item?.sessionId) return { ok: false, message: '会话不存在' };
    const fmt = String(format || 'md').toLowerCase() === 'json' ? 'json' : 'md';
    const result = await client.exportSession(item.sessionId, fmt);
    if (result?.ok === false) { onError(errorTextOf(result, '导出会话失败')); return result; }
    onNotice?.(`已导出会话（${fmt === 'json' ? 'JSON' : 'Markdown'}）`);
    return result;
  }

  async function forkHistory(item) {
    const client = getClient();
    if (!client || !item?.sessionId) return { ok: false, message: '会话不存在' };
    if (isBusy?.()) { onError('当前轮次运行中，无法创建分支'); return { ok: false, message: 'busy' }; }
    const result = await client.fork(item.sessionId);
    if (!result?.ok) { onError(errorTextOf(result, '创建会话分支失败')); return result; }
    await refreshHistory();
    const cloneId = result.data?.sessionId;
    if (cloneId && typeof resumeSession === 'function') {
      const resumed = await resumeSession(cloneId);
      if (resumed?.ok) { historyOpen.value = false; cancelEdit?.(); }
      else onError(errorTextOf(resumed, '切换到分支会话失败'));
    }
    onNotice?.('已创建会话分支');
    return result;
  }

  return {
    historyOpen, historyItems, historyLoading, toggleHistory, refreshHistory, selectHistory,
    renameHistory, deleteHistory, exportHistory, forkHistory,
  };
}
