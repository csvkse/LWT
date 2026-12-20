// 移动端 / 平板端互斥滑动抽屉控制器（零依赖 Pointer Events）：
// - 状态机：none | left | right | tabs | more（严格互斥，打开任一侧自动收起另一侧）
// - 防冲突：排除 pre/table/.cm-editor/.obs-mermaid-wrap/.jc-stage/.graph-stage/输入框等横滑或编辑区域
// - 意图锁：12px 死区 + |dx| > |dy| * 1.45 才锁水平拖拽，多指立刻取消放行缩放
// - 物理跟手：translate3d 合成层动画 + Scrim 透明度联动 + 比例/速度阈值吸附
// - 返回键栈：抽屉打开时 pushState，浏览器/系统返回键优先收起抽屉而非跳离插件

const SWIPE_DEADZONE = 12;
const ANGLE_RATIO = 1.45;
const OPEN_RATIO = 0.35;
const VELOCITY_SNAP = 0.45; // px/ms

const EXCLUDE_SELECTOR = [
  'pre',
  'table',
  '.cm-scroller',
  '.cm-editor',
  '.obs-mermaid-wrap',
  '.obs-math-block',
  '.jc-stage',
  '.graph-stage',
  '.lightbox-stage',
  '.ws-tab-bar',
  'input',
  'textarea',
  'select',
  '[contenteditable="true"]',
  '[data-no-drawer-swipe]',
].join(',');

