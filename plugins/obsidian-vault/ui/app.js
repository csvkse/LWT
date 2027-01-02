import { createObsidianEditor, createConflictMergeView } from './vendor/cm6-obsidian.bundle.js';
import { createGraphController } from './graph.js';
import { createLightboxController, isPreviewableMedia, openMediaModal } from './media.js';
import { enhanceRichContent } from './rich.js';
import { createCanvasViewer } from './canvas.js';
import { createPrefsStore } from './prefs.js';
import { createSplitters } from './splitters.js';
import { createOutlineController } from './outline.js';
import { createTabsController } from './tabs.js';
import { createFindbarController } from './findbar.js';
import { showContextMenu } from './contextMenu.js';
import { createViewportController } from './viewport.js';
import { createDrawerController } from './drawer.js';
import { AUTH_TOKEN, PLUGIN_BASE, apiUrl, mcpUrl, rewriteAssetUrl, withAuthQuery } from './runtime.js';
import { parseValidDate } from './timeFormat.js';
import { createApiKeysPanel } from './api_keys_panel.js';
import { createBindingsPanel } from './bindings_panel.js';

const ICO = {
  folder: '<svg class="tree-ico folder" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
  vault: '<svg class="tree-ico obs-vault" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>',
  file: '<svg class="tree-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
  fileFn: '<svg class="tree-ico note-fn" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>',
};

const $ = (id) => document.getElementById(id);

async function api(path, opts = {}) {
  const authHeader = AUTH_TOKEN ? { Authorization: `Bearer ${AUTH_TOKEN}` } : {};
  const res = await fetch(apiUrl(path), {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...authHeader, ...(opts.headers || {}) },
    ...opts,
  });
  if (res.status === 409) {
    const data = await res.json().catch(() => ({}));
    const err = new Error(data.message || '并发冲突');
    err.status = 409;
    err.conflict = data;
    throw err;
  }
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { /* non-JSON body */ }
  if (!res.ok) {
    const detail = data.error || data.message || (text && text.length < 180 ? text.trim() : '');
    throw new Error(detail ? `${detail} (HTTP ${res.status})` : `请求失败 (HTTP ${res.status})`);
  }
  return data;
}

const prefs = createPrefsStore({ api });

const state = {
  vaults: [],
  activeVaultId: '',
  tree: [],
  expanded: new Set(),
  bookmarks: [],
  recent: [],
  tags: {},
  activeTag: '',
  wikilinks: [],
  activeNote: null,
  activeFolder: '',
  viewType: 'empty',
  editor: null,
  editorMode: 'live',
  settings: { defaultFolderNoteOrder: ['same-name', 'index', 'external'], hideBoundFolderNotes: true },
  sse: null,
  graphCtrl: null,
  graphMode: 'local-2',
  canvasViewer: null,
  taskStatus: 'open',
  lightbox: null,
  qsItems: [],
  qsIndex: 0,
  browseCurrent: '',
  browseParent: '',
  conflict: null,
  mergeView: null,
  reqSeq: 0,
  promptCallback: null,
  cursor: { line: 1, col: 1 },
  suppressDraftCapture: false,
};

let splitters = null;
let viewportCtrl = null;
let drawerCtrl = null;
let pendingFindQuery = '';
let indexPollTimer = null;
let refreshAfterIndexInFlight = false;
let outlineCtrl = null;
let tabsCtrl = null;
let findbar = null;
let apiKeysPanel = null;
let bindingsPanel = null;
let toastTimer = null;

function toast(msg, isError = false) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.toggle('error', isError);
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2800);
}

function setStatus(text, cls = '') {
  const el = $('status-pill');
  if (!text) { el.classList.add('hidden'); return; }
  el.textContent = text;
  el.className = `status-pill ${cls}`;
}

function openModal(id) { $(id).classList.remove('hidden'); }
function closeModal(id) {
  $(id).classList.add('hidden');
  if (id === 'modal-conflict' && state.mergeView) { state.mergeView.destroy(); state.mergeView = null; }
  if (id === 'modal-graph' && state.graphCtrl) state.graphCtrl.stop();
  if (id === 'modal-media') $('media-body').innerHTML = '';
}

function promptModal({ title, label, value = '', showCheck = false, checkLabel = '', checked = true, onOk }) {
  $('prompt-title').textContent = title;
  $('prompt-label').childNodes[0].textContent = label;
  const input = $('prompt-input');
  input.value = value;
  $('prompt-check-wrap').classList.toggle('hidden', !showCheck);
  $('prompt-check-label').textContent = checkLabel;
  $('prompt-check').checked = checked;
  state.promptCallback = onOk;
  openModal('modal-prompt');
  setTimeout(() => input.focus(), 40);
}

function layout() { return prefs.get().layout; }

function applySidebars() {
  const l = layout();
  $('sidebar').classList.toggle('collapsed', l.leftCollapsed);
  $('split-left').classList.toggle('hidden', l.leftCollapsed);
  $('inspector').classList.toggle('collapsed', l.rightCollapsed);
  $('split-right').classList.toggle('hidden', l.rightCollapsed);

  document.querySelectorAll('#left-tab-strip .side-tab').forEach((b) => b.classList.toggle('active', b.dataset.leftTab === l.leftTab));
  document.querySelectorAll('[data-left-panel]').forEach((p) => p.classList.toggle('hidden', p.dataset.leftPanel !== l.leftTab));
  document.querySelectorAll('#right-tab-strip .side-tab').forEach((b) => b.classList.toggle('active', b.dataset.rightTab === l.rightTab));
  document.querySelectorAll('[data-right-panel]').forEach((p) => p.classList.toggle('hidden', p.dataset.rightPanel !== l.rightTab));

  $('btn-toggle-hide-fn').classList.toggle('active', l.hideBoundFolderNotes);
  $('btn-toggle-hide-dot').classList.toggle('active', l.hideDotDirs);
  splitters?.sync();
}

function setLeftTab(tab, allowCollapse = false) {
  if (viewportCtrl?.isMobile()) {
    prefs.patch({ layout: { leftTab: tab } });
    applySidebars();
    drawerCtrl?.forceOpen('left');
    if (tab === 'search') setTimeout(() => $('search-input').focus(), 220);
    return;
  }
  const l = layout();
  if (allowCollapse && !l.leftCollapsed && l.leftTab === tab) {
    prefs.patch({ layout: { leftCollapsed: true } });
  } else {
    prefs.patch({ layout: { leftTab: tab, leftCollapsed: false } });
  }
  applySidebars();
  if (tab === 'search') setTimeout(() => $('search-input').focus(), 40);
}

function setRightTab(tab, allowCollapse = false) {
  if (viewportCtrl && !viewportCtrl.isDesktop()) {
    prefs.patch({ layout: { rightTab: tab } });
    applySidebars();
    drawerCtrl?.forceOpen('right');
    return;
  }
  const l = layout();
  if (allowCollapse && !l.rightCollapsed && l.rightTab === tab) {
    prefs.patch({ layout: { rightCollapsed: true } });
  } else {
    prefs.patch({ layout: { rightTab: tab, rightCollapsed: false } });
  }
  applySidebars();
}

function describeIndexing(v) {
  if (!v?.indexing) return '';
  if (v.indexPhase === 'parsing' && v.indexTotal > 0) {
    return `正在解析 ${v.indexScanned || 0} / ${v.indexTotal} 篇`;
  }
  if (v.indexPhase === 'linking') return '正在构建双链与标签索引…';
  if (v.indexTotal > 0) return `正在扫描目录（已发现 ${v.indexTotal} 篇）`;
  return '正在扫描目录结构…';
}

function formatVaultLabel(v) {
  const ro = v.readOnly && !/(只读|readonly)/i.test(v.name || '') ? ' [只读]' : '';
  if (v.indexing) {
    const prog = v.indexPhase === 'parsing' && v.indexTotal > 0 ? `${v.indexScanned || 0}/${v.indexTotal}` : '索引中…';
    return `${v.name} (${prog})${ro}`;
  }
  return `${v.name} (${v.noteCount})${ro}`;
}

function syncVaultSelectLabels() {
  for (const s of [$('vault-select'), $('mobile-vault-select')]) {
    if (!s) continue;
    for (const opt of s.options) {
      const v = state.vaults.find((x) => x.id === opt.value);
      if (v) opt.textContent = formatVaultLabel(v);
    }
  }
}

function stopIndexingPoll() {
  if (indexPollTimer) {
    clearTimeout(indexPollTimer);
    indexPollTimer = null;
  }
}

async function refreshVaultDataAfterIndex(notify = true) {
  if (refreshAfterIndexInFlight || !state.activeVaultId) return;
  refreshAfterIndexInFlight = true;
  try {
    const data = await api('vaults');
    state.vaults = data.vaults || [];
    syncVaultSelectLabels();
    const cur = state.vaults.find((x) => x.id === state.activeVaultId);
    if (cur?.indexing) {
      renderTree();
      scheduleIndexingPoll();
      return;
    }
    stopIndexingPoll();
    await Promise.all([loadTree(), loadTags(), loadBookmarks(), loadWikilinks()]);
    const curTab = tabsCtrl.getActive();
    if (curTab?.type === 'folder') {
      await renderFolderView(curTab.path, $('folder-view').scrollTop);
    } else if (curTab?.type === 'note' && state.activeNote) {
      await renderNoteView(state.activeNote.path, curTab);
    }
    setStatus('索引就绪', 'saved');
    if (notify && cur) toast(`索引完成（共 ${cur.noteCount} 篇笔记）`);
  } catch {
    scheduleIndexingPoll();
  } finally {
    refreshAfterIndexInFlight = false;
  }
}

function scheduleIndexingPoll() {
  stopIndexingPoll();
  if (!state.activeVaultId) return;
  const activeV = state.vaults.find((x) => x.id === state.activeVaultId);
  if (!activeV?.indexing) return;
  indexPollTimer = setTimeout(async () => {
    try {
      const data = await api('vaults');
      state.vaults = data.vaults || [];
      syncVaultSelectLabels();
      const cur = state.vaults.find((x) => x.id === state.activeVaultId);
      if (cur?.indexing) {
        updateIndexingBanner(cur);
        if (!state.tree.length) renderTree();
        scheduleIndexingPoll();
      } else {
        await refreshVaultDataAfterIndex(true);
      }
    } catch {
      scheduleIndexingPoll();
    }
  }, 1200);
}

function updateIndexingBanner(v) {
  const banner = document.getElementById('folder-indexing-banner');
  if (!banner) return;
  if (!v?.indexing) { banner.remove(); return; }
  const pct = v.indexTotal > 0 ? Math.min(100, Math.round(((v.indexScanned || 0) / v.indexTotal) * 100)) : 0;
  banner.innerHTML = `<span class="obs-spinner"></span><div class="flex-1 min-w-0"><div>${escapeHtml(describeIndexing(v))}</div>${v.indexTotal > 0 ? `<div class="indexing-bar mt-1"><span style="width:${pct}%"></span></div>` : ''}</div><span class="muted text-xs">完成后自动刷新</span>`;
}

