'use strict';

/**
 * Guarded, embedded Rammerhead runtime adapter for proxy-browser.
 *
 * Security invariants:
 *   - Listens ONLY on 127.0.0.1:0 (never exposed directly; callers must pass
 *     through proxy-browser's authenticated data plane on 127.0.0.1:18099).
 *   - Disables HTTP/2 so every outbound request flows through Hammerhead's
 *     DestinationRequest._sendReal path.
 *   - Wraps Hammerhead's request-pipeline `utils.sendRequest` to:
 *       1) Reject `file://` unconditionally.
 *       2) Resolve the owning LWT SessionManager session (fail closed).
 *       3) Run EgressGuard.check(url, { site, sites, egressMode }) before any
 *          outbound socket is created (HTTP, HTTPS, AJAX, Worker, WebSocket).
 *       4) Strip LWT credentials (lwt_token, Authorization, X-LWT-*, X-PB-*)
 *          and inject fixed fingerprint headers (UA / Sec-CH-UA / Accept-Language).
 *       5) Pin DNS lookup to validated IP entries, enforce TLS verification
 *          (rejectUnauthorized: true unless explicitly disabled), and advertise
 *          ALPN `http/1.1` (prevents ECONNRESET on edges like Baidu).
 *   - Maps each LWT sessionId 1:1 to a Rammerhead 32-hex session ID and deletes
 *     the Rammerhead session immediately when the LWT session closes.
 *
 * @module proxy-browser/rammerhead-engine
 */

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const { createRequire } = require('node:module');

const { EgressError } = require('./egress');
const { sanitizePathForLog } = require('./session-store');

const RH_SESSION_ID_RE = /^\/([a-f0-9]{32})(?:[!*\/]|$)/i;
const RH_ANON_SUBRESOURCE_RE = /^\/([a-f0-9]{32})(?:\*[0-9a-z._-]+)?![a-z0-9!_.*-]+\//i;
const RH_HEX_ID_RE = /^[a-f0-9]{32}$/i;
const MAX_PINNED_AGENTS = 128;

const STRIP_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'x-pb-ticket'
]);

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'
]);

const STRIP_UPSTREAM_RESPONSE_HEADERS = new Set([
  'x-frame-options',
  'cross-origin-opener-policy',
  'cross-origin-opener-policy-report-only',
  'cross-origin-embedder-policy',
  'cross-origin-embedder-policy-report-only',
  'cross-origin-resource-policy',
  'origin-agent-cluster'
]);

function stripFrameAncestors(cspValue) {
  const clean = (val) => val
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part && !/^frame-ancestors\b/i.test(part))
    .join('; ');
  if (Array.isArray(cspValue)) return cspValue.map(clean).filter(Boolean);
  if (typeof cspValue === 'string') return clean(cspValue);
  return cspValue;
}

function stripHeadersInPlace(headers, allowAuthorization) {
  if (!headers || typeof headers !== 'object') return;
  for (const key of Object.keys(headers)) {
    const lower = String(key).toLowerCase();
    if (lower === 'authorization' && allowAuthorization) continue;
    if (STRIP_HEADERS.has(lower) || lower.startsWith('x-lwt-') || lower.startsWith('x-pb-')) {
      delete headers[key];
      continue;
    }
    if (lower === 'cookie' && typeof headers[key] === 'string') {
      const filtered = headers[key]
        .split(';')
        .map((p) => p.trim())
        .filter((p) => {
          if (!p) return false;
          const eq = p.indexOf('=');
          const name = (eq >= 0 ? p.slice(0, eq) : p).trim().toLowerCase();
          return name !== 'lwt_token' && name !== 'lwt_pb_session';
        })
        .join('; ');
      if (filtered) headers[key] = filtered;
      else delete headers[key];
    }
  }
}

function applyFingerprintInPlace(headers, preset) {
  if (!headers || typeof headers !== 'object' || !preset) return;
  for (const key of Object.keys(headers)) {
    const lower = String(key).toLowerCase();
    if (lower === 'user-agent' || lower === 'accept-language' || lower.startsWith('sec-ch-ua')) {
      delete headers[key];
    }
  }
  if (preset.userAgent) headers['user-agent'] = preset.userAgent;
  if (preset.secChUa) headers['sec-ch-ua'] = preset.secChUa;
  if (preset.acceptLanguage) headers['accept-language'] = preset.acceptLanguage;
  if (preset.secChUaPlatform) headers['sec-ch-ua-platform'] = preset.secChUaPlatform;
}

function extractRhSessionIdFromUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const pathPart = rawUrl.split('?')[0].split('#')[0];
  const m = pathPart.match(RH_SESSION_ID_RE);
  if (m) return m[1].toLowerCase();
  try {
    const u = new URL(rawUrl, 'http://placeholder.invalid');
    const qId = u.searchParams.get('id') || u.searchParams.get('sessionId') || '';
    if (RH_HEX_ID_RE.test(qId)) return qId.toLowerCase();
  } catch { /* ignore */ }
  return null;
}

function respondBlocked(ctx, status, code, message, extra) {
  const payload = JSON.stringify({
    error: code,
    code,
    message,
    ...(extra || {})
  });
  ctx.goToNextStage = false;
  if (ctx.isWebSocket) {
    try {
      ctx.res.write(
        `HTTP/1.1 ${status} Forbidden\r\n`
        + 'content-type: application/json; charset=utf-8\r\n'
        + `content-length: ${Buffer.byteLength(payload)}\r\n`
        + 'connection: close\r\n\r\n'
        + payload
      );
    } catch { /* ignore */ }
    try { ctx.res.destroy(); } catch { /* ignore */ }
    return;
  }
  try {
    if (!ctx.res.headersSent) {
      ctx.res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(payload),
        'cache-control': 'no-store'
      });
    }
    ctx.res.end(payload);
  } catch { /* ignore */ }
}

/**
 * Shared singleton patch guard for testcafe-hammerhead's request pipeline.
 * Each RammerheadEngine registers itself in the active registry keyed by
 * Rammerhead 32-hex session ID so multiple engines/tests stay isolated.
 */
const activeSessionsByRhId = new Map();
let patchedModules = null;

