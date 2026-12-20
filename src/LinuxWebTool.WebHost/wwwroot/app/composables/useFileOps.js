import { computed, ref } from 'vue';
import { http } from '../api/client.js';
import { API } from '../config.js';
import { toast } from '../store/toast.js';
import { filesClipboard, clearFilesClipboard, clipboardHasItems, canPasteToTarget } from '../store/filesClipboard.js';

export function normalizeRemotePath(path) {
  let value = String(path ?? '').trim().replace(/\\+/g, '/').replace(/\/+/g, '/');
  if (!value) return '/';
  if (value.length > 1) value = value.replace(/\/+$/, '');
  return value || '/';
}

export function baseNameOf(path) {
  const norm = normalizeRemotePath(path);
  if (norm === '/') return '/';
  return norm.split('/').filter(Boolean).pop() || '/';
}

export function parentOf(path) {
  const norm = normalizeRemotePath(path);
  const idx = norm.lastIndexOf('/');
  return idx <= 0 ? '/' : norm.slice(0, idx);
}

export function joinRemotePath(dir, name) {
  const base = normalizeRemotePath(dir);
  const leaf = String(name || '').replace(/^\/+/, '');
  if (!leaf) return base;
  return base === '/' ? `/${leaf}` : `${base}/${leaf}`;
}

export function isArchiveName(name) {
  return /\.(zip|tar|tar\.gz|tgz|tar\.bz2|tar\.xz)$/i.test(String(name || ''));
}

function valueOf(source, fallback) {
  if (typeof source === 'function') return source();
  if (source && typeof source === 'object' && 'value' in source) return source.value;
  return source ?? fallback;
}

