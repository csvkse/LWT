/**
 * 全站统一悬浮操作注册表（零构建 Vanilla ESM + Vue 响应式）。
 *
 * 约定：
 * - 外部页面 / 插件只调用 registerFloatingAction(descriptor)，不直接定位 DOM；
 * - 同 id 重复注册为幂等覆盖，旧 unregister 函数因 token 失配不会误删新项；
 * - 路由过滤通过 bindFloatingActionRouter(router) 绑定当前路径；
 * - 组件内接入可使用 useFloatingActionRegistration() 在卸载时自动清理。
 */
import { computed, getCurrentScope, onScopeDispose, reactive } from 'vue';

const VALID_VARIANTS = new Set(['primary', 'secondary', 'accent']);
const VALID_SHORTCUTS = new Set(['double-tap', 'long-press']);

const state = reactive({ items: {}, routePath: '' });
const tokens = new Map();
let sequence = 0;
let routerUnbind = null;

function normalizeId(rawId) {
  const id = String(rawId == null ? '' : rawId).trim();
  if (!id || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id)) {
    throw new Error('registerFloatingAction: id 必填且只能包含字母、数字、._:-');
  }
  return id;
}

function normalizeDescriptor(input) {
  if (!input || typeof input !== 'object') {
    throw new TypeError('registerFloatingAction: descriptor 必须是对象');
  }
  const id = normalizeId(input.id);
  const order = Number.isFinite(Number(input.order)) ? Number(input.order) : 100;
  const priority = Number.isFinite(Number(input.priority)) ? Number(input.priority) : 0;
  const label = String(input.label == null ? id : input.label).trim() || id;
  const rawBadge = Number(input.badgeCount);
  const badgeCount = Number.isFinite(rawBadge) && rawBadge > 0 ? Math.floor(rawBadge) : 0;
  const dataAttrs = {};
  if (input.dataAttrs && typeof input.dataAttrs === 'object' && !Array.isArray(input.dataAttrs)) {
    for (const [key, value] of Object.entries(input.dataAttrs)) {
      if (!/^data-[a-z0-9-]+$/i.test(key) || value == null) continue;
      dataAttrs[key] = value;
    }
  }
  return {
    id,
    label,
    icon: String(input.icon || 'plus'),
    priority,
    order,
    variant: VALID_VARIANTS.has(input.variant) ? input.variant : 'primary',
    visible: input.visible === undefined ? true : input.visible,
    disabled: input.disabled === undefined ? false : input.disabled,
    badgeDotClass: input.badgeDotClass == null ? '' : String(input.badgeDotClass),
    badgeCount,
    ariaLabel: String(input.ariaLabel || label),
    dataAttrs,
    onClick: typeof input.onClick === 'function' ? input.onClick : null,
    mobileGroup: String(input.mobileGroup || 'default'),
    mobileOnly: Boolean(input.mobileOnly),
    desktopOnly: Boolean(input.desktopOnly),
    pinBottom: Boolean(input.pinBottom),
    shortcut: VALID_SHORTCUTS.has(input.shortcut) ? input.shortcut : '',
    route: input.route !== undefined ? input.route : (input.routes !== undefined ? input.routes : null),
    autoDisposeOnRouteLeave: Boolean(input.autoDisposeOnRouteLeave),
  };
}

export function matchesFloatingActionRoute(routeSpec, path) {
  if (!routeSpec) return true;
  const current = String(path || '/');
  if (typeof routeSpec === 'function') return Boolean(routeSpec(current));
  if (routeSpec instanceof RegExp) return routeSpec.test(current);
  const list = Array.isArray(routeSpec) ? routeSpec : [routeSpec];
  return list.some((spec) => {
    if (spec instanceof RegExp) return spec.test(current);
    const prefix = String(spec || '');
    if (!prefix) return true;
    if (prefix === '/') return current === '/';
    if (prefix.endsWith('*')) return current.startsWith(prefix.slice(0, -1));
    return current === prefix || current.startsWith(`${prefix}/`);
  });
}

