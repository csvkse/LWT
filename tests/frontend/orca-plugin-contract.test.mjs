import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { once } from 'node:events';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PLUGIN_DIR = path.join(ROOT, 'plugins', 'orca');

test('ORCA-01: manifest declares unique Resident ports and subpath_proxy ingress', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'plugin.json'), 'utf8'));
  assert.equal(manifest.manifestVersion, 3);
  assert.equal(manifest.id, 'orca');
  assert.equal(manifest.profile, 'Resident');
  assert.equal(manifest.network.port, 18105);
  assert.equal(manifest.network.extraPorts[0].port, 18106);
  assert.equal(manifest.ingress.enabled, true);
  assert.equal(manifest.ingress.routes[0].transport.mode, 'subpath_proxy');
  assert.equal(manifest.ingress.routes[0].security.auth, 'platform_session');
});

test('ORCA-02: web proxy serves relative web-index.html, injects iOS shim, and gates WS upgrades', { timeout: 10000 }, async (t) => {
  const prevPrefix = process.env.LWT_INGRESS_PREFIX;
  delete process.env.LWT_INGRESS_PREFIX;
  const wpPath = path.join(PLUGIN_DIR, 'lib', 'web-proxy.js');
  delete require.cache[wpPath];
  t.after(() => {
    if (prevPrefix === undefined) delete process.env.LWT_INGRESS_PREFIX;
    else process.env.LWT_INGRESS_PREFIX = prevPrefix;
  });
  const { createWebProxy, buildShimScript } = require(wpPath);
  const shim = buildShimScript(18106);
  assert.ok(shim.includes('lwt-orca-ios-fix'));
  assert.ok(shim.includes('font-size:16px!important'));
  assert.ok(shim.includes("typeof document === 'undefined'"));

  const upgrades = [];
  const upstream = http.createServer((req, res) => {
    if (req.url === '/web-index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><head><script type="module" src="./assets/index.js"></script></head><body>ok</body></html>');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  upstream.on('upgrade', (req, socket) => {
    upgrades.push({ url: req.url, host: req.headers.host, origin: req.headers.origin });
    const accept = createHash('sha1')
      .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.end(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  });

  const proxy = createWebProxy({
    getPort: () => upstream.address().port,
    authorized: (req) => req.headers.cookie === 'mock=ok'
  });
  const ingress = http.createServer((req, res) => {
    req.url = req.url.slice('/plugins/orca'.length);
    proxy.handle(req, res);
  });
  ingress.on('upgrade', (req, socket, head) => {
    req.url = req.url.slice('/plugins/orca'.length);
    proxy.handleUpgrade(req, socket, head);
  });

  for (const server of [upstream, ingress]) {
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  }

  const base = `http://127.0.0.1:${ingress.address().port}`;
  const redir = await fetch(`${base}/plugins/orca/web/`, { redirect: 'manual' });
  assert.equal(redir.status, 302);
  assert.equal(redir.headers.get('location'), '/plugins/orca/web/web-index.html');

  const page = await fetch(`${base}/plugins/orca/web/web-index.html`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes('/plugins/orca/web/__lwt_shim.js'));
  assert.ok(html.includes('./assets/index.js'));

  const browserPair = proxy.formatBrowserPairingUrl('http://127.0.0.1:18106/web-index.html?x=1#code=abc');
  assert.equal(browserPair, '/plugins/orca/web/web-index.html?x=1#code=abc');

  function reqUpgrade(headers) {
    return new Promise((resolve, reject) => {
      const req = http.get(`${base}/plugins/orca/web/?token=1`, {
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version': '13',
          ...headers
        }
      });
      req.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
      req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject);
    });
  }

  assert.equal(await reqUpgrade({}), 401);
  assert.equal(await reqUpgrade({ Cookie: 'mock=ok', Origin: 'http://evil.example' }), 403);
  assert.equal(await reqUpgrade({ Cookie: 'mock=ok', Origin: 'null' }), 403);
  assert.equal(await reqUpgrade({ Cookie: 'mock=ok', Origin: base }), 101);
  assert.equal(upgrades.length, 1);
  assert.equal(upgrades[0].url, '/?token=1');
  assert.equal(upgrades[0].origin, `http://127.0.0.1:${upstream.address().port}`);
});

test('ORCA-03: supervisor parses readiness/pairing lines and keeps preferNewer agent sync', () => {
  const { OrcaSupervisor } = require(path.join(PLUGIN_DIR, 'lib', 'orca.js'));
  const sup = new OrcaSupervisor(() => ({}));
  sup.parseOutputLine('Bound endpoint: ws://127.0.0.1:18106');
  sup.parseOutputLine('Terminal daemon: live — PTY self-test passed');
  sup.parseOutputLine('Pairing URL: orca://pair?code=TEST123');
  sup.parseOutputLine('Web client URL: http://127.0.0.1:18106/web-index.html#pair=TEST123');
  assert.equal(sup.pairing.boundEndpoint, 'ws://127.0.0.1:18106');
  assert.equal(sup.pairing.pairingUrl, 'orca://pair?code=TEST123');
  assert.equal(sup.pairing.webClientUrl, 'http://127.0.0.1:18106/web-index.html#pair=TEST123');

  const src = fs.readFileSync(path.join(PLUGIN_DIR, 'lib', 'orca.js'), 'utf8');
  assert.ok(src.includes('preferNewer: true'));
  assert.ok(src.includes('waitForAgentsHub'));
  assert.ok(src.includes('clearReconcileTimers'));

  // ANSI escape sequences are stripped before matching pairing lines.
  sup.parseOutputLine('\u001b[32mPairing URL: orca://pair?code=CLEAN\u001b[0m');
  assert.equal(sup.pairing.pairingUrl, 'orca://pair?code=CLEAN');

  // status.sh falls back to plugin.json / 18105 when PORT is omitted.
  const statusSh = fs.readFileSync(path.join(PLUGIN_DIR, 'hooks', 'status.sh'), 'utf8');
  assert.ok(statusSh.includes('18105'));
  assert.ok(statusSh.includes('orcadHealthy'));
});

test('ORCA-04: web proxy supports HEAD and preserves gzip encoding on static assets', { timeout: 10000 }, async (t) => {
  const prevPrefix = process.env.LWT_INGRESS_PREFIX;
  delete process.env.LWT_INGRESS_PREFIX;
  const wpPath = path.join(PLUGIN_DIR, 'lib', 'web-proxy.js');
  delete require.cache[wpPath];
  t.after(() => {
    if (prevPrefix === undefined) delete process.env.LWT_INGRESS_PREFIX;
    else process.env.LWT_INGRESS_PREFIX = prevPrefix;
  });
  const { createWebProxy } = require(wpPath);
  const seenEncodings = [];
  const upstream = http.createServer((req, res) => {
    seenEncodings.push({ url: req.url, ae: req.headers['accept-encoding'] || '' });
    if (req.url === '/assets/app.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Content-Encoding': 'gzip' });
      res.end(gzipSync(Buffer.from('console.log("orca");')));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (req.method === 'HEAD') res.end();
    else res.end('<html><head></head><body>ok</body></html>');
  });
  const proxy = createWebProxy({ getPort: () => upstream.address().port, authorized: () => true });
  const ingress = http.createServer((req, res) => {
    req.url = req.url.slice('/plugins/orca'.length);
    proxy.handle(req, res);
  });
  for (const s of [upstream, ingress]) {
    t.after(() => { s.close(); s.closeAllConnections(); });
    s.listen(0, '127.0.0.1');
    await once(s, 'listening');
  }
  const base = `http://127.0.0.1:${ingress.address().port}`;
  const headRes = await fetch(`${base}/plugins/orca/web/web-index.html`, { method: 'HEAD' });
  assert.equal(headRes.status, 200);
  const jsRes = await fetch(`${base}/plugins/orca/web/assets/app.js`, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(jsRes.status, 200);
  assert.equal(seenEncodings.find((e) => e.url === '/web-index.html')?.ae, '');
  assert.equal(seenEncodings.find((e) => e.url === '/assets/app.js')?.ae, 'gzip');
});

test('ORCA-05: __lwt_shim.js rewrites pairing hash endpoint to wss/ws same-origin subpath', () => {
  const prevPrefix = process.env.LWT_INGRESS_PREFIX;
  delete process.env.LWT_INGRESS_PREFIX;
  const wpPath = path.join(PLUGIN_DIR, 'lib', 'web-proxy.js');
  delete require.cache[wpPath];
  try {
    const { buildShimScript } = require(wpPath);
    const code = buildShimScript(18106);
    const rawOffer = { v: 2, endpoint: 'ws://127.0.0.1:18106', deviceToken: 'tok', publicKeyB64: 'pub', scope: 'runtime' };
    const b64 = Buffer.from(JSON.stringify(rawOffer)).toString('base64url');
    const initUrl = `orca://pair?code=${b64}`;
    let replaced = '';
    const ctx = {
      URL,
      URLSearchParams,
      atob: (s) => Buffer.from(s, 'base64').toString('binary'),
      btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
      document: {
        title: 'Orca Web',
        head: { appendChild() {} },
        getElementById: () => null,
        createElement: () => ({ id: '', textContent: '' })
      },
      window: {},
      history: { replaceState: (_s, _t, u) => { replaced = u; } },
      location: {
        protocol: 'https:',
        host: 'lwt.example.com',
        pathname: '/plugins/orca/web/web-index.html',
        search: '',
        hash: `#pairing=${encodeURIComponent(initUrl)}`
      }
    };
    vm.runInNewContext(code, ctx);
    assert.ok(replaced.includes('#pairing='), `expected rewritten hash, got: ${replaced}`);
    const outParams = new URLSearchParams(replaced.split('#')[1]);
    const outOfferUrl = new URL(outParams.get('pairing'));
    const decoded = JSON.parse(Buffer.from(outOfferUrl.searchParams.get('code'), 'base64url').toString('utf8'));
    assert.equal(decoded.endpoint, 'wss://lwt.example.com/plugins/orca/web');
    assert.equal(decoded.deviceToken, 'tok');
    assert.equal(decoded.scope, 'runtime');
  } finally {
    if (prevPrefix === undefined) delete process.env.LWT_INGRESS_PREFIX;
    else process.env.LWT_INGRESS_PREFIX = prevPrefix;
  }
});

test('ORCA-05b: __lwt_shim.js polyfills missing window.api.projects via runtimeEnvironments.call', async () => {
  const wpPath = path.join(PLUGIN_DIR, 'lib', 'web-proxy.js');
  delete require.cache[wpPath];
  const { buildShimScript } = require(wpPath);
  const code = buildShimScript(18106);
  const ctx = {
    URL,
    URLSearchParams,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    document: {
      title: 'Orca Web',
      head: { appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ id: '', textContent: '' })
    },
    window: {},
    history: { replaceState() {} },
    location: {
      protocol: 'http:',
      host: '127.0.0.1:5272',
      pathname: '/plugins/orca/web/web-index.html',
      search: '',
      hash: ''
    }
  };
  vm.runInNewContext(code, ctx);

  // Simulate Orca web client assigning window.api wrapped in a fallback Proxy without 'projects'.
  const rpcCalls = [];
  const rawTarget = {
    runtimeEnvironments: {
      list: async () => [{ id: 'env-1' }],
      call: async (req) => {
        rpcCalls.push(req);
        if (req.method === 'project.list') {
          return { ok: true, result: { projects: [{ id: 'repo:1', displayName: 'test1' }] } };
        }
        if (req.method === 'projectHostSetup.list') {
          return { ok: true, result: { setups: [{ id: '1', projectId: 'repo:1', hostId: 'local' }] } };
        }
        return { ok: true, result: { updated: true } };
      }
    }
  };
  const fallbackProxy = new Proxy(rawTarget, {
    get(target, prop, receiver) {
      if (prop in target) return Reflect.get(target, prop, receiver);
      return { list: async () => [], listHostSetups: async () => [] };
    }
  });
  ctx.window.api = fallbackProxy;

  const projects = await ctx.window.api.projects.list();
  const setups = await ctx.window.api.projects.listHostSetups();
  assert.equal(projects.length, 1);
  assert.equal(projects[0].displayName, 'test1');
  assert.equal(setups.length, 1);
  assert.equal(setups[0].hostId, 'local');
  assert.deepEqual(rpcCalls.map((c) => c.method), ['project.list', 'projectHostSetup.list']);

  // If upstream natively provides 'projects', shim yields to native implementation.
  const nativeProjects = { list: async () => [{ id: 'native' }] };
  ctx.window.api = { projects: nativeProjects, runtimeEnvironments: rawTarget.runtimeEnvironments };
  assert.deepEqual(await ctx.window.api.projects.list(), [{ id: 'native' }]);
});

