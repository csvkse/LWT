import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { computed, defineComponent, markRaw, nextTick, ref, watch } from '../../src/LinuxWebTool.WebHost/wwwroot/app/vendor/vue.esm-browser.prod.js';

test('workbench waits for Paseo content after iframe load and resets on reload', async () => {
  const timers = new Map();
  let timerId = 0;
  let observer;
  let mount;
  let unmount;
  const context = vm.createContext({
    URL,
    window: {
      location: new URL('http://localhost/app/#/workbench/paseo'),
      addEventListener() {},
      removeEventListener() {}
    },
    setTimeout(callback) {
      timers.set(++timerId, callback);
      return timerId;
    },
    clearTimeout: id => timers.delete(id),
    MutationObserver: class {
      constructor(callback) { this.callback = callback; }
      observe(root) { observer = { root, callback: this.callback }; }
      disconnect() { observer = undefined; }
    }
  });
  const modules = {
    vue: {
      computed, defineComponent, ref, watch,
      onMounted: callback => { mount = callback; },
      onBeforeUnmount: callback => { unmount = callback; }
    },
    'vue-router': { useRoute: () => ({ params: { id: 'paseo' } }), useRouter: () => ({}) },
    '../api/client.js': { http: async () => ({ ok: true, data: { id: 'paseo' } }) },
    '../config.js': { API: { plugins: { item: id => id } } },
    '../utils/pluginUrlResolver.js': {
      PluginUrlResolver: { hasWebview: () => true, getWebviewUrl: () => '/plugins/paseo/web/' }
    },
    '../store/auth.js': { auth: {} },
    '../store/toast.js': { toast: {} },
    '../utils/workbenchEnhancer.js': { applyWorkbenchEnhancers: async () => ({}) },
    '../composables/useFloatingDrag.js': { useFloatingDrag: () => ({}) },
    '../composables/usePluginIframeBridge.js': { usePluginIframeBridge: () => ({ postPluginEnv() {} }) }
  };
  const source = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/views/WorkbenchView.js', import.meta.url);
  const module = new vm.SourceTextModule(await readFile(source, 'utf8'), { context });
  await module.link(specifier => {
    const exports = modules[specifier] ?? { default: {} };
    return new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
    }, { context });
  });
  await module.evaluate();
  const state = module.namespace.default.setup();
  await mount();
  await nextTick();
  assert.equal(state.iframeLoading.value, true);

  const root = { innerText: '' };
  const frame = markRaw({ contentDocument: { getElementById: id => id === 'root' ? root : null } });
  state.iframeRef.value = frame;
  state.handleIframeLoad({ currentTarget: frame });
  assert.equal(state.iframeLoading.value, true);
  assert.equal(observer.root, root);
  root.innerText = 'Workspaces';
  observer.callback();
  assert.equal(state.iframeLoading.value, false);
  assert.equal(timers.size, 0);

  state.handleReload();
  await nextTick();
  assert.equal(state.iframeLoading.value, true);
  timers.values().next().value();
  assert.equal(state.iframeLoading.value, false);
  assert.match(state.iframeLoadError.value, /超时/);
  state.handleReload();
  await nextTick();
  assert.equal(state.iframeLoading.value, true);
  assert.equal(state.iframeLoadError.value, '');
  unmount();
  assert.equal(timers.size, 0);
});
