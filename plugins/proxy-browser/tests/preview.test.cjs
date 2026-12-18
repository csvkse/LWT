'use strict';

/**
 * Local behavioural regression suite for proxy-browser interactive preview.
 * Loopback-only fixture; no external network, no deployment, no Git writes.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const pbConfig = require('../lib/config');
const { EgressGuard } = require('../lib/egress');
const bridge = require('../lib/bridge');
const preview = require('../lib/preview');

const INTERNAL_SECRET = 'test-preview-internal-secret';
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXcAAAAASUVORK5CYII=', 'base64');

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
      try { server.closeAllConnections(); } catch (_) {}
    }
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
        if (text) { try { json = JSON.parse(text); } catch (_) { json = null; } }
        resolve({ status: res.statusCode || 0, headers: res.headers || {}, text, json });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function startFixture() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://fixture.invalid');
    requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), rawQuery: url.search, headers: { ...req.headers } });
    const sendHtml = (html, extra) => {
      const raw = Buffer.from(html, 'utf8');
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': String(raw.length),
        ...(extra || {})
      });
      res.end(raw);
    };
    if (url.pathname === '/wiki/Home') {
      sendHtml(`<!doctype html><html><head><title>Preview Home</title><style>.x{color:red}</style></head><body>
        <header><form id="searchform" action="/search" method="get">
          <input type="search" name="search" placeholder="Search fixture" required maxlength="80" />
          <input type="hidden" name="title" value="Special:Search" />
          <button type="submit">Search</button>
        </form></header>
        <nav>skip navigation</nav>
        <main><h1>Preview Home</h1>
          <p onclick="alert(1)" style="color:red">Welcome to the allowlisted fixture article text with enough content to render.</p>
          <script>window.__pwned = true;</script>
          <a href="/wiki/Next">Next Article</a>
          <a href="http://evil.test/secret">External Link</a>
          <a href="/wiki/RedirectOk">Redirect OK</a>
          <a href="/wiki/RedirectBad">Redirect Bad</a>
          <img src="http://cdn.test:${server.address() ? server.address().port : 1}/img.png" alt="Approved image" width="64" height="64" />
          <img src="http://evil.test/x.png" alt="Blocked image" />
          <img src="/static/local.svg" alt="Local blocked image" />
        </main><footer>footer chrome</footer></body></html>`, { 'set-cookie': 'sid=fixture-cookie; Path=/; HttpOnly' });
      return;
    }
    if (url.pathname === '/wiki/Next') {
      sendHtml('<!doctype html><html><head><title>Next Page</title></head><body><main><h1>Next Article</h1><p>Second allowlisted article content for navigation and back tests.</p><a href="/wiki/Home">Back Home</a></main></body></html>');
      return;
    }
    if (url.pathname === '/wiki/RedirectOk') {
      res.writeHead(302, { location: '/wiki/Next' });
      res.end();
      return;
    }
    if (url.pathname === '/wiki/RedirectBad') {
      res.writeHead(302, { location: 'http://evil.test/secret' });
      res.end();
      return;
    }
    if (url.pathname === '/search') {
      const probe = url.searchParams.get('search') || '';
      const title = url.searchParams.get('title') || '';
      sendHtml(`<!doctype html><html><head><title>Search result</title></head><body><main><h1>Search results</h1><p>Query echo: ${probe}</p><p>Hidden title: ${title}</p></main></body></html>`);
      return;
    }
    if (url.pathname === '/img.png') {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(PNG_1X1.length) });
      res.end(PNG_1X1);
      return;
    }
    if (url.pathname === '/big') {
      const filler = 'x'.repeat(9000);
      sendHtml(`<!doctype html><html><head><title>Big</title></head><body><main><h1>Big</h1><p>${filler}</p></main></body></html>`);
      return;
    }
    if (url.pathname === '/slow') {
      const timer = setTimeout(() => {
        if (res.writableEnded) return;
        sendHtml('<!doctype html><html><body><main><p>late</p></main></body></html>');
      }, 800);
      timer.unref();
      return;
    }
    if (url.pathname === '/postform') {
      sendHtml('<!doctype html><html><head><title>Post Form</title></head><body><main><form action="/search" method="post"><input name="q" type="search"><button type="submit">Go</button></form><p>Article text without a safe GET form.</p></main></body></html>');
      return;
    }
    if (url.pathname === '/wiki/FormOrder') {
      sendHtml('<!doctype html><html><head><title>Form Order</title></head><body><main><h1>Form Order</h1><p>Search with hidden controls in document order.</p><form action="/search?stale=1" method="get"><input type="search" name="search" required maxlength="80" /><input type="hidden" name="title" value="Special:Search" /><button type="submit">Search</button></form></main></body></html>');
      return;
    }
    if (url.pathname === '/wiki/SearchBlocked') {
      sendHtml('<!doctype html><html><head><title>Search Blocked</title></head><body><main><h1>Search Blocked</h1><p>Fixture for verification redirect handling.</p><form action="/search-verify" method="get"><input type="search" name="search" required maxlength="80" /><input type="hidden" name="title" value="Special:Search" /><button type="submit">Search</button></form><a href="/wiki/Next">Next Article</a></main></body></html>');
      return;
    }
    if (url.pathname === '/wiki/SearchExternal') {
      sendHtml('<!doctype html><html><head><title>Search External</title></head><body><main><h1>Search External</h1><p>Fixture for external redirect handling.</p><form action="/search-external" method="get"><input type="search" name="search" required maxlength="80" /><button type="submit">Search</button></form></main></body></html>');
      return;
    }
    if (url.pathname === '/wiki/SearchChallenge') {
      sendHtml('<!doctype html><html><head><title>Search Challenge</title></head><body><main><h1>Search Challenge</h1><p>Fixture for in-page verification response.</p><form action="/search-challenge" method="get"><input type="search" name="search" required maxlength="80" /><button type="submit">Search</button></form></main></body></html>');
      return;
    }
    if (url.pathname === '/wiki/SearchHttpBlocked') {
      sendHtml('<!doctype html><html><head><title>Search HTTP Blocked</title></head><body><main><h1>Search HTTP Blocked</h1><p>Fixture for upstream status blocking.</p><form action="/search-403" method="get"><input type="search" name="search" required maxlength="80" /><button type="submit">Search</button></form></main></body></html>');
      return;
    }
    if (url.pathname === '/search-verify') {
      res.writeHead(302, { location: 'https://evil.test/challenge?backurl=http%3A%2F%2F127.0.0.1%2Fsearch' });
      res.end();
      return;
    }
    if (url.pathname === '/search-external') {
      res.writeHead(302, { location: 'https://evil.test/other' });
      res.end();
      return;
    }
    if (url.pathname === '/search-challenge') {
      sendHtml('<!doctype html><html><head><title>百度安全验证</title></head><body><div id="seccaptcha">verify</div></body></html>');
      return;
    }
    if (url.pathname === '/search-403') {
      res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><body>blocked</body></html>');
      return;
    }
    res.writeHead(404, { 'content-type': 'text/html' });
    res.end('<html><body>not found</body></html>');
  });
  const port = await listen(server);
  return {
    server,
    port,
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: () => closeServer(server)
  };
}

function makeGuard(resolveHosts) {
  return new EgressGuard({
    sites: () => pbConfig.loadSites(),
    resolve: async (host) => {
      if (resolveHosts.includes(host)) return [{ address: '127.0.0.1', family: 4 }];
      throw Object.assign(new Error('NXDOMAIN'), { code: 'ENOTFOUND' });
    },
    pluginPorts: []
  });
}

async function createHarness(t, opts) {
  const options = opts || {};
  const volumeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-pb-preview-'));
  process.env.PROXY_BROWSER_VOLUME_DIR = volumeDir;
  const fixture = options.fixture || await startFixture();
  const baseGuard = makeGuard(['cdn.test', 'evil.test']);
  const guardCalls = [];
  const realCheck = baseGuard.check.bind(baseGuard);
  baseGuard.check = async (input, context) => {
    guardCalls.push({ input: String(input), role: context && context.site ? 'site' : 'unknown' });
    return realCheck(input, context);
  };
  const app = await bridge.startApp({
    volumeDir,
    controlPort: 0,
    dataPort: 0,
    internalSecret: INTERNAL_SECRET,
    egressGuard: baseGuard,
    previewLimits: options.previewLimits,
    previewMaxPreviews: options.previewMaxPreviews
  });
  t.after(async () => {
    await app.stop();
    if (!options.fixture) await fixture.close();
    try { fs.rmSync(volumeDir, { recursive: true, force: true }); } catch (_) {}
  });
  if (options.noBootstrap !== true) {
    process.env.PROXY_BROWSER_VOLUME_DIR = volumeDir;
    const cfg = await api(app, 'PUT', '/config', {
      body: { enabled: true, riskNoticeAckVersion: bridge.RISK_NOTICE_VERSION, allowLoopbackDataPlane: true }
    });
    assert.equal(cfg.status, 200, cfg.text);
  }
  return { app, fixture, volumeDir, guardCalls };
}

function api(app, method, pathname, opts) {
  const options = opts || {};
  const headers = { ...(options.headers || {}) };
  if (options.auth !== false && !Object.keys(headers).some((k) => /^x-lwt-internal-secret$/i.test(k))) {
    headers['x-lwt-internal-secret'] = INTERNAL_SECRET;
  }
  return httpRequest(app.controlAddress().origin, method, pathname, { headers, body: options.body });
}

async function createSite(app, fixture, overrides) {
  const body = {
    siteId: 'preview-site',
    name: 'Preview Site',
    entryUrl: `${fixture.origin}/wiki/Home`,
    authority: '127.0.0.1',
    channel: 'proxy',
    persistence: 'ephemeral',
    egressMode: 'internal-allow',
    allowedResourceHosts: ['cdn.test'],
    ...(overrides || {})
  };
  const res = await api(app, 'POST', '/sites', { body });
  assert.equal(res.status, 201, res.text);
  return res.json.site;
}

function walkModel(nodes, out) {
  const result = out || [];
  for (const node of nodes || []) {
    if (!node || typeof node !== 'object') continue;
    result.push(node);
    if (Array.isArray(node.children)) walkModel(node.children, result);
  }
  return result;
}

async function openPreview(app, siteId, ack) {
  const body = { siteId };
  if (ack !== false) body.riskNoticeAckVersion = bridge.RISK_NOTICE_VERSION;
  return api(app, 'POST', '/previews', { body });
}

test('preview opens a configured proxy site without external origin and serves only an inert model', async (t) => {
  const { app, fixture, guardCalls } = await createHarness(t);
  const site = await createSite(app, fixture);
  const opened = await openPreview(app, site.siteId);
  assert.equal(opened.status, 201, opened.text);
  assert.equal(opened.json.ok, true);
  assert.match(opened.json.previewId, /^s-[a-f0-9]{32}$/);
  const page = opened.json.page;
  assert.equal(page.pageId, 'page-1');
  assert.equal(page.title, 'Preview Home');
  assert.equal(page.status, 200);
  assert.deepEqual(page.upstream, { host: '127.0.0.1', path: '/wiki/Home' });
  assert.equal(page.session.state, 'ready');
  assert.equal(page.session.persistence, 'ephemeral');
  assert.equal(page.canGoBack, false);

  const all = walkModel(page.nodes);
  const texts = all.filter((n) => n.t === 'text').map((n) => n.text).join(' ');
  assert.match(texts, /allowlisted fixture article text/);
  assert.match(texts, /Next Article/);
  assert.ok(!texts.includes('skip navigation'), 'nav tag skipped');
  assert.ok(!texts.includes('footer chrome'), 'footer tag skipped');
  assert.ok(!texts.includes('window.__pwned'), 'script text excluded');
  const json = JSON.stringify(page);
  for (const forbidden of ['<script', 'onclick', 'style=', 'href', '"src"', '"action"', 'http://evil.test', 'cdn.test', 'alert(1)']) {
    assert.ok(!json.includes(forbidden), `model must not contain ${forbidden}`);
  }
  const links = all.filter((n) => n.t === 'a');
  assert.equal(links.length, 3, 'three same-site links accepted; external link rejected');
  const imgs = all.filter((n) => n.t === 'img');
  assert.equal(imgs.length, 1, 'only approved resource host image accepted');
  assert.match(imgs[0].attrs.resourceId, /^r-1$/);
  const forms = all.filter((n) => n.t === 'form');
  assert.equal(forms.length, 1, 'safe GET form accepted');
  assert.equal(forms[0].formId, 'f-1');
  assert.ok(fixture.requests.length >= 1);
  const firstReq = fixture.requests[0];
  assert.equal(firstReq.headers['x-lwt-internal-secret'], undefined, 'ambient client credential not forwarded');
  assert.equal(firstReq.headers.authorization, undefined);
  assert.ok(!String(firstReq.headers.cookie || '').includes('lwt_token'));
  assert.ok(guardCalls.length >= 1, 'EgressGuard.check invoked');

  // Cleanup via DELETE /previews/:id closes real SessionManager session and removes ephemeral state.
  const sessionId = opened.json.previewId;
  const sess = app.sessionManager.getSession(sessionId);
  assert.equal(sess.state, 'ready');
  assert.equal(sess.engine, 'preview-broker');
  const closed = await api(app, 'DELETE', `/previews/${sessionId}`);
  assert.equal(closed.status, 200, closed.text);
  assert.equal(closed.json.closedState, 'closed');
  assert.equal(closed.json.ephemeralDirExists, false);
  assert.equal(app.sessionManager.getSession(sessionId).state, 'closed');
  assert.ok(!fs.existsSync(app.sessionManager.ephemeralDir(sessionId)));
  const afterClose = await api(app, 'POST', `/previews/${sessionId}/actions`, { body: { action: 'back' } });
  assert.equal(afterClose.status, 404);
});

test('preview requires authentication, enabled config, acknowledged risk notice and an enabled site', async (t) => {
  const { app, fixture } = await createHarness(t, { noBootstrap: true });
  const site = await createSite(app, fixture);

  const unauth = await api(app, 'POST', '/previews', { auth: false, body: { siteId: site.siteId } });
  assert.equal(unauth.status, 401);
  const unauthAction = await api(app, 'POST', '/previews/s-0123456789abcdef0123456789abcdef/actions', { auth: false, body: { action: 'back' } });
  assert.equal(unauthAction.status, 401);
  const unauthDelete = await api(app, 'DELETE', '/previews/s-0123456789abcdef0123456789abcdef', { auth: false });
  assert.equal(unauthDelete.status, 401);

  const disabled = await openPreview(app, site.siteId, false);
  assert.equal(disabled.status, 403);
  assert.equal(disabled.json.code, 'proxy_browser_disabled');

  await api(app, 'PUT', '/config', { body: { enabled: true } });
  const noRisk = await openPreview(app, site.siteId, false);
  assert.equal(noRisk.status, 403);
  assert.equal(noRisk.json.code, 'proxy_browser_not_acked'.replace('proxy_browser_not_acked', 'risk_notice_not_acknowledged'));
  const mismatched = await openPreview(app, site.siteId, false);
  assert.equal(mismatched.status, 403);
  await api(app, 'PUT', '/config', { body: { riskNoticeAckVersion: bridge.RISK_NOTICE_VERSION } });

  const missing = await openPreview(app, 'missing-site');
  assert.equal(missing.status, 404);
  await createSite(app, fixture, { siteId: 'disabled-site', enabled: false });
  const siteDisabled = await openPreview(app, 'disabled-site');
  assert.equal(siteDisabled.status, 403);
  assert.equal(siteDisabled.json.code, 'site_disabled');
});

test('preview supports navigation, back, controlled resource, safe GET form and rejects blind URL or stale actions', async (t) => {
  const { app, fixture, guardCalls } = await createHarness(t);
  const site = await createSite(app, fixture);
  const opened = await openPreview(app, site.siteId);
  assert.equal(opened.status, 201, opened.text);
  const previewId = opened.json.previewId;
  let page = opened.json.page;
  let all = walkModel(page.nodes);
  const nextLink = all.find((n) => n.t === 'a' && n.children && n.children.some((c) => c.t === 'text' && c.text === 'Next Article'));
  assert.ok(nextLink);
  const form = all.find((n) => n.t === 'form');
  const img = all.find((n) => n.t === 'img');

  // No blind URL fetch endpoint: unexpected url field rejected before any upstream request.
  let before = fixture.requests.length;
  const blind = await api(app, 'POST', `/previews/${previewId}/actions`, {
    body: { action: 'navigate', pageId: page.pageId, linkId: nextLink.linkId, url: 'http://evil.test/secret' }
  });
  assert.equal(blind.status, 400);
  assert.equal(blind.json.code, 'unexpected_field');
  assert.equal(fixture.requests.length, before, 'rejected blind URL must not fetch');
  const blindAction = await api(app, 'POST', `/previews/${previewId}/actions`, { body: { action: 'fetch', url: 'http://evil.test/secret' } });
  assert.equal(blindAction.status, 400);
  assert.equal(blindAction.json.code, 'unknown_action');
  assert.equal(fixture.requests.length, before);

  // Unknown id / invalid id rejected with no upstream request.
  const badLink = await api(app, 'POST', `/previews/${previewId}/actions`, { body: { action: 'navigate', pageId: page.pageId, linkId: 'l-999' } });
  assert.equal(badLink.status, 404);
  assert.equal(badLink.json.code, 'link_not_allowed');
  const badLinkId = await api(app, 'POST', `/previews/${previewId}/actions`, { body: { action: 'navigate', pageId: page.pageId, linkId: 'http://evil.test' } });
  assert.equal(badLinkId.status, 400);
  assert.equal(fixture.requests.length, before);

  // Navigate through opaque link ID.
  const nav = await api(app, 'POST', `/previews/${previewId}/actions`, { body: { action: 'navigate', pageId: page.pageId, linkId: nextLink.linkId } });
  assert.equal(nav.status, 200, nav.text);
  page = nav.json.page;
  assert.equal(page.pageId, 'page-2');
  assert.equal(page.title, 'Next Page');
  assert.equal(page.canGoBack, true);
  assert.equal(page.upstream.path, '/wiki/Next');
  const navReq = fixture.requests[fixture.requests.length - 1];
  assert.equal(navReq.path, '/wiki/Next');
  assert.match(String(navReq.headers.cookie || ''), /sid=fixture-cookie/);
  assert.equal(navReq.headers.authorization, undefined);
  assert.equal(navReq.headers['x-lwt-internal-secret'], undefined);

  // Stale page id rejected.
  before = fixture.requests.length;
  const stale = await api(app, 'POST', `/previews/${previewId}/actions`, { body: { action: 'navigate', pageId: 'page-1', linkId: 'l-1' } });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.code, 'page_stale');
  assert.equal(fixture.requests.length, before);

  // Back is server-side history only.
  const back = await api(app, 'POST', `/previews/${previewId}/actions`, { body: { action: 'back' } });
  assert.equal(back.status, 200, back.text);
  page = back.json.page;
  assert.equal(page.pageId, 'page-3');
  assert.equal(page.title, 'Preview Home');
  assert.equal(page.canGoBack, false);
  const backAgain = await api(app, 'POST', `/previews/${previewId}/actions`, { body: { action: 'back' } });
  assert.equal(backAgain.status, 409);
  assert.equal(backAgain.json.code, 'history_empty');

  // Resource fetch uses configured resource host and pinned validated address.
  all = walkModel(page.nodes);
  const imgNow = all.find((n) => n.t === 'img');
  assert.ok(imgNow);
  const resAction = await api(app, 'POST', `/previews/${previewId}/actions`, {
    body: { action: 'resource-request', pageId: page.pageId, resourceId: imgNow.attrs.resourceId }
  });
  assert.equal(resAction.status, 200, resAction.text);
  assert.equal(resAction.json.resource.resourceId, imgNow.attrs.resourceId);
  assert.equal(resAction.json.resource.mime, 'image/png');
  assert.equal(resAction.json.resource.bytes, PNG_1X1.length);
  assert.ok(resAction.json.resource.base64.length > 10);
  const imgReq = fixture.requests[fixture.requests.length - 1];
  assert.equal(imgReq.path, '/img.png');
  assert.equal(imgReq.headers.host, `cdn.test:${fixture.port}`);
  const badResource = await api(app, 'POST', `/previews/${previewId}/actions`, {
    body: { action: 'resource-request', pageId: page.pageId, resourceId: 'r-99' }
  });
  assert.equal(badResource.status, 404);
  assert.equal(badResource.json.code, 'resource_not_allowed');

  // Safe GET form: input-derived query and result page.
  const formNow = all.find((n) => n.t === 'form');
  assert.ok(formNow);
  before = fixture.requests.length;
  const badField = await api(app, 'POST', `/previews/${previewId}/actions`, {
    body: { action: 'submit-form', pageId: page.pageId, formId: formNow.formId, values: { search: 'ok', extra: 'x' } }
  });
  assert.equal(badField.status, 400);
  assert.equal(badField.json.code, 'field_not_allowed');
  const control = await api(app, 'POST', `/previews/${previewId}/actions`, {
    body: { action: 'submit-form', pageId: page.pageId, formId: formNow.formId, values: { search: 'bad\u0000value' } }
  });
  assert.equal(control.status, 400);
  assert.equal(control.json.code, 'field_invalid');
  const huge = await api(app, 'POST', `/previews/${previewId}/actions`, {
    body: { action: 'submit-form', pageId: page.pageId, formId: formNow.formId, values: { search: 'x'.repeat(121) } }
  });
  assert.equal(huge.status, 400);
  assert.equal(huge.json.code, 'field_too_long');
  const wrongForm = await api(app, 'POST', `/previews/${previewId}/actions`, {
    body: { action: 'submit-form', pageId: page.pageId, formId: 'f-9', values: { search: 'x' } }
  });
  assert.equal(wrongForm.status, 404);
  const emptyRequired = await api(app, 'POST', `/previews/${previewId}/actions`, {
    body: { action: 'submit-form', pageId: page.pageId, formId: formNow.formId, values: { search: '   ' } }
  });
  assert.equal(emptyRequired.status, 400);
  assert.equal(emptyRequired.json.code, 'field_required');
  assert.equal(fixture.requests.length, before, 'denied form actions never reach upstream');
  const submit = await api(app, 'POST', `/previews/${previewId}/actions`, {
    body: { action: 'submit-form', pageId: page.pageId, formId: formNow.formId, values: { search: 'lwt preview test' } }
  });
  assert.equal(submit.status, 200, submit.text);
  assert.equal(submit.json.form.submitted, true);
  assert.equal(submit.json.form.method, 'GET');
  assert.equal(submit.json.form.inputEchoMatched, true);
  assert.deepEqual(submit.json.form.queryFields, ['search']);
  const searchReq = fixture.requests[fixture.requests.length - 1];
  assert.equal(searchReq.path, '/search');
  assert.equal(searchReq.query.search, 'lwt preview test');
  assert.equal(searchReq.query.title, 'Special:Search');
  const searchText = walkModel(submit.json.page.nodes).filter((n) => n.t === 'text').map((n) => n.text).join(' ');
  assert.match(searchText, /Query echo: lwt preview test/);
  assert.equal(submit.json.page.pageId, 'page-4');

  // Redirect validation per hop: allowed same-site redirect follows, cross-host redirect blocked.
  const backHome = await api(app, 'POST', `/previews/${previewId}/actions`, { body: { action: 'back' } });
  assert.equal(backHome.status, 200, backHome.text);
  page = backHome.json.page;
  assert.equal(page.title, 'Preview Home');
  assert.equal(page.canGoBack, false);
  all = walkModel(page.nodes);
  const redirectBad = all.find((n) => n.t === 'a' && n.children && n.children.some((c) => c.t === 'text' && c.text === 'Redirect Bad'));
  const redirectOk = all.find((n) => n.t === 'a' && n.children && n.children.some((c) => c.t === 'text' && c.text === 'Redirect OK'));
  assert.ok(redirectBad && redirectOk);
  before = fixture.requests.length;
  const badRedirect = await api(app, 'POST', `/previews/${previewId}/actions`, {
    body: { action: 'navigate', pageId: page.pageId, linkId: redirectBad.linkId }
  });
  assert.equal(badRedirect.status, 403);
  assert.equal(badRedirect.json.code, 'site_not_allowed');
  assert.ok(fixture.requests.slice(before).every((r) => r.headers.host && !String(r.headers.host).includes('evil.test')), 'blocked redirect never reaches evil host');
  // Failure leaves current page intact.
  const afterBadPageId = page.pageId;
  const checksBefore = guardCalls.length;
  const okRedirect = await api(app, 'POST', `/previews/${previewId}/actions`, {
    body: { action: 'navigate', pageId: afterBadPageId, linkId: redirectOk.linkId }
  });
  assert.equal(okRedirect.status, 200, okRedirect.text);
  assert.equal(okRedirect.json.page.title, 'Next Page');
  assert.ok(guardCalls.length - checksBefore >= 2, 'redirect hops each pass EgressGuard.check');

  // Post forms are rejected by the parser (no form exposed).
  const postSite = await createSite(app, fixture, { siteId: 'post-site', entryUrl: `${fixture.origin}/postform` });
  const postOpen = await openPreview(app, postSite.siteId);
  assert.equal(postOpen.status, 201, postOpen.text);
  assert.equal(walkModel(postOpen.json.page.nodes).some((n) => n.t === 'form'), false);
});

test('preview enforces size/time limits and cleans up the bound session on open failure', async (t) => {
  const { app, fixture } = await createHarness(t, { previewLimits: { htmlBytes: 3000, timeoutMs: 250 } });
  const bigSite = await createSite(app, fixture, { siteId: 'big-site', entryUrl: `${fixture.origin}/big` });
  const activeBefore = app.sessionManager.activeSessions().length;
  const big = await openPreview(app, bigSite.siteId);
  assert.equal(big.status, 502);
  assert.equal(big.json.code, 'response_too_large');
  assert.equal(app.sessionManager.activeSessions().length, activeBefore, 'failed preview session closed');
  assert.equal(app.previewService.size(), 0);

  const slowSite = await createSite(app, fixture, { siteId: 'slow-site', entryUrl: `${fixture.origin}/slow` });
  const slow = await openPreview(app, slowSite.siteId);
  assert.equal(slow.status, 502);
  assert.ok(['upstream_timeout', 'upstream_network_error'].includes(slow.json.code), slow.text);
  assert.equal(app.previewService.size(), 0);
});

test('preview parser strips active content and TLS request options validate certificates with pinned DNS', () => {
  const site = {
    siteId: 'unit-site',
    authority: 'en.wikipedia.org',
    entryUrl: 'https://en.wikipedia.org/wiki/Web_browser',
    allowedResourceHosts: ['thumb.wikimedia.org'],
    egressMode: 'public-only'
  };
  const html = `<!doctype html><html><head><title>Web browser</title><script src="https://evil.test/x.js"></script>
    <link rel="stylesheet" href="https://evil.test/x.css"><style>body{background:url(https://evil.test/x)}</style></head>
    <body><main><h1>Web browser</h1><p onclick="steal()">Article body <b>bold</b></p>
    <a href="/wiki/HTML">HTML</a><a href="https://evil.test/x">bad</a><a href="javascript:alert(1)">js</a>
    <img src="//thumb.wikimedia.org/wikipedia/commons/a.png" alt="ok" onerror="steal()">
    <img src="//upload.wikimedia.org/wikipedia/commons/b.png" alt="not approved">
    <iframe src="https://evil.test/frame"></iframe><svg><script>alert(1)</script></svg>
    <form action="/w/index.php" method="get"><input type="search" name="search"><input type="hidden" name="title" value="Special:Search"><button type="submit">Search</button></form>
    <form action="/w/index.php" method="post"><input name="x"><button type="submit">Post</button></form>
    </main></body></html>`;
  const parsed = preview.parsePreviewHtml(html, site.entryUrl, site, 'page-1', preview.LIMITS);
  assert.equal(parsed.report.scripts >= 1, true);
  assert.equal(parsed.report.styleElements, 1);
  assert.equal(parsed.report.externalStyles, 1);
  assert.equal(parsed.report.framesOrObjects, 1);
  assert.ok(parsed.report.handlersRejected >= 2);
  assert.equal(parsed.report.linksAccepted, 1);
  assert.equal(parsed.report.linksRejected, 2);
  assert.equal(parsed.report.imagesAccepted, 1);
  assert.equal(parsed.report.imagesRejected, 1);
  assert.equal(parsed.report.formsAccepted, 1);
  assert.ok(parsed.report.formsRejected >= 1);
  assert.equal(parsed.safety.ok, true);
  assert.equal(parsed.safety.urlAttrPresent, false);
  const json = JSON.stringify(parsed.model);
  for (const bad of ['<script', 'onclick', 'onerror', 'steal', 'evil.test', 'upload.wikimedia.org', 'href', 'src', 'action', 'javascript:']) {
    assert.ok(!json.includes(bad), `model leaked ${bad}`);
  }
  assert.equal(parsed.model.nodes.some((n) => n.t === 'form'), true);

  const validated = {
    url: new URL('https://en.wikipedia.org/wiki/Web_browser'),
    host: 'en.wikipedia.org',
    port: 443,
    entries: [{ address: '203.0.113.10', family: 4 }, { address: '203.0.113.11', family: 4 }]
  };
  const built = preview.buildPinnedRequestOptions(validated, { accept: 'text/html' }, 5000);
  assert.equal(built.isHttps, true);
  assert.equal(built.options.rejectUnauthorized, true);
  assert.deepEqual(built.options.ALPNProtocols, ['http/1.1']);
  assert.equal(built.options.servername, 'en.wikipedia.org');
  assert.equal(built.options.agent, false);
  assert.equal(built.options.method, 'GET');
  let lookedUp = null;
  built.options.lookup('en.wikipedia.org', { all: true }, (err, entries) => { assert.equal(err, null); lookedUp = entries; });
  assert.deepEqual(lookedUp.map((e) => e.address), ['203.0.113.10', '203.0.113.11']);
  let single = null;
  built.options.lookup('en.wikipedia.org', {}, (err, address, family) => { assert.equal(err, null); single = { address, family }; });
  assert.deepEqual(single, { address: '203.0.113.10', family: 4 });
});

test('preview serializes GET forms in document order, replaces action query, and keeps hidden defaults', async (t) => {
  const { app, fixture } = await createHarness(t);
  const site = await createSite(app, fixture, { siteId: 'form-order', entryUrl: `${fixture.origin}/wiki/FormOrder` });
  const opened = await openPreview(app, site.siteId);
  assert.equal(opened.status, 201, opened.text);
  const page = opened.json.page;
  const form = walkModel(page.nodes).find((n) => n.t === 'form');
  assert.ok(form);
  const before = fixture.requests.length;
  const submit = await api(app, 'POST', `/previews/${opened.json.previewId}/actions`, {
    body: { action: 'submit-form', pageId: page.pageId, formId: form.formId, values: { search: 'lwt preview test' } }
  });
  assert.equal(submit.status, 200, submit.text);
  assert.equal(submit.json.form.submitted, true);
  assert.equal(submit.json.form.inputEchoMatched, true);
  assert.equal(fixture.requests.length, before + 1);
  const req = fixture.requests[fixture.requests.length - 1];
  assert.equal(req.path, '/search');
  assert.equal(req.rawQuery, '?search=lwt+preview+test&title=Special%3ASearch');
  assert.equal(req.query.search, 'lwt preview test');
  assert.equal(req.query.title, 'Special:Search');
  assert.equal(req.query.stale, undefined, 'action URL query is replaced by form controls');
});

test('preview reports blocked verification redirects and verification pages without committing results or losing the current page', async (t) => {
  const { app, fixture, guardCalls } = await createHarness(t);
  const blockedSite = await createSite(app, fixture, { siteId: 'blocked-site', entryUrl: `${fixture.origin}/wiki/SearchBlocked` });
  const opened = await openPreview(app, blockedSite.siteId);
  assert.equal(opened.status, 201, opened.text);
  const page = opened.json.page;
  const all = walkModel(page.nodes);
  const form = all.find((n) => n.t === 'form');
  const nextLink = all.find((n) => n.t === 'a' && n.children && n.children.some((c) => c.t === 'text' && c.text === 'Next Article'));
  assert.ok(form && nextLink);
  const before = fixture.requests.length;
  const blocked = await api(app, 'POST', `/previews/${opened.json.previewId}/actions`, {
    body: { action: 'submit-form', pageId: page.pageId, formId: form.formId, values: { search: 'lwt preview qa' } }
  });
  assert.equal(blocked.status, 200, blocked.text);
  assert.equal(blocked.json.blocked, true);
  assert.equal(blocked.json.page, null);
  assert.equal(blocked.json.form.submitted, false);
  assert.equal(blocked.json.form.blocked, true);
  assert.equal(blocked.json.form.reason, 'verification_required');
  assert.equal(blocked.json.form.blockedHost, 'evil.test');
  assert.equal(blocked.json.form.inputEchoMatched, false);
  assert.deepEqual(blocked.json.form.queryFields, ['search']);
  assert.ok(fixture.requests.length > before, 'search request reached the allowlisted fixture origin');
  assert.ok(fixture.requests.every((r) => r.path !== '/challenge'), 'blocked redirect never reached the external host');
  assert.ok(guardCalls.some((c) => c.input.startsWith('https://evil.test/challenge')), 'redirect hop passed through EgressGuard.check');
  const nav = await api(app, 'POST', `/previews/${opened.json.previewId}/actions`, {
    body: { action: 'navigate', pageId: page.pageId, linkId: nextLink.linkId }
  });
  assert.equal(nav.status, 200, nav.text);
  assert.equal(nav.json.page.title, 'Next Page');
  assert.equal((await api(app, 'DELETE', `/previews/${opened.json.previewId}`)).status, 200);

  const externalSite = await createSite(app, fixture, { siteId: 'external-site', entryUrl: `${fixture.origin}/wiki/SearchExternal` });
  const openedExternal = await openPreview(app, externalSite.siteId);
  const externalForm = walkModel(openedExternal.json.page.nodes).find((n) => n.t === 'form');
  const external = await api(app, 'POST', `/previews/${openedExternal.json.previewId}/actions`, {
    body: { action: 'submit-form', pageId: openedExternal.json.page.pageId, formId: externalForm.formId, values: { search: 'lwt preview qa' } }
  });
  assert.equal(external.status, 200, external.text);
  assert.equal(external.json.blocked, true);
  assert.equal(external.json.form.reason, 'external_redirect_blocked');
  assert.equal(external.json.form.blockedHost, 'evil.test');
  assert.equal((await api(app, 'DELETE', `/previews/${openedExternal.json.previewId}`)).status, 200);

  const challengeSite = await createSite(app, fixture, { siteId: 'challenge-site', entryUrl: `${fixture.origin}/wiki/SearchChallenge` });
  const openedChallenge = await openPreview(app, challengeSite.siteId);
  const challengeForm = walkModel(openedChallenge.json.page.nodes).find((n) => n.t === 'form');
  const challenge = await api(app, 'POST', `/previews/${openedChallenge.json.previewId}/actions`, {
    body: { action: 'submit-form', pageId: openedChallenge.json.page.pageId, formId: challengeForm.formId, values: { search: 'lwt preview qa' } }
  });
  assert.equal(challenge.status, 200, challenge.text);
  assert.equal(challenge.json.blocked, true);
  assert.equal(challenge.json.page, null);
  assert.equal(challenge.json.form.reason, 'verification_required');
  assert.equal(challenge.json.form.blockedHost, '127.0.0.1');
  assert.equal((await api(app, 'DELETE', `/previews/${openedChallenge.json.previewId}`)).status, 200);

  const httpBlockedSite = await createSite(app, fixture, { siteId: 'http-blocked-site', entryUrl: `${fixture.origin}/wiki/SearchHttpBlocked` });
  const openedHttp = await openPreview(app, httpBlockedSite.siteId);
  assert.equal(openedHttp.status, 201, openedHttp.text);
  const httpForm = walkModel(openedHttp.json.page.nodes).find((n) => n.t === 'form');
  const httpBlocked = await api(app, 'POST', `/previews/${openedHttp.json.previewId}/actions`, {
    body: { action: 'submit-form', pageId: openedHttp.json.page.pageId, formId: httpForm.formId, values: { search: 'lwt preview qa' } }
  });
  assert.equal(httpBlocked.status, 200, httpBlocked.text);
  assert.equal(httpBlocked.json.blocked, true);
  assert.equal(httpBlocked.json.form.reason, 'verification_required');
});

test('deployed UI exposes the Chinese interactive preview action with opaque sandbox, CSP and no browser binding', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'ui', 'index.html'), 'utf8');
  assert.ok(html.includes('data-preview-site='));
  assert.ok(html.includes('交互预览'));
  assert.ok(html.includes("new MessageChannel()"));
  assert.ok(html.includes("setAttribute('sandbox', 'allow-scripts allow-forms')"));
  assert.ok(!/allow-same-origin/.test(html), 'sandbox must never include allow-same-origin');
  assert.ok(html.includes("default-src 'none'"));
  assert.ok(html.includes("connect-src 'none'"));
  assert.ok(html.includes("frame-src 'none'"));
  assert.ok(html.includes("form-action 'none'"));
  assert.ok(html.includes("base-uri 'none'"));
  assert.ok(html.includes("object-src 'none'"));
  assert.ok(!html.includes('__lwtRealBroker'), 'no browser binding');
  assert.ok(!html.includes('allow-forms allow-same-origin'));
  assert.ok(html.includes('/previews'));
  assert.ok(!html.includes('evaluateOnNewDocument'));
  assert.ok(html.includes("event.key !== 'Enter'"), 'trusted child runtime supports Enter-key form submit');
  assert.ok(html.includes("renderNotice"), 'trusted child runtime renders in-iframe notices');
  assert.ok(html.includes("data.blocked === true"), 'trusted shell and child handle blocked verification outcomes');
  assert.ok(html.includes("转真浏览器打开"), 'blocked notice points to the user-controlled official-site option');
  assert.ok(html.includes("aria-busy"), 'form shows busy state while submitting');
});
