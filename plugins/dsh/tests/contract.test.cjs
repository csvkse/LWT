'use strict';

/**
 * Contract tests for the dsh bridge's plugin-specific behaviour.
 *
 * Run: node --test plugins/_runtime/tests/ (this file is picked up by path).
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Point the plugin at a throwaway volume before loading anything that touches
// config, so a real secrets.json never lands in the repository.
const tempVolume = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-contract-'));
process.env.DSH_VOLUME_DIR = tempVolume;
// Point the resolver at the shared library in this repository.
process.env.LWT_RUNTIME_LIB = path.resolve(__dirname, '..', '..', '_runtime', 'lib');

const service = require('../../dsh/lib/service.js');
const headless = require('../../dsh/lib/headless.js');
const config = require('../../dsh/lib/config.js');

test.after(() => {
  try { fs.rmSync(tempVolume, { recursive: true, force: true }); } catch { /* best effort */ }
});

test('DSH-01: wildcard binds are replaced by loopback because dsh rejects them', () => {
  assert.strictEqual(service.resolveBindHost('0.0.0.0'), '127.0.0.1');
  assert.strictEqual(service.resolveBindHost('::'), '127.0.0.1');
  assert.strictEqual(service.resolveBindHost(''), '127.0.0.1');
  assert.strictEqual(service.resolveBindHost(undefined), '127.0.0.1');
});

test('DSH-02: a concrete configured address is preserved', () => {
  assert.strictEqual(service.resolveBindHost('192.168.1.10'), '192.168.1.10');
  assert.strictEqual(service.resolveBindHost('127.0.0.1'), '127.0.0.1');
});

test('DSH-03: the manifest declares the subpath proxy transport with rewriting', () => {
  const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../dsh/plugin.json'), 'utf8'));
  assert.strictEqual(manifest.profile, 'Resident');
  assert.strictEqual(manifest.runtime, 'Bash');
  assert.strictEqual(manifest.entrypoint, 'hooks/boot.sh');
  const route = manifest.ingress.routes[0];
  assert.strictEqual(route.transport.mode, 'subpath_proxy');
  assert.strictEqual(route.rewrite.cookiePath, true);
  assert.strictEqual(route.rewrite.location, true);
  assert.ok(Object.prototype.hasOwnProperty.call(route, 'fallback'), 'explicit fallback block keeps the legacy manifest safe');
});

test('DSH-04: the manifest carries no credentials', () => {
  const raw = fs.readFileSync(path.resolve(__dirname, '../../dsh/plugin.json'), 'utf8');
  for (const needle of ['bridgeToken', 'password', 'apiKey', 'deepseekApiKey']) {
    assert.strictEqual(raw.includes(needle), false, `manifest must not contain ${needle}`);
  }
});

test('DSH-05: secrets never reach config and publicView returns flags only', () => {
  config.saveSecrets({ deepseekApiKey: 'sk-placeholder-for-test' });
  const cfg = config.loadConfig();
  assert.strictEqual(cfg.deepseekApiKey, undefined);

  const view = config.publicView(cfg, config.loadSecrets());
  assert.strictEqual(view.secrets.deepseekApiKey, true);
  assert.ok(!JSON.stringify(view).includes('sk-placeholder-for-test'));
});

test('DSH-06: NDJSON parsing ignores non-JSON lines and finds the session id', () => {
  const text = [
    'not json at all',
    '{"type":"start","sessionId":"session-abc"}',
    '{"type":"assistant","text":"hello"}',
    '',
    '{"type":"end"}'
  ].join('\n');
  const events = headless.parseEvents(text);
  assert.strictEqual(events.length, 3);
  assert.strictEqual(headless.extractSessionId(events), 'session-abc');
  assert.strictEqual(headless.lastAssistantText(events), 'hello');
});

test('DSH-07: timeout budget defaults and clamps', () => {
  assert.strictEqual(headless.clampTimeout(undefined), 30 * 60 * 1000);
  assert.strictEqual(headless.clampTimeout(-1), 30 * 60 * 1000);
  assert.strictEqual(headless.clampTimeout('nope'), 30 * 60 * 1000);
  assert.strictEqual(headless.clampTimeout(60_000), 60_000);
  assert.strictEqual(headless.clampTimeout(99 * 60 * 60 * 1000), headless.MAX_RUN_MS);
});

