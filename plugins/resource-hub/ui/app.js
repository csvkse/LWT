import { apiRequest, fileDownloadUrl } from './api.js';
import {
  applySearchSnapshot,
  beginSearchRequest,
  collectBatchDownloadItems,
  createHubState,
  getSelectedFormat,
  setButtonBusy,
  setSelectedFormat,
  toggleResourceSelection,
  toggleSelectAllResources,
} from './state.js';

const state = createHubState();
let searchPollTimer = null;
let downloadPollTimer = null;
let previewTarget = null;

const $ = (id) => document.getElementById(id);

function showToast(msg, isError = false) {
  const el = $('banner-toast');
  el.textContent = msg;
  el.classList.remove('hidden', 'rh-banner-danger');
  if (isError) el.classList.add('rh-banner-danger');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), 4500);
}

function onSessionExpired() {
  state.sessionExpired = true;
  $('banner-session').classList.remove('hidden');
}

async function req(path, opts) {
  return apiRequest(path, opts, onSessionExpired);
}

function switchTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll('.rh-tab').forEach((btn) => {
    const active = btn.dataset.tab === tab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('.rh-panel').forEach((sec) => {
    sec.classList.toggle('hidden', sec.id !== `tab-${tab}`);
  });
  if (tab === 'downloads') loadDownloads();
  if (tab === 'library') loadFiles();
  if (tab === 'favorites') loadFavoritesAndHistory();
  if (tab === 'providers') loadProviders();
  if (tab === 'settings') loadSettings();
}

async function init() {
  document.querySelectorAll('.rh-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  $('search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    startSearch();
  });
  $('btn-cancel-search').addEventListener('click', cancelSearch);
  $('chk-select-all').addEventListener('change', (e) => {
    toggleSelectAllResources(state, e.target.checked);
    renderSearchResults();
  });
  $('btn-batch-download').addEventListener('click', batchDownload);
  $('btn-refresh-downloads').addEventListener('click', loadDownloads);
  $('btn-refresh-files').addEventListener('click', loadFiles);
  $('btn-merge-files').addEventListener('click', mergeSelectedFiles);
  $('btn-export-rag').addEventListener('click', () => exportIntegrationBundle('rag-jsonl'));
  $('btn-export-tts').addEventListener('click', () => exportIntegrationBundle('tts-segments'));
  $('library-search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    searchLocalLibrary();
  });
  $('btn-clear-history').addEventListener('click', clearHistory);
  $('btn-export-providers').addEventListener('click', exportProviders);
  $('btn-import-provider').addEventListener('click', importProvider);
  $('settings-form').addEventListener('submit', saveSettings);
  $('btn-test-aria2').addEventListener('click', testAria2);
  $('btn-close-preview').addEventListener('click', () => $('preview-modal').classList.add('hidden'));
  $('btn-preview-download').addEventListener('click', () => {
    if (previewTarget) enqueueSingle(previewTarget);
  });

  await Promise.all([loadTypes(), loadProviders(), loadDownloads(), loadFiles()]);
  downloadPollTimer = setInterval(() => {
    if (state.downloads.some((t) => !['Completed', 'Failed', 'Cancelled', 'Paused'].includes(t.state))) {
      loadDownloads();
      loadFiles();
    }
  }, 2500);
}

async function loadTypes() {
  try {
    const data = await req('types');
    state.types = data.types || [];
    const sel = $('filter-type');
    sel.innerHTML = '';
    const allOpt = document.createElement('option');
    allOpt.value = '';
    allOpt.textContent = '全部类型';
    sel.appendChild(allOpt);
    for (const t of state.types) {
      const opt = document.createElement('option');
      opt.value = t.id;
      opt.textContent = t.name;
      sel.appendChild(opt);
    }
  } catch (err) {
    showToast(`加载类型失败: ${err.message}`, true);
  }
}

async function loadProviders() {
  try {
    const data = await req('providers');
    state.providers = data.providers || [];
    renderSourceChips();
    renderProvidersList();
  } catch (err) {
    showToast(`加载来源失败: ${err.message}`, true);
  }
}

