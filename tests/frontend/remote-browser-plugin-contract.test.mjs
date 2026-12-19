import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PLUGIN_DIR = path.join(ROOT, 'plugins', 'remote-browser');
const PREFIX = '/plugins/remote-browser';
// Ensure inherited Paseo/LWT session env does not leak into contract assertions.
delete process.env.LWT_INGRESS_PREFIX;

const lib = (name) => require(path.join(PLUGIN_DIR, 'lib', name));

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

function closeServer(server) {
  server.close();
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
}

function requestUpgrade(url, headers) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, {
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version': '13',
        ...headers
      },
      timeout: 3000
    }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('WebSocket handshake timed out')));
  });
}

function acceptKey(req) {
  return createHash('sha1')
    .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64');
}

test('RB-01: manifest and boot contract declare a gated subpath proxy without exposing CDP', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'plugin.json'), 'utf8'));
  assert.equal(manifest.manifestVersion, 3);
  assert.equal(manifest.id, 'remote-browser');
  assert.equal(manifest.profile, 'Resident');
  assert.equal(manifest.entrypoint, 'hooks/boot.sh');
  assert.equal(manifest.network.port, 18091);

  const extraPorts = Object.fromEntries(
    (manifest.network.extraPorts || []).map((port) => [port.name, port.port])
  );
  assert.equal(extraPorts.web, 18092);
  assert.equal(extraPorts.cdp, 18093);

  assert.equal(manifest.ingress.enabled, true);
  assert.equal(manifest.ingress.controlPlane.auth, 'platform_session');

  const routes = manifest.ingress.routes || [];
  assert.ok(routes.length >= 1, 'at least one ingress route is required');
  for (const route of routes) {
    assert.equal(route.transport.mode, 'subpath_proxy');
    assert.equal(route.security.auth, 'platform_session');
    assert.notEqual(route.purpose, 'cdp');
  }
  const serializedRoutes = JSON.stringify(routes);
  assert.equal(serializedRoutes.includes('18093'), false, 'CDP must not be routed through ingress');
  assert.equal(/cdp/i.test(serializedRoutes), false, 'CDP must not be routed through ingress');

  const boot = fs.readFileSync(path.join(PLUGIN_DIR, 'hooks', 'boot.sh'), 'utf8');
  assert.ok(boot.length > 0);
  assert.equal(boot.includes('\r'), false, 'hooks/boot.sh must stay LF-only');

  const uiPath = path.join(PLUGIN_DIR, 'ui', 'index.html');
  assert.equal(fs.existsSync(uiPath), true);
  assert.ok(fs.statSync(uiPath).size > 0);

  const dockerfilePath = path.join(PLUGIN_DIR, 'docker', 'Dockerfile');
  assert.equal(fs.existsSync(dockerfilePath), true);
  const dockerfile = fs.readFileSync(dockerfilePath, 'utf8');
  assert.equal(dockerfile.includes('\r'), false, 'docker/Dockerfile must stay LF-only');
  assert.match(dockerfile, /debian:bookworm-slim|node:22-slim|ubuntu:24\.04/);
  assert.equal(dockerfile.includes('0.0.0.0'), false, 'sidecar must never bind 0.0.0.0');
});

