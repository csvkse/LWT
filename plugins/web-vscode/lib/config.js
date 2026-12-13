'use strict';

/**
 * Configuration and secret storage for the Web VS Code bridge.
 *
 * Two files, both inside the plugin data volume:
 *   config.json   — non-sensitive settings, safe to show and export.
 *   secrets.json  — bridge token, mode 0600, never echoed.
 *
 * Keeping secrets out of plugin.json means a manifest edit, plugin reimport or
 * hot update can never leak them into Git.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const VOLUME_DIR = process.env.WEBVSCODE_VOLUME_DIR || path.join(__dirname, '..', 'storage');
const CONFIG_PATH = path.join(VOLUME_DIR, 'config.json');
const SECRETS_PATH = path.join(VOLUME_DIR, 'secrets.json');

const DEFAULT_CONFIG = {
  // coderaft version installed from npm. It bundles the VS Code server, so this
  // single field controls the IDE version.
  coderaftVersion: '0.0.45',
  nodeVersion: process.env.WEBVSCODE_NODE_VERSION || '24.24.0',
  npmRegistry: 'https://registry.npmmirror.com',
  // The IDE data plane. coderaft must accept WebSocket upgrades, which the
  // platform ingress (http_reverse_proxy) does not forward; the console embeds
  // this port in a full-screen iframe instead.
  //
  // 0.0.0.0 is required for the development container because only
  // 18080-18090 / 10801-10815 are published. Production should narrow this to
  // 127.0.0.1 and reach it through EasyTier or the bridge reverse proxy.
  listenHost: '0.0.0.0',
  vscodePort: 18087,
  autoStartVscode: false,
  // Default workspace opened when the IDE starts. Scoped to the plugin volume
  // so an accidental start can never expose the host root.
  workspacesRoot: path.join(VOLUME_DIR, 'workspaces'),
  // Passed through to coderaft. Deliberately no connection token: the console
  // and ingress already carry the platform session, and a token in a URL would
  // be logged by the bridge and by browser history.
  extraArgs: [],
  // Claude Code credential hand-off. The IDE runs with HOME in the plugin
  // volume, so claude cannot find $HOME/.claude/settings.json and would fall
  // back to api.anthropic.com. When enabled, the bridge reads one existing
  // settings.json (read-only) and forwards its env block to the IDE process.
  injectClaudeEnv: true,
  // Explicit settings.json path. Empty means: probe the CloudCLI volume first,
  // then /root/.claude/settings.json.
  claudeConfigSource: ''
};

/** Fields the API never returns in clear text. */
const SECRET_FIELDS = ['bridgeToken'];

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

/** Atomic write: same-directory temp file, then rename. */
function writeJsonAtomic(file, value, mode) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: mode || 0o600 });
  fs.renameSync(tmp, file);
  if (mode) {
    try { fs.chmodSync(file, mode); } catch { /* best effort on non-POSIX */ }
  }
}

function pickKnown(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    if (!(key in input)) continue;
    const value = input[key];
    if (key === 'extraArgs') {
      if (Array.isArray(value)) out[key] = value.map(String).filter((item) => item.length > 0);
      continue;
    }
    if (key === 'vscodePort') {
      const port = Number.parseInt(value, 10);
      if (Number.isInteger(port) && port >= 1024 && port <= 65535) out[key] = port;
      continue;
    }
    if (key === 'autoStartVscode') {
      out[key] = value === true || value === 'true';
      continue;
    }
    if (key === 'injectClaudeEnv') {
      out[key] = value === true || value === 'true';
      continue;
    }
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

function loadConfig() {
  const stored = readJson(CONFIG_PATH, {});
  return { ...DEFAULT_CONFIG, ...pickKnown(stored) };
}

function saveConfig(patch) {
  const merged = { ...loadConfig(), ...pickKnown(patch) };
  writeJsonAtomic(CONFIG_PATH, merged, 0o600);
  return merged;
}

function loadSecrets() {
  const stored = readJson(SECRETS_PATH, {});
  if (!stored.bridgeToken) {
    stored.bridgeToken = crypto.randomBytes(24).toString('hex');
    writeJsonAtomic(SECRETS_PATH, stored, 0o600);
  }
  return stored;
}

/** Config as the API returns it: secrets replaced with a boolean flag. */
function publicConfig() {
  const config = loadConfig();
  const secrets = loadSecrets();
  const redacted = { ...config };
  for (const field of SECRET_FIELDS) {
    redacted[`${field}Set`] = Boolean(secrets[field]);
  }
  return redacted;
}

module.exports = {
  CONFIG_PATH,
  SECRETS_PATH,
  DEFAULT_CONFIG,
  VOLUME_DIR,
  ensureDir,
  readJson,
  writeJsonAtomic,
  loadConfig,
  saveConfig,
  loadSecrets,
  publicConfig
};
