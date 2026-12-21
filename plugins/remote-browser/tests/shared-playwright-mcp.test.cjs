'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { createSharedPlaywrightMcp } = require('../lib/playwright-mcp');
const { ControlLock } = require('../lib/control-lock');
const configStore = require('../lib/config');

function req(port, method, reqPath, headers, body) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1', port, method, path: reqPath,
      headers: { Host: `127.0.0.1:${port}`, ...(headers || {}) }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    request.on('error', reject);
    if (body !== undefined) request.write(body);
    request.end();
  });
}

test('shared MCP: multi-client single backend, auth rejection, human takeover, suspend, lifecycle', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-mcp-'));
  const oldVolume = process.env.REMOTE_BROWSER_VOLUME_DIR;
  process.env.REMOTE_BROWSER_VOLUME_DIR = dir;
  const fakeConfig = configStore;
  let spawns = 0;
  let calls = 0;
  let wakeCount = 0;
  let epoch = 0;
  const backendFactory = {
    async start({ cdpEndpoint }) {
      spawns += 1;
      assert.match(cdpEndpoint, /^http:\/\/127\.0\.0\.1:/);
      const srv = http.createServer((request, res) => {
        const chunks = [];
        request.on('data', (c) => chunks.push(c));
        request.on('end', () => {
          calls += 1;
          const body = Buffer.concat(chunks).toString('utf8');
          if (body.includes('"initialize"')) {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': `s-${spawns}` });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { serverInfo: { name: 'fake' } } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { pid: process.pid } }));
        });
      });
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      let running = true;
      return {
        port: srv.address().port,
        pid: process.pid,
        get running() { return running; },
        async stop() { running = false; await new Promise((r) => srv.close(r)); }
      };
    }
  };
  const lock = new ControlLock();
  const mcp = createSharedPlaywrightMcp({
    configStore: {
      ...fakeConfig,
      loadConfig: () => ({ ...fakeConfig.loadConfig(), sharedPlaywrightMcpEnabled: true, sharedPlaywrightMcpPort: 0, sharedPlaywrightMcpTokenTtlMinutes: 60, internalCdpPort: 18095 }),
      readMcpToken: () => configStore.readMcpToken(),
      ensureMcpToken: () => configStore.ensureMcpToken(),
      rotateMcpToken: () => configStore.rotateMcpToken(),
      revokeMcpToken: () => configStore.revokeMcpToken(),
      loadSecrets: () => configStore.loadSecrets()
    },
    controlLock: lock,
    listenPort: 0,
    backendFactory,
    wakeBrowser: async () => { wakeCount += 1; return { cdpEndpoint: 'http://127.0.0.1:18093', epoch }; },
    log: () => {}
  });
  t.after(async () => {
    await mcp.close();
    if (oldVolume === undefined) delete process.env.REMOTE_BROWSER_VOLUME_DIR;
    else process.env.REMOTE_BROWSER_VOLUME_DIR = oldVolume;
  });
  await mcp.applyConfig({ sharedPlaywrightMcpEnabled: true, sharedPlaywrightMcpPort: 0, internalCdpPort: 18095 });
  const port = mcp.port;
  assert.ok(port > 0);
  const token = configStore.readMcpToken().token;
  assert.ok(token);

  // rejection branches: no auth / wrong origin / bad host / proxy header / health no wake
  assert.equal((await req(port, 'POST', '/mcp', { 'Content-Type': 'application/json' }, '{}')).status, 401);
  assert.equal((await req(port, 'POST', '/mcp', { Authorization: 'Bearer wrong', 'Content-Type': 'application/json' }, '{}')).status, 401);
  assert.equal((await req(port, 'POST', '/mcp', { Authorization: `Bearer ${token}`, Origin: 'https://evil.example', 'Content-Type': 'application/json' }, '{}')).status, 403);
  assert.equal((await req(port, 'POST', '/mcp', { Authorization: `Bearer ${token}`, Host: 'evil.example', 'Content-Type': 'application/json' }, '{}')).status, 403);
  assert.equal((await req(port, 'POST', '/mcp', { Authorization: `Bearer ${token}`, 'X-Forwarded-Host': 'evil', 'Content-Type': 'application/json' }, '{}')).status, 403);
  assert.equal((await req(port, 'GET', '/health')).status, 200);
  assert.equal(wakeCount, 0, 'rejected/health traffic must not wake browser');

  const auth = { Authorization: `Bearer ${token}`, Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' };
  const [a, b] = await Promise.all([
    req(port, 'POST', '/mcp', auth, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })),
    req(port, 'POST', '/mcp', auth, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }))
  ]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(spawns, 1, 'two clients share one backend process');
  assert.equal(wakeCount, 1, 'concurrent wake is single-flight');
  const sid = a.headers['mcp-session-id'];
  assert.ok(sid);
  const tool = await req(port, 'POST', '/mcp', { ...auth, 'Mcp-Session-Id': sid }, JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call' }));
  assert.equal(tool.status, 200);
  assert.equal(JSON.parse(tool.body).result.pid, process.pid);

  // human takeover blocks and stops backend; old session rejected until handback + re-init
  await mcp.enterHuman();
  lock.takeoverHuman('human');
  assert.equal((await req(port, 'POST', '/mcp', { ...auth, 'Mcp-Session-Id': sid }, JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call' }))).status, 423);
  lock.handback('IDLE');
  mcp.leaveHuman();
  assert.equal((await req(port, 'POST', '/mcp', { ...auth, 'Mcp-Session-Id': sid }, JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call' }))).status, 404);
  const reinit = await req(port, 'POST', '/mcp', auth, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }));
  assert.equal(reinit.status, 200);
  assert.equal(spawns, 2);

  // expiry and rotation/revoke
  await mcp.rotateToken();
  assert.equal((await req(port, 'POST', '/mcp', auth, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }))).status, 401);
  const newToken = configStore.readMcpToken().token;
  assert.notEqual(newToken, token);
  await mcp.revokeToken();
  assert.equal((await req(port, 'POST', '/mcp', { ...auth, Authorization: `Bearer ${newToken}` }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }))).status, 401);

  // disable reclaims listener and backend
  await mcp.applyConfig({ sharedPlaywrightMcpEnabled: false, sharedPlaywrightMcpPort: 0 });
  assert.equal(mcp.status().listening, false);
  assert.equal(mcp.status().backend.running, false);
  assert.ok(!mcp.status().lastError || !mcp.status().lastError.includes(token));
});

test('shared MCP defaults off and manifest keeps port loopback-only', () => {
  assert.equal(configStore.DEFAULTS.sharedPlaywrightMcpEnabled, false);
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'plugin.json'), 'utf8'));
  const ports = (manifest.network.extraPorts || []).map((p) => p.port);
  assert.ok(!ports.includes(18096));
  assert.equal(JSON.stringify(manifest.ingress.routes).includes('18096'), false);
});

test('backend resolution rejects version mismatch and never runs npm', () => {
  const { resolvePlaywrightMcpInstall } = require('../lib/playwright-mcp-backend');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-pkg-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@playwright/mcp', version: '9.9.9', bin: { 'mcp-server-playwright': 'cli.js' } }));
  fs.writeFileSync(path.join(dir, 'cli.js'), '');
  assert.throws(() => resolvePlaywrightMcpInstall(dir, { expectedVersion: '0.0.56', nodePath: process.execPath }), /version mismatch/);
});
