'use strict';

/**
 * Proxy Browser configuration, whitelist sites, fingerprint presets and secret
 * storage.
 *
 * Layout (all inside the plugin data volume):
 *   config.json   non-sensitive plugin settings
 *   sites.json    SITE_POLICY whitelist entries
 *   presets.json  FINGERPRINT_PRESET entries
 *   secrets.json  0600 bridge token and 32-byte AES-256-GCM master key
 *
 * @module proxy-browser/config
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');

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
 * Order: LWT_RUNTIME_LIB, /opt/lwt/lib, <repo>/plugins/_runtime/lib.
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

const sharedConfig = resolveLib('config');

const DEFAULTS = {
  enabled: false,
  isolationMode: 'port_l1_5',
  dataPlaneOrigin: '',
  allowLoopbackDataPlane: false,
  confirmOnTargetSwitch: true,
  riskNoticeAckVersion: '',
  maxProxySessions: 3,
  idleTimeoutMinutes: 30,
  debugMode: false,
  debugTtlMinutes: 60,
  unrestrictedDebugMode: false
};

const SECRET_FIELDS = ['bridgeToken', 'encryptionKey'];

const DEFAULT_FINGERPRINT_PRESET = {
  presetId: 'desktop-default',
  name: '桌面浏览器（默认）',
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  secChUa: '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
  acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8',
  locale: 'zh-CN',
  timezone: 'Asia/Shanghai',
  viewport: '1440x900',
  antiAutomationFlags: true,
  blockWebRtcLeak: true
};

const SITE_DEFAULTS = {
  siteId: '',
  name: '',
  entryUrl: '',
  authority: '',
  channel: 'proxy',
  proxyEngine: 'builtin',
  persistence: 'ephemeral',
  egressMode: 'public-only',
  allowedResourceHosts: [],
  upstreamProxyUrl: '',
  fingerprintPresetId: '',
  enabled: true
};

const CHANNELS = new Set(['proxy', 'browser']);
const PROXY_ENGINES = new Set(['builtin', 'rammerhead']);
const PERSISTENCE_MODES = new Set(['ephemeral', 'persistent']);
const EGRESS_MODES = new Set(['internal-allow', 'public-only']);
const ISOLATION_MODES = new Set(['port_l1_5', 'domain_l2']);

function getVolumeDir() {
  const configured = process.env.PROXY_BROWSER_VOLUME_DIR
    || process.env.LWT_VOLUME_DIR
    || '';
  if (configured.trim()) return path.resolve(configured.trim());
  return path.join(__dirname, '..', 'storage');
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
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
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
  return trimmed.slice(0, maxLength || 256);
}

function pickKnown(defaults) {
  return (input) => {
    const out = {};
    if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
    for (const key of Object.keys(defaults)) {
      if (Object.prototype.hasOwnProperty.call(input, key)) out[key] = input[key];
    }
    return out;
  };
}

function isLoopbackHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase();
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const family = net.isIP(host);
  if (family === 4) return host.split('.')[0] === '127' || host === '0.0.0.0';
  if (family === 6) {
    return host === '::1' || host === '::'
      || host === '0:0:0:0:0:0:0:1' || host === '0:0:0:0:0:0:0:0';
  }
  return false;
}

function isUnsafeOriginHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase();
  const family = net.isIP(host);
  if (family === 4) return host === '0.0.0.0' || host.startsWith('169.254.');
  if (family === 6) {
    return host === '::' || host === '0:0:0:0:0:0:0:0'
      || host.startsWith('fe8') || host.startsWith('fe9')
      || host.startsWith('fea') || host.startsWith('feb')
      || host.startsWith('::ffff:');
  }
  return false;
}

/**
 * Validate an administrator-configured external data-plane origin.
 * Accepts an absolute http(s) origin only: no path, query, fragment or
 * credentials. Loopback/unspecified hosts are refused unless the explicit
 * local-test mode (`allowLoopback`) is enabled; link-local/mapped hosts are
 * always refused.
 */
