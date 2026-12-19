import { computed, onBeforeUnmount, ref } from 'vue';
import { normalizeRemotePath } from './useFileOps.js';
import {
  INTERNAL_MIME,
  classifyDragTransfer,
  collectDroppedFiles,
  readInternalPayload,
  resolveDropAction,
} from '../utils/filesDragDrop.js';

export { INTERNAL_MIME, classifyDragTransfer, collectDroppedFiles, resolveDropAction };

const AUTO_SCROLL_MARGIN = 44;
const AUTO_SCROLL_STEP = 14;

export function useFilesDragDrop({
  getTarget,
  getCurrentPath,
  getSelectedPaths,
  isReadOnly,
  isVirtualRoot,
  getViewportEl,
  onMove,
  onCopy,
  onUploadDropped,
} = {}) {
  const draggingPaths = ref([]);
  const draggingTarget = ref('');
  const dragMode = ref('move');
  const activeKind = ref('none');
  const activeZone = ref(null);

  let viewportDepth = 0;
  let scrollRaf = 0;
  let scrollDir = 0;
  let ghostEl = null;

  const targetOf = () => String(typeof getTarget === 'function' ? getTarget() : (getTarget?.value ?? 'container'));
  const currentPathOf = () => normalizeRemotePath(typeof getCurrentPath === 'function' ? getCurrentPath() : (getCurrentPath?.value ?? '/'));
  const readOnlyOf = () => Boolean(typeof isReadOnly === 'function' ? isReadOnly() : isReadOnly?.value);
  const virtualRootOf = () => Boolean(typeof isVirtualRoot === 'function' ? isVirtualRoot() : isVirtualRoot?.value);

  const isInternalDragging = computed(() => draggingPaths.value.length > 0);
  const isViewportDragOver = computed(() => activeZone.value?.kind === 'viewport' && activeZone.value.allowed);

  const dragBannerText = computed(() => {
    const zone = activeZone.value;
    if (!zone) return '';
    if (!zone.allowed) return zone.reason || '当前目标不可放置';
    if (zone.mode === 'upload') return `松开鼠标上传到 ${zone.path}`;
    const verb = zone.mode === 'copy' ? '复制' : '移动';
    const count = draggingPaths.value.length;
    return `松开鼠标${verb}${count > 1 ? ` ${count} 项` : ''}到 ${zone.path}`;
  });

  function stopAutoScroll() {
    scrollDir = 0;
    if (scrollRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(scrollRaf);
    scrollRaf = 0;
  }

  function stepAutoScroll() {
    scrollRaf = 0;
    const el = typeof getViewportEl === 'function' ? getViewportEl() : null;
    if (!el || !scrollDir) return;
    el.scrollTop += scrollDir * AUTO_SCROLL_STEP;
    if (typeof requestAnimationFrame === 'function') scrollRaf = requestAnimationFrame(stepAutoScroll);
  }

  function updateAutoScroll(event) {
    const el = typeof getViewportEl === 'function' ? getViewportEl() : null;
    if (!el || !Number.isFinite(event?.clientY)) { stopAutoScroll(); return; }
    const rect = el.getBoundingClientRect();
    if (event.clientY < rect.top + AUTO_SCROLL_MARGIN) scrollDir = -1;
    else if (event.clientY > rect.bottom - AUTO_SCROLL_MARGIN) scrollDir = 1;
    else scrollDir = 0;
    if (scrollDir && !scrollRaf && typeof requestAnimationFrame === 'function') {
      scrollRaf = requestAnimationFrame(stepAutoScroll);
    } else if (!scrollDir) {
      stopAutoScroll();
    }
  }

  function removeGhost() {
    if (ghostEl?.parentNode) ghostEl.parentNode.removeChild(ghostEl);
    ghostEl = null;
  }

  function attachGhost(event, count, mode) {
    if (typeof document === 'undefined' || !event?.dataTransfer?.setDragImage) return;
    removeGhost();
    const el = document.createElement('div');
    el.textContent = `${mode === 'copy' ? '复制' : '移动'} ${count} 项`;
    el.className = 'fixed -top-24 left-0 px-2.5 py-1 rounded-md text-xs font-medium bg-surface-1 text-action-soft border border-action/50 shadow-lg pointer-events-none';
    document.body.appendChild(el);
    ghostEl = el;
    event.dataTransfer.setDragImage(el, 12, 12);
    setTimeout(removeGhost, 0);
  }

  function resetState() {
    viewportDepth = 0;
    activeKind.value = 'none';
    activeZone.value = null;
    draggingPaths.value = [];
    draggingTarget.value = '';
    dragMode.value = 'move';
    stopAutoScroll();
    removeGhost();
  }

  function evaluateZone(kind, destPath, destTarget, isZoneReadOnly = false) {
    return resolveDropAction({
      kind,
      sourcePaths: draggingPaths.value,
      sourceTarget: draggingTarget.value || targetOf(),
      dragMode: dragMode.value,
      destPath,
      destTarget,
      isReadOnly: isZoneReadOnly,
      virtualRoot: virtualRootOf(),
    });
  }

  function onRowDragStart(entry, event) {
    if (!entry?.path || virtualRootOf()) { event?.preventDefault?.(); return; }
    const selected = typeof getSelectedPaths === 'function' ? getSelectedPaths() : [];
    const paths = Array.isArray(selected) && selected.includes(entry.path) ? selected.slice() : [entry.path];
    const target = targetOf();
    const mode = event?.ctrlKey || event?.altKey ? 'copy' : 'move';
    draggingPaths.value = paths;
    draggingTarget.value = target;
    dragMode.value = mode;
    activeKind.value = 'internal';
    if (event?.dataTransfer) {
      event.dataTransfer.effectAllowed = 'copyMove';
      try { event.dataTransfer.setData(INTERNAL_MIME, JSON.stringify({ paths, target })); } catch { /* ignore */ }
      try { event.dataTransfer.setData('text/plain', paths.join('\n')); } catch { /* ignore */ }
      attachGhost(event, paths.length, mode);
    }
  }

  function onRowDragEnd() { resetState(); }

  function onViewportDragEnter(event) {
    const kind = classifyDragTransfer(event?.dataTransfer, isInternalDragging.value);
    if (kind === 'none') return;
    viewportDepth += 1;
    activeKind.value = kind;
  }

  function commitActiveZone(next) {
    const prev = activeZone.value;
    if (!prev && !next) return;
    if (
      prev && next &&
      prev.kind === next.kind &&
      prev.key === next.key &&
      prev.path === next.path &&
      prev.target === next.target &&
      prev.allowed === next.allowed &&
      prev.mode === next.mode &&
      prev.reason === next.reason
    ) {
      return;
    }
    activeZone.value = next;
  }

  function isLeavingInside(event) {
    const ct = event?.currentTarget;
    const rt = event?.relatedTarget;
    return Boolean(ct && rt && typeof ct.contains === 'function' && ct.contains(rt));
  }

  function onViewportDragOver(event) {
    const kind = classifyDragTransfer(event?.dataTransfer, isInternalDragging.value);
    if (kind === 'none') return;
    updateAutoScroll(event);
    if (activeZone.value && activeZone.value.kind !== 'viewport') { event.preventDefault(); return; }
    if (kind === 'internal') return;
    const verdict = evaluateZone('external', currentPathOf(), targetOf(), readOnlyOf());
    commitActiveZone({ kind: 'viewport', key: 'viewport', path: currentPathOf(), target: targetOf(), ...verdict });
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = verdict.allowed ? 'copy' : 'none';
  }

  function onViewportDragLeave(event) {
    if (event && isLeavingInside(event)) return;
    viewportDepth = Math.max(0, viewportDepth - 1);
    if (viewportDepth === 0 || (event?.currentTarget && !isLeavingInside(event))) {
      viewportDepth = 0;
      if (activeZone.value?.kind === 'viewport') commitActiveZone(null);
      stopAutoScroll();
    }
  }

  async function onViewportDrop(event) {
    const zone = activeZone.value;
    const kind = classifyDragTransfer(event?.dataTransfer, isInternalDragging.value);
    if (kind === 'none') { resetState(); return; }
    event.preventDefault();
    if (kind === 'external' && (!zone || zone.kind === 'viewport')) {
      const verdict = evaluateZone('external', currentPathOf(), targetOf(), readOnlyOf());
      resetState();
      if (verdict.allowed && typeof onUploadDropped === 'function') {
        const items = await collectDroppedFiles(event.dataTransfer);
        if (items.length) await onUploadDropped(items, currentPathOf());
      }
      return;
    }
    resetState();
  }

  function onZoneDragOver(zoneInfo, event) {
    const kind = classifyDragTransfer(event?.dataTransfer, isInternalDragging.value);
    if (kind === 'none') return;
    if (kind === 'internal') dragMode.value = event?.ctrlKey || event?.altKey ? 'copy' : 'move';
    const destTarget = zoneInfo.target || targetOf();
    const isZoneReadOnly = zoneInfo.isReadOnly !== undefined
      ? Boolean(zoneInfo.isReadOnly)
      : (destTarget === targetOf() && normalizeRemotePath(zoneInfo.path) === currentPathOf() ? readOnlyOf() : false);
    const verdict = evaluateZone(kind, zoneInfo.path, destTarget, isZoneReadOnly);
    activeKind.value = kind;
    commitActiveZone({
      kind: zoneInfo.kind,
      key: zoneInfo.key || `${zoneInfo.kind}:${zoneInfo.path}`,
      path: normalizeRemotePath(zoneInfo.path),
      target: destTarget,
      ...verdict,
    });
    event.preventDefault();
    event.stopPropagation?.();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = verdict.allowed ? (verdict.mode === 'copy' || verdict.mode === 'upload' ? 'copy' : 'move') : 'none';
    }
  }

  function onZoneDragLeave(zoneKey, event) {
    if (event && isLeavingInside(event)) return;
    if (activeZone.value?.key === zoneKey) commitActiveZone(null);
  }

  async function onZoneDrop(zoneInfo, event) {
    const kind = classifyDragTransfer(event?.dataTransfer, isInternalDragging.value);
    if (kind === 'none') { resetState(); return; }
    event.preventDefault();
    event.stopPropagation?.();

    const destPath = normalizeRemotePath(zoneInfo.path);
    const destTarget = zoneInfo.target || targetOf();
    const mode = kind === 'internal' && (event?.ctrlKey || event?.altKey) ? 'copy' : dragMode.value;
    const payload = kind === 'internal'
      ? readInternalPayload(event.dataTransfer, { paths: draggingPaths.value.slice(), target: draggingTarget.value || targetOf() })
      : { paths: [], target: targetOf() };

    const verdict = resolveDropAction({
      kind,
      sourcePaths: payload.paths,
      sourceTarget: payload.target,
      dragMode: mode,
      destPath,
      destTarget,
      isReadOnly: Boolean(zoneInfo.isReadOnly),
      virtualRoot: virtualRootOf(),
    });
    resetState();
    if (!verdict.allowed) return;

    if (verdict.mode === 'upload' && typeof onUploadDropped === 'function') {
      const items = await collectDroppedFiles(event.dataTransfer);
      if (items.length) await onUploadDropped(items, destPath);
    } else if (verdict.mode === 'copy' && typeof onCopy === 'function') {
      await onCopy(payload.paths, destPath);
    } else if (verdict.mode === 'move' && typeof onMove === 'function') {
      await onMove(payload.paths, destPath);
    }
  }

  function zoneClass(kind, key) {
    const z = activeZone.value;
    if (!z || z.kind !== kind || z.key !== key) return '';
    if (kind === 'folder') {
      return z.allowed
        ? 'bg-action/20 text-action-soft shadow-[inset_3px_0_0_var(--action)]'
        : 'bg-danger/15 shadow-[inset_3px_0_0_var(--danger)] opacity-80';
    }
    return z.allowed
      ? '!border-action ring-2 ring-action/40 bg-action/15 text-action-soft'
      : '!border-danger/60 ring-1 ring-danger/40 bg-danger/10 opacity-75';
  }

  onBeforeUnmount(() => { stopAutoScroll(); removeGhost(); });

  return {
    draggingPaths, dragMode, activeKind, activeZone, isInternalDragging, isViewportDragOver, dragBannerText,
    onRowDragStart, onRowDragEnd,
    onViewportDragEnter, onViewportDragOver, onViewportDragLeave, onViewportDrop,
    onZoneDragOver, onZoneDragLeave, onZoneDrop, zoneClass, resetState,
  };
}
