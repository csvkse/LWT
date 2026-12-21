'use strict';

/**
 * Loopback-only CDP proxy wrapping the Browser Sidecar's internal CDP port.
 *
 * Responsibilities:
 *   - normalise the `Host` header so Chromium accepts loopback CDP requests
 *   - rewrite `webSocketDebuggerUrl` / `devtoolsFrontendUrl` to the proxy port
 *   - reject agent writes / new control sessions while a human has takeover
 *   - wake an idle sidecar on demand
 *
 * @module remote-browser/cdp-proxy
 */

const http = require('node:http');
const net = require('node:net');

const LOCKED_TEXT = '423 Locked: Human takeover active';
const JSON_ENDPOINTS = new Set(['/json', '/json/list', '/json/version']);
const MUTATING_PREFIXES = ['/json/new', '/json/close/', '/json/activate/'];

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

function pathOnly(url) {
  const raw = url || '/';
  const q = raw.indexOf('?');
  const pathname = q === -1 ? raw : raw.slice(0, q);
  if (pathname.length > 1) return pathname.replace(/\/+$/, '') || '/';
  return pathname;
}

function isMutatingHttpPath(pathname) {
  return MUTATING_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(prefix));
}

function isRecoverableError(err) {
  const code = err && err.code;
  return code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EHOSTUNREACH';
}

function canBufferMethod(method) {
  const upper = String(method || 'GET').toUpperCase();
  return upper === 'GET' || upper === 'HEAD' || upper === 'OPTIONS' || upper === 'DELETE' || upper === 'PUT';
}

function readRequestBody(req, limitBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(new Error('request body too large to buffer'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store'
  });
  res.end(payload);
}

function rewriteCdpUrls(text, upstreamPort, listenPort) {
  if (!upstreamPort || !listenPort) return text;
  const pattern = new RegExp(`(?:127\\.0\\.0\\.1|localhost):${upstreamPort}`, 'g');
  return text.replace(pattern, `127.0.0.1:${listenPort}`);
}

