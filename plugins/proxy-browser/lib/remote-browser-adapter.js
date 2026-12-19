'use strict';

/**
 * RemoteBrowserAdapter — thin loopback client for the resident
 * `plugins/remote-browser` bridge (default http://127.0.0.1:18091).
 *
 * Supported operations:
 *   - health()                 GET  /health
 *   - status()                 GET  /status
 *   - openSite(site, preset)   POST /open   (persistence + profileSubdir + fingerprint)
 *   - clearPersistentState()   DELETE /profile?subdir=<siteId>
 *   - switchToBrowser(...)     proxy -> browser one-click fallback (alias of openSite)
 *
 * Transport is injectable (`baseUrl`, `httpImpl`) so contract tests can point
 * at a local fake remote-browser server without external network access.
 * Credentials are only ever sent in request headers; they are never logged or
 * returned in error messages.
 *
 * @module proxy-browser/remote-browser-adapter
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');

const DEFAULT_BASE_URL = 'http://127.0.0.1:18091';
const DEFAULT_TIMEOUT_MS = 10000;
const BRIDGE_TOKEN_HEADER = 'x-remote-browser-bridge-token';
const INTERNAL_SECRET_HEADER = 'x-lwt-internal-secret';
const PROFILE_SUBDIR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

class RemoteBrowserError extends Error {
  constructor(code, status, message, details) {
    super(message || code);
    this.name = 'RemoteBrowserError';
    this.code = code;
    this.status = status || 502;
    this.details = details || {};
  }
}

function normalizeBaseUrl(raw) {
  const value = typeof raw === 'string' && raw.trim() ? raw.trim() : DEFAULT_BASE_URL;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new RemoteBrowserError('invalid_remote_browser_base_url', 400, 'remote-browser baseUrl is invalid');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new RemoteBrowserError('invalid_remote_browser_base_url', 400, 'remote-browser baseUrl must use http or https');
  }
  return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;
}

function isSafeProfileSubdir(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64) return false;
  if (!PROFILE_SUBDIR_RE.test(trimmed)) return false;
  if (trimmed.includes('..')) return false;
  return true;
}

function normalizeViewportToGeometry(viewport) {
  if (typeof viewport !== 'string') return undefined;
  const trimmed = viewport.trim();
  if (!trimmed) return undefined;
  if (/^\d{2,5}x\d{2,5}x(?:8|16|24|32)$/.test(trimmed)) return trimmed;
  if (/^\d{2,5}x\d{2,5}$/.test(trimmed)) return `${trimmed}x24`;
  return undefined;
}

function inferLocaleFromAcceptLanguage(acceptLanguage) {
  if (typeof acceptLanguage !== 'string' || !acceptLanguage.trim()) return '';
  const first = acceptLanguage.split(',')[0].split(';')[0].trim();
  return /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/.test(first) ? first : '';
}

/** Build the remote-browser `/open` fingerprint block from a FINGERPRINT_PRESET. */
function buildFingerprintPayload(preset, site) {
  const fp = preset && typeof preset === 'object' ? preset : {};
  const fingerprint = {};
  if (fp.timezone) fingerprint.timezone = fp.timezone;
  const locale = (typeof fp.locale === 'string' && fp.locale.trim())
    || inferLocaleFromAcceptLanguage(fp.acceptLanguage);
  if (locale) fingerprint.locale = locale;
  const screenGeometry = fp.screenGeometry || normalizeViewportToGeometry(fp.viewport);
  if (screenGeometry) fingerprint.screenGeometry = screenGeometry;
  if (fp.antiAutomationFlags !== undefined) fingerprint.antiAutomationFlags = fp.antiAutomationFlags;
  if (fp.blockWebRtcLeak !== undefined) fingerprint.blockWebRtcLeak = fp.blockWebRtcLeak;
  const upstreamProxyUrl = (site && site.upstreamProxyUrl) || fp.upstreamProxyUrl || '';
  if (upstreamProxyUrl) fingerprint.upstreamProxyUrl = upstreamProxyUrl;
  // Preserve the declared profile metadata; note that remote-browser currently
  // consumes timezone, locale, screenGeometry, antiAutomationFlags,
  // blockWebRtcLeak and upstreamProxyUrl only.
  if (fp.userAgent) fingerprint.userAgent = fp.userAgent;
  if (fp.secChUa) fingerprint.secChUa = fp.secChUa;
  if (fp.acceptLanguage) fingerprint.acceptLanguage = fp.acceptLanguage;
  if (fp.viewport) fingerprint.viewport = fp.viewport;
  if (fp.presetId) fingerprint.presetId = fp.presetId;
  return fingerprint;
}

