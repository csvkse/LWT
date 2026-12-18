'use strict';

/**
 * LWT real allowlisted public-site preview PoC (independent of preview.js).
 *
 * Trusted shell: served ONLY through a browser-local Playwright route overlay on
 * the exact existing plugin page URL (no server change). It receives raw public
 * HTML from the local Node broker, parses it with DOMParser into a strict
 * structural model (no scripts, styles, URLs or unsafe attributes reach the
 * child), and maps opaque IDs to real targets held in the trusted shell.
 *
 * Untrusted preview: nested opaque iframe (sandbox="allow-scripts allow-forms",
 * no allow-same-origin) under a restrictive nonce CSP; frame-bound MessageChannel
 * limited actions only.
 *
 * Node broker: uses the REAL plugin EgressGuard and SessionManager from
 * plugins/proxy-browser/lib/*.js with disposable isolated state; performs all
 * upstream network fetches with real TLS certificate validation, allowlist and
 * post-DNS public-IP checks on every hop, redirect validation, size bounds and
 * one ephemeral session with cookie continuity.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const https = require('node:https');
const crypto = require('node:crypto');

const { EgressGuard, EgressError, normalizeHost, hostMatchesPattern } = require('../../plugins/proxy-browser/lib/egress.js');
const { SessionManager } = require('../../plugins/proxy-browser/lib/session-store.js');

const PLUGIN_ASSET_PATH = '/api/Plugins/proxy-browser/Assets/index.html';

const SITE = Object.freeze({
  siteId: 'wikipedia-en-public-poc',
  name: 'English Wikipedia public article/search (read-only PoC)',
  enabled: true,
  authority: 'en.wikipedia.org',
  entryUrl: 'https://en.wikipedia.org/wiki/Web_browser',
  allowedResourceHosts: ['thumb.wikimedia.org'],
  egressMode: 'public-only',
  protocols: ['https:'],
  navigationPathPrefixes: ['/wiki/', '/w/index.php'],
  resourcePathPrefixes: ['/wikipedia/'],
  contentSelectors: ['#mw-content-text', 'main', 'article']
});

const ALLOWED_SITES = Object.freeze([SITE]);

const LIMITS = Object.freeze({
  htmlBytes: 1500000,
  imageBytes: 600000,
  timeoutMs: 15000,
  maxRedirects: 4,
  requestJsonBytes: 4096,
  maxFormFields: 6,
  maxFormFieldLen: 120,
  maxFormTotalLen: 300,
  maxUrlLen: 2048
});

const USER_AGENT = 'LWT-RealPreview-PoC/1.0 (benign read-only integration test)';
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function isPlainObject(value) {
  return !!value && Object.prototype.toString.call(value) === '[object Object]';
}

function safeCode(value, fallback) {
  const raw = String(value || '');
  return /^[a-z0-9_]{1,48}$/i.test(raw) ? raw : (fallback || 'broker_error');
}

function safeUrlSummary(rawUrl) {
  try {
    const u = new URL(String(rawUrl));
    return { host: normalizeHost(u.hostname), path: u.pathname.slice(0, 160) };
  } catch (_) {
    return { host: '<invalid>', path: '<invalid>' };
  }
}

function parseCharset(contentType) {
  const match = /charset\s*=\s*["']?([^;"'\s]+)/i.exec(String(contentType || ''));
  return match ? match[1].toLowerCase() : null;
}

function detectImageMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) return 'image/png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  const head6 = buffer.slice(0, 6).toString('ascii');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif';
  if (buffer.slice(0, 4).toString('ascii') === 'RIFF' && buffer.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

async function readBoundedStream(stream, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (code) => {
      if (settled) return;
      settled = true;
      const error = new EgressError(safeCode(code, 'upstream_read_failed'), 502, 'upstream response read failed');
      try { stream.destroy(); } catch (_) {}
      reject(error);
    };
    stream.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        fail('response_too_large');
        return;
      }
      chunks.push(buf);
    });
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      resolve({ buffer: Buffer.concat(chunks), bytes: total });
    });
    stream.on('error', () => fail('upstream_stream_error'));
  });
}

async function validateTarget(guard, rawUrl, role, site) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > LIMITS.maxUrlLen) {
    throw new EgressError('invalid_url', 400, 'target URL is missing or too long');
  }
  // Real plugin EgressGuard: scheme, credentials, site/resource-host allowlist,
  // real DNS resolution and public-IP validation.
  const validated = await guard.check(rawUrl, { site, sites: [site], egressMode: site.egressMode || 'public-only' });
  const url = validated.url;
  const protocols = Array.isArray(site.protocols) ? site.protocols : ['https:'];
  if (!protocols.includes(url.protocol)) {
    throw new EgressError('protocol_not_allowed', 403, 'target protocol is not approved', { host: validated.host });
  }
  if (role === 'page') {
    if (validated.host !== normalizeHost(site.authority)) {
      throw new EgressError('role_host_not_allowed', 403, 'target host is not approved for navigation', { host: validated.host });
    }
    if (!(site.navigationPathPrefixes || []).some((prefix) => url.pathname.startsWith(prefix))) {
      throw new EgressError('path_not_allowed', 403, 'target path is not approved', { host: validated.host, path: url.pathname });
    }
  } else if (role === 'resource') {
    const hostOk = (site.allowedResourceHosts || []).some((pattern) => hostMatchesPattern(validated.host, pattern));
    if (!hostOk) {
      throw new EgressError('role_host_not_allowed', 403, 'target host is not approved for resources', { host: validated.host });
    }
    if (!(site.resourcePathPrefixes || []).some((prefix) => url.pathname.startsWith(prefix))) {
      throw new EgressError('path_not_allowed', 403, 'resource path is not approved', { host: validated.host, path: url.pathname });
    }
  } else {
    throw new EgressError('invalid_role', 400, 'target role is invalid');
  }
  return Object.assign({}, validated, { url, host: validated.host });
}

async function resolveRedirectTarget(currentUrl, location, role, site, guard) {
  if (typeof location !== 'string' || location.length === 0 || location.length > 1024) {
    throw new EgressError('invalid_redirect', 502, 'redirect location is invalid');
  }
  let nextUrl;
  try {
    nextUrl = new URL(location, currentUrl).toString();
  } catch (_) {
    throw new EgressError('invalid_redirect', 502, 'redirect location is invalid');
  }
  return validateTarget(guard, nextUrl, role, site);
}

function httpsRequestPinned(validated, headers, timeoutMs) {
  const entries = (validated.entries || [])
    .map((item) => ({ address: item.address, family: item.family || net.isIP(item.address) || 4 }))
    .filter((item) => net.isIP(item.address));
  if (entries.length === 0) {
    return Promise.reject(new EgressError('dns_failed', 502, 'no validated address available'));
  }
  return new Promise((resolve, reject) => {
    const req = https.request({
      protocol: 'https:',
      hostname: validated.host,
      port: validated.port || 443,
      path: validated.url.pathname + validated.url.search,
      method: 'GET',
      headers,
      servername: validated.host,
      rejectUnauthorized: true,
      agent: false,
      lookup: (hostname, options, callback) => {
        if (options && typeof options === 'object' && options.all) callback(null, entries);
        else callback(null, entries[0].address, entries[0].family);
      }
    }, (res) => resolve(res));
    req.setTimeout(timeoutMs, () => {
      const err = new Error('upstream_timeout');
      err.code = 'upstream_timeout';
      req.destroy(err);
    });
    req.on('error', (err) => reject(err && err.code === 'upstream_timeout'
      ? err
      : new EgressError('upstream_network_error', 502, 'upstream request failed')));
    req.end();
  });
}

async function requestGuarded(guard, sessionManager, sessionId, rawUrl, opts, site, stats) {
  let current = rawUrl;
  for (let redirectCount = 0; ; redirectCount += 1) {
    const validated = await validateTarget(guard, current, opts.role, site);
    const headers = {
      'user-agent': USER_AGENT,
      'accept': opts.accept,
      'accept-encoding': 'identity',
      'connection': 'close'
    };
    const cookieHeader = sessionManager.getCookieHeader(sessionId, validated.url.toString());
    if (cookieHeader) {
      headers.cookie = cookieHeader;
      stats.cookieHeadersApplied += 1;
    }
    stats.upstreamRequests += 1;
    stats.requestSessionIds.add(sessionId);
    const res = await httpsRequestPinned(validated, headers, opts.timeoutMs || LIMITS.timeoutMs);
    const status = res.statusCode || 0;
    const contentType = String(res.headers['content-type'] || '').toLowerCase();
    const setCookies = Array.isArray(res.headers['set-cookie'])
      ? res.headers['set-cookie']
      : (res.headers['set-cookie'] ? [res.headers['set-cookie']] : []);
    if (setCookies.length > 0) {
      const applied = sessionManager.applySetCookie(sessionId, setCookies, validated.url.toString());
      stats.setCookiesApplied += applied;
    }
    const logBase = {
      role: opts.role,
      method: 'GET',
      host: validated.host,
      path: validated.url.pathname,
      status,
      redirects: redirectCount,
      guard: 'EgressGuard.check',
      validatedAddressCount: (validated.entries || []).length,
      cookieHeaderSent: !!cookieHeader,
      sessionId
    };
    if (REDIRECT_STATUSES.has(status)) {
      res.resume();
      stats.requestLog.push(Object.assign({}, logBase, { bytes: 0, redirectTarget: true }));
      if (redirectCount >= LIMITS.maxRedirects) {
        throw new EgressError('too_many_redirects', 502, 'upstream redirect limit exceeded');
      }
      const next = await resolveRedirectTarget(validated.url.toString(), res.headers.location, opts.role, site, guard);
      stats.redirectsFollowed += 1;
      current = next.url.toString();
      continue;
    }
    if (status < 200 || status >= 300) {
      res.resume();
      stats.requestLog.push(Object.assign({}, logBase, { bytes: 0, error: 'upstream_status' }));
      throw new EgressError('upstream_status', 502, 'upstream returned a non-success status');
    }
    if (opts.acceptType && !opts.acceptType.test(contentType)) {
      res.resume();
      stats.requestLog.push(Object.assign({}, logBase, { bytes: 0, error: 'unexpected_content_type' }));
      throw new EgressError('unexpected_content_type', 502, 'upstream content type is not approved');
    }
    const declared = Number(res.headers['content-length']);
    if (Number.isFinite(declared) && declared > opts.maxBytes) {
      res.destroy();
      stats.requestLog.push(Object.assign({}, logBase, { bytes: 0, error: 'response_too_large' }));
      throw new EgressError('response_too_large', 502, 'upstream response exceeds size limit');
    }
    let body;
    try {
      body = await readBoundedStream(res, opts.maxBytes);
    } catch (err) {
      stats.requestLog.push(Object.assign({}, logBase, { bytes: 0, error: err.code || 'read_failed' }));
      throw err;
    }
    const contentTypeShort = contentType.split(';')[0].trim();
    stats.requestLog.push(Object.assign({}, logBase, { bytes: body.bytes, contentType: contentTypeShort }));
    if (sessionManager.touchSession(sessionId) === null) {
      throw new EgressError('session_inactive', 409, 'preview session is no longer active');
    }
    return {
      status,
      headers: res.headers,
      contentType,
      contentTypeShort,
      buffer: body.buffer,
      bytes: body.bytes,
      finalUrl: validated.url.toString(),
      host: validated.host,
      path: validated.url.pathname,
      redirects: redirectCount,
      validated
    };
  }
}

function validateFormValues(values) {
  if (!isPlainObject(values)) throw new EgressError('invalid_values', 400, 'form values are invalid');
  const keys = Object.keys(values);
  if (keys.length === 0 || keys.length > LIMITS.maxFormFields) {
    throw new EgressError('invalid_values', 400, 'form field count is invalid');
  }
  let total = 0;
  const clean = {};
  for (const key of keys) {
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(key)) throw new EgressError('field_not_allowed', 400, 'form field is not allowed');
    const value = values[key];
    if (typeof value !== 'string') throw new EgressError('field_invalid', 400, 'form value is invalid');
    if (value.length > LIMITS.maxFormFieldLen) throw new EgressError('field_too_long', 400, 'form value is too long');
    if (!/^[\x20-\x7e]*$/.test(value)) throw new EgressError('field_invalid', 400, 'form value is invalid');
    total += value.length;
    clean[key] = value;
  }
  if (total > LIMITS.maxFormTotalLen) throw new EgressError('payload_too_large', 400, 'form payload is too large');
  return clean;
}

class RealPreviewBroker {
  constructor(opts) {
    const options = opts || {};
    this.site = options.site || SITE;
    this.sites = [this.site];
    const scratch = process.env.AO_SCRATCH_DIR ? path.resolve(process.env.AO_SCRATCH_DIR) : null;
    const stateBase = path.resolve(options.stateRoot || scratch || os.tmpdir());
    fs.mkdirSync(stateBase, { recursive: true });
    this.stateBase = stateBase;
    this.stateBaseKind = scratch && stateBase === scratch ? 'AO_SCRATCH_DIR' : (options.stateRoot ? 'explicit_state_root' : 'os.tmpdir');
    this.stateDir = fs.mkdtempSync(path.join(stateBase, 'lwt-pb-real-'));
    this.volumeDir = path.join(this.stateDir, 'volume');
    fs.mkdirSync(this.volumeDir, { recursive: true, mode: 0o700 });
    const workspaceRoot = options.workspaceRoot ? path.resolve(options.workspaceRoot) : null;
    this.stateOutsideWorkspace = workspaceRoot ? !this.stateDir.startsWith(workspaceRoot + path.sep) : true;

    this.guard = options.egressGuard || new EgressGuard({ sites: this.sites });
    this.guardStats = { checks: 0, allowed: 0, rejected: 0, lastRejectedCode: null };
    const realGuardCheck = this.guard.check.bind(this.guard);
    this.guard.check = async (input, context) => {
      this.guardStats.checks += 1;
      try {
        const result = await realGuardCheck(input, context);
        this.guardStats.allowed += 1;
        return result;
      } catch (err) {
        this.guardStats.rejected += 1;
        this.guardStats.lastRejectedCode = safeCode(err && err.code, 'guard_rejected');
        throw err;
      }
    };

    this.sessionManager = options.sessionManager || new SessionManager({
      volumeDir: this.volumeDir,
      encryptionKey: crypto.randomBytes(32),
      idleTimeoutMinutes: 5,
      maxSessions: 2,
      autoTimer: false,
      cleanupEphemeralOnStart: true,
      ticketTtlMs: 30000,
      diagnosticsLimit: 120
    });
    this.sessionId = null;
    this.ticketRedeemed = false;
    this.closed = false;
    this.cleanupSummary = null;
    this.rejections = [];
    this.formLog = [];
    this.stats = {
      handleCalls: 0,
      openCalls: 0,
      navigateCalls: 0,
      resourceCalls: 0,
      formCalls: 0,
      rejectedCalls: 0,
      rejectionsWithoutUpstreamFetch: 0,
      upstreamRequests: 0,
      guardChecks: 0,
      guardAllowed: 0,
      guardRejected: 0,
      redirectsFollowed: 0,
      cookieHeadersApplied: 0,
      setCookiesApplied: 0,
      ticketIssued: 0,
      ticketRedeemed: 0,
      requestSessionIds: new Set(),
      requestLog: []
    };
  }

  sessionSummary() {
    const session = this.sessionId ? this.sessionManager.getSession(this.sessionId) : null;
    let cookieCount = 0;
    try {
      if (this.sessionId) cookieCount = this.sessionManager.getSessionState(this.sessionId).cookies.length;
    } catch (_) {}
    return {
      sessionId: this.sessionId,
      state: session ? session.state : null,
      persistence: session ? session.persistence : null,
      channel: session ? session.channel : null,
      ticketRedeemed: this.ticketRedeemed,
      cookieCount,
      cookieHeadersApplied: this.stats.cookieHeadersApplied,
      setCookiesApplied: this.stats.setCookiesApplied,
      singleSessionObserved: this.stats.requestSessionIds.size === 1 && this.stats.requestSessionIds.has(this.sessionId)
    };
  }

  reject(action, code, beforeRequests) {
    const safe = safeCode(code, 'broker_error');
    const rejectedAction = typeof action === 'string' && /^[a-z-]{1,32}$/.test(action) ? action : 'invalid';
    this.stats.rejectedCalls += 1;
    if (this.stats.upstreamRequests === beforeRequests) this.stats.rejectionsWithoutUpstreamFetch += 1;
    this.rejections.push({ action: rejectedAction, code: safe, noUpstreamFetch: this.stats.upstreamRequests === beforeRequests });
    while (this.rejections.length > 40) this.rejections.shift();
    return { ok: false, error: safe };
  }

  async handle(request) {
    const before = this.stats.upstreamRequests;
    this.stats.handleCalls += 1;
    let rawLength = 0;
    try { rawLength = Buffer.byteLength(JSON.stringify(request)); } catch (_) { rawLength = Infinity; }
    if (this.closed) return this.reject(request && request.action, 'broker_closed', before);
    if (rawLength > LIMITS.requestJsonBytes) return this.reject(request && request.action, 'request_too_large', before);
    if (!isPlainObject(request) || typeof request.action !== 'string') return this.reject('invalid', 'invalid_request', before);
    const allowedKeys = {
      open: ['action'],
      navigate: ['action', 'url'],
      resource: ['action', 'url'],
      'submit-form': ['action', 'url', 'method', 'values']
    }[request.action];
    if (!allowedKeys) return this.reject(request.action, 'unknown_action', before);
    if (Object.keys(request).some((key) => !allowedKeys.includes(key))) {
      return this.reject(request.action, 'unexpected_field', before);
    }
    try {
      if (request.action === 'open') return { ok: true, data: await this.open() };
      if (request.action === 'navigate') return { ok: true, data: await this.navigate(request) };
      if (request.action === 'resource') return { ok: true, data: await this.resource(request) };
      return { ok: true, data: await this.submitForm(request) };
    } catch (err) {
      return this.reject(request.action, err && err.code, before);
    }
  }

  async open() {
    this.stats.openCalls += 1;
    if (this.sessionId) throw new EgressError('already_open', 409, 'broker session already open');
    const created = this.sessionManager.createSession({ site: this.site, channel: 'proxy', persistence: 'ephemeral' });
    try {
      this.sessionManager.markStarting(created.sessionId);
      const ready = this.sessionManager.markReady(created.sessionId, { engine: 'real-preview-broker' });
      const ticket = this.sessionManager.issueTicket(ready.sessionId, { audience: 'data', ttlMs: 30000 });
      this.stats.ticketIssued += 1;
      const redeemed = this.sessionManager.redeemTicket(ticket, 'data');
      if (!redeemed || redeemed.sessionId !== ready.sessionId) {
        throw new EgressError('ticket_redeem_failed', 500, 'session ticket could not be redeemed');
      }
      this.stats.ticketRedeemed += 1;
      this.ticketRedeemed = true;
      this.sessionId = ready.sessionId;
      const result = await this.fetchPage(this.site.entryUrl);
      return this.pagePayload(result, { kind: 'open' });
    } catch (err) {
      try {
        const session = this.sessionManager.getSession(created.sessionId);
        if (session && session.state !== 'closed') this.sessionManager.closeSession(created.sessionId);
      } catch (_) {}
      if (this.sessionId === created.sessionId) this.sessionId = null;
      throw err;
    }
  }

  async fetchPage(rawUrl) {
    if (!this.sessionId) throw new EgressError('session_required', 409, 'open the preview session first');
    const result = await requestGuarded(this.guard, this.sessionManager, this.sessionId, rawUrl, {
      role: 'page',
      maxBytes: LIMITS.htmlBytes,
      timeoutMs: LIMITS.timeoutMs,
      accept: 'text/html,application/xhtml+xml;q=0.9',
      acceptType: /^text\/html\b/
    }, this.site, this.stats);
    const charset = parseCharset(result.contentType);
    if (charset && !/^(utf-?8|us-ascii)$/.test(charset)) {
      throw new EgressError('unsupported_charset', 502, 'upstream charset is not supported');
    }
    const html = result.buffer.toString('utf8');
    return Object.assign({}, result, { html });
  }

  pagePayload(result, extra) {
    return Object.assign({
      kind: 'page',
      status: result.status,
      finalUrl: result.finalUrl,
      html: result.html,
      bytes: result.bytes,
      contentType: result.contentTypeShort,
      upstream: { host: result.host, path: result.path },
      redirects: result.redirects,
      session: this.sessionSummary()
    }, extra || {});
  }

  async navigate(request) {
    this.stats.navigateCalls += 1;
    if (!this.sessionId) throw new EgressError('session_required', 409, 'open the preview session first');
    if (typeof request.url !== 'string') throw new EgressError('invalid_url', 400, 'target URL is invalid');
    const result = await this.fetchPage(request.url);
    return this.pagePayload(result, { kind: 'navigate' });
  }

  async resource(request) {
    this.stats.resourceCalls += 1;
    if (!this.sessionId) throw new EgressError('session_required', 409, 'open the preview session first');
    if (typeof request.url !== 'string') throw new EgressError('invalid_url', 400, 'target URL is invalid');
    const result = await requestGuarded(this.guard, this.sessionManager, this.sessionId, request.url, {
      role: 'resource',
      maxBytes: LIMITS.imageBytes,
      timeoutMs: LIMITS.timeoutMs,
      accept: 'image/png,image/jpeg,image/webp,image/gif;q=0.9',
      acceptType: /^image\/(png|jpeg|jpg|webp|gif)\b/
    }, this.site, this.stats);
    const declared = result.contentTypeShort.replace('image/jpg', 'image/jpeg');
    const detected = detectImageMime(result.buffer);
    if (!detected || detected !== declared) {
      throw new EgressError('invalid_image', 502, 'upstream image bytes do not match an approved raster type');
    }
    return {
      mime: detected,
      base64: result.buffer.toString('base64'),
      bytes: result.bytes,
      status: result.status,
      upstream: { host: result.host, path: result.path },
      finalUrl: result.finalUrl,
      redirects: result.redirects,
      session: this.sessionSummary()
    };
  }

  async submitForm(request) {
    this.stats.formCalls += 1;
    if (!this.sessionId) throw new EgressError('session_required', 409, 'open the preview session first');
    if (String(request.method || '').toLowerCase() !== 'get') {
      throw new EgressError('method_not_allowed', 405, 'only GET forms are allowed');
    }
    if (typeof request.url !== 'string') throw new EgressError('invalid_url', 400, 'form action is invalid');
    const clean = validateFormValues(request.values);
    let actionUrl;
    try {
      actionUrl = new URL(request.url);
    } catch (_) {
      throw new EgressError('invalid_url', 400, 'form action is invalid');
    }
    actionUrl.hash = '';
    for (const [key, value] of Object.entries(clean)) actionUrl.searchParams.set(key, value);
    const result = await this.fetchPage(actionUrl.toString());
    const values = Object.values(clean).filter((value) => value.trim().length > 0);
    const probe = values.find((value) => value !== 'Special:Search') || values[0] || '';
    const inputEchoMatched = probe.length > 0 && result.html.toLowerCase().includes(probe.toLowerCase());
    const meta = {
      submitted: true,
      method: 'GET',
      queryFields: Object.keys(clean).sort(),
      inputEchoMatched
    };
    this.formLog.push({
      host: result.host,
      path: result.path,
      status: result.status,
      bytes: result.bytes,
      queryFields: meta.queryFields,
      inputEchoMatched,
      sessionId: this.sessionId
    });
    return this.pagePayload(result, { kind: 'form', form: meta });
  }

  async testRedirectValidation(location) {
    const base = this.site.entryUrl;
    try {
      const validated = await resolveRedirectTarget(base, location, 'page', this.site, this.guard);
      return { ok: true, host: validated.host, path: validated.url.pathname, protocol: validated.url.protocol };
    } catch (err) {
      return { ok: false, error: safeCode(err && err.code, 'redirect_rejected') };
    }
  }

  summary() {
    const session = this.sessionId ? this.sessionManager.getSession(this.sessionId) : null;
    const sessionState = this.sessionId ? this.sessionSummary() : null;
    const diagnostics = this.sessionManager.diagnostics.map((d) => ({
      event: d.event, action: d.action, result: d.result, state: d.state || undefined
    }));
    return {
      closed: this.closed,
      site: {
        siteId: this.site.siteId,
        authority: this.site.authority,
        entryUrl: this.site.entryUrl,
        allowedResourceHosts: this.site.allowedResourceHosts.slice(),
        egressMode: this.site.egressMode,
        protocols: this.site.protocols.slice(),
        navigationPathPrefixes: this.site.navigationPathPrefixes.slice(),
        resourcePathPrefixes: this.site.resourcePathPrefixes.slice()
      },
      modules: {
        egressGuardClass: this.guard && this.guard.constructor ? this.guard.constructor.name : null,
        sessionManagerClass: this.sessionManager && this.sessionManager.constructor ? this.sessionManager.constructor.name : null,
        egressGuardIsRealPluginClass: this.guard instanceof EgressGuard,
        sessionManagerIsRealPluginClass: this.sessionManager instanceof SessionManager,
        guardModule: 'plugins/proxy-browser/lib/egress.js',
        sessionModule: 'plugins/proxy-browser/lib/session-store.js'
      },
      guard: Object.assign({}, this.guardStats),
      session: sessionState ? Object.assign({}, sessionState, {
        closedState: session ? session.state : null,
        diagnostics,
        persistedStateFileDuringRun: this.cleanupSummary ? !!this.cleanupSummary.persistedStateFileBeforeClose : !!(this.sessionId && fs.existsSync(path.join(this.sessionManager.ephemeralDir(this.sessionId), 'state.json')))
      }) : null,
      stats: {
        handleCalls: this.stats.handleCalls,
        openCalls: this.stats.openCalls,
        navigateCalls: this.stats.navigateCalls,
        resourceCalls: this.stats.resourceCalls,
        formCalls: this.stats.formCalls,
        rejectedCalls: this.stats.rejectedCalls,
        rejectionsWithoutUpstreamFetch: this.stats.rejectionsWithoutUpstreamFetch,
        upstreamRequests: this.stats.upstreamRequests,
        redirectsFollowed: this.stats.redirectsFollowed,
        cookieHeadersApplied: this.stats.cookieHeadersApplied,
        setCookiesApplied: this.stats.setCookiesApplied,
        ticketIssued: this.stats.ticketIssued,
        ticketRedeemed: this.stats.ticketRedeemed,
        requestSessionCount: this.stats.requestSessionIds.size
      },
      requests: this.stats.requestLog.map((entry) => ({
        role: entry.role,
        method: entry.method,
        host: entry.host,
        path: entry.path,
        status: entry.status,
        bytes: entry.bytes,
        contentType: entry.contentType,
        redirects: entry.redirects,
        redirectTarget: !!entry.redirectTarget,
        guard: entry.guard,
        validatedAddressCount: entry.validatedAddressCount,
        cookieHeaderSent: entry.cookieHeaderSent
      })),
      forms: this.formLog.map((entry) => ({
        host: entry.host,
        path: entry.path,
        status: entry.status,
        bytes: entry.bytes,
        queryFields: entry.queryFields,
        inputEchoMatched: entry.inputEchoMatched
      })),
      rejections: this.rejections.slice(),
      limits: Object.assign({}, LIMITS),
      isolatedState: {
        stateBaseKind: this.stateBaseKind,
        stateOutsideWorkspace: this.stateOutsideWorkspace,
        stateDirCreated: true,
        stateDirRemoved: this.cleanupSummary ? this.cleanupSummary.stateDirRemoved : false
      },
      cleanup: this.cleanupSummary
    };
  }

  cleanup() {
    if (this.closed && this.cleanupSummary) return this.cleanupSummary;
    let closedState = null;
    let ephemeralDir = null;
    let ephemeralExistedBefore = false;
    let persistedBefore = false;
    if (this.sessionId) {
      try {
        const session = this.sessionManager.getSession(this.sessionId);
        ephemeralDir = this.sessionManager.ephemeralDir(this.sessionId);
        ephemeralExistedBefore = !!session && session.persistence === 'ephemeral' && fs.existsSync(ephemeralDir);
        persistedBefore = !!ephemeralDir && fs.existsSync(path.join(ephemeralDir, 'state.json'));
        if (session && session.state !== 'closed') {
          const closed = this.sessionManager.closeSession(this.sessionId);
          closedState = closed ? closed.state : null;
        } else {
          closedState = session ? session.state : null;
        }
      } catch (_) {
        closedState = 'close_failed';
      }
    }
    try { this.sessionManager.stop(); } catch (_) {}
    const ephemeralAfter = !!(ephemeralDir && fs.existsSync(ephemeralDir));
    let activeSessionsAfter = null;
    try { activeSessionsAfter = this.sessionManager.activeSessions().length; } catch (_) {}
    let stateDirRemoved = false;
    try {
      const safeBase = path.resolve(this.stateBase);
      const safeDir = path.resolve(this.stateDir);
      if (safeDir.startsWith(safeBase + path.sep) && path.basename(safeDir).startsWith('lwt-pb-real-')) {
        fs.rmSync(safeDir, { recursive: true, force: true });
        stateDirRemoved = !fs.existsSync(safeDir);
      }
    } catch (_) {}
    this.cleanupSummary = {
      closedState,
      persistedStateFileBeforeClose: persistedBefore,
      ephemeralDirExistedBeforeClose: ephemeralExistedBefore,
      ephemeralDirExistsAfterClose: ephemeralAfter,
      activeSessionsAfterClose: activeSessionsAfter,
      sessionManagerStopped: this.sessionManager.sweepTimer === null,
      stateDirRemoved,
      stateOutsideWorkspace: this.stateOutsideWorkspace
    };
    this.closed = true;
    return this.cleanupSummary;
  }
}

/* -------------------------------------------------------------------------- */
/* Trusted shell runtime (runs in the overlay page on the real LWT origin).   */
/* -------------------------------------------------------------------------- */

