import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { test } from 'node:test';
import { computed, ref, shallowRef } from '../../src/LinuxWebTool.WebHost/wwwroot/app/vendor/vue.esm-browser.prod.js';

const appBase = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/', import.meta.url);
const sourceUrl = (rel) => new URL(rel, appBase);
const plain = (val) => JSON.parse(JSON.stringify(val));

async function loadFileOpsHelpers() {
  const context = vm.createContext({});
  const mod = new vm.SourceTextModule(await readFile(sourceUrl('composables/useFileOps.js'), 'utf8'), { context });
  const exportsByModule = {
    vue: { computed, ref },
    '../api/client.js': { http: async () => ({ ok: true, data: {} }) },
    '../config.js': { API: { files: { copy: '/Files/Copy', move: '/Files/Move', link: '/Files/Link', extract: '/Files/Extract', compress: '/Files/Compress' } } },
    '../store/toast.js': { toast: { error() {}, success() {}, warning() {}, info() {} } },
    '../store/filesClipboard.js': { filesClipboard: {}, clearFilesClipboard() {}, clipboardHasItems: () => false, canPasteToTarget: () => false },
  };
  await mod.link((spec) => new vm.SyntheticModule(Object.keys(exportsByModule[spec]), function () {
    for (const [k, v] of Object.entries(exportsByModule[spec])) this.setExport(k, v);
  }, { context }));
  await mod.evaluate();
  return mod.namespace;
}

async function loadDirectoryTree(httpImpl) {
  const context = vm.createContext({});
  const fileOps = await loadFileOpsHelpers();
  const mod = new vm.SourceTextModule(await readFile(sourceUrl('composables/useDirectoryTree.js'), 'utf8'), { context });
  const exportsByModule = {
    vue: { computed, ref, shallowRef },
    '../api/client.js': { http: httpImpl },
    '../config.js': { API: { files: { list: '/Files', mkdir: '/Files/Mkdir' } } },
    './useFileOps.js': { joinRemotePath: fileOps.joinRemotePath, normalizeRemotePath: fileOps.normalizeRemotePath },
  };
  await mod.link((spec) => {
    const vals = exportsByModule[spec];
    assert.ok(vals, `Unexpected import: ${spec}`);
    return new vm.SyntheticModule(Object.keys(vals), function () {
      for (const [k, v] of Object.entries(vals)) this.setExport(k, v);
    }, { context });
  });
  await mod.evaluate();
  return mod.namespace;
}

async function loadDragDropUtils() {
  const context = vm.createContext({});
  const fileOps = await loadFileOpsHelpers();
  const treeMod = await loadDirectoryTree(async () => ({ ok: true, data: { entries: [] } }));
  const mod = new vm.SourceTextModule(await readFile(sourceUrl('utils/filesDragDrop.js'), 'utf8'), { context });
  const exportsByModule = {
    '../composables/useFileOps.js': { normalizeRemotePath: fileOps.normalizeRemotePath, parentOf: fileOps.parentOf },
    '../composables/useDirectoryTree.js': { isSameOrDescendantPath: treeMod.isSameOrDescendantPath },
  };
  await mod.link((spec) => {
    const vals = exportsByModule[spec];
    assert.ok(vals, `Unexpected import: ${spec}`);
    return new vm.SyntheticModule(Object.keys(vals), function () {
      for (const [k, v] of Object.entries(vals)) this.setExport(k, v);
    }, { context });
  });
  await mod.evaluate();
  return mod.namespace;
}

test('DTREE-01: 祖先链与自身/子目录禁用匹配准确', async () => {
  const dt = await loadDirectoryTree(async () => ({ ok: true, data: { entries: [] } }));
  assert.deepEqual(plain(dt.ancestorChain('/data/lwt/works')), ['/', '/data', '/data/lwt', '/data/lwt/works']);
  assert.deepEqual(plain(dt.ancestorChain('/')), ['/']);

  const isDisabled = dt.createDisabledPathMatcher(['/data/lwt']);
  assert.equal(isDisabled('/data/lwt'), true);
  assert.equal(isDisabled('/data/lwt/works'), true);
  assert.equal(isDisabled('/data/lwt2'), false, '前缀相似但非子目录不得误禁');
  assert.equal(isDisabled('/data'), false);
});

