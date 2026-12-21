'use strict';

/**
 * Remote browser resident bridge.
 *
 * Started by `hooks/boot.sh`. Exposes:
 *   - health / status         GET  /health, /status
 *   - configuration           GET|PUT /config
 *   - sidecar life cycle      POST /start|/stop|/restart
 *   - control lock            GET|POST /lock
 *   - console UI              GET /ui, /ui/index.html
 *   - same-origin web proxy   /web/* (+ WebSocket upgrade)
 *
 * Also runs the loopback-only CDP proxy on REMOTE_BROWSER_CDP_PORT.
 *
 * @module remote-browser/bridge
 */

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const configStore = require('./config');
const { SidecarManager } = require('./docker');
const { ControlLock } = require('./control-lock');
const { createWebProxy, isWebPath, MOUNT } = require('./web-proxy');
const { createCdpProxy } = require('./cdp-proxy');
const { createSharedPlaywrightMcp } = require('./playwright-mcp');

const serverLib = configStore.resolveLib('server');
const { json, readBody, createAuthorizer, createBridgeServer } = serverLib;

const PORT = Number.parseInt(process.env.PORT || '18091', 10);
const CDP_PORT = Number.parseInt(process.env.REMOTE_BROWSER_CDP_PORT || '18093', 10);
const HOST = '127.0.0.1';
const {
  isSafeProfileSubdir,
  validateUpstreamProxyUrl,
  sanitizeConfig
} = configStore;

const MAX_BODY_BYTES = 1024 * 1024;
const UI_INDEX_PATH = path.resolve(__dirname, '..', 'ui', 'index.html');
const CONSOLE_WEB_URL = `${MOUNT}/?autoconnect=1&resize=scale`;

function validateTargetUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\t\x00-\x1f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return trimmed;
  } catch {
    return null;
  }
}

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

/** Merge optional /open overrides into a runtime config without persisting. */
function applyOpenOverrides(baseConfig, body) {
  if (body !== undefined && body !== null && (typeof body !== 'object' || Array.isArray(body))) {
    throw badRequest('invalid request body');
  }
  const source = body && typeof body === 'object' ? body : {};
  const next = { ...baseConfig };

  if (source.persistence !== undefined) {
    if (source.persistence !== 'persistent' && source.persistence !== 'ephemeral') {
      throw badRequest('persistence must be "persistent" or "ephemeral"');
    }
    next.sessionPersistence = source.persistence;
  }

  if (source.profileSubdir !== undefined) {
    if (typeof source.profileSubdir !== 'string') {
      throw badRequest('profileSubdir must be a string');
    }
    const subdir = source.profileSubdir.trim();
    if (subdir && !isSafeProfileSubdir(subdir)) {
      throw badRequest('invalid profileSubdir');
    }
    next.profileSubdir = subdir;
  }

  if (source.fingerprint !== undefined) {
    const fp = source.fingerprint;
    if (!fp || typeof fp !== 'object' || Array.isArray(fp)) {
      throw badRequest('fingerprint must be an object');
    }
    const proxy = validateUpstreamProxyUrl(fp.upstreamProxyUrl);
    if (fp.upstreamProxyUrl !== undefined && !proxy.ok) {
      throw badRequest(proxy.error);
    }
    if (fp.timezone !== undefined) next.timezone = fp.timezone;
    if (fp.locale !== undefined) next.locale = fp.locale;
    if (fp.screenGeometry !== undefined) next.screenGeometry = fp.screenGeometry;
    if (fp.antiAutomationFlags !== undefined) next.antiAutomationFlags = fp.antiAutomationFlags;
    if (fp.blockWebRtcLeak !== undefined) next.blockWebRtcLeak = fp.blockWebRtcLeak;
    if (fp.upstreamProxyUrl !== undefined) next.upstreamProxyUrl = proxy.value;
  }

  return sanitizeConfig(next);
}

function parseProfileSubdirQuery(rawUrl) {
  try {
    return new URL(rawUrl || '/', 'http://127.0.0.1').searchParams.get('subdir');
  } catch {
    return null;
  }
}

function cdpJsonRequest(port, method, requestPath, httpImpl = http) {
  return new Promise((resolve, reject) => {
    const req = httpImpl.request({
      host: '127.0.0.1',
      port,
      method,
      path: requestPath,
      headers: { Host: `127.0.0.1:${port}`, Connection: 'close' }
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let jsonBody = null;
        if (text) {
          try { jsonBody = JSON.parse(text); } catch { jsonBody = null; }
        }
        resolve({ statusCode: res.statusCode || 0, body: text, json: jsonBody });
      });
      res.on('error', reject);
    });
    req.setTimeout?.(5000, () => req.destroy(new Error('CDP timeout')));
    req.on('error', reject);
    req.end();
  });
}

