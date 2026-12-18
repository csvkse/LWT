'use strict';

/**
 * proxy-browser contract & security regression suite (PB-01 ~ PB-08 + red lines).
 *
 * Uses only loopback fixtures: a local whitelist target station, a fake
 * remote-browser bridge, and proxy-browser bridge + independent data plane on
 * ephemeral ports. No external network access is required.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const pbConfig = require('../lib/config');
const { EgressGuard } = require('../lib/egress');
const bridge = require('../lib/bridge');
const { RemoteBrowserAdapter } = require('../lib/remote-browser-adapter');

const INTERNAL_SECRET = 'test-internal-secret-value';
const REMOTE_TOKEN = 'test-remote-browser-token';
const COOKIE_SECRET = 'SUPER_SECRET_COOKIE_VALUE';
const AUTH_SECRET = 'TOP_SECRET_AUTH_VALUE';
const QUERY_SECRET = 'QUERY_SECRET_PASSWORD';
const SECOND_QUERY_SECRET = 'SECOND_QUERY_SECRET_VALUE';

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(server.address().port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
    if (typeof server.closeAllConnections === 'function') {
      try { server.closeAllConnections(); } catch { /* ignore */ }
    }
    return undefined;
  });
}

function httpRequest(baseUrl, method, reqPath, opts) {
  const options = opts || {};
  const base = new URL(baseUrl);
  const headers = { ...(options.headers || {}) };
  let payload = null;
  if (options.body !== undefined && options.body !== null) {
    payload = Buffer.from(typeof options.body === 'string' ? options.body : JSON.stringify(options.body), 'utf8');
    headers['content-length'] = String(payload.length);
    if (!headers['content-type']) headers['content-type'] = 'application/json';
  }
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: base.hostname,
      port: base.port,
      method,
      path: reqPath,
      headers
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        if (text) {
          try { json = JSON.parse(text); } catch { json = null; }
        }
        resolve({ status: res.statusCode || 0, headers: res.headers || {}, text, json });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/* -------------------------------------------------------------------------- */
/* Loopback whitelist fixture station                                         */
/* -------------------------------------------------------------------------- */

async function startFixture() {
  const requests = [];
  const upgrades = [];
  const server = http.createServer((req, res) => {
    requests.push({
      method: req.method,
      url: req.url,
      headers: { ...req.headers }
    });
    req.resume();
    req.on('end', () => {
      let parsed;
      try { parsed = new URL(req.url || '/', 'http://fixture.invalid'); } catch { parsed = new URL('http://fixture.invalid/'); }
      const pathname = parsed.pathname;
      const send = (status, body, extraHeaders) => {
        const payload = JSON.stringify(body);
        res.writeHead(status, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': Buffer.byteLength(payload),
          ...(extraHeaders || {})
        });
        res.end(payload);
      };
      if (pathname === '/login') {
        send(200, { ok: true, path: pathname }, {
          'set-cookie': `sid=${COOKIE_SECRET}; Path=/; HttpOnly`
        });
        return;
      }
      if (pathname === '/protected') {
        const cookie = String(req.headers.cookie || '');
        if (cookie.includes(`sid=${COOKIE_SECRET}`)) {
          send(200, { loggedIn: true, path: pathname });
        } else {
          send(401, { loggedIn: false, path: pathname });
        }
        return;
      }
      if (pathname === '/redirect') {
        const to = parsed.searchParams.get('to') || '/';
        res.writeHead(302, { location: to });
        res.end();
        return;
      }
      if (pathname === '/echo') {
        send(200, { ok: true, path: pathname, query: parsed.search, headers: req.headers });
        return;
      }
      send(200, { ok: true, path: pathname });
      return undefined;
    });
  });
  server.on('upgrade', (req, socket) => {
    upgrades.push({
      method: req.method,
      url: req.url,
      headers: { ...req.headers }
    });
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.end();
  });
  const port = await listen(server);
  return {
    server,
    port,
    origin: `http://127.0.0.1:${port}`,
    requests,
    upgrades,
    close: () => closeServer(server)
  };
}

/* -------------------------------------------------------------------------- */
/* Fake remote-browser bridge                                                 */
/* -------------------------------------------------------------------------- */

async function startFakeRemote(token) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let body = null;
      if (text) {
        try { body = JSON.parse(text); } catch { body = null; }
      }
      calls.push({ method: req.method, url: req.url, headers: { ...req.headers }, body });
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const send = (status, payload) => {
        const raw = JSON.stringify(payload);
        res.writeHead(status, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': Buffer.byteLength(raw)
        });
        res.end(raw);
      };
      if (url.pathname === '/health') {
        send(200, { ok: true, service: 'remote-browser-bridge', version: '1.0.0' });
        return;
      }
      const provided = req.headers['x-remote-browser-bridge-token'];
      if (provided !== token) {
        send(401, { ok: false, error: 'unauthorized' });
        return;
      }
      if (url.pathname === '/status') {
        send(200, {
          ok: true,
          bridge: { version: '1.0.0', port: 18091 },
          sidecar: { state: 'running', running: true },
          endpoints: { webUrl: '/plugins/remote-browser/web/', cdpEndpoint: 'http://127.0.0.1:18093' },
          lock: { state: 'IDLE' }
        });
        return;
      }
      if (url.pathname === '/open' && req.method === 'POST') {
        send(200, {
          ok: true,
          webUrl: '/plugins/remote-browser/web/?autoconnect=1&resize=scale',
          targetId: `TARGET-${calls.length}`
        });
        return;
      }
      if (url.pathname === '/profile' && req.method === 'DELETE') {
        const subdir = url.searchParams.get('subdir') || '';
        send(200, {
          ok: true,
          path: `/data/agent-profile/profiles/${subdir}`,
          removed: true
        });
        return;
      }
      send(404, { ok: false, error: 'not_found' });
    });
  });
  const port = await listen(server);
  return {
    server,
    port,
    origin: `http://127.0.0.1:${port}`,
    calls,
    close: () => closeServer(server)
  };
}

/* -------------------------------------------------------------------------- */
/* App harness                                                                */
/* -------------------------------------------------------------------------- */

