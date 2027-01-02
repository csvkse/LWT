'use strict';

/**
 * CloudCLI bridge service.
 *
 * Runs as the plugin's Resident process (started by hooks/boot.sh) and is the
 * only surface the platform talks to. It keeps three concerns apart:
 *
 *   - runtime provisioning   GET  /status, POST /install, GET /install/{id}
 *   - CloudCLI life cycle    POST /start|/stop|/restart
 *   - configuration          GET|PUT /config
 *   - agent orchestration    POST /agent/run, GET /agent/{capabilities,session}
 *
 * Listen address: the platform always reaches the plugin on 127.0.0.1:$PORT, so
 * the bridge binds loopback only. The CloudCLI web UI itself listens on the
 * `web` extra port (network.extraPorts) and is reached through the platform's
 * subpath_proxy, which is why the control plane lives under
 * `/plugins/cloudcli/_control`.
 *
 * HTTP scaffolding (JSON responses, bounded body reader, credential check,
 * route table) comes from the shared runtime library.
 */

const fs = require('node:fs');
const path = require('node:path');
const configStore = require('./config');
const runtime = require('./runtime');
const agents = require('./agents');
const { JobRegistry, installCloudcli, publishAgents, runNpm } = require('./installer');
const { CloudcliSupervisor } = require('./cloudcli');
const { CloudcliApi } = require('./agent-api');
const { createWebProxy, isWebPath, MOUNT } = require('./web-proxy');
const { resolveLib } = require('./runtime-lib');
const { createMaintenanceManager, createWriteGate } = require('./maintenance');

const serverLib = resolveLib('server');

const PORT = Number.parseInt(process.env.PORT || '18085', 10);
const HOST = '127.0.0.1';
const MAX_BODY_BYTES = 1024 * 1024;
const { json, readBody } = serverLib;

const jobs = new JobRegistry();
const supervisor = new CloudcliSupervisor(configStore.loadConfig);
const api = new CloudcliApi(
  () => supervisor.url(),
  () => configStore.loadSecrets().agentApiKey
);

/**
 * Two accepted credentials:
 *   - the platform-injected `X-LWT-Internal-Secret` (control plane via YARP)
 *   - the bridge token `x-cloudcli-bridge-token`, for workflow steps and plugins
 *
 * No JWT-shape fallback: a forged three-segment string must never authenticate.
 */
const authorized = serverLib.createAuthorizer({
  getBridgeToken: () => configStore.loadSecrets().bridgeToken,
  bridgeTokenHeader: 'x-cloudcli-bridge-token',
  getInternalSecret: () => process.env.LWT_INTERNAL_SECRET || ''
});

/**
 * Same-origin web console proxy: the platform mounts this bridge at
 * `/plugins/cloudcli`, so `/plugins/cloudcli/web/*` arrives here as `/web/*`.
 * The `/web` namespace is disjoint from every control-plane route below, which
 * keeps `/status`, `/config`, `/health` and CloudCLI's own `/api`, `/assets`,
 * `/ws`, `/shell` from ever colliding. Direct port access is untouched.
 */
const webProxy = createWebProxy({
  getPort: () => (supervisor.state === 'running' ? supervisor.port : 0),
  authorized
});

/** Bare mount root is only ever a browser typed URL: send it to the console. */
function redirectToWebConsole(res) {
  res.writeHead(302, { Location: `${MOUNT}/`, 'Cache-Control': 'no-store' });
  res.end();
}