function syncMobileHeader() {
  const activeVault = state.vaults.find((v) => v.id === state.activeVaultId);
  const tab = tabsCtrl?.getActive();
  const titleEl = $('mobile-title');
  if (titleEl) {
    titleEl.textContent = (state.viewType === 'note' && state.activeNote?.title)
      || (state.activeFolder ? state.activeFolder.split('/').pop() : '')
      || activeVault?.name
      || 'Obsidian 笔记库';
  }
  const cntEl = $('mobile-tabs-count');
  if (cntEl && tabsCtrl) cntEl.textContent = String(tabsCtrl.getAll().length || 1);
  if (drawerCtrl?.getState() === 'tabs') renderTabsSheet();
}

function renderTabsSheet() {
  const list = $('sheet-tabs-list');
  const title = $('sheet-tabs-title');
  if (!list || !tabsCtrl) return;
  const all = tabsCtrl.getAll();
  const activeId = tabsCtrl.getActive()?.id;
  if (title) title.textContent = `已打开标签 (${all.length})`;
  list.innerHTML = '';
  for (const t of all) {
    const row = document.createElement('div');
    row.className = `sheet-tab-row ${t.id === activeId ? 'active' : ''}`;
    const lbl = document.createElement('span');
    lbl.className = 'sheet-tab-title';
    lbl.style.display = 'inline-flex';
    lbl.style.alignItems = 'center';
    lbl.style.gap = '6px';
    if (t.pinned) {
      const pin = document.createElement('span');
      pin.className = 'ws-tab-pin';
      pin.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>';
      lbl.appendChild(pin);
    }
    const txt = document.createElement('span');
    txt.textContent = `${t.dirty ? '● ' : ''}${t.title}`;
    txt.style.overflow = 'hidden';
    txt.style.textOverflow = 'ellipsis';
    lbl.appendChild(txt);
    row.appendChild(lbl);
    if (!t.pinned) {
      const btnClose = document.createElement('button');
      btnClose.className = 'icon-btn sm';
      btnClose.textContent = '×';
      btnClose.addEventListener('click', (e) => {
        e.stopPropagation();
        tabsCtrl.closeTab(t.id);
        renderTabsSheet();
      });
      row.appendChild(btnClose);
    }
    row.addEventListener('click', () => {
      if (t.type === 'folder') openFolder(t.path, false);
      else openNote(t.path, false);
      drawerCtrl?.close();
    });
    list.appendChild(row);
  }
}

function updateStatusBar() {
  const activeVault = state.vaults.find((v) => v.id === state.activeVaultId);
  const note = state.activeNote;
  const tab = tabsCtrl?.getActive();
  $('sb-path').textContent = note ? note.path : (state.activeFolder ? `${activeVault?.name || ''} / ${state.activeFolder}` : (activeVault?.name || '就绪'));
  const showNote = state.viewType === 'note' && note;
  const blCount = note?.backlinks?.length || 0;
  const propCount = note?.frontmatter ? Object.keys(note.frontmatter).length : 0;

  $('sb-backlinks').textContent = `${blCount} 条反向链接`;
  $('sb-backlinks').classList.toggle('hidden', !showNote);
  $('sb-props').textContent = `${propCount} 个属性`;
  $('sb-props').classList.toggle('hidden', !showNote);
  $('sb-words').textContent = showNote ? `${countChars(note.raw)} 字符` : '';
  $('sb-words').classList.toggle('hidden', !showNote);
  $('sb-cursor').textContent = showNote && state.editorMode !== 'reading' ? `行 ${state.cursor.line} : 列 ${state.cursor.col}` : '';
  $('sb-cursor').classList.toggle('hidden', !showNote || state.editorMode === 'reading');
  $('sb-mode').textContent = showNote ? ({ live: 'Live', source: '源码', reading: '阅读' }[state.editorMode] || state.editorMode) : '';
  $('sb-mode').classList.toggle('hidden', !showNote);
  $('sb-ro').classList.toggle('hidden', !(activeVault?.readOnly || note?.readOnly));

  $('btn-nav-back').disabled = !tab || tab.historyIdx <= 0;
  $('btn-nav-forward').disabled = !tab || tab.historyIdx >= tab.history.length - 1;
  syncMobileHeader();
}

function countChars(raw) {
  return String(raw || '').replace(/\s+/g, '').length;
}

async function init() {
  await prefs.load();
  state.editorMode = prefs.get().editor.defaultMode || 'live';

  splitters = createSplitters({
    root: $('workspace'),
    leftHandle: $('split-left'),
    rightHandle: $('split-right'),
    getLayout: layout,
    onCommit: (patch) => prefs.patch({ layout: patch }),
  });

  outlineCtrl = createOutlineController({
    host: $('outline-list'),
    filterInput: $('outline-filter'),
    foldAllBtn: $('btn-outline-fold-all'),
    followBtn: $('btn-outline-follow'),
    getCollapsedKeys: (noteKey) => prefs.get().outline.collapsedByNote?.[noteKey] || [],
    onSaveCollapsedKeys: (noteKey, keys) => {
      if (!noteKey) return;
      prefs.patch({ outline: { collapsedByNote: { [noteKey]: keys } } });
    },
    onJump: (h) => jumpToHeading(h),
  });

  tabsCtrl = createTabsController({
    barEl: $('ws-tab-bar'),
    overflowBtn: $('btn-tab-overflow'),
    onActivate: (tab) => {
      if (!tab) { openFolderInCurrent(''); return; }
      if (tab.type === 'folder') void renderFolderView(tab.path, tab.scrollTop);
      else void renderNoteView(tab.path, tab);
    },
    onCloseConfirm: (tab) => window.confirm(`标签「${tab.title}」有未保存修改，确定关闭并放弃吗？`),
    onContextMenu: (e, tab) => {
      showContextMenu(e, [
        { label: tab.pinned ? '取消固定' : '固定标签', onClick: () => tabsCtrl.togglePin(tab.id) },
        { label: '复制相对路径', onClick: () => copyText(tab.path || '/') },
        { label: '复制 [[双链]]', disabled: !tab.path, onClick: () => copyText(`[[${tab.path.replace(/\.(md|markdown)$/i, '')}]]`) },
        { separator: true },
        { label: '关闭其他标签', onClick: () => tabsCtrl.closeOthers(tab.id) },
        { label: '关闭右侧标签', onClick: () => tabsCtrl.closeRight(tab.id) },
        { label: '关闭', danger: true, disabled: tab.pinned, onClick: () => tabsCtrl.closeTab(tab.id) },
      ]);
    },
    onPersist: (snap) => prefs.patchVault(state.activeVaultId, snap),
  });

  findbar = createFindbarController({
    barEl: $('find-bar'),
    inputEl: $('find-input'),
    countEl: $('find-count'),
    prevBtn: $('btn-find-prev'),
    nextBtn: $('btn-find-next'),
    closeBtn: $('btn-find-close'),
    getContainer: () => (state.viewType === 'folder' ? $('folder-note-html') : $('reading-host')),
  });

  viewportCtrl = createViewportController({
    onModeChange: (mode) => {
      drawerCtrl?.onModeChange(mode);
      applySidebars();
    },
  });

  drawerCtrl = createDrawerController({
    workspaceEl: $('workspace'),
    leftEl: $('sidebar'),
    rightEl: $('inspector'),
    backdropEl: $('drawer-backdrop'),
    tabsSheetEl: $('sheet-tabs'),
    moreSheetEl: $('sheet-more'),
    getMode: () => viewportCtrl.getMode(),
    onChange: (st) => {
      if (st === 'tabs') renderTabsSheet();
    },
  });

  apiKeysPanel = createApiKeysPanel({
    modalEl: $('modal-api-keys'),
    secretModalEl: $('modal-api-key-secret'),
    api,
    pluginBase: PLUGIN_BASE,
    mcpUrl,
    getVaults: () => state.vaults,
    toast,
    copyText,
    formatTime,
  });

  bindingsPanel = createBindingsPanel({
    modalEl: $('modal-bindings'),
    resolveModalEl: $('modal-binding-resolve'),
    api,
    getVaults: () => state.vaults,
    getActiveVaultId: () => state.activeVaultId,
    onJumpToFolder: (dir) => openFolder(dir, false),
    toast,
    formatTime,
  });

  applySidebars();
  bindEvents();

  try { state.settings = await api('settings'); } catch { /* ignore */ }
  await refreshVaults();
  $('mcp-endpoint-url').textContent = mcpUrl();
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast('已复制'); } catch { toast('复制失败', true); }
}

async function refreshVaults(selectId = '') {
  const data = await api('vaults');
  state.vaults = data.vaults || [];
  const sel = $('vault-select');
  const mSel = $('mobile-vault-select');
  sel.innerHTML = '';
  if (mSel) mSel.innerHTML = '';
  if (!state.vaults.length) {
    state.activeVaultId = '';
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '暂无 Vault';
    sel.appendChild(opt);
    if (mSel) mSel.appendChild(opt.cloneNode(true));
    showEmpty();
    return;
  }
  for (const v of state.vaults) {
    const opt = document.createElement('option');
    opt.value = v.id;
    opt.textContent = formatVaultLabel(v);
    sel.appendChild(opt);
    if (mSel) mSel.appendChild(opt.cloneNode(true));
  }
  const next = selectId || (state.vaults.some((v) => v.id === state.activeVaultId) ? state.activeVaultId : state.vaults[0].id);
  sel.value = next;
  if (mSel) mSel.value = next;
  await activateVault(next);
}

function showEmpty() {
  state.viewType = 'empty';
  $('empty-vault-view').classList.remove('hidden');
  $('tab-bar-wrap').classList.add('hidden');
  $('content-toolbar').classList.add('hidden');
  $('folder-view').classList.add('hidden');
  $('note-view').classList.add('hidden');
  $('file-tree').innerHTML = '';
  updateStatusBar();
}

async function activateVault(id) {
  state.activeVaultId = id;
  state.activeTag = '';
  state.activeNote = null;
  const v = state.vaults.find((x) => x.id === id);
  const ro = Boolean(v?.readOnly);
  $('btn-new-note').classList.toggle('hidden', ro);
  $('btn-new-folder').classList.toggle('hidden', ro);
  $('empty-vault-view').classList.add('hidden');
  $('tab-bar-wrap').classList.remove('hidden');

  const vp = prefs.getVaultPrefs(id);
  state.expanded = new Set(Array.isArray(vp.expandedFolders) ? vp.expandedFolders : []);
  state.recent = Array.isArray(vp.recent) ? vp.recent : [];
  renderRecent();

  connectSSE(id);
  await Promise.all([loadTree(), loadTags(), loadBookmarks(), loadWikilinks()]);
  if (v?.indexing) scheduleIndexingPoll();
  else stopIndexingPoll();

  const restoredTab = tabsCtrl.restore(vp);
  if (restoredTab) {
    if (restoredTab.type === 'folder') await renderFolderView(restoredTab.path, restoredTab.scrollTop);
    else await renderNoteView(restoredTab.path, restoredTab);
  } else {
    tabsCtrl.open('folder', '', v?.name || '根目录');
  }
}

