/* Service Manager UI — Refactored Frontend Module */

const THEME_STORAGE_KEY = 'lwt_theme';
const SSE_COALESCE_MS = 250;
const FALLBACK_POLL_MS = 15000;
const MAX_LOGS_PER_SERVICE = 40;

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

const SERVICE_TYPE_META = Object.freeze({
  http: { label: 'HTTP', placeholder: 'http://127.0.0.1:5272/health', controllable: false },
  'https-tls': { label: 'HTTPS TLS', placeholder: 'example.com:443', controllable: false },
  tcp: { label: 'TCP', placeholder: '127.0.0.1:6379', controllable: false },
  dns: { label: 'DNS', placeholder: 'example.com', controllable: false },
  postgres: { label: 'PostgreSQL', placeholder: '127.0.0.1:5432', controllable: false },
  mysql: { label: 'MySQL', placeholder: '127.0.0.1:3306', controllable: false },
  redis: { label: 'Redis', placeholder: '127.0.0.1:6379', controllable: false },
  systemd: { label: 'Systemd', placeholder: 'nginx.service', controllable: true },
  docker: { label: 'Docker', placeholder: 'linuxwebtool', controllable: true },
});

const LIFECYCLE_ACTIONS = Object.freeze({
  systemd: [
    { key: 'start', label: '启动' },
    { key: 'restart', label: '重启' },
    { key: 'reload', label: '重载' },
    { key: 'stop', label: '停止', danger: true },
  ],
  docker: [
    { key: 'start', label: '启动' },
    { key: 'restart', label: '重启' },
    { key: 'stop', label: '停止', danger: true },
  ],
});

const hostIdFilter = new URLSearchParams(window.location.search).get('hostId') || '';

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
const hostScopeBadge = document.getElementById('hostScopeBadge');
const sseBadge = document.getElementById('sseBadge');
const sseBadgeText = document.getElementById('sseBadgeText');
const sheetSseText = document.getElementById('sheetSseText');
const probeNowBtn = document.getElementById('probeNowBtn');
const probeNowBtnText = document.getElementById('probeNowBtnText');
const openAddDialogBtn = document.getElementById('openAddDialogBtn');
const embeddedAddBtn = document.getElementById('embeddedAddBtn');
const embeddedMoreBtn = document.getElementById('embeddedMoreBtn');

const errorBanner = document.getElementById('errorBanner');
const errorBannerText = document.getElementById('errorBannerText');
const retryBtn = document.getElementById('retryBtn');
const kpiGrid = document.getElementById('kpiGrid');
const kpiAll = document.getElementById('kpiAll');
const kpiHealthy = document.getElementById('kpiHealthy');
const kpiWarn = document.getElementById('kpiWarn');
const kpiDanger = document.getElementById('kpiDanger');
const searchInput = document.getElementById('searchInput');
const clearSearchBtn = document.getElementById('clearSearchBtn');
const typeFilter = document.getElementById('typeFilter');
const sortSelect = document.getElementById('sortSelect');
const serviceGrid = document.getElementById('serviceGrid');

const detailView = document.getElementById('detailView');
const detailBackBtn = document.getElementById('detailBackBtn');
const detailTitle = document.getElementById('detailTitle');
const detailProbeBtn = document.getElementById('detailProbeBtn');
const detailStateBadge = document.getElementById('detailStateBadge');
const detailLatencyText = document.getElementById('detailLatencyText');
const detailMetaLine = document.getElementById('detailMetaLine');
const detailEndpointLine = document.getElementById('detailEndpointLine');
const detailMessageAlert = document.getElementById('detailMessageAlert');
const detailActions = document.getElementById('detailActions');
const detailLifecycleHint = document.getElementById('detailLifecycleHint');
const clearLogBtn = document.getElementById('clearLogBtn');
const detailLogList = document.getElementById('detailLogList');
const detailDiagDetails = document.getElementById('detailDiagDetails');
const detailRawJson = document.getElementById('detailRawJson');

const addServiceDialog = document.getElementById('addServiceDialog');
const addServiceForm = document.getElementById('addServiceForm');
const closeAddDialogBtn = document.getElementById('closeAddDialogBtn');
const cancelAddDialogBtn = document.getElementById('cancelAddDialogBtn');
const svcNameInput = document.getElementById('svcNameInput');
const svcTypeSelect = document.getElementById('svcTypeSelect');
const svcEndpointInput = document.getElementById('svcEndpointInput');
const svcRemoteHostInput = document.getElementById('svcRemoteHostInput');
const svcDependsOnSelect = document.getElementById('svcDependsOnSelect');
const addFormError = document.getElementById('addFormError');
const submitAddServiceBtn = document.getElementById('submitAddServiceBtn');

