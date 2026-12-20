import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PLUGIN_DIR = path.join(ROOT, 'plugins', 'paseo');
// Ensure inherited Paseo/LWT session env does not leak into contract assertions.
delete process.env.LWT_INGRESS_PREFIX;

test('Paseo bridge serves mounted deep links and forwards only authorized same-origin WebSocket upgrades', { timeout: 10000 }, async (t) => {
  const { createWebProxy } = require(path.join(PLUGIN_DIR, 'lib', 'web-proxy.js'));
  const mountedPath = '/plugins/paseo/web';
  const pagePaths = [];
  const upgrades = [];
  const upstream = http.createServer((req, res) => {
    pagePaths.push(req.url);
    if (req.url.startsWith('/_expo/static/js/web/index-ab12.js')) {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end('globalThis.expoChunks = {"zh":"/_expo/static/js/web/zh-CN-cd34.js"};');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<html><head><script src="/_expo/static/js/web/index-ab12.js"></script></head></html>');
  });
  upstream.on('upgrade', (req, socket) => {
    upgrades.push({ url: req.url, host: req.headers.host, origin: req.headers.origin });
    const accept = createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  });

  const proxy = createWebProxy({
    getPort: () => upstream.address().port,
    getWorkspacesRoot: () => '/example/works',
    authorized: req => req.headers.cookie === 'mock_session=valid'
  });
  const ingress = http.createServer((req, res) => {
    req.url = req.url.slice('/plugins/paseo'.length);
    proxy.handle(req, res);
  });
  ingress.on('upgrade', (req, socket, head) => {
    req.url = req.url.slice('/plugins/paseo'.length);
    proxy.handleUpgrade(req, socket, head);
  });
  for (const server of [upstream, ingress]) {
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  }

  const base = `http://127.0.0.1:${ingress.address().port}`;
  const page = await fetch(`${base}${mountedPath}/workspace/demo?tab=logs`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.deepEqual(pagePaths, ['/workspace/demo?tab=logs']);
  assert.ok(html.includes(`${mountedPath}/__lwt_shim.js`));
  const entryPath = `${mountedPath}/_expo/static/js/web/index-ab12.js?lwtRouter=3`;
  assert.ok(html.includes(entryPath));
  const entry = await fetch(`${base}${entryPath}`);
  const bundleContext = {};
  vm.runInNewContext(await entry.text(), bundleContext);
  assert.equal(bundleContext.expoChunks.zh, `${mountedPath}/_expo/static/js/web/zh-CN-cd34.js`);

  function requestUpgrade(headers) {
    return new Promise((resolve, reject) => {
      const req = http.get(`${base}${mountedPath}/ws?mode=direct`, {
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version': '13',
          Origin: base,
          'Sec-Fetch-Site': 'same-origin',
          ...headers
        },
        timeout: 3000
      }, res => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('upgrade', (res, socket) => {
        socket.destroy();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error('WebSocket handshake timed out')));
    });
  }

  assert.equal(await requestUpgrade({}), 401);
  assert.equal(await requestUpgrade({
    Cookie: 'mock_session=valid',
    Origin: 'https://other.example',
    'Sec-Fetch-Site': 'cross-site'
  }), 403);
  assert.equal(await requestUpgrade({ Cookie: 'mock_session=valid' }), 101);
  const authority = `127.0.0.1:${upstream.address().port}`;
  assert.deepEqual(upgrades, [{ url: '/ws?mode=direct', host: authority, origin: `http://${authority}` }]);
});

test('Paseo WebSocket shim tunnels only the configured loopback daemon', () => {
  const { buildShimScript } = require(path.join(PLUGIN_DIR, 'lib', 'web-proxy.js'));
  function XMLHttpRequest() {}
  function WebSocket(url) { this.url = url; }
  const window = { WebSocket };
  const location = new URL('https://lwt.example/plugins/paseo/web/');
  vm.runInNewContext(buildShimScript(18089), { window, XMLHttpRequest, location, URL });
  assert.equal(new window.WebSocket('ws://localhost:18089/ws?mode=direct').url,
    'wss://lwt.example/plugins/paseo/web/ws?mode=direct');
  assert.equal(new window.WebSocket('ws://127.0.0.1:6767/ws').url, 'ws://127.0.0.1:6767/ws');
  assert.equal(new window.WebSocket('wss://relay.example:18089/ws').url, 'wss://relay.example:18089/ws');
  const shimSource = buildShimScript(18089);
  assert.ok(shimSource.includes('lwt-paseo-ios-fix'));
  assert.ok(shimSource.includes('font-size:16px!important'));
  assert.ok(shimSource.includes("typeof document === 'undefined'"));
});

test('Paseo accepts same-origin upgrades and rejects cross-origin browser requests', () => {
  const { isAllowedUpgradeOrigin } = require(path.join(PLUGIN_DIR, 'lib', 'web-proxy.js'));
  const headers = { host: '127.0.0.1:18088', origin: 'http://127.0.0.1:18088' };
  assert.equal(isAllowedUpgradeOrigin({ ...headers, 'sec-fetch-site': 'same-origin' }), true);
  assert.equal(isAllowedUpgradeOrigin({ ...headers, 'sec-fetch-site': 'cross-site' }), false);
  assert.equal(isAllowedUpgradeOrigin({ ...headers, 'sec-fetch-site': 'same-site' }), false);
  assert.equal(isAllowedUpgradeOrigin({ ...headers, origin: 'https://other.example' }), false);
  assert.equal(isAllowedUpgradeOrigin({ host: headers.host }), true);
});

test('Expo Router matches mounted deep links and generates mounted URLs', () => {
  const { rewriteExpoRouter } = require(path.join(PLUGIN_DIR, 'lib', 'web-proxy.js'));
  const source = `e.getStateFromPath=function(t,n,a=[]){const{initialRoutes:o,configs:s,configWithRegexes:i}=p(n,a),u=n?.screens,l=c.getUrlWithReactNavigationConcessions(t);return l};
e.appendBaseUrl=function(t,n=""){if(n)return \`/\${n.replace(/^\\/+/,'').replace(/\\/$/,'')}\${t}\`;return t}`;
  const context = { e: {}, p: () => ({}), c: { getUrlWithReactNavigationConcessions: value => value } };
  vm.runInNewContext(rewriteExpoRouter(source), context);
  assert.equal(context.e.getStateFromPath('/plugins/paseo/web/'), '/');
  assert.equal(context.e.getStateFromPath('/plugins/paseo/web/session?tab=logs#recent'), '/session?tab=logs#recent');
  assert.equal(context.e.getStateFromPath('/plugins/paseo/webinar'), '/plugins/paseo/webinar');
  assert.equal(context.e.getStateFromPath('/session'), '/session');
  assert.equal(context.e.appendBaseUrl('/session'), '/plugins/paseo/web/session');
  assert.equal(context.e.appendBaseUrl('/session', '/custom/'), '/custom/session');
});

test('Paseo uses the configured workspace root for new projects and preserves explicit locations', () => {
  const { rewriteExpoRouter } = require(path.join(PLUGIN_DIR, 'lib', 'web-proxy.js'));
  const source = `e.buildSuggestedParentDirectories=function(t){const n=[...t.flatMap(t=>{const n=o(t);return n?[n]:[]}),"~/dev","~/Developer","~/src","~/projects","~/workspace","~"];return[...new Set(n)]},e.defaultProjectLocation=function(t){const n=t.projectPaths.map(o).find(t=>null!==t);return t.remembered??n??"~"}`;
  const context = { e: {}, o: value => value };
  vm.runInNewContext(rewriteExpoRouter(source, '/data/lwt/works'), context);
  assert.equal(context.e.buildSuggestedParentDirectories([])[0], '/data/lwt/works');
  assert.equal(context.e.defaultProjectLocation({ projectPaths: [] }), '/data/lwt/works');
  assert.equal(context.e.defaultProjectLocation({ projectPaths: [], remembered: '~/dev' }), '/data/lwt/works');
  assert.equal(context.e.defaultProjectLocation({ projectPaths: [], remembered: '/custom/works' }), '/custom/works');
});

test('PASEO-01: plugin.json 满足常驻桥接与端口/Ingress 契约', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'plugin.json'), 'utf8'));
  assert.equal(manifest.manifestVersion, 3);
  assert.equal(manifest.id, 'paseo');
  assert.equal(manifest.profile, 'Resident');
  assert.equal(manifest.entrypoint, 'hooks/boot.sh');
  assert.equal(manifest.network.port, 18088);
  assert.equal(manifest.network.extraPorts[0].name, 'web');
  assert.equal(manifest.network.extraPorts[0].port, 18089);
  assert.equal(manifest.network.extraPorts[0].env, 'PASEO_WEB_PORT');
  assert.equal(manifest.ingress.enabled, true);
  assert.equal(manifest.ingress.controlPlane.prefix, '/_control');
  assert.ok(manifest.storage.volumeRefs.includes('cloudcli'));
  assert.equal(manifest.configSchema.properties.paseoPassword['x-secret'], true);
});