function installHammerheadGuards(rhRequire) {
  if (patchedModules) return patchedModules;
  const pipelineUtils = rhRequire('testcafe-hammerhead/lib/request-pipeline/utils');
  const DestinationRequest = rhRequire('testcafe-hammerhead/lib/request-pipeline/destination-request');

  const origSendRequest = pipelineUtils.sendRequest;
  const origSendReal = DestinationRequest.prototype._sendReal;

  pipelineUtils.sendRequest = async function guardedSendRequest(ctx) {
    // Never allow local file:// reads via Hammerhead.
    if (ctx.isFileProtocol) {
      respondBlocked(ctx, 403, 'scheme_not_allowed', 'file scheme is forbidden');
      return undefined;
    }

    const rhId = ctx.session && typeof ctx.session.id === 'string'
      ? ctx.session.id.toLowerCase()
      : '';
    const entry = rhId ? activeSessionsByRhId.get(rhId) : null;
    if (!entry) {
      respondBlocked(ctx, 403, 'session_inactive', 'rammerhead session is not registered or has been closed');
      return undefined;
    }

    const { engine, lwtSession } = entry;
    const site = lwtSession.site;
    const targetUrl = (ctx.reqOpts && ctx.reqOpts.url) || (ctx.dest && ctx.dest.url) || '';
    const pathForLog = (() => {
      try { return sanitizePathForLog(new URL(targetUrl).pathname); } catch { return '/'; }
    })();

    // Validate operator-configured upstream proxy BEFORE egress DNS check so a
    // validated proxy can resolve domains remotely (avoiding local DNS pollution).
    let proxyVerified = null;
    if (site && site.upstreamProxyUrl && typeof engine.guard.checkUpstreamProxy === 'function') {
      try {
        proxyVerified = await engine.guard.checkUpstreamProxy(site.upstreamProxyUrl);
      } catch (err) {
        respondBlocked(ctx, err instanceof EgressError ? err.status : 403, err && err.code ? err.code : 'upstream_proxy_blocked', err.message);
        return undefined;
      }
    }
    const useUpstreamProxy = Boolean(proxyVerified && proxyVerified.url);

    let verified;
    try {
      verified = await engine.guard.check(targetUrl, {
        site,
        sites: engine.guard.getSites(),
        egressMode: lwtSession.egressMode,
        useUpstreamProxy
      });
    } catch (err) {
      if (err instanceof EgressError && err.code === 'target_switch_required' && err.details && err.details.targetSiteId) {
        try {
          engine.sessionManager.beginSwitch(lwtSession.sessionId, {
            siteId: err.details.targetSiteId,
            host: err.details.host
          });
        } catch { /* advisory */ }
      }
      engine.emitDiagnostic({
        event: 'rammerhead.blocked',
        action: (ctx.reqOpts && ctx.reqOpts.method) || ctx.req.method || 'GET',
        result: 'blocked',
        reason: err && err.code ? err.code : 'egress_blocked',
        status: err instanceof EgressError ? err.status : 403,
        path: pathForLog,
        siteId: lwtSession.siteId,
        sessionId: lwtSession.sessionId,
        host: err && err.details && err.details.host ? err.details.host : undefined
      });
      const status = err instanceof EgressError ? err.status : 403;
      const code = err && err.code ? err.code : 'egress_blocked';
      const extra = {};
      if (err && err.details) {
        if (err.details.targetSiteId) extra.targetSiteId = err.details.targetSiteId;
        if (err.details.targetSiteName) extra.targetSiteName = err.details.targetSiteName;
        if (err.details.host) extra.host = err.details.host;
      }
      respondBlocked(ctx, status, code, err && err.message ? err.message : code, extra);
      return undefined;
    }

    // Sync upstream proxy settings onto reqOpts & session so dynamic config
    // changes take effect immediately and pinned proxy IPs are always used.
    if (useUpstreamProxy) {
      const extProxy = {
        hostname: proxyVerified.address,
        port: String(proxyVerified.port),
        host: `${proxyVerified.address}:${proxyVerified.port}`,
        bypassRules: []
      };
      ctx.session.overrideExternalProxySettings = extProxy;
      ctx.reqOpts.externalProxySettings = extProxy;
      ctx.reqOpts.proxy = extProxy;
      if (!ctx.reqOpts.isHttps) {
        if (typeof ctx.reqOpts.path === 'string' && !/^https?:\/\//i.test(ctx.reqOpts.path)) {
          ctx.reqOpts.path = `${ctx.reqOpts.protocol}//${ctx.reqOpts.host}${ctx.reqOpts.path}`;
        }
        ctx.reqOpts.host = extProxy.host;
        ctx.reqOpts.hostname = extProxy.hostname;
        ctx.reqOpts.port = proxyVerified.port;
      }
    } else if (ctx.session.overrideExternalProxySettings) {
      ctx.session.overrideExternalProxySettings = null;
      ctx.reqOpts.externalProxySettings = undefined;
      ctx.reqOpts.proxy = undefined;
    }

    // Strip LWT credentials & inject fixed fingerprint headers.
    const headers = ctx.reqOpts && ctx.reqOpts.headers;
    stripHeadersInPlace(headers, site && site.allowAuthorization === true);
    const preset = typeof engine.getPreset === 'function' ? engine.getPreset(site.fingerprintPresetId) : null;
    applyFingerprintInPlace(headers, preset);

    // Strip any leaked pb_ticket from Referer.
    if (headers && typeof headers.referer === 'string' && headers.referer.includes('pb_ticket=')) {
      try {
        const ref = new URL(headers.referer);
        ref.searchParams.delete('pb_ticket');
        headers.referer = ref.toString();
      } catch {
        delete headers.referer;
      }
    }

    // Attach pinned DNS + TLS guard metadata for DestinationRequest._sendReal.
    ctx.reqOpts.__lwtVerified = verified;
    ctx.reqOpts.__lwtRejectUnauthorized = engine.rejectUnauthorized;
    ctx.reqOpts.__lwtTimeoutMs = engine.upstreamTimeoutMs;
    ctx.reqOpts.__lwtProxyVerified = proxyVerified;
    ctx.reqOpts.__lwtEngine = engine;
    ctx.reqOpts.disableHttp2 = true;

    engine.sessionManager.touchSession(lwtSession.sessionId);
    engine.emitDiagnostic({
      event: verified.debugPublicOverride ? 'egress.debug_public_allowed' : 'rammerhead.request',
      action: (ctx.reqOpts && ctx.reqOpts.method) || 'GET',
      result: verified.debugPublicOverride ? 'debug_public_allowed' : 'allowed',
      path: pathForLog,
      siteId: lwtSession.siteId,
      sessionId: lwtSession.sessionId,
      channel: lwtSession.channel,
      engine: 'rammerhead',
      host: verified.host
    });

    return origSendRequest.call(this, ctx);
  };

  DestinationRequest.prototype._sendReal = function guardedSendReal(waitForData) {
    const verified = this.opts && this.opts.__lwtVerified;
    if (!verified) {
      return origSendReal.call(this, waitForData);
    }
    const origPrepare = this.opts.prepare;
    const rejectUnauthorized = this.opts.__lwtRejectUnauthorized !== false;
    const entries = (verified.entries || [])
      .map((item) => ({ address: item.address, family: item.family || net.isIP(item.address) || 4 }))
      .filter((item) => net.isIP(item.address));
    const timeoutMs = this.opts.__lwtTimeoutMs;
    const engineRef = this.opts.__lwtEngine;
    const proxyVerified = this.opts.__lwtProxyVerified;
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) this.timeout = timeoutMs;

    this.opts.prepare = function guardedPrepare() {
      const prepared = origPrepare.call(this);
      // Enforce real TLS verification unless explicitly disabled by test opts.
      prepared.rejectUnauthorized = rejectUnauthorized;
      if (this.isHttps) {
        prepared.ALPNProtocols = ['http/1.1'];
        if (verified.host && !net.isIP(verified.host)) {
          prepared.servername = verified.host;
        }
      }
      if (this.proxy && proxyVerified && proxyVerified.url && engineRef) {
        if (this.isHttps) {
          prepared.agent = engineRef.getTunnelAgent(proxyVerified, verified, rejectUnauthorized);
        } else {
          prepared.hostname = proxyVerified.address;
          prepared.port = proxyVerified.port;
          prepared.host = `${proxyVerified.address}:${proxyVerified.port}`;
          const pEntries = (proxyVerified.entries || [])
            .map((item) => ({ address: item.address, family: item.family || net.isIP(item.address) || 4 }))
            .filter((item) => net.isIP(item.address));
          if (pEntries.length > 0) {
            prepared.agent = engineRef.getPinnedAgent(false, { host: proxyVerified.host, port: proxyVerified.port }, rejectUnauthorized, pEntries);
          }
        }
      } else if (!this.proxy && entries.length > 0) {
        // Pin DNS to validated IP addresses using a per-(protocol,ip,port,sni)
        // Keep-Alive agent so TLS connections are reused safely without stale IPs.
        if (engineRef && typeof engineRef.getPinnedAgent === 'function') {
          prepared.agent = engineRef.getPinnedAgent(this.isHttps, verified, rejectUnauthorized, entries);
        } else {
          prepared.agent = false;
          prepared.lookup = (_hostname, lookupOpts, cb) => {
            if (lookupOpts && typeof lookupOpts === 'object' && lookupOpts.all) cb(null, entries);
            else cb(null, entries[0].address, entries[0].family);
          };
        }
      }
      return prepared;
    };

    try {
      return origSendReal.call(this, waitForData);
    } finally {
      this.opts.prepare = origPrepare;
    }
  };

  patchedModules = { pipelineUtils, DestinationRequest };
  return patchedModules;
}

