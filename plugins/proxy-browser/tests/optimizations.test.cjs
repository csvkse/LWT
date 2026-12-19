'use strict';

/**
 * Regression tests covering security, contract, lifecycle, preview and UI fixes
 * in plugins/proxy-browser.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const pbConfig = require('../lib/config');
const { EgressGuard, classifyIp, isMetadataIp } = require('../lib/egress');
const { SessionManager, parseSetCookie } = require('../lib/session-store');
const {
  createUpstreamRequest,
  rewriteSetCookieForProxy,
  RammerheadAdapter
} = require('../lib/rammerhead-adapter');
const { buildFingerprintPayload } = require('../lib/remote-browser-adapter');
const preview = require('../lib/preview');
const bridge = require('../lib/bridge');

const INTERNAL_SECRET = 'opt-test-internal-secret';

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
/* P0: TLS rejectUnauthorized must default to true (not inverted!)            */
/* -------------------------------------------------------------------------- */

test('createUpstreamRequest enforces rejectUnauthorized=true by default and honors explicit false', async () => {
  const origHttpsRequest = https.request;
  const captured = [];
  https.request = (options) => {
    captured.push(options);
    return { on() {}, once() {}, setTimeout() {}, destroy() {}, end() {} };
  };
  try {
    await createUpstreamRequest({
      target: new URL('https://example.com/path'),
      method: 'GET',
      headers: { host: 'example.com' },
      verified: { address: '93.184.216.34', port: 443 },
      site: {},
      rejectUnauthorized: true
    });
    await createUpstreamRequest({
      target: new URL('https://example.com/path'),
      method: 'GET',
      headers: { host: 'example.com' },
      verified: { address: '93.184.216.34', port: 443 },
      site: {},
      rejectUnauthorized: false
    });
    // Also verify default (undefined) validates certificates.
    await createUpstreamRequest({
      target: new URL('https://example.com/path'),
      method: 'GET',
      headers: { host: 'example.com' },
      verified: { address: '93.184.216.34', port: 443 },
      site: {}
    });
  } finally {
    https.request = origHttpsRequest;
  }

  assert.equal(captured[0].rejectUnauthorized, true, 'rejectUnauthorized=true must NOT be inverted to false');
  assert.deepEqual(captured[0].ALPNProtocols, ['http/1.1'], 'HTTPS upstream must advertise HTTP/1.1 ALPN');
  assert.equal(captured[1].rejectUnauthorized, false, 'explicit rejectUnauthorized=false must disable verification');
  assert.equal(captured[2].rejectUnauthorized, true, 'default rejectUnauthorized must be true');
});

/* -------------------------------------------------------------------------- */
/* P0: EgressGuard special IPv6 ranges, metadata, host-NIC & 18091, proxy     */
/* -------------------------------------------------------------------------- */

test('EgressGuard blocks 6to4/Teredo/NAT64 IPv6 prefixes, metadata in internal-allow, host NIC admin ports, and upstreamProxyUrl self-loop', async () => {
  for (const addr of ['2002:7f00:0001::1', '2001:0000:4136:e378:8000:63bf:3fff:fdd2', '64:ff9b::127.0.0.1', '64:ff9b:1::1', '100::1', '2001:2::1']) {
    const info = classifyIp(addr);
    assert.equal(info.blockedPublic, true, `expected ${addr} to be blocked in public-only mode`);
  }
  assert.equal(isMetadataIp('169.254.169.254'), true);
  assert.equal(isMetadataIp('::ffff:169.254.169.254'), true);
  assert.equal(isMetadataIp('fd00:ec2::254'), true);
  assert.equal(isMetadataIp('93.184.216.34'), false);

  const guard = new EgressGuard({
    localAddresses: ['10.126.1.70'],
    resolve: async (host) => {
      if (host === 'self-nic.test') return [{ address: '10.126.1.70', family: 4 }];
      if (host === 'meta.test') return [{ address: '169.254.169.254', family: 4 }];
      if (host === 'remote-browser.local') return [{ address: '127.0.0.1', family: 4 }];
      return [{ address: '93.184.216.34', family: 4 }];
    }
  });

  // internal-allow blocks host NIC + admin port
  await assert.rejects(
    () => guard.check('http://self-nic.test:5272/', {
      site: { siteId: 's1', authority: 'self-nic.test', entryUrl: 'http://self-nic.test:5272/', egressMode: 'internal-allow' }
    }),
    (err) => err.code === 'self_loop_blocked'
  );

  // internal-allow blocks remote-browser default plugin port 18091
  await assert.rejects(
    () => guard.check('http://remote-browser.local:18091/', {
      site: { siteId: 's2', authority: 'remote-browser.local', entryUrl: 'http://remote-browser.local:18091/', egressMode: 'internal-allow' }
    }),
    (err) => err.code === 'self_loop_blocked'
  );

  // internal-allow still blocks cloud metadata IP
  await assert.rejects(
    () => guard.check('http://meta.test/', {
      site: { siteId: 's3', authority: 'meta.test', entryUrl: 'http://meta.test/', egressMode: 'internal-allow' }
    }),
    (err) => err.code === 'blocked_ip'
  );

  // upstreamProxyUrl validation blocks self-loop/admin/metadata/host-NIC
  assert.throws(() => guard.checkUpstreamProxySync('http://127.0.0.1:5270'), (err) => err.code === 'upstream_proxy_blocked');
  assert.throws(() => guard.checkUpstreamProxySync('http://10.126.1.70:5272'), (err) => err.code === 'upstream_proxy_blocked');
  assert.throws(() => guard.checkUpstreamProxySync('http://127.0.0.1:18091'), (err) => err.code === 'upstream_proxy_blocked');
  assert.throws(() => guard.checkUpstreamProxySync('http://169.254.169.254'), (err) => err.code === 'upstream_proxy_blocked');
  assert.equal(guard.checkUpstreamProxySync('http://proxy.example.com:8080').ok, true);
});

