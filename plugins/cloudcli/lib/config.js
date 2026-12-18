'use strict';

/**
 * Configuration and secret storage for the CloudCLI bridge.
 *
 * The storage mechanics (atomic writes, secret separation, token generation)
 * live in the shared runtime library. This module owns only what is specific to
 * CloudCLI: the default values and the field-level sanitisation rules.
 *
 * @module cloudcli/config
 */

const fs = require('node:fs');
const path = require('node:path');
const { resolveLib } = require('./runtime-lib');
const { createConfigStore } = resolveLib('config');

const VOLUME_DIR = process.env.CLOUDCLI_VOLUME_DIR || path.join(__dirname, '..', 'storage');

function defaultWorkspacesRoot() {
  const projected = (process.env.LWT_WORKSPACES_ROOT || '').trim();
  for (const candidate of [projected, '/data/lwt/works', '/workspaces', '/var/works']) {
    if (!candidate || !path.isAbsolute(candidate)) continue;
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) return candidate;
    } catch { /* try next */ }
  }
  return path.join(VOLUME_DIR, 'workspaces');
}

/**
 * Port the platform assigned to the named `web` extra port.
 *
 * The manifest declares `network.extraPorts: [{ name: "web", env: "CLOUDCLI_WEB_PORT" }]`.
 * The platform injects the allocated value (which may differ from 18086 after
 * conflict avoidance), so the listener must follow it rather than a stale
 * config.json.
 *
 * @returns {number|null} Assigned port, or null when the platform did not inject one.
 */
function platformWebPort() {
  const raw = process.env.CLOUDCLI_WEB_PORT || process.env.LWT_PLUGIN_PORT_WEB || '';
  const port = Number.parseInt(raw, 10);
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : null;
}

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
  // The platform's named port wins whenever it injected one.
  cloudcliPort: platformWebPort() || 18086,
  autoStartCloudcli: true,
  provider: 'claude',
  workspacesRoot: defaultWorkspacesRoot(),
  claudeConfigDir: path.join(VOLUME_DIR, 'home', '.claude'),
  codexHome: path.join(VOLUME_DIR, 'home', '.codex'),
  opencodeConfigDir: path.join(VOLUME_DIR, 'home', '.config', 'opencode'),
  claudeCliPathOverride: '',
  // Expose the bundled claude/codex to processes CloudCLI spawns (and its Shell
  // tab) via a private shim directory inside the plugin volume. Shared PATH
  // entries are owned by agents-hub; agentShimDir is kept only for config
  // compatibility and is ignored.
  exposeAgentsOnPath: true,
  agentShimDir: '',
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

function pickKnown(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    if (Object.prototype.hasOwnProperty.call(input, key)) out[key] = input[key];
  }
  return out;
}

/**
 * Normalise a merged configuration. Runs only when values actually came from
 * disk or a patch, so the documented defaults never fail their own rules.
 */
function sanitizeConfig(merged) {
  const next = { ...merged };
  // Guard the two values whose wrong type breaks startup.
  const port = Number.parseInt(next.cloudcliPort, 10);
  // A platform-assigned port outranks whatever is persisted: the `web` extra
  // port and the ingress target already point at the assigned value.
  next.cloudcliPort = platformWebPort()
    || (Number.isFinite(port) && port >= 1024 && port <= 65535 ? port : DEFAULT_CONFIG.cloudcliPort);
  // Only two binds are meaningful: loopback (container-only) or all interfaces
  // (needed when the browser connects through a published container port).
  next.listenHost = next.listenHost === '127.0.0.1' ? '127.0.0.1' : '0.0.0.0';
  // CloudCLI's own account gate still applies on every interface.
  next.allowRemote = next.listenHost === '0.0.0.0';
  if (!next.binaryMirrors || typeof next.binaryMirrors !== 'object') {
    next.binaryMirrors = { ...DEFAULT_CONFIG.binaryMirrors };
  }
  if (!next.extraEnv || typeof next.extraEnv !== 'object') {
    next.extraEnv = {};
  }
  // A config saved before IS_SANDBOX existed has extraEnv without it, so the
  // new default would otherwise never reach an upgraded install. The operator's
  // own value always wins.
  if (!Object.prototype.hasOwnProperty.call(next.extraEnv, 'IS_SANDBOX')) {
    next.extraEnv = { ...next.extraEnv, IS_SANDBOX: DEFAULT_CONFIG.extraEnv.IS_SANDBOX };
  }
  // Legacy deployments persisted a global shim directory; the private directory
  // inside the plugin volume is now the only publish target.
  next.agentShimDir = '';
  // Secrets must never travel through config.json.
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

module.exports = {
  VOLUME_DIR,
  CONFIG_PATH: store.configPath,
  SECRETS_PATH: store.secretsPath,
  DEFAULT_CONFIG,
  SECRET_FIELDS,
  loadConfig: store.loadConfig,
  saveConfig: store.saveConfig,
  loadSecrets: store.loadSecrets,
  saveSecrets: store.saveSecrets,
  // The bridge exposes config and secret-presence flags side by side. `redacted`
  // is the flat view (config keys plus `<field>Set` booleans); `secrets` mirrors
  // only those booleans so the UI never receives a config value in `secrets`.
  publicView: (config, secrets) => {
    const redacted = store.publicView(config, secrets);
    const flags = {};
    for (const field of SECRET_FIELDS) flags[field] = Boolean(redacted[`${field}Set`]);
    return { config: redacted, secrets: flags };
  },
  writeJsonAtomic: store.writeJsonAtomic,
  ensureDir: store.ensureDir,
  readJson: store.readJson
};

// Explicit assignments: Node's ESM interop static analyser cannot read
// member-expression values out of a `module.exports = {...}` literal, so
// `import { loadConfig }` would otherwise be undefined in tests.
exports.VOLUME_DIR = VOLUME_DIR;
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
