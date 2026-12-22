import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { test } from 'node:test';

const utilUrl = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/utils/fileSearch.js', import.meta.url);
const filesViewUrl = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/views/FilesView.js', import.meta.url);
const configUrl = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/config.js', import.meta.url);

async function loadUtil() {
  const context = vm.createContext({ AbortController, setTimeout, clearTimeout });
  const mod = new vm.SourceTextModule(await readFile(utilUrl, 'utf8'), { context });
  await mod.link(() => { throw new Error('fileSearch has no dependencies'); });
  await mod.evaluate();
  return mod.namespace;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('FS-01: 查询规范化去除控制字符、裁剪长度且保留子串', async () => {
  const ns = await loadUtil();
  assert.equal(ns.normalizeSearchQuery('  Report\u0000\u001f.pdf  '), 'Report.pdf');
  assert.equal(ns.normalizeSearchQuery('x'.repeat(400)).length, 256);
  assert.equal(ns.normalizeSearchQuery(null), '');
});

test('FS-02: 请求参数携带目标/路径/模式/隐藏/大小写/实时回退并限制 limit', async () => {
  const ns = await loadUtil();
  const p = ns.buildFileSearchParams({ target: 'host', path: '/etc', query: ' ssh ', mode: 'path', limit: 9999, includeHidden: true, caseSensitive: true, cursor: 'o:10' });
  assert.equal(p.target, 'host');
  assert.equal(p.path, '/etc');
  assert.equal(p.q, 'ssh');
  assert.equal(p.mode, 'path');
  assert.equal(p.limit, 500);
  assert.equal(p.includeHidden, true);
  assert.equal(p.caseSensitive, true);
  assert.equal(p.liveFallback, true);
  assert.equal(p.cursor, 'o:10');
});

test('FS-03: 响应归一化保留截断/超时/构建进度/降级来源与非法条目过滤', async () => {
  const ns = await loadUtil();
  const r = ns.normalizeSearchResponse({
    entries: [{ name: 'a.txt', path: '/a.txt' }, null, { name: 'bad' }],
    total: 12, truncated: true, source: 'live', timedOut: true,
    index: { state: 'building', progressPercent: 42, message: '构建中' },
  });
  assert.equal(r.entries.length, 1);
  assert.equal(r.total, 12);
  assert.equal(r.truncated, true);
  assert.equal(r.source, 'live');
  assert.equal(r.timedOut, true);
  assert.equal(r.partial, true);
  assert.equal(r.index.progressPercent, 42);
  const text = ns.searchStatusText(r);
  assert.match(text, /实时受限搜索/);
  assert.match(text, /超时/);
  assert.match(text, /截断/);
  assert.match(text, /42%/);
});

test('FS-04: 防抖合并连续输入，并支持 IME 组合保护', async () => {
  const ns = await loadUtil();
  const calls = [];
  const ctrl = ns.createFileSearchController({ debounceMs: 20, request: async (opts) => { calls.push(opts.query); return { ok: true, data: { entries: [], query: opts.query } }; } });
  ctrl.setComposing(true);
  ctrl.schedule({ query: '中', path: '/' });
  ctrl.schedule({ query: '中文', path: '/' });
  await sleep(35);
  assert.deepEqual(calls, []);
  ctrl.setComposing(false);
  ctrl.schedule({ query: 'abc', path: '/' });
  ctrl.schedule({ query: 'abcd', path: '/' });
  await sleep(40);
  assert.deepEqual(calls, ['abcd']);
  ctrl.dispose();
});

test('FS-05: 新请求取消旧请求并丢弃迟到响应（避免旧结果覆盖）', async () => {
  const ns = await loadUtil();
  const results = [];
  let firstSignal;
  const ctrl = ns.createFileSearchController({
    debounceMs: 0,
    request: ({ query, signal }) => new Promise((resolve) => {
      if (query === 'old') firstSignal = signal;
      const delay = query === 'old' ? 30 : 5;
      setTimeout(() => resolve({ ok: true, data: { entries: [{ name: query, path: '/' + query }], query } }), delay);
    }),
    onResult: (r) => results.push(r?.query || null),
  });
  const p1 = ctrl.run({ query: 'old', path: '/' });
  await sleep(2);
  const p2 = ctrl.run({ query: 'new', path: '/' });
  assert.equal(firstSignal.aborted, true, '旧请求必须被 AbortController 中止');
  await Promise.all([p1, p2]);
  assert.deepEqual(results, ['new']);
  ctrl.dispose();
});

test('FS-06: 空查询清空结果、截断游标与父目录定位/样式文本', async () => {
  const ns = await loadUtil();
  const cleared = [];
  const ctrl = ns.createFileSearchController({ debounceMs: 0, request: async () => ({ ok: true, data: {} }), onResult: (r, meta) => cleared.push(meta?.cleared ? 'cleared' : r?.query) });
  await ctrl.run({ query: '   ', path: '/' });
  assert.deepEqual(cleared, ['cleared']);
  assert.equal(ns.parentPathOf('/a/b/c.txt'), '/a/b');
  assert.equal(ns.parentPathOf('/a'), '/');
  assert.equal(ns.normalizeSearchResponse({ partial: true }).partial, true);
  const r = ns.normalizeSearchResponse({ entries: [], truncated: true, nextCursor: 'o:100', index: { state: 'stale' } });
  assert.equal(r.nextCursor, 'o:100');
  assert.equal(r.partial, true);
  assert.match(ns.searchStatusText(r), /增量刷新/);
});

test('FS-07: FilesView 保留当前目录过滤并接入跨目录搜索、取消、索引状态与结果定位', async () => {
  const src = await readFile(filesViewUrl, 'utf8') + await readFile(new URL('../composables/useFileSearch.js', filesViewUrl), 'utf8');
  assert.match(src, /const filteredEntries = computed/, '必须保留现有当前目录过滤');
  assert.match(src, /_nameLower \|\| ''\)\.includes\(q\)/, '现有当前目录包含过滤语义不得回退');
  assert.match(src, /createFileSearchController/);
  assert.match(src, /globalSearchOpen/);
  assert.match(src, /API\.files\.search/);
  assert.match(src, /API\.files\.indexStatus/);
  assert.match(src, /API\.files\.indexEnsure/);
  assert.match(src, /globalSearchController\.cancel\(\)/);
  assert.match(src, /openSearchResult/);
  assert.match(src, /searchStatusText/);
  assert.match(src, /aria-label="跨目录搜索"/);
  assert.match(src, /data-testid="files-search-results"/);
});

test('FS-08: API 配置登记搜索与索引管理端点', async () => {
  const src = await readFile(configUrl, 'utf8');
  assert.match(src, /search:\s*'\/Files\/Search'/);
  assert.match(src, /indexStatus:\s*'\/Files\/Index\/Status'/);
  assert.match(src, /indexEnsure:\s*'\/Files\/Index\/Ensure'/);
  assert.match(src, /indexClear:\s*'\/Files\/Index'/);
});
