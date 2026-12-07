/**
 * Unified Pointer & Multi-Touch Pinch-to-Zoom Gesture Controller for 360 Panorama Canvases.
 */
export function bindPanoramaGestures(canvas, {
  isEnabled,
  getView,
  onDragStart,
  onPan,
  onZoomDelta,
  onDragEnd,
}) {
  const activePointers = new Map();
  let lastSingle = null;
  let lastPinchDist = 0;

  function distanceBetween(p1, p2) {
    const dx = p1.x - p2.x;
    const dy = p1.y - p2.y;
    return Math.hypot(dx, dy);
  }

  canvas.addEventListener('pointerdown', (e) => {
    if (!isEnabled()) return;
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { canvas.setPointerCapture(e.pointerId); } catch { /* ignore */ }

    if (activePointers.size === 1) {
      lastSingle = { x: e.clientX, y: e.clientY };
      lastPinchDist = 0;
      canvas.classList.add('dragging');
      onDragStart?.();
    } else if (activePointers.size === 2) {
      const [p1, p2] = Array.from(activePointers.values());
      lastPinchDist = distanceBetween(p1, p2);
      lastSingle = null;
    }
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!activePointers.has(e.pointerId)) return;
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (activePointers.size === 2) {
      const [p1, p2] = Array.from(activePointers.values());
      const dist = distanceBetween(p1, p2);
      if (lastPinchDist > 0) {
        const delta = lastPinchDist - dist;
        if (Math.abs(delta) > 0.5) {
          onZoomDelta?.(delta * 0.16);
        }
      }
      lastPinchDist = dist;
      return;
    }

    if (activePointers.size === 1 && lastSingle) {
      const dx = e.clientX - lastSingle.x;
      const dy = e.clientY - lastSingle.y;
      lastSingle = { x: e.clientX, y: e.clientY };

      const { fov } = getView();
      const sensitivity = (fov / 75) * 0.22;
      onPan?.(-dx * sensitivity, dy * sensitivity);
    }
  });

  function handlePointerEnd(e) {
    if (!activePointers.has(e.pointerId)) return;
    activePointers.delete(e.pointerId);
    try { canvas.releasePointerCapture(e.pointerId); } catch { /* ignore */ }

    if (activePointers.size === 1) {
      const [remaining] = Array.from(activePointers.values());
      lastSingle = { x: remaining.x, y: remaining.y };
      lastPinchDist = 0;
    } else if (activePointers.size === 0) {
      lastSingle = null;
      lastPinchDist = 0;
      canvas.classList.remove('dragging');
      onDragEnd?.();
    }
  }

  canvas.addEventListener('pointerup', handlePointerEnd);
  canvas.addEventListener('pointercancel', handlePointerEnd);

  canvas.addEventListener('wheel', (e) => {
    if (!isEnabled()) return;
    e.preventDefault();
    onZoomDelta?.(e.deltaY > 0 ? 4 : -4);
  }, { passive: false });
}
