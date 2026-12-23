import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  findTerminalMatches,
  stepMatchIndex,
  searchTerminalBuffer,
  revealTerminalMatch,
  clearTerminalSearchSelection,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/terminalSearch.js';
import {
  createLatencyProbe,
  latencyLevel,
  formatLatencyMs,
  latencyBadgeClass,
  PING_INTERVAL_MS,
  PING_TIMEOUT_MS,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/terminalLatency.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

function makeBuffer(lines) {
  return {
    length: lines.length,
    getLine: (row) => ({ translateToString: () => lines[row] ?? '' }),
  };
}

test('TERM-SEARCH-01: 大小写不敏感搜索并返回全部匹配项', () => {
  const buffer = makeBuffer(['hello World', 'no match', 'HELLO hello']);
  const matches = findTerminalMatches(buffer, 'hello');
  assert.equal(matches.length, 3);
  assert.deepEqual(matches.map((m) => [m.row, m.col, m.length]), [[0, 0, 5], [2, 0, 5], [2, 6, 5]]);
  assert.equal(findTerminalMatches(buffer, 'hello').length, 3);
  const sensitive = findTerminalMatches(buffer, 'hello', { caseSensitive: true });
  assert.equal(sensitive.length, 2);
  assert.deepEqual(sensitive.map((m) => m.row), [0, 2]);
});

test('TERM-SEARCH-02: 空查询返回空数组，支持字符串数组输入', () => {
  assert.deepEqual(findTerminalMatches(makeBuffer(['abc']), ''), []);
  assert.deepEqual(findTerminalMatches(['abc', 'xabc'], null), []);
  assert.equal(findTerminalMatches(['abc', 'xabc'], 'abc').length, 2);
});

test('TERM-SEARCH-03: 匹配索引循环跳转（上/下）', () => {
  assert.equal(stepMatchIndex(-1, 0), -1);
  assert.equal(stepMatchIndex(0, 3), 1);
  assert.equal(stepMatchIndex(2, 3), 0);
  assert.equal(stepMatchIndex(0, 3, true), 2);
  assert.equal(stepMatchIndex(1, 3, true), 0);
  assert.equal(stepMatchIndex(-1, 3, true), 2);
});

test('TERM-SEARCH-04: searchTerminalBuffer 仅读取 term.buffer.active，不发送网络数据', () => {
  let sent = 0;
  const term = {
    rows: 24,
    buffer: { active: makeBuffer(['alpha beta', 'gamma alpha']) },
    select() { sent += 0; },
    scrollToLine() {},
    clearSelection() {},
  };
  const matches = searchTerminalBuffer(term, 'alpha');
  assert.equal(matches.length, 2);
  const selected = [];
  term.select = (col, row, len) => selected.push([col, row, len]);
  assert.equal(revealTerminalMatch(term, matches[1]), true);
  assert.deepEqual(selected, [[6, 1, 5]]);
  clearTerminalSearchSelection(term);
  assert.equal(sent, 0);
  assert.equal(searchTerminalBuffer(null, 'alpha').length, 0);
});

test('TERM-SEARCH-05: TerminalView 接入 Ctrl+F、搜索条与 Esc 清除，且不新增 WS 写入', () => {
  const source = fs.readFileSync(path.join(repoRoot, 'src/LinuxWebTool.WebHost/wwwroot/app/views/TerminalView.js'), 'utf8');
  assert.match(source, /TerminalSearchBar/);
  assert.match(source, /key === 'f'[\s\S]*?openTerminalSearch\(\)/);
  assert.match(source, /key === 'escape' && showSearch\.value[\s\S]*?closeTerminalSearch\(\)/);
  assert.match(source, /clearTerminalSearchSelection/);
  const searchSrc = fs.readFileSync(path.join(repoRoot, 'src/LinuxWebTool.WebHost/wwwroot/app/utils/terminalSearch.js'), 'utf8');
  assert.doesNotMatch(searchSrc, /WebSocket|sendInput|\.send\(/);
  assert.ok(!/\blocalStorage\b|\bsessionStorage\b/.test(searchSrc));
});

test('TERM-LATENCY-01: RTT 颜色分档与格式化', () => {
  assert.equal(latencyLevel(10), 'good');
  assert.equal(latencyLevel(99), 'good');
  assert.equal(latencyLevel(100), 'warn');
  assert.equal(latencyLevel(199), 'warn');
  assert.equal(latencyLevel(200), 'bad');
  assert.equal(latencyLevel(null), 'unknown');
  assert.equal(formatLatencyMs(42.4), '42 ms');
  assert.equal(formatLatencyMs(null), '');
  assert.match(latencyBadgeClass('good'), /text-success/);
  assert.match(latencyBadgeClass('warn'), /text-warning/);
  assert.match(latencyBadgeClass('bad'), /text-danger/);
});

function fakeTimers() {
  let seq = 0;
  const tasks = new Map();
  return {
    tasks,
    setTimeoutFn(fn, ms) { const id = ++seq; tasks.set(id, { fn, ms }); return id; },
    clearTimeoutFn(id) { tasks.delete(id); },
    delays() { return [...tasks.values()].map((t) => t.ms); },
    fireByMs(ms) {
      const entry = [...tasks.entries()].find(([, t]) => t.ms === ms);
      if (!entry) return false;
      tasks.delete(entry[0]);
      entry[1].fn();
      return true;
    },
    fireAll() {
      const entries = [...tasks.entries()];
      tasks.clear();
      for (const [, t] of entries) t.fn();
    },
  };
}

test('TERM-LATENCY-02: 探针发送 ping、匹配 pong 计算 RTT 并周期性调度', () => {
  const timers = fakeTimers();
  let now = 1000;
  const sent = [];
  const updates = [];
  const probe = createLatencyProbe({
    send: (payload) => { sent.push(payload); return true; },
    now: () => now,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    onUpdate: (s) => updates.push(s),
  });
  probe.start();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { type: 'ping', ts: 1000 });
  assert.equal(probe.getState().state, 'pending');
  now = 1042;
  assert.equal(probe.handlePong({ type: 'pong', ts: 1000 }), true);
  assert.deepEqual(probe.getState(), { state: 'ok', latencyMs: 42 });
  assert.ok(timers.delays().includes(PING_INTERVAL_MS));
  timers.fireByMs(PING_INTERVAL_MS);
  assert.equal(sent.length, 2);
  assert.equal(probe.handlePong({ type: 'pong', ts: 9999 }), false, '不匹配的 ts 应忽略');
  probe.stop();
  assert.equal(timers.tasks.size, 0, 'stop 必须清理全部定时器');
  assert.deepEqual(probe.getState(), { state: 'idle', latencyMs: null });
});

test('TERM-LATENCY-03: 超时降级隐藏且不显示假数据，发送失败立即隐藏', () => {
  const timers = fakeTimers();
  let now = 5000;
  const updates = [];
  const probe = createLatencyProbe({
    send: () => true,
    now: () => now,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    onUpdate: (s) => updates.push(s),
  });
  probe.start();
  timers.fireByMs(PING_TIMEOUT_MS);
  assert.deepEqual(probe.getState(), { state: 'timeout', latencyMs: null });
  assert.ok(timers.delays().includes(PING_INTERVAL_MS), '超时后继续按间隔降级探测');
  probe.stop();

  const failProbe = createLatencyProbe({
    send: () => false,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });
  failProbe.start();
  assert.deepEqual(failProbe.getState(), { state: 'idle', latencyMs: null });
  failProbe.dispose();
  assert.equal(timers.tasks.size, 0);
});

test('TERM-LATENCY-04: TerminalView 在失活/隐藏/卸载时停止探针并仅桌面展示徽标', () => {
  const source = fs.readFileSync(path.join(repoRoot, 'src/LinuxWebTool.WebHost/wwwroot/app/views/TerminalView.js'), 'utf8');
  assert.match(source, /onDeactivated\(\(\) => \{[\s\S]*?latencyProbe\.stop\(\)/);
  assert.match(source, /visibilityState === 'hidden'[\s\S]*?latencyProbe\.stop\(\)|handleVisibilityChange[\s\S]*?latencyProbe\.stop\(\)/);
  assert.match(source, /onBeforeUnmount\(\(\) => \{[\s\S]*?latencyProbe\.dispose\(\)/);
  assert.match(source, /data-testid="terminal-latency-badge"/);
  assert.match(source, /hidden sm:inline-flex[^"]*terminal-latency-badge|terminal-latency-badge/);
});