function shellRuntime(config) {
  'use strict';
  const site = config.site;
  const CHILD_SANDBOX = 'allow-scripts allow-forms';
  const MAX = {
    messageJson: 4096,
    modelJson: 260000,
    diagnosticsJson: 4096,
    payloadKeys: 8,
    formValue: 120,
    formTotal: 300,
    nodes: 300,
    depth: 24
  };
  const SAFE_ID = /^[a-z][a-z0-9-]{0,47}$/;
  const SAFE_ACTION_ID = /^[a-z0-9-]{1,32}$/;
  const SAFE_ACTION = /^[a-z][a-z0-9-]{0,31}$/;
  const SAFE_PAGE = /^page-\d{1,5}$/;
  const SAFE_LINK = /^l-\d{1,4}$/;
  const SAFE_RESOURCE = /^r-\d{1,4}$/;
  const SAFE_FORM = /^f-\d{1,3}$/;
  const SAFE_FIELD = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
  const SAFE_TEXT_VALUE = /^[\x20-\x7e]*$/;
  const SAFE_CLASS = /^[a-z0-9 _-]{1,60}$/;
  const ALLOWED_TAGS = new Set([
    'main', 'header', 'section', 'article', 'h1', 'h2', 'h3', 'h4', 'p', 'ul', 'ol', 'li',
    'table', 'thead', 'tbody', 'tr', 'th', 'td', 'strong', 'em', 'b', 'i', 'code', 'pre',
    'blockquote', 'div', 'span', 'a', 'form', 'label', 'input', 'textarea', 'button', 'img',
    'output', 'br', 'hr', 'sup', 'sub', 'figure', 'figcaption', 'dl', 'dt', 'dd'
  ]);
  const BLOCKED_HTML_TAGS = new Set([
    'script', 'style', 'noscript', 'template', 'svg', 'canvas', 'video', 'audio', 'object',
    'embed', 'iframe', 'frame', 'frameset', 'nav', 'footer', 'aside', 'link', 'meta', 'base',
    'title', 'head', 'dialog', 'select', 'option', 'source', 'track', 'picture', 'map', 'area',
    'math', 'form', 'button', 'input', 'textarea', 'label'
  ]);
  const SKIP_CLASS_RE = /(?:^|\s)(?:mw-editsection|navbox|vertical-navbox|mw-jump-link|printfooter|catlinks|mw-indicators|metadata|noprint|mw-empty-elt|shortdescription|mw-references-wrap|reflist|mw-cite-backlink|ambox|hatnote|toc|mw-hidden-catlinks|sistersitebox|portalbox|authority-control|side-box|mw-revision-info|mw-normal-catlinks|printfooter)(?:\s|$)/i;
  const TEXT_TAGS = new Set([
    'h1', 'h2', 'h3', 'h4', 'p', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
    'strong', 'em', 'b', 'i', 'code', 'pre', 'blockquote', 'span', 'sup', 'sub', 'figure',
    'figcaption', 'dl', 'dt', 'dd'
  ]);
  const FLATTEN_TAGS = new Set(['div', 'section', 'article', 'main', 'header']);
  const VOID_TAGS = new Set(['br', 'hr']);

  const shell = {
    state: 'boot',
    bound: false,
    childReady: false,
    currentPage: null,
    currentTitle: null,
    currentUrl: null,
    history: [],
    pageSeq: 0,
    links: new Map(),
    resources: new Map(),
    forms: new Map(),
    parserReport: null,
    modelSafe: null,
    lastModelSummary: null,
    lastPageMeta: null,
    lastSubmission: null,
    lastAction: null,
    lastError: null,
    lastResource: null,
    childDiagnostics: null,
    formSequence: 0,
    counters: {
      messages: 0,
      actionsAllowed: 0,
      actionsRejected: 0,
      resourcesAllowed: 0,
      resourcesRejected: 0,
      formsAccepted: 0,
      formsRejected: 0,
      unknownMessages: 0,
      invalidMessages: 0,
      oversized: 0
    },
    cleanup: { destroyed: false, portClosed: false, iframeRemoved: false },
    handshake: { windowMessages: 0, readyOrigin: null, portTransferred: false, frameBound: false }
  };

  const el = {
    host: document.getElementById('preview-host'),
    phase: document.getElementById('diag-phase'),
    parser: document.getElementById('diag-parser'),
    broker: document.getElementById('diag-broker'),
    child: document.getElementById('diag-child'),
    label: document.getElementById('preview-label'),
    card: document.getElementById('preview-card'),
    back: document.getElementById('preview-back'),
    upstream: document.getElementById('status-upstream'),
    path: document.getElementById('status-path'),
    http: document.getElementById('status-http'),
    session: document.getElementById('status-session'),
    resource: document.getElementById('status-resource'),
    form: document.getElementById('status-form')
  };

  function safeJson(value) {
    try { return JSON.stringify(value); } catch (_) { return null; }
  }
  function isPlainObject(value) {
    return !!value && Object.prototype.toString.call(value) === '[object Object]';
  }
  function clonePrimitive(value, maxLen) {
    if (typeof value === 'string') return value.slice(0, maxLen);
    if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
    if (typeof value === 'undefined') return undefined;
    return undefined;
  }
  function cleanText(value) {
    return String(value == null ? '' : value).replace(/ /g, ' ').replace(/[\t\r\n ]+/g, ' ').trim();
  }
  function safeErrorCode(err) {
    const raw = err && err.message ? String(err.message) : '';
    return /^[a-z0-9_]{1,48}$/i.test(raw) ? raw : 'broker_error';
  }
  function updateUi() {
    if (el.phase) el.phase.textContent = 'state=' + shell.state + ' | page=' + (shell.currentPage || '-') + ' | childReady=' + shell.childReady + ' | bound=' + shell.bound;
    if (el.parser) el.parser.textContent = safeJson({ parser: shell.parserReport, modelSafe: shell.modelSafe, modelSummary: shell.lastModelSummary });
    if (el.broker) el.broker.textContent = safeJson({ counters: shell.counters, handshake: shell.handshake, lastAction: shell.lastAction, lastSubmission: shell.lastSubmission, lastError: shell.lastError, lastPageMeta: shell.lastPageMeta });
    if (el.child) el.child.textContent = safeJson({ childDiagnostics: shell.childDiagnostics, cleanup: shell.cleanup });
    if (el.back) el.back.disabled = shell.history.length <= 1 || shell.state !== 'rendering';
  }

  function resetPageStatus(data) {
    if (!el.card) return;
    el.card.dataset.upstream = data.upstream.host;
    el.card.dataset.path = data.upstream.path;
    el.card.dataset.http = String(data.status);
    el.card.dataset.session = data.session.state;
    el.card.dataset.resource = '';
    el.card.dataset.form = '';
    if (el.upstream) el.upstream.textContent = data.upstream.host;
    if (el.path) el.path.textContent = data.upstream.path;
    if (el.http) el.http.textContent = String(data.status);
    if (el.session) el.session.textContent = data.session.state + ' · cookies=' + data.session.cookieCount;
    if (el.resource) el.resource.textContent = '-';
    if (el.form) el.form.textContent = '-';
  }

  function makeChildSkeleton() {
    const nonce = randomNonce();
    const childRuntimeSource = childRuntime.toString().replace(/<\/script/gi, '<\\/script');
    const csp = [
      "default-src 'none'",
      "script-src 'nonce-" + nonce + "'",
      "style-src 'nonce-" + nonce + "'",
      "img-src data:",
      "connect-src 'none'",
      "frame-src 'none'",
      "form-action 'none'",
      "base-uri 'none'",
      "object-src 'none'"
    ].join('; ');
    return '<!doctype html><html><head><meta charset="utf-8">' +
      '<meta http-equiv="Content-Security-Policy" content="' + csp + '">' +
      '<meta name="referrer" content="no-referrer">' +
      '<style nonce="' + nonce + '">' +
      'html,body{margin:0;padding:0;background:#ffffff;color:#1f2937;font-family:"Segoe UI",system-ui,sans-serif;}' +
      '*{box-sizing:border-box;}' +
      '#lwt-preview-root{padding:16px 18px 22px;font-size:14px;line-height:1.55;overflow-wrap:anywhere;}' +
      'h1{font-size:24px;line-height:1.2;margin:0 0 10px;padding-bottom:6px;border-bottom:1px solid #e5e7eb;color:#111827;}' +
      'h2{font-size:18px;line-height:1.25;margin:16px 0 8px;color:#111827;}' +
      'h3,h4{font-size:15px;margin:12px 0 6px;color:#111827;}' +
      'p{margin:0 0 10px;} ul,ol{margin:0 0 10px;padding-left:22px;} li{margin:2px 0;}' +
      'a[role="link"]{color:#1d4ed8;text-decoration:underline;cursor:pointer;}' +
      'a[role="link"]:hover{color:#1e40af;}' +
      '.blocked-link{color:#6b7280;}' +
      'img.real-image{display:block;max-width:100%;height:auto;margin:8px 0 12px;border:1px solid #d1d5db;border-radius:6px;background:#f3f4f6;}' +
      'form.real-form{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:0 0 14px;padding:10px 12px;border:1px solid #cbd5e1;border-radius:10px;background:#f8fafc;}' +
      'form.real-form input,form.real-form textarea{flex:1 1 220px;min-width:160px;padding:8px 10px;border:1px solid #94a3b8;border-radius:7px;font:inherit;color:#0f172a;background:#ffffff;}' +
      'form.real-form button{padding:8px 14px;border:0;border-radius:7px;background:#1d4ed8;color:#ffffff;font:inherit;font-weight:600;cursor:pointer;}' +
      'table{border-collapse:collapse;width:100%;margin:8px 0 12px;font-size:13px;} th,td{border:1px solid #e5e7eb;padding:5px 7px;vertical-align:top;text-align:left;}' +
      'th{background:#f3f4f6;} pre,code{font-family:Consolas,"Courier New",monospace;font-size:12px;background:#f8fafc;} pre{padding:8px;overflow:auto;border-radius:6px;}' +
      'blockquote{margin:8px 0;padding:4px 10px;border-left:3px solid #cbd5e1;color:#374151;}' +
      'figure{margin:8px 0;} figcaption{font-size:12px;color:#4b5563;}' +
      '</style>' +
      '<style id="lwt-preview-page-style" nonce="' + nonce + '"></style>' +
      '</head><body><div id="lwt-preview-root"></div>' +
      '<script nonce="' + nonce + '">(' + childRuntimeSource + ')();' + '<' + '/script>' +
      '</body></html>';
  }

  function randomNonce() {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    let out = '';
    for (const b of bytes) out += b.toString(16).padStart(2, '0');
    return out;
  }

  function sendWindowReadyListener(event) {
    shell.handshake.windowMessages += 1;
    if (!shell.iframe || event.source !== shell.iframe.contentWindow) return;
    if (event.origin !== 'null') { shell.lastError = { error: 'unexpected_child_origin' }; updateUi(); return; }
    const data = event.data;
    if (!isPlainObject(data) || data.type !== 'lwt-preview-ready' || shell.bound) {
      shell.counters.unknownMessages += 1;
      updateUi();
      return;
    }
    shell.handshake.readyOrigin = event.origin;
    window.removeEventListener('message', sendWindowReadyListener);
    const channel = new MessageChannel();
    shell.channel = channel;
    shell.port = channel.port1;
    shell.port.onmessage = (portEvent) => handlePortMessage(portEvent.data);
    shell.port.start();
    shell.iframe.contentWindow.postMessage({ type: 'lwt-preview-init' }, '*', [channel.port2]);
    shell.handshake.portTransferred = true;
    updateUi();
  }

  function startPreview() {
    const iframe = document.createElement('iframe');
    iframe.id = 'preview-frame';
    iframe.title = 'Opaque sandboxed real public site preview';
    iframe.setAttribute('sandbox', CHILD_SANDBOX);
    iframe.setAttribute('referrerpolicy', 'no-referrer');
    iframe.style.width = '100%';
    iframe.style.height = '680px';
    iframe.style.border = '0';
    iframe.style.display = 'block';
    iframe.style.background = '#ffffff';
    iframe.srcdoc = makeChildSkeleton();
    shell.iframe = iframe;
    shell.state = 'waiting-child';
    el.host.appendChild(iframe);
    window.addEventListener('message', sendWindowReadyListener);
    if (el.back) el.back.addEventListener('click', () => { goBack().catch(() => {}); });
    updateUi();
  }

  function sendToChild(message) {
    if (!shell.port || !shell.bound) return false;
    shell.port.postMessage(message);
    return true;
  }

  async function callBroker(action, payload) {
    const fn = window.__lwtRealBroker;
    if (typeof fn !== 'function') throw new Error('broker_binding_missing');
    const request = Object.assign({ action }, payload || {});
    if ((safeJson(request) || '').length > MAX.messageJson) throw new Error('request_too_large');
    const response = await fn(request);
    if (!response || response.ok !== true) throw new Error(response && response.error ? response.error : 'broker_error');
    return response.data;
  }

  function isAllowedResourceUrl(raw, baseUrl) {
    let url;
    try { url = new URL(raw, baseUrl); } catch (_) { return null; }
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    const hostOk = (site.allowedResourceHosts || []).some((pattern) => {
      const p = String(pattern).toLowerCase();
      if (p.startsWith('*.')) return host.endsWith('.' + p.slice(2));
      return host === p;
    });
    if (!hostOk) return null;
    if (!(site.resourcePathPrefixes || []).some((prefix) => url.pathname.startsWith(prefix))) return null;
    url.hash = '';
    return url.toString();
  }

  function isAllowedLinkUrl(raw, baseUrl) {
    let url;
    try { url = new URL(raw, baseUrl); } catch (_) { return null; }
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (host !== String(site.authority).toLowerCase()) return null;
    if (!(site.navigationPathPrefixes || []).some((prefix) => url.pathname.startsWith(prefix))) return null;
    url.hash = '';
    return url.toString();
  }

  function parseRealHtml(html, baseUrl, pageId) {
    const report = {
      dbgBase: typeof baseUrl + ':' + String(baseUrl).slice(0, 90),
      dbgSite: JSON.stringify(site).slice(0, 200),
      inputBytes: typeof html === 'string' ? html.length : 0,
      title: null,
      scripts: 0,
      styleElements: 0,
      externalStyles: 0,
      framesOrObjects: 0,
      handlersRejected: 0,
      unsafeElementsSkipped: 0,
      linksAccepted: 0,
      linksRejected: 0,
      imagesAccepted: 0,
      imagesRejected: 0,
      formsAccepted: 0,
      formsRejected: 0,
      hiddenFormDefaults: 0,
      nodes: 0,
      textChars: 0,
      truncated: false,
      upstreamStylesAccepted: 0
    };
    const maps = { links: new Map(), resources: new Map(), forms: new Map(), _linkSeq: 0, _resourceSeq: 0, _formSeq: 0 };
    let doc;
    try { doc = new DOMParser().parseFromString(String(html || ''), 'text/html'); } catch (_) { doc = null; }
    if (!doc || !doc.documentElement) throw new Error('html_parse_failed');

    try { report.scripts = doc.querySelectorAll('script').length; } catch (_) {}
    try { report.styleElements = doc.querySelectorAll('style').length; } catch (_) {}
    try { report.externalStyles = doc.querySelectorAll('link[rel~="stylesheet"]').length; } catch (_) {}
    try { report.framesOrObjects = doc.querySelectorAll('iframe,frame,object,embed').length; } catch (_) {}
    try {
      for (const node of Array.from(doc.querySelectorAll('*'))) {
        for (const attr of Array.from(node.attributes || [])) {
          if (/^on/i.test(attr.name)) report.handlersRejected += 1;
          if (attr.name === 'style') report.handlersRejected += 1;
        }
      }
    } catch (_) {}

    const title = cleanText(doc.title || '').slice(0, 120) || cleanText((doc.querySelector('h1') || {}).textContent || '').slice(0, 120) || 'Untitled public page';
    report.title = title;

    function walkChildren(parentEl, out, depth, budget) {
      if (depth > MAX.depth || budget.nodes >= MAX.nodes || budget.textChars >= 90000) { report.truncated = true; return; }
      for (const child of Array.from(parentEl.childNodes || [])) {
        if (budget.nodes >= MAX.nodes || budget.textChars >= 90000) { report.truncated = true; return; }
        if (child.nodeType === 3) {
          const text = cleanText(child.nodeValue || '').slice(0, 1200);
          if (!text) continue;
          budget.textChars += text.length;
          budget.nodes += 1;
          out.push({ t: 'text', text });
          continue;
        }
        if (child.nodeType !== 1) continue;
        visitElement(child, out, depth + 1, budget);
      }
    }

    function visitElement(node, out, depth, budget) {
      if (depth > MAX.depth || budget.nodes >= MAX.nodes) { report.truncated = true; return; }
      const tag = String(node.tagName || '').toLowerCase();
      if (tag === 'script' || tag === 'style' || tag === 'iframe' || tag === 'object' || tag === 'embed' || tag === 'svg' || tag === 'canvas' || tag === 'video' || tag === 'audio' || tag === 'noscript' || tag === 'template') {
        report.unsafeElementsSkipped += 1;
        return;
      }
      if (tag === 'a') {
        const href = node.getAttribute('href') || '';
        const target = href && !href.startsWith('#') ? isAllowedLinkUrl(href, baseUrl) : null;
        if (!target) {
          if (href && !href.startsWith('#')) { report.linksRejected += 1; if (!report.dbgHref) report.dbgHref = href.slice(0, 120); }
          walkChildren(node, out, depth, budget);
          return;
        }
        const id = 'l-' + (++maps._linkSeq || (maps._linkSeq = 1));
        const label = cleanText(node.textContent || '').slice(0, 120);
        maps.links.set(id, { url: target, label, host: new URL(target).hostname, path: new URL(target).pathname });
        report.linksAccepted += 1;
        const a = { t: 'a', linkId: id, attrs: { class: 'real-link' }, children: [] };
        walkChildren(node, a.children, depth, budget);
        if (a.children.length === 0 && label) a.children.push({ t: 'text', text: label });
        out.push(a);
        budget.nodes += 1;
        return;
      }
      if (tag === 'img') {
        const rawSrc = node.getAttribute('src') || '';
        const target = rawSrc ? isAllowedResourceUrl(rawSrc, baseUrl) : null;
        if (!target) {
          report.imagesRejected += 1;
          return;
        }
        const id = 'r-' + (++maps._resourceSeq || (maps._resourceSeq = 1));
        maps.resources.set(id, { url: target, host: new URL(target).hostname, path: new URL(target).pathname });
        report.imagesAccepted += 1;
        let width = Number.parseInt(node.getAttribute('width') || '0', 10);
        let height = Number.parseInt(node.getAttribute('height') || '0', 10);
        if (!Number.isFinite(width) || width <= 0) width = 0;
        if (!Number.isFinite(height) || height <= 0) height = 0;
        if (width > 280) {
          if (height > 0) height = Math.max(1, Math.round(height * 280 / width));
          width = 280;
        }
        const attrs = { resourceId: id, alt: cleanText(node.getAttribute('alt') || '').slice(0, 120), class: 'real-image' };
        if (width > 0) attrs.width = width;
        if (height > 0) attrs.height = height;
        report.nodes += 1;
        budget.nodes += 1;
        out.push({ t: 'img', attrs });
        return;
      }
      if (tag === 'br' || tag === 'hr') {
        budget.nodes += 1;
        out.push({ t: 'el', tag, attrs: { class: tag === 'hr' ? 'real-hr' : '' }, children: [] });
        return;
      }
      if (BLOCKED_HTML_TAGS.has(tag)) {
        report.unsafeElementsSkipped += 1;
        return;
      }
      if (node.getAttribute('hidden') !== null || node.getAttribute('aria-hidden') === 'true' || node.getAttribute('role') === 'navigation') {
        report.unsafeElementsSkipped += 1;
        return;
      }
      const className = node.getAttribute('class') || '';
      if (SKIP_CLASS_RE.test(className) || /^toc/i.test(node.id || '')) {
        report.unsafeElementsSkipped += 1;
        return;
      }
      if (FLATTEN_TAGS.has(tag)) {
        walkChildren(node, out, depth, budget);
        return;
      }
      if (TEXT_TAGS.has(tag)) {
        const elNode = { t: 'el', tag, attrs: {}, children: [] };
        walkChildren(node, elNode.children, depth, budget);
        if (elNode.children.length > 0) {
          report.nodes += 1;
          budget.nodes += 1;
          out.push(elNode);
        }
        return;
      }
      // Unknown tags are not copied; recurse only into common neutral wrappers.
      if (tag === 'bdi' || tag === 'wbr' || tag === 'mark' || tag === 'small' || tag === 'abbr' || tag === 'cite' || tag === 'q' || tag === 'u' || tag === 's' || tag === 'time' || tag === 'data') {
        walkChildren(node, out, depth, budget);
        return;
      }
      report.unsafeElementsSkipped += 1;
    }

    function parseForm(formEl) {
      if (report.formsAccepted >= 1) { report.formsRejected += 1; return null; }
      const method = String(formEl.getAttribute('method') || 'get').trim().toLowerCase();
      if (method !== 'get') { report.formsRejected += 1; return null; }
      const action = isAllowedLinkUrl(formEl.getAttribute('action') || baseUrl, baseUrl);
      if (!action) { report.formsRejected += 1; return null; }
      const actionUrl = new URL(action);
      const schema = {};
      const hiddenDefaults = {};
      const children = [];
      let hasSubmit = false;
      let fieldCount = 0;
      for (const control of Array.from(formEl.querySelectorAll('input, textarea, button'))) {
        const tag = control.tagName.toLowerCase();
        if (tag === 'button') {
          const type = String(control.getAttribute('type') || 'submit').toLowerCase();
          if (type !== 'submit') continue;
          if (hasSubmit) continue;
          hasSubmit = true;
          const text = cleanText(control.textContent || '').slice(0, 40) || cleanText(control.getAttribute('aria-label') || '').slice(0, 40) || 'Submit';
          children.push({ t: 'el', tag: 'button', attrs: { type: 'submit' }, children: [{ t: 'text', text }] });
          continue;
        }
        const name = control.getAttribute('name') || '';
        if (!SAFE_FIELD.test(name)) continue;
        if (tag === 'input') {
          const type = String(control.getAttribute('type') || 'text').toLowerCase();
          if (type === 'hidden') {
            const value = String(control.getAttribute('value') || '').slice(0, MAX.formValue);
            if (SAFE_TEXT_VALUE.test(value) && !Object.prototype.hasOwnProperty.call(hiddenDefaults, name)) {
              hiddenDefaults[name] = value;
              report.hiddenFormDefaults += 1;
            }
            continue;
          }
          if (!['text', 'search', 'email'].includes(type)) continue;
          if (fieldCount >= 4 || Object.prototype.hasOwnProperty.call(schema, name)) continue;
          const max = Math.min(MAX.formValue, Math.max(1, Number.parseInt(control.getAttribute('maxlength') || String(MAX.formValue), 10) || MAX.formValue));
          const required = control.hasAttribute('required');
          const placeholder = cleanText(control.getAttribute('placeholder') || control.getAttribute('aria-label') || '').slice(0, 80);
          schema[name] = { type, max, required };
          fieldCount += 1;
          const attrs = { type, name, maxlength: String(max) };
          if (placeholder) attrs.placeholder = placeholder;
          if (required) attrs.required = true;
          children.push({ t: 'el', tag: 'input', attrs, children: [] });
        } else if (tag === 'textarea') {
          if (fieldCount >= 4 || Object.prototype.hasOwnProperty.call(schema, name)) continue;
          const max = Math.min(MAX.formValue, Math.max(1, Number.parseInt(control.getAttribute('maxlength') || String(MAX.formValue), 10) || MAX.formValue));
          const placeholder = cleanText(control.getAttribute('placeholder') || control.getAttribute('aria-label') || '').slice(0, 80);
          schema[name] = { type: 'textarea', max, required: control.hasAttribute('required') };
          fieldCount += 1;
          const attrs = { name, maxlength: String(max), rows: '2' };
          if (placeholder) attrs.placeholder = placeholder;
          children.push({ t: 'el', tag: 'textarea', attrs, children: [] });
        }
      }
      if (!hasSubmit || Object.keys(schema).length === 0) { report.formsRejected += 1; return null; }
      // Insert an actual accessible label derived from the approved field name if the form had none.
      const formId = 'f-' + (++maps._formSeq || (maps._formSeq = 1));
      maps.forms.set(formId, {
        actionUrl: actionUrl.toString(),
        method: 'get',
        schema,
        hiddenDefaults
      });
      report.formsAccepted += 1;
      return { t: 'form', formId, attrs: { class: 'real-form' }, children };
    }

    let root = null;
    for (const sel of (site.contentSelectors && site.contentSelectors.length ? site.contentSelectors : ['main', 'article', '[role="main"]'])) {
      try { const candidate = doc.querySelector(sel); if (candidate) { root = candidate; break; } } catch (_) {}
    }
    if (!root) root = doc.body;
    const budget = { nodes: 0, textChars: 0 };
    const contentNodes = [];
    try { walkChildren(root, contentNodes, 0, budget); } catch (_) {}
    // The real GET form may live in the site header outside <main>; accept at most one.
    let formNode = null;
    if (report.formsAccepted === 0) {
      for (const candidate of Array.from(doc.querySelectorAll('form'))) {
        formNode = parseForm(candidate);
        if (formNode) break;
      }
    } else {
      const used = new Set(contentNodes.map((n) => n.formId).filter(Boolean));
      if (used.size >= 1) report.formsAccepted = 1;
    }
    // Also accept form if it lived inside content but generic walker skipped <form>.
    if (!formNode && report.formsAccepted === 0) {
      for (const candidate of Array.from(doc.querySelectorAll('form'))) {
        formNode = parseForm(candidate);
        if (formNode) break;
      }
    }
    const nodes = [];
    if (formNode) nodes.push(formNode);
    for (const n of contentNodes) {
      if (nodes.length >= MAX.nodes) { report.truncated = true; break; }
      nodes.push(n);
    }
    report.nodes = Math.max(report.nodes, nodes.length);
    const model = { pageId, title, nodes };
    return { model, maps, report };
  }

  function checkModelSafety(model, maps) {
    let json = '';
    try { json = JSON.stringify(model); } catch (_) { return { ok: false, reason: 'unserializable' }; }
    let nodesOk = true;
    let refsOk = true;
    let count = 0;
    const allowedAttrs = {
      input: new Set(['type', 'name', 'placeholder', 'maxlength', 'required', 'class']),
      textarea: new Set(['name', 'placeholder', 'maxlength', 'rows', 'class']),
      button: new Set(['type', 'class']),
      img: new Set(['resourceId', 'alt', 'width', 'height', 'class']),
      a: new Set(['class']),
      form: new Set(['class']),
      '*': new Set(['class'])
    };
    const walk = (list, depth) => {
      if (depth > MAX.depth + 2) { nodesOk = false; return; }
      for (const node of list || []) {
        count += 1;
        if (count > MAX.nodes + 20) { nodesOk = false; return; }
        if (!isPlainObject(node)) { nodesOk = false; return; }
        if (node.t === 'text') {
          if (typeof node.text !== 'string') nodesOk = false;
          continue;
        }
        if (node.t === 'a') {
          if (typeof node.linkId !== 'string' || !SAFE_LINK.test(node.linkId) || !maps.links.has(node.linkId)) refsOk = false;
          walk(node.children, depth + 1);
          continue;
        }
        if (node.t === 'img') {
          const attrs = node.attrs || {};
          if (attrs.resourceId && (typeof attrs.resourceId !== 'string' || !SAFE_RESOURCE.test(attrs.resourceId) || !maps.resources.has(attrs.resourceId))) refsOk = false;
          for (const key of Object.keys(attrs)) {
            if (!allowedAttrs.img.has(key)) nodesOk = false;
            if (key === 'alt' || key === 'class') { if (typeof attrs[key] !== 'string') nodesOk = false; }
            if (key === 'width' || key === 'height') { if (typeof attrs[key] !== 'number') nodesOk = false; }
          }
          continue;
        }
        if (node.t === 'form') {
          if (typeof node.formId !== 'string' || !SAFE_FORM.test(node.formId) || !maps.forms.has(node.formId)) refsOk = false;
          walk(node.children, depth + 1);
          continue;
        }
        if (node.t === 'el') {
          if (typeof node.tag !== 'string' || !ALLOWED_TAGS.has(node.tag)) { nodesOk = false; continue; }
          const attrs = node.attrs || {};
          const allowed = allowedAttrs[node.tag] || allowedAttrs['*'];
          for (const key of Object.keys(attrs)) {
            if (!allowed.has(key)) nodesOk = false;
            if (key === 'class') { if (typeof attrs[key] !== 'string' || !SAFE_CLASS.test(attrs[key])) nodesOk = false; }
            if (key === 'href' || key === 'src' || key === 'action' || key === 'style' || /^on/i.test(key)) nodesOk = false;
          }
          walk(node.children, depth + 1);
          continue;
        }
        nodesOk = false;
      }
    };
    walk(model.nodes, 0);
    const jsonBytes = json.length;
    const urlAttrPresent = /"(?:href|src|action|style)"\s*:/.test(json);
    return {
      ok: nodesOk && refsOk && jsonBytes <= MAX.modelJson,
      nodesOk,
      refsOk,
      urlAttrPresent,
      containsUrlPattern: /https?:\/\//i.test(json),
      jsonBytes
    };
  }

  function summarizeModel(model) {
    let count = 0;
    const walk = (list) => { for (const n of list || []) { count += 1; if (n.children) walk(n.children); } };
    walk(model.nodes);
    return { pageId: model.pageId, title: model.title, nodes: count, jsonBytes: (safeJson(model) || '').length };
  }

  async function commitPage(data, opts) {
    const options = opts || {};
    const pageId = 'page-' + (++shell.pageSeq);
    const parsed = parseRealHtml(data.html, data.finalUrl, pageId);
    if (!parsed.model.nodes || parsed.model.nodes.length === 0) throw new Error('empty_model');
    const safety = checkModelSafety(parsed.model, parsed.maps);
    if (!safety.ok) throw new Error('model_rejected');
    if (options.back && shell.history.length > 1) {
      shell.history = shell.history.slice(0, -1);
      shell.history[shell.history.length - 1] = data.finalUrl;
    } else {
      shell.history.push(data.finalUrl);
    }
    shell.links = parsed.maps.links;
    shell.resources = parsed.maps.resources;
    shell.forms = parsed.maps.forms;
    shell.parserReport = parsed.report;
    shell.modelSafe = safety;
    shell.lastModelSummary = summarizeModel(parsed.model);
    shell.currentPage = pageId;
    shell.currentTitle = parsed.model.title;
    shell.currentUrl = data.finalUrl;
    shell.lastPageMeta = {
      host: data.upstream.host,
      path: data.upstream.path,
      status: data.status,
      bytes: data.bytes,
      redirects: data.redirects,
      session: data.session
    };
    shell.lastResource = null;
    resetPageStatus(data);
    if (el.label) el.label.textContent = 'REAL PUBLIC SITE · ' + data.upstream.host + ' · ' + parsed.report.linksAccepted + ' links · ' + parsed.report.imagesAccepted + ' image';
    return { model: parsed.model, report: parsed.report, meta: data };
  }

  async function loadInitial() {
    shell.state = 'loading-page';
    updateUi();
    try {
      const data = await callBroker('open', {});
      const committed = await commitPage(data, { back: false });
      sendToChild({ type: 'page', pageId: committed.model.pageId, model: committed.model });
      shell.state = 'rendering';
      shell.lastAction = { action: 'open', host: data.upstream.host, path: data.upstream.path };
      updateUi();
    } catch (err) {
      shell.state = 'error';
      shell.lastError = { action: 'open', error: safeErrorCode(err) };
      updateUi();
    }
  }

  async function goBack() {
    if (shell.history.length <= 1 || shell.state !== 'rendering') return false;
    const target = shell.history[shell.history.length - 2];
    shell.state = 'loading-page';
    updateUi();
    try {
      const data = await callBroker('navigate', { url: target });
      const committed = await commitPage(data, { back: true });
      sendToChild({ type: 'page', pageId: committed.model.pageId, model: committed.model });
      shell.state = 'rendering';
      shell.counters.actionsAllowed += 1;
      shell.lastAction = { action: 'back', host: data.upstream.host, path: data.upstream.path };
      updateUi();
      return true;
    } catch (err) {
      shell.state = 'rendering';
      shell.lastError = { action: 'back', error: safeErrorCode(err) };
      updateUi();
      return false;
    }
  }

  function rejectAction(id, action, error, extraCounter) {
    shell.counters.actionsRejected += 1;
    if (extraCounter) shell.counters[extraCounter] += 1;
    shell.lastError = { id: typeof id === 'string' && SAFE_ACTION_ID.test(id) ? id : null, action: typeof action === 'string' && SAFE_ACTION.test(action) ? action : 'invalid', error };
    if (typeof id === 'string' && SAFE_ACTION_ID.test(id) && shell.port) {
      shell.port.postMessage({ type: 'action-result', id, ok: false, action: typeof action === 'string' && SAFE_ACTION.test(action) ? action : 'unknown', error });
    }
    updateUi();
  }

  async function handleAction(message) {
    const id = message.id;
    const action = message.action;
    const payload = message.payload === undefined ? {} : message.payload;
    const raw = safeJson({ id, action, payload });
    if (!raw) return rejectAction(id, action, 'invalid_message', 'invalidMessages');
    if (raw.length > MAX.messageJson) return rejectAction(id, action, 'payload_too_large', 'oversized');
    if (typeof id !== 'string' || !SAFE_ACTION_ID.test(id)) return rejectAction(null, action, 'invalid_id', 'invalidMessages');
    if (typeof action !== 'string' || !SAFE_ACTION.test(action)) return rejectAction(id, action, 'invalid_action', 'invalidMessages');
    if (!isPlainObject(payload) || Object.keys(payload).length > MAX.payloadKeys) return rejectAction(id, action, 'invalid_payload', 'invalidMessages');

    if (action === 'navigate') {
      const keys = Object.keys(payload);
      if (keys.length !== 1 || keys[0] !== 'linkId' || typeof payload.linkId !== 'string' || !SAFE_LINK.test(payload.linkId)) {
        return rejectAction(id, action, 'link_not_allowed');
      }
      const link = shell.links.get(payload.linkId);
      if (!link) return rejectAction(id, action, 'link_not_allowed');
      shell.state = 'loading-page';
      updateUi();
      try {
        const data = await callBroker('navigate', { url: link.url });
        const committed = await commitPage(data, { back: false });
        shell.state = 'rendering';
        shell.counters.actionsAllowed += 1;
        shell.lastAction = { id, action, linkId: payload.linkId, host: data.upstream.host, path: data.upstream.path };
        shell.port.postMessage({ type: 'action-result', id, ok: true, action, data: { pageId: committed.model.pageId, model: committed.model } });
      } catch (err) {
        shell.state = 'rendering';
        rejectAction(id, action, safeErrorCode(err));
      }
      updateUi();
      return;
    }

    if (action === 'submit-form') {
      const keys = Object.keys(payload);
      if (keys.length !== 2 || !keys.includes('formId') || !keys.includes('values')) return rejectAction(id, action, 'invalid_payload', 'invalidMessages');
      const formId = payload.formId;
      if (typeof formId !== 'string' || !SAFE_FORM.test(formId) || !shell.forms.has(formId)) {
        shell.counters.formsRejected += 1;
        return rejectAction(id, action, 'form_not_allowed');
      }
      const spec = shell.forms.get(formId);
      const values = payload.values;
      if (!isPlainObject(values) || Object.keys(values).length > MAX.payloadKeys) {
        shell.counters.formsRejected += 1;
        return rejectAction(id, action, 'invalid_values', 'invalidMessages');
      }
      const clean = {};
      let total = 0;
      for (const key of Object.keys(values)) {
        if (!Object.prototype.hasOwnProperty.call(spec.schema, key)) {
          shell.counters.formsRejected += 1;
          return rejectAction(id, action, 'field_not_allowed');
        }
        const val = values[key];
        if (typeof val !== 'string') { shell.counters.formsRejected += 1; return rejectAction(id, action, 'field_invalid'); }
        if (val.length > spec.schema[key].max || val.length > MAX.formValue) { shell.counters.formsRejected += 1; return rejectAction(id, action, 'field_too_long'); }
        if (!SAFE_TEXT_VALUE.test(val)) { shell.counters.formsRejected += 1; return rejectAction(id, action, 'field_invalid'); }
        if (spec.schema[key].required && !val.trim()) { shell.counters.formsRejected += 1; return rejectAction(id, action, 'field_required'); }
        clean[key] = val;
        total += val.length;
      }
      for (const key of Object.keys(spec.schema)) {
        if (spec.schema[key].required && !Object.prototype.hasOwnProperty.call(clean, key)) {
          shell.counters.formsRejected += 1;
          return rejectAction(id, action, 'field_required');
        }
      }
      if (total > MAX.formTotal) { shell.counters.formsRejected += 1; return rejectAction(id, action, 'payload_too_large', 'oversized'); }
      const allValues = Object.assign({}, spec.hiddenDefaults, clean);
      shell.state = 'loading-page';
      updateUi();
      try {
        const data = await callBroker('submit-form', { url: spec.actionUrl, method: 'get', values: allValues });
        const committed = await commitPage(data, { back: false });
        shell.formSequence += 1;
        const summary = 'GET 表单已由真实 broker 提交；HTTP ' + data.status + '；路径 ' + data.upstream.path + '；输入回显匹配：' + (data.form && data.form.inputEchoMatched ? '是' : '否');
        shell.lastSubmission = {
          formId,
          method: 'GET',
          queryFields: data.form ? data.form.queryFields : Object.keys(allValues).sort(),
          inputEchoMatched: !!(data.form && data.form.inputEchoMatched),
          status: data.status,
          host: data.upstream.host,
          path: data.upstream.path,
          summary
        };
        if (el.form) el.form.textContent = 'GET submitted · echo=' + (shell.lastSubmission.inputEchoMatched ? 'matched' : 'missing');
        if (el.card) el.card.dataset.form = 'submitted:echo=' + (shell.lastSubmission.inputEchoMatched ? 'true' : 'false');
        shell.counters.formsAccepted += 1;
        shell.counters.actionsAllowed += 1;
        shell.state = 'rendering';
        shell.lastAction = { id, action, formId, host: data.upstream.host, path: data.upstream.path };
        shell.port.postMessage({ type: 'action-result', id, ok: true, action, data: { formId, result: { summary }, page: { pageId: committed.model.pageId, model: committed.model } } });
      } catch (err) {
        shell.state = 'rendering';
        shell.counters.formsRejected += 1;
        rejectAction(id, action, safeErrorCode(err));
      }
      updateUi();
      return;
    }

    if (action === 'resource-request') {
      const keys = Object.keys(payload);
      if (keys.length !== 1 || keys[0] !== 'resourceId' || typeof payload.resourceId !== 'string' || !SAFE_RESOURCE.test(payload.resourceId)) {
        shell.counters.resourcesRejected += 1;
        return rejectAction(id, action, 'resource_not_allowed');
      }
      const res = shell.resources.get(payload.resourceId);
      if (!res) {
        shell.counters.resourcesRejected += 1;
        return rejectAction(id, action, 'resource_not_allowed');
      }
      try {
        const data = await callBroker('resource', { url: res.url });
        if (!data || typeof data.base64 !== 'string' || data.base64.length === 0 || data.base64.length > 900000 || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(data.mime)) {
          shell.counters.resourcesRejected += 1;
          return rejectAction(id, action, 'resource_rejected');
        }
        shell.counters.resourcesAllowed += 1;
        shell.counters.actionsAllowed += 1;
        shell.lastResource = {
          resourceId: payload.resourceId,
          host: data.upstream.host,
          path: data.upstream.path,
          status: data.status,
          bytes: data.bytes,
          mime: data.mime,
          resourcePath: res.path
        };
        if (el.resource) el.resource.textContent = '#' + payload.resourceId + ' ' + data.bytes + 'B ' + data.mime + ' · ' + data.upstream.host;
        if (el.card) el.card.dataset.resource = 'granted:' + data.bytes + ':' + data.mime + ':' + data.upstream.host;
        shell.lastAction = { id, action, resourceId: payload.resourceId, host: data.upstream.host, path: data.upstream.path };
        shell.port.postMessage({
          type: 'action-result', id, ok: true, action,
          data: { resourceId: payload.resourceId, mime: data.mime, base64: data.base64 }
        });
      } catch (err) {
        shell.counters.resourcesRejected += 1;
        rejectAction(id, action, safeErrorCode(err));
      }
      updateUi();
      return;
    }

    rejectAction(id, action, 'unknown_action');
  }

  function handlePortMessage(message) {
    shell.counters.messages += 1;
    if (!isPlainObject(message)) {
      shell.counters.invalidMessages += 1;
      shell.counters.actionsRejected += 1;
      return;
    }
    const type = message.type;
    if (type === 'broker-ready') {
      if (shell.bound) { shell.counters.unknownMessages += 1; updateUi(); return; }
      shell.bound = true;
      shell.childReady = true;
      shell.handshake.frameBound = true;
      shell.state = 'loading-page';
      loadInitial();
      updateUi();
      return;
    }
    if (type === 'diagnostics') {
      const text = safeJson(message.data);
      if (!text || text.length > MAX.diagnosticsJson) { shell.counters.invalidMessages += 1; updateUi(); return; }
      shell.childDiagnostics = sanitizeDiagnostics(message.data);
      updateUi();
      return;
    }
    if (type === 'action') {
      handleAction(message);
      return;
    }
    shell.counters.unknownMessages += 1;
    shell.lastError = { error: 'unknown_message_type' };
    updateUi();
  }

  function sanitizeDiagnostics(raw) {
    if (!isPlainObject(raw)) return { invalid: true };
    const out = {};
    for (const key of Object.keys(raw).slice(0, 40)) {
      if (!/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(key)) continue;
      const value = raw[key];
      if (typeof value === 'string') out[key] = value.slice(0, 160);
      else if (typeof value === 'number' || typeof value === 'boolean' || value === null) out[key] = value;
      else if (Array.isArray(value)) out[key] = value.slice(0, 12).map((item) => (isPlainObject(item) ? cloneSmall(item) : clonePrimitive(item, 100)));
      else if (isPlainObject(value)) out[key] = cloneSmall(value);
    }
    return out;
  }
  function cloneSmall(obj) {
    const small = {};
    for (const key of Object.keys(obj).slice(0, 16)) {
      const v = clonePrimitive(obj[key], 120);
      if (v !== undefined) small[key] = v;
    }
    return small;
  }

  /* Child runtime. Runs inside the opaque sandbox iframe with nonce CSP. */
  function childRuntime() {
    'use strict';
    const root = document.getElementById('lwt-preview-root');
    const pageStyle = document.getElementById('lwt-preview-page-style');
    const MAX_NODES = 320;
    const SAFE_PAGE = /^page-\d{1,5}$/;
    const SAFE_LINK = /^l-\d{1,4}$/;
    const SAFE_RESOURCE = /^r-\d{1,4}$/;
    const SAFE_FORM = /^f-\d{1,3}$/;
    const SAFE_FIELD = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
    const SAFE_BASE64 = /^[A-Za-z0-9+/=]{1,900000}$/;
    const CHILD_TAGS = new Set([
      'main', 'header', 'section', 'article', 'h1', 'h2', 'h3', 'h4', 'p', 'ul', 'ol', 'li',
      'table', 'thead', 'tbody', 'tr', 'th', 'td', 'strong', 'em', 'b', 'i', 'code', 'pre',
      'blockquote', 'div', 'span', 'a', 'form', 'label', 'input', 'textarea', 'button', 'img',
      'output', 'br', 'hr', 'sup', 'sub', 'figure', 'figcaption', 'dl', 'dt', 'dd'
    ]);
    const MIME_OK = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
    const state = {
      port: null,
      seq: 0,
      pending: new Map(),
      pageId: null,
      pageTitle: null,
      renderedNodes: 0,
      modelRejections: 0,
      formResultText: '',
      resources: {},
      violations: [],
      diagnostics: null,
      messagesFromParent: 0,
      invalidParentMessages: 0,
      lastActionError: null
    };

    window.addEventListener('securitypolicyviolation', (event) => {
      if (state.violations.length >= 12) return;
      let blocked = String(event.blockedURI || '');
      try {
        if (/^https?:\/\//i.test(blocked)) blocked = new URL(blocked).pathname;
      } catch (_) {}
      state.violations.push({
        directive: String(event.effectiveDirective || event.violatedDirective || ''),
        blocked: blocked.slice(0, 80),
        disposition: String(event.disposition || '')
      });
    });

    function isPlainObject(value) { return !!value && Object.prototype.toString.call(value) === '[object Object]'; }
    function errorName(err) { return err && err.name ? String(err.name) : 'Error'; }
    function attemptSync(fn) {
      try {
        const value = fn();
        return { outcome: 'allowed', type: typeof value, value: typeof value === 'string' ? value.slice(0, 60) : undefined };
      } catch (err) {
        return { outcome: 'denied', errorName: errorName(err) };
      }
    }
    async function attemptAsync(fn) {
      try {
        const value = await fn();
        return { outcome: 'allowed', type: typeof value };
      } catch (err) {
        return { outcome: 'denied', errorName: errorName(err) };
      }
    }
    function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
    function postRaw(message) {
      if (!state.port) return false;
      try { state.port.postMessage(message); return true; } catch (_) { return false; }
    }
    function request(action, payload) {
      return new Promise((resolve, reject) => {
        if (!state.port) { reject(new Error('no_port')); return; }
        const id = 'a-' + (++state.seq);
        const timer = setTimeout(() => { state.pending.delete(id); reject(new Error('broker_timeout')); }, 8000);
        state.pending.set(id, { resolve, reject, timer, action });
        state.port.postMessage({ type: 'action', id, action, payload: payload || {} });
      });
    }
    function handleParentMessage(message) {
      state.messagesFromParent += 1;
      if (!isPlainObject(message)) { state.invalidParentMessages += 1; return; }
      if (message.type === 'page') {
        if (typeof message.pageId === 'string' && SAFE_PAGE.test(message.pageId) && isPlainObject(message.model)) renderModel(message.model);
        else state.invalidParentMessages += 1;
        return;
      }
      if (message.type === 'action-result') {
        if (typeof message.id !== 'string' || !state.pending.has(message.id)) { state.invalidParentMessages += 1; return; }
        const pending = state.pending.get(message.id);
        clearTimeout(pending.timer);
        state.pending.delete(message.id);
        if (message.ok !== true) {
          state.lastActionError = typeof message.error === 'string' ? message.error.slice(0, 48) : 'broker_error';
          pending.reject(new Error(state.lastActionError));
          return;
        }
        pending.resolve(message.data);
        return;
      }
      state.invalidParentMessages += 1;
    }
    function makeEl(tag, attrs, children) {
      if (!CHILD_TAGS.has(tag)) { state.modelRejections += 1; return null; }
      const node = document.createElement(tag);
      for (const key of Object.keys(attrs || {}).slice(0, 12)) {
        const value = attrs[key];
        if (value === undefined || value === null) continue;
        if (key === 'class') {
          if (typeof value === 'string' && /^[a-z0-9 _-]{1,60}$/.test(value)) node.className = value;
          else state.modelRejections += 1;
        } else if (tag === 'input') {
          if (key === 'type') { if (['text', 'search', 'email'].includes(value)) node.setAttribute('type', value); else state.modelRejections += 1; }
          else if (key === 'name') { if (typeof value === 'string' && SAFE_FIELD.test(value)) node.setAttribute('name', value); else state.modelRejections += 1; }
          else if (key === 'placeholder') { if (typeof value === 'string') node.setAttribute('placeholder', value.slice(0, 80)); }
          else if (key === 'maxlength') { if (/^\d{1,3}$/.test(String(value))) node.setAttribute('maxlength', String(value)); }
          else if (key === 'required') { if (value === true) node.setAttribute('required', ''); }
          else state.modelRejections += 1;
        } else if (tag === 'textarea') {
          if (key === 'name') { if (typeof value === 'string' && SAFE_FIELD.test(value)) node.setAttribute('name', value); else state.modelRejections += 1; }
          else if (key === 'placeholder') { if (typeof value === 'string') node.setAttribute('placeholder', value.slice(0, 80)); }
          else if (key === 'maxlength') { if (/^\d{1,3}$/.test(String(value))) node.setAttribute('maxlength', String(value)); }
          else if (key === 'rows') { node.setAttribute('rows', String(value).slice(0, 2)); }
          else state.modelRejections += 1;
        } else if (tag === 'button') {
          if (key === 'type') { if (value === 'submit') node.setAttribute('type', 'submit'); else state.modelRejections += 1; }
          else if (key === 'class') { node.className = String(value).slice(0, 60); }
          else state.modelRejections += 1;
        } else if (key === 'class') {
          if (typeof value === 'string' && /^[a-z0-9 _-]{1,60}$/.test(value)) node.className = value;
        } else if (key === 'data-result') {
          if (typeof value === 'string') node.setAttribute('data-result', value.slice(0, 40));
        } else if (key === 'for') {
          if (typeof value === 'string') node.setAttribute('for', value.slice(0, 60));
        } else {
          state.modelRejections += 1;
        }
      }
      for (const child of children || []) addChild(node, child);
      return node;
    }
    function addChild(parent, node) {
      if (!node || typeof node !== 'object') return;
      if (node.t === 'text') {
        if (typeof node.text === 'string') parent.appendChild(document.createTextNode(node.text));
        return;
      }
      if (node.t === 'img') {
        const attrs = node.attrs || {};
        const resourceId = attrs.resourceId;
        if (typeof resourceId !== 'string' || !SAFE_RESOURCE.test(resourceId)) { state.modelRejections += 1; return; }
        const img = document.createElement('img');
        if (typeof attrs.alt === 'string') img.alt = attrs.alt.slice(0, 120);
        if (typeof attrs.width === 'number' && attrs.width > 0) img.width = attrs.width;
        if (typeof attrs.height === 'number' && attrs.height > 0) img.height = attrs.height;
        if (typeof attrs.class === 'string' && /^[a-z0-9 _-]{1,60}$/.test(attrs.class)) img.className = attrs.class;
        img.dataset.resource = resourceId;
        img.dataset.state = 'pending';
        parent.appendChild(img);
        loadResource(img, resourceId);
        return;
      }
      if (node.t === 'a') {
        const linkId = node.linkId;
        if (typeof linkId !== 'string' || !SAFE_LINK.test(linkId)) { state.modelRejections += 1; return; }
        const a = document.createElement('a');
        a.setAttribute('role', 'link');
        a.tabIndex = 0;
        a.dataset.link = linkId;
        if (node.attrs && typeof node.attrs.class === 'string' && /^[a-z0-9 _-]{1,60}$/.test(node.attrs.class)) a.className = node.attrs.class;
        for (const child of node.children || []) addChild(a, child);
        const go = (event) => {
          event.preventDefault();
          if (a.dataset.busy === '1') return;
          a.dataset.busy = '1';
          navigateTo(linkId).finally(() => { delete a.dataset.busy; });
        };
        a.addEventListener('click', go);
        a.addEventListener('keydown', (event) => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); go(event); }
        });
        parent.appendChild(a);
        return;
      }
      if (node.t === 'form') {
        const formId = node.formId;
        if (typeof formId !== 'string' || !SAFE_FORM.test(formId)) { state.modelRejections += 1; return; }
        const form = document.createElement('form');
        form.dataset.form = formId;
        if (node.attrs && typeof node.attrs.class === 'string' && /^[a-z0-9 _-]{1,60}$/.test(node.attrs.class)) form.className = node.attrs.class;
        for (const child of node.children || []) addChild(form, child);
        form.addEventListener('submit', (event) => {
          event.preventDefault();
          submitForm(form, formId);
        });
        parent.appendChild(form);
        return;
      }
      if (node.t === 'el') {
        const childEl = makeEl(node.tag, node.attrs, node.children);
        if (childEl) parent.appendChild(childEl);
        return;
      }
      state.modelRejections += 1;
    }
    function countNodes(list) {
      let n = 0;
      for (const node of list || []) {
        n += 1;
        if (node && Array.isArray(node.children)) n += countNodes(node.children);
      }
      return n;
    }
    function renderModel(model) {
      state.messagesFromParent += 1;
      if (!isPlainObject(model) || typeof model.pageId !== 'string' || !SAFE_PAGE.test(model.pageId) || typeof model.title !== 'string' || !Array.isArray(model.nodes)) {
        state.modelRejections += 1;
        return;
      }
      root.textContent = '';
      state.pageId = model.pageId;
      state.pageTitle = model.title.slice(0, 120);
      document.title = state.pageTitle;
      let css = typeof model.css === 'string' ? model.css.slice(0, 12000) : '';
      if (/url\s*\(|@import|expression\s*\(|javascript:/i.test(css)) { state.modelRejections += 1; css = ''; }
      pageStyle.textContent = css;
      state.renderedNodes = 0;
      for (const node of model.nodes.slice(0, MAX_NODES)) addChild(root, node);
      state.renderedNodes = Math.min(countNodes(model.nodes), MAX_NODES);
      state.scriptsInDom = document.querySelectorAll('script').length;
    }
    async function navigateTo(linkId) {
      if (!SAFE_LINK.test(linkId)) return;
      try {
        const data = await request('navigate', { linkId });
        if (isPlainObject(data) && typeof data.pageId === 'string' && isPlainObject(data.model)) renderModel(data.model);
        else state.modelRejections += 1;
      } catch (err) {
        state.lastActionError = errorName(err);
      }
    }
    async function submitForm(form, formId) {
      const values = {};
      const fields = form.querySelectorAll('input[name], textarea[name]');
      if (fields.length > 4) { state.lastActionError = 'too_many_fields'; return; }
      for (const field of Array.from(fields)) {
        const name = field.getAttribute('name') || '';
        if (!SAFE_FIELD.test(name)) continue;
        const val = String(field.value || '');
        if (val.length > 120) { state.lastActionError = 'field_too_long'; return; }
        values[name] = val;
      }
      try {
        const data = await request('submit-form', { formId, values });
        if (!isPlainObject(data) || data.formId !== formId || !isPlainObject(data.result) || typeof data.result.summary !== 'string') {
          state.modelRejections += 1;
          return;
        }
        if (isPlainObject(data.page) && isPlainObject(data.page.model)) renderModel(data.page.model);
        state.formResultText = data.result.summary.slice(0, 500);
      } catch (err) {
        state.lastActionError = errorName(err);
      }
    }
    async function loadResource(img, resourceId) {
      try {
        const data = await request('resource-request', { resourceId });
        if (!isPlainObject(data) || data.resourceId !== resourceId || !MIME_OK.has(data.mime) || typeof data.base64 !== 'string' || !SAFE_BASE64.test(data.base64)) {
          img.dataset.state = 'rejected';
          state.modelRejections += 1;
          return;
        }
        img.addEventListener('load', () => {
          img.dataset.state = 'loaded';
          img.dataset.loaded = '1';
          state.resources[resourceId] = { loaded: true, naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight, mime: data.mime, base64Bytes: data.base64.length };
        }, { once: true });
        img.addEventListener('error', () => {
          img.dataset.state = 'error';
          img.dataset.loaded = '0';
          state.resources[resourceId] = { loaded: false };
        }, { once: true });
        img.src = 'data:' + data.mime + ';base64,' + data.base64;
      } catch (err) {
        img.dataset.state = 'rejected';
        state.resources[resourceId] = { loaded: false, error: errorName(err) };
      }
    }
    async function runNegativeControls() {
      const result = {
        windowOrigin: String(window.origin),
        locationOrigin: String(location.origin),
        topIsSelf: window.top === window,
        sandboxed: true,
        brokerBindingOwn: attemptSync(() => typeof window.__lwtRealBroker),
        brokerBindingCall: null,
        brokerBindingParent: attemptSync(() => typeof window.parent.__lwtRealBroker),
        cookieRead: attemptSync(() => document.cookie),
        cookieWrite: attemptSync(() => { document.cookie = 'lwt_poc_denied=1; path=/'; return document.cookie; }),
        localStorageAccess: attemptSync(() => localStorage.setItem('lwt_poc', '1')),
        sessionStorageAccess: attemptSync(() => sessionStorage.setItem('lwt_poc', '1')),
        parentDocumentAccess: attemptSync(() => window.parent.document.title),
        parentLocationAccess: attemptSync(() => window.parent.location.href),
        serviceWorker: typeof navigator.serviceWorker === 'undefined' ? { outcome: 'unavailable' } : attemptSync(() => navigator.serviceWorker.controller),
        fetchDenied: null,
        imageDenied: null,
        popupDenied: null
      };
      result.fetchDenied = await attemptAsync(async () => {
        const response = await fetch('/__lwt_poc_denied__/fetch', { method: 'GET', credentials: 'omit', cache: 'no-store' });
        return response.status;
      });
      result.imageDenied = await new Promise((resolve) => {
        const img = document.createElement('img');
        let settled = false;
        const done = (loaded) => { if (settled) return; settled = true; img.remove(); resolve({ loaded, outcome: loaded ? 'allowed' : 'denied' }); };
        img.addEventListener('load', () => done(true), { once: true });
        img.addEventListener('error', () => done(false), { once: true });
        img.src = '/__lwt_poc_denied__/image.png';
        document.body.appendChild(img);
        setTimeout(() => done(false), 800);
      });
      if (typeof window.__lwtRealBroker === 'function') {
        try {
          const resp = await window.__lwtRealBroker({ action: 'open' });
          result.brokerBindingCall = { returned: true, ok: !!(resp && resp.ok), error: resp && resp.error ? String(resp.error).slice(0, 40) : null };
        } catch (err) {
          result.brokerBindingCall = { returned: false, error: errorName(err) };
        }
      } else {
        result.brokerBindingCall = { returned: false, error: 'not_exposed' };
      }
      result.popupDenied = attemptSync(() => {
        const opened = window.open('/__lwt_poc_denied__/popup', '_blank');
        if (opened) { try { opened.close(); } catch (_) {} return 'opened'; }
        return 'blocked';
      });
      await delay(140);
      result.cspViolations = state.violations.slice(0, 12);
      result.scriptsInDom = document.querySelectorAll('script').length;
      result.portBound = !!state.port;
      return result;
    }

    window.addEventListener('message', function onWindowMessage(event) {
      if (event.source !== window.parent) return;
      if (!isPlainObject(event.data) || event.data.type !== 'lwt-preview-init') return;
      if (!event.ports || event.ports.length !== 1) return;
      window.removeEventListener('message', onWindowMessage);
      state.port = event.ports[0];
      state.port.onmessage = (portEvent) => handleParentMessage(portEvent.data);
      state.port.start();
      postRaw({ type: 'broker-ready' });
      runNegativeControls().then((diag) => {
        state.diagnostics = diag;
        postRaw({ type: 'diagnostics', data: diag });
      }).catch(() => {
        state.diagnostics = { error: 'negative_control_failed' };
        postRaw({ type: 'diagnostics', data: state.diagnostics });
      });
    });
    window.parent.postMessage({ type: 'lwt-preview-ready' }, '*');

    window.__LWT_REAL_PREVIEW_CHILD__ = {
      snapshot: function () {
        const text = String(root.textContent || '').replace(/\s+/g, ' ').trim();
        return {
          windowOrigin: String(window.origin),
          pageId: state.pageId,
          pageTitle: state.pageTitle,
          renderedNodes: state.renderedNodes,
          modelRejections: state.modelRejections,
          scriptsInDom: document.querySelectorAll('script').length,
          formResultText: state.formResultText,
          resources: state.resources,
          diagnostics: state.diagnostics,
          cspViolations: state.violations.slice(0, 12),
          invalidParentMessages: state.invalidParentMessages,
          messagesFromParent: state.messagesFromParent,
          lastActionError: state.lastActionError,
          textLength: text.length,
          textSample: text.slice(0, 500),
          rootText: text.slice(0, 6000)
        };
      },
      sendRaw: function (message) {
        return postRaw(message);
      }
    };
  }

  function destroy() {
    if (shell.cleanup.destroyed) return shell.cleanup;
    window.removeEventListener('message', sendWindowReadyListener);
    try { if (shell.port) shell.port.close(); shell.cleanup.portClosed = true; } catch (_) { shell.cleanup.portClosed = false; }
    try { if (shell.channel && shell.channel.port2) shell.channel.port2.close(); } catch (_) {}
    try {
      if (shell.iframe && shell.iframe.parentNode) shell.iframe.parentNode.removeChild(shell.iframe);
      shell.cleanup.iframeRemoved = !!(shell.iframe && !shell.iframe.parentNode);
    } catch (_) { shell.cleanup.iframeRemoved = false; }
    shell.bound = false;
    shell.state = 'destroyed';
    shell.cleanup.destroyed = true;
    updateUi();
    return shell.cleanup;
  }

  window.__LWT_REAL_PREVIEW__ = {
    snapshot: function () {
      const pathOnly = (() => { try { return new URL(shell.currentUrl).pathname; } catch (_) { return null; } })();
      return {
        state: shell.state,
        bound: shell.bound,
        childReady: shell.childReady,
        currentPage: shell.currentPage,
        currentTitle: shell.currentTitle,
        currentPath: pathOnly,
        historyLength: shell.history.length,
        parserReport: shell.parserReport,
        modelSafe: shell.modelSafe,
        modelSummary: shell.lastModelSummary,
        lastPageMeta: shell.lastPageMeta,
        counters: JSON.parse(JSON.stringify(shell.counters)),
        handshake: JSON.parse(JSON.stringify(shell.handshake)),
        lastSubmission: shell.lastSubmission,
        lastAction: shell.lastAction,
        lastResource: shell.lastResource,
        lastError: shell.lastError,
        childDiagnostics: shell.childDiagnostics,
        links: Array.from(shell.links.entries()).slice(0, 40).map(([id, value]) => ({ id, label: value.label, host: value.host, path: value.path })),
        resources: Array.from(shell.resources.entries()).slice(0, 20).map(([id, value]) => ({ id, host: value.host, path: value.path })),
        forms: Array.from(shell.forms.entries()).map(([id, value]) => ({ id, method: value.method, path: new URL(value.actionUrl).pathname, fields: Object.keys(value.schema), hiddenFields: Object.keys(value.hiddenDefaults).sort() })),
        cleanup: shell.cleanup
      };
    },
    destroy: destroy
  };

  startPreview();
}

