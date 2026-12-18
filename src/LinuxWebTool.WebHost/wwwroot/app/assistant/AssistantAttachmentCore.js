// 附件校验与编解码纯函数：类型/魔数校验、尺寸缩放、文本脱敏截断与载荷转换。
import { redactString } from './policy.js';

export const MAX_PER_MESSAGE = 4;
export const MAX_IMAGE_SOURCE_BYTES = 8 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 1.5 * 1024 * 1024;
export const MAX_IMAGE_EDGE = 1600;
export const IMAGE_QUALITY = 0.82;
export const MAX_TEXT_SOURCE_BYTES = 256 * 1024;
export const MAX_TEXT_CHARS = 32 * 1024;
export const TEXT_PREVIEW_CHARS = 1600;
export const ALLOWED_IMAGE_MIMES = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
export const ALLOWED_TEXT_EXTENSIONS = Object.freeze([
  '.txt', '.log', '.md', '.json', '.yaml', '.yml', '.toml', '.ini', '.conf', '.sh', '.ps1',
  '.js', '.ts', '.cs', '.go', '.py', '.css', '.html', '.csv', '.xml',
]);
const IMAGE_EXT_MIME = Object.freeze({
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
});
const MIME_EXT = Object.freeze({ 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' });
const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[ A-Z0-9]*-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY[ A-Z0-9]*-----|$)/g;
const CLOUD_KEY_RE = /\b(?:AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;
let localSeq = 0;

export function attachmentFail(code, message) { return { ok: false, code, message }; }
export function newLocalId(options = {}) {
  localSeq += 1;
  const stamp = typeof options.now === 'function' ? Number(options.now()) || 0 : Date.now();
  return `local_${stamp}_${localSeq}`;
}
export function normalizeMime(value) { return String(value || '').toLowerCase().split(';')[0].trim(); }
export function fileExtension(name) {
  const value = String(name || '').toLowerCase();
  const index = value.lastIndexOf('.');
  return index > 0 ? value.slice(index) : '';
}
export function baseName(path) {
  const parts = String(path || '').split(/[\\/]/);
  return parts[parts.length - 1] || String(path || '');
}
export function formatBytes(value) {
  const size = Number(value);
  if (!Number.isFinite(size) || size <= 0) return '0 B';
  if (size < 1024) return `${Math.round(size)} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}
export function isSvgFile(name, mime) {
  return /svg/i.test(String(mime || '')) || fileExtension(name) === '.svg';
}
export function validateImageMeta(input = {}) {
  const name = String(input.name || '');
  const mime = normalizeMime(input.type || input.mime);
  const size = Number(input.size);
  if (isSvgFile(name, mime)) return attachmentFail('ATTACHMENT_FORBIDDEN', 'SVG 图片禁止上传');
  const extMime = IMAGE_EXT_MIME[fileExtension(name)] || '';
  const resolved = mime || extMime;
  if (!resolved || !ALLOWED_IMAGE_MIMES.includes(resolved)) return attachmentFail('ATTACHMENT_UNSUPPORTED', '仅支持 PNG / JPEG / WebP / GIF 图片');
  if (!Number.isFinite(size) || size <= 0) return attachmentFail('ATTACHMENT_UNSUPPORTED', '图片文件为空');
  if (size > MAX_IMAGE_SOURCE_BYTES) return attachmentFail('ATTACHMENT_TOO_LARGE', '图片超过 8 MiB 上限');
  return { ok: true, kind: 'image', mime: resolved };
}
export function validateTextMeta(input = {}) {
  const name = String(input.name || '');
  const mime = normalizeMime(input.type || input.mime);
  const size = Number(input.size);
  if (isSvgFile(name, mime)) return attachmentFail('ATTACHMENT_FORBIDDEN', 'SVG 文件禁止上传');
  if (!Number.isFinite(size) || size <= 0) return attachmentFail('ATTACHMENT_UNSUPPORTED', '文本文件为空');
  if (size > MAX_TEXT_SOURCE_BYTES) return attachmentFail('ATTACHMENT_TOO_LARGE', '文本文件超过 256 KiB 上限');
  const ext = fileExtension(name);
  const textLike = mime.startsWith('text/') || ['application/json', 'application/xml', 'application/javascript', 'application/x-yaml'].includes(mime);
  if (!ALLOWED_TEXT_EXTENSIONS.includes(ext) && !textLike) return attachmentFail('ATTACHMENT_UNSUPPORTED', '不支持该文件类型');
  return { ok: true, kind: 'text', mime: mime || 'text/plain' };
}
export function validateAttachmentFile(input = {}) {
  const name = String(input.name || '');
  const mime = normalizeMime(input.type || input.mime);
  if (isSvgFile(name, mime)) return attachmentFail('ATTACHMENT_FORBIDDEN', 'SVG 文件禁止上传');
  if (mime.startsWith('image/') || IMAGE_EXT_MIME[fileExtension(name)]) return validateImageMeta(input);
  return validateTextMeta(input);
}

export function toUint8(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return null;
}
export function detectImageMime(bytes) {
  const data = toUint8(bytes);
  if (!data) return '';
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4E && data[3] === 0x47
    && data[4] === 0x0D && data[5] === 0x0A && data[6] === 0x1A && data[7] === 0x0A) return 'image/png';
  if (data.length >= 3 && data[0] === 0xFF && data[1] === 0xD8 && data[2] === 0xFF) return 'image/jpeg';
  if (data.length >= 12 && data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46
    && data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50) return 'image/webp';
  if (data.length >= 6 && data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x38
    && (data[4] === 0x37 || data[4] === 0x39) && data[5] === 0x61) return 'image/gif';
  return '';
}
export function looksLikeSvgBytes(bytes) {
  const data = toUint8(bytes);
  if (!data) return false;
  const head = new TextDecoder().decode(data.subarray(0, Math.min(data.length, 2048))).toLowerCase();
  return /<svg[\s>]/.test(head) || head.includes('image/svg+xml');
}
export function computeScaledDimensions(width, height, maxEdge = MAX_IMAGE_EDGE) {
  const w = Math.round(Number(width) || 0);
  const h = Math.round(Number(height) || 0);
  const limit = Number(maxEdge) > 0 ? Number(maxEdge) : MAX_IMAGE_EDGE;
  if (w <= 0 || h <= 0) return { width: 0, height: 0, scale: 1, resized: false };
  const longest = Math.max(w, h);
  const scale = longest > limit ? limit / longest : 1;
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)), scale, resized: scale < 1 };
}
export function utf8Length(text) {
  const value = String(text ?? '');
  if (typeof TextEncoder === 'function') return new TextEncoder().encode(value).length;
  if (typeof Buffer !== 'undefined') return Buffer.byteLength(value, 'utf8');
  return value.length;
}
export function utf8ToBase64(text) {
  const value = String(text ?? '');
  if (typeof TextEncoder === 'function' && typeof btoa === 'function') {
    const bytes = new TextEncoder().encode(value);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  }
  if (typeof Buffer !== 'undefined') return Buffer.from(value, 'utf8').toString('base64');
  return '';
}
export function dataUrlByteSize(dataUrl) {
  const index = String(dataUrl || '').indexOf(',');
  if (index < 0) return 0;
  return Math.floor(((dataUrl.length - index - 1) * 3) / 4);
}
export function dataUrlToBlob(dataUrl) {
  const match = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/.exec(String(dataUrl || ''));
  if (!match) return null;
  const mime = match[1] || 'application/octet-stream';
  const raw = match[3] || '';
  let bytes;
  if (match[2]) {
    if (typeof atob === 'function') {
      const binary = atob(raw);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    } else if (typeof Buffer !== 'undefined') {
      bytes = new Uint8Array(Buffer.from(raw, 'base64'));
    } else return null;
  } else {
    bytes = new TextEncoder().encode(decodeURIComponent(raw));
  }
  return typeof Blob === 'function' ? new Blob([bytes], { type: mime }) : null;
}
export function redactTextForAttachment(text) {
  return String(text ?? '')
    .replace(PRIVATE_KEY_RE, '[REDACTED PRIVATE KEY]')
    .replace(CLOUD_KEY_RE, '[REDACTED]')
    .split('\n')
    .map((line) => redactString(line))
    .join('\n');
}
export function truncateTextContent(text, maxChars = MAX_TEXT_CHARS) {
  const value = String(text ?? '');
  const limit = Number(maxChars) > 0 ? Math.trunc(Number(maxChars)) : MAX_TEXT_CHARS;
  if (value.length <= limit) return { text: value, truncated: false };
  return { text: value.slice(0, limit), truncated: true };
}
export function ensureTextUploadName(name) {
  const safe = String(name || 'attachment.txt');
  const ext = fileExtension(safe);
  if (ALLOWED_TEXT_EXTENSIONS.includes(ext)) return safe;
  if (!ext) return `${safe}.txt`;
  return `${safe.replace(/\.[^.]+$/, '')}.txt`;
}
export function ensureImageUploadName(name, mime) {
  const ext = MIME_EXT[mime] || '.png';
  const safe = String(name || `image${ext}`);
  const current = fileExtension(safe);
  if (current === ext || (mime === 'image/jpeg' && current === '.jpeg')) return safe;
  return `${safe.replace(/\.[^.]+$/, '') || 'image'}${ext}`;
}
export function attachmentToInline(att) {
  if (!att || typeof att !== 'object') return null;
  if (att.kind === 'image') {
    const dataUrl = att.dataUrl || (att.data && att.mime ? `data:${att.mime};base64,${att.data}` : '');
    if (!dataUrl) return null;
    return { kind: 'image', name: att.name || 'image', mime: att.mime || 'image/png', dataUrl };
  }
  if (att.kind === 'text') {
    return { kind: 'text', name: att.name || 'attachment.txt', mime: att.mime || 'text/plain', text: String(att.text ?? '') };
  }
  return null;
}
export function attachmentToUploadPayload(att, clientId = '') {
  if (!att || typeof att !== 'object') return null;
  if (att.kind === 'image') {
    const inline = attachmentToInline(att);
    if (!inline) return null;
    return { clientId, name: ensureImageUploadName(att.name, inline.mime), mime: inline.mime, dataUrl: inline.dataUrl };
  }
  if (att.kind === 'text') {
    return { clientId, name: ensureTextUploadName(att.name), mime: att.mime || 'text/plain', data: utf8ToBase64(att.text ?? '') };
  }
  return null;
}
export function snapshotAttachments(list) {
  return (Array.isArray(list) ? list : []).map((item) => ({ ...item }));
}
export function displayAttachment(att, meta = {}) {
  const merged = { ...att, ...meta };
  if (!merged.id && meta.id) merged.id = meta.id;
  if (!merged.attachmentId && meta.id) merged.attachmentId = meta.id;
  if (!merged.previewUrl && meta.previewUrl) merged.previewUrl = meta.previewUrl;
  return merged;
}
