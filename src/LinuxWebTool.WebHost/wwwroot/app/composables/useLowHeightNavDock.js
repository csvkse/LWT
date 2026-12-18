import { onUnmounted, ref } from 'vue';
import { registerFloatingAction } from '../store/floatingActions.js';

export const LOW_HEIGHT_NAV_QUERY = '(max-height: 700px) and (max-width: 767px)';

/**
 * 低高度移动端视口（<=700px 且 <=767px）顶部导航栏自动隐藏时，
 * 将「菜单导航」与「全局快搜」无缝注册进全站唯一 FloatingActionDock，
 * 单手即可从右下角 Speed-Dial 统一完成切页与检索。
 */
export function useLowHeightNavDock({ isPublic, toggleMobileMenu, openPalette }) {
  const isLowHeight = ref(false);
  let mql = null;
  const sync = () => {
    isLowHeight.value = Boolean(mql && mql.matches);
  };

  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    mql = window.matchMedia(LOW_HEIGHT_NAV_QUERY);
    sync();
    if (typeof mql.addEventListener === 'function') mql.addEventListener('change', sync);
    else if (typeof mql.addListener === 'function') mql.addListener(sync);
  }

  const unregSearch = registerFloatingAction({
    id: 'low-height-search',
    label: '全局快搜',
    icon: 'search',
    priority: 0,
    order: 10,
    pinBottom: true,
    shortcut: 'double-tap',
    variant: 'secondary',
    mobileOnly: true,
    ariaLabel: '打开全局快速检索',
    visible: () => !isPublic.value && isLowHeight.value,
    onClick: () => openPalette(),
  });

  const unregNav = registerFloatingAction({
    id: 'low-height-nav',
    label: '菜单导航',
    icon: 'more',
    priority: 0,
    order: 20,
    pinBottom: true,
    shortcut: 'long-press',
    variant: 'secondary',
    mobileOnly: true,
    ariaLabel: '打开菜单导航',
    visible: () => !isPublic.value && isLowHeight.value,
    onClick: () => toggleMobileMenu(),
  });

  onUnmounted(() => {
    unregNav();
    unregSearch();
    if (mql) {
      if (typeof mql.removeEventListener === 'function') mql.removeEventListener('change', sync);
      else if (typeof mql.removeListener === 'function') mql.removeListener(sync);
    }
  });

  return { isLowHeight };
}