/** Open a URL through the Sidecar's loopback CDP /json/new endpoint. */
async function openViaCdp(port, targetUrl, options = {}) {
  const httpImpl = options.http || http;
  const requestPath = `/json/new?${encodeURIComponent(targetUrl)}`;
  let response = await cdpJsonRequest(port, 'PUT', requestPath, httpImpl);
  if (response.statusCode === 405 || response.statusCode === 501) {
    response = await cdpJsonRequest(port, 'GET', requestPath, httpImpl);
  }
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw Object.assign(new Error(`CDP /json/new failed: HTTP ${response.statusCode}`), { status: 502 });
  }
  if (!response.json || typeof response.json !== 'object') {
    throw Object.assign(new Error('CDP /json/new returned invalid JSON'), { status: 502 });
  }
  return response.json;
}

let sidecarState = 'stopped';
let sharedBrowserEpoch = 0;
let sharedMcp = null;

const controlLock = new ControlLock();

const sidecar = new SidecarManager({
  getConfig: () => configStore.loadConfig(),
  isBusy: () => Boolean(sharedMcp && sharedMcp.isBusy()),
  onStateChange: (info) => {
    if (info && typeof info.state === 'string') {
      sidecarState = info.state;
      if (['stopped', 'restarting', 'error'].includes(info.state)) {
        sharedBrowserEpoch += 1;
        if (sharedMcp) sharedMcp.onBrowserEpoch(sharedBrowserEpoch).catch(() => {});
      }
    }
  }
});

const authorized = createAuthorizer({
  getBridgeToken: () => configStore.loadSecrets().bridgeToken,
  bridgeTokenHeader: 'x-remote-browser-bridge-token',
  getInternalSecret: () => process.env.LWT_INTERNAL_SECRET || ''
});

function currentEndpoints() {
  const config = configStore.loadConfig();
  return sidecar.getEndpoints(config);
}

const webProxy = createWebProxy({
  getPort: () => {
    if (sidecarState !== 'running' && sidecarState !== 'external') return 0;
    return currentEndpoints().webPort;
  },
  authorized,
  ensureRunning: () => sidecar.ensureRunning(configStore.loadConfig()),
  recover: () => sidecar.recover(configStore.loadConfig()),
  getLockState: () => controlLock.describe(),
  onTouch: () => sidecar.touchActivity(configStore.loadConfig())
});

const cdpProxy = createCdpProxy({
  getUpstreamPort: () => {
    if (sidecarState !== 'running' && sidecarState !== 'external') return 0;
    return currentEndpoints().cdpPort;
  },
  listenPort: CDP_PORT,
  controlLock,
  ensureRunning: () => sidecar.ensureRunning(configStore.loadConfig()),
  recover: () => sidecar.recover(configStore.loadConfig()),
  onTouch: () => sidecar.touchActivity(configStore.loadConfig())
});

async function wakeBrowserForMcp() {
  const cfg = configStore.loadConfig();
  const result = await sidecar.ensureRunning(cfg);
  const endpoints = sidecar.getEndpoints(cfg);
  const cdpPort = Number(endpoints && endpoints.cdpPort) || 0;
  if (!cdpPort) throw new Error('Browser sidecar CDP endpoint unavailable');
  const ready = cfg.mode === 'external'
    ? (await cdpJsonRequest(cdpPort, 'GET', '/json/version').then((r) => r.statusCode >= 200 && r.statusCode < 300).catch(() => false))
    : result && result.cdpReady !== false;
  if (!ready) throw new Error('Browser sidecar CDP is not ready');
  return { cdpEndpoint: `http://127.0.0.1:${cdpPort}`, epoch: sharedBrowserEpoch };
}

sharedMcp = createSharedPlaywrightMcp({
  configStore,
  controlLock,
  volumeDir: configStore.getVolumeDir(),
  wakeBrowser: wakeBrowserForMcp,
  onActivity: () => sidecar.touchActivity(configStore.loadConfig()),
  log: (message) => console.log(`[remote-browser-mcp] ${message}`)
});

function redirectToWebConsole(res) {
  res.writeHead(302, { Location: `${MOUNT}/?autoconnect=1&resize=scale`, 'Cache-Control': 'no-store' });
  res.end();
}

async function statusPayload() {
  const config = configStore.loadConfig();
  let sidecarInfo;
  try {
    sidecarInfo = await sidecar.status(config);
  } catch (err) {
    sidecarInfo = {
      ok: false,
      state: sidecarState,
      error: err && err.message ? err.message : String(err)
    };
  }
  return {
    ok: true,
    bridge: { version: '1.0.0', pid: process.pid, port: PORT, cdpPort: CDP_PORT, host: HOST },
    sidecar: sidecarInfo,
    lock: controlLock.describe(),
    sharedMcp: sharedMcp.status(),
    endpoints: {
      webUrl: `${MOUNT}/?autoconnect=1&resize=scale`,
      cdpEndpoint: `http://127.0.0.1:${CDP_PORT}`
    },
    config
  };
}