test('DTREE-02: 懒加载目录树只留目录、支持展开链与原地新建目录', async () => {
  const calls = [];
  const fs = {
    '/': [
      { name: 'readme.txt', path: '/readme.txt', isDirectory: false },
      { name: 'data', path: '/data', isDirectory: true, hasSubdirs: true },
      { name: 'app', path: '/app', isDirectory: true, hasSubdirs: false },
    ],
    '/data': [{ name: 'works', path: '/data/works', isDirectory: true, hasSubdirs: false }],
    '/data/works': [],
  };
  const dt = await loadDirectoryTree(async (url, opts) => {
    calls.push({ url, opts });
    if (url === '/Files/Mkdir') {
      const p = opts.body.path;
      const parent = p.slice(0, p.lastIndexOf('/')) || '/';
      const name = p.split('/').pop();
      fs[parent] = [...(fs[parent] || []), { name, path: p, isDirectory: true }];
      fs[p] = [];
      return { ok: true, data: { ok: true } };
    }
    const path = opts.params.path;
    return { ok: true, data: { path, entries: fs[path] || [], isReadOnly: false, isVirtualRoot: false } };
  });

  const target = ref('docker:abc123');
  const tree = dt.useDirectoryTree({ getTarget: () => target.value, getDisabledPaths: () => ['/app'] });
  await tree.expandPathChain('/data/works', { select: true });

  assert.equal(tree.selectedPath.value, '/data/works');
  assert.equal(tree.isPathDisabled('/app/sub'), true);
  assert.equal(tree.isPathDisabled('/data/works'), false);
  const paths = tree.visibleNodes.value.map((n) => n.path);
  assert.deepEqual(plain(paths), ['/', '/app', '/data', '/data/works'], '应按目录自然排序且过滤普通文件');
  assert.ok(calls.every((c) => c.url === '/Files' && c.opts.params.target === 'docker:abc123' && c.opts.params.dirsOnly === 'true'), '必须透传 docker:* target 与 dirsOnly=true');
  assert.equal(tree.visibleNodes.value.find((n) => n.path === '/app')?.hasSubdirs, false, '应透传 hasSubdirs=false');
  assert.equal(tree.visibleNodes.value.find((n) => n.path === '/data')?.hasSubdirs, true, '应透传 hasSubdirs=true');

  const mkdirRes = await tree.createFolder('/data/works', 'new-dir');
  assert.equal(mkdirRes.ok, true);
  assert.equal(mkdirRes.path, '/data/works/new-dir');
  assert.equal(tree.selectedPath.value, '/data/works/new-dir');
  assert.equal(tree.visibleNodes.value.find((n) => n.path === '/data/works')?.hasSubdirs, true, '新建子目录后父节点 hasSubdirs 应更新为 true');
});

