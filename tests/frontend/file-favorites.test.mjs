import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { test } from 'node:test';

const appBase = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/', import.meta.url);
const favoritesUrl = new URL('store/fileFavorites.js', appBase);
const filePathsUrl = new URL('utils/filePaths.js', appBase);

const plain = (value) => JSON.parse(JSON.stringify(value));

async function loadModule() {
  const storage = new Map();
  const calls = [];
  let httpHandler = async () => ({ ok: false, status: 0, data: null, message: 'offline' });
  const context = vm.createContext({});
  const filePaths = new vm.SourceTextModule(await readFile(filePathsUrl, 'utf8'), { context });
  await filePaths.link(() => { throw new Error('filePaths has no dependencies'); });
  await filePaths.evaluate();

  const clientMock = {
    readUiStorage(key, fallback = null) {
      if (!storage.has(key)) return fallback;
      try {
        return JSON.parse(storage.get(key));
      } catch {
        return fallback;
      }
    },
    writeUiStorage(key, value) {
      storage.set(key, JSON.stringify(value));
      return true;
    },
    async http(url, options = {}) {
      calls.push({ url, method: options.method || 'GET', body: options.body });
      return httpHandler(url, options);
    },
  };

  const configMock = {
    API: {
      files: {
        favorites: '/Files/Favorites',
      },
    },
  };

  const favorites = new vm.SourceTextModule(await readFile(favoritesUrl, 'utf8'), { context });
  await favorites.link((specifier) => {
    if (specifier === '../api/client.js') {
      return new vm.SyntheticModule(Object.keys(clientMock), function () {
        for (const [name, value] of Object.entries(clientMock)) this.setExport(name, value);
      }, { context });
    }
    if (specifier === '../config.js') {
      return new vm.SyntheticModule(Object.keys(configMock), function () {
        for (const [name, value] of Object.entries(configMock)) this.setExport(name, value);
      }, { context });
    }
    if (specifier === '../utils/filePaths.js') {
      return filePaths;
    }
    throw new Error(`Unexpected dependency: ${specifier}`);
  });
  await favorites.evaluate();
  return {
    ns: favorites.namespace,
    storage,
    calls,
    setHttp: (handler) => { httpHandler = handler; },
  };
}

test('FAV-01: 路径规范化统一斜杠、去除尾斜杠并保留根路径', async () => {
  const { ns } = await loadModule();
  assert.equal(ns.normalizeFavoritePath('/var/log/'), '/var/log');
  assert.equal(ns.normalizeFavoritePath('  /var///log// '), '/var/log');
  assert.equal(ns.normalizeFavoritePath('\\etc\\nginx\\'), '/etc/nginx');
  assert.equal(ns.normalizeFavoritePath('/'), '/');
  assert.equal(ns.normalizeFavoritePath('C:\\Users\\admin\\'), 'C:/Users/admin');
  assert.equal(ns.normalizeFavoritePath('C:/'), 'C:/');
  assert.equal(ns.normalizeFavoritePath(''), '');
  assert.equal(ns.normalizeFavoritePath(null), '');
});

test('FAV-02: 默认别名取末级目录名', async () => {
  const { ns } = await loadModule();
  assert.equal(ns.defaultAliasForPath('/var/log/'), 'log');
  assert.equal(ns.defaultAliasForPath('/'), '/');
  assert.equal(ns.defaultAliasForPath('C:/'), 'C:/');
  assert.equal(ns.defaultAliasForPath('/data/projects/lwt'), 'lwt');
});

test('FAV-03: 添加收藏自动规范化并去重，支持自定义别名', async () => {
  const { ns } = await loadModule();
  let list = ns.addFavorite([], '/var/log/');
  assert.deepEqual(plain(list), [{ path: '/var/log', alias: 'log' }]);
  list = ns.addFavorite(list, '/var/log');
  assert.equal(list.length, 1, '重复路径不应重复添加');
  list = ns.addFavorite(list, '/var/log', '系统日志');
  assert.equal(list.length, 1);
  assert.equal(list[0].alias, '系统日志');
  list = ns.addFavorite(list, '/etc/nginx', 'Nginx 配置');
  assert.equal(list.length, 2);
  assert.equal(ns.isFavoritePath(list, '/etc/nginx/'), true);
  assert.equal(ns.isFavoritePath(list, '/etc'), false);
});