function serveUi(res) {
  let html;
  try {
    html = fs.readFileSync(UI_INDEX_PATH, 'utf8');
  } catch {
    json(res, 404, { ok: false, error: 'ui/index.html not found' });
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store'
  });
  res.end(html);
}

const routes = {
  'GET /health': (_req, res) => json(res, 200, {
    ok: true,
    service: 'remote-browser-bridge',
    version: '1.0.0',
    uptimeSeconds: Math.round(process.uptime())
  }),

  'GET /status': async (_req, res) => json(res, 200, await statusPayload()),

  'GET /config': (_req, res) => {
    const config = configStore.loadConfig();
    const secrets = configStore.loadSecrets();
    json(res, 200, { ok: true, ...configStore.publicView(config, secrets) });
  },

  'PUT /config': async (req, res) => {
    const body = await readBody(req, MAX_BODY_BYTES);
    const patch = body && typeof body.config === 'object' ? body.config : body;
    const previous = configStore.loadConfig();
    const config = configStore.sanitizeConfig({...previous, ...patch});
    let sharedMcpState;
    try {
      sharedMcpState = await sharedMcp.applyConfig(config);
      configStore.saveConfig(config);
    } catch (error) {
      await sharedMcp.applyConfig(previous);
      throw error;
    }
    json(res, 200, { ok: true, ...configStore.publicView(config, configStore.loadSecrets()), sharedMcp: sharedMcpState });
  },

  'POST /start': async (_req, res) => {
    const config = configStore.loadConfig();
    const result = await sidecar.start(config);
    json(res, result.ok === false ? 409 : 200, {
      ok: result.ok !== false,
      ...result,
      sidecar: await sidecar.status(config)
    });
  },

  'POST /stop': async (_req, res) => {
    const config = configStore.loadConfig();
    const result = await sidecar.stop(config);
    json(res, 200, {
      ok: result.ok !== false,
      ...result,
      sidecar: await sidecar.status(config)
    });
  },

  'POST /restart': async (_req, res) => {
    const config = configStore.loadConfig();
    const result = await sidecar.restart(config);
    json(res, result.ok === false ? 409 : 200, {
      ok: result.ok !== false,
      ...result,
      sidecar: await sidecar.status(config)
    });
  },

  'POST /open': async (req, res) => {
    const body = await readBody(req, MAX_BODY_BYTES);
    const targetUrl = validateTargetUrl(body && body.url);
    if (!targetUrl) {
      json(res, 400, { ok: false, error: 'invalid url: http or https URL required' });
      return;
    }
    const cfg = applyOpenOverrides(configStore.loadConfig(), body);
    await sidecar.ensureRunning(cfg);
    const endpoints = sidecar.getEndpoints(cfg);
    const cdpPort = Number(endpoints && endpoints.cdpPort);
    if (!cdpPort) {
      json(res, 503, { ok: false, error: 'Browser sidecar CDP endpoint unavailable' });
      return;
    }
    const target = await openViaCdp(cdpPort, targetUrl);
    sidecar.touchActivity(cfg);
    json(res, 200, {
      ok: true,
      webUrl: CONSOLE_WEB_URL,
      targetId: target.id || target.targetId || null
    });
  },

  'DELETE /profile': async (req, res) => {
    const subdir = parseProfileSubdirQuery(req.url);
    if (!isSafeProfileSubdir(subdir)) {
      json(res, 400, { ok: false, error: 'invalid profile subdir' });
      return;
    }
    const config = configStore.loadConfig();
    const result = await sidecar.removeProfileSubdir(subdir, config);
    json(res, result.ok === false ? 409 : 200, result);
  },

  'GET /lock': (_req, res) => {
    const lock = controlLock.describe();
    json(res, 200, { ok: true, lock, state: lock.state });
  },

  'POST /lock': async (req, res) => {
    const body = await readBody(req, MAX_BODY_BYTES);
    const action = body && typeof body.action === 'string' ? body.action.trim().toLowerCase() : '';
    const owner = body && typeof body.owner === 'string' && body.owner.trim()
      ? body.owner.trim().slice(0, 64)
      : undefined;

    let result;
    if (action === 'takeover') {
      await sharedMcp.enterHuman();
      cdpProxy.disconnectAgentConnections();
      result = controlLock.takeoverHuman(owner || 'human');
    } else if (action === 'handback' || action === 'release') {
      result = controlLock.handback(body && body.targetState ? body.targetState : 'IDLE');
      sharedMcp.leaveHuman();
    } else if (action === 'agent') {
      result = controlLock.acquireAgent(owner || 'agent');
    } else {
      json(res, 400, { ok: false, error: `unknown lock action: ${action || '(empty)'}` });
      return;
    }

    if (result.ok === false) {
      json(res, result.status || 423, { ...result, lock: controlLock.describe() });
      return;
    }
    sidecar.touchActivity(configStore.loadConfig());
    json(res, 200, { ...result, state: result.lock && result.lock.state });
  },

  'GET /ui': (_req, res) => serveUi(res),

  'GET /ui/index.html': (_req, res) => serveUi(res),

  'GET /shared-mcp/status': (_req, res) => json(res, 200, { ok: true, ...sharedMcp.status() }),

  'GET /shared-mcp/credentials': (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const creds = sharedMcp.getCredentials();
    if (!creds) {
      json(res, 409, { ok: false, error: 'shared MCP disabled, token unavailable or expired' });
      return;
    }
    json(res, 200, { ok: true, ...creds });
  },

  'POST /shared-mcp/token/rotate': async (_req, res) => {
    const result = await sharedMcp.rotateToken();
    json(res, 200, { ok: true, ...result });
  },

  'POST /shared-mcp/token/revoke': async (_req, res) => {
    const result = await sharedMcp.revokeToken();
    json(res, 200, { ok: true, ...result });
  }
};