class RammerheadEngine {
  /**
   * @param {object} opts
   * @param {string} opts.rammerheadPath       Resolved path to installed rammerhead package dir.
   * @param {import('./egress').EgressGuard} opts.egressGuard
   * @param {import('./session-store').SessionManager} opts.sessionManager
   * @param {(presetId: string) => object} [opts.getPreset]
   * @param {() => string} [opts.getDataPlaneOrigin]
   * @param {() => string} [opts.getFallbackOrigin]
   * @param {boolean} [opts.rejectUnauthorized]
   * @param {number} [opts.upstreamTimeoutMs]
   * @param {Function} [opts.emitDiagnostic]
   */
  constructor(opts) {
    const options = opts || {};
    if (!options.rammerheadPath) throw new Error('RammerheadEngine: rammerheadPath is required');
    if (!options.egressGuard) throw new Error('RammerheadEngine: egressGuard is required');
    if (!options.sessionManager) throw new Error('RammerheadEngine: sessionManager is required');

    this.rammerheadPath = path.resolve(options.rammerheadPath);
    this.guard = options.egressGuard;
    this.sessionManager = options.sessionManager;
    this.getPreset = typeof options.getPreset === 'function' ? options.getPreset : () => null;
    this.getDataPlaneOrigin = typeof options.getDataPlaneOrigin === 'function' ? options.getDataPlaneOrigin : () => '';
    this.getFallbackOrigin = typeof options.getFallbackOrigin === 'function' ? options.getFallbackOrigin : () => 'http://127.0.0.1:18099';
    this.rejectUnauthorized = options.rejectUnauthorized !== false;
    this.upstreamTimeoutMs = Number.isFinite(options.upstreamTimeoutMs) && options.upstreamTimeoutMs > 0
      ? options.upstreamTimeoutMs
      : 30000;
    this.emitDiagnostic = typeof options.emitDiagnostic === 'function'
      ? options.emitDiagnostic
      : (entry) => this.sessionManager.recordDiagnostic(entry);

    this.proxy = null;
    this.port = 0;
    this.lwtToRh = new Map();
    this.rhToLwt = new Map();
    this.pinnedAgents = new Map();
    this.startingPromise = null;
    this.rhRequire = null;
  }

