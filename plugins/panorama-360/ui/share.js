import { createPanoramaRenderer } from './renderer.js';
import { bindPanoramaGestures } from './gestures.js';

const shareBase = resolveShareBase();

const headerTitle = document.getElementById('share-header-title');
const rendererBadge = document.getElementById('share-renderer-badge');
const btnAutoRotate = document.getElementById('btn-share-auto-rotate');
const btnReset = document.getElementById('btn-share-reset');
const btnFullscreen = document.getElementById('btn-share-fullscreen');

const shareStage = document.getElementById('share-stage');
const shareCanvas = document.getElementById('share-canvas');
const shareLoading = document.getElementById('share-loading');
const shareLocked = document.getElementById('share-locked');
const shareError = document.getElementById('share-error');
const shareErrorTitle = document.getElementById('share-error-title');
const shareErrorDetail = document.getElementById('share-error-detail');
const shareHud = document.getElementById('share-hud');
const shareHudTitle = document.getElementById('share-hud-title');
const shareHudCoords = document.getElementById('share-hud-coords');
const shareStageToolbar = document.getElementById('share-stage-toolbar');
const dockZoomOut = document.getElementById('share-dock-zoom-out');
const dockZoomIn = document.getElementById('share-dock-zoom-in');
const dockAutoRotate = document.getElementById('share-dock-auto-rotate');
const dockReset = document.getElementById('share-dock-reset');
const dockSnapshot = document.getElementById('share-dock-snapshot');
const dockToggleHud = document.getElementById('share-dock-toggle-hud');
const dockFullscreen = document.getElementById('share-dock-fullscreen');

const formUnlock = document.getElementById('form-share-unlock');
const unlockTitle = document.getElementById('unlock-title');
const inputUnlockPassword = document.getElementById('input-unlock-password');
const unlockError = document.getElementById('unlock-error');

const renderer = createPanoramaRenderer(shareCanvas);
rendererBadge.textContent = `渲染引擎: ${renderer.name}`;

const state = {
  meta: null,
  unlockToken: '',
  ready: false,
  view: { yaw: 0, pitch: 0, fov: 75 },
  dragging: false,
  lastPointer: { x: 0, y: 0 },
  velocity: { yaw: 0, pitch: 0 },
  autoRotate: false,
  hudHidden: false,
  needsRender: false,
  rafId: 0,
  abort: new AbortController(),
};

function resolveShareBase() {
  const path = window.location.pathname.replace(/\/+$/, '');
  return path;
}

function setOverlay(mode, title = '', detail = '') {
  shareLoading.classList.toggle('hidden', mode !== 'loading');
  shareLocked.classList.toggle('hidden', mode !== 'locked');
  shareError.classList.toggle('hidden', mode !== 'error');
  shareHud.classList.toggle('hidden', mode !== 'ready' || state.hudHidden);
  shareStageToolbar.classList.toggle('hidden', mode !== 'ready');
  if (mode === 'error') {
    shareErrorTitle.textContent = title || '无法访问共享链接';
    shareErrorDetail.textContent = detail || '';
  }
}

function clampPitch(v) {
  return Math.max(-85, Math.min(85, v));
}

function clampFov(v) {
  return Math.max(25, Math.min(110, v));
}

function updateHud() {
  if (!state.meta) return;
  shareHudTitle.textContent = `${state.meta.title} (${state.meta.width}×${state.meta.height})`;
  const y = (((state.view.yaw % 360) + 360) % 360).toFixed(1);
  const p = state.view.pitch.toFixed(1);
  const f = state.view.fov.toFixed(0);
  shareHudCoords.textContent = `Yaw ${y}° · Pitch ${p}° · FOV ${f}°`;
}

function scheduleRender() {
  state.needsRender = true;
  if (!state.rafId) {
    state.rafId = requestAnimationFrame(tick);
  }
}

function tick() {
  state.rafId = 0;
  let keepLooping = false;
  if (state.autoRotate && !state.dragging && state.ready) {
    state.view.yaw += 0.14;
    state.needsRender = true;
    keepLooping = true;
  }
  if (!state.dragging && (Math.abs(state.velocity.yaw) > 0.01 || Math.abs(state.velocity.pitch) > 0.01)) {
    state.view.yaw += state.velocity.yaw;
    state.view.pitch = clampPitch(state.view.pitch + state.velocity.pitch);
    state.velocity.yaw *= 0.92;
    state.velocity.pitch *= 0.92;
    state.needsRender = true;
    keepLooping = true;
  }
  if (state.needsRender) {
    renderer.setView(state.view.yaw, state.view.pitch, state.view.fov);
    renderer.render();
    updateHud();
    state.needsRender = false;
  }
  if (keepLooping) {
    state.rafId = requestAnimationFrame(tick);
  }
}

async function loadImageAndRender() {
  setOverlay('loading');
  const headers = state.unlockToken ? { 'X-Share-Unlock': state.unlockToken } : {};
  const resp = await fetch(`${shareBase}/image`, { headers, signal: state.abort.signal });
  if (resp.status === 401) {
    setOverlay('locked');
    return;
  }
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    setOverlay('error', '图像加载失败', err.error || `HTTP ${resp.status}`);
    return;
  }
  const blob = await resp.blob();
  const bitmap = await createImageBitmap(blob);
  const iv = state.meta.initialView || { yaw: 0, pitch: 0, fov: 75 };
  state.view = { yaw: iv.yaw || 0, pitch: iv.pitch || 0, fov: iv.fov || 75 };
  renderer.resize(shareCanvas.clientWidth, shareCanvas.clientHeight);
  renderer.setView(state.view.yaw, state.view.pitch, state.view.fov);
  renderer.setTexture(bitmap, state.meta.projection);
  if (renderer.name !== 'Canvas2D' && typeof bitmap.close === 'function') {
    bitmap.close();
  }
  state.ready = true;
  btnAutoRotate.disabled = false;
  btnReset.disabled = false;
  setOverlay('ready');
  updateHud();
}

