'use strict';

/**
 * Control-plane configuration and secret storage for the Orca bridge.
 *
 * Settings live in `<volume>/config.json` and secrets (bridgeToken) in
 * `<volume>/secrets.json` (0600).
 *
 * @module orca/config
 */

const fs = require('node:fs');
const path = require('node:path');
const { resolveLib } = require('./runtime-lib');
const { createConfigStore } = resolveLib('config');

const VOLUME_DIR = process.env.ORCA_VOLUME_DIR || path.join(__dirname, '..', 'storage');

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

function platformServePort() {
  const raw = process.env.ORCA_SERVE_PORT || process.env.LWT_PLUGIN_PORT_WEB || '';
  const port = Number.parseInt(raw, 10);
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : null;
}

const DEFAULT_CONFIG = {
  orcaVersion: '1.4.315',
  downloadBaseUrl: 'https://github.com/stablyai/orca/releases/download',
  includeWebClient: true,
  listenHost: '127.0.0.1',
  servePort: platformServePort() || 18106,
  pairingAddress: '',
  allowPublic: false,
  refusePublic: true,
  enableWebClient: true,
  mobileWorkbenchStyle: 'on',
  grantDesktopControl: false,
  autoStartOrca: true,
  workspacesRoot: defaultWorkspacesRoot(),
  exposeCliOnPath: true,
  cliShimDir: '/usr/local/sbin',
  extraEnv: { IS_SANDBOX: '1' }
};

const SECRET_FIELDS = ['bridgeToken'];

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
  const port = Number.parseInt(next.servePort, 10);
  next.servePort = platformServePort()
    || (Number.isFinite(port) && port >= 1024 && port <= 65535 ? port : DEFAULT_CONFIG.servePort);

  next.listenHost = next.listenHost === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1';
  next.orcaVersion = String(next.orcaVersion || DEFAULT_CONFIG.orcaVersion).trim().replace(/^v/, '')
    || DEFAULT_CONFIG.orcaVersion;
  next.downloadBaseUrl = String(next.downloadBaseUrl || DEFAULT_CONFIG.downloadBaseUrl).trim().replace(/\/+$/, '')
    || DEFAULT_CONFIG.downloadBaseUrl;
  next.pairingAddress = String(next.pairingAddress || '').trim();
  next.allowPublic = Boolean(next.allowPublic);
  next.refusePublic = next.allowPublic ? false : Boolean(next.refusePublic);
  next.includeWebClient = next.includeWebClient !== false;
  next.enableWebClient = next.enableWebClient !== false;
  next.mobileWorkbenchStyle = next.mobileWorkbenchStyle === 'off' ? 'off' : 'on';
  next.grantDesktopControl = Boolean(next.grantDesktopControl);
  next.autoStartOrca = next.autoStartOrca !== false;

  if (!next.extraEnv || typeof next.extraEnv !== 'object') {
    next.extraEnv = { IS_SANDBOX: '1' };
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

module.exports = {
  VOLUME_DIR,
  DEFAULT_CONFIG,
  SECRET_FIELDS,
  loadConfig: store.loadConfig,
  saveConfig: store.saveConfig,
  loadSecrets: store.loadSecrets,
  saveSecrets: store.saveSecrets,
  publicView: store.publicView,
  platformServePort
};