const confirmDialog = document.getElementById('confirmDialog');
const confirmDialogTitle = document.getElementById('confirmDialogTitle');
const confirmDialogDesc = document.getElementById('confirmDialogDesc');
const confirmTokenRow = document.getElementById('confirmTokenRow');
const confirmTokenInput = document.getElementById('confirmTokenInput');
const confirmDialogError = document.getElementById('confirmDialogError');
const closeConfirmDialogBtn = document.getElementById('closeConfirmDialogBtn');
const cancelConfirmDialogBtn = document.getElementById('cancelConfirmDialogBtn');
const executeConfirmBtn = document.getElementById('executeConfirmBtn');

const moreDialog = document.getElementById('moreDialog');
const closeMoreDialogBtn = document.getElementById('closeMoreDialogBtn');
const sheetProbeNowBtn = document.getElementById('sheetProbeNowBtn');
const sheetAddServiceBtn = document.getElementById('sheetAddServiceBtn');

const toastEl = document.getElementById('toast');

/* ---------- Application State ---------- */

let allServices = [];
let hasLoadedOnce = false;
let activeStatusFilter = 'all';
let selectedServiceId = null;
let loadAbortController = null;
let toastTimer = null;
let pendingServices = null;
let coalesceTimer = null;
let sseErrorCount = 0;
let fallbackPollTimer = null;
let isProbingAll = false;
let isAddingService = false;
let pendingConfirmContext = null;

/** Anti-double-click locks keyed by serviceId or "serviceId:action" */
const inFlightActions = new Set();
/** Keyed DOM registry: serviceId -> CardRefs for zero-focus-loss updates */
const cardRegistry = new Map();
/** Per-service probe & lifecycle execution logs */
const serviceLogs = new Map();
/** Last known probe signature per service to avoid duplicate log spam */
const lastProbeSignature = new Map();

/* ---------- Utilities ---------- */

function getFsmMeta(state) {
  return FSM_META[state] || { label: state || '未知', group: 'other', order: 7 };
}

function getTypeMeta(type) {
  return SERVICE_TYPE_META[type] || { label: type || 'unknown', placeholder: '输入端点地址', controllable: false };
}

function isServiceControllable(svc) {
  const typeMeta = getTypeMeta(svc.type);
  return Boolean(typeMeta.controllable && svc.lwtRemoteHostId);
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

function appendServiceLog(serviceId, kind, body) {
  if (!serviceId) return;
  let list = serviceLogs.get(serviceId);
  if (!list) {
    list = [];
    serviceLogs.set(serviceId, list);
  }
  list.unshift({
    ts: new Date().toLocaleTimeString(),
    kind,
    body: String(body || ''),
  });
  if (list.length > MAX_LOGS_PER_SERVICE) {
    list.length = MAX_LOGS_PER_SERVICE;
  }
  if (selectedServiceId === serviceId) {
    renderDetailLogs(serviceId);
  }
}

function recordProbeSnapshots(items) {
  for (const svc of items) {
    const state = svc.state || 'Initializing';
    const msg = svc.lastMessage || '等待首次探测';
    const sig = `${state}|${msg}`;
    if (lastProbeSignature.get(svc.id) !== sig) {
      lastProbeSignature.set(svc.id, sig);
      appendServiceLog(svc.id, `探活状态 · ${getFsmMeta(state).label}`, `${msg} (${svc.latencyMs || 0}ms)`);
    }
  }
}

function scopeServicesByHost(items) {
  if (!Array.isArray(items)) return [];
  if (!hostIdFilter) return items;
  return items.filter((s) => s.lwtRemoteHostId === hostIdFilter);
}

function closeAllDialogs() {
  if (addServiceDialog.open) addServiceDialog.close();
  if (confirmDialog.open) confirmDialog.close();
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
      // Fall back to relative navigation
    }
  }
  window.location.href = `../${encodeURIComponent(pluginId)}/?hostId=${encodeURIComponent(lwtRemoteHostId)}`;
}

function isServiceBusy(serviceId) {
  for (const key of inFlightActions) {
    if (key === serviceId || key.startsWith(`${serviceId}:`)) {
      return true;
    }
  }
  return false;
}

function setProbeBusy(busy) {
  isProbingAll = busy;
  probeNowBtn.disabled = busy;
  sheetProbeNowBtn.disabled = busy;
  detailProbeBtn.disabled = busy;
  probeNowBtnText.textContent = busy ? '探活中…' : '立即探活';
  if (busy) {
    probeNowBtn.setAttribute('aria-busy', 'true');
  } else {
    probeNowBtn.removeAttribute('aria-busy');
  }
}

/* ---------- Keyed Card Creation & Incremental Update ---------- */

