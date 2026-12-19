'use strict';

/**
 * Rammerhead adapter and independent data-plane server for proxy-browser.
 *
 * The data plane listens on 127.0.0.1:PROXY_BROWSER_DATA_PORT (default 18099),
 * redeems one-time tickets, strips LWT credentials before the upstream request,
 * applies fixed fingerprint headers, enforces EgressGuard on every request and
 * redirect, and falls back to a built-in whitelist forwarder when the Rammerhead
 * runtime is not installed in the plugin volume.
 *
 * @module proxy-browser/rammerhead-adapter
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const DATA_SESSION_COOKIE = 'lwt_pb_session';
const DEFAULT_DATA_PORT = 18099;
const DEFAULT_HOST = '127.0.0.1';

const pbConfig = require('./config');
const { EgressError } = require('./egress');
const {
  ACTIVE_STATES,
  sanitizePathForLog,
  sanitizeDiagnostic
} = require('./session-store');
const { RammerheadEngine } = require('./rammerhead-engine');

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'
]);

/* -------------------------------------------------------------------------- */
/* Rammerhead runtime detection / installation                                */
/* -------------------------------------------------------------------------- */

function readPackageVersion(dir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    if (typeof pkg.version === 'string') return pkg.version;
  } catch { /* ignore */ }
  return null;
}

function looksLikeRammerhead(dir) {
  try {
    if (!fs.existsSync(dir)) return false;
    const stat = fs.statSync(dir);
    if (stat.isFile()) return /rammerhead/i.test(path.basename(dir));
    if (!stat.isDirectory()) return false;
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        if (typeof pkg.name === 'string' && /rammerhead/i.test(pkg.name)) return true;
      } catch { /* ignore malformed package.json */ }
    }
    return fs.existsSync(path.join(dir, 'rammerhead.js'))
      || fs.existsSync(path.join(dir, 'src', 'server.js'));
  } catch {
    return false;
  }
}

/**
 * Detect an installed Rammerhead runtime inside the plugin volume or plugin dir.
 * @param {string} [volumeDir]
 * @param {object} [opts]
 * @returns {{ installed: boolean, path: string|null, version: string|null, source: string|null }}
 */
function detectRammerhead(volumeDir, opts) {
  const options = opts || {};
  const volume = volumeDir || options.volumeDir || pbConfig.getVolumeDir();
  const pluginDir = options.pluginDir || path.resolve(__dirname, '..');
  const candidates = [];

  if (options.rammerheadDir) candidates.push({ path: options.rammerheadDir, source: 'option' });
  if (process.env.PROXY_BROWSER_RAMMERHEAD_DIR) {
    candidates.push({ path: process.env.PROXY_BROWSER_RAMMERHEAD_DIR, source: 'env' });
  }
  candidates.push({ path: path.join(volume, 'runtime', 'rammerhead'), source: 'volume' });
  candidates.push({ path: path.join(volume, 'runtime', 'node_modules', 'rammerhead'), source: 'volume-node-modules' });

  const versionsDir = path.join(volume, 'runtime', 'versions');
  try {
    if (fs.existsSync(versionsDir)) {
      for (const name of fs.readdirSync(versionsDir)) {
        if (!/^rammerhead/i.test(name)) continue;
        candidates.push({
          path: path.join(versionsDir, name, 'node_modules', 'rammerhead'),
          source: 'versioned'
        });
        candidates.push({ path: path.join(versionsDir, name), source: 'versioned-root' });
      }
    }
  } catch { /* ignore */ }

  candidates.push({ path: path.join(pluginDir, 'node_modules', 'rammerhead'), source: 'plugin' });

  for (const candidate of candidates) {
    if (!candidate.path) continue;
    if (looksLikeRammerhead(candidate.path)) {
      return {
        installed: true,
        path: path.resolve(candidate.path),
        version: readPackageVersion(candidate.path),
        source: candidate.source
      };
    }
  }
  return { installed: false, path: null, version: null, source: null };
}

function safeVersion(version) {
  const value = String(version || '').trim();
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(value)) throw new Error('invalid rammerhead version');
  return value;
}

/**
 * Install Rammerhead into the plugin volume using the managed/system npm.
 * Network access happens only when this method is invoked explicitly.
 */
function installRammerhead(opts) {
  const options = opts || {};
  const volume = options.volumeDir || pbConfig.getVolumeDir();
  const version = safeVersion(options.version || process.env.PROXY_BROWSER_RAMMERHEAD_VERSION || 'latest');
  const installDir = path.join(volume, 'runtime', 'versions', `rammerhead-${version}`);
  const nodeDir = path.join(volume, 'runtime', 'node', 'bin');
  const npmBin = options.npmBin
    || (fs.existsSync(path.join(nodeDir, 'npm')) ? path.join(nodeDir, 'npm') : 'npm');
  const env = { ...process.env };
  if (fs.existsSync(nodeDir)) {
    env.PATH = `${nodeDir}${path.delimiter}${env.PATH || ''}`;
  }

  fs.mkdirSync(installDir, { recursive: true, mode: 0o700 });
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(npmBin, ['install', '--no-audit', '--no-fund', '--omit=dev', `rammerhead@${version}`], {
        cwd: installDir,
        env,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (err) {
      reject(err);
      return;
    }
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4096) stderr += String(chunk);
    });
    child.on('error', (err) => reject(err));
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`rammerhead install failed with exit code ${code}`));
        return;
      }
      try {
        pbConfig.writeJsonAtomic(path.join(volume, 'runtime', 'rammerhead-state.json'), {
          version,
          installedAt: new Date().toISOString(),
          path: installDir
        }, 0o600);
      } catch { /* state file is advisory */ }
      resolve(detectRammerhead(volume, { ...options, rammerheadDir: path.join(installDir, 'node_modules', 'rammerhead') }));
    });
  });
}

/* -------------------------------------------------------------------------- */
/* Header / cookie credential stripping and fingerprinting                    */
/* -------------------------------------------------------------------------- */

