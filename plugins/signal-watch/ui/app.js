// Signal Watch Webview Console (Pure Native ESM, relative API paths, zero alert/confirm/prompt)

const POLL_BASE_MS = 1500;
const POLL_MAX_MS = 12000;
const WRITE_TIMEOUT_MS = 15000;

const state = {
  activeView: 'trends',
  activeRunId: null,
  pollTimer: null,
  pollInFlight: false,
  pollAttempt: 0,
  gatewayRecovery: false,
  pendingDeleteSourceId: null,
  pendingDeleteTopicId: null,
};

function escapeHTML(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function showToast(msg, level = 'info') {
  const host = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = `toast ${level}`;
  el.textContent = msg;
  host.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

function formatBytes(n) {
  const v = Number(n || 0);
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KiB`;
  return `${(v / (1024 * 1024)).toFixed(2)} MiB`;
}

function makeRequestId() {
  return `req-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

// Exponential backoff: base=1500ms, 2x growth, cap=12000ms, +/-20% jitter
function pollBackoffDelay(attempt) {
  const exp = Math.min(POLL_MAX_MS, POLL_BASE_MS * Math.pow(2, attempt));
  const jitter = 0.8 + Math.random() * 0.4;
  return Math.round(exp * jitter);
}

function resetBackoff() {
  state.pollAttempt = 0;
}

async function apiGet(relPath) {
  const resp = await fetch(`./api/${relPath}`, { credentials: 'same-origin' });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.error || `HTTP ${resp.status}`);
  }
  return data;
}

async function apiWrite(relPath, method, payload = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WRITE_TIMEOUT_MS);
  const reqId = payload.requestId || makeRequestId();
  const body = method === 'DELETE' ? undefined : JSON.stringify({ ...payload, requestId: reqId });
  try {
    const resp = await fetch(`./api/${relPath}`, {
      method,
      credentials: 'same-origin',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body,
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (resp.status === 502 || resp.status === 503 || resp.status === 504) {
      enterGatewayRecovery(`网关返回 ${resp.status}，正在对账服务端任务状态...`);
      return { recovered: true, status: resp.status };
    }
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.error || `HTTP ${resp.status}`);
    }
    return data;
  } catch (err) {
    clearTimeout(timer);
    if (err.name === 'AbortError' || err instanceof TypeError) {
      enterGatewayRecovery('请求超时或网络抖动，已切换服务端状态对账恢复...');
      return { recovered: true };
    }
    throw err;
  }
}

function enterGatewayRecovery(message) {
  state.gatewayRecovery = true;
  const banner = document.getElementById('recovery-banner');
  banner.textContent = message;
  banner.classList.remove('hidden');
  resetBackoff();
  scheduleRunPoll();
}

function clearGatewayRecovery() {
  state.gatewayRecovery = false;
  document.getElementById('recovery-banner').classList.add('hidden');
}

// setTimeout recursive polling with inFlight guard (no setInterval)
function scheduleRunPoll(runId) {
  if (runId) {
    state.activeRunId = runId;
    resetBackoff();
  }
  if (state.pollTimer) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
  const delay = pollBackoffDelay(state.pollAttempt);
  state.pollTimer = setTimeout(runPollStep, delay);
}

async function runPollStep() {
  if (state.pollInFlight) return;
  state.pollInFlight = true;
  try {
    if (state.activeRunId) {
      const rec = await apiGet(`runs/${encodeURIComponent(state.activeRunId)}`);
      clearGatewayRecovery();
      resetBackoff();
      if (rec.state === 'succeeded' || rec.state === 'failed' || rec.state === 'interrupted') {
        showToast(`任务 ${rec.runId} ${rec.state}: ${rec.message || ''}`, rec.state === 'succeeded' ? 'ok' : 'warn');
        state.activeRunId = null;
        await refreshAll();
        return;
      }
      scheduleRunPoll();
    } else if (state.gatewayRecovery) {
      await apiGet('stats');
      clearGatewayRecovery();
      showToast('服务端状态对账已恢复', 'ok');
      await refreshAll();
    }
  } catch {
    state.pollAttempt = Math.min(state.pollAttempt + 1, 6);
    if (state.activeRunId || state.gatewayRecovery) {
      scheduleRunPoll();
    }
  } finally {
    state.pollInFlight = false;
  }
}

// --- Data Loaders ---

