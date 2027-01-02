// 插件绑定总览、手动同步与冲突裁决面板（纯原生 ESM）

const STATE_META = {
  BOUND: { label: '已绑定', tone: 'ok' },
  SYNCING: { label: '同步中', tone: 'accent' },
  BINDING: { label: '初始化中', tone: 'accent' },
  VALIDATING: { label: '校验中', tone: 'accent' },
  UNBINDING: { label: '解绑中', tone: 'accent' },
  DRIFTED: { label: '已漂移', tone: 'warn' },
  CONFLICT: { label: '存在冲突', tone: 'danger' },
  ERROR: { label: '异常', tone: 'danger' },
  UNBOUND: { label: '未绑定', tone: 'muted' },
};

const STRATEGY_LABEL = {
  mirror_one_way: '单向镜像 (mirror_one_way)',
  bidir_incremental: '双向增量 (bidir_incremental)',
  on_demand_snapshot: '按需快照 (on_demand_snapshot)',
  symlink_bind: '符号链接 (symlink_bind)',
};

const POLICY_LABEL = {
  keep_both_rename: '保留双方并重命名副本 (keep_both_rename)',
  source_wins: '以源插件为准 (source_wins)',
  obsidian_wins: '以 Obsidian 笔记库为准 (obsidian_wins)',
  manual: '人工裁决 (manual)',
};

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function createBindingsPanel({
  modalEl,
  resolveModalEl,
  api,
  getVaults,
  getActiveVaultId,
  onJumpToFolder,
  toast,
  formatTime,
}) {
  const st = {
    bindings: [],
    loading: false,
    stateFilter: '',
    search: '',
    busyIds: new Set(),
    resolveTarget: null,
    resolvePolicy: 'keep_both_rename',
    resolveSelectedPaths: new Set(),
    resolveAllowMassDelete: false,
    resolving: false,
  };

  function vaultNameById(id) {
    const v = (getVaults() || []).find((x) => x.id === id);
    return v ? v.name : id;
  }

  async function loadBindings() {
    st.loading = true;
    render();
    try {
      const data = await api('bindings');
      st.bindings = Array.isArray(data.bindings) ? data.bindings : [];
    } catch (e) {
      toast(`加载插件绑定失败: ${e.message}`, true);
    } finally {
      st.loading = false;
      render();
    }
  }

  async function handleSync(rec, forceFull = false) {
    if (st.busyIds.has(rec.id)) return;
    st.busyIds.add(rec.id);
    render();
    try {
      const res = await api(`bindings/${encodeURIComponent(rec.id)}/sync`, {
        method: 'POST',
        body: JSON.stringify({ trigger: 'manual_ui', forceFull }),
      });
      const r = res.result || {};
      const summary = `+${r.added || 0} / ~${r.updated || 0} / -${r.deleted || 0}${r.appliedBack ? ` / 回写 ${r.appliedBack}` : ''}`;
      if (r.state === 'CONFLICT' || (r.conflicts && r.conflicts.length)) {
        toast(`同步检测到冲突（${r.conflicts?.length || 1} 项），请执行冲突裁决`, true);
      } else if (r.state === 'ERROR') {
        toast(`同步失败：${r.errorMessage || r.errorCode || '未知错误'}`, true);
      } else {
        toast(`同步完成：${summary}`);
      }
      await loadBindings();
    } catch (e) {
      toast(`同步失败: ${e.message}`, true);
    } finally {
      st.busyIds.delete(rec.id);
      render();
    }
  }

  async function handleUnbind(rec) {
    if (st.busyIds.has(rec.id)) return;
    const ok = window.confirm(`确定解除「${rec.sourcePluginId} / ${rec.slotId}」与「${vaultNameById(rec.vaultId)} / ${rec.targetSubdir}」的绑定吗？\n\n默认保留笔记库中的现有文件（keep_files）。`);
    if (!ok) return;
    const trashFiles = window.confirm('是否同时将该绑定目录下的笔记移入 .trash/ 回收站？\n\n点击「确定」= 移入回收站 (trash_files)\n点击「取消」= 保留笔记文件 (keep_files)');
    const cleanupMode = trashFiles ? 'trash_files' : 'keep_files';

    st.busyIds.add(rec.id);
    render();
    try {
      await api(`bindings/${encodeURIComponent(rec.id)}?cleanupMode=${encodeURIComponent(cleanupMode)}`, {
        method: 'DELETE',
      });
      toast(`已解绑（${cleanupMode === 'trash_files' ? '文件已移入回收站' : '已保留笔记文件'}）`);
      await loadBindings();
    } catch (e) {
      toast(`解绑失败: ${e.message}`, true);
    } finally {
      st.busyIds.delete(rec.id);
      render();
    }
  }

  function openResolveModal(rec) {
    st.resolveTarget = rec;
    st.resolvePolicy = rec.conflictPolicy && rec.conflictPolicy !== 'manual' ? rec.conflictPolicy : 'keep_both_rename';
    st.resolveSelectedPaths = new Set((rec.conflicts || []).map((c) => c.path));
    st.resolveAllowMassDelete = rec.lastErrorCode === 'MASS_DELETE_GUARD';
    renderResolveModal();
    resolveModalEl.classList.remove('hidden');
  }

  function closeResolveModal() {
    resolveModalEl.classList.add('hidden');
    st.resolveTarget = null;
  }

  async function submitResolve() {
    const rec = st.resolveTarget;
    if (!rec || st.resolving) return;
    st.resolving = true;
    renderResolveModal();
    try {
      const payload = {
        policy: st.resolvePolicy,
        allowMassDelete: Boolean(st.resolveAllowMassDelete),
      };
      if (rec.conflicts?.length && st.resolveSelectedPaths.size > 0 && st.resolveSelectedPaths.size < rec.conflicts.length) {
        payload.paths = Array.from(st.resolveSelectedPaths);
      }
      const res = await api(`bindings/${encodeURIComponent(rec.id)}/resolve`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      const r = res.result || {};
      if (r.state === 'ERROR') {
        toast(`裁决失败：${r.errorMessage || r.errorCode || '未知错误'}`, true);
      } else {
        toast(`冲突裁决已完成（当前状态：${r.state || 'BOUND'}）`);
        closeResolveModal();
      }
      await loadBindings();
    } catch (e) {
      toast(`裁决失败: ${e.message}`, true);
    } finally {
      st.resolving = false;
      if (st.resolveTarget) renderResolveModal();
    }
  }

  function renderResolveModal() {
    if (!resolveModalEl || !st.resolveTarget) return;
    const rec = st.resolveTarget;
    const conflicts = rec.conflicts || [];
    resolveModalEl.innerHTML = `
      <div class="modal-card modal-lg">
        <div class="modal-header">
          <h3>⚖️ 冲突裁决 — ${escapeHtml(rec.sourcePluginId)} / ${escapeHtml(rec.slotId)}</h3>
          <button class="icon-btn" data-bd-res-close aria-label="关闭">×</button>
        </div>
        <div class="modal-body">
          <div class="info-box">
            <div><strong>目标路径：</strong>${escapeHtml(vaultNameById(rec.vaultId))} / <code>${escapeHtml(rec.targetSubdir)}</code></div>
            <div><strong>当前状态：</strong><code>${escapeHtml(rec.state)}</code>${rec.lastError ? ` · <span class="ak-text-danger">${escapeHtml(rec.lastError)}</span>` : ''}</div>
          </div>

          <label class="ak-field-label">
            <span>裁决策略</span>
            <select id="bd-res-policy" class="text-input">
              <option value="keep_both_rename" ${st.resolvePolicy === 'keep_both_rename' ? 'selected' : ''}>${escapeHtml(POLICY_LABEL.keep_both_rename)}</option>
              <option value="source_wins" ${st.resolvePolicy === 'source_wins' ? 'selected' : ''}>${escapeHtml(POLICY_LABEL.source_wins)}</option>
              <option value="obsidian_wins" ${st.resolvePolicy === 'obsidian_wins' ? 'selected' : ''}>${escapeHtml(POLICY_LABEL.obsidian_wins)}</option>
            </select>
          </label>

          ${conflicts.length ? `
            <div class="ak-field-label">
              <span>待裁决冲突项（${st.resolveSelectedPaths.size} / ${conflicts.length}）</span>
              <div class="bd-conflict-list">
                ${conflicts.map((c) => `
                  <label class="bd-conflict-item">
                    <input type="checkbox" data-bd-res-path="${escapeHtml(c.path)}" ${st.resolveSelectedPaths.has(c.path) ? 'checked' : ''} />
                    <div class="min-w-0 flex-1">
                      <div class="ak-mono text-xs">${escapeHtml(c.path)}</div>
                      <div class="muted text-xs">${escapeHtml(c.reason || '双向并发修改冲突')}${c.detectedAt ? ` · ${escapeHtml(formatTime(c.detectedAt))}` : ''}</div>
                    </div>
                  </label>
                `).join('')}
              </div>
            </div>
          ` : '<div class="muted text-xs">当前无逐文件冲突明细，将按所选策略执行整体恢复与重同步。</div>'}

          <label class="checkbox-row">
            <input id="bd-res-mass-del" type="checkbox" ${st.resolveAllowMassDelete ? 'checked' : ''} />
            <span>允许放行批量删除保护（<code>allowMassDelete</code>，仅在确认大规模删除合法时勾选）</span>
          </label>
        </div>
        <div class="modal-footer">
          <button class="btn" data-bd-res-close>取消</button>
          <button class="btn btn-primary" id="bd-res-submit" ${st.resolving ? 'disabled' : ''}>${st.resolving ? '裁决执行中…' : '执行裁决并同步'}</button>
        </div>
      </div>
    `;

    resolveModalEl.querySelectorAll('[data-bd-res-close]').forEach((b) => b.addEventListener('click', closeResolveModal));
    resolveModalEl.querySelector('#bd-res-policy')?.addEventListener('change', (e) => { st.resolvePolicy = e.target.value; });
    resolveModalEl.querySelector('#bd-res-mass-del')?.addEventListener('change', (e) => { st.resolveAllowMassDelete = e.target.checked; });
    resolveModalEl.querySelectorAll('[data-bd-res-path]').forEach((el) => {
      el.addEventListener('change', () => {
        const p = el.dataset.bdResPath;
        if (el.checked) st.resolveSelectedPaths.add(p);
        else st.resolveSelectedPaths.delete(p);
      });
    });
    resolveModalEl.querySelector('#bd-res-submit')?.addEventListener('click', () => submitResolve());
  }

  function render() {
    if (!modalEl) return;
    const q = st.search.trim().toLowerCase();
    const list = st.bindings.filter((b) => {
      if (st.stateFilter && b.state !== st.stateFilter) return false;
      if (!q) return true;
      return (b.sourcePluginId || '').toLowerCase().includes(q)
        || (b.slotId || '').toLowerCase().includes(q)
        || (b.targetSubdir || '').toLowerCase().includes(q)
        || vaultNameById(b.vaultId).toLowerCase().includes(q);
    });

    const boundCount = st.bindings.filter((b) => b.state === 'BOUND').length;
    const conflictCount = st.bindings.filter((b) => b.state === 'CONFLICT' || (b.conflicts && b.conflicts.length > 0)).length;
    const errorCount = st.bindings.filter((b) => b.state === 'ERROR' || b.state === 'DRIFTED').length;

    const cardsHtml = st.loading
      ? '<div class="ak-empty">正在加载插件绑定列表…</div>'
      : !list.length
        ? `<div class="ak-empty">${st.bindings.length ? '无匹配的绑定记录' : '暂无已注册的跨插件 Obsidian 绑定。可在支持绑定的插件（如 signal-watch、resource-hub、story-studio）中发起绑定。'}</div>`
        : list.map((b) => {
          const sm = STATE_META[b.state] || { label: b.state || '未知', tone: 'muted' };
          const busy = st.busyIds.has(b.id);
          const hasConflict = b.state === 'CONFLICT' || (b.conflicts && b.conflicts.length > 0) || b.lastErrorCode === 'MASS_DELETE_GUARD';
          const canJump = Boolean(onJumpToFolder && b.vaultId === getActiveVaultId());
          return `
            <div class="ak-card bd-card ${hasConflict ? 'bd-card-conflict' : ''}">
              <div class="ak-card-top">
                <div class="ak-card-title-wrap">
                  <span class="ak-card-name">${escapeHtml(b.sourcePluginId)}</span>
                  <span class="ak-badge ak-ch-mcp">${escapeHtml(b.slotId)}</span>
                  <span class="ak-badge ak-tone-${sm.tone}">${escapeHtml(sm.label)} (${escapeHtml(b.state)})</span>
                  <span class="ak-badge ak-tone-muted">${escapeHtml(STRATEGY_LABEL[b.strategy] || b.strategy)}</span>
                </div>
                <div class="ak-card-actions">
                  ${canJump ? `<button class="btn btn-sm" data-bd-jump="${escapeHtml(b.targetSubdir)}">定位目录</button>` : ''}
                  <button class="btn btn-primary btn-sm" data-bd-sync="${escapeHtml(b.id)}" ${busy ? 'disabled' : ''}>${busy ? '同步中…' : '立即同步'}</button>
                  ${hasConflict ? `<button class="btn btn-sm bd-btn-resolve" data-bd-resolve="${escapeHtml(b.id)}" ${busy ? 'disabled' : ''}>冲突裁决</button>` : ''}
                  <button class="btn btn-danger btn-sm" data-bd-unbind="${escapeHtml(b.id)}" ${busy ? 'disabled' : ''}>解绑</button>
                </div>
              </div>
              <div class="ak-card-meta">
                <span><strong>目标 Vault：</strong>${escapeHtml(vaultNameById(b.vaultId))}</span>
                <span><strong>目标子目录：</strong><code>${escapeHtml(b.targetSubdir)}</code></span>
                <span><strong>冲突策略：</strong>${escapeHtml(b.conflictPolicy || 'default')}</span>
                <span><strong>文件数：</strong>${b.stats?.totalFiles ?? 0}（已同步 ${b.stats?.syncedCount ?? 0}）</span>
              </div>
              ${b.lastError ? `<div class="bd-error-line"><strong>最近错误：</strong>${b.lastErrorCode ? `<code>${escapeHtml(b.lastErrorCode)}</code> ` : ''}${escapeHtml(b.lastError)}</div>` : ''}
              ${b.conflicts?.length ? `
                <div class="bd-conflict-preview">
                  <strong>待裁决冲突 (${b.conflicts.length})：</strong>
                  ${b.conflicts.slice(0, 3).map((c) => `<code>${escapeHtml(c.path)}</code>`).join(' ')}
                  ${b.conflicts.length > 3 ? `<span class="muted">等 ${b.conflicts.length} 个文件</span>` : ''}
                </div>
              ` : ''}
              <div class="ak-card-foot muted text-xs">
                <span>最近同步：${b.lastSyncedAt ? escapeHtml(formatTime(b.lastSyncedAt)) : '尚未同步'}</span>
                ${b.stats?.lastSyncDurationMs ? `<span>耗时：${b.stats.lastSyncDurationMs}ms</span>` : ''}
                <span>绑定 ID：<code>${escapeHtml(b.id)}</code></span>
              </div>
            </div>
          `;
        }).join('');

    modalEl.innerHTML = `
      <div class="modal-card modal-xl ak-modal-card">
        <div class="modal-header">
          <h3>🔗 插件绑定总览与冲突裁决</h3>
          <button class="icon-btn" data-bd-close aria-label="关闭">×</button>
        </div>
        <div class="modal-body ak-modal-body">
          <div class="ak-stats-row">
            <div class="ak-stat"><span class="ak-stat-num">${st.bindings.length}</span><span class="ak-stat-lbl">总绑定数</span></div>
            <div class="ak-stat"><span class="ak-stat-num ak-text-ok">${boundCount}</span><span class="ak-stat-lbl">正常已绑定</span></div>
            <div class="ak-stat"><span class="ak-stat-num ak-text-danger">${conflictCount}</span><span class="ak-stat-lbl">待裁决冲突</span></div>
            <div class="ak-stat"><span class="ak-stat-num ak-text-warn">${errorCount}</span><span class="ak-stat-lbl">漂移 / 异常</span></div>
          </div>
          <div class="ak-toolbar">
            <input id="bd-search" class="text-input flex-1" placeholder="按源插件、槽位、Vault 或子目录筛选…" value="${escapeHtml(st.search)}" autocomplete="off" />
            <select id="bd-state-filter" class="select-input">
              <option value="" ${!st.stateFilter ? 'selected' : ''}>全部状态</option>
              <option value="BOUND" ${st.stateFilter === 'BOUND' ? 'selected' : ''}>BOUND（已绑定）</option>
              <option value="CONFLICT" ${st.stateFilter === 'CONFLICT' ? 'selected' : ''}>CONFLICT（冲突）</option>
              <option value="DRIFTED" ${st.stateFilter === 'DRIFTED' ? 'selected' : ''}>DRIFTED（漂移）</option>
              <option value="ERROR" ${st.stateFilter === 'ERROR' ? 'selected' : ''}>ERROR（异常）</option>
              <option value="SYNCING" ${st.stateFilter === 'SYNCING' ? 'selected' : ''}>SYNCING（同步中）</option>
            </select>
            <button class="btn btn-sm" id="bd-btn-refresh">刷新</button>
          </div>
          <div class="ak-list">${cardsHtml}</div>
        </div>
      </div>
    `;

    bindEvents();
  }

  function bindEvents() {
    modalEl.querySelector('[data-bd-close]')?.addEventListener('click', close);
    modalEl.querySelector('#bd-btn-refresh')?.addEventListener('click', () => loadBindings());
    modalEl.querySelector('#bd-state-filter')?.addEventListener('change', (e) => {
      st.stateFilter = e.target.value;
      render();
    });
    const searchEl = modalEl.querySelector('#bd-search');
    searchEl?.addEventListener('input', (e) => {
      st.search = e.target.value;
      const pos = e.target.selectionStart;
      render();
      const nextEl = modalEl.querySelector('#bd-search');
      if (nextEl) { nextEl.focus(); nextEl.setSelectionRange(pos, pos); }
    });

    modalEl.querySelectorAll('[data-bd-jump]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const dir = btn.dataset.bdJump;
        close();
        if (onJumpToFolder) onJumpToFolder(dir);
      });
    });
    modalEl.querySelectorAll('[data-bd-sync]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rec = st.bindings.find((x) => x.id === btn.dataset.bdSync);
        if (rec) void handleSync(rec, false);
      });
    });
    modalEl.querySelectorAll('[data-bd-resolve]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rec = st.bindings.find((x) => x.id === btn.dataset.bdResolve);
        if (rec) openResolveModal(rec);
      });
    });
    modalEl.querySelectorAll('[data-bd-unbind]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rec = st.bindings.find((x) => x.id === btn.dataset.bdUnbind);
        if (rec) void handleUnbind(rec);
      });
    });
  }

  async function open() {
    modalEl.classList.remove('hidden');
    await loadBindings();
  }

  function close() {
    modalEl.classList.add('hidden');
  }

  function isOpen() {
    return !modalEl.classList.contains('hidden');
  }

  function isResolveOpen() {
    return !resolveModalEl.classList.contains('hidden');
  }

  modalEl?.addEventListener('click', (e) => {
    if (e.target === modalEl) close();
  });
  resolveModalEl?.addEventListener('click', (e) => {
    if (e.target === resolveModalEl) closeResolveModal();
  });

  return { open, close, closeResolveModal, isOpen, isResolveOpen };
}