function statusPayload() {
  const config = configStore.loadConfig();
  const state = runtime.readState();
  const install = jobs.latest();
  const node = runtime.resolveNode();
  const activeVersion = runtime.currentVersionFromLink();
  return {
    ok: true,
    bridge: { version: '1.0.0', pid: process.pid, port: PORT },
    runtime: {
      // "nodeInstalled" = managed runtime in the volume; "nodeAvailable" = any
      // usable Node. CloudCLI only needs the latter, so readiness keys off the
      // installed CloudCLI tree rather than the managed copy.
      nodeInstalled: runtime.nodeInstalled(),
      nodeAvailable: Boolean(node.bin),
      nodeVersion: node.version,
      nodeSource: node.managed ? 'managed' : 'system',
      installations: runtime.listVersions(),
      activeVersion,
      cloudcliInstalled: Boolean(activeVersion),
      installedAt: state.activatedAt || null,
      sizeBytes: runtime.dirSize(runtime.RUNTIME_DIR)
    },
    cloudcli: supervisor.describe(),
    // Bundled agents, whether they are usable, and where they are published.
    agents: describeAgents(config, node.bin),
    install: install
      ? { id: install.id, state: install.state, step: install.step, percent: install.percent, error: install.error }
      : null,
    config: { ...config, workspacesRoot: config.workspacesRoot }
  };
}

/**
 * Agent state for the UI and for callers that want to know whether the terminal
 * can use `claude` / `codex`. `onPath` is a plain stat, so it stays honest when
 * the volume was recreated but the shims were not yet republished.
 *
 * `probeVersion` spawns the agent synchronously, so the result is cached for a
 * minute: the UI polls `/status` every few seconds and a cold probe would
 * otherwise block the event loop repeatedly. Installing, repairing or
 * re-publishing agents calls `invalidateAgentCache()`.
 */
const AGENT_CACHE_TTL_MS = 60 * 1000;
let agentCache = { key: '', at: 0, value: null };

function invalidateAgentCache() {
  agentCache = { key: '', at: 0, value: null };
}

function describeAgents(config, nodeBin) {
  const activeVersion = runtime.currentVersionFromLink();
  const installed = Boolean(activeVersion);
  if (!installed) return { installed: false, items: [] };

  const key = [activeVersion, nodeBin || '', config.exposeAgentsOnPath].join('|');
  const now = Date.now();
  if (agentCache.key === key && now - agentCache.at < AGENT_CACHE_TTL_MS) {
    return agentCache.value;
  }

  // CloudCLI publishes its bundled agents into its own private bin directory.
  const shimDir = agents.privateShimDir();
  const items = agents.verify(runtime.currentVersionRoot()).map((agent) => {
    const onPath = agent.state === 'ok'
      ? (() => {
        try { return fs.existsSync(path.join(shimDir, agent.id)) ? shimDir : null; } catch { return null; }
      })()
      : null;
    return {
      id: agent.id,
      label: agent.label,
      state: agent.state,
      sizeBytes: agent.sizeBytes || 0,
      path: agent.path,
      shim: onPath ? path.join(onPath, agent.id) : null,
      version: agent.state === 'ok' ? agents.probeVersion(agent.path, nodeBin) : null
    };
  });
  const value = { installed: true, shimDir, exposed: config.exposeAgentsOnPath !== false, items };
  agentCache = { key, at: now, value };
  return value;
}

/** Start a CloudCLI runtime install job; shared by /install and maintenance reinstall. */
function startInstall() {
  if (jobs.active) {
    return { status: 409, error: 'an install job is already running', jobId: jobs.active };
  }
  if (!runtime.resolveNode().bin) {
    return { status: 409, error: 'no Node.js runtime available; restart the plugin to provision it' };
  }
  const job = jobs.create('install');
  jobs.active = job.id;
  const promise = installCloudcli(jobs, job.id)
    .then(() => {
      // The version tree changed: drop the shared runtime's cached resolution
      // and the agent probe cache so /status reports the new install.
      runtime.invalidateCache?.();
      invalidateAgentCache();
      const config = configStore.loadConfig();
      // The bridge's boot-time auto-start ran before this version existed.
      if (config.autoStartCloudcli) {
        supervisor.start().catch((err) => {
          console.log(`[cloudcli-bridge] post-install auto-start failed: ${err && err.message}`);
        });
      }
    })
    .catch((err) => {
      jobs.update(job.id, {
        state: 'failed',
        step: 'failed',
        error: String(err && err.message),
        finishedAt: new Date().toISOString()
      });
      jobs.log(job.id, `[error] ${err && err.message}`);
    })
    .finally(() => { jobs.active = null; });
  return { jobId: job.id, job, promise };
}