async function loadStats() {
  try {
    const s = await apiGet('stats');
    document.getElementById('stat-items').textContent = String(s.totalItems ?? 0);
    document.getElementById('stat-clusters').textContent = String(s.totalClusters ?? 0);
    document.getElementById('stat-dedup').textContent = `${Math.round((s.dedupRatio || 0) * 100)}%`;
    const covPct = Math.round((s.coverageRatio ?? 1) * 100);
    document.getElementById('stat-coverage').textContent = `${covPct}%`;
    document.getElementById('stat-disk').textContent = formatBytes(s.archiveBytes);

    const covBanner = document.getElementById('coverage-banner');
    if ((s.coverageRatio ?? 1) < 0.7) {
      covBanner.textContent = `⚠ 当前信源覆盖率仅 ${covPct}% (< 70%)，已自动启用 partial_coverage 保护并抑制“热度骤降”误报。`;
      covBanner.classList.remove('hidden');
    } else {
      covBanner.classList.add('hidden');
    }
  } catch {
    // Non-blocking
  }
}

async function loadTrends() {
  const win = document.getElementById('trend-window').value;
  const cat = document.getElementById('trend-category').value.trim();
  const q = new URLSearchParams({ window: win });
  if (cat) q.set('category', cat);
  const grid = document.getElementById('trends-grid');
  try {
    const data = await apiGet(`trends?${q.toString()}`);
    const list = data.trends || [];
    if (list.length === 0) {
      grid.innerHTML = '<div class="muted">暂无启用的风向话题，请在「话题与通知审计」页新增追踪话题。</div>';
      return;
    }
    grid.innerHTML = list.map((t) => {
      const fsmClass = t.fsmState === 'Alerting' ? 'badge-err' : (t.fsmState === 'Candidate' ? 'badge-warn' : 'badge-ok');
      const confClass = t.confidence === 'high' ? 'badge-ok' : (t.confidence === 'medium' ? 'badge-warn' : 'badge-muted');
      const covNote = t.partialCoverage ? '<span class="badge badge-warn">覆盖率不足降级</span>' : '';
      return `
        <article class="card">
          <div class="card-head">
            <span class="card-title">${escapeHTML(t.topicName)}</span>
            <div>
              <span class="badge ${fsmClass}">${escapeHTML(t.fsmState || 'Normal')}</span>
              <span class="badge ${confClass}">置信度: ${escapeHTML(t.confidence)}</span>
              ${covNote}
            </div>
          </div>
          <div class="metrics-row">
            <span>动量 Mt: <strong>${escapeHTML(t.momentum)}</strong></span>
            <span>突增 Zt: <strong>${escapeHTML(t.burstScore)}</strong></span>
            <span>共振 Rt: <strong>${escapeHTML(t.resonance)}</strong> (${escapeHTML(t.familiesHit)}/${escapeHTML(t.familiesTotal)})</span>
          </div>
          <div class="metrics-row">
            <span>有效声量 Vt: <strong>${escapeHTML(t.effectiveVolume)}</strong></span>
            <span>簇/原始: <strong>${escapeHTML(t.clusterCount)}/${escapeHTML(t.rawCount)}</strong></span>
            <span>收缩情绪 St: <strong>${escapeHTML(t.sentimentShrunk)}</strong></span>
          </div>
          <div class="muted">覆盖率 ${Math.round((t.coverageRatio || 0) * 100)}% · 情绪模式 ${escapeHTML(t.sentimentMethod)} · ${escapeHTML(t.timezone)}</div>
        </article>`;
    }).join('');
  } catch (err) {
    grid.innerHTML = `<div class="muted">加载失败：${escapeHTML(err.message)}</div>`;
  }
}

