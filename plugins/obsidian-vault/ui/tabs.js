// 内容区多标签状态机（对标 Obsidian 桌面端）：
// - 普通点击复用当前未固定(unpinned)标签，Ctrl/Cmd+点击 或 中键 新开标签；
// - 每个标签独立持有 mode / scrollTop / dirty / draft / 前进后退历史栈；
// - 支持固定(Pin)、拖拽排序、关闭其他/右侧、溢出菜单与后端持久化。

const MAX_TABS = 30;
let seq = 0;

function makeId() {
  return `t-${Date.now().toString(36)}-${(++seq).toString(36)}`;
}

export function createTabsController({
  barEl,
  overflowBtn,
  onActivate,
  onCloseConfirm,
  onContextMenu,
  onPersist,
}) {
  let tabs = [];
  let activeId = '';
  let dragId = '';

  function getActive() {
    return tabs.find((t) => t.id === activeId) || null;
  }

  function snapshot() {
    return {
      activeTabId: activeId,
      tabs: tabs.map((t) => ({
        id: t.id,
        type: t.type,
        path: t.path,
        title: t.title,
        mode: t.mode || 'live',
        pinned: Boolean(t.pinned),
        scrollTop: Math.max(0, Math.round(t.scrollTop || 0)),
      })),
    };
  }

  function notifyPersist() {
    if (typeof onPersist === 'function') onPersist(snapshot());
  }

  function restore(saved) {
    const list = Array.isArray(saved?.tabs) ? saved.tabs : [];
    tabs = list.slice(0, MAX_TABS).map((t) => ({
      id: t.id || makeId(),
      type: t.type === 'folder' ? 'folder' : 'note',
      path: t.path || '',
      title: t.title || (t.path ? t.path.split('/').pop().replace(/\.md$/i, '') : '根目录'),
      mode: t.mode || 'live',
      pinned: Boolean(t.pinned),
      scrollTop: Number(t.scrollTop) || 0,
      dirty: false,
      draft: null,
      history: [{ type: t.type === 'folder' ? 'folder' : 'note', path: t.path || '' }],
      historyIdx: 0,
    }));
    activeId = saved?.activeTabId && tabs.some((t) => t.id === saved.activeTabId)
      ? saved.activeTabId
      : (tabs[0]?.id || '');
    render();
    return getActive();
  }

  function open(type, path, title, opts = {}) {
    const { newTab = false, mode = 'live', fromHistory = false } = opts;
    const label = title || (path ? path.split('/').pop().replace(/\.(md|markdown)$/i, '') : '根目录');

    // 若同路径标签已存在且非强制新建，直接聚焦
    const existing = tabs.find((t) => t.type === type && t.path === path);
    if (existing && !newTab) {
      activeId = existing.id;
      render();
      notifyPersist();
      onActivate(existing);
      return existing;
    }

    const active = getActive();
    // 默认策略：普通点击复用当前未固定且无未保存草稿的标签
    if (!newTab && active && !active.pinned && !active.dirty) {
      active.type = type;
      active.path = path;
      active.title = label;
      active.scrollTop = 0;
      if (!fromHistory) {
        active.history = active.history.slice(0, active.historyIdx + 1);
        active.history.push({ type, path });
        if (active.history.length > 50) active.history.shift();
        active.historyIdx = active.history.length - 1;
      }
      render();
      notifyPersist();
      onActivate(active);
      return active;
    }

    // 创建新标签（超上限自动挤掉最旧未固定非脏标签）
    if (tabs.length >= MAX_TABS) {
      const victimIdx = tabs.findIndex((t) => !t.pinned && !t.dirty && t.id !== activeId);
      if (victimIdx >= 0) tabs.splice(victimIdx, 1);
    }
    const created = {
      id: makeId(),
      type,
      path,
      title: label,
      mode,
      pinned: false,
      scrollTop: 0,
      dirty: false,
      draft: null,
      history: [{ type, path }],
      historyIdx: 0,
    };
    tabs.push(created);
    activeId = created.id;
    render();
    notifyPersist();
    onActivate(created);
    return created;
  }

  function closeTab(id) {
    const idx = tabs.findIndex((t) => t.id === id);
    if (idx < 0) return;
    const target = tabs[idx];
    if (target.pinned) return;
    if (target.dirty && typeof onCloseConfirm === 'function' && !onCloseConfirm(target)) return;

    tabs.splice(idx, 1);
    if (activeId === id) {
      const next = tabs[Math.min(idx, tabs.length - 1)] || null;
      activeId = next?.id || '';
      render();
      notifyPersist();
      if (next) onActivate(next);
      else onActivate(null);
    } else {
      render();
      notifyPersist();
    }
  }

  function closeOthers(keepId) {
    tabs = tabs.filter((t) => t.id === keepId || t.pinned || t.dirty);
    activeId = keepId;
    render();
    notifyPersist();
    const a = getActive();
    if (a) onActivate(a);
  }

  function closeRight(fromId) {
    const idx = tabs.findIndex((t) => t.id === fromId);
    if (idx < 0) return;
    tabs = tabs.filter((t, i) => i <= idx || t.pinned || t.dirty);
    if (!tabs.some((t) => t.id === activeId)) activeId = fromId;
    render();
    notifyPersist();
    const a = getActive();
    if (a) onActivate(a);
  }

  function togglePin(id) {
    const t = tabs.find((x) => x.id === id);
    if (!t) return;
    t.pinned = !t.pinned;
    // 固定标签靠前排
    tabs.sort((a, b) => Number(b.pinned) - Number(a.pinned));
    render();
    notifyPersist();
  }

  function updateActive(patch) {
    const a = getActive();
    if (!a) return;
    Object.assign(a, patch);
    if ('dirty' in patch || 'title' in patch) render();
    if ('mode' in patch) notifyPersist();
  }

  function stepHistory(delta) {
    const a = getActive();
    if (!a) return null;
    const nextIdx = a.historyIdx + delta;
    if (nextIdx < 0 || nextIdx >= a.history.length) return null;
    a.historyIdx = nextIdx;
    const item = a.history[nextIdx];
    a.type = item.type;
    a.path = item.path;
    a.title = item.path ? item.path.split('/').pop().replace(/\.(md|markdown)$/i, '') : '根目录';
    render();
    notifyPersist();
    return a;
  }

  function cycle(delta = 1) {
    if (tabs.length < 2) return;
    const idx = tabs.findIndex((t) => t.id === activeId);
    const next = tabs[(idx + delta + tabs.length) % tabs.length];
    activeId = next.id;
    render();
    notifyPersist();
    onActivate(next);
  }

  function render() {
    if (!barEl) return;
    barEl.innerHTML = '';
    for (const t of tabs) {
      const el = document.createElement('div');
      el.className = `ws-tab ${t.id === activeId ? 'active' : ''} ${t.pinned ? 'pinned' : ''}`;
      el.draggable = true;
      el.dataset.tabId = t.id;
      el.title = t.path || '根目录';

      if (t.pinned) {
        const pin = document.createElement('span');
        pin.className = 'ws-tab-pin';
        pin.title = '已固定标签';
        pin.innerHTML = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>';
        el.appendChild(pin);
      }
      if (t.dirty) {
        const dot = document.createElement('span');
        dot.className = 'ws-tab-dirty';
        dot.textContent = '●';
        el.appendChild(dot);
      }
      const lbl = document.createElement('span');
      lbl.className = 'ws-tab-label';
      lbl.textContent = t.title;
      el.appendChild(lbl);

      if (!t.pinned) {
        const close = document.createElement('button');
        close.className = 'ws-tab-close';
        close.textContent = '×';
        close.title = '关闭标签 (Ctrl+W)';
        close.addEventListener('click', (e) => {
          e.stopPropagation();
          closeTab(t.id);
        });
        el.appendChild(close);
      }

      el.addEventListener('click', () => {
        if (activeId === t.id) return;
        activeId = t.id;
        render();
        notifyPersist();
        onActivate(t);
      });
      el.addEventListener('auxclick', (e) => {
        if (e.button === 1 && !t.pinned) {
          e.preventDefault();
          closeTab(t.id);
        }
      });
      el.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        if (typeof onContextMenu === 'function') onContextMenu(e, t);
      });
      el.addEventListener('dragstart', () => { dragId = t.id; el.classList.add('dragging'); });
      el.addEventListener('dragend', () => { dragId = ''; el.classList.remove('dragging'); });
      el.addEventListener('dragover', (e) => { e.preventDefault(); });
      el.addEventListener('drop', (e) => {
        e.preventDefault();
        if (!dragId || dragId === t.id) return;
        const fromIdx = tabs.findIndex((x) => x.id === dragId);
        const toIdx = tabs.findIndex((x) => x.id === t.id);
        if (fromIdx < 0 || toIdx < 0) return;
        const [moved] = tabs.splice(fromIdx, 1);
        tabs.splice(toIdx, 0, moved);
        tabs.sort((a, b) => Number(b.pinned) - Number(a.pinned));
        render();
        notifyPersist();
      });

      barEl.appendChild(el);
    }

    const activeEl = barEl.querySelector('.ws-tab.active');
    activeEl?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' });

    if (overflowBtn) overflowBtn.classList.toggle('hidden', tabs.length <= 1);
  }

  return {
    getAll: () => tabs,
    getActive,
    restore,
    open,
    closeTab,
    closeOthers,
    closeRight,
    togglePin,
    updateActive,
    stepHistory,
    cycle,
    snapshot,
    render,
  };
}
