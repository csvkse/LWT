'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');

const PLUGIN_DIR = path.resolve(__dirname, '..');
const { createCdpProxy, pathOnly, isMutatingHttpPath } = require('../lib/cdp-proxy');
const { createWebProxy } = require('../lib/web-proxy');
const { ControlLock } = require('../lib/control-lock');
const { SidecarManager } = require('../lib/docker');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function httpGet(port, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: reqPath }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('pathOnly strips trailing slashes so /json/version/ and /json/new/ are handled correctly', () => {
  assert.equal(pathOnly('/json/version/'), '/json/version');
  assert.equal(pathOnly('/json/version/?foo=1'), '/json/version');
  assert.equal(pathOnly('/json/new/?https://example.com'), '/json/new');
  assert.equal(pathOnly('/'), '/');
  assert.equal(isMutatingHttpPath(pathOnly('/json/new/')), true);
});

test('cdp-proxy rewrites webSocketDebuggerUrl on /json/version/ with trailing slash', async () => {
  const upstream = http.createServer((req, res) => {
    const port = upstream.address().port;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      Browser: 'Chrome/156',
      webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/abc`
    }));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upstreamPort = upstream.address().port;

  const proxy = createCdpProxy({
    getUpstreamPort: () => upstreamPort,
    listenPort: 0
  });
  const listenPort = await proxy.listen(0);
  try {
    const res = await httpGet(listenPort, '/json/version/');
    assert.equal(res.status, 200);
    const json = JSON.parse(res.body);
    assert.equal(json.webSocketDebuggerUrl, `ws://127.0.0.1:${listenPort}/devtools/browser/abc`);
  } finally {
    await proxy.close();
    await new Promise((r) => upstream.close(r));
  }
});

test('cdp-proxy blocks /json/new/ with trailing slash when HUMAN lock is active', async () => {
  const lock = new ControlLock('HUMAN', 'human');
  const proxy = createCdpProxy({
    getUpstreamPort: () => 19999,
    controlLock: lock,
    listenPort: 0
  });
  const listenPort = await proxy.listen(0);
  try {
    const res = await httpGet(listenPort, '/json/new/?https://example.com');
    assert.equal(res.status, 423);
  } finally {
    await proxy.close();
  }
});

test('cdp-proxy recovers and retries once on ECONNREFUSED for HTTP requests', async () => {
  const deadPort = await freePort();
  let currentPort = deadPort;
  let recoverCalls = 0;

  const upstream = http.createServer((_req, res) => {
    const port = upstream.address().port;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/ok` }));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const livePort = upstream.address().port;

  const proxy = createCdpProxy({
    getUpstreamPort: () => currentPort,
    recover: async () => {
      recoverCalls += 1;
      currentPort = livePort;
      return { ok: true };
    },
    listenPort: 0
  });
  const listenPort = await proxy.listen(0);
  try {
    const res = await httpGet(listenPort, '/json/version/');
    assert.equal(res.status, 200);
    assert.equal(recoverCalls, 1);
    const json = JSON.parse(res.body);
    assert.equal(json.webSocketDebuggerUrl, `ws://127.0.0.1:${listenPort}/devtools/browser/ok`);
  } finally {
    await proxy.close();
    await new Promise((r) => upstream.close(r));
  }
});

test('cdp-proxy retries at most once when upstream stays unreachable', async () => {
  const deadPort = await freePort();
  let recoverCalls = 0;
  const proxy = createCdpProxy({
    getUpstreamPort: () => deadPort,
    recover: async () => {
      recoverCalls += 1;
      return { ok: false };
    },
    listenPort: 0
  });
  const listenPort = await proxy.listen(0);
  try {
    const res = await httpGet(listenPort, '/json/version/');
    assert.equal(res.status, 502);
    assert.equal(recoverCalls, 1);
  } finally {
    await proxy.close();
  }
});

test('cdp-proxy recovers and retries once on ECONNREFUSED for WebSocket upgrades', async () => {
  const deadPort = await freePort();
  let currentPort = deadPort;
  let recoverCalls = 0;

  const upstream = http.createServer();
  upstream.on('upgrade', (_req, socket) => {
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n\r\n'
    );
    socket.end();
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const livePort = upstream.address().port;

  const proxy = createCdpProxy({
    getUpstreamPort: () => currentPort,
    recover: async () => {
      recoverCalls += 1;
      currentPort = livePort;
      return { ok: true };
    },
    listenPort: 0
  });
  const listenPort = await proxy.listen(0);
  try {
    const statusLine = await new Promise((resolve, reject) => {
      const sock = net.connect(listenPort, '127.0.0.1', () => {
        sock.write(
          'GET /devtools/browser/abc HTTP/1.1\r\n'
          + `Host: 127.0.0.1:${listenPort}\r\n`
          + 'Upgrade: websocket\r\n'
          + 'Connection: Upgrade\r\n'
          + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n'
          + 'Sec-WebSocket-Version: 13\r\n\r\n'
        );
      });
      let data = '';
      sock.on('data', (d) => {
        data += d.toString('utf8');
        if (data.includes('\r\n')) {
          sock.destroy();
          resolve(data.split('\r\n')[0]);
        }
      });
      sock.on('error', reject);
    });
    assert.match(statusLine, /^HTTP\/1\.1 101 /);
    assert.equal(recoverCalls, 1);
  } finally {
    await proxy.close();
    await new Promise((r) => upstream.close(r));
  }
});

test('web-proxy recovers and retries once on ECONNREFUSED for GET requests', async () => {
  const deadPort = await freePort();
  let currentPort = deadPort;
  let recoverCalls = 0;

  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('novnc-ok');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const livePort = upstream.address().port;

  const wp = createWebProxy({
    getPort: () => currentPort,
    recover: async () => {
      recoverCalls += 1;
      currentPort = livePort;
      return { ok: true };
    }
  });
  const srv = http.createServer((req, res) => { wp.handle(req, res); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const res = await httpGet(srv.address().port, '/web/vnc.html');
    assert.equal(res.status, 200);
    assert.equal(res.body, 'novnc-ok');
    assert.equal(recoverCalls, 1);
  } finally {
    await new Promise((r) => srv.close(r));
    await new Promise((r) => upstream.close(r));
  }
});

test('SidecarManager.start detects image ID drift, stops gracefully, clears locks and waits for CDP', async () => {
  const calls = [];
  let created = false;
  let running = false;

  const mgr = new SidecarManager({
    config: { containerName: 'c-side', image: 'lwt-remote-browser:local', profileVolume: 'v-side' },
    probeCdp: async () => running,
    cdpReadyTimeoutMs: 500,
    cdpPollIntervalMs: 10,
    request: async (method, apiPath, body) => {
      calls.push({ method, apiPath, body });
      if (method === 'GET' && apiPath.startsWith('/containers/') && apiPath.endsWith('/json')) {
        if (apiPath.includes('c-side')) {
          if (!created) {
            return {
              statusCode: 200,
              json: {
                Id: 'old-side',
                Image: 'sha256:old-image',
                Config: { Image: 'lwt-remote-browser:local' },
                HostConfig: { NetworkMode: 'container:self123' },
                State: { Running: true, Status: 'running' }
              }
            };
          }
          return {
            statusCode: 200,
            json: {
              Id: 'new-side',
              Image: 'sha256:new-image',
              Config: { Image: 'lwt-remote-browser:local' },
              HostConfig: { NetworkMode: 'container:self123' },
              State: { Running: running, Status: running ? 'running' : 'created' }
            }
          };
        }
        return { statusCode: 200, json: { Id: 'self123', HostConfig: { NetworkMode: 'bridge' } } };
      }
      if (method === 'GET' && apiPath === '/images/lwt-remote-browser%3Alocal/json') {
        return { statusCode: 200, json: { Id: 'sha256:new-image' } };
      }
      if (method === 'POST' && apiPath === '/volumes/create') return { statusCode: 201, json: {} };
      if (method === 'POST' && apiPath === '/containers/c-side/stop?t=5') {
        running = false;
        return { statusCode: 204, json: null };
      }
      if (method === 'DELETE' && apiPath === '/containers/c-side?force=1') {
        created = true;
        return { statusCode: 204, json: null };
      }
      if (method === 'POST' && apiPath === '/containers/create?name=c-side') {
        return { statusCode: 201, json: { Id: 'new-side' } };
      }
      if (method === 'POST' && apiPath === '/containers/create') {
        return { statusCode: 201, json: { Id: 'lock-gc-1' } };
      }
      if (method === 'POST' && apiPath === '/containers/lock-gc-1/start') return { statusCode: 204, json: null };
      if (method === 'POST' && apiPath === '/containers/lock-gc-1/wait') return { statusCode: 200, json: { StatusCode: 0 } };
      if (method === 'DELETE' && apiPath === '/containers/lock-gc-1?force=1') return { statusCode: 204, json: null };
      if (method === 'POST' && apiPath === '/containers/c-side/start') {
        running = true;
        return { statusCode: 204, json: null };
      }
      return { statusCode: 404, json: { message: 'unexpected ' + method + ' ' + apiPath } };
    }
  });

  const res = await mgr.start();
  assert.equal(res.ok, true);
  assert.equal(res.cdpReady, true);

  const stopIdx = calls.findIndex((c) => c.method === 'POST' && c.apiPath === '/containers/c-side/stop?t=5');
  const deleteIdx = calls.findIndex((c) => c.method === 'DELETE' && c.apiPath === '/containers/c-side?force=1');
  const lockGcIdx = calls.findIndex((c) => c.method === 'POST' && c.apiPath === '/containers/create' && c.body?.Labels?.['lwt.role'] === 'browser-lock-gc');
  const startIdx = calls.findIndex((c) => c.method === 'POST' && c.apiPath === '/containers/c-side/start');

  assert.ok(stopIdx >= 0 && stopIdx < deleteIdx, 'expected graceful stop before force delete');
  assert.ok(lockGcIdx > deleteIdx && lockGcIdx < startIdx, 'expected stale lock cleanup before start');
});

test('SidecarManager.recover heals running container whose CDP is refused and enforces cooldown on failure', async () => {
  let cdpHealthy = false;
  let running = true;
  let stopCount = 0;
  let lockGcCount = 0;

  const mgr = new SidecarManager({
    config: { containerName: 'c-wedged', image: 'lwt-remote-browser:local', profileVolume: 'v-wedged' },
    probeCdp: async () => cdpHealthy,
    cdpReadyTimeoutMs: 200,
    cdpPollIntervalMs: 10,
    recoverCooldownMs: 5000,
    request: async (method, apiPath, body) => {
      if (method === 'GET' && apiPath.includes('c-wedged/json')) {
        return {
          statusCode: 200,
          json: {
            Id: 'wedged-id',
            Image: 'sha256:same',
            Config: { Image: 'lwt-remote-browser:local' },
            HostConfig: { NetworkMode: 'container:self123' },
            State: { Running: running, Status: running ? 'running' : 'exited' }
          }
        };
      }
      if (method === 'GET' && apiPath.endsWith('/json') && apiPath.startsWith('/containers/')) {
        return { statusCode: 200, json: { Id: 'self123', HostConfig: { NetworkMode: 'bridge' } } };
      }
      if (method === 'GET' && apiPath === '/images/lwt-remote-browser%3Alocal/json') {
        return { statusCode: 200, json: { Id: 'sha256:same' } };
      }
      if (method === 'POST' && apiPath === '/volumes/create') return { statusCode: 201, json: {} };
      if (method === 'POST' && apiPath === '/containers/c-wedged/stop?t=5') {
        stopCount += 1;
        running = false;
        return { statusCode: 204, json: null };
      }
      if (method === 'POST' && apiPath === '/containers/create' && body?.Labels?.['lwt.role'] === 'browser-lock-gc') {
        lockGcCount += 1;
        return { statusCode: 201, json: { Id: 'gc-id' } };
      }
      if (method === 'POST' && apiPath === '/containers/gc-id/start') return { statusCode: 204, json: null };
      if (method === 'POST' && apiPath === '/containers/gc-id/wait') return { statusCode: 200, json: { StatusCode: 0 } };
      if (method === 'DELETE' && apiPath === '/containers/gc-id?force=1') return { statusCode: 204, json: null };
      if (method === 'POST' && apiPath === '/containers/c-wedged/start') {
        running = true;
        cdpHealthy = true;
        return { statusCode: 204, json: null };
      }
      return { statusCode: 404, json: {} };
    }
  });

  const healed = await mgr.recover();
  assert.equal(healed.ok, true);
  assert.equal(healed.recovered, true);
  assert.equal(healed.cdpReady, true);
  assert.equal(stopCount, 1);
  assert.ok(lockGcCount >= 1);

  // Cooldown test on a separate failing manager
  let failStops = 0;
  const failingMgr = new SidecarManager({
    config: { containerName: 'c-bad', image: 'lwt-remote-browser:local', profileVolume: 'v-bad' },
    probeCdp: async () => false,
    cdpReadyTimeoutMs: 30,
    cdpPollIntervalMs: 10,
    recoverCooldownMs: 60000,
    request: async (method, apiPath) => {
      if (method === 'GET' && apiPath.includes('c-bad/json')) {
        return { statusCode: 200, json: { Id: 'bad', Image: 'sha256:s', Config: { Image: 'lwt-remote-browser:local' }, HostConfig: { NetworkMode: 'host' }, State: { Running: true, Status: 'running' } } };
      }
      if (method === 'GET' && apiPath.startsWith('/containers/') && apiPath.endsWith('/json')) {
        return { statusCode: 200, json: { Id: 'self', HostConfig: { NetworkMode: 'host' } } };
      }
      if (method === 'GET' && apiPath.startsWith('/images/')) return { statusCode: 200, json: { Id: 'sha256:s' } };
      if (method === 'POST' && apiPath === '/volumes/create') return { statusCode: 201, json: {} };
      if (method === 'POST' && apiPath.includes('/stop')) { failStops += 1; return { statusCode: 204, json: null }; }
      if (method === 'POST' && apiPath.includes('/start')) return { statusCode: 204, json: null };
      return { statusCode: 404, json: {} };
    }
  });
  const firstFail = await failingMgr.recover();
  assert.equal(firstFail.cdpReady, false);
  const secondFail = await failingMgr.recover();
  assert.equal(secondFail.cooldown, true);
  assert.equal(failStops, 1);
});

test('entrypoint.sh falls back cleanly to C.UTF-8 when requested locale is missing', () => {
  const entrypoint = fs.readFileSync(path.join(PLUGIN_DIR, 'docker', 'entrypoint.sh'), 'utf8');
  assert.match(entrypoint, /locale -a/);
  assert.match(entrypoint, /LANG="C\.UTF-8"/);
});