function normalizeDataPlaneOrigin(value, opts) {
  const options = opts || {};
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') throw new Error('dataPlaneOrigin must be a string');
  const raw = value.trim();
  if (!raw) return '';
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('dataPlaneOrigin must be a valid absolute http(s) origin');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('dataPlaneOrigin must use http or https');
  }
  if (parsed.username || parsed.password) {
    throw new Error('dataPlaneOrigin must not contain credentials');
  }
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    throw new Error('dataPlaneOrigin must be an origin without path, query or fragment');
  }
  const host = normalizeHostname(parsed.hostname);
  if (!host) throw new Error('dataPlaneOrigin has an invalid hostname');
  const family = net.isIP(host);
  if (!family && !isValidHostname(host)) {
    throw new Error('dataPlaneOrigin has an invalid hostname');
  }
  if (isUnsafeOriginHost(host)) {
    throw new Error('dataPlaneOrigin must not point to an unspecified, link-local or mapped address');
  }
  if (isLoopbackHost(host) && options.allowLoopback !== true) {
    throw new Error('dataPlaneOrigin must not point to loopback unless allowLoopbackDataPlane is explicitly enabled');
  }
  return parsed.origin;
}

/**
 * Resolve the origin clients should be sent to for proxy data-plane pages.
 * The loopback listener origin is never handed to clients unless the explicit
 * local/test flag is enabled (or a loopback origin is explicitly configured
 * with that flag).
 */
function resolveDataPlaneNavigation(config, listeningOrigin) {
  const cfg = config || loadConfig();
  try {
    const configured = normalizeDataPlaneOrigin(cfg.dataPlaneOrigin, {
      allowLoopback: cfg.allowLoopbackDataPlane === true
    });
    if (configured) {
      return { ok: true, origin: configured, mode: 'external' };
    }
    if (cfg.allowLoopbackDataPlane === true) {
      const local = normalizeDataPlaneOrigin(listeningOrigin, { allowLoopback: true });
      const localHost = normalizeHostname(new URL(local).hostname);
      if (!local || !isLoopbackHost(localHost)) {
        return {
          ok: false,
          code: 'data_plane_origin_invalid',
          message: 'allowLoopbackDataPlane 仅接受回环数据面监听地址；请修正监听配置或设置 dataPlaneOrigin。'
        };
      }
      return { ok: true, origin: local, mode: 'local-loopback' };
    }
  } catch (err) {
    return {
      ok: false,
      code: 'data_plane_origin_invalid',
      message: `dataPlaneOrigin 配置无效：${err.message}。请设置可从客户端访问的独立 http(s) Origin（仅协议+主机+可选端口，禁止路径/查询/片段/凭据）。`
    };
  }
  return {
    ok: false,
    code: 'data_plane_origin_unconfigured',
    message: 'proxy 数据面未配置外部独立 Origin：请在插件配置设置 dataPlaneOrigin（独立域名或独立入口，例如 https://pb-data.example.com，仅协议+主机+可选端口，须由该入口反向代理到回环数据面端口），或仅在本地测试显式启用 allowLoopbackDataPlane=true。未配置时不会创建 proxy 会话或发放 127.0.0.1 导航地址。'
  };
}

function sanitizeConfig(input) {
  const merged = { ...DEFAULTS, ...pickKnown(DEFAULTS)(input) };
  const allowLoopbackDataPlane = parseBoolean(merged.allowLoopbackDataPlane, DEFAULTS.allowLoopbackDataPlane);
  const isolationMode = ISOLATION_MODES.has(merged.isolationMode) ? merged.isolationMode : DEFAULTS.isolationMode;
  const dataPlaneOrigin = normalizeDataPlaneOrigin(merged.dataPlaneOrigin, {
    allowLoopback: allowLoopbackDataPlane
  });
  if (isolationMode === 'domain_l2' && dataPlaneOrigin && !dataPlaneOrigin.startsWith('https://')) {
    throw new Error('dataPlaneOrigin must use https when isolationMode is domain_l2');
  }
  const next = {
    enabled: parseBoolean(merged.enabled, DEFAULTS.enabled),
    isolationMode,
    dataPlaneOrigin,
    allowLoopbackDataPlane,
    confirmOnTargetSwitch: parseBoolean(merged.confirmOnTargetSwitch, DEFAULTS.confirmOnTargetSwitch),
    riskNoticeAckVersion: typeof merged.riskNoticeAckVersion === 'string'
      ? merged.riskNoticeAckVersion.trim().slice(0, 64)
      : DEFAULTS.riskNoticeAckVersion,
    maxProxySessions: parseInteger(merged.maxProxySessions, DEFAULTS.maxProxySessions, 1, 64),
    idleTimeoutMinutes: parseInteger(merged.idleTimeoutMinutes, DEFAULTS.idleTimeoutMinutes, 0, 1440),
    debugMode: parseBoolean(merged.debugMode, DEFAULTS.debugMode),
    debugTtlMinutes: parseInteger(merged.debugTtlMinutes, DEFAULTS.debugTtlMinutes, 0, 1440),
    unrestrictedDebugMode: parseBoolean(merged.unrestrictedDebugMode, DEFAULTS.unrestrictedDebugMode)
  };
  for (const field of SECRET_FIELDS) delete next[field];
  return next;
}