function createCardElement(svc) {
  const card = document.createElement('article');
  card.className = 'service-card';
  card.dataset.serviceId = svc.id;

  const header = document.createElement('div');
  header.className = 'service-card-header';

  const titleBtn = document.createElement('button');
  titleBtn.type = 'button';
  titleBtn.className = 'service-title-btn';
  titleBtn.dataset.action = 'open-detail';
  titleBtn.dataset.serviceId = svc.id;

  const titleSpan = document.createElement('span');
  titleSpan.className = 'service-title';
  titleBtn.appendChild(titleSpan);

  const badge = document.createElement('span');
  badge.className = 'badge';

  header.append(titleBtn, badge);

  const meta = document.createElement('div');
  meta.className = 'service-meta';

  const typePill = document.createElement('span');
  typePill.className = 'type-pill';

  const metaText = document.createElement('span');
  meta.append(typePill, metaText);

  const endpointEl = document.createElement('div');
  endpointEl.className = 'service-endpoint';

  const alertEl = document.createElement('div');
  alertEl.className = 'service-alert';
  alertEl.hidden = true;

  const actions = document.createElement('div');
  actions.className = 'service-actions';

  const detailBtn = document.createElement('button');
  detailBtn.type = 'button';
  detailBtn.className = 'btn btn-ghost btn-sm';
  detailBtn.dataset.action = 'open-detail';
  detailBtn.dataset.serviceId = svc.id;
  detailBtn.textContent = '详情与日志';

  const restartBtn = document.createElement('button');
  restartBtn.type = 'button';
  restartBtn.className = 'btn btn-ghost btn-sm';
  restartBtn.dataset.action = 'lifecycle';
  restartBtn.dataset.lifecycleAction = 'restart';
  restartBtn.dataset.serviceId = svc.id;
  restartBtn.textContent = '重启';

  const stopBtn = document.createElement('button');
  stopBtn.type = 'button';
  stopBtn.className = 'btn btn-ghost btn-sm';
  stopBtn.dataset.action = 'lifecycle';
  stopBtn.dataset.lifecycleAction = 'stop';
  stopBtn.dataset.serviceId = svc.id;
  stopBtn.textContent = '停止';

  const deleteBtn = document.createElement('button');
  deleteBtn.type = 'button';
  deleteBtn.className = 'btn btn-danger-ghost btn-sm';
  deleteBtn.dataset.action = 'delete';
  deleteBtn.dataset.serviceId = svc.id;
  deleteBtn.textContent = '删除';

  actions.append(detailBtn, restartBtn, stopBtn, deleteBtn);
  card.append(header, meta, endpointEl, alertEl, actions);

  const refs = {
    el: card,
    titleSpan,
    badge,
    typePill,
    metaText,
    endpointEl,
    alertEl,
    restartBtn,
    stopBtn,
    deleteBtn,
  };
  updateCardInPlace(refs, svc);
  return refs;
}

function updateCardInPlace(refs, svc) {
  const displayName = svc.name || svc.id || '未命名服务';
  if (refs.titleSpan.textContent !== displayName) {
    refs.titleSpan.textContent = displayName;
  }

  const state = svc.state || 'Initializing';
  const fsm = getFsmMeta(state);
  const badgeClass = `badge state-${state}`;
  if (refs.badge.className !== badgeClass) {
    refs.badge.className = badgeClass;
  }
  if (refs.badge.textContent !== fsm.label) {
    refs.badge.textContent = fsm.label;
  }
  refs.badge.title = state;

  const typeMeta = getTypeMeta(svc.type);
  if (refs.typePill.textContent !== typeMeta.label) {
    refs.typePill.textContent = typeMeta.label;
  }

  const latencyVal = Number.isFinite(Number(svc.latencyMs)) ? Number(svc.latencyMs) : 0;
  const hostSuffix = svc.lwtRemoteHostId ? ` · 主机 ${svc.lwtRemoteHostId}` : '';
  const depSuffix = svc.dependsOn ? ` · 依赖 ${svc.dependsOn}` : '';
  const summary = `延迟 ${latencyVal}ms${hostSuffix}${depSuffix}`;
  if (refs.metaText.textContent !== summary) {
    refs.metaText.textContent = summary;
  }

  const ep = svc.endpoint || '-';
  if (refs.endpointEl.textContent !== ep) {
    refs.endpointEl.textContent = ep;
  }

  const msg = String(svc.lastMessage || '').trim();
  const isErrState = fsm.group === 'danger' || fsm.group === 'warn';
  if (msg && isErrState) {
    refs.alertEl.hidden = false;
    if (refs.alertEl.textContent !== msg) {
      refs.alertEl.textContent = msg;
    }
  } else {
    refs.alertEl.hidden = true;
  }

  const controllable = isServiceControllable(svc);
  refs.restartBtn.hidden = !controllable;
  refs.stopBtn.hidden = !controllable;

  const busy = isServiceBusy(svc.id);
  refs.restartBtn.disabled = busy;
  refs.stopBtn.disabled = busy;
  refs.deleteBtn.disabled = busy;
  refs.restartBtn.textContent = inFlightActions.has(`${svc.id}:restart`) ? '重启中…' : '重启';
  refs.stopBtn.textContent = inFlightActions.has(`${svc.id}:stop`) ? '停止中…' : '停止';
  refs.deleteBtn.textContent = inFlightActions.has(`${svc.id}:delete`) ? '删除中…' : '删除';

  refs.el.classList.toggle('is-selected', selectedServiceId === svc.id);
}

