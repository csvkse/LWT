// AO-Vis 前端（Vanilla ESM，零构建）。
// 约定：所有请求走相对路径同源（/api/ao/*），不硬编码端口；
// 写请求自动携带 If-Match 与 X-AO-Request: 1（CSRF 自定义头）。

const PLUGIN_BASE = (() => {
  const p = window.location.pathname;
  const m1 = p.match(/^(\/plugins\/[^/]+)/);
  if (m1) return m1[1];
  const m2 = p.match(/^\/api\/Plugins\/([^/]+)\//i);
  if (m2) return `/plugins/${m2[1]}`;
  return '';
})();
const API = `${PLUGIN_BASE}/api/ao`;
const VIEWS = ['health', 'profiles', 'books', 'prompts', 'tools', 'credentials'];
const LAST_VIEW_KEY = 'ao-vis:last-view';

function getSavedView() {
  try {
    const v = window.localStorage.getItem(LAST_VIEW_KEY);
    if (v && VIEWS.includes(v)) return v;
  } catch { /* ignore storage errors */ }
  return 'health';
}

function saveView(name) {
  if (!VIEWS.includes(name)) return;
  try {
    window.localStorage.setItem(LAST_VIEW_KEY, name);
  } catch { /* ignore storage errors */ }
}

const $ = (id) => document.getElementById(id);

// 嵌入 LWT 宿主 iframe 时隐藏重复的插件顶栏，避免双层 Chrome 占用移动端首屏空间。
if (window.self !== window.top) {
  document.documentElement.classList.add('is-embedded');
}

const state = {
  book: null,      // { id, scope, version, content }
  prompt: null,    // { id, scope, version, template, manifest }
  health: null,
  booksRaw: [],
  promptsRaw: [],
  booksCollapsed: false,
  promptsCollapsed: false,
  toolsLastOut: '',
  loaded: new Set(),
};

let toastTimer = null;
function showToast(msg) {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2000);
}

async function copyText(text, label = '内容') {
  const str = String(text ?? '');
  if (!str) { showToast(`无可复制的${label}`); return; }
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(str);
    } else {
      const ta = document.createElement('textarea');
      ta.value = str;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    showToast(`✓ 已复制${label}`);
  } catch {
    showToast(`复制${label}失败，请手动复制`);
  }
}

/** 通用树状目录渲染器（按 `/` 分组，支持折叠/展开、实时过滤与外层快捷复制）。 */
function renderTree(box, items, { activeId, collapsed, query, onSelect, quickCopy = [], emptyText }) {
  const kw = (query || '').trim().toLowerCase();
  const filtered = kw
    ? items.filter((it) =>
        it.id.toLowerCase().includes(kw)
        || (it.meta || '').toLowerCase().includes(kw)
        || (it.desc || '').toLowerCase().includes(kw))
    : items;
  if (!filtered.length) {
    box.innerHTML = `<p class="hint">${esc(kw ? `未找到匹配 "${kw}" 的条目。` : emptyText)}</p>`;
    return;
  }
  const groups = new Map();
  for (const it of filtered) {
    const idx = it.id.indexOf('/');
    const dir = idx > 0 ? it.id.slice(0, idx) : 'general';
    const leaf = idx > 0 ? it.id.slice(idx + 1) : it.id;
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir).push({ ...it, leaf });
  }
  const sortedDirs = Array.from(groups.keys()).sort();
  box.innerHTML = sortedDirs.map((dir) => {
    const children = groups.get(dir);
    const isCollapsed = collapsed && !kw;
    return `<div class="tree-group${isCollapsed ? ' collapsed' : ''}" data-dir="${esc(dir)}">
      <button class="tree-folder" type="button" aria-expanded="${isCollapsed ? 'false' : 'true'}">
        <span class="tree-folder-left">
          <svg class="tree-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>
          <span class="tree-folder-name">${esc(dir)}</span>
        </span>
        <span class="tree-count">${children.length}</span>
      </button>
      <div class="tree-children">
        ${children.map((c) => `
          <div class="tree-leaf${c.id === activeId ? ' active' : ''}" data-item-id="${esc(c.id)}" data-item-scope="${esc(c.scope || '')}">
            <button class="tree-leaf-main" title="${esc(c.desc ? `${c.id}\n备注：${c.desc}` : c.id)}" type="button">
              <span class="tree-leaf-info">
                <span class="tree-leaf-name">${esc(c.leaf)}</span>
                ${c.desc ? `<span class="tree-leaf-desc">${esc(c.desc)}</span>` : ''}
              </span>
              <span class="tree-leaf-meta">
                ${c.scope ? `<span class="scope-tag">${esc(c.scope)}</span>` : ''}
                <span>${esc(c.meta || '')}</span>
              </span>
            </button>
            ${quickCopy.length ? `<div class="tree-leaf-actions">${quickCopy.map((q, idx) => `
              <button class="btn btn-xs btn-copy tree-copy-btn" type="button" data-copy-idx="${idx}" title="${esc(q.title || q.label)}" aria-label="${esc(q.title || q.label)}">${esc(q.label)}</button>`).join('')}
            </div>` : ''}
          </div>`).join('')}
      </div>
    </div>`;
  }).join('');

  for (const folder of box.querySelectorAll('.tree-folder')) {
    folder.addEventListener('click', () => {
      const group = folder.closest('.tree-group');
      if (!group) return;
      const collapsedNow = group.classList.toggle('collapsed');
      folder.setAttribute('aria-expanded', collapsedNow ? 'false' : 'true');
    });
  }
  for (const leaf of box.querySelectorAll('.tree-leaf')) {
    const id = leaf.dataset.itemId;
    const scope = leaf.dataset.itemScope;
    const mainBtn = leaf.querySelector('.tree-leaf-main');
    if (mainBtn) {
      mainBtn.addEventListener('click', () => onSelect(id, scope));
    }
    for (const copyBtn of leaf.querySelectorAll('.tree-copy-btn')) {
      copyBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const cfg = quickCopy[Number(copyBtn.dataset.copyIdx)];
        if (cfg) copyText(cfg.getText(id, scope), cfg.toastLabel || cfg.label);
      });
    }
  }
}

/* ---------------- 基础工具 ---------------- */

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function pretty(v) {
  try { return JSON.stringify(v, null, 2); } catch { return String(v); }
}

