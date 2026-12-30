/* Server Probe UI — Phase 1-3 Refactored Frontend Module */

const THEME_STORAGE_KEY = 'lwt_theme';
const SSE_COALESCE_MS = 250;
const FALLBACK_POLL_MS = 15000;
const STALE_THRESHOLD_MS = 60000;
const DEGRADE_LOW_MARK = 75;
const DEGRADE_HIGH_MARK = 85;

/** Complete mapping for all 10 lwtkit FSM states */
const FSM_META = Object.freeze({
  Healthy: { label: '健康', group: 'healthy', order: 4 },
  Suspect: { label: '疑似抖动', group: 'warn', order: 2 },
  Degraded: { label: '性能降级', group: 'warn', order: 2 },
  Unhealthy: { label: '异常', group: 'danger', order: 0 },
  CircuitOpen: { label: '已熔断', group: 'danger', order: 1 },
  Initializing: { label: '初始化', group: 'other', order: 3 },
  Recovering: { label: '恢复中', group: 'other', order: 3 },
  HalfOpen: { label: '半开探测', group: 'other', order: 3 },
  Maintenance: { label: '维护中', group: 'other', order: 5 },
  Orphaned: { label: '已失联归档', group: 'other', order: 6 },
});

const isEmbedded = (() => {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
})();

if (isEmbedded) {
  document.documentElement.classList.add('is-embedded');
}

/* ---------- Theme Sync (Host data-theme -> localStorage['lwt_theme'] -> prefers-color-scheme) ---------- */

function normalizeTheme(raw) {
  return raw === 'light' ? 'light' : 'dark';
}

function resolveInitialTheme() {
  try {
    const parentTheme = window.parent?.document?.documentElement?.getAttribute('data-theme');
    if (parentTheme === 'light' || parentTheme === 'dark') {
      return parentTheme;
    }
  } catch {
    // Cross-origin parent, fall through
  }
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === 'light' || stored === 'dark') {
      return stored;
    }
  } catch {
    // Storage unavailable
  }
  if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: light)').matches) {
    return 'light';
  }
  return 'dark';
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', normalizeTheme(theme));
}

function initThemeSync() {
  applyTheme(resolveInitialTheme());

  window.addEventListener('storage', (event) => {
    if (event.key === THEME_STORAGE_KEY && (event.newValue === 'light' || event.newValue === 'dark')) {
      applyTheme(event.newValue);
    }
  });

  try {
    const parentRoot = window.parent && window.parent !== window
      ? window.parent.document?.documentElement
      : null;
    if (parentRoot && typeof MutationObserver === 'function') {
      const observer = new MutationObserver(() => {
        const next = parentRoot.getAttribute('data-theme');
        if (next === 'light' || next === 'dark') {
          applyTheme(next);
        }
      });
      observer.observe(parentRoot, { attributes: true, attributeFilter: ['data-theme'] });
    }
  } catch {
    // Cross-origin parent; rely on storage event
  }

  if (typeof window.matchMedia === 'function') {
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    mq.addEventListener?.('change', () => {
      try {
        if (!window.localStorage.getItem(THEME_STORAGE_KEY)) {
          applyTheme(mq.matches ? 'light' : 'dark');
        }
      } catch {
        applyTheme(mq.matches ? 'light' : 'dark');
      }
    });
  }
}

/* ---------- DOM References ---------- */

const appMain = document.getElementById('appMain');
const nodeGrid = document.getElementById('nodeGrid');
const errorBanner = document.getElementById('errorBanner');
const errorBannerText = document.getElementById('errorBannerText');
const retryBtn = document.getElementById('retryBtn');
const sseBadge = document.getElementById('sseBadge');
const sseBadgeText = document.getElementById('sseBadgeText');
const sheetSseText = document.getElementById('sheetSseText');
const refreshBtn = document.getElementById('refreshBtn');
const openAgentWizardBtn = document.getElementById('openAgentWizardBtn');
const embeddedMoreBtn = document.getElementById('embeddedMoreBtn');
const searchInput = document.getElementById('searchInput');
const clearSearchBtn = document.getElementById('clearSearchBtn');
const modeFilter = document.getElementById('modeFilter');
const sortSelect = document.getElementById('sortSelect');
const kpiGrid = document.getElementById('kpiGrid');
const kpiAll = document.getElementById('kpiAll');
const kpiHealthy = document.getElementById('kpiHealthy');
const kpiWarn = document.getElementById('kpiWarn');
const kpiDanger = document.getElementById('kpiDanger');

const detailView = document.getElementById('detailView');
const detailBackBtn = document.getElementById('detailBackBtn');
const detailTitle = document.getElementById('detailTitle');
const detailRefreshHistoryBtn = document.getElementById('detailRefreshHistoryBtn');
const detailStateBadge = document.getElementById('detailStateBadge');
const detailUpdatedText = document.getElementById('detailUpdatedText');
const detailMetaLine = document.getElementById('detailMetaLine');
const detailMessageAlert = document.getElementById('detailMessageAlert');
const detailBars = document.getElementById('detailBars');
const historyChartWrap = document.getElementById('historyChartWrap');
const detailActions = document.getElementById('detailActions');
const detailProbeBox = document.getElementById('detailProbeBox');
const detailProbeOutput = document.getElementById('detailProbeOutput');
const detailDiagDetails = document.getElementById('detailDiagDetails');
const detailRawJson = document.getElementById('detailRawJson');

