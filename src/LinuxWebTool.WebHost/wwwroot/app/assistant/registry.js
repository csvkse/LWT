// 前端 UI Action Registry 与内置 ui.* 受控原语（无构建、无第三方依赖）。
import { ERROR_CODES, RISK, redactString, truncateString } from './policy.js';
import { discoverSameOriginIframes } from './registry-iframe.js';
import {
  attrOf,
  childElements,
  collectActionLabels,
  collectText,
  domSignature,
  fire,
  hasAttr,
  isDisabled,
  isInteractiveElement,
  isSensitiveElement,
  isSkippedTag,
  makeRef,
  nodeMatchesKeyword,
  roleOf,
  semanticTitleOf,
  tagOf,
} from './registry-dom.js';

const REF_PATTERN = /^el_[a-f0-9]{8,32}$/;
const ROUTE_PATTERN = /^(#\/[A-Za-z0-9/_-]*|\/app\/#\/[A-Za-z0-9/_-]*)$/;
const DEFAULT_REF_TTL_MS = 30000;
const PAGE_ROUTES = Object.freeze({
  home: '#/', dashboard: '#/', plugins: '#/plugins', system: '#/system', terminal: '#/terminal',
  gateway: '#/gateway', easytier: '#/easytier', mounts: '#/mounts', workflows: '#/workflows',
  schedules: '#/schedules', logs: '#/logs', services: '#/services', files: '#/files',
  commands: '#/commands', history: '#/history', frp: '#/frp', backup: '#/backup-sync', transcode: '#/transcode',
});

function ok(data, meta) {
  return meta ? { ok: true, data, meta } : { ok: true, data };
}

function fail(code, message) {
  return { ok: false, error: { code, message } };
}

function nowMs(options) {
  return typeof options.now === 'function' ? options.now() : Date.now();
}

export function createUiRegistry(options = {}) {
  const handlers = new Map();
  const refs = new Map();
  const snapshotState = { seq: 0, route: '', signature: '', expiresAt: 0 };
  const doc = options.document || (typeof document !== 'undefined' ? document : null);
  const win = options.window || (typeof window !== 'undefined' ? window : null);
  const refTtlMs = Number.isFinite(options.refTtlMs) ? options.refTtlMs : DEFAULT_REF_TTL_MS;

  function getRouteInfo() {
    if (typeof options.getRoute === 'function') {
      const value = options.getRoute() || {};
      return { route: String(value.route || '#/'), title: String(value.title || '') };
    }
    const loc = win?.location;
    let route = '#/';
    if (loc) {
      if (typeof loc.hash === 'string' && loc.hash) route = loc.hash;
      else if (typeof loc.pathname === 'string' && loc.pathname.startsWith('/app')) route = `/app/${loc.hash || '#/'}`;
    }
    return { route, title: String(doc?.title || options.title || '') };
  }

  function stale(message = 'ref is stale: route/DOM changed or ref expired') {
    return fail(ERROR_CODES.STALE_REF, message);
  }

  function resolveRef(ref) {
    if (typeof ref !== 'string' || !REF_PATTERN.test(ref)) return { error: fail(ERROR_CODES.INVALID_ARGUMENT, 'invalid element ref') };
    const entry = refs.get(ref);
    if (!entry) return { error: stale('unknown or already consumed ref') };
    if (nowMs(options) > entry.expiresAt) {
      refs.delete(ref);
      return { error: stale('ref expired') };
    }
    if (getRouteInfo().route !== entry.route) return { error: stale('route changed since snapshot') };
    if (options.refValidationStrategy === 'full_dom_signature' && domSignature(doc) !== entry.signature) {
      return { error: stale('DOM changed since snapshot') };
    }
    if (entry.frame && entry.frame.isConnected === false) return { error: stale('iframe left the document') };
    if (entry.element && entry.element.isConnected === false) return { error: stale('element left the document') };
    if (!entry.element) return { error: stale('element no longer available') };
    return { entry };
  }

  function snapshotOptions(args = {}) {
    const requested = Number(args.maxNodes);
    const maxNodes = Number.isFinite(requested) ? Math.max(1, Math.min(300, Math.trunc(requested))) : 60;
    const offsetRaw = Number(args.offset);
    const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.trunc(offsetRaw)) : 0;
    const limitRaw = Number(args.limit);
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(300, Math.trunc(limitRaw))) : maxNodes;
    const keyword = typeof args.keyword === 'string' ? args.keyword.trim().toLowerCase().slice(0, 120) : '';
    const selector = typeof args.selector === 'string' ? args.selector.trim().slice(0, 200) : '';
    const rootRef = typeof args.rootRef === 'string' ? args.rootRef.trim() : '';
    const detail = args.detail === 'full' ? 'full' : 'compact';
    return { maxNodes, offset, limit, keyword, selector, rootRef, detail, interactiveOnly: args.interactiveOnly === true };
  }

  function buildSnapshot(args = {}) {
    const { maxNodes, offset, limit, keyword, selector, rootRef, detail, interactiveOnly } = snapshotOptions(args);
    const full = detail === 'full';
    const textBudget = full ? 200 : 96;
    const routeInfo = getRouteInfo();
    const signature = domSignature(doc);
    const expiresAt = nowMs(options) + refTtlMs;
    let root = doc?.body || doc?.documentElement || null;
    if (rootRef) {
      const resolved = resolveRef(rootRef);
      if (resolved.error) return { error: resolved.error.error?.message || 'stale rootRef' };
      root = resolved.entry.element;
    } else if (selector) {
      try {
        root = typeof doc?.querySelector === 'function' ? doc.querySelector(selector) : null;
      } catch {
        return { error: 'invalid selector' };
      }
    }
    refs.clear();
    snapshotState.seq = 0;
    snapshotState.route = routeInfo.route;
    snapshotState.signature = signature;
    snapshotState.expiresAt = expiresAt;
    const candidates = [];
    function walk(el, depth, context, frameRef = null) {
      if (!el || candidates.length >= 2000 || depth > 40) return;
      const tag = tagOf(el);
      if (!tag || isSkippedTag(el) || isSensitiveElement(el)) return;
      const title = semanticTitleOf(el);
      const cardLike = hasAttr(el, 'data-assistant-card') || hasAttr(el, 'data-assistant-title')
        || hasAttr(el, 'data-assistant-region') || hasAttr(el, 'data-plugin-id') || tag === 'ARTICLE' || tag === 'LI'
        || (` ${attrOf(el, 'class')} `.includes(' panel '));
      const heading = /^H[1-6]$/.test(tag);
      const interactive = isInteractiveElement(el);
      const nextContext = (cardLike && (title || collectText(el, 60))) ? truncateString(title || collectText(el, 60), 60) : context;
      const actions = (full || cardLike) ? collectActionLabels(el) : [];
      const text = collectText(el, textBudget);
      const node = { tag: tag.toLowerCase(), role: roleOf(el), interactive };
      if (full) node.depth = depth;
      if (title) node.title = title;
      if (interactive && context && context !== text && context !== title) node.context = context;
      const redundantText = !interactive && Boolean(title) && (cardLike || heading || text === title);
      if (text && (full || !redundantText)) node.text = text;
      if (actions.length) node.actions = actions;
      const id = attrOf(el, 'id');
      const name = attrOf(el, 'name');
      const type = attrOf(el, 'type');
      const placeholder = attrOf(el, 'placeholder');
      const aria = attrOf(el, 'aria-label');
      if (id) node.id = id;
      if (name) node.name = name;
      if (type) node.type = type;
      if (placeholder) node.placeholder = truncateString(redactString(placeholder), 120);
      if (aria) node.ariaLabel = truncateString(redactString(aria), 120);
      if (isDisabled(el)) node.disabled = true;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
        const value = el.value !== undefined ? el.value : attrOf(el, 'value');
        node.value = truncateString(redactString(String(value ?? '')), 200);
      }
      const semantic = interactive || Boolean(title) || Boolean(aria) || cardLike || heading || (full && Boolean(id));
      candidates.push({ element: el, frame: frameRef, node, semantic });
      for (const kid of childElements(el)) walk(kid, depth + 1, nextContext, frameRef);
    }
    if (root) walk(root, 0, '', null);
    let crossOriginIframes = 0;
    if (!rootRef && !selector && args.includeIframe !== false && options.includeIframe !== false) {
      const discovered = discoverSameOriginIframes(doc);
      crossOriginIframes = discovered.crossOriginCount;
      for (const item of discovered.frames) {
        walk(item.root, 0, item.context, item.frame);
      }
    }
    const filtered = candidates.filter((entry) => (full || entry.semantic)
      && (!interactiveOnly || entry.node.interactive) && nodeMatchesKeyword(entry.node, keyword));
    let ordered = filtered;
    if (filtered.length > limit) {
      ordered = [...filtered.filter((entry) => entry.semantic), ...filtered.filter((entry) => !entry.semantic)];
    }
    const selected = ordered.slice(offset, offset + limit).slice(0, maxNodes);
    const nodes = selected.map((entry, index) => {
      const seq = snapshotState.seq + 1;
      snapshotState.seq = seq;
      const tag = tagOf(entry.element);
      const ref = makeRef(seq, tag, `${attrOf(entry.element, 'id')}:${attrOf(entry.element, 'name')}:${index}`);
      refs.set(ref, { element: entry.element, frame: entry.frame || null, route: routeInfo.route, signature, expiresAt });
      return { ref, ...entry.node };
    });
    return {
      route: routeInfo.route,
      title: routeInfo.title,
      detail,
      nodes,
      totalNodes: candidates.length,
      matchedNodes: filtered.length,
      truncated: offset + nodes.length < filtered.length,
      offset,
      limit,
      refTtlMs,
      ...(crossOriginIframes > 0 ? { crossOriginIframes } : {}),
      ...(offset + nodes.length < filtered.length ? { hint: 'more nodes available: refine with keyword/selector or page with offset/limit; detail="full" shows non-interactive nodes' } : {}),
    };
  }

  function register(toolOrName, maybeHandler) {
    if (toolOrName && typeof toolOrName === 'object') {
      const { name, execute, handler, risk, title, description, source, idempotent, inputSchema } = toolOrName;
      if (!name || typeof (execute || handler) !== 'function') {
        throw new TypeError('register requires a name and handler function');
      }
      handlers.set(name, { name, risk: risk || RISK.R1, title, description, source: source || 'ui', idempotent: Boolean(idempotent), inputSchema, execute: execute || handler });
      return () => handlers.delete(name);
    }
    if (typeof toolOrName !== 'string' || typeof maybeHandler !== 'function') {
      throw new TypeError('register requires a name and handler function');
    }
    handlers.set(toolOrName, { name: toolOrName, risk: RISK.R1, source: 'ui', execute: maybeHandler });
    return () => handlers.delete(toolOrName);
  }

  function unregister(toolName) {
    return handlers.delete(toolName);
  }

  function describe() {
    return Array.from(handlers.values()).map(({ name, risk, title, description, source, idempotent }) => ({ name, risk, title, description, source, idempotent }));
  }

  async function execute(toolName, args = {}) {
    const action = handlers.get(toolName);
    if (!action) return fail(ERROR_CODES.UNKNOWN_TOOL, `unknown UI action: ${toolName}`);
    try {
      return await action.execute(args || {}, { registry, doc, win, options });
    } catch (error) {
      return fail(ERROR_CODES.INTERNAL_ERROR, truncateString(redactString(error?.message || String(error)), 300));
    }
  }

  const registry = { register, unregister, has: (name) => handlers.has(name), describe, execute, getRefs: () => new Map(refs) };

  register({ name: 'ui.get_route', risk: RISK.R0, title: '读取当前路由', description: '返回当前页面路由、标题与查询参数。', idempotent: true, execute: () => ok(getRouteInfo()) });

  register({
    name: 'ui.snapshot', risk: RISK.R0, title: '获取页面可交互快照', description: '返回裁剪后的页面可交互树（不含密码值），支持 selector/keyword/offset/limit/interactiveOnly。', idempotent: true,
    execute: (args) => {
      const result = buildSnapshot(args);
      return result.error ? fail(ERROR_CODES.INVALID_SCHEMA, result.error) : ok(result);
    },
  });

  register({
    name: 'ui.navigate', risk: RISK.R1, title: '站内导航', description: '切换到站内已知路由，禁止外部 URL。', idempotent: true,
    execute: (args) => {
      const route = String(args.route || '');
      if (!ROUTE_PATTERN.test(route)) return fail(ERROR_CODES.INVALID_SCHEMA, 'route must be an in-app hash route');
      const hashPart = route.startsWith('/app/') ? route.slice('/app'.length) : route;
      if (typeof options.navigate === 'function') options.navigate(hashPart);
      else if (win?.location) {
        if (win.location.hash !== undefined) win.location.hash = hashPart;
      } else {
        return fail(ERROR_CODES.INTERNAL_ERROR, 'navigation host is unavailable');
      }
      return ok({ route: hashPart });
    },
  });

  register({
    name: 'ui.click', risk: RISK.R1, title: '点击元素', description: '点击最新快照返回的 ref 对应元素。', idempotent: false,
    execute: (args) => {
      const resolved = resolveRef(args.ref);
      if (resolved.error) return resolved.error;
      const el = resolved.entry.element;
      if (isDisabled(el)) return fail(ERROR_CODES.POLICY_DENIED, 'target element is disabled');
      if (typeof el.click === 'function') el.click();
      else fire(el, 'click', options);
      return ok({ ref: args.ref });
    },
  });

  register({
    name: 'ui.fill', risk: RISK.R1, title: '填写表单草稿', description: '向 ref 对应输入框写入非敏感草稿值。', idempotent: true,
    execute: (args) => {
      if (typeof args.value !== 'string') return fail(ERROR_CODES.INVALID_SCHEMA, 'value must be a string');
      if (args.value.length > 4000) return fail(ERROR_CODES.INVALID_SCHEMA, 'value exceeds 4000 characters');
      const resolved = resolveRef(args.ref);
      if (resolved.error) return resolved.error;
      const el = resolved.entry.element;
      if (isDisabled(el) || hasAttr(el, 'readonly')) return fail(ERROR_CODES.POLICY_DENIED, 'target field is disabled or read-only');
      if (isSensitiveElement(el)) return fail(ERROR_CODES.FORBIDDEN_BY_POLICY, 'sensitive fields cannot be filled by the assistant');
      el.value = args.value;
      fire(el, 'input', options);
      fire(el, 'change', options);
      return ok({ ref: args.ref });
    },
  });

  register({
    name: 'ui.select', risk: RISK.R1, title: '选择下拉项', description: '选择 ref 对应下拉框选项。', idempotent: true,
    execute: (args) => {
      const option = String(args.option ?? '');
      if (!option) return fail(ERROR_CODES.INVALID_SCHEMA, 'option is required');
      const resolved = resolveRef(args.ref);
      if (resolved.error) return resolved.error;
      const el = resolved.entry.element;
      if (tagOf(el) !== 'SELECT' || isDisabled(el)) return fail(ERROR_CODES.INVALID_ARGUMENT, 'target is not an enabled select element');
      let optionsList = [];
      if (Array.isArray(el.options)) optionsList = el.options;
      else if (typeof el.querySelectorAll === 'function') optionsList = Array.from(el.querySelectorAll('option'));
      else optionsList = childElements(el).filter((child) => tagOf(child) === 'OPTION');
      const matched = optionsList.find((opt) => attrOf(opt, 'value') === option)
        || optionsList.find((opt) => String(opt.textContent || '').trim() === option.trim());
      if (!matched) return fail(ERROR_CODES.INVALID_ARGUMENT, 'option not found');
      const value = attrOf(matched, 'value') || String(matched.textContent || '').trim();
      el.value = value;
      fire(el, 'input', options);
      fire(el, 'change', options);
      return ok({ ref: args.ref, value });
    },
  });

  register({
    name: 'ui.scroll', risk: RISK.R1, title: '滚动区域', description: '滚动 ref 或当前视口。', idempotent: true,
    execute: (args) => {
      let delta = Number(args.delta);
      if (!Number.isFinite(delta)) delta = 0;
      delta = Math.max(-5000, Math.min(5000, Math.trunc(delta)));
      if (args.ref) {
        const resolved = resolveRef(args.ref);
        if (resolved.error) return resolved.error;
        const el = resolved.entry.element;
        el.scrollTop = Number(el.scrollTop || 0) + delta;
        return ok({ ref: args.ref, scrollTop: el.scrollTop });
      }
      if (typeof win?.scrollBy === 'function') win.scrollBy(0, delta);
      else if (win?.scrollY !== undefined) win.scrollY = Number(win.scrollY || 0) + delta;
      return ok({ delta });
    },
  });

  register({
    name: 'ui.wait_for', risk: RISK.R0, title: '等待元素出现', description: '等待选择器对应元素出现，只读。', idempotent: true,
    execute: (args, ctx) => new Promise((resolve) => {
      const selector = String(args.selector || '');
      if (!selector || selector.length > 200) {
        resolve(fail(ERROR_CODES.INVALID_SCHEMA, 'selector is required (<=200 chars)'));
        return;
      }
      const requested = Number(args.timeoutMs);
      const timeoutMs = Number.isFinite(requested) ? Math.max(100, Math.min(10000, Math.trunc(requested))) : 1000;
      const started = nowMs(options);
      const finder = ctx?.doc || doc;
      const check = () => {
        try {
          if (typeof finder?.querySelector === 'function' && finder.querySelector(selector)) {
            resolve(ok({ found: true, selector }));
            return;
          }
        } catch {
          resolve(fail(ERROR_CODES.INVALID_SCHEMA, 'invalid selector'));
          return;
        }
        if (nowMs(options) - started >= timeoutMs) {
          resolve(fail(ERROR_CODES.TOOL_TIMEOUT, 'element did not appear before timeout'));
          return;
        }
        setTimeout(check, 50);
      };
      check();
    }),
  });

  register({
    name: 'ui.open_page', risk: RISK.R1, title: '打开常用页面', description: '按语义页面名打开站内页面（plugins/system/mounts/gateway/easytier 等）。', idempotent: true,
    execute: (args) => {
      const page = String(args.page || '').trim().toLowerCase();
      const route = PAGE_ROUTES[page];
      if (!route) return fail(ERROR_CODES.INVALID_SCHEMA, `unknown page; supported: ${Object.keys(PAGE_ROUTES).join(', ')}`);
      if (typeof options.navigate === 'function') options.navigate(route);
      else if (win?.location) win.location.hash = route;
      else return fail(ERROR_CODES.INTERNAL_ERROR, 'navigation host is unavailable');
      return ok({ page, route });
    },
  });

  return registry;
}

export const BUILTIN_UI_TOOLS = Object.freeze(['ui.get_route', 'ui.snapshot', 'ui.wait_for', 'ui.navigate', 'ui.open_page', 'ui.click', 'ui.fill', 'ui.select', 'ui.scroll']);
export const SEMANTIC_PAGE_ROUTES = PAGE_ROUTES;
