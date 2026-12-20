import { LwtApiAdapter } from './api.js';
import { createPanoramaRenderer } from './renderer.js';
import { bindPanoramaGestures } from './gestures.js';
import { scanLocalHtmlPanoramas, mergeTaskToEquirectangularFile } from './djiStitcher.js';
import { buildZipBlob } from './zipBuilder.js';

const api = new LwtApiAdapter();

// DOM references
const btnToggleSidebar = document.getElementById('btn-toggle-sidebar');
const sidebarPanel = document.getElementById('sidebar-panel');
const rendererBadge = document.getElementById('renderer-badge');
const inputUploadFile = document.getElementById('input-upload-file');
const inputEmptyUpload = document.getElementById('input-empty-upload');
const btnOpenDjiImport = document.getElementById('btn-open-dji-import');
const btnEmptyDjiImport = document.getElementById('btn-empty-dji-import');
const btnAutoRotate = document.getElementById('btn-auto-rotate');
const btnResetView = document.getElementById('btn-reset-view');
const btnSaveView = document.getElementById('btn-save-view');
const btnOpenShare = document.getElementById('btn-open-share');
const btnFullscreen = document.getElementById('btn-fullscreen');

const inputSearch = document.getElementById('input-search');
const btnClearSearch = document.getElementById('btn-clear-search');
const selectProjectionFilter = document.getElementById('select-projection-filter');
const btnToggleBatch = document.getElementById('btn-toggle-batch');
const galleryBatchBar = document.getElementById('gallery-batch-bar');
const galleryBatchCount = document.getElementById('gallery-batch-count');
const btnGallerySelectAll = document.getElementById('btn-gallery-select-all');
const btnGalleryBatchDownload = document.getElementById('btn-gallery-batch-download');
const btnGalleryBatchDelete = document.getElementById('btn-gallery-batch-delete');
const galleryStats = document.getElementById('gallery-stats');
const galleryList = document.getElementById('gallery-list');
const galleryPagination = document.getElementById('gallery-pagination');
const btnPrevPage = document.getElementById('btn-prev-page');
const btnNextPage = document.getElementById('btn-next-page');
const pageIndicator = document.getElementById('page-indicator');

const viewerStage = document.getElementById('viewer-stage');
const panoCanvas = document.getElementById('pano-canvas');
const stageEmpty = document.getElementById('stage-empty');
const stageLoading = document.getElementById('stage-loading');
const stageError = document.getElementById('stage-error');
const errorTitle = document.getElementById('error-title');
const errorDetail = document.getElementById('error-detail');
const btnRetryLoad = document.getElementById('btn-retry-load');
const viewerHud = document.getElementById('viewer-hud');
const hudItemTitle = document.getElementById('hud-item-title');
const hudCoords = document.getElementById('hud-coords');
const stageToolbar = document.getElementById('stage-toolbar');
const dockZoomOut = document.getElementById('dock-zoom-out');
const dockZoomIn = document.getElementById('dock-zoom-in');
const dockAutoRotate = document.getElementById('dock-auto-rotate');
const dockResetView = document.getElementById('dock-reset-view');
const dockSnapshot = document.getElementById('dock-snapshot');
const dockToggleHud = document.getElementById('dock-toggle-hud');
const dockFullscreen = document.getElementById('dock-fullscreen');
const toastBox = document.getElementById('toast-box');

// Modals
const modalEdit = document.getElementById('modal-edit');
const formEdit = document.getElementById('form-edit');
const editTitle = document.getElementById('edit-title');
const editDesc = document.getElementById('edit-desc');
const editProjection = document.getElementById('edit-projection');
const editTags = document.getElementById('edit-tags');
const btnCloseEdit = document.getElementById('btn-close-edit');
const btnCancelEdit = document.getElementById('btn-cancel-edit');

const modalDelete = document.getElementById('modal-delete');
const deleteConfirmText = document.getElementById('delete-confirm-text');
const btnCloseDelete = document.getElementById('btn-close-delete');
const btnCancelDelete = document.getElementById('btn-cancel-delete');
const btnConfirmDelete = document.getElementById('btn-confirm-delete');

const modalShare = document.getElementById('modal-share');
const shareModalTitle = document.getElementById('share-modal-title');
const btnCloseShare = document.getElementById('btn-close-share');
const formShare = document.getElementById('form-share');
const sharePassword = document.getElementById('share-password');
const shareExpiry = document.getElementById('share-expiry');
const shareListEl = document.getElementById('share-list');

const modalDjiImport = document.getElementById('modal-dji-import');
const btnCloseDji = document.getElementById('btn-close-dji');
const btnCancelDji = document.getElementById('btn-cancel-dji');
const btnStartDjiMerge = document.getElementById('btn-start-dji-merge');
const inputDjiDir = document.getElementById('input-dji-dir');
const djiBatchBar = document.getElementById('dji-batch-bar');
const djiSelectionSummary = document.getElementById('dji-selection-summary');
const btnDjiSelectUnimported = document.getElementById('btn-dji-select-unimported');
const btnDjiSelectAll = document.getElementById('btn-dji-select-all');
const btnDjiSelectNone = document.getElementById('btn-dji-select-none');
const djiGuideBox = document.getElementById('dji-guide-box');
const djiTaskList = document.getElementById('dji-task-list');
const djiProgressWrap = document.getElementById('dji-progress-wrap');
const djiProgressText = document.getElementById('dji-progress-text');
const djiProgressBar = document.getElementById('dji-progress-bar');
const djiPresetSelect = document.getElementById('dji-preset');
const djiCustomPanel = document.getElementById('dji-custom-panel');
const djiOptFinder = document.getElementById('dji-opt-finder');
const djiOptTileW = document.getElementById('dji-opt-tile-w');
const djiOptCompRes = document.getElementById('dji-opt-comp-res');
const djiOptExposure = document.getElementById('dji-opt-exposure');
const djiOptSeam = document.getElementById('dji-opt-seam');
const djiOptOutW = document.getElementById('dji-opt-out-w');
const djiOptWave = document.getElementById('dji-opt-wave');
const djiOptQuality = document.getElementById('dji-opt-quality');
const djiOnly26Check = document.getElementById('dji-only-26');
const djiPickerHint = document.getElementById('dji-picker-hint');
const modalDjiPreview = document.getElementById('modal-dji-preview');
const djiPreviewTitle = document.getElementById('dji-preview-title');
const btnCloseDjiPreview = document.getElementById('btn-close-dji-preview');
const djiPreviewGrid = document.getElementById('dji-preview-grid');
const djiPreviewLightbox = document.getElementById('dji-preview-lightbox');
const djiPreviewFullImg = document.getElementById('dji-preview-full-img');
const djiPreviewFullName = document.getElementById('dji-preview-full-name');
const btnDjiPreviewPrev = document.getElementById('btn-dji-preview-prev');
const btnDjiPreviewNext = document.getElementById('btn-dji-preview-next');
const btnDjiPreviewGrid = document.getElementById('btn-dji-preview-grid');

