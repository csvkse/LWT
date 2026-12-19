'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const PLUGIN_DIR = path.resolve(__dirname, '..');
const configStore = require('../lib/config');
const docker = require('../lib/docker');
const bridge = require('../lib/bridge');

function mkVolume() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-remote-browser-'));
}

test('config defaults stay backward compatible and include fingerprint fields', () => {
  const dir = mkVolume();
  const previous = process.env.REMOTE_BROWSER_VOLUME_DIR;
  process.env.REMOTE_BROWSER_VOLUME_DIR = dir;
  try {
    const cfg = configStore.loadConfig();
    assert.equal(cfg.mode, 'managed');
    assert.equal(cfg.image, 'lwt-remote-browser:local');
    assert.equal(cfg.timezone, 'Asia/Shanghai');
    assert.equal(cfg.locale, 'zh_CN.UTF-8');
    assert.equal(cfg.screenGeometry, '1440x900x24');
    assert.equal(cfg.antiAutomationFlags, true);
    assert.equal(cfg.blockWebRtcLeak, true);
    assert.equal(cfg.upstreamProxyUrl, '');
    assert.equal(cfg.sessionPersistence, 'persistent');
    assert.equal(cfg.profileSubdir, '');
  } finally {
    if (previous === undefined) delete process.env.REMOTE_BROWSER_VOLUME_DIR;
    else process.env.REMOTE_BROWSER_VOLUME_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('config sanitizes new fields and rejects unsafe values', () => {
  const sanitized = configStore.sanitizeConfig({
    timezone: ' UTC ',
    locale: 'en_US.UTF-8',
    screenGeometry: 'bad',
    antiAutomationFlags: false,
    blockWebRtcLeak: false,
    upstreamProxyUrl: 'socks5://127.0.0.1:1080',
    sessionPersistence: 'ephemeral',
    profileSubdir: 'site_A-1'
  });
  assert.equal(sanitized.timezone, 'UTC');
  assert.equal(sanitized.screenGeometry, '1440x900x24');
  assert.equal(sanitized.antiAutomationFlags, false);
  assert.equal(sanitized.blockWebRtcLeak, false);
  assert.equal(sanitized.upstreamProxyUrl, 'socks5://127.0.0.1:1080');
  assert.equal(sanitized.sessionPersistence, 'ephemeral');
  assert.equal(sanitized.profileSubdir, 'site_A-1');

  const rejected = configStore.sanitizeConfig({
    upstreamProxyUrl: 'ftp://example.com/proxy',
    sessionPersistence: 'mem', // unknown mode falls back to persistent
    profileSubdir: '../../etc'
  });
  assert.equal(rejected.upstreamProxyUrl, '');
  assert.equal(rejected.sessionPersistence, 'persistent');
  assert.equal(rejected.profileSubdir, '');
});

test('plugin.json exposes every new optional config key with defaults', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'plugin.json'), 'utf8'));
  const props = manifest.configSchema.properties;
  const expected = {
    timezone: 'Asia/Shanghai',
    locale: 'zh_CN.UTF-8',
    screenGeometry: '1440x900x24',
    antiAutomationFlags: true,
    blockWebRtcLeak: true,
    upstreamProxyUrl: '',
    sessionPersistence: 'persistent',
    profileSubdir: ''
  };
  for (const [key, value] of Object.entries(expected)) {
    assert.ok(props[key], `missing configSchema property ${key}`);
    assert.deepEqual(props[key].default, value);
  }
  assert.deepEqual(props.sessionPersistence.enum, ['persistent', 'ephemeral']);
});

test('buildSidecarEnv emits fingerprint env and default flags', () => {
  const env = docker.buildSidecarEnv({}, { processEnv: {} });
  assert.ok(env.includes('TZ=Asia/Shanghai'));
  assert.ok(env.includes('LANG=zh_CN.UTF-8'));
  assert.ok(env.includes('SCREEN_GEOMETRY=1440x900x24'));
  assert.ok(env.includes('CHROME_ANTI_AUTOMATION=1'));
  assert.ok(env.includes('CHROME_BLOCK_WEBRTC_LEAK=1'));
  assert.ok(env.includes('CHROME_SESSION_PERSISTENCE=persistent'));
  assert.ok(!env.some((entry) => entry.startsWith('CHROME_PROFILE_SUBDIR=')));
  assert.ok(!env.some((entry) => entry.startsWith('HTTP_PROXY=')));
  assert.ok(env.includes('NO_PROXY=127.0.0.1,localhost,::1'));
});

