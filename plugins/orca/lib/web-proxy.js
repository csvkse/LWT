'use strict';

/**
 * Same-origin subpath reverse proxy for the Orca browser client (`web-index.html`).
 *
 * Orca builds its web bundle with `base: './'` specifically for reverse-proxy
 * prefixes like `/plugins/orca/web/web-index.html`, and serves static assets
 * plus WebSocket RPC on the same `orcad` listener port.
 *
 * This proxy mounts at `/plugins/orca/web/*`:
 *   - redirects `/web` and `/web/` to `/plugins/orca/web/web-index.html`
 *   - injects a tiny `<head>` shim (`/__lwt_shim.js`) into `web-index.html` for:
 *       1. iOS WKWebView anti-auto-zoom (`font-size: 16px !important` on <=767px)
 *       2. Same-origin WebSocket URL rewriting when targeting localhost:<port>
 *   - preserves gzip negotiation for non-HTML static assets (fast mobile loads)
 *   - enforces platform authorization on WebSocket Upgrade and splices raw TCP
 *
 * @module orca/web-proxy
 */

const http = require('node:http');
const net = require('node:net');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const mobileAssets = new Map(['css', 'js'].map(ext => {
  const body = fs.readFileSync(path.join(__dirname, 'mobile-workbench.' + ext));
  const version = crypto.createHash('sha256').update(body).digest('hex').slice(0, 8);
  const type = ext === 'css' ? 'text/css' : 'application/javascript';
  return ['/__lwt_mobile.' + ext, { body, version, type }];
}));

const WEB_PREFIX = '/web';
const MOUNT = `${(process.env.LWT_INGRESS_PREFIX || '/plugins/orca').replace(/\/+$/, '')}${WEB_PREFIX}`;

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