const stores = new Map();
function getStore() {
  const volumeDir = getVolumeDir();
  let store = stores.get(volumeDir);
  if (!store) {
    store = sharedConfig.createConfigStore({
      volumeDir,
      defaults: DEFAULTS,
      secretFields: SECRET_FIELDS,
      validate: sanitizeConfig,
      pick: pickKnown(DEFAULTS)
    });
    stores.set(volumeDir, store);
  }
  return store;
}

function configPath() { return path.join(getVolumeDir(), 'config.json'); }
function sitesPath() { return path.join(getVolumeDir(), 'sites.json'); }
function presetsPath() { return path.join(getVolumeDir(), 'presets.json'); }
function secretsPath() { return path.join(getVolumeDir(), 'secrets.json'); }

function loadConfig() { return getStore().loadConfig(); }
function saveConfig(patch) { return getStore().saveConfig(patch); }

const SITE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HOST_LABEL_RE = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;

function normalizeHostname(hostname) {
  let host = String(hostname || '').trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  while (host.endsWith('.')) host = host.slice(0, -1);
  return host;
}

function isValidHostname(host) {
  if (!host || host.length > 253) return false;
  if (host.includes(':') || host.includes('/') || host.includes('*')) return false;
  const labels = host.split('.');
  return labels.every((label) => HOST_LABEL_RE.test(label));
}

/**
 * Normalise an allowed resource host pattern.
 * Exact hostnames or a single leading `*.` wildcard are accepted; bare `*`,
 * embedded wildcards and URL-like values are rejected.
 */
function normalizeHostPattern(value) {
  if (typeof value !== 'string') throw new Error('host pattern must be a string');
  let raw = value.trim().toLowerCase();
  if (!raw) throw new Error('host pattern must not be empty');
  if (raw === '*' || raw.includes('*') && !raw.startsWith('*.')) {
    throw new Error('wildcard host pattern is not allowed');
  }
  let wildcard = false;
  if (raw.startsWith('*.')) {
    wildcard = true;
    raw = raw.slice(2);
  }
  raw = normalizeHostname(raw);
  if (!raw || raw.includes('*')) throw new Error('invalid host pattern');
  if (!isValidHostname(raw)) throw new Error('invalid host pattern');
  if (wildcard && !raw.includes('.')) {
    // `*.com` / `*.local` style over-broad wildcards are not accepted.
    throw new Error('wildcard host pattern is too broad');
  }
  return wildcard ? `*.${raw}` : raw;
}

function normalizeSiteId(value) {
  if (typeof value !== 'string') throw new Error('siteId is required');
  const id = value.trim();
  if (!SITE_ID_RE.test(id) || id.includes('..')) throw new Error('invalid siteId');
  return id;
}

