import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createSessionListCache,
  createTerminalSessionsPoller,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/terminalSessionsPoller.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

test('TERM-SESSIONS-01: 并发请求共享同一 in-flight，TTL 内命中缓存并支持强制刷新', async () => {
  let calls = 0;
  let now = 1000;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const cache = createSessionListCache({
    loader: async () => {
      calls += 1;
      if (calls === 1) await gate;
      return { ok: true, data: [{ sessionId: 's1' }] };
    },
    ttlMs: 3000,
    now: () => now,
  });

  const first = cache.get();
  const second = cache.get();
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(calls, 1, '并发刷新必须合并为一次请求');
  assert.equal(a, b);
  assert.deepEqual(a.data, [{ sessionId: 's1' }]);

  now = 3500;
  await cache.get();
  assert.equal(calls, 1, 'TTL 内不得重复请求');

  now = 4500;
  await cache.get();
  assert.equal(calls, 2, 'TTL 过期后允许重新请求');

  await cache.get({ force: true });
  assert.equal(calls, 3, '强制刷新跳过缓存');

  cache.invalidate();
  await cache.get();
  assert.equal(calls, 4, '失效后必须重新请求');
});

test('TERM-SESSIONS-02: 失败响应不写入缓存，避免固化错误', async () => {
  let calls = 0;
  const cache = createSessionListCache({
    loader: async () => {
      calls += 1;
      return calls === 1 ? { ok: false, message: 'boom' } : { ok: true, data: [] };
    },
    ttlMs: 3000,
    now: () => 0,
  });

  const failed = await cache.get();
  assert.equal(failed.ok, false);
  const retried = await cache.get();
  assert.equal(calls, 2);
  assert.equal(retried.ok, true);
});

function createFakeTimers() {
  const timers = new Map();
  let nextId = 1;
  return {
    timers,
    setTimeoutFn(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeoutFn(id) { timers.delete(id); },
    delays() { return [...timers.values()].map((t) => t.ms); },
    async fireNext() {
      const [id, entry] = timers.entries().next().value || [];
      if (!entry) return false;
      timers.delete(id);
      entry.fn();
      await new Promise((resolve) => setImmediate(resolve));
      return true;
    },
  };
}

test('TERM-SESSIONS-03: 非终端路由与页面不可见时暂停轮询，恢复后立即刷新', async () => {
  const timers = createFakeTimers();
  const listeners = new Map();
  const visibility = {
    visibilityState: 'visible',
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); },
  };
  let loads = 0;
  const poller = createTerminalSessionsPoller({
    load: async () => { loads += 1; return { ok: true }; },
    intervalMs: 5000,
    visibilityTarget: visibility,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  poller.start();
  assert.deepEqual(timers.delays(), [5000]);

  poller.setRouteActive(false);
  assert.equal(timers.timers.size, 0, '离开终端路由必须清除定时器');
  poller.setRouteActive(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(loads, 1, '回到终端路由立即刷新一次');
  assert.deepEqual(timers.delays(), [5000]);

  visibility.visibilityState = 'hidden';
  listeners.get('visibilitychange')();
  assert.equal(timers.timers.size, 0, '页面隐藏必须清除定时器');
  assert.equal(loads, 1, '隐藏期间不得继续轮询');

  visibility.visibilityState = 'visible';
  listeners.get('visibilitychange')();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(loads, 2, '页面恢复可见立即刷新一次');

  poller.dispose();
  assert.equal(timers.timers.size, 0, '卸载必须清理定时器');
  assert.equal(listeners.size, 0, '卸载必须解绑 visibilitychange');
});

test('TERM-SESSIONS-04: 连续失败按指数退避并封顶，成功后恢复基础间隔', async () => {
  const timers = createFakeTimers();
  let shouldFail = true;
  const poller = createTerminalSessionsPoller({
    load: async () => (shouldFail ? { ok: false } : { ok: true }),
    intervalMs: 5000,
    maxIntervalMs: 30000,
    visibilityTarget: null,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  poller.start();
  assert.deepEqual(timers.delays(), [5000]);
  await timers.fireNext();
  assert.deepEqual(timers.delays(), [10000]);
  await timers.fireNext();
  assert.deepEqual(timers.delays(), [20000]);
  await timers.fireNext();
  assert.deepEqual(timers.delays(), [30000], '退避上限 30s');
  await timers.fireNext();
  assert.deepEqual(timers.delays(), [30000]);

  shouldFail = false;
  await timers.fireNext();
  assert.deepEqual(timers.delays(), [5000], '成功后恢复 5s');
  poller.dispose();
});

test('TERM-SESSIONS-05: TerminalView 接入缓存轮询并在 keepalive/可见性生命周期暂停', () => {
  const source = fs.readFileSync(
    path.join(repoRoot, 'src/LinuxWebTool.WebHost/wwwroot/app/views/TerminalView.js'),
    'utf8',
  );
  assert.match(source, /createSessionListCache\(/);
  assert.match(source, /createTerminalSessionsPoller\(/);
  assert.match(source, /onDeactivated\(\(\) => \{[\s\S]*?sessionsPoller\.setRouteActive\(false\)/);
  assert.match(source, /onActivated\(\(\) => \{[\s\S]*?sessionsPoller\.setRouteActive\(true\)/);
  assert.match(source, /onBeforeUnmount\(\(\) => \{[\s\S]*?sessionsPoller\.dispose\(\)/);
  assert.doesNotMatch(source, /setInterval\(\(\) => refreshSessions\(/);
  assert.ok(!/\bdocument\.hidden\b/.test(source));
  assert.ok(!/\blocalStorage\b|\bsessionStorage\b/.test(source));
});
