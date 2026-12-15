'use strict';

/**
 * Configuration, secret storage, and non-destructive Paseo config.json merging.
 *
 * The bridge persists its own control-plane settings in `<volume>/config.json`
 * and secrets in `<volume>/secrets.json` (0600). Before Paseo starts, the
 * bridge deep-merges managed keys into `$PASEO_HOME/config.json` without
 * clobbering user-defined `agents.providers`, `daemon.agentProfiles`,
 * `daemon.terminalProfiles`, or `plugins`.
 *
 * @module paseo/config
 */

const fs = require('node:fs');
const path = require('node:path');
const { resolveLib } = require('./runtime-lib');
const { createConfigStore } = resolveLib('config');

const VOLUME_DIR = process.env.PASEO_VOLUME_DIR || path.join(__dirname, '..', 'storage');
const PASEO_SCHEMA_URL = 'https://paseo.sh/schemas/paseo.config.v1.json';
const VALID_LOG_LEVELS = new Set(['trace', 'debug', 'info', 'warn', 'error', 'fatal']);

function defaultWorkspacesRoot() {
  const projected = (process.env.LWT_WORKSPACES_ROOT || '').trim();
  for (const candidate of [projected, '/data/lwt/works', '/workspaces', '/var/works']) {
    if (!path.isAbsolute(candidate)) continue;
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) return candidate;
    } catch { /* try next */ }
  }
  return path.join(VOLUME_DIR, 'workspaces');
}

function platformWebPort() {
  const raw = process.env.PASEO_WEB_PORT || process.env.LWT_PLUGIN_PORT_WEB || '';
  const port = Number.parseInt(raw, 10);
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : null;
}

const DEFAULT_CONFIG = {
  paseoVersion: '0.21.3',
  nodeVersion: process.env.PASEO_NODE_VERSION || '22.24.0',
  npmRegistry: 'https://registry.npmmirror.com',
  binaryMirrors: {
    'node-pty': 'https://registry.npmmirror.com/-/binary/node-pty'
  },
  listenHost: '0.0.0.0',
  paseoPort: platformWebPort() || 18089,
  autoStartPaseo: true,
  workspacesRoot: defaultWorkspacesRoot(),
  worktreesRoot: path.join(VOLUME_DIR, 'worktrees'),
  worktreePortRange: '20000-29999',
  // Feature & daemon toggles matching the recommended self-hosted baseline.
  enableWebUi: true,
  enableRelay: false,
  enableMcp: true,
  enableMcpServer: false,
  enableTools: true,
  enableBrowserTools: true,
  enableTerminalAgentHooks: true,
  autoArchiveAfterMerge: false,
  idleRuntimeCleanup: true,
  resumeOnStartup: true,
  catalogRefreshTimeoutMs: 60000,
  enableDictation: false,
  enableVoiceMode: false,
  logLevel: 'info',
  // Expose `paseo` CLI shim on container PATH so PTY terminals can run `paseo ls`.
  exposeCliOnPath: true,
  cliShimDir: '/usr/local/sbin',
  // IS_SANDBOX=1 lets root-container Claude Code sessions use bypass permissions.
  extraEnv: { IS_SANDBOX: '1' }
};

/** Fields the API never returns in clear text. */
const SECRET_FIELDS = ['paseoPassword', 'bridgeToken', 'anthropicApiKey', 'openaiApiKey'];

function pickKnown(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    if (Object.prototype.hasOwnProperty.call(input, key)) out[key] = input[key];
  }
  return out;
}