function normalizeSite(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('site must be an object');
  }
  const siteId = normalizeSiteId(input.siteId);
  const name = parseString(input.name, siteId, 128);
  const rawUrl = parseString(input.entryUrl, '', 2048);
  if (!rawUrl) throw new Error('entryUrl is required');
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('entryUrl must be a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('entryUrl must use http or https');
  }
  if (parsed.username || parsed.password) {
    throw new Error('entryUrl must not contain credentials');
  }
  parsed.hash = '';
  const authority = normalizeHostname(input.authority || parsed.hostname);
  if (!authority || !isValidHostname(authority)) throw new Error('invalid authority');
  if (authority !== normalizeHostname(parsed.hostname)) {
    throw new Error('authority must match entryUrl hostname');
  }

  const channel = CHANNELS.has(input.channel) ? input.channel : SITE_DEFAULTS.channel;
  const proxyEngine = PROXY_ENGINES.has(input.proxyEngine) ? input.proxyEngine : SITE_DEFAULTS.proxyEngine;
  const persistence = PERSISTENCE_MODES.has(input.persistence) ? input.persistence : SITE_DEFAULTS.persistence;
  const egressMode = EGRESS_MODES.has(input.egressMode) ? input.egressMode : SITE_DEFAULTS.egressMode;

  let hosts = input.allowedResourceHosts;
  if (typeof hosts === 'string') hosts = hosts.split(/[\s,]+/);
  if (!Array.isArray(hosts)) hosts = [];
  const allowedResourceHosts = [];
  for (const host of hosts) {
    if (host === undefined || host === null || String(host).trim() === '') continue;
    const normalized = normalizeHostPattern(String(host));
    if (!allowedResourceHosts.includes(normalized)) allowedResourceHosts.push(normalized);
  }

  let upstreamProxyUrl = '';
  if (typeof input.upstreamProxyUrl === 'string' && input.upstreamProxyUrl.trim()) {
    let proxyUrl;
    try {
      proxyUrl = new URL(input.upstreamProxyUrl.trim());
    } catch {
      throw new Error('upstreamProxyUrl must be a valid URL');
    }
    if (proxyUrl.protocol !== 'http:' && proxyUrl.protocol !== 'https:') {
      throw new Error('upstreamProxyUrl must use http or https');
    }
    if (proxyUrl.username || proxyUrl.password) {
      throw new Error('upstreamProxyUrl must not contain credentials');
    }
    upstreamProxyUrl = proxyUrl.toString();
  }

  const fingerprintPresetId = typeof input.fingerprintPresetId === 'string'
    ? input.fingerprintPresetId.trim().slice(0, 64)
    : '';

  return {
    siteId,
    name,
    entryUrl: parsed.toString(),
    authority,
    channel,
    proxyEngine,
    persistence,
    egressMode,
    allowedResourceHosts,
    upstreamProxyUrl,
    fingerprintPresetId,
    enabled: input.enabled === undefined ? true : parseBoolean(input.enabled, true)
  };
}

function loadSites() {
  const raw = readJson(sitesPath(), []);
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  for (const item of list) {
    try {
      out.push(normalizeSite(item));
    } catch { /* skip malformed entries; raw invalid entries backed up on write */ }
  }
  return out;
}

function loadSiteIssues() {
  const raw = readJson(sitesPath(), []);
  if (!Array.isArray(raw)) return [{ index: -1, error: 'sites.json is not an array' }];
  const issues = [];
  for (let i = 0; i < raw.length; i += 1) {
    try {
      normalizeSite(raw[i]);
    } catch (err) {
      issues.push({
        index: i,
        siteId: raw[i] && typeof raw[i].siteId === 'string' ? raw[i].siteId : '',
        error: err && err.message ? err.message : 'invalid site entry'
      });
    }
  }
  return issues;
}

function backupMalformedFileIfNeeded(file, validator) {
  if (!fs.existsSync(file)) return;
  const raw = readJson(file, null);
  if (!Array.isArray(raw)) return;
  const hasInvalid = raw.some((item) => {
    try { validator(item); return false; } catch { return true; }
  });
  if (hasInvalid) {
    try {
      const backup = `${file}.invalid.${Date.now()}.bak`;
      fs.copyFileSync(file, backup);
      try { fs.chmodSync(backup, 0o600); } catch { /* best effort */ }
    } catch { /* best effort */ }
  }
}

function saveSites(sites) {
  const normalized = (Array.isArray(sites) ? sites : []).map(normalizeSite);
  backupMalformedFileIfNeeded(sitesPath(), normalizeSite);
  writeJsonAtomic(sitesPath(), normalized, 0o600);
  return normalized;
}

function getSite(siteId) {
  const id = normalizeSiteId(siteId);
  return loadSites().find((site) => site.siteId === id) || null;
}

function upsertSite(input) {
  const site = normalizeSite(input);
  const sites = loadSites();
  const index = sites.findIndex((item) => item.siteId === site.siteId);
  if (index >= 0) sites[index] = site;
  else sites.push(site);
  saveSites(sites);
  return site;
}

function deleteSite(siteId) {
  const id = normalizeSiteId(siteId);
  const sites = loadSites();
  const next = sites.filter((item) => item.siteId !== id);
  if (next.length === sites.length) return false;
  saveSites(next);
  return true;
}