test('ORCA-06: installer uses jobs.run with valid options, version check, and staged verification', () => {
  const installerPath = path.join(PLUGIN_DIR, 'lib', 'installer.js');
  const src = fs.readFileSync(installerPath, 'utf8');
  const jobsExports = Object.keys(require(path.join(ROOT, 'plugins', '_runtime', 'lib', 'jobs.js')));
  assert.ok(jobsExports.includes('run'));
  assert.ok(!src.includes('runCommand'), 'installer.js must not import non-existent runCommand');
  assert.ok(!src.includes('onOutput'), 'installer.js must pass onLog instead of onOutput to jobs.run');
  assert.ok(src.includes('onLog: emit'));
  assert.ok(src.includes('runtime.orcaInstalled(stageDir)'));
  assert.ok(src.includes("hasCommand('dpkg-deb')"));

  const { sanitizeVersion } = require(installerPath);
  assert.equal(sanitizeVersion('v1.4.315'), '1.4.315');
  assert.throws(() => sanitizeVersion('../etc/passwd'));
  assert.throws(() => sanitizeVersion('1.4.315/bad'));
});

test('ORCA-07: bridge returns 409/400 with top-level error and UI disables unavailable actions', () => {
  const bridgeSrc = fs.readFileSync(path.join(PLUGIN_DIR, 'lib', 'bridge.js'), 'utf8');
  assert.ok(bridgeSrc.includes("state.state === 'not-installed'"));
  assert.ok(bridgeSrc.includes('409'));
  assert.ok(bridgeSrc.includes('supervisor.restart().catch'));

  const uiSrc = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'index.html'), 'utf8');
  assert.ok(uiSrc.includes('data.orca && data.orca.lastError'));
  assert.ok(uiSrc.includes('stateBanner'));
  assert.ok(uiSrc.includes("$('btnStart').disabled = blockedMusl || !rt.orcaInstalled"));
  assert.ok(uiSrc.includes('st.install.logTail'));

  const statusSh = fs.readFileSync(path.join(PLUGIN_DIR, 'hooks', 'status.sh'), 'utf8');
  assert.ok(statusSh.includes('ORCA_VOLUME_DIR'));
});

