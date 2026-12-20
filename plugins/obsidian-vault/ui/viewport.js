// 三档响应式断点与 visualViewport 软键盘监听（直译自宿主 LWT useVisualViewport.js，零依赖）
// - desktop: >= 1024px（完整四列）
// - tablet:  768px ~ 1023px（左栏可停靠，右栏互斥滑出抽屉）
// - mobile:  < 768px（默认全屏内容，左右侧栏均互斥滑出）

export function getViewportMode(w = window.innerWidth) {
  if (w >= 1024) return 'desktop';
  if (w >= 768) return 'tablet';
  return 'mobile';
}

export function createViewportController({ root = document.documentElement, onModeChange } = {}) {
  let mode = getViewportMode();
  let keyboardOpen = false;

  const mqTablet = window.matchMedia('(min-width: 768px) and (max-width: 1023px)');
  const mqDesktop = window.matchMedia('(min-width: 1024px)');

  function applyMode() {
    const next = getViewportMode();
    const changed = next !== mode;
    mode = next;
    root.dataset.vp = mode;
    if (changed && typeof onModeChange === 'function') onModeChange(mode);
  }

  function syncVisualViewport() {
    const vv = window.visualViewport;
    if (!vv) return;
    const innerH = Number(window.innerHeight) || 0;
    const vvH = Number(vv.height) || innerH;
    const vvTop = Math.max(0, Number(vv.offsetTop) || 0);
    const open = innerH > 0 && innerH - vvH > 80;
    keyboardOpen = open;
    root.dataset.kb = open ? 'open' : 'closed';
    if (open) {
      root.style.setProperty('--vv-height', `${Math.round(vvH)}px`);
      root.style.setProperty('--kb-inset', `${Math.round(Math.max(0, innerH - vvH - vvTop))}px`);
    } else {
      root.style.removeProperty('--vv-height');
      root.style.setProperty('--kb-inset', '0px');
    }
  }

  const onMq = () => applyMode();
  mqTablet.addEventListener('change', onMq);
  mqDesktop.addEventListener('change', onMq);
  window.addEventListener('resize', applyMode);
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncVisualViewport);
    window.visualViewport.addEventListener('scroll', syncVisualViewport);
  }

  applyMode();
  syncVisualViewport();

  return {
    getMode: () => mode,
    isMobile: () => mode === 'mobile',
    isTablet: () => mode === 'tablet',
    isDesktop: () => mode === 'desktop',
    isKeyboardOpen: () => keyboardOpen,
    destroy() {
      mqTablet.removeEventListener('change', onMq);
      mqDesktop.removeEventListener('change', onMq);
      window.removeEventListener('resize', applyMode);
      if (window.visualViewport) {
        window.visualViewport.removeEventListener('resize', syncVisualViewport);
        window.visualViewport.removeEventListener('scroll', syncVisualViewport);
      }
    },
  };
}