function connectSSE(vaultId) {
  if (state.sse) { state.sse.close(); state.sse = null; }
  if (!vaultId) return;
  try {
    const es = new EventSource(withAuthQuery(apiUrl(`events?vault=${encodeURIComponent(vaultId)}`)));
    es.addEventListener('vault', async (e) => {
      try {
        const ev = JSON.parse(e.data);
        if (ev.type === 'reindexed') {
          await refreshVaultDataAfterIndex(true);
          return;
        }
        await Promise.all([loadTree(), loadTags(), loadWikilinks()]);
        const curTab = tabsCtrl.getActive();
        if (curTab?.type === 'note' && state.activeNote && ev.path === state.activeNote.path) {
          if (curTab.dirty) $('external-banner').classList.remove('hidden');
          else await renderNoteView(state.activeNote.path, curTab);
        } else if (curTab?.type === 'folder') {
          await renderFolderView(curTab.path, $('folder-view').scrollTop);
        }
      } catch { /* ignore */ }
    });
    es.onerror = () => {
      const cur = state.vaults.find((x) => x.id === state.activeVaultId);
      if (cur?.indexing) scheduleIndexingPoll();
    };
    state.sse = es;
  } catch { /* ignore */ }
}

async function loadTree() {
  if (!state.activeVaultId) return;
  const hideFn = layout().hideBoundFolderNotes;
  const data = await api(`tree?vault=${encodeURIComponent(state.activeVaultId)}&hideFolderNotes=${hideFn}`);
  state.tree = data.tree || [];
  renderTree();
}

async function loadTags() {
  if (!state.activeVaultId) return;
  const data = await api(`tags?vault=${encodeURIComponent(state.activeVaultId)}`);
  state.tags = data.tags || {};
  renderTags();
}

async function loadBookmarks() {
  if (!state.activeVaultId) return;
  try {
    const data = await api(`bookmarks?vault=${encodeURIComponent(state.activeVaultId)}`);
    state.bookmarks = data.items || [];
  } catch { state.bookmarks = []; }
  renderBookmarks();
}

async function loadWikilinks() {
  if (!state.activeVaultId) return;
  const data = await api(`wikilinks?vault=${encodeURIComponent(state.activeVaultId)}&limit=300`);
  state.wikilinks = data.items || [];
}

function recordRecent(path, title) {
  if (!state.activeVaultId || !path) return;
  const next = [{ path, title: title || path.split('/').pop() }, ...state.recent.filter((r) => r.path !== path)].slice(0, 20);
  state.recent = next;
  renderRecent();
  prefs.patchVault(state.activeVaultId, { recent: next });
}

function renderRecent() {
  const host = $('recent-list');
  host.innerHTML = state.recent.length ? '' : '<div class="muted text-xs" style="padding:8px">暂无最近打开记录</div>';
  for (const r of state.recent) {
    const el = document.createElement('div');
    el.className = 'bookmark-item';
    el.title = r.path;
    el.innerHTML = `${ICO.file}<span>${escapeHtml(r.title)}</span>`;
    el.addEventListener('click', (e) => openNote(r.path, e.ctrlKey || e.metaKey));
    el.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); openNote(r.path, true); } });
    host.appendChild(el);
  }
}

function renderBookmarks() {
  const host = $('bookmarks-list');
  host.innerHTML = state.bookmarks.length ? '' : '<div class="muted text-xs" style="padding:8px">未检测到 .obsidian/bookmarks.json 书签</div>';
  for (const bm of state.bookmarks) {
    const el = document.createElement('div');
    el.className = 'bookmark-item';
    el.title = bm.path;
    el.innerHTML = `${bm.type === 'folder' ? ICO.folder : ICO.fileFn}<span>${escapeHtml(bm.title)}</span>`;
    el.addEventListener('click', (e) => {
      const newTab = e.ctrlKey || e.metaKey;
      if (bm.type === 'folder') openFolder(bm.path, newTab);
      else openNote(bm.path, newTab);
    });
    el.addEventListener('auxclick', (e) => {
      if (e.button === 1) {
        e.preventDefault();
        if (bm.type === 'folder') openFolder(bm.path, true);
        else openNote(bm.path, true);
      }
    });
    host.appendChild(el);
  }
}

function renderTags() {
  const host = $('tags-list');
  const q = ($('tag-filter-input').value || '').trim().toLowerCase();
  const entries = Object.entries(state.tags)
    .filter(([t]) => !q || t.toLowerCase().includes(q))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 200);
  host.innerHTML = entries.length ? '' : '<div class="muted text-xs" style="padding:8px">无匹配标签</div>';
  for (const [tag, count] of entries) {
    const row = document.createElement('div');
    row.className = `tag-row ${state.activeTag === tag ? 'active' : ''}`;
    row.innerHTML = `<span>#${escapeHtml(tag)}</span><span class="muted">${count}</span>`;
    row.addEventListener('click', () => {
      state.activeTag = state.activeTag === tag ? '' : tag;
      renderTags();
      setLeftTab('search');
      runSearch();
    });
    host.appendChild(row);
  }
}

function persistExpanded() {
  prefs.patchVault(state.activeVaultId, { expandedFolders: Array.from(state.expanded).slice(0, 400) });
}

function renderTree() {
  const host = $('file-tree');
  host.innerHTML = '';
  const hideDot = layout().hideDotDirs;
  const desc = layout().treeSort === 'name-desc';
  const vault = state.vaults.find((v) => v.id === state.activeVaultId);
  const ro = Boolean(vault?.readOnly);

  if ((!state.tree || !state.tree.length) && vault?.indexing) {
    const pct = vault.indexTotal > 0 ? Math.min(100, Math.round(((vault.indexScanned || 0) / vault.indexTotal) * 100)) : 0;
    host.innerHTML = `<div class="indexing-card"><div class="indexing-card-head"><span class="obs-spinner"></span><span>正在后台索引笔记库</span></div><div class="muted">${escapeHtml(describeIndexing(vault))}</div>${vault.indexTotal > 0 ? `<div class="indexing-bar"><span style="width:${pct}%"></span></div>` : ''}</div>`;
    return;
  }

  const sortKids = (arr) => [...(arr || [])].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    const cmp = a.name.toLowerCase().localeCompare(b.name.toLowerCase(), 'zh-CN');
    return desc ? -cmp : cmp;
  });

  const walk = (nodes, depth) => {
    for (const node of sortKids(nodes)) {
      if (hideDot && node.isDir && node.name.startsWith('.')) continue;
      const row = document.createElement('div');
      const isActive = (node.isDir && state.viewType === 'folder' && state.activeFolder === node.path)
        || (!node.isDir && state.viewType === 'note' && state.activeNote?.path === node.path);
      row.className = `tree-row ${isActive ? 'active' : ''}`;
      row.style.paddingLeft = `${6 + depth * 13}px`;
      row.dataset.path = node.path;

      if (node.isDir) {
        const expanded = state.expanded.has(node.path);
        const arrow = document.createElement('span');
        arrow.className = 'tree-arrow';
        arrow.textContent = expanded ? '▾' : '▸';
        arrow.addEventListener('click', (e) => {
          e.stopPropagation();
          if (state.expanded.has(node.path)) state.expanded.delete(node.path);
          else state.expanded.add(node.path);
          persistExpanded();
          renderTree();
        });
        row.appendChild(arrow);

        const lbl = document.createElement('span');
        lbl.className = 'tree-label';
        lbl.innerHTML = `${ICO.folder}<span class="tree-label-text">${escapeHtml(node.name)}</span>`;
        row.appendChild(lbl);

        if (node.folderNotePath) {
          const badge = document.createElement('span');
          badge.className = 'tree-badge';
          badge.textContent = 'FN';
          badge.title = node.folderNotePath;
          row.appendChild(badge);
        }
        if (node.noteCount) {
          const cnt = document.createElement('span');
          cnt.className = 'tree-count';
          cnt.textContent = node.noteCount;
          row.appendChild(cnt);
        }
        row.addEventListener('click', (e) => openFolder(node.path, e.ctrlKey || e.metaKey));
        row.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); openFolder(node.path, true); } });
        row.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          showContextMenu(e, [
            { label: '在新标签打开', onClick: () => openFolder(node.path, true) },
            { label: '复制相对路径', onClick: () => copyText(node.path) },
            { separator: true },
            { label: '新建子笔记', disabled: ro, onClick: () => { state.activeFolder = node.path; $('btn-new-note').click(); } },
            { label: '重命名 / 移动', disabled: ro, onClick: () => promptRename(node.path, false) },
            { label: '移入回收站', danger: true, disabled: ro, onClick: () => deleteEntry(node.path, false) },
          ]);
        });
        host.appendChild(row);
        if (expanded) walk(node.children, depth + 1);
      } else {
        const spacer = document.createElement('span');
        spacer.className = 'tree-arrow';
        row.appendChild(spacer);
        const lbl = document.createElement('span');
        lbl.className = 'tree-label';
        lbl.innerHTML = `${node.isFolderNote ? ICO.fileFn : ICO.file}<span class="tree-label-text">${escapeHtml(node.name.replace(/\.(md|markdown)$/i, ''))}</span>`;
        row.appendChild(lbl);
        row.addEventListener('click', (e) => openNote(node.path, e.ctrlKey || e.metaKey));
        row.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); openNote(node.path, true); } });
        row.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          showContextMenu(e, [
            { label: '在新标签打开', onClick: () => openNote(node.path, true) },
            { label: '复制相对路径', onClick: () => copyText(node.path) },
            { label: '复制 [[双链]]', onClick: () => copyText(`[[${node.path.replace(/\.(md|markdown)$/i, '')}]]`) },
            { separator: true },
            { label: '重命名 / 移动', disabled: ro, onClick: () => promptRename(node.path, true) },
            { label: '移入回收站', danger: true, disabled: ro, onClick: () => deleteEntry(node.path, true) },
          ]);
        });
        host.appendChild(row);
      }
    }
  };
  walk(state.tree, 0);
}