/** Build the `/open` request body for a whitelisted site. */
function buildOpenPayload(site, preset, opts) {
  const options = opts || {};
  const persistence = site.persistence === 'persistent' ? 'persistent' : 'ephemeral';
  const rawSubdir = options.profileSubdir
    || (site && site.profileSubdir)
    || (persistence === 'persistent' && site ? site.siteId : '');
  const profileSubdir = persistence === 'persistent' && isSafeProfileSubdir(rawSubdir)
    ? rawSubdir.trim()
    : '';
  const payload = {
    url: options.url || (site && site.entryUrl) || '',
    persistence,
    profileSubdir,
    fingerprint: buildFingerprintPayload(preset, site || {})
  };
  if (options.sessionId) payload.sessionId = options.sessionId;
  return payload;
}

function readRemoteTokenFromSecretsFile(file) {
  if (!file) return '';
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof parsed.bridgeToken === 'string' ? parsed.bridgeToken.trim() : '';
  } catch {
    return '';
  }
}

function readRemoteTokenFromVolume(volumeDir) {
  if (!volumeDir) return '';
  return readRemoteTokenFromSecretsFile(path.join(volumeDir, 'secrets.json'));
}

function addCandidate(list, seen, dir) {
  if (typeof dir !== 'string' || !dir.trim()) return;
  let resolved;
  try { resolved = path.resolve(dir.trim()); } catch { return; }
  if (seen.has(resolved)) return;
  seen.add(resolved);
  list.push(resolved);
}

/**
 * Discover local candidate volume dirs for the sibling `remote-browser` plugin.
 *
 * The platform isolates plugin volumes under
 * `<data>/plugins_data/volumes/<pluginId>` and injects LWT_VOLUMES_ROOT /
 * LWT_VOLUME_DIR. proxy-browser only reads the sibling remote-browser
 * `secrets.json` bridgeToken inside the same container volume tree.
 */
function collectRemoteBrowserVolumeDirs(explicitVolumeDir) {
  const candidates = [];
  const seen = new Set();
  addCandidate(candidates, seen, explicitVolumeDir);
  addCandidate(candidates, seen, process.env.REMOTE_BROWSER_VOLUME_DIR);

  const siblings = [];
  let explicitRoot = Boolean(
    (explicitVolumeDir && String(explicitVolumeDir).trim())
    || (process.env.REMOTE_BROWSER_VOLUME_DIR && process.env.REMOTE_BROWSER_VOLUME_DIR.trim())
  );
  const volumesRoot = process.env.LWT_VOLUMES_ROOT;
  if (volumesRoot && volumesRoot.trim()) {
    siblings.push(path.join(volumesRoot.trim(), 'remote-browser'));
    explicitRoot = true;
  }
  for (const envName of ['LWT_VOLUME_DIR', 'PROXY_BROWSER_VOLUME_DIR']) {
    const dir = process.env[envName];
    if (dir && dir.trim()) {
      siblings.push(path.join(path.dirname(path.resolve(dir.trim())), 'remote-browser'));
    }
  }
  if (!explicitRoot) {
    siblings.push('/app/data/plugins_data/volumes/remote-browser');
  }
  for (const dir of siblings) addCandidate(candidates, seen, dir);
  return candidates;
}