test('FAV-04: 切换收藏、移除与编辑别名', async () => {
  const { ns } = await loadModule();
  let list = ns.toggleFavorite([], '/srv/data/');
  assert.equal(list.length, 1);
  list = ns.toggleFavorite(list, '/srv/data');
  assert.equal(list.length, 0);

  list = ns.addFavorite([], '/srv/data', '数据目录');
  list = ns.renameFavorite(list, '/srv/data/', '业务数据');
  assert.equal(list[0].alias, '业务数据');
  list = ns.renameFavorite(list, '/srv/data', '   ');
  assert.equal(list[0].alias, 'data', '空别名回退默认名称');
  list = ns.renameFavorite(list, '/not/exist', 'x');
  assert.equal(list.length, 1);

  list = ns.removeFavorite(list, '/srv/data/');
  assert.equal(list.length, 0);
});

test('FAV-05: 顺序调整、置顶与重排序', async () => {
  const { ns } = await loadModule();
  let list = [];
  for (const p of ['/a', '/b', '/c']) list = ns.addFavorite(list, p);
  assert.deepEqual(plain(list.map((i) => i.path)), ['/a', '/b', '/c']);

  list = ns.moveFavorite(list, '/c', -1);
  assert.deepEqual(plain(list.map((i) => i.path)), ['/a', '/c', '/b']);
  assert.deepEqual(plain(ns.moveFavorite(list, '/a', -1)), plain(list), '越界上移应保持不变');
  assert.deepEqual(plain(ns.moveFavorite(list, '/b', 1)), plain(list), '越界下移应保持不变');

  list = ns.pinFavorite(list, '/b');
  assert.deepEqual(plain(list.map((i) => i.path)), ['/b', '/a', '/c']);
  assert.deepEqual(plain(ns.pinFavorite(list, '/b')), plain(list), '已置顶应保持不变');

  list = ns.reorderFavorite(list, 0, 2);
  assert.deepEqual(plain(list.map((i) => i.path)), ['/a', '/c', '/b']);
});

test('FAV-06: 清洗非法数据与持久化读写', async () => {
  const { ns, storage } = await loadModule();
  const cleaned = ns.sanitizeFavorites([
    { path: '/a/', alias: ' A ' },
    { path: '/a', alias: 'dup' },
    '/b//',
    { path: '' },
    null,
    42,
    { path: '/c', alias: '' },
  ]);
  assert.deepEqual(plain(cleaned), [
    { path: '/a', alias: 'A' },
    { path: '/b', alias: 'b' },
    { path: '/c', alias: 'c' },
  ]);

  let list = ns.addFavorite([], '/data', '数据');
  list = ns.addFavorite(list, '/logs', '日志');
  const saved = ns.saveFavorites(list);
  assert.deepEqual(plain(saved), plain(list));
  assert.deepEqual(JSON.parse(storage.get(ns.FILE_FAVORITES_STORAGE_KEY)), plain(list));
  assert.deepEqual(plain(ns.loadFavorites()), plain(list));
});

test('FAV-07: 损坏或空存储安全降级', async () => {
  const { ns, storage } = await loadModule();
  assert.deepEqual(plain(ns.loadFavorites()), []);
  storage.set(ns.FILE_FAVORITES_STORAGE_KEY, '{broken json');
  assert.deepEqual(plain(ns.loadFavorites()), []);
  storage.set(ns.FILE_FAVORITES_STORAGE_KEY, JSON.stringify({ not: 'array' }));
  assert.deepEqual(plain(ns.loadFavorites()), []);
});

