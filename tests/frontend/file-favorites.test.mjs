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

test('FAV-13: 渐进披露可见计数精确避免半截裁切，拖拽插入索引计算准确', async () => {
  const { readFile } = await import('node:fs/promises');
  const vm = await import('node:vm');
  const popoverUrl = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/files/FavoritesOverflowPopover.js', import.meta.url);
  const src = await readFile(popoverUrl, 'utf8');
  const context = vm.createContext({});
  const mod = new vm.SourceTextModule(src, { context });
  await mod.link((spec) => {
    if (spec === 'vue') {
      return new vm.SyntheticModule(['computed', 'defineComponent', 'nextTick', 'onBeforeUnmount', 'onMounted', 'ref', 'watch'], function () {
        this.setExport('computed', (fn) => ({ value: fn() }));
        this.setExport('defineComponent', (o) => o);
        this.setExport('nextTick', async () => {});
        this.setExport('onBeforeUnmount', () => {});
        this.setExport('onMounted', () => {});
        this.setExport('ref', (v) => ({ value: v }));
        this.setExport('watch', () => {});
      }, { context });
    }
    return new vm.SyntheticModule(['default'], function () {
      this.setExport('default', { name: 'AppIcon' });
    }, { context });
  });
  await mod.evaluate();

  const { computeVisibleFavoriteCount, computeFavoriteDropIndex, FAV_REORDER_MIME } = mod.namespace;
  assert.equal(FAV_REORDER_MIME, 'application/x-lwt-fav-reorder');
  // 全部可放下时不预留溢出按钮宽度
  assert.equal(computeVisibleFavoriteCount([60, 60, 60], 200, { gap: 6, overflowBtnWidth: 64 }), 3);
  // 溢出时预留 » +N 宽度且只保留完整项
  assert.equal(computeVisibleFavoriteCount([60, 60, 60, 60], 200, { gap: 6, overflowBtnWidth: 64 }), 2);
  // 极端窄屏安全返回 0（仅显示 » +N）
  assert.equal(computeVisibleFavoriteCount([80, 80], 50, { gap: 6, overflowBtnWidth: 64 }), 0);
  // 拖拽重排插入索引
  assert.equal(computeFavoriteDropIndex(0, 2, true), 2);
  assert.equal(computeFavoriteDropIndex(0, 2, false), 1);
  assert.equal(computeFavoriteDropIndex(3, 1, false), 1);
  assert.equal(computeFavoriteDropIndex(3, 1, true), 2);
  assert.equal(computeFavoriteDropIndex(1, 1, true), 1);
});

test('FAV-14: FileFavoritesBar 与 FavoritesOverflowPopover 满足溢出浮层 Teleport、拖拽隔离与检索契约', async () => {
  const { readFile } = await import('node:fs/promises');
  const barSrc = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/FileFavoritesBar.js', import.meta.url), 'utf8');
  const popSrc = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/files/FavoritesOverflowPopover.js', import.meta.url), 'utf8');
  const modalSrc = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/files/FavoritesManageModal.js', import.meta.url), 'utf8');
  const filesSrc = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/views/FilesView.js', import.meta.url), 'utf8');

  assert.match(popSrc, /<Teleport to="body">/, '溢出/分组浮层必须 Teleport 到 body 防祖先裁切');
  assert.match(popSrc, /role="menu"/);
  assert.match(popSrc, /alias\.includes\(q\) \|\| path\.includes\(q\) \|\| group\.includes\(q\)/);

  assert.match(barSrc, /FAV_REORDER_MIME/, '收藏排序拖拽必须使用独立 MIME 与文件投放隔离');
  assert.match(barSrc, /data-fav-probe="true"/, '必须通过离屏测量精确计算可见项');
  assert.match(barSrc, /activeInOverflow/, '当前目录在溢出列表中时必须高亮提示');
  assert.match(barSrc, /data-fav-group-trigger="true"/, '分组必须以独立胶囊呈现并支持展开与拖拽归组');
  assert.match(barSrc, /emit\('reorder', \{ fromIndex, toIndex \}\)/);

  assert.match(modalSrc, /role="dialog"/);
  assert.match(modalSrc, /aria-modal="true"/);
  assert.match(modalSrc, /fav\.path === favorites\[favorites\.length - 1\]\?\.path/, '搜索过滤时下移禁用状态必须基于原始列表');
  assert.match(modalSrc, /createGroup/, '管理弹窗支持新建分组');
  assert.match(modalSrc, /onSectionDrop/, '管理弹窗支持跨组拖拽');

  assert.match(filesSrc, /@reorder="reorderFavoritePath\(\$event\)"/);
  assert.match(filesSrc, /@set-group="setFavoriteGroupPath\(\$event\)"/);
  assert.match(filesSrc, /@rename-group="renameFavoriteGroupName\(\$event\)"/);
  assert.match(filesSrc, /@dissolve-group="dissolveFavoriteGroupName\(\$event\)"/);
});

test('FAV-15: 单层分组增删改、解散保项与栏位聚合向后兼容', async () => {
  const { ns } = await loadModule();
  const base = ns.sanitizeFavorites([
    { path: '/a', alias: 'A' },
    { path: '/p1', alias: 'P1', group: '  项目   代码  ' },
    { path: '/p2', alias: 'P2', group: '项目 代码' },
    { path: '/o1', alias: 'O1', group: '运维' },
    { path: '/b', alias: 'B', group: 'G'.repeat(60) },
  ]);

  assert.equal('group' in base[0], false, '未分组项不应强行写入空 group 字段');
  assert.equal(base[1].group, '项目 代码');
  assert.equal(base[4].group.length, ns.MAX_FAVORITE_GROUP_LENGTH);
  assert.deepEqual(plain(ns.listFavoriteGroups(base)), ['项目 代码', '运维', 'G'.repeat(ns.MAX_FAVORITE_GROUP_LENGTH)]);

  const moved = ns.setFavoriteGroup(base, '/a', '运维');
  assert.equal(moved.find((f) => f.path === '/a').group, '运维');
  const ungrouped = ns.setFavoriteGroup(moved, '/a', '');
  assert.equal('group' in ungrouped.find((f) => f.path === '/a'), false);

  const merged = ns.renameFavoriteGroup(base, '运维', '项目 代码');
  assert.equal(merged.filter((f) => f.group === '项目 代码').length, 3);
  assert.equal(merged.some((f) => f.group === '运维'), false);

  const dissolved = ns.dissolveFavoriteGroup(merged, '项目 代码');
  assert.equal(dissolved.length, base.length, '解散分组不得删除任何收藏项');
  assert.equal(dissolved.some((f) => f.group === '项目 代码'), false);

  const part = ns.partitionFavoritesForBar(base);
  assert.deepEqual(
    plain(part.entries.map((e) => (e.kind === 'item' ? e.fav.path : `group:${e.name}:${e.items.length}`))),
    ['/a', 'group:项目 代码:2', 'group:运维:1', `group:${'G'.repeat(ns.MAX_FAVORITE_GROUP_LENGTH)}:1`],
  );
});
