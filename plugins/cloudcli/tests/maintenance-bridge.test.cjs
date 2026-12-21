'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const m = require('../lib/maintenance');
function httpJson(port, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: urlPath,
      agent: false,
      headers: {
        'x-lwt-internal-secret': 'test-internal-secret',
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        Connection: 'close'
      }
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function slowRequest(port, method, urlPath, initialBody) {
  let settle;
  const done = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  const req = http.request({
    host: '127.0.0.1',
    port,
    method,
    path: urlPath,
    agent: false,
    headers: {
      'x-lwt-internal-secret': 'test-internal-secret',
      'Content-Type': 'application/json',
      'Transfer-Encoding': 'chunked',
      Connection: 'close'
    }
  }, (res) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      settle.resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null });
    });
  });
  req.on('error', settle.reject);
  req.flushHeaders();
  req.write(initialBody);
  return { end: (rest) => { req.end(rest); return done; } };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('real bridge routes and maintenance endpoints exclude each other during async body reads', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-cloudcli-bridge-'));
  const volumeDir = path.join(tmp, 'volumes', 'cloudcli');
  const backupRoot = path.join(tmp, 'cloudcli-backups');
  const pluginsRoot = path.join(tmp, 'plugins');
  fs.mkdirSync(volumeDir, { recursive: true });
  fs.mkdirSync(pluginsRoot, { recursive: true });
  fs.writeFileSync(path.join(volumeDir, 'config.json'), JSON.stringify({ listenHost: '127.0.0.1' }), { mode: 0o600 });
  const secretsBefore = JSON.stringify({ bridgeToken: 'bridge-test-token', agentApiKey: 'sk-test' });
  fs.writeFileSync(path.join(volumeDir, 'secrets.json'), secretsBefore, { mode: 0o600 });
  const envKeys = ['PORT', 'LWT_INTERNAL_SECRET', 'CLOUDCLI_VOLUME_DIR', 'CLOUDCLI_BACKUP_DIR', 'CLOUDCLI_PLUGINS_ROOT'];
  const prevEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  process.env.PORT = '0';
  process.env.LWT_INTERNAL_SECRET = 'test-internal-secret';
  process.env.CLOUDCLI_VOLUME_DIR = volumeDir;
  process.env.CLOUDCLI_BACKUP_DIR = backupRoot;
  process.env.CLOUDCLI_PLUGINS_ROOT = pluginsRoot;
  let bridge = null;
  try {
    assert.equal(require('../lib/config').VOLUME_DIR, volumeDir);
    bridge = require('../lib/bridge');
    await bridge.startListening();
    const port = bridge.server.address().port;

    // Bridge write in progress (body not finished yet) blocks maintenance and /install.
    const slowConfig = slowRequest(port, 'PUT', '/config', '{"config":');
    await delay(100);
    const rStart = await httpJson(port, 'POST', '/start', {});
    assert.equal(rStart.status, 409);
    assert.equal(rStart.body.code, 'WRITE_BUSY');
    const rInstall = await httpJson(port, 'POST', '/install', {});
    assert.equal(rInstall.status, 409);
    assert.equal(rInstall.body.code, 'WRITE_BUSY');
    const rConfig = await slowConfig.end('{"provider":"codex"}}');
    assert.equal(rConfig.status, 200);
    assert.equal(rConfig.body.config.provider, 'codex');
    assert.equal(bridge.writeGate.isBusy(), false);

    // Maintenance request still reading its body blocks every bridge write route.
    const slowReset = slowRequest(port, 'POST', '/maintenance/reset-config', '{"confirm":');
    await delay(100);
    for (const [method, route, body] of [
      ['POST', '/restart', {}],
      ['POST', '/agents/repair', {}],
      ['POST', '/agent/run', { message: 'hi', projectPath: '/tmp' }],
      ['PUT', '/config', { config: { provider: 'claude' } }]
    ]) {
      const res = await httpJson(port, method, route, body);
      assert.equal(res.status, 409, `${method} ${route} must be blocked during maintenance`);
      assert.equal(res.body.code, 'MAINTENANCE_BUSY', `${method} ${route} code`);
    }
    const rReset = await slowReset.end(`"${m.CONFIRMATION_PHRASES.resetConfig}"}`);
    assert.equal(rReset.status, 200);
    assert.equal(rReset.body.ok, true);
    assert.equal(rReset.body.secretsPreserved, true);
    assert.equal(fs.readFileSync(path.join(volumeDir, 'secrets.json'), 'utf8'), secretsBefore);
    assert.equal(JSON.parse(fs.readFileSync(path.join(volumeDir, 'config.json'), 'utf8')).listenHost, '0.0.0.0');
    const info = await httpJson(port, 'GET', '/maintenance', undefined);
    assert.equal(info.status, 200);
    assert.equal(info.body.allowed, true);
    assert.equal(info.body.busy, null);
  } finally {
    if (bridge) {
      bridge.server.closeAllConnections?.();
      await new Promise((resolve) => bridge.server.close(() => resolve()));
    }
    for (const key of envKeys) {
      if (prevEnv[key] === undefined) delete process.env[key];
      else process.env[key] = prevEnv[key];
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
