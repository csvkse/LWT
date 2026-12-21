'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const m = require('../lib/maintenance');
const agents = require('../lib/agents');

const DEFAULTS = { cloudcliVersion: '1.37.13', listenHost: '0.0.0.0', autoStartCloudcli: true, provider: 'claude', workspacesRoot: '/tmp', claudeConfigDir: '/tmp/c', codexHome: '/tmp/x', opencodeConfigDir: '/tmp/o', claudeCliPathOverride: '' };

function makeStore(volumeDir) {
  const CONFIG_PATH = path.join(volumeDir, 'config.json');
  const SECRETS_PATH = path.join(volumeDir, 'secrets.json');
  return {
    VOLUME_DIR: volumeDir,
    CONFIG_PATH,
    SECRETS_PATH,
    DEFAULT_CONFIG: { ...DEFAULTS },
    loadConfig() {
      let stored = {};
      try { stored = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch { /* defaults */ }
      return { ...DEFAULTS, ...stored };
    },
    saveConfig(patch) {
      const next = { ...this.loadConfig(), ...(patch || {}) };
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2), { mode: 0o600 });
      return next;
    },
    loadSecrets() {
      try { return JSON.parse(fs.readFileSync(SECRETS_PATH, 'utf8')); } catch { return {}; }
    }
  };
}

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-cloudcli-maint-'));
  const volumeDir = path.join(tmp, 'volumes', 'cloudcli');
  const backupRoot = path.join(tmp, 'backups');
  const pluginsRoot = path.join(tmp, 'plugins');
  const external = path.join(tmp, 'external-workspaces');
  for (const dir of [volumeDir, pluginsRoot, external]) fs.mkdirSync(dir, { recursive: true });
  const dirs = ['home/.cloudcli', 'home/.claude/skills', 'workspaces/proj', 'runtime/node/bin', 'runtime/versions/1.37.13', 'runtime/agent-bin'];
  for (const rel of dirs) fs.mkdirSync(path.join(volumeDir, rel), { recursive: true });
  fs.writeFileSync(path.join(volumeDir, 'config.json'), JSON.stringify({ ...DEFAULTS, listenHost: '127.0.0.1', workspacesRoot: external }), { mode: 0o600 });
  fs.writeFileSync(path.join(volumeDir, 'secrets.json'), JSON.stringify({ bridgeToken: 'abc', agentApiKey: 'sk-test' }), { mode: 0o600 });
  fs.writeFileSync(path.join(volumeDir, 'runtime/node/bin/node'), '#!/bin/sh\necho v22\n', { mode: 0o755 });
  fs.writeFileSync(path.join(volumeDir, 'runtime/versions/1.37.13/marker.txt'), 'version');
  fs.writeFileSync(path.join(volumeDir, 'home/.cloudcli/auth.db'), 'auth-db');
  fs.writeFileSync(path.join(volumeDir, 'home/.claude/skills/skill.md'), 'skill');
  fs.writeFileSync(path.join(volumeDir, 'workspaces/proj/file.txt'), 'work');
  fs.writeFileSync(path.join(volumeDir, 'data.db'), 'db');
  fs.writeFileSync(path.join(external, 'keep.txt'), 'external');
  const sibling = path.join(tmp, 'volumes', 'other');
  fs.mkdirSync(sibling, { recursive: true });
  fs.writeFileSync(path.join(sibling, 'keep.txt'), 'other');

  const runtime = {
    RUNTIME_DIR: path.join(volumeDir, 'runtime'),
    VERSIONS_DIR: path.join(volumeDir, 'runtime/versions'),
    CURRENT_LINK: path.join(volumeDir, 'runtime/current'),
    currentVersionRoot: () => path.join(volumeDir, 'runtime/current'),
    currentVersionFromLink: () => '1.37.13',
    listVersions: () => ['1.37.13'],
    nodeInstalled: () => true,
    resolveNode: () => ({ bin: '/usr/bin/node', version: 'v22', managed: false }),
    invalidateCache: () => {}
  };
  const stopped = [];
  const supervisor = { state: 'running', pid: 123, async stop() { stopped.push(true); this.state = 'stopped'; this.pid = null; return { ok: true }; } };
  const store = makeStore(volumeDir);
  const configStore = {
    VOLUME_DIR: volumeDir,
    CONFIG_PATH: path.join(volumeDir, 'config.json'),
    SECRETS_PATH: path.join(volumeDir, 'secrets.json'),
    DEFAULT_CONFIG: { ...DEFAULTS },
    loadConfig: () => store.loadConfig(),
    saveConfig: (patch) => store.saveConfig(patch),
    loadSecrets: () => store.loadSecrets()
  };
  const make = (extra = {}) => m.createMaintenanceManager({
    volumeDir, backupRoot, pluginsRoot, configStore, runtime, agents, supervisor,
    homeDir: path.join(tmp, 'home'), env: { PATH: '/usr/bin' }, ...extra
  });
  return { tmp, volumeDir, backupRoot, pluginsRoot, external, sibling, runtime, supervisor, stopped, make };
}

