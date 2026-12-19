import { computed, ref, shallowRef } from 'vue';
import { http } from '../api/client.js';
import { API } from '../config.js';
import { joinRemotePath, normalizeRemotePath } from './useFileOps.js';

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function ancestorChain(path) {
  const norm = normalizeRemotePath(path);
  if (norm === '/') return ['/'];
  const parts = norm.split('/').filter(Boolean);
  const chain = ['/'];
  let acc = '';
  for (const part of parts) {
    acc += `/${part}`;
    chain.push(acc);
  }
  return chain;
}

export function isSameOrDescendantPath(candidate, base) {
  const c = normalizeRemotePath(candidate);
  const b = normalizeRemotePath(base);
  if (b === '/') return c === '/' || c.startsWith('/');
  return c === b || c.startsWith(`${b}/`);
}

export function createDisabledPathMatcher(disabledPaths) {
  const list = (Array.isArray(disabledPaths) ? disabledPaths : [])
    .filter((p) => typeof p === 'string' && p.trim())
    .map(normalizeRemotePath);
  return (path) => {
    if (!list.length) return false;
    const norm = normalizeRemotePath(path);
    return list.some((base) => isSameOrDescendantPath(norm, base));
  };
}

export function flattenDirectoryTree(nodesByPath, expandedSet, filterText = '') {
  const q = String(filterText || '').trim().toLowerCase();
  const rows = [];

  function visit(path, depth, ancestorMatched) {
    const node = nodesByPath[path];
    if (!node) return;
    const isExpanded = expandedSet.has(path);
    const nameLower = String(node.name || '/').toLowerCase();
    const selfMatched = !q || nameLower.includes(q);
    if (!q || selfMatched || ancestorMatched || path === '/') {
      rows.push({
        path,
        name: node.name || '/',
        depth,
        isExpanded,
        loaded: Boolean(node.loaded),
        loading: Boolean(node.loading),
        error: node.error || '',
        isSymlink: Boolean(node.isSymlink),
        isReadOnly: Boolean(node.isReadOnly),
        isVirtualRoot: Boolean(node.isVirtualRoot),
        hasSubdirs: typeof node.hasSubdirs === 'boolean' ? node.hasSubdirs : null,
        childCount: Array.isArray(node.children) ? node.children.length : 0,
      });
    }
    if (!isExpanded || !Array.isArray(node.children)) return;
    for (const childPath of node.children) {
      visit(childPath, depth + 1, selfMatched || ancestorMatched);
    }
  }

  visit('/', 0, false);
  return rows;
}

