/** 远程文件上传队列（并发控制 / 进度 / 取消 / 重试），纯状态机，可独立测试。 */

export const UPLOAD_STATUS = Object.freeze({
  queued: 'queued',
  uploading: 'uploading',
  success: 'success',
  error: 'error',
  cancelled: 'cancelled',
});

export function formatUploadLimit(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '';
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  return `${Math.round(n / (1024 * 1024))} MB`;
}

export function createUploadQueue({ uploadFn, concurrency = 2, maxBytes = 0, onUpdate = null } = {}) {
  let seq = 0;
  let disposed = false;
  const items = [];
  const active = new Map();

  function snapshot() {
    return items.map((item) => ({ ...item }));
  }

  function emit() {
    if (typeof onUpdate === 'function') onUpdate(snapshot());
  }

  function findItem(id) {
    return items.find((item) => item.id === id) || null;
  }

  function pump() {
    if (disposed) return;
    const limit = Math.max(1, Number(concurrency) || 1);
    while (active.size < limit) {
      const next = items.find((item) => item.status === UPLOAD_STATUS.queued);
      if (!next) break;
      start(next);
    }
  }

  async function start(item) {
    const controller = new AbortController();
    active.set(item.id, controller);
    item.status = UPLOAD_STATUS.uploading;
    item.progress = 0;
    item.error = '';
    emit();
    try {
      const result = await uploadFn({
        item,
        file: item.file,
        signal: controller.signal,
        controller,
        onProgress: (percent) => {
          if (item.status !== UPLOAD_STATUS.uploading) return;
          const value = Number(percent);
          if (Number.isFinite(value)) {
            item.progress = Math.max(0, Math.min(100, Math.round(value)));
            emit();
          }
        },
      });
      if (controller.signal.aborted) {
        item.status = UPLOAD_STATUS.cancelled;
      } else if (result?.ok) {
        item.status = UPLOAD_STATUS.success;
        item.progress = 100;
      } else {
        item.status = UPLOAD_STATUS.error;
        item.error = result?.message || '上传失败';
      }
    } catch (err) {
      if (controller.signal.aborted || err?.name === 'AbortError') {
        item.status = UPLOAD_STATUS.cancelled;
      } else {
        item.status = UPLOAD_STATUS.error;
        item.error = err?.message || '上传请求异常';
      }
    } finally {
      active.delete(item.id);
      emit();
      pump();
    }
  }

  function enqueue(fileList, options = {}) {
    const files = Array.from(fileList || []).filter(Boolean);
    const targetDir = options.dir || '';
    const ids = [];
    for (const file of files) {
      seq += 1;
      const id = `upload-${seq}`;
      const size = Number(file.size) || 0;
      const tooLarge = maxBytes > 0 && size > maxBytes;
      items.push({
        id,
        file,
        name: file.name || `file-${seq}`,
        size,
        dir: targetDir,
        status: tooLarge ? UPLOAD_STATUS.error : UPLOAD_STATUS.queued,
        progress: 0,
        error: tooLarge ? `文件超过大小上限 (${formatUploadLimit(maxBytes)})` : '',
      });
      ids.push(id);
    }
    emit();
    pump();
    return ids;
  }

  function cancel(id) {
    const item = findItem(id);
    if (!item) return false;
    if (item.status === UPLOAD_STATUS.queued) {
      item.status = UPLOAD_STATUS.cancelled;
      emit();
      return true;
    }
    if (item.status === UPLOAD_STATUS.uploading) {
      const controller = active.get(id);
      if (controller) {
        controller.abort();
        return true;
      }
    }
    return false;
  }

  function retry(id) {
    const item = findItem(id);
    if (!item || (item.status !== UPLOAD_STATUS.error && item.status !== UPLOAD_STATUS.cancelled)) return false;
    item.status = UPLOAD_STATUS.queued;
    item.progress = 0;
    item.error = '';
    emit();
    pump();
    return true;
  }

  function remove(id) {
    const index = items.findIndex((item) => item.id === id);
    if (index < 0) return false;
    if (items[index].status === UPLOAD_STATUS.uploading) cancel(id);
    items.splice(index, 1);
    emit();
    return true;
  }

  function clearFinished() {
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const status = items[i].status;
      if (status === UPLOAD_STATUS.success || status === UPLOAD_STATUS.error || status === UPLOAD_STATUS.cancelled) {
        items.splice(i, 1);
      }
    }
    emit();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const controller of active.values()) {
      try { controller.abort(); } catch { /* ignore */ }
    }
    active.clear();
  }

  return {
    enqueue,
    cancel,
    retry,
    remove,
    clearFinished,
    dispose,
    getItems: snapshot,
    hasActive: () => active.size > 0,
  };
}
