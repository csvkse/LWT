'use strict';

/**
 * Contract tests for the shared sidecar supervisor.
 *
 * Run: node --test plugins/_runtime/tests/
 */

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const { createSupervisor } = require('../lib/supervisor');

const NODE = process.execPath;
const isWin = process.platform === 'win32';

/** Start a tiny HTTP server that the supervisor can probe. */
function healthServer(status = 200) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(status);
      res.end('ok');
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

test('supervisor: describe is idle before the first start', () => {
  const sup = createSupervisor({ strategy: { spawn: () => ({ error: 'never' }) }, name: 'probe' });
  const d = sup.describe();
  assert.strictEqual(d.state, 'stopped');
  assert.strictEqual(d.pid, null);
  assert.deepStrictEqual(d.logTail, []);
});

test('supervisor: a spawn strategy error marks the sidecar missing without throwing', async () => {
  const sup = createSupervisor({
    strategy: { spawn: () => ({ error: 'not installed' }) },
    name: 'probe'
  });
  const result = await sup.start();
  assert.strictEqual(result.ok, false);
  assert.match(result.error, /not installed/);
  assert.strictEqual(sup.describe().state, 'missing');
});

test('supervisor: a healthy child reaches running and reports its pid', async () => {
  const { server, port } = await healthServer();
  const sup = createSupervisor({
    name: 'probe',
    port,
    pollIntervalMs: 50,
    strategy: {
      spawn: () => ({ command: NODE, args: ['-e', 'setInterval(()=>{},1000)'], cwd: process.cwd(), env: process.env })
    }
  });
  try {
    const started = await sup.start();
    assert.strictEqual(started.ok, true, started.error);
    assert.strictEqual(sup.describe().state, 'running');
    assert.ok(sup.describe().pid);
    assert.strictEqual(sup.describe().port, port);
  } finally {
    await sup.stop();
    await closeServer(server);
  }
});

test('supervisor: a child that never serves the health path becomes unhealthy', async () => {
  const { server, port } = await healthServer(503);
  const sup = createSupervisor({
    name: 'probe',
    port,
    readyTimeoutMs: 700,
    pollIntervalMs: 50,
    strategy: {
      spawn: () => ({ command: NODE, args: ['-e', 'setInterval(()=>{},1000)'], cwd: process.cwd(), env: process.env })
    }
  });
  try {
    const started = await sup.start();
    assert.strictEqual(started.ok, false);
    assert.strictEqual(sup.describe().state, 'unhealthy');
    assert.match(sup.describe().lastError, /did not become healthy/);
  } finally {
    await sup.stop();
    await closeServer(server);
  }
});

test('supervisor: stop is idempotent and terminates the child', async () => {
  const { server, port } = await healthServer();
  let childPid = null;
  const sup = createSupervisor({
    name: 'probe',
    port,
    pollIntervalMs: 50,
    strategy: {
      spawn: () => ({ command: NODE, args: ['-e', 'setInterval(()=>{},1000)'], cwd: process.cwd(), env: process.env })
    }
  });
  try {
    await sup.start();
    childPid = sup.describe().pid;
    assert.ok(childPid);

    const first = await sup.stop();
    assert.strictEqual(first.ok, true);
    assert.strictEqual(sup.describe().state, 'stopped');
    assert.strictEqual(sup.describe().pid, null);

    const second = await sup.stop();
    assert.strictEqual(second.ok, true);
    assert.strictEqual(second.alreadyStopped, true);
  } finally {
    await closeServer(server);
  }
});

test('supervisor: a custom health strategy overrides the port probe', async () => {
  let calls = 0;
  const sup = createSupervisor({
    name: 'probe',
    port: 1, // deliberately unusable
    pollIntervalMs: 50,
    strategy: {
      health: async () => { calls += 1; return true; },
      spawn: () => ({ command: NODE, args: ['-e', 'setInterval(()=>{},1000)'], cwd: process.cwd(), env: process.env })
    }
  });
  try {
    const started = await sup.start();
    assert.strictEqual(started.ok, true, started.error);
    assert.ok(calls >= 1);
  } finally {
    await sup.stop();
  }
});