  /**
   * Return a Keep-Alive Agent strictly pinned to one validated IP + port + SNI.
   * Reuses TLS connections across hundreds of CDN subrequests without risking
   * DNS rebinding or cross-host socket reuse.
   */
  getPinnedAgent(isHttps, verified, rejectUnauthorized, entries) {
    const primary = entries[0];
    const port = verified.port || (isHttps ? 443 : 80);
    const servername = (isHttps && verified.host && !net.isIP(verified.host)) ? verified.host : '';
    const key = `${isHttps ? 'https' : 'http'}|${primary.address}|${port}|${servername}|${rejectUnauthorized ? 1 : 0}`;
    const existing = this.pinnedAgents.get(key);
    if (existing) return existing;

    if (this.pinnedAgents.size >= MAX_PINNED_AGENTS) {
      const oldestKey = this.pinnedAgents.keys().next().value;
      const oldest = this.pinnedAgents.get(oldestKey);
      this.pinnedAgents.delete(oldestKey);
      try { oldest.destroy(); } catch { /* ignore */ }
    }

    const pinnedLookup = (_hostname, lookupOpts, cb) => {
      if (lookupOpts && typeof lookupOpts === 'object' && lookupOpts.all) cb(null, entries);
      else cb(null, primary.address, primary.family);
    };
    const common = {
      keepAlive: true,
      keepAliveMsecs: 30000,
      maxSockets: 32,
      maxFreeSockets: 8,
      timeout: 60000,
      lookup: pinnedLookup
    };
    const agent = isHttps
      ? new https.Agent({
        ...common,
        rejectUnauthorized: rejectUnauthorized !== false,
        ALPNProtocols: ['http/1.1'],
        ...(servername ? { servername } : {})
      })
      : new http.Agent(common);

    this.pinnedAgents.set(key, agent);
    return agent;
  }

  /**
   * Build a tunnel-agent for HTTPS targets over a validated upstream HTTP(S) proxy,
   * preserving TLS certificate verification and ALPN http/1.1 (Hammerhead's default
   * agent.js hardcodes rejectUnauthorized: false).
   */
  getTunnelAgent(proxyVerified, verified, rejectUnauthorized) {
    if (!this.tunnelAgentLib && this.rhRequire) {
      this.tunnelAgentLib = this.rhRequire('tunnel-agent');
    }
    const isHttpsProxy = proxyVerified.url && proxyVerified.url.protocol === 'https:';
    const factory = isHttpsProxy ? this.tunnelAgentLib.httpsOverHttps : this.tunnelAgentLib.httpsOverHttp;
    const proxyOpts = {
      host: proxyVerified.address,
      port: proxyVerified.port
    };
    if (isHttpsProxy) {
      proxyOpts.rejectUnauthorized = rejectUnauthorized !== false;
      if (proxyVerified.host && !net.isIP(proxyVerified.host)) {
        proxyOpts.servername = proxyVerified.host;
      }
    }
    return factory({
      proxy: proxyOpts,
      rejectUnauthorized: rejectUnauthorized !== false,
      ALPNProtocols: ['http/1.1'],
      maxSockets: 32
    });
  }

  /**
   * Allow credential-less same-origin Hammerhead subresource requests
   * (e.g. fetch with credentials: 'omit' or <img crossorigin="anonymous">)
   * when they carry a live 128-bit rhSessionId and same-origin fetch metadata.
   * Top-level navigations and service endpoints still require lwt_pb_session.
   */
  resolveAnonymousSubresourceSession(req) {
    if (!req || !req.url) return null;
    const match = req.url.split('?')[0].split('#')[0].match(RH_ANON_SUBRESOURCE_RE);
    if (!match) return null;
    const rhId = match[1].toLowerCase();
    const entry = activeSessionsByRhId.get(rhId);
    if (!entry || entry.engine !== this) return null;
    const session = this.sessionManager.getSession(entry.lwtSession.sessionId);
    if (!session || session.state !== 'ready') return null;

    // Require same-origin browser fetch metadata (or matching Referer origin).
    const secFetchSite = String((req.headers && req.headers['sec-fetch-site']) || '').toLowerCase();
    if (secFetchSite === 'same-origin') {
      return { session, rhSessionId: rhId };
    }
    const referer = req.headers && req.headers.referer;
    if (typeof referer === 'string' && referer.trim()) {
      try {
        const refOrigin = new URL(referer).origin;
        const info = this.resolvePublicServerInfo();
        const expected = `${info.protocol}//${(info.port === 80 && info.protocol === 'http:') || (info.port === 443 && info.protocol === 'https:') ? info.hostname : `${info.hostname}:${info.port}`}`;
        if (refOrigin === expected) {
          return { session, rhSessionId: rhId };
        }
      } catch { /* reject */ }
    }
    return null;
  }