test('DND-01: 拖拽载荷识别与落点安全校验完整（跨目标/自身/只读/同目录）', async () => {
  const dnd = await loadDragDropUtils();
  assert.equal(dnd.classifyDragTransfer({ types: ['text/plain'] }, false), 'none', '纯文本拖拽不得误判上传');
  assert.equal(dnd.classifyDragTransfer({ types: ['Files'] }, false), 'external');
  assert.equal(dnd.classifyDragTransfer({ types: [dnd.INTERNAL_MIME] }, false), 'internal');

  assert.deepEqual(plain(dnd.resolveDropAction({ kind: 'external', destPath: '/data', destTarget: 'container' })), { allowed: true, mode: 'upload', reason: '' });
  assert.equal(dnd.resolveDropAction({ kind: 'external', destPath: '/ro', isReadOnly: true }).allowed, false);
  assert.equal(dnd.resolveDropAction({ kind: 'internal', sourcePaths: ['/a'], sourceTarget: 'container', destPath: '/b', destTarget: 'host' }).allowed, false);
  assert.equal(dnd.resolveDropAction({ kind: 'internal', sourcePaths: ['/a'], sourceTarget: 'container', destPath: '/a/sub', destTarget: 'container' }).allowed, false);
  assert.equal(dnd.resolveDropAction({ kind: 'internal', sourcePaths: ['/dir/f.txt'], sourceTarget: 'container', destPath: '/dir', destTarget: 'container' }).allowed, false);
  assert.deepEqual(plain(dnd.resolveDropAction({ kind: 'internal', sourcePaths: ['/dir/f.txt'], sourceTarget: 'container', destPath: '/other', destTarget: 'container', dragMode: 'move' })), { allowed: true, mode: 'move', reason: '' });
  assert.deepEqual(plain(dnd.resolveDropAction({ kind: 'internal', sourcePaths: ['/dir/f.txt'], sourceTarget: 'container', destPath: '/other', destTarget: 'container', dragMode: 'copy' })), { allowed: true, mode: 'copy', reason: '' });
});

test('DND-02: collectDroppedFiles 支持外部文件夹递归展开（webkitGetAsEntry）', async () => {
  const dnd = await loadDragDropUtils();
  const makeFile = (name) => ({ name });
  let dirReadOnce = false;
  const dirEntry = {
    isFile: false,
    isDirectory: true,
    name: 'proj',
    createReader: () => ({
      readEntries(cb) {
        if (dirReadOnce) return cb([]);
        dirReadOnce = true;
        cb([{ isFile: true, isDirectory: false, file: (ok) => ok(makeFile('index.js')) }]);
      },
    }),
  };
  const dropped = await dnd.collectDroppedFiles({
    items: [{ kind: 'file', webkitGetAsEntry: () => dirEntry }],
    files: [],
  });
  assert.deepEqual(plain(dropped), [{ file: { name: 'index.js' }, relativeDir: 'proj' }]);
});

async function loadUseFilesDragDrop() {
  const context = vm.createContext({ setTimeout, clearTimeout, Array, Object, String, Boolean, JSON, Number, Math });
  const fileOps = await loadFileOpsHelpers();
  const dndUtils = await loadDragDropUtils();
  const mod = new vm.SourceTextModule(await readFile(sourceUrl('composables/useFilesDragDrop.js'), 'utf8'), { context });
  const exportsByModule = {
    vue: { computed, onBeforeUnmount: () => {}, ref },
    './useFileOps.js': { normalizeRemotePath: fileOps.normalizeRemotePath },
    '../utils/filesDragDrop.js': {
      INTERNAL_MIME: dndUtils.INTERNAL_MIME,
      classifyDragTransfer: dndUtils.classifyDragTransfer,
      collectDroppedFiles: dndUtils.collectDroppedFiles,
      readInternalPayload: dndUtils.readInternalPayload,
      resolveDropAction: dndUtils.resolveDropAction,
    },
  };
  await mod.link((spec) => {
    const vals = exportsByModule[spec];
    assert.ok(vals, `Unexpected import: ${spec}`);
    return new vm.SyntheticModule(Object.keys(vals), function () {
      for (const [k, v] of Object.entries(vals)) this.setExport(k, v);
    }, { context });
  });
  await mod.evaluate();
  return mod.namespace;
}

