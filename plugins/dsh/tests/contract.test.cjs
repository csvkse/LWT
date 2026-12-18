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
  const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../dsh/plugin.json'), 'utf8'));
  // Schema declarations may name x-secret fields, but must never embed default/secret values.
  if (manifest.configSchema && manifest.configSchema.properties) {
    for (const [key, prop] of Object.entries(manifest.configSchema.properties)) {
      if (prop && prop['x-secret'] === true) {
        assert.strictEqual(Object.prototype.hasOwnProperty.call(prop, 'default'), false, `secret schema field ${key} must not have a default value`);
      }
    }
  }
  const withoutSchema = { ...manifest, configSchema: undefined };
  const raw = JSON.stringify(withoutSchema);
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

test('DSH-16: the web manifest is served without a platform session', () => {
  // Browsers fetch a manifest with credentials omitted, by spec, so a
  // platform_session fence answers 401 no matter what the user is doing. dsh
  // itself serves the file unauthenticated, so the route must be auth:none and
  // must be an Exact match so it wins over the Prefix "/" web route.
  const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../dsh/plugin.json'), 'utf8'));
  const route = manifest.ingress.routes.find((r) => r.name === 'dsh-manifest');
  assert.ok(route, 'dsh-manifest route must exist');
  assert.strictEqual(route.match.path, '/manifest.webmanifest');
  assert.strictEqual(route.match.pathType, 'Exact');
  assert.strictEqual(route.security.auth, 'none');
});

test('DSH-17: the web data plane is a named extra port, never a hardcoded one', () => {
  const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../dsh/plugin.json'), 'utf8'));
  const declared = manifest.network.extraPorts;
  assert.ok(Array.isArray(declared) && declared.length === 1, 'exactly one extra port is declared');
  assert.strictEqual(declared[0].name, 'web');
  assert.strictEqual(declared[0].port, 18082);
  assert.strictEqual(declared[0].env, 'DSH_WEB_PORT');

  for (const name of ['dsh-web', 'dsh-manifest']) {
    const route = manifest.ingress.routes.find((r) => r.name === name);
    assert.ok(route, `${name} route must exist`);
    assert.strictEqual(route.target.destination, '127.0.0.1:{port:web}');
    // customPort would skip the named-port resolution entirely.
    assert.notStrictEqual(route.target.type, 'customPort');
  }

  const raw = fs.readFileSync(path.resolve(__dirname, '../../dsh/plugin.json'), 'utf8');
  assert.strictEqual(raw.includes('127.0.0.1:18082'), false, 'no route may hardcode the web port');
});

test('DSH-18: the control plane is a reserved prefix, not enumerated Exact routes', () => {
  const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../dsh/plugin.json'), 'utf8'));
  const control = manifest.ingress.controlPlane;
  assert.ok(control, 'ingress.controlPlane must be declared');
  assert.strictEqual(control.enabled, true);
  assert.strictEqual(control.prefix, '/_control');
  assert.strictEqual(control.stripControlPrefix, true);
  assert.strictEqual(control.auth, 'platform_session');

  const names = manifest.ingress.routes.map((r) => r.name);
  assert.ok(!names.includes('dsh-console-api'), 'no manual /status control route');
  assert.ok(!names.includes('dsh-console-config'), 'no manual /config control route');
  for (const route of manifest.ingress.routes) {
    assert.notStrictEqual(route.match.path, '/status', 'control paths belong to /_control');
    assert.notStrictEqual(route.match.path, '/config', 'control paths belong to /_control');
  }
});

test('DSH-19: the console UI calls every control endpoint through /_control', () => {
  const html = fs.readFileSync(path.resolve(__dirname, '../ui/index.html'), 'utf8');
  assert.match(html, /API_BASE\s*=\s*`\$\{location\.origin\}\/plugins\/dsh\/_control`/);
  for (const path of ['/status', '/config', '/install', '/start', '/stop', '/restart', '/agent/run']) {
    assert.ok(html.includes(`'${path}'`) || html.includes(`"${path}"`) || html.includes(`\`${path}\``),
      `console must call ${path} through API_BASE`);
  }
  // The workbench itself stays on the plugin mount, not on the control prefix.
  assert.match(html, /location\.href\s*=\s*'\/plugins\/dsh\/'/);
});