  resolvePublicServerInfo() {
    let rawOrigin = '';
    try { rawOrigin = this.getDataPlaneOrigin() || ''; } catch { rawOrigin = ''; }
    if (!rawOrigin) {
      try { rawOrigin = this.getFallbackOrigin() || 'http://127.0.0.1:18099'; } catch { rawOrigin = 'http://127.0.0.1:18099'; }
    }
    const parsed = new URL(rawOrigin);
    const protocol = parsed.protocol === 'https:' ? 'https:' : 'http:';
    const port = parsed.port ? Number(parsed.port) : (protocol === 'https:' ? 443 : 80);
    return {
      hostname: parsed.hostname,
      port,
      protocol
    };
  }

  async ensureStarted() {
    if (this.proxy && this.port > 0) return this.port;
    if (this.startingPromise) return this.startingPromise;

    this.startingPromise = (async () => {
      const entryFile = path.join(this.rammerheadPath, 'src', 'index.js');
      if (!fs.existsSync(entryFile)) {
        throw new Error(`rammerhead entry not found: ${entryFile}`);
      }
      const rhRequire = createRequire(entryFile);
      this.rhRequire = rhRequire;
      const { RammerheadProxy, RammerheadSession, RammerheadLogging } = rhRequire(entryFile);
      this.RammerheadSession = RammerheadSession;

      installHammerheadGuards(rhRequire);

      const proxy = new RammerheadProxy({
        bindingAddress: '127.0.0.1',
        port: 0,
        crossDomainPort: null,
        disableHttp2: true,
        disableLocalStorageSync: false,
        logger: new RammerheadLogging({ logLevel: 'disabled', logger: () => {} }),
        getServerInfo: () => this.resolvePublicServerInfo()
      });

      await new Promise((resolve, reject) => {
        if (proxy.server1 && proxy.server1.listening) {
          resolve();
          return;
        }
        const onError = (err) => reject(err);
        proxy.server1.once('error', onError);
        proxy.server1.once('listening', () => {
          proxy.server1.removeListener('error', onError);
          resolve();
        });
      });

      const addr = proxy.server1.address();
      this.port = addr && typeof addr !== 'string' ? addr.port : 0;
      if (!this.port) throw new Error('rammerhead proxy failed to bind loopback port');
      this.proxy = proxy;
      // Make sure internal Rammerhead port itself is blocked by EgressGuard.
      if (this.guard && this.guard.blockedLoopbackPorts) {
        this.guard.blockedLoopbackPorts.add(this.port);
      }
      return this.port;
    })();

    try {
      return await this.startingPromise;
    } catch (err) {
      this.startingPromise = null;
      throw err;
    }
  }