function banner(msg, kind = 'warn') {
  const el = $('banner');
  if (!msg) { el.className = 'banner hidden'; el.textContent = ''; return; }
  el.className = `banner ${kind}`;
  el.textContent = msg;
}

/** 统一 API 调用：解析 envelope，抛出带 code/status 的错误。 */
async function api(path, opts = {}) {
  const method = (opts.method || 'GET').toUpperCase();
  const headers = { Accept: 'application/json', ...(opts.headers || {}) };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET') headers['X-AO-Request'] = '1';

  const res = await fetch(`${API}${path}`, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    credentials: 'same-origin',
  });

  const payload = await res.json().catch(() => ({}));
  if (!res.ok || payload.ok === false) {
    const err = new Error(payload?.error?.message || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = payload?.error?.code || `HTTP_${res.status}`;
    err.detail = payload?.error?.detail || null;
    err.envelope = payload;
    throw err;
  }
  return { data: payload.data, warnings: payload.warnings || [], etag: res.headers.get('ETag') };
}

/** 从详情数据里宽容地推导版本号（CLI JSON 契约可能漂移）。 */
function versionOf(data) {
  if (!data || typeof data !== 'object') return '';
  for (const k of ['version', 'currentVersion', 'expectedVersion', 'latestVersion', 'snapshotVersion']) {
    if (typeof data[k] === 'string' && data[k]) return data[k];
  }
  return '';
}