function renderSourceChips() {
  const bar = $('source-filter-bar');
  bar.innerHTML = '';
  for (const p of state.providers) {
    if (!p.enabled) continue;
    const chip = document.createElement('label');
    chip.className = 'rh-chip';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = state.selectedSourceIds.size === 0 || state.selectedSourceIds.has(p.id);
    cb.addEventListener('change', () => {
      if (state.selectedSourceIds.size === 0) {
        state.providers.filter((x) => x.enabled).forEach((x) => state.selectedSourceIds.add(x.id));
      }
      if (cb.checked) state.selectedSourceIds.add(p.id);
      else state.selectedSourceIds.delete(p.id);
    });
    const nameSpan = document.createElement('span');
    nameSpan.textContent = p.name;
    chip.append(cb, nameSpan);

    const st = state.sourceStatuses[p.id];
    if (st) {
      const pill = document.createElement('span');
      pill.className = 'rh-pill';
      if (st.status === 'ok') {
        pill.classList.add('rh-pill-ok');
        pill.textContent = `${(st.items || []).length} 条`;
      } else if (st.status === 'empty') {
        pill.textContent = '无结果';
      } else if (st.status === 'pending') {
        pill.classList.add('rh-pill-warn');
        pill.textContent = '查询中…';
      } else if (st.status === 'timeout') {
        pill.classList.add('rh-pill-err');
        pill.textContent = '超时';
      } else if (st.status === 'error') {
        pill.classList.add('rh-pill-err');
        pill.textContent = `失败: ${st.errorMsg || st.errorCode}`;
      } else {
        pill.textContent = st.status;
      }
      chip.appendChild(pill);
    }
    bar.appendChild(chip);
  }
}

async function startSearch() {
  clearInterval(searchPollTimer);
  const token = beginSearchRequest(state);
  const btn = $('btn-search');
  btn.disabled = true;
  btn.textContent = '搜索中…';
  $('btn-cancel-search').classList.remove('hidden');

  const body = {
    keyword: $('search-keyword').value.trim(),
    type: $('filter-type').value,
    format: $('filter-format').value,
    language: $('filter-lang').value,
    sourceIds: state.selectedSourceIds.size > 0 ? [...state.selectedSourceIds] : [],
  };

  try {
    const sess = await req('search', { method: 'POST', body });
    if (!applySearchSnapshot(state, token, sess)) return;
    renderSourceChips();
    renderSearchResults();

    if (sess.status === 'running') {
      searchPollTimer = setInterval(async () => {
        try {
          const snap = await req(`search/${encodeURIComponent(sess.id)}`);
          if (!applySearchSnapshot(state, token, snap)) {
            clearInterval(searchPollTimer);
            return;
          }
          renderSourceChips();
          renderSearchResults();
          if (snap.status !== 'running') {
            clearInterval(searchPollTimer);
            btn.disabled = false;
            btn.textContent = '搜索';
            $('btn-cancel-search').classList.add('hidden');
          }
        } catch {
          clearInterval(searchPollTimer);
          btn.disabled = false;
          btn.textContent = '搜索';
        }
      }, 400);
    } else {
      btn.disabled = false;
      btn.textContent = '搜索';
      $('btn-cancel-search').classList.add('hidden');
    }
  } catch (err) {
    btn.disabled = false;
    btn.textContent = '搜索';
    $('btn-cancel-search').classList.add('hidden');
    showToast(`搜索失败: ${err.message}`, true);
  }
}

async function cancelSearch() {
  clearInterval(searchPollTimer);
  if (state.activeSearchId) {
    await req(`search/${encodeURIComponent(state.activeSearchId)}`, { method: 'DELETE' }).catch(() => {});
  }
  $('btn-search').disabled = false;
  $('btn-search').textContent = '搜索';
  $('btn-cancel-search').classList.add('hidden');
}