/* ---------- Filter, Sort & Render ---------- */

function getFilteredAndSortedServices() {
  const q = searchInput.value.trim().toLowerCase();
  const typeVal = typeFilter.value;
  const sortBy = sortSelect.value;

  const filtered = allServices.filter((s) => {
    const stateGroup = getFsmMeta(s.state || 'Initializing').group;
    if (activeStatusFilter !== 'all' && stateGroup !== activeStatusFilter) {
      return false;
    }
    if (typeVal !== 'all' && (s.type || '') !== typeVal) {
      return false;
    }
    if (q) {
      const hay = `${s.name || ''} ${s.id || ''} ${s.type || ''} ${s.endpoint || ''} ${s.lwtRemoteHostId || ''} ${s.state || ''} ${s.lastMessage || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  filtered.sort((a, b) => {
    if (sortBy === 'latency') return (Number(b.latencyMs) || 0) - (Number(a.latencyMs) || 0);
    if (sortBy === 'name') return String(a.name || a.id).localeCompare(String(b.name || b.id));
    if (sortBy === 'type') {
      const typeDiff = String(a.type || '').localeCompare(String(b.type || ''));
      if (typeDiff !== 0) return typeDiff;
      return String(a.name || a.id).localeCompare(String(b.name || b.id));
    }
    const orderDiff = getFsmMeta(a.state).order - getFsmMeta(b.state).order;
    if (orderDiff !== 0) return orderDiff;
    return String(a.name || a.id).localeCompare(String(b.name || b.id));
  });

  return filtered;
}

function updateKpiCounts() {
  let healthyCount = 0;
  let warnCount = 0;
  let dangerCount = 0;
  for (const s of allServices) {
    const group = getFsmMeta(s.state || 'Initializing').group;
    if (group === 'healthy') healthyCount += 1;
    else if (group === 'warn') warnCount += 1;
    else if (group === 'danger') dangerCount += 1;
  }
  kpiAll.textContent = String(allServices.length);
  kpiHealthy.textContent = String(healthyCount);
  kpiWarn.textContent = String(warnCount);
  kpiDanger.textContent = String(dangerCount);
}

function renderServices() {
  updateKpiCounts();

  if (!hasLoadedOnce && allServices.length === 0) {
    return;
  }

  const items = getFilteredAndSortedServices();
  if (items.length === 0) {
    while (serviceGrid.firstChild) {
      serviceGrid.removeChild(serviceGrid.firstChild);
    }
    const empty = document.createElement('div');
    empty.className = 'state-card';
    empty.textContent = allServices.length === 0
      ? '暂无纳管服务，可点击「添加服务」注册 HTTP / 数据库 / Systemd / Docker 探活目标。'
      : '没有符合当前筛选条件的服务。';
    serviceGrid.appendChild(empty);
    if (selectedServiceId) {
      renderDetailView();
    }
    return;
  }

  const placeholders = serviceGrid.querySelectorAll(':scope > .state-card');
  placeholders.forEach((el) => el.remove());

  const desiredIds = new Set(items.map((s) => s.id));
  for (const child of Array.from(serviceGrid.children)) {
    const id = child.dataset?.serviceId;
    if (!id || !desiredIds.has(id)) {
      child.remove();
    }
  }

  items.forEach((svc, index) => {
    let refs = cardRegistry.get(svc.id);
    if (!refs) {
      refs = createCardElement(svc);
      cardRegistry.set(svc.id, refs);
    } else {
      updateCardInPlace(refs, svc);
    }
    const currentAtIdx = serviceGrid.children[index];
    if (currentAtIdx !== refs.el) {
      serviceGrid.insertBefore(refs.el, currentAtIdx || null);
    }
  });

  const allIds = new Set(allServices.map((s) => s.id));
  for (const id of cardRegistry.keys()) {
    if (!allIds.has(id)) {
      cardRegistry.delete(id);
    }
  }

  if (selectedServiceId) {
    renderDetailView();
  }
}

/* ---------- Detail View & Logs ---------- */

function setViewMode(mode, serviceId = null) {
  closeAllDialogs();
  if (mode === 'detail' && serviceId) {
    selectedServiceId = serviceId;
    appMain.dataset.mode = 'detail';
    detailView.hidden = false;
    detailDiagDetails.open = false;
    renderServices();
    renderDetailView();
  } else {
    selectedServiceId = null;
    appMain.dataset.mode = 'list';
    detailView.hidden = true;
    renderServices();
  }
}

function renderDetailLogs(serviceId) {
  detailLogList.textContent = '';
  const entries = serviceLogs.get(serviceId) || [];
  if (entries.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'log-empty';
    empty.textContent = '暂无探测或操作日志。';
    detailLogList.appendChild(empty);
    return;
  }

  for (const entry of entries) {
    const item = document.createElement('div');
    item.className = 'log-entry';

    const head = document.createElement('div');
    head.className = 'log-entry-head';

    const kindSpan = document.createElement('span');
    kindSpan.textContent = entry.kind;

    const tsSpan = document.createElement('span');
    tsSpan.textContent = entry.ts;

    head.append(kindSpan, tsSpan);

    const bodyPre = document.createElement('pre');
    bodyPre.className = 'log-entry-body';
    bodyPre.textContent = entry.body;

    item.append(head, bodyPre);
    detailLogList.appendChild(item);
  }
}

function renderDetailView() {
  const svc = allServices.find((s) => s.id === selectedServiceId);
  if (!svc) {
    detailTitle.textContent = selectedServiceId || '服务已移除';
    detailStateBadge.className = 'badge';
    detailStateBadge.textContent = '已移除';
    detailActions.textContent = '';
    return;
  }

  detailTitle.textContent = svc.name || svc.id;
  const state = svc.state || 'Initializing';
  const fsm = getFsmMeta(state);
  detailStateBadge.className = `badge state-${state}`;
  detailStateBadge.textContent = `${fsm.label} (${state})`;

  detailLatencyText.textContent = `延迟 ${Number(svc.latencyMs) || 0} ms`;
  const typeMeta = getTypeMeta(svc.type);
  const metaParts = [`ID: ${svc.id}`, `协议: ${typeMeta.label}`];
  if (svc.lwtRemoteHostId) metaParts.push(`主机: ${svc.lwtRemoteHostId}`);
  if (svc.dependsOn) metaParts.push(`依赖: ${svc.dependsOn}`);
  detailMetaLine.textContent = metaParts.join(' · ');

  detailEndpointLine.textContent = svc.endpoint || '-';

  const msg = String(svc.lastMessage || '').trim();
  if (msg) {
    detailMessageAlert.textContent = `最近探测消息：${msg}`;
    detailMessageAlert.hidden = false;
  } else {
    detailMessageAlert.hidden = true;
  }

  // Lifecycle & management actions with anti-double-click locks
  detailActions.textContent = '';
  const busy = isServiceBusy(svc.id);
  const controllable = isServiceControllable(svc);

  if (controllable) {
    detailLifecycleHint.hidden = true;
    const actions = LIFECYCLE_ACTIONS[svc.type] || [];
    for (const act of actions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = act.danger ? 'btn btn-danger-ghost' : 'btn btn-ghost';
      btn.disabled = busy;
      btn.textContent = inFlightActions.has(`${svc.id}:${act.key}`) ? `${act.label}中…` : act.label;
      btn.addEventListener('click', () => triggerLifecycleAction(svc, act.key, act.label));
      detailActions.appendChild(btn);
    }
  } else {
    detailLifecycleHint.textContent = svc.type === 'systemd' || svc.type === 'docker'
      ? '该服务未绑定远端主机 ID（lwtRemoteHostId），仅支持状态探测，不可远程启停。'
      : '网络协议探活目标不支持远程启停，仅支持状态监测与立即探活。';
    detailLifecycleHint.hidden = false;
  }

  if (svc.lwtRemoteHostId) {
    const probeLink = document.createElement('a');
    probeLink.className = 'btn btn-ghost';
    probeLink.href = `../server-probe/?hostId=${encodeURIComponent(svc.lwtRemoteHostId)}`;
    probeLink.textContent = '查看关联主机';
    probeLink.addEventListener('click', (e) => {
      if (isEmbedded) {
        e.preventDefault();
        navigateToPlugin('server-probe', svc.lwtRemoteHostId);
      }
    });
    detailActions.appendChild(probeLink);
  }

  const delBtn = document.createElement('button');
  delBtn.type = 'button';
  delBtn.className = 'btn btn-danger-ghost';
  delBtn.disabled = busy;
  delBtn.textContent = inFlightActions.has(`${svc.id}:delete`) ? '删除中…' : '删除服务';
  delBtn.addEventListener('click', () => openDeleteConfirmDialog(svc));
  detailActions.appendChild(delBtn);

  renderDetailLogs(svc.id);
  detailRawJson.textContent = JSON.stringify(svc, null, 2);
}

/* ---------- Network Operations ---------- */

async function loadServices({ manual = false } = {}) {
  if (loadAbortController) {
    loadAbortController.abort();
  }
  loadAbortController = new AbortController();

  try {
    const query = hostIdFilter ? `?hostId=${encodeURIComponent(hostIdFilter)}` : '';
    const res = await fetch(`api/services${query}`, { signal: loadAbortController.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText || ''}`.trim());
    }
    const data = await res.json();
    allServices = scopeServicesByHost(data);
    hasLoadedOnce = true;
    errorBanner.hidden = true;
    recordProbeSnapshots(allServices);
    renderServices();
    if (manual) {
      showToast('已刷新服务状态');
    }
  } catch (err) {
    if (err?.name === 'AbortError') return;
    errorBannerText.textContent = `服务列表加载失败（${err?.message || '网络不可达'}），请稍后重试。`;
    errorBanner.hidden = false;
    if (!hasLoadedOnce) {
      hasLoadedOnce = true;
      renderServices();
    }
    if (manual) {
      showToast(`刷新失败：${err?.message || '网络异常'}`);
    }
  }
}