export function useFileOps({ getTarget, getDirectory, reload } = {}) {
  const busy = ref(false);
  const lastError = ref('');
  const conflict = ref(null);
  let conflictResolver = null;

  const target = () => valueOf(getTarget, 'container') || 'container';
  const directory = () => normalizeRemotePath(valueOf(getDirectory, '/'));
  const hasClipboard = computed(() => clipboardHasItems());
  const canPaste = computed(() => canPasteToTarget(target()));

  async function refresh() { if (typeof reload === 'function') await reload(); }

  function settleConflict(policy) {
    const resolver = conflictResolver;
    conflictResolver = null;
    conflict.value = null;
    if (resolver) resolver(policy === 'rename' || policy === 'overwrite' ? policy : null);
  }
  function resolveConflict(policy) { settleConflict(policy); }

  function askConflict(info, onConflict) {
    if (typeof onConflict === 'function') return Promise.resolve(onConflict(info));
    return new Promise((resolve) => {
      if (conflictResolver) conflictResolver(null);
      conflictResolver = resolve;
      conflict.value = info;
    });
  }

  async function runWithConflict(run, { conflictPolicy = 'error', onConflict } = {}) {
    let policy = conflictPolicy || 'error';
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const res = await run(policy);
      if (res && res.ok && res.data?.ok !== false) return res;
      if (res && res.status === 409 && res.data?.code === 'target_exists') {
        const next = await askConflict({
          message: res.data?.message || res.message || '目标路径已存在',
          conflicts: Array.isArray(res.data?.conflicts) ? res.data.conflicts : [],
        }, onConflict);
        if (next === 'rename' || next === 'overwrite') { policy = next; continue; }
        return { ok: false, canceled: true };
      }
      const message = res?.data?.message || res?.message || '操作失败';
      lastError.value = message;
      toast.error(message);
      return res || { ok: false };
    }
    return { ok: false };
  }

  function validateTransfer(kind, sourcePaths, destinationDirectory) {
    const paths = (Array.isArray(sourcePaths) ? sourcePaths : [sourcePaths]).filter(Boolean).map(normalizeRemotePath);
    const dest = normalizeRemotePath(destinationDirectory);
    if (!paths.length) { toast.error('未选择要操作的文件'); return null; }
    if (paths.every((p) => parentOf(p) === dest)) {
      toast.error('目标目录与源目录相同');
      return null;
    }
    if (paths.some((p) => dest === p || dest.startsWith(p + '/'))) {
      toast.error(kind === 'copy' ? '不能复制到自身或其子目录' : '不能移动到自身或其子目录');
      return null;
    }
    return { paths, dest };
  }

  async function transfer(kind, sourcePaths, destinationDirectory, options = {}) {
    const checked = validateTransfer(kind, sourcePaths, destinationDirectory);
    if (!checked) return false;
    busy.value = true;
    lastError.value = '';
    try {
      const res = await runWithConflict(async (conflictPolicy) => {
        const payload = {
          body: {
            sourcePaths: checked.paths,
            destinationDirectory: checked.dest,
            target: target(),
            conflictPolicy,
          },
        };
        return kind === "copy" ? http(API.files.copy, { method: 'POST', ...payload }) : http(API.files.move, { method: 'POST', ...payload });
      }, options);
      if (!res || !res.ok || res.canceled) return false;
      const count = Array.isArray(res.data?.results) ? res.data.results.length : checked.paths.length;
      toast.success(kind === 'move' ? `已移动 ${count} 项` : `已复制 ${count} 项`);
      await refresh();
      return true;
    } finally {
      busy.value = false;
    }
  }

  const copy = (sourcePaths, destinationDirectory, options = {}) => transfer('copy', sourcePaths, destinationDirectory, options);
  const move = (sourcePaths, destinationDirectory, options = {}) => transfer('move', sourcePaths, destinationDirectory, options);

  async function paste(destinationDirectory = null, options = {}) {
    if (!clipboardHasItems()) { toast.warning('剪贴板为空'); return false; }
    if (!canPaste.value) { toast.error('剪贴板来自其他目标环境，无法粘贴'); return false; }
    const dest = normalizeRemotePath(destinationDirectory ?? directory());
    if (normalizeRemotePath(filesClipboard.sourceDirectory) === dest) {
      toast.error('目标目录与源目录相同');
      return false;
    }
    const paths = filesClipboard.paths.slice();
    const mode = filesClipboard.mode;
    const ok = mode === 'cut'
      ? await move(paths, dest, options)
      : await copy(paths, dest, options);
    if (ok && mode === 'cut') clearFilesClipboard();
    return ok;
  }

  async function link({ sourcePath, destinationPath, linkKind = 'symbolic' } = {}) {
    if (!sourcePath || !destinationPath) { toast.error('缺少源路径或目标路径'); return false; }
    busy.value = true;
    try {
      const res = await http(API.files.link, {
        method: 'POST',
        body: {
          sourcePath: normalizeRemotePath(sourcePath),
          destinationPath: normalizeRemotePath(destinationPath),
          target: target(),
          linkKind: linkKind === 'hard' ? 'hard' : 'symbolic',
        },
      });
      if (!res.ok || res.data?.ok === false) { toast.error(res.data?.message || res.message || '创建链接失败'); return false; }
      toast.success(linkKind === 'hard' ? '已创建硬链接' : '已创建软链接');
      await refresh();
      return true;
    } finally {
      busy.value = false;
    }
  }

  async function extract({ archivePath, destinationDirectory = null, createSubfolder = false, entryPaths = null } = {}, options = {}) {
    if (!archivePath) { toast.error('缺少压缩包路径'); return false; }
    busy.value = true;
    try {
      const body = {
        archivePath: normalizeRemotePath(archivePath),
        destinationDirectory: destinationDirectory ? normalizeRemotePath(destinationDirectory) : null,
        createSubfolder: Boolean(createSubfolder),
        target: target(),
      };
      if (Array.isArray(entryPaths) && entryPaths.length) body.entryPaths = entryPaths;
      const res = await runWithConflict(async (conflictPolicy) => http(API.files.extract, {
        method: 'POST',
        body: { ...body, conflictPolicy },
      }), options);
      if (!res || !res.ok || res.canceled) return false;
      const count = Array.isArray(res.data?.results) ? res.data.results.length : 0;
      toast.success(count ? `已解压 ${count} 项` : '已解压');
      await refresh();
      return true;
    } finally {
      busy.value = false;
    }
  }

  async function compress({ sourcePaths, destinationPath = null, format = 'zip', compressionLevel = null, includeSymlinks = false } = {}, options = {}) {
    const paths = (Array.isArray(sourcePaths) ? sourcePaths : [sourcePaths]).filter(Boolean).map(normalizeRemotePath);
    if (!paths.length) { toast.error('未选择要压缩的文件'); return false; }
    busy.value = true;
    try {
      const body = {
        sourcePaths: paths,
        destinationPath: destinationPath ? normalizeRemotePath(destinationPath) : null,
        format: ['zip', 'tar', 'tar.gz'].includes(format) ? format : 'zip',
        target: target(),
        includeSymlinks: Boolean(includeSymlinks),
      };
      if (compressionLevel) body.compressionLevel = compressionLevel;
      const res = await runWithConflict(async (conflictPolicy) => http(API.files.compress, {
        method: 'POST',
        body: { ...body, conflictPolicy },
      }), options);
      if (!res || !res.ok || res.canceled) return false;
      toast.success('已压缩');
      await refresh();
      return true;
    } finally {
      busy.value = false;
    }
  }

  return {
    busy, lastError, conflict, hasClipboard, canPaste,
    copy, move, paste, link, extract, compress, resolveConflict,
  };
}
