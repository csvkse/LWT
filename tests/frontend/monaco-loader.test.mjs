import assert from 'node:assert/strict';
import { test } from 'node:test';

const LOADER_MODULE = '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/monacoLoader.js';

// 每个用例用独立 query 重新导入模块，隔离 loaderPromise / monacoPromise / languagePromises 状态。
let fresh = 0;
function importFreshLoader() {
  return import(`${LOADER_MODULE}?fresh=${++fresh}`);
}

// 模拟浏览器环境：脚本注入 + AMD require + monaco 命名空间，不触碰真实 DOM。
function installFakeBrowser({ failLoader = false } = {}) {
  const requiredModules = [];
  const configured = [];
  const injected = [];
  const registered = [];
  const providers = [];

  const monaco = {
    languages: {
      getLanguages: () => registered.map((id) => ({ id })),
      register: ({ id }) => { registered.push(id); },
      setMonarchTokensProvider: (id, provider) => { providers.push({ id, provider }); },
      setLanguageConfiguration: () => {},
    },
  };

  function fakeRequire(ids, onLoad, onError) {
    requiredModules.push(ids);
    if (ids[0] === 'vs/editor/editor.main') {
      globalThis.monaco = monaco;
      onLoad(monaco);
      return;
    }
    if (ids[0].startsWith('vs/basic-languages/')) {
      onLoad({ language: { tokenizer: { root: [[/x/, 'keyword']] } }, conf: {} });
      return;
    }
    onError?.(new Error(`unexpected module ${ids[0]}`));
  }
  fakeRequire.config = (config) => configured.push(config);

  globalThis.document = {
    head: {
      appendChild(node) {
        injected.push(node);
        queueMicrotask(() => {
          if (failLoader) {
            node.dispatchEvent({ type: 'error' });
            return;
          }
          // AMD loader 注入完成：此后 require 才存在。
          globalThis.require = fakeRequire;
          node.dispatchEvent({ type: 'load' });
        });
      },
    },
    querySelector() { return null; },
    createElement(tag) {
      const handlers = {};
      return {
        tagName: tag,
        dataset: {},
        addEventListener(type, fn) { handlers[type] = fn; },
        dispatchEvent(event) { handlers[event.type]?.(); },
      };
    },
  };

  delete globalThis.require;
  delete globalThis.monaco;
  delete globalThis.MonacoEnvironment;

  return { requiredModules, configured, injected, registered, providers, monaco };
}

function resetGlobals() {
  delete globalThis.document;
  delete globalThis.require;
  delete globalThis.monaco;
  delete globalThis.MonacoEnvironment;
}

test('MONACO-LOAD-01: loadMonaco 注入一次 loader，并使用绝对 baseUrl 与中文 NLS', async () => {
  const state = installFakeBrowser();
  try {
    const { loadMonaco } = await importFreshLoader();
    const monaco = await loadMonaco();
    assert.ok(monaco, '必须返回 monaco 命名空间');
    assert.equal(state.injected.length, 1, 'loader 脚本只能注入一次');
    assert.match(state.injected[0].src, /\/vendor\/monaco\/vs\/loader\.js$/);

    const config = state.configured[0];
    assert.match(config.paths.vs, /^[a-z]+:\/\/.+\/vendor\/monaco\/vs$/, 'baseUrl 必须是绝对 URL');
    assert.equal(config['vs/nls'].availableLanguages['*'], 'zh-cn');
    assert.equal(config.catchError, true);

    assert.match(globalThis.MonacoEnvironment.getWorkerUrl(), /\/vendor\/monaco\/vs\/base\/worker\/workerMain\.js$/);
    assert.ok(state.requiredModules.some((ids) => ids[0] === 'vs/editor/editor.main'));
  } finally {
    resetGlobals();
  }
});

test('MONACO-LOAD-02: loadMonaco 幂等，重复调用不重复注入或配置', async () => {
  const state = installFakeBrowser();
  try {
    const { loadMonaco } = await importFreshLoader();
    const first = await loadMonaco();
    const second = await loadMonaco();
    assert.equal(first, second, '必须返回同一实例');
    assert.equal(state.injected.length, 1);
    assert.equal(state.configured.length, 1);
  } finally {
    resetGlobals();
  }
});

test('MONACO-LOAD-03: 语言分词器按需加载并按 ID 去重', async () => {
  const state = installFakeBrowser();
  try {
    const { loadMonaco, ensureLanguageRegistered } = await importFreshLoader();
    const monaco = await loadMonaco();
    await ensureLanguageRegistered(monaco, 'csharp');
    await ensureLanguageRegistered(monaco, 'csharp');
    const csharpLoads = state.requiredModules.filter((ids) => ids[0] === 'vs/basic-languages/csharp/csharp');
    assert.equal(csharpLoads.length, 1, '同一语言只能加载一次');
    assert.deepEqual(state.registered, ['csharp']);
    assert.equal(state.providers[0].id, 'csharp');
  } finally {
    resetGlobals();
  }
});

test('MONACO-LOAD-04: json 走内置 Monarch，不请求 monaco 的 json 语言服务', async () => {
  const state = installFakeBrowser();
  try {
    const { loadMonaco, ensureLanguageRegistered } = await importFreshLoader();
    const monaco = await loadMonaco();
    await ensureLanguageRegistered(monaco, 'json');
    assert.equal(
      state.requiredModules.some((ids) => ids[0].startsWith('vs/basic-languages/json')),
      false,
      'json 不得依赖缺失的 basic-languages/json',
    );
    assert.equal(state.providers[0].id, 'json');
    assert.ok(Array.isArray(state.providers[0].provider.tokenizer.root));
  } finally {
    resetGlobals();
  }
});

test('MONACO-LOAD-05: plaintext 与未知语言不发起加载也不注册', async () => {
  const state = installFakeBrowser();
  try {
    const { loadMonaco, ensureLanguageRegistered } = await importFreshLoader();
    const monaco = await loadMonaco();
    await ensureLanguageRegistered(monaco, 'plaintext');
    await ensureLanguageRegistered(monaco, 'unknown-lang');
    assert.equal(
      state.requiredModules.filter((ids) => ids[0].startsWith('vs/basic-languages/')).length,
      0,
    );
    assert.deepEqual(state.registered, []);
  } finally {
    resetGlobals();
  }
});

test('MONACO-LOAD-06: loader 失败时 loadMonaco 拒绝且可重试', async () => {
  installFakeBrowser({ failLoader: true });
  try {
    const { loadMonaco } = await importFreshLoader();
    await assert.rejects(() => loadMonaco(), /Monaco loader 加载失败/);
  } finally {
    resetGlobals();
  }

  const retryState = installFakeBrowser();
  try {
    // 失败后模块状态已清空，同一模块实例可再次初始化。
    const { loadMonaco } = await import(`${LOADER_MODULE}?fresh=${fresh}`);
    const monaco = await loadMonaco();
    assert.ok(monaco, '失败后必须能重新初始化');
    assert.equal(retryState.injected.length, 1);
  } finally {
    resetGlobals();
  }
});