async function probeAllNow() {
  if (isProbingAll) return;
  setProbeBusy(true);
  try {
    const query = hostIdFilter ? `?hostId=${encodeURIComponent(hostIdFilter)}` : '';
    const res = await fetch(`api/services/probe-now${query}`, { method: 'POST' });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();
    allServices = scopeServicesByHost(data);
    hasLoadedOnce = true;
    errorBanner.hidden = true;
    recordProbeSnapshots(allServices);
    renderServices();
    showToast('全量探活完成');
  } catch (err) {
    showToast(`全量探活失败：${err?.message || '网络异常'}`);
  } finally {
    setProbeBusy(false);
  }
}

async function submitAddService(event) {
  event.preventDefault();
  if (isAddingService) return;

  const name = svcNameInput.value.trim();
  const type = svcTypeSelect.value;
  const endpoint = svcEndpointInput.value.trim();
  const remoteHost = svcRemoteHostInput.value.trim();
  const dependsOn = svcDependsOnSelect.value;

  if (!name || !endpoint) {
    addFormError.textContent = '请填写服务名称和目标端点。';
    addFormError.hidden = false;
    return;
  }

  if ((type === 'systemd' || type === 'docker') && !remoteHost) {
    addFormError.textContent = 'Systemd 与 Docker 类型需要填写关联远端主机 ID。';
    addFormError.hidden = false;
    return;
  }

  addFormError.hidden = true;
  isAddingService = true;
  submitAddServiceBtn.disabled = true;
  submitAddServiceBtn.textContent = '添加中…';

  const payload = {
    id: `svc-${Date.now()}`,
    name,
    type,
    endpoint,
    lwtRemoteHostId: remoteHost || hostIdFilter || '',
    dependsOn: dependsOn || '',
  };

  try {
    const res = await fetch('api/services', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const errText = (await res.text()).trim();
      throw new Error(errText || `HTTP ${res.status}`);
    }
    addServiceDialog.close();
    svcNameInput.value = '';
    svcEndpointInput.value = '';
    showToast('已添加服务，正在首次探活…');
    await loadServices({ manual: false });
  } catch (err) {
    addFormError.textContent = `添加失败：${err?.message || '网络异常'}`;
    addFormError.hidden = false;
  } finally {
    isAddingService = false;
    submitAddServiceBtn.disabled = false;
    submitAddServiceBtn.textContent = '确认添加';
  }
}

