'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { atomicWriteFileSync, writePidFileExclusiveSync } = require('../lib/atomic-fs');

test('atomicWriteFileSync writes complete content atomically with mode 0600 and leaves no temp files', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-atomic-fs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'nested', 'settings.json');
  atomicWriteFileSync(target, '{"ok":true}\n', { mode: 0o600 });
  assert.equal(fs.readFileSync(target, 'utf8'), '{"ok":true}\n');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  }
  const leftovers = fs.readdirSync(path.dirname(target)).filter((f) => f.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
});

test('writePidFileExclusiveSync blocks live PID and reclaims stale PID file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-pid-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pidFile = path.join(dir, 'daemon.pid');

  const first = writePidFileExclusiveSync(pidFile, process.pid);
  assert.equal(first.acquired, true);

  const blocked = writePidFileExclusiveSync(pidFile, 999999);
  assert.equal(blocked.acquired, false);
  assert.equal(blocked.reason, 'already-running');
  assert.equal(blocked.pid, process.pid);

  // Stale PID gets reclaimed cleanly.
  fs.writeFileSync(pidFile, '2147483000\n');
  const reclaimed = writePidFileExclusiveSync(pidFile, process.pid);
  assert.equal(reclaimed.acquired, true);
});
