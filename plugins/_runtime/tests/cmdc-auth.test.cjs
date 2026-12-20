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

test('linkUsageAuth shares auth/mcp/config/skills without overwriting existing files', (t) => {
  const { linkUsageAuth } = require(launcher);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-cmdc-links-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));

  const opHome = path.join(root, 'op');
  const opCmdc = path.join(opHome, '.commandcode');
  const paseoHome = path.join(root, 'paseo');
  fs.mkdirSync(path.join(opCmdc, 'skills', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(opCmdc, 'auth.json'), '{"apiKey":"k"}', { mode: 0o600 });
  fs.writeFileSync(path.join(opCmdc, 'mcp.json'), '{"mcpServers":{}}');
  fs.writeFileSync(path.join(opCmdc, 'config.json'), '{"theme":"dark"}');

  // Pre-create a custom regular config.json in paseo home; it must be preserved.
  fs.mkdirSync(path.join(paseoHome, '.commandcode'), { recursive: true });
  fs.writeFileSync(path.join(paseoHome, '.commandcode', 'config.json'), '{"custom":true}');

  const results = linkUsageAuth(paseoHome, {
    operatorHome: opHome,
    authFile: path.join(opCmdc, 'auth.json')
  });
  assert.equal(results['auth.json'].linked, true);
  assert.equal(results['mcp.json'].linked, true);
  assert.equal(results['skills'].linked, true);
  assert.equal(results['config.json'].existing, true);
  assert.equal(fs.lstatSync(path.join(paseoHome, '.commandcode', 'mcp.json')).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(path.join(paseoHome, '.commandcode', 'skills')).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(path.join(paseoHome, '.commandcode', 'config.json')).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(path.join(paseoHome, '.commandcode', 'config.json'), 'utf8'), '{"custom":true}');
});

test('syncAgyAuth preferNewer preserves newer refreshed token and repairs stale/corrupt target', (t) => {
  const { syncAgyAuth } = require(launcher);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-agy-sync-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));

  const opHome = path.join(root, 'op');
  const paseoHome = path.join(root, 'paseo');
  const opDir = path.join(opHome, '.gemini', 'antigravity-cli');
  const dstDir = path.join(paseoHome, '.gemini', 'antigravity-cli');
  fs.mkdirSync(opDir, { recursive: true });
  fs.mkdirSync(dstDir, { recursive: true });

  const opFile = path.join(opDir, 'antigravity-oauth-token-unified');
  const dstFile = path.join(dstDir, 'antigravity-oauth-token-unified');
  const opToken = JSON.stringify({ token: 'from-op' });
  const newerToken = JSON.stringify({ token: 'rotated-in-paseo' });
  fs.writeFileSync(opFile, opToken, { mode: 0o600 });
  fs.writeFileSync(dstFile, newerToken, { mode: 0o600 });

  const now = new Date();
  const older = new Date(now.getTime() - 60_000);
  fs.utimesSync(opFile, older, older);
  fs.utimesSync(dstFile, now, now);

  const preserved = syncAgyAuth(paseoHome, { operatorHome: opHome, preferNewer: true });
  assert.equal(preserved.synced, false);
  assert.equal(preserved.reason, 'target-newer');
  assert.equal(fs.readFileSync(dstFile, 'utf8'), newerToken);

  // Older stale target gets replaced.
  fs.utimesSync(opFile, now, now);
  fs.utimesSync(dstFile, older, older);
  const refreshed = syncAgyAuth(paseoHome, { operatorHome: opHome, preferNewer: true });
  assert.equal(refreshed.synced, true);
  assert.equal(fs.readFileSync(dstFile, 'utf8'), opToken);

  // Newer degenerate/stub target must be healed when source is a real structured OAuth token.
  const structuredOp = JSON.stringify({ token: { access_token: 'real' }, unified: true, auth_method: 'consumer' });
  const newerStub = JSON.stringify({ token: 'synthetic-stub-only' });
  fs.writeFileSync(opFile, structuredOp, { mode: 0o600 });
  fs.writeFileSync(dstFile, newerStub, { mode: 0o600 });
  const later = new Date(now.getTime() + 60_000);
  fs.utimesSync(opFile, now, now);
  fs.utimesSync(dstFile, later, later);
  const healed = syncAgyAuth(paseoHome, { operatorHome: opHome, preferNewer: true });
  assert.equal(healed.synced, true);
  assert.equal(fs.readFileSync(dstFile, 'utf8'), structuredOp);

  // Newer structured target must still be preserved.
  const newerStructured = JSON.stringify({ token: { access_token: 'rotated' }, unified: true, auth_method: 'consumer' });
  fs.writeFileSync(dstFile, newerStructured, { mode: 0o600 });
  fs.utimesSync(dstFile, later, later);
  const kept = syncAgyAuth(paseoHome, { operatorHome: opHome, preferNewer: true });
  assert.equal(kept.synced, false);
  assert.equal(kept.reason, 'target-newer');
  assert.equal(fs.readFileSync(dstFile, 'utf8'), newerStructured);

  // Newer corrupt JSON target still gets repaired.
  fs.writeFileSync(dstFile, '{broken', { mode: 0o600 });
  const future = new Date(now.getTime() + 60_000);
  fs.utimesSync(dstFile, future, future);
  const repaired = syncAgyAuth(paseoHome, { operatorHome: opHome, preferNewer: true });
  assert.equal(repaired.synced, true);
  assert.equal(fs.readFileSync(dstFile, 'utf8'), structuredOp);
});