function renderSearchResults() {
  const tbody = $('search-table-body');
  const cards = $('search-cards');
  tbody.innerHTML = '';
  cards.innerHTML = '';

  $('selection-count').textContent = `已选 ${state.selectedResourceIds.size} 项`;
  $('btn-batch-download').disabled = state.selectedResourceIds.size === 0;
  $('chk-select-all').checked = state.results.length > 0 && state.selectedResourceIds.size === state.results.length;

  if (state.results.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 6;
    td.className = 'rh-muted';
    td.textContent = state.searchStatus === 'running' ? '正在查询各来源…' : '暂无结果，请输入关键词并点击搜索。';
    tr.appendChild(td);
    tbody.appendChild(tr);
    const emptyCard = document.createElement('div');
    emptyCard.className = 'rh-muted';
    emptyCard.textContent = td.textContent;
    cards.appendChild(emptyCard);
    return;
  }

  for (const r of state.results) {
    const checked = state.selectedResourceIds.has(r.id);
    const authors = (r.authors && r.authors.length) ? r.authors.join(', ') : '佚名';
    const formatsText = (r.formats || []).map((f) => f.label || f.formatId).join(' / ') || '仅出处';
    const btnKey = `dl:${r.id}`;
    const isBusy = state.busyButtons.has(btnKey);
    const errText = state.buttonErrors.get(btnKey) || '';

    // Desktop row
    const tr = document.createElement('tr');
    const tdChk = document.createElement('td');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = checked;
    cb.addEventListener('change', () => {
      toggleResourceSelection(state, r.id, cb.checked);
      renderSearchResults();
    });
    tdChk.appendChild(cb);

    const tdTitle = document.createElement('td');
    const titleEl = document.createElement('div');
    titleEl.textContent = r.title;
    const edEl = document.createElement('div');
    edEl.className = 'rh-muted';
    edEl.textContent = [r.edition, r.language].filter(Boolean).join(' · ');
    tdTitle.append(titleEl, edEl);

    const tdAuthor = document.createElement('td');
    tdAuthor.textContent = authors;

    const tdSrc = document.createElement('td');
    const srcEl = document.createElement('div');
    srcEl.textContent = r.sourceId;
    const licEl = document.createElement('div');
    licEl.className = 'rh-muted';
    licEl.textContent = `${r.rightsStatus || 'unknown'}${r.license ? ' · ' + r.license : ''}`;
    tdSrc.append(srcEl, licEl);

    const tdFmt = document.createElement('td');
    tdFmt.appendChild(buildFormatControl(r, formatsText));

    const tdAct = document.createElement('td');
    tdAct.appendChild(buildItemActions(r, isBusy, errText));

    tr.append(tdChk, tdTitle, tdAuthor, tdSrc, tdFmt, tdAct);
    tbody.appendChild(tr);

    // Mobile card (shares exact same selection, format & action state)
    const card = document.createElement('div');
    card.className = 'rh-card';
    const head = document.createElement('div');
    head.className = 'rh-card-head';
    const mcb = document.createElement('input');
    mcb.type = 'checkbox';
    mcb.checked = checked;
    mcb.addEventListener('change', () => {
      toggleResourceSelection(state, r.id, mcb.checked);
      renderSearchResults();
    });
    const mTitle = document.createElement('strong');
    mTitle.textContent = r.title;
    head.append(mcb, mTitle);
    const meta = document.createElement('div');
    meta.className = 'rh-muted';
    meta.textContent = `${authors} · ${r.sourceId}`;
    card.append(head, meta, buildFormatControl(r, formatsText), buildItemActions(r, isBusy, errText));
    cards.appendChild(card);
  }
}

function buildFormatControl(r, fallbackText) {
  if (!r.formats || r.formats.length <= 1) {
    const span = document.createElement('span');
    span.textContent = fallbackText;
    return span;
  }
  const sel = document.createElement('select');
  sel.setAttribute('aria-label', `${r.title} 格式`);
  const current = getSelectedFormat(state, r);
  for (const f of r.formats) {
    const opt = document.createElement('option');
    opt.value = f.formatId;
    opt.textContent = f.label || f.formatId;
    if (f.formatId === current) opt.selected = true;
    sel.appendChild(opt);
  }
  sel.addEventListener('change', () => {
    setSelectedFormat(state, r.id, sel.value);
    renderSearchResults();
  });
  return sel;
}

function buildItemActions(r, isBusy, errText) {
  const wrap = document.createElement('div');
  wrap.className = 'rh-actions';

  const btnPrev = document.createElement('button');
  btnPrev.type = 'button';
  btnPrev.className = 'rh-btn';
  btnPrev.textContent = '预览';
  btnPrev.addEventListener('click', () => openPreview(r));
  wrap.appendChild(btnPrev);

  if (r.formats && r.formats.length > 0 && r.rightsStatus !== 'unknown') {
    const btnDl = document.createElement('button');
    btnDl.type = 'button';
    btnDl.className = 'rh-btn rh-btn-primary';
    btnDl.disabled = isBusy;
    btnDl.textContent = isBusy ? '入队中…' : '下载';
    btnDl.addEventListener('click', () => enqueueSingle(r));
    wrap.appendChild(btnDl);
  } else if (r.detailUrl) {
    const link = document.createElement('a');
    link.className = 'rh-btn';
    link.href = r.detailUrl;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = '查看出处';
    wrap.appendChild(link);
  }

  const btnFav = document.createElement('button');
  btnFav.type = 'button';
  btnFav.className = 'rh-btn';
  btnFav.textContent = '收藏';
  btnFav.addEventListener('click', () => addFavorite(r));
  wrap.appendChild(btnFav);

  if (errText) {
    const errEl = document.createElement('div');
    errEl.className = 'rh-pill rh-pill-err';
    errEl.textContent = errText;
    wrap.appendChild(errEl);
  }
  return wrap;
}

