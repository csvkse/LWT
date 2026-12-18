// 通用轻量级悬浮控件防碰撞协调器：纯数学布局求解 + 浏览器运行时协调（零外部依赖）。
export const DEFAULT_FLOATING_MARGIN = 16;
export const DEFAULT_FLOATING_GAP = 12;

const num = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

export function normalizeViewport(viewport = {}) {
  return {
    width: Math.max(0, num(viewport.width ?? viewport.viewportWidth, 0)),
    height: Math.max(0, num(viewport.height ?? viewport.viewportHeight, 0)),
  };
}

export function resolveSafeBounds(viewport, options = {}) {
  const size = normalizeViewport(viewport);
  const margin = Math.max(0, num(options.margin, DEFAULT_FLOATING_MARGIN));
  const safe = options.safeArea || {};
  const left = margin + Math.max(0, num(safe.left, 0));
  const right = margin + Math.max(0, num(safe.right, 0));
  const top = margin + Math.max(0, num(safe.top, 0));
  const bottom = margin + Math.max(0, num(safe.bottom, 0));
  return { left, top, right, bottom, viewportWidth: size.width, viewportHeight: size.height };
}

// 把左上角坐标严格夹紧在安全区内，杜绝任意边缘裁切。
export function clampToViewport(position = {}, size = {}, viewport = {}, options = {}) {
  const bounds = resolveSafeBounds(viewport, options);
  const width = Math.max(0, num(size.width, 0));
  const height = Math.max(0, num(size.height, 0));
  const maxX = Math.max(bounds.left, bounds.viewportWidth - bounds.right - width);
  const maxY = Math.max(bounds.top, bounds.viewportHeight - bounds.bottom - height);
  return {
    x: Math.min(Math.max(bounds.left, num(position.x, 0)), maxX),
    y: Math.min(Math.max(bounds.top, num(position.y, 0)), maxY),
  };
}

// 两个包围盒（含安全间距 gap）是否相交。
export function rectsIntersect(a, b, gap = 0) {
  if (!a || !b) return false;
  const spacing = Math.max(0, num(gap, 0));
  return (
    a.x < b.x + b.width + spacing && b.x < a.x + a.width + spacing &&
    a.y < b.y + b.height + spacing && b.y < a.y + a.height + spacing
  );
}

function overlapScore(rect, placed, gap) {
  let score = 0;
  for (const other of placed) {
    const overlapX = Math.min(rect.x + rect.width, other.x + other.width + gap) - Math.max(rect.x, other.x - gap);
    const overlapY = Math.min(rect.y + rect.height, other.y + other.height + gap) - Math.max(rect.y, other.y - gap);
    if (overlapX > 0 && overlapY > 0) score += overlapX * overlapY;
  }
  return score;
}

// 纯数学求解：先按优先级/最近拖动排序落位，再对碰撞项依次尝试上、下、左、右避让并夹紧边缘。
export function resolveFloatingLayouts(items = [], options = {}) {
  const viewport = normalizeViewport(options.viewport);
  const margin = Math.max(0, num(options.margin, DEFAULT_FLOATING_MARGIN));
  const gap = Math.max(0, num(options.gap, DEFAULT_FLOATING_GAP));
  const maxIterations = Math.max(1, Math.round(num(options.maxIterations, 24)));
  const clampOptions = { margin, safeArea: options.safeArea };

  const entries = items.map((item, index) => {
    const width = Math.max(0, num(item.width, 0));
    const height = Math.max(0, num(item.height, 0));
    const preferred = clampToViewport({ x: num(item.x, 0), y: num(item.y, 0) }, { width, height }, viewport, clampOptions);
    return {
      id: item.id, width, height, preferred,
      priority: num(item.priority, 0),
      lastDraggedAt: num(item.lastDraggedAt, 0),
      dragging: Boolean(item.dragging),
      order: num(item.order, index),
      x: preferred.x, y: preferred.y,
    };
  });

  const ordered = [...entries].sort((a, b) => {
    if (a.dragging !== b.dragging) return a.dragging ? -1 : 1;
    if (a.lastDraggedAt !== b.lastDraggedAt) return b.lastDraggedAt - a.lastDraggedAt;
    if (a.priority !== b.priority) return b.priority - a.priority;
    return a.order - b.order;
  });

  const placed = [];
  for (const entry of ordered) {
    let x = entry.preferred.x;
    let y = entry.preferred.y;
    const seen = new Set([`${x},${y}`]);
    for (let step = 0; step < maxIterations; step += 1) {
      const current = { x, y, width: entry.width, height: entry.height };
      const hit = placed.find((rect) => rectsIntersect(current, rect, gap));
      if (!hit) break;
      const raw = [
        { x, y: hit.y - entry.height - gap },
        { x, y: hit.y + hit.height + gap },
        { x: hit.x - entry.width - gap, y },
        { x: hit.x + hit.width + gap, y },
      ];
      let chosen = null;
      let bestScore = Infinity;
      for (const candidate of raw) {
        const next = clampToViewport(candidate, { width: entry.width, height: entry.height }, viewport, clampOptions);
        const score = overlapScore({ x: next.x, y: next.y, width: entry.width, height: entry.height }, placed, gap);
        if (chosen === null || score < bestScore - 1e-9) {
          chosen = next;
          bestScore = score;
        }
      }
      if (!chosen) break;
      const key = `${chosen.x},${chosen.y}`;
      if ((chosen.x === x && chosen.y === y) || seen.has(key)) break;
      x = chosen.x;
      y = chosen.y;
      seen.add(key);
    }
    entry.x = x;
    entry.y = y;
    placed.push({ x, y, width: entry.width, height: entry.height });
  }

  return entries.map((entry) => ({
    id: entry.id, x: entry.x, y: entry.y, width: entry.width, height: entry.height,
    preferredX: entry.preferred.x, preferredY: entry.preferred.y,
    moved: entry.x !== entry.preferred.x || entry.y !== entry.preferred.y,
  }));
}

