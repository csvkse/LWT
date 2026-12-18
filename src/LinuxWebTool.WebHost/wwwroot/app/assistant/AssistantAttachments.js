// 附件处理引擎：客户端图片压缩、文本读取、站内文件直引与快捷截屏（零第三方依赖）。
import { API } from '../config.js';
import {
  MAX_IMAGE_SOURCE_BYTES, MAX_IMAGE_BYTES, MAX_IMAGE_EDGE, IMAGE_QUALITY, MAX_TEXT_CHARS,
  TEXT_PREVIEW_CHARS, ALLOWED_IMAGE_MIMES, ALLOWED_TEXT_EXTENSIONS, MAX_PER_MESSAGE, MAX_TEXT_SOURCE_BYTES,
  attachmentFail, newLocalId, normalizeMime, fileExtension, baseName, formatBytes, isSvgFile,
  validateImageMeta, validateTextMeta, validateAttachmentFile, detectImageMime, looksLikeSvgBytes,
  computeScaledDimensions, utf8Length, utf8ToBase64, dataUrlByteSize, dataUrlToBlob,
  redactTextForAttachment, truncateTextContent, ensureTextUploadName, ensureImageUploadName,
  attachmentToInline, attachmentToUploadPayload, snapshotAttachments, displayAttachment,
} from './AssistantAttachmentCore.js';
import { captureScreenshot } from './AssistantScreenshot.js';

export { captureScreenshot };

export {
  MAX_PER_MESSAGE, MAX_IMAGE_SOURCE_BYTES, MAX_IMAGE_BYTES, MAX_IMAGE_EDGE, IMAGE_QUALITY, MAX_TEXT_SOURCE_BYTES,
  MAX_TEXT_CHARS, TEXT_PREVIEW_CHARS, ALLOWED_IMAGE_MIMES, ALLOWED_TEXT_EXTENSIONS,
  fileExtension, baseName, formatBytes, isSvgFile, validateImageMeta, validateTextMeta, validateAttachmentFile,
  detectImageMime, looksLikeSvgBytes, computeScaledDimensions, utf8Length, utf8ToBase64, dataUrlByteSize,
  dataUrlToBlob, redactTextForAttachment, truncateTextContent, ensureTextUploadName, ensureImageUploadName,
  attachmentToInline, attachmentToUploadPayload, snapshotAttachments, displayAttachment,
};

function fail(code, message) { return attachmentFail(code, message); }
function readFileAsDataUrl(blob, options = {}) {
  if (typeof options.readAsDataUrl === 'function') return Promise.resolve(options.readAsDataUrl(blob));
  return new Promise((resolve, reject) => {
    if (typeof FileReader === 'function') {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error || new Error('文件读取失败'));
      reader.readAsDataURL(blob);
      return;
    }
    if (blob && typeof blob.arrayBuffer === 'function' && typeof btoa === 'function') {
      blob.arrayBuffer().then((buffer) => {
        const data = new Uint8Array(buffer);
        let binary = '';
        for (let i = 0; i < data.length; i += 0x8000) binary += String.fromCharCode(...data.subarray(i, i + 0x8000));
        resolve(`data:${blob.type || 'application/octet-stream'};base64,${btoa(binary)}`);
      }).catch(reject);
      return;
    }
    reject(new Error('当前环境不支持文件读取'));
  });
}
function readFileAsText(file, options = {}) {
  if (typeof options.readAsText === 'function') return Promise.resolve(options.readAsText(file));
  if (file && typeof file.text === 'function' && typeof FileReader !== 'function') return file.text();
  return new Promise((resolve, reject) => {
    if (typeof FileReader === 'function') {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error || new Error('文件读取失败'));
      reader.readAsText(file);
      return;
    }
    if (file && typeof file.text === 'function') { file.text().then(resolve, reject); return; }
    reject(new Error('当前环境不支持文本读取'));
  });
}
async function readFileAsBytes(file, options = {}) {
  if (typeof options.readAsBytes === 'function') {
    const raw = await options.readAsBytes(file);
    if (raw instanceof Uint8Array) return raw;
    if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
    return new Uint8Array(raw);
  }
  if (file && typeof file.arrayBuffer === 'function') return new Uint8Array(await file.arrayBuffer());
  if (file && typeof file.slice === 'function' && typeof FileReader === 'function') {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(new Uint8Array(reader.result));
      reader.onerror = () => reject(reader.error || new Error('文件读取失败'));
      reader.readAsArrayBuffer(file);
    });
  }
  throw new Error('当前环境不支持二进制读取');
}

