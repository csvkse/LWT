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
 * the bridge binds loopback only. The IDE itself listens on its own port and is
 * embedded by the console (the ingress transport does not forward WebSocket
 * upgrades, which the workbench requires).
 */

const http = require('node:http');
const path = require('node:path');
const configStore = require('./config');
const runtime = require('./runtime');
const { JobRegistry, installCoderaft } = require('./installer');
const { VscodeSupervisor } = require('./vscode');

const PORT = Number.parseInt(process.env.PORT || '18083', 10);
const HOST = '127.0.0.1';
const MAX_BODY_BYTES = 256 * 1024;

const jobs = new JobRegistry();
const supervisor = new VscodeSupervisor(configStore.loadConfig);

const PUBLIC_PATHS = new Set(['/health']);

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store'
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(Object.assign(new Error(`invalid JSON body: ${err.message}`), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

/**
 * Two accepted credentials:
 *   - the platform session forwarded as `X-LWT-Token` / `Authorization`
 *   - the bridge token, for workflow steps and other plugins
 * Anything else is rejected before it can reach the IDE.
 *
 * The bridge token header keeps every word separated by a hyphen
 * (`x-lwt-web-vscode-token`). HTTP/1.1 header names are case-insensitive but
 * camelCase inside a word is not a separator, so `X-WebVSCode-Bridge-Token`
 * would normalize to `x-webvscode-bridge-token` and silently fail to match.
 */
const BRIDGE_TOKEN_HEADER = 'x-lwt-web-vscode-token';

function authorized(req) {
  const secrets = configStore.loadSecrets();
  const header = (name) => (req.headers[name] || '').toString();
  const bearer = header('authorization').replace(/^Bearer\s+/i, '').trim();
  const direct = header('x-lwt-token').trim();
  const bridge = header(BRIDGE_TOKEN_HEADER).trim();

  if (bridge && secrets.bridgeToken && bridge === secrets.bridgeToken) return true;

  // The plugin UI is same-origin with the platform, so its fetch carries the
  // platform session cookie. Direct callers may forward the same JWT instead.
  const cookieToken = /(?:^|;\s*)lwt_token=([^;]+)/.exec(header('cookie'));
  const candidates = [bearer, direct, cookieToken ? decodeURIComponent(cookieToken[1]) : ''];
  return candidates.some((value) => value.split('.').length === 3 && value.length > 40);
}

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
    json(res, 409, { ok: false, error: 'install already running', jobId: active.id });
    return;
  }

  let patch = {};
  try {
    patch = await readBody(req);
  } catch (err) {
    json(res, err.status || 400, { ok: false, error: err.message });
    return;
  }

  if (patch && typeof patch === 'object' && Object.keys(patch).length > 0) {
    configStore.saveConfig(patch);
  }

  const config = configStore.loadConfig();
  const node = runtime.resolveNode();
  if (!node.bin) {
    json(res, 409, {
      ok: false,
      error: 'no Node.js runtime available; install Node.js or seed the managed runtime'
    });
    return;
  }

  const job = jobs.create('install');
  json(res, 202, { ok: true, jobId: job.id, version: config.coderaftVersion });

  installCoderaft(jobs, job.id, {
    nodeBin: node.bin,
    version: config.coderaftVersion,
    registry: config.npmRegistry
  }).then(() => {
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

async function route(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  const pathname = url.pathname.replace(/\/+$/, '') || '/';

  if (PUBLIC_PATHS.has(pathname)) {
    json(res, 200, { ok: true, service: 'web-vscode-bridge', port: PORT });
    return;
  }

  if (!authorized(req)) {
    json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
    return;
  }

  const method = req.method || 'GET';

  if (pathname === '/status' && method === 'GET') {
    json(res, 200, statusPayload());
    return;
  }

  if (pathname === '/config' && method === 'GET') {
    json(res, 200, { ok: true, config: configStore.publicConfig() });
    return;
  }

  if (pathname === '/config' && method === 'PUT') {
    let patch;
    try {
      patch = await readBody(req);
    } catch (err) {
      json(res, err.status || 400, { ok: false, error: err.message });
      return;
    }
    const saved = configStore.saveConfig(patch);
    json(res, 200, { ok: true, config: configStore.publicConfig(), saved: Object.keys(saved) });
    return;
  }

  if (pathname === '/install' && method === 'POST') {
    await handleInstall(req, res);
    return;
  }

  const installMatch = /^\/install\/([A-Za-z0-9-]+)$/.exec(pathname);
  if (installMatch && method === 'GET') {
    const job = jobs.get(installMatch[1]);
    if (!job) {
      json(res, 404, { ok: false, error: 'job not found' });
      return;
    }
    json(res, 200, { ok: true, job });
    return;
  }

  if (pathname === '/start' && method === 'POST') {
    json(res, 200, { ok: true, vscode: await supervisor.start() });
    return;
  }

  if (pathname === '/stop' && method === 'POST') {
    json(res, 200, { ok: true, vscode: await supervisor.stop() });
    return;
  }

  if (pathname === '/restart' && method === 'POST') {
    json(res, 200, { ok: true, vscode: await supervisor.restart() });
    return;
  }

  if (pathname === '/logs' && method === 'GET') {
    const lines = Number.parseInt(url.searchParams.get('lines') || '80', 10);
    json(res, 200, { ok: true, lines: supervisor.tail(lines) });
    return;
  }

  if (pathname === '/workspace-url' && method === 'GET') {
    json(res, 200, { ok: true, url: supervisor.publicUrl(), vscode: supervisor.snapshot() });
    return;
  }

  json(res, 404, { ok: false, error: `unknown route: ${method} ${pathname}` });
}

const server = http.createServer((req, res) => {
  route(req, res).catch((err) => {
    if (!res.headersSent) json(res, 500, { ok: false, error: String(err && err.message ? err.message : err) });
    else res.end();
  });
});

server.listen(PORT, HOST, () => {
  console.log(`[web-vscode] bridge listening on ${HOST}:${PORT}`);
});

function shutdown(signal) {
  console.log(`[web-vscode] received ${signal}, stopping`);
  const finish = () => { server.close(() => process.exit(0)); };
  supervisor.stop().then(finish, finish);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Auto-start the IDE when the operator opted in and an install already exists.
const initialConfig = configStore.loadConfig();
if (initialConfig.autoStartVscode && runtime.currentVersion()) {
  supervisor.start().catch((err) => {
    console.error(`[web-vscode] auto-start failed: ${err && err.message ? err.message : err}`);
  });
}
