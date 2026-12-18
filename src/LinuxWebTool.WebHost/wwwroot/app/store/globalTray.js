/**
 * 全局快捷托盘注册表（零构建 Vanilla ESM + Vue 响应式，纯内存态遵守 FE-STORAGE）。
 *
 * 约定：
 * - 任意全局功能或插件通过 registerGlobalTrayItem(descriptor) 声明式接入托盘；
 * - 同 id 重复注册为幂等覆盖，旧 unregister 因 token 失配不会误删新项；
 * - 内置支持「快捷工具(tools)」「系统与辅助(system)」「插件扩展(extensions)」分区；
 * - 聚合 badgeCount 与最严重 badgeDotClass 供唯一悬浮球（FloatingActionDock）呈现。
 */
import { computed, getCurrentScope, onScopeDispose, reactive } from 'vue';

export const GLOBAL_TRAY_ACTION_ID = 'global-tray';
export const DEFAULT_TRAY_SECTIONS = Object.freeze([
  { key: 'tools', label: '快捷工具', order: 10 },
  { key: 'extensions', label: '扩展功能', order: 20 },
  { key: 'system', label: '系统与快捷', order: 30 },
]);

const DOT_SEVERITY = Object.freeze({
  danger: 3,
  busy: 2,
  warning: 1,
  none: 0,
});

const state = reactive({
  items: {},
  sections: {},
  open: false,
  overlay: '', // '' | 'terminal' | 'files'
  overlayExpanded: false,
  overlaySize: { width: 760, height: 480 },
  lastRoute: '/',
});

const tokens = new Map();
let sequence = 0;

function normalizeId(rawId) {
  const id = String(rawId == null ? '' : rawId).trim();
  if (!id || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id)) {
    throw new Error('registerGlobalTrayItem: id 必填且只能包含字母、数字、._:-');
  }
  return id;
}

function normalizeDescriptor(input) {
  if (!input || typeof input !== 'object') {
    throw new TypeError('registerGlobalTrayItem: descriptor 必须是对象');
  }
  const id = normalizeId(input.id);
  const order = Number.isFinite(Number(input.order)) ? Number(input.order) : 100;
  const priority = Number.isFinite(Number(input.priority)) ? Number(input.priority) : 0;
  const label = String(input.label == null ? id : input.label).trim() || id;
  return {
    id,
    label,
    description: input.description == null ? '' : String(input.description).trim(),
    icon: String(input.icon || 'puzzle'),
    section: String(input.section || 'extensions').trim() || 'extensions',
    priority,
    order,
    visible: input.visible === undefined ? true : input.visible,
    disabled: input.disabled === undefined ? false : input.disabled,
    active: input.active === undefined ? false : input.active,
    badgeCount: input.badgeCount === undefined ? 0 : input.badgeCount,
    badgeDotClass: input.badgeDotClass === undefined ? '' : input.badgeDotClass,
    shortcutHint: input.shortcutHint == null ? '' : String(input.shortcutHint).trim(),
    keepTrayOpen: Boolean(input.keepTrayOpen),
    supportsOverlay: Boolean(input.supportsOverlay),
    onClick: typeof input.onClick === 'function' ? input.onClick : null,
    onOverlay: typeof input.onOverlay === 'function' ? input.onOverlay : null,
  };
}

function evalVal(val, ctx, fallback) {
  if (typeof val === 'function') {
    try { return val(ctx); } catch { return fallback; }
  }
  return val;
}

function classifyDot(cls) {
  const s = String(cls || '');
  if (!s) return 0;
  if (s.includes('danger')) return DOT_SEVERITY.danger;
  if (s.includes('action') || s.includes('pulse')) return DOT_SEVERITY.busy;
  if (s.includes('warning')) return DOT_SEVERITY.warning;
  return DOT_SEVERITY.warning;
}

function compareItems(a, b) {
  if (a.priority !== b.priority) return b.priority - a.priority;
  if (a.order !== b.order) return a.order - b.order;
  return a._seq - b._seq;
}

export function registerGlobalTraySection(key, label, order = 50) {
  const k = normalizeId(key);
  state.sections[k] = { key: k, label: String(label || k).trim() || k, order: Number(order) || 50 };
}

export function registerGlobalTrayItem(descriptor) {
  const normalized = normalizeDescriptor(descriptor);
  const token = Symbol(normalized.id);
  sequence += 1;
  state.items[normalized.id] = { ...normalized, _seq: sequence };
  tokens.set(normalized.id, token);
  return function unregister() {
    if (tokens.get(normalized.id) !== token) return false;
    tokens.delete(normalized.id);
    delete state.items[normalized.id];
    return true;
  };
}

export function unregisterGlobalTrayItem(id) {
  const key = String(id);
  if (!Object.prototype.hasOwnProperty.call(state.items, key)) return false;
  tokens.delete(key);
  delete state.items[key];
  return true;
}

