'use strict';

/**
 * Remote Browser configuration and secret storage.
 *
 * Settings live in `<volume>/config.json`; the auto-generated bridge token
 * lives in `<volume>/secrets.json` with mode 0600 and is never echoed.
 *
 * @module remote-browser/config
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const CONTAINER_LIB = '/opt/lwt/lib';

function repoLib() {
  return path.resolve(__dirname, '..', '..', '_runtime', 'lib');
}

function hasModule(dir, name) {
  try {
    return fs.existsSync(path.join(dir, `${name}.js`));
  } catch {
    return false;
  }
}

/**
 * Resolve a module from the shared LWT runtime library.
 *
 * Resolution order:
 *   1. LWT_RUNTIME_LIB                    explicit override (tests, debugging)
 *   2. /opt/lwt/lib                       container layout
 *   3. <repo>/plugins/_runtime/lib        source checkout
 */
function resolveLib(name) {
  const candidates = [];
  if (process.env.LWT_RUNTIME_LIB) candidates.push(process.env.LWT_RUNTIME_LIB);
  if (name === 'cmdc-auth') candidates.push('/app/data/plugins_data/_runtime/lib');
  candidates.push(CONTAINER_LIB);
  candidates.push(repoLib());

  for (const dir of candidates) {
    if (hasModule(dir, name)) return require(path.join(dir, name));
  }

  throw new Error(
    `lwt-plugin-runtime: cannot locate '${name}'. Looked in: ${candidates.join(', ')}. `
    + 'Build the image (which installs /opt/lwt/lib) or set LWT_RUNTIME_LIB to a checkout of plugins/_runtime/lib.'
  );
}

const DEFAULTS = {
  mode: 'managed',
  image: 'lwt-remote-browser:local',
  internalWebPort: 18094,
  internalCdpPort: 18095,
  externalWebPort: 6080,
  externalCdpPort: 9222,
  shmSizeMb: 2048,
  memoryLimitMb: 2048,
  idleTimeoutMinutes: 30,
  autoStartBrowser: false,
  containerName: '',
  profileVolume: '',
  timezone: 'Asia/Shanghai',
  locale: 'zh_CN.UTF-8',
  screenGeometry: '1440x900x24',
  antiAutomationFlags: true,
  blockWebRtcLeak: true,
  upstreamProxyUrl: '',
  sessionPersistence: 'persistent',
  profileSubdir: '',
  sharedPlaywrightMcpEnabled: false,
  sharedPlaywrightMcpPort: 18096,
  sharedPlaywrightMcpTokenTtlMinutes: 10080
};

const SECRET_FIELDS = ['bridgeToken', 'playwrightMcpToken'];

function getVolumeDir() {
  const configured = process.env.REMOTE_BROWSER_VOLUME_DIR
    || process.env.LWT_VOLUME_DIR
    || '';
  if (configured.trim()) return path.resolve(configured.trim());
  return path.join(__dirname, '..', 'storage');
}

function configPath() {
  return path.join(getVolumeDir(), 'config.json');
}

function secretsPath() {
  return path.join(getVolumeDir(), 'secrets.json');
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value, mode) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: mode || 0o600 });
  fs.renameSync(tmp, file);
  if (mode) {
    try { fs.chmodSync(file, mode); } catch { /* best effort on non-POSIX */ }
  }
}

function parseInteger(value, fallback, min, max) {
  if (typeof value === 'boolean' || value === null || value === undefined || value === '') {
    return fallback;
  }
  const parsed = Number.parseInt(String(value).trim(), 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

function parseBoolean(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === 1 || value === '1') return true;
  if (value === 'false' || value === 0 || value === '0') return false;
  return fallback;
}

function parseString(value, fallback, maxLength) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  return trimmed.slice(0, maxLength);
}

function pickKnown(input) {
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const key of Object.keys(DEFAULTS)) {
    if (Object.prototype.hasOwnProperty.call(input, key)) out[key] = input[key];
  }
  return out;
}

/** A profile subdirectory must be a single safe path segment. */
function isSafeProfileSubdir(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(trimmed)) return false;
  if (trimmed.includes('..')) return false;
  return true;
}