function renderBreadcrumbs(relPath, isFolder) {
  const host = $('breadcrumbs');
  host.innerHTML = '';
  const vault = state.vaults.find((v) => v.id === state.activeVaultId);
  const addCrumb = (text, onClick) => {
    const el = document.createElement('span');
    el.className = 'crumb';
    el.textContent = text;
    el.addEventListener('click', onClick);
    host.appendChild(el);
  };
  addCrumb(vault ? vault.name : 'Vault', (e) => openFolder('', e.ctrlKey || e.metaKey));
  if (!relPath) return;
  const parts = relPath.split('/');
  let acc = '';
  parts.forEach((p, idx) => {
    const sep = document.createElement('span');
    sep.textContent = ' / ';
    host.appendChild(sep);
    acc = acc ? `${acc}/${p}` : p;
    const target = acc;
    const last = idx === parts.length - 1;
    addCrumb(p, (e) => (isFolder || !last ? openFolder(target, e.ctrlKey || e.metaKey) : openNote(target, e.ctrlKey || e.metaKey)));
  });
}

function openFolder(folderRel, newTab = false) {
  if (!state.activeVaultId) return;
  const label = folderRel ? folderRel.split('/').pop() : (state.vaults.find((v) => v.id === state.activeVaultId)?.name || '根目录');
  tabsCtrl.open('folder', folderRel || '', label, { newTab });
  if (viewportCtrl?.isMobile()) drawerCtrl?.close();
}

function openFolderInCurrent(folderRel) {
  openFolder(folderRel, false);
}

function openNote(relPath, newTab = false, highlightQuery = '') {
  if (!state.activeVaultId || !relPath) return;
  if (/\.canvas$/i.test(relPath)) { void openCanvasModal(relPath); return; }
  if (isPreviewableMedia(relPath)) { void openMediaByTarget(relPath); return; }
  pendingFindQuery = highlightQuery || '';
  const label = relPath.split('/').pop().replace(/\.(md|markdown)$/i, '');
  tabsCtrl.open('note', relPath, label, { newTab, mode: state.editorMode });
  if (viewportCtrl?.isMobile()) drawerCtrl?.close();
}

async function renderFolderView(folderRel, restoreScroll = 0) {
  const seq = ++state.reqSeq;
  try {
    findbar.close();
    const ov = await api(`folder-overview?vault=${encodeURIComponent(state.activeVaultId)}&path=${encodeURIComponent(folderRel)}`);
    if (seq !== state.reqSeq) return;
    state.viewType = 'folder';
    state.activeFolder = ov.path;
    state.activeNote = null;
    setStatus('');
    $('external-banner').classList.add('hidden');
    $('content-toolbar').classList.remove('hidden');
    $('folder-view').classList.remove('hidden');
    $('note-view').classList.add('hidden');
    $('mode-switch').classList.add('hidden');
    $('btn-find').classList.toggle('hidden', !ov.folderNote);
    $('btn-save-note').classList.add('hidden');
    $('btn-rename-entry').classList.toggle('hidden', !ov.path || ov.readOnly);
    $('btn-delete-entry').classList.toggle('hidden', !ov.path || ov.readOnly);
    $('btn-sync-toc').classList.toggle('hidden', ov.readOnly);
    $('btn-create-fn').classList.toggle('hidden', ov.readOnly || Boolean(ov.folderNote));

    renderBreadcrumbs(ov.path, true);
    renderTree();

    const fnSec = $('folder-note-section');
    if (ov.folderNote) {
      fnSec.classList.remove('hidden');
      $('folder-note-badge').textContent = `Folder Note · ${ov.folderNoteKind || 'bound'}`;
      $('folder-note-html').innerHTML = ov.folderNote.html;
      bindMarkdownLinks($('folder-note-html'));
      void enhanceRichContent($('folder-note-html'));
      $('btn-edit-folder-note').textContent = ov.readOnly ? '查看原文' : '编辑笔记';
      $('btn-edit-folder-note').onclick = (e) => openNote(ov.folderNote.path, e.ctrlKey || e.metaKey);
    } else {
      fnSec.classList.add('hidden');
    }

    const activeV = state.vaults.find((x) => x.id === state.activeVaultId);
    const oldBanner = document.getElementById('folder-indexing-banner');
    if (oldBanner) oldBanner.remove();
    if (activeV?.indexing && ov.totalNotes === 0) {
      const b = document.createElement('div');
      b.id = 'folder-indexing-banner';
      b.className = 'indexing-banner';
      $('folder-view').prepend(b);
      updateIndexingBanner(activeV);
    }

    const visibleSubfolders = layout().hideDotDirs
      ? ov.subfolders.filter((s) => !s.name.startsWith('.'))
      : ov.subfolders;
    $('subfolder-count').textContent = `${visibleSubfolders.length} 个`;
    const subGrid = $('subfolder-grid');
    subGrid.innerHTML = '';
    for (const s of visibleSubfolders) {
      const card = document.createElement('div');
      card.className = 'item-card';
      const countText = activeV?.indexing && s.noteCount === 0 ? '索引中…' : `${s.noteCount} 篇笔记`;
      const timeText = formatTime(s.modifiedAt);
      card.innerHTML = `<div class="item-card-title">${ICO.folder} ${escapeHtml(s.name)}${s.folderNotePath ? ' <span class="tree-badge">FN</span>' : ''}</div>`
        + (s.excerpt ? `<div class="item-card-excerpt">${escapeHtml(s.excerpt)}</div>` : '')
        + `<div class="item-card-meta"><span>${countText}</span><span>${timeText}</span></div>`;
      card.addEventListener('click', (e) => {
        state.expanded.add(s.path);
        persistExpanded();
        openFolder(s.path, e.ctrlKey || e.metaKey);
      });
      subGrid.appendChild(card);
    }
    $('folder-subfolders-section').classList.toggle('hidden', visibleSubfolders.length === 0);

    $('notes-count').textContent = `${ov.notes.length} 篇`;
    const notesGrid = $('notes-grid');
    notesGrid.innerHTML = '';
    const pageSize = 120;
    let shown = 0;
    const renderMore = () => {
      const slice = ov.notes.slice(shown, shown + pageSize);
      for (const n of slice) {
        const card = document.createElement('div');
        card.className = 'item-card';
        card.innerHTML = `<div class="item-card-title">${n.isFolderNote ? ICO.fileFn : ICO.file} ${escapeHtml(n.title)}</div>`
          + `<div class="item-card-excerpt">${escapeHtml(n.excerpt || '（无正文摘要）')}</div>`
          + `<div class="item-card-meta"><span>${n.wordCount} 字 · ⇄ ${n.backlinkCount}</span><span>${formatTime(n.modifiedAt)}</span></div>`;
        card.addEventListener('click', (e) => openNote(n.path, e.ctrlKey || e.metaKey));
        notesGrid.appendChild(card);
      }
      shown += slice.length;
      const oldMore = document.getElementById('btn-notes-more');
      if (oldMore) oldMore.remove();
      if (shown < ov.notes.length) {
        const more = document.createElement('button');
        more.id = 'btn-notes-more';
        more.className = 'btn btn-sm';
        more.textContent = `加载更多（剩余 ${ov.notes.length - shown} 篇）`;
        more.addEventListener('click', renderMore);
        notesGrid.appendChild(more);
      }
    };
    renderMore();
    renderInspector(ov.folderNote);
    updateStatusBar();
    requestAnimationFrame(() => { $('folder-view').scrollTop = restoreScroll || 0; });
  } catch (e) {
    toast(e.message, true);
  }
}

async function renderNoteView(relPath, tab) {
  const seq = ++state.reqSeq;
  try {
    findbar.close();
    const note = await api(`note?vault=${encodeURIComponent(state.activeVaultId)}&path=${encodeURIComponent(relPath)}`);
    if (seq !== state.reqSeq) return;
    state.viewType = 'note';
    state.activeNote = note;
    state.activeFolder = note.folder;
    state.editorMode = tab?.mode || prefs.get().editor.defaultMode || 'live';

    if (tab) {
      tabsCtrl.updateActive({ title: note.title });
      recordRecent(note.path, note.title);
    }

    const displayRaw = tab?.dirty && tab.draft !== null ? tab.draft : note.raw;
    setStatus(note.readOnly ? '' : (tab?.dirty ? '未保存' : '已同步'), note.readOnly ? '' : (tab?.dirty ? 'dirty' : 'saved'));
    $('external-banner').classList.add('hidden');
    $('content-toolbar').classList.remove('hidden');
    $('folder-view').classList.add('hidden');
    $('note-view').classList.remove('hidden');
    $('mode-switch').classList.remove('hidden');
    $('btn-find').classList.remove('hidden');
    $('btn-sync-toc').classList.add('hidden');
    $('btn-create-fn').classList.add('hidden');
    $('btn-save-note').classList.toggle('hidden', note.readOnly);
    $('btn-rename-entry').classList.toggle('hidden', note.readOnly);
    $('btn-delete-entry').classList.toggle('hidden', note.readOnly);

    if (note.folder) {
      let acc = '';
      for (const seg of note.folder.split('/')) {
        acc = acc ? `${acc}/${seg}` : seg;
        state.expanded.add(acc);
      }
    }
    renderBreadcrumbs(note.path, false);
    renderTree();
    renderNoteMeta(note);

    state.suppressDraftCapture = true;
    ensureEditor(note, displayRaw);
    state.suppressDraftCapture = false;

    $('reading-host').innerHTML = note.html;
    bindMarkdownLinks($('reading-host'));
    void enhanceRichContent($('reading-host'));
    applyEditorMode(state.editorMode);
    renderInspector(note);
    updateStatusBar();

    if (pendingFindQuery) {
      const q = pendingFindQuery;
      pendingFindQuery = '';
      if (state.editorMode === 'reading') {
        requestAnimationFrame(() => findbar.open(q));
      }
    }

    requestAnimationFrame(() => {
      const y = tab?.scrollTop || 0;
      if (state.editorMode === 'reading') $('reading-host').scrollTop = y;
      else state.editor?.setScrollTop?.(y);
    });
  } catch (e) {
    toast(e.message, true);
  }
}

function ensureEditor(note, docText) {
  if (!state.editor) {
    state.editor = createObsidianEditor({
      parent: $('cm-host'),
      doc: docText,
      mode: state.editorMode === 'reading' ? 'live' : state.editorMode,
      readOnly: note.readOnly,
      onChange: (val) => {
        if (state.suppressDraftCapture || note.readOnly) return;
        const activeTab = tabsCtrl.getActive();
        if (activeTab && !activeTab.dirty) setStatus('未保存', 'dirty');
        if (activeTab) tabsCtrl.updateActive({ dirty: true, draft: val });
      },
      onCursorChange: (pos) => {
        state.cursor = pos;
        updateStatusBar();
      },
      onSave: () => saveCurrentNote(),
      onOpenLink: (target) => navigateWikilink(target),
      resolveAssetUrl: (target) => withAuthQuery(apiUrl(`asset?vault=${encodeURIComponent(state.activeVaultId)}&path=${encodeURIComponent(target)}&resolve=1&source=${encodeURIComponent(state.activeNote?.path || '')}`)),
      getWikilinkCandidates: () => state.wikilinks,
    });
  } else {
    state.editor.setReadOnly(note.readOnly);
    state.editor.setValue(docText);
  }
}