async function openPreview(r) {
  previewTarget = r;
  $('preview-title').textContent = r.title;
  $('preview-meta').textContent = '加载预览中…';
  $('preview-text').textContent = '';
  $('preview-warning').classList.add('hidden');
  $('preview-modal').classList.remove('hidden');

  const fmtId = getSelectedFormat(state, r);
  try {
    const data = await req(`resources/by-id/preview?id=${encodeURIComponent(r.id)}&formatId=${encodeURIComponent(fmtId)}`);
    $('preview-meta').textContent = `编码: ${data.encoding} · 许可: ${data.license || data.rightsStatus}${data.truncated ? ' · 仅展示前 16 KiB' : ''}`;
    $('preview-text').textContent = data.text || '(无可展示纯文本内容)';
    if (data.needsConfirm) {
      $('preview-warning').textContent = '编码识别不确定，未执行静默替换，请确认文本后再导出。';
      $('preview-warning').classList.remove('hidden');
    }
    const srcLink = $('preview-source-link');
    if (data.detailUrl) {
      srcLink.href = data.detailUrl;
      srcLink.classList.remove('hidden');
    } else {
      srcLink.classList.add('hidden');
    }
  } catch (err) {
    $('preview-meta').textContent = `预览失败: ${err.message}`;
  }
}

async function enqueueSingle(r) {
  const key = `dl:${r.id}`;
  setButtonBusy(state, key, true);
  renderSearchResults();
  const fmtId = getSelectedFormat(state, r);
  const scriptConvert = $('search-script-convert') ? $('search-script-convert').value : '';
  const options = { exportUtf8: true, keepOriginal: true };
  if (scriptConvert) options.scriptConvert = scriptConvert;
  try {
    await req('downloads', {
      method: 'POST',
      body: {
        resourceId: r.id,
        formatId: fmtId,
        options,
        idempotencyKey: `ui-${r.id}-${fmtId}-${scriptConvert || 'orig'}`,
      },
    });
    setButtonBusy(state, key, false);
    showToast(`已加入下载队列：${r.title}`);
    loadDownloads();
  } catch (err) {
    setButtonBusy(state, key, false, err.message);
    showToast(`入队失败: ${err.message}`, true);
  }
  renderSearchResults();
}

async function batchDownload() {
  const scriptConvert = $('search-script-convert') ? $('search-script-convert').value : '';
  const { items, skipped } = collectBatchDownloadItems(state, scriptConvert);
  if (items.length === 0) {
    if (skipped > 0) showToast(`已跳过 ${skipped} 项权限不明或无可下载格式的条目`, true);
    return;
  }
  const btn = $('btn-batch-download');
  btn.disabled = true;
  try {
    await req('downloads/batch', { method: 'POST', body: { items } });
    const msg = skipped > 0
      ? `已批量提交 ${items.length} 项任务（已跳过 ${skipped} 项权限不明条目）`
      : `已批量提交 ${items.length} 项下载任务`;
    showToast(msg);
    state.selectedResourceIds.clear();
    renderSearchResults();
    loadDownloads();
  } catch (err) {
    showToast(`批量入队失败: ${err.message}`, true);
  } finally {
    btn.disabled = state.selectedResourceIds.size === 0;
  }
}

async function loadDownloads() {
  try {
    const data = await req('downloads');
    state.downloads = data.tasks || [];
    $('badge-downloads').textContent = String(state.downloads.length);
    renderDownloads();
  } catch (err) {
    showToast(`加载下载队列失败: ${err.message}`, true);
  }
}

