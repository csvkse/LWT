'use strict';

/**
 * Configuration and secret storage for the Web VS Code bridge.
 *
 * The storage mechanics (atomic writes, secret separation, token generation)
 * live in the shared runtime library. This module owns only what is specific to
 * coderaft: the default values and the field-level validation rules.
 *
 * @module web-vscode/config
 */

const fs = require('node:fs');
const path = require('node:path');
const { resolveLib } = require('./runtime-lib');
const { createConfigStore } = resolveLib('config');

const VOLUME_DIR = process.env.WEBVSCODE_VOLUME_DIR || path.join(__dirname, '..', 'storage');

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
 * The manifest declares `network.extraPorts: [{ name: "web", env: "VSCODE_WEB_PORT" }]`.
 * The platform injects the allocated value (which may differ from 18087 after
 * conflict avoidance), so the IDE listener must follow it.
 *
 * @returns {number|null} Assigned port, or null when the platform did not inject one.
 */
function platformWebPort() {
  const raw = process.env.VSCODE_WEB_PORT || process.env.LWT_PLUGIN_PORT_WEB || '';
  const port = Number.parseInt(raw, 10);
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : null;
}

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
  vscodePort: platformWebPort() || 18087,
  autoStartVscode: false,
  // Default workspace opened when the IDE starts. Scoped to the plugin volume
  // so an accidental start can never expose the host root.
  workspacesRoot: defaultWorkspacesRoot(),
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

/** Project an incoming patch onto known keys, coercing the types that matter. */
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

/**
 * Normalise the config that is in effect.
 *
 * A platform-assigned port outranks whatever is persisted: the ingress target
 * ({port:web}) already points at the assigned value, so a stale config.json
 * must not drag the IDE listener somewhere else.
 */
function sanitizeConfig(merged) {
  const next = { ...merged };
  const port = Number.parseInt(next.vscodePort, 10);
  next.vscodePort = platformWebPort()
    || (Number.isFinite(port) && port >= 1024 && port <= 65535 ? port : DEFAULT_CONFIG.vscodePort);
  next.listenHost = next.listenHost === '127.0.0.1' ? '127.0.0.1' : '0.0.0.0';
  if (!Array.isArray(next.extraArgs)) next.extraArgs = [];
  return next;
}

const store = createConfigStore({
  volumeDir: VOLUME_DIR,
  defaults: DEFAULT_CONFIG,
  secretFields: SECRET_FIELDS,
  pick: pickKnown,
  validate: sanitizeConfig
});

// Named exports are listed explicitly (rather than only via `module.exports =
// {...}`) because Node's ESM interop uses a static analyser that gives up on
// member-expression values, which would leave `import { loadConfig }` undefined.
module.exports = {
  CONFIG_PATH: store.configPath,
  SECRETS_PATH: store.secretsPath,
  DEFAULT_CONFIG,
  VOLUME_DIR,
  ensureDir: store.ensureDir,
  readJson: store.readJson,
  writeJsonAtomic: store.writeJsonAtomic,
  loadConfig: store.loadConfig,
  saveConfig: store.saveConfig,
  loadSecrets: store.loadSecrets,
  saveSecrets: store.saveSecrets,
  publicConfig: () => store.publicView(store.loadConfig(), store.loadSecrets())
};

exports.CONFIG_PATH = module.exports.CONFIG_PATH;
exports.SECRETS_PATH = module.exports.SECRETS_PATH;
exports.DEFAULT_CONFIG = DEFAULT_CONFIG;
exports.VOLUME_DIR = VOLUME_DIR;
exports.ensureDir = module.exports.ensureDir;
exports.readJson = module.exports.readJson;
exports.writeJsonAtomic = module.exports.writeJsonAtomic;
exports.loadConfig = module.exports.loadConfig;
exports.saveConfig = module.exports.saveConfig;
exports.loadSecrets = module.exports.loadSecrets;
exports.saveSecrets = module.exports.saveSecrets;
exports.publicConfig = module.exports.publicConfig;