const DJI_STITCH_PRESETS = {
  balanced: {
    finder: 'akaze',
    maxTileWidth: 1280,
    regResol: 0.8,
    seamResol: 0.15,
    compResol: 1.5,
    confThresh: 0.8,
    exposure: 'channels_blocks',
    seam: 'gc_colorgrad',
    blend: 'multiband',
    blendBands: 4,
    outWidth: 4096,
    waveCorrect: 'horiz',
    quality: 93,
  },
  fast: {
    finder: 'orb',
    nfeatures: 1500,
    maxTileWidth: 1280,
    regResol: 0.6,
    seamResol: 0.1,
    compResol: 1.0,
    confThresh: 0.8,
    exposure: 'gain_blocks',
    seam: 'gc_color',
    blend: 'multiband',
    blendBands: 4,
    outWidth: 4096,
    waveCorrect: 'horiz',
    quality: 90,
  },
  ultra: {
    finder: 'akaze',
    maxTileWidth: 0,
    regResol: 1.5,
    seamResol: 0.25,
    compResol: -1,
    confThresh: 0.7,
    exposure: 'channels_blocks',
    seam: 'gc_colorgrad',
    blend: 'multiband',
    blendBands: 6,
    outWidth: 6144,
    waveCorrect: 'horiz',
    quality: 95,
  },
};

function loadDjiStitchConfigUi() {
  try {
    const raw = localStorage.getItem('pano_dji_stitch_config');
    if (raw) {
      const saved = JSON.parse(raw);
      if (saved.preset && djiPresetSelect.querySelector(`option[value="${saved.preset}"]`)) {
        djiPresetSelect.value = saved.preset;
      }
      if (saved.custom) {
        const c = saved.custom;
        if (c.finder) djiOptFinder.value = c.finder;
        if (c.maxTileWidth !== undefined) djiOptTileW.value = String(c.maxTileWidth);
        if (c.compResol !== undefined) djiOptCompRes.value = String(c.compResol);
        if (c.exposure) djiOptExposure.value = c.exposure;
        if (c.seam) djiOptSeam.value = c.seam;
        if (c.outWidth !== undefined) djiOptOutW.value = String(c.outWidth);
        if (c.waveCorrect) djiOptWave.value = c.waveCorrect;
        if (c.quality !== undefined) djiOptQuality.value = String(c.quality);
      }
    }
  } catch {
    // ignore storage errors
  }
  djiCustomPanel.classList.toggle('hidden', djiPresetSelect.value !== 'custom');
}

function getSelectedDjiStitchConfig() {
  const preset = djiPresetSelect.value || 'balanced';
  const custom = {
    finder: djiOptFinder.value,
    maxTileWidth: Number(djiOptTileW.value),
    regResol: Number(djiOptTileW.value) === 0 ? 1.5 : 1.0,
    seamResol: 0.15,
    compResol: Number(djiOptCompRes.value),
    confThresh: 0.8,
    exposure: djiOptExposure.value,
    seam: djiOptSeam.value,
    blend: 'multiband',
    blendBands: 5,
    outWidth: Number(djiOptOutW.value),
    waveCorrect: djiOptWave.value,
    quality: Number(djiOptQuality.value),
  };
  try {
    localStorage.setItem('pano_dji_stitch_config', JSON.stringify({ preset, custom }));
  } catch {
    // ignore storage errors
  }
  if (preset === 'webgl') return { engine: 'webgl', outWidth: 4096, params: null };
  if (preset === 'webgl6k') return { engine: 'webgl', outWidth: 6144, params: null };
  if (preset === 'custom') return { engine: 'auto', outWidth: 4096, params: custom };
  return { engine: 'auto', outWidth: 4096, params: DJI_STITCH_PRESETS[preset] || DJI_STITCH_PRESETS.balanced };
}

djiPresetSelect.addEventListener('change', () => {
  djiCustomPanel.classList.toggle('hidden', djiPresetSelect.value !== 'custom');
  getSelectedDjiStitchConfig();
});
[djiOptFinder, djiOptTileW, djiOptCompRes, djiOptExposure, djiOptSeam, djiOptOutW, djiOptWave, djiOptQuality]
  .forEach((el) => el.addEventListener('change', getSelectedDjiStitchConfig));
loadDjiStitchConfigUi();

// Application FSM state
const state = {
  items: [],
  total: 0,
  page: 1,
  pageSize: 24,
  query: '',
  projectionFilter: 'all',
  selectedItem: null,
  editingItem: null,
  deletingItems: [],
  batchMode: false,
  batchSelectedIds: new Set(),
  sharingItem: null,
  hudHidden: false,
  activeLoadSeq: 0,
  loadAbort: null,
  listAbort: null,
  thumbUrls: new Map(),
  view: { yaw: 0, pitch: 0, fov: 75 },
  dragging: false,
  lastPointer: { x: 0, y: 0 },
  velocity: { yaw: 0, pitch: 0 },
  autoRotate: false,
  needsRender: false,
  rafId: 0,
};

const renderer = createPanoramaRenderer(panoCanvas);
rendererBadge.textContent = `渲染引擎: ${renderer.name}`;

let toastTimer = 0;
function showToast(msg) {
  toastBox.textContent = msg;
  toastBox.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastBox.classList.add('hidden'), 2800);
}

function setStageOverlay(mode, detail = '') {
  stageEmpty.classList.toggle('hidden', mode !== 'empty');
  stageLoading.classList.toggle('hidden', mode !== 'loading');
  stageError.classList.toggle('hidden', mode !== 'error');
  viewerHud.classList.toggle('hidden', mode !== 'ready' || state.hudHidden);
  stageToolbar.classList.toggle('hidden', mode !== 'ready');
  if (mode === 'error') {
    errorTitle.textContent = '全景图加载失败';
    errorDetail.textContent = detail;
  }
}