async function loadSources() {
  const grid = document.getElementById('sources-grid');
  try {
    const data = await apiGet('sources');
    const list = data.sources || [];
    if (list.length === 0) {
      grid.innerHTML = '<div class="muted">尚未配置信源，点击右上角「+ 新增信源」开始采集。</div>';
      return;
    }
    grid.innerHTML = list.map((s) => {
      const st = s.healthState || 'Initializing';
      const badgeCls = st === 'Healthy' ? 'badge-ok' : (st === 'Unhealthy' || st === 'CircuitOpen' ? 'badge-err' : 'badge-warn');
      const delLabel = state.pendingDeleteSourceId === s.id ? '确认删除' : '删除';
      return `
        <article class="card">
          <div class="card-head">
            <span class="card-title">${escapeHTML(s.name)}</span>
            <span class="badge ${badgeCls}">${escapeHTML(st)}</span>
          </div>
          <div class="muted">ID: ${escapeHTML(s.id)} · 分类: ${escapeHTML(s.category)} · 族: ${escapeHTML(s.sourceFamily)}</div>
          <div class="metrics-row">
            <span>适配器: <strong>${escapeHTML(s.adapterType)}</strong></span>
            <span>正文: <strong>${escapeHTML(s.contentMode)}</strong></span>
            <span>代理: <strong>${escapeHTML(s.network?.proxyMode || 'direct')}</strong></span>
          </div>
          <div class="muted">${s.lastMessage ? escapeHTML(s.lastMessage) : '待采集'}</div>
          <div class="controls-row">
            <button class="btn btn-secondary" data-action="test-source" data-id="${escapeHTML(s.id)}">试抓5条</button>
            <button class="btn btn-primary" data-action="run-source" data-id="${escapeHTML(s.id)}">采集</button>
            <button class="btn btn-danger" data-action="delete-source" data-id="${escapeHTML(s.id)}">${delLabel}</button>
          </div>
        </article>`;
    }).join('');
  } catch (err) {
    grid.innerHTML = `<div class="muted">加载信源失败：${escapeHTML(err.message)}</div>`;
  }
}

async function loadArchivesTree() {
  const treeEl = document.getElementById('archive-tree');
  try {
    const data = await apiGet('archives/tree');
    const cats = data.tree || [];
    if (cats.length === 0) {
      treeEl.innerHTML = '<div class="muted">暂无本地归档目录</div>';
      return;
    }
    treeEl.innerHTML = cats.map((c) => `
      <div class="tree-cat">
        <div class="tree-cat-title">${escapeHTML(c.category)}</div>
        ${(c.days || []).map((d) => `
          <button class="tree-day-btn" data-action="open-digest" data-cat="${escapeHTML(c.category)}" data-date="${escapeHTML(d.date)}">
            <span>${escapeHTML(d.date)}</span>
            <span class="muted">${escapeHTML(d.itemCount)}条</span>
          </button>`).join('')}
      </div>`).join('');
  } catch (err) {
    treeEl.innerHTML = `<div class="muted">加载目录树失败：${escapeHTML(err.message)}</div>`;
  }
}

async function searchItems() {
  const q = document.getElementById('search-q').value.trim();
  const cat = document.getElementById('search-cat').value.trim();
  const dedupMode = document.getElementById('search-dedup').value;
  const params = new URLSearchParams({ dedupMode, limit: '30' });
  if (q) params.set('q', q);
  if (cat) params.set('category', cat);
  const listEl = document.getElementById('items-list');
  try {
    const data = await apiGet(`items?${params.toString()}`);
    const items = data.items || [];
    if (items.length === 0) {
      listEl.innerHTML = '<div class="muted">未检索到匹配的归档条目。</div>';
      return;
    }
    listEl.innerHTML = items.map((it) => `
      <article class="card">
        <div class="card-head">
          <span class="card-title">${escapeHTML(it.title)}</span>
          <span class="badge badge-muted">簇成员 ${escapeHTML(it.cluster_members || 1)}</span>
        </div>
        <div class="muted">${escapeHTML(it.category)} · ${escapeHTML(it.source_id)} · ${escapeHTML(it.domain)} · ${escapeHTML(it.published_at)}</div>
        <div>${escapeHTML(it.summary || '')}</div>
        <div class="controls-row">
          <button class="btn btn-secondary" data-action="open-item" data-id="${escapeHTML(it.item_id)}">查看详情与原文</button>
        </div>
      </article>`).join('');
  } catch (err) {
    listEl.innerHTML = `<div class="muted">检索失败：${escapeHTML(err.message)}</div>`;
  }
}

