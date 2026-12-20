import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { test } from 'node:test';
import * as config from '../../src/LinuxWebTool.WebHost/wwwroot/app/config.js';

function syntheticModule(name, values, context) {
  return new vm.SyntheticModule(Object.keys(values), function () {
    for (const [key, value] of Object.entries(values)) this.setExport(key, value);
  }, { context, identifier: name });
}

async function loadClient(fetchImpl) {
  const context = vm.createContext({
    fetch: fetchImpl, AbortController, TextDecoder, URLSearchParams, setTimeout, clearTimeout,
    localStorage: { getItem: () => 'admin-token', removeItem() {}, setItem() {} },
    window: { location: { hash: '#/nodes' } },
  });
  const source = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/api/client.js', import.meta.url), 'utf8');
  const module = new vm.SourceTextModule(source, { context });
  await module.link(specifier => {
    if (specifier.endsWith('config.js')) return syntheticModule('config', {
      API_BASE: '/api', LS_KEYS: { token: 'token', user: 'user' },
      getActiveNodeRoute: () => config.getActiveNodeRoute(), resolveRequestPath: config.resolveRequestPath,
    }, context);
    if (specifier.endsWith('auth.js')) return syntheticModule('auth', { auth: { token: 'admin-token' } }, context);
    if (specifier.endsWith('requestErrors.js')) return syntheticModule('errors', {
      describeApiError: (_data, status) => `error ${status}`, describeRemoteProxyFailure: () => '',
      isNodeMissingResponse: () => false, localizeErrorPayload: data => data,
    }, context);
    if (specifier.endsWith('requestUrl.js')) return syntheticModule('requestUrl', {
      buildUrl: (url) => url, isProxiedRequest: () => false,
    }, context);
    if (specifier.endsWith('terminalLocation.js')) return syntheticModule('terminalLocation', {
      normalizeTerminalTarget: (v) => String(v || ''),
      sanitizeRestoredTerminalDirectory: (v) => String(v || ''),
    }, context);
    return syntheticModule('toast', { toast: { error() {} } }, context);
  });
  await module.evaluate();
  return module.namespace;
}

test('SETTINGS-SSE-01: streamPost parses SSE event/data frames and always targets the local host', async () => {
  const requests = [];
  const chunks = [
    'event: stage\ndata: {"stage":"udp"}\n\n',
    'event: discovered\ndata: {"nodeId":"n1"}\n\n',
  ];
  const client = await loadClient(async (url, options) => {
    requests.push({ url, options });
    let index = 0;
    return { ok: true, status: 200, body: { getReader: () => ({ read: async () => index < chunks.length
      ? { value: new TextEncoder().encode(chunks[index++]), done: false }
      : { value: undefined, done: true }, releaseLock() {} }) }, headers: { get: () => null } };
  });
  config.setActiveNodeRoute({ id: 'remote-1', endpoint: 'http://remote', mode: 'agent' });
  const events = [];
  try {
    const result = await client.streamPost('/api/Nodes/scan/stream', { ports: [5271] }, { onEvent: (type, data) => events.push([type, data]) });
    assert.equal(result.ok, true);
    assert.equal(requests[0].url, '/api/Nodes/scan/stream');
    assert.equal(requests[0].options.headers.Authorization, 'Bearer admin-token');
    assert.deepEqual(events.map(([type]) => type), ['stage', 'discovered']);
    assert.equal(JSON.stringify(events[0][1]), JSON.stringify({ stage: 'udp' }));
  } finally { config.setActiveNodeRoute(null); }
});

test('SETTINGS-SSE-02: settings route, navigation and five panel modules are wired', async () => {
  const root = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/', import.meta.url);
  const [router, nav, view, agent, update, security, general, shortcuts] = await Promise.all([
    'router/index.js', 'utils/navGroups.js', 'views/SettingsView.js', 'components/settings/SettingsAgentTab.js',
    'components/system/SelfUpdateCard.js', 'components/settings/SettingsSecurityTab.js',
    'components/settings/SettingsGeneralTab.js', 'components/settings/SettingsShortcutsTab.js',
  ].map(path => readFile(new URL(path, root), 'utf8')));
  assert.match(router, /path: '\/settings'.*name: 'settings'.*SettingsView\.js/);
  assert.match(nav, /path: '\/settings', label: '系统设置'/);
  assert.match(nav, /'\/settings'/);
  for (const source of [agent, update, security, general, shortcuts]) assert.match(source, /export default defineComponent/);
  assert.match(view, /agent[\s\S]*update[\s\S]*security[\s\S]*general[\s\S]*shortcuts/);
  assert.doesNotMatch(view, /data-settings-quick=/);
  assert.match(security, /return\s*\{[^}]*\brouter\b[^}]*\}/);
});