function filterCookieHeader(value, extraStripNames) {
  if (typeof value !== 'string' || !value.trim()) return '';
  const strip = new Set(['lwt_token', DATA_SESSION_COOKIE.toLowerCase()]);
  if (Array.isArray(extraStripNames)) {
    for (const name of extraStripNames) strip.add(String(name).toLowerCase());
  }
  const kept = [];
  for (const part of value.split(';')) {
    const pair = part.trim();
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const name = (eq >= 0 ? pair.slice(0, eq) : pair).trim();
    if (!name) continue;
    if (strip.has(name.toLowerCase())) continue;
    kept.push(pair);
  }
  return kept.join('; ');
}

function isForbiddenHeaderName(lower) {
  if (lower === 'x-lwt-' || lower.startsWith('x-lwt-')) return true;
  if (lower.startsWith('x-pb-')) return true;
  if (HOP_BY_HOP.has(lower)) return true;
  return false;
}

/**
 * Strip platform credentials and hop-by-hop headers before forwarding upstream.
 * Removes Cookie `lwt_token` (and the data-plane session cookie), all `X-LWT-*`
 * headers, and `Authorization` unless explicitly allowed by site policy.
 * Output keys are lower-case for predictable merging.
 */
function stripCredentialHeaders(headers, options) {
  const opts = options || {};
  const allowAuthorization = opts.allowAuthorization === true;
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const key of Object.keys(headers)) {
    const lower = String(key).toLowerCase();
    if (lower === 'authorization' && !allowAuthorization) continue;
    if (lower === 'proxy-authorization') continue;
    if (isForbiddenHeaderName(lower)) continue;
    if (lower === 'host') continue;
    let value = headers[key];
    if (lower === 'cookie') {
      const filtered = filterCookieHeader(Array.isArray(value) ? value.join('; ') : String(value));
      if (filtered) out.cookie = filtered;
      continue;
    }
    if (value === undefined) continue;
    out[lower] = value;
  }
  return out;
}

function applyFingerprintHeaders(headers, preset) {
  const out = { ...(headers || {}) };
  const fp = preset || pbConfig.DEFAULT_FINGERPRINT_PRESET;
  for (const key of Object.keys(out)) {
    const lower = key.toLowerCase();
    if (lower === 'user-agent' || lower === 'accept-language' || lower.startsWith('sec-ch-ua')) {
      delete out[key];
    }
  }
  if (fp.userAgent) out['user-agent'] = fp.userAgent;
  if (fp.secChUa) out['sec-ch-ua'] = fp.secChUa;
  if (fp.acceptLanguage) out['accept-language'] = fp.acceptLanguage;
  if (fp.secChUaPlatform) out['sec-ch-ua-platform'] = fp.secChUaPlatform;
  return out;
}

function rewriteSetCookieForProxy(header, opts) {
  if (typeof header !== 'string' || !header.trim()) return null;
  const options = opts || {};
  const first = header.split(';')[0];
  const eq = first.indexOf('=');
  if (eq <= 0) return null;
  const name = first.slice(0, eq).trim().toLowerCase();
  if (name === 'lwt_token' || name === DATA_SESSION_COOKIE) return null;
  let next = header.replace(/;\s*domain=[^;]*/gi, '');
  if (options.stripSecure === true) {
    next = next.replace(/;\s*secure\b/gi, '');
  }
  return next;
}

function hasCredentialLeak(value) {
  return typeof value === 'string' && /(^|;\s*)lwt_token=/i.test(value);
}

function sanitizeResponseHeaders(rawHeaders, opts) {
  const out = {};
  const raw = rawHeaders || {};
  for (const key of Object.keys(raw)) {
    const lower = key.toLowerCase();
    if (lower.startsWith('x-lwt-') || lower.startsWith('x-pb-')) continue;
    if (lower === 'connection' || lower === 'keep-alive' || lower === 'proxy-connection'
      || lower === 'transfer-encoding' || lower === 'upgrade' || lower === 'trailer') continue;
    if (lower === 'set-cookie') {
      const list = Array.isArray(raw[key]) ? raw[key] : [raw[key]];
      const rewritten = [];
      for (const item of list) {
        const next = rewriteSetCookieForProxy(item, opts);
        if (next && !hasCredentialLeak(next)) rewritten.push(next);
      }
      if (rewritten.length > 0) out['set-cookie'] = rewritten;
      continue;
    }
    out[lower] = raw[key];
  }
  return out;
}

function mergeCookieHeaders(jarHeader, clientHeader) {
  const map = new Map();
  const add = (header, override) => {
    if (!header) return;
    for (const part of String(header).split(';')) {
      const pair = part.trim();
      if (!pair) continue;
      const eq = pair.indexOf('=');
      const name = (eq >= 0 ? pair.slice(0, eq) : pair).trim().toLowerCase();
      if (!name || name === 'lwt_token' || name === DATA_SESSION_COOKIE) continue;
      if (!override && map.has(name)) continue;
      map.set(name, pair);
    }
  };
  add(clientHeader, false);
  add(jarHeader, true);
  return [...map.values()].join('; ');
}

function parseCookieValues(cookieHeader) {
  const out = {};
  if (typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (!name) continue;
    out[name] = part.slice(eq + 1).trim();
  }
  return out;
}

function signSessionToken(managerKey, sessionId) {
  const key = Buffer.isBuffer(managerKey) ? managerKey : Buffer.from(String(managerKey || ''), 'base64');
  return crypto.createHmac('sha256', key).update(sessionId).digest('base64url');
}

function createSessionCookieValue(manager, sessionId) {
  return `${sessionId}.${signSessionToken(manager.key, sessionId)}`;
}

function verifySessionCookieValue(manager, value) {
  if (typeof value !== 'string' || !value) return null;
  const dot = value.lastIndexOf('.');
  if (dot <= 0) return null;
  const sessionId = value.slice(0, dot);
  const provided = value.slice(dot + 1);
  const expected = signSessionToken(manager.key, sessionId);
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return sessionId;
}

function getSessionIdFromRequest(manager, req) {
  const cookies = parseCookieValues(req.headers && req.headers.cookie);
  const raw = cookies[DATA_SESSION_COOKIE];
  if (!raw) return null;
  const sessionId = verifySessionCookieValue(manager, raw);
  if (!sessionId) return null;
  const session = manager.getSession(sessionId);
  if (!session || !ACTIVE_STATES.has(session.state)) return null;
  return session;
}