function updateToolbarEnabled() {
  const hasItem = Boolean(state.selectedItem);
  btnAutoRotate.disabled = !hasItem;
  btnResetView.disabled = !hasItem;
  btnSaveView.disabled = !hasItem;
  btnOpenShare.disabled = !hasItem;
}

function updateHud() {
  if (!state.selectedItem) return;
  hudItemTitle.textContent = `${state.selectedItem.title} (${state.selectedItem.width}×${state.selectedItem.height})`;
  const y = (((state.view.yaw % 360) + 360) % 360).toFixed(1);
  const p = state.view.pitch.toFixed(1);
  const f = state.view.fov.toFixed(0);
  hudCoords.textContent = `Yaw ${y}° · Pitch ${p}° · FOV ${f}°`;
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

  if (state.autoRotate && !state.dragging && state.selectedItem) {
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

function clampPitch(v) {
  return Math.max(-85, Math.min(85, v));
}

function clampFov(v) {
  return Math.max(25, Math.min(110, v));
}

function revokeThumbUrls() {
  for (const url of state.thumbUrls.values()) {
    URL.revokeObjectURL(url);
  }
  state.thumbUrls.clear();
}

async function loadThumbIntoImg(id, imgEl) {
  try {
    const blob = await api.fetchThumbBlob(id);
    const url = URL.createObjectURL(blob);
    const prev = state.thumbUrls.get(id);
    if (prev) URL.revokeObjectURL(prev);
    state.thumbUrls.set(id, url);
    if (imgEl.isConnected) {
      imgEl.src = url;
    }
  } catch {
    // Keep placeholder background on thumbnail failure
  }
}

function updateBatchBar() {
  galleryBatchBar.classList.toggle('hidden', !state.batchMode);
  btnToggleBatch.classList.toggle('active', state.batchMode);
  const count = state.batchSelectedIds.size;
  galleryBatchCount.textContent = `已选 ${count} 张`;
  btnGalleryBatchDownload.disabled = count === 0;
  btnGalleryBatchDelete.disabled = count === 0;
  const allCurrentSelected = state.items.length > 0 && state.items.every((it) => state.batchSelectedIds.has(it.id));
  btnGallerySelectAll.textContent = allCurrentSelected ? '全不选' : '全选';
}

async function downloadSingleItem(item) {
  try {
    showToast(`正在准备下载「${item.title}」...`);
    const blob = await api.fetchImageBlob(item.id);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = item.fileName || `${item.title || 'panorama'}.jpg`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (err) {
    showToast(`下载失败: ${err.message}`);
  }
}

function renderGallery() {
  revokeThumbUrls();
  galleryList.innerHTML = '';
  updateBatchBar();

  const totalPages = Math.max(1, Math.ceil(state.total / state.pageSize));
  galleryStats.textContent = `共 ${state.total} 张全景图`;
  galleryPagination.classList.toggle('hidden', state.total <= state.pageSize);
  pageIndicator.textContent = `${state.page} / ${totalPages}`;
  btnPrevPage.disabled = state.page <= 1;
  btnNextPage.disabled = state.page >= totalPages;

  if (state.items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'gallery-stats';
    empty.textContent = state.query ? '没有匹配的搜索结果' : '暂无全景图，请点击右上角上传';
    galleryList.appendChild(empty);
    return;
  }

  for (const item of state.items) {
    const card = document.createElement('div');
    card.className = 'gallery-card' + (state.selectedItem?.id === item.id ? ' active' : '');

    if (state.batchMode) {
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'card-check-badge';
      cb.checked = state.batchSelectedIds.has(item.id);
      cb.addEventListener('click', (e) => e.stopPropagation());
      cb.addEventListener('change', () => {
        if (cb.checked) state.batchSelectedIds.add(item.id);
        else state.batchSelectedIds.delete(item.id);
        updateBatchBar();
      });
      card.appendChild(cb);
    }

    const img = document.createElement('img');
    img.className = 'card-thumb';
    img.alt = item.title;
    loadThumbIntoImg(item.id, img);

    const body = document.createElement('div');
    body.className = 'card-body';

    const title = document.createElement('div');
    title.className = 'card-title';
    title.textContent = item.title;

    const meta = document.createElement('div');
    meta.className = 'card-meta';
    meta.innerHTML = `<span>${item.width}×${item.height}</span><span>${item.projection}</span>`;

    const actions = document.createElement('div');
    actions.className = 'card-actions';

    const btnEdit = document.createElement('button');
    btnEdit.className = 'btn btn-sm btn-secondary';
    btnEdit.textContent = '✏️';
    btnEdit.title = '编辑';
    btnEdit.addEventListener('click', (e) => {
      e.stopPropagation();
      openEditModal(item);
    });

    const btnShare = document.createElement('button');
    btnShare.className = 'btn btn-sm btn-secondary';
    btnShare.textContent = '🔗';
    btnShare.title = '共享';
    btnShare.addEventListener('click', (e) => {
      e.stopPropagation();
      openShareModal(item);
    });

    const btnDownload = document.createElement('button');
    btnDownload.className = 'btn btn-sm btn-secondary';
    btnDownload.textContent = '⬇️';
    btnDownload.title = '下载原图';
    btnDownload.addEventListener('click', (e) => {
      e.stopPropagation();
      downloadSingleItem(item);
    });

    const btnDel = document.createElement('button');
    btnDel.className = 'btn btn-sm btn-danger';
    btnDel.textContent = '🗑️';
    btnDel.title = '删除';
    btnDel.addEventListener('click', (e) => {
      e.stopPropagation();
      openDeleteModal([item]);
    });

    actions.append(btnEdit, btnShare, btnDownload, btnDel);
    body.append(title, meta, actions);
    card.append(img, body);
    card.addEventListener('click', () => {
      if (state.batchMode) {
        if (state.batchSelectedIds.has(item.id)) state.batchSelectedIds.delete(item.id);
        else state.batchSelectedIds.add(item.id);
        renderGallery();
        return;
      }
      openPanorama(item);
    });
    galleryList.appendChild(card);
  }
}

async function refreshGallery({ autoSelectFirst = false } = {}) {
  state.listAbort?.abort();
  state.listAbort = new AbortController();

  try {
    const res = await api.listItems({
      q: state.query,
      projection: state.projectionFilter,
      page: state.page,
      pageSize: state.pageSize,
    }, state.listAbort.signal);

    state.items = res.items || [];
    state.total = res.total || 0;
    renderGallery();

    if (autoSelectFirst && !state.selectedItem && state.items.length > 0) {
      await openPanorama(state.items[0]);
    } else if (state.items.length === 0 && !state.selectedItem) {
      setStageOverlay('empty');
      updateToolbarEnabled();
    }
  } catch (err) {
    if (err.name === 'AbortError') return;
    showToast(`图库加载失败: ${err.message}`);
  }
}

async function openPanorama(item) {
  if (window.innerWidth <= 768) {
    sidebarPanel.classList.add('hidden');
  }
  state.loadAbort?.abort();
  state.loadAbort = new AbortController();
  const seq = ++state.activeLoadSeq;

  state.selectedItem = item;
  updateToolbarEnabled();
  renderGallery();
  setStageOverlay('loading');

  try {
    const blob = await api.fetchImageBlob(item.id, state.loadAbort.signal);
    if (seq !== state.activeLoadSeq) return;

    const bitmap = await createImageBitmap(blob);
    if (seq !== state.activeLoadSeq) {
      bitmap.close();
      return;
    }

    const iv = item.initialView || { yaw: 0, pitch: 0, fov: 75 };
    state.view = { yaw: iv.yaw || 0, pitch: iv.pitch || 0, fov: iv.fov || 75 };
    state.velocity = { yaw: 0, pitch: 0 };

    renderer.resize(panoCanvas.clientWidth, panoCanvas.clientHeight);
    renderer.setView(state.view.yaw, state.view.pitch, state.view.fov);
    renderer.setTexture(bitmap, item.projection);
    if (renderer.name !== 'Canvas2D' && typeof bitmap.close === 'function') {
      bitmap.close();
    }

    setStageOverlay('ready');
    updateHud();
  } catch (err) {
    if (err.name === 'AbortError' || seq !== state.activeLoadSeq) return;
    setStageOverlay('error', err.message);
  }
}

async function handleFileUpload(file) {
  if (!file) return;
  try {
    showToast(`正在上传 ${file.name}...`);
    const created = await api.uploadItem(file, {});
    showToast(`已导入 ${created.title}`);
    state.page = 1;
    await refreshGallery();
    await openPanorama(created);
  } catch (err) {
    showToast(`上传失败: ${err.message}`);
  }
}

function openEditModal(item) {
  state.editingItem = item;
  editTitle.value = item.title || '';
  editDesc.value = item.description || '';
  editProjection.value = item.projection || 'equirectangular';
  editTags.value = (item.tags || []).join(', ');
  modalEdit.classList.remove('hidden');
}

function closeEditModal() {
  state.editingItem = null;
  modalEdit.classList.add('hidden');
}

function openDeleteModal(itemsOrItem) {
  const targets = Array.isArray(itemsOrItem) ? itemsOrItem : [itemsOrItem];
  state.deletingItems = targets;
  if (targets.length === 1) {
    deleteConfirmText.textContent = `确定删除「${targets[0].title}」及其原图与缩略图吗？此操作不可恢复。`;
  } else {
    deleteConfirmText.textContent = `确定批量删除选中的 ${targets.length} 张全景图及其原图、缩略图和共享链接吗？此操作不可恢复。`;
  }
  modalDelete.classList.remove('hidden');
}

function closeDeleteModal() {
  state.deletingItems = [];
  modalDelete.classList.add('hidden');
}

// Pointer & Multi-Touch Pinch-Zoom Bindings
bindPanoramaGestures(panoCanvas, {
  isEnabled: () => Boolean(state.selectedItem),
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

// Toolbar & Sidebar Events
btnToggleSidebar.addEventListener('click', () => {
  sidebarPanel.classList.toggle('hidden');
  setTimeout(() => {
    renderer.resize(panoCanvas.clientWidth, panoCanvas.clientHeight);
    scheduleRender();
  }, 30);
});

function toggleAutoRotate() {
  state.autoRotate = !state.autoRotate;
  btnAutoRotate.classList.toggle('active', state.autoRotate);
  dockAutoRotate.classList.toggle('active', state.autoRotate);
  if (state.autoRotate) scheduleRender();
}

function resetCameraView() {
  if (!state.selectedItem) return;
  const iv = state.selectedItem.initialView || { yaw: 0, pitch: 0, fov: 75 };
  state.view = { yaw: iv.yaw || 0, pitch: iv.pitch || 0, fov: iv.fov || 75 };
  state.velocity = { yaw: 0, pitch: 0 };
  scheduleRender();
}

async function toggleFullscreenMode() {
  try {
    if (!document.fullscreenElement) {
      await viewerStage.requestFullscreen();
    } else {
      await document.exitFullscreen();
    }
  } catch {
    showToast('当前沙箱环境不支持全屏切换');
  }
}

function syncFullscreenButtons() {
  const isFs = Boolean(document.fullscreenElement);
  const label = isFs ? '✕ 退出全屏' : '⛶ 全屏';
  btnFullscreen.textContent = label;
  dockFullscreen.textContent = label;
  dockFullscreen.classList.toggle('active', isFs);
}

btnAutoRotate.addEventListener('click', toggleAutoRotate);
dockAutoRotate.addEventListener('click', toggleAutoRotate);

btnResetView.addEventListener('click', resetCameraView);
dockResetView.addEventListener('click', resetCameraView);

dockZoomIn.addEventListener('click', () => {
  if (!state.selectedItem) return;
  state.view.fov = clampFov(state.view.fov - 10);
  scheduleRender();
});

dockZoomOut.addEventListener('click', () => {
  if (!state.selectedItem) return;
  state.view.fov = clampFov(state.view.fov + 10);
  scheduleRender();
});

dockToggleHud.addEventListener('click', () => {
  state.hudHidden = !state.hudHidden;
  dockToggleHud.classList.toggle('active', state.hudHidden);
  if (state.selectedItem) {
    viewerHud.classList.toggle('hidden', state.hudHidden);
  }
});

dockSnapshot.addEventListener('click', () => {
  if (!state.selectedItem) return;
  renderer.render();
  panoCanvas.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${state.selectedItem.title || 'panorama'}-view.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('已导出当前视角 PNG 截图');
  }, 'image/png');
});

btnSaveView.addEventListener('click', async () => {
  if (!state.selectedItem) return;
  try {
    const updated = await api.patchItem(state.selectedItem.id, {
      initialView: {
        yaw: Number(state.view.yaw.toFixed(2)),
        pitch: Number(state.view.pitch.toFixed(2)),
        fov: Number(state.view.fov.toFixed(2)),
      },
    });
    state.selectedItem = updated;
    showToast('已保存当前角度为默认初始视角');
    await refreshGallery();
  } catch (err) {
    showToast(`保存失败: ${err.message}`);
  }
});

btnFullscreen.addEventListener('click', toggleFullscreenMode);
dockFullscreen.addEventListener('click', toggleFullscreenMode);
document.addEventListener('fullscreenchange', syncFullscreenButtons);

async function copyTextToClipboard(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback
    }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  ta.style.top = '0';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  document.body.removeChild(ta);
  return ok;
}

async function openShareModal(item) {
  state.sharingItem = item;
  shareModalTitle.textContent = `🔗 共享「${item.title}」`;
  sharePassword.value = '';
  modalShare.classList.remove('hidden');
  await refreshShareList();
}

function closeShareModal() {
  state.sharingItem = null;
  modalShare.classList.add('hidden');
}

async function refreshShareList() {
  if (!state.sharingItem) return;
  shareListEl.innerHTML = '<div class="gallery-stats">加载共享记录中...</div>';
  try {
    const res = await api.listShares(state.sharingItem.id);
    const list = res.shares || [];
    shareListEl.innerHTML = '';
    if (list.length === 0) {
      shareListEl.innerHTML = '<div class="gallery-stats">暂无共享链接，请在上方生成</div>';
      return;
    }
    for (const sh of list) {
      const row = document.createElement('div');
      row.className = 'share-item';
      const fullUrl = `${window.location.origin}${sh.sharePath}`;

      const urlEl = document.createElement('div');
      urlEl.className = 'share-item-url';
      urlEl.textContent = fullUrl;

      const metaEl = document.createElement('div');
      metaEl.className = 'share-item-meta';
      const statusText = sh.revoked ? '已撤销' : (sh.expired ? '已过期' : '有效');
      const expDate = sh.expiresAt && !/^\s*0{4}-/.test(String(sh.expiresAt)) ? new Date(sh.expiresAt) : null;
      const expText = expDate && !Number.isNaN(expDate.getTime()) && expDate.getFullYear() > 1970
        ? `到期: ${expDate.getFullYear()}-${String(expDate.getMonth() + 1).padStart(2, '0')}-${String(expDate.getDate()).padStart(2, '0')} ${String(expDate.getHours()).padStart(2, '0')}:${String(expDate.getMinutes()).padStart(2, '0')}:${String(expDate.getSeconds()).padStart(2, '0')}`
        : '永不过期';
      const pwdText = sh.hasPassword ? '🔒 密码保护' : '🔓 公开访问';
      metaEl.textContent = `${statusText} · ${pwdText} · ${expText} · 访问 ${sh.accessCount || 0} 次`;

      const actEl = document.createElement('div');
      actEl.className = 'share-item-actions';

      const btnCopy = document.createElement('button');
      btnCopy.className = 'btn btn-sm btn-primary';
      btnCopy.textContent = '📋 复制链接';
      btnCopy.addEventListener('click', async () => {
        const ok = await copyTextToClipboard(fullUrl);
        showToast(ok ? '共享链接已复制到剪贴板' : '复制失败，请手动选中链接复制');
      });

      const btnToggleRevoke = document.createElement('button');
      btnToggleRevoke.className = 'btn btn-sm btn-secondary';
      btnToggleRevoke.textContent = sh.revoked ? '♻️ 恢复有效' : '🚫 撤销';
      btnToggleRevoke.addEventListener('click', async () => {
        try {
          await api.patchShare(sh.id, { revoked: !sh.revoked });
          await refreshShareList();
        } catch (err) {
          showToast(`操作失败: ${err.message}`);
        }
      });

      const btnDelShare = document.createElement('button');
      btnDelShare.className = 'btn btn-sm btn-danger';
      btnDelShare.textContent = '🗑️ 删除';
      btnDelShare.addEventListener('click', async () => {
        try {
          await api.deleteShare(sh.id);
          await refreshShareList();
        } catch (err) {
          showToast(`删除失败: ${err.message}`);
        }
      });

      actEl.append(btnCopy, btnToggleRevoke, btnDelShare);
      row.append(urlEl, metaEl, actEl);
      shareListEl.appendChild(row);
    }
  } catch (err) {
    shareListEl.innerHTML = `<div class="gallery-stats">加载失败: ${err.message}</div>`;
  }
}

btnOpenShare.addEventListener('click', () => {
  if (state.selectedItem) openShareModal(state.selectedItem);
});
btnCloseShare.addEventListener('click', closeShareModal);

formShare.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.sharingItem) return;
  try {
    const hours = Number(shareExpiry.value);
    const payload = {
      itemId: state.sharingItem.id,
      password: sharePassword.value.trim(),
    };
    if (hours > 0) {
      payload.expiresInHours = hours;
    }
    const created = await api.createShare(payload);
    sharePassword.value = '';
    const fullUrl = `${window.location.origin}${created.sharePath}`;
    const copied = await copyTextToClipboard(fullUrl);
    showToast(copied ? '已生成共享链接并复制到剪贴板' : '已生成共享链接');
    await refreshShareList();
  } catch (err) {
    showToast(`生成共享失败: ${err.message}`);
  }
});

