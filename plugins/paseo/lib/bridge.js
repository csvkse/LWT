'use strict';

/**
 * Paseo bridge service.
 *
 * Resident process started by `hooks/boot.sh`. Exposes:
 *   - runtime provisioning   GET  /status, POST /install, GET /install/{id}
 *   - Paseo life cycle       POST /start|/stop|/restart, GET /daemon/status
 *   - bridge configuration   GET|PUT /config
 *   - raw Paseo config.json  GET|PUT /paseo-config
 *   - same-origin web proxy  /web/* (+ WebSocket upgrade)
 *
 * @module paseo/bridge
 */

const configStore = require('./config');
const runtime = require('./runtime');
const { JobRegistry, installPaseo, publishPaseoCli, unpublishPaseoCli } = require('./installer');
const { PaseoSupervisor } = require('./paseo');
const { createWebProxy, isWebPath, MOUNT } = require('./web-proxy');
const { resolveLib } = require('./runtime-lib');

const serverLib = resolveLib('server');

const PORT = Number.parseInt(process.env.PORT || '18088', 10);
const HOST = '127.0.0.1';
const MAX_BODY_BYTES = 1024 * 1024;
const { json, readBody } = serverLib;

const jobs = new JobRegistry();
const supervisor = new PaseoSupervisor(configStore.loadConfig);

const authorized = serverLib.createAuthorizer({
  getBridgeToken: () => configStore.loadSecrets().bridgeToken,
  bridgeTokenHeader: 'x-paseo-bridge-token',
  getInternalSecret: () => process.env.LWT_INTERNAL_SECRET || ''
});

const webProxy = createWebProxy({
  getPort: () => (supervisor.state === 'running' ? supervisor.port : 0),
  getWorkspacesRoot: () => configStore.loadConfig().workspacesRoot,
  authorized
});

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
      nodeInstalled: runtime.nodeInstalled(),
      nodeAvailable: Boolean(node.bin),
      nodeVersion: node.version,
      nodeSource: node.managed ? 'managed' : 'system',
      installations: runtime.listVersions(),
      activeVersion,
      paseoInstalled: Boolean(activeVersion),
      installedAt: state.activatedAt || null,
      sizeBytes: runtime.dirSize(runtime.RUNTIME_DIR)
    },
    paseo: supervisor.describe(),
    install: install
      ? { id: install.id, state: install.state, step: install.step, percent: install.percent, error: install.error }
      : null,
    config: { ...config }
  };
}

const RESTART_KEYS = [
  'paseoPort', 'listenHost', 'workspacesRoot', 'worktreesRoot', 'worktreePortRange',
  'enableWebUi', 'enableRelay', 'enableMcp', 'enableMcpServer', 'enableTools',
  'enableBrowserTools', 'enableTerminalAgentHooks', 'autoArchiveAfterMerge',
  'idleRuntimeCleanup', 'resumeOnStartup', 'catalogRefreshTimeoutMs',
  'enableDictation', 'enableVoiceMode', 'logLevel', 'extraEnv'
];