test('ORCA-08: supervisor supports safe stale-lock reclaim and reports not-installed state', () => {
  const orcaSrc = fs.readFileSync(path.join(PLUGIN_DIR, 'lib', 'orca.js'), 'utf8');
  assert.ok(orcaSrc.includes('reclaimStaleLockIfNeeded'));
  assert.ok(orcaSrc.includes('--reclaim-stale-lock'));
  assert.ok(orcaSrc.includes("'not-installed'"));
});

test('ORCA-09: auto-pairing redirect on / and /web/ plus non-wrapping UI copy button and SVG logo', { timeout: 10000 }, async (t) => {
  const prevPrefix = process.env.LWT_INGRESS_PREFIX;
  delete process.env.LWT_INGRESS_PREFIX;
  const wpPath = path.join(PLUGIN_DIR, 'lib', 'web-proxy.js');
  delete require.cache[wpPath];
  t.after(() => {
    if (prevPrefix === undefined) delete process.env.LWT_INGRESS_PREFIX;
    else process.env.LWT_INGRESS_PREFIX = prevPrefix;
  });

  const { createWebProxy } = require(wpPath);
  let pairUrl = '/plugins/orca/web/web-index.html#pairing=orca%3A%2F%2Fpair%3Fcode%3DTEST';
  const proxy = createWebProxy({
    getPort: () => 18106,
    authorized: () => true,
    getPairingUrl: () => pairUrl
  });
  const server = http.createServer((req, res) => {
    req.url = req.url.slice('/plugins/orca'.length);
    proxy.handle(req, res);
  });
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;

  const r1 = await fetch(`${base}/plugins/orca/web/`, { redirect: 'manual' });
  assert.equal(r1.status, 302);
  assert.equal(r1.headers.get('location'), pairUrl);
  assert.equal(r1.headers.get('cache-control'), 'no-store');

  const rQuery = await fetch(`${base}/plugins/orca/web/?custom=1`, { redirect: 'manual' });
  assert.equal(rQuery.status, 302);
  assert.equal(rQuery.headers.get('location'), '/plugins/orca/web/web-index.html?custom=1');

  pairUrl = '';
  const rEmpty = await fetch(`${base}/plugins/orca/web/`, { redirect: 'manual' });
  assert.equal(rEmpty.status, 302);
  assert.equal(rEmpty.headers.get('location'), '/plugins/orca/web/web-index.html');

  const bridgeSrc = fs.readFileSync(path.join(PLUGIN_DIR, 'lib', 'bridge.js'), 'utf8');
  assert.ok(bridgeSrc.includes('getPairingUrl:'));
  assert.ok(bridgeSrc.includes('Location: pairingLoc ||'));

  const uiSrc = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'index.html'), 'utf8');
  assert.match(uiSrc, /\.pair-row button\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(uiSrc, /<div class="logo"[^>]*>\s*<svg/);
});

