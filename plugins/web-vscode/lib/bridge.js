'use strict';

/**
 * Web VS Code bridge service.
 *
 * Runs as the plugin's Resident process (started by hooks/boot.sh) and is the
 * only surface the platform talks to. It keeps four concerns apart:
 *
 *   - runtime provisioning   GET  /status, POST /install, GET /install/{id}
 *   - coderaft life cycle    POST /start|/stop|/restart
 *   - configuration          GET|PUT /config
 *   - workspace entry        GET  /workspace-url, GET /logs
 *
 * Listen address: the platform always reaches the plugin on 127.0.0.1:$PORT, so
 * the bridge binds loopback only. The IDE itself listens on the `web` extra port
 * (network.extraPorts) and is reached through the platform's subpath_proxy,
 * which is why the control plane lives under `/plugins/web-vscode/_control`.
 *
 * HTTP scaffolding (JSON responses, bounded body reader, credential check,
 * route table) comes from the shared runtime library.
 */

const configStore = require('./config');
const runtime = require('./runtime');
const { JobRegistry, installCoderaft } = require('./installer');
const { VscodeSupervisor } = require('./vscode');
const { resolveLib } = require('./runtime-lib');

const serverLib = resolveLib('server');

const PORT = Number.parseInt(process.env.PORT || '18083', 10);
const HOST = '127.0.0.1';

const jobs = new JobRegistry();
const supervisor = new VscodeSupervisor(configStore.loadConfig);

/**
 * Two accepted credentials:
 *   - the platform-injected `X-LWT-Internal-Secret` (control plane via YARP)
 *   - the bridge token `x-lwt-web-vscode-token`, for workflow steps and plugins
 *
 * The bridge token header keeps every word separated by a hyphen
 * (`x-lwt-web-vscode-token`). HTTP/1.1 header names are case-insensitive but
 * camelCase inside a word is not a separator, so `X-WebVSCode-Bridge-Token`
 * would normalize to `x-webvscode-bridge-token` and silently fail to match.
 */
const authorized = serverLib.createAuthorizer({
  getBridgeToken: () => configStore.loadSecrets().bridgeToken,
  bridgeTokenHeader: 'x-lwt-web-vscode-token',
  getInternalSecret: () => process.env.LWT_INTERNAL_SECRET || ''
});

function statusPayload() {
  const config = configStore.loadConfig();
  const node = runtime.resolveNode();
  const activeVersion = runtime.currentVersion();
  const modulesDir = runtime.currentModulesDir();
  return {
    ok: true,
    bridge: { version: '1.0.0', pid: process.pid, port: PORT },
    runtime: {
      nodeInstalled: runtime.nodeInstalled(),
      nodeAvailable: Boolean(node.bin),
      nodeVersion: node.version,
      nodeSource: node.managed ? 'managed' : 'system',
      nodeBin: node.bin,
      versions: runtime.listVersions(),
      activeVersion,
      installed: Boolean(modulesDir),
      sizeBytes: modulesDir ? runtime.directorySize(modulesDir) : 0
    },
    vscode: { ...supervisor.snapshot(), logTail: supervisor.tail(40) },
    install: jobs.latest('install'),
    activeJob: jobs.active(),
    config: configStore.publicConfig()
  };
}

async function handleInstall(req, res) {
  const active = jobs.active();
  if (active) {
    serverLib.json(res, 409, { ok: false, error: 'install already running', jobId: active.id });
    return;
  }

  const patch = await serverLib.readBody(req, 256 * 1024);
  if (patch && typeof patch === 'object' && Object.keys(patch).length > 0) {
    configStore.saveConfig(patch);
  }

  const config = configStore.loadConfig();
  const node = runtime.resolveNode();
  if (!node.bin) {
    serverLib.json(res, 409, {
      ok: false,
      error: 'no Node.js runtime available; install Node.js or seed the managed runtime'
    });
    return;
  }

  const job = jobs.create('install');
  serverLib.json(res, 202, { ok: true, jobId: job.id, version: config.coderaftVersion });

  installCoderaft(jobs, job.id, {
    nodeBin: node.bin,
    version: config.coderaftVersion,
    registry: config.npmRegistry
  }).then(() => {
    // The version tree changed: drop the shared runtime's cached resolution so
    // /status and the supervisor see the new install immediately.
    runtime.invalidateCache?.();
    // The operator may have opted into starting the IDE; the bridge's own
    // boot-time check ran before this version existed, so honour it here too.
    if (config.autoStartVscode) {
      supervisor.start().catch((err) => {
        console.error(`[web-vscode] post-install auto-start failed: ${err && err.message ? err.message : err}`);
      });
    }
  }).catch(() => {
    // installCoderaft already recorded the failure on the job; nothing to add.
  });
}

