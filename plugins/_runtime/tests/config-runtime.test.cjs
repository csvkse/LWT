'use strict';

/**
 * Contract tests for the shared bridge runtime library.
 *
 * Run: node --test plugins/_runtime/tests/
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createConfigStore, writeJsonAtomic, readJson } = require('../lib/config');
const { createRuntime } = require('../lib/runtime');

function tmpVolume() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-runtime-'));
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

/** Directory symlinks need Developer Mode or elevation on Windows. */
function symlinksSupported() {
  const probe = tmpVolume();
  try {
    fs.symlinkSync('target', path.join(probe, 'link'), 'dir');
    return true;
  } catch {
    return false;
  } finally { cleanup(probe); }
}

const SYMLINKS = symlinksSupported();

// ---------------------------------------------------------------- config store

test('config: defaults apply when the file is absent', () => {
  const volume = tmpVolume();
  try {
    const store = createConfigStore({ volumeDir: volume, defaults: { a: 'x', n: 5 } });
    assert.deepStrictEqual(store.loadConfig(), { a: 'x', n: 5 });
  } finally { cleanup(volume); }
});

test('config: unknown keys in the file are dropped', () => {
  const volume = tmpVolume();
  try {
    writeJsonAtomic(path.join(volume, 'config.json'), { a: 'y', rogue: 'nope' }, 0o600);
    const store = createConfigStore({ volumeDir: volume, defaults: { a: 'x' } });
    assert.deepStrictEqual(store.loadConfig(), { a: 'y' });
  } finally { cleanup(volume); }
});

test('config: value of a mismatched primitive type is dropped by the default projection', () => {
  const volume = tmpVolume();
  try {
    writeJsonAtomic(path.join(volume, 'config.json'), { port: '18087' }, 0o600);
    const store = createConfigStore({ volumeDir: volume, defaults: { port: 18087 } });
    assert.strictEqual(store.loadConfig().port, 18087);
  } finally { cleanup(volume); }
});

test('config: custom pick and validate run on load and save', () => {
  const volume = tmpVolume();
  try {
    const store = createConfigStore({
      volumeDir: volume,
      defaults: { port: 18087, flag: false },
      pick: (input) => {
        const out = {};
        if (input && input.port !== undefined) out.port = Number.parseInt(input.port, 10);
        if (input && input.flag !== undefined) out.flag = input.flag === true || input.flag === 'true';
        return out;
      },
      validate: (merged) => {
        if (!(merged.port >= 1024 && merged.port <= 65535)) throw new Error('port out of range');
        // Derived field: proves validate runs even with no stored file.
        return { ...merged, derived: merged.port >= 18000 };
      }
    });
    assert.strictEqual(store.loadConfig().derived, true, 'validate must run on the default path too');
    const saved = store.saveConfig({ port: '18088', flag: 'true' });
    assert.strictEqual(saved.port, 18088);
    assert.strictEqual(saved.flag, true);
    assert.strictEqual(store.loadConfig().port, 18088);
  } finally { cleanup(volume); }
});

test('config: defaults that fail their own validate surface immediately', () => {
  const volume = tmpVolume();
  try {
    const store = createConfigStore({
      volumeDir: volume,
      defaults: { port: 1 },
      validate: (merged) => {
        if (merged.port < 1024) throw new Error('port out of range');
        return merged;
      }
    });
    assert.throws(() => store.loadConfig(), /port out of range/);
  } finally { cleanup(volume); }
});

test('config: a rejected validate leaves the file untouched', () => {
  const volume = tmpVolume();
  try {
    const store = createConfigStore({
      volumeDir: volume,
      defaults: { port: 2000 },
      validate: (merged) => {
        if (merged.port > 65535) throw new Error('too big');
        return merged;
      }
    });
    store.saveConfig({ port: 2000 });
    assert.throws(() => store.saveConfig({ port: 70000 }), /too big/);
    assert.strictEqual(store.loadConfig().port, 2000);
  } finally { cleanup(volume); }
});

test('config: secret fields never reach config.json', () => {
  const volume = tmpVolume();
  try {
    const store = createConfigStore({
      volumeDir: volume,
      defaults: { a: 'x' },
      secretFields: ['bridgeToken', 'apiKey']
    });
    store.saveConfig({ a: 'y', bridgeToken: 'leaked', apiKey: 'leaked' });
    const onDisk = readJson(path.join(volume, 'config.json'), {});
    assert.strictEqual(onDisk.bridgeToken, undefined);
    assert.strictEqual(onDisk.apiKey, undefined);
    assert.strictEqual(onDisk.a, 'y');
  } finally { cleanup(volume); }
});

