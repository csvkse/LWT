import { computed, onBeforeUnmount, ref, watch } from 'vue';

// 悬浮控制条拖拽组合式函数。
// 关键约束：
// 1. 指针在 pointerdown 阶段立即 setPointerCapture，指针移出元素/经过 iframe 时
//    事件仍回到控制条，避免断拖；调用方据此对 iframe 施加 pointer-events-none 兜底。
// 2. 位移只在 requestAnimationFrame 中写入 transform: translate3d(...)，
//    拖拽期间不修改任何响应式状态，不触发 Vue 重渲染，也不读写 left/top。
// 3. 仅在手势结束（pointerup / pointercancel / blur / 卸载）时把夹紧到视口
//    安全边距内的坐标提交回响应式状态。
const DEFAULT_MARGIN = 8;
const DEFAULT_TOP = 10;
const DEFAULT_THRESHOLD = 4;

export function useFloatingDrag(elRef, options = {}) {
  const margin = Number.isFinite(options.margin) ? options.margin : DEFAULT_MARGIN;
  const threshold = Number.isFinite(options.threshold) ? options.threshold : DEFAULT_THRESHOLD;
  const defaultTop = Number.isFinite(options.defaultTop) ? options.defaultTop : DEFAULT_TOP;

  const isDragging = ref(false);
  const position = ref(null);

  let state = null;
  let pending = null;
  let rafId = 0;
  let suppressClick = false;
  let clickTimer = 0;
  let detachElement = null;

  const floatStyle = computed(() => {
    const base = {
      left: '0px',
      top: '0px',
      willChange: 'transform',
      touchAction: 'none',
    };
    if (!position.value) {
      // 默认居中：transform 百分比相对元素自身尺寸，无需读取布局。
      return {
        ...base,
        transform: `translate3d(calc(50vw - 50%), ${defaultTop}px, 0)`,
      };
    }
    return {
      ...base,
      transform: `translate3d(${position.value.x}px, ${position.value.y}px, 0)`,
    };
  });

  function clampToViewport(x, y, width, height) {
    const maxX = Math.max(margin, window.innerWidth - width - margin);
    const maxY = Math.max(margin, window.innerHeight - height - margin);
    return {
      x: Math.min(Math.max(margin, x), maxX),
      y: Math.min(Math.max(margin, y), maxY),
    };
  }

  function writeTransform(x, y) {
    const el = elRef.value;
    if (el) el.style.transform = `translate3d(${x}px, ${y}px, 0)`;
  }

  function flushFrame() {
    rafId = 0;
    if (pending) writeTransform(pending.x, pending.y);
  }

  function scheduleFrame() {
    if (!rafId) rafId = window.requestAnimationFrame(flushFrame);
  }

  function removeWindowListeners() {
    window.removeEventListener('pointermove', handlePointerMove);
    window.removeEventListener('pointerup', handlePointerUp);
    window.removeEventListener('pointercancel', handlePointerUp);
    window.removeEventListener('blur', handleWindowBlur);
  }

  function handlePointerDown(event) {
    if (state) return;
    if (event.isPrimary === false) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const el = elRef.value;
    if (!el) return;

    const rect = el.getBoundingClientRect();
    state = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: rect.left,
      originY: rect.top,
      width: rect.width,
      height: rect.height,
      moved: false,
      captured: false,
    };
    // 立即进入拖拽态：iframe 同步屏蔽指针事件，防止指针划过 iframe 时丢失事件。
    // 注意：仅在位移超过 threshold 后才 setPointerCapture，避免拦截子按钮的正常 click。
    isDragging.value = true;
    window.addEventListener('pointermove', handlePointerMove, { passive: false });
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerUp);
    window.addEventListener('blur', handleWindowBlur);
  }

  function handlePointerMove(event) {
    if (!state || event.pointerId !== state.pointerId) return;
    const dx = event.clientX - state.startX;
    const dy = event.clientY - state.startY;
    if (!state.moved) {
      if (Math.hypot(dx, dy) < threshold) return;
      state.moved = true;
      const el = elRef.value;
      try {
        el?.setPointerCapture?.(event.pointerId);
        state.captured = Boolean(el?.hasPointerCapture?.(event.pointerId));
      } catch {
        state.captured = false;
      }
    }
    if (event.cancelable) event.preventDefault();
    const next = clampToViewport(
      state.originX + dx,
      state.originY + dy,
      state.width,
      state.height,
    );
    pending = next;
    scheduleFrame();
  }

  function handlePointerUp(event) {
    if (!state || event.pointerId !== state.pointerId) return;
    endDrag();
  }

  function handleWindowBlur() {
    endDrag({ silent: true });
  }

  function suppressNextClick() {
    suppressClick = true;
    window.clearTimeout(clickTimer);
    clickTimer = window.setTimeout(() => {
      suppressClick = false;
      clickTimer = 0;
    }, 0);
  }

  function endDrag(options2 = {}) {
    if (!state) return;
    const { pointerId, moved, captured } = state;
    const el = elRef.value;
    const next = pending;
    state = null;
    pending = null;
    if (rafId) {
      window.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    removeWindowListeners();

    if (moved && next && !options2.discard) {
      writeTransform(next.x, next.y);
      position.value = next;
      if (!options2.silent) suppressNextClick();
    }
    if (captured && el && pointerId !== undefined) {
      try {
        if (el.hasPointerCapture?.(pointerId)) el.releasePointerCapture(pointerId);
      } catch {
        // 忽略释放失败
      }
    }
    isDragging.value = false;
  }

  function handleClickCapture(event) {
    if (!suppressClick) return;
    suppressClick = false;
    event.stopPropagation();
    event.preventDefault();
  }

  // 视口变化后重新夹紧已提交的位置，避免控制条停留在不可见区域。
  function reposition() {
    const el = elRef.value;
    if (!el || !position.value) return;
    const rect = el.getBoundingClientRect();
    position.value = clampToViewport(rect.left, rect.top, rect.width, rect.height);
  }

  function reset() {
    endDrag({ silent: true, discard: true });
    position.value = null;
  }

  watch(elRef, (el) => {
    if (detachElement) {
      detachElement();
      detachElement = null;
    }
    if (!el) {
      endDrag({ silent: true });
      return;
    }
    const onLostCapture = () => {
      if (state) endDrag();
    };
    el.addEventListener('lostpointercapture', onLostCapture);
    detachElement = () => el.removeEventListener('lostpointercapture', onLostCapture);
  });

  onBeforeUnmount(() => {
    endDrag({ silent: true });
    removeWindowListeners();
    window.clearTimeout(clickTimer);
    clickTimer = 0;
    if (detachElement) {
      detachElement();
      detachElement = null;
    }
  });

  return {
    isDragging,
    position,
    floatStyle,
    onPointerDown: handlePointerDown,
    onPointerMove: handlePointerMove,
    onPointerUp: handlePointerUp,
    onClickCapture: handleClickCapture,
    endDrag,
    reposition,
    reset,
  };
}
