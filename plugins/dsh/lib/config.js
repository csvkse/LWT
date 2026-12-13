'use strict';

/**
 * Configuration and secret storage for the dsh bridge.
 *
 * Only the defaults and the sanitisation rules are plugin-specific; the
 * storage mechanics come from the shared runtime library.
 *
 * @module dsh/config
 */

const path = require('node:path');
const { resolveLib } = require('./runtime-lib');
const { createConfigStore } = resolveLib('config');

const VOLUME_DIR = process.env.DSH_VOLUME_DIR || path.join(__dirname, '..', 'storage');

const DEFAULT_CONFIG = {
  // dsh version installed from npm. It pins every @deepseek-ai package.
  dshVersion: '0.2.2-rc.5',
  nodeVersion: process.env.DSH_NODE_VERSION || '24.24.0',
  npmRegistry: 'https://registry.npmmirror.com',
  // dsh refuses wildcard binds, so the IDE-side listener must name an address.
  // 0.0.0.0 is what the development container publishes; the bridge itself and
  // the ingress always reach dsh over loopback.
  listenHost: '0.0.0.0',
  // dsh web data plane. Reached by the browser through subpath_proxy, which is
  // why no separate published port is needed.
  dshPort: 18082,
  // Start dsh web together with the bridge. A bridge restart (plugin restart,
  // hot update, crash recovery) takes the child process with it; leaving this
  // off means the workbench answers 502 until someone presses Start.
  autoStartDsh: true,
  workspacesRoot: path.join(VOLUME_DIR, 'workspaces'),
  // dsh keeps profiles, sessions and the browser session key under DSH_HOME.
  dshHome: path.join(VOLUME_DIR, 'home'),
  // Provider endpoint overrides. Empty means "use dsh's own defaults".
  deepseekBaseUrl: '',
  defaultModel: 'deepseek-v4-flash',
  // Extra authorities dsh's /api browser-trust fence accepts, comma separated.
  // Behind the platform's subpath proxy the browser authority (host:port) is not
  // loopback, so it must be listed here or every /api call returns 403.
  trustedHosts: '',
  // Passed through as extra environment for the dsh process.
  extraEnv: {}
};

/** Fields the API never returns in clear text. */
const SECRET_FIELDS = ['bridgeToken', 'deepseekApiKey'];

function pickKnown(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    if (!(key in input)) continue;
    const value = input[key];
    if (key === 'dshPort') {
      const port = Number.parseInt(value, 10);
      if (Number.isInteger(port) && port >= 1024 && port <= 65535) out[key] = port;
      continue;
    }
    if (key === 'autoStartDsh') {
      out[key] = value === true || value === 'true';
      continue;
    }
    if (key === 'extraEnv') {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        out[key] = Object.fromEntries(
          Object.entries(value).filter(([, v]) => typeof v === 'string')
        );
      }
      continue;
    }
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

function sanitizeConfig(merged) {
  const next = { ...merged };
  const port = Number.parseInt(next.dshPort, 10);
  next.dshPort = Number.isFinite(port) && port >= 1024 && port <= 65535
    ? port
    : DEFAULT_CONFIG.dshPort;
  next.listenHost = next.listenHost === '127.0.0.1' ? '127.0.0.1' : '0.0.0.0';
  next.allowRemote = next.listenHost === '0.0.0.0';
  if (!next.extraEnv || typeof next.extraEnv !== 'object') next.extraEnv = {};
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
  // only those booleans so callers can read either shape.
  publicView: (config, secrets) => {
    const redacted = store.publicView(config, secrets);
    const flags = {};
    for (const field of SECRET_FIELDS) flags[field] = Boolean(redacted[`${field}Set`]);
    return { config: redacted, secrets: flags };
  },
  writeJsonAtomic: store.writeJsonAtomic,
  readJson: store.readJson,
  ensureDir: store.ensureDir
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
exports.readJson = module.exports.readJson;
exports.ensureDir = module.exports.ensureDir;