test('RB-02: subpath web proxy forwards deep links, rewrites assets, and gates WebSocket upgrades', { timeout: 15000 }, async (t) => {
  const { createWebProxy, MOUNT } = lib('web-proxy.js');
  assert.equal(MOUNT, `${PREFIX}/web`);

  const upstreamPaths = [];
  const upgrades = [];

  const upstream = http.createServer((req, res) => {
    upstreamPaths.push(req.url);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      '<!doctype html><html><head>'
      + '<link rel="stylesheet" href="/app/styles/main.css">'
      + '<script src="/core/rfb.js"></script>'
      + '</head><body class="noVNC_loading">noVNC</body></html>'
    );
  });
  upstream.on('upgrade', (req, socket) => {
    upgrades.push({ url: req.url, host: req.headers.host, origin: req.headers.origin });
    socket.end(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Connection: Upgrade\r\n'
      + 'Upgrade: websocket\r\n'
      + `Sec-WebSocket-Accept: ${acceptKey(req)}\r\n\r\n`
    );
  });

  const proxy = createWebProxy({
    getPort: () => upstream.address().port,
    authorized: (req) => req.headers.cookie === 'mock_session=valid'
  });

  const ingress = http.createServer((req, res) => {
    req.url = req.url.slice(PREFIX.length);
    proxy.handle(req, res);
  });
  ingress.on('upgrade', (req, socket, head) => {
    req.url = req.url.slice(PREFIX.length);
    proxy.handleUpgrade(req, socket, head).catch(() => socket.destroy());
  });

  const upstreamPort = await listen(upstream);
  const ingressPort = await listen(ingress);
  t.after(() => {
    closeServer(upstream);
    closeServer(ingress);
  });

  const base = `http://127.0.0.1:${ingressPort}`;

  const page = await fetch(`${base}${PREFIX}/web/vnc.html?autoconnect=1`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.deepEqual(upstreamPaths, ['/vnc.html?autoconnect=1']);
  assert.ok(html.includes(`<script src="${MOUNT}/__lwt_shim.js"></script>`), 'LWT shim must be injected');
  assert.ok(html.includes(`href="${MOUNT}/app/styles/main.css"`), 'root-relative CSS must be mounted');
  assert.ok(html.includes(`src="${MOUNT}/core/rfb.js"`), 'root-relative JS must be mounted');

  // Unauthorized upgrade: rejected before any upstream connection.
  assert.equal(await requestUpgrade(`${base}${PREFIX}/web/websockify`), 401);
  assert.equal(upgrades.length, 0);

  // Cross-origin upgrade with a valid session: rejected.
  assert.equal(await requestUpgrade(`${base}${PREFIX}/web/websockify`, {
    Cookie: 'mock_session=valid',
    Origin: 'https://evil.example.com',
    'Sec-Fetch-Site': 'cross-site'
  }), 403);
  assert.equal(upgrades.length, 0);

  // Same-origin upgrade with a valid session: tunnels to the stripped path.
  assert.equal(await requestUpgrade(`${base}${PREFIX}/web/websockify`, {
    Cookie: 'mock_session=valid',
    Origin: base,
    'Sec-Fetch-Site': 'same-origin'
  }), 101);

  const authority = `127.0.0.1:${upstreamPort}`;
  assert.deepEqual(upgrades, [{
    url: '/websockify',
    host: authority,
    origin: `http://${authority}`
  }]);
});

test('RB-03: CDP proxy normalises Host, rewrites debugger URLs, and honours the control lock', { timeout: 15000 }, async (t) => {
  const { createCdpProxy } = lib('cdp-proxy.js');
  const { ControlLock } = lib('control-lock.js');

  const requests = [];
  const upgrades = [];
  let upstreamPort = 0;

  const upstream = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, host: req.headers.host });
    const payloadFor = () => {
      if (req.url === '/json/version') {
        return {
          'Browser': 'Chrome/000.0.0.0',
          'webSocketDebuggerUrl': `ws://127.0.0.1:${upstreamPort}/devtools/browser/abc`
        };
      }
      if (req.url === '/json/list') {
        return [{
          id: 'page-1',
          webSocketDebuggerUrl: `ws://localhost:${upstreamPort}/devtools/page/1`
        }];
      }
      return { id: 'new-target', webSocketDebuggerUrl: `ws://127.0.0.1:${upstreamPort}/devtools/page/new` };
    };
    const body = JSON.stringify(payloadFor());
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body)
    });
    res.end(body);
  });
  upstream.on('upgrade', (req, socket) => {
    upgrades.push({ url: req.url, host: req.headers.host, origin: req.headers.origin });
    socket.end(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Connection: Upgrade\r\n'
      + 'Upgrade: websocket\r\n'
      + `Sec-WebSocket-Accept: ${acceptKey(req)}\r\n\r\n`
    );
  });

  upstreamPort = await listen(upstream);
  t.after(() => {
    closeServer(upstream);
  });

  const controlLock = new ControlLock();
  const proxy = createCdpProxy({
    getUpstreamPort: () => upstreamPort,
    listenPort: 0,
    controlLock
  });
  const proxyPort = await proxy.listen(0);
  t.after(async () => {
    await proxy.close().catch(() => {});
  });

  const base = `http://127.0.0.1:${proxyPort}`;
  const upstreamAuthority = `127.0.0.1:${upstreamPort}`;

  const version = await fetch(`${base}/json/version`);
  assert.equal(version.status, 200);
  const versionJson = await version.json();
  assert.equal(versionJson.webSocketDebuggerUrl, `ws://127.0.0.1:${proxyPort}/devtools/browser/abc`);

  const list = await fetch(`${base}/json/list`);
  assert.equal(list.status, 200);
  const listJson = await list.json();
  assert.equal(listJson[0].webSocketDebuggerUrl, `ws://127.0.0.1:${proxyPort}/devtools/page/1`);

  const versionRequest = requests.find((entry) => entry.url === '/json/version');
  assert.ok(versionRequest, 'upstream must receive /json/version');
  assert.equal(versionRequest.host, upstreamAuthority, 'Host must be normalised to loopback upstream');
  assert.equal(requests.some((entry) => entry.url === '/json/list' && entry.host !== upstreamAuthority), false);

  const cdpUpgrade = () => requestUpgrade(`${base}/devtools/browser/abc`, { Origin: base });

  assert.equal(controlLock.describe().state, 'IDLE');
  assert.equal(await cdpUpgrade(), 101);
  assert.equal(controlLock.describe().state, 'AGENT', 'an IDLE CDP upgrade auto-acquires AGENT');
  assert.deepEqual(upgrades[0], {
    url: '/devtools/browser/abc',
    host: upstreamAuthority,
    origin: `http://${upstreamAuthority}`
  });

  controlLock.takeoverHuman('user');
  assert.equal(controlLock.describe().state, 'HUMAN');

  const blockedNew = await fetch(`${base}/json/new`);
  assert.equal(blockedNew.status, 423);
  assert.equal(await cdpUpgrade(), 423);

  const stillReadable = await fetch(`${base}/json/version`);
  assert.equal(stillReadable.status, 200);
  assert.equal((await stillReadable.json()).webSocketDebuggerUrl, `ws://127.0.0.1:${proxyPort}/devtools/browser/abc`);

  controlLock.handback('IDLE');
  assert.equal(controlLock.describe().state, 'IDLE');
  assert.equal((await fetch(`${base}/json/list`)).status, 200);
  assert.equal(await cdpUpgrade(), 101);
  assert.equal(controlLock.describe().state, 'AGENT');
});

