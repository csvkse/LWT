'use strict';

/**
 * Same-origin subpath reverse proxy for the remote browser Web GUI.
 *
 * Mounted by the platform at `/plugins/remote-browser`, so
 * `/plugins/remote-browser/web/*` arrives at this bridge as `/web/*`.
 * Rewrites root-relative HTML attributes, injects a `<head>` runtime shim for
 * fetch/XHR/WebSocket plus a floating control pill, and splices raw TCP
 * Upgrade sockets.
 *
 * @module remote-browser/web-proxy
 */

const http = require('node:http');
const net = require('node:net');

const WEB_PREFIX = '/web';
const INGRESS_PREFIX = (process.env.LWT_INGRESS_PREFIX || '/plugins/remote-browser').replace(/\/+$/, '');
const MOUNT = `${INGRESS_PREFIX}${WEB_PREFIX}`;
const SHIM_PATH = `${WEB_PREFIX}/__lwt_shim.js`;
const CONTROL_URL = `${INGRESS_PREFIX}/_control/lock`;

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host'
]);

function isWebPath(pathname) {
  return pathname === WEB_PREFIX || pathname.startsWith(`${WEB_PREFIX}/`);
}

function toUpstreamPath(url) {
  const raw = url || '/';
  const q = raw.indexOf('?');
  const pathname = q === -1 ? raw : raw.slice(0, q);
  const search = q === -1 ? '' : raw.slice(q);
  let rest = pathname === WEB_PREFIX ? '/' : pathname.slice(WEB_PREFIX.length);
  if (!rest.startsWith('/')) rest = `/${rest}`;
  return rest + search;
}

function prefixRootRelative(value) {
  if (typeof value !== 'string' || value.length === 0) return value;
  if (value.startsWith('//') || !value.startsWith('/')) return value;
  if (value === MOUNT || value.startsWith(`${MOUNT}/`) || value.startsWith(`${MOUNT}?`) || value.startsWith(`${MOUNT}#`)) {
    return value;
  }
  return MOUNT + value;
}

