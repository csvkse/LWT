import { normalizeRemotePath, parentOf } from '../composables/useFileOps.js';
import { isSameOrDescendantPath } from '../composables/useDirectoryTree.js';

export const INTERNAL_MIME = 'application/x-lwt-entries';

function listTypes(dataTransfer) {
  const raw = dataTransfer?.types;
  if (!raw) return [];
  return Array.from(raw, (t) => String(t));
}

export function classifyDragTransfer(dataTransfer, internalActive = false) {
  const types = listTypes(dataTransfer);
  if (internalActive || types.includes(INTERNAL_MIME)) return 'internal';
  if (types.includes('Files')) return 'external';
  return 'none';
}

export function resolveDropAction({
  kind = 'none',
  sourcePaths = [],
  sourceTarget = 'container',
  dragMode = 'move',
  destPath = '/',
  destTarget = 'container',
  isReadOnly = false,
  virtualRoot = false,
} = {}) {
  if (kind === 'none') return { allowed: false, mode: 'none', reason: '' };
  if (virtualRoot) return { allowed: false, mode: 'none', reason: '虚拟根目录不支持拖放' };
  if (isReadOnly) return { allowed: false, mode: 'none', reason: '只读目录禁止写入' };

  const dest = normalizeRemotePath(destPath);
  if (kind === 'external') {
    return { allowed: true, mode: 'upload', reason: '' };
  }

  if (String(sourceTarget || 'container') !== String(destTarget || 'container')) {
    return { allowed: false, mode: 'none', reason: '不支持跨环境拖拽' };
  }

  const paths = (Array.isArray(sourcePaths) ? sourcePaths : []).filter(Boolean).map(normalizeRemotePath);
  if (!paths.length) return { allowed: false, mode: 'none', reason: '' };
  if (paths.some((p) => isSameOrDescendantPath(dest, p))) {
    return { allowed: false, mode: 'none', reason: '不能拖入自身或其子目录' };
  }
  if (paths.every((p) => parentOf(p) === dest)) {
    return { allowed: false, mode: 'none', reason: '已在当前目录' };
  }
  return { allowed: true, mode: dragMode === 'copy' ? 'copy' : 'move', reason: '' };
}

function readEntryBatch(reader) {
  return new Promise((resolve) => {
    try {
      reader.readEntries((batch) => resolve(Array.isArray(batch) ? batch : []), () => resolve([]));
    } catch {
      resolve([]);
    }
  });
}

function readFileEntry(fileEntry) {
  return new Promise((resolve) => {
    try {
      fileEntry.file((file) => resolve(file || null), () => resolve(null));
    } catch {
      resolve(null);
    }
  });
}

async function traverseFsEntry(entry, prefix = '', out = []) {
  if (!entry) return out;
  if (entry.isFile) {
    const file = await readFileEntry(entry);
    if (file) out.push({ file, relativeDir: prefix });
    return out;
  }
  if (entry.isDirectory && typeof entry.createReader === 'function') {
    const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
    const reader = entry.createReader();
    while (true) {
      const batch = await readEntryBatch(reader);
      if (!batch.length) break;
      for (const child of batch) {
        await traverseFsEntry(child, nextPrefix, out);
      }
    }
  }
  return out;
}

export async function collectDroppedFiles(dataTransfer) {
  const items = Array.from(dataTransfer?.items || []);
  const entries = items
    .map((item) => (item && item.kind === 'file' && typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null))
    .filter(Boolean);

  if (entries.length && entries.some((e) => e.isDirectory)) {
    const out = [];
    for (const entry of entries) {
      await traverseFsEntry(entry, '', out);
    }
    return out;
  }

  return Array.from(dataTransfer?.files || [])
    .filter(Boolean)
    .map((file) => ({ file, relativeDir: '' }));
}

export function readInternalPayload(dataTransfer, fallback) {
  try {
    const raw = dataTransfer?.getData?.(INTERNAL_MIME);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed?.paths) && parsed.paths.length) {
        return { paths: parsed.paths, target: parsed.target || 'container' };
      }
    }
  } catch {
    // 某些浏览器在 dragover 阶段限制读取自定义 MIME，回退内存态
  }
  return fallback;
}