function buildShimScript(servePort) {
  return `(function () {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  var BASE = ${JSON.stringify(MOUNT)};
  var ORCA_PORT = ${JSON.stringify(String(servePort || ''))};
  try {
    var styleId = 'lwt-orca-ios-fix';
    if (!document.getElementById(styleId) && document.head) {
      var st = document.createElement('style');
      st.id = styleId;
      st.textContent = '@media (max-width:767px){input:not([type="checkbox"]):not([type="radio"]):not([type="range"]),textarea,select,[contenteditable="true"]{font-size:16px!important}}';
      document.head.appendChild(st);
    }
  } catch (err) { /* ignore */ }
  function rewritePairingHash() {
    try {
      var rawHash = (location.hash || '').replace(/^#/, '');
      if (!rawHash) return;
      var hp = new URLSearchParams(rawHash);
      var key = null;
      ['pairing', 'pair', 'code'].forEach(function (k) {
        if (!key && hp.get(k)) key = k;
      });
      if (!key) return;
      var val = hp.get(key) || '';
      if (val.toLowerCase().indexOf('orca://') !== 0) return;
      var pu = new URL(val);
      var code = pu.searchParams.get('code');
      if (!code) return;
      var norm = code.replace(/-/g, '+').replace(/_/g, '/');
      while (norm.length % 4) norm += '=';
      var payload = JSON.parse(atob(norm));
      if (!payload || typeof payload.endpoint !== 'string') return;
      var ep = new URL(payload.endpoint);
      var sameLocal = ['localhost', '127.0.0.1', '[::1]'].indexOf(ep.hostname) !== -1;
      if (!sameLocal && ep.host !== location.host) return;
      var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      payload.endpoint = proto + '//' + location.host + BASE;
      var encoded = btoa(JSON.stringify(payload)).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
      pu.searchParams.set('code', encoded);
      hp.set(key, pu.toString());
      if (history && history.replaceState) {
        history.replaceState(null, document.title, location.pathname + location.search + '#' + hp.toString());
      }
    } catch (err) { /* leave original hash untouched */ }
  }
  rewritePairingHash();
  function rewriteSocket(raw) {
    if (typeof raw !== 'string') return raw;
    try {
      var u = new URL(raw, location.href);
      if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return raw;
      var sameLocal = ['localhost', '127.0.0.1', '[::1]'].indexOf(u.hostname) !== -1;
      var alreadyMounted = u.pathname === BASE || u.pathname.indexOf(BASE + '/') === 0;
      if ((ORCA_PORT && u.port === ORCA_PORT && sameLocal) || (u.host === location.host && !alreadyMounted)) {
        var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
        var suffix = u.pathname === '/' ? '' : u.pathname;
        return proto + '//' + location.host + BASE + suffix + u.search;
      }
      return raw;
    } catch (err) {
      return raw;
    }
  }
  if (window.WebSocket) {
    var NativeWS = window.WebSocket;
    function PatchedWS(url, protocols) {
      var next = rewriteSocket(String(url));
      return protocols !== undefined ? new NativeWS(next, protocols) : new NativeWS(next);
    }
    PatchedWS.prototype = NativeWS.prototype;
    PatchedWS.CONNECTING = NativeWS.CONNECTING;
    PatchedWS.OPEN = NativeWS.OPEN;
    PatchedWS.CLOSING = NativeWS.CLOSING;
    PatchedWS.CLOSED = NativeWS.CLOSED;
    window.WebSocket = PatchedWS;
  }
  try {
    var _rawApi;
    function wrapOrcaApi(api) {
      if (!api || typeof api !== 'object' || api.__lwtProjectsPatched === true) return api;
      var callActive = function (method, params) {
        if (!api.runtimeEnvironments || typeof api.runtimeEnvironments.list !== 'function' || typeof api.runtimeEnvironments.call !== 'function') {
          return Promise.resolve(null);
        }
        return api.runtimeEnvironments.list().then(function (envs) {
          var env = Array.isArray(envs) && envs[0];
          if (!env || !env.id) return null;
          return api.runtimeEnvironments.call({
            selector: env.id,
            method: method,
            params: params
          });
        });
      };
      var projectsShim = {
        list: function (params) {
          return callActive('project.list', params).then(function (res) {
            return (res && res.ok && res.result && Array.isArray(res.result.projects))
              ? res.result.projects : [];
          }).catch(function () { return []; });
        },
        listHostSetups: function () {
          return callActive('projectHostSetup.list').then(function (res) {
            return (res && res.ok && res.result && Array.isArray(res.result.setups))
              ? res.result.setups : [];
          }).catch(function () { return []; });
        },
        update: function (params) {
          return callActive('project.update', params).then(function (res) {
            return res && res.ok ? res.result : null;
          });
        }
      };
      return new Proxy(api, {
        get: function (target, prop, receiver) {
          if (prop === '__lwtProjectsPatched') return true;
          if (prop === 'projects' && !('projects' in target)) return projectsShim;
          return Reflect.get(target, prop, receiver);
        }
      });
    }
    if (window.api) {
      _rawApi = wrapOrcaApi(window.api);
    }
    Object.defineProperty(window, 'api', {
      configurable: true,
      enumerable: true,
      get: function () { return _rawApi; },
      set: function (val) { _rawApi = wrapOrcaApi(val); }
    });
  } catch (err) { /* ignore */ }
})();
`;
}

function isWebPath(rawUrl) {
  const pathname = String(rawUrl || '').split('?')[0];
  return pathname === WEB_PREFIX || pathname.startsWith(`${WEB_PREFIX}/`);
}

function stripWebPrefix(rawUrl) {
  const [pathname, query] = String(rawUrl || '/').split(/\?(.*)/s);
  let rest = pathname === WEB_PREFIX ? '/' : pathname.slice(WEB_PREFIX.length);
  if (!rest.startsWith('/')) rest = `/${rest}`;
  return query ? `${rest}?${query}` : rest;
}

function isHtmlCandidatePath(upstreamPath) {
  const pathname = String(upstreamPath || '/').split('?')[0].toLowerCase();
  return pathname === '/' || pathname.endsWith('.html') || pathname.endsWith('.htm');
}

function filteredHeaders(src, req, targetPort, stripAcceptEncoding) {
  const out = {};
  for (const [k, v] of Object.entries(src || {})) {
    const lower = k.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    if (stripAcceptEncoding && lower === 'accept-encoding') continue;
    out[k] = v;
  }
  out.host = `127.0.0.1:${targetPort}`;
  if (!out['x-forwarded-proto']) {
    out['x-forwarded-proto'] = (req.socket && req.socket.encrypted) ? 'https' : 'http';
  }
  if (req.socket && req.socket.remoteAddress && !out['x-real-ip']) {
    out['x-real-ip'] = req.socket.remoteAddress;
  }
  return out;
}

