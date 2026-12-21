/**
 * 终端剪贴板工具（纯 ESM，零外部依赖）。
 *
 * - copyTextWithFallback: 安全上下文优先 navigator.clipboard.writeText，
 *   不可用或拒绝时回退隐藏 readonly textarea + document.execCommand('copy')（HTTP 场景）。
 * - extractTerminalBufferText: 读取 xterm 缓冲区尾部文本。
 * - attachOsc52Handler: 复用 xterm 5.5.0 内置 parser.registerOscHandler(52, ...) 支持 OSC 52 写入，
 *   拒绝 `?` 查询读取请求并限制最大 payload。
 */

export const OSC52_MAX_BYTES = 128 * 1024;
export const TERMINAL_BUFFER_MAX_LINES = 1500;

const pick = (deps, name, globalValue) =>
  deps && Object.prototype.hasOwnProperty.call(deps, name) ? deps[name] : globalValue;

function createHiddenTextarea(doc, text) {
  const el = doc.createElement('textarea');
  el.value = text;
  el.readOnly = true;
  el.setAttribute?.('readonly', '');
  if (el.style) {
    Object.assign(el.style, {
      position: 'fixed',
      top: '0',
      left: '-9999px',
      opacity: '0',
      pointerEvents: 'none',
    });
  }
  const host = doc.body || doc.documentElement;
  if (!host) return null;
  host.appendChild(el);
  return { el, host };
}

async function execCommandCopy(doc, text) {
  if (!doc || typeof doc.createElement !== 'function' || typeof doc.execCommand !== 'function') {
    return { ok: false, method: 'none', error: new Error('execCommand copy unavailable') };
  }
  let mounted = null;
  try {
    mounted = createHiddenTextarea(doc, text);
    if (!mounted) {
      return { ok: false, method: 'none', error: new Error('no document host for textarea') };
    }
    const { el, host } = mounted;
    el.focus?.();
    el.setSelectionRange?.(0, text.length);
    el.select?.();
    const copied = doc.execCommand('copy') === true;
    return copied
      ? { ok: true, method: 'exec-command', error: null }
      : { ok: false, method: 'none', error: new Error('execCommand copy returned false') };
  } catch (err) {
    return { ok: false, method: 'none', error: err instanceof Error ? err : new Error(String(err)) };
  } finally {
    if (mounted) {
      try {
        mounted.host.removeChild?.(mounted.el);
      } catch {
        /* ignore cleanup errors */
      }
    }
  }
}

/**
 * 复制文本到剪贴板，支持安全上下文 Clipboard API 与 HTTP execCommand 回退。
 * @returns {Promise<{ok: boolean, method: 'clipboard-api'|'exec-command'|'none', error: Error|null}>}
 */
export async function copyTextWithFallback(text, deps = {}) {
  const value = text == null ? '' : String(text);
  const win = pick(deps, 'win', typeof globalThis.window !== 'undefined' ? globalThis.window : globalThis);
  const doc = pick(deps, 'doc', typeof globalThis.document !== 'undefined' ? globalThis.document : undefined);
  const nav = pick(deps, 'nav', typeof globalThis.navigator !== 'undefined' ? globalThis.navigator : undefined);

  const canUseClipboard = Boolean(win && win.isSecureContext && nav?.clipboard && typeof nav.clipboard.writeText === 'function');
  if (canUseClipboard) {
    try {
      await nav.clipboard.writeText(value);
      return { ok: true, method: 'clipboard-api', error: null };
    } catch (err) {
      const fallback = await execCommandCopy(doc, value);
      if (fallback.ok) return fallback;
      return {
        ok: false,
        method: 'none',
        error: err instanceof Error ? err : new Error(String(err)),
      };
    }
  }

  return execCommandCopy(doc, value);
}

/** 读取 xterm 缓冲区最后 maxLines 行文本，并去除尾部多余空行。 */
export function extractTerminalBufferText(term, maxLines = TERMINAL_BUFFER_MAX_LINES) {
  const buffer = term?.buffer?.active;
  if (!buffer || typeof buffer.length !== 'number' || buffer.length <= 0) return '';
  const limit = Number.isFinite(maxLines) && maxLines > 0 ? Math.floor(maxLines) : TERMINAL_BUFFER_MAX_LINES;
  const start = Math.max(0, buffer.length - limit);
  const lines = [];
  for (let i = start; i < buffer.length; i += 1) {
    const line = buffer.getLine(i);
    lines.push(line && typeof line.translateToString === 'function' ? line.translateToString(true) : '');
  }
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.join('\n');
}

function decodeBase64Utf8(atobFn, payload) {
  const cleaned = payload.trim();
  if (cleaned && !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new Error('invalid base64 payload');
  }
  const binary = atobFn(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/**
 * 注册 xterm OSC 52 (剪贴板写入) 处理器。返回 Disposable。
 */
export function attachOsc52Handler(term, options = {}) {
  const { onCopied, onFailed, deps = {} } = options;
  const parser = term?.parser;
  if (!parser || typeof parser.registerOscHandler !== 'function') {
    return { dispose() {} };
  }
  const win = pick(deps, 'win', typeof globalThis.window !== 'undefined' ? globalThis.window : globalThis);
  const atobFn = deps.atob || win?.atob || globalThis.atob;

  const fail = (reason, extra) => {
    try {
      onFailed?.(reason, extra);
    } catch {
      /* callback errors must not break parser */
    }
    return false;
  };

  const handler = (data) => {
    if (typeof data !== 'string') return fail('invalid-payload');
    const sep = data.indexOf(';');
    const selection = sep === -1 ? '' : data.slice(0, sep);
    const payload = sep === -1 ? data : data.slice(sep + 1);
    if (selection === '?' || payload === '?') return fail('query-not-supported');

    const maxEncoded = Math.ceil(OSC52_MAX_BYTES / 3) * 4 + 4;
    if (payload.length > maxEncoded) return fail('payload-too-large');

    let text;
    try {
      if (typeof atobFn !== 'function') throw new Error('atob unavailable');
      text = decodeBase64Utf8(atobFn, payload);
    } catch (err) {
      return fail('invalid-payload', err);
    }
    if (new TextEncoder().encode(text).length > OSC52_MAX_BYTES) return fail('payload-too-large');

    copyTextWithFallback(text, deps)
      .then((result) => {
        if (result.ok) onCopied?.(text, result);
        else onFailed?.(result.error, result);
      })
      .catch((err) => onFailed?.(err));
    return true;
  };

  return parser.registerOscHandler(52, handler);
}