function normEtag(v) {
  return String(v || '').trim().replace(/^W\//, '').replace(/^"|"$/g, '');
}

/* ---------------- 移动端：Master-Detail（Drill-down）双态切换 ---------------- */

/** 仅 <=768px 的 CSS 消费 data-mode；桌面端始终左右分栏。 */
function setDetailMode(domain, mode) {
  const split = $(`${domain}Split`);
  if (split) split.dataset.mode = mode;
}

/* ---------------- 移动端 Bottom Sheet（低频操作抽屉） ---------------- */

function openSheet(id) {
  const sheet = $(id);
  if (!sheet) return;
  // 抽屉按钮与桌面端真实按钮保持一致的可用状态
  for (const proxy of sheet.querySelectorAll('[data-proxy]')) {
    const target = $(proxy.dataset.proxy);
    proxy.disabled = !target || target.disabled;
  }
  sheet.classList.add('open');
  sheet.setAttribute('aria-hidden', 'false');
}

function closeSheet(id) {
  const sheet = $(id);
  if (!sheet) return;
  sheet.classList.remove('open');
  sheet.setAttribute('aria-hidden', 'true');
}

function closeAllSheets() {
  for (const sheet of document.querySelectorAll('.sheet.open')) closeSheet(sheet.id);
}

/* ---------------- 轻量模态（替代浏览器原生阻塞式输入/确认弹窗） ---------------- */

/**
 * 原生 <dialog> 模态：支持 ESC / 遮罩关闭与回车确认。
 * @returns {Promise<boolean|string|null>} 确认为 true（或输入值），取消为 null。
 */
function openModal({ title, message = '', input = false, defaultValue = '',
  confirmText = '确定', danger = false, emptyHint = '请输入内容后再确认。' }) {
  return new Promise((resolve) => {
    const dlg = $('modal');
    const titleEl = $('modalTitle');
    const msgEl = $('modalMessage');
    const inputEl = $('modalInput');
    const hintEl = $('modalHint');
    const okBtn = $('modalOk');
    const cancelBtn = $('modalCancel');

    titleEl.textContent = title;
    msgEl.textContent = message;
    msgEl.classList.toggle('hidden', !message);
    inputEl.classList.toggle('hidden', !input);
    inputEl.value = input ? defaultValue : '';
    hintEl.textContent = emptyHint;
    hintEl.classList.add('hidden');
    okBtn.textContent = confirmText;
    okBtn.className = `btn ${danger ? 'btn-danger' : 'btn-primary'}`;

    let settled = false;
    function cleanup() {
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      dlg.removeEventListener('cancel', onCancelEvent);
      dlg.removeEventListener('close', onCloseEvent);
      dlg.removeEventListener('click', onBackdrop);
      inputEl.removeEventListener('keydown', onKeydown);
    }
    function finish(val) {
      if (settled) return;
      settled = true;
      cleanup();
      if (dlg.open) dlg.close();
      resolve(val);
    }
    function onOk() {
      if (!input) { finish(true); return; }
      const v = inputEl.value.trim();
      if (!v) { hintEl.classList.remove('hidden'); inputEl.focus(); return; }
      finish(v);
    }
    function onCancel() { finish(null); }
    function onCancelEvent(e) { e.preventDefault(); finish(null); }
    function onCloseEvent() { finish(null); }
    function onBackdrop(e) { if (e.target === dlg) finish(null); }
    function onKeydown(e) { if (e.key === 'Enter') { e.preventDefault(); onOk(); } }

    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    dlg.addEventListener('cancel', onCancelEvent);
    dlg.addEventListener('close', onCloseEvent);
    dlg.addEventListener('click', onBackdrop);
    inputEl.addEventListener('keydown', onKeydown);

    if (!dlg.open) dlg.showModal();
    (input ? inputEl : okBtn).focus();
  });
}


/* ---------------- 视图切换 ---------------- */

function switchView(name, force = false) {
  if (!VIEWS.includes(name)) name = 'health';
  saveView(name);
  closeAllSheets();
  for (const v of VIEWS) {
    $(`view-${v}`).classList.toggle('active', v === name);
    document.querySelector(`.tab[data-view="${v}"]`)?.classList.toggle('active', v === name);
  }
  banner('');
  if (!force && state.loaded.has(name)) return;
  state.loaded.add(name);
  if (name === 'health') loadHealth();
  if (name === 'profiles') loadProfiles();
  if (name === 'books') loadBooks();
  if (name === 'prompts') loadPrompts();
  if (name === 'tools') loadExtensions();
  if (name === 'credentials') loadCredentials();
}

/* ---------------- 1. 健康概览 ---------------- */

async function loadHealth() {
  const ROOT_LABELS = {
    ao_state: '编排状态',
    books: '经验书',
    prompts: '提示词',
    plugin_state: '插件状态',
  };
  const dot = (kind) => `<span class="dot dot-${kind}" aria-hidden="true"></span>`;
  try {
    const { data } = await api('/health');
    state.health = data;
    const degraded = data?.degraded === true;
    const badge = $('healthBadge');
    badge.className = `badge ${degraded ? 'badge-warn' : 'badge-ok'}`;
    badge.textContent = degraded ? '只读降级' : '健康';

    // 顶部系统状态总览条：整体健康 + schema 版本 + 能力胶囊
    const caps = (data?.capabilities && typeof data.capabilities === 'object') ? data.capabilities : {};
    const capPills = Object.keys(caps).map((k) => {
      const v = caps[k];
      if (typeof v === 'boolean') {
        return `<span class="cap-pill ${v ? 'on' : 'off'}">${dot(v ? 'ok' : 'off')}${esc(k)}</span>`;
      }
      return `<span class="cap-pill">${esc(k)} · ${esc(v)}</span>`;
    }).join('');
    $('healthSummary').innerHTML = `<div class="health-summary ${degraded ? 'is-warn' : 'is-ok'}">
      <div class="health-summary-main">
        <span class="pulse-dot ${degraded ? 'pulse-warn' : 'pulse-ok'}" aria-hidden="true"></span>
        <div class="health-summary-text">
          <strong>${degraded ? '只读降级' : '系统健康'}</strong>
          <span>aoSchema ${esc(data?.aoSchemaVersion ?? '—')} · 只读视图 + 安全编辑</span>
        </div>
      </div>
      <div class="cap-pills">${capPills || `<span class="cap-pill off">${dot('off')}capabilities</span>`}</div>
    </div>`;

    const roots = Array.isArray(data?.roots) ? data.roots : [];
    $('healthRoots').innerHTML = roots.map((r) => `
      <div class="root-card">
        <div class="root-card-head">
          ${dot(r.visible ? 'ok' : 'err')}
          <h3 title="${esc(r.role)}">${esc(r.role)}</h3>
        </div>
        ${ROOT_LABELS[r.role] ? `<p class="root-card-sub">${esc(ROOT_LABELS[r.role])}</p>` : ''}
        <div class="root-flags">
          <span class="micro-flag${r.visible ? '' : ' bad'}">${dot(r.visible ? 'ok' : 'err')}可读</span>
          <span class="micro-flag${r.writable ? '' : ' bad'}">${dot(r.writable ? 'ok' : 'err')}可写</span>
        </div>
      </div>`).join('') || '<div class="root-card"><div class="root-card-head"><h3>无根信息</h3></div></div>';

    // 原始诊断 JSON 默认折叠，保持首屏干净
    $('healthDetail').innerHTML = `<details class="raw-json-details">
      <summary>查看原始诊断 JSON</summary>
      <pre class="code">${esc(pretty(data))}</pre>
    </details>`;
    if (degraded) {
      banner('服务处于只读降级模式：写接口将返回 503 AO_ROOT_NOT_VISIBLE。', 'warn');
    }
  } catch (e) {
    $('healthBadge').className = 'badge badge-err';
    $('healthBadge').textContent = '不可用';
    $('healthSummary').innerHTML = `<div class="health-summary is-err">
      <div class="health-summary-main">
        <span class="pulse-dot pulse-err" aria-hidden="true"></span>
        <div class="health-summary-text">
          <strong>自检失败</strong>
          <span>无法连接后端诊断接口</span>
        </div>
      </div>
    </div>`;
    $('healthRoots').innerHTML = '';
    $('healthDetail').innerHTML = '';
    banner(`健康检查失败：${e.message}`, 'error');
  }
}

/* ---------------- 2. 配置 Profiles ---------------- */

async function loadProfiles() {
  const box = $('profilesList');
  box.innerHTML = '<p class="hint">加载中…</p>';
  try {
    const { data } = await api('/profiles');
    const list = Array.isArray(data?.profiles) ? data.profiles
      : Array.isArray(data?.profiles?.profiles) ? data.profiles.profiles
      : Array.isArray(data) ? data : [];
    if (!list.length) { box.innerHTML = '<p class="hint">无 profile 数据。</p>'; return; }
    box.innerHTML = `<table class="grid">
      <thead><tr><th>ID</th><th>Adapter</th><th>Model</th><th>操作</th></tr></thead>
      <tbody>${list.map((p) => {
        const id = typeof p === 'string' ? p : (p.id ?? p.name ?? '');
        const cmd = `python3 -I -B scripts/agentctl.py run --profile ${id} --task task.json`;
        return `<tr>
          <td class="mono" data-label="ID">${esc(id)}</td>
          <td class="mono" data-label="Adapter">${esc(p.adapter ?? '—')}</td>
          <td class="mono" data-label="Model">${esc(p.model ?? p.mode ?? '—')}</td>
          <td class="row-actions-cell" data-label="操作"><div class="row-actions">
            <button class="btn btn-xs btn-copy" data-copy="${esc(id)}" data-label="Profile ID" type="button">复制 ID</button>
            <button class="btn btn-xs btn-copy" data-copy="${esc(cmd)}" data-label="派单命令" type="button">复制命令</button>
            <button class="btn btn-xs" data-validate-id="${esc(id)}" type="button">校验</button>
          </div></td>
        </tr>`;
      }).join('')}</tbody></table>`;
    for (const btn of box.querySelectorAll('[data-copy]')) {
      btn.addEventListener('click', () => copyText(btn.dataset.copy, btn.dataset.label));
    }
    for (const btn of box.querySelectorAll('[data-validate-id]')) {
      btn.addEventListener('click', () => {
        $('profileValidateId').value = btn.dataset.validateId;
        validateProfile();
      });
    }
  } catch (e) {
    box.innerHTML = `<p class="hint">加载失败：${esc(e.message)}</p>`;
  }
}

async function validateProfile() {
  const id = $('profileValidateId').value.trim();
  const out = $('profileValidateOut');
  const copyBtn = $('profileCopyOut');
  try {
    const ep = id ? `/profiles/${encodeURIComponent(id)}/validate` : '/profiles/validate';
    const { data } = await api(ep, { method: 'POST', body: id ? { id } : {} });
    out.classList.remove('hidden');
    copyBtn.classList.remove('hidden');
    out.textContent = pretty(data);
    banner('');
  } catch (e) {
    out.classList.remove('hidden');
    copyBtn.classList.remove('hidden');
    out.textContent = pretty({ code: e.code, message: e.message, detail: e.detail });
    banner(`校验失败：${e.code} — ${e.message}`, e.status === 403 ? 'error' : 'warn');
  }
}

/* ---------------- 3. 经验书 Books ---------------- */

function renderBooksTree() {
  renderTree($('booksList'), state.booksRaw, {
    activeId: state.book?.id || '',
    collapsed: state.booksCollapsed,
    query: $('booksQuery').value,
    onSelect: (id, sc) => openBook(id, sc),
    quickCopy: [
      { label: 'ID', title: '复制 Book ID', getText: (id) => id, toastLabel: 'Book ID' },
      { label: '--books', title: '复制 --books 参数', getText: (id) => `--books ${id}`, toastLabel: '--books 参数' },
    ],
    emptyText: '无经验书。',
  });
}

async function loadBooks() {
  const box = $('booksList');
  box.innerHTML = '<p class="hint">加载中…</p>';
  const scope = $('booksScope').value;
  const params = new URLSearchParams();
  if (scope) params.set('scope', scope);
  try {
    const { data } = await api(`/books${params.toString() ? `?${params}` : ''}`);
    const raw = data?.books ?? data;
    const list = Array.isArray(raw) ? raw
      : Array.isArray(raw?.books) ? raw.books
      : Array.isArray(raw?.items) ? raw.items : [];
    state.booksRaw = list.map((b) => ({
      id: typeof b === 'string' ? b : (b.id ?? b.name ?? ''),
      scope: typeof b === 'string' ? '' : (b.scope ?? ''),
      meta: typeof b === 'string' ? '' : (b.version ?? b.currentVersion ?? b.title ?? ''),
    }));
    renderBooksTree();
  } catch (e) {
    box.innerHTML = `<p class="hint">加载失败：${esc(e.message)}</p>`;
  }
}

async function openBook(id, itemScope = '') {
  const result = $('bookResult');
  result.classList.add('hidden');
  try {
    const rawScope = itemScope || $('booksScope').value;
    const scope = rawScope === 'local' ? 'workspace' : rawScope;
    const qs = scope ? `?scope=${encodeURIComponent(scope)}` : '';
    const { data, etag } = await api(`/books/${encodeURIComponent(id)}${qs}`);
    const d = data ?? {};
    const content = d.content ?? d.body ?? d.markdown ?? d.text ?? '';
    const version = normEtag(etag) || versionOf(d);
    state.book = { id, scope, version, content };

    $('bookEditorTitle').textContent = id;
    $('bookVersion').textContent = version || '未知版本';
    $('bookVersion').className = `badge ${version ? 'badge-ok' : 'badge-warn'}`;
    const ed = $('bookEditor');
    ed.disabled = false;
    ed.value = content;
    $('bookCreateFields').classList.add('hidden');
    state.bookCreating = false;
    $('bookSave').textContent = '保存';
    $('bookSave').disabled = false;
    $('bookHistoryBtn').disabled = false;
    $('bookRenameBtn').disabled = false;
    $('bookRestoreBtn').disabled = false;
    $('bookDeleteBtn').disabled = false;
    $('bookCopyId').disabled = false;
    $('bookCopyCli').disabled = false;
    $('bookCopyContent').disabled = false;
    for (const el of $('booksList').querySelectorAll('.tree-leaf')) {
      el.classList.toggle('active', el.dataset.itemId === id);
    }
    setDetailMode('books', 'editor');
  } catch (e) {
    banner(`打开失败：${e.code} — ${e.message}`, 'error');
  }
}

function startCreateBook() {
  state.book = null;
  state.bookCreating = true;
  setDetailMode('books', 'editor');
  $('bookCreateFields').classList.remove('hidden');
  $('bookNewId').value = '';
  $('bookNewTitle').value = '';
  $('bookNewSummary').value = '';
  $('bookEditorTitle').textContent = '新建经验书';
  $('bookVersion').textContent = 'NEW';
  $('bookVersion').className = 'badge badge-ok';
  const ed = $('bookEditor');
  ed.disabled = false;
  ed.value = '## Checklist\n- [ ] 在此编写经验书条目\n';
  $('bookSave').textContent = '创建';
  $('bookSave').disabled = false;
  $('bookHistoryBtn').disabled = true;
  $('bookRestoreBtn').disabled = true;
  $('bookDeleteBtn').disabled = true;
  $('bookResult').classList.add('hidden');
}

async function saveBook() {
  if (state.bookCreating) {
    const id = $('bookNewId').value.trim();
    const title = $('bookNewTitle').value.trim() || id;
    const summary = $('bookNewSummary').value.trim() || title;
    const content = $('bookEditor').value;
    if (!id) { banner('请填写新经验书 ID（如 general/my-sop）', 'warn'); return; }
    $('bookSave').disabled = true;
    try {
      await api('/books', { method: 'POST', body: { id, title, summary, content } });
      showToast(`✓ 已创建经验书 ${id}`);
      state.bookCreating = false;
      $('bookCreateFields').classList.add('hidden');
      $('bookSave').textContent = '保存';
      await loadBooks();
      await openBook(id, 'global');
    } catch (e) {
      banner(`创建失败：${e.code} — ${e.message}`, 'error');
    } finally {
      $('bookSave').disabled = false;
    }
    return;
  }
  if (!state.book) return;
  const { id, scope, version } = state.book;
  const content = $('bookEditor').value;
  const summary = $('bookSummary').value.trim().slice(0, 200);
  const result = $('bookResult');
  $('bookSave').disabled = true;
  try {
    const { data } = await api(`/books/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'If-Match': `"${version}"` },
      body: { scope, expectedVersion: version, content, summary, eol: 'preserve' },
    });
    result.className = 'result ok';
    result.textContent = `✅ 已保存\n${pretty(data)}`;
    state.book.version = data?.newVersion || version;
    $('bookVersion').textContent = state.book.version;
    $('bookVersion').className = 'badge badge-ok';
    banner('');
  } catch (e) {
    if (e.status === 409) {
      result.className = 'result conflict';
      const cur = e.detail?.currentVersion || '未知';
      result.textContent = `⚠️ 版本冲突（409 ${e.code}）\n当前版本：${cur}\n请点击左侧列表重新打开该经验书后再编辑。\n${pretty(e.detail)}`;
      banner(`版本冲突：内容已被其他人修改（当前 ${cur}）。`, 'warn');
    } else if (e.status === 422) {
      result.className = 'result error';
      result.textContent = `❌ lint 未通过（422 ${e.code}），已自动恢复到写前快照。\n${pretty(e.detail)}`;
      banner('lint 失败，写入已回滚到写前快照。', 'error');
    } else {
      result.className = 'result error';
      result.textContent = `❌ 保存失败（${e.status || '?'} ${e.code}）\n${e.message}\n${pretty(e.detail)}`;
      banner(`保存失败：${e.code} — ${e.message}`, 'error');
    }
  } finally {
    $('bookSave').disabled = false;
  }
}

async function renameBook() {
  if (!state.book) return;
  const oldId = state.book.id;
  const newId = await openModal({
    title: '重命名经验书 ID',
    message: `当前 ID：${oldId}｜支持分类目录，如 engineering/new-name`,
    input: true,
    defaultValue: oldId,
    confirmText: '重命名',
  });
  if (!newId || newId === oldId) return;
  try {
    await api(`/books/${encodeURIComponent(oldId)}/rename`, {
      method: 'POST',
      body: { newId },
    });
    showToast(`✓ 已重命名为 ${newId}`);
    await loadBooks();
    await openBook(newId, 'global');
  } catch (e) {
    banner(`重命名失败：${e.code} — ${e.message}`, 'error');
  }
}

async function restoreBook() {
  if (!state.book) return;
  const ver = await openModal({
    title: '还原历史版本',
    message: `当前版本：${state.book.version || '未知'}｜请输入要还原的历史版本号`,
    input: true,
    confirmText: '还原',
  });
  if (!ver) return;
  try {
    await api(`/books/${encodeURIComponent(state.book.id)}/restore`, {
      method: 'POST',
      body: { version: ver.trim(), scope: state.book.scope },
    });
    showToast(`✓ 已还原至 ${ver.trim()}`);
    await openBook(state.book.id, state.book.scope);
  } catch (e) {
    banner(`还原失败：${e.code} — ${e.message}`, 'error');
  }
}

async function deleteBook() {
  if (!state.book) return;
  const id = state.book.id;
  const ok = await openModal({
    title: '确认软删除经验书',
    message: `确认软删除经验书 "${id}"？（文件将归档至插件 trash 目录，可恢复）`,
    confirmText: '软删除',
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/books/${encodeURIComponent(id)}`, { method: 'DELETE' });
    showToast(`✓ 已软删除 ${id}`);
    state.book = null;
    setDetailMode('books', 'list');
    $('bookEditorTitle').textContent = '未选择经验书';
    $('bookEditor').value = '';
    $('bookEditor').disabled = true;
    $('bookSave').disabled = true;
    $('bookHistoryBtn').disabled = true;
    $('bookRestoreBtn').disabled = true;
    $('bookDeleteBtn').disabled = true;
    await loadBooks();
  } catch (e) {
    banner(`删除失败：${e.code} — ${e.message}`, 'error');
  }
}

async function bookHistory() {
  if (!state.book) return;
  const result = $('bookResult');
  try {
    const scope = state.book.scope ? `?scope=${encodeURIComponent(state.book.scope)}` : '';
    const { data } = await api(`/books/${encodeURIComponent(state.book.id)}/history${scope}`);
    result.className = 'result';
    result.textContent = pretty(data);
  } catch (e) {
    result.className = 'result error';
    result.textContent = `历史查询失败：${e.code} — ${e.message}`;
  }
}

async function lintBooks() {
  const result = $('bookResult');
  try {
    const scope = $('booksScope').value;
    const { data } = await api('/books/lint', { method: 'POST', body: scope ? { scope } : {} });
    result.className = 'result ok';
    result.textContent = pretty(data);
  } catch (e) {
    result.className = 'result error';
    result.textContent = `lint 未通过（${e.code}）\n${pretty(e.detail ?? e.message)}`;
  }
}

/* ---------------- 4. 提示词 Prompts ---------------- */

function renderPromptsTree() {
  renderTree($('promptsList'), state.promptsRaw, {
    activeId: state.prompt?.id || '',
    collapsed: state.promptsCollapsed,
    query: $('promptsQuery').value,
    onSelect: (id, sc) => openPrompt(id, sc),
    quickCopy: [
      { label: 'ID', title: '复制 Prompt ID', getText: (id) => id, toastLabel: 'Prompt ID' },
      { label: 'CLI', title: '复制 --prompt-template 参数', getText: (id) => `--prompt-template ${id}`, toastLabel: '--prompt-template 参数' },
    ],
    emptyText: '无提示词。',
  });
}

async function loadPrompts() {
  const box = $('promptsList');
  box.innerHTML = '<p class="hint">加载中…</p>';
  const scope = $('promptsScope').value;
  const params = new URLSearchParams();
  if (scope) params.set('scope', scope);
  try {
    const { data } = await api(`/prompts${params.toString() ? `?${params}` : ''}`);
    const raw = data?.prompts ?? data;
    const list = Array.isArray(raw) ? raw
      : Array.isArray(raw?.prompts) ? raw.prompts
      : Array.isArray(raw?.items) ? raw.items : [];
    state.promptsRaw = list.map((p) => ({
      id: typeof p === 'string' ? p : (p.name ?? p.id ?? ''),
      scope: typeof p === 'string' ? '' : (p.scope ?? ''),
      meta: typeof p === 'string' ? '' : (p.version ?? ''),
      desc: typeof p === 'string' ? '' : (p.description ?? ''),
    }));
    renderPromptsTree();
  } catch (e) {
    box.innerHTML = `<p class="hint">加载失败：${esc(e.message)}</p>`;
  }
}

async function openPrompt(id, itemScope = '') {
  const result = $('promptResult');
  result.classList.add('hidden');
  try {
    const rawScope = itemScope || $('promptsScope').value;
    const scope = rawScope === 'local' ? 'workspace' : rawScope;
    const qs = scope ? `?scope=${encodeURIComponent(scope)}` : '';
    const { data, etag } = await api(`/prompts/${encodeURIComponent(id)}${qs}`);
    const d = data ?? {};
    const template = d.template ?? d.content ?? d.body ?? '';
    const manifest = d.manifest ?? {};
    const version = normEtag(etag) || versionOf(d);
    state.prompt = { id, scope, version, template, manifest };

    $('promptEditorTitle').textContent = id;
    $('promptVersion').textContent = version || '未知版本';
    $('promptVersion').className = `badge ${version ? 'badge-ok' : 'badge-warn'}`;
    const tpl = $('promptTemplate');
    tpl.disabled = false;
    tpl.value = typeof template === 'string' ? template : pretty(template);
    const descEl = $('promptDescription');
    descEl.disabled = false;
    descEl.value = (typeof manifest?.description === 'string' ? manifest.description : (d.description ?? '')) || '';
    $('promptManifest').value = pretty(manifest);
    $('promptCreateFields').classList.add('hidden');
    state.promptCreating = false;
    $('promptSave').textContent = '保存';
    $('promptSave').disabled = false;
    $('promptHistoryBtn').disabled = false;
    $('promptRenameBtn').disabled = false;
    $('promptRestoreBtn').disabled = false;
    $('promptDeleteBtn').disabled = false;
    $('promptCopyId').disabled = false;
    $('promptCopyCli').disabled = false;
    $('promptCopyTpl').disabled = false;
    $('promptCopyManifest').disabled = false;
    for (const el of $('promptsList').querySelectorAll('.tree-leaf')) {
      el.classList.toggle('active', el.dataset.itemId === id);
    }
    setDetailMode('prompts', 'editor');
  } catch (e) {
    banner(`打开失败：${e.code} — ${e.message}`, 'error');
  }
}

function startCreatePrompt() {
  state.prompt = null;
  state.promptCreating = true;
  setDetailMode('prompts', 'editor');
  $('promptCreateFields').classList.remove('hidden');
  $('promptNewId').value = '';
  $('promptNewTitle').value = '';
  $('promptNewSummary').value = '';
  $('promptEditorTitle').textContent = '新建提示词';
  $('promptVersion').textContent = 'NEW';
  $('promptVersion').className = 'badge badge-ok';
  const tpl = $('promptTemplate');
  tpl.disabled = false;
  tpl.value = '请针对 {{scope}} 完成分析并给出可执行结论。\n';
  const descEl = $('promptDescription');
  descEl.disabled = false;
  descEl.value = '';
  $('promptManifest').value = '{}';
  $('promptSave').textContent = '创建';
  $('promptSave').disabled = false;
  $('promptHistoryBtn').disabled = true;
  $('promptRestoreBtn').disabled = true;
  $('promptDeleteBtn').disabled = true;
  $('promptResult').classList.add('hidden');
}

async function savePrompt() {
  if (state.promptCreating) {
    const id = $('promptNewId').value.trim();
    const title = $('promptNewTitle').value.trim() || id;
    const summary = $('promptNewSummary').value.trim() || title;
    const content = $('promptTemplate').value;
    const description = $('promptDescription').value.trim();
    if (!id) { banner('请填写新提示词 ID（如 engineering/my-prompt）', 'warn'); return; }
    $('promptSave').disabled = true;
    try {
      await api('/prompts', { method: 'POST', body: { id, title, summary, description, content } });
      showToast(`✓ 已创建提示词 ${id}`);
      state.promptCreating = false;
      $('promptCreateFields').classList.add('hidden');
      $('promptSave').textContent = '保存';
      await loadPrompts();
      await openPrompt(id, 'global');
    } catch (e) {
      banner(`创建失败：${e.code} — ${e.message}`, 'error');
    } finally {
      $('promptSave').disabled = false;
    }
    return;
  }
  if (!state.prompt) return;
  const { id, scope, version } = state.prompt;
  const result = $('promptResult');
  let manifest;
  try {
    manifest = JSON.parse($('promptManifest').value || '{}');
  } catch (e) {
    result.className = 'result error';
    result.textContent = `Manifest 不是合法 JSON：${e.message}`;
    return;
  }
  const description = $('promptDescription').value.trim();
  manifest.description = description;
  $('promptManifest').value = pretty(manifest);
  $('promptSave').disabled = true;
  try {
    const { data } = await api(`/prompts/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'If-Match': `"${version}"` },
      body: {
        scope,
        expectedVersion: version,
        manifest,
        template: $('promptTemplate').value,
        summary: $('promptSummary').value.trim().slice(0, 200),
      },
    });
    result.className = 'result ok';
    result.textContent = `✅ 已保存\n${pretty(data)}`;
    state.prompt.version = data?.newVersion || version;
    state.prompt.manifest = manifest;
    const cached = state.promptsRaw.find((p) => p.id === id);
    if (cached) {
      cached.desc = description;
      cached.meta = state.prompt.version;
      renderPromptsTree();
    }
    $('promptVersion').textContent = state.prompt.version;
    $('promptVersion').className = 'badge badge-ok';
    banner('');
  } catch (e) {
    if (e.status === 409) {
      result.className = 'result conflict';
      const cur = e.detail?.currentVersion || '未知';
      result.textContent = `⚠️ 版本冲突（409 ${e.code}）\n当前版本：${cur}\n请重新打开该提示词后再编辑。\n${pretty(e.detail)}`;
      banner(`版本冲突：内容已被修改（当前 ${cur}）。`, 'warn');
    } else if (e.status === 422) {
      result.className = 'result error';
      result.textContent = `❌ lint 未通过（422 ${e.code}），已自动恢复到写前快照。\n${pretty(e.detail)}`;
      banner('lint 失败，写入已回滚到写前快照。', 'error');
    } else {
      result.className = 'result error';
      result.textContent = `❌ 保存失败（${e.status || '?'} ${e.code}）\n${e.message}\n${pretty(e.detail)}`;
      banner(`保存失败：${e.code} — ${e.message}`, 'error');
    }
  } finally {
    $('promptSave').disabled = false;
  }
}

async function renamePrompt() {
  if (!state.prompt) return;
  const oldId = state.prompt.id;
  const newId = await openModal({
    title: '重命名提示词 ID',
    message: `当前 ID：${oldId}｜支持分类目录，如 project/execute`,
    input: true,
    defaultValue: oldId,
    confirmText: '重命名',
  });
  if (!newId || newId === oldId) return;
  try {
    await api(`/prompts/${encodeURIComponent(oldId)}/rename`, {
      method: 'POST',
      body: { newId },
    });
    showToast(`✓ 已重命名为 ${newId}`);
    await loadPrompts();
    await openPrompt(newId, 'global');
  } catch (e) {
    banner(`重命名失败：${e.code} — ${e.message}`, 'error');
  }
}

async function restorePrompt() {
  if (!state.prompt) return;
  const ver = await openModal({
    title: '还原历史版本',
    message: `当前版本：${state.prompt.version || '未知'}｜请输入要还原的历史版本号`,
    input: true,
    confirmText: '还原',
  });
  if (!ver) return;
  try {
    await api(`/prompts/${encodeURIComponent(state.prompt.id)}/restore`, {
      method: 'POST',
      body: { version: ver.trim(), scope: state.prompt.scope },
    });
    showToast(`✓ 已还原至 ${ver.trim()}`);
    await openPrompt(state.prompt.id, state.prompt.scope);
  } catch (e) {
    banner(`还原失败：${e.code} — ${e.message}`, 'error');
  }
}

async function deletePrompt() {
  if (!state.prompt) return;
  const id = state.prompt.id;
  const ok = await openModal({
    title: '确认软删除提示词',
    message: `确认软删除提示词 "${id}"？（文件将归档至插件 trash 目录，可恢复）`,
    confirmText: '软删除',
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/prompts/${encodeURIComponent(id)}`, { method: 'DELETE' });
    showToast(`✓ 已软删除 ${id}`);
    state.prompt = null;
    setDetailMode('prompts', 'list');
    $('promptEditorTitle').textContent = '未选择提示词';
    $('promptDescription').value = '';
    $('promptDescription').disabled = true;
    $('promptTemplate').value = '';
    $('promptTemplate').disabled = true;
    $('promptManifest').value = '{}';
    $('promptSave').disabled = true;
    $('promptHistoryBtn').disabled = true;
    $('promptRestoreBtn').disabled = true;
    $('promptDeleteBtn').disabled = true;
    await loadPrompts();
  } catch (e) {
    banner(`删除失败：${e.code} — ${e.message}`, 'error');
  }
}

async function promptHistory() {
  if (!state.prompt) return;
  const result = $('promptResult');
  try {
    const scope = state.prompt.scope ? `?scope=${encodeURIComponent(state.prompt.scope)}` : '';
    const { data } = await api(`/prompts/${encodeURIComponent(state.prompt.id)}/history${scope}`);
    result.className = 'result';
    result.textContent = pretty(data);
  } catch (e) {
    result.className = 'result error';
    result.textContent = `历史查询失败：${e.code} — ${e.message}`;
  }
}

async function lintPrompts() {
  const result = $('promptResult');
  try {
    const scope = $('promptsScope').value;
    const { data } = await api('/prompts/lint', { method: 'POST', body: scope ? { scope } : {} });
    result.className = 'result ok';
    result.textContent = pretty(data);
  } catch (e) {
    result.className = 'result error';
    result.textContent = `lint 未通过（${e.code}）\n${pretty(e.detail ?? e.message)}`;
  }
}

/* ---------------- 5. 工具与诊断 ---------------- */

async function loadExtensions() {
  const box = $('toolsExt');
  try {
    const { data, warnings } = await api('/tools/extensions');
    const txt = pretty(data);
    state.toolsLastOut = txt;
    $('toolsCopyOut').classList.remove('hidden');
    box.innerHTML = `<pre class="code">${esc(txt)}</pre>`;
    if (warnings.length) banner(warnings.join('；'), 'warn');
  } catch (e) {
    box.innerHTML = `<p class="hint">加载失败：${esc(e.message)}</p>`;
  }
}

async function runDiagnoseAudit() {
  const out = $('toolsAuditOut');
  out.classList.remove('hidden');
  out.textContent = '诊断中…';
  try {
    const { data } = await api('/tools/audit', { method: 'POST', body: {} });
    const txt = pretty(data);
    state.toolsLastOut = txt;
    $('toolsCopyOut').classList.remove('hidden');
    out.textContent = txt;
    banner('');
  } catch (e) {
    const txt = pretty({ code: e.code, message: e.message, detail: e.detail });
    state.toolsLastOut = txt;
    $('toolsCopyOut').classList.remove('hidden');
    out.textContent = txt;
    banner(`诊断失败：${e.code} — ${e.message}`, 'warn');
  }
}

async function loadAuditLog() {
  const panel = $('auditLogPanel');
  panel.classList.remove('hidden');
  try {
    const { data } = await api('/audit?limit=100');
    const entries = Array.isArray(data?.entries) ? data.entries : [];
    if (!entries.length) { panel.innerHTML = '<p class="hint">暂无审计记录。</p>'; return; }
    panel.innerHTML = `<table class="grid">
      <thead><tr><th>时间</th><th>操作</th><th>域</th><th>ID</th><th>版本</th><th>结果</th></tr></thead>
      <tbody>${entries.slice().reverse().map((a) => `<tr>
        <td class="mono" data-label="时间">${esc(a.time)}</td>
        <td class="mono" data-label="操作">${esc(a.action)}</td>
        <td class="mono" data-label="域">${esc(a.domain)}</td>
        <td class="mono" data-label="ID">${esc(a.id)}</td>
        <td class="mono" data-label="版本">${esc(a.expectedVersion || '—')} → ${esc(a.newVersion || '—')}</td>
        <td class="mono" data-label="结果">${esc(a.result)} (${esc(a.status)})</td>
      </tr>`).join('')}</tbody></table>`;
  } catch (e) {
    panel.innerHTML = `<p class="hint">加载失败：${esc(e.message)}</p>`;
  }
}

/* ---------------- 6. 凭据状态（只读键名） ---------------- */

async function loadCredentials() {
  const box = $('credList');
  box.innerHTML = '<p class="hint">加载中…</p>';
  try {
    const { data, warnings } = await api('/credentials/keys');
    const keys = Array.isArray(data?.keys) ? data.keys : [];
    if (!keys.length) {
      box.innerHTML = `<p class="hint">未发现凭据键${warnings.length ? `（${esc(warnings.join('；'))}）` : ''}。</p>`;
      return;
    }
    // 结构性保证：只渲染 name 与 isSet，绝不渲染任何 value。
    box.innerHTML = `<table class="grid">
      <thead><tr><th>键名</th><th>已设置</th><th>操作</th></tr></thead>
      <tbody>${keys.map((k) => `<tr>
        <td class="mono" data-label="键名">${esc(k.name)}</td>
        <td data-label="已设置"><span class="micro-flag${k.isSet ? '' : ' bad'}"><span class="dot dot-${k.isSet ? 'ok' : 'off'}" aria-hidden="true"></span>${k.isSet ? '已设置' : '未设置'}</span></td>
        <td data-label="操作"><button class="btn btn-xs btn-copy" data-copy-key="${esc(k.name)}" type="button">复制键名</button></td>
      </tr>`).join('')}</tbody></table>`;
    for (const btn of box.querySelectorAll('[data-copy-key]')) {
      btn.addEventListener('click', () => copyText(btn.dataset.copyKey, '凭据键名'));
    }
  } catch (e) {
    box.innerHTML = `<p class="hint">加载失败：${esc(e.message)}</p>`;
  }
}

/* ---------------- 绑定 ---------------- */

function bind() {
  for (const tab of document.querySelectorAll('.tab')) {
    tab.addEventListener('click', () => switchView(tab.dataset.view));
  }
  $('refreshBtn').addEventListener('click', () => {
    const active = document.querySelector('.tab.active')?.dataset.view || 'health';
    switchView(active, true);
  });

  $('profilesReload').addEventListener('click', loadProfiles);
  $('profileValidateBtn').addEventListener('click', validateProfile);
  $('profileCopyOut').addEventListener('click', () => copyText($('profileValidateOut').textContent, '校验结果'));

  $('booksReload').addEventListener('click', loadBooks);
  $('booksNewBtn').addEventListener('click', startCreateBook);
  $('booksScope').addEventListener('change', loadBooks);
  $('booksQuery').addEventListener('input', renderBooksTree);
  $('booksToggleTree').addEventListener('click', () => {
    state.booksCollapsed = !state.booksCollapsed;
    $('booksToggleTree').textContent = state.booksCollapsed ? '展开' : '折叠';
    $('booksToggleTree').setAttribute('aria-pressed', state.booksCollapsed ? 'true' : 'false');
    renderBooksTree();
  });
  $('booksLintAll').addEventListener('click', lintBooks);
  $('bookSave').addEventListener('click', saveBook);
  $('bookHistoryBtn').addEventListener('click', bookHistory);
  $('bookRenameBtn').addEventListener('click', renameBook);
  $('bookRestoreBtn').addEventListener('click', restoreBook);
  $('bookDeleteBtn').addEventListener('click', deleteBook);
  $('bookCopyId').addEventListener('click', () => state.book && copyText(state.book.id, 'Book ID'));
  $('bookCopyCli').addEventListener('click', () => state.book && copyText(`--books ${state.book.id}`, '--books 参数'));
  $('bookCopyContent').addEventListener('click', () => copyText($('bookEditor').value, '经验书正文'));

  $('promptsReload').addEventListener('click', loadPrompts);
  $('promptsNewBtn').addEventListener('click', startCreatePrompt);
  $('promptsScope').addEventListener('change', loadPrompts);
  $('promptsQuery').addEventListener('input', renderPromptsTree);
  $('promptsToggleTree').addEventListener('click', () => {
    state.promptsCollapsed = !state.promptsCollapsed;
    $('promptsToggleTree').textContent = state.promptsCollapsed ? '展开' : '折叠';
    $('promptsToggleTree').setAttribute('aria-pressed', state.promptsCollapsed ? 'true' : 'false');
    renderPromptsTree();
  });
  $('promptsLintAll').addEventListener('click', lintPrompts);
  $('promptSave').addEventListener('click', savePrompt);
  $('promptHistoryBtn').addEventListener('click', promptHistory);
  $('promptRenameBtn').addEventListener('click', renamePrompt);
  $('promptRestoreBtn').addEventListener('click', restorePrompt);
  $('promptDeleteBtn').addEventListener('click', deletePrompt);
  $('promptCopyId').addEventListener('click', () => state.prompt && copyText(state.prompt.id, 'Prompt ID'));
  $('promptCopyCli').addEventListener('click', () => state.prompt && copyText(`--prompt-template ${state.prompt.id}`, '--prompt-template 参数'));
  $('promptCopyTpl').addEventListener('click', () => copyText($('promptTemplate').value, '提示词模板'));
  $('promptCopyManifest').addEventListener('click', () => copyText($('promptManifest').value, 'Manifest JSON'));
  $('promptDescription').addEventListener('input', () => {
    try {
      const m = JSON.parse($('promptManifest').value || '{}');
      m.description = $('promptDescription').value;
      $('promptManifest').value = pretty(m);
    } catch { /* Manifest 非合法 JSON 时暂不覆盖 */ }
  });

  $('extReload').addEventListener('click', loadExtensions);
  $('auditDiagBtn').addEventListener('click', runDiagnoseAudit);
  $('auditLogBtn').addEventListener('click', loadAuditLog);
  $('toolsCopyOut').addEventListener('click', () => copyText(state.toolsLastOut, '诊断/扩展输出'));

  $('credReload').addEventListener('click', loadCredentials);

  // 移动端 Master-Detail：返回列表 + Bottom Sheet（<=768px 生效）
  setDetailMode('books', 'list');
  setDetailMode('prompts', 'list');
  $('booksBackBtn').addEventListener('click', () => setDetailMode('books', 'list'));
  $('promptsBackBtn').addEventListener('click', () => setDetailMode('prompts', 'list'));
  $('bookMoreBtn').addEventListener('click', () => openSheet('bookSheet'));
  $('promptMoreBtn').addEventListener('click', () => openSheet('promptSheet'));
  for (const sheet of document.querySelectorAll('.sheet')) {
    sheet.addEventListener('click', (e) => {
      if (e.target.closest('[data-sheet-close]')) closeSheet(sheet.id);
    });
  }
  for (const proxy of document.querySelectorAll('[data-proxy]')) {
    proxy.addEventListener('click', () => {
      const target = $(proxy.dataset.proxy);
      closeAllSheets();
      if (target && !target.disabled) target.click();
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeAllSheets();
  });
}

bind();
switchView(getSavedView());