function applyEditorMode(mode) {
  state.editorMode = mode;
  tabsCtrl.updateActive({ mode });
  document.querySelectorAll('#mode-switch button').forEach((btn) => btn.classList.toggle('active', btn.dataset.mode === mode));
  if (mode === 'reading') {
    $('cm-host').classList.add('hidden');
    $('reading-host').classList.remove('hidden');
  } else {
    findbar.close();
    $('reading-host').classList.add('hidden');
    $('cm-host').classList.remove('hidden');
    if (state.editor) state.editor.setMode(mode);
  }
  updateStatusBar();
}

function renderNoteMeta(note) {
  const bar = $('note-meta-bar');
  const bits = [];
  if (note.isFolderNote) bits.push('<span class="badge">Folder Note</span>');
  for (const t of note.tags || []) bits.push(`<span class="chip-btn">#${escapeHtml(t)}</span>`);
  if (note.aliases?.length) bits.push(`<span class="muted">别名: ${escapeHtml(note.aliases.join(', '))}</span>`);
  bar.innerHTML = bits.join(' ');
  bar.classList.toggle('hidden', bits.length === 0);
}

function bindHeadingKeys(container, flatNodes) {
  if (!container || !Array.isArray(flatNodes)) return;
  const domHeadings = Array.from(container.querySelectorAll('h1,h2,h3,h4,h5,h6'));
  if (!domHeadings.length || !flatNodes.length) return;
  // 按出现顺序精确映射 data-outline-key（确保同名标题拥有唯一键）
  let cursor = 0;
  for (const el of domHeadings) {
    const txt = (el.textContent || '').trim().toLowerCase();
    const lv = Number(el.tagName.slice(1)) || 1;
    let found = -1;
    for (let i = cursor; i < flatNodes.length; i++) {
      if (flatNodes[i].level === lv && String(flatNodes[i].text || '').trim().toLowerCase() === txt) {
        found = i;
        break;
      }
    }
    if (found < 0 && cursor < flatNodes.length) {
      found = cursor;
    }
    if (found >= 0) {
      el.dataset.outlineKey = flatNodes[found].key;
      cursor = found + 1;
    }
  }
}

function renderInspector(note) {
  const noteKey = note ? `${state.activeVaultId}::${note.path}` : '';
  outlineCtrl.setNote(noteKey, note?.headings || []);
  const flatNodes = outlineCtrl.getFlatNodes();
  bindHeadingKeys($('reading-host'), flatNodes);
  bindHeadingKeys($('folder-note-html'), flatNodes);

  const backs = note?.backlinks || [];
  $('backlink-count').textContent = `(${backs.length})`;
  const backList = $('backlink-list');
  backList.innerHTML = backs.length ? '' : '<div class="muted text-xs" style="padding:8px">暂无反向链接</div>';
  for (const l of backs) {
    const el = document.createElement('div');
    el.className = 'inspector-link';
    el.textContent = `← ${l.title || l.resolved}`;
    el.addEventListener('click', (e) => openNote(l.resolved, e.ctrlKey || e.metaKey));
    backList.appendChild(el);
  }

  const outs = note?.outlinks || [];
  $('outlink-count').textContent = `(${outs.length})`;
  const outList = $('outlink-list');
  outList.innerHTML = outs.length ? '' : '<div class="muted text-xs" style="padding:8px">暂无正向链接</div>';
  for (const l of outs) {
    const el = document.createElement('div');
    el.className = `inspector-link ${l.isResolved ? '' : 'ghost'}`;
    el.textContent = `${l.isResolved ? '→' : '⚠'} ${l.display || l.title || l.rawTarget}`;
    el.addEventListener('click', (e) => {
      if (l.isResolved) openNote(l.resolved, e.ctrlKey || e.metaKey);
      else if (!state.vaults.find((v) => v.id === state.activeVaultId)?.readOnly) promptCreateGhost(l.rawTarget);
      else toast(`未找到双链目标: ${l.rawTarget}`, true);
    });
    outList.appendChild(el);
  }

  const propsList = $('props-list');
  const fm = note?.frontmatter;
  if (!fm || !Object.keys(fm).length) {
    propsList.innerHTML = '<div class="muted text-xs" style="padding:8px">当前笔记无 YAML Frontmatter 属性</div>';
  } else {
    propsList.innerHTML = '';
    for (const [k, v] of Object.entries(fm)) {
      const row = document.createElement('div');
      row.className = 'prop-row';
      const valStr = Array.isArray(v) ? v.join(', ') : (typeof v === 'object' ? JSON.stringify(v) : String(v ?? ''));
      row.innerHTML = `<div class="prop-key">${escapeHtml(k)}</div><div class="prop-val">${escapeHtml(valStr)}</div>`;
      propsList.appendChild(row);
    }
  }
}

function jumpToHeading(h) {
  if (!h) return;
  if (viewportCtrl && !viewportCtrl.isDesktop()) drawerCtrl?.close();
  if (h.key) outlineCtrl.setActiveKey(h.key);
  const flashEl = (el) => {
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    el.classList.remove('md-heading-flash');
    void el.offsetWidth;
    el.classList.add('md-heading-flash');
  };
  const findIn = (container) => {
    if (!container) return null;
    const all = Array.from(container.querySelectorAll('h1,h2,h3,h4,h5,h6'));
    if (h.key) {
      const byKey = all.find((el) => el.dataset.outlineKey === h.key);
      if (byKey) return byKey;
    }
    if (h.id) {
      const byId = all.find((el) => el.id === h.id);
      if (byId) return byId;
    }
    const target = String(h.text || '').trim().toLowerCase();
    return all.find((el) => (el.textContent || '').trim().toLowerCase() === target) || null;
  };
  if (state.viewType === 'folder') { flashEl(findIn($('folder-note-html'))); return; }
  if (state.editorMode === 'reading') { flashEl(findIn($('reading-host'))); return; }
  if (state.editor) {
    const line = h.line > 0 ? h.line : state.editor.findHeadingLine(h.text);
    if (line > 0) state.editor.scrollToLine(line);
  }
}

function bindMarkdownLinks(container) {
  container.querySelectorAll('img').forEach((img) => {
    const rawSrc = img.getAttribute('src') || '';
    const nextSrc = rewriteAssetUrl(rawSrc);
    if (nextSrc && nextSrc !== rawSrc) img.setAttribute('src', nextSrc);
    img.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (state.lightbox && img.src) state.lightbox.open(img.src, img.alt || '');
    });
  });
  container.querySelectorAll('a[href^="#note:"], a[href^="#ghost:"]').forEach((a) => {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      const href = a.getAttribute('href') || '';
      const newTab = e.ctrlKey || e.metaKey;
      if (href.startsWith('#note:')) openNote(decodeURIComponent(href.slice(6).split('#')[0]), newTab);
      else if (!state.vaults.find((v) => v.id === state.activeVaultId)?.readOnly) promptCreateGhost(decodeURIComponent(href.slice(7)));
      else toast(`未找到双链目标: ${decodeURIComponent(href.slice(7))}`, true);
    });
  });
}

function openMediaByTarget(clean) {
  const src = withAuthQuery(apiUrl(`asset?vault=${encodeURIComponent(state.activeVaultId)}&path=${encodeURIComponent(clean)}&resolve=1&source=${encodeURIComponent(state.activeNote?.path || '')}`));
  openMediaModal({ modal: $('modal-media'), body: $('media-body'), titleEl: $('media-title'), downloadEl: $('media-download'), src, name: clean.split('/').pop() });
}

async function navigateWikilink(target, newTab = false) {
  const clean = String(target || '').split('#')[0].trim();
  if (!clean) return;
  if (/\.canvas$/i.test(clean)) { await openCanvasModal(clean); return; }
  if (isPreviewableMedia(clean)) { openMediaByTarget(clean); return; }
  let hit = state.wikilinks.find((w) => w.target.split('|')[0].toLowerCase() === clean.toLowerCase()
    || w.label.toLowerCase() === clean.toLowerCase()
    || w.path.toLowerCase() === `${clean.toLowerCase()}.md`
    || w.path.toLowerCase() === clean.toLowerCase());
  if (!hit && state.activeVaultId) {
    try {
      const d = await api(`wikilinks?vault=${encodeURIComponent(state.activeVaultId)}&q=${encodeURIComponent(clean)}&limit=10`);
      const items = d.items || [];
      hit = items.find((w) => w.target.split('|')[0].toLowerCase() === clean.toLowerCase() || w.label.toLowerCase() === clean.toLowerCase()) || items[0];
    } catch { /* ignore */ }
  }
  if (hit) openNote(hit.path, newTab);
  else if (!state.vaults.find((v) => v.id === state.activeVaultId)?.readOnly) promptCreateGhost(clean);
  else toast(`未找到双链目标: ${clean}`, true);
}

function promptCreateGhost(target) {
  const rel = target.endsWith('.md') ? target : `${target}.md`;
  promptModal({
    title: '创建双链目标笔记',
    label: '路径：',
    value: rel,
    onOk: async (val) => {
      const note = await api('note', { method: 'POST', body: JSON.stringify({ vault: state.activeVaultId, path: val, content: `# ${val.replace(/\.md$/, '').split('/').pop()}\n` }) });
      await Promise.all([loadTree(), loadWikilinks()]);
      openNote(note.path, false);
      toast('已创建新笔记');
    },
  });
}

async function saveCurrentNote(forceEtag = null) {
  if (!state.activeNote || state.activeNote.readOnly || !state.editor) return;
  const content = state.editor.getValue();
  const expectedEtag = forceEtag ?? state.activeNote.etag;
  try {
    const updated = await api('note', {
      method: 'PUT',
      headers: expectedEtag ? { 'If-Match': `"${expectedEtag}"` } : {},
      body: JSON.stringify({ vault: state.activeVaultId, path: state.activeNote.path, content, expectedEtag }),
    });
    state.activeNote = updated;
    tabsCtrl.updateActive({ dirty: false, draft: null, title: updated.title });
    setStatus('已保存', 'saved');
    $('reading-host').innerHTML = updated.html;
    bindMarkdownLinks($('reading-host'));
    void enhanceRichContent($('reading-host'));
    $('external-banner').classList.add('hidden');
    renderInspector(updated);
    updateStatusBar();
    toast('已保存');
  } catch (e) {
    if (e.status === 409 && e.conflict) { openConflictModal(content, e.conflict); return; }
    toast(e.message, true);
  }
}

function openConflictModal(localDoc, conflict) {
  state.conflict = { localDoc, remoteDoc: conflict.currentRaw, remoteEtag: conflict.currentEtag };
  openModal('modal-conflict');
  const host = $('merge-host');
  host.innerHTML = '';
  if (state.mergeView) state.mergeView.destroy();
  state.mergeView = createConflictMergeView({ parent: host, localDoc, remoteDoc: conflict.currentRaw });
}

