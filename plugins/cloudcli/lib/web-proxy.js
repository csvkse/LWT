'use strict';

/**
 * Same-origin subpath reverse proxy for the CloudCLI web UI.
 *
 * CloudCLI (@siteboon/claude-code-ui, Vite SPA) has no BASE_PATH support: its
 * index.html and bundles hardcode root-relative `/assets/...`, `/api/...`,
 * `/favicon.svg` and the `/ws` + `/shell` WebSockets. Reaching it through
 * `http://<host>:18086` therefore ties every container on the host to the same
 * port, which is exactly the multi-container cross-talk problem. The platform
 * mounts this proxy at `/plugins/cloudcli/web` (bridge sees `/web/*`), so a
 * browser always stays on the instance it is already logged in to.
 *
 * The direct 18086 listener is untouched: CloudCLI still binds it, and nothing
 * in this module changes how it starts or listens.
 *
 * Responsibilities:
 *   - strip `/web` and forward to 127.0.0.1:<supervisor port>
 *   - rewrite root-relative HTML attributes and the `<head>` shim
 *   - rewrite Set-Cookie `Path=/` and root-relative `Location`
 *   - pass WebSocket / HTTP Upgrade through on raw TCP
 */

const http = require('node:http');
const net = require('node:net');

/** Path prefix as seen by this bridge (the platform strips `/plugins/cloudcli`). */
const WEB_PREFIX = '/web';

/** Full browser-visible prefix, used inside rewritten HTML/headers. */
const MOUNT = `${(process.env.LWT_INGRESS_PREFIX || '/plugins/cloudcli').replace(/\/+$/, '')}${WEB_PREFIX}`;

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

/**
 * Runtime shim injected into the SPA's `<head>`. It is served as a same-origin
 * external script (not inline) so a restrictive upstream CSP that allows
 * `'self'` but blocks `'unsafe-inline'` still lets it run.
 */
const SHIM_SCRIPT = `(function () {
  var BASE = ${JSON.stringify(MOUNT)};
  function already(u) {
    return u === BASE || u.indexOf(BASE + '/') === 0 || u.indexOf(BASE + '?') === 0 || u.indexOf(BASE + '#') === 0;
  }
  function rewrite(input) {
    if (typeof input !== 'string' && !(input instanceof URL)) return input;
    var raw = String(input);
    if (!raw) return input;
    if (raw.charAt(0) === '/') {
      if (raw.charAt(1) === '/' || already(raw)) return input;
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
    if (raw.charAt(0) === '/') return rewrite(raw);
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
  var AUTH_TUNNEL = 'X-CloudCLI-Authorization';
  function tunnelHeaders(raw) {
    if (!raw) return raw;
    try {
      var h = new Headers(raw);
      if (h.has('authorization')) {
        h.set(AUTH_TUNNEL, h.get('authorization'));
        h.delete('authorization');
        return h;
      }
    } catch (err) { /* ignore */ }
    return raw;
  }
  var nativeFetch = window.fetch;
  if (nativeFetch) {
    window.fetch = function (input, init) {
      var nextInit = init;
      if (init && init.headers) {
        var tunneled = tunnelHeaders(init.headers);
        if (tunneled !== init.headers) {
          nextInit = Object.assign({}, init, { headers: tunneled });
        }
      }
      if (typeof input === 'string' || input instanceof URL) return nativeFetch.call(this, rewrite(input), nextInit);
      if (input && typeof input.url === 'string') {
        var next = rewrite(input.url);
        var reqHeaders = tunnelHeaders(input.headers);
        if (next !== input.url || reqHeaders !== input.headers) {
          var cloned = new Request(next, input);
          if (reqHeaders !== input.headers) {
            nextInit = Object.assign({}, nextInit || {}, { headers: reqHeaders });
          }
          return nativeFetch.call(this, cloned, nextInit);
        }
      }
      return nativeFetch.call(this, input, nextInit);
    };
  }
  var open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    var args = Array.prototype.slice.call(arguments);
    args[1] = rewrite(url);
    return open.apply(this, args);
  };
  var setHdr = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    if (typeof name === 'string' && name.toLowerCase() === 'authorization') {
      return setHdr.call(this, AUTH_TUNNEL, value);
    }
    return setHdr.call(this, name, value);
  };
  var NativeWs = window.WebSocket;
  if (NativeWs) {
    var WsProxy = function (url, protocols) {
      return arguments.length > 1 ? new NativeWs(rewriteSocket(url), protocols) : new NativeWs(rewriteSocket(url));
    };
    WsProxy.prototype = NativeWs.prototype;
    WsProxy.CONNECTING = 0; WsProxy.OPEN = 1; WsProxy.CLOSING = 2; WsProxy.CLOSED = 3;
    window.WebSocket = WsProxy;
  }
  var NativeEs = window.EventSource;
  if (NativeEs) {
    var EsProxy = function (url, config) { return new NativeEs(rewriteSocket(url), config); };
    EsProxy.prototype = NativeEs.prototype;
    window.EventSource = EsProxy;
  }
  var nativeOpen = window.open;
  if (nativeOpen) {
    window.open = function (url) {
      var args = Array.prototype.slice.call(arguments);
      args[0] = rewrite(url);
      return nativeOpen.apply(window, args);
    };
  }
})();
`;