export function useDirectoryTree({ getTarget, getDisabledPaths, onSelect } = {}) {
  const nodesByPath = ref({});
  const expanded = shallowRef(new Set(['/']));
  const selectedPath = ref('/');
  const filterText = ref('');
  const creatingIn = ref('');
  const creatingBusy = ref(false);
  const inFlight = new Map();
  let epoch = 0;

  const targetOf = () => {
    const raw = typeof getTarget === 'function' ? getTarget() : (getTarget?.value ?? getTarget);
    return String(raw || 'container');
  };

  const disabledMatcher = computed(() => {
    const raw = typeof getDisabledPaths === 'function' ? getDisabledPaths() : (getDisabledPaths?.value ?? getDisabledPaths);
    return createDisabledPathMatcher(raw);
  });

  function isPathDisabled(path) {
    return disabledMatcher.value(path);
  }

  function ensureRootNode() {
    if (!nodesByPath.value['/']) {
      nodesByPath.value = {
        ...nodesByPath.value,
        '/': { path: '/', name: '/', loaded: false, loading: false, error: '', children: [], isReadOnly: false, isVirtualRoot: false },
      };
    }
  }

  function reset() {
    epoch += 1;
    inFlight.clear();
    expanded.value = new Set(['/']);
    nodesByPath.value = {
      '/': { path: '/', name: '/', loaded: false, loading: false, error: '', children: [], isReadOnly: false, isVirtualRoot: false },
    };
  }

  async function loadChildren(rawPath, { force = false } = {}) {
    const path = normalizeRemotePath(rawPath);
    ensureRootNode();
    const existing = nodesByPath.value[path];
    if (existing?.loaded && !force) return true;
    const key = `${epoch}:${targetOf()}:${path}`;
    if (inFlight.has(key)) return inFlight.get(key);

    const currentEpoch = epoch;
    const prev = existing || { path, name: path === '/' ? '/' : path.split('/').pop(), children: [] };
    nodesByPath.value = {
      ...nodesByPath.value,
      [path]: { ...prev, loading: true, error: '' },
    };

    const promise = (async () => {
      try {
        const res = await http(API.files.list, {
          method: 'GET',
          params: { path, target: targetOf(), dirsOnly: 'true' },
        });
        if (currentEpoch !== epoch) return false;
        if (!res?.ok || !res.data || !Array.isArray(res.data.entries)) {
          const msg = res?.data?.message || res?.message || '目录加载失败';
          nodesByPath.value = {
            ...nodesByPath.value,
            [path]: { ...prev, loading: false, loaded: false, error: msg },
          };
          return false;
        }
        const dirs = res.data.entries
          .filter((e) => e && e.isDirectory && e.path)
          .sort((a, b) => collator.compare(String(a.name || ''), String(b.name || '')));
        const nextMap = { ...nodesByPath.value };
        const childPaths = [];
        for (const dir of dirs) {
          const childPath = normalizeRemotePath(dir.path);
          childPaths.push(childPath);
          const oldChild = nextMap[childPath];
          const childHasSubdirs = typeof dir.hasSubdirs === 'boolean' ? dir.hasSubdirs : (oldChild?.hasSubdirs ?? null);
          nextMap[childPath] = oldChild
            ? { ...oldChild, name: dir.name || oldChild.name, isSymlink: Boolean(dir.isSymlink), hasSubdirs: childHasSubdirs }
            : {
                path: childPath,
                name: dir.name || childPath.split('/').pop() || '/',
                loaded: false,
                loading: false,
                error: '',
                children: [],
                isSymlink: Boolean(dir.isSymlink),
                isReadOnly: false,
                isVirtualRoot: false,
                hasSubdirs: childHasSubdirs,
              };
        }
        nextMap[path] = {
          ...prev,
          path,
          name: path === '/' ? (res.data.isVirtualRoot ? '磁盘' : '/') : (prev.name || path.split('/').pop()),
          loaded: true,
          loading: false,
          error: '',
          children: childPaths,
          hasSubdirs: childPaths.length > 0,
          isReadOnly: res.data.isReadOnly === true,
          isVirtualRoot: res.data.isVirtualRoot === true,
        };
        nodesByPath.value = nextMap;
        return true;
      } catch (err) {
        if (currentEpoch !== epoch) return false;
        nodesByPath.value = {
          ...nodesByPath.value,
          [path]: { ...prev, loading: false, loaded: false, error: err?.message || '目录加载失败' },
        };
        return false;
      } finally {
        inFlight.delete(key);
      }
    })();

    inFlight.set(key, promise);
    return promise;
  }

  async function toggleExpand(rawPath) {
    const path = normalizeRemotePath(rawPath);
    const next = new Set(expanded.value);
    if (next.has(path)) {
      next.delete(path);
      expanded.value = next;
      return;
    }
    next.add(path);
    expanded.value = next;
    await loadChildren(path);
  }

  async function expandPathChain(rawPath, { select = true } = {}) {
    const path = normalizeRemotePath(rawPath);
    const chain = ancestorChain(path);
    const next = new Set(expanded.value);
    for (const seg of chain) next.add(seg);
    expanded.value = next;
    for (const seg of chain) {
      const ok = await loadChildren(seg);
      if (!ok) break;
    }
    if (select) {
      selectedPath.value = path;
      if (typeof onSelect === 'function') onSelect(path);
    }
  }

  function selectPath(rawPath) {
    const path = normalizeRemotePath(rawPath);
    selectedPath.value = path;
    if (typeof onSelect === 'function') onSelect(path);
  }

  async function createFolder(parentRaw, nameRaw) {
    const parent = normalizeRemotePath(parentRaw || selectedPath.value || '/');
    const name = String(nameRaw || '').trim();
    if (!name || name.includes('/') || name === '.' || name === '..') {
      return { ok: false, message: '请输入有效的文件夹名称' };
    }
    const newPath = joinRemotePath(parent, name);
    creatingBusy.value = true;
    try {
      const res = await http(API.files.mkdir, {
        method: 'POST',
        body: { path: newPath, target: targetOf() },
      });
      if (!res?.ok) {
        return { ok: false, message: res?.data?.message || res?.message || '创建文件夹失败' };
      }
      await loadChildren(parent, { force: true });
      const next = new Set(expanded.value);
      next.add(parent);
      expanded.value = next;
      creatingIn.value = '';
      if (!isPathDisabled(newPath)) {
        selectPath(newPath);
      }
      return { ok: true, path: newPath };
    } catch (err) {
      return { ok: false, message: err?.message || '创建文件夹失败' };
    } finally {
      creatingBusy.value = false;
    }
  }

  function collapseAll() {
    expanded.value = new Set(['/']);
  }

  const visibleNodes = computed(() => flattenDirectoryTree(nodesByPath.value, expanded.value, filterText.value));

  return {
    nodesByPath,
    expanded,
    selectedPath,
    filterText,
    creatingIn,
    creatingBusy,
    visibleNodes,
    isPathDisabled,
    reset,
    loadChildren,
    toggleExpand,
    expandPathChain,
    selectPath,
    createFolder,
    collapseAll,
  };
}