const PRESET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function inferLocaleFromAcceptLanguage(acceptLanguage) {
  if (typeof acceptLanguage !== 'string' || !acceptLanguage.trim()) return '';
  const first = acceptLanguage.split(',')[0].split(';')[0].trim();
  return /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/.test(first) ? first : '';
}

function normalizePreset(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('preset must be an object');
  }
  const presetId = typeof input.presetId === 'string' ? input.presetId.trim() : '';
  if (!PRESET_ID_RE.test(presetId) || presetId.includes('..')) throw new Error('invalid presetId');
  const base = presetId === DEFAULT_FINGERPRINT_PRESET.presetId
    ? DEFAULT_FINGERPRINT_PRESET
    : { ...DEFAULT_FINGERPRINT_PRESET, presetId, name: presetId };
  const acceptLanguage = parseString(input.acceptLanguage, base.acceptLanguage, 256);
  const explicitLocale = typeof input.locale === 'string' ? input.locale.trim().slice(0, 32) : '';
  const locale = explicitLocale || inferLocaleFromAcceptLanguage(acceptLanguage) || base.locale || '';
  return {
    presetId,
    name: parseString(input.name, base.name, 128),
    userAgent: parseString(input.userAgent, base.userAgent, 512),
    secChUa: typeof input.secChUa === 'string' ? input.secChUa.trim().slice(0, 512) : base.secChUa,
    acceptLanguage,
    locale,
    timezone: parseString(input.timezone, base.timezone, 64),
    viewport: parseString(input.viewport, base.viewport, 32),
    antiAutomationFlags: input.antiAutomationFlags === undefined
      ? base.antiAutomationFlags
      : parseBoolean(input.antiAutomationFlags, base.antiAutomationFlags),
    blockWebRtcLeak: input.blockWebRtcLeak === undefined
      ? base.blockWebRtcLeak
      : parseBoolean(input.blockWebRtcLeak, base.blockWebRtcLeak)
  };
}

function loadPresets() {
  const raw = readJson(presetsPath(), null);
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  for (const item of list) {
    try {
      out.push(normalizePreset(item));
    } catch { /* skip malformed entries */ }
  }
  if (!out.some((preset) => preset.presetId === DEFAULT_FINGERPRINT_PRESET.presetId)) {
    out.unshift({ ...DEFAULT_FINGERPRINT_PRESET });
    try { writeJsonAtomic(presetsPath(), out, 0o600); } catch { /* read-only volume */ }
  }
  return out;
}

function savePresets(presets) {
  const normalized = (Array.isArray(presets) ? presets : []).map(normalizePreset);
  if (!normalized.some((preset) => preset.presetId === DEFAULT_FINGERPRINT_PRESET.presetId)) {
    normalized.unshift({ ...DEFAULT_FINGERPRINT_PRESET });
  }
  writeJsonAtomic(presetsPath(), normalized, 0o600);
  return normalized;
}

function getPreset(presetId) {
  const presets = loadPresets();
  if (presetId) {
    const found = presets.find((preset) => preset.presetId === presetId);
    if (found) return found;
  }
  return presets.find((preset) => preset.presetId === DEFAULT_FINGERPRINT_PRESET.presetId)
    || { ...DEFAULT_FINGERPRINT_PRESET };
}

function upsertPreset(input) {
  const preset = normalizePreset(input);
  const presets = loadPresets();
  const index = presets.findIndex((item) => item.presetId === preset.presetId);
  if (index >= 0) presets[index] = preset;
  else presets.push(preset);
  savePresets(presets);
  return preset;
}

function deletePreset(presetId) {
  if (presetId === DEFAULT_FINGERPRINT_PRESET.presetId) return false;
  const presets = loadPresets();
  const next = presets.filter((item) => item.presetId !== presetId);
  if (next.length === presets.length) return false;
  savePresets(next);
  return true;
}

function generateEncryptionKey() {
  return crypto.randomBytes(32).toString('base64');
}

function decodeEncryptionKey(value) {
  if (Buffer.isBuffer(value)) return value.length === 32 ? Buffer.from(value) : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const trimmed = value.trim();
  try {
    if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
      const hex = Buffer.from(trimmed, 'hex');
      return hex.length === 32 ? hex : null;
    }
    const decoded = Buffer.from(trimmed, 'base64');
    return decoded.length === 32 ? decoded : null;
  } catch {
    return null;
  }
}

