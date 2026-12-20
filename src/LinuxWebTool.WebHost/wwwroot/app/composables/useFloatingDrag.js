import { computed, onBeforeUnmount, ref, watch } from 'vue';

// 悬浮控制条拖拽组合式函数。
// 关键约束：
// 1. pointerdown 阶段立即进入拖拽态（调用方据此对 iframe 施加 pointer-events-none），
//    位移超过 threshold 后再 setPointerCapture，既防断拖又不拦截子按钮正常 click。
// 2. 位移只在 requestAnimationFrame 中写入 left/top/right/bottom + transform: translate3d(...)，
//    确保首次拖拽（anchor/left:50% 初始态）与后续拖拽始终处于同一视口坐标系，
//    且拖拽期间不修改任何响应式状态、不触发 Vue 重渲染。
// 3. 仅在手势结束（pointerup / pointercancel / blur / 卸载）时把夹紧到视口
//    安全边距内的坐标提交回响应式状态。
const DEFAULT_MARGIN = 8;
const DEFAULT_TOP = 10;
const DEFAULT_THRESHOLD = 4;
const CLICK_SUPPRESS_MS = 120;

export function useFloatingDrag(elRef, options = {}) {
  const margin = Number.isFinite(options.margin) ? options.margin : DEFAULT_MARGIN;
  const threshold = Number.isFinite(options.threshold) ? options.threshold : DEFAULT_THRESHOLD;
  const defaultTop = Number.isFinite(options.defaultTop) ? options.defaultTop : DEFAULT_TOP;
  const collision = options.collision || null;
  const collisionId = options.collisionId ? String(options.collisionId) : '';
  const collisionPriority = Number.isFinite(options.priority) ? options.priority : 0;
  const collisionAnchor = options.anchor || null;

  const isDragging = ref(false), position = ref(null);
  let state = null, pending = null, rafId = 0, suppressClick = false, clickTimer = 0;
  let detachElement = null, collisionHandle = null, collisionEl = null;

  const floatStyle = computed(() => {
    const base = {
      left: '0px',
      top: '0px',
      willChange: 'transform',
      touchAction: 'none',
    };
    if (!position.value) {
      if (collisionAnchor) {
        const hasL = Number.isFinite(collisionAnchor.left), hasR = Number.isFinite(collisionAnchor.right);
        const hasT = Number.isFinite(collisionAnchor.top), hasB = Number.isFinite(collisionAnchor.bottom);
        return {
          willChange: 'transform', touchAction: 'none', transform: 'none',
          left: hasL ? `${collisionAnchor.left}px` : 'auto',
          right: !hasL && hasR ? `${collisionAnchor.right}px` : 'auto',
          top: hasT ? `${collisionAnchor.top}px` : 'auto',
          bottom: !hasT && hasB ? `${collisionAnchor.bottom}px` : 'auto',
        };
      }
      // 默认居中：用 left:50% + translateX(-50%) 避免 100vw 含滚动条宽度引起 SE3 横向溢出。
      return { left: '50%', right: 'auto', top: `${defaultTop}px`, bottom: 'auto', willChange: 'transform', touchAction: 'none', transform: 'translate3d(-50%, 0, 0)' };
    }
    return { ...base, right: 'auto', bottom: 'auto', transform: `translate3d(${position.value.x}px, ${position.value.y}px, 0)` };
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
    if (!el || !el.style) return;
    // 与 floatingCollision.applyFloatingLayout 保持同一坐标系：
    // 首次拖拽时 position 仍为 null（元素可能处于 right/bottom/left:50% 锚点态），
    // 若仅改 transform 会叠加锚点偏移导致胶囊飞出视口，必须同步归一化到 left:0 / top:0。
    el.style.left = '0px';
    el.style.top = '0px';
    el.style.right = 'auto';
    el.style.bottom = 'auto';
    el.style.transform = `translate3d(${x}px, ${y}px, 0)`;
  }

  function restoreInlineStyle(el, saved) {
    if (!el || !el.style || !saved) return;
    el.style.left = saved.left;
    el.style.top = saved.top;
    el.style.right = saved.right;
    el.style.bottom = saved.bottom;
    el.style.transform = saved.transform;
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

    suppressClick = false;
    window.clearTimeout(clickTimer);
    clickTimer = 0;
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
      savedStyle: el.style ? {
        left: el.style.left || '',
        top: el.style.top || '',
        right: el.style.right || '',
        bottom: el.style.bottom || '',
        transform: el.style.transform || '',
      } : null,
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
    if (event.pointerType === 'mouse' && typeof event.buttons === 'number' && event.buttons === 0) {
      endDrag();
      return;
    }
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
    const rawX = state.originX + dx;
    const rawY = state.originY + dy;
    const next = collisionHandle && typeof collisionHandle.clamp === 'function'
      ? collisionHandle.clamp(rawX, rawY, state.width, state.height)
      : clampToViewport(rawX, rawY, state.width, state.height);
    pending = next;
    if (collisionHandle) collisionHandle.setPreferred(next.x, next.y, { dragging: true, immediate: true });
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
    }, CLICK_SUPPRESS_MS);
  }

  function endDrag(options2 = {}) {
    if (!state) return;
    const { pointerId, moved, captured, savedStyle } = state;
    const el = elRef.value, next = pending;
    state = null; pending = null;
    if (rafId) { window.cancelAnimationFrame(rafId); rafId = 0; }
    removeWindowListeners();

    if (moved && next && !options2.discard) {
      writeTransform(next.x, next.y);
      position.value = next;
      if (collisionHandle) collisionHandle.setPreferred(next.x, next.y, { dragging: false, immediate: true });
      if (!options2.silent) suppressNextClick();
    } else if (moved && options2.discard) {
      restoreInlineStyle(el, savedStyle);
      if (collisionHandle) collisionHandle.setDragging(false);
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
    if (state) return;
    if (collisionHandle) {
      collision.recompute();
      return;
    }
    const el = elRef.value;
    if (!el || !position.value) return;
    const rect = el.getBoundingClientRect();
    position.value = clampToViewport(rect.left, rect.top, rect.width, rect.height);
  }

  function reset() {
    endDrag({ silent: true, discard: true });
    position.value = null;
    if (collisionHandle) {
      if (collisionAnchor) collisionHandle.setAnchor(collisionAnchor, { immediate: true });
      else collisionHandle.setDragging(false);
    }
  }

  watch(elRef, (el) => {
    if (detachElement) {
      detachElement();
      detachElement = null;
    }
    if (!el) {
      endDrag({ silent: true });
      if (collisionHandle) {
        collisionHandle.unregister();
        collisionHandle = null;
        collisionEl = null;
      }
      return;
    }
    if (collision && collisionId && collisionEl !== el) {
      if (collisionHandle) collisionHandle.unregister();
      collisionHandle = collision.register(collisionId, {
        element: el,
        priority: collisionPriority,
        anchor: collisionAnchor,
        onApply: (_target, layout) => {
          if (state) {
            writeTransform(layout.x, layout.y);
            return;
          }
          writeTransform(layout.x, layout.y);
          position.value = { x: layout.x, y: layout.y };
        },
      });
      collisionEl = el;
    }
    const onLostCapture = (event) => {
      if (!state) return;
      if (event && event.pointerId !== undefined && event.pointerId !== state.pointerId) return;
      // 仅清理捕获标记，不提前终止拖拽；window 监听与 iframe pointer-events-none 可继续完成手势。
      state.captured = false;
    };
    el.addEventListener('lostpointercapture', onLostCapture);
    detachElement = () => el.removeEventListener('lostpointercapture', onLostCapture);
  }, { immediate: true });

  onBeforeUnmount(() => {
    endDrag({ silent: true });
    removeWindowListeners();
    window.clearTimeout(clickTimer); clickTimer = 0;
    if (detachElement) { detachElement(); detachElement = null; }
    if (collisionHandle) { collisionHandle.unregister(); collisionHandle = null; collisionEl = null; }
  });

  return {
    isDragging, position, floatStyle,
    onPointerDown: handlePointerDown, onPointerMove: handlePointerMove,
    onPointerUp: handlePointerUp, onClickCapture: handleClickCapture,
    endDrag, reposition, reset,
  };
}