test('buildSidecarEnv honors flag toggles, subdir and ephemeral mode', () => {
  const env = docker.buildSidecarEnv({
    antiAutomationFlags: false,
    blockWebRtcLeak: false,
    sessionPersistence: 'ephemeral',
    profileSubdir: '../escape'
  }, { processEnv: {} });
  assert.ok(env.includes('CHROME_ANTI_AUTOMATION=0'));
  assert.ok(env.includes('CHROME_BLOCK_WEBRTC_LEAK=0'));
  assert.ok(env.includes('CHROME_SESSION_PERSISTENCE=ephemeral'));
  assert.ok(!env.some((entry) => entry.startsWith('CHROME_PROFILE_SUBDIR=')));

  const persistent = docker.buildSidecarEnv({
    sessionPersistence: 'persistent',
    profileSubdir: 'site_1'
  }, { processEnv: {} });
  assert.ok(persistent.includes('CHROME_PROFILE_SUBDIR=site_1'));
});

test('upstreamProxyUrl is validated and injected with preserved NO_PROXY entries', () => {
  for (const url of ['http://proxy.example.com:8080', 'https://proxy.example.com', 'socks5://127.0.0.1:1080']) {
    const result = docker.validateUpstreamProxyUrl(url);
    assert.equal(result.ok, true, url);
    assert.equal(result.value, url);
  }
  for (const url of ['ftp://proxy.example.com', 'socks4://127.0.0.1:1080', 'http://proxy.example.com\nX: y', 'not a url']) {
    assert.equal(docker.validateUpstreamProxyUrl(url).ok, false, url);
  }

  const env = docker.buildSidecarEnv(
    { upstreamProxyUrl: 'socks5://127.0.0.1:1080' },
    { processEnv: { NO_PROXY: 'internal.example.com,localhost' } }
  );
  assert.ok(env.includes('HTTP_PROXY=socks5://127.0.0.1:1080'));
  assert.ok(env.includes('http_proxy=socks5://127.0.0.1:1080'));
  assert.ok(env.includes('HTTPS_PROXY=socks5://127.0.0.1:1080'));
  assert.ok(env.includes('https_proxy=socks5://127.0.0.1:1080'));
  const noProxy = env.find((entry) => entry.startsWith('NO_PROXY='));
  assert.equal(noProxy, 'NO_PROXY=internal.example.com,localhost,127.0.0.1,::1');

  const invalidInjected = docker.buildSidecarEnv(
    { upstreamProxyUrl: 'ftp://bad.example.com' },
    { processEnv: {} }
  );
  assert.ok(!invalidInjected.some((entry) => entry.startsWith('HTTP_PROXY=')));
});

test('persistent vs ephemeral profile directory resolution', () => {
  assert.equal(docker.resolveProfileDataDir({ sessionPersistence: 'ephemeral', profileSubdir: 'site_1' }), '/tmp/lwt-ephemeral-profile');
  assert.equal(docker.resolveProfileDataDir({ sessionPersistence: 'persistent', profileSubdir: 'site_1' }), '/data/agent-profile/profiles/site_1');
  assert.equal(docker.resolveProfileDataDir({ sessionPersistence: 'persistent', profileSubdir: '../bad' }), '/data/agent-profile');
});

test('entrypoint.sh implements ephemeral cleanup, subdir guard and fingerprint flags', () => {
  const script = fs.readFileSync(path.join(PLUGIN_DIR, 'docker', 'entrypoint.sh'), 'utf8');
  assert.match(script, /CHROME_SESSION_PERSISTENCE:=persistent/);
  assert.match(script, /\/tmp\/lwt-ephemeral-profile/);
  assert.match(script, /profiles\/\$\{CHROME_PROFILE_SUBDIR\}/);
  assert.match(script, /rm -rf "\$EPHEMERAL_PROFILE_DIR"/);
  assert.match(script, /--disable-blink-features=AutomationControlled/);
  assert.match(script, /--force-webrtc-ip-handling-policy=disable_non_proxied_udp/);
  assert.match(script, /export TZ LANG/);
});