function rewriteRootRelativeAttributes(html) {
  return html.replace(
    /(\s(?:href|src|action|poster|data-src)\s*=\s*)(["'])\/(?!\/)(?!plugins\/remote-browser\/web(?:[/"'?#]|$))/gi,
    (_match, head, quote) => `${head}${quote}${MOUNT}/`
  );
}

function injectShim(html) {
  const tag = `<script src="${MOUNT}/__lwt_shim.js"></script>`;
  const head = /<head[^>]*>/i.exec(html);
  if (head) {
    const at = head.index + head[0].length;
    return `${html.slice(0, at)}${tag}${html.slice(at)}`;
  }
  const htmlTag = /<html[^>]*>/i.exec(html);
  if (htmlTag) {
    const at = htmlTag.index + htmlTag[0].length;
    return `${html.slice(0, at)}<head>${tag}</head>${html.slice(at)}`;
  }
  return tag + html;
}

function rewriteSetCookie(cookie) {
  return cookie.replace(/(;\s*[Pp]ath=)\/(?=\s*(?:;|$))/g, `$1${MOUNT}/`);
}

function isAllowedUpgradeOrigin(headers) {
  const origin = headers.origin;
  if (!origin) {
    const site = headers['sec-fetch-site'];
    if (site) return site === 'same-origin';
    return true;
  }
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  const host = String(headers.host || '').toLowerCase();
  if (host && parsed.host.toLowerCase() === host) return true;
  return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsed.hostname.toLowerCase());
}

function buildShimScript(_port) {
  return `(function () {
  var BASE = ${JSON.stringify(MOUNT)};
  var WEB_PREFIX = ${JSON.stringify(WEB_PREFIX)};
  var CONTROL_URL = ${JSON.stringify(CONTROL_URL)};
  var PLUGIN_ROOT = BASE.slice(0, BASE.length - WEB_PREFIX.length);
  function already(u) {
    return u === BASE || u.indexOf(BASE + '/') === 0 || u.indexOf(BASE + '?') === 0 || u.indexOf(BASE + '#') === 0
      || u === CONTROL_URL || u.indexOf(PLUGIN_ROOT + '/_control') === 0;
  }
  function rewrite(input) {
    if (typeof input !== 'string' && !(input instanceof URL)) return input;
    var raw = String(input);
    if (!raw) return input;
    if (raw.charAt(0) === '/') {
      if (raw.charAt(1) === '/' || already(raw)) return input;
      if (raw === WEB_PREFIX || raw.indexOf(WEB_PREFIX + '/') === 0 || raw.indexOf(WEB_PREFIX + '?') === 0) {
        return BASE.slice(0, BASE.length - WEB_PREFIX.length) + raw;
      }
      return BASE + raw;
    }
    try {
      var u = new URL(raw, location.href);
      if (u.origin !== location.origin || already(u.pathname)) return input;
      u.pathname = BASE + u.pathname;
      return input instanceof URL ? u : u.toString();
    } catch (err) {
      return input;
    }
  }
  function rewriteSocket(raw) {
    if (typeof raw !== 'string') return raw;
    if (raw.charAt(0) === '/') {
      var path = rewrite(raw);
      return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + path;
    }
    try {
      var u = new URL(raw);
      if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return raw;
      if (u.host !== location.host || already(u.pathname)) return raw;
      u.pathname = BASE + u.pathname;
      return u.toString();
    } catch (err) {
      return raw;
    }
  }
  var nativeFetch = window.fetch;
  if (nativeFetch) {
    window.fetch = function (input, init) {
      if (typeof input === 'string' || input instanceof URL) return nativeFetch.call(this, rewrite(input), init);
      if (input && typeof input.url === 'string') {
        var next = rewrite(input.url);
        if (next !== input.url) return nativeFetch.call(this, new Request(next, input), init);
      }
      return nativeFetch.call(this, input, init);
    };
  }
  var open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    var args = Array.prototype.slice.call(arguments);
    args[1] = rewrite(url);
    return open.apply(this, args);
  };
  var nativeOpen = window.open;
  if (nativeOpen) {
    window.open = function (url) {
      var args = Array.prototype.slice.call(arguments);
      args[0] = rewrite(url);
      return nativeOpen.apply(window, args);
    };
  }
  var NativeWs = window.WebSocket;
  if (NativeWs) {
    var WsProxy = function (url, protocols) {
      return arguments.length > 1 ? new NativeWs(rewriteSocket(url), protocols) : new NativeWs(rewriteSocket(url));
    };
    WsProxy.prototype = NativeWs.prototype;
    WsProxy.CONNECTING = 0; WsProxy.OPEN = 1; WsProxy.CLOSING = 2; WsProxy.CLOSED = 3;
    window.WebSocket = WsProxy;
  }
  var STATE = 'IDLE';
  var overlay = null;
  var keyGuardInstalled = false;
  function ensureThemeStyle() {
    if (document.getElementById('lwt-rb-style')) return;
    var head = document.head || document.documentElement;
    if (!head) return;
    var style = document.createElement('style');
    style.id = 'lwt-rb-style';
    style.textContent = [
      'html, body, #noVNC_container, #noVNC_screen { background: #070b14 !important; }',
      '#noVNC_control_bar_anchor { opacity: 0.22; transition: opacity .18s ease; }',
      '#noVNC_control_bar_anchor:hover, #noVNC_control_bar_anchor:focus-within { opacity: 0.96; }',
      '#noVNC_control_bar, #noVNC_control_bar_handle { background: rgba(15, 23, 42, 0.92) !important; border-color: rgba(56, 189, 248, 0.28) !important; }'
    ].join('\\n');
    head.appendChild(style);
  }
  function ensurePill() {
    if (document.getElementById('lwt-rb-pill')) return;
    var root = document.body || document.documentElement;
    if (!root) return;
    var pill = document.createElement('div');
    pill.id = 'lwt-rb-pill';
    pill.style.cssText = 'position:fixed;top:10px;right:12px;z-index:2147483647;display:flex;gap:8px;align-items:center;font:12px/1.4 system-ui,-apple-system,sans-serif;padding:5px 10px;border-radius:999px;background:rgba(15,23,42,.92);border:1px solid rgba(56,189,248,.35);color:#e2e8f0;box-shadow:0 4px 14px rgba(0,0,0,.45);pointer-events:auto;backdrop-filter:blur(8px);';
    var dot = document.createElement('span');
    dot.id = 'lwt-rb-pill-dot';
    dot.style.cssText = 'width:8px;height:8px;border-radius:50%;background:#94a3b8;flex:0 0 auto;';
    var label = document.createElement('span');
    label.id = 'lwt-rb-pill-label';
    label.style.cssText = 'white-space:nowrap;font-weight:500;letter-spacing:.2px;';
    var btn = document.createElement('button');
    btn.id = 'lwt-rb-pill-btn';
    btn.type = 'button';
    btn.style.cssText = 'cursor:pointer;border:0;border-radius:999px;padding:3px 10px;background:#38bdf8;color:#0f172a;font-weight:600;font-size:11.5px;white-space:nowrap;';
    pill.appendChild(dot);
    pill.appendChild(label);
    pill.appendChild(btn);
    root.appendChild(pill);
    var doFetch = nativeFetch || window.fetch;
    btn.addEventListener('click', function () {
      var action = STATE === 'HUMAN' ? 'handback' : 'takeover';
      doFetch.call(window, CONTROL_URL, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: action, owner: action === 'takeover' ? 'human' : 'idle', targetState: 'IDLE' })
      }).then(function () { refresh(); }).catch(function () {});
    });
  }
  function ensureOverlay() {
    if (!keyGuardInstalled) {
      keyGuardInstalled = true;
      document.addEventListener('keydown', function (e) {
        if (STATE === 'AGENT') {
          e.preventDefault();
          e.stopPropagation();
        }
      }, true);
    }
    if (overlay) return overlay;
    var root = document.body || document.documentElement;
    if (!root) return null;
    overlay = document.createElement('div');
    overlay.id = 'lwt-rb-guard';
    overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483646;background:transparent;display:none;pointer-events:auto;';
    root.appendChild(overlay);
    return overlay;
  }
  function applyState(state) {
    STATE = state === 'HUMAN' || state === 'AGENT' ? state : 'IDLE';
    ensureThemeStyle();
    ensurePill();
    ensureOverlay();
    var dot = document.getElementById('lwt-rb-pill-dot');
    var label = document.getElementById('lwt-rb-pill-label');
    var btn = document.getElementById('lwt-rb-pill-btn');
    if (dot) {
      dot.style.background = STATE === 'HUMAN' ? '#10b981' : STATE === 'AGENT' ? '#f59e0b' : '#94a3b8';
    }
    if (label) {
      label.textContent = STATE === 'AGENT' ? 'AGENT (只读旁观)' : STATE === 'HUMAN' ? 'HUMAN (人工接管中)' : 'IDLE (空闲)';
    }
    if (btn) {
      btn.textContent = STATE === 'HUMAN' ? '交回 Agent' : '接管控制';
      btn.style.background = STATE === 'HUMAN' ? '#f59e0b' : '#38bdf8';
      btn.style.display = 'inline-block';
    }
    if (overlay) overlay.style.display = STATE === 'AGENT' ? 'block' : 'none';
  }
  function refresh() {
    var doFetch = nativeFetch || window.fetch;
    doFetch.call(window, CONTROL_URL, { credentials: 'same-origin', cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('lock'); return r.json(); })
      .then(function (data) {
        var state = (data && data.lock && data.lock.state) || (data && data.state) || 'IDLE';
        applyState(state);
      })
      .catch(function () {});
  }
  function init() {
    applyState(STATE);
    refresh();
    setInterval(refresh, 2500);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
`;
}

function isRecoverableError(err) {
  const code = err && err.code;
  return code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EHOSTUNREACH';
}

function createWebProxy(opts = {}) {
  const getPort = typeof opts.getPort === 'function' ? opts.getPort : () => 0;
  const authorized = typeof opts.authorized === 'function' ? opts.authorized : () => true;
  const ensureRunning = typeof opts.ensureRunning === 'function' ? opts.ensureRunning : null;
  const recover = typeof opts.recover === 'function' ? opts.recover : ensureRunning;
  const onTouch = typeof opts.onTouch === 'function' ? opts.onTouch : null;

  function touch() {
    if (onTouch) {
      try { onTouch(); } catch { /* best effort */ }
    }
  }

  async function resolvePort() {
    let port = Number(getPort()) || 0;
    if (!port && ensureRunning) {
      try { await ensureRunning(); } catch { /* reported below */ }
      port = Number(getPort()) || 0;
    }
    return port;
  }

  async function runRecover() {
    if (!recover) return 0;
    try { await recover(); } catch { /* reported below */ }
    return Number(getPort()) || 0;
  }

  function forwardHttp(req, res, port, allowRetry) {
    const headers = {};
    for (const [name, value] of Object.entries(req.headers)) {
      const lower = name.toLowerCase();
      if (HOP_BY_HOP.has(lower) || lower.startsWith('x-lwt-')) continue;
      if (lower === 'accept-encoding') continue;
      headers[lower] = value;
    }
    headers.host = `127.0.0.1:${port}`;

    const upstreamReq = http.request({
      host: '127.0.0.1',
      port,
      method: req.method,
      path: toUpstreamPath(req.url),
      headers
    }, (upstreamRes) => {
      const outHeaders = {};
      for (const [name, value] of Object.entries(upstreamRes.headers)) {
        const lower = name.toLowerCase();
        if (HOP_BY_HOP.has(lower)) continue;
        if (lower === 'set-cookie' && Array.isArray(value)) {
          outHeaders[lower] = value.map(rewriteSetCookie);
          continue;
        }
        if (lower === 'location' && typeof value === 'string') {
          outHeaders[lower] = prefixRootRelative(value);
          continue;
        }
        outHeaders[lower] = value;
      }

      const contentType = String(upstreamRes.headers['content-type'] || '');
      const htmlResponse = contentType.includes('text/html');

      if (req.method !== 'HEAD' && htmlResponse) {
        const chunks = [];
        upstreamRes.on('data', (chunk) => chunks.push(chunk));
        upstreamRes.on('end', () => {
          const source = Buffer.concat(chunks).toString('utf8');
          const body = Buffer.from(injectShim(rewriteRootRelativeAttributes(source)), 'utf8');
          delete outHeaders.etag;
          delete outHeaders['last-modified'];
          delete outHeaders['accept-ranges'];
          outHeaders['content-length'] = String(body.length);
          outHeaders['cache-control'] = 'no-cache';
          res.writeHead(upstreamRes.statusCode || 200, outHeaders);
          res.end(body);
        });
        upstreamRes.on('error', () => {
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ ok: false, error: 'upstream stream failed' }));
          } else {
            res.destroy();
          }
        });
        return;
      }

      res.writeHead(upstreamRes.statusCode || 200, outHeaders);
      upstreamRes.pipe(res);
    });

    upstreamReq.on('error', (err) => {
      if (allowRetry && !res.headersSent && recover && isRecoverableError(err) && (req.method === 'GET' || req.method === 'HEAD')) {
        runRecover().then((nextPort) => {
          if (res.headersSent || res.destroyed) return;
          if (!nextPort) {
            res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ ok: false, error: 'Browser sidecar recovery failed' }));
            return;
          }
          forwardHttp(req, res, nextPort, false);
        }).catch(() => {
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ ok: false, error: `Browser upstream unreachable: ${err.message}` }));
          }
        });
        return;
      }
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: `Browser upstream unreachable: ${err.message}` }));
      } else {
        res.destroy();
      }
    });

    if (req.method === 'GET' || req.method === 'HEAD') upstreamReq.end();
    else req.pipe(upstreamReq);
  }

  async function handle(req, res) {
    const urlPath = (req.url || '/').split('?')[0];

    if (urlPath === SHIM_PATH) {
      const script = buildShimScript(getPort());
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Content-Length': Buffer.byteLength(script),
        'Cache-Control': 'no-store'
      });
      res.end(script);
      return;
    }

    touch();
    const port = await resolvePort();
    if (!port) {
      const payload = JSON.stringify({ ok: false, error: 'Browser sidecar is not running' });
      res.writeHead(503, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(payload),
        'Cache-Control': 'no-store'
      });
      res.end(payload);
      return;
    }

    forwardHttp(req, res, port, Boolean(recover && (req.method === 'GET' || req.method === 'HEAD')));
  }

  async function handleUpgrade(req, socket, head) {
    const urlPath = (req.url || '/').split('?')[0];
    if (!isWebPath(urlPath)) {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    if (!authorized(req)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return;
    }
    if (!isAllowedUpgradeOrigin(req.headers)) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }

    touch();
    const port = await resolvePort();
    if (!port) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      return;
    }

    const upstream = net.connect(port, '127.0.0.1', () => {
      const lines = [];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        const lower = name.toLowerCase();
        if (lower === 'host' || lower === 'origin' || lower.startsWith('x-lwt-')) continue;
        lines.push(`${name}: ${req.rawHeaders[i + 1]}`);
      }
      lines.push(`Origin: http://127.0.0.1:${port}`);
      upstream.write(
        `${req.method} ${toUpstreamPath(req.url)} HTTP/1.1\r\n`
        + `Host: 127.0.0.1:${port}\r\n`
        + `${lines.join('\r\n')}\r\n\r\n`
      );
      if (head && head.length) upstream.write(head);
      let lastWsTouch = Date.now();
      socket.on('data', () => {
        const now = Date.now();
        if (now - lastWsTouch >= 30_000) {
          lastWsTouch = now;
          touch();
        }
      });
      upstream.pipe(socket);
      socket.pipe(upstream);
    });

    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    socket.on('close', () => upstream.destroy());
  }

  return { handle, handleUpgrade };
}

module.exports = {
  WEB_PREFIX,
  INGRESS_PREFIX,
  MOUNT,
  SHIM_PATH,
  CONTROL_URL,
  isWebPath,
  createWebProxy,
  buildShimScript,
  isAllowedUpgradeOrigin,
  toUpstreamPath,
  prefixRootRelative,
  rewriteRootRelativeAttributes,
  rewriteSetCookie,
  injectShim
};