/** Validate an optional upstream proxy URL (http/https/socks5, no newlines). */
function validateUpstreamProxyUrl(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: '' };
  if (typeof raw !== 'string') return { ok: false, error: 'upstreamProxyUrl must be a string' };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: '' };
  if (/[\r\n\t\x00-\x1f]/.test(trimmed)) {
    return { ok: false, error: 'upstreamProxyUrl must not contain control characters' };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'upstreamProxyUrl is not a valid URL' };
  }
  if (!['http:', 'https:', 'socks5:'].includes(parsed.protocol)) {
    return { ok: false, error: 'upstreamProxyUrl must use http, https or socks5' };
  }
  if (!parsed.hostname) return { ok: false, error: 'upstreamProxyUrl must include a host' };
  return { ok: true, value: trimmed.slice(0, 512) };
}

function parseScreenGeometry(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return /^\d{2,5}x\d{2,5}x(?:8|16|24|32)$/.test(trimmed) ? trimmed : fallback;
}

function sanitizeConfig(input) {
  const merged = { ...DEFAULTS, ...pickKnown(input) };
  const proxy = validateUpstreamProxyUrl(merged.upstreamProxyUrl);
  const subdir = isSafeProfileSubdir(merged.profileSubdir) ? merged.profileSubdir.trim() : '';

  const next = {
    mode: merged.mode === 'external' ? 'external' : 'managed',
    image: parseString(merged.image, DEFAULTS.image, 512),
    internalWebPort: parseInteger(merged.internalWebPort, DEFAULTS.internalWebPort, 1024, 65535),
    internalCdpPort: parseInteger(merged.internalCdpPort, DEFAULTS.internalCdpPort, 1024, 65535),
    externalWebPort: parseInteger(merged.externalWebPort, DEFAULTS.externalWebPort, 1, 65535),
    externalCdpPort: parseInteger(merged.externalCdpPort, DEFAULTS.externalCdpPort, 1, 65535),
    shmSizeMb: parseInteger(merged.shmSizeMb, DEFAULTS.shmSizeMb, 16, 65536),
    memoryLimitMb: parseInteger(merged.memoryLimitMb, DEFAULTS.memoryLimitMb, 64, 131072),
    idleTimeoutMinutes: parseInteger(merged.idleTimeoutMinutes, DEFAULTS.idleTimeoutMinutes, 0, 1440),
    autoStartBrowser: parseBoolean(merged.autoStartBrowser, DEFAULTS.autoStartBrowser),
    containerName: parseString(merged.containerName, DEFAULTS.containerName, 128),
    profileVolume: parseString(merged.profileVolume, DEFAULTS.profileVolume, 128),
    timezone: parseString(merged.timezone, DEFAULTS.timezone, 64),
    locale: parseString(merged.locale, DEFAULTS.locale, 64),
    screenGeometry: parseScreenGeometry(merged.screenGeometry, DEFAULTS.screenGeometry),
    antiAutomationFlags: parseBoolean(merged.antiAutomationFlags, DEFAULTS.antiAutomationFlags),
    blockWebRtcLeak: parseBoolean(merged.blockWebRtcLeak, DEFAULTS.blockWebRtcLeak),
    upstreamProxyUrl: proxy.ok ? proxy.value : '',
    sessionPersistence: merged.sessionPersistence === 'ephemeral' ? 'ephemeral' : 'persistent',
    profileSubdir: subdir,
    sharedPlaywrightMcpEnabled: parseBoolean(
      merged.sharedPlaywrightMcpEnabled,
      DEFAULTS.sharedPlaywrightMcpEnabled
    ),
    sharedPlaywrightMcpPort: parseInteger(
      merged.sharedPlaywrightMcpPort,
      DEFAULTS.sharedPlaywrightMcpPort,
      1024,
      65535
    ),
    sharedPlaywrightMcpTokenTtlMinutes: parseInteger(
      merged.sharedPlaywrightMcpTokenTtlMinutes,
      DEFAULTS.sharedPlaywrightMcpTokenTtlMinutes,
      1,
      525600
    )
  };

  for (const field of SECRET_FIELDS) delete next[field];
  return next;
}

