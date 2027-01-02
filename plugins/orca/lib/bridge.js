'use strict';

/**
 * Orca bridge service.
 *
 * Resident process started by `hooks/boot.sh`. Exposes:
 *   - health / status        GET  /health, GET /status
 *   - runtime provisioning   POST /install, GET /install/{id}
 *   - Orca life cycle        POST /start|/stop|/restart, GET /daemon/status, GET /logs
 *   - pairing management     POST /pair
 *   - bridge configuration   GET|PUT /config
 *   - same-origin web proxy  /web/* (+ WebSocket upgrade)
 *
 * @module orca/bridge
 */

const fs = require('node:fs');
const path = require('node:path');
const configStore = require('./config');
const runtime = require('./runtime');
const { JobRegistry, installOrca, installCliShim } = require('./installer');
const { OrcaSupervisor } = require('./orca');
const { createWebProxy, isWebPath, MOUNT } = require('./web-proxy');
const { resolveLib } = require('./runtime-lib');

const serverLib = resolveLib('server');

const PORT = Number.parseInt(process.env.PORT || '18105', 10);
const HOST = '127.0.0.1';
const MAX_BODY_BYTES = 1024 * 1024;
const { json, readBody } = serverLib;

const jobs = new JobRegistry();
const supervisor = new OrcaSupervisor(configStore.loadConfig);

const authorized = serverLib.createAuthorizer({
  getBridgeToken: () => configStore.loadSecrets().bridgeToken,
  bridgeTokenHeader: 'x-orca-bridge-token',
  getInternalSecret: () => process.env.LWT_INTERNAL_SECRET || ''
});

const webProxy = createWebProxy({
  getMobileStyle: () => configStore.loadConfig().mobileWorkbenchStyle,
  getPort: () => (supervisor.state === 'running' ? supervisor.port : 0),
  authorized,
  getPairingUrl: () => (
    supervisor.state === 'running'
      ? webProxy.formatBrowserPairingUrl(supervisor.pairing.webClientUrl)
      : ''
  )
});

const RESTART_KEYS = [
  'listenHost', 'servePort', 'pairingAddress', 'allowPublic', 'refusePublic',
  'enableWebClient', 'grantDesktopControl', 'workspacesRoot', 'extraEnv'
];

function statusPayload() {
  const config = configStore.loadConfig();
  const state = runtime.readState();
  const install = jobs.latest();
  const activeVersion = runtime.currentVersionFromLink();
  const desc = supervisor.describe();
  const cliShimPath = path.join(config.cliShimDir || '/usr/local/sbin', 'orca-ide');
  return {
    ok: true,
    bridge: { version: '1.0.0', pid: process.pid, port: PORT, mount: MOUNT },
    runtime: {
      libc: runtime.detectLibc(),
      arch: runtime.archTuple().arch,
      orcaInstalled: runtime.orcaInstalled(),
      activeVersion,
      versionLabel: runtime.readOrcaVersionLabel(),
      hasWebClient: runtime.hasWebClient(),
      cliShimPath,
      cliShimInstalled: fs.existsSync(cliShimPath),
      installations: runtime.listVersions(),
      installedAt: state.activatedAt || null,
      sizeBytes: runtime.dirSize(runtime.RUNTIME_DIR)
    },
    orca: {
      ...desc,
      pairing: {
        ...desc.pairing,
        browserPairingUrl: webProxy.formatBrowserPairingUrl(desc.pairing.webClientUrl)
      }
    },
    install: install
      ? {
          id: install.id,
          state: install.state,
          step: install.step,
          percent: install.percent,
          error: install.error,
          message: install.message,
          logTail: Array.isArray(install.log) ? install.log.slice(-40) : []
        }
      : null,
    config: { ...config }
  };
}