test('DSH-08: a run with no installed tree fails with a readable error instead of throwing', async () => {
  const result = await headless.runTask({ task: 'noop' });
  assert.strictEqual(result.ok, false);
  assert.match(result.error, /not installed/);
});

test('DSH-09: the model patch declares a pi-ai route for a gateway base URL', () => {
  const target = path.join(tempVolume, 'model.patch.yml');
  const written = service.writeModelPatch(target, {
    defaultModel: 'stable-code-latest',
    deepseekBaseUrl: 'https://gateway.example.com'
  });
  assert.strictEqual(written, target);
  const text = fs.readFileSync(target, 'utf8');
  // A route must exist: naming provider 'pi-ai' alone resolves to nothing.
  assert.match(text, /- id: llm-pi-ai/);
  assert.match(text, /lwt-gateway:/);
  assert.match(text, /api: anthropic-messages/);
  assert.match(text, /baseURL: "https:\/\/gateway\.example\.com"/);
  assert.match(text, /provider: lwt-gateway/);
  assert.match(text, /model: "stable-code-latest"/);
});

test('DSH-10: the model patch keeps the official provider when no base URL is set', () => {
  const target = path.join(tempVolume, 'model-official.patch.yml');
  service.writeModelPatch(target, { defaultModel: 'deepseek-v4-flash', deepseekBaseUrl: '' });
  const text = fs.readFileSync(target, 'utf8');
  assert.match(text, /provider: deepseek-official/);
  assert.match(text, /model: "deepseek-v4-flash"/);
  assert.ok(!text.includes('llm-pi-ai'), 'no pi-ai route is needed for the official endpoint');
});

test('DSH-11: an empty model writes no patch', () => {
  assert.strictEqual(service.writeModelPatch(path.join(tempVolume, 'none.yml'), { defaultModel: '' }), null);
});

test('DSH-12: model override args precede --profile in both surfaces', () => {
  // The launcher gives everything after `--profile <name>` to the app verbatim,
  // where `--patch` is an unknown option and the process exits.
  const serviceSource = fs.readFileSync(path.resolve(__dirname, '../lib/service.js'), 'utf8');
  const headlessSource = fs.readFileSync(path.resolve(__dirname, '../lib/headless.js'), 'utf8');

  for (const [label, source] of [['service', serviceSource], ['headless', headlessSource]]) {
    const patchIdx = source.indexOf("args.push('--patch'");
    const profileIdx = source.indexOf("'--profile'");
    assert.ok(patchIdx > 0, `${label} must pass --patch`);
    assert.ok(profileIdx > 0, `${label} must pass --profile`);
    assert.ok(patchIdx < profileIdx, `${label}: --patch must be pushed before --profile`);
  }
});

test('DSH-13: dsh web is started by the bridge without a persisted switch', () => {
  // It cannot be a setting: a bridge restart takes the child with it, and the
  // plugin card serves the workbench from that child's port.
  assert.strictEqual(
    Object.prototype.hasOwnProperty.call(config.DEFAULT_CONFIG, 'autoStartDsh'), false,
    'autoStartDsh must not be a persisted setting'
  );

  const bridgeSource = fs.readFileSync(path.resolve(__dirname, '../lib/bridge.js'), 'utf8');
  assert.match(bridgeSource, /supervisor\.start\(\)/, 'bridge must start dsh web on boot');
  assert.ok(!bridgeSource.includes('autoStartDsh'), 'bridge must not gate startup on a config flag');
});

test('DSH-14: the manifest declares the entry bootstrap so the platform can redirect', () => {
  // dsh answers 401 on a bare /plugins/dsh/ because its launch token is per-process.
  // Without an entry declaration the platform has no way to obtain that token.
  const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../dsh/plugin.json'), 'utf8'));
  const web = manifest.ingress.routes.find((r) => r.name === 'dsh-web');
  assert.ok(web, 'dsh-web route must exist');
  assert.strictEqual(web.entry.enabled, true);
  assert.strictEqual(web.entry.bootstrapPath, '/entry');
});

test('DSH-15: the bridge exposes an authenticated /entry that only reports a tokenized URL', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../lib/bridge.js'), 'utf8');
  assert.match(source, /'GET \/entry'/);
  // It must not be public: the launch token is the only thing protecting dsh web.
  const publicPaths = /publicPaths:\s*\[([^\]]*)\]/.exec(source);
  assert.ok(publicPaths, 'bridge must declare publicPaths');
  assert.strictEqual(publicPaths[1].includes('/entry'), false, '/entry must not be public');
});