function hasEncryptedSessionFiles() {
  const root = path.join(getVolumeDir(), 'storage', 'sessions');
  try {
    if (!fs.existsSync(root)) return false;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (fs.existsSync(path.join(root, entry.name, 'state.enc'))) return true;
    }
  } catch { /* best effort */ }
  return false;
}

function loadSecrets() {
  const file = secretsPath();
  const existed = fs.existsSync(file);
  let stored = {};
  let parseFailed = false;
  if (existed) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) stored = parsed;
      else parseFailed = true;
    } catch {
      parseFailed = true;
    }
  }
  let changed = false;
  const keyValid = Boolean(decodeEncryptionKey(stored.encryptionKey));
  if (!keyValid && (parseFailed || existed) && hasEncryptedSessionFiles()) {
    throw new Error('encryption_key_corrupt: secrets.json encryptionKey is invalid while encrypted session state exists; refusing to regenerate and orphan existing state');
  }
  if (parseFailed && existed) {
    try {
      const backup = `${file}.corrupt.${Date.now()}.bak`;
      fs.copyFileSync(file, backup);
      try { fs.chmodSync(backup, 0o600); } catch { /* best effort */ }
    } catch { /* best effort */ }
  }
  if (typeof stored.bridgeToken !== 'string' || !stored.bridgeToken.trim()) {
    stored.bridgeToken = crypto.randomBytes(24).toString('hex');
    changed = true;
  }
  if (!keyValid) {
    stored.encryptionKey = generateEncryptionKey();
    changed = true;
  }
  if (changed) writeJsonAtomic(file, stored, 0o600);
  return stored;
}

function saveSecrets(patch) {
  const current = loadSecrets();
  const next = { ...current };
  if (patch && typeof patch.bridgeToken === 'string' && patch.bridgeToken.trim()) {
    next.bridgeToken = patch.bridgeToken.trim();
  }
  if (patch && (Buffer.isBuffer(patch.encryptionKey) || typeof patch.encryptionKey === 'string')) {
    const key = decodeEncryptionKey(patch.encryptionKey);
    if (!key) throw new Error('encryptionKey must decode to 32 bytes');
    next.encryptionKey = key.toString('base64');
  }
  const expectedToken = current.bridgeToken;
  for (const field of SECRET_FIELDS) {
    if (field === 'bridgeToken' && !next.bridgeToken) next.bridgeToken = expectedToken;
  }
  writeJsonAtomic(secretsPath(), next, 0o600);
  return next;
}

function getEncryptionKeyBuffer(secrets) {
  const sec = secrets || loadSecrets();
  const key = decodeEncryptionKey(sec.encryptionKey);
  if (!key) throw new Error('encryption master key is invalid');
  return key;
}

/** Config as returned by the API: secret values replaced by `<field>Set` flags. */
function publicView(config, secrets) {
  const redacted = { ...(config || loadConfig()) };
  const sec = secrets || loadSecrets();
  for (const field of SECRET_FIELDS) {
    delete redacted[field];
    redacted[`${field}Set`] = field === 'encryptionKey'
      ? Boolean(decodeEncryptionKey(sec[field]))
      : Boolean(sec[field]);
  }
  return redacted;
}

module.exports = {
  resolveLib,
  CONTAINER_LIB,
  DEFAULTS,
  SECRET_FIELDS,
  SITE_DEFAULTS,
  DEFAULT_FINGERPRINT_PRESET,
  CHANNELS,
  PROXY_ENGINES,
  PERSISTENCE_MODES,
  EGRESS_MODES,
  ISOLATION_MODES,
  getVolumeDir,
  configPath,
  sitesPath,
  presetsPath,
  secretsPath,
  loadConfig,
  saveConfig,
  sanitizeConfig,
  normalizeDataPlaneOrigin,
  resolveDataPlaneNavigation,
  isLoopbackHost,
  normalizeHostname,
  normalizeHostPattern,
  normalizeSiteId,
  normalizeSite,
  loadSites,
  loadSiteIssues,
  saveSites,
  getSite,
  upsertSite,
  deleteSite,
  inferLocaleFromAcceptLanguage,
  normalizePreset,
  loadPresets,
  savePresets,
  getPreset,
  upsertPreset,
  deletePreset,
  loadSecrets,
  saveSecrets,
  getEncryptionKeyBuffer,
  decodeEncryptionKey,
  writeJsonAtomic,
  publicView
};