test('confirmation phrases are enforced and failed backup aborts', async () => {
  const d = setup();
  try {
    const mgr = d.make();
    await assert.rejects(() => mgr.resetConfig({ confirm: 'wrong' }), (e) => e.code === 'CONFIRMATION_REQUIRED' && e.status === 400);
    assert.equal(JSON.parse(fs.readFileSync(path.join(d.volumeDir, 'config.json'), 'utf8')).listenHost, '127.0.0.1');
    // Backup root is a regular file => backup fails, operation must abort untouched.
    const badRoot = path.join(d.tmp, 'not-a-dir');
    fs.writeFileSync(badRoot, 'x');
    const mgr2 = d.make({ backupRoot: badRoot });
    await assert.rejects(() => mgr2.fullUninstall({ confirm: m.CONFIRMATION_PHRASES.fullUninstall }), (e) => e.code === 'BACKUP_FAILED' || e.status === 500);
    assert.ok(fs.existsSync(path.join(d.volumeDir, 'secrets.json')));
    assert.ok(fs.existsSync(path.join(d.volumeDir, 'home/.cloudcli/auth.db')));
  } finally { fs.rmSync(d.tmp, { recursive: true, force: true }); }
});

test('reset-config backs up, resets config to defaults, preserves secrets/skills/workspaces', async () => {
  const d = setup();
  try {
    const secretsBefore = fs.readFileSync(path.join(d.volumeDir, 'secrets.json'), 'utf8');
    const mgr = d.make();
    const res = await mgr.resetConfig({ confirm: m.CONFIRMATION_PHRASES.resetConfig });
    assert.equal(res.ok, true);
    assert.equal(res.secretsPreserved, true);
    assert.equal(res.stopped, true);
    assert.deepEqual(d.stopped, [true]);
    assert.equal(fs.readFileSync(path.join(d.volumeDir, 'secrets.json'), 'utf8'), secretsBefore);
    assert.equal(JSON.parse(fs.readFileSync(path.join(d.volumeDir, 'config.json'), 'utf8')).listenHost, '0.0.0.0');
    assert.equal(fs.readFileSync(path.join(d.volumeDir, 'home/.claude/skills/skill.md'), 'utf8'), 'skill');
    assert.equal(fs.readFileSync(path.join(d.volumeDir, 'workspaces/proj/file.txt'), 'utf8'), 'work');
    assert.ok(fs.existsSync(path.join(d.volumeDir, 'home/.cloudcli/auth.db')));
    assert.ok(fs.existsSync(path.join(res.backup.path, 'data/secrets.json')));
    assert.ok(fs.existsSync(path.join(res.backup.path, 'manifest.json')));
    assert.ok(res.backup.restoreSteps.length >= 3);
    const info = mgr.describe();
    assert.equal(info.backups.count, 1);
    assert.ok(info.operations.find((o) => o.id === 'reset-config').confirmPhrase);
    assert.ok(info.sharedDependencies);
  } finally { fs.rmSync(d.tmp, { recursive: true, force: true }); }
});

test('uninstall-runtime removes versions/current/agent-bin but preserves managed node and user data', async () => {
  const d = setup();
  try {
    const mgr = d.make();
    const res = await mgr.uninstallRuntime({ confirm: m.CONFIRMATION_PHRASES.uninstallRuntime });
    assert.equal(res.ok, true);
    assert.ok(!fs.existsSync(path.join(d.volumeDir, 'runtime/versions')));
    assert.ok(!fs.existsSync(path.join(d.volumeDir, 'runtime/agent-bin')));
    assert.ok(fs.existsSync(path.join(d.volumeDir, 'runtime/node/bin/node')));
    assert.ok(fs.existsSync(path.join(d.volumeDir, 'secrets.json')));
    assert.ok(fs.existsSync(path.join(d.volumeDir, 'home/.claude/skills/skill.md')));
    assert.ok(fs.existsSync(path.join(d.volumeDir, 'workspaces/proj/file.txt')));
    assert.ok(fs.existsSync(path.join(res.backup.path, 'data/runtime/versions/1.37.13/marker.txt')));
  } finally { fs.rmSync(d.tmp, { recursive: true, force: true }); }
});