test('ensureClaudeSharedLinks and syncClaudeManagedEnv heal drifted env while preserving hooks', (t) => {
  const { ensureClaudeSharedLinks, syncClaudeManagedEnv } = require(launcher);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-claude-sync-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));

  const opHome = path.join(root, 'op');
  const opClaude = path.join(opHome, '.claude');
  const cloudClaude = path.join(root, 'cloudcli', 'home', '.claude');
  const skillsRoot = path.join(root, 'agents', 'skills');
  fs.mkdirSync(opClaude, { recursive: true });
  fs.mkdirSync(cloudClaude, { recursive: true });
  fs.mkdirSync(skillsRoot, { recursive: true });

  fs.writeFileSync(path.join(opClaude, 'CLAUDE.md'), '# master\n');
  fs.writeFileSync(path.join(opClaude, 'settings.json'), JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:18096',
      ANTHROPIC_AUTH_TOKEN: 'mock-gw-token',
      ANTHROPIC_MODEL: 'stable-code-latest',
      CLAUDE_CODE_SUBAGENT_MODEL: 'stable-code-latest'
    },
    theme: 'dark'
  }), { mode: 0o600 });

  // Links are created cleanly without clobbering existing files.
  const links = ensureClaudeSharedLinks(cloudClaude, { operatorHome: opHome, agentsSkillsRoot: skillsRoot });
  assert.equal(links.skills.linked, true);
  assert.equal(links.prompt.linked, true);
  assert.equal(fs.realpathSync(path.join(cloudClaude, 'skills')), fs.realpathSync(skillsRoot));
  assert.equal(fs.realpathSync(path.join(cloudClaude, 'CLAUDE.md')), fs.realpathSync(path.join(opClaude, 'CLAUDE.md')));

  // Existing hooks + custom env survive managed env repair; stale ANTHROPIC_API_KEY is removed.
  const dstSettings = path.join(cloudClaude, 'settings.json');
  fs.writeFileSync(dstSettings, JSON.stringify({
    env: { CUSTOM_FLAG: 'keep', ANTHROPIC_API_KEY: 'stale-key' },
    hooks: { Notification: [{ matcher: '', hooks: [{ type: 'command', command: 'paseo hooks claude Notification' }] }] }
  }), { mode: 0o600 });

  const healed = syncClaudeManagedEnv(cloudClaude, { operatorHome: opHome });
  assert.equal(healed.synced, true);
  const parsed = JSON.parse(fs.readFileSync(dstSettings, 'utf8'));
  assert.equal(parsed.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:18096');
  assert.equal(parsed.env.ANTHROPIC_MODEL, 'stable-code-latest');
  assert.equal(parsed.env.ANTHROPIC_AUTH_TOKEN, 'mock-gw-token');
  assert.equal(parsed.env.CUSTOM_FLAG, 'keep');
  assert.equal('ANTHROPIC_API_KEY' in parsed.env, false);
  assert.equal(parsed.hooks.Notification[0].hooks[0].command, 'paseo hooks claude Notification');

  // Re-running when aligned writes zero bytes.
  const aligned = syncClaudeManagedEnv(cloudClaude, { operatorHome: opHome });
  assert.equal(aligned.synced, false);
  assert.equal(aligned.reason, 'aligned');

  // Corrupt target JSON must not be overwritten.
  fs.writeFileSync(dstSettings, '{broken', { mode: 0o600 });
  const corrupt = syncClaudeManagedEnv(cloudClaude, { operatorHome: opHome });
  assert.equal(corrupt.synced, false);
  assert.equal(corrupt.reason, 'target-invalid');
  assert.equal(fs.readFileSync(dstSettings, 'utf8'), '{broken');

  // Empty operator settings must not touch target.
  fs.writeFileSync(path.join(opClaude, 'settings.json'), JSON.stringify({ theme: 'dark' }), { mode: 0o600 });
  fs.writeFileSync(dstSettings, JSON.stringify({ hooks: {} }), { mode: 0o600 });
  const emptySrc = syncClaudeManagedEnv(cloudClaude, { operatorHome: opHome });
  assert.equal(emptySrc.synced, false);
  assert.equal(emptySrc.reason, 'source-empty');
});

