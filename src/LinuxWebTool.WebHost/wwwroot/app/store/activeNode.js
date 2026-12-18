// 全局当前操作节点状态：默认本机（null），切换远程节点后由 api/client.js 透明改写请求路径。
// 持久化仅通过 client.js 的 readUiStorage / writeUiStorage，禁止直接访问浏览器存储。
import { computed, reactive } from 'vue';
import { http, readUiStorage, writeUiStorage, removeUiStorage } from '../api/client.js';
import { API, LS_KEYS, setActiveNodeRoute } from '../config.js';
import { toast } from './toast.js';

function normalizeNode(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').trim();
  if (!id) return null;
  return {
    id,
    name: String(raw.name || raw.nodeId || id),
    endpoint: String(raw.endpoint || ''),
    mode: String(raw.mode || 'agent'),
    version: String(raw.version || raw.lastVersion || ''),
  };
}

const state = reactive({
  activeNode: null,
  nodes: [],
  loading: false,
  loaded: false,
});

const persisted = normalizeNode(readUiStorage(LS_KEYS.activeNode, null));
if (persisted) {
  state.activeNode = persisted;
  setActiveNodeRoute(persisted);
}

export const activeNode = computed(() => state.activeNode);
export const nodes = computed(() => state.nodes);
export const nodesLoading = computed(() => state.loading);
export const nodesLoaded = computed(() => state.loaded);

export function setActiveNode(node) {
  const normalized = normalizeNode(node);
  state.activeNode = normalized;
  if (normalized) {
    writeUiStorage(LS_KEYS.activeNode, normalized);
    setActiveNodeRoute(normalized);
  } else {
    removeUiStorage(LS_KEYS.activeNode);
    setActiveNodeRoute(null);
  }
  return normalized;
}

export function resetToLocal() {
  return setActiveNode(null);
}

export function findNode(id) {
  if (!id) return null;
  return state.nodes.find((node) => node.id === id) || null;
}

export async function refreshNodes({ silent = true } = {}) {
  if (state.loading) return state.nodes;
  state.loading = true;
  try {
    const result = await http(API.nodes.list, { method: 'GET', suppressErrorToast: silent });
    if (result.ok && Array.isArray(result.data)) {
      state.nodes = result.data;
      state.loaded = true;
      if (state.activeNode) {
        const fresh = result.data.find((node) => node.id === state.activeNode.id);
        if (fresh) {
          const updated = normalizeNode(fresh);
          if (updated) {
            state.activeNode = updated;
            writeUiStorage(LS_KEYS.activeNode, updated);
            setActiveNodeRoute(updated);
          }
        }
      }
    } else if (!result.ok && !silent) {
      toast.error(result.message || '加载远程节点列表失败');
    }
    return state.nodes;
  } finally {
    state.loading = false;
  }
}