function renderDownloads() {
  const list = $('downloads-list');
  list.innerHTML = '';
  if (state.downloads.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'rh-card rh-muted';
    empty.textContent = '暂无下载任务。';
    list.appendChild(empty);
    return;
  }
  for (const t of state.downloads) {
    const card = document.createElement('div');
    card.className = 'rh-card';
    const title = document.createElement('strong');
    title.textContent = `${t.title} [${t.state}]`;
    const meta = document.createElement('div');
    meta.className = 'rh-muted';
    meta.textContent = `来源: ${t.sourceId} · 进度: ${t.bytesDownloaded}/${t.totalBytes || '?'} B · 版本: v${t.version}`;
    card.append(title, meta);
    if (t.errorMessage) {
      const err = document.createElement('div');
      err.className = 'rh-pill rh-pill-err';
      err.textContent = `${t.errorCode || 'ERR'}: ${t.errorMessage}`;
      card.appendChild(err);
    }
    const actions = document.createElement('div');
    actions.className = 'rh-actions';
    if (['Queued', 'Resolving', 'Downloading'].includes(t.state)) {
      const b = document.createElement('button');
      b.className = 'rh-btn';
      b.textContent = '暂停';
      b.onclick = () => taskAction(t.id, 'pause');
      actions.appendChild(b);
    }
    if (t.state === 'Paused') {
      const b = document.createElement('button');
      b.className = 'rh-btn rh-btn-primary';
      b.textContent = '恢复';
      b.onclick = () => taskAction(t.id, 'resume');
      actions.appendChild(b);
    }
    if (t.state === 'Failed' || t.state === 'Paused') {
      const b = document.createElement('button');
      b.className = 'rh-btn';
      b.textContent = '重试';
      b.onclick = () => taskAction(t.id, 'retry');
      actions.appendChild(b);
    }
    const del = document.createElement('button');
    del.className = 'rh-btn rh-btn-danger';
    del.textContent = ['Completed', 'Failed', 'Cancelled', 'Paused'].includes(t.state) ? '移除记录' : '取消';
    del.onclick = async () => {
      try {
        await req(`downloads/${encodeURIComponent(t.id)}`, { method: 'DELETE' });
        loadDownloads();
      } catch (err) {
        showToast(err.message, true);
      }
    };
    actions.appendChild(del);
    card.appendChild(actions);
    list.appendChild(card);
  }
}

async function taskAction(id, action) {
  try {
    await req(`downloads/${encodeURIComponent(id)}/${action}`, { method: 'POST' });
    loadDownloads();
  } catch (err) {
    showToast(`操作失败: ${err.message}`, true);
  }
}

async function loadFiles() {
  try {
    const data = await req('files');
    state.files = data.files || [];
    $('badge-files').textContent = String(state.files.length);
    renderFiles();
  } catch (err) {
    showToast(`加载本地库失败: ${err.message}`, true);
  }
}

function renderFiles() {
  const list = $('files-list');
  list.innerHTML = '';
  $('btn-merge-files').disabled = state.selectedFileIds.size < 2;
  if (state.files.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'rh-card rh-muted';
    empty.textContent = '本地库暂无文件。';
    list.appendChild(empty);
    return;
  }
  for (const f of state.files) {
    const card = document.createElement('div');
    card.className = 'rh-card';
    const head = document.createElement('div');
    head.className = 'rh-card-head';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = state.selectedFileIds.has(f.id);
    cb.onchange = () => {
      if (cb.checked) state.selectedFileIds.add(f.id);
      else state.selectedFileIds.delete(f.id);
      $('btn-merge-files').disabled = state.selectedFileIds.size < 2;
    };
    const title = document.createElement('strong');
    title.textContent = `${f.filename} (${f.kind})`;
    const link = document.createElement('a');
    link.className = 'rh-btn rh-btn-primary';
    link.href = fileDownloadUrl(f.id);
    link.download = f.filename;
    link.textContent = '保存到浏览器';
    head.append(cb, title, link);

    const meta = document.createElement('div');
    meta.className = 'rh-muted';
    meta.textContent = `大小: ${f.size} B · 编码: ${f.encoding || '原始'} · SHA256: ${(f.sha256 || '').slice(0, 12)}…`;

    const actions = document.createElement('div');
    actions.className = 'rh-actions';
    if ((f.mime || '').startsWith('text/') || (f.filename || '').endsWith('.txt')) {
      for (const [mode, label] of [['s2t', '转繁体导出'], ['t2s', '转简体导出']]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'rh-btn';
        b.textContent = label;
        b.onclick = async () => {
          try {
            await req(`files/${encodeURIComponent(f.id)}/convert`, { method: 'POST', body: { mode } });
            showToast(`${f.filename} 已完成 ${mode} 转换并导出`);
            loadFiles();
          } catch (err) {
            showToast(`转换失败: ${err.message}`, true);
          }
        };
        actions.appendChild(b);
      }
    }
    const btnDav = document.createElement('button');
    btnDav.type = 'button';
    btnDav.className = 'rh-btn';
    btnDav.textContent = '推送 WebDAV';
    btnDav.onclick = async () => {
      try {
        const res = await req(`files/${encodeURIComponent(f.id)}/remote-export`, { method: 'POST', body: { target: 'webdav' } });
        showToast(`已推送至 WebDAV: ${res.remotePath}`);
      } catch (err) {
        showToast(`远程推送失败: ${err.message}`, true);
      }
    };
    actions.appendChild(btnDav);

    card.append(head, meta, actions);
    list.appendChild(card);
  }
}