const agentDialog = document.getElementById('agentDialog');
const closeAgentDialogBtn = document.getElementById('closeAgentDialogBtn');
const cancelAgentDialogBtn = document.getElementById('cancelAgentDialogBtn');
const agentIdInput = document.getElementById('agentIdInput');
const agentIntervalInput = document.getElementById('agentIntervalInput');
const agentCommandPreview = document.getElementById('agentCommandPreview');
const copyAgentCmdBtn = document.getElementById('copyAgentCmdBtn');
const copyStatusHint = document.getElementById('copyStatusHint');

const moreDialog = document.getElementById('moreDialog');
const closeMoreDialogBtn = document.getElementById('closeMoreDialogBtn');
const sheetRefreshBtn = document.getElementById('sheetRefreshBtn');
const sheetAgentWizardBtn = document.getElementById('sheetAgentWizardBtn');

const toastEl = document.getElementById('toast');

/* ---------- Application State ---------- */

let allNodes = [];
let hasLoadedOnce = false;
let activeStatusFilter = 'all';
let selectedHostId = null;
let loadAbortController = null;
let historyAbortController = null;
let toastTimer = null;
let pendingNodes = null;
let coalesceTimer = null;
let sseErrorCount = 0;
let fallbackPollTimer = null;

const inFlightProbes = new Set();
const probeResults = new Map();
/** Keyed DOM registry: hostId -> CardRefs for zero-focus-loss updates */
const cardRegistry = new Map();

/* ---------- Utilities ---------- */

function getFsmMeta(state) {
  return FSM_META[state] || { label: state || '未知', group: 'other', order: 7 };
}

function showToast(message) {
  if (toastTimer !== null) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  toastEl.textContent = String(message || '');
  toastEl.hidden = false;
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
    toastTimer = null;
  }, 3200);
}

const PLATFORM_ALIASES = Object.freeze({
  linux: 'linux',
  darwin: 'darwin',
  macos: 'darwin',
  osx: 'darwin',
  windows: 'windows',
  win32: 'windows',
  win64: 'windows',
  freebsd: 'freebsd',
});

const ARCH_ALIASES = Object.freeze({
  x86_64: 'amd64',
  x64: 'amd64',
  amd64: 'amd64',
  aarch64: 'arm64',
  arm64: 'arm64',
  armv8: 'arm64',
  i386: '386',
  i686: '386',
  x86: '386',
  386: '386',
  armv7l: 'arm',
  armv6l: 'arm',
  armhf: 'arm',
  arm: 'arm',
  riscv64: 'riscv64',
});

const BENIGN_STATUS_MESSAGES = new Set([
  'ok',
  'local proc ok',
  'agent push',
  'ssh probe ok',
]);

function normalizePlatform(raw) {
  const key = String(raw || '').trim().toLowerCase();
  if (!key) return 'unknown';
  return PLATFORM_ALIASES[key] || key;
}

function normalizeArch(raw) {
  const key = String(raw || '').trim().toLowerCase();
  if (!key) return 'unknown';
  return ARCH_ALIASES[key] || key;
}

function formatPlatformArch(platform, arch) {
  return `${normalizePlatform(platform)}/${normalizeArch(arch)}`;
}

function shouldShowAlertMessage(msg) {
  const trimmed = String(msg || '').trim();
  if (!trimmed) return false;
  return !BENIGN_STATUS_MESSAGES.has(trimmed.toLowerCase());
}

function normalizePercent(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') {
    return null;
  }
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.min(100, num);
}

function clampPercent(val) {
  const normalized = normalizePercent(val);
  return normalized === null ? 0 : normalized;
}

function formatNumber(val, digits = 1) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') {
    return 'N/A';
  }
  const num = Number(val);
  return Number.isFinite(num) && num >= 0 ? num.toFixed(digits) : 'N/A';
}

function sortableMetric(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') {
    return -1;
  }
  const num = Number(val);
  return Number.isFinite(num) ? num : -1;
}

function formatRelativeTime(isoString) {
  if (!isoString) return { text: '尚未上报', stale: true };
  const ts = Date.parse(isoString);
  if (!Number.isFinite(ts) || ts <= 0) return { text: '尚未上报', stale: true };
  const diffMs = Math.max(0, Date.now() - ts);
  const diffSec = Math.floor(diffMs / 1000);
  let text = '';
  if (diffSec < 5) text = '刚刚更新';
  else if (diffSec < 60) text = `${diffSec} 秒前`;
  else if (diffSec < 3600) text = `${Math.floor(diffSec / 60)} 分钟前`;
  else text = `${Math.floor(diffSec / 3600)} 小时前`;
  return { text, stale: diffMs > STALE_THRESHOLD_MS };
}

function buildIngestUrl() {
  const url = new URL(window.location.href);
  let pathname = url.pathname.replace(/\/index\.html$/i, '/');
  if (!pathname.endsWith('/')) {
    pathname += '/';
  }
  return `${url.origin}${pathname}api/agent/ingest`;
}