/* -------------------------------------------------------------------------- */
/* P0: WebSocket Origin validation & honest Rammerhead status & Cookie flags  */
/* -------------------------------------------------------------------------- */

test('RammerheadAdapter status reports integrated when package dir exists and standby before first session', (t) => {
  const volumeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-pb-rh-'));
  t.after(() => { try { fs.rmSync(volumeDir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const rhDir = path.join(volumeDir, 'runtime', 'rammerhead');
  fs.mkdirSync(rhDir, { recursive: true });
  fs.writeFileSync(path.join(rhDir, 'package.json'), JSON.stringify({ name: 'rammerhead', version: '1.0.0' }));

  const adapter = new RammerheadAdapter({ volumeDir });
  const status = adapter.status();
  assert.equal(status.rammerheadInstalled, true);
  assert.equal(status.rammerheadIntegrated, true);
  assert.equal(status.rammerheadRunning, false);
  assert.equal(status.engine, 'builtin-forwarder');
});

const INSTALLED_RH_DIR = '/app/data/plugins_data/volumes/proxy-browser/runtime/versions/rammerhead-1.2.64/node_modules/rammerhead';
test('Rammerhead opt-in engine rewrites HTML, enforces EgressGuard, blocks cross-session & unauth access, and cleans up sessions', {
  skip: !fs.existsSync(path.join(INSTALLED_RH_DIR, 'src', 'index.js'))
}, async (t) => {
  const volumeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-pb-rh-live-'));
  const fixtureHits = [];
  const fixture = http.createServer((req, res) => {
    fixtureHits.push({ url: req.url, headers: { ...req.headers } });
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'x-frame-options': 'SAMEORIGIN',
      'cross-origin-opener-policy': 'same-origin-allow-popups',
      'cross-origin-resource-policy': 'same-origin'
    });
    res.end('<!doctype html><html><head><title>RH Fixture</title></head><body><img id="logo" src="/img/logo.png"><a id="ext" href="/video" target="_blank">Video</a><a href="/next">Next</a><script>window.x = fetch("/api/data");</script></body></html>');
  });
  const fixturePort = await listen(fixture);
  const prevEnv = process.env.PROXY_BROWSER_RAMMERHEAD_DIR;
  process.env.PROXY_BROWSER_RAMMERHEAD_DIR = INSTALLED_RH_DIR;
  const app = await bridge.startApp({
    volumeDir,
    controlPort: 0,
    dataPort: 0,
    internalSecret: INTERNAL_SECRET,
    egressGuard: new EgressGuard({
      sites: () => pbConfig.loadSites(),
      pluginPorts: []
    })
  });
  t.after(async () => {
    if (prevEnv === undefined) delete process.env.PROXY_BROWSER_RAMMERHEAD_DIR;
    else process.env.PROXY_BROWSER_RAMMERHEAD_DIR = prevEnv;
    await app.stop();
    await closeServer(fixture);
    try { fs.rmSync(volumeDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  await httpRequest(app.controlAddress().origin, 'PUT', '/config', {
    headers: { 'x-lwt-internal-secret': INTERNAL_SECRET },
    body: { enabled: true, riskNoticeAckVersion: bridge.RISK_NOTICE_VERSION, allowLoopbackDataPlane: true }
  });
  const siteRes = await httpRequest(app.controlAddress().origin, 'POST', '/sites', {
    headers: { 'x-lwt-internal-secret': INTERNAL_SECRET },
    body: {
      siteId: 'rh-site',
      entryUrl: `http://127.0.0.1:${fixturePort}/`,
      channel: 'proxy',
      proxyEngine: 'rammerhead',
      egressMode: 'internal-allow'
    }
  });
  assert.equal(siteRes.status, 201);
  assert.equal(siteRes.json.site.proxyEngine, 'rammerhead');

  const opened = await httpRequest(app.controlAddress().origin, 'POST', '/sessions', {
    headers: { 'x-lwt-internal-secret': INTERNAL_SECRET },
    body: { siteId: 'rh-site' }
  });
  assert.equal(opened.status, 201);
  const dataOrigin = app.dataAddress().origin;

  // 1. Ticket redemption redirects into /<32-hex-rhId>/<entryUrl> with lwt_pb_session cookie.
  const firstHop = await httpRequest(dataOrigin, 'GET', `/?pb_ticket=${encodeURIComponent(opened.json.ticket)}`);
  assert.equal(firstHop.status, 302, firstHop.text);
  const loc = firstHop.headers.location;
  assert.match(loc, /^\/[a-f0-9]{32}\/http:\/\/127\.0\.0\.1:/);
  const rhId = loc.slice(1, 33);
  const cookie = (firstHop.headers['set-cookie'] || []).find((c) => c.startsWith('lwt_pb_session=')).split(';')[0];
  assert.ok(cookie);

  // 2. Unauthenticated access to Rammerhead routes is rejected with 401.
  const unauthPage = await httpRequest(dataOrigin, 'GET', loc);
  assert.equal(unauthPage.status, 401);
  const unauthJs = await httpRequest(dataOrigin, 'GET', '/rammerhead.js');
  assert.equal(unauthJs.status, 401);

  // 3. Authenticated request returns Hammerhead-rewritten HTML!
  const rewritten = await httpRequest(dataOrigin, 'GET', loc, {
    headers: {
      cookie,
      accept: 'text/html,application/xhtml+xml',
      'x-lwt-token': 'MUST_BE_STRIPPED',
      authorization: 'Bearer SECRET_AUTH'
    }
  });
  assert.equal(rewritten.status, 200, rewritten.text);
  assert.ok(rewritten.text.includes('hammerhead.js') && rewritten.text.includes('rammerhead.js'), 'HTML must be rewritten by Rammerhead');
  assert.ok(rewritten.text.includes(`/${rhId}/http://127.0.0.1:${fixturePort}/img/logo.png`), 'img src must be rewritten through proxy (forceProxySrcForImage)');
  assert.ok(/id="ext"[^>]*target="_top"/.test(rewritten.text), 'target=_blank must be rewritten to _top (no 500x500 popup)');
  assert.equal(rewritten.headers['x-frame-options'], undefined, 'X-Frame-Options must be stripped on proxied content');
  assert.equal(rewritten.headers['cross-origin-opener-policy'], undefined, 'COOP must be stripped on proxied content');
  assert.equal(rewritten.headers['cross-origin-resource-policy'], undefined, 'CORP must be stripped on proxied content');
  assert.equal(fixtureHits[0].headers['x-lwt-token'], undefined);
  assert.equal(fixtureHits[0].headers.authorization, undefined);

  // 4. Cross-session Rammerhead ID is rejected with 403 session_mismatch.
  const fakeRhId = 'deadbeef'.repeat(4);
  const cross = await httpRequest(dataOrigin, 'GET', `/${fakeRhId}/http://127.0.0.1:${fixturePort}/`, { headers: { cookie } });
  assert.equal(cross.status, 403);
  assert.equal(cross.json.code, 'session_mismatch');

  // 5. EgressGuard blocks unlisted host inside Rammerhead (zero outbound!).
  const before = fixtureHits.length;
  const blocked = await httpRequest(dataOrigin, 'GET', `/${rhId}/http://evil.example/secret`, { headers: { cookie } });
  assert.equal(blocked.status, 403, blocked.text);
  assert.equal(blocked.json.code, 'site_not_allowed');
  assert.equal(fixtureHits.length, before);

  // 6. file:// is always blocked inside Rammerhead.
  const fileBlocked = await httpRequest(dataOrigin, 'GET', `/${rhId}/file:///etc/passwd`, { headers: { cookie } });
  assert.equal(fileBlocked.status, 403);

  // 6b. Anonymous same-origin Hammerhead subresource (!a! and *<wid>!a!) succeeds without cookie,
  //     while cross-site/missing fetch metadata stays blocked with 401.
  const anonOk = await httpRequest(dataOrigin, 'GET', `/${rhId}!a!2!s*127.0.0.1/http://127.0.0.1:${fixturePort}/api/avg`, {
    headers: { 'sec-fetch-site': 'same-origin' }
  });
  assert.equal(anonOk.status, 200, anonOk.text);
  const anonChildWinOk = await httpRequest(dataOrigin, 'GET', `/${rhId}*11719!a!2!s*127.0.0.1/http://127.0.0.1:${fixturePort}/api/avg2`, {
    headers: { referer: `${dataOrigin}/${rhId}/http://127.0.0.1:${fixturePort}/` }
  });
  assert.equal(anonChildWinOk.status, 200, anonChildWinOk.text);
  const anonCrossBlocked = await httpRequest(dataOrigin, 'GET', `/${rhId}!a!2!s*127.0.0.1/http://127.0.0.1:${fixturePort}/api/avg`, {
    headers: { 'sec-fetch-site': 'cross-site' }
  });
  assert.equal(anonCrossBlocked.status, 401);

  // 7. Closing the LWT session immediately destroys the Rammerhead session.
  const statusBefore = await httpRequest(app.controlAddress().origin, 'GET', '/status', {
    headers: { 'x-lwt-internal-secret': INTERNAL_SECRET }
  });
  assert.equal(statusBefore.json.dataPlane.rammerheadRunning, true);
  assert.equal(statusBefore.json.dataPlane.rammerheadSessions, 1);

  await httpRequest(app.controlAddress().origin, 'DELETE', `/sessions/${opened.json.sessionId}`, {
    headers: { 'x-lwt-internal-secret': INTERNAL_SECRET }
  });
  const statusAfter = await httpRequest(app.controlAddress().origin, 'GET', '/status', {
    headers: { 'x-lwt-internal-secret': INTERNAL_SECRET }
  });
  assert.equal(statusAfter.json.dataPlane.rammerheadSessions, 0);
});

test('rewriteSetCookieForProxy strips Secure only when requested for plain HTTP data plane', () => {
  const raw = 'sid=abc; Path=/; Domain=.example.com; Secure; HttpOnly; SameSite=Lax';
  assert.equal(rewriteSetCookieForProxy(raw), 'sid=abc; Path=/; Secure; HttpOnly; SameSite=Lax');
  assert.equal(rewriteSetCookieForProxy(raw, { stripSecure: true }), 'sid=abc; Path=/; HttpOnly; SameSite=Lax');
});

test('data plane rejects mismatched WebSocket Origin and sets Secure cookie for HTTPS dataPlaneOrigin', async (t) => {
  const volumeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-pb-ws-'));
  const fixture = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  let upgraded = 0;
  fixture.on('upgrade', (_req, socket) => {
    upgraded += 1;
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.end();
  });
  const fixturePort = await listen(fixture);
  const app = await bridge.startApp({
    volumeDir,
    controlPort: 0,
    dataPort: 0,
    internalSecret: INTERNAL_SECRET,
    egressGuard: new EgressGuard({ sites: () => pbConfig.loadSites(), pluginPorts: [] })
  });
  t.after(async () => {
    await app.stop();
    await closeServer(fixture);
    try { fs.rmSync(volumeDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const cfg = await httpRequest(app.controlAddress().origin, 'PUT', '/config', {
    headers: { 'x-lwt-internal-secret': INTERNAL_SECRET },
    body: {
      enabled: true,
      riskNoticeAckVersion: bridge.RISK_NOTICE_VERSION,
      dataPlaneOrigin: 'https://pb-data.example.com'
    }
  });
  assert.equal(cfg.status, 200);

  await httpRequest(app.controlAddress().origin, 'POST', '/sites', {
    headers: { 'x-lwt-internal-secret': INTERNAL_SECRET },
    body: {
      siteId: 'ws-sec',
      entryUrl: `http://127.0.0.1:${fixturePort}/`,
      channel: 'proxy',
      egressMode: 'internal-allow'
    }
  });

  const opened = await httpRequest(app.controlAddress().origin, 'POST', '/sessions', {
    headers: { 'x-lwt-internal-secret': INTERNAL_SECRET },
    body: { siteId: 'ws-sec' }
  });
  assert.equal(opened.status, 201);

  // HTTPS dataPlaneOrigin => lwt_pb_session cookie carries Secure
  const res = await httpRequest(app.dataAddress().origin, 'GET', '/', {
    headers: { 'x-pb-ticket': opened.json.ticket }
  });
  assert.equal(res.status, 200);
  const setCookie = (res.headers['set-cookie'] || []).find((c) => c.startsWith('lwt_pb_session='));
  assert.ok(setCookie && /;\s*Secure\b/i.test(setCookie), `expected Secure cookie, got: ${setCookie}`);

  // Mismatched WebSocket Origin => 403 ws_origin_mismatch
  const opened2 = await httpRequest(app.controlAddress().origin, 'POST', '/sessions', {
    headers: { 'x-lwt-internal-secret': INTERNAL_SECRET },
    body: { siteId: 'ws-sec' }
  });
  const dataUrl = new URL(app.dataAddress().origin);
  const wsResponse = await new Promise((resolve) => {
    const client = net.connect({ host: dataUrl.hostname, port: Number(dataUrl.port) }, () => {
      client.write([
        'GET /ws HTTP/1.1',
        `Host: ${dataUrl.host}`,
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        `Origin: https://evil.example.com`,
        `X-PB-Ticket: ${opened2.json.ticket}`,
        '',
        ''
      ].join('\r\n'));
    });
    let raw = '';
    client.on('data', (chunk) => { raw += chunk.toString('utf8'); });
    client.on('end', () => resolve(raw));
    client.on('error', () => resolve(raw));
  });
  assert.match(wsResponse, /^HTTP\/1\.1 403 /);
  assert.ok(wsResponse.includes('ws_origin_mismatch'));
  assert.equal(upgraded, 0);
});

/* -------------------------------------------------------------------------- */
/* P1: Session bounding, policy-change teardown, secret/state safety          */
/* -------------------------------------------------------------------------- */

test('SessionManager bounds retained inactive sessions, uses injected now() for Max-Age, and preserves corrupt encrypted state', (t) => {
  const volumeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-pb-sess-'));
  t.after(() => { try { fs.rmSync(volumeDir, { recursive: true, force: true }); } catch { /* ignore */ } });

  const parsed = parseSetCookie('a=1; Max-Age=10', 'https://example.com/', 1000);
  assert.equal(parsed.expiresAtMs, 11000);

  const mgr = new SessionManager({ volumeDir, maxSessions: 10, maxRetainedSessions: 3, autoTimer: false });
  const site = { siteId: 's-mem', entryUrl: 'https://example.com/', authority: 'example.com', channel: 'proxy', persistence: 'ephemeral' };
  for (let i = 0; i < 6; i += 1) {
    const s = mgr.createSession({ site });
    mgr.closeSession(s.sessionId);
  }
  assert.equal(mgr.sessions.size, 3, 'inactive sessions must be evicted past maxRetainedSessions');

  // Corrupt encrypted state file must NOT be overwritten when closing the session.
  const persistSite = { siteId: 's-corrupt', entryUrl: 'https://example.com/', authority: 'example.com', channel: 'proxy', persistence: 'persistent' };
  const dir = mgr.persistentDir('s-corrupt');
  fs.mkdirSync(dir, { recursive: true });
  const stateFile = mgr.persistentStatePath('s-corrupt');
  const sentinel = 'CORRUPT_ORIGINAL_BYTES';
  fs.writeFileSync(stateFile, sentinel, 'utf8');

  const s = mgr.createSession({ site: persistSite });
  mgr.markStarting(s.sessionId);
  mgr.markReady(s.sessionId);
  assert.equal(mgr.publicSession(s).persistentStateError, 'state_corrupt');
  mgr.closeSession(s.sessionId);
  assert.equal(fs.readFileSync(stateFile, 'utf8'), sentinel, 'corrupt state.enc must never be overwritten silently');
});

test('config.loadSecrets refuses to silently overwrite corrupted key when state.enc exists and exports writeJsonAtomic', (t) => {
  const volumeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-pb-cfg-'));
  const prev = process.env.PROXY_BROWSER_VOLUME_DIR;
  process.env.PROXY_BROWSER_VOLUME_DIR = volumeDir;
  t.after(() => {
    if (prev === undefined) delete process.env.PROXY_BROWSER_VOLUME_DIR;
    else process.env.PROXY_BROWSER_VOLUME_DIR = prev;
    try { fs.rmSync(volumeDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  assert.equal(typeof pbConfig.writeJsonAtomic, 'function');

  // Create encrypted state marker + corrupted secrets.json
  const stateDir = path.join(volumeDir, 'storage', 'sessions', 'alpha');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'state.enc'), 'encrypted');
  fs.writeFileSync(path.join(volumeDir, 'secrets.json'), '{broken-json');
  assert.throws(() => pbConfig.loadSecrets(), /encryption_key_corrupt/);

  // Malformed sites entry is surfaced in loadSiteIssues and backed up on saveSites
  fs.writeFileSync(path.join(volumeDir, 'sites.json'), JSON.stringify([
    { siteId: 'ok-site', entryUrl: 'https://example.com/' },
    { siteId: 'bad site id!!', entryUrl: 'not-a-url' }
  ]));
  const issues = pbConfig.loadSiteIssues();
  assert.equal(issues.length, 1);
  pbConfig.upsertSite({ siteId: 'ok-site', entryUrl: 'https://example.com/' });
  const backups = fs.readdirSync(volumeDir).filter((f) => f.startsWith('sites.json.invalid.') && f.endsWith('.bak'));
  assert.equal(backups.length, 1, 'malformed sites.json must be backed up before overwriting');
});

test('updating or deleting a site closes its active sessions', async (t) => {
  const volumeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-pb-policy-'));
  const fixture = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const port = await listen(fixture);
  const app = await bridge.startApp({
    volumeDir,
    controlPort: 0,
    dataPort: 0,
    internalSecret: INTERNAL_SECRET,
    egressGuard: new EgressGuard({ sites: () => pbConfig.loadSites(), pluginPorts: [] })
  });
  t.after(async () => {
    await app.stop();
    await closeServer(fixture);
    try { fs.rmSync(volumeDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  await httpRequest(app.controlAddress().origin, 'PUT', '/config', {
    headers: { 'x-lwt-internal-secret': INTERNAL_SECRET },
    body: { enabled: true, riskNoticeAckVersion: bridge.RISK_NOTICE_VERSION, allowLoopbackDataPlane: true }
  });
  await httpRequest(app.controlAddress().origin, 'POST', '/sites', {
    headers: { 'x-lwt-internal-secret': INTERNAL_SECRET },
    body: { siteId: 'site-pol', entryUrl: `http://127.0.0.1:${port}/`, channel: 'proxy', egressMode: 'internal-allow' }
  });
  const s1 = await httpRequest(app.controlAddress().origin, 'POST', '/sessions', {
    headers: { 'x-lwt-internal-secret': INTERNAL_SECRET },
    body: { siteId: 'site-pol' }
  });
  assert.equal(s1.status, 201);

  const upd = await httpRequest(app.controlAddress().origin, 'PUT', '/sites/site-pol', {
    headers: { 'x-lwt-internal-secret': INTERNAL_SECRET },
    body: { egressMode: 'public-only' }
  });
  assert.equal(upd.status, 200);
  assert.ok(upd.json.closedSessions.includes(s1.json.sessionId));

  const s2 = await httpRequest(app.controlAddress().origin, 'POST', '/sessions', {
    headers: { 'x-lwt-internal-secret': INTERNAL_SECRET },
    body: { siteId: 'site-pol' }
  });
  assert.equal(s2.status, 201);

  const del = await httpRequest(app.controlAddress().origin, 'DELETE', '/sites/site-pol', {
    headers: { 'x-lwt-internal-secret': INTERNAL_SECRET }
  });
  assert.equal(del.status, 200);
  assert.ok(del.json.closedSessions.includes(s2.json.sessionId));
});

/* -------------------------------------------------------------------------- */
/* P2: remote-browser locale inference, preview search scoring & GBK          */
/* -------------------------------------------------------------------------- */

test('remote-browser buildFingerprintPayload infers locale from acceptLanguage when omitted', () => {
  const payload = buildFingerprintPayload({ acceptLanguage: 'ja-JP,ja;q=0.9,en;q=0.8', viewport: '1280x720' }, {});
  assert.equal(payload.locale, 'ja-JP');
  assert.equal(payload.screenGeometry, '1280x720x24');
  const explicit = buildFingerprintPayload({ locale: 'en-GB', acceptLanguage: 'zh-CN,zh;q=0.9' }, {});
  assert.equal(explicit.locale, 'en-GB');
});

test('preview prefers search form over unrelated top form', () => {
  const site = {
    siteId: 'score',
    authority: 'example.com',
    entryUrl: 'https://example.com/',
    allowedResourceHosts: []
  };
  const html = `<!doctype html><html><body>
    <form action="/filter" method="get"><input type="text" name="tag"><button type="submit">Filter</button></form>
    <form action="/search" method="get"><input type="search" name="q" placeholder="Search"><button type="submit">Go</button></form>
  </body></html>`;
  const parsed = preview.parsePreviewHtml(html, site.entryUrl, site, 'page-1', preview.LIMITS);
  const form = parsed.model.nodes.find((n) => n.t === 'form');
  assert.ok(form);
  const spec = parsed.maps.forms.get(form.formId);
  assert.ok(spec.actionUrl.endsWith('/search'));
  assert.ok(spec.schema.q);
});

test('unrestrictedDebugMode enables permanent debug, allows public hosts only, still blocks private/metadata/loopback, and supports quick-allow API', async (t) => {
  const volumeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-pb-unrest-'));
  const guard = new EgressGuard({
    sites: () => pbConfig.loadSites(),
    localAddresses: ['10.126.1.70'],
    resolve: async (host) => {
      if (host === 'cdn.public.test') return [{ address: '93.184.216.34', family: 4 }];
      if (host === 'priv.internal.test') return [{ address: '10.0.0.5', family: 4 }];
      if (host === 'loop.local.test') return [{ address: '127.0.0.1', family: 4 }];
      if (host === 'meta.cloud.test') return [{ address: '169.254.169.254', family: 4 }];
      return [{ address: '93.184.216.34', family: 4 }];
    }
  });
  const app = await bridge.startApp({
    volumeDir,
    controlPort: 0,
    dataPort: 0,
    internalSecret: INTERNAL_SECRET,
    egressGuard: guard
  });
  t.after(async () => {
    await app.stop();
    try { fs.rmSync(volumeDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const ctrl = (method, p, body) => httpRequest(app.controlAddress().origin, method, p, {
    headers: { 'x-lwt-internal-secret': INTERNAL_SECRET },
    body
  });

  const site = (await ctrl('POST', '/sites', {
    siteId: 's-unrest',
    entryUrl: 'https://origin.example.com/',
    channel: 'proxy',
    egressMode: 'public-only',
    allowedResourceHosts: ['static.example.com']
  })).json.site;

  // Default: unlisted public host is blocked.
  await assert.rejects(() => guard.check('https://cdn.public.test/a.png', { site }), (err) => err.code === 'site_not_allowed');

  // Enable unrestrictedDebugMode.
  const on = await ctrl('PUT', '/config', { enabled: true, unrestrictedDebugMode: true });
  assert.equal(on.status, 200);
  assert.equal(on.json.debug.enabled, true);
  assert.equal(on.json.debug.unrestricted, true);
  assert.equal(on.json.debug.permanent, true);
  assert.ok(on.json.debug.maxSessions >= 32);
  assert.equal(on.json.debug.idleTimeoutMinutes, 0);

  // Unlisted PUBLIC host is allowed with debugPublicOverride=true.
  const pubOk = await guard.check('https://cdn.public.test/a.png', { site });
  assert.equal(pubOk.ok, true);
  assert.equal(pubOk.debugPublicOverride, true);

  // Non-public targets remain STRICTLY BLOCKED even in unrestrictedDebugMode!
  await assert.rejects(() => guard.check('http://priv.internal.test/', { site }), (err) => err.code === 'blocked_ip');
  await assert.rejects(() => guard.check('http://loop.local.test:5272/', { site }), (err) => err.code === 'blocked_ip');
  await assert.rejects(() => guard.check('http://meta.cloud.test/', { site }), (err) => err.code === 'blocked_ip');
  await assert.rejects(() => guard.check('http://10.126.1.70:5272/', { site }), (err) => err.code === 'blocked_ip');

  // Diagnostic aggregation + quick-allow API appends host without wiping existing ones.
  app.sessionManager.recordDiagnostic({
    event: 'egress.debug_public_allowed', siteId: 's-unrest', host: 'cdn.public.test', result: 'debug_public_allowed'
  });
  const obs = await ctrl('GET', '/diagnostics/observed-hosts');
  assert.equal(obs.status, 200);
  assert.ok(obs.json.hosts.some((h) => h.host === 'cdn.public.test' && h.siteId === 's-unrest'));

  const added = await ctrl('POST', '/sites/s-unrest/allowed-hosts', { host: 'cdn.public.test' });
  assert.equal(added.status, 200);
  assert.deepEqual(added.json.site.allowedResourceHosts, ['static.example.com', 'cdn.public.test']);

  // Disable unrestrictedDebugMode => strict whitelist immediately restored.
  const off = await ctrl('PUT', '/config', { unrestrictedDebugMode: false });
  assert.equal(off.status, 200);
  assert.equal(off.json.debug.unrestricted, false);
  await assert.rejects(() => guard.check('https://other.public.test/x.js', { site: added.json.site }), (err) => err.code === 'site_not_allowed');
});

test('EgressGuard caches DNS resolutions when dnsCacheTtlMs > 0 and still enforces IP validation on hits', async () => {
  let calls = 0;
  const guard = new EgressGuard({
    dnsCacheTtlMs: 30000,
    resolve: async () => {
      calls += 1;
      return [{ address: '93.184.216.34', family: 4 }];
    }
  });
  const site = { siteId: 's-cache', authority: 'example.com', entryUrl: 'https://example.com/', egressMode: 'public-only' };
  await guard.check('https://example.com/1', { site });
  await guard.check('https://example.com/2', { site });
  assert.equal(calls, 1, 'second lookup within TTL must hit DNS cache');
});

test('EgressGuard skips local DNS pollution only when useUpstreamProxy is true, keeping metadata/literal/whitelist checks strict', async () => {
  let resolveCalls = 0;
  const guard = new EgressGuard({
    resolve: async () => {
      resolveCalls += 1;
      return [{ address: '104.244.42.197', family: 4 }, { address: '2001::1', family: 6 }];
    }
  });
  const site = {
    siteId: 's-yt',
    authority: 'www.youtube.com',
    entryUrl: 'https://www.youtube.com/',
    egressMode: 'public-only'
  };
  // Without upstream proxy: polluted 2001::1 fails closed.
  await assert.rejects(() => guard.check('https://www.youtube.com/', { site }), (err) => err.code === 'blocked_ip');
  assert.equal(resolveCalls, 1);

  // With validated upstream proxy: domain skips local DNS and returns remoteDns=true.
  const ok = await guard.check('https://www.youtube.com/', { site, useUpstreamProxy: true });
  assert.equal(ok.ok, true);
  assert.equal(ok.remoteDns, true);
  assert.equal(resolveCalls, 1, 'must not call local DNS for domain when useUpstreamProxy is true');

  // Metadata host, literal private/loopback/teredo IPs, and unlisted hosts remain strictly blocked.
  await assert.rejects(
    () => guard.check('http://metadata.google.internal/', { site: { ...site, allowedResourceHosts: ['metadata.google.internal'] }, useUpstreamProxy: true }),
    (err) => err.code === 'blocked_ip'
  );
  await assert.rejects(
    () => guard.check('http://127.0.0.1:5270/', { site: { ...site, allowedResourceHosts: ['127.0.0.1'] }, useUpstreamProxy: true }),
    (err) => err.code === 'blocked_ip'
  );
  await assert.rejects(
    () => guard.check('http://[2001::1]/', { site: { ...site, allowedResourceHosts: ['2001::1'] }, useUpstreamProxy: true }),
    (err) => err.code === 'blocked_ip'
  );
  await assert.rejects(
    () => guard.check('https://evil.example/', { site, useUpstreamProxy: true }),
    (err) => err.code === 'site_not_allowed'
  );
});

test('RammerheadEngine routes requests through site.upstreamProxyUrl even when local DNS is polluted', {
  skip: !fs.existsSync(path.join(INSTALLED_RH_DIR, 'src', 'index.js'))
}, async (t) => {
  const volumeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-pb-rh-proxy-'));
  const proxyHits = [];
  const mockProxy = http.createServer((req, res) => {
    proxyHits.push(req.url);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body><title>Via Proxy</title><h1>Proxied OK</h1></body></html>');
  });
  const proxyPort = await listen(mockProxy);
  const prevEnv = process.env.PROXY_BROWSER_RAMMERHEAD_DIR;
  process.env.PROXY_BROWSER_RAMMERHEAD_DIR = INSTALLED_RH_DIR;
  const app = await bridge.startApp({
    volumeDir,
    controlPort: 0,
    dataPort: 0,
    internalSecret: INTERNAL_SECRET,
    egressGuard: new EgressGuard({
      sites: () => pbConfig.loadSites(),
      pluginPorts: [],
      resolve: async (host) => {
        if (host === 'polluted.example.test') return [{ address: '2001::1', family: 6 }];
        return [{ address: '127.0.0.1', family: 4 }];
      }
    })
  });
  t.after(async () => {
    if (prevEnv === undefined) delete process.env.PROXY_BROWSER_RAMMERHEAD_DIR;
    else process.env.PROXY_BROWSER_RAMMERHEAD_DIR = prevEnv;
    await app.stop();
    await closeServer(mockProxy);
    try { fs.rmSync(volumeDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  await httpRequest(app.controlAddress().origin, 'PUT', '/config', {
    headers: { 'x-lwt-internal-secret': INTERNAL_SECRET },
    body: { enabled: true, riskNoticeAckVersion: bridge.RISK_NOTICE_VERSION, allowLoopbackDataPlane: true }
  });
  const created = await httpRequest(app.controlAddress().origin, 'POST', '/sites', {
    headers: { 'x-lwt-internal-secret': INTERNAL_SECRET },
    body: {
      siteId: 'yt-mock',
      entryUrl: 'http://polluted.example.test/',
      channel: 'proxy',
      proxyEngine: 'rammerhead',
      egressMode: 'public-only',
      upstreamProxyUrl: `http://127.0.0.1:${proxyPort}`
    }
  });
  assert.equal(created.status, 201, created.text);

  const opened = await httpRequest(app.controlAddress().origin, 'POST', '/sessions', {
    headers: { 'x-lwt-internal-secret': INTERNAL_SECRET },
    body: { siteId: 'yt-mock' }
  });
  assert.equal(opened.status, 201, opened.text);
  const hop1 = await httpRequest(app.dataAddress().origin, 'GET', `/?pb_ticket=${encodeURIComponent(opened.json.ticket)}`);
  assert.equal(hop1.status, 302);
  const cookie = (hop1.headers['set-cookie'] || []).find((c) => c.startsWith('lwt_pb_session=')).split(';')[0];
  const hop2 = await httpRequest(app.dataAddress().origin, 'GET', hop1.headers.location, {
    headers: { cookie, accept: 'text/html,application/xhtml+xml' }
  });
  assert.equal(hop2.status, 200, hop2.text);
  assert.ok(hop2.text.includes('Proxied OK'));
  assert.ok(proxyHits.some((u) => u.startsWith('http://polluted.example.test/')), `expected proxy hit, got: ${JSON.stringify(proxyHits)}`);
});
