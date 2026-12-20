// 原生 Pointer Events 可拖拽分割线：拖动期仅更新 CSS 变量（零重排抖动），pointerup 防抖持久化。
// 内置 ResizeObserver 自适应 Clamp（保证内容区最小 320px，且不覆写用户桌面宽度偏好）。

const MIN_LEFT = 180;
const MAX_LEFT = 520;
const MIN_RIGHT = 180;
const MAX_RIGHT = 460;
const MIN_CENTER = 320;
const DEFAULT_LEFT = 280;
const DEFAULT_RIGHT = 260;

export function createSplitters({ root, leftHandle, rightHandle, getLayout, onCommit }) {
  function applyWidths(leftW, rightW, leftCollapsed, rightCollapsed) {
    const vw = window.innerWidth;
    if (vw <= 768) {
      root.style.setProperty('--left-w', '280px');
      root.style.setProperty('--right-w', '260px');
      return;
    }
    const ribbonW = 42;
    let lw = leftCollapsed ? 0 : Math.max(MIN_LEFT, Math.min(MAX_LEFT, leftW || DEFAULT_LEFT));
    let rw = rightCollapsed ? 0 : Math.max(MIN_RIGHT, Math.min(MAX_RIGHT, rightW || DEFAULT_RIGHT));
    const maxBudget = Math.max(0, vw - ribbonW - MIN_CENTER - 16);
    if (lw + rw > maxBudget) {
      const ratio = maxBudget / (lw + rw);
      lw = Math.floor(lw * ratio);
      rw = Math.floor(rw * ratio);
    }
    root.style.setProperty('--left-w', `${lw}px`);
    root.style.setProperty('--right-w', `${rw}px`);
  }

  function sync() {
    const l = getLayout();
    applyWidths(l.leftWidth, l.rightWidth, l.leftCollapsed, l.rightCollapsed);
  }

  function bindHandle(handle, side) {
    if (!handle) return;
    let dragging = false;
    let startX = 0;
    let startW = 0;
    let curW = 0;

    handle.addEventListener('pointerdown', (e) => {
      if (window.innerWidth <= 768) return;
      dragging = true;
      startX = e.clientX;
      const l = getLayout();
      startW = side === 'left' ? l.leftWidth : l.rightWidth;
      curW = startW;
      handle.classList.add('dragging');
      handle.setPointerCapture(e.pointerId);
      document.body.style.userSelect = 'none';
      document.body.style.cursor = 'col-resize';
    });

    handle.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const l = getLayout();
      if (side === 'left') {
        curW = Math.max(MIN_LEFT, Math.min(MAX_LEFT, Math.round(startW + dx)));
        applyWidths(curW, l.rightWidth, false, l.rightCollapsed);
      } else {
        curW = Math.max(MIN_RIGHT, Math.min(MAX_RIGHT, Math.round(startW - dx)));
        applyWidths(l.leftWidth, curW, l.leftCollapsed, false);
      }
    });

    const finish = () => {
      if (!dragging) return;
      dragging = false;
      handle.classList.remove('dragging');
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      if (side === 'left') onCommit({ leftWidth: curW, leftCollapsed: false });
      else onCommit({ rightWidth: curW, rightCollapsed: false });
    };
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('pointercancel', finish);

    handle.addEventListener('dblclick', () => {
      if (side === 'left') onCommit({ leftWidth: DEFAULT_LEFT });
      else onCommit({ rightWidth: DEFAULT_RIGHT });
      sync();
    });

    handle.addEventListener('keydown', (e) => {
      const l = getLayout();
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      const step = e.key === 'ArrowRight' ? 12 : -12;
      if (side === 'left') {
        onCommit({ leftWidth: Math.max(MIN_LEFT, Math.min(MAX_LEFT, l.leftWidth + step)) });
      } else {
        onCommit({ rightWidth: Math.max(MIN_RIGHT, Math.min(MAX_RIGHT, l.rightWidth - step)) });
      }
      sync();
    });
  }

  bindHandle(leftHandle, 'left');
  bindHandle(rightHandle, 'right');
  const ro = new ResizeObserver(sync);
  ro.observe(root);
  window.addEventListener('resize', sync);
  sync();

  return { sync, destroy: () => { ro.disconnect(); window.removeEventListener('resize', sync); } };
}
