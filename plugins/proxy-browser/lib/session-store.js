'use strict';

/**
 * Proxy Browser session state machine, one-time tickets, encrypted persistent
 * vault, ephemeral storage, idle reaper and redacted diagnostics ring buffer.
 *
 * Storage layout (inside plugin volume):
 *   run/ephemeral/<sessionId>/            ephemeral session dir (deleted on close)
 *   storage/sessions/<siteId>/state.enc   AES-256-GCM encrypted cookie/localStorage
 *
 * Diagnostics never store cookie values, Authorization values or query strings.
 *
 * @module proxy-browser/session-store
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SESSION_STATES = Object.freeze([
  'requested',
  'starting',
  'ready',
  'switching',
  'closing',
  'closed',
  'rejected',
  'failed'
]);

const ACTIVE_STATES = new Set(['requested', 'starting', 'ready', 'switching']);

const ALLOWED_TRANSITIONS = Object.freeze({
  requested: new Set(['starting', 'rejected', 'closing']),
  starting: new Set(['ready', 'failed', 'closing']),
  ready: new Set(['switching', 'closing']),
  switching: new Set(['ready', 'closing']),
  failed: new Set(['closing']),
  closing: new Set(['closed']),
  rejected: new Set([]),
  closed: new Set([])
});

class SessionError extends Error {
  constructor(code, status, message, details) {
    super(message || code);
    this.name = 'SessionError';
    this.code = code;
    this.status = status || 400;
    this.details = details || {};
  }
}

function sanitizeSegment(value, label) {
  const raw = String(value || '').trim();
  if (!raw || raw.length > 96 || raw.includes('..') || !/^[A-Za-z0-9._-]+$/.test(raw)) {
    throw new SessionError('invalid_identifier', 400, `${label || 'identifier'} is invalid`);
  }
  return raw;
}

function toIso(ms) {
  return new Date(ms).toISOString();
}

function writeFileAtomic(file, data, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, data, { encoding: typeof data === 'string' ? 'utf8' : undefined, mode: mode || 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, mode || 0o600); } catch { /* best effort on non-POSIX */ }
}

function safeRemoveDir(root, dir) {
  const resolvedRoot = path.resolve(root);
  const resolvedDir = path.resolve(dir);
  if (resolvedDir === resolvedRoot || !resolvedDir.startsWith(resolvedRoot + path.sep)) return false;
  fs.rmSync(resolvedDir, { recursive: true, force: true });
  return true;
}

/* -------------------------------------------------------------------------- */
/* TicketStore                                                                */
/* -------------------------------------------------------------------------- */

class TicketStore {
  constructor(opts) {
    const options = opts || {};
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : 30000;
    this.maxTickets = Number.isFinite(options.maxTickets) && options.maxTickets > 0 ? options.maxTickets : 4096;
    this.tickets = new Map();
  }