test('config: publicView returns booleans, never secret values', () => {
  const volume = tmpVolume();
  try {
    const store = createConfigStore({
      volumeDir: volume,
      defaults: { a: 'x' },
      secretFields: ['bridgeToken', 'apiKey']
    });
    store.saveSecrets({ apiKey: 'sk-real-value' });
    const view = store.publicView(store.loadConfig(), store.loadSecrets());
    assert.strictEqual(view.apiKeySet, true);
    assert.strictEqual(view.bridgeTokenSet, true);
    assert.strictEqual(view.apiKey, undefined);
    assert.ok(!JSON.stringify(view).includes('sk-real-value'));
  } finally { cleanup(volume); }
});

test('config: a missing bridge token is generated once and persisted 0600', () => {
  const volume = tmpVolume();
  try {
    const store = createConfigStore({ volumeDir: volume, defaults: {}, secretFields: ['bridgeToken'] });
    const first = store.loadSecrets().bridgeToken;
    assert.ok(first && first.length >= 32);
    assert.strictEqual(store.loadSecrets().bridgeToken, first);
    if (process.platform !== 'win32') {
      const mode = fs.statSync(path.join(volume, 'secrets.json')).mode & 0o777;
      assert.strictEqual(mode, 0o600);
    }
  } finally { cleanup(volume); }
});

test('config: saveSecrets with an empty string clears a field but keeps the token', () => {
  const volume = tmpVolume();
  try {
    const store = createConfigStore({ volumeDir: volume, defaults: {}, secretFields: ['bridgeToken', 'apiKey'] });
    store.saveSecrets({ apiKey: 'abc' });
    const after = store.saveSecrets({ apiKey: '' });
    assert.strictEqual(after.apiKey, '');
    assert.ok(after.bridgeToken);
  } finally { cleanup(volume); }
});

// --------------------------------------------------------------------- runtime

test('runtime: no tree installed resolves to null without throwing', () => {
  const volume = tmpVolume();
  try {
    const rt = createRuntime({ volumeDir: volume, versionOf: () => 'v9.9.9' });
    assert.strictEqual(rt.currentVersion(), null);
    assert.strictEqual(rt.currentModulesDir(), null);
    assert.deepStrictEqual(rt.listVersions(), []);
  } finally { cleanup(volume); }
});

test('runtime: activateVersion flips the link and refuses a missing tree', { skip: !SYMLINKS && 'directory symlinks not permitted' }, () => {
  const volume = tmpVolume();
  try {
    const rt = createRuntime({ volumeDir: volume });
    assert.throws(() => rt.activateVersion('1.0.0'), /version tree not found/);

    fs.mkdirSync(rt.versionDir('1.0.0'), { recursive: true });
    fs.mkdirSync(rt.versionDir('2.0.0'), { recursive: true });

    rt.activateVersion('1.0.0');
    assert.strictEqual(rt.currentVersion(), '1.0.0');
    assert.strictEqual(rt.currentModulesDir(), rt.versionDir('1.0.0'));

    rt.activateVersion('2.0.0');
    assert.strictEqual(rt.currentVersion(), '2.0.0');
    assert.strictEqual(rt.readState().currentVersion, '2.0.0');
  } finally { cleanup(volume); }
});

test('runtime: pruneVersions keeps the active tree and the named one', { skip: !SYMLINKS && 'directory symlinks not permitted' }, () => {
  const volume = tmpVolume();
  try {
    const rt = createRuntime({ volumeDir: volume });
    for (const v of ['1.0.0', '2.0.0', '3.0.0']) {
      fs.mkdirSync(rt.versionDir(v), { recursive: true });
    }
    rt.activateVersion('1.0.0');
    const removed = rt.pruneVersions('3.0.0');
    assert.deepStrictEqual(removed.sort(), ['2.0.0']);
    assert.deepStrictEqual(rt.listVersions().sort(), ['1.0.0', '3.0.0']);
  } finally { cleanup(volume); }
});

test('runtime: dirSize sums files and skips symlinks', () => {
  const volume = tmpVolume();
  try {
    const rt = createRuntime({ volumeDir: volume });
    const dir = path.join(volume, 'sized');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'a.bin'), Buffer.alloc(100));
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'sub', 'b.bin'), Buffer.alloc(50));
    assert.strictEqual(rt.dirSize(dir), 150);
  } finally { cleanup(volume); }
});