for (const input of [inputUploadFile, inputEmptyUpload]) {
  input.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    handleFileUpload(file);
  });
}

viewerStage.addEventListener('dragover', (e) => {
  e.preventDefault();
  viewerStage.classList.add('drag-over');
});
viewerStage.addEventListener('dragleave', () => viewerStage.classList.remove('drag-over'));
viewerStage.addEventListener('drop', (e) => {
  e.preventDefault();
  viewerStage.classList.remove('drag-over');
  const file = e.dataTransfer?.files?.[0];
  handleFileUpload(file);
});

let searchTimer = 0;
inputSearch.addEventListener('input', () => {
  state.query = inputSearch.value.trim();
  btnClearSearch.classList.toggle('hidden', !state.query);
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.page = 1;
    refreshGallery();
  }, 220);
});

btnClearSearch.addEventListener('click', () => {
  inputSearch.value = '';
  state.query = '';
  btnClearSearch.classList.add('hidden');
  state.page = 1;
  refreshGallery();
});

selectProjectionFilter.addEventListener('change', () => {
  state.projectionFilter = selectProjectionFilter.value;
  state.page = 1;
  refreshGallery();
});

btnPrevPage.addEventListener('click', () => {
  if (state.page > 1) {
    state.page -= 1;
    refreshGallery();
  }
});

