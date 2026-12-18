// 离线 Office 预览依赖懒加载器：全部脚本位于本机 vendor/office，按需注入且 Promise 去重。
import { buildAuthorizedUrl } from '../../api/client.js';
import { API } from '../../config.js';

export const OFFICE_PREVIEW_MAX_BYTES = 20 * 1024 * 1024;

const VENDOR_SCRIPTS = {
  jszip: { file: 'jszip.min.js', globalName: 'JSZip' },
  docx: { file: 'docx-preview.min.js', globalName: 'docx' },
  xlsx: { file: 'xlsx.full.min.js', globalName: 'XLSX' },
};
const scriptPromises = new Map();

function readGlobal(name) {
  const win = typeof window !== 'undefined' ? window : null;
  if (win && win[name]) return win[name];
  const root = typeof globalThis !== 'undefined' ? globalThis : null;
  return root ? root[name] : undefined;
}

function loadVendorScript(key) {
  const spec = VENDOR_SCRIPTS[key];
  if (!spec) return Promise.reject(new Error(`未知离线预览脚本: ${key}`));
  const ready = readGlobal(spec.globalName);
  if (ready) return Promise.resolve(ready);
  if (scriptPromises.has(key)) return scriptPromises.get(key);
  const promise = new Promise((resolve, reject) => {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
      reject(new Error('当前环境不支持脚本加载'));
      return;
    }
    const selector = `script[data-lwt-office-vendor="${key}"]`;
    const existing = typeof document.querySelector === 'function' ? document.querySelector(selector) : null;
    const script = existing || document.createElement('script');
    const finish = (ok) => {
      if (typeof script.removeEventListener === 'function') {
        script.removeEventListener('load', onLoad);
        script.removeEventListener('error', onError);
      }
      if (!ok) { reject(new Error(`离线预览脚本加载失败: ${spec.file}`)); return; }
      const value = readGlobal(spec.globalName);
      if (value) resolve(value);
      else reject(new Error(`离线预览脚本未暴露全局对象: ${spec.globalName}`));
    };
    const onLoad = () => finish(true);
    const onError = () => finish(false);
    if (typeof script.addEventListener === 'function') {
      script.addEventListener('load', onLoad);
      script.addEventListener('error', onError);
    }
    if (!existing) {
      script.src = `./vendor/office/${spec.file}`;
      script.async = true;
      script.dataset.lwtOfficeVendor = key;
      const host = document.head || document.body || document.documentElement;
      if (!host || typeof host.appendChild !== 'function') { reject(new Error('无法挂载离线预览脚本')); return; }
      host.appendChild(script);
    }
  }).catch((error) => {
    scriptPromises.delete(key);
    throw error;
  });
  scriptPromises.set(key, promise);
  return promise;
}

/** 懒加载 JSZip，返回 window.JSZip。 */
export function loadJsZip() {
  return loadVendorScript('jszip');
}

/** 懒加载 JSZip 与 docx-preview，返回 { docx: window.docx, JSZip: window.JSZip }。 */
export async function loadDocxPreview() {
  const JSZip = await loadVendorScript('jszip');
  const docx = await loadVendorScript('docx');
  return { docx, JSZip };
}

/** 懒加载 SheetJS，返回 window.XLSX。 */
export function loadSheetJs() {
  return loadVendorScript('xlsx');
}

/** 以当前登录会话读取文件二进制内容（支持 AbortSignal）。 */
export async function fetchOfficeArrayBuffer(filePath, target, { signal } = {}) {
  const url = buildAuthorizedUrl(API.files.download, { path: filePath, target: target || 'container', inline: 1 });
  const root = typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : null);
  const owner = root && typeof root.fetch === 'function' ? root : (typeof window !== 'undefined' ? window : null);
  const fetchImpl = owner ? owner.fetch : null;
  if (typeof fetchImpl !== 'function') throw new Error('当前环境不支持文件读取');
  const response = await fetchImpl.call(owner, url, { credentials: 'same-origin', signal });
  if (!response || !response.ok) {
    const status = response && response.status ? response.status : '';
    throw new Error(status ? `文件读取失败 (${status})` : '文件读取失败');
  }
  return response.arrayBuffer();
}