function makeCanvas(width, height, options = {}) {
  if (typeof options.createCanvas === 'function') return options.createCanvas(width, height);
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    return canvas;
  }
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(width, height);
  throw new Error('当前浏览器不支持 Canvas 压缩');
}
async function tryEncodeCanvas(canvas, mime, quality, options = {}) {
  if (typeof options.encodeCanvas === 'function') return options.encodeCanvas(canvas, mime, quality);
  let blob = null;
  if (typeof canvas.convertToBlob === 'function') {
    try { blob = await canvas.convertToBlob({ type: mime, quality }); } catch { blob = null; }
  } else if (typeof canvas.toBlob === 'function') {
    blob = await new Promise((resolve) => {
      try { canvas.toBlob(resolve, mime, quality); } catch { resolve(null); }
    });
  }
  if (blob) {
    const dataUrl = await readFileAsDataUrl(blob, options);
    const outMime = normalizeMime(blob.type) || normalizeMime((/^data:([^;,]+)/.exec(dataUrl) || [])[1]) || mime;
    return { dataUrl, mime: outMime, byteSize: Number(blob.size) || dataUrlByteSize(dataUrl) };
  }
  if (typeof canvas.toDataURL === 'function') {
    const dataUrl = canvas.toDataURL(mime, quality);
    if (!dataUrl || dataUrl === 'data:,') return null;
    const outMime = normalizeMime((/^data:([^;,]+)/.exec(dataUrl) || [])[1]) || mime;
    return { dataUrl, mime: outMime, byteSize: dataUrlByteSize(dataUrl) };
  }
  return null;
}
async function encodeCanvas(canvas, options = {}) {
  const quality = Number(options.quality) > 0 ? Number(options.quality) : IMAGE_QUALITY;
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : MAX_IMAGE_BYTES;
  let encoded = await tryEncodeCanvas(canvas, 'image/webp', quality, options);
  if (!encoded || encoded.mime !== 'image/webp') encoded = await tryEncodeCanvas(canvas, 'image/jpeg', quality, options);
  if (!encoded) return fail('ATTACHMENT_UNSUPPORTED', '图片压缩失败');
  for (const nextQuality of [0.7, 0.6]) {
    if (encoded.byteSize <= maxBytes) break;
    const retry = await tryEncodeCanvas(canvas, encoded.mime === 'image/png' ? 'image/jpeg' : encoded.mime, nextQuality, options);
    if (retry) encoded = retry;
  }
  if (encoded.byteSize > maxBytes) return fail('ATTACHMENT_TOO_LARGE', '压缩后图片仍超过 1.5 MiB 上限');
  return { ok: true, ...encoded };
}
async function decodeImage(file, bytes, mime, options = {}) {
  if (typeof options.decodeImage === 'function') return options.decodeImage(file, bytes, mime);
  const factory = options.createImageBitmap || (typeof createImageBitmap === 'function' ? createImageBitmap.bind(globalThis) : null);
  if (!factory) throw new Error('当前浏览器不支持图片解码');
  const blob = typeof Blob === 'function' ? new Blob([bytes], { type: mime }) : file;
  const bitmap = await factory(blob);
  return {
    source: bitmap, width: Number(bitmap?.width) || 0, height: Number(bitmap?.height) || 0,
    close: () => { try { bitmap?.close?.(); } catch { /* ignore */ } },
  };
}

