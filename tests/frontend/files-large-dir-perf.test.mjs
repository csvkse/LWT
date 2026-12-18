import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  clampRenderedLimit,
  computeListWindow,
  createFileListWindow,
  createSearchDebouncer,
  FILE_LIST_WINDOW_DEFAULTS,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/fileListWindow.js';

const filesViewUrl = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/views/FilesView.js', import.meta.url);
const utilUrl = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/utils/fileListWindow.js', import.meta.url);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeEntries(count) {
  return Array.from({ length: count }, (_, i) => ({
    name: `file-${String(i).padStart(5, '0')}.txt`,
    path: `/big/file-${String(i).padStart(5, '0')}.txt`,
    isDirectory: false,
    size: i,
  }));
}

test('LDIR-01: 5000+ 条目首屏仅切出 120 条，窗口边界与剩余计算正确', () => {
  const entries = makeEntries(5600);
  const ctrl = createFileListWindow();
  const snap = ctrl.reset(entries.length);

  assert.equal(FILE_LIST_WINDOW_DEFAULTS.initialCount, 120);
  assert.equal(snap.total, 5600);
  assert.equal(snap.renderedLimit, 120);
  assert.equal(snap.start, 0);
  assert.equal(snap.end, 120);
  assert.equal(snap.isVirtualized, false, '首屏应渲染完整 120 条前缀而不是只挂少数行');
  assert.equal(snap.hasMore, true);
  assert.equal(snap.remaining, 5480);

  const slice = ctrl.slice(entries);
  assert.equal(slice.length, 120);
  assert.equal(slice[0].name, 'file-00000.txt');
  assert.equal(slice[119].name, 'file-00119.txt');
});

test('LDIR-02: 滚动触底自动追加一批并切换为虚拟窗口切片，索引与滚动位置一致', () => {
  const entries = makeEntries(5600);
  const ctrl = createFileListWindow();
  ctrl.reset(entries.length);

  const scrollTop = 120 * 40 - 560;
  const snap = ctrl.onScroll({ scrollTop, viewportHeight: 560, rowHeight: 40, virtualize: true });

  assert.equal(snap.renderedLimit, 240, '触底应追加 120 条');
  assert.equal(snap.hasMore, true);
  assert.equal(snap.isVirtualized, true, '超过首屏前缀后启用虚拟窗口切片');
  assert.ok(snap.end - snap.start <= 24 + 12 + 12, `DOM 窗口应受视口约束: ${snap.start}-${snap.end}`);
  assert.equal(snap.topPad, snap.start * 40);
  assert.equal(snap.bottomPad, (snap.renderedLimit - snap.end) * 40);

  const slice = ctrl.slice(entries);
  assert.equal(slice.length, snap.end - snap.start);
  assert.equal(slice[0].name, entries[snap.start].name, '切片首项必须与全局索引对齐');
  assert.equal(slice.at(-1).name, entries[snap.end - 1].name);
  assert.ok(snap.start <= 106 && snap.end > 106, '当前视口行必须落在切片区');

  const nextBottom = 240 * 40 - 560;
  const snap2 = ctrl.onScroll({ scrollTop: nextBottom, viewportHeight: 560, rowHeight: 40, virtualize: true });
  assert.equal(snap2.renderedLimit, 360, '再次触底继续按批追加');
});

test('LDIR-03: 显示全部、跳顶与 ensureLoaded 行为正确，且不会超过总数', () => {
  const entries = makeEntries(5000);
  const ctrl = createFileListWindow();
  ctrl.reset(entries.length);
  ctrl.ensureLoaded(420);
  assert.equal(ctrl.renderedLimit, 421);

  const all = ctrl.showAll();
  assert.equal(all.renderedLimit, 5000);
  assert.equal(all.hasMore, false);
  assert.equal(all.remaining, 0);
  assert.equal(ctrl.appendBatch().renderedLimit, 5000, 'appendBatch 不得越过总数');

  const top = ctrl.jumpTop();
  assert.equal(top.scrollTop, 0);
  assert.equal(top.isVirtualized, true);
  assert.equal(top.start, 0);
  assert.equal(ctrl.slice(entries)[0].name, entries[0].name);

  const bottom = ctrl.setScroll(5000 * 40);
  assert.equal(bottom.end, 5000);
  assert.equal(bottom.bottomPad, 0);
  assert.ok(bottom.start < bottom.end);
});

test('LDIR-04: 筛选/排序/目录切换重置渐进窗口与滚动位置', () => {
  const entries = makeEntries(5000);
  const ctrl = createFileListWindow();
  ctrl.reset(entries.length);
  ctrl.onScroll({ scrollTop: 120 * 40 - 560, viewportHeight: 560, rowHeight: 40, virtualize: true });
  assert.equal(ctrl.renderedLimit, 240);

  const filtered = ctrl.reset(37);
  assert.equal(filtered.total, 37);
  assert.equal(filtered.renderedLimit, 37);
  assert.equal(filtered.start, 0);
  assert.equal(filtered.end, 37);
  assert.equal(filtered.hasMore, false);
  assert.equal(filtered.scrollTop, 0);

  const back = ctrl.reset(5000);
  assert.equal(back.renderedLimit, 120, '筛选重置后再次回到大列表应重新从首屏 120 条开始');
  assert.equal(back.scrollTop, 0);
  assert.equal(back.hasMore, true);
});

