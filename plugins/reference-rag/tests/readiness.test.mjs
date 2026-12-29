import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { once } from 'node:events';

const require = createRequire(import.meta.url);
const { ExternalEndpointAdapter } = require('../lib/adapters/external-endpoint');

test('HTML fallback with HTTP 200 is not a ready RR service', async t => {
  const server = http.createServer((_, res) => res.end('<html>control</html>'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const adapter = new ExternalEndpointAdapter();
  const result = await adapter.probe({ externalUrl: 'http://127.0.0.1:' + server.address().port });
  assert.equal(result.ok, false);
});

test('start waits for readiness, shares concurrent requests and respects stop', async () => {
  const adapters = require('../lib/adapters');
  const config = require('../lib/config');
  let pending = Promise.withResolvers();
  let entered = Promise.withResolvers();
  let starts = 0;
  adapters.createAdapter = () => ({
    name: 'embedded-remote',
    probe: async () => ({ ok: true }),
    start: async () => ({ pid: ++starts }),
    stop: async () => {},
    healthCheck: async () => { entered.resolve(); return pending.promise; }
  });
  config.loadConfig = () => ({ mode: 'embedded-remote', startupGraceMs: 3000 });
  config.loadSecrets = () => ({});
  const { startRuntime, stopRuntime, fsm } = require('../lib/bridge');
  const a = startRuntime(), b = startRuntime();
  await entered.promise;
  assert.equal(fsm.state, 'STARTING_GRACE');
  assert.equal(starts, 1);
  pending.resolve({ ok: true });
  assert.equal((await a).ok, true);
  assert.equal((await b).fsm.state, 'HEALTHY');
  await stopRuntime();
  pending = Promise.withResolvers();
  entered = Promise.withResolvers();
  const stale = startRuntime();
  await entered.promise;
  const stop = stopRuntime();
  pending.resolve({ ok: true });
  await stop;
  assert.equal((await stale).ok, false);
  assert.equal(fsm.state, 'STOPPED');
});