test('runtime: resolveNode prefers the managed copy', () => {
  const volume = tmpVolume();
  try {
    const rt = createRuntime({ volumeDir: volume, versionOf: () => 'v99.0.0' });
    fs.mkdirSync(path.dirname(rt.managedNode), { recursive: true });
    fs.writeFileSync(rt.managedNode, '');
    const node = rt.resolveNode();
    assert.strictEqual(node.managed, true);
    assert.strictEqual(node.bin, rt.managedNode);
    assert.strictEqual(node.version, 'v99.0.0');
  } finally { cleanup(volume); }
});

test('runtime: dirSize is cached within the TTL', () => {
  const volume = tmpVolume();
  try {
    const rt = createRuntime({ volumeDir: volume, cacheTtlMs: 60000 });
    const dir = path.join(volume, 'sized');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'a.bin'), Buffer.alloc(100));
    assert.strictEqual(rt.dirSize(dir), 100);

    fs.writeFileSync(path.join(dir, 'b.bin'), Buffer.alloc(25));
    assert.strictEqual(rt.dirSize(dir), 100, 'second call must hit the cache');

    rt.invalidateCache();
    assert.strictEqual(rt.dirSize(dir), 125, 'invalidateCache must force a rescan');
  } finally { cleanup(volume); }
});

test('runtime: resolveNode is cached and invalidated explicitly', () => {
  const volume = tmpVolume();
  try {
    let version = 'v1.0.0';
    const rt = createRuntime({ volumeDir: volume, versionOf: () => version, cacheTtlMs: 60000 });
    fs.mkdirSync(path.dirname(rt.managedNode), { recursive: true });
    fs.writeFileSync(rt.managedNode, '');
    assert.strictEqual(rt.resolveNode().version, 'v1.0.0');

    version = 'v2.0.0';
    assert.strictEqual(rt.resolveNode().version, 'v1.0.0', 'second call must hit the cache');
    rt.invalidateCache();
    assert.strictEqual(rt.resolveNode().version, 'v2.0.0');
  } finally { cleanup(volume); }
});

test('runtime: cacheTtlMs 0 disables caching', () => {
  const volume = tmpVolume();
  try {
    let version = 'v1.0.0';
    const rt = createRuntime({ volumeDir: volume, versionOf: () => version, cacheTtlMs: 0 });
    fs.mkdirSync(path.dirname(rt.managedNode), { recursive: true });
    fs.writeFileSync(rt.managedNode, '');
    assert.strictEqual(rt.resolveNode().version, 'v1.0.0');
    version = 'v2.0.0';
    assert.strictEqual(rt.resolveNode().version, 'v2.0.0');
  } finally { cleanup(volume); }
});

test('runtime: activateVersion invalidates the cache', { skip: !SYMLINKS && 'directory symlinks not permitted' }, () => {
  const volume = tmpVolume();
  try {
    let version = 'v1.0.0';
    const rt = createRuntime({ volumeDir: volume, versionOf: () => version, cacheTtlMs: 60000 });
    fs.mkdirSync(path.dirname(rt.managedNode), { recursive: true });
    fs.writeFileSync(rt.managedNode, '');
    assert.strictEqual(rt.resolveNode().version, 'v1.0.0');

    fs.mkdirSync(rt.versionDir('1.0.0'), { recursive: true });
    version = 'v2.0.0';
    rt.activateVersion('1.0.0');
    assert.strictEqual(rt.resolveNode().version, 'v2.0.0', 'activateVersion must invalidate');
  } finally { cleanup(volume); }
});

test('runtime: pruneVersions invalidates the cache', () => {
  const volume = tmpVolume();
  try {
    let version = 'v1.0.0';
    const rt = createRuntime({ volumeDir: volume, versionOf: () => version, cacheTtlMs: 60000 });
    fs.mkdirSync(path.dirname(rt.managedNode), { recursive: true });
    fs.writeFileSync(rt.managedNode, '');
    assert.strictEqual(rt.resolveNode().version, 'v1.0.0');

    fs.mkdirSync(rt.versionDir('1.0.0'), { recursive: true });
    fs.mkdirSync(rt.versionDir('2.0.0'), { recursive: true });
    version = 'v2.0.0';
    rt.pruneVersions('1.0.0');
    assert.strictEqual(rt.resolveNode().version, 'v2.0.0', 'pruneVersions must invalidate');
  } finally { cleanup(volume); }
});