const routes = {
  'GET /health': (_req, res) => json(res, 200, {
    ok: true,
    service: 'orca-bridge',
    version: '1.0.0',
    uptimeSeconds: Math.round(process.uptime())
  }),

  'GET /status': (_req, res) => json(res, 200, statusPayload()),

  'GET /daemon/status': (_req, res) => json(res, 200, { ok: true, orca: statusPayload().orca }),

  'GET /logs': (_req, res) => json(res, 200, { ok: true, lines: supervisor.logs.slice(-200) }),

  'GET /config': (_req, res) => {
    const config = configStore.loadConfig();
    const secrets = configStore.loadSecrets();
    json(res, 200, { ok: true, ...configStore.publicView(config, secrets) });
  },

  'PUT /config': async (req, res) => {
    const body = await readBody(req, MAX_BODY_BYTES);
    const patch = body && typeof body.config === 'object' ? body.config : body;
    const config = configStore.saveConfig(patch || {});
    installCliShim(config);
    const needsRestart = supervisor.state === 'running'
      && RESTART_KEYS.some((k) => Object.prototype.hasOwnProperty.call(patch || {}, k));
    if (needsRestart) {
      supervisor.restart().catch(() => { /* surfaced via /status */ });
    }
    json(res, 200, { ok: true, restartTriggered: needsRestart, ...configStore.publicView(config, configStore.loadSecrets()) });
  },

  'GET /versions': async (req, res) => {
    const versionsLib = resolveLib('versions');
    const url = new URL(req.url, 'http://127.0.0.1');
    const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
    const ghSrc = versionsLib.createGithubReleaseVersionSource({ repo: 'stablyai/orca' });
    try {
      const data = await ghSrc.fetchVersions({ refresh });
      return json(res, 200, { ...data, activeVersion: runtime.currentVersion(), installed: runtime.listVersions() });
    } catch (err) {
      return json(res, 502, { ok: false, code: 'CATALOG_UNAVAILABLE', error: String(err && err.message || err), activeVersion: runtime.currentVersion(), installed: runtime.listVersions(), distTags: {}, latest: '', versions: [] });
    }
  },

  'POST /versions/activate': async (req, res) => {
    const versionsLib = resolveLib('versions');
    if (jobs.active()) return json(res, 409, { ok: false, error: 'another install job is already running' });
    const body = (await readBody(req, 64 * 1024)) || {};
    const version = typeof body.version === 'string' ? body.version.trim() : '';
    if (!version) return json(res, 400, { ok: false, error: 'version is required' });
    if (!runtime.listVersions().includes(version)) return json(res, 404, { ok: false, error: `version ${version} is not installed` });
    runtime.activateVersion(version);
    const restartTriggered = versionsLib.reconcileSupervisorAfterChange(supervisor);
    return json(res, 200, { ok: true, activeVersion: version, installed: runtime.listVersions(), restartTriggered });
  },

  'POST /install': async (req, res) => {
    const active = jobs.active();
    if (active) {
      return json(res, 409, { ok: false, error: 'another install job is already running', job: active });
    }
    const body = await readBody(req, MAX_BODY_BYTES);
    const config = configStore.loadConfig();
    const version = (body && body.version) || config.orcaVersion;
    const includeWebClient = body && typeof body.includeWebClient === 'boolean'
      ? body.includeWebClient
      : config.includeWebClient;
    const job = jobs.create('install');
    installOrca({
      jobs,
      jobId: job.id,
      version,
      includeWebClient,
      downloadBaseUrl: config.downloadBaseUrl,
      onComplete: () => {
        if (supervisor.state === 'running') {
          supervisor.restart().catch(() => {});
        } else if (config.autoStartOrca) {
          supervisor.start().catch(() => {});
        }
      }
    }).catch(() => {});
    json(res, 202, { ok: true, job });
  },

  'POST /start': async (_req, res) => {
    const state = await supervisor.start();
    if (state.state === 'running') {
      return json(res, 200, { ok: true, orca: statusPayload().orca });
    }
    const httpStatus = state.state === 'not-installed'
      ? 409
      : runtime.detectLibc() === 'musl'
        ? 400
        : 500;
    return json(res, httpStatus, {
      ok: false,
      error: state.lastError || `orcad failed to start (state=${state.state})`,
      orca: statusPayload().orca
    });
  },

  'POST /stop': async (_req, res) => {
    const state = await supervisor.stop();
    json(res, 200, { ok: true, orca: state });
  },

  'POST /restart': async (_req, res) => {
    const state = await supervisor.restart();
    if (state.state === 'running') {
      return json(res, 200, { ok: true, orca: statusPayload().orca });
    }
    const httpStatus = state.state === 'not-installed'
      ? 409
      : runtime.detectLibc() === 'musl'
        ? 400
        : 500;
    return json(res, httpStatus, {
      ok: false,
      error: state.lastError || `orcad failed to restart (state=${state.state})`,
      orca: statusPayload().orca
    });
  },

  'POST /pair': async (req, res) => {
    const body = await readBody(req, MAX_BODY_BYTES);
    const result = supervisor.createPairingOffer({
      mobile: Boolean(body && body.mobile),
      address: body && body.address ? String(body.address) : ''
    });
    if (!result.ok) return json(res, 400, result);
    const rawWeb = (result.offer && result.offer.webClientUrl) || supervisor.pairing.webClientUrl;
    json(res, 200, {
      ...result,
      browserPairingUrl: webProxy.formatBrowserPairingUrl(rawWeb)
    });
  }
};

function resolveRoute(method, urlPath) {
  if (isWebPath(urlPath)) {
    return (req, res) => webProxy.handle(req, res);
  }
  if ((method === 'GET' || method === 'HEAD') && (urlPath === '/' || urlPath === '')) {
    return (_req, res) => {
      const pairingLoc = supervisor.state === 'running'
        ? webProxy.formatBrowserPairingUrl(supervisor.pairing.webClientUrl)
        : '';
      res.writeHead(302, { Location: pairingLoc || `${MOUNT}/web-index.html`, 'Cache-Control': 'no-store' });
      res.end();
    };
  }
  const jobMatch = /^\/install\/([A-Za-z0-9-]+)$/.exec(urlPath);
  if (method === 'GET' && jobMatch) {
    return (_req, res) => {
      const job = jobs.get(jobMatch[1]);
      return job ? json(res, 200, { ok: true, job }) : json(res, 404, { ok: false, error: 'unknown job' });
    };
  }
  return null;
}

const { server } = serverLib.createBridgeServer({
  routes,
  resolve: resolveRoute,
  authorized,
  publicPaths: ['/health'],
  maxBodyBytes: MAX_BODY_BYTES
});

server.on('upgrade', (req, socket, head) => {
  const urlPath = (req.url || '/').split('?')[0];
  if (!isWebPath(urlPath)) {
    socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
    return;
  }
  webProxy.handleUpgrade(req, socket, head);
});

server.listen(PORT, HOST, () => {
  const config = configStore.loadConfig();
  installCliShim(config);
  console.log(`[orca-bridge] listening on http://${HOST}:${PORT}`);
  if (config.autoStartOrca && runtime.orcaInstalled() && runtime.detectLibc() !== 'musl') {
    supervisor.start().catch((err) => {
      console.log(`[orca-bridge] auto-start error: ${err && err.message}`);
    });
  }
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, async () => {
    console.log(`[orca-bridge] received ${signal}, shutting down`);
    try { await supervisor.stop(); } catch { /* best effort */ }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 4000).unref();
  });
}