test('RB-04: sidecar detects the shared network namespace and builds a loopback-only container', async () => {
  const { SidecarManager, PROFILE_DATA_DIR } = lib('docker.js');
  assert.equal(PROFILE_DATA_DIR, '/data/agent-profile');

  const inspectCalls = [];
  function managerWith(networkMode) {
    const request = async (method, apiPath) => {
      inspectCalls.push({ method, apiPath });
      return {
        statusCode: 200,
        json: { Id: 'self-container-id', HostConfig: { NetworkMode: networkMode } }
      };
    };
    return new SidecarManager({ request, getConfig: () => ({}) });
  }

  const hostManager = managerWith('host');
  const hostInfo = await hostManager.detectNetworkMode();
  assert.equal(hostInfo.networkMode, 'host');
  assert.equal(hostInfo.mode, 'host');
  assert.equal(inspectCalls[0].method, 'GET');
  assert.match(inspectCalls[0].apiPath, /^\/containers\/.+\/json$/);

  const bridgeManager = managerWith('bridge');
  const bridgeInfo = await bridgeManager.detectNetworkMode();
  assert.equal(bridgeInfo.networkMode, 'container:self-container-id');
  assert.equal(bridgeInfo.mode, 'container');

  const built = bridgeManager.buildContainerConfig({
    image: 'lwt/remote-browser-sidecar:test',
    internalCdpPort: 18095,
    internalWebPort: 18094,
    shmSizeMb: 2048,
    memoryLimitMb: 3072
  }, bridgeInfo);

  assert.equal(built.payload.Image, 'lwt/remote-browser-sidecar:test');
  assert.equal(built.payload.HostConfig.NetworkMode, 'container:self-container-id');
  assert.equal(built.payload.HostConfig.ShmSize, 2048 * 1024 * 1024);
  assert.equal(built.payload.HostConfig.Memory, 3072 * 1024 * 1024);
  assert.ok(
    built.payload.HostConfig.Binds.some((bind) => bind.endsWith(`:${PROFILE_DATA_DIR}`)),
    'profile volume must mount at /data/agent-profile'
  );

  const env = built.payload.Env;
  const extraArgs = env.find((entry) => entry.startsWith('CHROME_EXTRA_ARGS='));
  assert.ok(extraArgs, 'CHROME_EXTRA_ARGS must be set');
  assert.ok(extraArgs.includes(`--user-data-dir=${PROFILE_DATA_DIR}`));
  assert.ok(extraArgs.includes('--remote-debugging-address=127.0.0.1'));
  assert.ok(extraArgs.includes('--remote-debugging-port=18095'));
  assert.equal(extraArgs.includes('0.0.0.0'), false);

  const noProxy = env.find((entry) => entry.startsWith('NO_PROXY='));
  assert.ok(noProxy, 'NO_PROXY must be set');
  assert.ok(noProxy.split('=')[1].split(',').includes('127.0.0.1'));

  assert.equal(env.includes('CDP_PORT=18095'), true);
  assert.equal(env.includes('NOVNC_PORT=18094'), true);
});