async function loadTopicsAndAudits() {
  const tGrid = document.getElementById('topics-grid');
  const runsEl = document.getElementById('runs-list');
  const alertsEl = document.getElementById('alerts-list');
  try {
    const [tData, rData, aData] = await Promise.all([
      apiGet('topics'),
      apiGet('runs?limit=20'),
      apiGet('alerts'),
    ]);
    const topics = tData.topics || [];
    tGrid.innerHTML = topics.length === 0
      ? '<div class="muted">暂无追踪话题</div>'
      : topics.map((t) => {
          const delLabel = state.pendingDeleteTopicId === t.id ? '确认删除' : '删除';
          return `
            <article class="card">
              <div class="card-head">
                <span class="card-title">${escapeHTML(t.name)}</span>
                <span class="badge ${t.enabled ? 'badge-ok' : 'badge-muted'}">${t.enabled ? '启用' : '停用'}</span>
              </div>
              <div class="muted">关键词: ${escapeHTML((t.keywords || []).join(', '))}</div>
              <div class="metrics-row">
                <span>HighMark: <strong>${escapeHTML(t.highMark)}</strong></span>
                <span>LowMark: <strong>${escapeHTML(t.lowMark)}</strong></span>
                <span>冷却: <strong>${escapeHTML(t.alertCooldownHr)}h</strong></span>
              </div>
              <div class="controls-row">
                <button class="btn btn-danger" data-action="delete-topic" data-id="${escapeHTML(t.id)}">${delLabel}</button>
              </div>
            </article>`;
        }).join('');

    const runs = rData.runs || [];
    runsEl.innerHTML = runs.length === 0
      ? '<div class="muted">暂无运行记录</div>'
      : runs.map((r) => `
          <div class="card">
            <div class="card-head">
              <strong>${escapeHTML(r.runId)} (${escapeHTML(r.kind)})</strong>
              <span class="badge ${r.state === 'succeeded' ? 'badge-ok' : (r.state === 'failed' || r.state === 'interrupted' ? 'badge-err' : 'badge-warn')}">${escapeHTML(r.state)}</span>
            </div>
            <div class="muted">${escapeHTML(r.message || '')}</div>
          </div>`).join('');

    const alerts = aData.alerts || [];
    alertsEl.innerHTML = alerts.length === 0
      ? '<div class="muted">暂无通知记录</div>'
      : alerts.map((a) => `
          <div class="card">
            <div class="card-head">
              <strong>${escapeHTML(a.title)}</strong>
              <span class="badge ${a.delivered ? 'badge-ok' : 'badge-warn'}">${a.delivered ? '已送达' : '本地记录'}</span>
            </div>
            <div class="muted">${escapeHTML(a.message)}</div>
          </div>`).join('');
  } catch (err) {
    showToast(`加载审计数据失败: ${err.message}`, 'err');
  }
}

async function refreshAll() {
  await loadStats();
  if (state.activeView === 'trends') await loadTrends();
  if (state.activeView === 'sources') await loadSources();
  if (state.activeView === 'archives') {
    await loadArchivesTree();
    await searchItems();
  }
  if (state.activeView === 'topics') await loadTopicsAndAudits();
}

function switchView(view) {
  state.activeView = view;
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    const active = btn.dataset.view === view;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('.view-panel').forEach((p) => {
    p.classList.toggle('hidden', p.id !== `view-${view}`);
  });
  refreshAll();
}

// --- Event Bindings ---

document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
});

document.getElementById('btn-trigger-all').addEventListener('click', async () => {
  try {
    const res = await apiWrite('runs/trigger', 'POST', {});
    if (res.runId) {
      showToast(`已触发异步采集任务 ${res.runId}`, 'ok');
      scheduleRunPoll(res.runId);
    }
  } catch (err) {
    showToast(`触发采集失败: ${err.message}`, 'err');
  }
});

document.getElementById('btn-reindex').addEventListener('click', async () => {
  try {
    const res = await apiWrite('maintenance/reindex', 'POST', {});
    if (res.jobId) {
      showToast(`已启动 Shadow DB 异步索引重建 ${res.jobId}`, 'ok');
      scheduleRunPoll(res.jobId);
    }
  } catch (err) {
    showToast(`启动重建失败: ${err.message}`, 'err');
  }
});

document.getElementById('btn-refresh-trends').addEventListener('click', loadTrends);
document.getElementById('trend-window').addEventListener('change', loadTrends);
document.getElementById('btn-refresh-sources').addEventListener('click', loadSources);
document.getElementById('btn-search-items').addEventListener('click', searchItems);

const officialTemplates = {
  cn: ['government_cn', 'http_api', { url: 'https://www.gov.cn/zhengce/zuixin/ZUIXINZHENGCE.json', method: 'GET', itemsPath: '$', maxItemsPerRun: 50,
    mapping: { external_uid: '$.URL', canonical_url: '$.URL', title: '$.TITLE', published_at: '$.DOCRELPUBTIME' } }],
  us: ['government_us', 'http_api', { url: 'https://www.federalregister.gov/api/v1/documents.json', method: 'GET',
    query: { order: 'newest', per_page: '50' }, itemsPath: '$.results',
    mapping: { external_uid: '$.document_number', title: '$.title', canonical_url: '$.html_url', published_at: '$.publication_date', summary: '$.abstract' } }],
  uk: ['government_uk', 'web_rss', { feedUrl: 'https://www.gov.uk/search/policy-papers-and-consultations.atom' }],
  arxiv: ['academic_arxiv', 'paper_arxiv', { categories: ['cs.SE'], maxResults: 30, trackRevisions: true }],
};

