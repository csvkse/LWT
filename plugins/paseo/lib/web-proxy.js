'use strict';

/**
 * Same-origin subpath reverse proxy for the Paseo web UI.
 *
 * Mounted by the platform at `/plugins/paseo`, so `/plugins/paseo/web/*`
 * arrives at this bridge as `/web/*`. Rewrites root-relative HTML attributes,
 * injects a `<head>` runtime shim for fetch/XHR/WebSocket/EventSource, tunnels
 * Paseo's Authorization header past LWT's JWT middleware, and splices raw TCP
 * Upgrade sockets.
 *
 * @module paseo/web-proxy
 */

const http = require('node:http');
const net = require('node:net');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const WEB_PREFIX = '/web';
const MOUNT = `${(process.env.LWT_INGRESS_PREFIX || '/plugins/paseo').replace(/\/+$/, '')}${WEB_PREFIX}`;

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

function buildShimScript(port) {
  return `(function () {
  var BASE = ${JSON.stringify(MOUNT)};
  var DAEMON_PORT = ${JSON.stringify(String(port || ''))};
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
      if (DAEMON_PORT && u.port === DAEMON_PORT && u.pathname === '/ws' &&
          ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) {
        return (location.protocol === 'https:' ? 'wss://' : 'ws://') +
          location.host + BASE + u.pathname + u.search;
      }
      if (u.host !== location.host || already(u.pathname)) return raw;
      u.pathname = BASE + u.pathname;
      return u.toString();
    } catch (err) {
      return raw;
    }
  }
  var AUTH_TUNNEL = 'X-Paseo-Authorization';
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
  function ensureIosInputFont() {
    if (typeof document === 'undefined' || document.getElementById('lwt-paseo-ios-fix')) return;
    var root = document.head || document.documentElement;
    if (!root || !document.createElement) return;
    var style = document.createElement('style');
    style.id = 'lwt-paseo-ios-fix';
    style.textContent = '@media (max-width: 767px){input:not([type="checkbox"]):not([type="radio"]):not([type="range"]),select,textarea{font-size:16px!important;}}';
    root.appendChild(style);
  }
  if (typeof document !== 'undefined') {
    if (document.head || document.readyState !== 'loading') ensureIosInputFont();
    else document.addEventListener('DOMContentLoaded', ensureIosInputFont, { once: true });
  }
})();
`;
}

const SHIM_PATH = `${WEB_PREFIX}/__lwt_shim.js`;
const EXPO_ENTRY_PATH = /^\/web\/_expo\/static\/js\/web\/index-[a-f0-9]+\.js$/i;

const ENTRY_CACHE_LIMIT = 4;
const ENTRY_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const BROTLI_FAST_OPTS = { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } };
const GZIP_FAST_OPTS = { level: 6 };
const entryRewriteCache = new Map();

function pickEncoding(acceptEncoding) {
  const header = String(acceptEncoding || '').toLowerCase();
  if (!header) return null;
  if (/\bbr\b/.test(header)) return 'br';
  if (/\bgzip\b/.test(header)) return 'gzip';
  return null;
}

function isCompressibleContentType(contentType) {
  const value = String(contentType || '').toLowerCase();
  if (!value) return false;
  return value.startsWith('text/')
    || value.indexOf('application/javascript') !== -1
    || value.indexOf('text/javascript') !== -1
    || value.indexOf('application/json') !== -1
    || value.indexOf('image/svg+xml') !== -1;
}

function looksLikeHtmlPath(pathname) {
  if (pathname === WEB_PREFIX || pathname === '/' || pathname.endsWith('/')) return true;
  if (/\.html?$/i.test(pathname)) return true;
  return !/\.[a-z0-9]{1,8}$/i.test(pathname);
}