function extractTicket(req, targetUrl) {
  let ticket = '';
  const header = req.headers && req.headers['x-pb-ticket'];
  if (typeof header === 'string' && header.trim()) ticket = header.trim();
  if (!ticket && targetUrl && targetUrl.searchParams) {
    const queryTicket = targetUrl.searchParams.get('pb_ticket');
    if (queryTicket) ticket = queryTicket.trim();
    targetUrl.searchParams.delete('pb_ticket');
  }
  return ticket;
}

/* -------------------------------------------------------------------------- */
/* Upstream forwarding                                                        */
/* -------------------------------------------------------------------------- */

function buildTargetUrl(rawUrl, site) {
  const base = new URL(site.entryUrl);
  if (/^https?:\/\//i.test(rawUrl)) return new URL(rawUrl);
  if (rawUrl.startsWith('//')) return new URL(`${base.protocol}${rawUrl}`);
  return new URL(rawUrl || '/', base.origin);
}

function buildForwardedReferer(referer, targetOrigin) {
  try {
    const ref = new URL(referer);
    ref.searchParams.delete('pb_ticket');
    return `${targetOrigin}${ref.pathname}${ref.search}`;
  } catch {
    return null;
  }
}

function sendJson(res, status, body, extraHeaders) {
  if (res.headersSent) {
    try { res.end(); } catch { /* already closed */ }
    return;
  }
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    ...(extraHeaders || {})
  });
  res.end(payload);
}

function createUpstreamRequest(params) {
  const {
    target, method, headers, verified, site, rejectUnauthorized, timeoutMs, proxyVerified
  } = params;
  const port = verified.port || (target.protocol === 'https:' ? 443 : 80);
  const requestPath = `${target.pathname || '/'}${target.search || ''}`;
  const shouldRejectUnauthorized = rejectUnauthorized !== false;
  const reqTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30000;

  if (site && site.upstreamProxyUrl) {
    const proxy = new URL(site.upstreamProxyUrl);
    const proxyHost = (proxyVerified && proxyVerified.address) || proxy.hostname;
    const proxyPort = (proxyVerified && proxyVerified.port)
      || (proxy.port ? Number(proxy.port) : (proxy.protocol === 'https:' ? 443 : 80));
    const proxyTransport = proxy.protocol === 'https:' ? https : http;
    if (target.protocol === 'http:') {
      const opts = {
        hostname: proxyHost,
        port: proxyPort,
        method,
        path: target.href,
        headers: { ...headers, host: target.host },
        rejectUnauthorized: shouldRejectUnauthorized,
        timeout: reqTimeoutMs,
        agent: false
      };
      if (proxy.protocol === 'https:' && !net.isIP(proxy.hostname)) opts.servername = proxy.hostname;
      return Promise.resolve(proxyTransport.request(opts));
    }
    return new Promise((resolve, reject) => {
      const connectOpts = {
        hostname: proxyHost,
        port: proxyPort,
        method: 'CONNECT',
        path: `${target.hostname}:${port}`,
        headers: { host: `${target.hostname}:${port}` },
        rejectUnauthorized: shouldRejectUnauthorized,
        timeout: reqTimeoutMs,
        agent: false
      };
      if (proxy.protocol === 'https:' && !net.isIP(proxy.hostname)) connectOpts.servername = proxy.hostname;
      const connectReq = proxyTransport.request(connectOpts);
      connectReq.on('timeout', () => {
        const err = Object.assign(new Error('upstream proxy CONNECT timed out'), { code: 'ETIMEDOUT' });
        try { connectReq.destroy(err); } catch { /* ignore */ }
      });
      connectReq.on('connect', (proxyRes, socket, head) => {
        if (proxyRes.statusCode !== 200) {
          socket.destroy();
          reject(new Error(`upstream proxy CONNECT failed: ${proxyRes.statusCode}`));
          return;
        }
        if (head && head.length) socket.unshift(head);
        const secureSocket = tls.connect({
          socket,
          servername: target.hostname,
          rejectUnauthorized: shouldRejectUnauthorized,
          ALPNProtocols: ['http/1.1']
        });
        secureSocket.once('error', reject);
        const req = https.request({
          hostname: target.hostname,
          port,
          method,
          path: requestPath,
          headers,
          agent: false,
          timeout: reqTimeoutMs,
          servername: target.hostname,
          createConnection: () => secureSocket
        });
        resolve(req);
      });
      connectReq.on('error', reject);
      connectReq.end();
    });
  }

  const transport = target.protocol === 'https:' ? https : http;
  const options = {
    hostname: verified.address,
    port,
    method,
    path: requestPath,
    headers,
    agent: false,
    timeout: reqTimeoutMs,
    rejectUnauthorized: shouldRejectUnauthorized
  };
  if (target.protocol === 'https:') {
    options.servername = target.hostname;
    // Advertise HTTP/1.1 ALPN so edges like Baidu do not reset ClientHello without ALPN.
    options.ALPNProtocols = ['http/1.1'];
  }
  return Promise.resolve(transport.request(options));
}