export function applyFloatingLayout(element, layout) {
  if (!element || !layout || !element.style) return;
  element.style.left = '0px';
  element.style.top = '0px';
  element.style.right = 'auto';
  element.style.bottom = 'auto';
  element.style.transform = `translate3d(${layout.x}px, ${layout.y}px, 0)`;
}

function viewportFromWindow(win) {
  return { width: (win && win.innerWidth) || 1024, height: (win && win.innerHeight) || 768 };
}

export function createFloatingCollisionCoordinator(options = {}) {
  const win = options.window || (typeof window !== 'undefined' ? window : null);
  const margin = Math.max(0, num(options.margin, DEFAULT_FLOATING_MARGIN));
  const gap = Math.max(0, num(options.gap, DEFAULT_FLOATING_GAP));
  const maxIterations = Math.max(1, Math.round(num(options.maxIterations, 24)));
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const getViewport = typeof options.getViewport === 'function' ? options.getViewport : () => viewportFromWindow(win);
  const entries = new Map();
  let orderSeq = 0;
  let scheduled = false;
  let destroyed = false;
  let resizeObserver = null;
  let lastLayouts = new Map();

  const onWindowResize = () => schedule();
  if (win && typeof win.addEventListener === 'function') win.addEventListener('resize', onWindowResize);

  function ensureObserver() {
    if (resizeObserver || destroyed) return resizeObserver;
    const Observer = options.ResizeObserver || (typeof ResizeObserver !== 'undefined' ? ResizeObserver : null);
    if (!Observer) return null;
    resizeObserver = new Observer(() => schedule());
    return resizeObserver;
  }

  function measureEntry(entry) {
    const el = entry.element;
    if (!el || typeof el.getBoundingClientRect !== 'function') return;
    const rect = el.getBoundingClientRect();
    if (Number.isFinite(rect.width) && rect.width > 0) entry.width = rect.width;
    if (Number.isFinite(rect.height) && rect.height > 0) entry.height = rect.height;
    if (!entry.hasPreferred && !entry.anchor && Number.isFinite(rect.left) && Number.isFinite(rect.top)) {
      entry.preferred = { x: rect.left, y: rect.top };
      entry.userPositioned = true;
      entry.hasPreferred = true;
    }
  }

  function preferredPosition(entry, viewport) {
    if (entry.userPositioned && entry.preferred) return entry.preferred;
    if (entry.anchor) {
      const anchor = typeof entry.anchor === 'function' ? entry.anchor(viewport, entry) : entry.anchor;
      if (anchor) {
        let x = num(anchor.x, 0);
        let y = num(anchor.y, 0);
        if (Number.isFinite(anchor.left)) x = anchor.left;
        if (Number.isFinite(anchor.top)) y = anchor.top;
        if (Number.isFinite(anchor.right)) x = viewport.width - entry.width - anchor.right;
        if (Number.isFinite(anchor.bottom)) y = viewport.height - entry.height - anchor.bottom;
        return { x, y };
      }
    }
    return entry.preferred || { x: 0, y: 0 };
  }

  function compute() {
    if (destroyed) return lastLayouts;
    const viewport = normalizeViewport(getViewport());
    const items = [];
    for (const entry of entries.values()) {
      measureEntry(entry);
      const preferred = preferredPosition(entry, viewport);
      items.push({
        id: entry.id, x: preferred.x, y: preferred.y, width: entry.width, height: entry.height,
        priority: entry.priority, lastDraggedAt: entry.lastDraggedAt, dragging: entry.dragging, order: entry.order,
      });
    }
    const solved = resolveFloatingLayouts(items, { viewport, margin, gap, maxIterations, safeArea: options.safeArea });
    const next = new Map();
    for (const layout of solved) {
      next.set(layout.id, layout);
      const entry = entries.get(layout.id);
      if (!entry) continue;
      entry.layout = layout;
      const apply = typeof entry.onApply === 'function' ? entry.onApply : applyFloatingLayout;
      try { apply(entry.element, layout, entry); } catch { /* 单个消费者失败不阻塞其他控件 */ }
    }
    lastLayouts = next;
    return lastLayouts;
  }

  function schedule() {
    if (destroyed || scheduled) return;
    scheduled = true;
    const run = () => { scheduled = false; compute(); };
    if (win && typeof win.requestAnimationFrame === 'function') win.requestAnimationFrame(run);
    else Promise.resolve().then(run);
  }

  function unregisterEntry(entry) {
    if (entries.get(entry.id) !== entry) return;
    if (entry.detach) { try { entry.detach(); } catch { /* ignore */ } }
    entries.delete(entry.id);
    entry.element = null;
    compute();
  }

  const clampWithCoordinator = (x, y, width, height) => clampToViewport(
    { x, y }, { width, height }, normalizeViewport(getViewport()), { margin, safeArea: options.safeArea },
  );

  function register(id, config = {}) {
    if (destroyed) throw new Error('floating collision coordinator destroyed');
    const key = String(id);
    const existing = entries.get(key);
    if (existing) unregisterEntry(existing);
    const element = config.element || null;
    const entry = {
      id: key, element,
      priority: num(config.priority, 0),
      order: Number.isFinite(config.order) ? config.order : orderSeq++,
      anchor: config.anchor || null,
      preferred: config.preferred ? { x: num(config.preferred.x, 0), y: num(config.preferred.y, 0) } : null,
      userPositioned: Boolean(config.preferred),
      hasPreferred: Boolean(config.preferred),
      lastDraggedAt: num(config.lastDraggedAt, 0),
      dragging: Boolean(config.dragging),
      width: num(config.width, 0), height: num(config.height, 0),
      onApply: typeof config.onApply === 'function' ? config.onApply : null,
      layout: null, detach: null,
    };
    entries.set(key, entry);
    measureEntry(entry);
    const observer = ensureObserver();
    if (observer && element) {
      observer.observe(element);
      entry.detach = () => observer.unobserve(element);
    }
    const after = (opts) => (opts && opts.immediate ? compute() : schedule());
    const handle = {
      id: key,
      get layout() { return entry.layout; },
      clamp: clampWithCoordinator,
      setDragging(dragging, opts = {}) {
        entry.dragging = Boolean(dragging);
        if (dragging) entry.lastDraggedAt = now();
        return after(opts);
      },
      setPreferred(x, y, opts = {}) {
        entry.preferred = { x: num(x, 0), y: num(y, 0) };
        entry.userPositioned = true;
        entry.hasPreferred = true;
        if (opts.dragging !== undefined) entry.dragging = Boolean(opts.dragging);
        if (opts.touchPriority !== false) entry.lastDraggedAt = now();
        return after(opts);
      },
      setAnchor(anchor, opts = {}) {
        entry.anchor = anchor || null;
        entry.userPositioned = false;
        entry.preferred = null;
        entry.hasPreferred = false;
        entry.dragging = false;
        entry.lastDraggedAt = 0;
        return after(opts);
      },
      update(patch = {}) {
        if ('element' in patch && patch.element !== entry.element) {
          if (entry.detach) { try { entry.detach(); } catch { /* ignore */ } entry.detach = null; }
          entry.element = patch.element || null;
          const observer2 = ensureObserver();
          if (observer2 && entry.element) {
            observer2.observe(entry.element);
            entry.detach = () => observer2.unobserve(entry.element);
          }
        }
        if ('priority' in patch) entry.priority = num(patch.priority, 0);
        if ('anchor' in patch) entry.anchor = patch.anchor || null;
        if ('onApply' in patch) entry.onApply = typeof patch.onApply === 'function' ? patch.onApply : null;
        if ('preferred' in patch) {
          entry.preferred = patch.preferred ? { x: num(patch.preferred.x, 0), y: num(patch.preferred.y, 0) } : null;
          entry.userPositioned = Boolean(patch.preferred);
          entry.hasPreferred = Boolean(patch.preferred);
        }
        return schedule();
      },
      measure() { measureEntry(entry); return schedule(); },
      unregister() { unregisterEntry(entry); },
    };
    compute();
    return handle;
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (win && typeof win.removeEventListener === 'function') win.removeEventListener('resize', onWindowResize);
    for (const entry of entries.values()) {
      if (entry.detach) { try { entry.detach(); } catch { /* ignore */ } }
      entry.element = null;
    }
    entries.clear();
    if (resizeObserver) { try { resizeObserver.disconnect(); } catch { /* ignore */ } resizeObserver = null; }
    lastLayouts = new Map();
  }

  return {
    margin, gap, register, recompute: compute, schedule, destroy,
    getLayout: (id) => lastLayouts.get(String(id)) || null,
    clamp: clampWithCoordinator,
  };
}

let sharedCoordinator = null;

export function getFloatingCoordinator() {
  if (!sharedCoordinator) sharedCoordinator = createFloatingCollisionCoordinator({});
  return sharedCoordinator;
}

export function resetFloatingCoordinator() {
  if (sharedCoordinator) sharedCoordinator.destroy();
  sharedCoordinator = null;
}