const routes = {
  'GET /health': (_req, res) => serverLib.json(res, 200, {
    ok: true,
    service: 'web-vscode-bridge',
    port: PORT
  }),

  'GET /status': (_req, res) => serverLib.json(res, 200, statusPayload()),

  'GET /config': (_req, res) => serverLib.json(res, 200, { ok: true, config: configStore.publicConfig() }),

  'PUT /config': async (req, res) => {
    const patch = await serverLib.readBody(req, 256 * 1024);
    const saved = configStore.saveConfig(patch);
    serverLib.json(res, 200, {
      ok: true,
      config: configStore.publicConfig(),
      saved: Object.keys(saved)
    });
  },

  'GET /versions': async (req, res) => {
    const versionsLib = resolveLib('versions');
    const url = new URL(req.url, 'http://127.0.0.1');
    const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
    const src = versionsLib.createNpmVersionSource({
      packageName: 'coderaft',
      getRegistry: () => configStore.loadConfig().npmRegistry || 'https://registry.npmmirror.com'
    });
    try {
      const data = await src.fetchVersions({ refresh });
      return serverLib.json(res, 200, { ...data, activeVersion: runtime.currentVersion(), installed: runtime.listVersions() });
    } catch (err) {
      return serverLib.json(res, 502, { ok: false, code: 'CATALOG_UNAVAILABLE', error: String(err && err.message || err), activeVersion: runtime.currentVersion(), installed: runtime.listVersions(), distTags: {}, latest: '', versions: [] });
    }
  },

  'POST /versions/activate': async (req, res) => {
    const versionsLib = resolveLib('versions');
    if (jobs.active()) return serverLib.json(res, 409, { ok: false, error: 'another install job is already running' });
    const body = (await serverLib.readBody(req, 64 * 1024)) || {};
    const version = typeof body.version === 'string' ? body.version.trim() : '';
    if (!version) return serverLib.json(res, 400, { ok: false, error: 'version is required' });
    if (!runtime.listVersions().includes(version)) return serverLib.json(res, 404, { ok: false, error: `version ${version} is not installed` });
    runtime.activateVersion(version);
    const restartTriggered = versionsLib.reconcileSupervisorAfterChange(supervisor);
    return serverLib.json(res, 200, { ok: true, activeVersion: version, installed: runtime.listVersions(), restartTriggered });
  },

  'POST /install': async (req, res) => {
    await handleInstall(req, res);
  },

  'POST /start': async (_req, res) => {
    serverLib.json(res, 200, { ok: true, vscode: await supervisor.start() });
  },

  'POST /stop': async (_req, res) => {
    serverLib.json(res, 200, { ok: true, vscode: await supervisor.stop() });
  },

  'POST /restart': async (_req, res) => {
    serverLib.json(res, 200, { ok: true, vscode: await supervisor.restart() });
  },

  'GET /logs': (req, res) => {
    const url = new URL(req.url, `http://${HOST}:${PORT}`);
    const lines = Number.parseInt(url.searchParams.get('lines') || '80', 10);
    serverLib.json(res, 200, { ok: true, lines: supervisor.tail(lines) });
  },

  'GET /workspace-url': (_req, res) => {
    serverLib.json(res, 200, { ok: true, url: supervisor.publicUrl(), vscode: supervisor.snapshot() });
  }
};

function resolveRoute(method, urlPath) {
  const jobMatch = /^\/install\/([A-Za-z0-9-]+)$/.exec(urlPath);
  if (method === 'GET' && jobMatch) {
    return (_req, res) => {
      const job = jobs.get(jobMatch[1]);
      return job
        ? serverLib.json(res, 200, { ok: true, job })
        : serverLib.json(res, 404, { ok: false, error: 'job not found' });
    };
  }
  return null;
}

const { server } = serverLib.createBridgeServer({
  routes,
  resolve: resolveRoute,
  authorized,
  publicPaths: ['/health'],
  maxBodyBytes: 256 * 1024
});

server.listen(PORT, HOST, () => {
  console.log(`[web-vscode] bridge listening on ${HOST}:${PORT}`);
});

// Auto-start the IDE when the operator opted in and an install already exists.
const initialConfig = configStore.loadConfig();
if (initialConfig.autoStartVscode && runtime.currentVersion()) {
  supervisor.start().catch((err) => {
    console.error(`[web-vscode] auto-start failed: ${err && err.message ? err.message : err}`);
  });
}

function shutdown(signal) {
  console.log(`[web-vscode] received ${signal}, stopping`);
  const finish = () => { server.close(() => process.exit(0)); };
  supervisor.stop().then(finish, finish);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
