// 助手附件组合控制器：待发送队列、文件/粘贴/拖拽处理、站内文件直引、快捷截屏与上传。
import { ref } from 'vue';
import {
  MAX_PER_MESSAGE,
  processAttachmentFiles,
  readSiteFile,
  captureScreenshot,
  attachmentToInline,
  attachmentToUploadPayload,
  snapshotAttachments,
  displayAttachment,
} from './AssistantAttachments.js';

export function useAssistantAttachments({
  onError, onNotice, options = {},
} = {}) {
  const pending = ref([]);
  const uploading = ref(false);

  function clear() { pending.value = []; }
  function remove(id) {
    pending.value = pending.value.filter((item) => item.localId !== id && item.id !== id && item.attachmentId !== id);
  }
  function snapshot() { return snapshotAttachments(pending.value); }
  function limitReached() {
    if (pending.value.length < MAX_PER_MESSAGE) return false;
    onError?.(`单条消息最多 ${MAX_PER_MESSAGE} 个附件`);
    return true;
  }

  async function addFiles(files) {
    const list = Array.from(files || []);
    if (!list.length) return [];
    if (limitReached()) return [];
    const { attachments, errors } = await processAttachmentFiles(list, {
      ...options,
      existingCount: pending.value.length,
    });
    if (attachments.length) pending.value = [...pending.value, ...attachments].slice(0, MAX_PER_MESSAGE);
    if (errors.length) onError?.(errors[0]?.message || '附件处理失败');
    return attachments;
  }

  async function addSiteFile(path) {
    if (limitReached()) return null;
    const result = await readSiteFile(path, options);
    if (!result.ok) {
      onError?.(result.message || '读取站内文件失败');
      return null;
    }
    pending.value = [...pending.value, result.attachment].slice(0, MAX_PER_MESSAGE);
    onNotice?.(`已引用站内文件：${result.attachment.name}`);
    return result.attachment;
  }

  async function captureScreen() {
    if (limitReached()) return null;
    const result = await captureScreenshot(options);
    if (!result.ok) {
      onError?.(result.message || '截屏失败');
      return null;
    }
    pending.value = [...pending.value, result.attachment].slice(0, MAX_PER_MESSAGE);
    return result.attachment;
  }

  async function uploadList(sessionId, client, list) {
    const items = Array.isArray(list) ? list : [];
    if (!items.length) return { ok: true, ids: [], metas: [], inline: [], display: [] };
    if (!client || typeof client.uploadAttachment !== 'function') {
      const inline = items.map(attachmentToInline).filter(Boolean);
      return { ok: true, ids: [], metas: [], inline, display: items.map((item) => displayAttachment(item)) };
    }
    uploading.value = true;
    try {
      const clientId = client.tabId || (typeof client.getState === 'function' ? client.getState()?.tabId : '') || '';
      const ids = [];
      const metas = [];
      const display = [];
      for (const item of items) {
        const payload = attachmentToUploadPayload(item, clientId);
        if (!payload) return { ok: false, message: `附件 ${item?.name || ''} 无法上传` };
        const result = await client.uploadAttachment(sessionId, payload);
        const meta = result?.data?.id ? result.data : result?.data?.attachments?.[0];
        if (!result?.ok || !meta?.id) {
          return {
            ok: false,
            message: result?.data?.error?.message || result?.message || `上传附件失败：${item?.name || ''}`,
          };
        }
        ids.push(meta.id);
        metas.push(meta);
        display.push(displayAttachment(item, meta));
      }
      return { ok: true, ids, metas, inline: [], display };
    } finally {
      uploading.value = false;
    }
  }

  return {
    pending, uploading, addFiles, addSiteFile, captureScreen, remove, clear, snapshot, uploadList,
  };
}