btnNextPage.addEventListener('click', () => {
  state.page += 1;
  refreshGallery();
});

btnRetryLoad.addEventListener('click', () => {
  if (state.selectedItem) openPanorama(state.selectedItem);
});

formEdit.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.editingItem) return;
  try {
    const tags = editTags.value.split(',').map((t) => t.trim()).filter(Boolean);
    const updated = await api.patchItem(state.editingItem.id, {
      title: editTitle.value.trim(),
      description: editDesc.value.trim(),
      projection: editProjection.value,
      tags,
    });
    if (state.selectedItem?.id === updated.id) {
      state.selectedItem = updated;
      updateHud();
    }
    closeEditModal();
    showToast('元数据已更新');
    await refreshGallery();
  } catch (err) {
    showToast(`更新失败: ${err.message}`);
  }
});

btnCloseEdit.addEventListener('click', closeEditModal);
btnCancelEdit.addEventListener('click', closeEditModal);
btnCloseDelete.addEventListener('click', closeDeleteModal);
btnCancelDelete.addEventListener('click', closeDeleteModal);

btnConfirmDelete.addEventListener('click', async () => {
  if (!state.deletingItems || state.deletingItems.length === 0) return;
  const targets = state.deletingItems.slice();
  btnConfirmDelete.disabled = true;
  let deletedCount = 0;
  try {
    for (const target of targets) {
      await api.deleteItem(target.id);
      state.batchSelectedIds.delete(target.id);
      deletedCount++;
      if (state.selectedItem?.id === target.id) {
        state.loadAbort?.abort();
        state.selectedItem = null;
        setStageOverlay('empty');
        updateToolbarEnabled();
      }
    }
    closeDeleteModal();
    showToast(deletedCount === 1 ? `已删除「${targets[0].title}」` : `已批量删除 ${deletedCount} 张全景图`);
    await refreshGallery({ autoSelectFirst: true });
  } catch (err) {
    showToast(`删除失败: ${err.message}`);
  } finally {
    btnConfirmDelete.disabled = false;
  }
});