function copyResponseHeaders(src, overrides = {}) {
  const out = {};
  for (const [k, v] of Object.entries(src || {})) {
    const lower = k.toLowerCase();
    if (HOP_BY_HOP.has(lower) || lower === 'content-length' || lower === 'content-encoding') continue;
    if (lower === 'x-frame-options' || lower === 'content-security-policy') continue;
    out[k] = v;
  }
  return Object.assign(out, overrides);
}

function decodeBody(buf, encoding) {
  const enc = String(encoding || '').toLowerCase();
  try {
    if (enc.includes('gzip')) return zlib.gunzipSync(buf);
    if (enc.includes('br')) return zlib.brotliDecompressSync(buf);
    if (enc.includes('deflate')) return zlib.inflateSync(buf);
  } catch { /* return raw */ }
  return buf;
}

function injectShimIntoHtml(html, mobile) {
  let tag = `<script src="${MOUNT}/__lwt_shim.js"></script>`;
  if (html.includes(`${MOUNT}/__lwt_shim.js`)) return html;
  if (mobile) {
    const url = ext => {
      const name = '/__lwt_mobile.' + ext;
      return MOUNT + name + '?v=' + mobileAssets.get(name).version;
    };
    tag += `<script defer src="${url('js')}"></script>`;
    const link = `<link id="lwt-orca-mobile" rel="stylesheet" href="${url('css')}" media="(max-width: 767px)">`;
    if (/<\/head>/i.test(html)) html = html.replace(/<\/head>/i, () => link + '</head>');
    else tag += link;
  }
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (m) => `${m}${tag}`);
  }
  return `${tag}${html}`;
}

