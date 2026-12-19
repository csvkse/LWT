/**
 * 监听 window.visualViewport（iOS Safari / Edge WKWebView 软键盘弹起时 Layout Viewport 不缩小，
 * 仅缩小/平移 Visual Viewport，导致 fixed 嵌套 iframe 内输入框出现蓝色光标错位）。
 */
import { onBeforeUnmount, onMounted, reactive } from 'vue';

export function useVisualViewport() {
  const vp = reactive({ keyboardOpen: false, offsetTop: 0, height: 0 });
  let vv = null;

  function sync() {
    if (typeof window === 'undefined' || !vv) return;
    const innerH = Number(window.innerHeight) || 0;
    const vvH = Number(vv.height) || innerH;
    const vvTop = Math.max(0, Number(vv.offsetTop) || 0);
    const open = innerH > 0 && innerH - vvH > 80;
    vp.keyboardOpen = open;
    vp.offsetTop = open ? Math.round(vvTop) : 0;
    vp.height = open ? Math.round(vvH) : 0;
  }

  onMounted(() => {
    if (typeof window === 'undefined' || !window.visualViewport) return;
    vv = window.visualViewport;
    sync();
    vv.addEventListener('resize', sync);
    vv.addEventListener('scroll', sync);
  });

  onBeforeUnmount(() => {
    if (!vv) return;
    vv.removeEventListener('resize', sync);
    vv.removeEventListener('scroll', sync);
    vv = null;
  });

  return vp;
}