test('ensureCodexSharedLinks and ensureOpenCodeSharedLinks preserve .system and link missing assets', (t) => {
  const { ensureCodexSharedLinks, ensureOpenCodeSharedLinks } = require(launcher);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-cx-oc-links-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));

  const opHome = path.join(root, 'op');
  const opCodex = path.join(opHome, '.codex');
  const cloudCodex = path.join(root, 'cloud', 'home', '.codex');
  const cloudOpencode = path.join(root, 'cloud', 'home', '.config', 'opencode');
  const skillsRoot = path.join(root, 'agents', 'skills');
  fs.mkdirSync(opCodex, { recursive: true });
  fs.mkdirSync(path.join(cloudCodex, 'skills', '.system'), { recursive: true });
  fs.mkdirSync(cloudOpencode, { recursive: true });
  fs.mkdirSync(path.join(skillsRoot, 'my-skill'), { recursive: true });
  fs.writeFileSync(path.join(opCodex, 'AGENTS.md'), '# agents\n');

  const cx = ensureCodexSharedLinks(cloudCodex, { operatorHome: opHome, agentsSkillsRoot: skillsRoot });
  assert.equal(cx.prompt.linked, true);
  assert.equal(cx.skills.linkedCount, 1);
  assert.equal(fs.existsSync(path.join(cloudCodex, 'skills', '.system')), true);
  assert.equal(fs.realpathSync(path.join(cloudCodex, 'skills', 'my-skill')), fs.realpathSync(path.join(skillsRoot, 'my-skill')));

  const oc = ensureOpenCodeSharedLinks(cloudOpencode, { operatorHome: opHome, agentsSkillsRoot: skillsRoot });
  assert.equal(oc.skills.linked, true);
  assert.equal(fs.realpathSync(path.join(cloudOpencode, 'skills')), fs.realpathSync(skillsRoot));

  // Existing claude skills directory (e.g. Orca pre-seeded orchestration) gets missing skills linked without removing old entries.
  const { ensureClaudeSharedLinks } = require(launcher);
  const orcaClaude = path.join(root, 'orca', 'home', '.claude');
  fs.mkdirSync(path.join(orcaClaude, 'skills', 'orchestration'), { recursive: true });
  const res = ensureClaudeSharedLinks(orcaClaude, { operatorHome: opHome, agentsSkillsRoot: skillsRoot });
  assert.equal(res.skills.linked, true);
  assert.equal(fs.existsSync(path.join(orcaClaude, 'skills', 'orchestration')), true);
  assert.equal(fs.realpathSync(path.join(orcaClaude, 'skills', 'my-skill')), fs.realpathSync(path.join(skillsRoot, 'my-skill')));
});