export async function processImageFile(file, options = {}) {
  const meta = validateImageMeta(file);
  if (!meta.ok) return meta;
  let bytes;
  try { bytes = await readFileAsBytes(file, options); } catch (error) { return fail('ATTACHMENT_UNSUPPORTED', error?.message || '图片读取失败'); }
  if (!bytes || !bytes.length) return fail('ATTACHMENT_UNSUPPORTED', '图片文件为空');
  if (bytes.length > MAX_IMAGE_SOURCE_BYTES) return fail('ATTACHMENT_TOO_LARGE', '图片超过 8 MiB 上限');
  if (looksLikeSvgBytes(bytes)) return fail('ATTACHMENT_FORBIDDEN', 'SVG 图片禁止上传');
  const detected = detectImageMime(bytes);
  if (!detected) return fail('ATTACHMENT_MAGIC_MISMATCH', '图片格式不受支持或文件已损坏');
  const declared = normalizeMime(file?.type || file?.mime);
  if (declared && declared !== 'application/octet-stream' && declared !== detected) return fail('ATTACHMENT_MAGIC_MISMATCH', '声明的图片类型与文件内容不一致');
  const ext = fileExtension(file?.name);
  const extMime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }[ext];
  if (extMime && extMime !== detected) return fail('ATTACHMENT_MAGIC_MISMATCH', '文件扩展名与图片内容不一致');
  let decoded;
  try { decoded = await decodeImage(file, bytes, detected, options); } catch (error) {
    return fail('ATTACHMENT_UNSUPPORTED', error?.message || '当前浏览器不支持图片解码');
  }
  try {
    const width = Number(decoded?.width) || 0;
    const height = Number(decoded?.height) || 0;
    if (!width || !height) return fail('ATTACHMENT_UNSUPPORTED', '无法读取图片尺寸');
    const target = computeScaledDimensions(width, height, options.maxEdge || MAX_IMAGE_EDGE);
    const canvas = makeCanvas(target.width, target.height, options);
    const ctx = canvas.getContext && canvas.getContext('2d');
    if (!ctx || typeof ctx.drawImage !== 'function') return fail('ATTACHMENT_UNSUPPORTED', '当前浏览器不支持 Canvas 压缩');
    if ('imageSmoothingEnabled' in ctx) ctx.imageSmoothingEnabled = true;
    if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(decoded.source, 0, 0, target.width, target.height);
    const encoded = await encodeCanvas(canvas, options);
    if (!encoded.ok) return encoded;
    const name = ensureImageUploadName(file?.name || `image`, encoded.mime);
    return {
      ok: true,
      attachment: {
        localId: newLocalId(options), kind: 'image', name, originalName: String(file?.name || name), mime: encoded.mime,
        size: encoded.byteSize, width: target.width, height: target.height, dataUrl: encoded.dataUrl,
        preview: encoded.dataUrl, truncated: false, source: options.source || 'file',
      },
    };
  } finally {
    try { decoded?.close?.(); } catch { /* ignore */ }
  }
}

export async function readTextFile(file, options = {}) {
  const meta = validateTextMeta(file);
  if (!meta.ok) return meta;
  let raw;
  try { raw = await readFileAsText(file, options); } catch (error) { return fail('ATTACHMENT_UNSUPPORTED', error?.message || '文本读取失败'); }
  if (raw.includes('\u0000')) return fail('ATTACHMENT_UNSUPPORTED', '文本附件包含二进制内容');
  const limited = truncateTextContent(raw, options.maxChars || MAX_TEXT_CHARS);
  const text = redactTextForAttachment(limited.text);
  const name = String(file?.name || 'attachment.txt');
  return {
    ok: true,
    attachment: {
      localId: newLocalId(options), kind: 'text', name, mime: meta.mime || 'text/plain',
      size: Number(file?.size) || utf8Length(raw), text,
      preview: text.slice(0, Number(options.previewChars) || TEXT_PREVIEW_CHARS),
      truncated: Boolean(limited.truncated), source: options.source || 'file',
    },
  };
}
export async function processAttachmentFile(file, options = {}) {
  const meta = validateAttachmentFile(file);
  if (!meta.ok) return meta;
  return meta.kind === 'image' ? processImageFile(file, options) : readTextFile(file, options);
}
export async function processAttachmentFiles(files, options = {}) {
  const list = Array.from(files || []);
  const max = Number(options.maxCount) > 0 ? Number(options.maxCount) : MAX_PER_MESSAGE;
  const existing = Number(options.existingCount) || 0;
  const attachments = [];
  const errors = [];
  for (const file of list) {
    if (existing + attachments.length >= max) {
      errors.push({ code: 'ATTACHMENT_LIMIT', message: `单条消息最多 ${max} 个附件`, name: String(file?.name || '') });
      break;
    }
    const result = await processAttachmentFile(file, options);
    if (result.ok) attachments.push(result.attachment);
    else errors.push({ code: result.code, message: result.message, name: String(file?.name || '') });
  }
  return { attachments, errors };
}

