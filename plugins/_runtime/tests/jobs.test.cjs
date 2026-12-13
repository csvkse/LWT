'use strict';

/**
 * Contract tests for the shared job registry and process helpers.
 *
 * Run: node --test plugins/_runtime/tests/
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createJobRegistry, run, npmBinary, npmEnv, executeSteps } = require('../lib/jobs');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-jobs-'));
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

test('jobs: create assigns an id and persists queued state', () => {
  const dir = tmpDir();
  try {
    const registry = createJobRegistry({ jobsPath: path.join(dir, 'jobs.json') });
    const job = registry.create('install');
    assert.ok(job.id.startsWith('install-'));
    assert.strictEqual(job.state, 'queued');
    assert.strictEqual(registry.get(job.id).state, 'queued');

    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'jobs.json'), 'utf8'));
    assert.ok(onDisk[job.id]);
    assert.strictEqual(onDisk[job.id].state, 'queued');
  } finally { cleanup(dir); }
});

test('jobs: a restart marks running and queued jobs interrupted', () => {
  const dir = tmpDir();
  const jobsPath = path.join(dir, 'jobs.json');
  try {
    const first = createJobRegistry({ jobsPath });
    const running = first.create('install');
    first.update(running.id, { state: 'running' });
    const queued = first.create('install');

    // Simulate a bridge restart: a new registry over the same file.
    const second = createJobRegistry({ jobsPath });
    assert.strictEqual(second.get(running.id).state, 'interrupted');
    assert.strictEqual(second.get(queued.id).state, 'interrupted');
    assert.match(second.get(running.id).error, /restarted/);
  } finally { cleanup(dir); }
});

test('jobs: log keeps only the configured tail', () => {
  const dir = tmpDir();
  try {
    const registry = createJobRegistry({ jobsPath: path.join(dir, 'jobs.json'), maxLogLines: 5 });
    const job = registry.create('install');
    for (let i = 0; i < 20; i += 1) registry.log(job.id, `line ${i}`);
    const lines = registry.get(job.id).log;
    assert.strictEqual(lines.length, 5);
    assert.match(lines[4], /line 19/);
  } finally { cleanup(dir); }
});

test('jobs: log splits multi-line output and drops blank lines', () => {
  const dir = tmpDir();
  try {
    const registry = createJobRegistry({ jobsPath: path.join(dir, 'jobs.json') });
    const job = registry.create('install');
    registry.log(job.id, 'a\n\nb\r\nc');
    const lines = registry.get(job.id).log;
    assert.strictEqual(lines.length, 3);
    assert.match(lines[1], /b$/);
  } finally { cleanup(dir); }
});

test('jobs: latest picks the most recent job of the kind', async () => {
  const dir = tmpDir();
  try {
    const registry = createJobRegistry({ jobsPath: path.join(dir, 'jobs.json') });
    const older = registry.create('install');
    registry.update(older.id, { startedAt: '2026-01-01T00:00:00.000Z' });
    const newer = registry.create('install');
    registry.update(newer.id, { startedAt: '2026-02-01T00:00:00.000Z' });
    assert.strictEqual(registry.latest('install').id, newer.id);
    assert.strictEqual(registry.latest('other'), null);
  } finally { cleanup(dir); }
});

test('jobs: active reports a running job and null once it settles', () => {
  const dir = tmpDir();
  try {
    const registry = createJobRegistry({ jobsPath: path.join(dir, 'jobs.json') });
    const job = registry.create('install');
    registry.update(job.id, { state: 'running' });
    assert.strictEqual(registry.active().id, job.id);
    registry.update(job.id, { state: 'succeeded' });
    assert.strictEqual(registry.active(), null);
  } finally { cleanup(dir); }
});

test('jobs: successState is configurable for plugins with a different UI vocabulary', () => {
  const dir = tmpDir();
  try {
    const registry = createJobRegistry({ jobsPath: path.join(dir, 'jobs.json'), successState: 'completed' });
    assert.strictEqual(registry.successState, 'completed');
  } finally { cleanup(dir); }
});

test('run: resolves with the exit code and streams both output streams', async () => {
  const dir = tmpDir();
  try {
    const lines = [];
    const isWin = process.platform === 'win32';
    const result = await run(
      isWin ? 'cmd' : 'sh',
      isWin ? ['/c', 'echo out & echo err 1>&2'] : ['-c', 'echo out; echo err 1>&2'],
      { cwd: dir, env: process.env, onLog: (t) => lines.push(t) }
    );
    assert.strictEqual(result.code, 0);
    assert.ok(lines.join('').includes('out'));
    assert.ok(lines.join('').includes('err'));
  } finally { cleanup(dir); }
});

test('run: a failing command resolves with its non-zero code, never rejects', async () => {
  const dir = tmpDir();
  try {
    const isWin = process.platform === 'win32';
    const result = await run(
      isWin ? 'cmd' : 'sh',
      isWin ? ['/c', 'exit 3'] : ['-c', 'exit 3'],
      { cwd: dir, env: process.env, onLog: () => {} }
    );
    assert.strictEqual(result.code, 3);
  } finally { cleanup(dir); }
});

test('run: a missing binary resolves with -1 and an error', async () => {
  const dir = tmpDir();
  try {
    const result = await run('lwt-definitely-not-a-binary', [], {
      cwd: dir, env: process.env, onLog: () => {}
    });
    assert.strictEqual(result.code, -1);
    assert.ok(result.error);
  } finally { cleanup(dir); }
});

test('run: timeout kills a long command and logs the reason', async () => {
  const dir = tmpDir();
  try {
    const lines = [];
    const isWin = process.platform === 'win32';
    const started = Date.now();
    const result = await run(
      isWin ? 'cmd' : 'sh',
      isWin ? ['/c', 'ping -n 30 127.0.0.1 >nul'] : ['-c', 'sleep 30'],
      { cwd: dir, env: process.env, onLog: (t) => lines.push(t), timeoutMs: 300 }
    );
    assert.ok(Date.now() - started < 8000, 'timeout must stop the process promptly');
    assert.ok(lines.join('').includes('[timeout]'));
    assert.notStrictEqual(result.code, 0);
  } finally { cleanup(dir); }
});

test('npmBinary prefers the sibling npm next to Node', () => {
  const dir = tmpDir();
  try {
    const binDir = path.join(dir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const nodeBin = path.join(binDir, process.platform === 'win32' ? 'node.exe' : 'node');
    fs.writeFileSync(nodeBin, '');
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    fs.writeFileSync(path.join(binDir, npm), '');
    assert.strictEqual(npmBinary(nodeBin), path.join(binDir, npm));
  } finally { cleanup(dir); }
});

test('npmBinary falls back to PATH when no sibling exists', () => {
  assert.strictEqual(npmBinary(null), 'npm');
  assert.strictEqual(npmBinary(path.join(os.tmpdir(), 'nowhere', 'node')), 'npm');
});

test('npmEnv sets registry and mirrors, never auditing', () => {
  const env = npmEnv({
    registry: 'https://registry.example.com',
    cacheDir: '/tmp/cache',
    mirrors: { npm_config_node_pty_binary_host_mirror: 'https://mirror.example.com' }
  });
  assert.strictEqual(env.npm_config_registry, 'https://registry.example.com');
  assert.strictEqual(env.npm_config_audit, 'false');
  assert.strictEqual(env.npm_config_fund, 'false');
  assert.strictEqual(env.npm_config_cache, '/tmp/cache');
  assert.strictEqual(env.npm_config_node_pty_binary_host_mirror, 'https://mirror.example.com');
});

test('npmEnv applies extraEnv last so a plugin can scope HOME and PATH', () => {
  const env = npmEnv({
    registry: 'https://registry.example.com',
    extraEnv: { HOME: '/vol/home', npm_node_execpath: '/vol/node/bin/node' }
  });
  assert.strictEqual(env.HOME, '/vol/home');
  assert.strictEqual(env.npm_node_execpath, '/vol/node/bin/node');
});

test('executeSteps advances the job through each step in order', async () => {
  const dir = tmpDir();
  try {
    const registry = createJobRegistry({ jobsPath: path.join(dir, 'jobs.json') });
    const job = registry.create('install');
    const order = [];
    const steps = [
      { name: 'one', percent: 20, run: async () => { order.push('one'); return 1; } },
      { name: 'two', percent: 60, run: async () => { order.push('two'); return 2; } },
      { name: 'three', percent: 95, run: async () => { order.push('three'); return 3; } }
    ];
    const results = await executeSteps(steps, registry, job.id, { marker: true });
    assert.deepStrictEqual(order, ['one', 'two', 'three']);
    assert.deepStrictEqual(results, [1, 2, 3]);
    assert.strictEqual(registry.get(job.id).percent, 95);
    assert.strictEqual(registry.get(job.id).step, 'three');
  } finally { cleanup(dir); }
});

test('executeSteps stops at the first throwing step', async () => {
  const dir = tmpDir();
  try {
    const registry = createJobRegistry({ jobsPath: path.join(dir, 'jobs.json') });
    const job = registry.create('install');
    const order = [];
    const steps = [
      { name: 'ok', percent: 20, run: async () => { order.push('ok'); } },
      { name: 'boom', percent: 50, run: async () => { order.push('boom'); throw new Error('nope'); } },
      { name: 'never', percent: 90, run: async () => { order.push('never'); } }
    ];
    await assert.rejects(() => executeSteps(steps, registry, job.id), /nope/);
    assert.deepStrictEqual(order, ['ok', 'boom']);
    assert.strictEqual(registry.get(job.id).percent, 50);
  } finally { cleanup(dir); }
});