function highlightSnippetHtml(snippet, query) {
  const safe = escapeHtml(snippet);
  const q = String(query || '').trim();
  if (!q) return safe;
  const escapedRe = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return safe.replace(new RegExp(`(${escapedRe})`, 'gi'), '<mark class="obs-find-hit">$1</mark>');
}

let searchTimer = null;
async function runSearch() {
  const q = $('search-input').value.trim();
  $('btn-search-clear').classList.toggle('hidden', !q && !state.activeTag);
  const tagBanner = $('search-active-tag');
  tagBanner.classList.toggle('hidden', !state.activeTag);
  tagBanner.textContent = state.activeTag ? `当前筛选标签：#${state.activeTag}（点击 × 清除）` : '';
  const metaEl = $('search-meta');
  const box = $('search-results');
  if (!q && !state.activeTag) {
    metaEl?.classList.add('hidden');
    box.innerHTML = '<div class="muted text-xs" style="padding:10px">输入关键词搜索全库笔记</div>';
    return;
  }
  if (!state.activeVaultId) return;
  const data = await api(`search?vault=${encodeURIComponent(state.activeVaultId)}&q=${encodeURIComponent(q)}&tag=${encodeURIComponent(state.activeTag)}&limit=50`);
  const items = data.results || [];
  const total = Number.isFinite(data.total) ? data.total : items.length;
  if (metaEl) {
    metaEl.classList.remove('hidden');
    metaEl.textContent = total > items.length ? `共 ${total} 条匹配（显示前 ${items.length} 条）` : `共 ${total} 条匹配`;
  }
  box.innerHTML = items.length ? '' : '<div class="search-item muted">无匹配笔记</div>';
  for (const r of items) {
    const el = document.createElement('div');
    el.className = 'search-item';
    el.innerHTML = `<div class="search-item-title">${highlightSnippetHtml(r.title, q)}</div><div class="search-item-path">${escapeHtml(r.path)}</div>${r.snippet ? `<div class="search-item-snippet">${highlightSnippetHtml(r.snippet, q)}</div>` : ''}`;
    el.addEventListener('click', (e) => openNote(r.path, e.ctrlKey || e.metaKey, q));
    box.appendChild(el);
  }
}

async function openGraphModal(mode = null) {
  if (!state.activeVaultId) return;
  if (mode) state.graphMode = mode;
  document.querySelectorAll('#graph-mode-switch button').forEach((b) => b.classList.toggle('active', b.dataset.graphMode === state.graphMode));
  openModal('modal-graph');
  if (!state.graphCtrl) {
    state.graphCtrl = createGraphController({
      canvas: $('graph-canvas'),
      statsEl: $('graph-stats'),
      legendEl: $('graph-legend'),
      onOpenNote: (path) => { closeModal('modal-graph'); openNote(path, false); },
    });
  }
  const center = state.graphMode.startsWith('local-') && state.activeNote ? state.activeNote.path : '';
  const depth = state.graphMode === 'local-1' ? 1 : 2;
  const limit = state.graphMode === 'global' ? 220 : 180;
  try {
    const data = await api(`graph?vault=${encodeURIComponent(state.activeVaultId)}&center=${encodeURIComponent(center)}&depth=${depth}&limit=${limit}`);
    await state.graphCtrl.render(data);
  } catch (e) { toast(e.message, true); }
}

async function openTasksModal() {
  if (!state.activeVaultId) return;
  openModal('modal-tasks');
  await refreshTasks();
}

async function refreshTasks() {
  const q = $('task-filter-input').value.trim();
  const data = await api(`tasks?vault=${encodeURIComponent(state.activeVaultId)}&status=${state.taskStatus}&q=${encodeURIComponent(q)}&limit=150`);
  $('task-stats').textContent = `未完成 ${data.openTotal} · 已完成 ${data.doneTotal}`;
  const list = $('task-list');
  const items = data.items || [];
  list.innerHTML = items.length ? '' : '<div class="muted text-xs" style="padding:12px">暂无匹配任务</div>';
  for (const t of items) {
    const row = document.createElement('div');
    row.className = `task-row ${t.done ? 'done' : ''}`;
    row.innerHTML = `<span>${t.done ? '☑' : '☐'}</span><div class="task-main"><div class="task-text">${escapeHtml(t.text)}</div><div class="task-meta"><span>${escapeHtml(t.title)} :${t.line}</span>${t.due ? `<span class="task-due">${escapeHtml(t.due)}</span>` : ''}</div></div>`;
    row.addEventListener('click', async () => {
      closeModal('modal-tasks');
      const tab = tabsCtrl.open('note', t.path, t.title, { mode: 'live' });
      await renderNoteView(t.path, tab);
      if (state.editor && t.line > 0) state.editor.scrollToLine(t.line);
    });
    list.appendChild(row);
  }
}

async function openCanvasModal(relPath) {
  if (!state.activeVaultId) return;
  try {
    const data = await api(`canvas?vault=${encodeURIComponent(state.activeVaultId)}&path=${encodeURIComponent(relPath)}`);
    $('canvas-title').textContent = relPath;
    openModal('modal-canvas');
    if (!state.canvasViewer) {
      state.canvasViewer = createCanvasViewer({
        stage: $('canvas-stage'),
        onOpenFile: (f) => { closeModal('modal-canvas'); navigateWikilink(f, false); },
      });
    }
    state.canvasViewer.render(data);
  } catch (e) { toast(e.message, true); }
}

let qsTimer = null;
async function openQuickSwitcher() {
  if (!state.activeVaultId) return;
  openModal('modal-quick-switch');
  const input = $('qs-input');
  input.value = '';
  await refreshQuickSwitcher('');
  setTimeout(() => input.focus(), 30);
}

async function refreshQuickSwitcher(q) {
  const trimmed = String(q || '').trim();
  if (!trimmed) {
    state.qsItems = state.recent.length ? state.recent.map((r) => ({ label: r.title, path: r.path, folder: '最近打开' })) : state.wikilinks.slice(0, 30);
  } else {
    try {
      const data = await api(`wikilinks?vault=${encodeURIComponent(state.activeVaultId)}&q=${encodeURIComponent(trimmed)}&limit=30`);
      state.qsItems = data.items || [];
    } catch { state.qsItems = []; }
  }
  state.qsIndex = 0;
  renderQuickSwitcher();
}

function renderQuickSwitcher() {
  const list = $('qs-list');
  list.innerHTML = state.qsItems.length ? '' : '<div class="muted text-xs" style="padding:10px">无匹配笔记</div>';
  state.qsItems.forEach((item, idx) => {
    const el = document.createElement('div');
    el.className = `qs-item ${idx === state.qsIndex ? 'active' : ''}`;
    el.innerHTML = `<div class="qs-item-title">${escapeHtml(item.label || item.path)}</div><div class="qs-item-path">${escapeHtml(item.folder ? `${item.folder} · ` : '')}${escapeHtml(item.path)}</div>`;
    el.addEventListener('click', (e) => { closeModal('modal-quick-switch'); openNote(item.path, e.ctrlKey || e.metaKey); });
    list.appendChild(el);
  });
}

async function openBrowseModal() { openModal('modal-add-vault'); await browseDir(''); }
async function browseDir(path) {
  const list = $('browse-list');
  try {
    const data = await api(`fs/browse?path=${encodeURIComponent(path)}`);
    state.browseCurrent = data.current;
    state.browseParent = data.parent;
    $('browse-path-input').value = data.current;
    const qr = $('browse-quick-roots');
    qr.innerHTML = '';
    for (const r of data.quickRoots || []) {
      const btn = document.createElement('button');
      btn.className = 'btn btn-sm';
      btn.textContent = r.path;
      btn.addEventListener('click', () => browseDir(r.path));
      qr.appendChild(btn);
    }
    list.innerHTML = '';
    const entries = data.entries || [];
    if (!entries.length) {
      list.innerHTML = '<div class="muted text-xs" style="padding:16px;text-align:center">该目录下无子文件夹（仍可直接点击「添加此目录」挂载当前路径）</div>';
      return;
    }
    for (const e of entries) {
      const row = document.createElement('div');
      row.className = `browse-row ${e.isRestricted ? 'restricted' : ''}`;
      const badges = [
        e.hasObsidian ? '<span class="badge">Obsidian Vault</span>' : '',
        e.readOnly ? '<span class="chip-btn" style="color:var(--warn);border-color:rgba(251,191,36,0.4)">只读</span>' : '',
        e.isRestricted ? '<span class="muted text-xs">受保护</span>' : '',
      ].filter(Boolean).join(' ');
      row.innerHTML = `<span class="row gap-1">${e.hasObsidian ? ICO.vault : ICO.folder} ${escapeHtml(e.name)}</span><span class="row gap-1">${badges}</span>`;
      row.addEventListener('click', () => browseDir(e.path));
      list.appendChild(row);
    }
  } catch (e) {
    if (list) {
      list.innerHTML = `<div style="padding:16px;color:#fecaca;font-size:12px;line-height:1.6"><div><strong>无法浏览目录</strong></div><div class="muted mt-1">${escapeHtml(e.message)}</div><button type="button" class="btn btn-sm mt-2" id="btn-browse-retry">重试</button></div>`;
      list.querySelector('#btn-browse-retry')?.addEventListener('click', () => browseDir(path));
    }
    toast(e.message, true);
  }
}

async function openTrashModal() {
  if (!state.activeVaultId) return;
  openModal('modal-trash');
  const data = await api(`trash?vault=${encodeURIComponent(state.activeVaultId)}`);
  const box = $('trash-list');
  const items = data.items || [];
  box.innerHTML = items.length ? '' : '<div class="muted">回收站为空</div>';
  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'trash-row';
    row.innerHTML = `<span class="row gap-1">${item.isDir ? ICO.folder : ICO.file} ${escapeHtml(item.name)} <span class="muted text-xs">${formatTime(item.deletedAt)}</span></span>`;
    const btn = document.createElement('button');
    btn.className = 'btn btn-sm';
    btn.textContent = '还原';
    btn.addEventListener('click', async () => {
      try {
        const res = await api('trash/restore', { method: 'POST', body: JSON.stringify({ vault: state.activeVaultId, name: item.name, targetFolder: state.activeFolder }) });
        toast(`已还原至 ${res.path}`);
        await loadTree();
        await openTrashModal();
      } catch (e) { toast(e.message, true); }
    });
    row.appendChild(btn);
    box.appendChild(row);
  }
}

function promptRename(from, isNote) {
  promptModal({
    title: '重命名 / 移动',
    label: '新相对路径：',
    value: from,
    onOk: async (to) => {
      const res = await api('note/move', { method: 'POST', body: JSON.stringify({ vault: state.activeVaultId, from, to }) });
      await Promise.all([loadTree(), loadWikilinks()]);
      if (isNote) openNote(res.path, false);
      else openFolder(res.path, false);
      toast('已移动/重命名');
    },
  });
}