btnToggleBatch.addEventListener('click', () => {
  state.batchMode = !state.batchMode;
  if (!state.batchMode) state.batchSelectedIds.clear();
  renderGallery();
});

btnGallerySelectAll.addEventListener('click', () => {
  const allSelected = state.items.length > 0 && state.items.every((it) => state.batchSelectedIds.has(it.id));
  if (allSelected) {
    for (const it of state.items) state.batchSelectedIds.delete(it.id);
  } else {
    for (const it of state.items) state.batchSelectedIds.add(it.id);
  }
  renderGallery();
});

btnGalleryBatchDelete.addEventListener('click', () => {
  const selected = state.items.filter((it) => state.batchSelectedIds.has(it.id));
  if (selected.length > 0) openDeleteModal(selected);
});

btnGalleryBatchDownload.addEventListener('click', async () => {
  const selected = state.items.filter((it) => state.batchSelectedIds.has(it.id));
  if (selected.length === 0) return;
  if (selected.length === 1) {
    await downloadSingleItem(selected[0]);
    return;
  }
  btnGalleryBatchDownload.disabled = true;
  try {
    showToast(`正在打包 ${selected.length} 张全景图...`);
    const entries = [];
    const usedNames = new Set();
    for (const item of selected) {
      const blob = await api.fetchImageBlob(item.id);
      const data = new Uint8Array(await blob.arrayBuffer());
      let name = item.fileName || `${item.title || item.id}.jpg`;
      if (usedNames.has(name.toLowerCase())) {
        name = `${item.id}-${name}`;
      }
      usedNames.add(name.toLowerCase());
      entries.push({ name, data });
    }
    const zipBlob = buildZipBlob(entries);
    const url = URL.createObjectURL(zipBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `panoramas-${new Date().toISOString().slice(0, 10)}.zip`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    showToast(`已打包下载 ${entries.length} 张全景图`);
  } catch (err) {
    showToast(`批量下载失败: ${err.message}`);
  } finally {
    updateBatchBar();
  }
});

const djiState = {
  tasks: [],
  selectedIds: new Set(),
  merging: false,
  abort: null,
};

function openDjiModal() {
  djiGuideBox.classList.add('hidden');
  djiProgressWrap.classList.add('hidden');
  djiBatchBar.classList.toggle('hidden', djiState.tasks.filter((t) => !t.needsParentDir).length === 0);
  modalDjiImport.classList.remove('hidden');
}

const djiPreviewState = {
  urls: [],
  tiles: [],
  index: 0,
};

function revokeDjiPreviewUrls() {
  for (const u of djiPreviewState.urls) {
    try { URL.revokeObjectURL(u); } catch { /* ignore */ }
  }
  djiPreviewState.urls = [];
  djiPreviewState.tiles = [];
  djiPreviewState.index = 0;
}

function closeDjiPreviewModal() {
  modalDjiPreview.classList.add('hidden');
  djiPreviewGrid.innerHTML = '';
  djiPreviewFullImg.removeAttribute('src');
  revokeDjiPreviewUrls();
}

function showDjiPreviewLightbox(idx) {
  if (djiPreviewState.urls.length === 0) return;
  const n = djiPreviewState.urls.length;
  djiPreviewState.index = ((idx % n) + n) % n;
  const tile = djiPreviewState.tiles[djiPreviewState.index];
  djiPreviewFullImg.src = djiPreviewState.urls[djiPreviewState.index];
  djiPreviewFullName.textContent = `${tile?.name || ''} (${djiPreviewState.index + 1} / ${n})`;
  djiPreviewGrid.classList.add('hidden');
  djiPreviewLightbox.classList.remove('hidden');
}

function openDjiTaskPreview(task) {
  revokeDjiPreviewUrls();
  const tiles = task.tiles || [];
  if (tiles.length === 0) return;
  djiPreviewTitle.textContent = `${task.title} (${task.mode}) · 共 ${tiles.length} 张原片`;
  djiPreviewGrid.innerHTML = '';
  djiPreviewGrid.classList.remove('hidden');
  djiPreviewLightbox.classList.add('hidden');

  djiPreviewState.tiles = tiles;
  djiPreviewState.urls = tiles.map((f) => URL.createObjectURL(f));

  tiles.forEach((file, i) => {
    const card = document.createElement('div');
    card.className = 'dji-preview-tile';
    const img = document.createElement('img');
    img.src = djiPreviewState.urls[i];
    img.loading = 'lazy';
    img.alt = file.name;
    const cap = document.createElement('span');
    cap.textContent = file.name;
    card.append(img, cap);
    card.addEventListener('click', () => showDjiPreviewLightbox(i));
    djiPreviewGrid.appendChild(card);
  });

  modalDjiPreview.classList.remove('hidden');
}

btnCloseDjiPreview.addEventListener('click', closeDjiPreviewModal);
btnDjiPreviewGrid.addEventListener('click', () => {
  djiPreviewLightbox.classList.add('hidden');
  djiPreviewGrid.classList.remove('hidden');
});
btnDjiPreviewPrev.addEventListener('click', () => showDjiPreviewLightbox(djiPreviewState.index - 1));
btnDjiPreviewNext.addEventListener('click', () => showDjiPreviewLightbox(djiPreviewState.index + 1));

function closeDjiModal() {
  djiState.abort?.abort();
  djiState.merging = false;
  closeDjiPreviewModal();
  modalDjiImport.classList.add('hidden');
}

async function fetchExistingItemNames() {
  const names = new Set();
  let page = 1;
  while (true) {
    const res = await api.listItems({ page, pageSize: 100 });
    const items = res.items || [];
    for (const it of items) {
      if (it.title) names.add(it.title.trim().toLowerCase());
      if (it.fileName) names.add(it.fileName.replace(/\.[^.]+$/, '').trim().toLowerCase());
    }
    if (page * 100 >= (res.total || 0) || items.length === 0) break;
    page++;
  }
  return names;
}

function getVisibleDjiTasks() {
  const only26 = Boolean(djiOnly26Check?.checked);
  if (!only26) return djiState.tasks;
  return djiState.tasks.filter((t) => t.needsParentDir || (t.tiles?.length || 0) === 26);
}

function updateDjiSelectionUi() {
  const allActionable = djiState.tasks.filter((t) => !t.needsParentDir);
  const visible = getVisibleDjiTasks();
  const visibleActionable = visible.filter((t) => !t.needsParentDir);
  const filteredOut = allActionable.length - visibleActionable.length;
  djiBatchBar.classList.toggle('hidden', allActionable.length === 0);
  djiSelectionSummary.textContent = filteredOut > 0
    ? `已选 ${djiState.selectedIds.size} / ${visibleActionable.length} 组 (已过滤 ${filteredOut} 组非26张)`
    : `已选 ${djiState.selectedIds.size} / ${visibleActionable.length} 组`;
  btnStartDjiMerge.disabled = djiState.merging || djiState.selectedIds.size === 0;
}

function renderDjiTasks() {
  djiTaskList.innerHTML = '';
  const visible = getVisibleDjiTasks();
  const actionable = visible.filter((t) => !t.needsParentDir);
  const stubOnly = visible.filter((t) => t.needsParentDir);

  if (stubOnly.length > 0 && actionable.length === 0) {
    djiGuideBox.innerHTML = `检测到 DJI 跳转存根（如 <b>${stubOnly[0].htmlName}</b>，目标目录 <code>${stubOnly[0].targetFolder}</code>）。请选择包含 <code>100MEDIA</code> 与 <code>PANORAMA</code> 的上一级父目录（如 <code>26.12.2</code>）。`;
    djiGuideBox.classList.remove('hidden');
  } else {
    djiGuideBox.classList.add('hidden');
  }

  if (visible.length === 0) {
    djiTaskList.innerHTML = djiState.tasks.length > 0
      ? '<div class="gallery-stats">当前目录下没有 26 张全景组（可取消勾选「仅看 26 张全景」查看全部）</div>'
      : '<div class="gallery-stats">未发现可合并的 DJI HTML 或瓦片目录</div>';
    updateDjiSelectionUi();
    return;
  }

  for (const t of visible) {
    const row = document.createElement('div');
    row.className = 'dji-task-row';

    const left = document.createElement('label');
    left.className = 'dji-task-left';

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.disabled = t.needsParentDir || djiState.merging;
    cb.checked = !t.needsParentDir && djiState.selectedIds.has(t.id);
    cb.addEventListener('change', () => {
      if (cb.checked) djiState.selectedIds.add(t.id);
      else djiState.selectedIds.delete(t.id);
      updateDjiSelectionUi();
    });

    const titleSpan = document.createElement('span');
    titleSpan.className = 'dji-task-title';
    titleSpan.textContent = `${t.title} (${t.mode})`;

    left.append(cb, titleSpan);

    const right = document.createElement('div');
    right.style.display = 'flex';
    right.style.alignItems = 'center';
    right.style.gap = '6px';

    if (t.alreadyImported) {
      const badge = document.createElement('span');
      badge.className = 'dji-badge-imported';
      badge.textContent = '已导入';
      right.appendChild(badge);
    }

    const statusSpan = document.createElement('span');
    statusSpan.className = 'text-xs';
    statusSpan.style.color = t.needsParentDir ? '#fca5a5' : '#94a3b8';
    statusSpan.textContent = t.statusText || (t.needsParentDir ? '缺少瓦片目录' : `${t.tiles.length} 张`);
    right.appendChild(statusSpan);

    if (!t.needsParentDir && (t.tiles?.length || 0) > 0) {
      const btnPreview = document.createElement('button');
      btnPreview.type = 'button';
      btnPreview.className = 'btn btn-sm btn-secondary';
      btnPreview.textContent = '👁 预览';
      btnPreview.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        openDjiTaskPreview(t);
      });
      right.appendChild(btnPreview);
    }

    row.append(left, right);
    djiTaskList.appendChild(row);
  }

  updateDjiSelectionUi();
}