async function executeDeleteService(svc) {
  const lockKey = `${svc.id}:delete`;
  if (inFlightActions.has(lockKey)) return;
  inFlightActions.add(lockKey);
  renderServices();

  try {
    const res = await fetch(`api/services/${encodeURIComponent(svc.id)}`, { method: 'DELETE' });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    if (selectedServiceId === svc.id) {
      setViewMode('list');
    }
    serviceLogs.delete(svc.id);
    lastProbeSignature.delete(svc.id);
    showToast(`已删除服务「${svc.name || svc.id}」`);
    await loadServices({ manual: false });
  } catch (err) {
    showToast(`删除失败：${err?.message || '网络异常'}`);
  } finally {
    inFlightActions.delete(lockKey);
    renderServices();
  }
}

async function triggerLifecycleAction(svc, actionKey, actionLabel) {
  const lockKey = `${svc.id}:${actionKey}`;
  if (inFlightActions.has(lockKey)) return;
  inFlightActions.add(lockKey);
  renderServices();

  try {
    const res = await fetch(`api/services/${encodeURIComponent(svc.id)}/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: actionKey, confirmToken: '' }),
    });
    if (!res.ok) {
      const errText = (await res.text()).trim();
      throw new Error(errText || `HTTP ${res.status}`);
    }
    const payload = await res.json();
    if (payload?.requiresConfirm) {
      const autoToken = payload.confirm?.confirmToken || payload.confirm?.token || '';
      openLifecycleConfirmDialog(svc, actionKey, actionLabel, autoToken, payload.confirm);
      return;
    }
    const output = formatExecOutput(payload);
    appendServiceLog(svc.id, `操作 · ${actionLabel}`, output);
    showToast(`${actionLabel}指令已执行`);
    await loadServices({ manual: false });
  } catch (err) {
    const msg = err?.message || '请求失败';
    appendServiceLog(svc.id, `操作失败 · ${actionLabel}`, msg);
    showToast(`${actionLabel}失败：${msg}`);
  } finally {
    inFlightActions.delete(lockKey);
    renderServices();
  }
}

async function executeConfirmedLifecycle(ctx, confirmToken) {
  const { svc, actionKey, actionLabel } = ctx;
  const lockKey = `${svc.id}:${actionKey}`;
  if (inFlightActions.has(lockKey)) return;
  inFlightActions.add(lockKey);
  executeConfirmBtn.disabled = true;
  executeConfirmBtn.textContent = '执行中…';
  renderServices();

  try {
    const res = await fetch(`api/services/${encodeURIComponent(svc.id)}/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: actionKey, confirmToken }),
    });
    if (!res.ok) {
      const errText = (await res.text()).trim();
      throw new Error(errText || `HTTP ${res.status}`);
    }
    const payload = await res.json();
    const output = formatExecOutput(payload);
    appendServiceLog(svc.id, `高危操作 · ${actionLabel}`, output);
    confirmDialog.close();
    showToast(`${actionLabel}成功`);
    await loadServices({ manual: false });
  } catch (err) {
    const msg = err?.message || '确认执行失败';
    confirmDialogError.textContent = msg;
    confirmDialogError.hidden = false;
    appendServiceLog(svc.id, `高危操作失败 · ${actionLabel}`, msg);
  } finally {
    inFlightActions.delete(lockKey);
    executeConfirmBtn.disabled = false;
    executeConfirmBtn.textContent = '确认执行';
    renderServices();
  }
}