document.getElementById('official-template').addEventListener('change', (event) => {
  const select = event.target;
  if (!select.value) return;
  const [family, adapter, config] = officialTemplates[select.value];
  const fields = select.form.elements;
  const values = { id: 'official-' + select.value, name: select.selectedOptions[0].textContent,
    category: select.value === 'arxiv' ? 'paper' : 'policy', sourceFamily: family,
    adapterType: adapter, contentMode: 'metadata_only', schedule: '6h', configJson: JSON.stringify(config, null, 2) };
  for (const [key, value] of Object.entries(values)) fields.namedItem(key).value = value;
  fields.namedItem('enabled').checked = false;
});

document.getElementById('btn-toggle-source-form').addEventListener('click', () => {
  document.getElementById('source-form').classList.toggle('hidden');
});
document.getElementById('btn-cancel-source').addEventListener('click', () => {
  document.getElementById('source-form').classList.add('hidden');
});
document.getElementById('btn-close-preview').addEventListener('click', () => {
  document.getElementById('test-preview-box').classList.add('hidden');
});
document.getElementById('btn-close-digest').addEventListener('click', () => {
  document.getElementById('digest-box').classList.add('hidden');
});
document.getElementById('btn-close-detail').addEventListener('click', () => {
  document.getElementById('item-detail-box').classList.add('hidden');
});

document.getElementById('source-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const fd = new FormData(ev.currentTarget);
  let cfgObj;
  try {
    cfgObj = JSON.parse(String(fd.get('configJson') || '{}'));
  } catch {
    showToast('适配器配置 JSON 格式无效', 'err');
    return;
  }
  const payload = {
    id: String(fd.get('id')).trim(),
    name: String(fd.get('name')).trim(),
    category: String(fd.get('category')).trim(),
    sourceFamily: String(fd.get('sourceFamily')).trim(),
    adapterType: String(fd.get('adapterType')),
    contentMode: String(fd.get('contentMode')),
    schedule: String(fd.get('schedule')).trim(),
    notifyRevisions: fd.get('notifyRevisions') === 'on',
    enabled: fd.get('enabled') === 'on',
    network: { proxyMode: String(fd.get('proxyMode')) },
    config: cfgObj,
  };
  try {
    await apiWrite('sources', 'POST', payload);
    showToast(`信源 ${payload.name} 已保存`, 'ok');
    document.getElementById('source-form').classList.add('hidden');
    await loadSources();
    await loadStats();
  } catch (err) {
    showToast(`保存失败: ${err.message}`, 'err');
  }
});

document.getElementById('btn-toggle-topic-form').addEventListener('click', () => {
  document.getElementById('topic-form').classList.toggle('hidden');
});
document.getElementById('btn-cancel-topic').addEventListener('click', () => {
  document.getElementById('topic-form').classList.add('hidden');
});

document.getElementById('topic-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const fd = new FormData(ev.currentTarget);
  const splitCSV = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
  const payload = {
    id: String(fd.get('id')).trim(),
    name: String(fd.get('name')).trim(),
    keywords: splitCSV(fd.get('keywords')),
    categories: splitCSV(fd.get('categories')),
    sourceFamilies: splitCSV(fd.get('sourceFamilies')),
    highMark: Number(fd.get('highMark')) || 3.0,
    lowMark: Number(fd.get('lowMark')) || 2.2,
    alertCooldownHr: Number(fd.get('alertCooldownHr')) || 6,
    enabled: fd.get('enabled') === 'on',
  };
  try {
    await apiWrite('topics', 'POST', payload);
    showToast(`话题 ${payload.name} 已保存`, 'ok');
    ev.currentTarget.classList.add('hidden');
    await loadTopicsAndAudits();
  } catch (err) {
    showToast(`保存话题失败: ${err.message}`, 'err');
  }
});