function resolveRoute(method, urlPath) {
  if (isWebPath(urlPath)) return webProxy.handle;
  if ((method === 'GET' || method === 'HEAD') && (urlPath === '/' || urlPath === '')) {
    return (_req, res) => redirectToWebConsole(res);
  }
  const exact = `${method} ${urlPath}`;
  return routes[exact] || null;
}

const { server } = createBridgeServer({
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
  webProxy.handleUpgrade(req, socket, head).catch(() => socket.destroy());
});

let started = false;

async function start() {
  if (started) return { port: PORT, cdpPort: CDP_PORT };
  started = true;

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(PORT, HOST, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  console.log(`[remote-browser-bridge] listening on http://${HOST}:${PORT}`);

  try {
    const bound = await cdpProxy.listen(CDP_PORT);
    console.log(`[remote-browser-bridge] CDP proxy listening on http://${HOST}:${bound}`);
  } catch (err) {
    console.log(`[remote-browser-bridge] CDP proxy listen failed: ${err && err.message}`);
  }

  try {
    await sharedMcp.applyConfig(configStore.loadConfig());
  } catch (err) {
    console.log(`[remote-browser-mcp] apply config failed: ${err && err.message}`);
  }

  try {
    const config = configStore.loadConfig();
    if (config.autoStartBrowser) {
      sidecar.start(config).catch((err) => {
        console.log(`[remote-browser-bridge] auto-start failed: ${err && err.message}`);
      });
    } else if (config.mode === 'managed') {
      // Adopt an already-running Sidecar after bridge restart so its idle-sleep timer is armed.
      sidecar.status(config).then((st) => {
        if (st && st.running) {
          sidecarState = 'running';
          sidecar.touchActivity(config);
          if (st.cdpReady === false) {
            console.log(`[remote-browser-bridge] adopted running sidecar '${st.containerName}' with CDP NOT ready; next request will auto-recover`);
          } else {
            console.log(`[remote-browser-bridge] adopted running sidecar '${st.containerName}', CDP ready, idle timer armed (${config.idleTimeoutMinutes}m)`);
          }
        }
      }).catch(() => { /* best effort */ });
    }
  } catch (err) {
    console.log(`[remote-browser-bridge] config load failed: ${err && err.message}`);
  }

  return { port: PORT, cdpPort: CDP_PORT };
}

async function shutdown(signal) {
  console.log(`[remote-browser-bridge] received ${signal || 'shutdown'}, shutting down`);
  try { sidecar.dispose(); } catch { /* best effort */ }
  await Promise.all([
    sharedMcp.close().catch(() => {}),
    cdpProxy.close().catch(() => {}),
    new Promise((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') {
        try { server.closeAllConnections(); } catch { /* best effort */ }
      }
    })
  ]);
  process.exit(0);
}

if (require.main === module) {
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => { shutdown(signal).catch(() => process.exit(0)); });
  }
  start().catch((err) => {
    console.log(`[remote-browser-bridge] startup failed: ${err && err.message}`);
    process.exit(1);
  });
}

module.exports = {
  server,
  cdpProxy,
  sidecar,
  controlLock,
  webProxy,
  sharedMcp,
  start,
  shutdown,
  validateTargetUrl,
  applyOpenOverrides,
  parseProfileSubdirQuery,
  openViaCdp
};