test('DSH-20: a platform-assigned DSH_WEB_PORT overrides the persisted dshPort', () => {
  const previous = process.env.DSH_WEB_PORT;
  try {
    // The platform injects the allocated port when 18082 was occupied. The
    // ingress target ({port:web}) already uses that value, so the listener must
    // follow it instead of the stored/default one.
    config.saveConfig({ dshPort: 18082 });
    process.env.DSH_WEB_PORT = '19099';
    assert.strictEqual(config.loadConfig().dshPort, 19099);

    delete process.env.DSH_WEB_PORT;
    process.env.LWT_PLUGIN_PORT_WEB = '19098';
    assert.strictEqual(config.loadConfig().dshPort, 19098);

    delete process.env.LWT_PLUGIN_PORT_WEB;
    assert.strictEqual(config.loadConfig().dshPort, 18082);
  } finally {
    if (previous === undefined) delete process.env.DSH_WEB_PORT;
    else process.env.DSH_WEB_PORT = previous;
    delete process.env.LWT_PLUGIN_PORT_WEB;
  }
});

test('DSH-21: the bridge authorizer rejects forged credentials despite server.js hardening', () => {
  const serverLib = require(path.resolve(__dirname, '..', '..', '_runtime', 'lib', 'server.js'));
  const authorized = serverLib.createAuthorizer({
    getBridgeToken: () => 'real-bridge-token-placeholder',
    getInternalSecret: () => 'real-internal-secret-placeholder',
    bridgeTokenHeader: 'x-lwt-dsh-token'
  });

  const withHeaders = (headers) => ({ headers });
  assert.strictEqual(authorized(withHeaders({})), false, 'no credentials must not pass');
  // The legacy looksLikeJwt fallback is sandboxed off by default: a forged
  // three-segment string must never become a credential.
  assert.strictEqual(
    authorized(withHeaders({ authorization: 'Bearer aaaaaaaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.cccccccccccccccccccccccccc' })),
    false);
  assert.strictEqual(
    authorized(withHeaders({ cookie: 'lwt_token=aaaaaaaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.cccccccccccccccccccccccccc' })),
    false);
  assert.strictEqual(authorized(withHeaders({ 'x-lwt-dsh-token': 'wrong' })), false);
  assert.strictEqual(authorized(withHeaders({ 'x-lwt-dsh-token': 'real-bridge-token-placeholder' })), true);
  assert.strictEqual(authorized(withHeaders({ 'x-lwt-internal-secret': 'real-internal-secret-placeholder' })), true);

  // The bridge may not opt back into the unsafe fallback.
  const bridgeSource = fs.readFileSync(path.resolve(__dirname, '../lib/bridge.js'), 'utf8');
  assert.ok(!bridgeSource.includes('allowLegacyJwtFallback'), 'bridge must not re-enable the legacy JWT fallback');
  assert.match(bridgeSource, /getInternalSecret/);
});

test('DSH-22: installing a tree invalidates the runtime probe cache', () => {
  const installerSource = fs.readFileSync(path.resolve(__dirname, '../lib/installer.js'), 'utf8');
  assert.match(installerSource, /runtime\.invalidateCache\(\)/);
  const runtimeSource = fs.readFileSync(path.resolve(__dirname, '../lib/runtime.js'), 'utf8');
  assert.match(runtimeSource, /invalidateCache/);
});