function mergeVary(existing, value) {
  if (!existing) return value;
  const current = String(existing);
  return current.toLowerCase().split(',').map((item) => item.trim()).includes(value.toLowerCase())
    ? current
    : `${current}, ${value}`;
}
function entryCacheKey(pathname, upstreamEtag, upstreamLastMod, workspacesRoot) {
  return [pathname, upstreamEtag || '', upstreamLastMod || '', MOUNT, workspacesRoot || ''].join('|');
}

function rememberEntry(key, entry) {
  entryRewriteCache.delete(key);
  entryRewriteCache.set(key, entry);
  while (entryRewriteCache.size > ENTRY_CACHE_LIMIT) {
    entryRewriteCache.delete(entryRewriteCache.keys().next().value);
  }
}

function findEntryForPathname(pathname, workspacesRoot) {
  const ws = workspacesRoot || '';
  for (const [key, entry] of entryRewriteCache) {
    if (entry.pathname === pathname && entry.workspacesRoot === ws) return { key, entry };
  }
  return null;
}

function etagMatches(ifNoneMatch, etag) {
  if (!ifNoneMatch || !etag) return false;
  return String(ifNoneMatch)
    .split(',')
    .map((value) => value.trim())
    .some((value) => value === etag || value === '*');
}

function entryEtag(body) {
  const digest = crypto.createHash('sha256').update(body).digest('hex').slice(0, 16);
  return `W/"lwt-${digest}"`;
}

function encodeEntryBody(cached, encoding) {
  if (encoding === 'br') {
    if (!cached.br) cached.br = zlib.brotliCompressSync(cached.raw, BROTLI_FAST_OPTS);
    return cached.br;
  }
  if (encoding === 'gzip') {
    if (!cached.gzip) cached.gzip = zlib.gzipSync(cached.raw, GZIP_FAST_OPTS);
    return cached.gzip;
  }
  return cached.raw;
}

function sendEntryNotModified(res, etag) {
  res.writeHead(304, {
    etag,
    'cache-control': ENTRY_CACHE_CONTROL,
    vary: 'Accept-Encoding'
  });
  res.end();
}