test('container payload passes through fingerprint and persistence env', () => {
  const built = docker.buildSidecarContainerConfig({
    containerName: 'lwt-browser-test',
    profileVolume: 'lwt-browser-test-profile',
    timezone: 'Europe/Berlin',
    locale: 'de_DE.UTF-8',
    screenGeometry: '1280x720x24',
    antiAutomationFlags: true,
    blockWebRtcLeak: true,
    upstreamProxyUrl: 'http://proxy.example.com:3128',
    sessionPersistence: 'persistent',
    profileSubdir: 'site_a'
  }, { networkMode: 'host' }, { processEnv: {} });
  const env = built.payload.Env;
  assert.ok(env.includes('TZ=Europe/Berlin'));
  assert.ok(env.includes('LANG=de_DE.UTF-8'));
  assert.ok(env.includes('SCREEN_GEOMETRY=1280x720x24'));
  assert.ok(env.includes('CHROME_PROFILE_SUBDIR=site_a'));
  assert.ok(env.includes('HTTP_PROXY=http://proxy.example.com:3128'));
  assert.deepEqual(built.payload.HostConfig.Binds, ['lwt-browser-test-profile:/data/agent-profile']);
});

test('profile subdir validation rejects traversal and unsafe identifiers', () => {
  for (const bad of ['', '.', '..', '../etc', 'a/b', 'a\\b', 'x..y', '.hidden', 'a b', 'a\nb', 'x'.repeat(65)]) {
    assert.equal(configStore.isSafeProfileSubdir(bad), false, JSON.stringify(bad));
  }
  for (const good of ['site_a', 'site-1', 'A1.b']) {
    assert.equal(configStore.isSafeProfileSubdir(good), true, good);
  }
});

test('removeProfileSubdir rejects path traversal before talking to Docker', async () => {
  let calls = 0;
  const manager = new docker.SidecarManager({
    config: { containerName: 'c1' },
    request: async () => {
      calls += 1;
      return { statusCode: 200, json: {} };
    }
  });
  await assert.rejects(
    () => manager.removeProfileSubdir('../escape', { containerName: 'c1' }),
    (err) => err.status === 400
  );
  assert.equal(calls, 0);
});

test('removeProfileSubdir deletes only the validated profiles/<subdir> path', async () => {
  const seen = [];
  const manager = new docker.SidecarManager({
    config: { containerName: 'c1', image: 'img' },
    request: async (method, apiPath, body) => {
      seen.push({ method, apiPath, body });
      if (method === 'GET' && apiPath === '/containers/c1/json') {
        return { statusCode: 200, json: { State: { Running: true } } };
      }
      if (method === 'POST' && apiPath === '/containers/c1/exec') {
        return { statusCode: 201, json: { Id: 'exec1' } };
      }
      if (method === 'POST' && apiPath === '/exec/exec1/start') {
        return { statusCode: 200, json: {} };
      }
      if (method === 'GET' && apiPath === '/exec/exec1/json') {
        return { statusCode: 200, json: { Running: false, ExitCode: 0 } };
      }
      return { statusCode: 404, json: { message: 'not found' } };
    }
  });
  const result = await manager.removeProfileSubdir('site_1', { containerName: 'c1', image: 'img' });
  assert.equal(result.ok, true);
  assert.equal(result.path, '/data/agent-profile/profiles/site_1');
  const execCall = seen.find((call) => call.apiPath === '/containers/c1/exec');
  assert.deepEqual(execCall.body.Cmd, ['rm', '-rf', '--', '/data/agent-profile/profiles/site_1']);
});