function shellQuoteIfNeeded(value) {
  if (!value) return '';
  if (/^[A-Za-z0-9._:/-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function buildAgentCommand() {
  const parts = ['./lwt-probe-agent', '--endpoint', buildIngestUrl()];
  const idVal = agentIdInput.value.trim();
  const intervalVal = agentIntervalInput.value.trim();
  if (idVal) {
    parts.push('--id', shellQuoteIfNeeded(idVal));
  }
  if (intervalVal) {
    parts.push('--interval', shellQuoteIfNeeded(intervalVal));
  }
  return parts.join(' ');
}

function updateAgentCommandPreview() {
  agentCommandPreview.textContent = buildAgentCommand();
}

async function copyTextWithFallback(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function' && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback
    }
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return Boolean(ok);
  } catch {
    return false;
  }
}

function selectElementText(el) {
  try {
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    if (sel) {
      sel.removeAllRanges();
      sel.addRange(range);
    }
  } catch {
    // Ignore selection errors
  }
}

function closeAllDialogs() {
  if (agentDialog.open) agentDialog.close();
  if (moreDialog.open) moreDialog.close();
}

function setSseStatus(status) {
  sseBadge.className = 'sse-badge';
  let label = '连接中…';
  if (status === 'connected') {
    sseBadge.classList.add('sse-connected');
    label = '实时已连接';
  } else if (status === 'reconnecting') {
    sseBadge.classList.add('sse-reconnecting');
    label = '重连中…';
  } else if (status === 'fallback') {
    sseBadge.classList.add('sse-fallback');
    label = '已降级轮询';
  }
  sseBadgeText.textContent = label;
  sheetSseText.textContent = label;
}

function navigateToPlugin(pluginId, lwtRemoteHostId) {
  if (isEmbedded) {
    try {
      window.parent.postMessage(
        {
          type: 'LWT_NAVIGATE',
          path: '/plugins',
          query: { plugin: pluginId, hostId: lwtRemoteHostId },
        },
        window.location.origin,
      );
      return;
    } catch {
      // Fallback to relative navigation
    }
  }
  window.location.href = `../${encodeURIComponent(pluginId)}/?hostId=${encodeURIComponent(lwtRemoteHostId)}`;
}

/* ---------- Progress Bar Component (DOM API only) ---------- */

function createBarBlock(label) {
  const wrap = document.createElement('div');
  wrap.className = 'bar-wrap';

  const row = document.createElement('div');
  row.className = 'bar-label';

  const nameSpan = document.createElement('span');
  nameSpan.textContent = label;

  const valSpan = document.createElement('span');
  valSpan.textContent = 'N/A';

  row.append(nameSpan, valSpan);

  const track = document.createElement('div');
  track.className = 'bar-track';
  track.setAttribute('role', 'progressbar');
  track.setAttribute('aria-label', label);
  track.setAttribute('aria-valuemin', '0');
  track.setAttribute('aria-valuemax', '100');

  const fill = document.createElement('i');
  fill.className = 'bar-fill';
  fill.style.width = '0%';

  track.appendChild(fill);
  wrap.append(row, track);

  return { wrap, valSpan, track, fill };
}

function updateBarBlock(bar, rawPercent, supported = true) {
  const pct = supported === false ? null : normalizePercent(rawPercent);
  if (pct === null) {
    if (bar.valSpan.textContent !== 'N/A') {
      bar.valSpan.textContent = 'N/A';
    }
    bar.valSpan.classList.add('is-na');
    bar.track.removeAttribute('aria-valuenow');
    bar.track.setAttribute('aria-valuetext', '未采集');
    if (bar.fill.style.width !== '0%') {
      bar.fill.style.width = '0%';
    }
    bar.fill.classList.remove('is-danger', 'is-warn');
    bar.fill.classList.add('is-na');
    return;
  }

  const formatted = `${pct.toFixed(1)}%`;
  if (bar.valSpan.textContent !== formatted) {
    bar.valSpan.textContent = formatted;
  }
  bar.valSpan.classList.remove('is-na');
  const rounded = String(Math.round(pct));
  if (bar.track.getAttribute('aria-valuenow') !== rounded) {
    bar.track.setAttribute('aria-valuenow', rounded);
  }
  bar.track.removeAttribute('aria-valuetext');
  const widthStr = `${pct.toFixed(1)}%`;
  if (bar.fill.style.width !== widthStr) {
    bar.fill.style.width = widthStr;
  }
  bar.fill.classList.remove('is-na');
  bar.fill.classList.toggle('is-danger', pct >= DEGRADE_HIGH_MARK);
  bar.fill.classList.toggle('is-warn', pct >= DEGRADE_LOW_MARK && pct < DEGRADE_HIGH_MARK);
}

/* ---------- Keyed Card Creation & Incremental Update ---------- */

function createCardElement(node) {
  const card = document.createElement('article');
  card.className = 'node-card';
  card.dataset.hostId = node.hostId;

  const header = document.createElement('div');
  header.className = 'node-card-header';

  const titleBtn = document.createElement('button');
  titleBtn.type = 'button';
  titleBtn.className = 'node-title-btn';
  titleBtn.dataset.action = 'open-detail';
  titleBtn.dataset.hostId = node.hostId;

  const titleSpan = document.createElement('span');
  titleSpan.className = 'node-title';
  titleBtn.appendChild(titleSpan);

  const badge = document.createElement('span');
  badge.className = 'badge';

  header.append(titleBtn, badge);

  const meta = document.createElement('div');
  meta.className = 'node-meta';

  const metaText = document.createElement('span');
  const staleBadge = document.createElement('span');
  staleBadge.className = 'stale-badge';
  staleBadge.textContent = '数据陈旧';
  staleBadge.hidden = true;
  meta.append(metaText, staleBadge);

  const alertEl = document.createElement('div');
  alertEl.className = 'node-alert';
  alertEl.hidden = true;

  const barsGroup = document.createElement('div');
  barsGroup.className = 'bars-group';
  const cpuBar = createBarBlock('CPU');
  const memBar = createBarBlock('内存');
  const diskBar = createBarBlock('磁盘');
  barsGroup.append(cpuBar.wrap, memBar.wrap, diskBar.wrap);

  const actions = document.createElement('div');
  actions.className = 'node-actions';

  const detailBtn = document.createElement('button');
  detailBtn.type = 'button';
  detailBtn.className = 'btn btn-ghost btn-sm';
  detailBtn.dataset.action = 'open-detail';
  detailBtn.dataset.hostId = node.hostId;
  detailBtn.textContent = '详情与趋势';

  const probeBtn = document.createElement('button');
  probeBtn.type = 'button';
  probeBtn.className = 'btn btn-ghost btn-sm';
  probeBtn.dataset.action = 'probe-agent';
  probeBtn.dataset.hostId = node.hostId;
  probeBtn.textContent = '探测 Agent';

  const svcLink = document.createElement('a');
  svcLink.className = 'btn btn-ghost btn-sm';
  svcLink.dataset.action = 'nav-plugin';
  svcLink.dataset.plugin = 'service-manager';
  svcLink.textContent = '关联服务';

  const k8sLink = document.createElement('a');
  k8sLink.className = 'btn btn-ghost btn-sm';
  k8sLink.dataset.action = 'nav-plugin';
  k8sLink.dataset.plugin = 'k8s-manager';
  k8sLink.textContent = '关联 K8s';

  actions.append(detailBtn, probeBtn, svcLink, k8sLink);
  card.append(header, meta, alertEl, barsGroup, actions);

  const refs = {
    el: card,
    titleSpan,
    badge,
    metaText,
    staleBadge,
    alertEl,
    cpuBar,
    memBar,
    diskBar,
    probeBtn,
    svcLink,
    k8sLink,
  };
  updateCardInPlace(refs, node);
  return refs;
}

function updateCardInPlace(refs, node) {
  const displayName = node.name || node.hostId || '未命名节点';
  if (refs.titleSpan.textContent !== displayName) {
    refs.titleSpan.textContent = displayName;
  }

  const state = node.state || 'Initializing';
  const fsm = getFsmMeta(state);
  const badgeClass = `badge state-${state}`;
  if (refs.badge.className !== badgeClass) {
    refs.badge.className = badgeClass;
  }
  if (refs.badge.textContent !== fsm.label) {
    refs.badge.textContent = fsm.label;
  }
  refs.badge.title = state;

  const rel = formatRelativeTime(node.updatedAt);
  const platformStr = formatPlatformArch(node.platform, node.arch);
  const modeStr = node.mode || 'unknown';
  const loadStr = formatNumber(node.load1, 2);
  const metaSummary = `${platformStr} · ${modeStr} · Load1 ${loadStr} · ${rel.text}`;
  if (refs.metaText.textContent !== metaSummary) {
    refs.metaText.textContent = metaSummary;
  }
  refs.staleBadge.hidden = !rel.stale;

  const msg = (node.lastMessage || '').trim();
  const showMsg = shouldShowAlertMessage(msg);
  refs.alertEl.hidden = !showMsg;
  if (showMsg && refs.alertEl.textContent !== msg) {
    refs.alertEl.textContent = msg;
    refs.alertEl.title = msg;
  }

  updateBarBlock(refs.cpuBar, node.cpuPercent, node.cpuSupported !== false);
  updateBarBlock(refs.memBar, node.memPercent, node.memSupported !== false);
  updateBarBlock(refs.diskBar, node.diskPercent, node.diskSupported !== false);

  const hasRemote = Boolean(node.lwtRemoteHostId);
  refs.probeBtn.hidden = !hasRemote;
  refs.svcLink.hidden = !hasRemote;
  refs.k8sLink.hidden = !hasRemote;

  if (hasRemote) {
    const busy = inFlightProbes.has(node.hostId);
    refs.probeBtn.disabled = busy;
    refs.probeBtn.textContent = busy ? '探测中…' : '探测 Agent';

    const remoteId = node.lwtRemoteHostId;
    refs.svcLink.dataset.remoteHostId = remoteId;
    refs.svcLink.href = `../service-manager/?hostId=${encodeURIComponent(remoteId)}`;
    refs.k8sLink.dataset.remoteHostId = remoteId;
    refs.k8sLink.href = `../k8s-manager/?hostId=${encodeURIComponent(remoteId)}`;
  }

  refs.el.classList.toggle('is-selected', selectedHostId === node.hostId);
}

/* ---------- Filter, Sort & Render ---------- */

function getFilteredAndSortedNodes() {
  const q = searchInput.value.trim().toLowerCase();
  const mode = modeFilter.value;
  const sortBy = sortSelect.value;

  const filtered = allNodes.filter((n) => {
    const stateGroup = getFsmMeta(n.state || 'Initializing').group;
    if (activeStatusFilter !== 'all' && stateGroup !== activeStatusFilter) {
      return false;
    }
    if (mode !== 'all' && (n.mode || '') !== mode) {
      return false;
    }
    if (q) {
      const hay = `${n.name || ''} ${n.hostId || ''} ${n.platform || ''} ${n.arch || ''} ${formatPlatformArch(n.platform, n.arch)} ${n.mode || ''} ${n.state || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  filtered.sort((a, b) => {
    if (sortBy === 'load') return sortableMetric(b.load1) - sortableMetric(a.load1);
    if (sortBy === 'mem') return sortableMetric(b.memPercent) - sortableMetric(a.memPercent);
    if (sortBy === 'disk') return sortableMetric(b.diskPercent) - sortableMetric(a.diskPercent);
    if (sortBy === 'name') return String(a.name || a.hostId).localeCompare(String(b.name || b.hostId));
    const orderDiff = getFsmMeta(a.state).order - getFsmMeta(b.state).order;
    if (orderDiff !== 0) return orderDiff;
    return String(a.name || a.hostId).localeCompare(String(b.name || b.hostId));
  });

  return filtered;
}

function updateKpiCounts() {
  let healthyCount = 0;
  let warnCount = 0;
  let dangerCount = 0;
  for (const n of allNodes) {
    const group = getFsmMeta(n.state || 'Initializing').group;
    if (group === 'healthy') healthyCount += 1;
    else if (group === 'warn') warnCount += 1;
    else if (group === 'danger') dangerCount += 1;
  }
  kpiAll.textContent = String(allNodes.length);
  kpiHealthy.textContent = String(healthyCount);
  kpiWarn.textContent = String(warnCount);
  kpiDanger.textContent = String(dangerCount);
}

function renderNodes() {
  updateKpiCounts();

  const nodes = getFilteredAndSortedNodes();
  if (!hasLoadedOnce && allNodes.length === 0) {
    return;
  }

  if (nodes.length === 0) {
    while (nodeGrid.firstChild) {
      nodeGrid.removeChild(nodeGrid.firstChild);
    }
    const empty = document.createElement('div');
    empty.className = 'state-card';
    empty.textContent = allNodes.length === 0
      ? '暂无纳管节点，可点击「接入 Agent」快速上报主机指标。'
      : '没有符合当前筛选条件的节点。';
    nodeGrid.appendChild(empty);
    if (selectedHostId) {
      renderDetailSummary();
    }
    return;
  }

  // Remove any placeholder state-card
  const placeholders = nodeGrid.querySelectorAll(':scope > .state-card');
  placeholders.forEach((el) => el.remove());

  const desiredIds = new Set(nodes.map((n) => n.hostId));

  // Remove cards not in current filtered set
  for (const child of Array.from(nodeGrid.children)) {
    const id = child.dataset?.hostId;
    if (!id || !desiredIds.has(id)) {
      child.remove();
    }
  }

  // Keyed in-place update & minimal reorder to preserve focus
  nodes.forEach((node, index) => {
    let refs = cardRegistry.get(node.hostId);
    if (!refs) {
      refs = createCardElement(node);
      cardRegistry.set(node.hostId, refs);
    } else {
      updateCardInPlace(refs, node);
    }
    const currentAtIdx = nodeGrid.children[index];
    if (currentAtIdx !== refs.el) {
      nodeGrid.insertBefore(refs.el, currentAtIdx || null);
    }
  });

  // Prune stale registry entries not in allNodes
  const allIds = new Set(allNodes.map((n) => n.hostId));
  for (const id of cardRegistry.keys()) {
    if (!allIds.has(id)) {
      cardRegistry.delete(id);
    }
  }

  if (selectedHostId) {
    renderDetailSummary();
  }
}

/* ---------- Detail View & History SVG Chart ---------- */

function setViewMode(mode, hostId = null) {
  closeAllDialogs();
  if (mode === 'detail' && hostId) {
    selectedHostId = hostId;
    appMain.dataset.mode = 'detail';
    detailView.hidden = false;
    detailDiagDetails.open = false;
    renderNodes();
    renderDetailSummary();
    loadNodeHistory(hostId);
  } else {
    selectedHostId = null;
    appMain.dataset.mode = 'list';
    detailView.hidden = true;
    if (historyAbortController) {
      historyAbortController.abort();
      historyAbortController = null;
    }
    renderNodes();
  }
}

function renderDetailSummary() {
  const node = allNodes.find((n) => n.hostId === selectedHostId);
  if (!node) {
    detailTitle.textContent = selectedHostId || '节点已移除';
    return;
  }

  detailTitle.textContent = node.name || node.hostId;
  const state = node.state || 'Initializing';
  const fsm = getFsmMeta(state);
  detailStateBadge.className = `badge state-${state}`;
  detailStateBadge.textContent = `${fsm.label} (${state})`;

  const rel = formatRelativeTime(node.updatedAt);
  detailUpdatedText.textContent = rel.stale ? `${rel.text} · 数据陈旧` : `更新于 ${rel.text}`;
  detailMetaLine.textContent = `ID: ${node.hostId} · ${formatPlatformArch(node.platform, node.arch)} · 模式: ${node.mode || 'unknown'} · Load1: ${formatNumber(node.load1, 2)}`;

  const msg = (node.lastMessage || '').trim();
  if (shouldShowAlertMessage(msg)) {
    detailMessageAlert.textContent = `最近消息: ${msg}`;
    detailMessageAlert.hidden = false;
  } else {
    detailMessageAlert.hidden = true;
  }

  // Rebuild detail bars cleanly
  detailBars.textContent = '';
  const cpuBar = createBarBlock('CPU 使用率');
  updateBarBlock(cpuBar, node.cpuPercent, node.cpuSupported !== false);
  const memBar = createBarBlock('内存使用率');
  updateBarBlock(memBar, node.memPercent, node.memSupported !== false);
  const diskBar = createBarBlock('磁盘使用率');
  updateBarBlock(diskBar, node.diskPercent, node.diskSupported !== false);
  detailBars.append(cpuBar.wrap, memBar.wrap, diskBar.wrap);

  // Detail quick actions
  detailActions.textContent = '';
  if (node.lwtRemoteHostId) {
    const probeBtn = document.createElement('button');
    probeBtn.type = 'button';
    probeBtn.className = 'btn btn-ghost';
    const busy = inFlightProbes.has(node.hostId);
    probeBtn.disabled = busy;
    probeBtn.textContent = busy ? '正在探测远端环境…' : '一键探测 Agent';
    probeBtn.addEventListener('click', () => probeAgent(node.hostId));

    const svcBtn = document.createElement('a');
    svcBtn.className = 'btn btn-ghost';
    svcBtn.href = `../service-manager/?hostId=${encodeURIComponent(node.lwtRemoteHostId)}`;
    svcBtn.textContent = '关联服务';
    svcBtn.addEventListener('click', (e) => {
      if (isEmbedded) {
        e.preventDefault();
        navigateToPlugin('service-manager', node.lwtRemoteHostId);
      }
    });

    const k8sBtn = document.createElement('a');
    k8sBtn.className = 'btn btn-ghost';
    k8sBtn.href = `../k8s-manager/?hostId=${encodeURIComponent(node.lwtRemoteHostId)}`;
    k8sBtn.textContent = '关联 K8s';
    k8sBtn.addEventListener('click', (e) => {
      if (isEmbedded) {
        e.preventDefault();
        navigateToPlugin('k8s-manager', node.lwtRemoteHostId);
      }
    });

    detailActions.append(probeBtn, svcBtn, k8sBtn);
  }

  const savedProbe = probeResults.get(node.hostId);
  if (savedProbe) {
    detailProbeOutput.textContent = savedProbe;
    detailProbeBox.hidden = false;
  } else {
    detailProbeBox.hidden = true;
  }

  detailRawJson.textContent = JSON.stringify(node, null, 2);
}

function renderHistoryChart(points) {
  historyChartWrap.textContent = '';
  if (!Array.isArray(points) || points.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'history-empty';
    empty.textContent = '暂无历史采样点，请稍后刷新。';
    historyChartWrap.appendChild(empty);
    return;
  }

  const width = 600;
  const height = 160;
  const padLeft = 32;
  const padRight = 10;
  const padTop = 12;
  const padBottom = 22;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const svgNs = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('class', 'history-svg');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `最近 ${points.length} 个采样点的 Load1、内存与磁盘趋势图`);

  const titleEl = document.createElementNS(svgNs, 'title');
  titleEl.textContent = `节点历史趋势（共 ${points.length} 个点）`;
  svg.appendChild(titleEl);

  // Gridlines at 0%, 50%, 100%
  for (const pct of [0, 50, 100]) {
    const y = padTop + plotH * (1 - pct / 100);
    const line = document.createElementNS(svgNs, 'line');
    line.setAttribute('x1', String(padLeft));
    line.setAttribute('x2', String(width - padRight));
    line.setAttribute('y1', y.toFixed(1));
    line.setAttribute('y2', y.toFixed(1));
    line.setAttribute('class', 'chart-grid-line');
    svg.appendChild(line);

    const txt = document.createElementNS(svgNs, 'text');
    txt.setAttribute('x', '2');
    txt.setAttribute('y', (y + 3).toFixed(1));
    txt.setAttribute('class', 'chart-axis-text');
    txt.textContent = `${pct}%`;
    svg.appendChild(txt);
  }

  const maxLoad = Math.max(1, ...points.map((p) => Number(p.v1) || 0));
  const toX = (idx) => {
    if (points.length === 1) return padLeft + plotW / 2;
    return padLeft + (idx / (points.length - 1)) * plotW;
  };
  const toYPct = (val) => padTop + plotH * (1 - clampPercent(val) / 100);
  const toYLoad = (val) => padTop + plotH * (1 - Math.min(1, Math.max(0, (Number(val) || 0) / maxLoad)));

  const makePolyline = (cls, coords) => {
    const poly = document.createElementNS(svgNs, 'polyline');
    poly.setAttribute('class', cls);
    poly.setAttribute('points', coords.join(' '));
    return poly;
  };

  const loadPts = points.map((p, i) => `${toX(i).toFixed(1)},${toYLoad(p.v1).toFixed(1)}`);
  const memPts = points.map((p, i) => `${toX(i).toFixed(1)},${toYPct(p.v2).toFixed(1)}`);
  const diskPts = points.map((p, i) => `${toX(i).toFixed(1)},${toYPct(p.v3).toFixed(1)}`);

  svg.appendChild(makePolyline('chart-line-disk', diskPts));
  svg.appendChild(makePolyline('chart-line-mem', memPts));
  svg.appendChild(makePolyline('chart-line-load', loadPts));

  const startTs = points[0]?.ts ? new Date(points[0].ts).toLocaleTimeString() : '';
  const endTs = points[points.length - 1]?.ts ? new Date(points[points.length - 1].ts).toLocaleTimeString() : '';
  if (startTs) {
    const t0 = document.createElementNS(svgNs, 'text');
    t0.setAttribute('x', String(padLeft));
    t0.setAttribute('y', String(height - 4));
    t0.setAttribute('class', 'chart-axis-text');
    t0.textContent = startTs;
    svg.appendChild(t0);
  }
  if (endTs) {
    const t1 = document.createElementNS(svgNs, 'text');
    t1.setAttribute('x', String(width - padRight - 48));
    t1.setAttribute('y', String(height - 4));
    t1.setAttribute('class', 'chart-axis-text');
    t1.textContent = endTs;
    svg.appendChild(t1);
  }

  historyChartWrap.appendChild(svg);
}

async function loadNodeHistory(hostId) {
  if (historyAbortController) {
    historyAbortController.abort();
  }
  historyAbortController = new AbortController();
  historyChartWrap.textContent = '';
  const loading = document.createElement('div');
  loading.className = 'history-empty';
  loading.textContent = '正在拉取历史曲线…';
  historyChartWrap.appendChild(loading);

  try {
    const res = await fetch(`api/nodes/${encodeURIComponent(hostId)}/history`, {
      signal: historyAbortController.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();
    if (selectedHostId === hostId) {
      renderHistoryChart(Array.isArray(data) ? data : []);
    }
  } catch (err) {
    if (err?.name === 'AbortError') return;
    historyChartWrap.textContent = '';
    const fail = document.createElement('div');
    fail.className = 'history-empty';
    fail.textContent = `历史趋势加载失败：${err?.message || '网络异常'}`;
    historyChartWrap.appendChild(fail);
  }
}

/* ---------- Network Actions ---------- */

async function loadNodes({ manual = false } = {}) {
  if (loadAbortController) {
    loadAbortController.abort();
  }
  loadAbortController = new AbortController();

  if (manual) {
    refreshBtn.disabled = true;
    refreshBtn.setAttribute('aria-busy', 'true');
  }

  try {
    const res = await fetch('api/nodes', { signal: loadAbortController.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText || ''}`.trim());
    }
    const data = await res.json();
    allNodes = Array.isArray(data) ? data : [];
    hasLoadedOnce = true;
    errorBanner.hidden = true;
    renderNodes();
    if (manual) {
      showToast('已刷新节点状态');
    }
  } catch (err) {
    if (err?.name === 'AbortError') return;
    errorBannerText.textContent = `节点数据拉取失败（${err?.message || '网络不可达'}），请检查服务状态后重试。`;
    errorBanner.hidden = false;
    if (!hasLoadedOnce) {
      hasLoadedOnce = true;
      renderNodes();
    }
    if (manual) {
      showToast(`刷新失败：${err?.message || '网络异常'}`);
    }
  } finally {
    if (manual) {
      refreshBtn.disabled = false;
      refreshBtn.removeAttribute('aria-busy');
    }
  }
}

async function probeAgent(hostId) {
  if (!hostId || inFlightProbes.has(hostId)) return;
  inFlightProbes.add(hostId);
  renderNodes();

  try {
    const res = await fetch(`api/nodes/${encodeURIComponent(hostId)}/install-agent`, {
      method: 'POST',
    });
    if (!res.ok) {
      const errText = (await res.text()).trim();
      throw new Error(errText || `HTTP ${res.status}`);
    }
    const payload = await res.json();
    const probeText = String(payload?.probe || '远端探测完成（无标准输出）');
    probeResults.set(hostId, probeText);
    showToast(`探测成功：${probeText.split('\n')[0]}`);
  } catch (err) {
    const errMsg = err?.message || '探测请求失败';
    probeResults.set(hostId, `探测失败：${errMsg}`);
    showToast(`探测失败：${errMsg}`);
  } finally {
    inFlightProbes.delete(hostId);
    renderNodes();
  }
}

/* ---------- SSE Coalescing & Fallback Polling ---------- */

function flushPendingNodes() {
  coalesceTimer = null;
  if (!pendingNodes) return;
  if (document.visibilityState === 'hidden') return;
  allNodes = pendingNodes;
  pendingNodes = null;
  hasLoadedOnce = true;
  errorBanner.hidden = true;
  renderNodes();
}

function scheduleCoalescedRender(nodes) {
  pendingNodes = nodes;
  if (document.visibilityState === 'hidden') return;
  if (coalesceTimer === null) {
    coalesceTimer = setTimeout(flushPendingNodes, SSE_COALESCE_MS);
  }
}

function startFallbackPolling() {
  if (fallbackPollTimer !== null) return;
  fallbackPollTimer = setInterval(() => {
    if (document.visibilityState !== 'hidden') {
      loadNodes({ manual: false });
    }
  }, FALLBACK_POLL_MS);
}

function stopFallbackPolling() {
  if (fallbackPollTimer !== null) {
    clearInterval(fallbackPollTimer);
    fallbackPollTimer = null;
  }
}

function initEventStream() {
  if (typeof EventSource !== 'function') {
    setSseStatus('fallback');
    startFallbackPolling();
    return;
  }

  const es = new EventSource('api/events/sse');
  es.onopen = () => {
    sseErrorCount = 0;
    setSseStatus('connected');
    stopFallbackPolling();
  };
  es.onerror = () => {
    sseErrorCount += 1;
    if (sseErrorCount >= 3) {
      setSseStatus('fallback');
      startFallbackPolling();
    } else {
      setSseStatus('reconnecting');
    }
  };
  es.addEventListener('metrics', (event) => {
    try {
      const parsed = JSON.parse(event.data);
      if (Array.isArray(parsed)) {
        scheduleCoalescedRender(parsed);
      }
    } catch {
      // Ignore malformed SSE frames
    }
  });
}

/* ---------- Event Wiring ---------- */

function openAgentWizard() {
  closeAllDialogs();
  copyStatusHint.textContent = '';
  updateAgentCommandPreview();
  if (typeof agentDialog.showModal === 'function') {
    agentDialog.showModal();
  }
}

function wireDialogBackdropClose(dialog) {
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) {
      dialog.close();
    }
  });
}