async function deleteEntry(target, isNote) {
  if (!window.confirm(`确定将「${target}」移入 .trash/ 回收站吗？`)) return;
  await api(`note?vault=${encodeURIComponent(state.activeVaultId)}&path=${encodeURIComponent(target)}`, { method: 'DELETE' });
  await Promise.all([loadTree(), loadWikilinks()]);
  openFolder(isNote ? (target.includes('/') ? target.slice(0, target.lastIndexOf('/')) : '') : '', false);
  toast('已移入 .trash/ 回收站');
}

function triggerFind() {
  if (state.viewType === 'note' && state.editorMode !== 'reading' && state.editor?.openSearch) {
    state.editor.openSearch();
  } else {
    findbar.open();
  }
}

function bindEvents() {
  document.querySelectorAll('[data-close]').forEach((el) => el.addEventListener('click', () => closeModal(el.dataset.close)));
  document.querySelectorAll('#left-tab-strip .side-tab').forEach((b) => b.addEventListener('click', () => setLeftTab(b.dataset.leftTab, true)));
  document.querySelectorAll('#right-tab-strip .side-tab').forEach((b) => b.addEventListener('click', () => setRightTab(b.dataset.rightTab, true)));

  $('btn-toggle-sidebar').addEventListener('click', () => {
    if (viewportCtrl?.isMobile()) { drawerCtrl?.open('left'); return; }
    prefs.patch({ layout: { leftCollapsed: !layout().leftCollapsed } });
    applySidebars();
  });
  $('btn-toggle-inspector').addEventListener('click', () => {
    if (viewportCtrl && !viewportCtrl.isDesktop()) { drawerCtrl?.open('right'); return; }
    prefs.patch({ layout: { rightCollapsed: !layout().rightCollapsed } });
    applySidebars();
  });
  $('btn-mobile-tabs')?.addEventListener('click', () => drawerCtrl?.open('tabs'));
  $('btn-mobile-more')?.addEventListener('click', () => drawerCtrl?.open('more'));
  $('btn-sheet-quick-switch')?.addEventListener('click', () => { drawerCtrl?.close(); openQuickSwitcher(); });
  $('btn-sheet-close-unpinned')?.addEventListener('click', () => {
    const active = tabsCtrl.getActive();
    if (active) tabsCtrl.closeOthers(active.id);
    if (active && !active.pinned) tabsCtrl.closeTab(active.id);
    renderTabsSheet();
  });
  $('mobile-vault-select')?.addEventListener('change', (e) => { if (e.target.value) { drawerCtrl?.close(); activateVault(e.target.value); } });
  $('m-btn-add-vault')?.addEventListener('click', () => { drawerCtrl?.close(); openBrowseModal(); });
  $('m-btn-reindex')?.addEventListener('click', () => { drawerCtrl?.close(); $('btn-reindex').click(); });
  $('m-btn-quick-switch')?.addEventListener('click', () => { drawerCtrl?.close(); openQuickSwitcher(); });
  $('m-btn-search')?.addEventListener('click', () => setLeftTab('search', false));
  $('m-btn-graph')?.addEventListener('click', () => { drawerCtrl?.close(); openGraphModal(); });
  $('m-btn-tasks')?.addEventListener('click', () => { drawerCtrl?.close(); openTasksModal(); });
  $('m-btn-trash')?.addEventListener('click', () => { drawerCtrl?.close(); openTrashModal(); });
  $('m-btn-settings')?.addEventListener('click', () => { drawerCtrl?.close(); $('btn-settings').click(); });
  $('btn-api-keys')?.addEventListener('click', () => apiKeysPanel?.open('keys'));
  $('m-btn-api-keys')?.addEventListener('click', () => { drawerCtrl?.close(); apiKeysPanel?.open('keys'); });
  $('btn-bindings')?.addEventListener('click', () => bindingsPanel?.open());
  $('m-btn-bindings')?.addEventListener('click', () => { drawerCtrl?.close(); bindingsPanel?.open(); });
  $('rib-files').addEventListener('click', () => setLeftTab('files', true));
  $('rib-search').addEventListener('click', () => setLeftTab('search', false));
  $('rib-qs').addEventListener('click', openQuickSwitcher);
  $('rib-graph').addEventListener('click', () => openGraphModal());
  $('rib-tasks').addEventListener('click', openTasksModal);

  $('sb-backlinks').addEventListener('click', () => setRightTab('backlinks', false));
  $('sb-props').addEventListener('click', () => setRightTab('props', false));

  $('btn-add-vault').addEventListener('click', openBrowseModal);
  $('btn-empty-add').addEventListener('click', openBrowseModal);
  $('vault-select').addEventListener('change', (e) => { if (e.target.value) activateVault(e.target.value); });
  $('btn-reindex').addEventListener('click', async () => {
    if (!state.activeVaultId) return;
    await api(`vaults/${encodeURIComponent(state.activeVaultId)}/reindex`, { method: 'POST' });
    const v = state.vaults.find((x) => x.id === state.activeVaultId);
    if (v) { v.indexing = true; v.indexPhase = 'scanning'; v.indexScanned = 0; v.indexTotal = 0; }
    syncVaultSelectLabels();
    scheduleIndexingPoll();
    toast('已启动后台索引刷新');
  });
  $('btn-trash').addEventListener('click', openTrashModal);
  $('btn-settings').addEventListener('click', () => {
    const v = state.vaults.find((x) => x.id === state.activeVaultId);
    $('settings-vault-info').innerHTML = v
      ? `<div><strong>${escapeHtml(v.name)}</strong></div><div class="muted">${escapeHtml(v.rootPath)}</div><div>.obsidian: ${v.obsidianConfig?.hasObsidianDir ? '已识别（只读保护）' : '未检测到'} · 书签: ${state.bookmarks.length} 条</div>`
      : '尚未选中 Vault';
    $('setting-hide-fn').checked = layout().hideBoundFolderNotes;
    $('setting-fn-order').value = (state.settings.defaultFolderNoteOrder || ['same-name', 'index', 'external']).join(',');
    openModal('modal-settings');
  });
  $('btn-save-settings').addEventListener('click', async () => {
    const order = $('setting-fn-order').value.split(',').map((s) => s.trim()).filter(Boolean);
    const hideFn = $('setting-hide-fn').checked;
    state.settings = await api('settings', { method: 'PUT', body: JSON.stringify({ ...state.settings, defaultFolderNoteOrder: order, hideBoundFolderNotes: hideFn }) });
    prefs.patch({ layout: { hideBoundFolderNotes: hideFn } });
    applySidebars();
    closeModal('modal-settings');
    await loadTree();
    toast('设置已保存');
  });
  $('btn-reset-prefs').addEventListener('click', async () => {
    await prefs.reset();
    applySidebars();
    toast('布局偏好已重置');
  });
  $('btn-remove-vault').addEventListener('click', async () => {
    if (!state.activeVaultId || !window.confirm('仅解除 Vault 挂载，不会删除磁盘笔记。确定移除吗？')) return;
    await api(`vaults/${encodeURIComponent(state.activeVaultId)}`, { method: 'DELETE' });
    closeModal('modal-settings');
    await refreshVaults();
    toast('已移除 Vault');
  });

  $('btn-tree-sort').addEventListener('click', () => {
    const next = layout().treeSort === 'name-desc' ? 'name-asc' : 'name-desc';
    prefs.patch({ layout: { treeSort: next } });
    renderTree();
    toast(next === 'name-asc' ? '目录升序 (A–Z)' : '目录降序 (Z–A)');
  });
  $('btn-tree-collapse').addEventListener('click', () => {
    state.expanded.clear();
    persistExpanded();
    renderTree();
  });
  $('btn-tree-reveal').addEventListener('click', () => {
    const target = state.activeNote?.path || state.activeFolder;
    if (!target) return;
    let acc = '';
    for (const seg of target.split('/').slice(0, state.activeNote ? -1 : undefined)) {
      acc = acc ? `${acc}/${seg}` : seg;
      state.expanded.add(acc);
    }
    persistExpanded();
    renderTree();
    const row = Array.from(document.querySelectorAll('#file-tree .tree-row')).find((el) => el.dataset.path === target);
    row?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  });
  $('btn-toggle-hide-fn').addEventListener('click', async () => {
    prefs.patch({ layout: { hideBoundFolderNotes: !layout().hideBoundFolderNotes } });
    applySidebars();
    await loadTree();
  });
  $('btn-toggle-hide-dot').addEventListener('click', () => {
    prefs.patch({ layout: { hideDotDirs: !layout().hideDotDirs } });
    applySidebars();
    renderTree();
    const curTab = tabsCtrl.getActive();
    if (curTab?.type === 'folder') void renderFolderView(curTab.path, $('folder-view').scrollTop);
  });

  $('btn-tab-new').addEventListener('click', openQuickSwitcher);
  $('btn-tab-overflow').addEventListener('click', (e) => {
    const items = tabsCtrl.getAll().map((t) => ({
      label: `${t.pinned ? '[固定] ' : ''}${t.dirty ? '● ' : ''}${t.title}`,
      onClick: () => (t.type === 'folder' ? openFolder(t.path, false) : openNote(t.path, false)),
    }));
    showContextMenu(e, items);
  });

  $('btn-nav-back').addEventListener('click', () => {
    const t = tabsCtrl.stepHistory(-1);
    if (t) (t.type === 'folder' ? renderFolderView(t.path, t.scrollTop) : renderNoteView(t.path, t));
  });
  $('btn-nav-forward').addEventListener('click', () => {
    const t = tabsCtrl.stepHistory(1);
    if (t) (t.type === 'folder' ? renderFolderView(t.path, t.scrollTop) : renderNoteView(t.path, t));
  });

  $('btn-find').addEventListener('click', triggerFind);
  $('btn-quick-switch').addEventListener('click', openQuickSwitcher);
  $('btn-graph').addEventListener('click', () => openGraphModal());
  $('btn-graph-fit').addEventListener('click', () => state.graphCtrl?.fitView());
  $('btn-graph-labels').addEventListener('click', (e) => { e.target.textContent = state.graphCtrl?.toggleLabels() ? '隐藏标签' : '显示标签'; });
  $('btn-tasks').addEventListener('click', openTasksModal);
  $('btn-canvas-fit').addEventListener('click', () => state.canvasViewer?.fit());

  document.querySelectorAll('#graph-mode-switch button').forEach((btn) => btn.addEventListener('click', () => openGraphModal(btn.dataset.graphMode)));
  document.querySelectorAll('#task-status-switch button').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.taskStatus = btn.dataset.taskStatus;
      document.querySelectorAll('#task-status-switch button').forEach((b) => b.classList.toggle('active', b === btn));
      refreshTasks();
    });
  });
  let taskTimer = null;
  $('task-filter-input').addEventListener('input', () => { clearTimeout(taskTimer); taskTimer = setTimeout(refreshTasks, 160); });

  $('btn-browse-go').addEventListener('click', () => browseDir($('browse-path-input').value));
  $('browse-path-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); browseDir($('browse-path-input').value); } });
  $('btn-browse-up').addEventListener('click', () => { if (state.browseParent) browseDir(state.browseParent); });
  $('btn-confirm-add-vault').addEventListener('click', async () => {
    try {
      const v = await api('vaults', { method: 'POST', body: JSON.stringify({ name: $('vault-name-input').value.trim(), rootPath: $('browse-path-input').value.trim(), readOnly: $('vault-readonly-input').checked }) });
      closeModal('modal-add-vault');
      $('vault-name-input').value = '';
      await refreshVaults(v.id);
      toast(`已添加 ${v.name}`);
    } catch (e) { toast(e.message, true); }
  });

  $('search-input').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 180); });
  $('btn-search-clear').addEventListener('click', () => { $('search-input').value = ''; state.activeTag = ''; renderTags(); runSearch(); });
  $('tag-filter-input').addEventListener('input', renderTags);

  $('btn-new-note').addEventListener('click', () => {
    if (!state.activeVaultId) return;
    const prefix = state.activeFolder ? `${state.activeFolder}/` : '';
    promptModal({
      title: '新建笔记',
      label: '相对路径：',
      value: `${prefix}未命名笔记.md`,
      onOk: async (val) => {
        const stem = val.replace(/\.md$/i, '').split('/').pop();
        const note = await api('note', { method: 'POST', body: JSON.stringify({ vault: state.activeVaultId, path: val, content: `# ${stem}\n` }) });
        await Promise.all([loadTree(), loadWikilinks()]);
        openNote(note.path, true);
        toast('已新建笔记');
      },
    });
  });

  $('btn-new-folder').addEventListener('click', () => {
    if (!state.activeVaultId) return;
    const prefix = state.activeFolder ? `${state.activeFolder}/` : '';
    promptModal({
      title: '新建文件夹',
      label: '相对路径：',
      value: `${prefix}新文件夹`,
      showCheck: true,
      checkLabel: '同步创建 Folder Note',
      checked: true,
      onOk: async (val, checked) => {
        const res = await api('folder', { method: 'POST', body: JSON.stringify({ vault: state.activeVaultId, path: val, withFolderNote: checked }) });
        state.expanded.add(res.path);
        persistExpanded();
        await loadTree();
        openFolder(res.path, false);
        toast('已创建文件夹');
      },
    });
  });

  $('btn-create-fn').addEventListener('click', async () => {
    const base = state.activeFolder ? state.activeFolder.split('/').pop() : 'index';
    const rel = state.activeFolder ? `${state.activeFolder}/${base}.md` : 'index.md';
    try {
      const note = await api('note', { method: 'POST', body: JSON.stringify({ vault: state.activeVaultId, path: rel, content: `---\ntitle: ${base}\n---\n\n# ${base}\n` }) });
      await loadTree();
      openNote(note.path, false);
      toast('已创建 Folder Note');
    } catch (e) { toast(e.message, true); }
  });

  $('btn-sync-toc').addEventListener('click', async () => {
    try {
      const note = await api('folder/sync-toc', { method: 'POST', body: JSON.stringify({ vault: state.activeVaultId, path: state.activeFolder }) });
      await loadTree();
      await renderFolderView(state.activeFolder);
      toast(`已同步 TOC 至 ${note.path}`);
    } catch (e) { toast(e.message, true); }
  });

  $('btn-save-note').addEventListener('click', () => saveCurrentNote());
  $('btn-rename-entry').addEventListener('click', () => {
    const isNote = state.viewType === 'note' && state.activeNote;
    const from = isNote ? state.activeNote.path : state.activeFolder;
    if (from) promptRename(from, isNote);
  });
  $('btn-delete-entry').addEventListener('click', () => {
    const isNote = state.viewType === 'note' && state.activeNote;
    const target = isNote ? state.activeNote.path : state.activeFolder;
    if (target) void deleteEntry(target, isNote);
  });

  document.querySelectorAll('#mode-switch button').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const curTab = tabsCtrl.getActive();
      if (btn.dataset.mode === 'reading' && curTab?.dirty && state.activeNote && !state.activeNote.readOnly) {
        await saveCurrentNote();
      }
      applyEditorMode(btn.dataset.mode);
      prefs.patch({ editor: { defaultMode: btn.dataset.mode } });
    });
  });

  // 阅读模式滚动记录 + Scroll Spy 大纲高亮
  let spyRaf = 0;
  $('reading-host').addEventListener('scroll', () => {
    if (spyRaf) return;
    spyRaf = requestAnimationFrame(() => {
      spyRaf = 0;
      const host = $('reading-host');
      tabsCtrl.updateActive({ scrollTop: host.scrollTop });
      if (!prefs.get().outline.autoFollowScroll) return;
      const headings = Array.from(host.querySelectorAll('h1,h2,h3,h4,h5,h6'));
      if (!headings.length) return;
      const top = host.getBoundingClientRect().top + 80;
      let cur = headings[0];
      for (const h of headings) {
        if (h.getBoundingClientRect().top <= top) cur = h;
        else break;
      }
      outlineCtrl.setActiveKey(cur.dataset.outlineKey || '');
    });
  });

  $('btn-banner-reload').addEventListener('click', () => { if (state.activeNote) renderNoteView(state.activeNote.path, tabsCtrl.getActive()); });
  $('btn-banner-dismiss').addEventListener('click', () => $('external-banner').classList.add('hidden'));

  $('btn-conflict-remote').addEventListener('click', () => {
    closeModal('modal-conflict');
    tabsCtrl.updateActive({ dirty: false, draft: null });
    if (state.activeNote) renderNoteView(state.activeNote.path, tabsCtrl.getActive());
  });
  $('btn-conflict-overwrite').addEventListener('click', async () => { const c = state.conflict; closeModal('modal-conflict'); if (c) await saveCurrentNote(c.remoteEtag); });
  $('btn-conflict-copy').addEventListener('click', async () => {
    const c = state.conflict;
    closeModal('modal-conflict');
    if (!c || !state.activeNote) return;
    const copyPath = `${state.activeNote.path.replace(/\.md$/i, '')}-conflict-${Date.now()}.md`;
    const created = await api('note', { method: 'POST', body: JSON.stringify({ vault: state.activeVaultId, path: copyPath, content: c.localDoc }) });
    await loadTree();
    openNote(created.path, true);
    toast(`已另存为 ${created.path}`);
  });

  state.lightbox = createLightboxController({
    modal: $('modal-lightbox'),
    stage: $('lightbox-stage'),
    img: $('lightbox-img'),
    titleEl: $('lightbox-title'),
    downloadEl: $('lightbox-download'),
    zoomEl: $('lightbox-zoom'),
  });
  $('btn-lb-in').addEventListener('click', () => state.lightbox.zoomIn());
  $('btn-lb-out').addEventListener('click', () => state.lightbox.zoomOut());
  $('btn-lb-reset').addEventListener('click', () => state.lightbox.reset());
  $('btn-lb-close').addEventListener('click', () => state.lightbox.close());
  $('modal-lightbox').addEventListener('click', (e) => { if (e.target === $('modal-lightbox')) state.lightbox.close(); });
  $('cm-host').addEventListener('click', (e) => {
    const img = e.target?.closest ? e.target.closest('img.cm-obs-embed-img') : null;
    if (img?.src) { e.preventDefault(); state.lightbox.open(img.src, img.alt || ''); }
  });

  $('qs-input').addEventListener('input', (e) => { clearTimeout(qsTimer); qsTimer = setTimeout(() => refreshQuickSwitcher(e.target.value), 120); });
  $('qs-input').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); if (state.qsItems.length) { state.qsIndex = (state.qsIndex + 1) % state.qsItems.length; renderQuickSwitcher(); } }
    else if (e.key === 'ArrowUp') { e.preventDefault(); if (state.qsItems.length) { state.qsIndex = (state.qsIndex - 1 + state.qsItems.length) % state.qsItems.length; renderQuickSwitcher(); } }
    else if (e.key === 'Enter') { e.preventDefault(); const hit = state.qsItems[state.qsIndex]; if (hit) { closeModal('modal-quick-switch'); openNote(hit.path, e.ctrlKey || e.metaKey); } }
  });
  $('modal-quick-switch').addEventListener('click', (e) => { if (e.target === $('modal-quick-switch')) closeModal('modal-quick-switch'); });

  $('btn-prompt-ok').addEventListener('click', async () => {
    const cb = state.promptCallback;
    const val = $('prompt-input').value.trim();
    const chk = $('prompt-check').checked;
    closeModal('modal-prompt');
    if (cb && val) { try { await cb(val, chk); } catch (e) { toast(e.message, true); } }
  });
  $('prompt-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btn-prompt-ok').click(); });

  window.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'k') { e.preventDefault(); setLeftTab('search', false); }
    else if (mod && (e.key.toLowerCase() === 'o' || e.key.toLowerCase() === 'p')) { e.preventDefault(); openQuickSwitcher(); }
    else if (mod && e.key.toLowerCase() === 'f' && state.viewType !== 'empty') { e.preventDefault(); triggerFind(); }
    else if (mod && e.key.toLowerCase() === 'w') { const a = tabsCtrl.getActive(); if (a && !a.pinned) { e.preventDefault(); tabsCtrl.closeTab(a.id); } }
    else if (mod && e.key === 'Tab') { e.preventDefault(); tabsCtrl.cycle(e.shiftKey ? -1 : 1); }
    else if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); $('btn-nav-back').click(); }
    else if (e.altKey && e.key === 'ArrowRight') { e.preventDefault(); $('btn-nav-forward').click(); }
    else if (e.key === 'Escape') {
      if (apiKeysPanel?.isSecretOpen()) apiKeysPanel.closeSecretModal();
      else if (bindingsPanel?.isResolveOpen()) bindingsPanel.closeResolveModal();
      else if (apiKeysPanel?.isOpen()) apiKeysPanel.close();
      else if (bindingsPanel?.isOpen()) bindingsPanel.close();
      else if (!$('modal-lightbox').classList.contains('hidden')) state.lightbox?.close();
      else if (!$('modal-quick-switch').classList.contains('hidden')) closeModal('modal-quick-switch');
      else if (!$('modal-graph').classList.contains('hidden')) closeModal('modal-graph');
      else if (!$('modal-tasks').classList.contains('hidden')) closeModal('modal-tasks');
      else if (!$('modal-canvas').classList.contains('hidden')) closeModal('modal-canvas');
      else if (!$('modal-media').classList.contains('hidden')) closeModal('modal-media');
      else if (drawerCtrl?.isOpen()) drawerCtrl.close();
      else if (findbar.isOpen()) findbar.close();
    }
  });
}

function escapeHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function formatTime(iso) {
  const d = parseValidDate(iso);
  if (!d) return '';
  return `${d.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' })} ${d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`;
}

init();
