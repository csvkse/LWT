import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const lib = require(path.join(ROOT, 'plugins', '_runtime', 'lib', 'cmdc-auth.js'));
const {
  attachCmdcAuth,
  attachSharedAgentEnv,
  ensureClaudeStateLink,
  ensureGeminiSkillsLink,
  syncAgyAuth,
  buildCmdcLaunchEnv
} = lib;

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-shared-agent-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  return dir;
}

test('exports the shared agent env API', () => {
  assert.equal(typeof attachCmdcAuth, 'function');
  assert.equal(typeof attachSharedAgentEnv, 'function');
  assert.equal(typeof ensureClaudeStateLink, 'function');
  assert.equal(typeof ensureGeminiSkillsLink, 'function');
  assert.equal(typeof syncAgyAuth, 'function');
  assert.equal(typeof buildCmdcLaunchEnv, 'function');
});

test('ensureGeminiSkillsLink creates <home>/.gemini/skills pointing at the agents skills root', (t) => {
  const root = tmp(t);
  const home = path.join(root, 'home');
  const agentsRoot = path.join(root, 'agents');
  const skills = path.join(agentsRoot, 'skills');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(skills, { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli', 'builtin', 'skills'), { recursive: true });
  fs.writeFileSync(path.join(home, '.gemini', 'antigravity-cli', 'builtin', 'skills', 'keep.txt'), 'builtin');

  const result = ensureGeminiSkillsLink(home, { agentsSkillsRoot: skills });
  if (result.linked) {
    const dst = path.join(home, '.gemini', 'skills');
    assert.equal(fs.lstatSync(dst).isSymbolicLink(), true);
    assert.equal(fs.realpathSync(dst), fs.realpathSync(skills));
  } else {
    // Windows without symlink privilege: must degrade safely.
    assert.ok(['EPERM', 'EACCES'].includes(result.reason), JSON.stringify(result));
    assert.equal(fs.existsSync(path.join(home, '.gemini', 'skills')), false);
  }
  assert.equal(fs.existsSync(path.join(home, '.gemini', 'antigravity-cli', 'skills')), false);
  assert.equal(
    fs.readFileSync(path.join(home, '.gemini', 'antigravity-cli', 'builtin', 'skills', 'keep.txt'), 'utf8'),
    'builtin'
  );
});

test('ensureGeminiSkillsLink is idempotent for an existing correct symlink', (t) => {
  const root = tmp(t);
  const home = path.join(root, 'home');
  const skills = path.join(root, 'agents', 'skills');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(skills, { recursive: true });

  const first = ensureGeminiSkillsLink(home, { agentsSkillsRoot: skills });
  if (!first.linked) {
    assert.ok(['EPERM', 'EACCES'].includes(first.reason), JSON.stringify(first));
    return;
  }
  const second = ensureGeminiSkillsLink(home, { agentsSkillsRoot: skills });
  assert.equal(second.linked, true);
  assert.equal(second.existing, true);
  assert.equal(fs.realpathSync(path.join(home, '.gemini', 'skills')), fs.realpathSync(skills));
});

test('ensureGeminiSkillsLink never overwrites an existing real directory or file', (t) => {
  const root = tmp(t);
  const skills = path.join(root, 'agents', 'skills');
  fs.mkdirSync(skills, { recursive: true });

  const homeDir = path.join(root, 'home-dir');
  const realDir = path.join(homeDir, '.gemini', 'skills');
  fs.mkdirSync(realDir, { recursive: true });
  fs.writeFileSync(path.join(realDir, 'user-skill.md'), 'user');
  const dirResult = ensureGeminiSkillsLink(homeDir, { agentsSkillsRoot: skills });
  assert.equal(dirResult.linked, false);
  assert.ok(dirResult.reason);
  assert.equal(fs.lstatSync(realDir).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(path.join(realDir, 'user-skill.md'), 'utf8'), 'user');

  const homeFile = path.join(root, 'home-file');
  const realFile = path.join(homeFile, '.gemini', 'skills');
  fs.mkdirSync(path.dirname(realFile), { recursive: true });
  fs.writeFileSync(realFile, 'user-file');
  const fileResult = ensureGeminiSkillsLink(homeFile, { agentsSkillsRoot: skills });
  assert.equal(fileResult.linked, false);
  assert.ok(fileResult.reason);
  assert.equal(fs.readFileSync(realFile, 'utf8'), 'user-file');
});

test('ensureGeminiSkillsLink resolves LWT_AGENTS_ROOT and degrades safely when source is missing', (t) => {
  const root = tmp(t);
  const home = path.join(root, 'home');
  const agentsRoot = path.join(root, 'agents');
  const skills = path.join(agentsRoot, 'skills');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(skills, { recursive: true });
  const prev = process.env.LWT_AGENTS_ROOT;
  try {
    process.env.LWT_AGENTS_ROOT = agentsRoot;
    const result = ensureGeminiSkillsLink(home);
    if (result.linked) {
      assert.equal(fs.realpathSync(path.join(home, '.gemini', 'skills')), fs.realpathSync(skills));
    } else {
      assert.ok(['EPERM', 'EACCES'].includes(result.reason), JSON.stringify(result));
    }
  } finally {
    if (prev === undefined) delete process.env.LWT_AGENTS_ROOT;
    else process.env.LWT_AGENTS_ROOT = prev;
  }

  const emptyHome = path.join(root, 'empty-home');
  fs.mkdirSync(emptyHome, { recursive: true });
  const prevRoot = process.env.LWT_AGENTS_ROOT;
  try {
    process.env.LWT_AGENTS_ROOT = path.join(root, 'missing-agents');
    const missing = ensureGeminiSkillsLink(emptyHome, { operatorHome: path.join(root, 'no-home') });
    assert.equal(missing.linked, false);
    assert.ok(missing.reason);
    assert.equal(fs.existsSync(path.join(emptyHome, '.gemini')), false);
  } finally {
    if (prevRoot !== undefined) process.env.LWT_AGENTS_ROOT = prevRoot;
  }
});

test('ensureClaudeStateLink links .claude.json into the config dir', (t) => {
  const operatorHome = tmp(t);
  const claudeConfigDir = path.join(tmp(t), '.claude');
  fs.mkdirSync(claudeConfigDir);
  const src = path.join(operatorHome, '.claude.json');
  fs.writeFileSync(src, JSON.stringify({ hasCompletedOnboarding: true, mcpServers: {} }));

  const result = ensureClaudeStateLink(claudeConfigDir, operatorHome);
  if (result.linked) {
    const dst = path.join(claudeConfigDir, '.claude.json');
    assert.equal(fs.lstatSync(dst).isSymbolicLink(), true);
    assert.equal(fs.realpathSync(dst), fs.realpathSync(src));
  } else {
    // Windows without symlink privilege: must degrade safely.
    assert.equal(fs.existsSync(path.join(claudeConfigDir, '.claude.json')), false);
  }
});

test('ensureClaudeStateLink never overwrites an existing file', (t) => {
  const operatorHome = tmp(t);
  const claudeConfigDir = path.join(tmp(t), '.claude');
  fs.mkdirSync(claudeConfigDir);
  fs.writeFileSync(path.join(operatorHome, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true }));
  const dst = path.join(claudeConfigDir, '.claude.json');
  const original = JSON.stringify({ hasCompletedOnboarding: false });
  fs.writeFileSync(dst, original);

  const result = ensureClaudeStateLink(claudeConfigDir, operatorHome);
  assert.equal(result.linked, false);
  assert.equal(fs.readFileSync(dst, 'utf8'), original);
  assert.equal(fs.lstatSync(dst).isSymbolicLink(), false);
});

test('attachSharedAgentEnv falls back to operatorHome when CloudCLI volume lacks settings.json', (t) => {
  const operatorHome = tmp(t);
  const cloudcliVolume = tmp(t);
  // CloudCLI volume has empty dirs (no settings.json/config.toml/opencode.json)
  fs.mkdirSync(path.join(cloudcliVolume, 'home', '.claude'), { recursive: true });
  fs.mkdirSync(path.join(cloudcliVolume, 'home', '.codex'), { recursive: true });
  fs.mkdirSync(path.join(cloudcliVolume, 'home', '.config', 'opencode'), { recursive: true });

  // Operator home has real configs
  fs.mkdirSync(path.join(operatorHome, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(operatorHome, '.claude', 'settings.json'), '{}');
  fs.mkdirSync(path.join(operatorHome, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(operatorHome, '.config', 'opencode'), { recursive: true });
  fs.mkdirSync(path.join(operatorHome, '.local', 'bin'), { recursive: true });

  const input = { PATH: '/usr/bin' };
  const result = attachSharedAgentEnv(input, { operatorHome, cloudcliVolume });

  assert.equal(result.CLAUDE_CONFIG_DIR, path.join(operatorHome, '.claude'));
  assert.equal(result.CODEX_HOME, path.join(operatorHome, '.codex'));
  assert.equal(result.OPENCODE_CONFIG_DIR, path.join(operatorHome, '.config', 'opencode'));
  assert.ok(result.PATH.split(path.delimiter)[0] === path.join(operatorHome, '.local', 'bin'));
  // Input object is not mutated
  assert.equal(input.CLAUDE_CONFIG_DIR, undefined);
  assert.equal(input.PATH, '/usr/bin');
});

test('attachSharedAgentEnv does not override explicitly set env vars', (t) => {
  const operatorHome = tmp(t);
  fs.mkdirSync(path.join(operatorHome, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(operatorHome, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(operatorHome, '.config', 'opencode'), { recursive: true });

  const explicit = {
    CLAUDE_CONFIG_DIR: '/custom/claude',
    CODEX_HOME: '/custom/codex',
    OPENCODE_CONFIG_DIR: '/custom/opencode',
    PATH: '/usr/bin'
  };
  const result = attachSharedAgentEnv(explicit, { operatorHome });
  assert.equal(result.CLAUDE_CONFIG_DIR, '/custom/claude');
  assert.equal(result.CODEX_HOME, '/custom/codex');
  assert.equal(result.OPENCODE_CONFIG_DIR, '/custom/opencode');
});

test('attachSharedAgentEnv respects explicitClaudeSource over operatorHome', (t) => {
  const operatorHome = tmp(t);
  const claudeDir = path.join(tmp(t), '.claude');
  fs.mkdirSync(claudeDir);
  fs.mkdirSync(path.join(operatorHome, '.claude'), { recursive: true });
  const result = attachSharedAgentEnv({}, { operatorHome, explicitClaudeSource: claudeDir });
  assert.equal(result.CLAUDE_CONFIG_DIR, claudeDir);
});

test('buildCmdcLaunchEnv points HOME at operatorHome when .commandcode exists', (t) => {
  const operatorHome = tmp(t);
  fs.mkdirSync(path.join(operatorHome, '.commandcode'));
  const authFile = path.join(operatorHome, '.commandcode', 'auth.json');
  fs.writeFileSync(authFile, '{}');

  const result = buildCmdcLaunchEnv(
    { HOME: '/data/lwt/works', USERPROFILE: '/data/lwt/works' },
    authFile
  );
  assert.equal(result.HOME, operatorHome);
  assert.equal(result.USERPROFILE, operatorHome);
});

test('buildCmdcLaunchEnv preserves HOME when CMDC_PRESERVE_HOME=1', (t) => {
  const operatorHome = tmp(t);
  fs.mkdirSync(path.join(operatorHome, '.commandcode'));
  const authFile = path.join(operatorHome, '.commandcode', 'auth.json');
  fs.writeFileSync(authFile, '{}');

  const result = buildCmdcLaunchEnv(
    { HOME: '/data/lwt/works', USERPROFILE: '/data/lwt/works', CMDC_PRESERVE_HOME: '1' },
    authFile
  );
  assert.equal(result.HOME, '/data/lwt/works');
  assert.equal(result.USERPROFILE, '/data/lwt/works');
});

test('buildCmdcLaunchEnv leaves HOME alone when operator .commandcode is missing', (t) => {
  const operatorHome = tmp(t);
  const authFile = path.join(operatorHome, '.commandcode', 'auth.json');
  const result = buildCmdcLaunchEnv({ HOME: '/data/lwt/works' }, authFile);
  assert.equal(result.HOME, '/data/lwt/works');
});

test('syncAgyAuth copies operator OAuth token as a regular 0600 file and preserves sibling files', (t) => {
  const root = tmp(t);
  const operatorHome = path.join(root, 'operator');
  const pluginHome = path.join(root, 'paseo-home');
  const opAgyDir = path.join(operatorHome, '.gemini', 'antigravity-cli');
  const pluginAgyDir = path.join(pluginHome, '.gemini', 'antigravity-cli');
  fs.mkdirSync(opAgyDir, { recursive: true });
  fs.mkdirSync(pluginAgyDir, { recursive: true });

  const opToken = JSON.stringify({ id_token_email: 'admin@example.com', auth_method: 'consumer', unified: true });
  const staleToken = JSON.stringify({ id_token_email: 'old@example.com', auth_method: 'consumer', unified: true });
  fs.writeFileSync(path.join(opAgyDir, 'antigravity-oauth-token-unified'), opToken, { mode: 0o600 });
  fs.writeFileSync(path.join(pluginAgyDir, 'antigravity-oauth-token-unified'), staleToken, { mode: 0o600 });
  fs.writeFileSync(path.join(pluginAgyDir, 'settings.json'), '{"keep":true}');
  fs.writeFileSync(path.join(pluginAgyDir, 'env.sh'), 'export KEEP=1\n');

  const first = syncAgyAuth(pluginHome, { operatorHome });
  assert.equal(first.synced, true);
  assert.equal(first.existing, undefined);
  const dst = path.join(pluginAgyDir, 'antigravity-oauth-token-unified');
  assert.equal(fs.lstatSync(dst).isSymbolicLink(), false);
  assert.equal(fs.lstatSync(dst).isFile(), true);
  assert.equal(fs.readFileSync(dst, 'utf8'), opToken);
  const marker = path.join(pluginAgyDir, 'antigravity-oauth-token-unified-session');
  assert.equal(fs.lstatSync(marker).isFile(), true);
  assert.equal(fs.lstatSync(marker).isSymbolicLink(), false);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(dst).mode & 0o777, 0o600);
  }
  assert.equal(fs.readFileSync(path.join(pluginAgyDir, 'settings.json'), 'utf8'), '{"keep":true}');
  assert.equal(fs.readFileSync(path.join(pluginAgyDir, 'env.sh'), 'utf8'), 'export KEEP=1\n');

  const second = syncAgyAuth(pluginHome, { operatorHome });
  assert.equal(second.synced, true);
  assert.equal(second.existing, true);
});

test('syncAgyAuth preserves plugin-only login when operator home has no token and refuses symlinks', (t) => {
  const root = tmp(t);
  const operatorHome = path.join(root, 'operator');
  const pluginHome = path.join(root, 'paseo-home');
  const pluginAgyDir = path.join(pluginHome, '.gemini', 'antigravity-cli');
  fs.mkdirSync(operatorHome, { recursive: true });
  fs.mkdirSync(pluginAgyDir, { recursive: true });

  const pluginToken = JSON.stringify({ id_token_email: 'paseo-only@example.com' });
  const dst = path.join(pluginAgyDir, 'antigravity-oauth-token-unified');
  fs.writeFileSync(dst, pluginToken);

  const missing = syncAgyAuth(pluginHome, { operatorHome });
  assert.equal(missing.synced, false);
  assert.equal(missing.reason, 'source-missing');
  assert.equal(fs.readFileSync(dst, 'utf8'), pluginToken);

  const opAgyDir = path.join(operatorHome, '.gemini', 'antigravity-cli');
  fs.mkdirSync(opAgyDir, { recursive: true });
  fs.writeFileSync(path.join(opAgyDir, 'antigravity-oauth-token-unified'), 'not-json');
  const invalid = syncAgyAuth(pluginHome, { operatorHome });
  assert.equal(invalid.synced, false);
  assert.equal(invalid.reason, 'source-invalid');
  assert.equal(fs.readFileSync(dst, 'utf8'), pluginToken);

  const validToken = JSON.stringify({ id_token_email: 'admin@example.com' });
  fs.writeFileSync(path.join(opAgyDir, 'antigravity-oauth-token-unified'), validToken);
  const symlinkHome = path.join(root, 'symlink-home');
  const symlinkAgyDir = path.join(symlinkHome, '.gemini', 'antigravity-cli');
  fs.mkdirSync(symlinkAgyDir, { recursive: true });
  const externalFile = path.join(root, 'external.json');
  fs.writeFileSync(externalFile, '{"external":true}');
  try {
    fs.symlinkSync(externalFile, path.join(symlinkAgyDir, 'antigravity-oauth-token-unified'));
    const blocked = syncAgyAuth(symlinkHome, { operatorHome });
    assert.equal(blocked.synced, false);
    assert.equal(blocked.reason, 'target-symlink');
    assert.equal(fs.readFileSync(externalFile, 'utf8'), '{"external":true}');
  } catch (err) {
    assert.ok(['EPERM', 'EACCES'].includes(err.code));
  }
});