test('PASEO-02: hooks 脚本仅使用 LF 换行符', () => {
  for (const name of ['boot.sh', 'status.sh']) {
    const content = fs.readFileSync(path.join(PLUGIN_DIR, 'hooks', name), 'utf8');
    assert.ok(content.length > 0, `${name} should not be empty`);
    assert.equal(content.includes('\r'), false, `${name} must not contain CR`);
  }
});

test('PASEO-03: syncPaseoConfig 非破坏性深度合并保留自定义 Provider 与 Agent Profiles', () => {
  const configMod = require(path.join(PLUGIN_DIR, 'lib', 'config.js'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-paseo-cfg-'));
  try {
    const existing = {
      version: 1,
      daemon: {
        listen: '127.0.0.1:6767',
        mcpServer: { enabled: true },
        agentProfiles: [
          { id: 'architect', name: '架构设计师', provider: 'claude', systemPrompt: '设计架构' }
        ],
        terminalProfiles: [
          { id: 'bash', name: 'Bash', command: '/bin/bash', args: ['-l'] }
        ]
      },
      agents: {
        providers: {
          'claude-custom': {
            extends: 'claude',
            label: 'Claude Custom',
            env: { ANTHROPIC_BASE_URL: 'https://api.example.com' }
          }
        }
      },
      plugins: { 'custom-plugin': { enabled: true } }
    };
    fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify(existing, null, 2), 'utf8');

    const merged = configMod.syncPaseoConfig({
      ...configMod.DEFAULT_CONFIG,
      listenHost: '0.0.0.0',
      paseoPort: 18089,
      enableRelay: false,
      logLevel: 'info'
    }, tmpDir);

    assert.equal(merged.$schema, 'https://paseo.sh/schemas/paseo.config.v1.json');
    assert.equal(merged.daemon.listen, '0.0.0.0:18089');
    assert.equal(merged.daemon.hostnames, true);
    assert.equal(merged.daemon.trustedProxies, true);
    assert.equal(merged.daemon.relay.enabled, false);
    assert.equal(Object.prototype.hasOwnProperty.call(merged.daemon, 'mcpServer'), false);
    assert.equal(merged.features.webUi.enabled, true);
    assert.equal(merged.features.dictation.enabled, false);
    assert.equal(merged.log.file.level, 'info');

    // User-defined custom blocks must be preserved intact.
    assert.equal(merged.daemon.agentProfiles.length, 1);
    assert.equal(merged.daemon.agentProfiles[0].id, 'architect');
    assert.equal(merged.daemon.terminalProfiles[0].id, 'bash');
    assert.equal(merged.agents.providers['claude-custom'].label, 'Claude Custom');
    assert.equal(merged.plugins['custom-plugin'].enabled, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PASEO-04: web-proxy 路径重写、Shim 注入与 Cookie/Location 重写正确', () => {
  const proxy = require(path.join(PLUGIN_DIR, 'lib', 'web-proxy.js'));
  assert.equal(proxy.isWebPath('/web'), true);
  assert.equal(proxy.isWebPath('/web/api/health'), true);
  assert.equal(proxy.isWebPath('/status'), false);
  assert.equal(proxy.toUpstreamPath('/web/api/health?foo=1'), '/api/health?foo=1');
  assert.equal(proxy.toUpstreamPath('/web'), '/');
  assert.equal(proxy.prefixRootRelative('/login'), '/plugins/paseo/web/login');
  assert.equal(proxy.prefixRootRelative('/plugins/paseo/web/login'), '/plugins/paseo/web/login');
  assert.equal(
    proxy.rewriteSetCookie('sid=abc; Path=/; HttpOnly'),
    'sid=abc; Path=/plugins/paseo/web/; HttpOnly'
  );
  const html = '<html><head><link href="/assets/app.css"></head><body><script src="/assets/app.js"></script></body></html>';
  const rewritten = proxy.injectShim(proxy.rewriteRootRelativeAttributes(html));
  assert.ok(rewritten.includes('<script src="/plugins/paseo/web/__lwt_shim.js"></script>'));
  assert.ok(rewritten.includes('href="/plugins/paseo/web/assets/app.css"'));
  assert.ok(rewritten.includes('src="/plugins/paseo/web/assets/app.js"'));
});

test('PASEO-05: PaseoSupervisor.buildEnv 正确注入 PASEO_HOME、IS_SANDBOX 与 cloudcli 卷继承', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-paseo-env-'));
  const cloudcliVol = path.join(tmpRoot, 'cloudcli');
  const paseoVol = path.join(tmpRoot, 'paseo');
  const agentsRoot = path.join(tmpRoot, 'agents');
  const skills = path.join(agentsRoot, 'skills');
  const prevCloudcli = process.env.LWT_VOLUME_CLOUDCLI;
  const prevPaseo = process.env.PASEO_VOLUME_DIR;
  const prevAgents = process.env.LWT_AGENTS_ROOT;
  const prevClaudeDir = process.env.CLAUDE_CONFIG_DIR;
  const prevHome = process.env.HOME;
  const prevRuntimeLib = process.env.LWT_RUNTIME_LIB;
  try {
    process.env.LWT_RUNTIME_LIB = path.join(ROOT, 'plugins', '_runtime', 'lib');
    const operatorHome = path.join(tmpRoot, 'operator');
    fs.mkdirSync(path.join(operatorHome, '.gemini', 'antigravity-cli'), { recursive: true });
    const opAgyToken = JSON.stringify({ id_token_email: 'admin@example.com', auth_method: 'consumer', unified: true });
    fs.writeFileSync(path.join(operatorHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified'), opAgyToken, { mode: 0o600 });
    fs.mkdirSync(path.join(cloudcliVol, 'home', '.claude'), { recursive: true });
    fs.mkdirSync(skills, { recursive: true });
    fs.mkdirSync(path.join(paseoVol, 'home', '.gemini', 'antigravity-cli', 'builtin', 'skills'), { recursive: true });
    fs.writeFileSync(path.join(paseoVol, 'home', '.gemini', 'antigravity-cli', 'builtin', 'skills', 'keep.txt'), 'builtin');
    const staleAgyFile = path.join(paseoVol, 'home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified');
    fs.writeFileSync(
      staleAgyFile,
      JSON.stringify({ id_token_email: 'stale@example.com', auth_method: 'consumer', unified: true })
    );
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(staleAgyFile, past, past);
    process.env.LWT_VOLUME_CLOUDCLI = cloudcliVol;
    process.env.PASEO_VOLUME_DIR = paseoVol;
    process.env.LWT_AGENTS_ROOT = agentsRoot;
    process.env.HOME = operatorHome;
    delete process.env.CLAUDE_CONFIG_DIR;

    const { PaseoSupervisor } = require(path.join(PLUGIN_DIR, 'lib', 'paseo.js'));
    const configMod = require(path.join(PLUGIN_DIR, 'lib', 'config.js'));
    const sup = new PaseoSupervisor(() => configMod.DEFAULT_CONFIG);
    const env = sup.buildEnv({
      ...configMod.DEFAULT_CONFIG,
      workspacesRoot: path.join(tmpRoot, 'works'),
      worktreesRoot: path.join(tmpRoot, 'worktrees')
    });

    assert.ok(env.PASEO_HOME.endsWith('.paseo'));
    assert.equal(env.PASEO_WEB_UI_ENABLED, 'true');
    assert.equal(env.IS_SANDBOX, '1');
    assert.equal(env.CLAUDE_CONFIG_DIR, path.join(cloudcliVol, 'home', '.claude'));
    assert.equal(env.HOME, path.join(paseoVol, 'home'));
    const geminiLink = path.join(paseoVol, 'home', '.gemini', 'skills');
    if (fs.existsSync(geminiLink)) {
      assert.equal(fs.lstatSync(geminiLink).isSymbolicLink(), true);
      assert.equal(fs.realpathSync(geminiLink), fs.realpathSync(skills));
    } else {
      // Windows without symlink privilege: no partial link left behind.
      assert.equal(fs.lstatSync(geminiLink, { throwIfNoEntry: false }), undefined);
    }
    assert.equal(fs.existsSync(path.join(paseoVol, 'home', '.gemini', 'antigravity-cli', 'skills')), false);
    assert.equal(
      fs.readFileSync(path.join(paseoVol, 'home', '.gemini', 'antigravity-cli', 'builtin', 'skills', 'keep.txt'), 'utf8'),
      'builtin'
    );
    const syncedAgyToken = path.join(paseoVol, 'home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified');
    assert.equal(fs.lstatSync(syncedAgyToken).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(syncedAgyToken, 'utf8'), opAgyToken);

    // A strictly newer rotated token in Paseo home must not be downgraded on rebuild.
    const rotatedToken = JSON.stringify({ id_token_email: 'rotated@example.com', auth_method: 'consumer', unified: true });
    fs.writeFileSync(syncedAgyToken, rotatedToken, { mode: 0o600 });
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(syncedAgyToken, future, future);
    sup.buildEnv({
      ...configMod.DEFAULT_CONFIG,
      workspacesRoot: path.join(tmpRoot, 'works'),
      worktreesRoot: path.join(tmpRoot, 'worktrees')
    });
    assert.equal(fs.readFileSync(syncedAgyToken, 'utf8'), rotatedToken);
  } finally {
    if (prevCloudcli === undefined) delete process.env.LWT_VOLUME_CLOUDCLI;
    else process.env.LWT_VOLUME_CLOUDCLI = prevCloudcli;
    if (prevPaseo === undefined) delete process.env.PASEO_VOLUME_DIR;
    else process.env.PASEO_VOLUME_DIR = prevPaseo;
    if (prevAgents === undefined) delete process.env.LWT_AGENTS_ROOT;
    else process.env.LWT_AGENTS_ROOT = prevAgents;
    if (prevClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevClaudeDir;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevRuntimeLib === undefined) delete process.env.LWT_RUNTIME_LIB;
    else process.env.LWT_RUNTIME_LIB = prevRuntimeLib;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('PASEO-06: PaseoSupervisor reconcile 定时器可安全启停清理且不回退新令牌', async () => {
  const { PaseoSupervisor } = require(path.join(PLUGIN_DIR, 'lib', 'paseo.js'));
  const configMod = require(path.join(PLUGIN_DIR, 'lib', 'config.js'));
  const sup = new PaseoSupervisor(() => configMod.DEFAULT_CONFIG);
  sup.scheduleReconcile({ HOME: os.tmpdir() });
  assert.equal(sup._reconcileTimers.length, 2);
  assert.ok(sup._reconcileInterval);
  await sup.stop();
  assert.equal(sup._reconcileTimers.length, 0);
  assert.equal(sup._reconcileInterval, null);
  const paseoSrc = fs.readFileSync(path.join(PLUGIN_DIR, 'lib', 'paseo.js'), 'utf8');
  assert.match(paseoSrc, /syncClaudeEnv:\s*true/);
});
