'use strict';

/**
 * Contract tests for the shared HTTP scaffolding.
 *
 * Run: node --test plugins/_runtime/tests/
 */

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const {
  json, readBody, bearer, sessionCookie, looksLikeJwt, createAuthorizer, createBridgeServer
} = require('../lib/server');

/** Minimal request/response doubles so no socket is needed. */
function fakeReq({ method = 'GET', url = '/', headers = {}, body = null } = {}) {
  const listeners = {};
  const req = {
    method,
    url,
    headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
    on(event, cb) {
      (listeners[event] = listeners[event] || []).push(cb);
      return req;
    },
    destroy() { req.destroyed = true; },
    emit(event, arg) { (listeners[event] || []).forEach((cb) => cb(arg)); }
  };
  process.nextTick(() => {
    if (body !== null) req.emit('data', Buffer.from(body));
    req.emit('end');
  });
  return req;
}

function fakeRes() {
  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    headersSent: false,
    writeHead(status, headers) { res.statusCode = status; res.headers = headers; res.headersSent = true; return res; },
    end(chunk) { if (chunk) res.body += chunk; return res; }
  };
  return res;
}

// ----------------------------------------------------------------- primitives

test('json sets no-store and a byte-accurate length', () => {
  const res = fakeRes();
  json(res, 201, { ok: true, text: '中文' });
  assert.strictEqual(res.statusCode, 201);
  assert.strictEqual(res.headers['Cache-Control'], 'no-store');
  assert.strictEqual(Number(res.headers['Content-Length']), Buffer.byteLength(res.body));
  assert.deepStrictEqual(JSON.parse(res.body), { ok: true, text: '中文' });
});

test('readBody returns an empty object for an empty request', async () => {
  const body = await readBody(fakeReq({ body: null }));
  assert.deepStrictEqual(body, {});
});

test('readBody parses JSON', async () => {
  const body = await readBody(fakeReq({ body: '{"a":1}' }));
  assert.deepStrictEqual(body, { a: 1 });
});

test('readBody rejects invalid JSON with a 400 status', async () => {
  await assert.rejects(() => readBody(fakeReq({ body: '{oops' })), (err) => err.status === 400);
});

test('readBody rejects an oversized body with a 413 status', async () => {
  const huge = 'x'.repeat(64);
  await assert.rejects(
    () => readBody(fakeReq({ body: huge }), 16),
    (err) => err.status === 413
  );
});

test('bearer strips the scheme and trims', () => {
  assert.strictEqual(bearer({ headers: { authorization: 'Bearer  abc ' } }), 'abc');
  assert.strictEqual(bearer({ headers: {} }), '');
});

test('sessionCookie reads lwt_token and decodes it', () => {
  assert.strictEqual(sessionCookie({ headers: { cookie: 'a=1; lwt_token=x%2Ey; b=2' } }), 'x.y');
  assert.strictEqual(sessionCookie({ headers: {} }), '');
});

test('looksLikeJwt accepts three segments above the length floor', () => {
  assert.strictEqual(looksLikeJwt('a'.repeat(20) + '.' + 'b'.repeat(20) + '.c'), true);
  assert.strictEqual(looksLikeJwt('short.a.b'), false);
  assert.strictEqual(looksLikeJwt(''), false);
});

// ----------------------------------------------------------------- authorizer

test('authorizer accepts a matching bridge token', () => {
  const authorize = createAuthorizer({ getBridgeToken: () => 'tok', bridgeTokenHeader: 'x-lwt-test-token' });
  assert.strictEqual(authorize({ headers: { 'x-lwt-test-token': 'tok' } }), true);
  assert.strictEqual(authorize({ headers: { 'x-lwt-test-token': 'wrong' } }), false);
});

test('authorizer rejects a forged JWT as bearer, token header or cookie by default', () => {
  // A three-segment string proves nothing: `looksLikeJwt` never verified a signature.
  const forgedJwt = 'aaaaaaaaaaaaaaa.bbbbbbbbbbbbbbb.ccccccccccccccc';
  const authorize = createAuthorizer({ getBridgeToken: () => 'tok' });
  assert.strictEqual(looksLikeJwt(forgedJwt), true, 'the shape check still classifies it as JWT-shaped');
  assert.strictEqual(authorize({ headers: { authorization: `Bearer ${forgedJwt}` } }), false);
  assert.strictEqual(authorize({ headers: { 'x-lwt-token': forgedJwt } }), false);
  assert.strictEqual(authorize({ headers: { cookie: `lwt_token=${forgedJwt}` } }), false);
  assert.strictEqual(authorize({ headers: { cookie: 'lwt_token=xxx.yyy.zzz' } }), false);
});

test('authorizer honours allowLegacyJwtFallback when a caller explicitly opts in', () => {
  const jwt = 'a'.repeat(30) + '.' + 'b'.repeat(30) + '.sig';
  const authorize = createAuthorizer({ getBridgeToken: () => 'tok', allowLegacyJwtFallback: true });
  assert.strictEqual(authorize({ headers: { authorization: `Bearer ${jwt}` } }), true);
  assert.strictEqual(authorize({ headers: { 'x-lwt-token': jwt } }), true);
  assert.strictEqual(authorize({ headers: { cookie: `lwt_token=${jwt}` } }), true);
});

test('authorizer rejects an unauthenticated request', () => {
  const authorize = createAuthorizer({ getBridgeToken: () => 'tok' });
  assert.strictEqual(authorize({ headers: {} }), false);
});

