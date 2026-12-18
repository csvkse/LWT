// 截屏引擎：安全上下文优先系统级 getDisplayMedia；HTTP 内网自动降级为页内视口 DOM→SVG→Canvas 截屏。
import {
  MAX_IMAGE_BYTES, MAX_IMAGE_EDGE, IMAGE_QUALITY, attachmentFail, newLocalId,
  normalizeMime, dataUrlByteSize, computeScaledDimensions,
} from './AssistantAttachmentCore.js';

const STYLE_PROPS = [
  'display', 'position', 'top', 'left', 'right', 'bottom', 'width', 'height',
  'min-width', 'min-height', 'max-width', 'max-height', 'box-sizing', 'overflow-x', 'overflow-y', 'opacity', 'visibility',
  'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'border-top', 'border-right', 'border-bottom', 'border-left', 'border-radius',
  'background-color', 'background-image', 'background-size', 'background-position', 'background-repeat',
  'color', 'font-family', 'font-size', 'font-weight', 'font-style', 'line-height', 'letter-spacing',
  'text-align', 'text-decoration', 'text-overflow', 'white-space', 'word-break', 'overflow-wrap', 'vertical-align',
  'z-index', 'flex-direction', 'flex-wrap', 'justify-content', 'align-items', 'gap', 'row-gap', 'column-gap',
  'grid-template-columns', 'grid-template-rows', 'transform', 'box-shadow', 'outline', 'list-style',
  'fill', 'stroke', 'stroke-width', 'object-fit',
];
const EXCLUDED_TAGS = new Set(['SCRIPT', 'NOSCRIPT', 'LINK', 'META', 'BASE', 'TEMPLATE']);
const FALLBACK_BG = '#0f172a';
const MAX_WALK_NODES = 4000;