async function exportIntegrationBundle(format) {
  try {
    const fileIds = [...state.selectedFileIds];
    const saved = await req('integrations/export', {
      method: 'POST',
      body: { format, fileIds, title: `export-${format}` },
    });
    showToast(`安全导出完成：${saved.filename}`);
    loadFiles();
  } catch (err) {
    showToast(`安全导出失败: ${err.message}`, true);
  }
}

async function mergeSelectedFiles() {
  try {
    await req('files/merge', {
      method: 'POST',
      body: { fileIds: [...state.selectedFileIds], title: '合集导出' },
    });
    state.selectedFileIds.clear();
    showToast('章节合并导出完成');
    loadFiles();
  } catch (err) {
    showToast(`合并失败: ${err.message}`, true);
  }
}

async function searchLocalLibrary() {
  const q = $('library-search-input').value.trim();
  const box = $('library-hits');
  if (!q) {
    box.classList.add('hidden');
    return;
  }
  try {
    const data = await req(`library/search?q=${encodeURIComponent(q)}`);
    box.innerHTML = '';
    box.classList.remove('hidden');
    const hits = data.hits || [];
    const h = document.createElement('div');
    h.textContent = `全文命中 ${hits.length} 条：`;
    box.appendChild(h);
    for (const hit of hits) {
      const row = document.createElement('div');
      row.className = 'rh-muted';
      row.textContent = `[${hit.filename}:${hit.line}] ${hit.snippet}`;
      box.appendChild(row);
    }
  } catch (err) {
    showToast(`全文检索失败: ${err.message}`, true);
  }
}

async function addFavorite(r) {
  try {
    await req('favorites', {
      method: 'POST',
      body: {
        resourceId: r.id,
        sourceId: r.sourceId,
        title: r.title,
        authors: r.authors || [],
        type: r.type,
        edition: r.edition || '',
        detailUrl: r.detailUrl || '',
      },
    });
    showToast(`已收藏：${r.title}`);
  } catch (err) {
    showToast(`收藏失败: ${err.message}`, true);
  }
}

async function loadFavoritesAndHistory() {
  try {
    const [favs, hist] = await Promise.all([req('favorites'), req('history')]);
    const fl = $('favorites-list');
    fl.innerHTML = '';
    for (const f of favs.favorites || []) {
      const card = document.createElement('div');
      card.className = 'rh-card';
      const title = document.createElement('strong');
      title.textContent = f.title;
      const btn = document.createElement('button');
      btn.className = 'rh-btn rh-btn-danger';
      btn.textContent = '取消收藏';
      btn.onclick = async () => {
        await req(`favorites/${encodeURIComponent(f.id)}`, { method: 'DELETE' });
        loadFavoritesAndHistory();
      };
      card.append(title, btn);
      fl.appendChild(card);
    }
    const hl = $('history-list');
    hl.innerHTML = '';
    for (const h of hist.history || []) {
      const card = document.createElement('div');
      card.className = 'rh-card';
      card.textContent = `${h.keyword} (${h.type || '全部类型'})`;
      card.style.cursor = 'pointer';
      card.onclick = () => {
        $('search-keyword').value = h.keyword;
        switchTab('search');
        startSearch();
      };
      hl.appendChild(card);
    }
  } catch (err) {
    showToast(`加载收藏与历史失败: ${err.message}`, true);
  }
}

