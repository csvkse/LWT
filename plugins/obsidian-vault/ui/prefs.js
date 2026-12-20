import { apiUrl, withAuthQuery } from './runtime.js';

// 后端 preferences.json 持久化客户端：localStorage 乐观缓存 + 防抖深度 PATCH 合并 + 安全默认值归一化。

const LS_KEY = 'obs_vault_prefs_v1';

export function defaultPrefs() {
  return {
    schemaVersion: 1,
    revision: 0,
    layout: {
      leftWidth: 280,
      rightWidth: 260,
      leftCollapsed: false,
      rightCollapsed: false,
      leftTab: 'files',
      rightTab: 'outline',
      hideBoundFolderNotes: true,
      hideDotDirs: true,
      treeSort: 'name-asc',
    },
    editor: {
      defaultMode: 'live',
      fontSize: 15,
      lineWidth: 820,
    },
    outline: {
      autoFollowScroll: true,
      showGuideLines: true,
      collapsedByNote: {},
    },
    vaults: {},
  };
}

function deepMerge(target, patch) {
  const out = { ...target };
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function createPrefsStore({ api }) {
  let state = defaultPrefs();
  let pendingPatch = {};
  let timer = null;

  try {
    const cached = localStorage.getItem(LS_KEY);
    if (cached) state = deepMerge(defaultPrefs(), JSON.parse(cached));
  } catch { /* ignore */ }

  function writeLocal() {
    try { localStorage.setItem(LS_KEY, JSON.stringify(state)); } catch { /* ignore */ }
  }

  async function load() {
    try {
      const remote = await api('preferences');
      if (remote && typeof remote === 'object') {
        state = deepMerge(defaultPrefs(), remote);
        writeLocal();
      }
    } catch { /* keep local fallback */ }
    return state;
  }

  async function flush() {
    if (!Object.keys(pendingPatch).length) return state;
    const payload = pendingPatch;
    pendingPatch = {};
    try {
      const updated = await api('preferences', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      if (updated && typeof updated === 'object') {
        state = deepMerge(defaultPrefs(), updated);
        writeLocal();
      }
    } catch {
      // 失败保留本地状态，下一次变更重试
    }
    return state;
  }

  function patch(partial, immediate = false) {
    state = deepMerge(state, partial);
    pendingPatch = deepMerge(pendingPatch, partial);
    writeLocal();
    clearTimeout(timer);
    if (immediate) return flush();
    timer = setTimeout(() => { void flush(); }, 350);
    return Promise.resolve(state);
  }

  async function reset() {
    clearTimeout(timer);
    pendingPatch = {};
    try {
      const next = await api('preferences/reset', { method: 'POST' });
      state = deepMerge(defaultPrefs(), next);
    } catch {
      state = defaultPrefs();
    }
    writeLocal();
    return state;
  }

  window.addEventListener('beforeunload', () => {
    if (Object.keys(pendingPatch).length && navigator.sendBeacon) {
      const blob = new Blob([JSON.stringify(pendingPatch)], { type: 'application/json' });
      navigator.sendBeacon(withAuthQuery(apiUrl('preferences')), blob);
    }
  });

  return {
    get: () => state,
    load,
    patch,
    flush,
    reset,
    getVaultPrefs: (vaultId) => state.vaults?.[vaultId] || {},
    patchVault: (vaultId, partial, immediate = false) => {
      if (!vaultId) return Promise.resolve(state);
      return patch({ vaults: { [vaultId]: partial } }, immediate);
    },
  };
}
