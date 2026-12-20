// 通用暗黑右键上下文菜单（视口边界防溢出，支持树节点与内容区多标签复用）。

let menuEl = null;

function ensureMenu() {
  if (menuEl) return menuEl;
  menuEl = document.createElement('div');
  menuEl.className = 'ctx-menu hidden';
  document.body.appendChild(menuEl);
  window.addEventListener('click', hideContextMenu);
  window.addEventListener('resize', hideContextMenu);
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideContextMenu(); });
  return menuEl;
}

export function hideContextMenu() {
  if (menuEl) menuEl.classList.add('hidden');
}

export function showContextMenu(event, items) {
  const el = ensureMenu();
  el.innerHTML = '';
  for (const item of items) {
    if (item.separator) {
      const sep = document.createElement('div');
      sep.className = 'ctx-sep';
      el.appendChild(sep);
      continue;
    }
    const btn = document.createElement('button');
    btn.className = `ctx-item ${item.danger ? 'danger' : ''}`;
    btn.textContent = item.label;
    btn.disabled = Boolean(item.disabled);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      hideContextMenu();
      if (typeof item.onClick === 'function') item.onClick();
    });
    el.appendChild(btn);
  }

  el.classList.remove('hidden');
  el.style.left = '0px';
  el.style.top = '0px';
  const rect = el.getBoundingClientRect();
  const x = Math.min(event.clientX, Math.max(8, window.innerWidth - rect.width - 8));
  const y = Math.min(event.clientY, Math.max(8, window.innerHeight - rect.height - 8));
  el.style.left = `${x}px`;
  el.style.top = `${y}px`;
}