async function clearHistory() {
  await req('history', { method: 'DELETE' });
  loadFavoritesAndHistory();
}

function renderProvidersList() {
  const list = $('providers-list');
  list.innerHTML = '';
  for (const p of state.providers) {
    const card = document.createElement('div');
    card.className = 'rh-card';
    const title = document.createElement('strong');
    title.textContent = `${p.name} (${p.id} · ${p.adapter})`;
    const meta = document.createElement('div');
    meta.className = 'rh-muted';
    meta.textContent = `状态: ${p.enabled ? '启用' : '禁用'} · 能力: ${(p.capabilities || []).join(', ')} · 许可: ${p.rightsStatus}`;
    const actions = document.createElement('div');
    actions.className = 'rh-actions';

    const btnTest = document.createElement('button');
    btnTest.className = 'rh-btn';
    btnTest.textContent = '健康检查';
    btnTest.onclick = async () => {
      try {
        const res = await req(`providers/${encodeURIComponent(p.id)}/test`, { method: 'POST' });
        showToast(`${p.name}: ${res.status} (${res.message})`, !res.healthy);
      } catch (err) {
        showToast(err.message, true);
      }
    };
    actions.appendChild(btnTest);

    if (p.adapter === 'git-tree' || p.adapter === 'json-dataset') {
      const btnSync = document.createElement('button');
      btnSync.className = 'rh-btn';
      btnSync.textContent = '同步索引';
      btnSync.onclick = async () => {
        try {
          const res = await req(`providers/${encodeURIComponent(p.id)}/sync`, { method: 'POST' });
          showToast(`${p.name}: ${res.description}`);
        } catch (err) {
          showToast(err.message, true);
        }
      };
      actions.appendChild(btnSync);
    }

    const btnToggle = document.createElement('button');
    btnToggle.className = 'rh-btn';
    btnToggle.textContent = p.enabled ? '禁用' : '启用';
    btnToggle.onclick = async () => {
      try {
        const cfg = await req(`providers/${encodeURIComponent(p.id)}`);
        cfg.enabled = !p.enabled;
        await req(`providers/${encodeURIComponent(p.id)}`, { method: 'PUT', body: cfg });
        showToast(`${p.name} 已${cfg.enabled ? '启用' : '禁用'}`);
        loadProviders();
      } catch (err) {
        showToast(`切换状态失败: ${err.message}`, true);
      }
    };
    actions.appendChild(btnToggle);

    const btnEdit = document.createElement('button');
    btnEdit.className = 'rh-btn';
    btnEdit.textContent = '编辑配置';
    btnEdit.onclick = async () => {
      try {
        const cfg = await req(`providers/${encodeURIComponent(p.id)}`);
        $('provider-import-json').value = JSON.stringify(cfg, null, 2);
        $('chk-import-overwrite').checked = true;
        showToast(`已载入 ${p.id} 配置到下方编辑器`);
      } catch (err) {
        showToast(`读取配置失败: ${err.message}`, true);
      }
    };
    actions.appendChild(btnEdit);

    if (!p.builtin) {
      const btnDel = document.createElement('button');
      btnDel.className = 'rh-btn rh-btn-danger';
      btnDel.textContent = '删除';
      btnDel.onclick = async () => {
        try {
          await req(`providers/${encodeURIComponent(p.id)}`, { method: 'DELETE' });
          showToast(`已删除自定义来源 ${p.id}（历史本地文件已保留）`);
          loadProviders();
        } catch (err) {
          showToast(`删除失败: ${err.message}`, true);
        }
      };
      actions.appendChild(btnDel);
    }

    card.append(title, meta, actions);
    list.appendChild(card);
  }
}

async function exportProviders() {
  try {
    const data = await req('providers/export');
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'resource-hub-providers.json';
    a.click();
    URL.revokeObjectURL(a.href);
  } catch (err) {
    showToast(`导出失败: ${err.message}`, true);
  }
}

async function importProvider() {
  const raw = $('provider-import-json').value.trim();
  if (!raw) return;
  try {
    const cfg = JSON.parse(raw);
    await req('providers/import', {
      method: 'POST',
      body: {
        config: cfg,
        overwrite: $('chk-import-overwrite').checked,
        testFirst: $('chk-import-test').checked,
      },
    });
    showToast(`来源 ${cfg.id} 导入成功`);
    loadProviders();
  } catch (err) {
    showToast(`导入失败: ${err.message}`, true);
  }
}