async function init() {
  setOverlay('loading');
  try {
    const resp = await fetch(`${shareBase}/meta`, { signal: state.abort.signal });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const title = resp.status === 410 ? '共享链接已失效' : '共享链接不存在';
      setOverlay('error', title, data.error || `HTTP ${resp.status}`);
      return;
    }
    state.meta = data;
    headerTitle.textContent = data.title || '360° 全景共享';
    if (data.hasPassword && !data.unlocked) {
      unlockTitle.textContent = `「${data.title}」已加密共享`;
      setOverlay('locked');
      inputUnlockPassword.focus();
      return;
    }
    await loadImageAndRender();
  } catch (err) {
    if (err.name === 'AbortError') return;
    setOverlay('error', '网络异常', err.message);
  }
}

formUnlock.addEventListener('submit', async (e) => {
  e.preventDefault();
  unlockError.textContent = '';
  try {
    const resp = await fetch(`${shareBase}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: inputUnlockPassword.value }),
      signal: state.abort.signal,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      unlockError.textContent = data.error || `验证失败 (HTTP ${resp.status})`;
      return;
    }
    state.unlockToken = data.unlockToken || '';
    inputUnlockPassword.value = '';
    await loadImageAndRender();
  } catch (err) {
    if (err.name === 'AbortError') return;
    unlockError.textContent = err.message;
  }
});

bindPanoramaGestures(shareCanvas, {
  isEnabled: () => state.ready,
  getView: () => state.view,
  onDragStart: () => {
    state.dragging = true;
    state.velocity = { yaw: 0, pitch: 0 };
  },
  onPan: (dyaw, dpitch) => {
    state.view.yaw += dyaw;
    state.view.pitch = clampPitch(state.view.pitch + dpitch);
    state.velocity = { yaw: dyaw * 0.45, pitch: dpitch * 0.45 };
    scheduleRender();
  },
  onZoomDelta: (dfov) => {
    state.view.fov = clampFov(state.view.fov + dfov);
    scheduleRender();
  },
  onDragEnd: () => {
    state.dragging = false;
    scheduleRender();
  },
});

function toggleAutoRotate() {
  state.autoRotate = !state.autoRotate;
  btnAutoRotate.classList.toggle('active', state.autoRotate);
  dockAutoRotate.classList.toggle('active', state.autoRotate);
  if (state.autoRotate) scheduleRender();
}

function resetView() {
  if (!state.meta) return;
  const iv = state.meta.initialView || { yaw: 0, pitch: 0, fov: 75 };
  state.view = { yaw: iv.yaw || 0, pitch: iv.pitch || 0, fov: iv.fov || 75 };
  state.velocity = { yaw: 0, pitch: 0 };
  scheduleRender();
}

async function toggleFullscreen() {
  try {
    if (!document.fullscreenElement) await shareStage.requestFullscreen();
    else await document.exitFullscreen();
  } catch { /* ignore */ }
}

function syncFullscreenLabel() {
  const isFs = Boolean(document.fullscreenElement);
  const label = isFs ? '✕ 退出全屏' : '⛶ 全屏';
  btnFullscreen.textContent = label;
  dockFullscreen.textContent = label;
  dockFullscreen.classList.toggle('active', isFs);
}

btnAutoRotate.addEventListener('click', toggleAutoRotate);
dockAutoRotate.addEventListener('click', toggleAutoRotate);
btnReset.addEventListener('click', resetView);
dockReset.addEventListener('click', resetView);
btnFullscreen.addEventListener('click', toggleFullscreen);
dockFullscreen.addEventListener('click', toggleFullscreen);
document.addEventListener('fullscreenchange', syncFullscreenLabel);

dockZoomIn.addEventListener('click', () => {
  if (!state.ready) return;
  state.view.fov = clampFov(state.view.fov - 10);
  scheduleRender();
});

dockZoomOut.addEventListener('click', () => {
  if (!state.ready) return;
  state.view.fov = clampFov(state.view.fov + 10);
  scheduleRender();
});

dockToggleHud.addEventListener('click', () => {
  state.hudHidden = !state.hudHidden;
  dockToggleHud.classList.toggle('active', state.hudHidden);
  if (state.ready) shareHud.classList.toggle('hidden', state.hudHidden);
});

dockSnapshot.addEventListener('click', () => {
  if (!state.ready) return;
  renderer.render();
  shareCanvas.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${state.meta?.title || 'panorama'}-view.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, 'image/png');
});

new ResizeObserver(() => {
  renderer.resize(shareCanvas.clientWidth, shareCanvas.clientHeight);
  scheduleRender();
}).observe(shareCanvas);

window.addEventListener('pagehide', () => {
  state.abort.abort();
  if (state.rafId) cancelAnimationFrame(state.rafId);
  renderer.dispose();
});

init();