export function createDrawerController({
  workspaceEl,
  leftEl,
  rightEl,
  backdropEl,
  tabsSheetEl,
  moreSheetEl,
  getMode,
  onChange,
}) {
  let state = 'none'; // 'none' | 'left' | 'right' | 'tabs' | 'more'
  let pushedHistory = false;
  let backdropPointerDown = false;

  // 拖拽态
  const pointers = new Set();
  let tracking = false;
  let lockedAxis = ''; // '' | 'x' | 'y'
  let dragTarget = ''; // '' | 'left' | 'right'
  let startX = 0;
  let startY = 0;
  let lastX = 0;
  let lastT = 0;
  let velocity = 0;
  let curOffset = 0;
  let drawerW = 280;

  function isOverlayAllowed(side) {
    const m = getMode();
    if (m === 'desktop') return false;
    if (m === 'tablet') return side === 'right';
    return true;
  }

  function clearInlineStyles() {
    if (leftEl) {
      leftEl.style.transition = '';
      leftEl.style.transform = '';
    }
    if (rightEl) {
      rightEl.style.transition = '';
      rightEl.style.transform = '';
    }
    if (backdropEl) {
      backdropEl.style.transition = '';
      backdropEl.style.opacity = '';
    }
  }

  function syncDom() {
    const m = getMode();
    const isLeftOpen = state === 'left' && isOverlayAllowed('left');
    const isRightOpen = state === 'right' && isOverlayAllowed('right');
    const isTabsOpen = state === 'tabs' && m === 'mobile';
    const isMoreOpen = state === 'more' && m === 'mobile';
    const anyOpen = isLeftOpen || isRightOpen || isTabsOpen || isMoreOpen;

    leftEl?.classList.toggle('drawer-open', isLeftOpen);
    rightEl?.classList.toggle('drawer-open', isRightOpen);
    tabsSheetEl?.classList.toggle('hidden', !isTabsOpen);
    moreSheetEl?.classList.toggle('hidden', !isMoreOpen);

    if (backdropEl) {
      backdropEl.classList.toggle('visible', anyOpen);
      backdropEl.setAttribute('aria-hidden', anyOpen ? 'false' : 'true');
    }
    workspaceEl?.classList.toggle('drawer-active', isLeftOpen || isRightOpen);
    if (typeof onChange === 'function') onChange(state);
  }

  function setState(next, { skipHistory = false } = {}) {
    if (next !== 'none') {
      const m = getMode();
      if (m === 'desktop') return;
      if (m === 'tablet' && next !== 'right') return;
    }
    clearInlineStyles();
    const wasNone = state === 'none';
    state = next;
    syncDom();

    if (!skipHistory) {
      if (wasNone && next !== 'none') {
        try {
          window.history.pushState({ lwtObsDrawer: next }, '');
          pushedHistory = true;
        } catch { /* ignore iframe sandbox */ }
      } else if (!wasNone && next === 'none' && pushedHistory) {
        pushedHistory = false;
        try {
          if (window.history.state?.lwtObsDrawer) window.history.back();
        } catch { /* ignore */ }
      }
    }
  }

  function open(side) { setState(state === side ? 'none' : side); }
  function forceOpen(side) { setState(side); }
  function close() { if (state !== 'none') setState('none'); }

  function onModeChange(mode) {
    if (mode === 'desktop' && state !== 'none') {
      pushedHistory = false;
      state = 'none';
    } else if (mode === 'tablet' && state !== 'none' && state !== 'right') {
      pushedHistory = false;
      state = 'none';
    }
    clearInlineStyles();
    syncDom();
  }

  // 点击遮罩关闭（与宿主 ActionSheetHost 同款：pointerdown + click 同源判定，防拖选误关）
  if (backdropEl) {
    backdropEl.addEventListener('pointerdown', (e) => {
      backdropPointerDown = e.target === backdropEl;
    });
    backdropEl.addEventListener('click', (e) => {
      const ok = backdropPointerDown && e.target === backdropEl;
      backdropPointerDown = false;
      if (ok) close();
    });
  }

  // Sheet 内关闭按钮
  [tabsSheetEl, moreSheetEl].forEach((sheet) => {
    sheet?.addEventListener('click', (e) => {
      if (e.target.closest('[data-close-sheet]')) close();
    });
  });

  // 浏览器/系统返回键优先关闭抽屉
  window.addEventListener('popstate', () => {
    if (state !== 'none') {
      pushedHistory = false;
      setState('none', { skipHistory: true });
    }
  });

  // 全区域防冲突水平轻扫（仅 mobile 启用双侧；tablet 仅在右抽屉打开时允许右滑关闭）
  function startDrag(e) {
    if (e.button !== undefined && e.button !== 0 && e.pointerType === 'mouse') return;
    pointers.add(e.pointerId);
    if (pointers.size > 1) {
      cancelDrag();
      return;
    }
    const mode = getMode();
    if (mode === 'desktop') return;
    // 若模态框正在显示，不接管手势
    if (document.querySelector('.modal:not(.hidden)')) return;
    if (state === 'tabs' || state === 'more') return;

    if (state === 'none') {
      if (mode !== 'mobile') return;
      if (e.target.closest?.(EXCLUDE_SELECTOR)) return;
      // 忽略紧贴系统边缘 16px 内开始的拖动手势，避免与 OS 返回争夺
      if (e.clientX < 16 || e.clientX > window.innerWidth - 16) return;
    }

    tracking = true;
    lockedAxis = '';
    dragTarget = '';
    startX = lastX = e.clientX;
    startY = e.clientY;
    lastT = performance.now();
    velocity = 0;
    curOffset = 0;
  }

  function moveDrag(e) {
    if (!tracking || !pointers.has(e.pointerId)) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;

    if (!lockedAxis) {
      if (Math.abs(dx) < SWIPE_DEADZONE && Math.abs(dy) < SWIPE_DEADZONE) return;
      if (Math.abs(dx) > Math.abs(dy) * ANGLE_RATIO) {
        if (state === 'none') {
          dragTarget = dx > 0 ? 'left' : 'right';
          drawerW = (dragTarget === 'left' ? leftEl : rightEl)?.getBoundingClientRect().width || 280;
        } else if (state === 'left' && dx < 0) {
          dragTarget = 'left';
          drawerW = leftEl?.getBoundingClientRect().width || 280;
        } else if (state === 'right' && dx > 0) {
          dragTarget = 'right';
          drawerW = rightEl?.getBoundingClientRect().width || 280;
        } else {
          cancelDrag();
          return;
        }
        lockedAxis = 'x';
        const el = dragTarget === 'left' ? leftEl : rightEl;
        if (el) el.style.transition = 'none';
        if (backdropEl) {
          backdropEl.style.transition = 'none';
          backdropEl.classList.add('visible');
        }
      } else {
        lockedAxis = 'y';
        tracking = false;
        return;
      }
    }

    if (lockedAxis !== 'x' || !dragTarget) return;
    const now = performance.now();
    const dt = Math.max(1, now - lastT);
    velocity = (e.clientX - lastX) / dt;
    lastX = e.clientX;
    lastT = now;

    if (state === 'none') {
      if (dragTarget === 'left') {
        curOffset = Math.max(0, Math.min(drawerW, dx));
        if (leftEl) leftEl.style.transform = `translate3d(${curOffset - drawerW}px, 0, 0)`;
      } else {
        curOffset = Math.max(0, Math.min(drawerW, -dx));
        if (rightEl) rightEl.style.transform = `translate3d(${drawerW - curOffset}px, 0, 0)`;
      }
      if (backdropEl) backdropEl.style.opacity = String(curOffset / drawerW);
    } else if (state === 'left') {
      curOffset = Math.max(0, Math.min(drawerW, drawerW + dx));
      if (leftEl) leftEl.style.transform = `translate3d(${curOffset - drawerW}px, 0, 0)`;
      if (backdropEl) backdropEl.style.opacity = String(curOffset / drawerW);
    } else if (state === 'right') {
      curOffset = Math.max(0, Math.min(drawerW, drawerW - dx));
      if (rightEl) rightEl.style.transform = `translate3d(${drawerW - curOffset}px, 0, 0)`;
      if (backdropEl) backdropEl.style.opacity = String(curOffset / drawerW);
    }
  }

  function finishDrag(e) {
    pointers.delete(e.pointerId);
    if (!tracking || lockedAxis !== 'x' || !dragTarget) {
      tracking = false;
      lockedAxis = '';
      dragTarget = '';
      return;
    }
    const target = dragTarget;
    const v = velocity;
    const ratio = curOffset / Math.max(1, drawerW);
    tracking = false;
    lockedAxis = '';
    dragTarget = '';

    let shouldOpen = ratio > OPEN_RATIO;
    if (state === 'none') {
      if (target === 'left' && v > VELOCITY_SNAP) shouldOpen = true;
      if (target === 'right' && v < -VELOCITY_SNAP) shouldOpen = true;
    } else {
      if (target === 'left' && v < -VELOCITY_SNAP) shouldOpen = false;
      if (target === 'right' && v > VELOCITY_SNAP) shouldOpen = false;
    }
    setState(shouldOpen ? target : 'none');
  }

  function cancelDrag() {
    pointers.clear();
    if (lockedAxis === 'x') {
      clearInlineStyles();
      syncDom();
    }
    tracking = false;
    lockedAxis = '';
    dragTarget = '';
  }

  const host = workspaceEl || document.body;
  host.addEventListener('pointerdown', startDrag, { passive: true });
  window.addEventListener('pointermove', moveDrag, { passive: true });
  window.addEventListener('pointerup', finishDrag, { passive: true });
  window.addEventListener('pointercancel', cancelDrag, { passive: true });

  syncDom();

  return {
    getState: () => state,
    isOpen: () => state !== 'none',
    open,
    forceOpen,
    close,
    onModeChange,
    destroy() {
      host.removeEventListener('pointerdown', startDrag);
      window.removeEventListener('pointermove', moveDrag);
      window.removeEventListener('pointerup', finishDrag);
      window.removeEventListener('pointercancel', cancelDrag);
    },
  };
}