async function handleDjiSelection(fileList) {
  if (!fileList || fileList.length === 0) return;
  const firstRel = fileList[0]?.webkitRelativePath || '';
  const rootName = firstRel ? firstRel.split('/')[0] : '已选目录';
  if (djiPickerHint) {
    djiPickerHint.textContent = `已加载目录「${rootName}」· 共 ${fileList.length} 个文件`;
  }
  djiTaskList.innerHTML = '<div class="gallery-stats">正在扫描目录、XMP 元数据与已导入记录...</div>';
  try {
    const [tasks, existingNames] = await Promise.all([
      scanLocalHtmlPanoramas(fileList),
      fetchExistingItemNames(),
    ]);
    for (const t of tasks) {
      t.alreadyImported = existingNames.has(t.title.trim().toLowerCase());
    }
    djiState.tasks = tasks;
    // Default-select only valid, visible, unimported tasks
    djiState.selectedIds = new Set(
      getVisibleDjiTasks().filter((t) => !t.needsParentDir && !t.alreadyImported).map((t) => t.id),
    );
    renderDjiTasks();
  } catch (err) {
    djiTaskList.innerHTML = `<div class="gallery-stats">扫描失败: ${err.message}</div>`;
  }
}

btnOpenDjiImport.addEventListener('click', openDjiModal);
btnEmptyDjiImport.addEventListener('click', openDjiModal);
btnCloseDji.addEventListener('click', closeDjiModal);
btnCancelDji.addEventListener('click', closeDjiModal);

