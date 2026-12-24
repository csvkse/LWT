// aitoolcli-web console regression tests.
//
// Covers: the platform mount contract (standard namespace /plugins/aitoolcli-web,
// control plane /_control, static UI entry), and real UI wiring in ui/index.html
// (status render, refresh, ensure, stop refusal, constrained task submit/poll/
// cancel, model datalist, error surface) driven through a minimal DOM harness.
// The bridge is exercised over real loopback HTTP with synthetic credentials.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PLUGIN_DIR = path.join(ROOT, 'plugins', 'aitoolcli-web');
const HTML = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'index.html'), 'utf8');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'plugin.json'), 'utf8'));
const MOUNT = '/plugins/aitoolcli-web';
const API_BASE = `${MOUNT}/_control`;

const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Minimal DOM for the shipped inline console script.
// ---------------------------------------------------------------------------
class FakeNode {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.listeners = {};
    this.className = '';
    this.id = '';
    this._text = '';
    this._html = '';
    this.value = '';
    this.disabled = false;
    this.style = {};
  }
  set textContent(v) { this._text = String(v); this._html = ''; this.children = []; }
  get textContent() { return this._text || this._html || this.children.map((c) => c.textContent || c.value).join(''); }
  set innerHTML(v) { this._html = String(v); this._text = ''; this.children = []; }
  get innerHTML() { return this._html; }
  appendChild(child) { this.children.push(child); return child; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
}

const IDS = [
  'sub', 'dot-host', 'txt-host', 'btn-refresh', 'btn-ensure', 'btn-stop',
  'v-user', 'v-installed', 'v-version', 'v-endpoint', 'v-health', 'v-pid', 'v-root',
  'models', 'model-list', 'run-form', 'f-workspace', 'f-model', 'f-prompt',
  'f-timeout', 'f-policy', 'v-jobid', 'v-jobstate', 'btn-poll', 'btn-cancel',
  'job-out', 'toast',
];

const STATUS_OK = {
  ok: true,
  user: { userName: 'synthetic-operator' },
  runtime: {
    installed: true, version: '0.2.0', rid: 'linux-x64', endpoint: 'http://127.0.0.1:5000/',
    service: { healthy: true, running: true, managed: true, pid: 321, endpoint: 'http://127.0.0.1:5000/' },
  },
  hub: { ok: true, status: 200 },
  providers: {
    ok: true,
    items: [{
      id: 'gw', displayName: 'Local Gateway', baseUri: 'https://api.example.com/v1',
      defaultModel: 'model-a', models: [{ id: 'model-a', name: 'Model A' }, { id: 'model-b', name: 'Model B' }],
      catalogAvailable: true, modelCount: 2, hasSecret: true,
    }],
  },
  config: { allowWrites: true, aitoolWorkspaceRoot: '/data/lwt/works', aitoolEndpoint: 'http://127.0.0.1:5000/' },
};

function bootConsole({ handler }) {
  const calls = [];
  const byId = {};
  for (const id of IDS) {
    const node = new FakeNode(id === 'f-policy' ? 'select' : (id === 'run-form' ? 'form' : 'div'));
    node.id = id;
    // Seed initial class/text from the shipped markup so the harness starts in
    // the same visible state as the real page.
    const m = new RegExp(`<[a-z0-9]+([^>]*\\bid="${id}"[^>]*)>([^<]*)<`, 'i').exec(HTML);
    if (m) {
      const cls = /\bclass="([^"]*)"/.exec(m[1]);
      if (cls) node.className = cls[1];
      if (m[2]) node.textContent = m[2];
    }
    byId[id] = node;
  }
  byId['f-policy'].value = '';
  const doc = {
    getElementById: (id) => byId[id] || null,
    createElement: (tag) => new FakeNode(tag),
  };
  const fetchStub = async (url, init = {}) => {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), method, body, credentials: init.credentials });
    const res = handler(String(url), method, body);
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      text: async () => JSON.stringify(res.body),
    };
  };
  // Extract the last inline script of the shipped console.
  const scripts = [...HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scripts.length >= 1, 'console script missing');
  const code = scripts[scripts.length - 1][1];
  const sandbox = {
    document: doc,
    fetch: fetchStub,
    setTimeout: (fn) => { void fn; return 0; },
    console,
    encodeURIComponent,
    JSON,
    Number,
    Boolean,
    String,
    Object,
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return { byId, calls, sandbox };
}