  /**
   * Ensure a Rammerhead 32-hex session exists and is bound to an LWT session.
   */
  async ensureSession(lwtSession) {
    await this.ensureStarted();
    let rhId = this.lwtToRh.get(lwtSession.sessionId);
    if (rhId && this.proxy.openSessions.has(rhId)) {
      return rhId;
    }
    rhId = crypto.randomBytes(16).toString('hex');
    const rhSession = new this.RammerheadSession({
      id: rhId,
      disableShuffling: true
    });
    rhSession.disableHttp2();
    // Rammerhead 1.2.64 overrides RammerheadSession.prototype.hasRequestEventListeners(),
    // but Hammerhead 31.6.2 queries session.requestHookEventProvider.hasRequestEventListeners().
    // Override the provider method so forceProxySrcForImage stays true on both SSR and client.
    if (rhSession.requestHookEventProvider) {
      rhSession.requestHookEventProvider.hasRequestEventListeners = () => true;
    }
    // Hammerhead's allowMultipleWindows mode opens every target="_blank" link in a hardcoded
    // 500x500 popup window (DEFAULT_WINDOW_PARAMETERS). Disable it so clicks navigate in-tab.
    if (rhSession.options) {
      rhSession.options.allowMultipleWindows = false;
    }
    // Pre-wire operator-configured upstream proxy so Hammerhead's RequestOptions
    // constructor starts in proxy mode immediately (IP is pinned per request).
    if (lwtSession.site && lwtSession.site.upstreamProxyUrl) {
      try {
        const sync = this.guard.checkUpstreamProxySync(lwtSession.site.upstreamProxyUrl);
        if (sync && sync.url) {
          rhSession.overrideExternalProxySettings = {
            hostname: sync.host,
            port: String(sync.port),
            host: `${sync.host}:${sync.port}`,
            bypassRules: []
          };
        }
      } catch { /* rejected per-request by guardedSendRequest */ }
    }
    // Pre-populate session cookies from persistent jar when available.
    try {
      const state = this.sessionManager.getSessionState(lwtSession.sessionId);
      if (state && Array.isArray(state.cookies) && state.cookies.length > 0 && rhSession.cookies && rhSession.cookies.setCookies) {
        for (const c of state.cookies) {
          try {
            const url = `${c.secure ? 'https' : 'http'}://${c.domain}${c.path || '/'}`;
            const line = `${c.name}=${c.value}; Path=${c.path || '/'}${c.httpOnly ? '; HttpOnly' : ''}${c.secure ? '; Secure' : ''}`;
            rhSession.cookies.setCookies(line, url);
          } catch { /* ignore incompatible cookie */ }
        }
      }
    } catch { /* ignore */ }

    this.proxy.openSessions.set(rhId, rhSession);
    this.lwtToRh.set(lwtSession.sessionId, rhId);
    this.rhToLwt.set(rhId, lwtSession.sessionId);
    activeSessionsByRhId.set(rhId, { engine: this, lwtSession });
    return rhId;
  }

  getRhSessionId(lwtSessionId) {
    return this.lwtToRh.get(lwtSessionId) || null;
  }

  destroySession(lwtSessionId) {
    const rhId = this.lwtToRh.get(lwtSessionId);
    if (!rhId) return false;
    this.lwtToRh.delete(lwtSessionId);
    this.rhToLwt.delete(rhId);
    activeSessionsByRhId.delete(rhId);
    if (this.proxy && this.proxy.openSessions) {
      try { this.proxy.openSessions.delete(rhId); } catch { /* ignore */ }
    }
    return true;
  }

  /** Build the Rammerhead entry path for a session and target URL. */
  buildEntryPath(rhSessionId, entryUrl) {
    return `/${rhSessionId}/${entryUrl}`;
  }

  /**
   * Forward an authenticated HTTP request from the data plane to the loopback
   * Rammerhead proxy. Rejects cross-session Rammerhead IDs with 403.
   */
  forwardHttp(req, res, lwtSession, rhSessionId) {
    const urlRhId = extractRhSessionIdFromUrl(req.url || '');
    if (urlRhId && urlRhId !== rhSessionId) {
      const body = JSON.stringify({ error: 'session_mismatch', code: 'session_mismatch' });
      res.writeHead(403, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
        'cache-control': 'no-store'
      });
      res.end(body);
      return;
    }

    const headers = {};
    for (const key of Object.keys(req.headers || {})) {
      const lower = key.toLowerCase();
      if (HOP_BY_HOP.has(lower)) continue;
      if (lower.startsWith('x-lwt-') || lower.startsWith('x-pb-') || lower === 'proxy-authorization') continue;
      if (lower === 'cookie' && typeof req.headers[key] === 'string') {
        const filtered = req.headers[key]
          .split(';')
          .map((p) => p.trim())
          .filter((p) => {
            if (!p) return false;
            const eq = p.indexOf('=');
            const name = (eq >= 0 ? p.slice(0, eq) : p).trim().toLowerCase();
            return name !== 'lwt_token' && name !== 'lwt_pb_session';
          })
          .join('; ');
        if (filtered) headers.cookie = filtered;
        continue;
      }
      headers[lower] = req.headers[key];
    }
    const info = this.resolvePublicServerInfo();
    headers.host = (info.port === 80 && info.protocol === 'http:') || (info.port === 443 && info.protocol === 'https:')
      ? info.hostname
      : `${info.hostname}:${info.port}`;

