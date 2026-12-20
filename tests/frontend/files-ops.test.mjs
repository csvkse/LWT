import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { test } from 'node:test';
import { computed, reactive, ref } from '../../src/LinuxWebTool.WebHost/wwwroot/app/vendor/vue.esm-browser.prod.js';

const appBase = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/', import.meta.url);
const sourceUrl = (rel) => new URL(rel, appBase);

async function loadClipboard() {
  const context = vm.createContext({});
  const mod = new vm.SourceTextModule(await readFile(sourceUrl('store/filesClipboard.js'), 'utf8'), { context });
  await mod.link((specifier) => {
    if (specifier === 'vue') {
      const vue = { reactive };
      return new vm.SyntheticModule(Object.keys(vue), function () {
        for (const [k, v] of Object.entries(vue)) this.setExport(k, v);
      }, { context });
    }
    throw new Error(`Unexpected dependency: ${specifier}`);
  });
  await mod.evaluate();
  return mod.namespace;
}

async function loadFileOps() {
  const calls = [];
  const toasts = [];
  let httpHandler = async () => ({ ok: true, data: { ok: true, results: [] } });
  const context = vm.createContext({});
  const clipboard = await loadClipboard();
  const mod = new vm.SourceTextModule(await readFile(sourceUrl('composables/useFileOps.js'), 'utf8'), { context });
  const exportsByModule = {
    vue: { computed, ref },
    '../api/client.js': {
      async http(url, options = {}) {
        calls.push({ url, method: options.method || 'GET', body: options.body });
        return httpHandler(url, options);
      },
    },
    '../config.js': {
      API: {
        files: {
          copy: '/Files/Copy', move: '/Files/Move', link: '/Files/Link',
          extract: '/Files/Extract', compress: '/Files/Compress',
        },
      },
    },
    '../store/toast.js': {
      toast: {
        error: (m) => toasts.push(['error', m]),
        success: (m) => toasts.push(['success', m]),
        warning: (m) => toasts.push(['warning', m]),
        info: (m) => toasts.push(['info', m]),
      },
    },
    '../store/filesClipboard.js': clipboard,
  };
  await mod.link((specifier) => {
    const values = exportsByModule[specifier];
    assert.ok(values, `Unexpected dependency: ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    }, { context });
  });
  await mod.evaluate();
  return { ns: mod.namespace, clipboard, calls, toasts, setHttp: (fn) => { httpHandler = fn; } };
}

test('FOPS-01: 剪贴板支持复制/剪切、跨目标禁用与清空（内存态）', async () => {
  const clip = await loadClipboard();
  clip.setFilesClipboard({ target: 'container', mode: 'cut', paths: ['/a', '/b'], sourceDirectory: '/src' });
  assert.equal(clip.clipboardHasItems(), true);
  assert.equal(clip.clipboardModeLabel(), '剪切');
  assert.equal(clip.canPasteToTarget('container'), true);
  assert.equal(clip.canPasteToTarget('host'), false, '跨目标环境必须禁用粘贴');
  assert.equal(clip.canPasteToTarget('docker:abc'), false);
  clip.setFilesClipboard({ target: 'host', paths: [] });
  assert.equal(clip.clipboardHasItems(), false, '空路径集合应自动清空剪贴板');
  assert.equal(clip.filesClipboard.target, '');
});

test('FOPS-02: 复制/移动同目录与自身子目录校验，并携带 conflictPolicy 调用 API 后刷新', async () => {
  const { ns, clipboard, calls, toasts } = await loadFileOps();
  let reloads = 0;
  const ops = ns.useFileOps({ getTarget: () => 'container', getDirectory: () => '/dest', reload: async () => { reloads += 1; } });
  clipboard.setFilesClipboard({ target: 'container', mode: 'copy', paths: ['/dest/file.txt'], sourceDirectory: '/dest' });
  assert.equal(await ops.copy(['/dest/file.txt'], '/dest'), false, '同目标目录复制必须被前端拦截');
  assert.equal(calls.length, 0);
  assert.match(toasts.at(-1)[1], /相同/);

  assert.equal(await ops.copy(['/src'], '/src/sub'), false, '不能复制到自身子目录');
  assert.equal(calls.length, 0);

  const ok = await ops.copy(['/src/a.txt', '/src/b.txt'], '/dest');
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/Files/Copy');
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(calls[0].body.sourcePaths, ['/src/a.txt', '/src/b.txt']);
  assert.equal(calls[0].body.destinationDirectory, '/dest');
  assert.equal(calls[0].body.conflictPolicy, 'error');
  assert.equal(reloads, 1);

  clipboard.setFilesClipboard({ target: 'container', mode: 'cut', paths: ['/src/a.txt'], sourceDirectory: '/src' });
  assert.equal(await ops.paste('/dest'), true);
  assert.equal(calls[1].url, '/Files/Move', '剪切粘贴必须调用 Move');
  assert.equal(clipboard.clipboardHasItems(), false, '剪切粘贴成功后清空剪贴板');
});

test('FOPS-03: 409 target_exists 冲突处理支持 rename/overwrite 重试与取消', async () => {
  const { ns, calls, setHttp } = await loadFileOps();
  let attempts = 0;
  setHttp(async () => {
    attempts += 1;
    if (attempts === 1) return { ok: false, status: 409, data: { code: 'target_exists', message: 'exists', conflicts: ['/dest/a'] } };
    return { ok: true, data: { ok: true, results: [{ source: '/src/a', destination: '/dest/a', status: 'copied' }] } };
  });
  const ops = ns.useFileOps({ getTarget: () => 'container', getDirectory: () => '/dest', reload: async () => {} });
  const ok = await ops.copy(['/src/a'], '/dest', { onConflict: () => 'rename' });
  assert.equal(ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.conflictPolicy, 'error');
  assert.equal(calls[1].body.conflictPolicy, 'rename');

  setHttp(async () => ({ ok: false, status: 409, data: { code: 'target_exists', message: 'exists', conflicts: [] } }));
  const canceled = await ops.copy(['/src/a'], '/dest', { onConflict: () => null });
  assert.equal(canceled, false);
  assert.equal(calls.length, 3, '取消冲突后不得再次请求');
});

test('FOPS-04: 多选压缩、解压与链接请求体正确（zip/tar.gz、createSubfolder、linkKind）', async () => {
  const { ns, calls } = await loadFileOps();
  const ops = ns.useFileOps({ getTarget: () => 'docker:abc', getDirectory: () => '/work', reload: async () => {} });
  assert.equal(await ops.compress({ sourcePaths: ['/work/a', '/work/b'], destinationPath: '/work/archive.zip', format: 'zip' }), true);
  assert.equal(calls[0].url, '/Files/Compress');
  assert.deepEqual(calls[0].body.sourcePaths, ['/work/a', '/work/b']);
  assert.equal(calls[0].body.target, 'docker:abc');
  assert.equal(calls[0].body.format, 'zip');

  assert.equal(await ops.extract({ archivePath: '/work/a.zip', destinationDirectory: '/work', createSubfolder: true }), true);
  assert.equal(calls[1].url, '/Files/Extract');
  assert.equal(calls[1].body.createSubfolder, true);
  assert.equal(calls[1].body.conflictPolicy, 'error');

  assert.equal(await ops.link({ sourcePath: '/work/a', destinationPath: '/work/a.hard', linkKind: 'hard' }), true);
  assert.equal(calls[2].url, '/Files/Link');
  assert.equal(calls[2].body.linkKind, 'hard');
});

test('FOPS-05: FileOpsModals 提供解压默认/子目录选择、压缩多选请求与 dialog 语义', async () => {
  const source = await readFile(sourceUrl('components/files/FileOpsModals.js'), 'utf8');
  assert.match(source, /role="dialog"/);
  assert.match(source, /aria-modal="true"/);
  assert.match(source, /@click\.self="close\(\)"/);
  assert.match(source, /@click\.self="resolve\(null\)"/);
  const context = vm.createContext({});
  const opsHelpers = await loadFileOps();
  const mod = new vm.SourceTextModule(source, { context });
  await mod.link((specifier) => {
    if (specifier === 'vue') {
      const vue = { computed, defineComponent: (o) => o, ref, watch: (_, cb, opts) => { if (opts?.immediate) cb(); } };
      return new vm.SyntheticModule(Object.keys(vue), function () {
        for (const [k, v] of Object.entries(vue)) this.setExport(k, v);
      }, { context });
    }
    if (specifier === '../../composables/useFileOps.js') {
      const values = {
        normalizeRemotePath: opsHelpers.ns.normalizeRemotePath,
        baseNameOf: opsHelpers.ns.baseNameOf,
        joinRemotePath: opsHelpers.ns.joinRemotePath,
        parentOf: opsHelpers.ns.parentOf,
      };
      return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
      }, { context });
    }
    if (specifier === '../../composables/useDirectoryTree.js') {
      const values = {
        createDisabledPathMatcher: (disabled = []) => (p) => disabled.some((b) => p === b || p.startsWith(`${b}/`)),
      };
      return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
      }, { context });
    }
    if (specifier === './DirectoryTreePicker.js') {
      return new vm.SyntheticModule(['default'], function () {
        this.setExport('default', { name: 'DirectoryTreePicker', template: '<div></div>' });
      }, { context });
    }
    throw new Error(`Unexpected dependency: ${specifier}`);
  });
  await mod.evaluate();
  const emitted = [];
  const props = { show: true, kind: 'compress', target: 'container', currentPath: '/work', items: [{ path: '/work/a', name: 'a' }, { path: '/work/b', name: 'b' }], conflict: null, busy: false };
  const state = mod.namespace.default.setup(props, { emit: (event, payload) => emitted.push([event, payload]) });
  assert.equal(state.compressName.value, 'archive.zip');
  assert.equal(state.compressFormat.value, 'zip');
  state.submitCompress();
  assert.equal(emitted[0][0], 'compress');
  assert.deepEqual(emitted[0][1].sourcePaths, ['/work/a', '/work/b']);
  assert.equal(emitted[0][1].destinationPath, '/work/archive.zip');
  assert.equal(emitted[0][1].format, 'zip');

  const extractState = mod.namespace.default.setup({ ...props, kind: 'extract', items: [{ path: '/work/a.zip', name: 'a.zip' }] }, { emit: (event, payload) => emitted.push([event, payload]) });
  extractState.extractMode.value = 'subfolder';
  extractState.submitExtract();
  assert.equal(emitted[1][0], 'extract');
  assert.equal(emitted[1][1].createSubfolder, true);
  assert.equal(emitted[1][1].archivePath, '/work/a.zip');
});

test('FOPS-06: 只读目录允许复制/压缩/解压/链接到可写目录，FileOpsModals 自动引导选择目标目录', async () => {
  const { ns, toasts } = await loadFileOps();
  const ops = ns.useFileOps({ getTarget: () => 'container', getDirectory: () => '/rw', reload: async () => {} });
  assert.equal(await ops.copy(['/ro/dir'], '/ro/dir/sub'), false);
  assert.match(toasts.at(-1)[1], /不能复制到自身或其子目录/);

  const clipboardBarSrc = await readFile(sourceUrl('components/files/FileClipboardBar.js'), 'utf8');
  assert.doesNotMatch(clipboardBarSrc, /:disabled="virtualRoot \|\| isReadOnly \|\| busy" @click="\$emit\('compress'\)"/);
  assert.match(clipboardBarSrc, /:disabled="virtualRoot \|\| isReadOnly \|\| busy" @click="\$emit\('cut'\)"/);
  assert.match(clipboardBarSrc, /:disabled="virtualRoot \|\| isReadOnly \|\| busy" @click="\$emit\('move'\)"/);

  const rowMenuSrc = await readFile(sourceUrl('components/files/FileRowMenu.js'), 'utf8');
  assert.doesNotMatch(rowMenuSrc, /:disabled="virtualRoot \|\| isReadOnly" @click="fire\('link'\)"/);
  assert.doesNotMatch(rowMenuSrc, /:disabled="virtualRoot \|\| isReadOnly" @click="fire\('compress'\)"/);
  assert.doesNotMatch(rowMenuSrc, /:disabled="virtualRoot \|\| isReadOnly" @click="fire\('extract'\)"/);
  assert.match(rowMenuSrc, /:disabled="virtualRoot \|\| isReadOnly" @click="fire\('cut'\)"/);
  assert.match(rowMenuSrc, /:disabled="virtualRoot \|\| isReadOnly" @click="fire\('remove'\)"/);

  const filesViewSrc = await readFile(sourceUrl('views/FilesView.js'), 'utf8');
  assert.doesNotMatch(filesViewSrc, /:disabled="isReadOnly" @click="openOpsModal\('link'/);
  assert.doesNotMatch(filesViewSrc, /:disabled="isReadOnly" @click="compressSelected\(entry\)"/);
  assert.doesNotMatch(filesViewSrc, /:disabled="isReadOnly" @click="openOpsModal\('extract'/);
  assert.match(filesViewSrc, /<FileOpsModals[\s\S]*?:is-read-only="isReadOnly"/);

  const modalSrc = await readFile(sourceUrl('components/files/FileOpsModals.js'), 'utf8');
  const context = vm.createContext({});
  const opsHelpers = await loadFileOps();
  const mod = new vm.SourceTextModule(modalSrc, { context });
  await mod.link((specifier) => {
    if (specifier === 'vue') {
      const vue = { computed, defineComponent: (o) => o, ref, watch: (_, cb, opts) => { if (opts?.immediate) cb(); } };
      return new vm.SyntheticModule(Object.keys(vue), function () {
        for (const [k, v] of Object.entries(vue)) this.setExport(k, v);
      }, { context });
    }
    if (specifier === '../../composables/useFileOps.js') {
      const values = {
        normalizeRemotePath: opsHelpers.ns.normalizeRemotePath,
        baseNameOf: opsHelpers.ns.baseNameOf,
        joinRemotePath: opsHelpers.ns.joinRemotePath,
        parentOf: opsHelpers.ns.parentOf,
      };
      return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
      }, { context });
    }
    if (specifier === '../../composables/useDirectoryTree.js') {
      const values = {
        createDisabledPathMatcher: (disabled = []) => (p) => disabled.some((b) => p === b || p.startsWith(`${b}/`)),
      };
      return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
      }, { context });
    }
    if (specifier === './DirectoryTreePicker.js') {
      return new vm.SyntheticModule(['default'], function () {
        this.setExport('default', { name: 'DirectoryTreePicker', template: '<div></div>' });
      }, { context });
    }
    throw new Error(`Unexpected dependency: ${specifier}`);
  });
  await mod.evaluate();

  const roExtract = mod.namespace.default.setup(
    { show: true, kind: 'extract', target: 'container', currentPath: '/ro/dir', items: [{ path: '/ro/dir/a.zip', name: 'a.zip' }], isReadOnly: true, conflict: null, busy: false },
    { emit: () => {} },
  );
  assert.equal(roExtract.extractMode.value, 'custom');
  assert.equal(roExtract.showExtractPicker.value, true);
  assert.equal(roExtract.extractDestIsCurrentRo.value, true);
  roExtract.extractDestination.value = '/rw/out';
  assert.equal(roExtract.extractDestIsCurrentRo.value, false);

  const roCompress = mod.namespace.default.setup(
    { show: true, kind: 'compress', target: 'container', currentPath: '/ro/dir', items: [{ path: '/ro/dir/a', name: 'a' }], isReadOnly: true, conflict: null, busy: false },
    { emit: () => {} },
  );
  assert.equal(roCompress.showCompressPicker.value, true);
  assert.equal(roCompress.compressDestIsCurrentRo.value, true);
  roCompress.compressDestination.value = '/rw/out';
  assert.equal(roCompress.compressDestIsCurrentRo.value, false);

  const roLink = mod.namespace.default.setup(
    { show: true, kind: 'link', target: 'container', currentPath: '/ro/dir', items: [{ path: '/ro/dir/a', name: 'a' }], isReadOnly: true, conflict: null, busy: false },
    { emit: () => {} },
  );
  assert.equal(roLink.showLinkPicker.value, true);
  assert.equal(roLink.linkDestIsCurrentRo.value, true);
  roLink.linkDestination.value = '/rw/out';
  assert.equal(roLink.linkDestIsCurrentRo.value, false);
});