const routes = {
  'GET /health': (_req, res) => json(res, 200, {
    ok: true,
    service: 'paseo-bridge',
    version: '1.0.0',
    uptimeSeconds: Math.round(process.uptime())
  }),

  'GET /status': (_req, res) => json(res, 200, statusPayload()),

  'GET /config': (_req, res) => {
    const config = configStore.loadConfig();
    const secrets = configStore.loadSecrets();
    json(res, 200, { ok: true, ...configStore.publicView(config, secrets) });
  },

  'PUT /config': async (req, res) => {
    const body = await readBody(req, MAX_BODY_BYTES);
    const patch = body && typeof body.config === 'object' ? body.config : body;
    const config = configStore.saveConfig(patch || {});
    let secretsChanged = false;
    if (body && typeof body.secrets === 'object') {
      const before = configStore.loadSecrets();
      const after = configStore.saveSecrets(body.secrets);
      secretsChanged = ['paseoPassword', 'anthropicApiKey', 'openaiApiKey']
        .some((k) => (before[k] || '') !== (after[k] || ''));
    }

    // Always sync managed keys into $PASEO_HOME/config.json non-destructively.
    try {
      configStore.syncPaseoConfig(config, runtime.paseoHome());
    } catch (err) {
      console.log(`[paseo-bridge] syncPaseoConfig warning: ${err && err.message}`);
    }

    const needsRestart = supervisor.state === 'running'
      && (secretsChanged || RESTART_KEYS.some((k) => Object.prototype.hasOwnProperty.call(patch || {}, k)));
    if (needsRestart) {
      supervisor.restart().catch(() => { /* reported through /status */ });
    }
    json(res, 200, { ok: true, restartTriggered: needsRestart, ...configStore.publicView(config, configStore.loadSecrets()) });
  },

  'GET /paseo-config': (_req, res) => {
    const pHome = runtime.paseoHome();
    const existing = configStore.readPaseoConfig(pHome);
    const config = Object.keys(existing).length > 0
      ? existing
      : configStore.buildPaseoConfigPatch(configStore.loadConfig());
    json(res, 200, {
      ok: true,
      path: configStore.paseoConfigPath(pHome),
      config
    });
  },

  'PUT /paseo-config': async (req, res) => {
    const body = await readBody(req, MAX_BODY_BYTES);
    const raw = body && typeof body.config === 'object' ? body.config : body;
    let saved;
    try {
      saved = configStore.writePaseoConfigRaw(runtime.paseoHome(), raw);
    } catch (err) {
      return json(res, 400, { ok: false, error: err && err.message ? err.message : 'invalid config JSON' });
    }
    const restart = Boolean(body && body.restart) && supervisor.state === 'running';
    if (restart) {
      supervisor.restart().catch(() => { /* reported through /status */ });
    }
    json(res, 200, {
      ok: true,
      restartTriggered: restart,
      path: configStore.paseoConfigPath(runtime.paseoHome()),
      config: saved
    });
  },

  'POST /install': async (_req, res) => {
    if (jobs.active) {
      return json(res, 409, { ok: false, error: 'an install job is already running', jobId: jobs.active });
    }
    if (!runtime.resolveNode().bin) {
      return json(res, 409, { ok: false, error: 'no Node.js runtime available; restart the plugin to provision it' });
    }
    const job = jobs.create('install');
    jobs.active = job.id;
    installPaseo(jobs, job.id)
      .then(() => {
        runtime.invalidateCache?.();
        const config = configStore.loadConfig();
        if (config.autoStartPaseo) {
          supervisor.start().catch((err) => {
            console.log(`[paseo-bridge] post-install auto-start failed: ${err && err.message}`);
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
    json(res, 202, { ok: true, jobId: job.id });
  },

  'GET /install': (_req, res) => {
    const job = jobs.latest();
    json(res, 200, job || { state: 'idle' });
  },

  'POST /start': async (_req, res) => {
    const result = await supervisor.start();
    json(res, result.ok ? 200 : 409, {
      ok: result.ok,
      url: result.url || supervisor.url(),
      publicUrl: supervisor.publicUrl(process.env.LWT_HOST_PUBLIC_IP || ''),
      pid: result.pid || supervisor.pid,
      error: result.error || null,
      paseo: supervisor.describe()
    });
  },

  'POST /stop': async (_req, res) => {
    const result = await supervisor.stop();
    json(res, 200, { ok: true, ...result, paseo: supervisor.describe() });
  },

  'POST /restart': async (_req, res) => {
    const result = await supervisor.restart();
    json(res, result.ok ? 200 : 409, { ok: result.ok, ...result, paseo: supervisor.describe() });
  },

  'GET /daemon/status': (_req, res) => {
    const report = supervisor.probeDaemonStatus();
    json(res, report.ok ? 200 : 502, { ...report, supervisor: supervisor.describe() });
  },

  'POST /api/v1/recycle-agent': async (req, res) => {
    const body = await readBody(req, MAX_BODY_BYTES);
    const agent = String((body && body.agent) || '').trim().toLowerCase();
    const supported = new Set(['agy', 'codex', 'claude', 'cmdc']);
    if (!supported.has(agent)) {
      return json(res, 400, { ok: false, error: 'unsupported agent; expected agy, codex, claude, or cmdc' });
    }
    const result = recyclePaseoAgentProcesses(agent);
    json(res, 200, { ok: true, agent, ...result });
  }
};

/**
 * Find and gracefully terminate (SIGTERM) resident agent subprocesses spawned
 * under the Paseo daemon tree so subsequent turns reload freshly switched
 * subscription credentials instead of reusing stale in-memory OAuth tokens.
 */
function recyclePaseoAgentProcesses(agent) {
  const fs = require('fs');
  const procs = new Map();
  let entries = [];
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return { recycledPids: [], count: 0 };
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const rparen = stat.lastIndexOf(')');
      if (rparen === -1) continue;
      const fields = stat.slice(rparen + 2).split(' ');
      const ppid = Number(fields[1]);
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0+/g, ' ').trim();
      procs.set(pid, { pid, ppid, cmdline });
    } catch { /* process exited */ }
  }

  // Collect Paseo root PIDs (bridge itself + any Paseo daemon/server process).
  const paseoRoots = new Set([process.pid]);
  for (const p of procs.values()) {
    if (p.cmdline.includes('@getpaseo/') || p.cmdline.includes('paseo daemon run')) {
      paseoRoots.add(p.pid);
    }
  }
  // BFS descendants of Paseo roots.
  const inPaseoTree = new Set(paseoRoots);
  let grew = true;
  while (grew) {
    grew = false;
    for (const p of procs.values()) {
      if (!inPaseoTree.has(p.pid) && inPaseoTree.has(p.ppid)) {
        inPaseoTree.add(p.pid);
        grew = true;
      }
    }
  }

  const matchesAgent = (cmd) => {
    if (!cmd) return false;
    switch (agent) {
      case 'agy':
        return /(?:^|\/)agy\s+acp\b/.test(cmd);
      case 'codex':
        return /(?:^|\/)codex\s+app-server\b/.test(cmd);
      case 'claude':
        return /(?:^|\/)claude(?:\s|$)/.test(cmd) && !cmd.includes('claude-code-router');
      case 'cmdc':
        return /(?:^|\/)cmdc(?:\s|$)/.test(cmd);
      default:
        return false;
    }
  };

  const recycledPids = [];
  for (const pid of inPaseoTree) {
    if (paseoRoots.has(pid)) continue;
    const p = procs.get(pid);
    if (!p || !matchesAgent(p.cmdline)) continue;
    try {
      process.kill(pid, 'SIGTERM');
      recycledPids.push(pid);
    } catch { /* already exited */ }
  }
  if (recycledPids.length > 0) {
    console.log(`[paseo-bridge] recycled ${recycledPids.length} resident ${agent} process(es) after account switch: ${recycledPids.join(', ')}`);
  }
  return { recycledPids, count: recycledPids.length };
}

function resolveRoute(method, urlPath) {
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
  console.log(`[paseo-bridge] listening on http://${HOST}:${PORT}`);
  const node = runtime.resolveNode();
  if (!node.managed) {
    console.log(`[paseo-bridge] managed Node.js runtime absent; using system ${node.version}`);
  }
  if (!runtime.currentVersionFromLink()) {
    console.log('[paseo-bridge] Paseo is not installed yet; use POST /install');
    return;
  }
  const config = configStore.loadConfig();
  if (config.exposeCliOnPath !== false) {
    try {
      const published = publishPaseoCli(config);
      if (published.shimPath) console.log(`[paseo-bridge] paseo CLI published at ${published.shimPath}`);
    } catch (err) {
      console.log(`[paseo-bridge] paseo CLI publish failed: ${err.message}`);
    }
  }
  if (config.autoStartPaseo) {
    supervisor.start().catch((err) => console.log(`[paseo-bridge] auto-start failed: ${err.message}`));
  }
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, async () => {
    console.log(`[paseo-bridge] received ${signal}, shutting down`);
    try { await supervisor.stop(); } catch { /* best effort */ }
    try {
      const config = configStore.loadConfig();
      const removed = unpublishPaseoCli(config.cliShimDir);
      if (removed.length) console.log(`[paseo-bridge] removed CLI shims: ${removed.join(', ')}`);
    } catch { /* best effort */ }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 4000).unref();
  });
}
