import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const appRoot = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/', import.meta.url);

function syntheticModule(name, values, context) {
  return new vm.SyntheticModule(Object.keys(values), function () {
    for (const [key, value] of Object.entries(values)) this.setExport(key, value);
  }, { identifier: name, context });
}

function makeStorage(initial = {}) {
  const data = new Map(Object.entries(initial).map(([key, value]) => [key, JSON.stringify(value)]));
  return {
    data,
    readEnhancerPrefs(key) {
      if (!data.has(key)) return null;
      return JSON.parse(data.get(key));
    },
    writeEnhancerPrefs(key, value) {
      data.set(key, JSON.stringify(value));
      return true;
    },
  };
}

async function loadEnhancer({ httpImpl, storage }) {
  const context = vm.createContext({ console, setTimeout, clearTimeout });
  const configModule = syntheticModule('config', {
    API: {
      plugins: {
        asset: (id, file) => `/api/Plugins/${id}/Assets/${file}`,
        workbenchPreference: (id) => `/Plugins/${id}/WorkbenchPreference`,
      },
    },
  }, context);
  const clientModule = syntheticModule('client', {
    http: httpImpl,
    readEnhancerPrefs: storage.readEnhancerPrefs,
    writeEnhancerPrefs: storage.writeEnhancerPrefs,
    fetchTextAsset: async () => '',
  }, context);

  const sources = {
    'workbenchColorMath.js': await readFile(new URL('utils/workbenchColorMath.js', appRoot), 'utf8'),
    'workbenchColor.js': await readFile(new URL('utils/workbenchColor.js', appRoot), 'utf8'),
    'workbenchPrefsModel.js': await readFile(new URL('utils/workbenchPrefsModel.js', appRoot), 'utf8'),
    'workbenchRemotePrefs.js': await readFile(new URL('utils/workbenchRemotePrefs.js', appRoot), 'utf8'),
    'workbenchEnhancer.js': await readFile(new URL('utils/workbenchEnhancer.js', appRoot), 'utf8'),
  };
  const modules = new Map();
  for (const [name, source] of Object.entries(sources)) {
    modules.set(name, new vm.SourceTextModule(source, { context, identifier: name }));
  }
  const resolve = (specifier, from) => {
    if (specifier === '../config.js') return configModule;
    if (specifier === '../api/client.js') return clientModule;
    if (specifier.startsWith('./')) {
      const target = modules.get(specifier.slice(2));
      if (target) return target;
    }
    throw new Error(`unexpected ${from} import ${specifier}`);
  };
  for (const [name, module] of modules) {
    await module.link((specifier) => resolve(specifier, name));
  }
  for (const module of modules.values()) await module.evaluate();
  return { enhancer: modules.get('workbenchEnhancer.js').namespace, context };
}

test('PREF-01: 本地既有偏好首次同步自动迁移上传后端并保留本地状态', async () => {
  const storage = makeStorage({
    lwt_workbench_enhancer_v1: {
      perPluginWorkbench: { 'p1': { colorPreset: 'cyber', scrollbar: 'lwt-dark' } },
      workbenchProfiles: [],
      activeGlobalWorkbenchProfileId: 'auto',
    },
  });
  const puts = [];
  const { enhancer } = await loadEnhancer({
    storage,
    httpImpl: async (url, options) => {
      if (options?.method === 'PUT') {
        puts.push({ url, body: options.body });
        return { ok: true, data: {} };
      }
      return { ok: true, data: { configJson: '' } };
    },
  });
  const prefs = await enhancer.syncPluginWorkbenchPrefs('p1');
  assert.equal(puts.length, 1, '本地历史偏好应上传迁移');
  const payload = JSON.parse(puts[0].body.configJson);
  assert.equal(payload.colorPreset, 'cyber');
  assert.equal(payload.scrollbar, 'lwt-dark');
  assert.equal(prefs.perPluginWorkbench.p1.colorPreset, 'cyber');
  assert.equal(enhancer.readPluginColorPreset('p1'), 'cyber');
});

test('PREF-02: 远端偏好存在时覆盖本地并支持按插件维度读取', async () => {
  const storage = makeStorage();
  const { enhancer } = await loadEnhancer({
    storage,
    httpImpl: async (url) => {
      if (url.includes('/p1/')) {
        return {
          ok: true,
          data: { configJson: JSON.stringify({ colorPreset: 'amber', enhancers: ['layout:compact'] }) },
        };
      }
      return { ok: true, data: { configJson: '' } };
    },
  });
  const prefs = await enhancer.syncPluginWorkbenchPrefs('p1');
  assert.equal(prefs.perPluginWorkbench.p1.colorPreset, 'amber');
  assert.equal([...prefs.perPluginWorkbench.p1.enhancers].join(','), 'layout:compact');
  assert.equal(enhancer.readPluginColorPreset('p1'), 'amber');
  assert.equal(enhancer.readPluginColorPreset('p2'), 'follow');
});

test('PREF-03: 断网时本地写入立即可用并保留待同步补丁，恢复后补推成功', async () => {
  const storage = makeStorage({
    lwt_workbench_enhancer_v1: {
      perPluginWorkbench: { p1: { colorPreset: 'cyber' } },
      workbenchProfiles: [],
      activeGlobalWorkbenchProfileId: 'auto',
    },
  });
  let online = false;
  const puts = [];
  const { enhancer } = await loadEnhancer({
    storage,
    httpImpl: async (url, options) => {
      if (options?.method === 'PUT') {
        if (!online) return { ok: false };
        puts.push(options.body.configJson);
        return { ok: true, data: {} };
      }
      return online ? { ok: true, data: { configJson: '' } } : { ok: false };
    },
  });

  const offlinePrefs = await enhancer.syncPluginWorkbenchPrefs('p1');
  assert.equal(offlinePrefs.perPluginWorkbench.p1.colorPreset, 'cyber', '断网保留本地偏好');

  enhancer.setPluginWorkbenchPref('p1', { colorPreset: 'midnight' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(enhancer.readPluginColorPreset('p1'), 'midnight');
  const pending = JSON.parse(storage.data.get('lwt_workbench_enhancer_sync_v1'));
  assert.equal(pending.p1.colorPreset, 'midnight', '失败的远端写入应保留待同步补丁');

  online = true;
  await enhancer.syncPluginWorkbenchPrefs('p1');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(puts.length, 1);
  assert.equal(JSON.parse(puts[0]).colorPreset, 'midnight');
  assert.deepEqual(JSON.parse(storage.data.get('lwt_workbench_enhancer_sync_v1')), {});
  assert.equal(enhancer.readPluginColorPreset('p1'), 'midnight');
});

test('PREF-04: 无效色彩预设被归一化为默认跟随', async () => {
  const storage = makeStorage();
  const { enhancer } = await loadEnhancer({
    storage,
    httpImpl: async () => ({ ok: true, data: { configJson: '' } }),
  });
  enhancer.setPluginWorkbenchPref('p1', { colorPreset: 'not-a-preset' });
  assert.equal(enhancer.readPluginColorPreset('p1'), 'follow');
});