/**
 * Serialises mutating bridge routes against maintenance operations. Entered
 * synchronously before handlers await `readBody`, so a request that is still
 * uploading its body already blocks the other side.
 */
const writeGate = createWriteGate();

const maintenance = createMaintenanceManager({
  volumeDir: configStore.VOLUME_DIR,
  configStore,
  runtime,
  agents,
  supervisor,
  jobs,
  startInstallJob: () => startInstall(),
  writeGate,
  invalidate: () => {
    runtime.invalidateCache?.();
    invalidateAgentCache();
  },
  pluginsRoot: process.env.CLOUDCLI_PLUGINS_ROOT || undefined,
  homeDir: process.env.HOME || '/root',
  env: process.env
});

function sendMaintenanceError(res, err) {
  const status = (err && err.status) || 500;
  json(res, status, {
    ok: false,
    error: err && err.message ? err.message : 'maintenance operation failed',
    code: err && err.code ? err.code : undefined,
    details: err && err.details ? err.details : undefined
  });
}

function writeBusyResponse(res, err) {
  const details = err && err.details ? err.details : null;
  json(res, (err && err.status) || 409, {
    ok: false,
    error: (err && err.message) || 'another write operation is in progress',
    code: (err && err.code) || 'WRITE_BUSY',
    details: details || undefined
  });
}

/**
 * Wrap a mutating bridge route with bidirectional exclusion:
 *   - rejects while a maintenance operation (or background reinstall) runs
 *   - reserves the write gate synchronously, before any await such as readBody
 */
function guardWrite(operation, handler) {
  return async (req, res) => {
    if (maintenance.isBusy()) {
      return json(res, 409, { ok: false, error: 'a maintenance operation is in progress', code: 'MAINTENANCE_BUSY' });
    }
    let release;
    try {
      release = writeGate.tryEnter(operation, 'write');
    } catch (err) {
      return writeBusyResponse(res, err);
    }
    try {
      // Re-check after acquiring the gate: a maintenance operation started by
      // another path may have become active between the first check and here.
      if (maintenance.isBusy()) {
        return json(res, 409, { ok: false, error: 'a maintenance operation is in progress', code: 'MAINTENANCE_BUSY' });
      }
      return await handler(req, res);
    } finally {
      release();
    }
  };
}

function maintenanceRoute(handler) {
  return async (req, res) => {
    if (req.method !== 'POST') {
      try {
        const result = await handler({}, { req });
        return json(res, 200, result);
      } catch (err) {
        return sendMaintenanceError(res, err);
      }
    }
    if (maintenance.isBusy()) {
      const jobId = maintenance.activeJobId ? maintenance.activeJobId() : null;
      return json(res, 409, { ok: false, error: 'another maintenance operation is already running', code: 'MAINTENANCE_BUSY', ...(jobId ? { jobId, details: { jobId } } : {}) });
    }
    let release;
    try {
      release = writeGate.tryEnter(`maintenance ${req.url}`, 'maintenance');
    } catch (err) {
      return sendMaintenanceError(res, err);
    }
    let handedOff = false;
    const context = {
      adoptWriteGate: () => {
        if (handedOff) return () => {};
        handedOff = true;
        return release;
      }
    };
    try {
      if (maintenance.isBusy()) {
        const jobId = maintenance.activeJobId ? maintenance.activeJobId() : null;
        return json(res, 409, { ok: false, error: 'another maintenance operation is already running', code: 'MAINTENANCE_BUSY', ...(jobId ? { jobId, details: { jobId } } : {}) });
      }
      const body = await readBody(req, MAX_BODY_BYTES);
      const payload = body && typeof body === 'object' ? { ...body } : {};
      const headerRequestId = req.headers && req.headers['idempotency-key'];
      if (!payload.requestId && typeof headerRequestId === 'string' && headerRequestId.trim()) {
        payload.requestId = headerRequestId.trim();
      }
      const result = await handler(payload, context);
      const isAccepted = Boolean(result && result.accepted);
      json(res, isAccepted ? 202 : 200, result);
    } catch (err) {
      sendMaintenanceError(res, err);
    } finally {
      if (!handedOff) release();
    }
  };
}