function openUpstreamTunnel(params) {
  const { target, verified, socket, head } = params;
  const port = verified.port || (target.protocol === 'https:' ? 443 : 80);
  const requestPath = `${target.pathname || '/'}${target.search || ''}`;
  const headers = params.headers;

  if (target.protocol === 'https:') {
    const secureSocket = tls.connect({
      host: verified.address,
      port,
      servername: target.hostname,
      rejectUnauthorized: params.rejectUnauthorized !== false,
      ALPNProtocols: ['http/1.1']
    });
    const send = () => {
      const lines = [`${params.method} ${requestPath} HTTP/1.1`];
      for (const key of Object.keys(headers)) {
        const value = headers[key];
        if (Array.isArray(value)) {
          for (const item of value) lines.push(`${key}: ${item}`);
        } else if (value !== undefined) {
          lines.push(`${key}: ${value}`);
        }
      }
      lines.push('connection: Upgrade');
      lines.push('upgrade: websocket');
      secureSocket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head && head.length) secureSocket.write(head);
      secureSocket.pipe(socket);
      socket.pipe(secureSocket);
    };
    secureSocket.once('secureConnect', send);
    secureSocket.on('error', () => socket.destroy());
    socket.on('error', () => secureSocket.destroy());
    return;
  }

  const upstreamSocket = net.connect({ host: verified.address, port });
  upstreamSocket.once('connect', () => {
    const lines = [`${params.method} ${requestPath} HTTP/1.1`];
    for (const key of Object.keys(headers)) {
      const value = headers[key];
      if (Array.isArray(value)) {
        for (const item of value) lines.push(`${key}: ${item}`);
      } else if (value !== undefined) {
        lines.push(`${key}: ${value}`);
      }
    }
    lines.push('connection: Upgrade');
    lines.push('upgrade: websocket');
    upstreamSocket.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head && head.length) upstreamSocket.write(head);
    upstreamSocket.pipe(socket);
    socket.pipe(upstreamSocket);
  });
  upstreamSocket.on('error', () => socket.destroy());
  socket.on('error', () => upstreamSocket.destroy());
}

/* -------------------------------------------------------------------------- */
/* Data plane server                                                          */
/* -------------------------------------------------------------------------- */

/**
 * @param {object} opts
 * @param {import('./session-store').SessionManager} opts.sessionManager
 * @param {import('./egress').EgressGuard} opts.egressGuard
 * @param {number} [opts.port]
 * @param {string} [opts.host]
 * @param {string} [opts.volumeDir]
 * @param {Function} [opts.logger]
 * @param {(presetId: string) => object} [opts.getPreset]
 * @param {object} [opts.rammerheadInfo]
 * @param {boolean} [opts.rejectUnauthorized]
 */
