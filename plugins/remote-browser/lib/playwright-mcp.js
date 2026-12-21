'use strict';

/**
 * Loopback-only shared Playwright MCP Streamable HTTP gateway.
 *
 * - One pinned official MCP backend process per browser Sidecar, shared by all
 *   clients on the same host trust domain.
 * - Host/Origin/loopback/Bearer-token checks run in the bridge; rejected and
 *   health traffic never wakes or renews the browser Sidecar.
 * - HUMAN takeover stops the backend and drops active channels before lock
 *   success; old sessions fail after suspend/restart and require re-initialize.
 * - Failed calls are never replayed automatically.
 *
 * @module remote-browser/playwright-mcp
 */

const crypto = require('node:crypto');
const http = require('node:http');
const { PINNED_PLAYWRIGHT_MCP_VERSION, createOfficialBackendFactory } = require('./playwright-mcp-backend');

const MCP_PATH = '/mcp';
const BACKEND_PATH = '/mcp';
const MAX_BODY = 4 * 1024 * 1024;
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
const FORWARD_REQ_HEADERS = ['content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id'];
const PROXY_HEADERS = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'x-real-ip', 'via'];

function constantEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const left = crypto.createHash('sha256').update(a).digest();
  const right = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(left, right);
}

function isLoopbackAddress(addr) {
  const value = String(addr || '').toLowerCase();
  return value === '127.0.0.1' || value === '::1' || value === '::ffff:127.0.0.1';
}

function pathOnly(url) {
  const raw = String(url || '/');
  if (!raw.startsWith('/')) return '';
  const q = raw.indexOf('?');
  const pathname = q === -1 ? raw : raw.slice(0, q);
  if (pathname.length > 1) return pathname.replace(/\/+$/, '') || '/';
  return pathname;
}

function sendJson(res, status, body, extraHeaders) {
  if (res.headersSent) { try { res.end(); } catch { /* gone */ } return; }
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    ...(extraHeaders || {})
  });
  res.end(payload);
}