test('DSH-23: the projected LWT_WORKSPACES_ROOT wins over a stale persisted value', () => {
  const previous = process.env.LWT_WORKSPACES_ROOT;
  const dirs = [];
  try {
    const projected = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-projected-'));
    const custom = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-custom-'));
    dirs.push(projected, custom);
    process.env.LWT_WORKSPACES_ROOT = projected;

    // The projection alone is enough, no candidate probing.
    assert.strictEqual(config.defaultWorkspacesRoot(), projected);

    // A stale volume-internal fallback left by an earlier deployment must be
    // recovered to the shared tree.
    const volumeFallback = path.join(config.VOLUME_DIR, 'workspaces');
    config.writeJsonAtomic(config.CONFIG_PATH, { workspacesRoot: volumeFallback }, 0o600);
    assert.strictEqual(config.loadConfig().workspacesRoot, projected);

    // An empty persisted value is equally stale.
    config.writeJsonAtomic(config.CONFIG_PATH, { workspacesRoot: '' }, 0o600);
    assert.strictEqual(config.loadConfig().workspacesRoot, projected);

    // An explicit custom directory outside the volume fallback is preserved.
    config.writeJsonAtomic(config.CONFIG_PATH, { workspacesRoot: custom }, 0o600);
    assert.strictEqual(config.loadConfig().workspacesRoot, custom);
  } finally {
    if (previous === undefined) delete process.env.LWT_WORKSPACES_ROOT;
    else process.env.LWT_WORKSPACES_ROOT = previous;
    for (const dir of dirs) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
    try { fs.rmSync(config.CONFIG_PATH, { force: true }); } catch { /* best effort */ }
  }
});

test('DSH-24: HOME stays isolated in dshHome while LWT_WORKSPACES_ROOT carries the workspace root', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-home-root-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-home-state-'));
  try {
    const env = service.buildEnv({ workspacesRoot: root, dshHome: home }, {});
    assert.strictEqual(env.HOME, home);
    assert.strictEqual(env.USERPROFILE, home);
    assert.strictEqual(env.DSH_HOME, home);
    assert.strictEqual(env.LWT_WORKSPACES_ROOT, root);
    assert.strictEqual(env.XDG_CONFIG_HOME, path.join(home, '.config'));
    assert.strictEqual(env.XDG_DATA_HOME, path.join(home, '.local', 'share'));
    for (const key of ['HOME', 'USERPROFILE', 'DSH_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']) {
      assert.notStrictEqual(path.resolve(env[key]), path.resolve(root),
        `${key} must not point at the workspaces root`);
      assert.ok(!path.resolve(env[key]).startsWith(path.resolve(root) + path.sep),
        `${key} must not live inside the workspaces root`);
    }
  } finally {
    for (const dir of [root, home]) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
});