test('ORCA-10: orca.js invokes attachSharedAgentEnv with options object and returns sharedEnv', () => {
  const orcaSrc = fs.readFileSync(path.join(PLUGIN_DIR, 'lib', 'orca.js'), 'utf8');
  assert.ok(orcaSrc.includes('detectCloudcliVolume'), 'orca.js must detect sibling cloudcli volume');
  assert.match(orcaSrc, /sharedEnv\s*=\s*attachSharedAgentEnv\(\s*env\s*,\s*\{/, 'orca.js must pass options object as 2nd arg and capture returned sharedEnv');
  assert.ok(orcaSrc.includes('return sharedEnv;'), 'orca.js buildEnv must return sharedEnv');
  assert.match(orcaSrc, /syncClaudeEnv:\s*true/, 'orca.js must enable managed claude env drift healing');
});

test('ORCA-11: orca.js guards against drifted orphan daemons, sets IS_SANDBOX=1, and aligns codex-runtime-home', () => {
  const orcaSrc = fs.readFileSync(path.join(PLUGIN_DIR, 'lib', 'orca.js'), 'utf8');
  assert.ok(orcaSrc.includes('reapDriftedOrcaDaemon'), 'orca.js must detect and reap drifted orphan daemons');
  assert.ok(orcaSrc.includes('SHARED_DAEMON_ENV_KEYS'), 'orca.js must check shared env keys on orphan daemons');
  assert.ok(orcaSrc.includes("if (!env.IS_SANDBOX) env.IS_SANDBOX = '1';"), 'orca.js must default IS_SANDBOX=1 like Paseo');
  assert.ok(orcaSrc.includes("path.join(runtime.orcaDataDir(), 'codex-runtime-home', 'home')"), 'orca.js must align codex-runtime-home links');
  assert.ok(orcaSrc.includes('await this.reapDriftedOrcaDaemon(env)'), 'orca.js must reap drifted daemons before starting orcad');
});

test('ORCA-12: mobile resources, preference scope and live opt-out', async t => {
  const { createWebProxy, MOUNT } = require(path.join(PLUGIN_DIR, 'lib/web-proxy.js'));
  let mode = 'on', seen, replay;
  const upstream = http.createServer((req, res) => {
    seen = req.url;
    res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'other=1' });
    res.end(replay || '<html class="web-shell"><head><script type="module"></script></head><body id="root"></body></html>');
  });
  const proxy = createWebProxy({ getPort: () => upstream.address().port, getMobileStyle: () => mode });
  const server = http.createServer(proxy.handle);
  for (const s of [upstream, server]) {
    s.listen(0, '127.0.0.1');
    await once(s, 'listening');
    t.after(() => s.close());
  }
  const get = (suffix, opts) => fetch('http://127.0.0.1:' + server.address().port + '/web/' + suffix, opts);
  const page = 'web-index.html';
  const html = await (await get(page)).text();
  assert.equal(html.split('lwt-orca-mobile').length, 2);
  assert.match(html, /media="\(max-width: 767px\)"/);
  replay = html;
  assert.equal(await (await get(page)).text(), html);
  replay = undefined;
  assert.match(html, /__lwt_shim.js.*<script defer .*__lwt_mobile.js.*type="module"/);
  for (const ext of ['css', 'js']) {
    const url = html.match(new RegExp('__lwt_mobile[.]' + ext + '[?]v=[a-f0-9]{8}'))[0];
    const asset = await get(url);
    assert.match(asset.headers.get('cache-control'), /private.*immutable/);
    assert.ok(asset.headers.get('content-type').includes(ext === 'css' ? 'text/css' : 'javascript'));
    const body = await asset.text();
    if (ext === 'js') new vm.Script(body);
    const head = await get(url, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    assert.equal((await get(url + '0')).status, 400);
  }
  const disabled = await get(page + '?lwt_mobile=0&tab=x%20y');
  assert.equal(seen, '/web-index.html?tab=x%20y');
  assert.ok(disabled.headers.get('set-cookie').includes('lwt_orca_mobile=0; Path=' + MOUNT));
  assert.ok(disabled.headers.get('set-cookie').includes('other=1'));
  const cookie = 'lwt_orca_mobile=0';
  for (const response of [disabled, await get(page, { headers: { cookie } }),
    await get(page, { headers: { 'X-LWT-Orca-Mobile': '0' } })]) {
    const text = await response.text();
    assert.match(text, /__lwt_shim/);
    assert.doesNotMatch(text, /__lwt_mobile/);
  }
  const restored = await get(page + '?lwt_mobile=1', { headers: { cookie } });
  assert.match(restored.headers.get('set-cookie'), /Max-Age=0/);
  assert.match(await restored.text(), /__lwt_mobile/);
  mode = 'off';
  assert.doesNotMatch(await (await get(page + '?lwt_mobile=1')).text(), /__lwt_mobile/);
  assert.equal((await get('__lwt_mobile.js')).status, 404);
});
