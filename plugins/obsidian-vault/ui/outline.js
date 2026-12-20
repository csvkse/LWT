// 树形可折叠大纲引擎：单调栈将平铺 headings 转为真实父子嵌套树，
// 支持跳级标题(H1->H3)、同名标题稳定唯一 Key、过滤搜索、全部折叠/展开、竖向引导线与持久化。

const ICO_FOLD_ALL = '<svg class="ui-ico sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="2"/><line x1="8" y1="12" x2="16" y2="12"/></svg>';
const ICO_EXPAND_ALL = '<svg class="ui-ico sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="2"/><line x1="8" y1="12" x2="16" y2="12"/><line x1="12" y1="8" x2="12" y2="16"/></svg>';
const ICO_CHEV_DOWN = '<svg class="outline-chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 6 8 10 12 6"/></svg>';
const ICO_CHEV_RIGHT = '<svg class="outline-chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 4 10 8 6 12"/></svg>';

export function buildOutlineTree(headings = []) {
  const roots = [];
  const stack = [];
  const occ = new Map();
  const flat = [];

  for (const h of headings) {
    const level = Math.min(6, Math.max(1, Number(h.level) || 1));
    const baseKey = `${level}:${h.id || String(h.text || '').trim().toLowerCase()}`;
    const count = occ.get(baseKey) || 0;
    occ.set(baseKey, count + 1);
    const node = {
      ...h,
      level,
      key: `${baseKey}:${count}`,
      children: [],
    };
    flat.push(node);
    while (stack.length && stack[stack.length - 1].level >= level) {
      stack.pop();
    }
    if (stack.length) stack[stack.length - 1].children.push(node);
    else roots.push(node);
    stack.push(node);
  }
  return { roots, flat };
}

function nodeMatchesFilter(node, q) {
  if (!q) return true;
  if (String(node.text || '').toLowerCase().includes(q)) return true;
  return node.children.some((c) => nodeMatchesFilter(c, q));
}

function collectCollapsibleKeys(nodes, out = []) {
  for (const n of nodes) {
    if (n.children.length) {
      out.push(n.key);
      collectCollapsibleKeys(n.children, out);
    }
  }
  return out;
}

export function createOutlineController({
  host,
  filterInput,
  foldAllBtn,
  followBtn,
  getCollapsedKeys,
  onSaveCollapsedKeys,
  onJump,
}) {
  let currentNoteKey = '';
  let currentHeadings = [];
  let currentTree = [];
  let currentFlat = [];
  let activeKey = '';
  let filterText = '';
  let allCollapsed = false;

  function hasActiveDescendant(node, key) {
    return node.children.some((c) => c.key === key || hasActiveDescendant(c, key));
  }

  function render() {
    if (!host) return;
    host.innerHTML = '';
    if (!currentTree.length) {
      host.innerHTML = '<div class="muted text-xs" style="padding:8px">当前笔记无标题大纲</div>';
      return;
    }
    const q = filterText.trim().toLowerCase();
    const collapsed = new Set(getCollapsedKeys(currentNoteKey) || []);
    const allKeys = collectCollapsibleKeys(currentTree);
    allCollapsed = allKeys.length > 0 && allKeys.every((k) => collapsed.has(k));
    if (foldAllBtn) {
      foldAllBtn.title = allCollapsed ? '展开全部大纲' : '折叠全部大纲';
      foldAllBtn.innerHTML = allCollapsed ? ICO_EXPAND_ALL : ICO_FOLD_ALL;
    }

    const renderNodes = (nodes, container) => {
      for (const n of nodes) {
        if (!nodeMatchesFilter(n, q)) continue;
        const hasKids = n.children.length > 0;
        const isCollapsed = hasKids && !q && collapsed.has(n.key);
        const isActive = Boolean(activeKey) && n.key === activeKey;

        const wrap = document.createElement('div');
        wrap.className = 'outline-node';

        const row = document.createElement('div');
        row.className = `inspector-link outline-item h${n.level} ${isActive ? 'active' : ''}`;
        row.dataset.key = n.key;
        row.title = `H${n.level} · 点击跳转`;

        const arrow = document.createElement('span');
        arrow.className = `outline-arrow ${hasKids ? '' : 'empty'}`;
        if (hasKids) {
          arrow.innerHTML = isCollapsed ? ICO_CHEV_RIGHT : ICO_CHEV_DOWN;
          arrow.title = isCollapsed ? '展开子标题' : '折叠子标题';
          arrow.addEventListener('click', (e) => {
            e.stopPropagation();
            const next = new Set(getCollapsedKeys(currentNoteKey) || []);
            if (next.has(n.key)) next.delete(n.key);
            else next.add(n.key);
            onSaveCollapsedKeys(currentNoteKey, Array.from(next));
            render();
          });
        }
        row.appendChild(arrow);

        const lbl = document.createElement('span');
        lbl.className = 'outline-label';
        lbl.textContent = n.text;
        row.appendChild(lbl);

        if (isCollapsed && activeKey && hasActiveDescendant(n, activeKey)) {
          const dot = document.createElement('span');
          dot.className = 'outline-active-dot';
          dot.title = '当前章节在此折叠分组内';
          row.appendChild(dot);
        }

        row.addEventListener('click', () => onJump(n));
        wrap.appendChild(row);

        if (hasKids && !isCollapsed) {
          const kids = document.createElement('div');
          kids.className = 'outline-children';
          renderNodes(n.children, kids);
          wrap.appendChild(kids);
        }
        container.appendChild(wrap);
      }
    };

    renderNodes(currentTree, host);
  }

  function setNote(noteKey, headings) {
    currentNoteKey = noteKey || '';
    currentHeadings = Array.isArray(headings) ? headings : [];
    const built = buildOutlineTree(currentHeadings);
    currentTree = built.roots;
    currentFlat = built.flat;
    activeKey = '';
    render();
  }

  function setActiveKey(key) {
    const clean = String(key || '').trim();
    if (clean === activeKey) return;
    activeKey = clean;
    render();
  }

  if (filterInput) {
    filterInput.addEventListener('input', (e) => {
      filterText = e.target.value || '';
      render();
    });
  }

  if (foldAllBtn) {
    foldAllBtn.addEventListener('click', () => {
      if (!currentNoteKey || !currentTree.length) return;
      const allKeys = collectCollapsibleKeys(currentTree);
      if (!allKeys.length) return;
      onSaveCollapsedKeys(currentNoteKey, allCollapsed ? [] : allKeys);
      render();
    });
  }

  if (followBtn) {
    followBtn.addEventListener('click', () => {
      const target = host?.querySelector('.outline-item.active');
      if (target) target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
  }

  return {
    setNote,
    setActiveKey,
    getFlatNodes: () => currentFlat,
    render,
  };
}