    const upstreamReq = http.request({
      hostname: '127.0.0.1',
      port: this.port,
      method: req.method || 'GET',
      path: req.url || '/',
      headers,
      agent: false,
      timeout: this.upstreamTimeoutMs
    }, (upstreamRes) => {
      const outHeaders = { ...(upstreamRes.headers || {}) };
      delete outHeaders['transfer-encoding'];
      delete outHeaders['connection'];
      delete outHeaders['keep-alive'];
      for (const hKey of Object.keys(outHeaders)) {
        const lower = hKey.toLowerCase();
        if (STRIP_UPSTREAM_RESPONSE_HEADERS.has(lower)) {
          delete outHeaders[hKey];
        } else if (lower === 'content-security-policy') {
          const stripped = stripFrameAncestors(outHeaders[hKey]);
          if (stripped && (!Array.isArray(stripped) || stripped.length > 0)) outHeaders[hKey] = stripped;
          else delete outHeaders[hKey];
        }
      }
      if (res.headersSent) {
        upstreamRes.destroy();
        return;
      }
      res.writeHead(upstreamRes.statusCode || 502, outHeaders);
      upstreamRes.pipe(res);
      upstreamRes.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
    });

    upstreamReq.on('timeout', () => {
      upstreamReq.destroy(Object.assign(new Error('rammerhead upstream timeout'), { code: 'ETIMEDOUT' }));
    });
    upstreamReq.on('error', (err) => {
      if (res.headersSent) {
        try { res.destroy(); } catch { /* ignore */ }
        return;
      }
      const status = err && err.code === 'ETIMEDOUT' ? 504 : 502;
      const code = status === 504 ? 'upstream_timeout' : 'upstream_error';
      const body = JSON.stringify({ error: code, code });
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
        'cache-control': 'no-store'
      });
      res.end(body);
    });
    req.on('aborted', () => { try { upstreamReq.destroy(); } catch { /* ignore */ } });
    req.pipe(upstreamReq);
  }

  /**
   * Forward an authenticated WebSocket upgrade to the loopback Rammerhead proxy.
   */
  forwardUpgrade(req, socket, head, lwtSession, rhSessionId) {
    const urlRhId = extractRhSessionIdFromUrl(req.url || '');
    if (urlRhId && urlRhId !== rhSessionId) {
      try {
        const body = JSON.stringify({ error: 'session_mismatch', code: 'session_mismatch' });
        socket.write(
          'HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\n'
          + `content-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`
        );
      } catch { /* ignore */ }
      socket.destroy();
      return;
    }

    const upstream = net.connect({ host: '127.0.0.1', port: this.port }, () => {
      const info = this.resolvePublicServerInfo();
      const pubHost = (info.port === 80 && info.protocol === 'http:') || (info.port === 443 && info.protocol === 'https:')
        ? info.hostname
        : `${info.hostname}:${info.port}`;
      const lines = [`${req.method || 'GET'} ${req.url || '/'} HTTP/1.1`];
      for (const key of Object.keys(req.headers || {})) {
        const lower = key.toLowerCase();
        if (lower === 'host' || lower.startsWith('x-lwt-') || lower.startsWith('x-pb-')) continue;
        const val = req.headers[key];
        if (lower === 'cookie' && typeof val === 'string') {
          const filtered = val
            .split(';')
            .map((p) => p.trim())
            .filter((p) => {
              const eq = p.indexOf('=');
              const name = (eq >= 0 ? p.slice(0, eq) : p).trim().toLowerCase();
              return name && name !== 'lwt_token' && name !== 'lwt_pb_session';
            })
            .join('; ');
          if (filtered) lines.push(`cookie: ${filtered}`);
          continue;
        }
        if (Array.isArray(val)) {
          for (const item of val) lines.push(`${key}: ${item}`);
        } else if (val !== undefined) {
          lines.push(`${key}: ${val}`);
        }
      }
      lines.push(`host: ${pubHost}`);
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head && head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => { try { socket.destroy(); } catch { /* ignore */ } });
    socket.on('error', () => { try { upstream.destroy(); } catch { /* ignore */ } });
  }

  isRunning() {
    return Boolean(this.proxy && this.port > 0);
  }

  activeSessionCount() {
    return this.lwtToRh.size;
  }

  async stop() {
    for (const lwtId of [...this.lwtToRh.keys()]) {
      this.destroySession(lwtId);
    }
    for (const agent of this.pinnedAgents.values()) {
      try { agent.destroy(); } catch { /* ignore */ }
    }
    this.pinnedAgents.clear();
    if (this.proxy) {
      try {
        this.proxy.close();
      } catch { /* ignore */ }
      this.proxy = null;
      this.port = 0;
    }
    this.startingPromise = null;
  }
}

module.exports = {
  RammerheadEngine,
  extractRhSessionIdFromUrl,
  RH_ANON_SUBRESOURCE_RE,
  stripHeadersInPlace,
  applyFingerprintInPlace
};