// ---------------------------------------------------------------------------
// 1. Platform mount contract
// ---------------------------------------------------------------------------
test('AITWUI-01: manifest and UI use the actual platform subpath mount', () => {
  assert.equal(MANIFEST.id, 'aitoolcli-web');
  assert.equal(MANIFEST.profile, 'Resident');
  assert.equal(MANIFEST.runtime, 'Bash');
  assert.equal(MANIFEST.ui.entry, 'ui/index.html');
  assert.equal(MANIFEST.ingress.enabled, true);
  assert.equal(MANIFEST.ingress.scope, 'standard');
  assert.equal(MANIFEST.ingress.controlPlane.enabled, true);
  assert.equal(MANIFEST.ingress.controlPlane.prefix, '/_control');
  assert.equal(MANIFEST.ingress.controlPlane.stripControlPrefix, true);
  assert.equal(MANIFEST.ingress.controlPlane.auth, 'platform_session');
  const route = MANIFEST.ingress.routes[0];
  assert.equal(route.target.destination, '127.0.0.1:{port}');
  assert.equal(route.transport.mode, 'subpath_proxy');
  assert.equal(route.security.auth, 'platform_session');
  assert.equal(route.rewrite.cookiePath, true);
  assert.equal(route.rewrite.location, true);

  // The console must call the control plane under the standard plugin namespace
  // and send the session cookie; no hardcoded external origin or token in URL.
  assert.match(HTML, /const API = '\/plugins\/aitoolcli-web\/_control';/);
  assert.match(HTML, /credentials:'include'/);
  const script = HTML.slice(HTML.lastIndexOf('<script>'));
  assert.equal(/https?:\/\//.test(script), false, 'console script must stay same-origin');
  assert.equal(/[?&](token|apiKey)=/.test(HTML), false, 'no credential in URL');
  // Page navigation: single console with its three navigation/section anchors.
  for (const anchor of ['rt-title', 'mdl-title', 'run-title', 'btn-refresh', 'btn-ensure', 'run-form']) {
    assert.ok(HTML.includes(`id="${anchor}"`), `missing console anchor ${anchor}`);
  }
});

// ---------------------------------------------------------------------------
// 2. Real UI wiring
// ---------------------------------------------------------------------------
test('AITWUI-02: boot renders runtime, models, user and workspace under the subpath API', async () => {
  const ui = bootConsole({
    handler: (url, method) => {
      assert.ok(url.startsWith(`${API_BASE}/`), `request escaped mount: ${url}`);
      if (url === `${API_BASE}/status` && method === 'GET') return { status: 200, body: STATUS_OK };
      return { status: 404, body: { ok: false, error: 'not found' } };
    },
  });
  for (let i = 0; i < 20 && ui.byId['v-user'].textContent === '—'; i += 1) await wait(5);
  assert.equal(ui.byId['v-user'].textContent, 'synthetic-operator');
  assert.equal(ui.byId.sub.textContent, '已认证：synthetic-operator');
  assert.equal(ui.byId['v-installed'].textContent, '已安装');
  assert.equal(ui.byId['v-version'].textContent, '0.2.0 / linux-x64');
  assert.equal(ui.byId['v-endpoint'].textContent, 'http://127.0.0.1:5000/');
  assert.equal(ui.byId['v-health'].textContent, '健康');
  assert.equal(ui.byId['v-pid'].textContent, '321');
  assert.equal(ui.byId['v-root'].textContent, '/data/lwt/works');
  assert.equal(ui.byId['f-workspace'].value, '/data/lwt/works');
  assert.equal(ui.byId['dot-host'].className, 'dot ok');
  assert.match(ui.byId['models'].innerHTML, /Local Gateway/);
  assert.deepEqual(ui.byId['model-list'].children.map((c) => c.value), ['gw/model-a', 'gw/model-b']);
  assert.equal(ui.byId['toast'].className, 'toast');
});

test('AITWUI-03: refresh re-queries status and stop stays a refused no-op', async () => {
  let statusHits = 0;
  const ui = bootConsole({
    handler: (url, method) => {
      if (url === `${API_BASE}/status` && method === 'GET') {
        statusHits += 1;
        return { status: 200, body: STATUS_OK };
      }
      return { status: 500, body: { ok: false, error: 'unexpected' } };
    },
  });
  await wait(20);
  const before = statusHits;
  ui.byId['btn-refresh'].onclick();
  await wait(20);
  assert.equal(statusHits, before + 1);
  ui.byId['btn-stop'].onclick();
  assert.match(ui.byId.toast.textContent, /agents-hub/);
  assert.equal(ui.calls.some((c) => c.url.endsWith('/stop') || c.url.endsWith('/restart')), false, 'console must never call stop/restart');
});

test('AITWUI-04: ensure posts /start and disables the button while in flight', async () => {
  let release = null;
  const ui = bootConsole({
    handler: (url, method) => {
      if (url === `${API_BASE}/status`) return { status: 200, body: STATUS_OK };
      if (url === `${API_BASE}/start` && method === 'POST') return { status: 200, body: { ok: true, service: { healthy: true } } };
      return { status: 404, body: { ok: false } };
    },
  });
  await wait(20);
  ui.sandbox.fetch = async (url, init = {}) => {
    ui.calls.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    if (String(url) === `${API_BASE}/start`) {
      await new Promise((resolve) => { release = resolve; });
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(STATUS_OK) };
  };
  const ensuring = ui.byId['btn-ensure'].onclick();
  assert.equal(ui.byId['btn-ensure'].disabled, true);
  assert.ok(release, 'start request should be pending');
  release();
  await ensuring;
  await wait(20);
  const startCall = ui.calls.find((c) => c.url === `${API_BASE}/start`);
  assert.ok(startCall && startCall.method === 'POST' && startCall.body && startCall.body.confirm === true);
  assert.equal(ui.byId['btn-ensure'].disabled, false);
});

test('AITWUI-05: constrained task submit, poll and cancel use fixed whitelisted fields', async () => {
  let job = null;
  const ui = bootConsole({
    handler: (url, method, body) => {
      assert.ok(url.startsWith(`${API_BASE}/`), `request escaped mount: ${url}`);
      if (url === `${API_BASE}/status`) return { status: 200, body: STATUS_OK };
      if (url === `${API_BASE}/agent/run` && method === 'POST') {
        assert.ok(body.prompt && body.workspace, 'whitelisted fields required');
        assert.equal(body.extraArgs, undefined);
        job = { jobId: 'job-1', state: 'running', percent: 40, message: 'running' };
        return { status: 202, body: { ok: true, jobId: 'job-1', user: 'synthetic-operator' } };
      }
      if (url === `${API_BASE}/agent/run/job-1` && method === 'GET') {
        return { status: 200, body: { ok: true, ...job } };
      }
      if (url === `${API_BASE}/agent/run/job-1/cancel` && method === 'POST') {
        job = { jobId: 'job-1', state: 'cancelled', percent: 100, message: 'cancelled' };
        return { status: 200, body: { ok: true, jobId: 'job-1', cancelled: true } };
      }
      return { status: 404, body: { ok: false, error: 'not found' } };
    },
  });
  await wait(20);
  ui.byId['f-prompt'].value = '  Reply with PONG  ';
  ui.byId['f-workspace'].value = '/data/lwt/works/demo';
  ui.byId['f-model'].value = 'gw/model-a';
  ui.byId['f-timeout'].value = '60';
  ui.byId['f-policy'].value = 'ReadOnly';
  await ui.byId['run-form'].onsubmit({ preventDefault() {} });
  const submit = ui.calls.find((c) => c.url === `${API_BASE}/agent/run`);
  assert.ok(submit, 'submit call missing');
  assert.equal(submit.method, 'POST');
  assert.deepEqual(submit.body, {
    prompt: 'Reply with PONG', workspace: '/data/lwt/works/demo', model: 'gw/model-a', timeoutSeconds: 60, approvalPolicy: 'ReadOnly',
  });
  assert.equal(ui.byId['v-jobid'].textContent, 'job-1');
  assert.equal(ui.byId['v-jobstate'].textContent, '已提交');

  await ui.byId['btn-poll'].onclick();
  assert.equal(ui.byId['v-jobstate'].textContent, 'running · running');
  await ui.byId['btn-cancel'].onclick();
  const cancel = ui.calls.find((c) => c.url === `${API_BASE}/agent/run/job-1/cancel`);
  assert.ok(cancel && cancel.method === 'POST');
  assert.match(ui.byId.toast.textContent, /已请求取消/);
});

test('AITWUI-06: status failure degrades to an error pill and empty model hint', async () => {
  const ui = bootConsole({
    handler: (url) => {
      assert.ok(url.startsWith(`${API_BASE}/`), `request escaped mount: ${url}`);
      return { status: 503, body: { ok: false, error: 'HUB_UNAVAILABLE' } };
    },
  });
  await wait(20);
  assert.equal(ui.byId['dot-host'].className, 'dot err');
  assert.match(ui.byId['txt-host'].textContent, /状态不可用/);
  assert.equal(ui.byId['v-user'].textContent, '—');
  assert.match(ui.byId.toast.textContent, /HUB_UNAVAILABLE/);
});

// ---------------------------------------------------------------------------
// 3. Real bridge over loopback HTTP (synthetic identities/credentials only)
// ---------------------------------------------------------------------------
const require = createRequire(import.meta.url);

test('AITWUI-07: real bridge serves /health and gated /status under loopback with synthetic session', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aitoolweb-ui-'));
  const hostSrv = http.createServer((req, res) => {
    if (req.url === '/api/Auth/Check' && req.headers.cookie === 'lwt_token=synthetic-user-a') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ userName: 'synthetic-user-a' }));
    }
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  const hubSrv = http.createServer((req, res) => {
    if (req.headers['x-agents-hub-token'] !== 'synthetic-hub-token') { res.writeHead(401); return res.end('{}'); }
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.url === '/agents/aitoolcli/runtime') return send(200, { ok: true, runtime: { installed: true, version: '0.2.0', rid: 'linux-x64', service: { healthy: true, pid: 11, endpoint: 'http://127.0.0.1:5000/' } } });
    if (req.url === '/agents/aitoolcli/service/providers') return send(200, { ok: true, source: 'service-host', items: [{ id: 'gw', displayName: 'GW', baseUri: 'https://api.example.com/v1', defaultModel: 'model-a', models: [{ id: 'model-a' }], modelCount: 1, hasCatalog: true }] });
    if (req.url === '/config') return send(200, { ok: true, settings: { allowWrites: true, aitoolWorkspaceRoot: '/data/lwt/works' } });
    return send(404, { ok: false });
  });
  await Promise.all([once(hostSrv.listen(0, '127.0.0.1'), 'listening'), once(hubSrv.listen(0, '127.0.0.1'), 'listening')]);
  try {
    process.env.AITOOLCLI_WEB_VOLUME_DIR = tmp;
    process.env.LWT_RUNTIME_LIB = path.join(ROOT, 'plugins', '_runtime', 'lib');
    process.env.LWT_HOST_INTERNAL_URL = `http://127.0.0.1:${hostSrv.address().port}`;
    process.env.AGENTS_HUB_URL = `http://127.0.0.1:${hubSrv.address().port}`;
    process.env.AGENTS_HUB_TOKEN = 'synthetic-hub-token';
    process.env.LWT_INTERNAL_SECRET = 'synthetic-internal-secret';
    delete process.env.AITOOL_CLI_CHILD;
    const bridge = require(path.join(PLUGIN_DIR, 'lib', 'bridge.js'));
    const { server } = bridge.createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      let res = await fetch(`${base}/health`);
      assert.equal(res.status, 200);
      res = await fetch(`${base}/status`);
      assert.equal(res.status, 401, 'status must require the platform session');
      res = await fetch(`${base}/status`, { headers: { Cookie: 'lwt_token=synthetic-user-a' } });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.user.userName, 'synthetic-user-a');
      assert.equal(data.runtime.version, '0.2.0');
      assert.equal(data.providers.items[0].id, 'gw');
      assert.equal(JSON.stringify(data).includes('synthetic-hub-token'), false);
    } finally {
      server.close();
    }
  } finally {
    hostSrv.close();
    hubSrv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