function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        reject(Object.assign(new Error('request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function createSharedPlaywrightMcp(options = {}) {
  const configStore = options.configStore || require('./config');
  const controlLock = options.controlLock;
  const wakeBrowser = typeof options.wakeBrowser === 'function' ? options.wakeBrowser : async () => ({ cdpEndpoint: '', epoch: 0 });
  const backendFactory = options.backendFactory || createOfficialBackendFactory({
    runtime: options.runtime || require('node:path').join(options.volumeDir || __dirname, 'runtime', 'playwright-mcp'),
    log: (msg) => log(msg)
  });
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const log = (msg) => {
    const text = redact(msg);
    if (typeof options.log === 'function') options.log(text);
  };
  const listenOverride = options.listenPort;

  let server = null;
  let listeningPort = 0;
  let config = {};
  let backend = null;
  let backendPort = 0;
  let backendStarting = null;
  let backendEpoch = -1;
  let browserEpoch = 0;
  let humanGate = false;
  let closed = false;
  let inFlight = 0;
  let generation = 0;
  let reapTimer;
  let runtimeTail = '';
  const sessions = new Map();
  const activeConnections = new Set();
  const activeResponses = new Set();

  function redact(text) {
    let out = String(text === undefined ? '' : text);
    try {
      const sec = configStore.loadSecrets();
      for (const key of ['playwrightMcpToken', 'bridgeToken']) {
        if (sec[key]) out = out.split(sec[key]).join('[REDACTED]');
      }
      out = out.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
    } catch { /* best effort */ }
    return out;
  }

  function enabled() { return Boolean(config.sharedPlaywrightMcpEnabled); }
  function lockState() {
    if (!controlLock || typeof controlLock.describe !== 'function') return 'IDLE';
    try { return controlLock.describe().state; } catch { return 'IDLE'; }
  }
  function allowedOrigins() {
    const hosts = [`127.0.0.1:${listeningPort}`, `localhost:${listeningPort}`, `[::1]:${listeningPort}`];
    return hosts.map((host) => `http://${host}`);
  }
  function allowedHosts() {
    return new Set([`127.0.0.1:${listeningPort}`, `localhost:${listeningPort}`, `[::1]:${listeningPort}`]);
  }

  function currentToken() {
    try {
      const rec = configStore.readMcpToken();
      if (!rec.token) return { ok: false, reason: 'missing' };
      if (Number(rec.expiresAt) && Number(rec.expiresAt) <= now()) return { ok: false, reason: 'expired' };
      return { ok: true, token: rec.token, expiresAt: rec.expiresAt };
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
  }

  function validateRequest(req, expectAuth) {
    if (!isLoopbackAddress(req.socket && req.socket.remoteAddress)) {
      return { status: 403, error: 'loopback only' };
    }
    const rawUrl = req.url || '';
    const pathname = pathOnly(rawUrl);
    if (!pathname) return { status: 400, error: 'invalid request target' };
    const host = String(req.headers.host || '').trim().toLowerCase();
    if (!allowedHosts().has(host)) return { status: 403, error: 'invalid host' };
    for (const name of PROXY_HEADERS) {
      if (req.headers[name] !== undefined) return { status: 403, error: 'proxy headers rejected' };
    }
    const origin = req.headers.origin;
    if (origin !== undefined) {
      if (!allowedOrigins().includes(String(origin))) return { status: 403, error: 'invalid origin' };
      const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
      if (site === 'cross-site' || site === 'same-site') return { status: 403, error: 'cross-site rejected' };
    }
    if (expectAuth) {
      const header = String(req.headers.authorization || '');
      const match = /^Bearer\s+([A-Za-z0-9._-]+)$/i.exec(header);
      const issued = currentToken();
      if (!match || !issued.ok || !constantEqual(match[1], issued.token)) {
        return { status: 401, error: 'unauthorized', reason: issued.ok ? 'invalid' : issued.reason };
      }
    }
    return { pathname };
  }

  function trackConnection(req, res) {
    const socket = req.socket;
    if (activeConnections.has(socket)) return;
    activeConnections.add(socket);
    socket.once('close', () => activeConnections.delete(socket));
    return res;
  }

  function destroyChannels() {
    for (const res of Array.from(activeResponses)) {
      try { res.destroy(); } catch { /* gone */ }
    }
    activeResponses.clear();
    for (const sock of Array.from(activeConnections)) {
      try { sock.destroy(); } catch { /* gone */ }
    }
    activeConnections.clear();
  }

  async function stopBackend() {
    const pending = backendStarting;
    if (pending) { try { await pending; } catch { /* ignore */ } }
    const current = backend;
    backend = null;
    backendPort = 0;
    backendEpoch = -1;
    sessions.clear();
    if (current && typeof current.stop === 'function') {
      try { await current.stop(); } catch (err) { log(`backend stop failed: ${err && err.message}`); }
    }
  }

  async function ensureBackend() {
    if (backend && backend.running !== false) return;
    if (backendStarting) return backendStarting;
    const expected = generation;
    const promise = (async () => {
      const wake = await wakeBrowser();
      if (expected !== generation || humanGate || closed) throw new Error('MCP startup cancelled');
      const epoch = wake.epoch ?? browserEpoch;
      const started = await backendFactory.start({cdpEndpoint:wake.cdpEndpoint});
      if (expected !== generation) { await started.stop(); throw new Error('MCP startup cancelled'); }
      backend = started;
      started.onExpired?.(sid => { if (backend === started) sessions.delete(sid); });
      started.onExit?.(() => {
        if (backend !== started) return;
        backend = null;
        backendPort = 0;
        sessions.clear();
      });
      backendPort = Number(started.port) || 0;
      backendEpoch = epoch;
      sessions.clear();
      if (!backendPort && !started.socketPath) throw Object.assign(new Error('backend did not expose a port'), { code: 'MCP_BACKEND_START_FAILED' });
      return backendPort;
    })();
    backendStarting = promise;
    try {
      return await promise;
    } catch (err) {
      runtimeTail = err && err.message ? err.message : 'start failed';
      throw err;
    } finally {
      if (backendStarting === promise) backendStarting = null;
    }
  }

  function parseSessionId(req) {
    const sid = String(req.headers['mcp-session-id'] || '').trim();
    return sid || '';
  }

  function forward(req, res, rawBody) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => { if (!settled) { settled = true; resolve(); } };
      const outHeaders = { host: '127.0.0.1' };
      for (const name of FORWARD_REQ_HEADERS) {
        if (req.headers[name] !== undefined) outHeaders[name] = req.headers[name];
      }
      outHeaders['content-length'] = String(rawBody ? rawBody.length : 0);
      const sid = parseSessionId(req);
      const epoch = backendEpoch;
      const owner = backend;
      const upstream = http.request({
        socketPath: owner.socketPath,
        host: '127.0.0.1',
        port: backendPort,
        method: req.method,
        path: BACKEND_PATH,
        headers: outHeaders
      }, (upstreamRes) => {
        if (res.destroyed) { upstreamRes.resume(); return finish(); }
        const headers = {};
        for (const [name, value] of Object.entries(upstreamRes.headers)) {
          const lower = name.toLowerCase();
          if (HOP_BY_HOP.has(lower)) continue;
          headers[lower] = value;
        }
        headers['cache-control'] = 'no-store';
        headers['referrer-policy'] = 'no-referrer';
        const newSid = String(upstreamRes.headers['mcp-session-id'] || '').trim();
        if (newSid && req.method !== 'DELETE' && owner === backend && epoch === backendEpoch) sessions.set(newSid, { epoch, createdAt: now() });
        if (sid && upstreamRes.statusCode === 404) sessions.delete(sid);
        activeResponses.add(res);
        res.writeHead(upstreamRes.statusCode || 200, headers);
        upstreamRes.on('error', () => { try { res.destroy(); } catch { /* gone */ } finish(); });
        upstreamRes.on('end', () => { activeResponses.delete(res); finish(); });
        upstreamRes.pipe(res);
      });
      upstream.on('error', (err) => {
        activeResponses.delete(res);
        if (owner !== backend || res.destroyed) return finish();
        sessions.clear();
        const current = backend;
        backend = null;
        backendPort = 0;
        if (current && typeof current.stop === 'function') Promise.resolve(current.stop()).catch(() => {});
        log(`backend request failed: ${err && err.message}`);
        if (!res.headersSent) sendJson(res, 502, { jsonrpc: '2.0', error: { code: -32000, message: 'MCP backend unavailable; request was not replayed' } });
        else try { res.destroy(); } catch { /* gone */ }
        finish();
      });
      res.on('close', () => { if (!settled) { try { upstream.destroy(); } catch { /* gone */ } finish(); } });
      upstream.end(rawBody || Buffer.alloc(0));
    });
  }

  async function handleMcp(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'POST' && method !== 'GET' && method !== 'DELETE') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' }, { Allow: 'GET, POST, DELETE' });
      return;
    }
    if (closed || humanGate || lockState() === 'HUMAN') {
      sendJson(res, 423, { jsonrpc: '2.0', error: { code: -32001, message: 'Human takeover active' } });
      return;
    }
    const sid = parseSessionId(req);
    if (sid && !sessions.has(sid)) {
      sendJson(res, 404, { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found; re-initialize' } });
      return;
    }
    if (method === 'GET') {
      if (!backend) {
        sendJson(res, 404, { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found; re-initialize' } });
        return;
      }
      trackConnection(req, res);
      await forward(req, res, Buffer.alloc(0));
      return;
    }
    if (method === 'DELETE') {
      sessions.delete(sid);
      if (!backend) {
        sendJson(res, 404, { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' } });
        return;
      }
      trackConnection(req, res);
      await forward(req, res, Buffer.alloc(0));
      return;
    }
    const expected = generation;
    const raw = await readRaw(req, MAX_BODY);
    let parsed;
    try { parsed = JSON.parse(raw.toString('utf8') || 'null'); } catch {
      sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' } });
      return;
    }
    if (!parsed || typeof parsed !== 'object') {
      sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32600, message: 'Invalid Request' } });
      return;
    }
    if (expected !== generation || !enabled() || validateRequest(req,true).status) return sendJson(res,403,{error:'Access changed'});
    if (!sid && parsed.method !== 'initialize') return sendJson(res,400,{error:'Initialize first'});
    inFlight += 1;
    trackConnection(req, res);
    try {

      await ensureBackend();
      if (closed || humanGate || lockState() === 'HUMAN') {
        sendJson(res, 423, { jsonrpc: '2.0', error: { code: -32001, message: 'Human takeover active' } });
        return;
      }
      await forward(req, res, raw);
      try { if (typeof options.onActivity === 'function') options.onActivity(); } catch { /* best effort */ }
    } catch (err) {
      const code = err && err.code;
      if (!res.headersSent) {
        if (code === 'MCP_PACKAGE_MISSING' || code === 'MCP_PACKAGE_INVALID' || code === 'MCP_VERSION_MISMATCH') {
          sendJson(res, 503, { jsonrpc: '2.0', error: { code: -32002, message: 'Shared MCP backend unavailable; fall back to stdio preset', detail: err.message } });
        } else {
          sendJson(res, 503, { jsonrpc: '2.0', error: { code: -32002, message: redact(err && err.message ? err.message : 'browser wake failed') } });
        }
      }
    } finally {
      inFlight = Math.max(0, inFlight - 1);
    }
  }

  async function handle(req, res) {
    const urlPath = pathOnly(req.url);
    if (urlPath === '/health' && String(req.method).toUpperCase() === 'GET') {
      const gate = validateRequest(req, false);
      if (gate.status) { sendJson(res, gate.status, { ok: false, error: gate.error }); return; }
      if (gate.pathname !== '/health') { sendJson(res, 404, { ok: false, error: 'not found' }); return; }
      sendJson(res, 200, { ok: true, service: 'remote-browser-shared-playwright-mcp', enabled: enabled(), listening: Boolean(server && server.listening) });
      return;
    }
    const gate = validateRequest(req, true);
    if (gate.status) {
      sendJson(res, gate.status, { ok: false, error: gate.error });
      return;
    }
    if (gate.pathname !== MCP_PATH) {
      sendJson(res, 404, { ok: false, error: 'not found' });
      return;
    }
    await handleMcp(req, res);
  }

  async function startServer(port) {
    if (server && server.listening) return listeningPort;
    const srv = http.createServer((req, res) => {
      handle(req, res).catch((err) => {
        log(`request failed: ${err && err.message}`);
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal error' });
        else try { res.destroy(); } catch { /* gone */ }
      });
    });
    srv.on('upgrade', (_req, socket) => {
      socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    });
    srv.on('clientError', (_err, socket) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    });
    await new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(port, '127.0.0.1', () => {
        srv.removeListener('error', reject);
        resolve();
      });
    });
    reapTimer = setInterval(() => {
      if (backend && !currentToken().ok) suspend('token expired').catch(() => {});
      else if (backend && !sessions.size && !inFlight) stopBackend().catch(() => {});
    }, 30000);
    reapTimer.unref();
    server = srv;
    listeningPort = srv.address().port;
    return listeningPort;
  }

  async function stopServer() {
    clearInterval(reapTimer);
    generation++;
    destroyChannels();
    await stopBackend();
    const current = server;
    server = null;
    listeningPort = 0;
    if (!current) return;
    await new Promise((resolve) => {
      current.close(() => resolve());
      if (typeof current.closeAllConnections === 'function') {
        try { current.closeAllConnections(); } catch { /* best effort */ }
      }
    });
  }

  async function applyConfig(nextConfig) {
    const before = config;
    config = { ...(nextConfig || {}) };
    if (server && ['mode','externalCdpPort','internalCdpPort','containerName','profileSubdir'].some(k=>before[k] !== config[k])) {
      await suspend('browser configuration changed');
    }
    if (!enabled()) {
      await stopServer();
      return status();
    }
    try {
      if (!configStore.readMcpToken().token && !configStore.loadSecrets().playwrightMcpRevoked) configStore.ensureMcpToken({ config });
    } catch { throw new Error("Cannot store shared MCP credentials"); }
    const desiredPort = listenOverride !== undefined
      ? Number(listenOverride) || 0
      : Number(config.sharedPlaywrightMcpPort) || 18096;
    if (server && server.listening && listeningPort === desiredPort && desiredPort !== 0) return status();
    if (server && server.listening) await stopServer();
    await startServer(desiredPort);
    return status();
  }

  async function suspend(reason) {
    log(`suspending shared MCP backend: ${reason}`);
    generation++;
    destroyChannels();
    await stopBackend();
  }

  async function enterHuman() {
    humanGate = true;
    await suspend('human takeover');
  }

  function leaveHuman() {
    humanGate = false;
  }

  async function rotateToken() {
    const rec = configStore.rotateMcpToken({ config });
    await suspend('token rotated');
    return { rotatedAt: rec.issuedAt, expiresAt: rec.expiresAt, tokenSet: true };
  }

  async function revokeToken() {
    configStore.revokeMcpToken();
    await suspend('token revoked');
    return { revoked: true, tokenSet: false };
  }

  function getCredentials() {
    const issued = currentToken();
    if (!enabled() || !issued.ok || !listeningPort) return null;
    return {
      url: `http://127.0.0.1:${listeningPort}${MCP_PATH}`,
      headers: { Authorization: `Bearer ${issued.token}` }
    };
  }

  function status() {
    const issued = currentToken();
    return {
      enabled: enabled(),
      listening: Boolean(server && server.listening),
      port: listeningPort || null,
      url: listeningPort ? `http://127.0.0.1:${listeningPort}${MCP_PATH}` : null,
      loopbackOnly: true,
      trustDomain: 'same-host-loopback',
      tokenSet: issued.ok,
      tokenReason: issued.ok ? 'valid' : issued.reason,
      tokenExpiresAt: issued.ok ? issued.expiresAt : 0,
      humanBlocked: humanGate || lockState() === 'HUMAN',
      backend: {
        running: Boolean(backend && backend.running !== false),
        pid: backend && backend.pid ? backend.pid : null,
        port: backendPort || null,
        version: PINNED_PLAYWRIGHT_MCP_VERSION,
        epoch: backendEpoch
      },
      sessions: sessions.size,
      inFlight,
      lastError: runtimeTail ? redact(runtimeTail) : null
    };
  }

  async function close() {
    if (closed) return;
    closed = true;
    humanGate = true;
    await stopServer();
  }

  return {
    applyConfig,
    status,
    suspend,
    enterHuman,
    leaveHuman,
    rotateToken,
    revokeToken,
    getCredentials,
    close,
    redact,
    isBusy: () => inFlight > 0,
    onBrowserEpoch: (epoch) => {
      if (typeof epoch === 'number' && epoch !== browserEpoch) {
        browserEpoch = epoch;
        return suspend('browser epoch changed');
      }
      return Promise.resolve();
    },
    get server() { return server; },
    get port() { return listeningPort; },
    get pinnedVersion() { return PINNED_PLAYWRIGHT_MCP_VERSION; }
  };
}

module.exports = {
  createSharedPlaywrightMcp,
  MCP_PATH,
  PINNED_PLAYWRIGHT_MCP_VERSION,
  isLoopbackAddress,
  pathOnly
};