function sendCachedEntry(req, res, cached) {
  const encoding = pickEncoding(req.headers['accept-encoding']);
  const body = encodeEntryBody(cached, encoding);
  const headers = {
    'content-type': cached.contentType || 'application/javascript; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': ENTRY_CACHE_CONTROL,
    etag: cached.etag,
    vary: 'Accept-Encoding'
  };
  if (encoding) headers['content-encoding'] = encoding;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

function cacheEntryResponse(req, res, cached) {
  if (etagMatches(req.headers['if-none-match'], cached.etag)) {
    sendEntryNotModified(res, cached.etag);
    return;
  }
  sendCachedEntry(req, res, cached);
}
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
    /(\s(?:href|src|action|poster|data-src)\s*=\s*)(["'])\/(?!\/)(?!plugins\/[A-Za-z0-9._-]+\/web(?:[/"'?#]|$))/gi,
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
function rewriteExpoRouter(source, workspacesRoot) {
  // Expo Router's static export captures the browser path before the app mounts.
  // Strip the ingress prefix for matching and restore it when generating links.
  const mount = JSON.stringify(MOUNT);
  const rewritten = source
    // Metro loads split chunks through script elements rather than fetch/XHR.
    .replace(/(["'])(\/_expo\/static\/[^"'\\]+)\1/g,
      (_match, quote, url) => quote + MOUNT + url + quote)
    .replace(/(\.getUrlWithReactNavigationConcessions\()([\w$]+)(\))/g,
      (_match, open, route, close) => {
        const mountedRoute = `${route}===${mount}||["/","?","#"].includes(${route}[${MOUNT.length}])`;
        return `${open}typeof ${route}==="string"&&${route}.startsWith(${mount})&&(${mountedRoute})?"/"+${route}.slice(${MOUNT.length}).replace(/^\\//,""):${route}${close}`;
      })
    .replace(/(\.appendBaseUrl=function\([\w$]+,[\w$]+=)""(?=\)\{)/g,
      (_match, signature) => signature + mount);
  if (!workspacesRoot) return rewritten;

  // Paseo's add-project UI advertises ~/dev even when that directory is absent.
  const root = JSON.stringify(workspacesRoot);
  return rewritten
    .replace(/(\.buildSuggestedParentDirectories=function\([\w$]+\)\{const [\w$]+=\[)([^\r\n]{0,400}?),"~\/dev"(?=,"~\/Developer")/,
      (_match, start, projectPaths) => `${start}${root},${projectPaths}`)
    .replace(/(\.defaultProjectLocation=function\(([\w$]+)\)\{[^;]+;return )\2\.remembered\?\?[\w$]+\?\?"~"/,
      (_match, start, options) => `${start}(${options}.remembered==="~/dev"?null:${options}.remembered)??${root}`);
}

function rewriteSetCookie(cookie) {
  return cookie.replace(/(;\s*[Pp]ath=)\/(?=\s*(?:;|$))/g, `$1${MOUNT}/`);
}

function isAllowedUpgradeOrigin(headers) {
  const site = headers['sec-fetch-site'];
  if (site) return site === 'same-origin';
  return !headers.origin || headers.origin === `http://${headers.host}` ||
    headers.origin === `https://${headers.host}`;
}
function notRunning(res, reason) {
  const body = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>Paseo 未运行</title>
<style>body{font:14px/1.6 system-ui,sans-serif;background:#0b1220;color:#e2e8f0;display:grid;place-items:center;height:100vh;margin:0}
main{max-width:560px;padding:28px 32px;border:1px solid rgba(56,189,248,.25);border-radius:14px;background:#0f172a}
h1{margin:0 0 10px;font-size:16px}code{background:#111c30;padding:2px 6px;border-radius:5px}
p{color:#94a3b8;margin:8px 0 0}</style></head>
<body><main><h1>Paseo 工作台未运行</h1>
<p>当前实例的 Paseo Daemon 尚未启动，请先回到插件控制台点击「启动」。</p>
<p>${reason ? `原因：${reason}` : ''}</p>
<p>控制台：<code>/plugins/paseo/</code></p>
</main></body></html>`;
  res.writeHead(503, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function createWebProxy(opts) {
  const getPort = opts.getPort;
  const authorized = typeof opts.authorized === 'function' ? opts.authorized : () => true;

  function handle(req, res) {
    const urlPath = (req.url || '/').split('?')[0];
    const expoEntry = EXPO_ENTRY_PATH.test(urlPath);
    const isHtml = looksLikeHtmlPath(urlPath);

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

    const port = getPort();
    if (!port) return notRunning(res, 'Paseo 进程未启动');

    if (expoEntry && (req.method === 'GET' || req.method === 'HEAD')) {
      const cached = findEntryForPathname(urlPath, opts.getWorkspacesRoot?.());
      if (cached) {
        cacheEntryResponse(req, res, cached.entry);
        return;
      }
    }
    const textRewrite = isHtml || expoEntry;
    const headers = {};
    for (const [name, value] of Object.entries(req.headers)) {
      const lower = name.toLowerCase();
      if (HOP_BY_HOP.has(lower) || lower.startsWith('x-lwt-')) continue;
      // Text responses must stay uncompressed so the bridge can rewrite them.
      if (lower === 'accept-encoding' && textRewrite) continue;
      if (expoEntry && ['if-none-match', 'if-modified-since', 'range', 'if-range'].includes(lower)) continue;
      headers[lower] = value;
    }
    if (headers['x-paseo-authorization']) {
      headers.authorization = headers['x-paseo-authorization'];
      delete headers['x-paseo-authorization'];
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
      const expoResponse = expoEntry && upstreamRes.statusCode === 200 && /(?:java|ecma)script/i.test(contentType);
      if (req.method !== 'HEAD' && expoResponse) {
        const workspacesRoot = opts.getWorkspacesRoot?.();
        const key = entryCacheKey(urlPath, upstreamRes.headers.etag, upstreamRes.headers['last-modified'], workspacesRoot);
        const cached = entryRewriteCache.get(key);
        if (cached) {
          upstreamRes.resume();
          cacheEntryResponse(req, res, cached);
          return;
        }
        const chunks = [];
        upstreamRes.on('data', (chunk) => chunks.push(chunk));
        upstreamRes.on('end', () => {
          const source = Buffer.concat(chunks).toString('utf8');
          const raw = Buffer.from(rewriteExpoRouter(source, workspacesRoot), 'utf8');
          const entry = {
            pathname: urlPath,
            workspacesRoot: workspacesRoot || '',
            raw,
            br: null,
            gzip: null,
            etag: entryEtag(raw),
            contentType: contentType || 'application/javascript; charset=utf-8'
          };
          rememberEntry(key, entry);
          cacheEntryResponse(req, res, entry);
        });
        upstreamRes.on('error', () => {
          if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'upstream stream failed' }));
        });
        return;
      }

      if (req.method !== 'HEAD' && htmlResponse) {
        const chunks = [];
        upstreamRes.on('data', (chunk) => chunks.push(chunk));
        upstreamRes.on('end', () => {
          const source = Buffer.concat(chunks).toString('utf8');
          const updated = injectShim(rewriteRootRelativeAttributes(source))
            .replace(/(<script\b[^>]*\bsrc=["'][^"']*\/_expo\/static\/js\/web\/index-[a-f0-9]+\.js)(?=["'])/gi,
              '$1?lwtRouter=3');
          const body = Buffer.from(updated, 'utf8');
          delete outHeaders.etag;
          delete outHeaders['last-modified'];
          delete outHeaders['accept-ranges'];
          outHeaders['content-length'] = String(body.length);
          outHeaders['cache-control'] = 'no-cache';
          res.writeHead(upstreamRes.statusCode || 200, outHeaders);
          res.end(body);
        });
        upstreamRes.on('error', () => {
          if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'upstream stream failed' }));
        });
        return;
      }
      const encoding = req.method !== 'HEAD' && upstreamRes.statusCode === 200
        && !outHeaders['content-encoding'] && isCompressibleContentType(contentType)
        ? pickEncoding(req.headers['accept-encoding'])
        : null;
      if (encoding) {
        delete outHeaders['content-length'];
        outHeaders['content-encoding'] = encoding;
        outHeaders.vary = mergeVary(outHeaders.vary, 'Accept-Encoding');
        res.writeHead(upstreamRes.statusCode || 200, outHeaders);
        const compressor = encoding === 'br'
          ? zlib.createBrotliCompress(BROTLI_FAST_OPTS)
          : zlib.createGzip(GZIP_FAST_OPTS);
        compressor.on('error', () => res.destroy());
        res.on('close', () => upstreamRes.destroy());
        upstreamRes.pipe(compressor).pipe(res);
        return;
      }

      res.writeHead(upstreamRes.statusCode || 200, outHeaders);
      upstreamRes.pipe(res);
    });

    upstreamReq.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: `Paseo upstream unreachable: ${err.message}` }));
      } else {
        res.destroy();
      }
    });

    req.pipe(upstreamReq);
  }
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
    if (!isAllowedUpgradeOrigin(req.headers)) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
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
        const lower = name.toLowerCase();
        if (lower === 'host' || lower === 'origin' || lower.startsWith('x-lwt-')) continue;
        lines.push(`${name}: ${req.rawHeaders[i + 1]}`);
      }
      if (req.headers.origin) lines.push(`Origin: http://127.0.0.1:${port}`);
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
  buildShimScript,
  isAllowedUpgradeOrigin,
  toUpstreamPath,
  prefixRootRelative,
  rewriteRootRelativeAttributes,
  rewriteSetCookie,
  rewriteExpoRouter,
  injectShim,
  pickEncoding,
  isCompressibleContentType
};