const SITE_IMAGE_MIMES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
async function loadAuthorizedImage(url, options) {
  if (typeof options.loadImage === 'function') return options.loadImage(url);
  if (typeof Image !== 'function') throw new Error('当前环境不支持图片读取');
  const image = new Image();
  await new Promise((resolve, reject) => {
    image.onload = () => resolve();
    image.onerror = () => reject(new Error('图片加载失败'));
    image.src = url;
  });
  return image;
}
async function readSiteImageFile(targetPath, mime, options) {
  try {
    const client = await import('../api/client.js');
    const buildUrl = typeof options.buildAuthorizedUrl === 'function' ? options.buildAuthorizedUrl : client.buildAuthorizedUrl;
    const url = buildUrl(API.files.thumbnail, { path: targetPath, target: options.target || 'container', w: 1600 });
    const image = await loadAuthorizedImage(url, options);
    const width = Number(image.naturalWidth || image.width) || 0;
    const height = Number(image.naturalHeight || image.height) || 0;
    if (!width || !height) return fail('ATTACHMENT_UNSUPPORTED', '无法读取图片尺寸');
    const target = computeScaledDimensions(width, height, options.maxEdge || MAX_IMAGE_EDGE);
    const canvas = makeCanvas(target.width, target.height, options);
    const ctx = canvas.getContext && canvas.getContext('2d');
    if (!ctx || typeof ctx.drawImage !== 'function') return fail('ATTACHMENT_UNSUPPORTED', '当前浏览器不支持 Canvas 压缩');
    ctx.drawImage(image, 0, 0, target.width, target.height);
    const encoded = await encodeCanvas(canvas, options);
    if (!encoded.ok) return encoded;
    return {
      ok: true,
      attachment: {
        localId: newLocalId(options), kind: 'image', name: ensureImageUploadName(baseName(targetPath) || 'site-image', encoded.mime),
        originalName: baseName(targetPath), mime: encoded.mime, size: encoded.byteSize,
        width: target.width, height: target.height, dataUrl: encoded.dataUrl,
        preview: encoded.dataUrl, truncated: false, sourcePath: targetPath, source: 'site',
      },
    };
  } catch (error) {
    return fail('ATTACHMENT_UNSUPPORTED', error?.message || '读取站内图片失败');
  }
}
export async function readSiteFile(path, options = {}) {
  const targetPath = String(path ?? '').trim();
  if (!targetPath) return fail('INVALID_ARGUMENT', '请输入站内文件路径');
  const imageMime = SITE_IMAGE_MIMES[fileExtension(targetPath)];
  if (imageMime) return readSiteImageFile(targetPath, imageMime, options);
  const request = typeof options.request === 'function'
    ? options.request
    : async (url, requestOptions) => (await import('../api/client.js')).http(url, requestOptions);
  const result = await request(API.files.content, {
    method: 'GET',
    params: { path: targetPath, target: options.target || 'container', mode: 'text', maxBytes: Number(options.maxBytes) || 131072 },
  });
  if (!result?.ok) {
    const message = result?.data?.message || result?.data?.Message || result?.message || '读取站内文件失败';
    return fail(result?.data?.error?.code || 'FILE_READ_FAILED', message);
  }
  const data = result.data || {};
  if (data.isBinary || data.IsBinary) return fail('ATTACHMENT_UNSUPPORTED', '该文件为二进制文件，无法作为文本引用');
  const raw = typeof data.content === 'string' ? data.content : (typeof data.Content === 'string' ? data.Content : '');
  if (!raw) return fail('ATTACHMENT_UNSUPPORTED', '该文件为空');
  const limited = truncateTextContent(raw, options.maxChars || MAX_TEXT_CHARS);
  const text = redactTextForAttachment(limited.text);
  const name = String(data.name || baseName(targetPath) || 'site-file.txt');
  return {
    ok: true,
    attachment: {
      localId: newLocalId(options), kind: 'text', name, mime: 'text/plain',
      size: Number(data.size ?? data.Size) || utf8Length(raw), text,
      preview: text.slice(0, Number(options.previewChars) || TEXT_PREVIEW_CHARS),
      truncated: Boolean(limited.truncated || data.truncated || data.Truncated),
      sourcePath: targetPath, source: 'site',
    },
  };
}

export async function downloadAttachment(att, options = {}) {
  if (!att || typeof att !== 'object') return { ok: false, message: '附件不可下载' };
  const clientId = String(options.clientId || '');
  if (att.previewUrl) {
    const client = await import('../api/client.js');
    const { toClientPath } = await import('./protocol.js');
    return client.httpDownload(toClientPath(att.previewUrl), { params: clientId ? { clientId } : {} });
  }
  if (att.dataUrl) {
    const blob = dataUrlToBlob(att.dataUrl);
    if (!blob) return { ok: false, message: '附件不可下载' };
    const client = await import('../api/client.js');
    return client.downloadBlob(blob, att.name || 'attachment');
  }
  if (att.text) {
    const client = await import('../api/client.js');
    const blob = new Blob([String(att.text)], { type: 'text/plain;charset=utf-8' });
    return client.downloadBlob(blob, att.name || 'attachment.txt');
  }
  return { ok: false, message: '附件不可下载' };
}