function sanitizeConfig(merged) {
  const next = { ...merged };
  const port = Number.parseInt(next.paseoPort, 10);
  next.paseoPort = platformWebPort()
    || (Number.isFinite(port) && port >= 1024 && port <= 65535 ? port : DEFAULT_CONFIG.paseoPort);

  next.listenHost = next.listenHost === '127.0.0.1' ? '127.0.0.1' : '0.0.0.0';
  next.allowRemote = next.listenHost === '0.0.0.0';

  if (!VALID_LOG_LEVELS.has(next.logLevel)) {
    next.logLevel = DEFAULT_CONFIG.logLevel;
  }

  const refreshMs = Number.parseInt(next.catalogRefreshTimeoutMs, 10);
  next.catalogRefreshTimeoutMs = Number.isFinite(refreshMs) && refreshMs >= 5000 && refreshMs <= 300000
    ? refreshMs
    : DEFAULT_CONFIG.catalogRefreshTimeoutMs;

  if (!next.binaryMirrors || typeof next.binaryMirrors !== 'object') {
    next.binaryMirrors = { ...DEFAULT_CONFIG.binaryMirrors };
  }
  if (!next.extraEnv || typeof next.extraEnv !== 'object') {
    next.extraEnv = {};
  }
  if (!Object.prototype.hasOwnProperty.call(next.extraEnv, 'IS_SANDBOX')) {
    next.extraEnv = { ...next.extraEnv, IS_SANDBOX: DEFAULT_CONFIG.extraEnv.IS_SANDBOX };
  }

  for (const field of SECRET_FIELDS) delete next[field];
  return next;
}