function formatExecOutput(payload) {
  if (!payload || typeof payload !== 'object') return '执行完成';
  const lines = [];
  if (payload.exitCode !== undefined) lines.push(`ExitCode: ${payload.exitCode}`);
  if (payload.stdOut) lines.push(`StdOut:\n${String(payload.stdOut).trim()}`);
  if (payload.stdErr) lines.push(`StdErr:\n${String(payload.stdErr).trim()}`);
  return lines.length > 0 ? lines.join('\n') : JSON.stringify(payload, null, 2);
}

/* ---------- Dialogs ---------- */

function openAddServiceDialog() {
  closeAllDialogs();
  addFormError.hidden = true;
  svcRemoteHostInput.value = hostIdFilter || svcRemoteHostInput.value;
  updateEndpointPlaceholder();

  // Populate upstream dependency options cleanly
  svcDependsOnSelect.textContent = '';
  const noneOpt = document.createElement('option');
  noneOpt.value = '';
  noneOpt.textContent = '无上游依赖';
  svcDependsOnSelect.appendChild(noneOpt);
  for (const s of allServices) {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = `${s.name || s.id} (${s.type})`;
    svcDependsOnSelect.appendChild(opt);
  }

  if (typeof addServiceDialog.showModal === 'function') {
    addServiceDialog.showModal();
  }
}

function openDeleteConfirmDialog(svc) {
  closeAllDialogs();
  pendingConfirmContext = { kind: 'delete', svc };
  confirmDialogTitle.textContent = '确认删除服务';
  confirmDialogDesc.textContent = `确定要移除服务「${svc.name || svc.id}」(${svc.endpoint}) 吗？此操作不可撤销。`;
  confirmTokenRow.hidden = true;
  confirmTokenInput.value = '';
  confirmDialogError.hidden = true;
  executeConfirmBtn.textContent = '确认删除';
  if (typeof confirmDialog.showModal === 'function') {
    confirmDialog.showModal();
  }
}

function openLifecycleConfirmDialog(svc, actionKey, actionLabel, autoToken, confirmMeta) {
  closeAllDialogs();
  pendingConfirmContext = { kind: 'lifecycle', svc, actionKey, actionLabel };
  confirmDialogTitle.textContent = `高危操作二次确认：${actionLabel}`;
  const summary = confirmMeta?.summary || `${actionLabel} ${svc.endpoint} @ ${svc.lwtRemoteHostId}`;
  confirmDialogDesc.textContent = `即将对受控服务执行：${summary}。请核对确认令牌后继续。`;
  confirmTokenRow.hidden = false;
  confirmTokenInput.value = autoToken || '';
  confirmDialogError.hidden = true;
  executeConfirmBtn.textContent = `确认${actionLabel}`;
  if (typeof confirmDialog.showModal === 'function') {
    confirmDialog.showModal();
  }
}

function updateEndpointPlaceholder() {
  const meta = getTypeMeta(svcTypeSelect.value);
  svcEndpointInput.placeholder = `如：${meta.placeholder}`;
}

function wireDialogBackdropClose(dialog) {
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) {
      dialog.close();
    }
  });
}

/* ---------- SSE Coalescing & Fallback Polling ---------- */