// 无 Vue ref 的悬浮元素拖拽 + 协调注册（点击可用，拖拽超过阈值才触发避让）。
export function attachFloatingControl(element, coordinator, config = {}) {
  if (!element || !coordinator) return { handle: null, destroy() { /* noop */ } };
  const threshold = Math.max(1, Number.isFinite(config.threshold) ? config.threshold : 4);
  const handle = coordinator.register(config.id || 'floating-control', {
    element, priority: config.priority, anchor: config.anchor, preferred: config.preferred,
    width: config.width, height: config.height, order: config.order,
  });
  const st = { on: false, pid: null, sx: 0, sy: 0, ox: 0, oy: 0, w: 0, h: 0, moved: false, x: 0, y: 0 };
  let suppressClick = false, suppressTimer = 0;

  function onMove(event) {
    if (!st.on || event.pointerId !== st.pid) return;
    if (event.pointerType === 'mouse' && typeof event.buttons === 'number' && event.buttons === 0) { end(false); return; }
    const dx = event.clientX - st.sx, dy = event.clientY - st.sy;
    if (!st.moved) {
      if (Math.hypot(dx, dy) < threshold) return;
      st.moved = true;
      try { element.setPointerCapture?.(event.pointerId); } catch { /* ignore */ }
      element.style.cursor = 'grabbing';
    }
    if (event.cancelable) event.preventDefault();
    const next = coordinator.clamp(st.ox + dx, st.oy + dy, st.w, st.h);
    st.x = next.x; st.y = next.y;
    handle.setPreferred(next.x, next.y, { dragging: true, immediate: true });
  }
  function onUp(event) { if (st.on && event.pointerId === st.pid) end(false); }
  function onBlur() { end(true); }
  function end(silent) {
    if (!st.on) return;
    const { moved, pid, x, y } = st;
    st.on = false; st.pid = null;
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
    window.removeEventListener('blur', onBlur);
    element.style.cursor = '';
    if (pid !== null) { try { if (element.hasPointerCapture?.(pid)) element.releasePointerCapture(pid); } catch { /* ignore */ } }
    if (moved) {
      handle.setPreferred(x, y, { dragging: false, immediate: true });
      if (!silent) {
        suppressClick = true; window.clearTimeout(suppressTimer);
        suppressTimer = window.setTimeout(() => { suppressClick = false; suppressTimer = 0; }, CLICK_SUPPRESS_MS);
      }
    } else handle.setDragging(false);
  }
  function onDown(event) {
    if (st.on || event.isPrimary === false || (event.pointerType === 'mouse' && event.button !== 0)) return;
    suppressClick = false; window.clearTimeout(suppressTimer); suppressTimer = 0;
    const rect = element.getBoundingClientRect();
    Object.assign(st, { on: true, moved: false, pid: event.pointerId, sx: event.clientX, sy: event.clientY, ox: rect.left, oy: rect.top, w: rect.width, h: rect.height, x: rect.left, y: rect.top });
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onBlur);
  }
  function onClickCapture(event) {
    if (!suppressClick) return;
    suppressClick = false; event.stopPropagation(); event.preventDefault();
  }
  element.style.touchAction = 'none';
  element.addEventListener('pointerdown', onDown);
  element.addEventListener('click', onClickCapture, true);
  return {
    handle,
    destroy() {
      end(true); window.clearTimeout(suppressTimer); suppressTimer = 0;
      element.removeEventListener('pointerdown', onDown);
      element.removeEventListener('click', onClickCapture, true);
      handle.unregister();
    },
  };
}
