'use strict';

/**
 * dsh bridge service.
 *
 * The platform reaches this bridge on 127.0.0.1:$PORT. The dsh web UI itself is
 * reached through the platform's subpath proxy (transport mode subpath_proxy),
 * not through a second published port, so this bridge only exposes the control
 * plane plus one automation endpoint.
 *
 * Routes:
 *   GET  /health                    public readiness probe
 *   GET  /entry                     launch-token entry URL for the platform ingress
 *   GET  /status                    runtime, install job, dsh process, config
 *   GET  /config                    redacted configuration
 *   PUT  /config                    update configuration
 *   POST /install                   start an async install job
 *   GET  /install  /install/{id}    install progress
 *   POST /start /stop /restart      dsh web lifecycle
 *   POST /agent/run                 one headless task
 *   GET  /agent/session             session adoption metadata
 *
 * @module dsh/bridge
 */

const configStore = require('./config');
const runtime = require('./runtime');
const { JobRegistry, installDsh } = require('./installer');
const { createDshSupervisor } = require('./service');
const headless = require('./headless');
const { resolveLib } = require('./runtime-lib');

const serverLib = resolveLib('server');

const PORT = Number.parseInt(process.env.PORT || '18081', 10);
const HOST = '127.0.0.1';

const jobs = new JobRegistry();
const supervisor = createDshSupervisor(configStore.loadConfig);

const authorized = serverLib.createAuthorizer({
  getBridgeToken: () => configStore.loadSecrets().bridgeToken,
  bridgeTokenHeader: 'x-lwt-dsh-token',
  // The platform injects this on every proxied request and on its own control-plane
  // calls; accepting it is what lets /entry stay authenticated without the platform
  // ever holding the plugin's persisted bridge token.
  getInternalSecret: () => process.env.LWT_INTERNAL_SECRET || ''
});

function statusPayload() {
  const config = configStore.loadConfig();
  const node = runtime.resolveNode();
  const activeVersion = runtime.currentVersion();
  return {
    ok: true,
    bridge: { version: '1.0.0', pid: process.pid, port: PORT },
    runtime: {
      // These three stay separate on purpose: the managed copy, any usable
      // Node, and the installed dsh tree are independent facts.
      nodeInstalled: runtime.nodeInstalled(),
      nodeAvailable: Boolean(node.bin),
      nodeVersion: node.version,
      nodeSource: node.managed ? 'managed' : 'system',
      versions: runtime.listVersions(),
      activeVersion,
      dshInstalled: Boolean(activeVersion),
      sizeBytes: activeVersion ? runtime.dirSize(runtime.currentVersionRoot()) : 0
    },
    dsh: { ...supervisor.describe(), publicUrl: null },
    install: jobs.latest(),
    config: configStore.publicView(config, configStore.loadSecrets())
  };
}

/**
 * Turn the launch URL dsh printed into a browser path under the mount prefix.
 *
 * dsh's URL is `http://<bind>:<port>/?token=…`. The platform serves the same
 * listener at `/plugins/dsh/`, so only the path and query survive; the authority
 * is the platform's own and must not be advertised. A missing token (child not
 * up yet, or restarted a moment ago) is reported as "not ready" so the platform
 * falls back to the upstream 401 instead of redirecting into another 401.
 */
function entryPayload() {
  const launch = supervisor.entryUrl();
  if (!launch) {
    return null;
  }

  let parsed;
  try {
    parsed = new URL(launch);
  } catch {
    return null;
  }

  if (!parsed.searchParams.get('token')) {
    return null;
  }

  return {
    ok: true,
    url: `${parsed.pathname || '/'}${parsed.search}`
  };
}