class RemoteBrowserAdapter {
  /**
   * @param {object} [opts]
   * @param {string} [opts.baseUrl]
   * @param {Function} [opts.httpImpl]  node:http compatible module override.
   * @param {number} [opts.timeoutMs]
   * @param {string} [opts.bridgeToken]
   * @param {string} [opts.internalSecret]
   * @param {string} [opts.volumeDir]   Remote-browser volume (fallback token source).
   */
  constructor(opts) {
    const options = opts || {};
    this.baseUrl = normalizeBaseUrl(options.baseUrl || process.env.REMOTE_BROWSER_BASE_URL || DEFAULT_BASE_URL);
    this.httpImpl = typeof options.httpImpl === 'function' || (options.httpImpl && typeof options.httpImpl.request === 'function')
      ? options.httpImpl
      : null;
    this.timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
    this.bridgeToken = typeof options.bridgeToken === 'string' ? options.bridgeToken.trim() : '';
    this.internalSecret = typeof options.internalSecret === 'string' ? options.internalSecret : '';
    this.volumeDir = options.volumeDir || process.env.REMOTE_BROWSER_VOLUME_DIR || '';
    this.secretsPath = options.secretsPath || process.env.REMOTE_BROWSER_SECRETS_PATH || '';
    this.volumeDirCandidates = collectRemoteBrowserVolumeDirs(this.volumeDir);
    this.getBridgeToken = typeof options.getBridgeToken === 'function' ? options.getBridgeToken : null;
    this.getInternalSecret = typeof options.getInternalSecret === 'function' ? options.getInternalSecret : null;
  }