function fail(code, message) { return attachmentFail(code, message); }
function isSecurityError(error) {
  const name = String(error?.name || '');
  return name === 'SecurityError' || /taint|cross-origin|insecure/i.test(String(error?.message || ''));
}
function nodeTag(node) {
  return String(node?.tagName || node?.nodeName || '').toUpperCase();
}
function hasAttr(el, attr) {
  if (!el) return false;
  if (typeof el.hasAttribute === 'function') return el.hasAttribute(attr);
  if (el.attributes && typeof el.attributes.has === 'function') return el.attributes.has(attr);
  return false;
}
function getAttr(el, name) {
  if (!el) return '';
  if (typeof el.getAttribute === 'function') return String(el.getAttribute(name) || '');
  if (el.attributes && typeof el.attributes.get === 'function') return String(el.attributes.get(name) || '');
  return '';
}
function isExcludedNode(el) {
  if (EXCLUDED_TAGS.has(nodeTag(el))) return true;
  return hasAttr(el, 'data-assistant-panel') || hasAttr(el, 'data-assistant-fab') || hasAttr(el, 'data-floating-dock')
    || hasAttr(el, 'data-workbench-frame-host') || hasAttr(el, 'data-workspace-tray');
}
function isCrossOriginSrc(src, origin) {
  const value = String(src || '').trim();
  if (!value || value.startsWith('data:') || value.startsWith('blob:')) return false;
  try {
    const base = origin || (typeof window !== 'undefined' ? window.location?.origin : '') || 'http://localhost';
    return new URL(value, base).origin !== new URL(base).origin;
  } catch {
    return /^(?:https?:)?\/\//i.test(value);
  }
}
function removeNode(parent, child) {
  if (!parent || !child) return;
  try {
    if (typeof parent.removeChild === 'function') { parent.removeChild(child); return; }
  } catch { /* ignore */ }
  if (typeof child.setAttribute === 'function') child.setAttribute('data-snapshot-removed', 'true');
}
function setStyle(style, prop, value) {
  if (!style || value === undefined || value === null || value === '') return;
  if (typeof style.setProperty === 'function') style.setProperty(prop, String(value));
  else style[prop.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(value);
}
function applyComputedStyle(source, target, getStyle) {
  if (!getStyle || !target) return;
  let computed = null;
  try { computed = getStyle(source); } catch { computed = null; }
  if (!computed || !target.style) return;
  for (const prop of STYLE_PROPS) {
    const value = typeof computed.getPropertyValue === 'function' ? computed.getPropertyValue(prop) : computed[prop];
    if (value) setStyle(target.style, prop, value);
  }
}
function resolveBackground(viewport) {
  const { body, root, getStyle } = viewport;
  const transparent = (value) => !value || /^transparent$/i.test(value) || /^rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)$/i.test(value);
  for (const node of [body, root]) {
    if (!node || !getStyle) continue;
    let computed = null;
    try { computed = getStyle(node); } catch { computed = null; }
    const bg = typeof computed?.getPropertyValue === 'function'
      ? computed.getPropertyValue('background-color')
      : (node.style?.backgroundColor || computed?.backgroundColor || '');
    if (!transparent(bg)) return bg;
  }
  return FALLBACK_BG;
}
function buildSnapshotDom(viewport, options, stripRemoteImages) {
  const { doc, body, width, height, origin, getStyle } = viewport;
  const clonedBody = body && typeof body.cloneNode === 'function' ? body.cloneNode(true) : null;
  if (!clonedBody) throw new Error('当前页面没有可截屏内容');
  const wrapper = typeof doc.createElement === 'function' ? doc.createElement('div') : { style: {}, childNodes: [], setAttribute() {}, appendChild(c) { this.childNodes.push(c); } };
  if (typeof wrapper.setAttribute === 'function') wrapper.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
  setStyle(wrapper.style, 'width', `${width}px`);
  setStyle(wrapper.style, 'height', `${height}px`);
  setStyle(wrapper.style, 'overflow', 'hidden');
  setStyle(wrapper.style, 'margin', '0');
  setStyle(wrapper.style, 'background-color', resolveBackground(viewport));
  if (typeof wrapper.appendChild === 'function') wrapper.appendChild(clonedBody);

  const stack = [{ original: body, clone: clonedBody, parent: wrapper }];
  let visited = 0;
  while (stack.length && visited < MAX_WALK_NODES) {
    const item = stack.pop();
    visited += 1;
    const { original, clone, parent } = item;
    if (!original || !clone) continue;
    if (isExcludedNode(original)) { removeNode(parent, clone); continue; }
    const tag = nodeTag(original);
    if (stripRemoteImages && tag === 'IMG' && isCrossOriginSrc(getAttr(original, 'src') || original.src, origin)) {
      removeNode(parent, clone);
      continue;
    }
    applyComputedStyle(original, clone, getStyle);
    const originalChildren = Array.from(original.childNodes || []);
    const cloneChildren = Array.from(clone.childNodes || []);
    for (let i = 0; i < originalChildren.length; i += 1) {
      stack.push({ original: originalChildren[i], clone: cloneChildren[i], parent: clone });
    }
  }
  return wrapper;
}
function serializeNode(node, options) {
  if (typeof options.serialize === 'function') return options.serialize(node);
  if (typeof XMLSerializer === 'function') return new XMLSerializer().serializeToString(node);
  return String(node.outerHTML || '');
}
function buildSvgDocument(markup, width, height) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`
    + `<foreignObject x="0" y="0" width="${width}" height="${height}">${markup}</foreignObject></svg>`;
}
async function loadSvgImage(svg, options) {
  const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  if (typeof options.loadImage === 'function') return options.loadImage(dataUrl, svg);
  const ImageCtor = options.Image || (typeof Image === 'function' ? Image : null);
  if (!ImageCtor) throw new Error('当前环境不支持视口快照渲染');
  const image = new ImageCtor();
  await new Promise((resolve, reject) => {
    image.onload = () => resolve();
    image.onerror = () => reject(new Error('视口快照渲染失败'));
    image.src = dataUrl;
  });
  return image;
}
function createCanvas(width, height, options) {
  if (typeof options.createCanvas === 'function') return options.createCanvas(width, height);
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    return canvas;
  }
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(width, height);
  throw new Error('当前浏览器不支持 Canvas 截屏');
}
function readAsDataUrl(blob, options) {
  if (typeof options.readAsDataUrl === 'function') return Promise.resolve(options.readAsDataUrl(blob));
  return new Promise((resolve, reject) => {
    if (typeof FileReader === 'function') {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error || new Error('图片读取失败'));
      reader.readAsDataURL(blob);
      return;
    }
    if (blob && typeof blob.arrayBuffer === 'function' && typeof btoa === 'function') {
      blob.arrayBuffer().then((buffer) => {
        const bytes = new Uint8Array(buffer);
        let binary = '';
        for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        resolve(`data:${blob.type || 'application/octet-stream'};base64,${btoa(binary)}`);
      }).catch(reject);
      return;
    }
    reject(new Error('当前环境不支持图片读取'));
  });
}
async function tryEncode(canvas, mime, quality, options) {
  if (typeof options.encodeCanvas === 'function') return options.encodeCanvas(canvas, mime, quality);
  let blob = null;
  if (typeof canvas.convertToBlob === 'function') {
    try { blob = await canvas.convertToBlob({ type: mime, quality }); } catch (error) { if (isSecurityError(error)) throw error; blob = null; }
  } else if (typeof canvas.toBlob === 'function') {
    blob = await new Promise((resolve) => {
      try { canvas.toBlob(resolve, mime, quality); } catch { resolve(null); }
    });
  }
  if (blob) {
    const dataUrl = await readAsDataUrl(blob, options);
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
  let encoded = await tryEncode(canvas, 'image/webp', quality, options);
  if (!encoded || encoded.mime !== 'image/webp') encoded = await tryEncode(canvas, 'image/jpeg', quality, options);
  if (!encoded) return fail('ATTACHMENT_UNSUPPORTED', '图片压缩失败');
  for (const nextQuality of [0.7, 0.6]) {
    if (encoded.byteSize <= maxBytes) break;
    const retry = await tryEncode(canvas, encoded.mime === 'image/png' ? 'image/jpeg' : encoded.mime, nextQuality, options);
    if (retry) encoded = retry;
  }
  if (encoded.byteSize > maxBytes) return fail('ATTACHMENT_TOO_LARGE', '压缩后图片仍超过 1.5 MiB 上限');
  return { ok: true, ...encoded };
}
function resolveViewport(options) {
  const doc = options.document || (typeof document !== 'undefined' ? document : null);
  if (!doc || !doc.documentElement) throw new Error('当前环境不支持页内截屏');
  const body = doc.body || doc.documentElement;
  const win = options.window || (typeof window !== 'undefined' ? window : null);
  const width = Math.round(Number(options.viewportWidth) || Number(win?.innerWidth) || Number(doc.documentElement.clientWidth) || 1280);
  const height = Math.round(Number(options.viewportHeight) || Number(win?.innerHeight) || Number(doc.documentElement.clientHeight) || 720);
  if (width <= 0 || height <= 0) throw new Error('无法获取当前视口尺寸');
  const getStyle = options.getComputedStyle
    || (win && typeof win.getComputedStyle === 'function' ? win.getComputedStyle.bind(win) : null)
    || (typeof getComputedStyle === 'function' ? getComputedStyle : null);
  const origin = String(win?.location?.origin || doc.location?.origin || '');
  return { doc, body, root: doc.documentElement, width, height, getStyle, origin };
}
function buildScreenshotAttachment(encoded, target, options, captureMode) {
  const stamp = typeof options.now === 'function' ? options.now() : Date.now();
  const name = `screenshot-${stamp}.${encoded.mime === 'image/jpeg' ? 'jpg' : 'webp'}`;
  return {
    ok: true,
    attachment: {
      localId: newLocalId(options), kind: 'image', name, mime: encoded.mime,
      size: encoded.byteSize, width: target.width, height: target.height,
      dataUrl: encoded.dataUrl, preview: encoded.dataUrl, truncated: false,
      source: 'screenshot', captureMode,
    },
  };
}
async function renderPageSnapshot(viewport, options, stripRemoteImages) {
  const snapshot = buildSnapshotDom(viewport, options, stripRemoteImages);
  const markup = serializeNode(snapshot, options);
  const svg = buildSvgDocument(markup, viewport.width, viewport.height);
  const image = await loadSvgImage(svg, options);
  const target = computeScaledDimensions(viewport.width, viewport.height, options.maxEdge || MAX_IMAGE_EDGE);
  const canvas = createCanvas(target.width, target.height, options);
  const ctx = canvas.getContext && canvas.getContext('2d');
  if (!ctx || typeof ctx.drawImage !== 'function') throw new Error('当前浏览器不支持 Canvas 截屏');
  if ('imageSmoothingEnabled' in ctx) ctx.imageSmoothingEnabled = true;
  if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(image, 0, 0, target.width, target.height);
  const encoded = await encodeCanvas(canvas, options);
  if (!encoded.ok) return encoded;
  return buildScreenshotAttachment(encoded, target, options, 'page');
}
export async function capturePageScreenshot(options = {}) {
  let viewport;
  try { viewport = resolveViewport(options); } catch (error) {
    return fail('ATTACHMENT_SCREENSHOT_UNSUPPORTED', error?.message || '当前环境不支持页内截屏');
  }
  try {
    try {
      return await renderPageSnapshot(viewport, options, false);
    } catch (error) {
      if (!isSecurityError(error)) throw error;
      return await renderPageSnapshot(viewport, options, true);
    }
  } catch (error) {
    return fail('ATTACHMENT_SCREENSHOT_FAILED', error?.message || '页内截屏失败，可使用 Ctrl+V 粘贴截图');
  }
}
async function createVideoForStream(stream, options = {}) {
  if (typeof options.createVideo === 'function') {
    const video = options.createVideo(stream);
    if (typeof options.waitForVideo === 'function') await options.waitForVideo(video);
    return video;
  }
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') throw new Error('当前环境不支持屏幕捕获');
  const video = document.createElement('video');
  video.muted = true; video.playsInline = true; video.srcObject = stream;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('屏幕画面加载超时')), Number(options.timeoutMs) || 5000);
    video.onloadedmetadata = () => { clearTimeout(timer); resolve(); };
    video.onerror = () => { clearTimeout(timer); reject(new Error('无法读取屏幕画面')); };
    try { const play = video.play?.(); if (play && typeof play.catch === 'function') play.catch(() => {}); } catch { /* ignore */ }
  });
  if (typeof options.requestFrame === 'function') await options.requestFrame(video);
  return video;
}
export async function captureScreenshot(options = {}) {
  const nav = options.navigator || (typeof navigator !== 'undefined' ? navigator : null);
  const mediaDevices = options.mediaDevices || nav?.mediaDevices || null;
  if (!mediaDevices || typeof mediaDevices.getDisplayMedia !== 'function') {
    return capturePageScreenshot(options);
  }
  let stream;
  try {
    stream = await mediaDevices.getDisplayMedia({ video: true, audio: false });
  } catch (error) {
    if (error && (error.name === 'NotSupportedError' || error.name === 'TypeError')) return capturePageScreenshot(options);
    return fail('ATTACHMENT_SCREENSHOT_CANCELLED', '截屏已取消或未授权，可使用 Ctrl+V 粘贴截图');
  }
  try {
    const video = await createVideoForStream(stream, options);
    const width = Number(video?.videoWidth) || Number(options.width) || 0;
    const height = Number(video?.videoHeight) || Number(options.height) || 0;
    if (!width || !height) return fail('ATTACHMENT_SCREENSHOT_FAILED', '无法获取屏幕画面，可使用 Ctrl+V 粘贴截图');
    const target = computeScaledDimensions(width, height, options.maxEdge || MAX_IMAGE_EDGE);
    const canvas = createCanvas(target.width, target.height, options);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(video, 0, 0, target.width, target.height);
    const encoded = await encodeCanvas(canvas, options);
    if (!encoded.ok) return encoded;
    return buildScreenshotAttachment(encoded, target, options, 'display');
  } catch (error) {
    return fail('ATTACHMENT_SCREENSHOT_FAILED', error?.message || '截屏失败，可使用 Ctrl+V 粘贴截图');
  } finally {
    try { stream?.getTracks?.().forEach((track) => track?.stop?.()); } catch { /* ignore */ }
  }
}
