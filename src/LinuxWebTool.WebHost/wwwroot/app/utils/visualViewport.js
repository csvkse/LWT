/**
 * 软键盘可视化视口适配：把被软键盘遮挡的高度与偏移写入 CSS 变量。
 *
 * 背景：iOS Safari 不支持 viewport 的 interactive-widget=resizes-content，
 * 软键盘只收缩 visualViewport 而不改变布局视口，故必须用 visualViewport
 * 度量出键盘实际占用高度，交给固定定位的软键栏与终端容器消费。
 */

const DEFAULT_THRESHOLD = 120;

/**
 * 计算被软键盘遮挡的底部高度（CSS 像素）。
 * - 布局视口高度 - 可视视口高度 - 可视视口顶部偏移
 * - 捏合缩放（scale > 1.01）时不视为键盘
 */
export function computeKeyboardInset(visualViewport, layoutHeight, threshold = DEFAULT_THRESHOLD) {
  if (!visualViewport) return 0;
  if (typeof visualViewport.scale === 'number' && visualViewport.scale > 1.01) return 0;
  const height = Number(visualViewport.height) || 0;
  const offsetTop = Number(visualViewport.offsetTop) || 0;
  const inset = (Number(layoutHeight) || 0) - height - offsetTop;
  return inset > threshold ? Math.round(inset) : 0;
}

/**
 * 订阅软键盘遮挡变化，回调收到入参 px 值。
 * 返回取消订阅函数；环境不支持 visualViewport 时返回 no-op。
 */
export function observeKeyboardInset(onChange) {
  const viewport = typeof window !== 'undefined' ? window.visualViewport : null;
  if (!viewport || typeof onChange !== 'function') return () => {};

  let last = -1;
  let frame = 0;

  function measure() {
    frame = 0;
    const layoutHeight = document.documentElement?.clientHeight || window.innerHeight || 0;
    const inset = computeKeyboardInset(viewport, layoutHeight);
    if (inset === last) return;
    last = inset;
    onChange(inset);
  }

  function schedule() {
    if (frame) return;
    frame = requestAnimationFrame(measure);
  }

  viewport.addEventListener('resize', schedule);
  viewport.addEventListener('scroll', schedule);
  schedule();

  return () => {
    viewport.removeEventListener('resize', schedule);
    viewport.removeEventListener('scroll', schedule);
    if (frame) cancelAnimationFrame(frame);
  };
}