const SHIM_PATH = `${WEB_PREFIX}/__lwt_shim.js`;

/** True for the proxy mount itself and everything below it. */
function isWebPath(pathname) {
  return pathname === WEB_PREFIX || pathname.startsWith(`${WEB_PREFIX}/`);
}

/** `/web/a?b` -> `/a?b`, `/web` -> `/`. */
function toUpstreamPath(url) {
  const raw = url || '/';
  const q = raw.indexOf('?');
  const pathname = q === -1 ? raw : raw.slice(0, q);
  const search = q === -1 ? '' : raw.slice(q);
  let rest = pathname === WEB_PREFIX ? '/' : pathname.slice(WEB_PREFIX.length);
  if (!rest.startsWith('/')) rest = `/${rest}`;
  return rest + search;
}

/** Prefix a root-relative value unless it already carries the mount (or is protocol-relative). */
function prefixRootRelative(value) {
  if (typeof value !== 'string' || value.length === 0) return value;
  if (value.startsWith('//') || !value.startsWith('/')) return value;
  if (value === MOUNT || value.startsWith(`${MOUNT}/`) || value.startsWith(`${MOUNT}?`) || value.startsWith(`${MOUNT}#`)) {
    return value;
  }
  return MOUNT + value;
}

/** Rewrite `href="/x"` / `src="/x"` style attributes to the mount. */
function rewriteRootRelativeAttributes(html) {
  return html.replace(
    /(\s(?:href|src|action|poster|data-src)\s*=\s*)(["'])\/(?!\/)(?!plugins\/[A-Za-z0-9._-]+\/web(?:[/"'?#]|$))/gi,
    (_match, head, quote) => `${head}${quote}${MOUNT}/`
  );
}

/** Inject the shim as the first `<head>` child so it runs before the SPA bundle. */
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

/** Rewrite a Set-Cookie `Path=/` attribute to the mount. */
function rewriteSetCookie(cookie) {
  return cookie.replace(/(;\s*[Pp]ath=)\/(?=\s*(?:;|$))/g, `$1${MOUNT}/`);
}

function notRunning(res, reason) {
  const body = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>CloudCLI 未运行</title>
<style>body{font:14px/1.6 system-ui,sans-serif;background:#0b1220;color:#e2e8f0;display:grid;place-items:center;height:100vh;margin:0}
main{max-width:560px;padding:28px 32px;border:1px solid rgba(56,189,248,.25);border-radius:14px;background:#0f172a}
h1{margin:0 0 10px;font-size:16px}code{background:#111c30;padding:2px 6px;border-radius:5px}
p{color:#94a3b8;margin:8px 0 0}</style></head>
<body><main><h1>CloudCLI 工作台未运行</h1>
<p>当前实例的 CloudCLI 进程尚未启动，请先回到插件控制台点击「启动」。</p>
<p>${reason ? `原因：${reason}` : ''}</p>
<p>控制台：<code>/plugins/cloudcli/</code></p>
</main></body></html>`;
  res.writeHead(503, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

/**
 * @param {object} opts
 * @param {() => number} opts.getPort  returns the live CloudCLI port, or 0 when not running
 * @param {(req: import('node:http').IncomingMessage) => boolean} [opts.authorized]
 */
function createWebProxy(opts) {
  const getPort = opts.getPort;
  const authorized = typeof opts.authorized === 'function' ? opts.authorized : () => true;

  function handle(req, res) {
    const urlPath = (req.url || '/').split('?')[0];

    if (urlPath === SHIM_PATH) {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Content-Length': Buffer.byteLength(SHIM_SCRIPT),
        'Cache-Control': 'no-store'
      });
      res.end(SHIM_SCRIPT);
      return;
    }

    const port = getPort();
    if (!port) return notRunning(res, 'CloudCLI 进程未启动');

    const headers = {};
    for (const [name, value] of Object.entries(req.headers)) {
      const lower = name.toLowerCase();
      if (HOP_BY_HOP.has(lower) || lower === 'accept-encoding' || lower.startsWith('x-lwt-')) continue;
      headers[lower] = value;
    }
    // Restore CloudCLI's own Authorization header tunneled past LWT's JWT middleware.
    if (headers['x-cloudcli-authorization']) {
      headers.authorization = headers['x-cloudcli-authorization'];
      delete headers['x-cloudcli-authorization'];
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
      if (contentType.includes('text/html')) {
        const chunks = [];
        upstreamRes.on('data', (chunk) => chunks.push(chunk));
        upstreamRes.on('end', () => {
          const html = injectShim(rewriteRootRelativeAttributes(Buffer.concat(chunks).toString('utf8')));
          const body = Buffer.from(html, 'utf8');
          outHeaders['content-length'] = String(body.length);
          outHeaders['cache-control'] = 'no-store';
          res.writeHead(upstreamRes.statusCode || 200, outHeaders);
          res.end(body);
        });
        upstreamRes.on('error', () => {
          if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'upstream stream failed' }));
        });
        return;
      }

      res.writeHead(upstreamRes.statusCode || 200, outHeaders);
      upstreamRes.pipe(res);
    });

    upstreamReq.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: `CloudCLI upstream unreachable: ${err.message}` }));
      } else {
        res.destroy();
      }
    });

    req.pipe(upstreamReq);
  }

  /**
   * Raw HTTP Upgrade pass-through on TCP. The platform's YARP forwarder already
   * proxies the WebSocket upgrade to this bridge, so all that is left is
   * stripping `/web` and splicing the two sockets.
   */
  function handleUpgrade(req, socket, head) {
    const urlPath = (req.url || '/').split('?')[0];
    if (!isWebPath(urlPath)) {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    if (!authorized(req)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return;
    }
    const port = getPort();
    if (!port) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      return;
    }

    const upstream = net.connect(port, '127.0.0.1', () => {
      const lines = [];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        if (name.toLowerCase() === 'host') continue;
        lines.push(`${name}: ${req.rawHeaders[i + 1]}`);
      }
      upstream.write(
        `${req.method} ${toUpstreamPath(req.url)} HTTP/1.1\r\n`
        + `Host: 127.0.0.1:${port}\r\n`
        + `${lines.join('\r\n')}\r\n\r\n`
      );
      if (head && head.length) upstream.write(head);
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
  MOUNT,
  isWebPath,
  createWebProxy,
  // exported for tests / reuse
  toUpstreamPath,
  prefixRootRelative,
  rewriteRootRelativeAttributes,
  rewriteSetCookie,
  injectShim
};