function createCdpProxy(opts = {}) {
  const getUpstreamPort = typeof opts.getUpstreamPort === 'function' ? opts.getUpstreamPort : () => 0;
  const controlLock = opts.controlLock;
  const ensureRunning = typeof opts.ensureRunning === 'function' ? opts.ensureRunning : null;
  const recover = typeof opts.recover === 'function' ? opts.recover : ensureRunning;
  const onTouch = typeof opts.onTouch === 'function' ? opts.onTouch : null;
  const upstreamTimeoutMs = Number(opts.upstreamTimeoutMs) || 15000;
  const configuredListenPort = Number(opts.listenPort) || 0;
  let actualListenPort = configuredListenPort;
  const activeUpgrades = new Set();

  function touch() {
    if (onTouch) {
      try { onTouch(); } catch { /* best effort */ }
    }
  }

  function lockState() {
    if (!controlLock || typeof controlLock.describe !== 'function') return { state: 'IDLE' };
    try { return controlLock.describe(); } catch { return { state: 'IDLE' }; }
  }

  async function resolveUpstreamPort() {
    let port = Number(getUpstreamPort()) || 0;
    if (!port && ensureRunning) {
      try { await ensureRunning(); } catch { /* reported below */ }
      port = Number(getUpstreamPort()) || 0;
    }
    return port;
  }

  async function runRecover() {
    if (!recover) return 0;
    try { await recover(); } catch { /* reported below */ }
    return Number(getUpstreamPort()) || 0;
  }

  function forwardHttp(req, res, upstreamPort, pathname, bufferedBody, allowRetry) {
    const headers = {};
    for (const [name, value] of Object.entries(req.headers)) {
      const lower = name.toLowerCase();
      if (HOP_BY_HOP.has(lower) || lower.startsWith('x-lwt-')) continue;
      headers[lower] = value;
    }
    headers.host = `127.0.0.1:${upstreamPort}`;
    if (bufferedBody !== null) {
      headers['content-length'] = String(bufferedBody.length);
    }

    const isJsonEndpoint = JSON_ENDPOINTS.has(pathname) || pathname === '/json/new';
    let retried = false;

    const upstreamReq = http.request({
      host: '127.0.0.1',
      port: upstreamPort,
      method: req.method,
      path: req.url || '/',
      headers,
      timeout: upstreamTimeoutMs
    }, (upstreamRes) => {
      if (isJsonEndpoint && req.method !== 'HEAD') {
        const chunks = [];
        upstreamRes.on('data', (chunk) => chunks.push(chunk));
        upstreamRes.on('end', () => {
          const contentType = String(upstreamRes.headers['content-type'] || 'application/json; charset=utf-8');
          const outHeaders = {};
          for (const [name, value] of Object.entries(upstreamRes.headers)) {
            const lower = name.toLowerCase();
            if (HOP_BY_HOP.has(lower)) continue;
            if (lower === 'content-length') continue;
            outHeaders[lower] = value;
          }
          if (!outHeaders['content-type']) outHeaders['content-type'] = contentType;
          const rawText = Buffer.concat(chunks).toString('utf8');
          const rewritten = rewriteCdpUrls(rawText, upstreamPort, actualListenPort);
          const body = Buffer.from(rewritten, 'utf8');
          outHeaders['content-length'] = String(body.length);
          res.writeHead(upstreamRes.statusCode || 200, outHeaders);
          res.end(body);
        });
        upstreamRes.on('error', () => {
          if (!res.headersSent) sendJson(res, 502, { ok: false, error: 'CDP upstream stream failed' });
          else res.destroy();
        });
        return;
      }

      const outHeaders = {};
      for (const [name, value] of Object.entries(upstreamRes.headers)) {
        const lower = name.toLowerCase();
        if (HOP_BY_HOP.has(lower)) continue;
        outHeaders[lower] = value;
      }
      res.writeHead(upstreamRes.statusCode || 200, outHeaders);
      upstreamRes.pipe(res);
    });

    upstreamReq.on('timeout', () => {
      upstreamReq.destroy(Object.assign(new Error('upstream timeout'), { code: 'ETIMEDOUT' }));
    });

    upstreamReq.on('error', (err) => {
      if (allowRetry && !retried && !res.headersSent && recover && isRecoverableError(err)) {
        retried = true;
        runRecover().then((nextPort) => {
          if (res.headersSent || res.destroyed) return;
          if (!nextPort) {
            sendJson(res, 503, { ok: false, error: 'Browser sidecar recovery failed' });
            return;
          }
          forwardHttp(req, res, nextPort, pathname, bufferedBody, false);
        }).catch(() => {
          if (!res.headersSent) {
            sendJson(res, 502, { ok: false, error: `CDP upstream unreachable: ${err.message}` });
          }
        });
        return;
      }
      if (!res.headersSent) {
        sendJson(res, 502, { ok: false, error: `CDP upstream unreachable: ${err.message}` });
      } else {
        res.destroy();
      }
    });

    if (bufferedBody !== null) {
      upstreamReq.end(bufferedBody);
    } else {
      req.pipe(upstreamReq);
    }
  }

  async function handleHttp(req, res) {
    const pathname = pathOnly(req.url);
    const state = lockState().state;

    if (state === 'HUMAN' && isMutatingHttpPath(pathname)) {
      sendJson(res, 423, { ok: false, error: LOCKED_TEXT });
      return;
    }
    if (state !== 'HUMAN') touch();

    const upstreamPort = await resolveUpstreamPort();
    if (!upstreamPort) {
      sendJson(res, 503, { ok: false, error: 'Browser sidecar is not running' });
      return;
    }

    let bufferedBody = null;
    const contentLength = Number(req.headers['content-length'] || 0);
    if (recover && canBufferMethod(req.method) && !req.headers['transfer-encoding'] && contentLength <= 256 * 1024) {
      if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS' || contentLength === 0) {
        bufferedBody = Buffer.alloc(0);
      } else {
        try { bufferedBody = await readRequestBody(req); } catch { bufferedBody = null; }
      }
    }

    forwardHttp(req, res, upstreamPort, pathname, bufferedBody, Boolean(recover && bufferedBody !== null));
  }

  function connectUpgrade(req, socket, head, upstreamPort, allowRetry) {
    const upstream = net.connect(upstreamPort, '127.0.0.1', () => {
      const lines = [];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        const lower = name.toLowerCase();
        if (lower === 'host' || lower === 'origin' || lower.startsWith('x-lwt-')) continue;
        lines.push(`${name}: ${req.rawHeaders[i + 1]}`);
      }
      if (req.headers.origin) lines.push(`Origin: http://127.0.0.1:${upstreamPort}`);
      upstream.write(
        `${req.method} ${req.url || '/'} HTTP/1.1\r\n`
        + `Host: 127.0.0.1:${upstreamPort}\r\n`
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

    let recovered = false;
    upstream.on('error', (err) => {
      if (allowRetry && !recovered && !socket.destroyed && recover && isRecoverableError(err)) {
        recovered = true;
        runRecover().then((nextPort) => {
          if (socket.destroyed) return;
          if (!nextPort) { socket.destroy(); return; }
          connectUpgrade(req, socket, head, nextPort, false);
        }).catch(() => socket.destroy());
        return;
      }
      socket.destroy();
    });
    socket.on('error', () => upstream.destroy());
    socket.on('close', () => upstream.destroy());
  }

  async function handleUpgrade(req, socket, head) {
    const state = lockState().state;

    if (state === 'HUMAN') {
      const body = LOCKED_TEXT;
      socket.end(
        'HTTP/1.1 423 Locked\r\n'
        + 'Content-Type: text/plain; charset=utf-8\r\n'
        + `Content-Length: ${Buffer.byteLength(body)}\r\n`
        + 'Connection: close\r\n\r\n'
        + body
      );
      return;
    }

    if (lockState().state === 'IDLE' && controlLock && typeof controlLock.acquireAgent === 'function') {
      const acquired = controlLock.acquireAgent('cdp');
      if (acquired && acquired.ok === false) {
        const body = acquired.error || LOCKED_TEXT;
        socket.end(
          'HTTP/1.1 423 Locked\r\n'
          + 'Content-Type: text/plain; charset=utf-8\r\n'
          + `Content-Length: ${Buffer.byteLength(body)}\r\n`
          + 'Connection: close\r\n\r\n'
          + body
        );
        return;
      }
    }

    touch();
    const upstreamPort = await resolveUpstreamPort();
    if (!upstreamPort) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      return;
    }

    if (socket.destroyed || lockState().state === 'HUMAN') return socket.destroy();
    activeUpgrades.add(socket);
    socket.on('close', () => activeUpgrades.delete(socket));
    connectUpgrade(req, socket, head, upstreamPort, Boolean(recover));
  }

  /** Drop every established agent CDP WebSocket (used before human takeover). */
  function disconnectAgentConnections() {
    let count = 0;
    for (const socket of Array.from(activeUpgrades)) {
      count += 1;
      try { socket.destroy(); } catch { /* best effort */ }
    }
    activeUpgrades.clear();
    return count;
  }

  const server = http.createServer((req, res) => {
    handleHttp(req, res).catch((err) => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: err && err.message ? err.message : 'internal error' });
      else res.destroy();
    });
  });

  server.on('upgrade', (req, socket, head) => {
    handleUpgrade(req, socket, head).catch(() => socket.destroy());
  });

  server.on('clientError', (_err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });

  function listen(port) {
    const target = port === undefined ? configuredListenPort : Number(port) || 0;
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        const addr = server.address();
        actualListenPort = addr && typeof addr === 'object' ? addr.port : target;
        resolve(actualListenPort);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(target, '127.0.0.1');
    });
  }

  function close() {
    return new Promise((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') {
        try { server.closeAllConnections(); } catch { /* best effort */ }
      }
    });
  }

  return {
    server,
    listen,
    close,
    handleHttp,
    handleUpgrade,
    disconnectAgentConnections,
    get listenPort() { return actualListenPort; }
  };
}

module.exports = {
  createCdpProxy,
  rewriteCdpUrls,
  isMutatingHttpPath,
  pathOnly,
  LOCKED_TEXT
};