  resolveBridgeToken() {
    if (this.getBridgeToken) {
      const value = this.getBridgeToken();
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    if (this.bridgeToken) return this.bridgeToken;
    const envToken = process.env.REMOTE_BROWSER_BRIDGE_TOKEN;
    if (typeof envToken === 'string' && envToken.trim()) return envToken.trim();
    if (this.secretsPath) {
      const fromFile = readRemoteTokenFromSecretsFile(this.secretsPath);
      if (fromFile) return fromFile;
    }
    for (const dir of this.volumeDirCandidates) {
      const fromVolume = readRemoteTokenFromVolume(dir);
      if (fromVolume) return fromVolume;
    }
    return '';
  }

  authHeaders() {
    const headers = { accept: 'application/json' };
    let token = '';
    try {
      token = this.resolveBridgeToken();
    } catch { token = ''; }
    let internal = '';
    try {
      internal = this.getInternalSecret
        ? this.getInternalSecret()
        : (this.internalSecret || process.env.LWT_INTERNAL_SECRET || '');
    } catch { internal = ''; }
    if (token) headers[BRIDGE_TOKEN_HEADER] = token;
    if (internal) headers[INTERNAL_SECRET_HEADER] = internal;
    return headers;
  }

  async request(method, requestPath, body) {
    const target = new URL(`${this.baseUrl}${requestPath}`);
    const isHttps = target.protocol === 'https:';
    const transport = this.httpImpl || (isHttps ? https : http);
    const headers = this.authHeaders();
    let payload = null;
    if (body !== undefined && body !== null) {
      payload = Buffer.from(JSON.stringify(body), 'utf8');
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(payload.length);
    }

    return new Promise((resolve, reject) => {
      const req = transport.request({
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (isHttps ? 443 : 80),
        method: String(method || 'GET').toUpperCase(),
        path: `${target.pathname}${target.search}`,
        headers,
        timeout: this.timeoutMs
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          if (text) {
            try { parsed = JSON.parse(text); } catch { parsed = null; }
          }
          resolve({
            statusCode: res.statusCode || 0,
            headers: res.headers || {},
            body: text,
            json: parsed
          });
        });
        res.on('error', (err) => reject(new RemoteBrowserError('remote_browser_unreachable', 502, err.message)));
      });
      req.on('timeout', () => {
        try { req.destroy(new Error('remote-browser request timed out')); } catch { /* ignore */ }
      });
      req.on('error', (err) => {
        reject(new RemoteBrowserError('remote_browser_unreachable', 502, err && err.message ? err.message : 'remote-browser unreachable'));
      });
      if (payload) req.write(payload);
      req.end();
    });
  }

  errorFromResponse(response, fallbackCode) {
    const body = response.json || {};
    const code = typeof body.code === 'string' && body.code
      ? body.code
      : (typeof body.error === 'string' && body.error ? body.error : fallbackCode);
    const message = typeof body.error === 'string' && body.error
      ? body.error
      : (typeof body.message === 'string' && body.message ? body.message : `remote-browser HTTP ${response.statusCode}`);
    return new RemoteBrowserError(code, response.statusCode >= 400 ? response.statusCode : 502, message);
  }

  /** Probe availability without throwing; never leaks credentials. */
  async health() {
    try {
      const response = await this.request('GET', '/health');
      const body = response.json || {};
      const ok = response.statusCode >= 200 && response.statusCode < 300 && body.ok !== false;
      return {
        available: ok,
        ok,
        statusCode: response.statusCode,
        service: body.service || null,
        version: body.version || null
      };
    } catch (err) {
      return {
        available: false,
        ok: false,
        statusCode: 0,
        error: err && err.code ? err.code : 'remote_browser_unreachable'
      };
    }
  }

  /** Fetch remote-browser status without throwing. */
  async status() {
    try {
      const response = await this.request('GET', '/status');
      const body = response.json || {};
      const ok = response.statusCode >= 200 && response.statusCode < 300 && body.ok !== false;
      return {
        available: ok,
        ok,
        statusCode: response.statusCode,
        bridge: body.bridge || null,
        sidecar: body.sidecar || null,
        endpoints: body.endpoints || null,
        lock: body.lock || null
      };
    } catch (err) {
      return {
        available: false,
        ok: false,
        statusCode: 0,
        error: err && err.code ? err.code : 'remote_browser_unreachable'
      };
    }
  }

  async probeHealth() {
    return this.health();
  }

  /**
   * Open a whitelisted site in the real Chromium Sidecar via POST /open.
   * @param {object} site
   * @param {object} preset
   * @param {object} [opts]
   */
  async openSite(site, preset, opts) {
    if (!site || typeof site !== 'object' || !site.entryUrl) {
      throw new RemoteBrowserError('invalid_site', 400, 'site with entryUrl is required');
    }
    const payload = buildOpenPayload(site, preset, opts);
    const response = await this.request('POST', '/open', payload);
    if (response.statusCode < 200 || response.statusCode >= 300 || (response.json && response.json.ok === false)) {
      throw this.errorFromResponse(response, 'remote_browser_open_failed');
    }
    const body = response.json || {};
    return {
      ok: true,
      webUrl: body.webUrl || null,
      targetId: body.targetId || null,
      entryUrl: payload.url,
      persistence: payload.persistence,
      profileSubdir: payload.profileSubdir
    };
  }

  /** One-click proxy -> browser fallback; same `/open` contract. */
  async switchToBrowser(site, preset, opts) {
    return this.openSite(site, preset, { ...(opts || {}), overrideChannel: 'browser' });
  }

  /** Delete the persistent browser profile subdirectory via DELETE /profile. */
  async clearPersistentState(subdir) {
    if (!isSafeProfileSubdir(subdir)) {
      throw new RemoteBrowserError('invalid_profile_subdir', 400, 'invalid profile subdir');
    }
    const response = await this.request('DELETE', `/profile?subdir=${encodeURIComponent(subdir.trim())}`);
    if (response.statusCode < 200 || response.statusCode >= 300 || (response.json && response.json.ok === false)) {
      throw this.errorFromResponse(response, 'remote_browser_profile_clear_failed');
    }
    const body = response.json || {};
    return {
      ok: true,
      path: body.path || null,
      removed: body.removed !== undefined ? Boolean(body.removed) : true
    };
  }

  async deleteProfile(subdir) {
    return this.clearPersistentState(subdir);
  }
}

module.exports = {
  RemoteBrowserAdapter,
  RemoteBrowserError,
  DEFAULT_BASE_URL,
  isSafeProfileSubdir,
  buildFingerprintPayload,
  buildOpenPayload,
  normalizeViewportToGeometry
};