test('reinstall-runtime reuses installer job and blocks concurrent operations', async () => {
  const d = setup();
  try {
    let resolveJob;
    let startedCount = 0;
    const mgr = d.make({ startInstallJob: () => { startedCount += 1; return { jobId: 'install-1', promise: new Promise((r) => { resolveJob = r; }) }; } });
    const res = await mgr.reinstallRuntime({ confirm: m.CONFIRMATION_PHRASES.reinstallRuntime });
    assert.equal(res.accepted, true);
    assert.equal(res.jobId, 'install-1');
    assert.equal(startedCount, 1);
    assert.equal(mgr.isBusy(), true);
    await assert.rejects(() => mgr.uninstallRuntime({ confirm: m.CONFIRMATION_PHRASES.uninstallRuntime }), (e) => e.status === 409 && e.code === 'MAINTENANCE_BUSY');
    resolveJob();
    await mgr.waitForIdle();
    assert.equal(mgr.isBusy(), false);
  } finally { fs.rmSync(d.tmp, { recursive: true, force: true }); }
});

test('full-uninstall wipes volume only, keeps bridge/external/sibling/symlink targets and handles shared deps', async () => {
  const d = setup();
  try {
    // Symlink inside volume pointing outside must be unlinked, target untouched.
    const escapeTarget = path.join(d.tmp, 'escape-target');
    fs.mkdirSync(escapeTarget);
    fs.writeFileSync(path.join(escapeTarget, 'important.txt'), 'keep');
    fs.symlinkSync(escapeTarget, path.join(d.volumeDir, 'escape-link'));
    // Dependent plugin declaring volumeRefs.
    const dep = path.join(d.pluginsRoot, 'paseo');
    fs.mkdirSync(dep);
    fs.writeFileSync(path.join(dep, 'plugin.json'), JSON.stringify({ id: 'paseo', name: 'Paseo', storage: { volumeRefs: ['cloudcli'] } }));
    // Plugin referencing volume in source only.
    const dep2 = path.join(d.pluginsRoot, 'web-vscode');
    fs.mkdirSync(path.join(dep2, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(dep2, 'plugin.json'), JSON.stringify({ id: 'web-vscode', name: 'VS Code' }));
    fs.writeFileSync(path.join(dep2, 'lib', 'x.js'), "process.env.LWT_VOLUME_CLOUDCLI || ''");

    const mgr = d.make();
    const info = mgr.describe();
    const ids = info.sharedDependencies.dependents.map((x) => x.id);
    assert.ok(ids.includes('paseo'));
    assert.ok(ids.includes('web-vscode'));
    assert.ok(info.externalPaths.some((p) => p.path === d.external));
    assert.equal(info.disk.totalBytes > 0, true);
    await assert.rejects(
      () => mgr.fullUninstall({ confirm: m.CONFIRMATION_PHRASES.fullUninstall }),
      (e) => e.status === 409 && e.code === 'DEPENDENTS_NOT_ACKNOWLEDGED'
    );
    const res = await mgr.fullUninstall({ confirm: m.CONFIRMATION_PHRASES.fullUninstall, acknowledgeDependents: true });
    assert.equal(res.ok, true);
    assert.equal(res.bridgePreserved, true);
    assert.equal(fs.readdirSync(d.volumeDir).length, 0);
    assert.ok(fs.existsSync(d.volumeDir));
    assert.ok(fs.existsSync(path.join(d.external, 'keep.txt')));
    assert.ok(fs.existsSync(path.join(d.sibling, 'keep.txt')));
    assert.ok(fs.existsSync(path.join(escapeTarget, 'important.txt')));
    assert.ok(fs.existsSync(path.join(res.backup.path, 'data/escape-link')));
    assert.ok(res.nextSteps.some((s) => s.includes('插件中心')));
  } finally { fs.rmSync(d.tmp, { recursive: true, force: true }); }
});

test('path safety rejects traversal and symlink parent escape', () => {
  const d = setup();
  try {
    assert.throws(() => m.assertPathWithinRoot(d.volumeDir, path.join(d.tmp, 'external-workspaces')), (e) => e.code === 'PATH_OUTSIDE_VOLUME');
    assert.throws(() => m.assertPathWithinRoot(d.volumeDir, d.volumeDir), (e) => e.code === 'PATH_IS_VOLUME_ROOT');
    const linkDir = path.join(d.tmp, 'linkdir');
    fs.symlinkSync(d.external, linkDir);
    assert.throws(() => m.safeRemoveInside(d.volumeDir, path.join(d.volumeDir, '..', 'linkdir', 'keep.txt')), (e) => e.code === 'PATH_OUTSIDE_VOLUME');
    // Even nested symlink parent inside volume that escapes must be rejected.
    const nested = path.join(d.volumeDir, 'nested-link');
    fs.symlinkSync(d.external, nested);
    assert.throws(() => m.assertPathWithinRoot(d.volumeDir, path.join(nested, 'keep.txt')), (e) => e.code === 'PATH_SYMLINK_ESCAPE');
    assert.ok(fs.existsSync(path.join(d.external, 'keep.txt')));
  } finally { fs.rmSync(d.tmp, { recursive: true, force: true }); }
});

test('install source detection distinguishes bundled agents and agents-hub global shims', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-cloudcli-src-'));
  try {
    const tree = path.join(tmp, 'tree');
    const claudeSpec = agents.AGENT_SPECS.find((s) => s.id === 'claude');
    const codexSpec = agents.AGENT_SPECS.find((s) => s.id === 'codex');
    const cbin = path.join(tree, claudeSpec.candidates[0]);
    fs.mkdirSync(path.dirname(cbin), { recursive: true });
    fs.writeFileSync(cbin, Buffer.alloc(claudeSpec.minBytes + 1));
    const xbin = path.join(tree, codexSpec.candidates[0]);
    fs.mkdirSync(path.dirname(xbin), { recursive: true });
    fs.writeFileSync(xbin, Buffer.alloc(codexSpec.minBytes + 1));
    const homeDir = path.join(tmp, 'home');
    fs.mkdirSync(path.join(homeDir, '.local', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(homeDir, '.local', 'bin', 'claude'), '#!/bin/sh\n# managed by lwt-agents-hub\nexec /x "$@"\n', { mode: 0o755 });
    const pluginsRoot = path.join(tmp, 'plugins');
    fs.mkdirSync(path.join(pluginsRoot, 'agents-hub'), { recursive: true });
    fs.writeFileSync(path.join(pluginsRoot, 'agents-hub', 'plugin.json'), '{}');
    const runtime = {
      currentVersionRoot: () => tree,
      currentVersionFromLink: () => '1.37.13',
      nodeInstalled: () => true,
      resolveNode: () => ({ bin: '/usr/bin/node', version: 'v22', managed: false }),
      listVersions: () => ['1.37.13']
    };
    const out = m.detectInstallSources({ runtime, agents, homeDir, env: { PATH: '/usr/bin' }, pluginsRoot });
    const claude = out.agents.find((a) => a.id === 'claude');
    const codex = out.agents.find((a) => a.id === 'codex');
    assert.equal(claude.bundled.installed, true);
    assert.equal(claude.bundled.state, 'ok');
    assert.equal(claude.global.found, true);
    assert.equal(claude.global.primary.owner, 'agents-hub');
    assert.equal(claude.global.primary.managedByAgentsHub, true);
    assert.equal(claude.activeSource, 'bundled');
    assert.equal(codex.bundled.state, 'ok');
    assert.equal(out.globalManagement.owner, 'agents-hub');
    assert.equal(out.globalManagement.delegated !== false, true);
    assert.equal(out.globalManagement.installed, true);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('write gate blocks maintenance while a bridge write is active, and vice versa', async () => {
  const d = setup();
  try {
    const gate = m.createWriteGate();
    const mgr = d.make({ writeGate: gate });
    const releaseWrite = gate.tryEnter('PUT /config', 'write');
    assert.equal(mgr.describe().bridgeWriteBusy, true);
    assert.equal(mgr.describe().allowed, false);
    await assert.rejects(
      () => mgr.resetConfig({ confirm: m.CONFIRMATION_PHRASES.resetConfig }),
      (e) => e.status === 409 && e.code === 'MAINTENANCE_BUSY'
    );
    assert.deepEqual(d.stopped, []);
    assert.equal(JSON.parse(fs.readFileSync(path.join(d.volumeDir, 'config.json'), 'utf8')).listenHost, '127.0.0.1');
    assert.throws(() => gate.tryEnter('POST /start', 'write'), (e) => e.status === 409 && e.code === 'WRITE_BUSY');
    releaseWrite();

    const releaseMaint = gate.tryEnter('maintenance /maintenance/reset-config', 'maintenance');
    const res = await mgr.resetConfig({ confirm: m.CONFIRMATION_PHRASES.resetConfig });
    releaseMaint();
    assert.equal(res.ok, true);
    assert.equal(gate.isBusy(), false);
  } finally { fs.rmSync(d.tmp, { recursive: true, force: true }); }
});

test('plugin manifest exposes maintenance operations', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'plugin.json'), 'utf8'));
  const ops = manifest.interface.services['cloudcli-bridge'].operations;
  for (const op of ['maintenance', 'maintenance/uninstall-runtime', 'maintenance/reinstall-runtime', 'maintenance/reset-config', 'maintenance/full-uninstall']) {
    assert.ok(ops.includes(op), `missing operation ${op}`);
  }
});
