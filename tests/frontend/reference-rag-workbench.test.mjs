import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { proxyHttpRequest, proxyWebSocketUpgrade } = require('../../plugins/reference-rag/lib/strategies/proxy-rewrite');
const { createAuthStrategy } = require('../../plugins/reference-rag/lib/strategies/auth');

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return 'http://127.0.0.1:' + server.address().port;
}

test('RR SignalR upgrade forwards path and Origin and strips the platform cookie', { timeout: 5000 }, async t => {
  const upstream = createServer();
  const gateway = createServer();
  const sockets = new Set();
  for (const server of [upstream, gateway]) {
    server.on('connection', socket => sockets.add(socket));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  }
  const url = server => 'http://127.0.0.1:' + server.address().port;
  const origin = url(gateway);
  const key = randomBytes(16).toString('base64');
  const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  let observed;
  upstream.on('upgrade', (req, socket) => {
    observed = [req.url, req.headers.origin, req.headers.cookie];
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    socket.write(Buffer.from([0x81, 2, 123, 125]));
  });
  gateway.on('upgrade', (req, socket, head) => {
    req.url = req.url.slice('/plugins/reference-rag'.length);
    proxyWebSocketUpgrade(req, socket, head, url(upstream), createAuthStrategy('platform-to-apikey'), {});
  });
  const req = request(origin + '/plugins/reference-rag/hubs/index?id=qa', { headers: {
    Connection: 'Upgrade', Upgrade: 'websocket', Origin: origin, Cookie: 'qa=sample',
    'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13'
  } });
  req.end();
  const [response, client, head] = await once(req, 'upgrade');
  t.after(() => client.destroy());
  assert.equal(response.statusCode, 101);
  assert.equal(response.headers['sec-websocket-accept'], accept);
  assert.deepEqual(observed, ['/hubs/index?id=qa', origin, undefined]);
  let frame = head;
  while (frame.length < 4) frame = Buffer.concat([frame, (await once(client, 'data'))[0]]);
  assert.deepEqual([...frame], [0x81, 2, 123, 125]);
});

test('RR mounted workbench navigation keeps module imports and API reads under the same prefix', async t => {
  const mount = '/plugins/reference-rag/';
  const requests = [];
  const upstream = await listen(t, (req, res) => {
    requests.push([req.url, req.headers['x-forwarded-prefix'], req.headers['accept-encoding']]);
    if (req.url.startsWith('/api/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"items":[]}');
    } else {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><head></head><body><script type="module" src="./app.js"></script></body></html>');
    }
  });
  const gateway = await listen(t, (req, res) => {
    req.url = req.url.slice(mount.length - 1);
    proxyHttpRequest(req, res, upstream, createAuthStrategy('platform-to-apikey'), {});
  });
  const page = await fetch(gateway + mount + 'governance/rules', { headers: { accept: 'text/html' } });
  const html = await page.text();
  const base = html.match(/<base href="([^"]+)"/)?.[1];
  assert.equal(base, mount);
  assert.equal(new URL('./app.js', gateway + base).pathname, mount + 'app.js');
  const result = await fetch(gateway + base + 'api/rules?ns=search.synonym');
  assert.deepEqual(await result.json(), { items: [] });
  assert.deepEqual(requests[0], ['/governance/rules', mount.slice(0, -1), 'identity']);
  assert.equal(requests[1][0], '/api/rules?ns=search.synonym');
});

test('bridge serves its logs only under _control and proxies the RR logs page', async t => {
  const manifest = require('../../plugins/reference-rag/plugin.json');
  assert.equal(manifest.ingress.controlPlane.stripControlPrefix, false);
  const upstream = await listen(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><head></head><body>RR page ' + req.url + '</body></html>');
  });
  const adapters = require('../../plugins/reference-rag/lib/adapters');
  const config = require('../../plugins/reference-rag/lib/config');
  t.mock.method(config, 'loadConfig', () => ({ mode: 'embedded-remote', startupGraceMs: 3000 }));
  t.mock.method(config, 'loadSecrets', () => ({}));
  t.mock.method(adapters, 'createAdapter', () => ({
    name: 'embedded-remote', probe: async () => ({ ok: true }), start: async () => ({}),
    healthCheck: async () => ({ ok: true }), stop: async () => {},
    getEndpoint: () => upstream, getLogs: () => ['bridge']
  }));
  const bridge = require('../../plugins/reference-rag/lib/bridge');
  const server = bridge.createBridgeServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.close(); await bridge.stopRuntime(); });
  assert.equal((await bridge.startRuntime()).ok, true);
  const base = 'http://127.0.0.1:' + server.address().port;
  assert.match(await (await fetch(base + '/logs')).text(), /RR page \/logs/);
  assert.deepEqual((await (await fetch(base + '/_control/logs')).json()).logs, ['bridge']);
});