test('DND-03: 拖拽横幅零位移浮层、dragleave 防子元素误清、落点去重与目录行无 ring 裁切', async () => {
  const viewSrc = await readFile(sourceUrl('views/FilesView.js'), 'utf8');
  assert.match(viewSrc, /<Teleport to="body">\s*<div[^>]*fixed[^>]*pointer-events-none[^>]*data-testid="files-drag-banner"/, 'files-drag-banner 必须 Teleport + fixed + pointer-events-none 防止布局抖动闪烁');
  assert.match(viewSrc, /@dragleave="onDragLeave\(\$event\)"/, 'viewport @dragleave 必须传入 $event');
  assert.match(viewSrc, /onZoneDragLeave\('folder:' \+ entry\.path, \$event\)/);
  assert.match(viewSrc, /onZoneDragLeave\('crumb:' \+ crumb\.path, \$event\)/);
  assert.match(viewSrc, /onZoneDragLeave\('tab:' \+ tab\.id, \$event\)/);
  assert.match(viewSrc, /@fav-dragleave="\(fav, ev\) => dnd\.onZoneDragLeave\('favorite:' \+ fav\.path, ev\)"/);

  const pickerSrc = await readFile(sourceUrl('components/files/DirectoryTreePicker.js'), 'utf8');
  assert.match(pickerSrc, /scrollSelectedIntoView/, 'DirectoryTreePicker 必须自动滚动选中目录到可视区');
  assert.match(pickerSrc, /node\.hasSubdirs !== false/, 'DirectoryTreePicker 必须根据 hasSubdirs 控制展开箭头');

  const { useFilesDragDrop, INTERNAL_MIME } = await loadUseFilesDragDrop();
  const dnd = useFilesDragDrop({
    getTarget: () => 'container',
    getCurrentPath: () => '/data/lwt/test',
    getSelectedPaths: () => [],
    isReadOnly: () => false,
    isVirtualRoot: () => false,
  });

  const makeEvent = (extra = {}) => ({
    ctrlKey: false,
    altKey: false,
    preventDefault() {},
    stopPropagation() {},
    dataTransfer: { types: [INTERNAL_MIME], setData() {}, effectAllowed: '', dropEffect: '' },
    ...extra,
  });

  dnd.onRowDragStart({ path: '/data/lwt/test/file1.txt' }, makeEvent());
  const zone = { kind: 'folder', key: 'folder:/data/lwt/test/sub', path: '/data/lwt/test/sub', target: 'container' };
  dnd.onZoneDragOver(zone, makeEvent());
  const firstZoneRef = dnd.activeZone.value;
  assert.ok(firstZoneRef && firstZoneRef.allowed, '合法目录拖入应激活 activeZone');

  dnd.onZoneDragOver(zone, makeEvent());
  assert.equal(dnd.activeZone.value, firstZoneRef, '重复相同 dragover 必须保持引用不变（避免响应式抖动）');

  const folderCls = dnd.zoneClass('folder', zone.key);
  assert.match(folderCls, /shadow-\[inset_3px_0_0_var\(--action\)\]/, '目录行高亮必须使用 inset shadow 避免折叠边框 ring 裁切');
  assert.doesNotMatch(folderCls, /\bring-/, '目录行高亮禁止使用 ring-* 导致折叠表格残影');

  const childNode = { id: 'span' };
  const outsideNode = { id: 'outside' };
  const rowEl = { contains: (n) => n === childNode };
  dnd.onZoneDragLeave(zone.key, { currentTarget: rowEl, relatedTarget: childNode });
  assert.equal(dnd.activeZone.value, firstZoneRef, '跨子元素 dragleave 严禁清空 activeZone');

  dnd.onZoneDragLeave(zone.key, { currentTarget: rowEl, relatedTarget: outsideNode });
  assert.equal(dnd.activeZone.value, null, '真正离开目标区域后应清空 activeZone');
});

test('PICKER-01: FilePicker 兼容 docker:* 锁定且 FileOpsModals 接入可视化目录树', async () => {
  const filePickerSrc = await readFile(sourceUrl('components/FilePicker.js'), 'utf8');
  assert.match(filePickerSrc, /isDockerTarget/);
  assert.match(filePickerSrc, /!isDockerTarget/);
  assert.match(filePickerSrc, /filterText/);

  const modalsSrc = await readFile(sourceUrl('components/files/FileOpsModals.js'), 'utf8');
  assert.match(modalsSrc, /files-move-tree-picker/);
  assert.match(modalsSrc, /files-link-tree-picker/);
  assert.match(modalsSrc, /files-extract-tree-picker/);
  assert.match(modalsSrc, /files-compress-tree-picker/);
  assert.match(modalsSrc, /moveDisabledPaths/);
});
