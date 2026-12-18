// 会话生命周期扩展请求：压缩、回退、恢复、分支、重命名、导出与彻底删除。
import { pluginEndpoint, toClientPath } from './protocol.js';

async function defaultDownload(url, options) {
  const client = await import('../api/client.js');
  return client.httpDownload(url, options);
}

export function createSessionOps({ call, sessionUrl, withClientQuery, tabId, options = {} }) {
  async function deleteSession(sessionId, { purge = false } = {}) {
    const extra = purge ? { purge: 1 } : {};
    return call(withClientQuery(sessionUrl(sessionId), extra), { method: 'DELETE' });
  }
  async function renameSession(sessionId, title) {
    return call(sessionUrl(sessionId), { method: 'PATCH', body: { clientId: tabId, title: String(title ?? '') } });
  }
  async function compact(sessionId, payload = {}) {
    const body = { clientId: tabId };
    if (payload.instructions) body.instructions = String(payload.instructions);
    if (payload.strategy) body.strategy = String(payload.strategy);
    if (Number.isInteger(payload.keepRecentTurns)) body.keepRecentTurns = payload.keepRecentTurns;
    return call(sessionUrl(sessionId, 'compact'), { method: 'POST', body });
  }
  async function rewind(sessionId, keepUserTurns) {
    return call(sessionUrl(sessionId, 'rewind'), { method: 'POST', body: { clientId: tabId, keepUserTurns: Number(keepUserTurns) } });
  }
  async function resume(sessionId, opts = {}) {
    const body = { clientId: tabId };
    if (opts.takeover) body.takeover = true;
    // 调用方（ensureSession）在恢复失败时会静默回退到新建会话，不弹出通用错误 toast。
    return call(sessionUrl(sessionId, 'resume'), { method: 'POST', body, suppressErrorToast: Boolean(opts.suppressErrorToast ?? true) });
  }
  async function fork(sessionId, title) {
    const body = { clientId: tabId };
    if (title) body.title = String(title);
    return call(sessionUrl(sessionId, 'fork'), { method: 'POST', body });
  }
  async function getContext(sessionId) {
    return call(withClientQuery(sessionUrl(sessionId, 'context'), {}), { method: 'GET' });
  }
  async function exportSession(sessionId, format = 'md') {
    const fmt = String(format || '').toLowerCase() === 'json' ? 'json' : 'md';
    const base = pluginEndpoint('api', 'sessions', encodeURIComponent(sessionId), 'export');
    const download = typeof options.download === 'function' ? options.download : defaultDownload;
    return download(toClientPath(base), { params: { clientId: tabId, format: fmt } });
  }
  async function uploadAttachment(sessionId, payload = {}) {
    const body = { ...payload, clientId: payload.clientId || tabId };
    return call(sessionUrl(sessionId, 'attachments'), { method: 'POST', body });
  }
  async function deleteAttachment(sessionId, attId) {
    return call(withClientQuery(sessionUrl(sessionId, 'attachments', encodeURIComponent(attId)), {}), { method: 'DELETE' });
  }
  function attachmentUrl(sessionId, attId) {
    return pluginEndpoint('api', 'sessions', encodeURIComponent(sessionId), 'attachments', encodeURIComponent(attId));
  }
  return {
    deleteSession, renameSession, compact, rewind, resume, fork, getContext, exportSession,
    uploadAttachment, deleteAttachment, attachmentUrl,
  };
}