test('LDIR-05: 空目录、小目录、移动端无虚拟化与非法参数边界', () => {
  assert.equal(clampRenderedLimit(0, 120), 0);
  assert.equal(clampRenderedLimit(-5, 120), 0);
  assert.equal(clampRenderedLimit(50, 120), 50);
  assert.equal(clampRenderedLimit(500, -10), 0);

  const empty = computeListWindow({ total: 0, renderedLimit: 120 });
  assert.equal(empty.end, 0);
  assert.equal(empty.hasMore, false);
  assert.equal(empty.isVirtualized, false);

  const small = createFileListWindow().reset(42);
  assert.equal(small.renderedLimit, 42);
  assert.equal(small.end, 42);
  assert.equal(small.hasMore, false);

  const totalZero = createFileListWindow();
  totalZero.reset(-1);
  assert.equal(totalZero.renderedLimit, 0);

  const mobile = createFileListWindow({ initialCount: 120, batchSize: 120 });
  mobile.reset(5000);
  const mobileSnap = mobile.onScroll({
    scrollTop: 120 * 60 - 600,
    viewportHeight: 600,
    rowHeight: 60,
    virtualize: false,
  });
  assert.equal(mobileSnap.renderedLimit, 240, '移动端仍按滚动触底增量追加');
  assert.equal(mobileSnap.isVirtualized, false, '移动端不做固定行高切片');
  assert.equal(mobileSnap.start, 0);
  assert.equal(mobileSnap.end, 240);

  const noOverscan = computeListWindow({
    total: 5000, renderedLimit: 300, scrollTop: 4000, viewportHeight: 400,
    rowHeight: 40, overscan: 0, virtualize: true,
  });
  assert.equal(noOverscan.start, 100);
  assert.equal(noOverscan.end, 110);

  const hugeScroll = computeListWindow({
    total: 5000, renderedLimit: 300, scrollTop: 99999999, viewportHeight: 560,
    rowHeight: 40, overscan: 12, virtualize: true,
  });
  assert.equal(hugeScroll.end, 300);
  assert.equal(hugeScroll.start, 299);
});

test('LDIR-06: 搜索防抖 150ms、连续输入合并、IME 组合保护与取消', async () => {
  assert.equal(FILE_LIST_WINDOW_DEFAULTS.searchDebounceMs, 150);

  const seen = [];
  const debouncer = createSearchDebouncer((value) => seen.push(value), 25);
  debouncer.schedule('a');
  debouncer.schedule('ab');
  debouncer.schedule('abc');
  assert.deepEqual(seen, []);
  await sleep(45);
  assert.deepEqual(seen, ['abc'], '连续输入只在防抖结束后应用最后一次');

  debouncer.compositionStart();
  debouncer.schedule('中');
  debouncer.schedule('中文');
  await sleep(45);
  assert.deepEqual(seen, ['abc'], 'IME 组合期间不得触发筛选');
  debouncer.compositionEnd('中文输入');
  await sleep(45);
  assert.deepEqual(seen, ['abc', '中文输入']);

  debouncer.schedule('pending');
  debouncer.cancel();
  await sleep(45);
  assert.deepEqual(seen, ['abc', '中文输入'], 'cancel 应丢弃待处理筛选');

  debouncer.schedule('flush-now');
  debouncer.flush();
  assert.deepEqual(seen, ['abc', '中文输入', 'flush-now']);
  debouncer.cancel();
});

test('LDIR-07: FilesView 接线静态契约（双端列表、防抖、排序键缓存、总数/已渲染提示、siblings 完整）', async () => {
  const source = await readFile(filesViewUrl, 'utf8');
  const utilSource = await readFile(utilUrl, 'utf8');

  assert.ok(source.split(/\r?\n/).length <= 2000, 'FilesView.js 必须保持 ≤2000 行');
  assert.ok(utilSource.split(/\r?\n/).length <= 250, 'fileListWindow.js 必须保持 ≤250 行');
  assert.match(source, /from '\.\.\/utils\/fileListWindow\.js'/);
  assert.match(source, /createSearchDebouncer\(/);
  assert.match(source, /createFileListWindow\(/);
  assert.match(source, /_sortName:/);
  assert.match(source, /_sortModified:/);
  assert.match(source, /sortedEntries = computed\(/);
  assert.match(source, /filteredEntries = computed\(/);
  assert.match(source, /list\.slice\(start, end\)/);
  assert.match(source, /files-render-status/);
  assert.match(source, /files-render-count/);
  assert.match(source, /@click="showAllEntries\(\)"/);
  assert.match(source, /@click="scrollListToTop\(\)"/);
  assert.match(source, /@compositionstart="onFilterCompositionStart\(\)"/);
  assert.match(source, /@compositionend="onFilterCompositionEnd\(\$event\)"/);
  assert.match(source, /:siblings="filteredEntries"/, '预览 siblings 必须继续传递完整筛选结果');
  assert.equal((source.match(/v-for="entry in visibleEntries"/g) || []).length >= 2, true, '桌面表格与移动端卡片都必须使用渐进窗口 visibleEntries');
  assert.match(source, /windowState\.value = listWindow\.showAll\(\)/);
  assert.match(source, /windowState\.value = listWindow\.reset\(filteredEntries\.value\.length\)/);
});
