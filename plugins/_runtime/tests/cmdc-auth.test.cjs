'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const launcher = path.join(__dirname, '../lib/cmdc-auth.js');

test('cmdc launcher rereads the official key and preserves HOME and arguments', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-cmdc-auth-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const auth = path.join(dir, 'auth.json');
  const probe = path.join(dir, 'probe.cjs');
  fs.writeFileSync(probe, `
    console.log(JSON.stringify({
      key: process.env.COMMAND_CODE_API_KEY,
      home: process.env.HOME,
      endpointOverride: process.env.COMMANDCODE_API_URL,
      args: process.argv.slice(2)
    }));
  `);
  const env = {
    ...process.env, HOME: dir, COMMAND_CODE_API_KEY: 'stale',
    COMMANDCODE_API_URL: 'https://example.com'
  };
  const launch = (...args) => spawnSync(process.execPath, [
    launcher, process.execPath, auth, probe, ...args
  ], { env, encoding: 'utf8' });
  const activate = (apiKey) => {
    fs.writeFileSync(auth + '.next', JSON.stringify({ apiKey }), { mode: 0o600 });
    fs.renameSync(auth + '.next', auth);
  };

  activate('mock-key-a');
  const interactive = launch();
  assert.equal(interactive.status, 0, interactive.stderr);
  assert.deepEqual(JSON.parse(interactive.stdout), { key: 'mock-key-a', home: dir, args: [] });

  activate('mock-key-b');
  const headless = launch('-p', 'prompt with spaces');
  assert.equal(headless.status, 0, headless.stderr);
  assert.deepEqual(JSON.parse(headless.stdout), {
    key: 'mock-key-b', home: dir, args: ['-p', 'prompt with spaces']
  });

  fs.writeFileSync(auth, '{"private":"secret-must-not-leak"');
  const invalid = launch();
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /official credentials are unavailable/);
  assert.doesNotMatch(invalid.stderr, /secret-must-not-leak/);
  assert.equal(invalid.stdout, '');
});