  purgeExpired() {
    const now = this.now();
    let removed = 0;
    for (const [key, record] of this.tickets) {
      if (record.expiresAtMs <= now) {
        this.tickets.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  /**
   * Issue a one-time ticket bound to a session. Returns an opaque random token.
   */
  issue(params) {
    const input = params || {};
    if (typeof input.sessionId !== 'string' || !input.sessionId) {
      throw new SessionError('invalid_ticket_request', 400, 'sessionId is required');
    }
    this.purgeExpired();
    if (this.tickets.size >= this.maxTickets) {
      // Drop the oldest ticket so memory stays bounded.
      const oldest = this.tickets.keys().next().value;
      if (oldest !== undefined) this.tickets.delete(oldest);
    }
    const now = this.now();
    const ttl = Number.isFinite(input.ttlMs) && input.ttlMs > 0 ? input.ttlMs : this.ttlMs;
    const ticket = crypto.randomBytes(32).toString('base64url');
    const record = {
      ticket,
      sessionId: input.sessionId,
      audience: typeof input.audience === 'string' && input.audience ? input.audience : 'data',
      createdAtMs: now,
      expiresAtMs: now + ttl,
      used: false
    };
    this.tickets.set(ticket, record);
    return ticket;
  }

  /**
   * Atomically redeem a ticket. A ticket can succeed at most once; the entry is
   * deleted synchronously before any caller resumes.
   */
  redeem(ticket, audience) {
    if (typeof ticket !== 'string' || !ticket) return null;
    const record = this.tickets.get(ticket);
    if (!record) return null;
    if (record.used) {
      this.tickets.delete(ticket);
      return null;
    }
    if (audience && record.audience && record.audience !== audience) return null;
    if (record.expiresAtMs <= this.now()) {
      this.tickets.delete(ticket);
      return null;
    }
    record.used = true;
    this.tickets.delete(ticket);
    return { ...record };
  }

  peek(ticket) {
    if (typeof ticket !== 'string' || !ticket) return null;
    const record = this.tickets.get(ticket);
    if (!record || record.expiresAtMs <= this.now()) return null;
    return { ...record };
  }

  size() {
    this.purgeExpired();
    return this.tickets.size;
  }

  clear() {
    this.tickets.clear();
  }
}

/* -------------------------------------------------------------------------- */
/* Diagnostics redaction                                                      */
/* -------------------------------------------------------------------------- */

const SENSITIVE_KEY_RE = /authorization|cookie|token|secret|password|passwd|pwd|ticket|credential/i;

function redactText(value, maxLength) {
  if (value === null || value === undefined) return '';
  let text = String(value);
  // Strip query strings from URL-like values entirely.
  text = text.replace(/(https?:\/\/[^\s?#]+)\?[^\s#]*/gi, '$1?[REDACTED]');
  text = text.replace(/\?[^\s]*/g, '?[REDACTED]');
  // Redact sensitive query/key-value pairs.
  text = text.replace(/([?&][^=\s&]+)=([^&\s]*)/g, '$1=[REDACTED]');
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]');
  text = text.replace(/\b(authorization|cookie|set-cookie|token|secret|password|passwd|pwd|ticket)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]');
  if (text.length > (maxLength || 512)) text = `${text.slice(0, maxLength || 512)}...`;
  return text;
}

function sanitizePathForLog(target) {
  if (typeof target !== 'string') return '';
  let pathname = target;
  try {
    if (/^https?:\/\//i.test(target)) {
      pathname = new URL(target).pathname;
    } else {
      pathname = target.split('#')[0].split('?')[0];
    }
  } catch {
    pathname = target.split('#')[0].split('?')[0];
  }
  if (!pathname.startsWith('/')) pathname = `/${pathname}`;
  return pathname.length > 256 ? `${pathname.slice(0, 256)}...` : pathname;
}

const DIAGNOSTIC_ALLOWED_KEYS = new Set([
  'event', 'action', 'result', 'method', 'path', 'status', 'latencyMs',
  'siteId', 'sessionId', 'channel', 'reason', 'code', 'host', 'address',
  'port', 'engine', 'ticketId', 'targetSiteId'
]);

/**
 * Build a strictly whitelisted, redacted diagnostic entry.
 * Any unknown or sensitive field is dropped.
 */
function sanitizeDiagnostic(entry, nowFn) {
  const source = entry && typeof entry === 'object' ? entry : {};
  const out = {
    eventId: crypto.randomBytes(8).toString('hex'),
    at: toIso((typeof nowFn === 'function' ? nowFn() : Date.now()))
  };
  for (const key of Object.keys(source)) {
    if (!DIAGNOSTIC_ALLOWED_KEYS.has(key)) continue;
    const value = source[key];
    if (value === null || value === undefined) continue;
    if (key === 'path') {
      out.path = sanitizePathForLog(String(value));
    } else if (key === 'method') {
      const method = String(value).toUpperCase();
      out.method = /^[A-Z]{1,10}$/.test(method) ? method : 'OTHER';
    } else if (key === 'status' || key === 'port') {
      const num = Number(value);
      if (Number.isFinite(num)) out[key] = num;
    } else if (key === 'latencyMs') {
      const num = Number(value);
      if (Number.isFinite(num)) out.latencyMs = Math.max(0, Math.round(num));
    } else if (key === 'address') {
      out.address = redactText(value, 64);
    } else if (key === 'host') {
      out.host = redactText(value, 255);
    } else if (SENSITIVE_KEY_RE.test(key)) {
      out[key] = '[REDACTED]';
    } else {
      out[key] = redactText(value, 256);
    }
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Cookie helpers                                                             */
/* -------------------------------------------------------------------------- */

function parseSetCookie(header, requestUrl, nowMs) {
  if (typeof header !== 'string' || !header.trim()) return null;
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const segments = header.split(';');
  const first = segments.shift();
  const eq = first.indexOf('=');
  if (eq <= 0) return null;
  const name = first.slice(0, eq).trim();
  const value = first.slice(eq + 1).trim();
  if (!name || /[\s;,]/.test(name)) return null;
  if (name.toLowerCase() === 'lwt_token') return null;

  let requestHost = '';
  let requestPath = '/';
  let requestSecure = false;
  try {
    const url = new URL(requestUrl);
    requestHost = url.hostname.toLowerCase();
    requestPath = url.pathname || '/';
    requestSecure = url.protocol === 'https:';
  } catch { /* requestUrl may be absent */ }

  const cookie = {
    name,
    value,
    domain: requestHost,
    hostOnly: true,
    path: '/',
    expiresAtMs: null,
    httpOnly: false,
    secure: false,
    sameSite: ''
  };

  for (const segment of segments) {
    const idx = segment.indexOf('=');
    const attrName = (idx >= 0 ? segment.slice(0, idx) : segment).trim().toLowerCase();
    const attrValue = idx >= 0 ? segment.slice(idx + 1).trim() : '';
    if (attrName === 'domain' && attrValue) {
      const domain = attrValue.replace(/^\./, '').toLowerCase();
      if (requestHost && !(requestHost === domain || requestHost.endsWith(`.${domain}`))) {
        return null;
      }
      cookie.domain = domain;
      cookie.hostOnly = false;
    } else if (attrName === 'path' && attrValue) {
      cookie.path = attrValue.startsWith('/') ? attrValue : '/';
    } else if (attrName === 'max-age') {
      const seconds = Number.parseInt(attrValue, 10);
      if (Number.isFinite(seconds)) cookie.expiresAtMs = now + seconds * 1000;
    } else if (attrName === 'expires') {
      const parsed = Date.parse(attrValue);
      if (Number.isFinite(parsed) && cookie.expiresAtMs === null) cookie.expiresAtMs = parsed;
    } else if (attrName === 'secure') {
      cookie.secure = true;
    } else if (attrName === 'httponly') {
      cookie.httpOnly = true;
    } else if (attrName === 'samesite') {
      cookie.sameSite = attrValue;
    }
  }

  if (!cookie.path || !cookie.path.startsWith('/')) cookie.path = '/';
  if (!requestPath.startsWith(cookie.path) && segments.some((s) => s.trim().toLowerCase().startsWith('path='))) {
    // Set-Cookie path must be a prefix of the request path per RFC 6265.
    cookie.path = '/';
  }
  if (cookie.secure && !requestSecure && requestHost) {
    // Reject Secure cookies received over plain HTTP from upstream.
    return null;
  }
  return cookie;
}

function upsertCookie(cookies, cookie, now) {
  const index = cookies.findIndex((item) => item.name === cookie.name
    && String(item.domain).toLowerCase() === String(cookie.domain).toLowerCase()
    && item.path === cookie.path);
  const expired = cookie.expiresAtMs !== null && cookie.expiresAtMs <= now;
  if (expired) {
    if (index >= 0) cookies.splice(index, 1);
    return;
  }
  if (index >= 0) cookies[index] = cookie;
  else cookies.push(cookie);
}

function cookieMatchesUrl(cookie, targetUrl, now) {
  if (!cookie || cookie.name.toLowerCase() === 'lwt_token') return false;
  if (cookie.expiresAtMs !== null && cookie.expiresAtMs <= now) return false;
  let url;
  try {
    url = new URL(targetUrl);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  const domain = String(cookie.domain || '').toLowerCase();
  if (!domain) return false;
  const domainOk = cookie.hostOnly ? host === domain : (host === domain || host.endsWith(`.${domain}`));
  if (!domainOk) return false;
  const pathname = url.pathname || '/';
  const pathOk = cookie.path === '/' || pathname === cookie.path || pathname.startsWith(cookie.path.endsWith('/') ? cookie.path : `${cookie.path}/`);
  if (!pathOk) return false;
  if (cookie.secure && url.protocol !== 'https:') return false;
  return true;
}

function buildCookieHeader(cookies, targetUrl, now) {
  const matches = (Array.isArray(cookies) ? cookies : [])
    .filter((cookie) => cookieMatchesUrl(cookie, targetUrl, now))
    .sort((a, b) => String(b.path).length - String(a.path).length);
  return matches.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
}

/* -------------------------------------------------------------------------- */
/* SessionManager                                                             */
/* -------------------------------------------------------------------------- */

function resolveKey(value) {
  if (Buffer.isBuffer(value) && value.length === 32) return Buffer.from(value);
  if (typeof value === 'string' && value.trim()) {
    const trimmed = value.trim();
    try {
      if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
        const hex = Buffer.from(trimmed, 'hex');
        if (hex.length === 32) return hex;
      }
      const decoded = Buffer.from(trimmed, 'base64');
      if (decoded.length === 32) return decoded;
    } catch { /* fall through */ }
  }
  // Fallback keeps unit tests working; bridge always injects the persisted key.
  return crypto.randomBytes(32);
}

class SessionManager {
  constructor(opts) {
    const options = opts || {};
    const envVolume = process.env.PROXY_BROWSER_VOLUME_DIR || process.env.LWT_VOLUME_DIR || '';
    this.volumeDir = path.resolve(options.volumeDir || envVolume || path.join(__dirname, '..', 'storage'));
    this.ephemeralRoot = path.join(this.volumeDir, 'run', 'ephemeral');
    this.persistentRoot = path.join(this.volumeDir, 'storage', 'sessions');
    this.key = resolveKey(options.encryptionKey);
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.idleTimeoutMs = Number.isFinite(options.idleTimeoutMs)
      ? options.idleTimeoutMs
      : (Number.isFinite(options.idleTimeoutMinutes) ? options.idleTimeoutMinutes : 30) * 60000;
    this.maxSessions = Number.isFinite(options.maxSessions) && options.maxSessions > 0
      ? options.maxSessions
      : 3;
    this.maxRetainedSessions = Number.isFinite(options.maxRetainedSessions) && options.maxRetainedSessions > 0
      ? options.maxRetainedSessions
      : 200;
    this.diagnosticsLimit = Number.isFinite(options.diagnosticsLimit) && options.diagnosticsLimit > 0
      ? options.diagnosticsLimit
      : 200;
    this.tickets = new TicketStore({
      now: this.now,
      ttlMs: Number.isFinite(options.ticketTtlMs) ? options.ticketTtlMs : 30000
    });
    this.sessions = new Map();
    this.sessionStates = new Map();
    this.diagnostics = [];

    if (options.cleanupEphemeralOnStart !== false) {
      this.cleanupStaleEphemeral();
    }

    const sweepMs = options.idleSweepIntervalMs !== undefined
      ? options.idleSweepIntervalMs
      : 30000;
    this.sweepTimer = null;
    if (options.autoTimer !== false && Number.isFinite(sweepMs) && sweepMs > 0) {
      this.sweepTimer = setInterval(() => {
        try { this.sweepIdle(); } catch { /* reaper must never crash process */ }
      }, sweepMs);
      if (typeof this.sweepTimer.unref === 'function') this.sweepTimer.unref();
    }
  }

  cleanupStaleEphemeral() {
    try {
      if (!fs.existsSync(this.ephemeralRoot)) return;
      for (const entry of fs.readdirSync(this.ephemeralRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        safeRemoveDir(this.ephemeralRoot, path.join(this.ephemeralRoot, entry.name));
      }
    } catch { /* best effort cleanup */ }
  }

  stop() {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  setMaxSessions(value) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) this.maxSessions = Math.floor(n);
  }

  setDiagnosticsLimit(value) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) {
      this.diagnosticsLimit = Math.floor(n);
      while (this.diagnostics.length > this.diagnosticsLimit) this.diagnostics.shift();
    }
  }

  getObservedExternalHosts(params) {
    const input = params || {};
    const map = new Map();
    for (const item of this.diagnostics) {
      if (input.siteId && item.siteId !== input.siteId) continue;
      if (!item.host) continue;
      const isBlocked = item.reason === 'site_not_allowed' || item.reason === 'target_switch_required';
      const isDebugAllowed = item.event === 'egress.debug_public_allowed';
      if (!isBlocked && !isDebugAllowed) continue;
      const key = `${item.siteId || ''}|${item.host}`;
      const existing = map.get(key);
      if (existing) {
        existing.count += 1;
        existing.lastSeenAt = item.at;
        existing.kind = isBlocked ? 'blocked' : existing.kind;
      } else {
        map.set(key, {
          siteId: item.siteId || '',
          host: item.host,
          kind: isBlocked ? 'blocked' : 'debug-allowed',
          reason: item.reason || (isDebugAllowed ? 'debug_public_allowed' : ''),
          count: 1,
          lastSeenAt: item.at
        });
      }
    }
    return [...map.values()].sort((a, b) => b.count - a.count || b.lastSeenAt.localeCompare(a.lastSeenAt));
  }

  /* ----------------------------- diagnostics ----------------------------- */

  recordDiagnostic(entry) {
    const safe = sanitizeDiagnostic(entry, this.now);
    this.diagnostics.push(safe);
    while (this.diagnostics.length > this.diagnosticsLimit) this.diagnostics.shift();
    return safe;
  }

  recordAudit(entry) {
    return this.recordDiagnostic(entry);
  }

  getDiagnostics(params) {
    const input = params || {};
    let list = this.diagnostics.slice();
    if (input.sessionId) list = list.filter((item) => item.sessionId === input.sessionId);
    if (input.siteId) list = list.filter((item) => item.siteId === input.siteId);
    const limit = Number.isFinite(input.limit) && input.limit > 0 ? Math.floor(input.limit) : list.length;
    if (list.length > limit) list = list.slice(list.length - limit);
    return list;
  }

  getAuditLog(params) {
    return this.getDiagnostics(params);
  }

  /* ------------------------- persistent encryption ----------------------- */

  persistentDir(siteId) {
    return path.join(this.persistentRoot, sanitizeSegment(siteId, 'siteId'));
  }

  persistentStatePath(siteId) {
    return path.join(this.persistentDir(siteId), 'state.enc');
  }

  ephemeralDir(sessionId) {
    return path.join(this.ephemeralRoot, sanitizeSegment(sessionId, 'sessionId'));
  }

  encryptState(state, siteId) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(`proxy-browser:site:${siteId}`, 'utf8'));
    const plaintext = Buffer.from(JSON.stringify(state || {}), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return JSON.stringify({
      v: 1,
      alg: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: ciphertext.toString('base64')
    });
  }

  decryptState(raw, siteId) {
    let record;
    try {
      record = JSON.parse(raw);
    } catch {
      throw new SessionError('state_corrupt', 500, 'persistent session state is not valid JSON');
    }
    if (!record || record.v !== 1 || record.alg !== 'aes-256-gcm') {
      throw new SessionError('state_corrupt', 500, 'persistent session state header is invalid');
    }
    try {
      const iv = Buffer.from(record.iv, 'base64');
      const tag = Buffer.from(record.tag, 'base64');
      const data = Buffer.from(record.data, 'base64');
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, iv);
      decipher.setAAD(Buffer.from(`proxy-browser:site:${siteId}`, 'utf8'));
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
      return JSON.parse(plaintext);
    } catch {
      throw new SessionError('state_decrypt_failed', 500, 'persistent session state could not be decrypted');
    }
  }

  emptyState() {
    return { cookies: [], localStorage: {}, updatedAt: toIso(this.now()) };
  }

  normalizeState(value) {
    const state = value && typeof value === 'object' ? value : {};
    return {
      cookies: Array.isArray(state.cookies) ? state.cookies : [],
      localStorage: state.localStorage && typeof state.localStorage === 'object' && !Array.isArray(state.localStorage)
        ? state.localStorage
        : {},
      updatedAt: typeof state.updatedAt === 'string' ? state.updatedAt : toIso(this.now())
    };
  }

  loadPersistentState(siteId) {
    const file = this.persistentStatePath(siteId);
    if (!fs.existsSync(file)) return this.emptyState();
    const raw = fs.readFileSync(file, 'utf8');
    return this.normalizeState(this.decryptState(raw, sanitizeSegment(siteId, 'siteId')));
  }

  savePersistentState(siteId, state) {
    const id = sanitizeSegment(siteId, 'siteId');
    const normalized = this.normalizeState({ ...state, updatedAt: toIso(this.now()) });
    const encrypted = this.encryptState(normalized, id);
    const file = this.persistentStatePath(id);
    writeFileAtomic(file, encrypted, 0o600);
    try { fs.chmodSync(this.persistentDir(id), 0o700); } catch { /* best effort */ }
    return { path: file, sizeBytes: Buffer.byteLength(encrypted, 'utf8') };
  }

  /** Delete persisted state for one site and close its active sessions. */
  purgePersistentState(siteId) {
    const id = sanitizeSegment(siteId, 'siteId');
    const closed = [];
    for (const session of this.sessions.values()) {
      if (session.siteId === id && ACTIVE_STATES.has(session.state)) {
        try { this.closeSession(session.sessionId); closed.push(session.sessionId); } catch { /* keep purging */ }
      }
    }
    for (const [sessionId, state] of this.sessionStates) {
      const session = this.sessions.get(sessionId);
      if (session && session.siteId === id) this.sessionStates.delete(sessionId);
      void state;
    }
    const dir = this.persistentDir(id);
    const removed = fs.existsSync(dir) ? safeRemoveDir(this.persistentRoot, dir) : false;
    this.recordDiagnostic({ event: 'persistent_state.purged', action: 'purge', result: removed ? 'removed' : 'empty', siteId: id });
    return { siteId: id, removed, closedSessions: closed };
  }

  /* ------------------------------ sessions ------------------------------- */

  activeCount() {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (ACTIVE_STATES.has(session.state)) count += 1;
    }
    return count;
  }

  activeSessions() {
    return [...this.sessions.values()].filter((session) => ACTIVE_STATES.has(session.state));
  }

  publicSession(session) {
    if (!session) return null;
    return {
      sessionId: session.sessionId,
      siteId: session.siteId,
      channel: session.channel,
      persistence: session.persistence,
      egressMode: session.egressMode,
      state: session.state,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      lastActivityAt: session.lastActivityAt,
      expiresAt: session.expiresAt,
      engine: session.engine || null,
      error: session.error || null,
      persistentStateError: session.persistentStateError || null,
      switchTarget: session.switchTarget || null
    };
  }

  pruneInactiveSessions() {
    if (this.sessions.size <= this.maxRetainedSessions) return 0;
    let removed = 0;
    for (const [id, session] of this.sessions) {
      if (this.sessions.size <= this.maxRetainedSessions) break;
      if (ACTIVE_STATES.has(session.state)) continue;
      this.sessions.delete(id);
      this.sessionStates.delete(id);
      removed += 1;
    }
    return removed;
  }

  closeSessionsForSite(siteId, reason) {
    const id = sanitizeSegment(siteId, 'siteId');
    const closed = [];
    for (const session of [...this.sessions.values()]) {
      if (session.siteId === id && ACTIVE_STATES.has(session.state)) {
        try {
          this.closeSession(session.sessionId);
          closed.push(session.sessionId);
          this.recordDiagnostic({
            event: 'session.closed_by_policy',
            action: 'close',
            result: 'closed',
            siteId: id,
            sessionId: session.sessionId,
            reason: reason || 'site_policy_changed'
          });
        } catch { /* keep closing remaining sessions */ }
      }
    }
    return closed;
  }

  createSession(params) {
    const input = params || {};
    const site = input.site && typeof input.site === 'object'
      ? input.site
      : (input.authority || input.entryUrl ? input : null);
    if (!site) {
      throw new SessionError('invalid_site', 400, 'site policy is required');
    }
    const siteId = sanitizeSegment(site.siteId || input.siteId, 'siteId');
    if (site.enabled === false) {
      throw new SessionError('site_disabled', 403, 'site is disabled', { siteId });
    }
    if (this.activeCount() >= this.maxSessions) {
      throw new SessionError('too_many_sessions', 429, 'maximum concurrent proxy sessions reached', {
        maxSessions: this.maxSessions
      });
    }

    const now = this.now();
    const sessionId = `s-${crypto.randomBytes(16).toString('hex')}`;
    const idleMs = this.idleTimeoutMs > 0 ? this.idleTimeoutMs : 365 * 24 * 60 * 60 * 1000;
    const persistence = input.persistence || site.persistence || 'ephemeral';
    const session = {
      sessionId,
      siteId,
      site,
      channel: input.channel || site.channel || 'proxy',
      persistence: persistence === 'persistent' ? 'persistent' : 'ephemeral',
      egressMode: input.egressMode || site.egressMode || 'public-only',
      state: 'requested',
      createdAt: toIso(now),
      updatedAt: toIso(now),
      lastActivityAt: toIso(now),
      expiresAt: toIso(now + idleMs),
      lastActivityMs: now,
      expiresAtMs: now + idleMs,
      engine: null,
      error: null,
      switchTarget: null
    };
    this.sessions.set(sessionId, session);
    this.recordDiagnostic({
      event: 'session.created',
      action: 'open',
      result: 'requested',
      siteId,
      sessionId,
      channel: session.channel
    });
    return session;
  }

  getSession(sessionId) {
    if (typeof sessionId !== 'string') return null;
    return this.sessions.get(sessionId) || null;
  }

  listSessions(params) {
    const input = params || {};
    const out = [];
    for (const session of this.sessions.values()) {
      if (!input.includeClosed && !ACTIVE_STATES.has(session.state)) continue;
      out.push(this.publicSession(session));
    }
    return out;
  }

  touchSession(sessionId) {
    const session = this.getSession(sessionId);
    if (!session) return null;
    const now = this.now();
    const idleMs = this.idleTimeoutMs > 0 ? this.idleTimeoutMs : 365 * 24 * 60 * 60 * 1000;
    session.lastActivityMs = now;
    session.lastActivityAt = toIso(now);
    session.expiresAtMs = now + idleMs;
    session.expiresAt = toIso(now + idleMs);
    session.updatedAt = toIso(now);
    return session;
  }

  transition(sessionId, nextState, meta) {
    const session = this.getSession(sessionId);
    if (!session) throw new SessionError('session_not_found', 404, 'session not found');
    if (!SESSION_STATES.includes(nextState)) {
      throw new SessionError('invalid_state', 400, `unknown session state: ${nextState}`);
    }
    const allowed = ALLOWED_TRANSITIONS[session.state] || new Set();
    if (!allowed.has(nextState)) {
      throw new SessionError('invalid_transition', 409, `cannot transition from ${session.state} to ${nextState}`, {
        from: session.state,
        to: nextState
      });
    }
    const now = this.now();
    session.state = nextState;
    session.updatedAt = toIso(now);
    if (meta && typeof meta === 'object') {
      if (meta.error) session.error = String(meta.error);
      if (meta.engine) session.engine = String(meta.engine);
      if (meta.switchTarget) session.switchTarget = meta.switchTarget;
    }
    this.recordDiagnostic({
      event: 'session.transition',
      action: nextState,
      result: nextState,
      siteId: session.siteId,
      sessionId: session.sessionId,
      channel: session.channel,
      reason: meta && meta.reason ? meta.reason : undefined
    });
    return session;
  }

  markStarting(sessionId) {
    const session = this.transition(sessionId, 'starting');
    if (session.persistence === 'ephemeral') {
      fs.mkdirSync(this.ephemeralDir(sessionId), { recursive: true, mode: 0o700 });
    } else {
      fs.mkdirSync(this.persistentDir(session.siteId), { recursive: true, mode: 0o700 });
    }
    return session;
  }

  startSession(sessionId) {
    return this.markStarting(sessionId);
  }

  markReady(sessionId, meta) {
    const session = this.transition(sessionId, 'ready', meta);
    if (session.persistence === 'persistent' && !this.sessionStates.has(sessionId)) {
      try {
        this.sessionStates.set(sessionId, this.loadPersistentState(session.siteId));
        session.persistentLoadFailed = false;
        session.persistentStateError = null;
      } catch (err) {
        // Never silently overwrite an existing encrypted state file on close if
        // loading/decrypting it failed.
        session.persistentLoadFailed = true;
        session.persistentStateError = err && err.code ? err.code : 'state_load_failed';
        this.sessionStates.set(sessionId, this.emptyState());
        this.recordDiagnostic({
          event: 'persistent_state.load_failed',
          action: 'load',
          result: 'error',
          code: session.persistentStateError,
          siteId: session.siteId,
          sessionId
        });
      }
    } else if (!this.sessionStates.has(sessionId)) {
      this.sessionStates.set(sessionId, this.emptyState());
    }
    return session;
  }

  markFailed(sessionId, error) {
    this.sessionStates.delete(sessionId);
    const session = this.transition(sessionId, 'failed', {
      error: error && error.message ? error.message : String(error || 'session failed'),
      reason: 'start_failed'
    });
    this.pruneInactiveSessions();
    return session;
  }

  rejectSession(sessionId, reason) {
    this.sessionStates.delete(sessionId);
    const session = this.transition(sessionId, 'rejected', { reason: reason || 'rejected' });
    this.pruneInactiveSessions();
    return session;
  }

  beginSwitch(sessionId, target) {
    const session = this.getSession(sessionId);
    if (!session) throw new SessionError('session_not_found', 404, 'session not found');
    if (session.state === 'switching') {
      session.switchTarget = target || session.switchTarget;
      session.updatedAt = toIso(this.now());
      return session;
    }
    return this.transition(sessionId, 'switching', { switchTarget: target || null });
  }

  cancelSwitch(sessionId) {
    const session = this.transition(sessionId, 'ready', { reason: 'switch_cancelled' });
    session.switchTarget = null;
    return session;
  }

  closeSession(sessionId) {
    let session = this.getSession(sessionId);
    if (!session) return null;
    if (session.state === 'closed') return session;
    if (session.state === 'rejected') {
      session.state = 'closed';
      session.updatedAt = toIso(this.now());
      return session;
    }
    if (session.state !== 'closing') {
      this.transition(sessionId, 'closing');
    }
    try {
      if (session.persistence === 'ephemeral') {
        const dir = this.ephemeralDir(sessionId);
        if (fs.existsSync(dir)) safeRemoveDir(this.ephemeralRoot, dir);
        this.sessionStates.delete(sessionId);
      } else {
        const state = this.sessionStates.get(sessionId);
        if (state && !session.persistentLoadFailed) {
          try { this.savePersistentState(session.siteId, state); } catch { /* close must proceed */ }
        }
        this.sessionStates.delete(sessionId);
      }
    } finally {
      session = this.transition(sessionId, 'closed');
      this.pruneInactiveSessions();
    }
    return session;
  }

  sweepIdle() {
    const now = this.now();
    const closed = [];
    for (const session of [...this.sessions.values()]) {
      if (!ACTIVE_STATES.has(session.state)) continue;
      if (session.expiresAtMs <= now) {
        try {
          this.closeSession(session.sessionId);
          closed.push(session.sessionId);
        } catch { /* continue sweeping */ }
      }
    }
    this.tickets.purgeExpired();
    return closed;
  }

  /* ------------------------------- tickets ------------------------------- */

  issueTicket(sessionId, params) {
    const input = params || {};
    const session = this.getSession(sessionId);
    if (!session || !ACTIVE_STATES.has(session.state)) {
      throw new SessionError('session_not_found', 404, 'active session not found');
    }
    const ticket = this.tickets.issue({
      sessionId,
      audience: input.audience || 'data',
      ttlMs: input.ttlMs
    });
    this.recordDiagnostic({
      event: 'ticket.issued',
      action: 'issue_ticket',
      result: 'ok',
      siteId: session.siteId,
      sessionId,
      channel: session.channel
    });
    return ticket;
  }

  redeemTicket(ticket, audience) {
    const record = this.tickets.redeem(ticket, audience || 'data');
    if (!record) return null;
    const session = this.getSession(record.sessionId);
    if (!session || !ACTIVE_STATES.has(session.state)) {
      this.recordDiagnostic({
        event: 'ticket.rejected',
        action: 'redeem_ticket',
        result: 'session_inactive',
        sessionId: record.sessionId
      });
      return null;
    }
    this.touchSession(session.sessionId);
    this.recordDiagnostic({
      event: 'ticket.redeemed',
      action: 'redeem_ticket',
      result: 'ok',
      siteId: session.siteId,
      sessionId: session.sessionId
    });
    return {
      ticket: record.ticket,
      sessionId: record.sessionId,
      audience: record.audience,
      expiresAtMs: record.expiresAtMs,
      session
    };
  }

  /* ------------------------------ state API ------------------------------ */

  getSessionState(sessionId) {
    const session = this.getSession(sessionId);
    if (!session) throw new SessionError('session_not_found', 404, 'session not found');
    if (this.sessionStates.has(sessionId)) return this.sessionStates.get(sessionId);

    let state;
    if (session.persistence === 'persistent') {
      state = this.loadPersistentState(session.siteId);
    } else {
      const file = path.join(this.ephemeralDir(sessionId), 'state.json');
      try {
        state = this.normalizeState(JSON.parse(fs.readFileSync(file, 'utf8')));
      } catch {
        state = this.emptyState();
      }
    }
    this.sessionStates.set(sessionId, state);
    return state;
  }

  saveSessionState(sessionId) {
    const session = this.getSession(sessionId);
    if (!session) throw new SessionError('session_not_found', 404, 'session not found');
    const state = this.getSessionState(sessionId);
    state.updatedAt = toIso(this.now());
    if (session.persistence === 'persistent') {
      if (!session.persistentLoadFailed) {
        this.savePersistentState(session.siteId, state);
      }
    } else {
      const dir = this.ephemeralDir(sessionId);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileAtomic(path.join(dir, 'state.json'), JSON.stringify(this.normalizeState(state), null, 2), 0o600);
    }
    return state;
  }

  updateSessionState(sessionId, updater) {
    const state = this.getSessionState(sessionId);
    if (typeof updater === 'function') {
      const result = updater(state);
      if (result && typeof result === 'object') {
        const normalized = this.normalizeState(result);
        state.cookies = normalized.cookies;
        state.localStorage = normalized.localStorage;
      }
    } else if (updater && typeof updater === 'object') {
      if (Array.isArray(updater.cookies)) state.cookies = updater.cookies;
      if (updater.localStorage && typeof updater.localStorage === 'object') {
        state.localStorage = { ...state.localStorage, ...updater.localStorage };
      }
    }
    this.saveSessionState(sessionId);
    return state;
  }

  applySetCookie(sessionId, setCookieHeaders, requestUrl) {
    const headers = Array.isArray(setCookieHeaders)
      ? setCookieHeaders
      : (setCookieHeaders ? [setCookieHeaders] : []);
    if (headers.length === 0) return 0;
    const state = this.getSessionState(sessionId);
    const now = this.now();
    let applied = 0;
    for (const header of headers) {
      const cookie = parseSetCookie(header, requestUrl, now);
      if (!cookie) continue;
      upsertCookie(state.cookies, cookie, now);
      applied += 1;
    }
    if (applied > 0) this.saveSessionState(sessionId);
    return applied;
  }

  getCookieHeader(sessionId, targetUrl) {
    const state = this.getSessionState(sessionId);
    return buildCookieHeader(state.cookies, targetUrl, this.now());
  }

  getPersistentStateSummary(siteId) {
    const id = sanitizeSegment(siteId, 'siteId');
    const dir = this.persistentDir(id);
    if (!fs.existsSync(dir)) return { siteId: id, exists: false, sizeBytes: 0 };
    let sizeBytes = 0;
    try {
      for (const name of fs.readdirSync(dir)) {
        const stat = fs.statSync(path.join(dir, name));
        if (stat.isFile()) sizeBytes += stat.size;
      }
    } catch { /* best effort size */ }
    return { siteId: id, exists: true, sizeBytes };
  }
}

module.exports = {
  SESSION_STATES,
  ACTIVE_STATES,
  ALLOWED_TRANSITIONS,
  SessionError,
  TicketStore,
  SessionManager,
  redactText,
  sanitizePathForLog,
  sanitizeDiagnostic,
  parseSetCookie,
  upsertCookie,
  cookieMatchesUrl,
  buildCookieHeader,
  sanitizeSegment
};
