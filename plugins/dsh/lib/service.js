'use strict';

/**
 * dsh web supervisor.
 *
 * The lifecycle (ring buffer, readiness probe, bounded restart) comes from the
 * shared library. This module supplies the two dsh-specific strategies: how to
 * spawn `dsh web`, and where to look for its health.
 *
 * dsh prints its startup URL with a token on stdout and refuses wildcard binds,
 * so the browser reaches it only through the platform's subpath proxy.
 *
 * @module dsh/service
 */

const fs = require('node:fs');
const path = require('node:path');
const { ensureDir, loadSecrets } = require('./config');
const runtime = require('./runtime');
const { resolveLib } = require('./runtime-lib');

const supervisorLib = resolveLib('supervisor');

/**
 * Build the environment for the dsh process.
 *
 * HOME points into the volume so profiles, sessions and the browser session key
 * survive restarts and upgrades. A provider key, when configured, is injected
 * here — never written into plugin.json or the manifest.
 */
function buildEnv(config, secrets) {
  const home = path.join(process.env.DSH_VOLUME_DIR || runtime.RUNTIME_DIR, '..', 'home');
  ensureDir(home);
  ensureDir(config.workspacesRoot);

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    DSH_HOME: config.dshHome || home,
    NODE_ENV: 'production'
  };

  if (secrets.deepseekApiKey) env.DEEPSEEK_API_KEY = secrets.deepseekApiKey;
  if (config.deepseekBaseUrl) env.DEEPSEEK_BASE_URL = config.deepseekBaseUrl;
  // The headless and SDK profiles take their model from DSH_MODEL; without it
  // dsh falls back to its own default and the configured model is ignored.
  if (config.defaultModel) env.DSH_MODEL = config.defaultModel;

  for (const [key, value] of Object.entries(config.extraEnv || {})) {
    if (typeof value === 'string') env[key] = value;
  }
  return env;
}

/**
 * Resolve the address dsh should bind.
 *
 * dsh rejects wildcard addresses outright ("--host 0.0.0.0 is an unspecified
 * address"), so a configured 0.0.0.0 cannot be passed through. The workbench is
 * reached through the platform's subpath proxy on loopback, so loopback is the
 * correct concrete address in that case — an operator who genuinely needs a
 * routable bind sets listenHost to that exact IP.
 *
 * @param {string} listenHost  Configured value.
 * @returns {string} A concrete IPv4 literal.
 */
function resolveBindHost(listenHost) {
  const value = (listenHost || '').trim();
  if (!value || value === '0.0.0.0' || value === '::') return '127.0.0.1';
  return value;
}

function createDshSupervisor(getConfig) {
  return supervisorLib.createSupervisor({
    name: 'dsh web',
    port: () => getConfig().dshPort,
    healthPath: '/',
    // dsh answers 401 without a session cookie, which still proves the server
    // is listening; the shared probe only accepts 200, so accept both here.
    strategy: {
      health: () => probeDsh(getConfig().dshPort),
      spawn: () => {
        const config = getConfig();
        const cli = runtime.dshCli();
        if (!cli) {
          return { error: 'dsh is not installed; run the install task first' };
        }
        const node = runtime.resolveNode();
        if (!node.bin) {
          return { error: 'no Node.js runtime available' };
        }
        const secrets = loadSecrets();
        const env = buildEnv(config, secrets);
        const args = [
          cli,
          '--profile', 'web',
          '--host', resolveBindHost(config.listenHost),
          '--port', String(config.dshPort),
          '--no-open'
        ];
        // The browser reaches this workbench through the platform proxy, so its
        // authority (host:port) differs from the listener's. dsh's trust fence
        // rejects unknown authorities with 403 unless they are named here.
        for (const host of String(config.trustedHosts || '')
          .split(',')
          .map((h) => h.trim())
          .filter(Boolean)) {
          args.push('--trusted-host', host);
        }
        return {
          command: node.bin,
          args,
          cwd: config.workspacesRoot,
          env,
          port: config.dshPort
        };
      }
    }
  });
}

/**
 * Treat any HTTP response below 500 as "listening". dsh returns 401 without a
 * valid session cookie, which is a healthy answer.
 */
function probeDsh(port) {
  const http = require('node:http');
  return new Promise((resolve) => {
    if (!port) return resolve(false);
    const req = http.get({ host: '127.0.0.1', port, path: '/', timeout: 1500 }, (res) => {
      res.resume();
      resolve(res.statusCode > 0 && res.statusCode < 500);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

module.exports = { createDshSupervisor, buildEnv, probeDsh, resolveBindHost };