btnDjiSelectUnimported.addEventListener('click', () => {
  if (djiState.merging) return;
  djiState.selectedIds = new Set(
    getVisibleDjiTasks().filter((t) => !t.needsParentDir && !t.alreadyImported).map((t) => t.id),
  );
  renderDjiTasks();
});

btnDjiSelectAll.addEventListener('click', () => {
  if (djiState.merging) return;
  djiState.selectedIds = new Set(
    getVisibleDjiTasks().filter((t) => !t.needsParentDir).map((t) => t.id),
  );
  renderDjiTasks();
});

djiOnly26Check.addEventListener('change', () => {
  if (djiState.merging) return;
  const visibleIds = new Set(getVisibleDjiTasks().filter((t) => !t.needsParentDir).map((t) => t.id));
  for (const id of [...djiState.selectedIds]) {
    if (!visibleIds.has(id)) djiState.selectedIds.delete(id);
  }
  renderDjiTasks();
});

btnDjiSelectNone.addEventListener('click', () => {
  if (djiState.merging) return;
  djiState.selectedIds.clear();
  renderDjiTasks();
});

inputDjiDir.addEventListener('change', (e) => {
  const files = e.target.files;
  handleDjiSelection(files);
  e.target.value = '';
});

btnStartDjiMerge.addEventListener('click', async () => {
  const queue = djiState.tasks.filter((t) => !t.needsParentDir && djiState.selectedIds.has(t.id));
  if (queue.length === 0 || djiState.merging) return;

  djiState.merging = true;
  djiState.abort = new AbortController();
  btnStartDjiMerge.disabled = true;
  djiProgressWrap.classList.remove('hidden');

  let lastCreated = null;
  let successCount = 0;

  try {
    const stitchCfg = getSelectedDjiStitchConfig();
    const useRemoteStitcher = stitchCfg.engine !== 'webgl' && await api.isPanoStitcherReady(djiState.abort.signal);

    for (let idx = 0; idx < queue.length; idx++) {
      if (djiState.abort.signal.aborted) break;
      const task = queue[idx];
      task.statusText = useRemoteStitcher && task.kind !== 'inline-base64'
        ? '云端特征拼接中...'
        : '合成中...';
      renderDjiTasks();

      const runLocalFallback = () => mergeTaskToEquirectangularFile(task, {
        signal: djiState.abort.signal,
        outWidth: stitchCfg.outWidth || 4096,
        onProgress: (cur, total, name) => {
          const pct = Math.round(((idx + cur / total) / queue.length) * 100);
          djiProgressBar.style.width = `${pct}%`;
          djiProgressText.textContent = `[${idx + 1}/${queue.length}] ${task.title}: 投影瓦片 ${cur}/${total} (${name})`;
        },
      });

      let stitchResult;
      if (useRemoteStitcher && task.kind !== 'inline-base64') {
        try {
          stitchResult = await api.stitchViaPanoStitcher(task, {
            signal: djiState.abort.signal,
            params: stitchCfg.params,
            onProgress: (_cur, _total, msg, taskPct) => {
              const pct = Math.round(((idx + Math.min(1, (taskPct || 0) / 100)) / queue.length) * 100);
              djiProgressBar.style.width = `${pct}%`;
              djiProgressText.textContent = `[${idx + 1}/${queue.length}] ${task.title}: ${msg}`;
            },
          });
        } catch (remoteErr) {
          if (remoteErr.name === 'AbortError') throw remoteErr;
          console.warn('[panorama-360] pano-stitcher failed, falling back to WebGL2 stitcher:', remoteErr);
          showToast(`pano-stitcher 拼接异常，已降级为前端 WebGL2 合成 (${remoteErr.message})`);
          task.statusText = '降级本地合成...';
          renderDjiTasks();
          stitchResult = await runLocalFallback();
        }
      } else {
        stitchResult = await runLocalFallback();
      }

      const { file, initialView } = stitchResult;

      task.statusText = '上传中...';
      djiProgressText.textContent = `[${idx + 1}/${queue.length}] 正在上传 ${task.title}...`;
      renderDjiTasks();

      const created = await api.uploadItem(file, {
        title: task.title,
        projection: 'equirectangular',
        tags: `dji,${task.mode.toLowerCase()}`,
      }, djiState.abort.signal);

      if (initialView && (initialView.yaw !== 0 || initialView.pitch !== 0)) {
        lastCreated = await api.patchItem(created.id, { initialView }, djiState.abort.signal);
      } else {
        lastCreated = created;
      }

      task.statusText = '✅ 已导入';
      successCount++;
      renderDjiTasks();
    }

    if (successCount > 0) {
      djiProgressBar.style.width = '100%';
      showToast(`成功合并并上传 ${successCount} 张 DJI 全景图`);
      state.page = 1;
      await refreshGallery();
      if (lastCreated) {
        closeDjiModal();
        await openPanorama(lastCreated);
      }
    }
  } catch (err) {
    if (err.name !== 'AbortError') {
      showToast(`合并上传失败: ${err.message}`);
    }
  } finally {
    djiState.merging = false;
    renderDjiTasks();
  }
});

const resizeObserver = new ResizeObserver(() => {
  renderer.resize(panoCanvas.clientWidth, panoCanvas.clientHeight);
  scheduleRender();
});
resizeObserver.observe(panoCanvas);

window.addEventListener('pagehide', () => {
  djiState.abort?.abort();
  state.loadAbort?.abort();
  state.listAbort?.abort();
  if (state.rafId) cancelAnimationFrame(state.rafId);
  revokeThumbUrls();
  renderer.dispose();
});

refreshGallery({ autoSelectFirst: true });