function buildShellHtml(options) {
  const opts = options || {};
  const site = opts.site || SITE;
  const config = {
    site: {
      siteId: site.siteId,
      authority: site.authority,
      allowedResourceHosts: site.allowedResourceHosts,
      navigationPathPrefixes: site.navigationPathPrefixes,
      resourcePathPrefixes: site.resourcePathPrefixes,
      contentSelectors: site.contentSelectors || []
    }
  };
  const configJson = JSON.stringify(config)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  const runtimeSource = shellRuntime.toString();
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<link rel="icon" href="data:,">
<title>LWT 真实白名单网站交互预览 PoC</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; background: #0b1220; color: #e2e8f0; font-family: "Segoe UI", system-ui, sans-serif; }
  #poc-shell { max-width: 1440px; margin: 0 auto; padding: 16px 20px 26px; }
  .poc-top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 8px; }
  .poc-top strong { font-size: 17px; }
  .tag { display: inline-block; margin-right: 8px; padding: 3px 8px; border-radius: 999px; background: #1d4ed8; color: #ffffff; font-size: 11px; font-weight: 700; letter-spacing: 0.6px; }
  .mode { padding: 4px 9px; border-radius: 6px; background: #172554; color: #bfdbfe; font-size: 11px; font-weight: 600; letter-spacing: 0.4px; border: 1px solid #1e40af; }
  .poc-note { margin: 0 0 12px; padding: 8px 10px; border-radius: 8px; background: #111c33; border: 1px solid #1e3a5f; color: #cbd5e1; font-size: 12px; line-height: 1.5; }
  .poc-layout { display: grid; grid-template-columns: minmax(0, 960px) minmax(280px, 1fr); gap: 16px; align-items: start; }
  @media (max-width: 1120px) { .poc-layout { grid-template-columns: 1fr; } }
  #preview-card { border-radius: 14px; overflow: hidden; background: #ffffff; border: 1px solid #334155; box-shadow: 0 10px 30px rgba(0, 0, 0, 0.35); }
  .preview-head { display: flex; align-items: center; gap: 8px; padding: 8px 12px; background: #111827; color: #cbd5e1; font-size: 11px; font-weight: 700; letter-spacing: 0.6px; border-bottom: 1px solid #334155; }
  .preview-head #preview-label { flex: 1 1 auto; }
  #preview-back { padding: 4px 10px; border: 1px solid #475569; border-radius: 6px; background: #1e293b; color: #e2e8f0; font: inherit; font-size: 11px; cursor: pointer; }
  #preview-back:disabled { opacity: 0.45; cursor: default; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: #34d399; display: inline-block; }
  .status-strip { display: flex; flex-wrap: wrap; gap: 6px 14px; padding: 6px 12px; background: #f1f5f9; color: #334155; font-size: 11px; border-bottom: 1px solid #cbd5e1; }
  .status-strip b, .status-strip code { color: #0f172a; font-weight: 600; }
  #preview-host { background: #ffffff; }
  .poc-diag { border-radius: 14px; background: #0f172a; border: 1px solid #334155; padding: 12px; }
  .poc-diag h2 { margin: 0 0 8px; font-size: 13px; color: #93c5fd; }
  .diag-line { font-size: 11px; color: #cbd5e1; margin-bottom: 8px; word-break: break-word; }
  .poc-diag pre { margin: 0 0 8px; padding: 8px; border-radius: 8px; background: #0b1220; color: #94a3b8; font-size: 10px; line-height: 1.45; white-space: pre-wrap; word-break: break-word; max-height: 220px; overflow: auto; }
</style>
</head>
<body>
<div id="poc-shell">
  <header class="poc-top">
    <div><span class="tag">LWT REAL-SITE POC</span><strong>真实白名单网站交互预览（本地外壳 + 真实 Node broker）</strong></div>
    <span class="mode" id="shell-mode">BROWSER-LOCAL OVERLAY · REAL EGRESSGUARD + SESSIONMANAGER · REAL PUBLIC SITE</span>
  </header>
  <p class="poc-note">可信外壳仅由一次性隔离浏览器上下文中的精确插件 URL 路由覆盖加载；真实 LWT 只用于登录与一次未拦截只读读取。页面 HTML、链接、图片与 GET 表单响应均来自真实 Node broker 经真实插件 EgressGuard/SessionManager 获取的公网内容，绝不模拟上游；子帧为不透明 sandbox 与严格 CSP。</p>
  <div class="poc-layout">
    <section id="preview-card" aria-label="Real public site preview" data-upstream="" data-path="" data-http="" data-session="" data-resource="" data-form="">
      <div class="preview-head"><span class="dot"></span><span id="preview-label">REAL PUBLIC SITE PREVIEW · OPAQUE SANDBOX</span><button id="preview-back" type="button" disabled>← 返回</button></div>
      <div class="status-strip">
        <span>上游: <b id="status-upstream">-</b></span>
        <span>路径: <code id="status-path">-</code></span>
        <span>HTTP: <b id="status-http">-</b></span>
        <span>会话: <b id="status-session">-</b></span>
        <span>资源: <b id="status-resource">-</b></span>
        <span>表单: <b id="status-form">-</b></span>
      </div>
      <div id="preview-host"></div>
    </section>
    <aside class="poc-diag" aria-label="Local diagnostics">
      <h2>证据摘要（仅本地）</h2>
      <div id="diag-phase" class="diag-line">初始化…</div>
      <pre id="diag-parser"></pre>
      <pre id="diag-broker"></pre>
      <pre id="diag-child"></pre>
    </aside>
  </div>
</div>
<script>(${runtimeSource})(${configJson});</script>
</body>
</html>`;
}

module.exports = {
  SITE,
  ALLOWED_SITES,
  LIMITS,
  PLUGIN_ASSET_PATH,
  EgressGuard,
  SessionManager,
  RealPreviewBroker,
  validateTarget,
  resolveRedirectTarget,
  readBoundedStream,
  detectImageMime,
  buildShellHtml
};
