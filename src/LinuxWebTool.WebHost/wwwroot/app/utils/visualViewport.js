/**
 * 软键盘可视化视口适配：把被软键盘遮挡的高度与偏移写入 CSS 变量。
 *
 * 背景：iOS Safari 不支持 viewport 的 interactive-widget=resizes-content，
 * 软键盘只收缩 visualViewport 而不改变布局视口，故必须用 visualViewport
 * 度量出键盘实际占用高度，交给固定定位的软键栏与终端容器消费。
 *
 * 统一视口变量：
 * - --kb-inset：被软键盘遮挡的底部高度（px）
 * - --vv-height：visualViewport.height（可视视口高度 px）
 * - --kb-visible-top：visualViewport.offsetTop（可视视口顶部偏移 px）
 */

const DEFAULT_THRESHOLD = 120;
const VIEWPORT_VARS = ['--kb-inset', '--vv-height', '--kb-visible-top'];

function readViewportMetrics(viewport, layoutHeight, threshold = DEFAULT_THRESHOLD) {
  return {
    inset: computeKeyboardInset(viewport, layoutHeight, threshold),
    height: Math.round(Number(viewport && viewport.height) || 0),
    offsetTop: Math.round(Number(viewport && viewport.offsetTop) || 0),
  };
}

function writeViewportVars(target, metrics) {
  const style = target && target.style;
  if (!style || typeof style.setProperty !== 'function') return;
  try {
    style.setProperty('--kb-inset', `${metrics.inset}px`);
    style.setProperty('--vv-height', `${metrics.height}px`);
    style.setProperty('--kb-visible-top', `${metrics.offsetTop}px`);
  } catch { /* 只读样式或测试桩 */ }
}

function clearViewportVars(target) {
  const style = target && target.style;
  if (!style) return;
  try {
    if (typeof style.removeProperty === 'function') {
      for (const name of VIEWPORT_VARS) style.removeProperty(name);
    } else if (typeof style.setProperty === 'function') {
      style.setProperty('--kb-inset', '0px');
      style.setProperty('--vv-height', '0px');
      style.setProperty('--kb-visible-top', '0px');
    }
  } catch { /* 只读样式或测试桩 */ }
}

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
    const layoutHeight = (typeof document !== 'undefined' && document.documentElement?.clientHeight) || window.innerHeight || 0;
    const inset = computeKeyboardInset(viewport, layoutHeight);
    if (inset === last) return;
    last = inset;
    onChange(inset);
  }

  function schedule() {
    if (frame) return;
    if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(measure);
    else measure();
  }

  viewport.addEventListener('resize', schedule);
  viewport.addEventListener('scroll', schedule);
  schedule();

  return () => {
    viewport.removeEventListener('resize', schedule);
    viewport.removeEventListener('scroll', schedule);
    if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
    frame = 0;
  };
}

/**
 * 把 visualViewport 度量统一写入目标元素的 CSS 变量，并以 rAF 合并回调。
 * 回调为可选：onChange({ inset, height, offsetTop })；返回清理函数，会解绑监听并移除 CSS 变量。
 *
 * @param {HTMLElement|null} target 写入 CSS 变量的元素（默认 document.documentElement）
 * @param {object} [options]
 * @param {(metrics: { inset: number, height: number, offsetTop: number }) => void} [options.onChange]
 * @param {number} [options.threshold]
 * @returns {() => void}
 */
export function attachKeyboardInset(target, options = {}) {
  const doc = typeof document !== 'undefined' ? document : null;
  const el = (typeof target === 'string' && doc ? doc.querySelector(target) : target) || doc?.documentElement || null;
  const opts = options || {};
  const onChange = typeof opts.onChange === 'function' ? opts.onChange : null;
  const threshold = typeof opts.threshold === 'number' ? opts.threshold : DEFAULT_THRESHOLD;
  const viewport = typeof window !== 'undefined' ? window.visualViewport : null;

  if (!viewport) {
    const layoutHeight = (doc?.documentElement?.clientHeight) ||
      (typeof window !== 'undefined' ? window.innerHeight : 0) || 0;
    const metrics = { inset: 0, height: Math.round(layoutHeight), offsetTop: 0 };
    writeViewportVars(el, metrics);
    if (onChange) onChange(metrics);
    return () => clearViewportVars(el);
  }

  let lastKey = '';
  let frame = 0;
  let disposed = false;

  function measure() {
    frame = 0;
    if (disposed) return;
    const layoutHeight = (doc?.documentElement?.clientHeight) ||
      (typeof window !== 'undefined' ? window.innerHeight : 0) || 0;
    const metrics = readViewportMetrics(viewport, layoutHeight, threshold);
    const key = `${metrics.inset}|${metrics.height}|${metrics.offsetTop}`;
    if (key === lastKey) return;
    lastKey = key;
    writeViewportVars(el, metrics);
    if (onChange) onChange(metrics);
  }

  function schedule() {
    if (disposed || frame) return;
    if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(measure);
    else measure();
  }

  if (typeof viewport.addEventListener === 'function') {
    viewport.addEventListener('resize', schedule);
    viewport.addEventListener('scroll', schedule);
  }
  schedule();

  return () => {
    if (disposed) return;
    disposed = true;
    if (typeof viewport.removeEventListener === 'function') {
      viewport.removeEventListener('resize', schedule);
      viewport.removeEventListener('scroll', schedule);
    }
    if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
    frame = 0;
    clearViewportVars(el);
  };
}