async function loadSettings() {
  try {
    const [s, caps] = await Promise.all([req('settings'), req('integrations/capabilities')]);
    state.settings = s;
    state.capabilities = caps.capabilities || [];
    $('set-prefer-format').value = s.preferFormat || 'txt';
    $('set-script-convert').value = s.defaultScriptConvert || '';
    $('set-export-utf8').checked = Boolean(s.defaultExportUtf8);
    $('set-keep-original').checked = Boolean(s.keepOriginal);
    $('set-max-global').value = String(s.maxConcurrentGlobal || 4);
    $('set-max-host').value = String(s.maxConcurrentPerHost || 2);

    const re = s.remoteExport || {};
    const wd = re.webdav || {};
    $('set-remote-enabled').checked = Boolean(re.enabled);
    $('set-webdav-endpoint').value = wd.endpoint || '';
    $('set-webdav-hosts').value = (wd.allowedHosts || []).join(',');
    $('set-webdav-user-ref').value = wd.usernameRef || '';
    $('set-webdav-pass-ref').value = wd.passwordRef || '';

    const a2 = s.aria2 || {};
    $('set-aria2-enabled').checked = Boolean(a2.enabled);
    $('set-aria2-endpoint').value = a2.rpcEndpoint || '';
    $('set-aria2-loopback').checked = Boolean(a2.allowLoopback);
    $('set-aria2-secret-ref').value = a2.secretRef || '';

    const integ = s.integrations || {};
    $('set-mcp-enabled').checked = Boolean(integ.mcpEnabled);
    $('set-safe-export-enabled').checked = integ.safeExportEnabled !== false;

    const capBox = $('integrations-capabilities');
    capBox.innerHTML = '';
    for (const c of state.capabilities) {
      const row = document.createElement('div');
      row.className = 'rh-muted';
      row.textContent = `${c.name} [${c.enabled ? '已启用' : '默认关闭'} · ${c.mode}]：${c.description}`;
      capBox.appendChild(row);
    }
  } catch (err) {
    showToast(`加载设置失败: ${err.message}`, true);
  }
}

async function saveSettings(e) {
  e.preventDefault();
  const hosts = $('set-webdav-hosts').value.split(',').map((x) => x.trim()).filter(Boolean);
  const payload = {
    ...(state.settings || {}),
    preferFormat: $('set-prefer-format').value,
    defaultScriptConvert: $('set-script-convert').value,
    defaultExportUtf8: $('set-export-utf8').checked,
    keepOriginal: $('set-keep-original').checked,
    maxConcurrentGlobal: Number($('set-max-global').value),
    maxConcurrentPerHost: Number($('set-max-host').value),
    remoteExport: {
      ...((state.settings && state.settings.remoteExport) || {}),
      enabled: $('set-remote-enabled').checked,
      webdav: {
        ...((state.settings && state.settings.remoteExport && state.settings.remoteExport.webdav) || {}),
        endpoint: $('set-webdav-endpoint').value.trim(),
        allowedHosts: hosts,
        usernameRef: $('set-webdav-user-ref').value.trim(),
        passwordRef: $('set-webdav-pass-ref').value.trim(),
      },
    },
    aria2: {
      ...((state.settings && state.settings.aria2) || {}),
      enabled: $('set-aria2-enabled').checked,
      rpcEndpoint: $('set-aria2-endpoint').value.trim(),
      allowLoopback: $('set-aria2-loopback').checked,
      secretRef: $('set-aria2-secret-ref').value.trim(),
    },
    integrations: {
      mcpEnabled: $('set-mcp-enabled').checked,
      mcpAllowWrite: false,
      safeExportEnabled: $('set-safe-export-enabled').checked,
      externalWritesEnabled: false,
    },
  };
  try {
    await req('settings', { method: 'PUT', body: payload });
    showToast('设置已保存');
    loadSettings();
  } catch (err) {
    showToast(`保存失败: ${err.message}`, true);
  }
}

async function testAria2() {
  try {
    const res = await req('aria2/test', { method: 'POST' });
    showToast(`aria2 连通正常，版本: ${res.version}`);
  } catch (err) {
    showToast(`aria2 检测失败: ${err.message}`, true);
  }
}

init();