function initEventListeners() {
  refreshBtn.addEventListener('click', () => loadNodes({ manual: true }));
  retryBtn.addEventListener('click', () => loadNodes({ manual: true }));
  openAgentWizardBtn.addEventListener('click', openAgentWizard);

  embeddedMoreBtn.addEventListener('click', () => {
    closeAllDialogs();
    if (typeof moreDialog.showModal === 'function') {
      moreDialog.showModal();
    }
  });

  sheetRefreshBtn.addEventListener('click', () => {
    moreDialog.close();
    loadNodes({ manual: true });
  });

  sheetAgentWizardBtn.addEventListener('click', () => {
    moreDialog.close();
    openAgentWizard();
  });

  closeMoreDialogBtn.addEventListener('click', () => moreDialog.close());
  closeAgentDialogBtn.addEventListener('click', () => agentDialog.close());
  cancelAgentDialogBtn.addEventListener('click', () => agentDialog.close());
  wireDialogBackdropClose(agentDialog);
  wireDialogBackdropClose(moreDialog);

  agentIdInput.addEventListener('input', updateAgentCommandPreview);
  agentIntervalInput.addEventListener('input', updateAgentCommandPreview);

  copyAgentCmdBtn.addEventListener('click', async () => {
    const cmd = buildAgentCommand();
    const ok = await copyTextWithFallback(cmd);
    if (ok) {
      copyStatusHint.textContent = '已复制到剪贴板。';
      showToast('已复制 Agent 接入命令');
    } else {
      copyStatusHint.textContent = '自动复制受限，请手动选中上方命令复制。';
      selectElementText(agentCommandPreview);
      showToast('自动复制受限，请手动复制命令');
    }
  });

  kpiGrid.addEventListener('click', (event) => {
    const btn = event.target.closest('.kpi-card');
    if (!btn) return;
    const filter = btn.dataset.filter || 'all';
    activeStatusFilter = filter;
    for (const card of kpiGrid.querySelectorAll('.kpi-card')) {
      const isCurrent = card.dataset.filter === filter;
      card.classList.toggle('is-active', isCurrent);
      card.setAttribute('aria-pressed', String(isCurrent));
    }
    renderNodes();
  });

  searchInput.addEventListener('input', () => {
    clearSearchBtn.hidden = searchInput.value.length === 0;
    renderNodes();
  });

  clearSearchBtn.addEventListener('click', () => {
    searchInput.value = '';
    clearSearchBtn.hidden = true;
    searchInput.focus();
    renderNodes();
  });

  modeFilter.addEventListener('change', renderNodes);
  sortSelect.addEventListener('change', renderNodes);

  // Event delegation on nodeGrid
  nodeGrid.addEventListener('click', (event) => {
    const target = event.target.closest('[data-action]');
    if (!target) return;
    const action = target.dataset.action;
    if (action === 'open-detail') {
      setViewMode('detail', target.dataset.hostId);
      return;
    }
    if (action === 'probe-agent') {
      probeAgent(target.dataset.hostId);
      return;
    }
    if (action === 'nav-plugin' && isEmbedded) {
      event.preventDefault();
      navigateToPlugin(target.dataset.plugin, target.dataset.remoteHostId);
    }
  });

  detailBackBtn.addEventListener('click', () => setViewMode('list'));
  detailRefreshHistoryBtn.addEventListener('click', () => {
    if (selectedHostId) {
      loadNodeHistory(selectedHostId);
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && pendingNodes) {
      flushPendingNodes();
    }
  });
}

/* ---------- Bootstrap ---------- */

initThemeSync();
initEventListeners();
loadNodes({ manual: false });
initEventStream();
