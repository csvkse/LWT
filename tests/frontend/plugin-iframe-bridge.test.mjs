import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';

const ORIGIN = 'http://10.126.1.70:5271';
const BRIDGE_PATH = '../../src/LinuxWebTool.WebHost/wwwroot/app/composables/usePluginIframeBridge.js';

function createWindow() {
  return {
    location: {
      origin: ORIGIN,
      href: `${ORIGIN}/app/`,
      hostname: '10.126.1.70',
    },
    addEventListener() {},
    removeEventListener() {},
  };
}

function createRef(value) {
  return { value };
}

async function loadBridgeModule(win = createWindow()) {
  const source = await readFile(new URL(BRIDGE_PATH, import.meta.url), 'utf8');
  const context = vm.createContext({ window: win, URL });
  const vue = new vm.SyntheticModule(
    ['onBeforeUnmount', 'onMounted'],
    function () {
      this.setExport('onBeforeUnmount', () => {});
      this.setExport('onMounted', () => {});
    },
    { identifier: 'vue', context },
  );
  const module = new vm.SourceTextModule(source, { context });
  await module.link((specifier) => {
    if (specifier === 'vue') return vue;
    throw new Error(`unexpected import ${specifier}`);
  });
  await module.evaluate();
  return { namespace: module.namespace, window: win };
}

test('IFRAME-SEC-01: 同源 iframe 投递 token 时 targetOrigin 严格等于 window.location.origin', async () => {
  const { namespace } = await loadBridgeModule();
  const posts = [];
  const iframe = {
    src: `${ORIGIN}/api/plugins/dsh/web/`,
    contentWindow: {
      postMessage(message, targetOrigin) {
        posts.push({ message, targetOrigin });
      },
    },
  };

  const sent = namespace.postPluginEnvToFrame(iframe, { id: 'dsh', allocatedPort: 18080 }, 'admin-token');
  assert.equal(sent, true);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].targetOrigin, ORIGIN);
  assert.notEqual(posts[0].targetOrigin, '*');
  assert.equal(posts[0].message.type, 'LWT_PLUGIN_ENV');
  assert.equal(posts[0].message.token, 'admin-token');
});

test('IFRAME-SEC-02: 同源相对路径 iframe 仍按 window.location.origin 投递', async () => {
  const { namespace } = await loadBridgeModule();
  const posts = [];
  const iframe = {
    src: '/api/plugins/web-vscode/web/',
    contentWindow: {
      postMessage(message, targetOrigin) {
        posts.push({ message, targetOrigin });
      },
    },
  };

  assert.equal(namespace.postPluginEnvToFrame(iframe, { id: 'web-vscode' }, 'same-origin-token'), true);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].targetOrigin, ORIGIN);
});

test('IFRAME-SEC-03: 跨源 iframe 禁止收到管理员 token', async () => {
  const { namespace } = await loadBridgeModule();
  let called = false;
  const iframe = {
    src: 'https://evil.example/frame',
    contentWindow: {
      postMessage() {
        called = true;
      },
    },
  };

  const sent = namespace.postPluginEnvToFrame(iframe, { id: 'dsh' }, 'admin-token');
  assert.equal(sent, false);
  assert.equal(called, false);
});

test('IFRAME-SEC-04: 跨源 postMessage 的 LWT_OPEN_WORKBENCH / LWT_NAVIGATE 被拒绝', async () => {
  const { namespace } = await loadBridgeModule();
  const iframeWindow = {};
  const opened = [];
  const navigated = [];
  const bridge = namespace.usePluginIframeBridge({
    iframeRef: createRef({ src: `${ORIGIN}/api/plugins/dsh/web/`, contentWindow: iframeWindow }),
    pluginRef: createRef({ id: 'dsh' }),
    isActiveRef: createRef(true),
    onOpenWorkbench: (payload) => opened.push(payload),
    onNavigate: (payload) => navigated.push(payload),
  });

  bridge.handleMessage({
    source: iframeWindow,
    origin: 'https://evil.example',
    data: { type: 'LWT_OPEN_WORKBENCH', url: 'https://evil.example/phish' },
  });
  bridge.handleMessage({
    source: iframeWindow,
    origin: 'https://evil.example',
    data: { type: 'LWT_NAVIGATE', path: '/system' },
  });
  bridge.handleMessage({
    source: iframeWindow,
    origin: 'null',
    data: { type: 'LWT_NAVIGATE', path: '/terminal' },
  });

  assert.equal(opened.length, 0);
  assert.equal(navigated.length, 0);
});

test('IFRAME-SEC-05: 同源 postMessage 正常触发回调', async () => {
  const { namespace } = await loadBridgeModule();
  const iframeWindow = {};
  const opened = [];
  const navigated = [];
  const bridge = namespace.usePluginIframeBridge({
    iframeRef: createRef({ src: `${ORIGIN}/api/plugins/paseo/web/`, contentWindow: iframeWindow }),
    pluginRef: createRef({ id: 'paseo' }),
    isActiveRef: createRef(true),
    onOpenWorkbench: (payload) => opened.push(payload),
    onNavigate: (payload) => navigated.push(payload),
  });

  bridge.handleMessage({
    source: iframeWindow,
    origin: ORIGIN,
    data: { type: 'LWT_OPEN_WORKBENCH', url: `${ORIGIN}/workbench`, title: 'Paseo', auto: true },
  });
  bridge.handleMessage({
    source: iframeWindow,
    origin: ORIGIN,
    data: { type: 'LWT_NAVIGATE', path: '/plugins', query: { id: 'paseo' } },
  });

  assert.equal(opened.length, 1);
  assert.equal(opened[0].url, `${ORIGIN}/workbench`);
  assert.equal(opened[0].title, 'Paseo');
  assert.equal(opened[0].auto, true);
  assert.equal(navigated.length, 1);
  assert.equal(navigated[0].path, '/plugins');
  assert.equal(navigated[0].query.id, 'paseo');
});