test('FAV-08: 超过上限的收藏被截断到 50 项', async () => {
  const { ns } = await loadModule();
  const raw = Array.from({ length: 60 }, (_, i) => ({ path: `/dir/${i}`, alias: `d${i}` }));
  const cleaned = ns.sanitizeFavorites(raw);
  assert.equal(cleaned.length, 50);
  assert.equal(cleaned[49].path, '/dir/49');
});

test('FAV-09: 后端收藏覆盖本地缓存，服务端为准', async () => {
  const { ns, storage, setHttp, calls } = await loadModule();
  ns.saveFavorites([{ path: '/local', alias: '本地' }]);
  setHttp(async () => ({
    ok: true,
    status: 200,
    data: { favorites: [{ path: '/remote/', alias: ' 远程 ' }, { path: '/remote', alias: '重复' }] },
  }));

  const result = await ns.syncFavoritesFromServer();
  assert.equal(result.source, 'remote');
  assert.equal(result.error, '');
  assert.deepEqual(plain(result.favorites), [{ path: '/remote', alias: '远程' }]);
  assert.deepEqual(plain(JSON.parse(storage.get(ns.FILE_FAVORITES_STORAGE_KEY))), plain(result.favorites));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
});

test('FAV-10: 后端为空且本地有历史收藏时一次性迁移', async () => {
  const { ns, storage, setHttp, calls } = await loadModule();
  ns.saveFavorites([{ path: '/legacy', alias: '历史' }]);
  setHttp(async (url, options) => {
    if ((options.method || 'GET') === 'GET') return { ok: true, status: 200, data: { favorites: [] } };
    return { ok: true, status: 200, data: { favorites: options.body.favorites } };
  });

  const migrated = await ns.syncFavoritesFromServer();
  assert.equal(migrated.source, 'migrated');
  assert.deepEqual(plain(migrated.favorites), [{ path: '/legacy', alias: '历史' }]);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].method, 'PUT');
  assert.deepEqual(plain(calls[1].body.favorites), [{ path: '/legacy', alias: '历史' }]);
  assert.equal(storage.get(ns.FILE_FAVORITES_MIGRATED_KEY), 'true');

  // 已迁移标记后，服务端清空应保持服务端为准，避免旧缓存反复复写
  setHttp(async () => ({ ok: true, status: 200, data: { favorites: [] } }));
  const afterClear = await ns.syncFavoritesFromServer();
  assert.equal(afterClear.source, 'remote');
  assert.deepEqual(plain(afterClear.favorites), []);
});

test('FAV-11: 后端不可用时回退本地缓存并返回错误提示', async () => {
  const { ns, setHttp } = await loadModule();
  ns.saveFavorites([{ path: '/cache', alias: '缓存' }]);
  setHttp(async () => ({ ok: false, status: 0, data: null, message: '网络请求失败' }));

  const result = await ns.syncFavoritesFromServer();
  assert.equal(result.source, 'local');
  assert.equal(result.error, '网络请求失败');
  assert.deepEqual(plain(result.favorites), [{ path: '/cache', alias: '缓存' }]);
});

test('FAV-12: 串行持久化按顺序保存并触发失败回调', async () => {
  const { ns } = await loadModule();
  const remoteCalls = [];
  const failures = [];
  const persister = ns.createFavoritesPersister({
    saveRemote: async (list) => {
      remoteCalls.push(plain(list));
      if (list.some((i) => i.path === '/bad')) {
        return { ok: false, favorites: list, message: '保存失败' };
      }
      return { ok: true, favorites: list, message: '' };
    },
  });

  persister.persist([{ path: '/a', alias: 'a' }], (m) => failures.push(m));
  persister.persist([{ path: '/b', alias: 'b' }], (m) => failures.push(m));
  persister.persist([{ path: '/bad', alias: 'bad' }], (m) => failures.push(m));
  await persister.pending;

  assert.deepEqual(remoteCalls.map((list) => list[0].path), ['/a', '/b', '/bad']);
  assert.deepEqual(failures, ['保存失败']);
  assert.deepEqual(plain(ns.loadFavorites()), [{ path: '/bad', alias: 'bad' }]);
});
