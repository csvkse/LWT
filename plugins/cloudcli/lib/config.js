'use strict';

/**
 * Configuration and secret storage for the CloudCLI bridge.
 *
 * Two files, both inside the plugin data volume:
 *   config.json   — non-sensitive settings, safe to show and export.
 *   secrets.json  — API keys and the bridge token, mode 0600, never echoed.
 *
 * Keeping secrets out of plugin.json means a manifest edit, plugin reimport or
 * hot update can never leak them into Git.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const VOLUME_DIR = process.env.CLOUDCLI_VOLUME_DIR || path.join(__dirname, '..', 'storage');
const CONFIG_PATH = path.join(VOLUME_DIR, 'config.json');
const SECRETS_PATH = path.join(VOLUME_DIR, 'secrets.json');

const DEFAULT_CONFIG = {
  cloudcliVersion: '1.37.13',
  nodeVersion: process.env.CLOUDCLI_NODE_VERSION || '22.24.0',
  npmRegistry: 'https://registry.npmmirror.com',
  binaryMirrors: {
    'better-sqlite3': 'https://registry.npmmirror.com/-/binary/better-sqlite3',
    'node-pty': 'https://registry.npmmirror.com/-/binary/node-pty'
  },
  // CloudCLI must be reachable from the browser. In the development image the
  // 18080-18090 range is published, so 0.0.0.0 is required for that path; the
  // platform ingress only ever reaches the bridge on loopback. Set
  // 127.0.0.1 to keep the UI container-local.
  listenHost: '0.0.0.0',
  // Must stay inside the development container's published range
  // (18080-18090) so the browser can reach CloudCLI without a rewrite proxy.
  cloudcliPort: 18086,
  autoStartCloudcli: true,
  provider: 'claude',
  workspacesRoot: path.join(VOLUME_DIR, 'workspaces'),
  claudeConfigDir: path.join(VOLUME_DIR, 'home', '.claude'),
  codexHome: path.join(VOLUME_DIR, 'home', '.codex'),
  opencodeConfigDir: path.join(VOLUME_DIR, 'home', '.config', 'opencode'),
  claudeCliPathOverride: '',
  // Expose the bundled claude/codex on the container PATH so the platform PTY
  // terminal can use them. The shim directory must be on PATH already
  // (/usr/local/sbin or /usr/local/bin), so no shell rc file is edited.
  exposeAgentsOnPath: true,
  agentShimDir: '/usr/local/sbin',
  // Provider credentials live in secrets.json, not here; extraEnv is only for
  // non-sensitive process-level settings.
  //
  // IS_SANDBOX is the CLI's own acknowledgement that it runs inside a
  // disposable sandbox. Without it, when the process is root (which this
  // container always is), Claude Code refuses --dangerously-skip-permissions and
  // every bypassPermissions run fails. Only set when the operator has not
  // already chosen a value.
  extraEnv: { IS_SANDBOX: '1' }
};

/** Fields the API never returns in clear text. */
const SECRET_FIELDS = ['agentApiKey', 'bridgeToken', 'anthropicApiKey'];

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
    if (Object.prototype.hasOwnProperty.call(input, key)) out[key] = input[key];
  }
  return out;
}

function sanitizeConfig(raw) {
  const merged = { ...DEFAULT_CONFIG, ...pickKnown(raw) };
  // Guard the two values whose wrong type breaks startup.
  const port = Number.parseInt(merged.cloudcliPort, 10);
  merged.cloudcliPort = Number.isFinite(port) && port >= 1024 && port <= 65535 ? port : DEFAULT_CONFIG.cloudcliPort;
  // Only two binds are meaningful: loopback (container-only) or all interfaces
  // (needed when the browser connects through a published container port).
  merged.listenHost = merged.listenHost === '127.0.0.1' ? '127.0.0.1' : '0.0.0.0';
  // CloudCLI's own account gate still applies on every interface.
  merged.allowRemote = merged.listenHost === '0.0.0.0';
  if (!merged.binaryMirrors || typeof merged.binaryMirrors !== 'object') {
    merged.binaryMirrors = { ...DEFAULT_CONFIG.binaryMirrors };
  }
  if (!merged.extraEnv || typeof merged.extraEnv !== 'object') {
    merged.extraEnv = {};
  }
  // A config saved before IS_SANDBOX existed has extraEnv without it, so the
  // new default would otherwise never reach an upgraded install. The operator's
  // own value always wins.
  if (!Object.prototype.hasOwnProperty.call(merged.extraEnv, 'IS_SANDBOX')) {
    merged.extraEnv = { ...merged.extraEnv, IS_SANDBOX: DEFAULT_CONFIG.extraEnv.IS_SANDBOX };
  }
  // Secrets must never travel through config.json.
  for (const field of SECRET_FIELDS) delete merged[field];
  return merged;
}

function loadSecrets() {
  const raw = readJson(SECRETS_PATH, {});
  const secrets = { agentApiKey: '', bridgeToken: '', anthropicApiKey: '' };
  if (typeof raw.agentApiKey === 'string') secrets.agentApiKey = raw.agentApiKey;
  if (typeof raw.anthropicApiKey === 'string') secrets.anthropicApiKey = raw.anthropicApiKey;
  if (typeof raw.bridgeToken === 'string') secrets.bridgeToken = raw.bridgeToken;
  if (!secrets.bridgeToken) {
    secrets.bridgeToken = crypto.randomBytes(24).toString('hex');
    writeJsonAtomic(SECRETS_PATH, secrets, 0o600);
  }
  return secrets;
}

function saveSecrets(patch) {
  const current = loadSecrets();
  const next = { ...current };
  for (const field of SECRET_FIELDS) {
    if (patch && Object.prototype.hasOwnProperty.call(patch, field)) {
      next[field] = typeof patch[field] === 'string' ? patch[field].trim() : '';
    }
  }
  if (!next.bridgeToken) next.bridgeToken = crypto.randomBytes(24).toString('hex');
  writeJsonAtomic(SECRETS_PATH, next, 0o600);
  return next;
}

function loadConfig() {
  return sanitizeConfig(readJson(CONFIG_PATH, {}));
}

function saveConfig(patch) {
  const next = sanitizeConfig({ ...loadConfig(), ...pickKnown(patch) });
  writeJsonAtomic(CONFIG_PATH, next, 0o644);
  return next;
}

/** Config shaped for the UI: secrets replaced by presence flags. */
function publicView(config, secrets) {
  return {
    config,
    secrets: {
      agentApiKey: Boolean(secrets.agentApiKey),
      bridgeToken: Boolean(secrets.bridgeToken),
      anthropicApiKey: Boolean(secrets.anthropicApiKey)
    }
  };
}

module.exports = {
  VOLUME_DIR,
  CONFIG_PATH,
  SECRETS_PATH,
  DEFAULT_CONFIG,
  SECRET_FIELDS,
  loadConfig,
  saveConfig,
  loadSecrets,
  saveSecrets,
  publicView,
  writeJsonAtomic,
  ensureDir,
  readJson
};