async function createHarness(t, opts) {
  const options = opts || {};
  const volumeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-pb-'));
  process.env.PROXY_BROWSER_VOLUME_DIR = volumeDir;
  const fixture = options.fixture || await startFixture();
  const remote = options.remote || await startFakeRemote(REMOTE_TOKEN);
  const egressGuard = typeof options.makeEgressGuard === 'function'
    ? options.makeEgressGuard()
    : new EgressGuard({
      sites: () => pbConfig.loadSites(),
      pluginPorts: []
    });
  const app = await bridge.startApp({
    volumeDir,
    controlPort: 0,
    dataPort: 0,
    internalSecret: INTERNAL_SECRET,
    remoteBrowserBaseUrl: remote.origin,
    remoteBrowserToken: REMOTE_TOKEN,
    egressGuard
  });
  t.after(async () => {
    await app.stop();
    if (!options.fixture) await fixture.close();
    if (!options.remote) await remote.close();
    try { fs.rmSync(volumeDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  if (options.noBootstrap !== true) {
    const body = { enabled: true, riskNoticeAckVersion: bridge.RISK_NOTICE_VERSION };
    if (options.allowLoopbackDataPlane !== false) body.allowLoopbackDataPlane = true;
    const cfg = await api(app, 'PUT', '/config', { body });
    assert.equal(cfg.status, 200);
  }
  return { app, fixture, remote, volumeDir, egressGuard };
}

function api(app, method, pathname, opts) {
  const options = opts || {};
  const headers = { ...(options.headers || {}) };
  const hasCred = Object.keys(headers).some((key) => key.toLowerCase() === 'x-lwt-internal-secret'
    || key.toLowerCase() === 'x-proxy-browser-bridge-token');
  if (options.auth !== false && !hasCred) headers['x-lwt-internal-secret'] = INTERNAL_SECRET;
  return httpRequest(app.controlAddress().origin, method, pathname, {
    headers,
    body: options.body
  });
}

async function createSite(app, site) {
  const res = await api(app, 'POST', '/sites', { body: site });
  assert.equal(res.status, 201, `create site failed: ${res.text}`);
  return res.json.site;
}

async function openSession(app, body) {
  return api(app, 'POST', '/sessions', { body });
}

function dataRequest(app, method, reqPath, headers) {
  return httpRequest(app.dataAddress().origin, method, reqPath, { headers: headers || {} });
}

function sessionCookieFrom(res) {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  const found = list.find((item) => item.startsWith('lwt_pb_session='));
  return found ? found.split(';')[0] : null;
}

async function createPreset(app, preset) {
  const res = await api(app, 'POST', '/presets', { body: preset });
  assert.equal(res.status, 201, `create preset failed: ${res.text}`);
  return res.json.preset;
}

/* -------------------------------------------------------------------------- */
/* Health / auth / config baseline                                            */
/* -------------------------------------------------------------------------- */

test('bridge health is public, leaks no site/session data, and status is authenticated', async (t) => {
  const { app, remote } = await createHarness(t);
  const unauth = await api(app, 'GET', '/status', { auth: false });
  assert.equal(unauth.status, 401);

  await createSite(app, {
    siteId: 'site-health',
    name: 'Health Site',
    entryUrl: 'http://127.0.0.1:9/',
    channel: 'proxy',
    persistence: 'ephemeral',
    egressMode: 'internal-allow'
  });

  const health = await api(app, 'GET', '/health', { auth: false });
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(typeof health.json.engines.rammerhead, 'boolean');
  assert.equal(health.json.engines.remoteBrowser, true);
  assert.equal(health.json.sites, undefined);
  assert.equal(health.json.sessions, undefined);
  assert.equal(health.json.config, undefined);
  assert.ok(!health.text.includes('site-health'));
  assert.ok(remote.calls.some((call) => call.method === 'GET' && call.url === '/health'));

  const status = await api(app, 'GET', '/status');
  assert.equal(status.status, 200);
  assert.equal(status.json.ok, true);
  assert.equal(status.json.engines.remoteBrowser.available, true);
  assert.equal(status.json.riskNotice.currentVersion, bridge.RISK_NOTICE_VERSION);
  assert.equal(status.json.riskNotice.acknowledged, true);
  assert.ok(remote.calls.some((call) => call.method === 'GET' && call.url === '/status'));
});

test('bridge requires enabled flag and riskNoticeAckVersion before opening sessions', async (t) => {
  const { app, fixture } = await createHarness(t, { noBootstrap: true });
  await createSite(app, {
    siteId: 'site-gate',
    entryUrl: `${fixture.origin}/`,
    channel: 'proxy',
    persistence: 'ephemeral',
    egressMode: 'internal-allow'
  });

  const disabled = await openSession(app, { siteId: 'site-gate' });
  assert.equal(disabled.status, 403);
  assert.equal(disabled.json.code, 'proxy_browser_disabled');

  await api(app, 'PUT', '/config', { body: { enabled: true } });
  const noRisk = await openSession(app, { siteId: 'site-gate' });
  assert.equal(noRisk.status, 403);
  assert.equal(noRisk.json.code, 'risk_notice_not_acknowledged');

  const mismatch = await openSession(app, {
    siteId: 'site-gate',
    riskNoticeAckVersion: 'wrong-version'
  });
  assert.equal(mismatch.status, 403);
  assert.equal(mismatch.json.code, 'risk_notice_not_acknowledged');

  await api(app, 'PUT', '/config', { body: { riskNoticeAckVersion: bridge.RISK_NOTICE_VERSION, allowLoopbackDataPlane: true } });
  const ok = await openSession(app, { siteId: 'site-gate' });
  assert.equal(ok.status, 201);
  assert.equal(ok.json.channel, 'proxy');
});

/* -------------------------------------------------------------------------- */
/* PB-01 whitelist / SSRF / self-loop                                         */
/* -------------------------------------------------------------------------- */

test('PB-01 whitelist rejects unlisted hosts with 403 and zero outbound; allowedResourceHosts works', async (t) => {
  const { app, fixture } = await createHarness(t, {
    makeEgressGuard: () => new EgressGuard({
      sites: () => pbConfig.loadSites(),
      resolve: async (host) => {
        if (host === 'cdn.test' || host === 'evil.test') return [{ address: '127.0.0.1', family: 4 }];
        throw Object.assign(new Error('NXDOMAIN'), { code: 'ENOTFOUND' });
      },
      pluginPorts: []
    })
  });

  const badWildcard = await api(app, 'POST', '/sites', {
    body: {
      siteId: 'site-wild',
      entryUrl: `${fixture.origin}/`,
      allowedResourceHosts: ['*']
    }
  });
  assert.equal(badWildcard.status, 400);

  const site = await createSite(app, {
    siteId: 'site-a',
    entryUrl: `${fixture.origin}/`,
    authority: '127.0.0.1',
    channel: 'proxy',
    persistence: 'ephemeral',
    egressMode: 'internal-allow',
    allowedResourceHosts: ['cdn.test']
  });
  const opened = await openSession(app, { siteId: site.siteId });
  assert.equal(opened.status, 201);
  const ticket = opened.json.ticket;
  const cookie = sessionCookieFrom(await dataRequest(app, 'GET', '/login', { 'x-pb-ticket': ticket }));
  assert.ok(cookie);

  const before = fixture.requests.length;
  const blocked = await dataRequest(app, 'GET', 'http://evil.test:8088/secret', {
    cookie
  });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.json.error, 'site_not_allowed');
  assert.equal(fixture.requests.length, before, 'blocked host must produce zero outbound requests');

  const allowed = await dataRequest(app, 'GET', `http://cdn.test:${fixture.port}/resource`, {
    cookie
  });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.json.path, '/resource');
  assert.equal(fixture.requests.length, before + 1);
});

test('PB-01 public-only blocks loopback, private and metadata targets (zero outbound)', async (t) => {
  const { app, fixture } = await createHarness(t);

  const cases = [
    { siteId: 'ssrf-loopback', entryUrl: `${fixture.origin}/` },
    { siteId: 'ssrf-private', entryUrl: 'http://10.0.0.1/' },
    { siteId: 'ssrf-metadata', entryUrl: 'http://metadata.google.internal/' },
    { siteId: 'ssrf-metadata-ip', entryUrl: 'http://169.254.169.254/' }
  ];
  for (const item of cases) {
    await createSite(app, {
      siteId: item.siteId,
      entryUrl: item.entryUrl,
      channel: 'proxy',
      persistence: 'ephemeral',
      egressMode: 'public-only'
    });
    const opened = await openSession(app, { siteId: item.siteId });
    assert.equal(opened.status, 201);
    const blocked = await dataRequest(app, 'GET', '/', { 'x-pb-ticket': opened.json.ticket });
    assert.equal(blocked.status, 403, item.siteId);
    assert.equal(blocked.json.error, 'egress_blocked', item.siteId);
    await api(app, 'DELETE', `/sessions/${opened.json.sessionId}`);
  }
  assert.equal(fixture.requests.length, 0, 'public-only SSRF attempts must never reach the fixture');
});

test('PB-01 internal-allow still blocks LWT self-loop admin and plugin ports', async (t) => {
  const { app, fixture } = await createHarness(t);
  const controlPort = app.controlAddress().port;
  const dataPort = app.dataAddress().port;

  for (const target of [
    { siteId: 'loop-control', entryUrl: `http://127.0.0.1:${controlPort}/` },
    { siteId: 'loop-data', entryUrl: `http://127.0.0.1:${dataPort}/` },
    { siteId: 'loop-admin', entryUrl: 'http://127.0.0.1:5270/' }
  ]) {
    await createSite(app, {
      siteId: target.siteId,
      entryUrl: target.entryUrl,
      channel: 'proxy',
      persistence: 'ephemeral',
      egressMode: 'internal-allow'
    });
    const opened = await openSession(app, { siteId: target.siteId });
    assert.equal(opened.status, 201);
    const blocked = await dataRequest(app, 'GET', '/', { 'x-pb-ticket': opened.json.ticket });
    assert.equal(blocked.status, 403, target.siteId);
    assert.equal(blocked.json.code, 'self_loop_blocked', target.siteId);
  }
  assert.equal(fixture.requests.length, 0);
});

/* -------------------------------------------------------------------------- */
/* PB-02 ~ PB-05 proxy channel cookies & persistence                          */
/* -------------------------------------------------------------------------- */

test('PB-02 proxy channel keeps login cookie jar across requests and ticket replay returns 401', async (t) => {
  const { app, fixture } = await createHarness(t);
  const site = await createSite(app, {
    siteId: 'site-cookie',
    entryUrl: `${fixture.origin}/`,
    channel: 'proxy',
    persistence: 'ephemeral',
    egressMode: 'internal-allow'
  });
  const opened = await openSession(app, { siteId: site.siteId });
  assert.equal(opened.status, 201);
  const ticket = opened.json.ticket;

  const login = await dataRequest(app, 'GET', '/login', { 'x-pb-ticket': ticket });
  assert.equal(login.status, 200);
  const sessionCookie = sessionCookieFrom(login);
  assert.ok(sessionCookie, 'data plane must issue a session cookie on first ticket redemption');

  const replay = await dataRequest(app, 'GET', '/login', { 'x-pb-ticket': ticket });
  assert.equal(replay.status, 401, 'one-time ticket must not be redeemable twice');
  assert.equal(replay.json.code, 'ticket_invalid');

  const protectedRes = await dataRequest(app, 'GET', '/protected', { cookie: sessionCookie });
  assert.equal(protectedRes.status, 200);
  assert.equal(protectedRes.json.loggedIn, true, 'upstream Set-Cookie must be kept in the session jar');
  assert.ok(fixture.requests.some((r) => r.url.startsWith('/protected')
    && String(r.headers.cookie || '').includes(`sid=${COOKIE_SECRET}`)));
});

test('PB-03 persistent state is AES-256-GCM on disk and reused by a new session', async (t) => {
  const { app, fixture, volumeDir } = await createHarness(t);
  const site = await createSite(app, {
    siteId: 'site-persist',
    entryUrl: `${fixture.origin}/`,
    channel: 'proxy',
    persistence: 'persistent',
    egressMode: 'internal-allow'
  });

  const first = await openSession(app, { siteId: site.siteId });
  assert.equal(first.status, 201);
  const firstCookie = sessionCookieFrom(await dataRequest(app, 'GET', '/login', {
    'x-pb-ticket': first.json.ticket
  }));
  assert.ok(firstCookie);
  const closed = await api(app, 'DELETE', `/sessions/${first.json.sessionId}`);
  assert.equal(closed.status, 200);

  const stateFile = path.join(volumeDir, 'storage', 'sessions', site.siteId, 'state.enc');
  assert.ok(fs.existsSync(stateFile), 'persistent state file must exist');
  const raw = fs.readFileSync(stateFile, 'utf8');
  assert.ok(raw.includes('aes-256-gcm'));
  assert.ok(!raw.includes(COOKIE_SECRET), 'persistent state must not contain plaintext cookie values');

  const second = await openSession(app, { siteId: site.siteId });
  assert.equal(second.status, 201);
  assert.notEqual(second.json.sessionId, first.json.sessionId);
  const protectedRes = await dataRequest(app, 'GET', '/protected', {
    'x-pb-ticket': second.json.ticket
  });
  assert.equal(protectedRes.status, 200);
  assert.equal(protectedRes.json.loggedIn, true, 'new session must reuse persistent login state');
});

test('PB-04 ephemeral session directory is destroyed on close and next session starts logged out', async (t) => {
  const { app, fixture, volumeDir } = await createHarness(t);
  const site = await createSite(app, {
    siteId: 'site-ephemeral',
    entryUrl: `${fixture.origin}/`,
    channel: 'proxy',
    persistence: 'ephemeral',
    egressMode: 'internal-allow'
  });

  const first = await openSession(app, { siteId: site.siteId });
  const sessionId = first.json.sessionId;
  await dataRequest(app, 'GET', '/login', { 'x-pb-ticket': first.json.ticket });
  const ephemeralDir = path.join(volumeDir, 'run', 'ephemeral', sessionId);
  assert.ok(fs.existsSync(ephemeralDir), 'ephemeral dir should exist while session active');

  const closed = await api(app, 'DELETE', `/sessions/${sessionId}`);
  assert.equal(closed.status, 200);
  assert.ok(!fs.existsSync(ephemeralDir), 'ephemeral dir must be removed on close');

  const again = await openSession(app, { siteId: site.siteId });
  const protectedRes = await dataRequest(app, 'GET', '/protected', {
    'x-pb-ticket': again.json.ticket
  });
  assert.equal(protectedRes.status, 401);
  assert.equal(protectedRes.json.loggedIn, false);
});

test('PB-05 DELETE persistent-state disconnects active sessions and wipes encrypted state', async (t) => {
  const { app, fixture, volumeDir } = await createHarness(t);
  const site = await createSite(app, {
    siteId: 'site-wipe',
    entryUrl: `${fixture.origin}/`,
    channel: 'proxy',
    persistence: 'persistent',
    egressMode: 'internal-allow'
  });

  const first = await openSession(app, { siteId: site.siteId });
  await dataRequest(app, 'GET', '/login', { 'x-pb-ticket': first.json.ticket });
  const dir = path.join(volumeDir, 'storage', 'sessions', site.siteId);
  assert.ok(fs.existsSync(dir));

  const wipe = await api(app, 'DELETE', `/sites/${site.siteId}/persistent-state`);
  assert.equal(wipe.status, 200);
  assert.equal(wipe.json.ok, true);
  assert.equal(wipe.json.removed, true);
  assert.ok(wipe.json.closedSessions.includes(first.json.sessionId));
  assert.ok(!fs.existsSync(dir), 'persistent encrypted session directory must be deleted');

  const after = await api(app, 'GET', `/sessions/${first.json.sessionId}`);
  assert.equal(after.json.session.state, 'closed');

  const next = await openSession(app, { siteId: site.siteId });
  const protectedRes = await dataRequest(app, 'GET', '/protected', {
    'x-pb-ticket': next.json.ticket
  });
  assert.equal(protectedRes.status, 401);
  assert.equal(protectedRes.json.loggedIn, false);
});

/* -------------------------------------------------------------------------- */
/* PB-06 fixed fingerprint headers / browser channel forwarding               */
/* -------------------------------------------------------------------------- */

test('PB-06 proxy channel injects fixed fingerprint headers and strips LWT credentials', async (t) => {
  const { app, fixture } = await createHarness(t);
  const preset = await createPreset(app, {
    presetId: 'fp-fixed',
    name: 'Fixed Desktop',
    userAgent: 'FixedAgent/131.0',
    secChUa: '"Chromium";v="131", "Not_A Brand";v="24"',
    acceptLanguage: 'zh-CN,zh;q=0.9',
    timezone: 'Asia/Shanghai',
    viewport: '1600x900',
    antiAutomationFlags: true,
    blockWebRtcLeak: true
  });
  const site = await createSite(app, {
    siteId: 'site-fp',
    entryUrl: `${fixture.origin}/`,
    channel: 'proxy',
    persistence: 'ephemeral',
    egressMode: 'internal-allow',
    fingerprintPresetId: preset.presetId
  });
  const opened = await openSession(app, { siteId: site.siteId });
  const res = await dataRequest(app, 'GET', '/echo?password=' + QUERY_SECRET, {
    'x-pb-ticket': opened.json.ticket,
    'user-agent': 'EvilClient/1.0',
    'sec-ch-ua': '"Evil";v="1"',
    'accept-language': 'en-US',
    authorization: `Bearer ${AUTH_SECRET}`,
    'x-lwt-token': 'LWT_PLATFORM_TOKEN',
    'x-lwt-internal-secret': INTERNAL_SECRET,
    cookie: 'lwt_token=ADMIN_JWT_VALUE; client=kept'
  });
  assert.equal(res.status, 200);
  const echo = res.json.headers;
  assert.equal(echo['user-agent'], 'FixedAgent/131.0');
  assert.equal(echo['sec-ch-ua'], '"Chromium";v="131", "Not_A Brand";v="24"');
  assert.equal(echo['accept-language'], 'zh-CN,zh;q=0.9');
  assert.equal(echo.authorization, undefined);
  assert.equal(echo['x-lwt-token'], undefined);
  assert.equal(echo['x-lwt-internal-secret'], undefined);
  assert.equal(echo['x-pb-ticket'], undefined);
  const upstreamCookie = String(echo.cookie || '');
  assert.ok(!upstreamCookie.includes('lwt_token'));
  assert.ok(!upstreamCookie.includes('ADMIN_JWT_VALUE'));
  assert.ok(upstreamCookie.includes('client=kept'));
});

test('PB-06 forwarded Referer strips one-time pb_ticket while preserving ordinary query parameters', async (t) => {
  const { app, fixture } = await createHarness(t);
  const site = await createSite(app, {
    siteId: 'site-referer',
    entryUrl: `${fixture.origin}/`,
    channel: 'proxy',
    persistence: 'ephemeral',
    egressMode: 'internal-allow'
  });
  const opened = await openSession(app, { siteId: site.siteId });
  assert.equal(opened.status, 201, opened.text);
  const dataOrigin = app.dataAddress().origin;
  const res = await dataRequest(app, 'GET', '/echo?from=page', {
    'x-pb-ticket': opened.json.ticket,
    referer: `${dataOrigin}/echo?pb_ticket=${encodeURIComponent(opened.json.ticket)}&keep=one&mode=two`
  });
  assert.equal(res.status, 200, res.text);
  const forwarded = String(res.json.headers.referer || '');
  assert.ok(forwarded, 'upstream must still receive a Referer');
  assert.ok(!forwarded.includes(opened.json.ticket), 'forwarded Referer must not contain the issued one-time ticket');
  assert.ok(!forwarded.includes('pb_ticket'), 'forwarded Referer must not contain pb_ticket');
  const parsedRef = new URL(forwarded);
  assert.equal(parsedRef.origin, fixture.origin);
  assert.equal(parsedRef.pathname, '/echo');
  assert.equal(parsedRef.searchParams.get('keep'), 'one');
  assert.equal(parsedRef.searchParams.get('mode'), 'two');
  assert.equal(parsedRef.searchParams.get('from'), null);
});

test('PB-06 WebSocket upgrade Referer also strips one-time pb_ticket while preserving ordinary query parameters', async (t) => {
  const { app, fixture } = await createHarness(t);
  const site = await createSite(app, {
    siteId: 'site-ws-referer',
    entryUrl: `${fixture.origin}/`,
    channel: 'proxy',
    persistence: 'ephemeral',
    egressMode: 'internal-allow'
  });
  const opened = await openSession(app, { siteId: site.siteId });
  assert.equal(opened.status, 201, opened.text);
  const dataOrigin = app.dataAddress().origin;
  const dataUrl = new URL(dataOrigin);
  const client = net.connect({ host: dataUrl.hostname, port: Number(dataUrl.port) }, () => {
    client.write([
      'GET /ws?from=ws HTTP/1.1',
      `Host: ${dataUrl.host}`,
      'Connection: Upgrade',
      'Upgrade: websocket',
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
      'Sec-WebSocket-Version: 13',
      `X-PB-Ticket: ${opened.json.ticket}`,
      `Referer: ${dataOrigin}/ws-page?pb_ticket=${encodeURIComponent(opened.json.ticket)}&keep=one&mode=two`,
      '',
      ''
    ].join('\r\n'));
  });
  client.on('error', () => {});
  t.after(() => client.destroy());
  const deadline = Date.now() + 3000;
  while (fixture.upgrades.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(fixture.upgrades.length, 1, 'upstream fixture must receive the WebSocket upgrade');
  const forwarded = String(fixture.upgrades[0].headers.referer || '');
  assert.ok(forwarded, 'upstream WebSocket must still receive a Referer');
  assert.ok(!forwarded.includes(opened.json.ticket), 'forwarded WebSocket Referer must not contain the issued one-time ticket');
  assert.ok(!forwarded.includes('pb_ticket'), 'forwarded WebSocket Referer must not contain pb_ticket');
  const parsedRef = new URL(forwarded);
  assert.equal(parsedRef.origin, fixture.origin);
  assert.equal(parsedRef.pathname, '/ws-page');
  assert.equal(parsedRef.searchParams.get('keep'), 'one');
  assert.equal(parsedRef.searchParams.get('mode'), 'two');
  assert.equal(parsedRef.searchParams.get('from'), null);
});

test('PB-06 browser channel forwards full fingerprint preset and persistence to remote-browser', async (t) => {
  const { app, fixture, remote } = await createHarness(t);
  const preset = await createPreset(app, {
    presetId: 'fp-browser',
    name: 'Browser Preset',
    userAgent: 'BrowserPresetAgent/131.0',
    secChUa: '"Chromium";v="131"',
    acceptLanguage: 'zh-CN,zh;q=0.9',
    timezone: 'Europe/Berlin',
    viewport: '1920x1080',
    antiAutomationFlags: false,
    blockWebRtcLeak: false
  });
  const site = await createSite(app, {
    siteId: 'site-browser',
    entryUrl: `${fixture.origin}/`,
    channel: 'browser',
    persistence: 'persistent',
    egressMode: 'internal-allow',
    fingerprintPresetId: preset.presetId,
    upstreamProxyUrl: 'http://proxy.example.com:8080'
  });
  const opened = await openSession(app, { siteId: site.siteId });
  assert.equal(opened.status, 201, opened.text);
  assert.equal(opened.json.channel, 'browser');
  assert.equal(opened.json.siteId, site.siteId);
  assert.ok(opened.json.workbenchUrl);
  assert.ok(opened.json.targetId);

  const openCall = remote.calls.find((call) => call.method === 'POST' && call.url === '/open');
  assert.ok(openCall, 'remote-browser /open must be called');
  assert.equal(openCall.headers['x-remote-browser-bridge-token'], REMOTE_TOKEN);
  assert.equal(openCall.body.url, site.entryUrl);
  assert.equal(openCall.body.persistence, 'persistent');
  assert.equal(openCall.body.profileSubdir, site.siteId);
  assert.equal(openCall.body.fingerprint.timezone, 'Europe/Berlin');
  assert.equal(openCall.body.fingerprint.screenGeometry, '1920x1080x24');
  assert.equal(openCall.body.fingerprint.antiAutomationFlags, false);
  assert.equal(openCall.body.fingerprint.blockWebRtcLeak, false);
  assert.equal(openCall.body.fingerprint.upstreamProxyUrl, 'http://proxy.example.com:8080/');
  assert.equal(openCall.body.fingerprint.userAgent, 'BrowserPresetAgent/131.0');
  assert.equal(openCall.body.fingerprint.acceptLanguage, 'zh-CN,zh;q=0.9');
  assert.equal(openCall.body.fingerprint.viewport, '1920x1080');

  const session = await api(app, 'GET', `/sessions/${opened.json.sessionId}`);
  assert.equal(session.status, 200);
  assert.equal(session.json.session.channel, 'browser');
  assert.equal(session.json.session.state, 'ready');
  assert.equal(session.json.session.persistence, 'persistent');

  const closed = await api(app, 'DELETE', `/sessions/${opened.json.sessionId}`);
  assert.equal(closed.status, 200);
});

test('PB-05 browser channel persistent-state also disconnects session and deletes profile subdir', async (t) => {
  const { app, remote } = await createHarness(t);
  const site = await createSite(app, {
    siteId: 'site-browser-wipe',
    entryUrl: 'http://browser.example/',
    channel: 'browser',
    persistence: 'persistent',
    egressMode: 'public-only'
  });
  const opened = await openSession(app, { siteId: site.siteId });
  assert.equal(opened.status, 201);
  assert.equal(opened.json.channel, 'browser');

  const wipe = await api(app, 'DELETE', `/sites/${site.siteId}/persistent-state`);
  assert.equal(wipe.status, 200, wipe.text);
  assert.equal(wipe.json.ok, true);
  assert.equal(wipe.json.removed, true);
  assert.ok(wipe.json.closedSessions.includes(opened.json.sessionId));
  assert.equal(wipe.json.browser.removed, true);
  const deleteCall = remote.calls.find((call) => call.method === 'DELETE' && call.url.startsWith('/profile?'));
  assert.ok(deleteCall, 'remote-browser DELETE /profile must be called');
  const url = new URL(deleteCall.url, 'http://127.0.0.1');
  assert.equal(url.searchParams.get('subdir'), site.siteId);

  const session = await api(app, 'GET', `/sessions/${opened.json.sessionId}`);
  assert.equal(session.json.session.state, 'closed');
});

/* -------------------------------------------------------------------------- */
/* PB-07 cross-site redirect gates                                            */
/* -------------------------------------------------------------------------- */

test('PB-07 redirect to unlisted site returns 403; redirect to another whitelisted site returns 409 and switch-confirm isolates old session', async (t) => {
  const { app, fixture } = await createHarness(t);
  const siteA = await createSite(app, {
    siteId: 'site-redirect-a',
    entryUrl: `${fixture.origin}/`,
    channel: 'proxy',
    persistence: 'ephemeral',
    egressMode: 'internal-allow'
  });
  const siteB = await createSite(app, {
    siteId: 'site-redirect-b',
    entryUrl: 'https://other.example/',
    authority: 'other.example',
    channel: 'proxy',
    persistence: 'ephemeral',
    egressMode: 'public-only'
  });

  const s1 = await openSession(app, { siteId: siteA.siteId });
  const evilRes = await dataRequest(app, 'GET', '/redirect?to=http://evil.example/steal', {
    'x-pb-ticket': s1.json.ticket
  });
  assert.equal(evilRes.status, 403);
  assert.equal(evilRes.json.error, 'site_not_allowed');
  assert.equal(evilRes.json.code, 'site_not_allowed');

  const s2 = await openSession(app, { siteId: siteA.siteId });
  const switchRes = await dataRequest(app, 'GET', '/redirect?to=https://other.example/next', {
    'x-pb-ticket': s2.json.ticket
  });
  assert.equal(switchRes.status, 409);
  assert.equal(switchRes.json.error, 'target_switch_required');
  assert.equal(switchRes.json.targetSiteId, siteB.siteId);

  const switching = await api(app, 'GET', `/sessions/${s2.json.sessionId}`);
  assert.equal(switching.json.session.state, 'switching');

  const confirmed = await api(app, 'POST', `/sessions/${s2.json.sessionId}/switch-confirm`, {
    body: { targetSiteId: siteB.siteId }
  });
  assert.equal(confirmed.status, 201, confirmed.text);
  assert.equal(confirmed.json.siteId, siteB.siteId);
  assert.notEqual(confirmed.json.sessionId, s2.json.sessionId);
  assert.equal(confirmed.json.switchedFrom, s2.json.sessionId);

  const oldSession = await api(app, 'GET', `/sessions/${s2.json.sessionId}`);
  assert.equal(oldSession.json.session.state, 'closed');
});

/* -------------------------------------------------------------------------- */
/* PB-08 one-click proxy -> browser channel                                   */
/* -------------------------------------------------------------------------- */

test('PB-08 overrideChannel browser opens the whitelisted site in the real browser; switch-confirm can also flip proxy session to browser', async (t) => {
  const { app, fixture, remote } = await createHarness(t);
  const site = await createSite(app, {
    siteId: 'site-oneclick',
    entryUrl: `${fixture.origin}/dashboard`,
    channel: 'proxy',
    persistence: 'ephemeral',
    egressMode: 'internal-allow'
  });

  const direct = await openSession(app, { siteId: site.siteId, overrideChannel: 'browser' });
  assert.equal(direct.status, 201, direct.text);
  assert.equal(direct.json.channel, 'browser');
  assert.ok(direct.json.workbenchUrl);
  assert.ok(remote.calls.some((call) => call.method === 'POST' && call.url === '/open'
    && call.body.url === site.entryUrl && call.body.persistence === 'ephemeral'
    && call.body.profileSubdir === ''));

  const proxySession = await openSession(app, { siteId: site.siteId });
  assert.equal(proxySession.status, 201);
  assert.equal(proxySession.json.channel, 'proxy');

  const flipped = await api(app, 'POST', `/sessions/${proxySession.json.sessionId}/switch-confirm`, {
    body: { targetSiteId: site.siteId, overrideChannel: 'browser' }
  });
  assert.equal(flipped.status, 201, flipped.text);
  assert.equal(flipped.json.channel, 'browser');
  assert.equal(flipped.json.switchedFrom, proxySession.json.sessionId);

  const oldProxy = await api(app, 'GET', `/sessions/${proxySession.json.sessionId}`);
  assert.equal(oldProxy.json.session.state, 'closed');

  const invalid = await openSession(app, { siteId: site.siteId, overrideChannel: 'ftp' });
  assert.equal(invalid.status, 400);
});

/* -------------------------------------------------------------------------- */
/* Security red lines: RH-04 diagnostics redaction & debug TTL gate           */
/* -------------------------------------------------------------------------- */

test('RH-04 diagnostics are gated by debugMode and never expose passwords, cookies, tickets or auth', async (t) => {
  const { app, fixture } = await createHarness(t);
  const site = await createSite(app, {
    siteId: 'site-diag',
    entryUrl: `${fixture.origin}/`,
    channel: 'proxy',
    persistence: 'ephemeral',
    egressMode: 'internal-allow'
  });
  const opened = await openSession(app, { siteId: site.siteId });
  const sessionId = opened.json.sessionId;

  const disabled = await api(app, 'GET', `/sessions/${sessionId}/diagnostics`);
  assert.equal(disabled.status, 403);
  assert.equal(disabled.json.code, 'debug_disabled');

  const debugOn = await api(app, 'PUT', '/config', { body: { debugMode: true, debugTtlMinutes: 5 } });
  assert.equal(debugOn.status, 200);
  assert.equal(debugOn.json.debug.enabled, true);
  assert.ok(debugOn.json.debug.remainingSeconds > 0);

  const login = await dataRequest(app, 'GET', `/login?password=${QUERY_SECRET}&token=QUERY_TOKEN_SECRET`, {
    'x-pb-ticket': opened.json.ticket,
    cookie: 'lwt_token=ADMIN_JWT_VALUE; sid=CLIENT_COOKIE_SECRET',
    authorization: `Bearer ${AUTH_SECRET}`
  });
  assert.equal(login.status, 200);
  const sessionCookie = sessionCookieFrom(login);
  await dataRequest(app, 'GET', `/protected?password=${SECOND_QUERY_SECRET}`, { cookie: sessionCookie });

  const diag = await api(app, 'GET', `/sessions/${sessionId}/diagnostics`);
  assert.equal(diag.status, 200);
  assert.equal(diag.json.ok, true);
  assert.ok(Array.isArray(diag.json.diagnostics));
  assert.ok(diag.json.diagnostics.length > 0);

  const serialized = JSON.stringify({ diagnostics: diag.json.diagnostics, logs: app.logs });
  for (const secret of [
    QUERY_SECRET,
    'QUERY_TOKEN_SECRET',
    SECOND_QUERY_SECRET,
    COOKIE_SECRET,
    AUTH_SECRET,
    'ADMIN_JWT_VALUE',
    'CLIENT_COOKIE_SECRET',
    opened.json.ticket,
    sessionCookie ? sessionCookie.split('=')[1] : 'NO_COOKIE'
  ]) {
    assert.ok(!serialized.includes(secret), `sensitive value leaked into diagnostics/logs: ${secret}`);
  }
  for (const entry of diag.json.diagnostics) {
    if (entry.path) assert.ok(!entry.path.includes('?'), `path must not contain query string: ${entry.path}`);
  }
});

/* -------------------------------------------------------------------------- */
/* PB-09 external navigation origin (no loopback URL for remote clients)      */
/* -------------------------------------------------------------------------- */

test('PB-09 proxy navigation fails closed without explicit external origin, keeps browser channel working, and switch-confirm preserves old session', async (t) => {
  const { app, fixture } = await createHarness(t, { allowLoopbackDataPlane: false });
  const proxySite = await createSite(app, {
    siteId: 'site-no-origin',
    entryUrl: `${fixture.origin}/`,
    channel: 'proxy',
    persistence: 'ephemeral',
    egressMode: 'internal-allow'
  });

  const status = await api(app, 'GET', '/status');
  assert.equal(status.status, 200);
  assert.equal(status.json.dataPlane.navigation.ready, false);
  assert.equal(status.json.dataPlane.navigation.code, 'data_plane_origin_unconfigured');

  const blocked = await openSession(app, { siteId: proxySite.siteId });
  assert.equal(blocked.status, 503);
  assert.equal(blocked.json.code, 'data_plane_origin_unconfigured');
  assert.equal(blocked.json.navigationUrl, undefined);
  assert.equal(blocked.json.ticket, undefined);
  assert.ok(String(blocked.json.message || '').includes('dataPlaneOrigin'), 'message must explain the missing config');
  const sessionsAfterBlock = await api(app, 'GET', '/sessions');
  assert.equal(sessionsAfterBlock.json.sessions.length, 0, 'no session may be created when origin is missing');

  const browserSite = await createSite(app, {
    siteId: 'site-browser-no-origin',
    entryUrl: `${fixture.origin}/`,
    channel: 'browser',
    persistence: 'ephemeral',
    egressMode: 'internal-allow'
  });
  const browserOpen = await openSession(app, { siteId: browserSite.siteId });
  assert.equal(browserOpen.status, 201, browserOpen.text);
  assert.equal(browserOpen.json.channel, 'browser');
  assert.equal(browserOpen.json.navigationUrl, undefined);
  const closedBrowser = await api(app, 'DELETE', `/sessions/${browserOpen.json.sessionId}`);
  assert.equal(closedBrowser.status, 200);

  const localOn = await api(app, 'PUT', '/config', { body: { allowLoopbackDataPlane: true } });
  assert.equal(localOn.status, 200);
  const localOpen = await openSession(app, { siteId: proxySite.siteId });
  assert.equal(localOpen.status, 201, localOpen.text);
  assert.equal(localOpen.json.dataOrigin, app.dataAddress().origin);
  assert.ok(localOpen.json.navigationUrl.startsWith(`${app.dataAddress().origin}/?pb_ticket=`));

  const off = await api(app, 'PUT', '/config', { body: { allowLoopbackDataPlane: false } });
  assert.equal(off.status, 200);
  const targetSite = await createSite(app, {
    siteId: 'site-switch-no-origin',
    entryUrl: 'https://other.example/',
    authority: 'other.example',
    channel: 'proxy',
    persistence: 'ephemeral',
    egressMode: 'public-only'
  });
  const switched = await api(app, 'POST', `/sessions/${localOpen.json.sessionId}/switch-confirm`, {
    body: { targetSiteId: targetSite.siteId }
  });
  assert.equal(switched.status, 503);
  assert.equal(switched.json.code, 'data_plane_origin_unconfigured');
  const oldSession = await api(app, 'GET', `/sessions/${localOpen.json.sessionId}`);
  assert.equal(oldSession.json.session.state, 'ready', 'failed switch preflight must not close the existing session');
  const sessionsAfterSwitch = await api(app, 'GET', '/sessions');
  assert.equal(sessionsAfterSwitch.json.sessions.length, 1, 'no switched session may be created');
});

test('PB-09 dataPlaneOrigin validation rejects paths/query/fragment/credentials/loopback and preserves path/query/fragment in navigation URL', async (t) => {
  const { app, fixture } = await createHarness(t, { allowLoopbackDataPlane: false });
  const invalidOrigins = [
    'not-a-url',
    'ftp://data.example.com',
    'https://user:pass@data.example.com',
    'https://data.example.com/base',
    'https://data.example.com/?x=1',
    'https://data.example.com/#frag',
    'http://127.0.0.1:18099',
    'http://localhost:18099',
    'http://0.0.0.0:18099',
    'http://[::1]:18099',
    'http://169.254.169.254'
  ];
  for (const origin of invalidOrigins) {
    const res = await api(app, 'PUT', '/config', { body: { dataPlaneOrigin: origin, allowLoopbackDataPlane: false } });
    assert.equal(res.status, 400, `origin should be rejected: ${origin}`);
    assert.equal(res.json.code, 'invalid_config');
    assert.equal(res.json.error, 'invalid_config');
  }

  const loopbackExplicit = await api(app, 'PUT', '/config', {
    body: { dataPlaneOrigin: 'http://127.0.0.1:18099', allowLoopbackDataPlane: true }
  });
  assert.equal(loopbackExplicit.status, 200, loopbackExplicit.text);
  assert.equal(loopbackExplicit.json.config.dataPlaneOrigin, 'http://127.0.0.1:18099');

  const valid = await api(app, 'PUT', '/config', {
    body: { dataPlaneOrigin: 'https://data.example.com/', allowLoopbackDataPlane: false }
  });
  assert.equal(valid.status, 200, valid.text);
  assert.equal(valid.json.config.dataPlaneOrigin, 'https://data.example.com');

  const status = await api(app, 'GET', '/status');
  assert.equal(status.json.dataPlane.navigation.ready, true);
  assert.equal(status.json.dataPlane.navigation.mode, 'external');
  assert.equal(status.json.dataPlane.navigation.origin, 'https://data.example.com');

  const site = await createSite(app, {
    siteId: 'site-ext-origin',
    entryUrl: `${fixture.origin}/deep/path?foo=1&bar=two#anchor`,
    channel: 'proxy',
    persistence: 'ephemeral',
    egressMode: 'internal-allow'
  });
  assert.equal(new URL(site.entryUrl).hash, '', 'site normalization must still strip fragments');

  const opened = await openSession(app, { siteId: site.siteId });
  assert.equal(opened.status, 201, opened.text);
  assert.equal(opened.json.dataOrigin, 'https://data.example.com');
  const navUrl = new URL(opened.json.navigationUrl);
  assert.equal(navUrl.origin, 'https://data.example.com');
  assert.notEqual(navUrl.hostname, '127.0.0.1');
  assert.equal(navUrl.pathname, '/deep/path');
  assert.equal(navUrl.searchParams.get('foo'), '1');
  assert.equal(navUrl.searchParams.get('bar'), 'two');
  assert.ok(navUrl.searchParams.get('pb_ticket'), 'navigation URL must carry one-time ticket');
  assert.equal(navUrl.hash, '');

  const first = await dataRequest(app, 'GET', `${navUrl.pathname}${navUrl.search}`);
  assert.equal(first.status, 200);
  const replay = await dataRequest(app, 'GET', `${navUrl.pathname}${navUrl.search}`);
  assert.equal(replay.status, 401);
  assert.equal(replay.json.code, 'ticket_invalid');

  const withFragment = new URL(bridge.buildNavigationUrl(
    { entryUrl: 'https://target.example/path?x=1#section' },
    'FIXTURE_TICKET',
    'https://data.example.com'
  ));
  assert.equal(withFragment.origin, 'https://data.example.com');
  assert.equal(withFragment.pathname, '/path');
  assert.equal(withFragment.searchParams.get('x'), '1');
  assert.equal(withFragment.searchParams.get('pb_ticket'), 'FIXTURE_TICKET');
  assert.equal(withFragment.hash, '#section');
});



function withEnv(vars, fn) {
  const saved = {};
  for (const key of Object.keys(vars)) {
    saved[key] = Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined;
    if (vars[key] === undefined) delete process.env[key];
    else process.env[key] = vars[key];
  }
  return Promise.resolve().then(fn).finally(() => {
    for (const key of Object.keys(vars)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
}

test('remote-browser adapter discovers sibling secrets.json bridgeToken from LWT_VOLUMES_ROOT layout', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-pb-volumes-'));
  const siblingToken = 'sibling-remote-bridge-token-value';
  const remote = await startFakeRemote(siblingToken);
  t.after(async () => {
    await remote.close();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const volumesRoot = path.join(root, 'volumes');
  const proxyDir = path.join(volumesRoot, 'proxy-browser');
  const remoteDir = path.join(volumesRoot, 'remote-browser');
  fs.mkdirSync(proxyDir, { recursive: true });
  fs.mkdirSync(remoteDir, { recursive: true });
  fs.writeFileSync(path.join(remoteDir, 'secrets.json'), JSON.stringify({ bridgeToken: siblingToken }), { mode: 0o600 });

  await withEnv({
    LWT_VOLUMES_ROOT: volumesRoot,
    LWT_VOLUME_DIR: proxyDir,
    PROXY_BROWSER_VOLUME_DIR: proxyDir,
    REMOTE_BROWSER_VOLUME_DIR: undefined,
    REMOTE_BROWSER_SECRETS_PATH: undefined,
    REMOTE_BROWSER_BRIDGE_TOKEN: undefined
  }, async () => {
    const adapter = new RemoteBrowserAdapter({
      baseUrl: remote.origin,
      internalSecret: INTERNAL_SECRET
    });
    const status = await adapter.status();
    assert.equal(status.available, true);
    assert.equal(status.statusCode, 200);
    const call = remote.calls.find((item) => item.url === '/status');
    assert.ok(call, 'remote-browser /status must be called');
    assert.equal(call.headers['x-remote-browser-bridge-token'], siblingToken);
    assert.equal(call.headers['x-lwt-internal-secret'], INTERNAL_SECRET);
  });
});

test('remote-browser adapter allows env and explicit config overrides without leaking token', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-pb-override-'));
  const fileToken = 'file-override-bridge-token';
  const remoteFromFile = await startFakeRemote(fileToken);
  const remoteFromConfig = await startFakeRemote('config-override-bridge-token');
  const remoteFromEnv = await startFakeRemote('env-override-bridge-token');
  t.after(async () => {
    await Promise.all([remoteFromFile.close(), remoteFromConfig.close(), remoteFromEnv.close()]);
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const customDir = path.join(root, 'custom-remote');
  fs.mkdirSync(customDir, { recursive: true });
  fs.writeFileSync(path.join(customDir, 'secrets.json'), JSON.stringify({ bridgeToken: fileToken }));

  await withEnv({
    LWT_VOLUMES_ROOT: undefined,
    LWT_VOLUME_DIR: undefined,
    PROXY_BROWSER_VOLUME_DIR: undefined,
    REMOTE_BROWSER_VOLUME_DIR: undefined,
    REMOTE_BROWSER_SECRETS_PATH: undefined,
    REMOTE_BROWSER_BRIDGE_TOKEN: undefined
  }, async () => {
    const byFile = new RemoteBrowserAdapter({ baseUrl: remoteFromFile.origin, secretsPath: path.join(customDir, 'secrets.json') });
    const fileStatus = await byFile.status();
    assert.equal(fileStatus.statusCode, 200);
    assert.equal(remoteFromFile.calls.find((c) => c.url === '/status').headers['x-remote-browser-bridge-token'], fileToken);

    const byConfig = new RemoteBrowserAdapter({
      baseUrl: remoteFromConfig.origin,
      volumeDir: customDir,
      bridgeToken: 'config-override-bridge-token'
    });
    const cfgStatus = await byConfig.status();
    assert.equal(cfgStatus.statusCode, 200);

    await withEnv({ REMOTE_BROWSER_BRIDGE_TOKEN: 'env-override-bridge-token' }, async () => {
      const byEnv = new RemoteBrowserAdapter({ baseUrl: remoteFromEnv.origin, volumeDir: customDir });
      const envStatus = await byEnv.status();
      assert.equal(envStatus.statusCode, 200);
      assert.ok(!JSON.stringify(envStatus).includes('env-override-bridge-token'), 'token must never appear in status output');
      const remoteEnvCall = remoteFromEnv.calls.find((c) => c.url === '/status');
      assert.equal(remoteEnvCall.headers['x-remote-browser-bridge-token'], 'env-override-bridge-token');
    });
  });
});
