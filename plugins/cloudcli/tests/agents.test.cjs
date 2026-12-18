'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const agents = require('../lib/agents');

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-cloudcli-agents-'));
  const dirs = {
    tmp,
    home: path.join(tmp, 'home'),
    tree: path.join(tmp, 'tree'),
    privateDir: path.join(tmp, 'private-bin'),
    configHome: path.join(tmp, 'persisted'),
    nodeBin: path.join(tmp, 'node')
  };
  for (const dir of [dirs.home, dirs.tree, dirs.configHome, path.join(dirs.configHome, '.claude'), path.join(dirs.configHome, '.codex')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(dirs.nodeBin, '#!/bin/sh\n', { mode: 0o755 });
  const claudeSpec = agents.AGENT_SPECS.find((spec) => spec.id === 'claude');
  const codexSpec = agents.AGENT_SPECS.find((spec) => spec.id === 'codex');
  dirs.claudeBin = path.join(dirs.tree, claudeSpec.candidates[0]);
  fs.mkdirSync(path.dirname(dirs.claudeBin), { recursive: true });
  fs.writeFileSync(dirs.claudeBin, Buffer.alloc(claudeSpec.minBytes + 1));
  dirs.codexBin = path.join(dirs.tree, codexSpec.candidates[0]);
  fs.mkdirSync(path.dirname(dirs.codexBin), { recursive: true });
  fs.writeFileSync(dirs.codexBin, Buffer.alloc(codexSpec.minBytes + 1));
  return dirs;
}

test('publishToPath writes private shims and never touches shared PATH entries', () => {
  const d = setup();
  const prevHome = process.env.HOME;
  try {
    const userBin = path.join(d.home, '.local', 'bin');
    const legacySbin = path.join(d.tmp, 'usr-local-sbin');
    for (const dir of [userBin, legacySbin]) fs.mkdirSync(dir, { recursive: true });
    // npm global link / foreign scripts that must stay untouched.
    fs.writeFileSync(path.join(userBin, 'claude'), '#!/bin/sh\nexec /root/.local/lib/node_modules/claude\n');
    fs.writeFileSync(path.join(legacySbin, 'claude'), '#!/bin/sh\necho foreign\n');
    process.env.HOME = d.home;

    const result = agents.publishToPath({
      root: d.tree,
      privateDir: d.privateDir,
      legacyDirs: [userBin, legacySbin],
      nodeBin: d.nodeBin,
      configHome: d.configHome
    });

    const privateClaude = fs.readFileSync(path.join(d.privateDir, 'claude'), 'utf8');
    assert.match(privateClaude, /managed by lwt-cloudcli-agents/);
    assert.match(privateClaude, /\[ -z "\$CLAUDE_CONFIG_DIR" \]/);
    assert.ok(!privateClaude.includes('\r'));
    const privateCodex = fs.readFileSync(path.join(d.privateDir, 'codex'), 'utf8');
    assert.match(privateCodex, /\[ -z "\$CODEX_HOME" \]/);
    assert.ok(privateCodex.includes(d.nodeBin));
    assert.deepEqual(result.linked.map((l) => l.id).sort(), ['claude', 'codex']);

    assert.equal(fs.readFileSync(path.join(userBin, 'claude'), 'utf8'), '#!/bin/sh\nexec /root/.local/lib/node_modules/claude\n');
    assert.equal(fs.readFileSync(path.join(legacySbin, 'claude'), 'utf8'), '#!/bin/sh\necho foreign\n');
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    fs.rmSync(d.tmp, { recursive: true, force: true });
  }
});

test('cleanupLegacyShims removes only marker-bearing regular files', () => {
  const d = setup();
  try {
    const legacy = path.join(d.tmp, 'legacy');
    const userBin = path.join(d.tmp, 'userbin');
    fs.mkdirSync(legacy, { recursive: true });
    fs.mkdirSync(userBin, { recursive: true });

    const ownOld = path.join(legacy, 'claude');
    fs.writeFileSync(ownOld, `#!/bin/sh\n${agents.SHIM_MARKER}\nexec '/x' "$@"\n`, { mode: 0o755 });
    const ownUser = path.join(userBin, 'codex');
    fs.writeFileSync(ownUser, `#!/bin/sh\n${agents.SHIM_MARKER}\nexec '/y' "$@"\n`, { mode: 0o755 });
    const foreign = path.join(legacy, 'codex');
    fs.writeFileSync(foreign, '#!/bin/sh\nexec /real "$@"\n', { mode: 0o755 });
    const hubShim = path.join(userBin, 'claude');
    fs.writeFileSync(hubShim, '#!/bin/sh\n# managed by lwt-agents-hub\nexec /real "$@"\n', { mode: 0o755 });

    const removed = agents.cleanupLegacyShims({ dirs: [legacy, userBin, legacy] });

    assert.deepEqual(removed.sort(), [ownOld, ownUser].sort());
    assert.ok(!fs.existsSync(ownOld));
    assert.ok(!fs.existsSync(ownUser));
    assert.ok(fs.existsSync(foreign));
    assert.ok(fs.existsSync(hubShim));
  } finally {
    fs.rmSync(d.tmp, { recursive: true, force: true });
  }
});

test('cleanupLegacyShims never deletes symlinks even if they point at cloudcli', () => {
  const d = setup();
  try {
    const dir = path.join(d.tmp, 'legacy');
    fs.mkdirSync(dir, { recursive: true });
    const link = path.join(dir, 'claude');
    const target = path.join(d.tmp, 'target');
    fs.mkdirSync(target);
    // `junction` needs no privilege on Windows; ignored on POSIX.
    fs.symlinkSync(target, link, 'junction');
    const removed = agents.cleanupLegacyShims({ dirs: [dir] });
    assert.deepEqual(removed, []);
    assert.ok(fs.lstatSync(link).isSymbolicLink());
  } finally {
    fs.rmSync(d.tmp, { recursive: true, force: true });
  }
});