const store = createConfigStore({
  volumeDir: VOLUME_DIR,
  defaults: DEFAULT_CONFIG,
  secretFields: SECRET_FIELDS,
  pick: pickKnown,
  validate: sanitizeConfig
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Recursive deep merge where `patch` overrides leaf keys in `base` while
 * keeping all sibling keys (such as `agents.providers`, `daemon.agentProfiles`,
 * `plugins`, `daemon.terminalProfiles`) untouched.
 */
function deepMerge(base, patch) {
  const out = isPlainObject(base) ? { ...base } : {};
  if (!isPlainObject(patch)) return out;
  for (const [key, value] of Object.entries(patch)) {
    if (isPlainObject(value) && isPlainObject(out[key])) {
      out[key] = deepMerge(out[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** Build the managed subset of `$PASEO_HOME/config.json` from bridge config. */
function buildPaseoConfigPatch(config) {
  const listenHost = config.listenHost === '127.0.0.1' ? '127.0.0.1' : '0.0.0.0';
  const port = config.paseoPort || DEFAULT_CONFIG.paseoPort;
  const logLevel = VALID_LOG_LEVELS.has(config.logLevel) ? config.logLevel : 'info';

  const patch = {
    $schema: PASEO_SCHEMA_URL,
    version: 1,
    daemon: {
      listen: `${listenHost}:${port}`,
      hostnames: true,
      trustedProxies: true,
      relay: {
        enabled: Boolean(config.enableRelay)
      },
      mcp: {
        enabled: Boolean(config.enableMcp),
        injectIntoAgents: Boolean(config.enableMcp)
      },
      tools: {
        enabled: Boolean(config.enableTools),
        groups: {
          orchestration: Boolean(config.enableTools),
          schedules: Boolean(config.enableTools),
          changeRequests: Boolean(config.enableTools),
          browser: Boolean(config.enableTools && config.enableBrowserTools)
        }
      },
      browserTools: {
        enabled: Boolean(config.enableBrowserTools)
      },
      enableTerminalAgentHooks: Boolean(config.enableTerminalAgentHooks),
      autoArchiveAfterMerge: Boolean(config.autoArchiveAfterMerge)
    },
    agents: {
      idleRuntimeCleanup: Boolean(config.idleRuntimeCleanup),
      resumeOnStartup: Boolean(config.resumeOnStartup),
      catalogRefreshTimeoutMs: config.catalogRefreshTimeoutMs || 60000
    },
    worktrees: {
      root: config.worktreesRoot || path.join(VOLUME_DIR, 'worktrees')
    },
    pluginsEnabled: true,
    features: {
      webUi: {
        enabled: Boolean(config.enableWebUi)
      },
      dictation: {
        enabled: Boolean(config.enableDictation)
      },
      voiceMode: {
        enabled: Boolean(config.enableVoiceMode)
      }
    },
    log: {
      console: {
        level: logLevel,
        format: 'pretty'
      },
      file: {
        level: logLevel,
        path: 'daemon.log',
        rotate: {
          maxSize: '10m',
          maxFiles: 3
        }
      }
    }
  };

  if (config.worktreePortRange && String(config.worktreePortRange).trim()) {
    patch.worktrees.servicePorts = {
      range: String(config.worktreePortRange).trim()
    };
  }

  return patch;
}

function paseoConfigPath(paseoHomeDir) {
  return path.join(paseoHomeDir, 'config.json');
}

function readPaseoConfig(paseoHomeDir) {
  return store.readJson(paseoConfigPath(paseoHomeDir), {});
}

/** Merge bridge-managed fields into `$PASEO_HOME/config.json` without losing user customizations. */
function syncPaseoConfig(config, paseoHomeDir) {
  store.ensureDir(paseoHomeDir);
  const filePath = paseoConfigPath(paseoHomeDir);
  const existing = store.readJson(filePath, {});
  const merged = deepMerge(existing, buildPaseoConfigPatch(config));
  // Paseo 0.21.x uses a strict Zod schema for `daemon` and rejects `mcpServer`.
  if (merged.daemon && Object.prototype.hasOwnProperty.call(merged.daemon, 'mcpServer')) {
    delete merged.daemon.mcpServer;
  }
  store.writeJsonAtomic(filePath, merged, 0o600);
  return merged;
}

/** Save user-edited `$PASEO_HOME/config.json` directly after basic structural checks. */
function writePaseoConfigRaw(paseoHomeDir, nextConfig) {
  if (!isPlainObject(nextConfig)) {
    throw new Error('Paseo config must be a JSON object');
  }
  store.ensureDir(paseoHomeDir);
  const filePath = paseoConfigPath(paseoHomeDir);
  const normalized = {
    $schema: nextConfig.$schema || PASEO_SCHEMA_URL,
    version: Number.isInteger(nextConfig.version) ? nextConfig.version : 1,
    ...nextConfig
  };
  store.writeJsonAtomic(filePath, normalized, 0o600);
  return normalized;
}

module.exports = {
  VOLUME_DIR,
  PASEO_SCHEMA_URL,
  CONFIG_PATH: store.configPath,
  SECRETS_PATH: store.secretsPath,
  DEFAULT_CONFIG,
  SECRET_FIELDS,
  loadConfig: store.loadConfig,
  saveConfig: store.saveConfig,
  loadSecrets: store.loadSecrets,
  saveSecrets: store.saveSecrets,
  publicView: (config, secrets) => {
    const redacted = store.publicView(config, secrets);
    const flags = {};
    for (const field of SECRET_FIELDS) flags[field] = Boolean(redacted[`${field}Set`]);
    return { config: redacted, secrets: flags };
  },
  writeJsonAtomic: store.writeJsonAtomic,
  ensureDir: store.ensureDir,
  readJson: store.readJson,
  deepMerge,
  buildPaseoConfigPatch,
  paseoConfigPath,
  readPaseoConfig,
  syncPaseoConfig,
  writePaseoConfigRaw
};

exports.VOLUME_DIR = VOLUME_DIR;
exports.PASEO_SCHEMA_URL = PASEO_SCHEMA_URL;
exports.CONFIG_PATH = module.exports.CONFIG_PATH;
exports.SECRETS_PATH = module.exports.SECRETS_PATH;
exports.DEFAULT_CONFIG = DEFAULT_CONFIG;
exports.SECRET_FIELDS = SECRET_FIELDS;
exports.loadConfig = module.exports.loadConfig;
exports.saveConfig = module.exports.saveConfig;
exports.loadSecrets = module.exports.loadSecrets;
exports.saveSecrets = module.exports.saveSecrets;
exports.publicView = module.exports.publicView;
exports.writeJsonAtomic = module.exports.writeJsonAtomic;
exports.ensureDir = module.exports.ensureDir;
exports.readJson = module.exports.readJson;
exports.deepMerge = deepMerge;
exports.buildPaseoConfigPatch = buildPaseoConfigPatch;
exports.paseoConfigPath = paseoConfigPath;
exports.readPaseoConfig = readPaseoConfig;
exports.syncPaseoConfig = syncPaseoConfig;
exports.writePaseoConfigRaw = writePaseoConfigRaw;
