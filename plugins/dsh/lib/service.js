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
const { attachCmdcAuth, attachSharedAgentEnv, ensureGeminiSkillsLink } = resolveLib('cmdc-auth');

function detectCloudcliVolume() {
  if (process.env.LWT_VOLUME_CLOUDCLI && fs.existsSync(process.env.LWT_VOLUME_CLOUDCLI)) {
    return process.env.LWT_VOLUME_CLOUDCLI;
  }
  const sibling = path.join(path.dirname(process.env.DSH_VOLUME_DIR || runtime.RUNTIME_DIR), 'cloudcli');
  if (fs.existsSync(sibling)) return sibling;
  return null;
}

/**
 * Build the environment for the dsh process.
 *
 * HOME, USERPROFILE, DSH_HOME and the XDG config/data dirs all stay inside the
 * plugin volume (`dshHome`), so credentials, profiles, sessions, browser state
 * and dotfiles written by child tools (.claude, .commandcode, .npm, etc.) never
 * pollute the shared workspaces tree (/data/lwt/works).
 *
 * The shared workspaces root is projected via LWT_WORKSPACES_ROOT (consumed by
 * the patched directory picker) and used as process cwd. A provider key, when
 * configured, is injected here — never written into plugin.json or the manifest.
 */
function buildEnv(config, secrets) {
  const dshHome = config.dshHome
    || path.join(process.env.DSH_VOLUME_DIR || runtime.RUNTIME_DIR, 'home');
  ensureDir(dshHome);
  ensureDir(config.workspacesRoot);

  const env = {
    ...process.env,
    HOME: dshHome,
    USERPROFILE: dshHome,
    XDG_CONFIG_HOME: path.join(dshHome, '.config'),
    XDG_DATA_HOME: path.join(dshHome, '.local', 'share'),
    DSH_HOME: dshHome,
    LWT_WORKSPACES_ROOT: config.workspacesRoot,
    NODE_ENV: 'production'
  };

  const toolsBin = path.join(runtime.RUNTIME_DIR, 'tools', 'node_modules', '.bin');
  if (fs.existsSync(toolsBin)) {
    const curPath = env.PATH || '';
    if (!curPath.split(path.delimiter).includes(toolsBin)) {
      env.PATH = curPath ? `${toolsBin}${path.delimiter}${curPath}` : toolsBin;
    }
  }

  const agentsRoot = (process.env.LWT_AGENTS_ROOT || '').trim() || '/data/lwt/.agents';
  if (!env.DSH_AGENTS_HOME && fs.existsSync(path.join(agentsRoot, 'skills'))) {
    env.DSH_AGENTS_HOME = agentsRoot;
  }

  if (secrets.deepseekApiKey) env.DEEPSEEK_API_KEY = secrets.deepseekApiKey;
  if (config.deepseekBaseUrl) env.DEEPSEEK_BASE_URL = config.deepseekBaseUrl;
  // The headless and SDK profiles take their model from DSH_MODEL; without it
  // dsh falls back to its own default and the configured model is ignored.
  if (config.defaultModel) env.DSH_MODEL = config.defaultModel;

  for (const [key, value] of Object.entries(config.extraEnv || {})) {
    if (typeof value === 'string') env[key] = value;
  }
  const operatorHome = process.env.HOME || '/root';
  const sharedEnv = attachSharedAgentEnv(env, { operatorHome, cloudcliVolume: detectCloudcliVolume() });
  ensureGeminiSkillsLink(dshHome, { operatorHome });
  return attachCmdcAuth(sharedEnv, dshHome);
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

/**
 * Write a profile overlay that routes the default model at the configured
 * Anthropic-compatible endpoint.
 *
 * dsh's `agent-default-model` row pins provider/model in the shipped base patch
 * (deepseek-official / deepseek-flash) and neither DSH_MODEL nor any other env
 * var changes it — a profile patch is the only supported override.
 *
 * A custom base URL needs a pi-ai route: `provider` alone names nothing, because
 * `llm-pi-ai` serves routes from its own `providers` dict, keyed by route name.
 * So the patch declares one route (`lwt-gateway`) and points the default model
 * at it. Without a base URL the official route is left untouched.
 *
 * @param {string} patchPath  Absolute file to (re)write.
 * @param {object} config
 * @returns {string|null} The patch path, or null when nothing to override.
 */
function writeModelPatch(patchPath, config) {
  const model = (config.defaultModel || '').trim();
  if (!model) return null;

  const baseUrl = (config.deepseekBaseUrl || '').trim();
  const lines = ['# Generated by the LWT dsh bridge; rewritten on every start.'];

  if (baseUrl) {
    // The endpoint speaks either Anthropic Messages or OpenAI chat completions;
    // the agents-hub provider sync records which one in modelProtocol.
    const api = config.modelProtocol === 'openai' ? 'openai-completions' : 'anthropic-messages';
    lines.push(
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      lwt-gateway:',
      '        displayName: LWT gateway',
      `        api: ${api}`,
      '        apiKeyEnv: DEEPSEEK_API_KEY',
      `        baseURL: ${JSON.stringify(baseUrl)}`,
      '        models:',
      `          - id: ${JSON.stringify(model)}`
    );
  }

  lines.push(
    '- id: agent-default-model',
    '  config:',
    // `provider` is the route key registered by the pi-ai adapter, not an
    // "adapter/route" path: the official route is literally `deepseek-official`,
    // so a custom route is named by its key alone.
    `    provider: ${baseUrl ? 'lwt-gateway' : 'deepseek-official'}`,
    `    model: ${JSON.stringify(model)}`,
    ''
  );

  ensureDir(path.dirname(patchPath));
  fs.writeFileSync(patchPath, lines.join('\n'), 'utf8');
  return patchPath;
}

/**
 * Patch dsh's upstream directory picker so its default root honors
 * LWT_WORKSPACES_ROOT instead of os.homedir(), allowing HOME to stay isolated
 * inside the plugin volume without polluting /data/lwt/works.
 *
 * Idempotent and fail-safe: if upstream changes the bundle layout, logs a
 * warning and lets dsh start normally.
 */
function patchDirectoryPicker(versionRoot, log) {
  const pickerFile = path.join(
    versionRoot,
    'node_modules',
    '@deepseek-ai',
    'dsh-host-directory-picker-browse',
    'lib',
    'index.js'
  );
  if (!fs.existsSync(pickerFile)) {
    return { patched: false, reason: 'missing' };
  }
  const source = fs.readFileSync(pickerFile, 'utf8');
  if (source.includes('process.env.LWT_WORKSPACES_ROOT')) {
    return { patched: false, alreadyPatched: true };
  }
  const targetPattern = /const home = homedir\(\);/;
  if (!targetPattern.test(source)) {
    if (typeof log === 'function') {
      log('[warn] dsh directory picker patch skipped: expected homedir() call not found');
    }
    return { patched: false, reason: 'pattern-not-found' };
  }
  const updated = source.replace(
    targetPattern,
    'const home = (process.env.LWT_WORKSPACES_ROOT || "").trim() || homedir();'
  );
  fs.writeFileSync(pickerFile, updated, 'utf8');
  if (typeof log === 'function') {
    log('patched dsh directory picker to default to LWT_WORKSPACES_ROOT');
  }
  return { patched: true };
}

function createDshSupervisor(getConfig) {
  // dsh prints its launch URL (with a per-process random token) on stdout once at
  // startup. The token is not configurable and cannot be disabled, so the bridge
  // must capture it: the platform ingress asks /entry for it and redirects the
  // browser, because a bare /plugins/dsh/ request gets a 401 from dsh.
  let launchUrl = null;

  const supervisor = supervisorLib.createSupervisor({
    name: 'dsh web',
    port: () => getConfig().dshPort,
    healthPath: '/',
    // dsh answers 401 without a session cookie, which still proves the server
    // is listening; the shared probe only accepts 200, so accept both here.
    strategy: {
      health: () => probeDsh(getConfig().dshPort),
      spawn: () => {
        // A new process means a new token: drop the stale URL before spawning.
        launchUrl = null;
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
        patchDirectoryPicker(runtime.currentVersionRoot(), (msg) => supervisor.log(msg));
        const env = buildEnv(config, secrets);

        // Launcher flags (--patch and friends) must precede the first token the
        // launcher does not own, because everything after `--profile <name>` is
        // handed verbatim to the booted app — where `--patch` is an unknown
        // option and the process exits.
        const args = [cli];
        const patchPath = writeModelPatch(
          path.join(config.dshHome || env.DSH_HOME, 'lwt-model.patch.yml'), config);
        if (patchPath) args.push('--patch', patchPath);
        args.push(
          '--profile', 'web',
          '--host', resolveBindHost(config.listenHost),
          '--port', String(config.dshPort),
          '--no-open'
        );
        // The browser reaches this workbench through the platform proxy, so its
        // authority (host:port) differs from the listener's. dsh's trust fence
        // rejects unknown authorities with 403 unless they are named here.
        // Auto-include the platform's own external/internal authority from env
        // so fresh volumes work out of the box without manual trustedHosts setup.
        const trusted = new Set(
          String(config.trustedHosts || '')
            .split(',')
            .map((h) => h.trim())
            .filter(Boolean)
        );
        // The platform also projects the authorities it serves the workbench
        // under, so a fresh volume needs no manual trustedHosts entry.
        for (const host of String(process.env.LWT_TRUSTED_HOSTS || '').split(',')) {
          const value = host.trim();
          if (value) trusted.add(value);
        }
        const pubIp = (process.env.LWT_HOST_PUBLIC_IP || '').trim();
        const extPort = (process.env.LWT_HOST_EXTERNAL_PORT || '').trim();
        const intPort = (process.env.LWT_HOST_INTERNAL_PORT || '').trim();
        if (pubIp && extPort) trusted.add(`${pubIp}:${extPort}`);
        if (pubIp && intPort) trusted.add(`${pubIp}:${intPort}`);
        if (extPort) {
          trusted.add(`127.0.0.1:${extPort}`);
          trusted.add(`localhost:${extPort}`);
        }
        for (const host of trusted) {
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
    },
    // dsh prints `dsh web: http://<host>:<port>/?token=<launch token>` exactly once
    // per process; capture that line so /entry can hand the platform a working
    // URL without re-deriving a token it can never read from disk.
    onLog: (line) => {
      const match = /^dsh web:\s+(\S+)/.exec(line);
      if (match) launchUrl = match[1];
    }
  });

  return {
    // Explicit delegation, not a spread: `state`/`port`/`pid` are live getters and
    // spreading would snapshot them once at construction.
    API_VERSION: supervisor.API_VERSION,
    start: supervisor.start,
    stop: supervisor.stop,
    restart: supervisor.restart,
    describe: supervisor.describe,
    log: supervisor.log,
    tail: supervisor.tail,
    health: supervisor.health,
    get state() { return supervisor.state; },
    get port() { return supervisor.port; },
    get pid() { return supervisor.pid; },
    /** Latest launch URL printed by the running child, or null before it is known. */
    entryUrl: () => launchUrl
  };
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

module.exports = { createDshSupervisor, buildEnv, patchDirectoryPicker, probeDsh, resolveBindHost, writeModelPatch };