test('DSH-25: a missing projection falls back to the volume and warns about it', () => {
  const previous = process.env.LWT_WORKSPACES_ROOT;
  const volume = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fallback-volume-'));
  const warnings = [];
  const warn = (message) => warnings.push(String(message));
  try {
    delete process.env.LWT_WORKSPACES_ROOT;
    const expected = path.join(volume, 'workspaces');
    assert.strictEqual(config.defaultWorkspacesRoot({ candidates: [], volumeDir: volume, warn }), expected);
    assert.ok(warnings.length >= 1, 'the degraded volume fallback must be reported');
    assert.ok(warnings.some((message) => message.includes(expected)),
      'the warning must name the fallback path');

    // A projected path that does not exist is treated as unprojected.
    warnings.length = 0;
    process.env.LWT_WORKSPACES_ROOT = path.join(volume, 'missing-root');
    assert.strictEqual(config.defaultWorkspacesRoot({ candidates: [], volumeDir: volume, warn }), expected);
    assert.ok(warnings.some((message) => message.includes(expected)),
      'the warning must name the fallback path');
  } finally {
    if (previous === undefined) delete process.env.LWT_WORKSPACES_ROOT;
    else process.env.LWT_WORKSPACES_ROOT = previous;
    try { fs.rmSync(volume, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

test('DSH-26: workspacesRoot is restart-gated, HOME is isolated in dshHome, and directory picker patch is idempotent', () => {
  const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../plugin.json'), 'utf8'));
  const property = manifest.configSchema.properties.workspacesRoot;
  assert.strictEqual(property['x-restart-required'], true);

  const serviceSource = fs.readFileSync(path.resolve(__dirname, '../lib/service.js'), 'utf8');
  assert.match(serviceSource, /HOME:\s*dshHome/);
  assert.ok(!/HOME:\s*config\.workspacesRoot/.test(serviceSource),
    'HOME must not point to config.workspacesRoot');
  assert.match(serviceSource, /LWT_WORKSPACES_ROOT:\s*config\.workspacesRoot/);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-picker-patch-'));
  try {
    const pickerDir = path.join(tmpRoot, 'node_modules', '@deepseek-ai', 'dsh-host-directory-picker-browse', 'lib');
    fs.mkdirSync(pickerDir, { recursive: true });
    const pickerFile = path.join(pickerDir, 'index.js');
    fs.writeFileSync(pickerFile, 'async list(path, signal) {\n\tconst home = homedir();\n\treturn home;\n}\n', 'utf8');

    const first = service.patchDirectoryPicker(tmpRoot);
    assert.strictEqual(first.patched, true);
    const patchedContent = fs.readFileSync(pickerFile, 'utf8');
    assert.match(patchedContent, /process\.env\.LWT_WORKSPACES_ROOT/);

    const second = service.patchDirectoryPicker(tmpRoot);
    assert.strictEqual(second.patched, false);
    assert.strictEqual(second.alreadyPatched, true);
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

test('DSH-27: a stale volume fallback is upgraded without the projection being injected yet', () => {
  // Older WebHost containers mount /data/lwt/works but do not yet inject
  // LWT_WORKSPACES_ROOT into the plugin env. sanitizeConfig must still recover a
  // stale volume-internal fallback through defaultWorkspacesRoot()'s own
  // resolution, instead of requiring the projection.
  const previous = process.env.LWT_WORKSPACES_ROOT;
  const dirs = [];
  const volumeFallback = path.join(config.VOLUME_DIR, 'workspaces');
  try {
    const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-shared-'));
    const custom = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-custom-'));
    dirs.push(shared, custom);

    // Without the projection, a stale fallback resolves through the candidate
    // probe; when nothing is reachable the fallback is the answer and survives a
    // save/load round trip unchanged.
    delete process.env.LWT_WORKSPACES_ROOT;
    const resolvedWithoutProjection = config.defaultWorkspacesRoot({ warn: () => {} });
    config.saveConfig({ workspacesRoot: volumeFallback });
    assert.strictEqual(config.loadConfig().workspacesRoot, resolvedWithoutProjection,
      'without a projection the sanitised root follows the candidate probe');

    // With a projection the stale fallback is upgraded, and the save path keeps
    // the upgraded value rather than re-persisting the volume path.
    process.env.LWT_WORKSPACES_ROOT = shared;
    assert.strictEqual(config.loadConfig().workspacesRoot, shared);
    config.saveConfig({ workspacesRoot: volumeFallback });
    assert.strictEqual(config.loadConfig().workspacesRoot, shared);
    assert.strictEqual(JSON.parse(fs.readFileSync(config.CONFIG_PATH, 'utf8')).workspacesRoot, shared,
      'saving must persist the upgraded root, not the stale fallback');

    // An explicit custom directory is never rewritten.
    config.saveConfig({ workspacesRoot: custom });
    assert.strictEqual(config.loadConfig().workspacesRoot, custom);
    assert.strictEqual(JSON.parse(fs.readFileSync(config.CONFIG_PATH, 'utf8')).workspacesRoot, custom);
  } finally {
    if (previous === undefined) delete process.env.LWT_WORKSPACES_ROOT;
    else process.env.LWT_WORKSPACES_ROOT = previous;
    for (const dir of dirs) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
    try { fs.rmSync(config.CONFIG_PATH, { force: true }); } catch { /* best effort */ }
  }
});