function createWebProxy({ getPort, authorized, getPairingUrl, getMobileStyle = () => 'on' }) {
  function writeUnavailable(res, message) {
    const body = JSON.stringify({ ok: false, error: message });
    res.writeHead(502, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store'
    });
    res.end(body);
  }

  function handle(req, res) {
    const port = getPort();
    if (!port) {
      return writeUnavailable(res, 'Orca server is not running. Start it from the Orca console.');
    }

    let upstreamPath = stripWebPrefix(req.url);
    const [pathname, query = ''] = upstreamPath.split(/\?(.*)/s);
    const asset = mobileAssets.get(pathname);
    if (asset) {
      const v = new URLSearchParams(query).get('v');
      if (getMobileStyle() === 'off') return res.writeHead(404, { 'Cache-Control': 'no-store' }).end();
      if (v !== null && v !== asset.version) return res.writeHead(400, { 'Cache-Control': 'no-store' }).end();
      res.writeHead(200, {
        'Content-Type': asset.type + '; charset=utf-8',
        'Content-Length': asset.body.length,
        'Cache-Control': v ? 'private, max-age=86400, immutable' : 'no-store'
      });
      return res.end(req.method === 'HEAD' ? undefined : asset.body);
    }

    if (pathname === '/__lwt_shim.js') {
      const body = Buffer.from(buildShimScript(port), 'utf8');
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-store'
      });
      if (req.method === 'HEAD') res.end();
      else res.end(body);
      return;
    }

    if (pathname === '/') {
      const pairingLoc = !query && typeof getPairingUrl === 'function' ? String(getPairingUrl() || '').trim() : '';
      const loc = pairingLoc || `${MOUNT}/web-index.html${query ? `?${query}` : ''}`;
      res.writeHead(302, { Location: loc, 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    const stripEncoding = isHtmlCandidatePath(upstreamPath);
    let preference;
    if (stripEncoding && req.method === 'GET') {
      const rest = query.split('&').filter(part => {
        if (!/^lwt_mobile=[01]$/.test(part)) return true;
        preference = part.endsWith('1');
        return false;
      }).join('&');
      upstreamPath = pathname + (rest ? '?' + rest : '');
    }
    const upstreamReq = http.request({
      host: '127.0.0.1',
      port,
      method: req.method,
      path: upstreamPath,
      headers: filteredHeaders(req.headers, req, port, stripEncoding)
    }, (upstreamRes) => {
      const contentType = String(upstreamRes.headers['content-type'] || '');
      const isHtml = contentType.includes('text/html');
      if (!isHtml || req.method === 'HEAD') {
        const headers = copyResponseHeaders(upstreamRes.headers);
        if (upstreamRes.headers['content-length'] && !upstreamRes.headers['content-encoding']) {
          headers['content-length'] = upstreamRes.headers['content-length'];
        }
        if (upstreamRes.headers['content-encoding']) {
          headers['content-encoding'] = upstreamRes.headers['content-encoding'];
        }
        res.writeHead(upstreamRes.statusCode || 502, headers);
        if (req.method === 'HEAD') {
          upstreamRes.resume();
          res.end();
        } else {
          upstreamRes.pipe(res);
        }
        return;
      }

      const chunks = [];
      upstreamRes.on('data', (c) => chunks.push(c));
      upstreamRes.on('end', () => {
        const decoded = decodeBody(Buffer.concat(chunks), upstreamRes.headers['content-encoding']);
        const enabled = getMobileStyle() !== 'off' && req.headers['x-lwt-orca-mobile'] !== '0'
          && (preference ?? !/(?:^|;\s*)lwt_orca_mobile=0(?:;|$)/.test(req.headers.cookie || ''));
        const patched = Buffer.from(injectShimIntoHtml(decoded.toString('utf8'), enabled), 'utf8');
        if (preference !== undefined) {
          const cookie = `lwt_orca_mobile=${preference ? '' : '0'}; Path=${MOUNT}; Max-Age=${preference ? 0 : 2592000}; SameSite=Lax; HttpOnly`;
          upstreamRes.headers['set-cookie'] = [...(upstreamRes.headers['set-cookie'] || []), cookie];
        }
        res.writeHead(upstreamRes.statusCode || 200, copyResponseHeaders(upstreamRes.headers, {
          'Content-Length': patched.length,
          'Cache-Control': 'no-store'
        }));
        res.end(patched);
      });
    });

    upstreamReq.on('error', (err) => {
      if (!res.headersSent) writeUnavailable(res, `Orca upstream error: ${err.message}`);
    });
    req.pipe(upstreamReq);
  }

  function handleUpgrade(req, socket, head) {
    if (typeof authorized === 'function' && !authorized(req)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nUnauthorized');
      return;
    }
    // Validate the browser authority before rewriting it for the loopback daemon.
    const { origin, host } = req.headers;
    if (origin !== undefined && origin !== 'http://' + host && origin !== 'https://' + host) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const port = getPort();
    if (!port) {
      socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\nOrca not running');
      return;
    }
    const upstreamPath = stripWebPrefix(req.url);
    const upstream = net.connect(port, '127.0.0.1');
    upstream.on('error', () => {
      try { socket.destroy(); } catch { /* ignore */ }
    });
    socket.on('error', () => {
      try { upstream.destroy(); } catch { /* ignore */ }
    });
    upstream.on('connect', () => {
      const lines = [`GET ${upstreamPath} HTTP/1.1`];
      let hasOrigin = false;
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i];
        const v = req.rawHeaders[i + 1];
        const lower = k.toLowerCase();
        if (lower === 'host') {
          lines.push(`Host: 127.0.0.1:${port}`);
        } else if (lower === 'origin') {
          hasOrigin = true;
          // Present a loopback origin matching the bound orcad listener to avoid cross-origin refusal.
          lines.push(`Origin: http://127.0.0.1:${port}`);
        } else {
          lines.push(`${k}: ${v}`);
        }
      }
      if (!hasOrigin) lines.push(`Origin: http://127.0.0.1:${port}`);
      lines.push('', '');
      upstream.write(lines.join('\r\n'));
      if (head && head.length > 0) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
  }

  function formatBrowserPairingUrl(rawWebClientUrl) {
    if (!rawWebClientUrl) return '';
    try {
      const u = new URL(rawWebClientUrl);
      return `${MOUNT}/web-index.html${u.search}${u.hash}`;
    } catch {
      return '';
    }
  }

  return { handle, handleUpgrade, formatBrowserPairingUrl, buildShimScript };
}

createWebProxy.wsAccept = (key) => crypto
  .createHash('sha1')
  .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
  .digest('base64');

module.exports = { createWebProxy, isWebPath, stripWebPrefix, buildShimScript, MOUNT, WEB_PREFIX };
