'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');

const repoLib = path.resolve(__dirname, '..', '..', '_runtime', 'lib');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aitoolweb-contract-'));
process.env.AITOOLCLI_WEB_VOLUME_DIR = tmp;
process.env.LWT_RUNTIME_LIB = repoLib;
process.env.AITOOLCLI_WEB_TEST = '1';
delete process.env.AITOOL_CLI_CHILD;

const PLUGIN = path.resolve(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'plugin.json'), 'utf8'));

test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });

const hubCalls = [];
let fakeHostUrl = '';
let fakeHub = null;

function startFakeHost(port) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      if (req.url === '/api/Auth/Check' && req.headers.cookie === 'lwt_token=user-a') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ userName: 'user-a' }));
      }
      if (req.url === '/api/Auth/Check' && req.headers.cookie === 'lwt_token=user-b') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ userName: 'user-b' }));
      }
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
    srv.listen(0, '127.0.0.1', () => { fakeHostUrl = `http://127.0.0.1:${srv.address().port}`; resolve(srv); });
  });
}

function startFakeHub(port) {
  return new Promise((resolve) => {
    const jobs = {};
    const srv = http.createServer((req, res) => {
      if (req.headers['x-agents-hub-token'] !== 'synthetic-hub-token') {
        res.writeHead(401); return res.end('{}');
      }
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = body ? (() => { try { return JSON.parse(body); } catch { return {}; } })() : {};
        hubCalls.push({ method: req.method, url: req.url, body: parsed });
        const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
        if (req.method === 'GET' && req.url === '/agents/aitoolcli/runtime') {
          return send(200, { ok: true, runtime: { installed: true, version: '0.2.0', endpoint: 'http://127.0.0.1:5000/', service: { healthy: true, running: true, managed: true, pid: 123 }, configPath: '/data/context.json' } });
        }
        if (req.method === 'POST' && req.url === '/agents/aitoolcli/runtime/ensure') {
          return send(200, { ok: true, service: { healthy: true, running: true, managed: true, pid: 123, endpoint: 'http://127.0.0.1:5000/' } });
        }
        if (req.method === 'GET' && req.url === '/agents/aitoolcli/service/providers') {
          return send(200, { ok: true, source: 'service-host', items: [{ id: 'gw', displayName: 'GW', baseUri: 'https://api.example.com/v1', defaultModel: 'm1', models: [{ id: 'm1', name: 'Model One' }], catalogAvailable: true, modelCount: 1, hasSecret: true }] });
        }
        if (req.method === 'GET' && req.url === '/config') {
          return send(200, { ok: true, settings: { allowWrites: true, aitoolWorkspaceRoot: '/data/lwt/works', aitoolEndpoint: 'http://127.0.0.1:5000/' } });
        }
        if (req.method === 'POST' && req.url === '/agents/aitoolcli/run') {
          const id = `job-${Object.keys(jobs).length + 1}`;
          jobs[id] = { id, kind: 'aitoolcli-run', state: 'running', percent: 20, message: 'running' };
          return send(202, { ok: true, jobId: id });
        }
        const m = /^\/jobs\/([^/]+)(\/cancel)?$/.exec(req.url);
        if (m) {
          const job = jobs[m[1]];
          if (!job) return send(404, { ok: false, code: 'JOB_NOT_FOUND' });
          if (m[2] && req.method === 'POST') {
            job.state = 'cancelled'; job.message = 'cancelled';
            return send(200, { ok: true });
          }
          if (req.method === 'GET') return send(200, { ok: true, job });
        }
        send(404, { ok: false });
      });
    });
    srv.listen(0, '127.0.0.1', () => {
      fakeHub = { url: `http://127.0.0.1:${srv.address().port}`, jobs };
      resolve(srv);
    });
  });
}

async function setupBridge(extraEnv = {}) {
  const hostSrv = await startFakeHost();
  const hubSrv = await startFakeHub();
  process.env.LWT_HOST_INTERNAL_URL = fakeHostUrl;
  process.env.AGENTS_HUB_URL = fakeHub.url;
  process.env.AGENTS_HUB_TOKEN = 'synthetic-hub-token';
  process.env.LWT_INTERNAL_SECRET = 'synthetic-internal-secret';
  process.env.LWT_WORKSPACES_ROOT = '/data/lwt/works';
  Object.assign(process.env, extraEnv);
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(path.join(PLUGIN, 'lib'))) delete require.cache[key];
  }
  const bridge = require(path.join(PLUGIN, 'lib', 'bridge.js'));
  const { server } = bridge.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    hostSrv,
    hubSrv,
    close: () => { server.close(); hostSrv.close(); hubSrv.close(); }
  };
}