function createDataPlaneServer(opts) {
  const options = opts || {};
  const manager = options.sessionManager;
  const guard = options.egressGuard;
  if (!manager) throw new TypeError('createDataPlaneServer: sessionManager is required');
  if (!guard) throw new TypeError('createDataPlaneServer: egressGuard is required');

  const volumeDir = options.volumeDir || pbConfig.getVolumeDir();
  const host = options.host || DEFAULT_HOST;
  const port = Number.isFinite(options.port)
    ? options.port
    : Number(process.env.PROXY_BROWSER_DATA_PORT || DEFAULT_DATA_PORT);
  const getPreset = typeof options.getPreset === 'function'
    ? options.getPreset
    : (presetId) => pbConfig.getPreset(presetId);
  const logger = typeof options.logger === 'function' ? options.logger : null;
  const rejectUnauthorized = options.rejectUnauthorized !== false;
  const upstreamTimeoutMs = Number.isFinite(options.upstreamTimeoutMs) && options.upstreamTimeoutMs > 0
    ? options.upstreamTimeoutMs
    : 30000;
  const getDataPlaneOrigin = typeof options.getDataPlaneOrigin === 'function'
    ? options.getDataPlaneOrigin
    : () => '';
  const sockets = new Set();

  let rammerheadInfo = options.rammerheadInfo || detectRammerhead(volumeDir, options);
  let rammerheadEngine = null;

  function ensureRammerheadEngine() {
    if (rammerheadEngine) return rammerheadEngine;
    const info = rammerheadInfo && rammerheadInfo.installed
      ? rammerheadInfo
      : (rammerheadInfo = detectRammerhead(volumeDir, options));
    if (!info || !info.installed || !info.path) {
      throw new EgressError('rammerhead_not_installed', 503, 'Rammerhead runtime is not installed in the plugin volume');
    }
    rammerheadEngine = new RammerheadEngine({
      rammerheadPath: info.path,
      egressGuard: guard,
      sessionManager: manager,
      getPreset,
      getDataPlaneOrigin,
      getFallbackOrigin: () => {
        const addr = server.address();
        if (!addr || typeof addr === 'string') return `http://${host}:${port}`;
        return `http://${addr.address}:${addr.port}`;
      },
      rejectUnauthorized,
      upstreamTimeoutMs,
      emitDiagnostic
    });
    return rammerheadEngine;
  }

  function destroyRammerheadSession(lwtSessionId) {
    if (rammerheadEngine) rammerheadEngine.destroySession(lwtSessionId);
  }

  function isHttpsDataPlane(req) {
    try {
      const configured = getDataPlaneOrigin();
      if (typeof configured === 'string' && configured.startsWith('https://')) return true;
    } catch { /* ignore */ }
    const xfProto = req && req.headers && req.headers['x-forwarded-proto'];
    if (typeof xfProto === 'string' && xfProto.split(',')[0].trim().toLowerCase() === 'https') return true;
    return false;
  }

  function isAllowedWsOrigin(req, site) {
    const rawOrigin = req && req.headers && req.headers.origin;
    if (typeof rawOrigin !== 'string' || !rawOrigin.trim()) return true;
    let originUrl;
    try {
      originUrl = new URL(rawOrigin.trim());
    } catch {
      return false;
    }
    const allowed = new Set();
    try {
      const configured = getDataPlaneOrigin();
      if (configured) allowed.add(new URL(configured).origin);
    } catch { /* ignore */ }
    try {
      const addr = server.address();
      if (addr && typeof addr !== 'string') {
        allowed.add(`http://${addr.address}:${addr.port}`);
        if (addr.address === '127.0.0.1') allowed.add(`http://localhost:${addr.port}`);
      }
    } catch { /* ignore */ }
    if (site && site.entryUrl) {
      try { allowed.add(new URL(site.entryUrl).origin); } catch { /* ignore */ }
    }
    return allowed.has(originUrl.origin);
  }

  function emitDiagnostic(entry) {
    const safe = manager.recordDiagnostic(entry);
    if (logger) {
      try { logger(sanitizeDiagnostic(safe)); } catch { /* logging must not break requests */ }
    }
    return safe;
  }

  function failureResponse(res, err, context) {
    const status = err instanceof EgressError ? err.status : 502;
    let error = 'upstream_error';
    if (err instanceof EgressError) {
      if (err.code === 'target_switch_required') error = 'target_switch_required';
      else if (err.code === 'site_not_allowed') error = 'site_not_allowed';
      else error = 'egress_blocked';
    }
    const payload = {
      error,
      code: err && err.code ? err.code : 'upstream_error',
      message: err && err.message ? err.message : 'request failed'
    };
    if (err && err.details) {
      if (err.details.targetSiteId) payload.targetSiteId = err.details.targetSiteId;
      if (err.details.targetSiteName) payload.targetSiteName = err.details.targetSiteName;
      if (err.details.host) payload.host = err.details.host;
    }
    emitDiagnostic({
      event: 'data_plane.blocked',
      action: context && context.method ? context.method : 'request',
      result: 'blocked',
      reason: err && err.code ? err.code : 'error',
      status,
      path: context && context.path ? context.path : undefined,
      siteId: context && context.siteId,
      sessionId: context && context.sessionId,
      host: err && err.details && err.details.host ? err.details.host : (context && context.host)
    });
    sendJson(res, status, payload);
  }

  async function handleRequest(req, res) {
    const startedAt = process.hrtime.bigint();
    const method = (req.method || 'GET').toUpperCase();

    if (req.url === '/_pb/health' && (method === 'GET' || method === 'HEAD')) {
      const installed = Boolean(rammerheadInfo && rammerheadInfo.installed);
      const running = Boolean(rammerheadEngine && rammerheadEngine.isRunning());
      sendJson(res, 200, {
        ok: true,
        rammerheadInstalled: installed,
        rammerheadIntegrated: installed,
        rammerheadRunning: running,
        engine: running ? 'rammerhead+builtin' : 'builtin-forwarder'
      });
      return;
    }

    let target;
    let auth;
    try {
      const preview = new URL(req.url || '/', 'http://placeholder.invalid');
      const previewPath = sanitizePathForLog(preview.pathname);
      const headerTicket = typeof req.headers['x-pb-ticket'] === 'string'
        ? req.headers['x-pb-ticket'].trim()
        : '';
      const ticket = headerTicket || (preview.searchParams.get('pb_ticket') || '').trim();

      if (ticket) {
        const redeemed = manager.redeemTicket(ticket, 'data');
        if (!redeemed) {
          emitDiagnostic({ event: 'data_plane.unauthorized', action: method, result: 'ticket_invalid', status: 401, path: previewPath });
          sendJson(res, 401, { error: 'ticket_invalid', code: 'ticket_invalid' });
          return;
        }
        auth = { session: redeemed.session, issuedByTicket: true };
      } else {
        const session = getSessionIdFromRequest(manager, req);
        if (!session) {
          // Allow anonymous same-origin Hammerhead subresources (e.g. CORS fetch
          // with credentials:'omit' used for icons/.avg_color images) bound to an
          // active 128-bit rhSessionId; EgressGuard still validates every hop.
          if (rammerheadEngine && typeof rammerheadEngine.resolveAnonymousSubresourceSession === 'function') {
            const anon = rammerheadEngine.resolveAnonymousSubresourceSession(req);
            if (anon) {
              rammerheadEngine.forwardHttp(req, res, anon.session, anon.rhSessionId);
              return;
            }
          }
          emitDiagnostic({ event: 'data_plane.unauthorized', action: method, result: 'ticket_required', status: 401, path: previewPath });
          sendJson(res, 401, { error: 'ticket_required', code: 'ticket_required' });
          return;
        }
        auth = { session, issuedByTicket: false };
      }

      const session = auth.session;

      // Dispatch opt-in Rammerhead sessions through the guarded loopback engine.
      if (session.site && session.site.proxyEngine === 'rammerhead') {
        let engine;
        try {
          engine = ensureRammerheadEngine();
        } catch (err) {
          failureResponse(res, err, {
            method, path: previewPath, siteId: session.siteId, sessionId: session.sessionId
          });
          return;
        }
        let rhSessionId;
        try {
          rhSessionId = await engine.ensureSession(session);
        } catch (err) {
          failureResponse(res, err, {
            method, path: previewPath, siteId: session.siteId, sessionId: session.sessionId
          });
          return;
        }
        if (auth.issuedByTicket) {
          const secureDataPlane = isHttpsDataPlane(req);
          const cookieValue = createSessionCookieValue(manager, session.sessionId);
          const sessionCookie = `${DATA_SESSION_COOKIE}=${cookieValue}; Path=/; HttpOnly; SameSite=Lax${secureDataPlane ? '; Secure' : ''}`;
          const entryPath = engine.buildEntryPath(rhSessionId, session.site.entryUrl);
          emitDiagnostic({
            event: 'rammerhead.session_redirect',
            action: method,
            result: 'ok',
            status: 302,
            path: sanitizePathForLog(entryPath),
            siteId: session.siteId,
            sessionId: session.sessionId,
            engine: 'rammerhead'
          });
          res.writeHead(302, {
            location: entryPath,
            'set-cookie': [sessionCookie],
            'cache-control': 'no-store'
          });
          res.end();
          return;
        }
        engine.forwardHttp(req, res, session, rhSessionId);
        return;
      }

      target = buildTargetUrl(req.url || '/', session.site);
      target.searchParams.delete('pb_ticket');
      const pathForLog = sanitizePathForLog(target.pathname);

      let proxyVerified = null;
      if (session.site && session.site.upstreamProxyUrl && typeof guard.checkUpstreamProxy === 'function') {
        try {
          proxyVerified = await guard.checkUpstreamProxy(session.site.upstreamProxyUrl);
        } catch (err) {
          failureResponse(res, err, {
            method, path: pathForLog, siteId: session.siteId, sessionId: session.sessionId, host: target.hostname
          });
          return;
        }
      }

      let verified;
      try {
        verified = await guard.check(target.href, {
          site: session.site,
          sites: guard.getSites(),
          egressMode: session.egressMode,
          useUpstreamProxy: Boolean(proxyVerified && proxyVerified.url)
        });
      } catch (err) {
        if (err instanceof EgressError && err.code === 'target_switch_required' && err.details.targetSiteId) {
          try {
            manager.beginSwitch(session.sessionId, {
              siteId: err.details.targetSiteId,
              host: err.details.host
            });
          } catch { /* state transition is advisory here */ }
        }
        failureResponse(res, err, {
          method,
          path: pathForLog,
          siteId: session.siteId,
          sessionId: session.sessionId,
          host: target.hostname
        });
        return;
      }

      if (verified && verified.debugPublicOverride) {
        emitDiagnostic({
          event: 'egress.debug_public_allowed',
          action: method,
          result: 'debug_public_allowed',
          path: pathForLog,
          siteId: session.siteId,
          sessionId: session.sessionId,
          channel: session.channel,
          host: verified.host
        });
      }

      const preset = getPreset(session.site.fingerprintPresetId);
      const rawClientHeaders = stripCredentialHeaders(req.headers, {
        allowAuthorization: session.site.allowAuthorization === true
      });
      let headers = applyFingerprintHeaders(rawClientHeaders, preset);

      const jarCookie = manager.getCookieHeader(session.sessionId, target.href);
      const mergedCookie = mergeCookieHeaders(jarCookie, headers.cookie || '');
      if (mergedCookie) headers.cookie = mergedCookie;
      else delete headers.cookie;

      headers.host = target.host;
      if (headers.origin) headers.origin = target.origin;
      if (headers.referer) {
        const referer = buildForwardedReferer(headers.referer, target.origin);
        if (referer) headers.referer = referer;
        else delete headers.referer;
      }

      let upstreamReq;
      try {
        upstreamReq = await createUpstreamRequest({
          target,
          method,
          headers,
          verified,
          proxyVerified,
          site: session.site,
          rejectUnauthorized,
          timeoutMs: upstreamTimeoutMs
        });
      } catch (err) {
        failureResponse(res, err, {
          method, path: pathForLog, siteId: session.siteId, sessionId: session.sessionId, host: target.hostname
        });
        return;
      }

      const responsePromise = new Promise((resolve, reject) => {
        upstreamReq.once('response', resolve);
        upstreamReq.once('error', reject);
      });
      upstreamReq.setTimeout(upstreamTimeoutMs, () => {
        const timeoutErr = Object.assign(new Error('upstream request timed out'), { code: 'ETIMEDOUT' });
        try { upstreamReq.destroy(timeoutErr); } catch { /* ignore */ }
      });
      req.on('aborted', () => { try { upstreamReq.destroy(); } catch { /* ignore */ } });
      req.on('error', () => { try { upstreamReq.destroy(); } catch { /* ignore */ } });
      upstreamReq.on('error', () => { /* handled by responsePromise or stream error */ });
      req.pipe(upstreamReq);

      let upstreamRes;
      try {
        upstreamRes = await responsePromise;
      } catch (err) {
        const isTimeout = err && err.code === 'ETIMEDOUT';
        const statusCode = isTimeout ? 504 : 502;
        const errCode = isTimeout ? 'upstream_timeout' : 'upstream_error';
        const latencyMs = Number((process.hrtime.bigint() - startedAt) / 1000000n);
        emitDiagnostic({
          event: 'data_plane.upstream_error',
          action: method,
          result: 'error',
          reason: err && err.code ? err.code : 'request_error',
          status: statusCode,
          latencyMs,
          path: pathForLog,
          siteId: session.siteId,
          sessionId: session.sessionId,
          host: target.hostname
        });
        sendJson(res, statusCode, { error: errCode, code: errCode });
        return;
      }

      const status = upstreamRes.statusCode || 502;
      const rawSetCookies = upstreamRes.headers['set-cookie'];
      if (rawSetCookies) {
        try { manager.applySetCookie(session.sessionId, rawSetCookies, target.href); } catch { /* ignore jar errors */ }
      }

      const isRedirect = [301, 302, 303, 307, 308].includes(status);
      const location = upstreamRes.headers.location;
      if (isRedirect && typeof location === 'string' && location) {
        let resolved;
        try {
          resolved = new URL(location, target.href);
        } catch {
          resolved = null;
        }
        if (resolved) {
          try {
            await guard.check(resolved.href, {
              site: session.site,
              sites: guard.getSites(),
              egressMode: session.egressMode
            });
          } catch (err) {
            try { upstreamRes.destroy(); } catch { /* ignore */ }
            if (err instanceof EgressError && err.code === 'target_switch_required' && err.details.targetSiteId) {
              try {
                manager.beginSwitch(session.sessionId, {
                  siteId: err.details.targetSiteId,
                  host: err.details.host
                });
              } catch { /* advisory */ }
            }
            const latencyMs = Number((process.hrtime.bigint() - startedAt) / 1000000n);
            emitDiagnostic({
              event: 'data_plane.redirect_blocked',
              action: method,
              result: 'blocked',
              reason: err && err.code ? err.code : 'redirect_blocked',
              status: err instanceof EgressError ? err.status : 403,
              latencyMs,
              path: sanitizePathForLog(resolved.pathname),
              siteId: session.siteId,
              sessionId: session.sessionId,
              host: resolved.hostname
            });
            failureResponse(res, err, {
              method, path: pathForLog, siteId: session.siteId, sessionId: session.sessionId, host: resolved.hostname
            });
            return;
          }
          const base = new URL(session.site.entryUrl);
          if (resolved.host === base.host && resolved.protocol === base.protocol) {
            upstreamRes.headers.location = `${resolved.pathname}${resolved.search}`;
          } else {
            upstreamRes.headers.location = resolved.toString();
            emitDiagnostic({
              event: 'data_plane.redirect_external_allowed',
              action: method,
              result: 'forwarded',
              status,
              path: sanitizePathForLog(resolved.pathname),
              siteId: session.siteId,
              sessionId: session.sessionId,
              host: resolved.hostname
            });
          }
        }
      }

      const secureDataPlane = isHttpsDataPlane(req);
      const responseHeaders = sanitizeResponseHeaders(upstreamRes.headers, { stripSecure: !secureDataPlane });
      if (auth.issuedByTicket) {
        const cookieValue = createSessionCookieValue(manager, session.sessionId);
        const sessionCookie = `${DATA_SESSION_COOKIE}=${cookieValue}; Path=/; HttpOnly; SameSite=Lax${secureDataPlane ? '; Secure' : ''}`;
        const existing = Array.isArray(responseHeaders['set-cookie'])
          ? responseHeaders['set-cookie']
          : (responseHeaders['set-cookie'] ? [responseHeaders['set-cookie']] : []);
        responseHeaders['set-cookie'] = [...existing, sessionCookie];
      }

      const latencyMs = Number((process.hrtime.bigint() - startedAt) / 1000000n);
      emitDiagnostic({
        event: 'data_plane.response',
        action: method,
        result: status < 400 ? 'ok' : 'http_error',
        status,
        latencyMs,
        path: pathForLog,
        siteId: session.siteId,
        sessionId: session.sessionId,
        channel: session.channel,
        host: target.hostname
      });

      if (res.headersSent) {
        upstreamRes.destroy();
        return;
      }
      if (upstreamRes.statusMessage) {
        res.writeHead(status, upstreamRes.statusMessage, responseHeaders);
      } else {
        res.writeHead(status, responseHeaders);
      }
      upstreamRes.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
      upstreamRes.pipe(res);
      res.on('close', () => { try { upstreamRes.destroy(); } catch { /* ignore */ } });
    } catch (err) {
      const latencyMs = Number((process.hrtime.bigint() - startedAt) / 1000000n);
      emitDiagnostic({
        event: 'data_plane.error',
        action: method,
        result: 'error',
        reason: err && err.code ? err.code : 'internal_error',
        status: 500,
        latencyMs,
        path: target ? sanitizePathForLog(target.pathname) : undefined
      });
      failureResponse(res, err, { method });
    }
  }

  async function handleUpgrade(req, socket, head) {
    const method = (req.method || 'GET').toUpperCase();
    const rejectSocket = (status, code) => {
      try {
        const body = JSON.stringify({ error: code, code });
        socket.write(`HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : 'Forbidden'}\r\n`
          + 'content-type: application/json\r\n'
          + `content-length: ${Buffer.byteLength(body)}\r\n`
          + 'connection: close\r\n\r\n'
          + body);
      } catch { /* ignore */ }
      socket.destroy();
    };

    try {
      let preview;
      try {
        preview = new URL(req.url || '/', 'http://placeholder.invalid');
      } catch {
        rejectSocket(400, 'invalid_url');
        return;
      }
      const headerTicket = typeof req.headers['x-pb-ticket'] === 'string'
        ? req.headers['x-pb-ticket'].trim()
        : '';
      const ticket = headerTicket || (preview.searchParams.get('pb_ticket') || '').trim();
      let session;
      if (ticket) {
        const redeemed = manager.redeemTicket(ticket, 'data');
        if (!redeemed) {
          emitDiagnostic({ event: 'data_plane.ws_unauthorized', action: method, result: 'ticket_invalid', status: 401, path: sanitizePathForLog(preview.pathname) });
          rejectSocket(401, 'ticket_invalid');
          return;
        }
        session = redeemed.session;
      } else {
        session = getSessionIdFromRequest(manager, req);
        if (!session) {
          emitDiagnostic({ event: 'data_plane.ws_unauthorized', action: method, result: 'ticket_required', status: 401, path: sanitizePathForLog(preview.pathname) });
          rejectSocket(401, 'ticket_required');
          return;
        }
      }

      if (session.site && session.site.proxyEngine === 'rammerhead') {
        if (!isAllowedWsOrigin(req, session.site)) {
          emitDiagnostic({
            event: 'data_plane.ws_blocked',
            action: method,
            result: 'blocked',
            reason: 'ws_origin_mismatch',
            status: 403,
            siteId: session.siteId,
            sessionId: session.sessionId
          });
          rejectSocket(403, 'ws_origin_mismatch');
          return;
        }
        try {
          const engine = ensureRammerheadEngine();
          const rhSessionId = await engine.ensureSession(session);
          engine.forwardUpgrade(req, socket, head, session, rhSessionId);
        } catch {
          rejectSocket(503, 'rammerhead_unavailable');
        }
        return;
      }

      const target = buildTargetUrl(req.url || '/', session.site);
      target.searchParams.delete('pb_ticket');
      const pathForLog = sanitizePathForLog(target.pathname);

      if (!isAllowedWsOrigin(req, session.site)) {
        emitDiagnostic({
          event: 'data_plane.ws_blocked',
          action: method,
          result: 'blocked',
          reason: 'ws_origin_mismatch',
          status: 403,
          path: pathForLog,
          siteId: session.siteId,
          sessionId: session.sessionId,
          host: target.hostname
        });
        rejectSocket(403, 'ws_origin_mismatch');
        return;
      }

      let verified;
      try {
        verified = await guard.check(target.href, {
          site: session.site,
          sites: guard.getSites(),
          egressMode: session.egressMode
        });
      } catch (err) {
        emitDiagnostic({
          event: 'data_plane.ws_blocked',
          action: method,
          result: 'blocked',
          reason: err && err.code ? err.code : 'egress_blocked',
          status: err instanceof EgressError ? err.status : 403,
          path: pathForLog,
          siteId: session.siteId,
          sessionId: session.sessionId,
          host: target.hostname
        });
        if (err instanceof EgressError && err.code === 'target_switch_required' && err.details.targetSiteId) {
          try {
            manager.beginSwitch(session.sessionId, {
              siteId: err.details.targetSiteId,
              host: err.details.host
            });
          } catch { /* advisory */ }
        }
        rejectSocket(err instanceof EgressError ? err.status : 403, err && err.code ? err.code : 'egress_blocked');
        return;
      }

      if (verified && verified.debugPublicOverride) {
        emitDiagnostic({
          event: 'egress.debug_public_allowed',
          action: method,
          result: 'debug_public_allowed',
          path: pathForLog,
          siteId: session.siteId,
          sessionId: session.sessionId,
          channel: session.channel,
          host: verified.host
        });
      }

      const preset = getPreset(session.site.fingerprintPresetId);
      const rawHeaders = stripCredentialHeaders(req.headers, {
        allowAuthorization: session.site.allowAuthorization === true
      });
      // Keep websocket handshake headers which stripCredentialHeaders removed as hop-by-hop.
      for (const key of ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol', 'sec-websocket-extensions']) {
        if (req.headers[key] !== undefined) rawHeaders[key] = req.headers[key];
      }
      const headers = applyFingerprintHeaders(rawHeaders, preset);
      const jarCookie = manager.getCookieHeader(session.sessionId, target.href);
      const mergedCookie = mergeCookieHeaders(jarCookie, headers.cookie || '');
      if (mergedCookie) headers.cookie = mergedCookie;
      else delete headers.cookie;
      headers.host = target.host;
      headers.origin = target.origin;
      if (headers.referer) {
        const referer = buildForwardedReferer(headers.referer, target.origin);
        if (referer) headers.referer = referer;
        else delete headers.referer;
      }

      emitDiagnostic({
        event: 'data_plane.ws_open',
        action: method,
        result: 'ok',
        path: pathForLog,
        siteId: session.siteId,
        sessionId: session.sessionId,
        channel: session.channel,
        host: target.hostname
      });

      if (session.site.upstreamProxyUrl) {
        rejectSocket(501, 'ws_upstream_proxy_unsupported');
        return;
      }
      openUpstreamTunnel({
        target,
        method,
        headers,
        verified,
        socket,
        head,
        rejectUnauthorized
      });
    } catch (err) {
      emitDiagnostic({
        event: 'data_plane.ws_error',
        action: method,
        result: 'error',
        reason: err && err.code ? err.code : 'internal_error',
        status: 500
      });
      rejectSocket(500, 'internal_error');
    }
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      try {
        failureResponse(res, err, { method: req.method });
      } catch { /* socket closed */ }
    });
  });
  server.on('upgrade', (req, socket, head) => {
    handleUpgrade(req, socket, head).catch(() => {
      try { socket.destroy(); } catch { /* ignore */ }
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  return {
    server,
    start() {
      return new Promise((resolve, reject) => {
        const onError = (err) => {
          server.removeListener('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          resolve(this.address());
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
    },
    stop() {
      return new Promise((resolve) => {
        const stopEngine = rammerheadEngine ? rammerheadEngine.stop().catch(() => {}) : Promise.resolve();
        stopEngine.finally(() => {
          for (const socket of sockets) {
            try { socket.destroy(); } catch { /* ignore */ }
          }
          sockets.clear();
          server.close(() => resolve());
        });
      });
    },
    destroyRammerheadSession,
    address() {
      const addr = server.address();
      if (!addr || typeof addr === 'string') return { host, port, origin: `http://${host}:${port}` };
      return { host: addr.address, port: addr.port, origin: `http://${addr.address}:${addr.port}` };
    },
    status() {
      const installed = Boolean(rammerheadInfo && rammerheadInfo.installed);
      const running = Boolean(rammerheadEngine && rammerheadEngine.isRunning());
      return {
        ok: true,
        listening: Boolean(server.listening),
        host: this.address().host,
        port: this.address().port,
        engine: running ? 'rammerhead+builtin' : 'builtin-forwarder',
        rammerheadInstalled: installed,
        rammerheadIntegrated: installed,
        rammerheadRunning: running,
        rammerheadSessions: rammerheadEngine ? rammerheadEngine.activeSessionCount() : 0,
        rammerheadVersion: rammerheadInfo ? rammerheadInfo.version : null,
        engineNote: installed
          ? (running
            ? 'Rammerhead 受控改写引擎运行中（按站点 proxyEngine=rammerhead 启用，受 EgressGuard 与 DNS pinning 约束）。'
            : 'Rammerhead 已安装且已集成（待机按需启动）；站点设置 proxyEngine=rammerhead 即可启用。')
          : '未安装 Rammerhead；当前数据面运行内置转发器（不改写页面 HTML/JS/子域链接）。'
      };
    },
    refreshRammerhead() {
      rammerheadInfo = detectRammerhead(volumeDir, options);
      return rammerheadInfo;
    }
  };
}

/* -------------------------------------------------------------------------- */
/* RammerheadAdapter facade                                                   */
/* -------------------------------------------------------------------------- */

class RammerheadAdapter {
  constructor(opts) {
    const options = opts || {};
    this.volumeDir = options.volumeDir || pbConfig.getVolumeDir();
    this.options = options;
    this.info = detectRammerhead(this.volumeDir, options);
    this.dataPlane = null;
  }

  detect() {
    this.info = detectRammerhead(this.volumeDir, this.options);
    return this.info;
  }

  isInstalled() {
    return Boolean(this.detect().installed);
  }

  install(version) {
    return installRammerhead({ ...this.options, volumeDir: this.volumeDir, version })
      .then((info) => {
        this.info = info;
        return info;
      });
  }

  status() {
    const info = this.detect();
    const installed = Boolean(info.installed);
    const running = Boolean(this.dataPlane && typeof this.dataPlane.status === 'function' && this.dataPlane.status().rammerheadRunning);
    return {
      rammerheadInstalled: installed,
      rammerheadIntegrated: installed,
      rammerheadRunning: running,
      version: info.version,
      path: info.path,
      engine: running ? 'rammerhead+builtin' : 'builtin-forwarder',
      note: installed
        ? 'Rammerhead 受控改写引擎已集成（按站点 proxyEngine=rammerhead 启用，受 EgressGuard 与票据鉴权约束）。'
        : '未安装 Rammerhead，当前使用内置转发器。'
    };
  }

  /** Create and wire the independent data-plane server. */
  createDataPlane(opts) {
    this.dataPlane = createDataPlaneServer({
      volumeDir: this.volumeDir,
      rammerheadInfo: this.detect(),
      ...(opts || {})
    });
    return this.dataPlane;
  }
}

module.exports = {
  RammerheadAdapter,
  createDataPlaneServer,
  createDataPlane: createDataPlaneServer,
  createUpstreamRequest,
  detectRammerhead,
  installRammerhead,
  stripCredentialHeaders,
  applyFingerprintHeaders,
  filterCookieHeader,
  rewriteSetCookieForProxy,
  sanitizeResponseHeaders,
  mergeCookieHeaders,
  buildTargetUrl,
  createSessionCookieValue,
  verifySessionCookieValue,
  DATA_SESSION_COOKIE,
  DEFAULT_DATA_PORT
};