function loadConfig() {
  const stored = readJson(configPath(), {});
  return sanitizeConfig(stored);
}

function saveConfig(patch) {
  const merged = { ...loadConfig(), ...pickKnown(patch) };
  const normalised = sanitizeConfig(merged);
  writeJsonAtomic(configPath(), normalised, 0o600);
  return normalised;
}

function loadSecrets() {
  const stored = readJson(secretsPath(), {});
  if (!stored.bridgeToken) {
    stored.bridgeToken = crypto.randomBytes(24).toString('hex');
    writeJsonAtomic(secretsPath(), stored, 0o600);
  }
  return stored;
}

function publicView(config, secrets) {
  const redacted = { ...(config || loadConfig()) };
  const sec = secrets || loadSecrets();
  for (const field of SECRET_FIELDS) {
    delete redacted[field];
    redacted[`${field}Set`] = Boolean(sec[field]);
  }
  redacted.playwrightMcpTokenIssuedAt = sec.playwrightMcpTokenIssuedAt || null;
  redacted.playwrightMcpTokenExpiresAt = sec.playwrightMcpTokenExpiresAt || null;
  return redacted;
}

function mcpTokenTtlMs(config) {
  const cfg = config || loadConfig();
  const minutes = Number(cfg.sharedPlaywrightMcpTokenTtlMinutes);
  const safe = Number.isFinite(minutes) && minutes > 0
    ? minutes
    : DEFAULTS.sharedPlaywrightMcpTokenTtlMinutes;
  return safe * 60 * 1000;
}

function describeMcpToken(token, issuedAt, expiresAt) {
  return {
    token: token || '',
    issuedAt: issuedAt || 0,
    expiresAt: expiresAt || 0,
    expiresAtIso: expiresAt ? new Date(expiresAt).toISOString() : null
  };
}

/** Read the shared-MCP bearer token record without generating one. */
function readMcpToken() {
  const sec = loadSecrets();
  return describeMcpToken(
    sec.playwrightMcpToken,
    sec.playwrightMcpTokenIssuedAt,
    sec.playwrightMcpTokenExpiresAt
  );
}

/** Issue (or return) the shared-MCP bearer token. Never log the value. */
function ensureMcpToken(options = {}) {
  const sec = loadSecrets();
  if (!options.rotate && sec.playwrightMcpToken) {
    return describeMcpToken(
      sec.playwrightMcpToken,
      sec.playwrightMcpTokenIssuedAt,
      sec.playwrightMcpTokenExpiresAt
    );
  }
  const nowMs = typeof options.now === 'function' ? options.now() : Date.now();
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = nowMs + mcpTokenTtlMs(options.config);
  delete sec.playwrightMcpRevoked;
  sec.playwrightMcpToken = token;
  sec.playwrightMcpTokenIssuedAt = nowMs;
  sec.playwrightMcpTokenExpiresAt = expiresAt;
  writeJsonAtomic(secretsPath(), sec, 0o600);
  return describeMcpToken(token, nowMs, expiresAt);
}

function rotateMcpToken(options = {}) {
  return ensureMcpToken({ ...options, rotate: true });
}

function revokeMcpToken() {
  const sec = loadSecrets();
  sec.playwrightMcpRevoked = true;
  delete sec.playwrightMcpToken;
  delete sec.playwrightMcpTokenIssuedAt;
  delete sec.playwrightMcpTokenExpiresAt;
  writeJsonAtomic(secretsPath(), sec, 0o600);
  return { revoked: true };
}

module.exports = {
  resolveLib,
  CONTAINER_LIB,
  DEFAULTS,
  getVolumeDir,
  loadConfig,
  saveConfig,
  loadSecrets,
  publicView,
  mcpTokenTtlMs,
  readMcpToken,
  ensureMcpToken,
  rotateMcpToken,
  revokeMcpToken,
  sanitizeConfig,
  isSafeProfileSubdir,
  validateUpstreamProxyUrl
};