// Delegated clicks for dynamic cards
document.addEventListener('click', async (ev) => {
  const btn = ev.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;
  const id = btn.dataset.id;

  if (action === 'test-source') {
    try {
      const res = await apiWrite(`sources/${encodeURIComponent(id)}/test`, 'POST', {});
      const box = document.getElementById('test-preview-box');
      const list = document.getElementById('test-preview-list');
      list.innerHTML = (res.items || []).map((it) => `
        <div class="card">
          <strong>${escapeHTML(it.title)}</strong>
          <div class="muted">${escapeHTML(it.canonical_url)} · ${escapeHTML(it.published_at)}</div>
        </div>`).join('') || '<div class="muted">试抓返回 0 条</div>';
      box.classList.remove('hidden');
      showToast(`试抓完成 (${res.count || 0} 条, ${res.latencyMs || 0}ms)`, 'ok');
    } catch (err) {
      showToast(`试抓失败: ${err.message}`, 'err');
    }
  } else if (action === 'run-source') {
    try {
      const res = await apiWrite(`sources/${encodeURIComponent(id)}/run`, 'POST', {});
      if (res.runId) {
        showToast(`信源 ${id} 采集已排队 (${res.runId})`, 'ok');
        scheduleRunPoll(res.runId);
      }
    } catch (err) {
      showToast(`触发失败: ${err.message}`, 'err');
    }
  } else if (action === 'delete-source') {
    if (state.pendingDeleteSourceId !== id) {
      state.pendingDeleteSourceId = id;
      showToast(`再次点击「确认删除」以移除信源 ${id}（历史归档将保留）`, 'warn');
      await loadSources();
      return;
    }
    state.pendingDeleteSourceId = null;
    try {
      await apiWrite(`sources/${encodeURIComponent(id)}`, 'DELETE');
      showToast(`已删除信源 ${id}`, 'ok');
      await loadSources();
      await loadStats();
    } catch (err) {
      showToast(`删除失败: ${err.message}`, 'err');
    }
  } else if (action === 'delete-topic') {
    if (state.pendingDeleteTopicId !== id) {
      state.pendingDeleteTopicId = id;
      showToast(`再次点击「确认删除」以移除话题 ${id}`, 'warn');
      await loadTopicsAndAudits();
      return;
    }
    state.pendingDeleteTopicId = null;
    try {
      await apiWrite(`topics/${encodeURIComponent(id)}`, 'DELETE');
      showToast(`已删除话题 ${id}`, 'ok');
      await loadTopicsAndAudits();
    } catch (err) {
      showToast(`删除失败: ${err.message}`, 'err');
    }
  } else if (action === 'open-digest') {
    const cat = btn.dataset.cat;
    const date = btn.dataset.date;
    try {
      const res = await apiGet(`archives/daily/${encodeURIComponent(cat)}/${encodeURIComponent(date)}`);
      document.getElementById('digest-title').textContent = `${cat} / ${date} 每日摘要`;
      document.getElementById('digest-body').textContent = res.markdown || '';
      document.getElementById('digest-box').classList.remove('hidden');
    } catch (err) {
      showToast(`读取摘要失败: ${err.message}`, 'err');
    }
  } else if (action === 'open-item') {
    try {
      const res = await apiGet(`items/${encodeURIComponent(id)}`);
      const it = res.item || {};
      document.getElementById('detail-title').textContent = it.title || id;
      document.getElementById('detail-meta').textContent = `${it.source_id || ''} · ${it.domain || ''} · ${it.published_at || ''} · ${it.canonical_url || ''}`;
      const lookup = document.createElement('a');
      lookup.textContent = '在资源中心查找原文';
      lookup.href = '/plugins/resource-hub/?signalItemId=' + encodeURIComponent(id);
      lookup.target = '_blank';
      lookup.rel = 'noopener noreferrer';
      document.getElementById('detail-meta').append(' · ', lookup);
      document.getElementById('detail-body').textContent = res.body || it.summary || '(无外置正文)';
      const members = res.clusterMembers || [];
      document.getElementById('detail-cluster').innerHTML = members.length > 1
        ? `<div class="muted">同簇成员 (${members.length})：</div>` + members.map((m) => `<div class="muted">- [${escapeHTML(m.domain)}] ${escapeHTML(m.title)}</div>`).join('')
        : '';
      document.getElementById('item-detail-box').classList.remove('hidden');
    } catch (err) {
      showToast(`读取详情失败: ${err.message}`, 'err');
    }
  }
});

// Connect SSE stream using relative path
function connectSSE() {
  if (typeof EventSource === 'undefined') return;
  const es = new EventSource('./api/events/stream');
  es.addEventListener('run_update', () => { loadStats(); });
  es.addEventListener('trend_transition', () => {
    if (state.activeView === 'trends') loadTrends();
  });
  es.onerror = () => {
    es.close();
    setTimeout(connectSSE, 5000);
  };
}

refreshAll();
connectSSE();