export function updateGlobalTrayItem(id, patch) {
  const key = String(id);
  const current = state.items[key];
  if (!current || !patch || typeof patch !== 'object') return false;
  const { _seq, ...rest } = current;
  const merged = normalizeDescriptor({ ...rest, ...patch, id: key });
  state.items[key] = { ...merged, _seq };
  return true;
}

export function getGlobalTrayItem(id) {
  const entry = state.items[String(id)];
  if (!entry) return null;
  const { _seq, ...rest } = entry;
  return rest;
}

export function listGlobalTrayItems(ctx = null, sectionFilter = '') {
  return Object.values(state.items)
    .filter((entry) => {
      if (sectionFilter && entry.section !== sectionFilter) return false;
      return Boolean(evalVal(entry.visible, ctx, false));
    })
    .sort(compareItems)
    .map((entry) => {
      const { _seq, ...rest } = entry;
      const rawBadge = Number(evalVal(rest.badgeCount, ctx, 0));
      return {
        ...rest,
        badgeCount: Number.isFinite(rawBadge) && rawBadge > 0 ? Math.floor(rawBadge) : 0,
        badgeDotClass: String(evalVal(rest.badgeDotClass, ctx, '') || ''),
        active: Boolean(evalVal(rest.active, ctx, false)),
        disabled: Boolean(evalVal(rest.disabled, ctx, false)),
      };
    });
}

export function listGlobalTrayGroups(ctx = null) {
  const all = listGlobalTrayItems(ctx);
  const metaMap = new Map();
  for (const s of DEFAULT_TRAY_SECTIONS) metaMap.set(s.key, s);
  for (const s of Object.values(state.sections)) metaMap.set(s.key, s);

  const buckets = new Map();
  for (const item of all) {
    if (!buckets.has(item.section)) buckets.set(item.section, []);
    buckets.get(item.section).push(item);
  }
  return Array.from(buckets.entries())
    .map(([key, items]) => {
      const meta = metaMap.get(key) || { key, label: key, order: 99 };
      return { key: meta.key, label: meta.label, order: meta.order, items };
    })
    .sort((a, b) => a.order - b.order);
}

export function getAggregatedTrayStatus(ctx = null, extraCount = 0) {
  const items = listGlobalTrayItems(ctx);
  let badgeCount = Math.max(0, Math.floor(Number(extraCount) || 0));
  let bestDot = '';
  let bestSeverity = 0;
  for (const item of items) {
    badgeCount += item.badgeCount || 0;
    const sev = classifyDot(item.badgeDotClass);
    if (sev > bestSeverity) {
      bestSeverity = sev;
      bestDot = item.badgeDotClass;
    }
  }
  return { badgeCount, badgeDotClass: bestDot, count: items.length };
}

export const globalTrayOpen = computed({
  get: () => state.open,
  set: (v) => { state.open = Boolean(v); },
});

export function openGlobalTray() { state.open = true; return true; }
export function closeGlobalTray() { state.open = false; return false; }
export function toggleGlobalTray() { state.open = !state.open; return state.open; }

// Phase 2: 原地浮窗控制器（'terminal' | 'files' | ''）
export const globalOverlay = computed({
  get: () => state.overlay,
  set: (v) => { state.overlay = (v === 'terminal' || v === 'files') ? v : ''; },
});
export const globalOverlayExpanded = computed({
  get: () => state.overlayExpanded,
  set: (v) => { state.overlayExpanded = Boolean(v); },
});
export function openGlobalOverlay(kind) {
  if (kind !== 'terminal' && kind !== 'files') return false;
  state.overlay = kind;
  state.open = false;
  return true;
}
export function closeGlobalOverlay() { state.overlay = ''; state.overlayExpanded = false; }
export function toggleGlobalOverlay(kind) {
  if (state.overlay === kind) { closeGlobalOverlay(); return ''; }
  openGlobalOverlay(kind);
  return state.overlay;
}
export function setGlobalOverlayExpanded(expanded) { state.overlayExpanded = Boolean(expanded); }

export function useGlobalTrayRegistration(descriptorOrFactory) {
  const raw = typeof descriptorOrFactory === 'function' ? descriptorOrFactory() : descriptorOrFactory;
  let unregister = raw ? registerGlobalTrayItem(raw) : null;
  const id = raw && raw.id != null ? String(raw.id) : '';
  const cleanup = () => {
    if (!unregister) return;
    const fn = unregister;
    unregister = null;
    fn();
  };
  if (getCurrentScope()) onScopeDispose(cleanup);
  return {
    unregister: cleanup,
    update(patch) { if (id) updateGlobalTrayItem(id, patch); },
  };
}

export function resetGlobalTray() {
  for (const id of Object.keys(state.items)) delete state.items[id];
  for (const k of Object.keys(state.sections)) delete state.sections[k];
  tokens.clear();
  state.open = false;
  state.overlay = '';
  state.overlayExpanded = false;
  sequence = 0;
}

export { state as globalTrayState };