const routes = {
  'GET /health': (_req, res) => json(res, 200, {
    ok: true,
    service: 'cloudcli-bridge',
    version: '1.0.0',
    uptimeSeconds: Math.round(process.uptime())
  }),

  'GET /status': (_req, res) => json(res, 200, statusPayload()),

  'GET /config': (_req, res) => {
    const config = configStore.loadConfig();
    const secrets = configStore.loadSecrets();
    json(res, 200, { ok: true, ...configStore.publicView(config, secrets) });
  },

  'PUT /config': guardWrite('config', async (req, res) => {
    const body = await readBody(req, MAX_BODY_BYTES);
    const patch = body && typeof body.config === 'object' ? body.config : body;
    const config = configStore.saveConfig(patch || {});
    let secretsChanged = false;
    if (body && typeof body.secrets === 'object') {
      const before = configStore.loadSecrets();
      const after = configStore.saveSecrets(body.secrets);
      secretsChanged = ['agentApiKey', 'anthropicApiKey'].some((k) => (before[k] || '') !== (after[k] || ''));
    }
    // CloudCLI was launched with the previous settings; restart when they change
    // something it reads at startup.
    const changed = ['cloudcliPort', 'listenHost', 'workspacesRoot', 'claudeConfigDir', 'codexHome', 'opencodeConfigDir', 'claudeCliPathOverride', 'extraEnv'];
    const needsRestart = supervisor.state === 'running' && (secretsChanged || changed.some((k) => Object.prototype.hasOwnProperty.call(patch || {}, k)));
    if (needsRestart) {
      supervisor.restart().catch(() => { /* reported through /status */ });
    }
    json(res, 200, { ok: true, restartTriggered: needsRestart, ...configStore.publicView(config, configStore.loadSecrets()) });
  }),

  'GET /versions': async (req, res) => {
    const versionsLib = resolveLib('versions');
    const url = new URL(req.url, 'http://127.0.0.1');
    const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
    const src = versionsLib.createNpmVersionSource({
      packageName: '@cloudcli-ai/cloudcli',
      getRegistry: () => configStore.loadConfig().npmRegistry || 'https://registry.npmmirror.com'
    });
    try {
      const data = await src.fetchVersions({ refresh });
      return json(res, 200, { ...data, activeVersion: runtime.currentVersion(), installed: runtime.listVersions() });
    } catch (err) {
      return json(res, 502, { ok: false, code: 'CATALOG_UNAVAILABLE', error: String(err && err.message || err), activeVersion: runtime.currentVersion(), installed: runtime.listVersions(), distTags: {}, latest: '', versions: [] });
    }
  },

  'POST /versions/activate': guardWrite('activate', async (req, res) => {
    const versionsLib = resolveLib('versions');
    const body = (await readBody(req, 64 * 1024)) || {};
    const version = typeof body.version === 'string' ? body.version.trim() : '';
    if (!version) return json(res, 400, { ok: false, error: 'version is required' });
    if (!runtime.listVersions().includes(version)) return json(res, 404, { ok: false, error: `version ${version} is not installed` });
    runtime.activateVersion(version);
    const restartTriggered = versionsLib.reconcileSupervisorAfterChange(supervisor);
    return json(res, 200, { ok: true, activeVersion: version, installed: runtime.listVersions(), restartTriggered });
  }),

  'POST /install': guardWrite('install', async (req, res) => {
    let body = {};
    try { body = (await readBody(req, 64 * 1024)) || {}; } catch { /* empty body allowed */ }
    const started = startInstall(body && body.version ? { version: String(body.version).trim() } : undefined);
    if (!started.jobId) {
      return json(res, started.status || 409, { ok: false, error: started.error, jobId: started.jobId });
    }
    json(res, 202, { ok: true, jobId: started.jobId });
  }),

  'GET /maintenance': maintenanceRoute((_body, ctx) => maintenance.describe({ refresh: Boolean(ctx && ctx.req && /[?&]refresh=1(?:&|$)/.test(String(ctx.req.url || ''))) })),
  'GET /maintenance/info': maintenanceRoute(() => maintenance.describe()),
  'GET /maintenance/backups': maintenanceRoute(async () => {
    const info = await maintenance.describe();
    return { ok: true, backupRoot: maintenance.backupRoot, items: maintenance.listBackups(), restore: { instructions: info.restore.instructions } };
  }),
  'GET /maintenance/jobs': maintenanceRoute((_body) => ({ ok: true, items: maintenance.listJobs(20) })),
  'POST /maintenance/backup': maintenanceRoute((body, context) => maintenance.backupNow(body, context)),
  'POST /maintenance/uninstall-runtime': maintenanceRoute((body, context) => maintenance.uninstallRuntime(body, context)),
  'POST /maintenance/reinstall-runtime': maintenanceRoute((body, context) => maintenance.reinstallRuntime(body, context)),
  'POST /maintenance/reset-config': maintenanceRoute((body, context) => maintenance.resetConfig(body, context)),
  'POST /maintenance/full-uninstall': maintenanceRoute((body, context) => maintenance.fullUninstall(body, context)),
  'POST /maintenance/run': maintenanceRoute((body, context) => maintenance.runOperation(body.operation, body, context)),

  'GET /install': (_req, res) => {
    const job = jobs.latest();
    json(res, 200, job || { state: 'idle' });
  },

  'POST /start': guardWrite('start', async (_req, res) => {
    const result = await supervisor.start();
    json(res, result.ok ? 200 : 409, {
      ok: result.ok,
      url: result.url || supervisor.url(),
      publicUrl: supervisor.publicUrl(process.env.LWT_HOST_PUBLIC_IP || ''),
      pid: result.pid || supervisor.pid,
      error: result.error || null,
      cloudcli: supervisor.describe()
    });
  }),

  'POST /stop': guardWrite('stop', async (_req, res) => {
    const result = await supervisor.stop();
    json(res, 200, { ok: true, ...result, cloudcli: supervisor.describe() });
  }),

  'POST /restart': guardWrite('restart', async (_req, res) => {
    const result = await supervisor.restart();
    json(res, result.ok ? 200 : 409, { ok: result.ok, ...result, cloudcli: supervisor.describe() });
  }),

  'GET /agent/capabilities': async (_req, res) => {
    const result = await api.capabilities();
    json(res, result.ok ? 200 : 502, result.ok ? result.body : { ok: false, error: result.error || `upstream ${result.status}` });
  },

  'POST /agent/run': guardWrite('agent-run', async (req, res) => {
    const body = await readBody(req, MAX_BODY_BYTES);
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!message) {
      return json(res, 400, { ok: false, error: 'message is required' });
    }
    if (!body.projectPath && !body.githubUrl) {
      return json(res, 400, { ok: false, error: 'either projectPath or githubUrl is required' });
    }
    if (!configStore.loadSecrets().agentApiKey) {
      return json(res, 409, {
        ok: false,
        error: 'no CloudCLI API key configured; create one in the CloudCLI UI (Settings → API Keys) and save it here'
      });
    }
    const allowed = ['projectPath', 'githubUrl', 'message', 'model', 'provider', 'sessionId', 'permissionMode',
      'branchName', 'createBranch', 'createPR', 'createBranch', 'effort', 'stream', 'cleanup', 'unattended'];
    const payload = {};
    for (const key of allowed) {
      if (Object.prototype.hasOwnProperty.call(body, key)) payload[key] = body[key];
    }
    // Default to the configured provider unless the caller pinned one.
    if (!payload.provider) {
      payload.provider = configStore.loadConfig().provider;
    }
    const timeoutMs = Number.isFinite(body.timeoutMs) ? Math.min(body.timeoutMs, 60 * 60 * 1000) : 30 * 60 * 1000;
    const result = await api.runAgent(payload, timeoutMs);
    if (!result.ok) {
      return json(res, result.status >= 400 && result.status < 600 ? result.status : 502, {
        ok: false,
        error: result.error || (result.body && result.body.error) || `upstream ${result.status}`,
        upstreamStatus: result.status
      });
    }
    // CloudCLI answers 200 even when the run failed inside the provider (for
    // example an unauthenticated CLI), so surface that as a typed error rather
    // than a success with empty messages.
    const upstream = result.body || {};
    const messages = Array.isArray(upstream.messages) ? upstream.messages : [];
    const tokens = upstream.tokens || {};
    const producedNothing = messages.length === 0 && !tokens.totalTokens;
    const providerError = messages.find((m) => m && m.kind === 'error')
      || (upstream.error ? { content: upstream.error } : null)
      || (/not logged in|unauthori[sz]ed|not authenticated/i.test(JSON.stringify(messages))
        ? messages[0] : null);
    if (producedNothing || providerError) {
      return json(res, 502, {
        ok: false,
        error: providerError ? String(providerError.content || 'provider reported an error') : 'provider returned no output',
        hint: 'authenticate the provider CLI first (claude /login or ANTHROPIC_API_KEY) inside the CloudCLI UI',
        sessionId: upstream.sessionId || null,
        upstream
      });
    }
    json(res, 200, upstream);
  }),

  'GET /agent/session': async (req, res) => {
    const url = new URL(req.url, `http://${HOST}:${PORT}`);
    const sessionId = url.searchParams.get('id') || '';
    if (!sessionId) return json(res, 400, { ok: false, error: 'id query parameter is required' });
    const result = await api.session(sessionId);
    json(res, result.ok ? 200 : result.status || 502, result.ok ? result.body : { ok: false, error: result.error || result.raw });
  },

  /** Re-verify bundled agents and reinstall only the broken platform packages. */
  'POST /agents/repair': guardWrite('agents-repair', async (_req, res) => {
    if (!runtime.currentVersionFromLink()) {
      return json(res, 409, { ok: false, error: 'CloudCLI is not installed yet' });
    }
    const config = configStore.loadConfig();
    const versionRoot = runtime.currentVersionRoot();
    const log = (text) => console.log(`[agents] ${text}`);
    const report = await agents.repairAsync(
      versionRoot,
      (args) => runNpm(config, args, versionRoot, log),
      log
    );
    const published = config.exposeAgentsOnPath !== false ? publishAgents(config) : { linked: [] };
    invalidateAgentCache();
    json(res, 200, {
      ok: true,
      message: report.repaired.length
        ? `已修复: ${report.repaired.join(', ')}`
        : (report.stillBroken.length ? '修复后仍损坏' : '全部 Agent 正常'),
      ...report,
      path: published,
      agents: describeAgents(config, runtime.resolveNode().bin).items
    });
  }),

  /** Re-publish existing agents onto PATH (idempotent, no download). */
  'POST /agents/publish': guardWrite('agents-publish', async (_req, res) => {
    if (!runtime.currentVersionFromLink()) {
      return json(res, 409, { ok: false, error: 'CloudCLI is not installed yet' });
    }
    const config = configStore.loadConfig();
    const published = publishAgents(config);
    invalidateAgentCache();
    json(res, 200, {
      ok: true,
      message: published.linked.length ? `已发布: ${published.linked.map((l) => l.id).join(', ')}` : '没有可发布的可用 Agent',
      path: published,
      agents: describeAgents(config, runtime.resolveNode().bin).items
    });
  })
};
/** Normalise `/install/<jobId>` into the `/install` handler with an id. */
function resolveRoute(method, urlPath) {
  // The same-origin web console proxy owns all of `/web*`; no control-plane
  // route shares that prefix.
  if (isWebPath(urlPath)) return webProxy.handle;
  if ((method === 'GET' || method === 'HEAD') && (urlPath === '/' || urlPath === '')) {
    return (_req, res) => redirectToWebConsole(res);
  }

  const exact = `${method} ${urlPath}`;
  if (routes[exact]) return routes[exact];

  const jobMatch = /^\/install\/([A-Za-z0-9-]+)$/.exec(urlPath);
  if (method === 'GET' && jobMatch) {
    return (_req, res) => {
      const job = jobs.get(jobMatch[1]);
      return job ? json(res, 200, job) : json(res, 404, { ok: false, error: 'unknown job' });
    };
  }

  const maintJobMatch = /^\/maintenance\/jobs\/([A-Za-z0-9_-]+)$/.exec(urlPath);
  if (method === 'GET' && maintJobMatch) {
    return (_req, res) => {
      const job = maintenance.getJob(maintJobMatch[1]);
      return job ? json(res, 200, { ok: true, job }) : json(res, 404, { ok: false, code: 'JOB_NOT_FOUND', error: 'unknown maintenance job' });
    };
  }

  const sessionMatch = /^\/agent\/session\/([^/]+)$/.exec(urlPath);
  if (method === 'GET' && sessionMatch) {
    return async (_req, res) => {
      const result = await api.session(decodeURIComponent(sessionMatch[1]));
      json(res, result.ok ? 200 : result.status || 502, result.ok ? result.body : { ok: false, error: result.error || result.raw });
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

// HTTP Upgrade / WebSocket pass-through for the web console: CloudCLI's `/ws`
// chat stream and `/shell` terminal only work if the bridge relays the upgrade
// verbatim to the loopback port. Nothing else in this bridge upgrades.
server.on('upgrade', (req, socket, head) => {
  const urlPath = (req.url || '/').split('?')[0];
  if (!isWebPath(urlPath)) {
    socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
    return;
  }
  webProxy.handleUpgrade(req, socket, head);
});

function startListening() {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(PORT, HOST, () => {
      server.removeListener('error', reject);
      console.log(`[cloudcli-bridge] listening on http://${HOST}:${PORT}`);
      const node = runtime.resolveNode();
      if (!node.managed) {
        console.log(`[cloudcli-bridge] managed Node.js runtime absent; using system ${node.version} (install Node into runtime/node via the plugin UI to pin it)`);
      }
      if (!runtime.currentVersionFromLink()) {
        console.log('[cloudcli-bridge] CloudCLI is not installed yet; use POST /install');
        resolve();
        return;
      }
      // Re-publish agent shims on every start: the container filesystem can be
      // recreated while the data volume survives, which would otherwise leave the
      // terminal without `claude` / `codex` until the next install.
      const config = configStore.loadConfig();
      if (config.exposeAgentsOnPath !== false) {
        try {
          const published = publishAgents(config);
          console.log(`[cloudcli-bridge] agents on PATH: ${(published.linked || []).map((l) => l.id).join(', ') || 'none'}`);
        } catch (err) {
          console.log(`[cloudcli-bridge] agent PATH publish failed: ${err.message}`);
        }
      }
      if (config.autoStartCloudcli) {
        supervisor.start().catch((err) => console.log(`[cloudcli-bridge] auto-start failed: ${err.message}`));
      }
      resolve();
    });
  });
}

if (require.main === module) {
  startListening().catch((err) => {
    console.error(`[cloudcli-bridge] failed to listen: ${err && err.message}`);
    process.exit(1);
  });

  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, async () => {
      console.log(`[cloudcli-bridge] received ${signal}, shutting down`);
      try { await supervisor.stop(); } catch { /* best effort */ }
      // Private shims live in the plugin volume; only legacy shims this plugin
      // previously published to shared directories (marker-bearing regular files)
      // are removed. agents-hub owns the global entries.
      try {
        const removed = agents.cleanupLegacyShims({ log: (text) => console.log(`[cloudcli-bridge] ${text}`) });
        if (removed.length) console.log(`[cloudcli-bridge] removed legacy agent shims: ${removed.join(', ')}`);
      } catch { /* best effort */ }
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 4000).unref();
    });
  }
}

module.exports = {
  server,
  routes,
  resolveRoute,
  maintenance,
  writeGate,
  startListening
};
