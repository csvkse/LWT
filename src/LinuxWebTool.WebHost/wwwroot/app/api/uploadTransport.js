import { describeRemoteProxyFailure, isNodeMissingResponse } from './requestErrors.js';

/** XHR 上传（multipart/form-data），仅由 api/client.js 调用以支持进度与取消。 */
export function xhrUploadWithProgress({ targetUrl, file, onProgress, signal, activeNode, proxied, onUnauthorized, notifyError } = {}) {
  const formData = new FormData();
  formData.append('file', file);
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    let settled = false;
    const finish = (result) => { if (!settled) { settled = true; resolve(result); } };
    const onAbortSignal = () => { try { xhr.abort(); } catch { /* ignore */ } };
    if (signal) {
      if (signal.aborted) { finish({ ok: false, aborted: true, status: 0, data: null, message: '已取消上传' }); return; }
      signal.addEventListener('abort', onAbortSignal, { once: true });
    }
    const cleanup = () => { if (signal) signal.removeEventListener('abort', onAbortSignal); };
    xhr.open('POST', targetUrl, true);
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.onuploadprogress = (evt) => {
      if (!evt.lengthComputable || !evt.total) return;
      try { onProgress?.(Math.round((evt.loaded / evt.total) * 100)); } catch { /* ignore */ }
    };
    xhr.onerror = () => { cleanup(); notifyError?.('网络请求失败，请检查服务是否可达'); finish({ ok: false, status: 0, data: null, message: '网络请求失败' }); };
    xhr.onabort = () => { cleanup(); finish({ ok: false, aborted: true, status: 0, data: null, message: '已取消上传' }); };
    xhr.onload = () => {
      cleanup();
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch { data = null; }
      const status = xhr.status;
      if (status === 401) {
        onUnauthorized?.();
        notifyError?.('登录已失效，请重新登录');
        finish({ ok: false, status: 401, data, message: '未授权' });
        return;
      }
      if (status < 200 || status >= 300) {
        let message = (data && (data.message || data.Message)) || `上传失败（${status}）`;
        if (proxied && (status === 502 || status === 503 || status === 504 || isNodeMissingResponse(status, data))) {
          message = describeRemoteProxyFailure(activeNode, status, data, message);
        }
        notifyError?.(message);
        finish({ ok: false, status, data, message });
        return;
      }
      try { onProgress?.(100); } catch { /* ignore */ }
      finish({ ok: true, status, data });
    };
    try { xhr.send(formData); } catch { finish({ ok: false, status: 0, data: null, message: '上传请求发送失败' }); }
  });
}