async function req(port, method, urlPath, { cookie, headers = {}, body } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: { 'x-lwt-internal-secret': 'synthetic-internal-secret', ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  return { status: res.status, data };
}

test('AITW-01: manifest declares resident Bash bridge with platform_session control plane and no upstream proxy', () => {
  assert.equal(manifest.manifestVersion, 3);
  assert.equal(manifest.id, 'aitoolcli-web');
  assert.equal(manifest.profile, 'Resident');
  assert.equal(manifest.runtime, 'Bash');
  assert.equal(manifest.entrypoint, 'hooks/boot.sh');
  assert.equal(manifest.ingress.enabled, true);
  assert.equal(manifest.ingress.controlPlane.auth, 'platform_session');
  assert.ok((manifest.ingress.routes || []).length >= 1, 'ingress routes must activate control-plane routing table');
  for (const route of manifest.ingress.routes || []) {
    assert.equal(route.security.auth, 'platform_session');
    assert.equal(route.transport.mode, 'subpath_proxy');
    assert.equal(route.target.destination, '127.0.0.1:{port}');
  }
  const boot = fs.readFileSync(path.join(PLUGIN, 'hooks', 'boot.sh'), 'utf8');
  assert.equal(boot.includes('\r'), false, 'hooks/boot.sh must stay LF-only');
  assert.ok(boot.startsWith('#!/bin/bash'), 'hooks/boot.sh must keep the Bash shebang');
  const raw = JSON.stringify(manifest);
  assert.ok(!raw.includes('apiKey') && !raw.includes('token'), 'manifest must not carry credential fields');
  assert.ok((manifest.storage.volumeRefs || []).includes('agents-hub'), 'needs sibling hub volume for control token discovery');
});

test('AITW-02: API rejects unauthenticated, missing session and forged cookies (fail closed)', async () => {
  const b = await setupBridge();
  try {
    let r = await req(b.port, 'GET', '/status', { headers: { 'x-lwt-internal-secret': '' } });
    assert.equal(r.status, 401);
    r = await req(b.port, 'GET', '/status');
    assert.equal(r.status, 401, 'internal secret cannot replace a user session');
    r = await req(b.port, 'GET', '/status', { cookie: 'lwt_token=forged' });
    assert.equal(r.status, 401);
  } finally { b.close(); }
});

test('AITW-03: authenticated status shows runtime, models and redacted config', async () => {
  const b = await setupBridge();
  try {
    const r = await req(b.port, 'GET', '/status', { cookie: 'lwt_token=user-a' });
    assert.equal(r.status, 200);
    assert.equal(r.data.ok, true);
    assert.equal(r.data.user.userName, 'user-a');
    assert.equal(r.data.runtime.service.healthy, true);
    assert.equal(r.data.providers.items[0].models[0].id, 'm1');
    assert.ok(!JSON.stringify(r.data).includes('synthetic-hub-token'));
  } finally { b.close(); }
});

test('AITW-04: start ensures shared host, stop refuses to stop hub-owned host', async () => {
  const b = await setupBridge();
  try {
    const r = await req(b.port, 'POST', '/start', { cookie: 'lwt_token=user-a', body: {} });
    assert.equal(r.status, 200);
    assert.ok(hubCalls.some((c) => c.url === '/agents/aitoolcli/runtime/ensure' && c.body.confirm === true));
    const s = await req(b.port, 'POST', '/stop', { cookie: 'lwt_token=user-a', body: {} });
    assert.equal(s.status, 409);
  } finally { b.close(); }
});

test('AITW-05: invalid task rejected; run submitted to hub with fixed args and clamped timeout', async () => {
  const b = await setupBridge();
  try {
    let r = await req(b.port, 'POST', '/agent/run', { cookie: 'lwt_token=user-a', body: { prompt: '' } });
    assert.equal(r.status, 400);
    r = await req(b.port, 'POST', '/agent/run', { cookie: 'lwt_token=user-a', body: { prompt: 'hi', workspace: '/data/lwt/works/repo', model: 'bad model', timeoutSeconds: 999999 } });
    assert.equal(r.status, 400);
    r = await req(b.port, 'POST', '/agent/run', { cookie: 'lwt_token=user-a', body: { prompt: 'hi', workspace: '/data/lwt/works/repo', model: 'gw/m1', timeoutSeconds: 999999, extraArgs: ['--token','x'] } });
    assert.equal(r.status, 202);
    const call = hubCalls.filter((c) => c.url === '/agents/aitoolcli/run').pop();
    assert.equal(call.body.prompt, 'hi');
    assert.equal(call.body.model, 'gw/m1');
    assert.equal(call.body.timeoutSeconds, 3600);
    assert.equal(call.body.extraArgs, undefined);
    assert.equal(call.body.output, 'jsonl');
  } finally { b.close(); }
});

test('AITW-06: cross-user job query and cancel are denied', async () => {
  const b = await setupBridge();
  try {
    const submitted = await req(b.port, 'POST', '/agent/run', { cookie: 'lwt_token=user-a', body: { prompt: 'hi', workspace: '/data/lwt/works/repo' } });
    assert.equal(submitted.status, 202);
    const id = submitted.data.jobId;
    let r = await req(b.port, 'GET', `/agent/run/${id}`, { cookie: 'lwt_token=user-b' });
    assert.equal(r.status, 403);
    r = await req(b.port, 'POST', `/agent/run/${id}/cancel`, { cookie: 'lwt_token=user-b', body: {} });
    assert.equal(r.status, 403);
    r = await req(b.port, 'GET', `/agent/run/${id}`, { cookie: 'lwt_token=user-a' });
    assert.equal(r.status, 200);
    r = await req(b.port, 'POST', `/agent/run/${id}/cancel`, { cookie: 'lwt_token=user-a', body: {} });
    assert.equal(r.status, 200);
  } finally { b.close(); }
});

test('AITW-07: recursion child env refuses run', async () => {
  const b = await setupBridge({ AITOOL_CLI_CHILD: '1' });
  try {
    const r = await req(b.port, 'POST', '/agent/run', { cookie: 'lwt_token=user-a', body: { prompt: 'hi', workspace: '/data/lwt/works/repo' } });
    assert.equal(r.status, 409);
  } finally { delete process.env.AITOOL_CLI_CHILD; b.close(); }
});

test('AITW-08: hub client honors platform sibling-port alias LWT_PORT_AGENTS_HUB and hub volume token', () => {
  const saved = { port: process.env.LWT_PORT_AGENTS_HUB, url: process.env.AGENTS_HUB_URL, vol: process.env.LWT_VOLUME_AGENTS_HUB };
  try {
    delete process.env.AGENTS_HUB_URL;
    delete process.env.LWT_VOLUME_AGENTS_HUB;
    process.env.LWT_PORT_AGENTS_HUB = '19185';
    delete process.env.AGENTS_HUB_PORT;
    delete process.env.LWT_PLUGIN_PORT_AGENTS_HUB;
    const hubPath = require.resolve(path.join(PLUGIN, 'lib', 'hub.js'));
    delete require.cache[hubPath];
    const hub = require(hubPath);
    assert.equal(hub.detectHubBaseUrl(), 'http://127.0.0.1:19185', 'must match paseo/orca sibling hub port convention');
    const vol = fs.mkdtempSync(path.join(os.tmpdir(), 'aitoolweb-vol-'));
    try {
      fs.mkdirSync(path.join(vol, 'state'), { recursive: true });
      fs.writeFileSync(path.join(vol, 'state', 'control.token'), 'synthetic-volume-token\n');
      process.env.LWT_VOLUME_AGENTS_HUB = vol;
      delete process.env.AGENTS_HUB_TOKEN;
      const headers = hub.hubHeaders();
      assert.equal(headers['X-Agents-Hub-Token'], 'synthetic-volume-token');
    } finally {
      fs.rmSync(vol, { recursive: true, force: true });
    }
  } finally {
    for (const [k, v] of [['LWT_PORT_AGENTS_HUB', saved.port], ['AGENTS_HUB_URL', saved.url], ['LWT_VOLUME_AGENTS_HUB', saved.vol]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    const hubPath = require.resolve(path.join(PLUGIN, 'lib', 'hub.js'));
    delete require.cache[hubPath];
  }
});