const routes = {
  'GET /health': (_req, res) => serverLib.json(res, 200, {
    ok: true,
    service: 'dsh-bridge',
    version: '1.0.0',
    uptimeSeconds: Math.round(process.uptime())
  }),

  'GET /status': (_req, res) => serverLib.json(res, 200, statusPayload()),

  // The platform ingress asks for this when dsh answers 401 on the mount root.
  // It is authenticated (not in publicPaths): only the platform, which holds the
  // bridge token / internal secret, may learn the launch token.
  'GET /entry': (_req, res) => {
    const payload = entryPayload();
    return payload
      ? serverLib.json(res, 200, payload)
      : serverLib.json(res, 503, { ok: false, error: 'dsh web is not ready; no launch URL yet' });
  },

  'GET /config': (_req, res) => {
    const config = configStore.loadConfig();
    serverLib.json(res, 200, configStore.publicView(config, configStore.loadSecrets()));
  },

  'PUT /config': async (req, res) => {
    const body = await serverLib.readBody(req, 256 * 1024);
    const patch = body && typeof body.config === 'object' ? body.config : body;
    const config = configStore.saveConfig(patch || {});
    let secretsChanged = false;
    if (body && typeof body.secrets === 'object') {
      const before = configStore.loadSecrets();
      const after = configStore.saveSecrets(body.secrets);
      secretsChanged = ['deepseekApiKey'].some((k) => (before[k] || '') !== (after[k] || ''));
    }
    // These are read once at spawn time, so a change needs a restart to apply.
    const spawnAffecting = ['dshPort', 'listenHost', 'workspacesRoot', 'dshHome', 'deepseekBaseUrl', 'extraEnv', 'trustedHosts'];
    const needsRestart = supervisor.state === 'running'
      && (secretsChanged || spawnAffecting.some((k) => Object.prototype.hasOwnProperty.call(patch || {}, k)));
    if (needsRestart) supervisor.restart().catch(() => { /* surfaced through /status */ });
    serverLib.json(res, 200, {
      ok: true,
      restartTriggered: needsRestart,
      ...configStore.publicView(config, configStore.loadSecrets())
    });
  },

  'POST /install': async (_req, res) => {
    if (jobs.active) {
      return serverLib.json(res, 409, { ok: false, error: 'an install job is already running', jobId: jobs.active });
    }
    if (!runtime.resolveNode().bin) {
      return serverLib.json(res, 409, { ok: false, error: 'no Node.js runtime available; restart the plugin to provision it' });
    }
    const job = jobs.create('install');
    jobs.active = job.id;
    installDsh(jobs, job.id)
      .catch((err) => {
        jobs.log(job.id, `[error] ${err && err.message}`);
      })
      .finally(() => { jobs.active = null; });
    serverLib.json(res, 202, { ok: true, jobId: job.id });
  },

  'GET /install': (_req, res) => serverLib.json(res, 200, jobs.latest() || { state: 'idle' }),

  'POST /start': async (_req, res) => {
    const result = await supervisor.start();
    serverLib.json(res, result.ok ? 200 : 409, { ...result, dsh: supervisor.describe() });
  },

  'POST /stop': async (_req, res) => {
    const result = await supervisor.stop();
    serverLib.json(res, 200, { ...result, dsh: supervisor.describe() });
  },

  'POST /restart': async (_req, res) => {
    const result = await supervisor.restart();
    serverLib.json(res, result.ok ? 200 : 409, { ...result, dsh: supervisor.describe() });
  },

  'POST /agent/run': async (req, res) => {
    const body = await serverLib.readBody(req, 1024 * 1024);
    const task = typeof body.task === 'string' ? body.task.trim() : '';
    if (!task) {
      return serverLib.json(res, 400, { ok: false, error: 'task is required' });
    }
    const result = await headless.runTask({
      task,
      projectPath: typeof body.projectPath === 'string' ? body.projectPath : undefined,
      sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
      permissionMode: typeof body.permissionMode === 'string' ? body.permissionMode : undefined,
      timeoutMs: body.timeoutMs
    });
    serverLib.json(res, result.ok ? 200 : 502, result);
  },

  'GET /agent/session': (req, res) => {
    const url = new URL(req.url, `http://${HOST}:${PORT}`);
    const sessionId = url.searchParams.get('id') || '';
    if (!sessionId) return serverLib.json(res, 400, { ok: false, error: 'id query parameter is required' });
    // dsh keeps sessions on disk; the bridge reports their location rather than
    // inventing a status the runtime cannot attest to.
    const home = configStore.loadConfig().dshHome;
    serverLib.json(res, 200, { ok: true, sessionId, sessionsRoot: `${home}/sessions` });
  }
};

function resolveRoute(method, urlPath) {
  const exact = `${method} ${urlPath}`;
  if (routes[exact]) return routes[exact];

  const jobMatch = /^\/install\/([A-Za-z0-9-]+)$/.exec(urlPath);
  if (method === 'GET' && jobMatch) {
    return (_req, res) => {
      const job = jobs.get(jobMatch[1]);
      return job ? serverLib.json(res, 200, job) : serverLib.json(res, 404, { ok: false, error: 'unknown job' });
    };
  }
  return null;
}

// The workbench is reached through the platform's subpath_proxy transport,
// whose route declares target.type = "namedPort" pointing at {port:web}
// (network.extraPorts). The bridge therefore exposes only the control plane.
const { server } = serverLib.createBridgeServer({
  routes,
  resolve: resolveRoute,
  authorized,
  publicPaths: ['/health'],
  maxBodyBytes: 1024 * 1024
});

server.listen(PORT, HOST, () => {
  console.log(`[dsh-bridge] listening on http://${HOST}:${PORT}`);
  const node = runtime.resolveNode();
  if (!node.managed && node.bin) {
    console.log(`[dsh-bridge] managed Node.js absent; using system ${node.version || 'unknown'}`);
  }
  if (!runtime.currentVersion()) {
    console.log('[dsh-bridge] dsh is not installed yet; use POST /install');
    return;
  }
  // A bridge restart takes the dsh web child with it, and the workbench is
  // served straight from that child's port — leaving it down means the plugin
  // card answers 502 until someone presses Start. Recovery is not optional.
  supervisor.start()
    .then((r) => { if (!r.ok) console.log(`[dsh-bridge] auto-start: ${r.error || 'not started'}`); })
    .catch((err) => console.log(`[dsh-bridge] auto-start failed: ${err.message}`));
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, async () => {
    console.log(`[dsh-bridge] received ${signal}, shutting down`);
    try { await supervisor.stop(); } catch { /* best effort */ }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 4000).unref();
  });
}
