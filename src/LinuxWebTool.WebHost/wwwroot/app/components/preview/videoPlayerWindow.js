import { nextTick, ref } from 'vue';
import { applyOrientation, releaseOrientation } from './videoPlayerCore.js';

export function createVideoWindow(deps) {
  const {
    rootRef, mini, cssFullscreen, nativeFullscreen, orientationMode,
    cssRotation, drag, refreshStageBox, onExitFullscreen,
  } = deps;
  const pip = deps.pip || ref(false);
  let epoch = 0;

  function currentScreen() {
    return typeof window !== 'undefined' ? window.screen : null;
  }

  function fullscreenElement() {
    if (typeof document === 'undefined') return null;
    return document.fullscreenElement || document.webkitFullscreenElement || null;
  }

  async function exitNativeFullscreen() {
    if (typeof document !== 'undefined') {
      try {
        const exit = document.exitFullscreen || document.webkitExitFullscreen;
        if (typeof exit === 'function') await exit.call(document);
      } catch { /* ignore */ }
    }
    nativeFullscreen.value = false;
  }

  function syncFullscreen() {
    const active = Boolean(fullscreenElement());
    const wasNative = Boolean(nativeFullscreen.value);
    nativeFullscreen.value = active;
    if (active) {
      cssFullscreen.value = false;
      if (mini.value) { drag.endDrag?.(); mini.value = false; drag.reset(); }
    } else if (wasNative) {
      releaseOrientation(currentScreen());
      if (typeof onExitFullscreen === 'function') onExitFullscreen();
    }
    nextTick(refreshStageBox);
  }

  async function toggleFullscreen(rootEl, videoEl) {
    const token = (epoch += 1);
    if (cssFullscreen.value) {
      cssFullscreen.value = false;
      nextTick(refreshStageBox);
      return;
    }
    if (nativeFullscreen.value || fullscreenElement()) {
      await exitNativeFullscreen();
      if (token !== epoch) return;
      nextTick(refreshStageBox);
      return;
    }
    if (mini.value) { drag.endDrag?.(); mini.value = false; drag.reset(); }
    const root = rootEl || (rootRef && rootRef.value);
    const video = videoEl || (deps.videoRef && deps.videoRef.value);
    if (root) {
      const request = root.requestFullscreen || root.webkitRequestFullscreen;
      if (typeof request === 'function') {
        try {
          const result = request.call(root);
          if (result && typeof result.then === 'function') await result;
          if (token !== epoch) return;
          if (fullscreenElement()) {
            nativeFullscreen.value = true;
            cssFullscreen.value = false;
            if (video && Number(video.videoWidth) > Number(video.videoHeight)) {
              orientationMode.value = 'landscape';
              applyOrientation(currentScreen(), 'landscape').catch?.(() => {});
            }
            nextTick(refreshStageBox);
            return;
          }
        } catch { /* 降级下一层 */ }
      }
    }
    if (video && typeof video.webkitEnterFullscreen === 'function') {
      try {
        video.webkitEnterFullscreen();
        if (token !== epoch) return;
        nativeFullscreen.value = true;
        cssFullscreen.value = false;
        nextTick(refreshStageBox);
        return;
      } catch { /* 降级 CSS 全屏 */ }
    }
    if (token !== epoch) return;
    cssFullscreen.value = true;
    nextTick(refreshStageBox);
  }

  async function enterNativeVideoFullscreen(videoEl, rootEl) {
    const token = (epoch += 1);
    if (cssFullscreen.value) { cssFullscreen.value = false; nextTick(refreshStageBox); }
    if (nativeFullscreen.value || fullscreenElement()) {
      await exitNativeFullscreen();
      if (token !== epoch) return true;
      nextTick(refreshStageBox);
      return true;
    }
    if (mini.value) { drag.endDrag?.(); mini.value = false; drag.reset(); }
    const root = rootEl || (rootRef && rootRef.value);
    const video = videoEl || (deps.videoRef && deps.videoRef.value);
    if (root) {
      const request = root.requestFullscreen || root.webkitRequestFullscreen;
      if (typeof request === 'function') {
        try {
          const result = request.call(root);
          if (result && typeof result.then === 'function') await result;
          if (token !== epoch) return true;
          if (fullscreenElement()) { nativeFullscreen.value = true; cssFullscreen.value = false; nextTick(refreshStageBox); return true; }
        } catch { /* 继续尝试视频原生全屏 */ }
      }
    }
    if (token !== epoch) return true;
    if (video && typeof video.webkitEnterFullscreen === 'function') {
      try {
        video.webkitEnterFullscreen();
        if (token !== epoch) return true;
        nativeFullscreen.value = true;
        cssFullscreen.value = false;
        nextTick(refreshStageBox);
        return true;
      } catch { /* 降级 CSS 全屏 */ }
    }
    if (token !== epoch) return true;
    cssFullscreen.value = true;
    nextTick(refreshStageBox);
    return false;
  }

  function exitMini() {
    if (!mini.value) return;
    drag.endDrag?.();
    mini.value = false;
    drag.reset();
    nextTick(refreshStageBox);
  }

  async function toggleMini() {
    if (mini.value) { exitMini(); return; }
    if (cssFullscreen.value) cssFullscreen.value = false;
    if (nativeFullscreen.value || fullscreenElement()) {
      await exitNativeFullscreen();
    }
    mini.value = true;
    nextTick(() => { refreshStageBox(); drag.reposition(); });
  }

  function onMiniPointerDown(event) {
    if (!mini.value) return;
    if (event?.target?.closest?.('button')) return;
    drag.onPointerDown(event);
  }

  async function toggleOrientation() {
    const target = orientationMode.value === 'landscape' ? 'portrait' : 'landscape';
    orientationMode.value = target;
    const result = await applyOrientation(currentScreen(), target);
    if (orientationMode.value !== target) return;
    cssRotation.value = result.mode === 'css' ? result.cssRotation : 0;
    nextTick(refreshStageBox);
  }

  function bindPipEvents(videoEl) {
    const el = videoEl || (deps.videoRef && deps.videoRef.value);
    if (!el || typeof el.addEventListener !== 'function') return () => {};
    const onEnter = () => { pip.value = true; };
    const onLeave = () => { pip.value = false; };
    el.addEventListener('enterpictureinpicture', onEnter);
    el.addEventListener('leavepictureinpicture', onLeave);
    return () => {
      try {
        el.removeEventListener?.('enterpictureinpicture', onEnter);
        el.removeEventListener?.('leavepictureinpicture', onLeave);
      } catch { /* ignore */ }
    };
  }

  async function exitPipIfNeeded() {
    let exited = false;
    if (typeof document !== 'undefined' && document.pictureInPictureElement) {
      try {
        if (typeof document.exitPictureInPicture === 'function') {
          await document.exitPictureInPicture();
          exited = true;
        }
      } catch { /* ignore */ }
    }
    const video = deps.videoRef && deps.videoRef.value;
    if (!exited && pip.value && video && typeof video.exitPictureInPicture === 'function') {
      try { await video.exitPictureInPicture(); } catch { /* ignore */ }
    }
    pip.value = false;
  }

  function resetWindow() {
    epoch += 1;
    if (cssFullscreen.value) cssFullscreen.value = false;
    if (nativeFullscreen.value || fullscreenElement()) {
      exitNativeFullscreen();
    }
    nativeFullscreen.value = false;
    if (mini.value) { drag.endDrag?.(); mini.value = false; drag.reset(); }
    if (pip.value) exitPipIfNeeded();
    orientationMode.value = 'portrait';
    cssRotation.value = 0;
    releaseOrientation(currentScreen());
    nextTick(refreshStageBox);
  }

  function releaseAll() {
    releaseOrientation(currentScreen());
  }

  async function cleanupOnUnmount() {
    epoch += 1;
    cssFullscreen.value = false;
    if (nativeFullscreen.value || fullscreenElement()) await exitNativeFullscreen();
    nativeFullscreen.value = false;
    await exitPipIfNeeded();
    releaseOrientation(currentScreen());
    nextTick(refreshStageBox);
  }

  return {
    pip,
    syncFullscreen, toggleFullscreen, enterNativeVideoFullscreen, exitMini, toggleMini, onMiniPointerDown,
    toggleOrientation, resetWindow, releaseAll,
    bindPipEvents, exitPipIfNeeded, cleanupOnUnmount,
  };
}