test('bridge /open helpers validate URLs, overrides and profile query', () => {
  assert.equal(bridge.validateTargetUrl('https://example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.equal(bridge.validateTargetUrl('http://127.0.0.1:8080/'), 'http://127.0.0.1:8080/');
  for (const bad of ['', 'file:///etc/passwd', 'javascript:alert(1)', 'https://example.com\nx', null, 42]) {
    assert.equal(bridge.validateTargetUrl(bad), null, String(bad));
  }

  const base = configStore.sanitizeConfig({});
  const merged = bridge.applyOpenOverrides(base, {
    persistence: 'ephemeral',
    profileSubdir: 'site_1',
    fingerprint: {
      timezone: 'America/New_York',
      locale: 'en_US.UTF-8',
      screenGeometry: '1920x1080x24',
      antiAutomationFlags: false,
      blockWebRtcLeak: false,
      upstreamProxyUrl: 'http://proxy.example.com:8080'
    }
  });
  assert.equal(merged.sessionPersistence, 'ephemeral');
  assert.equal(merged.profileSubdir, 'site_1');
  assert.equal(merged.timezone, 'America/New_York');
  assert.equal(merged.screenGeometry, '1920x1080x24');
  assert.equal(merged.antiAutomationFlags, false);
  assert.equal(merged.blockWebRtcLeak, false);
  assert.equal(merged.upstreamProxyUrl, 'http://proxy.example.com:8080');

  assert.throws(() => bridge.applyOpenOverrides(base, { profileSubdir: '../x' }), (err) => err.status === 400);
  assert.throws(() => bridge.applyOpenOverrides(base, { persistence: 'unknown' }), (err) => err.status === 400);
  assert.throws(
    () => bridge.applyOpenOverrides(base, { fingerprint: { upstreamProxyUrl: 'ftp://bad' } }),
    (err) => err.status === 400
  );

  assert.equal(bridge.parseProfileSubdirQuery('/profile?subdir=site_1'), 'site_1');
  assert.equal(bridge.parseProfileSubdirQuery('/profile'), null);
});

test('openViaCdp calls loopback /json/new and returns target id', async () => {
  const requests = [];
  let attempt = 0;
  const server = http.createServer((req, res) => {
    attempt += 1;
    requests.push({ method: req.method, url: req.url });
    if (attempt === 1) {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'use GET' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'TARGET123', url: 'https://example.com/' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const target = await bridge.openViaCdp(port, 'https://example.com/a?b=1');
    assert.equal(target.id, 'TARGET123');
    assert.equal(requests.length, 2);
    assert.equal(requests[0].method, 'PUT');
    assert.equal(requests[0].url, `/json/new?${encodeURIComponent('https://example.com/a?b=1')}`);
    assert.equal(requests[1].method, 'GET');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('entrypoint clears stale Chromium Singleton* locks and uses basic password store', () => {
  const fs = require('node:fs');
  const entrypoint = fs.readFileSync(path.join(PLUGIN_DIR, 'docker', 'entrypoint.sh'), 'utf8');
  assert.ok(entrypoint.includes('clean_stale_singleton_locks'));
  assert.ok(entrypoint.includes('SingletonLock'));
  assert.ok(entrypoint.includes('SingletonSocket'));
  assert.ok(entrypoint.includes('SingletonCookie'));
  assert.ok(entrypoint.includes('--password-store=basic'));
});

test('SidecarManager.restart clears stale Chromium locks via docker exec before restarting', async () => {
  const calls = [];
  const mgr = new docker.SidecarManager({ probeCdp: async () => true });
  mgr._docker = async (method, reqPath, body) => {
    calls.push({ method, reqPath, body });
    if (method === 'GET' && reqPath.includes('/containers/lwt-browser-')) {
      return { statusCode: 200, body: JSON.stringify({ State: { Running: true } }) };
    }
    if (method === 'POST' && reqPath.endsWith('/exec')) {
      return { statusCode: 201, body: JSON.stringify({ Id: 'exec-lock' }) };
    }
    if (method === 'POST' && reqPath.includes('/exec/exec-lock/start')) {
      return { statusCode: 200, body: '' };
    }
    if (method === 'GET' && reqPath.includes('/exec/exec-lock/json')) {
      return { statusCode: 200, body: JSON.stringify({ Running: false, ExitCode: 0 }) };
    }
    return { statusCode: 204, body: '' };
  };
  await mgr.restart({ mode: 'managed' });
  const execCall = calls.find((c) => c.method === 'POST' && c.reqPath.endsWith('/exec'));
  assert.ok(execCall, 'expected docker exec to clear stale locks');
  assert.ok(execCall.body.Cmd.join(' ').includes('SingletonLock'));
  assert.ok(calls.some((c) => c.method === 'POST' && c.reqPath.includes('/restart')));
});
