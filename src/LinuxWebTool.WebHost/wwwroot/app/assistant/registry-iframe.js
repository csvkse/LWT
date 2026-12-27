// 同源插件 Iframe 适配器：发现当前可见的同源活动插件 iframe，严格隔离跨域异常。
import { attrOf, isSkippedTag } from './registry-dom.js';

function isVisibleFrame(frame) {
  if (!frame || frame.isConnected === false) return false;
  if (typeof frame.offsetWidth === 'number' && typeof frame.offsetHeight === 'number') {
    if (frame.offsetWidth === 0 && frame.offsetHeight === 0) return false;
  }
  const style = frame.style;
  if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
  return true;
}

function frameLabel(frame, frameDoc) {
  const title = (attrOf(frame, 'title') || attrOf(frame, 'aria-label') || String(frameDoc?.title || '')).trim();
  return title ? `${title} [插件页]` : '插件页 [iframe]';
}

export function discoverSameOriginIframes(doc) {
  const frames = [];
  let crossOriginCount = 0;
  if (!doc || typeof doc.querySelectorAll !== 'function') {
    return { frames, crossOriginCount };
  }
  let list = [];
  try {
    list = Array.from(doc.querySelectorAll('iframe') || []);
  } catch {
    return { frames, crossOriginCount };
  }
  for (let i = 0; i < list.length && frames.length < 4; i += 1) {
    const frame = list[i];
    if (!isVisibleFrame(frame) || isSkippedTag(frame)) continue;
    try {
      const frameDoc = frame.contentDocument;
      const body = frameDoc?.body || frameDoc?.documentElement;
      if (!body) continue;
      frames.push({
        key: `frame_${i}`,
        frame,
        doc: frameDoc,
        root: body,
        context: frameLabel(frame, frameDoc),
      });
    } catch {
      crossOriginCount += 1;
    }
  }
  return { frames, crossOriginCount };
}