test('authorizer accepts the platform-injected internal secret', () => {
  // The platform must be able to call control-plane endpoints (e.g. /entry) without
  // ever reading the bridge token persisted in the plugin volume.
  const authorize = createAuthorizer({
    getBridgeToken: () => 'tok',
    getInternalSecret: () => 'platform-secret',
    internalSecretHeader: 'x-lwt-test-internal'
  });
  assert.strictEqual(authorize({ headers: { 'x-lwt-test-internal': 'platform-secret' } }), true);
  assert.strictEqual(authorize({ headers: { 'x-lwt-test-internal': 'forged' } }), false);
});

test('authorizer ignores the internal secret when the platform never supplied one', () => {
  const authorize = createAuthorizer({
    getBridgeToken: () => 'tok',
    getInternalSecret: () => '',
    internalSecretHeader: 'x-lwt-test-internal'
  });
  // An empty expected value must not make an empty header a credential.
  assert.strictEqual(authorize({ headers: { 'x-lwt-test-internal': '' } }), false);
  assert.strictEqual(authorize({ headers: {} }), false);
});

test('authorizer treats an empty header as no credential even with a matching empty token', () => {
  const authorize = createAuthorizer({ getBridgeToken: () => '' });
  assert.strictEqual(authorize({ headers: {} }), false);
  assert.strictEqual(authorize({ headers: { 'x-lwt-bridge-token': '' } }), false);
});

// --------------------------------------------------------------------- server

async function withServer(opts, fn) {
  const { server, json: respond, readBody: read } = createBridgeServer(opts);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn({ port, json: respond, readBody: read });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function request(port, path, headers = {}, method = 'GET', body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: text, headers: res.headers }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('server: /health is public', async () => {
  await withServer({
    routes: { 'GET /health': (req, res) => json(res, 200, { ok: true }) },
    authorized: () => false
  }, async ({ port }) => {
    const res = await request(port, '/health');
    assert.strictEqual(res.status, 200);
  });
});

test('server: a protected route rejects an anonymous caller', async () => {
  await withServer({
    routes: { 'GET /status': (req, res) => json(res, 200, { ok: true }) },
    authorized: () => false
  }, async ({ port }) => {
    const res = await request(port, '/status');
    assert.strictEqual(res.status, 401);
  });
});

test('server: a protected route accepts an authorized caller', async () => {
  await withServer({
    routes: { 'GET /status': (req, res) => json(res, 200, { ok: true }) },
    authorized: () => true
  }, async ({ port }) => {
    const res = await request(port, '/status');
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(JSON.parse(res.body), { ok: true });
  });
});

test('server: forged Authorization and cookie get 401, real credentials get 200', async () => {
  const authorize = createAuthorizer({
    getBridgeToken: () => 'bridge-tok',
    getInternalSecret: () => 'platform-secret',
    bridgeTokenHeader: 'x-lwt-test-token'
  });
  await withServer({
    routes: { 'GET /status': (req, res) => json(res, 200, { ok: true }) },
    authorized: authorize
  }, async ({ port }) => {
    const forgedJwt = 'aaaaaaaaaaaaaaa.bbbbbbbbbbbbbbb.ccccccccccccccc';
    const fake = await request(port, '/status', { authorization: `Bearer ${forgedJwt}` });
    assert.strictEqual(fake.status, 401);
    const forgedCookie = await request(port, '/status', { cookie: 'lwt_token=xxx.yyy.zzz' });
    assert.strictEqual(forgedCookie.status, 401);

    const internal = await request(port, '/status', { 'x-lwt-internal-secret': 'platform-secret' });
    assert.strictEqual(internal.status, 200);
    const bridge = await request(port, '/status', { 'x-lwt-test-token': 'bridge-tok' });
    assert.strictEqual(bridge.status, 200);
  });
});

test('server: an unknown path returns a JSON 404, never HTML', async () => {
  await withServer({
    routes: {},
    authorized: () => true
  }, async ({ port }) => {
    const res = await request(port, '/nothing');
    assert.strictEqual(res.status, 404);
    assert.match(res.headers['content-type'], /application\/json/);
  });
});

test('server: a dynamic resolver handles path parameters', async () => {
  await withServer({
    routes: {},
    resolve: (method, urlPath) => {
      const match = /^\/install\/([\w-]+)$/.exec(urlPath);
      if (method === 'GET' && match) {
        return (req, res) => json(res, 200, { id: match[1] });
      }
      return null;
    },
    authorized: () => true
  }, async ({ port }) => {
    const res = await request(port, '/install/job-123');
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(JSON.parse(res.body), { id: 'job-123' });
  });
});

test('server: a throwing handler becomes a JSON 500 without leaking a stack', async () => {
  await withServer({
    routes: {
      'GET /boom': () => { throw Object.assign(new Error('internal detail'), { status: 500 }); }
    },
    authorized: () => true
  }, async ({ port }) => {
    const res = await request(port, '/boom');
    assert.strictEqual(res.status, 500);
    assert.ok(!res.body.includes('at '), 'response must not contain a stack trace');
  });
});

test('server: a handler-provided status is honoured', async () => {
  await withServer({
    routes: {
      'GET /teapot': () => { throw Object.assign(new Error('nope'), { status: 418 }); }
    },
    authorized: () => true
  }, async ({ port }) => {
    const res = await request(port, '/teapot');
    assert.strictEqual(res.status, 418);
  });
});