export function isFloatingActionVisible(descriptor, routePath = state.routePath) {
  if (!descriptor) return false;
  if (!matchesFloatingActionRoute(descriptor.route, routePath)) return false;
  if (typeof descriptor.visible === 'function') {
    try {
      return Boolean(descriptor.visible(routePath));
    } catch {
      return false;
    }
  }
  return Boolean(descriptor.visible);
}

function compareEntries(a, b) {
  if (a.pinBottom !== b.pinBottom) return a.pinBottom ? 1 : -1;
  if (a.priority !== b.priority) return b.priority - a.priority;
  if (a.order !== b.order) return a.order - b.order;
  return a._seq - b._seq;
}

function stripInternal(entry) {
  const { _seq, ...rest } = entry;
  return rest;
}

export function listFloatingActions(routePath = state.routePath) {
  return Object.values(state.items)
    .filter((entry) => isFloatingActionVisible(entry, routePath))
    .sort(compareEntries)
    .map(stripInternal);
}

/** 响应式排序后的可见悬浮操作列表（priority 高者在前，其次 order 小者在前）。 */
export function useFloatingActions() {
  return computed(() => listFloatingActions());
}

/** 注册悬浮操作，返回幂等 unregister；同 id 再次注册会覆盖旧项。 */
export function registerFloatingAction(descriptor) {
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

export function unregisterFloatingAction(id) {
  const key = String(id);
  if (!Object.prototype.hasOwnProperty.call(state.items, key)) return false;
  tokens.delete(key);
  delete state.items[key];
  return true;
}

export function updateFloatingAction(id, patch) {
  const key = String(id);
  const current = state.items[key];
  if (!current || !patch || typeof patch !== 'object') return false;
  const merged = normalizeDescriptor({ ...stripInternal(current), ...patch, id: key });
  state.items[key] = { ...merged, _seq: current._seq };
  return true;
}

export function getFloatingAction(id) {
  const entry = state.items[String(id)];
  return entry ? stripInternal(entry) : null;
}

function pruneRouteScopedActions(routePath) {
  for (const entry of Object.values(state.items)) {
    if (!entry.autoDisposeOnRouteLeave || !entry.route) continue;
    if (!matchesFloatingActionRoute(entry.route, routePath)) unregisterFloatingAction(entry.id);
  }
}

export function setFloatingActionRoutePath(path) {
  const next = String(path || '/');
  if (state.routePath === next) return;
  state.routePath = next;
  pruneRouteScopedActions(next);
}

/** 绑定 vue-router：同步当前路径，并清理声明了 autoDisposeOnRouteLeave 的离线路由项。 */
export function bindFloatingActionRouter(router) {
  if (routerUnbind) {
    try { routerUnbind(); } catch { /* ignore */ }
    routerUnbind = null;
  }
  if (!router || typeof router.afterEach !== 'function') return () => {};
  const initial = router.currentRoute && router.currentRoute.value;
  if (initial && initial.path) setFloatingActionRoutePath(initial.path);
  const removeHook = router.afterEach((to) => {
    if (to && to.path) setFloatingActionRoutePath(to.path);
  });
  routerUnbind = typeof removeHook === 'function' ? removeHook : null;
  return () => {
    if (routerUnbind === removeHook) routerUnbind = null;
    if (typeof removeHook === 'function') removeHook();
  };
}

/**
 * 组件内注册便捷函数：自动在 effect scope 销毁（组件卸载）时反注册。
 */
export function useFloatingActionRegistration(descriptorOrFactory) {
  const raw = typeof descriptorOrFactory === 'function' ? descriptorOrFactory() : descriptorOrFactory;
  let unregister = raw ? registerFloatingAction(raw) : null;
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
    setVisible(visible) {
      if (id) updateFloatingAction(id, { visible });
    },
    update(patch) {
      if (id) updateFloatingAction(id, patch);
    },
  };
}

export function resetFloatingActions() {
  for (const id of Object.keys(state.items)) delete state.items[id];
  tokens.clear();
  state.routePath = '';
  sequence = 0;
}