function flushPendingServices() {
  coalesceTimer = null;
  if (!pendingServices) return;
  if (document.visibilityState === 'hidden') return;
  allServices = scopeServicesByHost(pendingServices);
  pendingServices = null;
  hasLoadedOnce = true;
  errorBanner.hidden = true;
  recordProbeSnapshots(allServices);
  renderServices();
}

function scheduleCoalescedRender(items) {
  pendingServices = items;
  if (document.visibilityState === 'hidden') return;
  if (coalesceTimer === null) {
    coalesceTimer = setTimeout(flushPendingServices, SSE_COALESCE_MS);
  }
}

function startFallbackPolling() {
  if (fallbackPollTimer !== null) return;
  fallbackPollTimer = setInterval(() => {
    if (document.visibilityState !== 'hidden') {
      loadServices({ manual: false });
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
  es.addEventListener('services', (event) => {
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

function initEventListeners() {
  if (hostIdFilter) {
    hostScopeBadge.textContent = `主机: ${hostIdFilter}`;
    hostScopeBadge.hidden = false;
  }

  probeNowBtn.addEventListener('click', probeAllNow);
  detailProbeBtn.addEventListener('click', probeAllNow);
  retryBtn.addEventListener('click', () => loadServices({ manual: true }));
  openAddDialogBtn.addEventListener('click', openAddServiceDialog);
  embeddedAddBtn.addEventListener('click', openAddServiceDialog);

  embeddedMoreBtn.addEventListener('click', () => {
    closeAllDialogs();
    if (typeof moreDialog.showModal === 'function') {
      moreDialog.showModal();
    }
  });

  sheetProbeNowBtn.addEventListener('click', () => {
    moreDialog.close();
    probeAllNow();
  });

  sheetAddServiceBtn.addEventListener('click', () => {
    moreDialog.close();
    openAddServiceDialog();
  });

  closeMoreDialogBtn.addEventListener('click', () => moreDialog.close());
  closeAddDialogBtn.addEventListener('click', () => addServiceDialog.close());
  cancelAddDialogBtn.addEventListener('click', () => addServiceDialog.close());
  closeConfirmDialogBtn.addEventListener('click', () => confirmDialog.close());
  cancelConfirmDialogBtn.addEventListener('click', () => confirmDialog.close());

  wireDialogBackdropClose(addServiceDialog);
  wireDialogBackdropClose(confirmDialog);
  wireDialogBackdropClose(moreDialog);

  svcTypeSelect.addEventListener('change', updateEndpointPlaceholder);
  addServiceForm.addEventListener('submit', submitAddService);

  executeConfirmBtn.addEventListener('click', async () => {
    if (!pendingConfirmContext) return;
    if (pendingConfirmContext.kind === 'delete') {
      const target = pendingConfirmContext.svc;
      confirmDialog.close();
      await executeDeleteService(target);
      return;
    }
    if (pendingConfirmContext.kind === 'lifecycle') {
      const token = confirmTokenInput.value.trim();
      if (!token) {
        confirmDialogError.textContent = '请输入高危操作确认令牌。';
        confirmDialogError.hidden = false;
        return;
      }
      confirmDialogError.hidden = true;
      await executeConfirmedLifecycle(pendingConfirmContext, token);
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
    renderServices();
  });

  searchInput.addEventListener('input', () => {
    clearSearchBtn.hidden = searchInput.value.length === 0;
    renderServices();
  });

  clearSearchBtn.addEventListener('click', () => {
    searchInput.value = '';
    clearSearchBtn.hidden = true;
    searchInput.focus();
    renderServices();
  });

  typeFilter.addEventListener('change', renderServices);
  sortSelect.addEventListener('change', renderServices);

  // Event delegation on serviceGrid
  serviceGrid.addEventListener('click', (event) => {
    const target = event.target.closest('[data-action]');
    if (!target) return;
    const action = target.dataset.action;
    const serviceId = target.dataset.serviceId;
    const svc = allServices.find((s) => s.id === serviceId);
    if (!svc) return;

    if (action === 'open-detail') {
      setViewMode('detail', svc.id);
      return;
    }
    if (action === 'delete') {
      openDeleteConfirmDialog(svc);
      return;
    }
    if (action === 'lifecycle') {
      const lifecycleAction = target.dataset.lifecycleAction;
      const label = lifecycleAction === 'stop' ? '停止' : '重启';
      triggerLifecycleAction(svc, lifecycleAction, label);
    }
  });

  detailBackBtn.addEventListener('click', () => setViewMode('list'));
  clearLogBtn.addEventListener('click', () => {
    if (!selectedServiceId) return;
    serviceLogs.set(selectedServiceId, []);
    renderDetailLogs(selectedServiceId);
    showToast('已清空当前服务日志');
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && pendingServices) {
      flushPendingServices();
    }
  });
}

/* ---------- Bootstrap ---------- */

initThemeSync();
initEventListeners();
loadServices({ manual: false });
initEventStream();