test('supervisor: log tail is bounded and newest-last', () => {
  const sup = createSupervisor({
    strategy: { spawn: () => ({ error: 'x' }) },
    name: 'probe',
    maxLogLines: 4
  });
  for (let i = 0; i < 10; i += 1) sup.log(`line ${i}`);
  const tail = sup.tail(4);
  assert.strictEqual(tail.length, 4);
  assert.match(tail[3], /line 9/);
  assert.strictEqual(sup.describe().logTail.length, 4);
});

test('supervisor: describe exposes the sidecar url once the port is known', () => {
  const sup = createSupervisor({
    strategy: { spawn: () => ({ error: 'x' }) },
    name: 'probe',
    port: 18099
  });
  assert.strictEqual(sup.describe().url, 'http://127.0.0.1:18099');
});

test('supervisor: restart stops then starts again', async () => {
  const { server, port } = await healthServer();
  const sup = createSupervisor({
    name: 'probe',
    port,
    pollIntervalMs: 50,
    strategy: {
      spawn: () => ({ command: NODE, args: ['-e', 'setInterval(()=>{},1000)'], cwd: process.cwd(), env: process.env })
    }
  });
  try {
    await sup.start();
    const firstPid = sup.describe().pid;
    const restarted = await sup.restart();
    assert.strictEqual(restarted.ok, true, restarted.error);
    assert.strictEqual(sup.describe().state, 'running');
    assert.ok(sup.describe().pid);
    assert.notStrictEqual(sup.describe().pid, firstPid);
  } finally {
    await sup.stop();
    await closeServer(server);
  }
});

test('supervisor: start is a no-op while already running', async () => {
  const { server, port } = await healthServer();
  const sup = createSupervisor({
    name: 'probe',
    port,
    pollIntervalMs: 50,
    strategy: {
      spawn: () => ({ command: NODE, args: ['-e', 'setInterval(()=>{},1000)'], cwd: process.cwd(), env: process.env })
    }
  });
  try {
    await sup.start();
    const again = await sup.start();
    assert.strictEqual(again.ok, true);
    assert.strictEqual(again.alreadyRunning, true);
  } finally {
    await sup.stop();
    await closeServer(server);
  }
});

test('supervisor: onLog observes every child line', async () => {
  // Some sidecars print a one-time value (a launch URL with a per-process token)
  // that only exists in stdout. The observer is how a plugin captures it.
  const { server, port } = await healthServer();
  const seen = [];
  const sup = createSupervisor({
    name: 'probe',
    port,
    pollIntervalMs: 50,
    onLog: (line) => seen.push(line),
    strategy: {
      spawn: () => ({
        command: NODE,
        args: ['-e', 'console.log("startup: http://127.0.0.1:1/?token=abc"); setInterval(()=>{},1000)'],
        cwd: process.cwd(),
        env: process.env
      })
    }
  });
  try {
    await sup.start();
    // Readiness is an HTTP probe on a separate server and can be satisfied before
    // the child's first stdout chunk is delivered, so wait for the line itself.
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !seen.some((line) => line.includes('token=abc'))) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(seen.some((line) => line.includes('token=abc')), `observer saw: ${seen.join(' | ')}`);
  } finally {
    await sup.stop();
    await closeServer(server);
  }
});

test('supervisor: a throwing onLog observer does not break supervision', async () => {
  const { server, port } = await healthServer();
  const sup = createSupervisor({
    name: 'probe',
    port,
    pollIntervalMs: 50,
    onLog: () => { throw new Error('observer bug'); },
    strategy: {
      spawn: () => ({ command: NODE, args: ['-e', 'console.log("noise"); setInterval(()=>{},1000)'], cwd: process.cwd(), env: process.env })
    }
  });
  try {
    const result = await sup.start();
    assert.strictEqual(result.ok, true);
    assert.strictEqual(sup.state, 'running');
  } finally {
    await sup.stop();
    await closeServer(server);
  }
});
