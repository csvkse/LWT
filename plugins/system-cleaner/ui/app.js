const state = {
  caps: null,
  scan: null,
  filter: 'all',
  selected: new Set(),
  rules: [],
  currentPlan: null,
  guideMount: '',
  activeScanId: null,
  sse: null,
};

const $ = (sel) => document.querySelector(sel);
const fmtBytes = (n) => {
  const v = Number(n || 0);
  if (v < 1024) return `${v} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = v / 1024;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(val >= 10 ? 1 : 2)} ${units[idx]}`;
};

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));

async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  if (btn) {
    const orig = btn.textContent;
    btn.textContent = '已复制';
    setTimeout(() => { btn.textContent = orig; }, 1200);
  }
}

const API_BASE = /\/api\/Plugins\/[^/]+\/assets\//i.test(window.location.pathname)
  ? '/plugins/system-cleaner/api/'
  : './api/';

async function api(path, opts = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function baseName(p) {
  const clean = String(p || '').replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function buildGuideCmds(srcPath) {
  const tgt = (state.caps?.guideTargetMounts || []).find((m) => m.mountPoint === state.guideMount)
    || (state.caps?.guideTargetMounts || [])[0];
  if (!tgt) return [];
  const destDir = `${tgt.mountPoint.replace(/\/+$/, '')}/archive`;
  const dest = `${destDir}/${baseName(srcPath)}`;
  return [
    `mkdir -p "${destDir}" && rsync -aH --info=progress2 "${srcPath}" "${dest}"`,
    `du -sh "${srcPath}" "${dest}"`,
  ];
}

function renderGuideTargetSelect(caps) {
  const wrap = $('#guideTargetWrap');
  const sel = $('#guideTargetSelect');
  const mounts = caps.guideTargetMounts || [];
  if (!mounts.length) {
    wrap.classList.add('hidden');
    state.guideMount = '';
    return;
  }
  wrap.classList.remove('hidden');
  if (!state.guideMount || !mounts.some((m) => m.mountPoint === state.guideMount)) {
    state.guideMount = mounts[0].mountPoint;
  }
  sel.innerHTML = mounts.map((m) =>
    `<option value="${esc(m.mountPoint)}" ${m.mountPoint === state.guideMount ? 'selected' : ''}>${esc(m.mountPoint)}（可用 ${fmtBytes(m.availBytes)}）</option>`
  ).join('');
}

function renderCaps(caps) {
  state.caps = caps;
  renderGuideTargetSelect(caps);
  if (caps.rootMount) {
    const pct = caps.rootMount.usePercent;
    $('#statPct').textContent = `${pct}%`;
    const bar = $('#statBar');
    bar.style.width = `${Math.min(100, pct)}%`;
    bar.style.background = pct >= 85 ? '#f43f5e' : pct >= 70 ? '#f59e0b' : '#10b981';
    $('#statDisk').textContent = `已用 ${fmtBytes(caps.rootMount.usedBytes)} / ${fmtBytes(caps.rootMount.totalBytes)}，剩余 ${fmtBytes(caps.rootMount.availBytes)}`;
  }
  const banner = $('#envBanner');
  if (caps.viewScope === 'container_isolated') {
    banner.classList.remove('hidden');
    const cmds = (caps.hostInspectCommands || []).join('\n');
    const gap = state.scan?.summary?.hostGapBytes > 0
      ? `（容器内可见约 ${fmtBytes(state.scan.summary.visibleRootBytes)}，宿主机不可见差额约 ${fmtBytes(state.scan.summary.hostGapBytes)}）`
      : '';
    banner.innerHTML = `<strong>容器隔离视图提示：</strong>${esc(caps.viewScopeNote)} ${esc(gap)}
      <div class="cmd-wrap"><pre>${esc(cmds)}</pre><button class="btn cmd-copy" data-copy="${esc(cmds)}">复制</button></div>
      <div class="muted" style="margin-top:4px">也可以在宿主机执行只读脚本：<code>plugins/system-cleaner/scripts/host-inspect.sh</code></div>`;
    banner.querySelector('.cmd-copy')?.addEventListener('click', (e) => copyText(cmds, e.target));
  } else {
    banner.classList.add('hidden');
  }
}

function renderScan(rep) {
  state.scan = rep;
  state.selected.clear();
  if (rep.capabilities) renderCaps(rep.capabilities);
  const s = rep.summary;
  $('#statSafe').textContent = fmtBytes(s.safeBytes);
  $('#statSafeCnt').textContent = `${s.safeCount} 项（可快捷勾选）`;
  $('#statReview').textContent = fmtBytes(s.reviewBytes);
  $('#statReviewCnt').textContent = `${s.reviewCount} 项（待你逐项决策）`;
  $('#statGuide').textContent = fmtBytes(s.guideBytes);
  $('#statGuideCnt').textContent = `${s.guideCount} 项（仅引导参考）`;
  renderFindings();
}

function renderFindings() {
  const box = $('#findingsList');
  if (!state.scan || !state.scan.findings.length) {
    box.className = 'list-empty';
    box.textContent = '暂无匹配的问题项';
    updateSelBtn();
    return;
  }
  const items = state.scan.findings.filter((f) => state.filter === 'all' || f.riskLevel === state.filter);
  if (!items.length) {
    box.className = 'list-empty';
    box.textContent = `当前筛选（${state.filter}）下无条目`;
    updateSelBtn();
    return;
  }
  box.className = '';
  box.innerHTML = items.map((f) => {
    const checked = state.selected.has(f.id) ? 'checked' : '';
    const cb = f.selectable
      ? `<input type="checkbox" data-fid="${esc(f.id)}" ${checked}>`
      : '';
    const guideCmds = f.riskLevel === 'guide' ? buildGuideCmds(f.path) : (f.suggestedCmds || []);
    const cmdText = guideCmds.join('\n');
    const cmds = guideCmds.length
      ? `<div class="cmd-wrap"><div class="cmd-box">${esc(cmdText)}</div><button class="btn cmd-copy" data-copy-idx="${esc(f.id)}">复制</button></div>`
      : '';
    const warn = f.warning ? `<div class="warn">⚠ ${esc(f.warning)}</div>` : '';
    const guide = f.riskLevel === 'guide' && state.guideMount
      ? `<div class="item-meta">💡 不自动迁移/删除；以下为目标盘 <code>${esc(state.guideMount)}</code> 的参考命令（可在上方切换目标盘）：</div>`
      : (f.guidance ? `<div class="item-meta">💡 ${esc(f.guidance)}</div>` : '');
    return `<div class="item">
      ${cb}
      <div class="item-main">
        <div class="item-top">
          <div class="item-title">
            <span class="badge badge-${esc(f.riskLevel)}">${esc(f.riskLevel)}</span>
            <span>${esc(f.title)}</span>
          </div>
          <div class="item-size">${f.riskLevel === 'info' ? '' : fmtBytes(f.reclaimableBytes)}</div>
        </div>
        <div class="item-path">${esc(f.path)}</div>
        <div class="item-meta">${esc(f.reason)} · ${f.fileCount} 文件</div>
        ${guide}${warn}${cmds}
      </div>
    </div>`;
  }).join('');
  box.querySelectorAll('input[data-fid]').forEach((el) => {
    el.addEventListener('change', (e) => {
      const id = e.target.dataset.fid;
      if (e.target.checked) state.selected.add(id);
      else state.selected.delete(id);
      updateSelBtn();
    });
  });
  box.querySelectorAll('button[data-copy-idx]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const f = state.scan.findings.find((x) => x.id === btn.dataset.copyIdx);
      if (!f) return;
      const cmds = f.riskLevel === 'guide' ? buildGuideCmds(f.path) : (f.suggestedCmds || []);
      copyText(cmds.join('\n'), btn);
    });
  });
  updateSelBtn();
}

function updateSelBtn() {
  const btn = $('#btnPreviewPlan');
  const n = state.selected.size;
  btn.textContent = `预览执行计划 (${n})`;
  btn.disabled = n === 0;
}

function setScanBusy(busy, msg = '', pct = 0) {
  $('#btnScan').disabled = busy;
  $('#btnCancelScan').classList.toggle('hidden', !busy);
  $('#scanProgressBar').classList.toggle('hidden', !busy && !msg);
  if (msg) $('#scanProgressText').textContent = msg;
  $('#scanProgressPct').textContent = `${pct}%`;
  $('#scanProgressFill').style.width = `${pct}%`;
}

function stopSSE() {
  if (state.sse) {
    state.sse.close();
    state.sse = null;
  }
}

async function startAsyncScan() {
  stopSSE();
  setScanBusy(true, '正在启动扫描任务...', 2);
  try {
    const prog = await api('scans/start', { method: 'POST' });
    state.activeScanId = prog.scanId;
    const es = new EventSource(`${API_BASE}scans/${encodeURIComponent(prog.scanId)}/events`);
    state.sse = es;

    const handleProgress = (e) => {
      const p = JSON.parse(e.data);
      setScanBusy(true, `${p.message || p.currentRule || '扫描中...'}（已发现 ${p.findingsSoFar} 项）`, p.percent || 0);
    };
    const handleDone = async (e) => {
      stopSSE();
      const p = JSON.parse(e.data);
      if (p.status === 'completed') {
        const view = await api(`scans/${encodeURIComponent(prog.scanId)}`);
        if (view.report) renderScan(view.report);
        setScanBusy(false, '', 100);
        $('#scanProgressBar').classList.add('hidden');
      } else {
        setScanBusy(false, '', 0);
        $('#scanProgressBar').classList.add('hidden');
        if (p.status === 'cancelled') alert('扫描已取消');
        else if (p.status === 'failed') alert('扫描失败');
      }
      state.activeScanId = null;
    };

    es.addEventListener('queued', handleProgress);
    es.addEventListener('running', handleProgress);
    es.addEventListener('completed', handleDone);
    es.addEventListener('cancelled', handleDone);
    es.addEventListener('failed', handleDone);
    es.onerror = async () => {
      // Fallback: poll task view if SSE drops.
      stopSSE();
      if (!state.activeScanId) return;
      const poll = async () => {
        try {
          const view = await api(`scans/${encodeURIComponent(state.activeScanId)}`);
          if (view.progress.status === 'completed' && view.report) {
            renderScan(view.report);
            setScanBusy(false, '', 100);
            $('#scanProgressBar').classList.add('hidden');
            state.activeScanId = null;
            return;
          }
          if (view.progress.status === 'cancelled' || view.progress.status === 'failed') {
            setScanBusy(false, '', 0);
            $('#scanProgressBar').classList.add('hidden');
            state.activeScanId = null;
            return;
          }
          setScanBusy(true, view.progress.message || '扫描中...', view.progress.percent || 0);
          setTimeout(poll, 1000);
        } catch {
          setScanBusy(false, '', 0);
          $('#scanProgressBar').classList.add('hidden');
        }
      };
      setTimeout(poll, 500);
    };
  } catch (err) {
    setScanBusy(false, '', 0);
    $('#scanProgressBar').classList.add('hidden');
    alert(`启动扫描失败：${err.message}`);
  }
}

async function runDuplicatesScan() {
  const box = $('#dupResults');
  const btn = $('#btnDupScan');
  btn.disabled = true;
  box.className = 'list-empty';
  box.textContent = '正在执行两阶段 SHA-256 重复文件扫描（只读）...';
  try {
    const roots = $('#dupRoots').value.split(',').map((s) => s.trim()).filter(Boolean);
    const minSizeBytes = Math.max(1, Number($('#dupMinMb').value || 50)) * 1024 * 1024;
    const maxFiles = Math.max(100, Number($('#dupMaxFiles').value || 50000));
    const rep = await api('duplicates/scan', {
      method: 'POST',
      body: JSON.stringify({ roots, minSizeBytes, maxFiles }),
    });
    if (!rep.groups || !rep.groups.length) {
      box.textContent = `未发现满足条件的重复大文件（已扫描 ${rep.scannedFiles} 个文件，跳过硬链接 ${rep.hardlinkSkipped} 个，耗时 ${rep.durationMs} ms）`;
      return;
    }
    box.className = '';
    const head = `<div class="banner" style="margin-top:0; margin-bottom:10px">
      发现 <strong>${rep.groups.length}</strong> 组重复大文件，理论重复占用 <strong>${fmtBytes(rep.totalWastedBytes)}</strong>
      （已扫 ${rep.scannedFiles} 文件，哈希候选 ${rep.hashedCandidates}，硬链接跳过 ${rep.hardlinkSkipped}，耗时 ${rep.durationMs} ms${rep.truncated ? '，已达文件上限' : ''}）。
      请自行核对业务用途后决定保留哪一份。
    </div>`;
    box.innerHTML = head + rep.groups.map((g) => `
      <div class="item"><div class="item-main">
        <div class="item-top">
          <div class="item-title"><span class="badge badge-guide">SHA-256</span>${esc(g.hash.slice(0, 16))}… · ${g.files.length} 份</div>
          <div class="item-size text-amber">重复 ${fmtBytes(g.wastedBytes)}</div>
        </div>
        <div class="item-meta">单份大小：${fmtBytes(g.sizeBytes)}</div>
        <div class="cmd-wrap">
          <div class="cmd-box">${esc(g.files.map((f) => f.path).join('\n'))}</div>
          <button class="btn cmd-copy" data-dup-paths="${esc(g.files.map((f) => f.path).join('\n'))}">复制</button>
        </div>
      </div></div>`).join('');
    box.querySelectorAll('button[data-dup-paths]').forEach((b) => {
      b.addEventListener('click', () => copyText(b.dataset.dupPaths, b));
    });
  } catch (err) {
    box.textContent = `检测失败：${err.message}`;
  } finally {
    btn.disabled = false;
  }
}

async function loadDockerAudit() {
  const box = $('#dockerPanel');
  box.className = 'list-empty';
  box.textContent = '正在直连 Docker Socket 审计...';
  try {
    const d = await api('docker/audit');
    if (!d.reachable) {
      box.innerHTML = `无法连接 Docker Socket (${esc(d.socketPath)})：${esc(d.error || '未知错误')}`;
      return;
    }
    box.className = '';
    box.innerHTML = `
      <div class="docker-grid">
        <div class="card"><div class="card-label">Docker 版本</div><div class="card-value">${esc(d.version)}</div><div class="card-foot">${esc(d.socketPath)}</div></div>
        <div class="card"><div class="card-label">镜像占用 / 未使用</div><div class="card-value">${fmtBytes(d.imagesTotalBytes)}</div><div class="card-foot">共 ${d.imagesCount} 个 · 未使用 ${d.unusedImagesCount || 0} 个（${fmtBytes(d.unusedImagesBytes || 0)}）· 虚悬 ${d.danglingImagesCount} 个</div></div>
        <div class="card"><div class="card-label">BuildKit 缓存</div><div class="card-value">${fmtBytes(d.buildCacheTotalBytes)}</div><div class="card-foot">可回收 ${fmtBytes(d.buildCacheReclaimBytes)}</div></div>
        <div class="card"><div class="card-label">容器 / 未使用卷</div><div class="card-value">${d.containersCount} / ${d.unusedVolumesCount}</div><div class="card-foot">已停止容器 ${d.stoppedContainers} 个 · 匿名孤儿卷 ${d.unusedAnonVolumesCount || 0} 个（${fmtBytes(d.unusedAnonVolumesBytes || 0)}）· 具名未挂载 ${d.unusedNamedVolumesCount || 0} 个</div></div>
      </div>
      <div class="actions">
        <button class="btn btn-primary" data-prune="dangling_images">清理虚悬镜像</button>
        <button class="btn" data-prune="unused_images">清理未使用镜像（含旧 tag）</button>
        <button class="btn" data-prune="build_cache">清理 BuildKit 缓存（保留 3GB）</button>
        <button class="btn" data-prune="anonymous_volumes">清理匿名孤儿卷（保留具名卷）</button>
        <button class="btn btn-danger" data-prune="stopped_containers">清理已停止容器</button>
      </div>
      <p class="muted" style="margin-top:10px">提示：匿名孤儿卷清理仅删除 64 位哈希匿名未挂载卷，自动保留所有具名业务卷。</p>`;
    box.querySelectorAll('button[data-prune]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const target = btn.dataset.prune;
        if (!confirm(`确认执行 Docker 清理操作：${target}？`)) return;
        btn.disabled = true;
        try {
          const r = await api('docker/prune', {
            method: 'POST',
            body: JSON.stringify({ target, keepStorageGb: 3, confirmAccepted: true }),
          });
          alert(`${r.message}\n回收空间：${fmtBytes(r.spaceReclaimed)}（删除项：${r.itemsDeleted}）`);
          await loadDockerAudit();
          await loadHistory();
        } catch (err) {
          alert(`执行失败：${err.message}`);
        } finally {
          btn.disabled = false;
        }
      });
    });
  } catch (err) {
    box.textContent = `审计失败：${err.message}`;
  }
}

async function loadRules() {
  const data = await api('rules');
  state.rules = data.rules || [];
  $('#rulesList').innerHTML = state.rules.map((r) => `
    <div class="item">
      <input type="checkbox" data-rid="${esc(r.id)}" ${r.enabled ? 'checked' : ''}>
      <div class="item-main">
        <div class="item-top">
          <div class="item-title"><span class="badge badge-${esc(r.riskLevel)}">${esc(r.riskLevel)}</span>${esc(r.title)}</div>
          <label class="muted">最小天数 <input type="number" min="0" data-age="${esc(r.id)}" value="${r.minAgeDays}" style="width:64px"></label>
        </div>
        <div class="item-meta">${esc(r.id)} · ${esc(r.description)}</div>
        <input class="rule-roots" type="text" data-roots="${esc(r.id)}" value="${esc((r.roots || []).join(', '))}" placeholder="自定义扫描根目录（绝对路径，逗号分隔）">
      </div>
    </div>`).join('');
}

async function loadMonitor() {
  const st = await api('monitor');
  $('#monEnabled').checked = st.config.enabled;
  $('#monInterval').value = st.config.intervalSec;
  $('#monHigh').value = st.config.highWatermark;
  $('#monLow').value = st.config.lowWatermark;
  $('#monCooldown').value = st.config.cooldownSec;
  $('#monNotify').checked = st.config.notifyOnHigh;
  $('#monStatus').textContent = st.lastRunAt
    ? `上次检查：${new Date(st.lastRunAt).toLocaleString()} · 根盘 ${st.lastDiskPct}% · 告警激活：${st.alertActive ? '是' : '否'}`
    : '尚未执行过巡检检查';
}

async function loadHistory() {
  const data = await api('history?limit=30');
  const box = $('#historyList');
  if (!data.items || !data.items.length) {
    box.className = 'list-empty';
    box.textContent = '暂无清理审计记录';
    return;
  }
  box.className = '';
  box.innerHTML = data.items.map((a) => `
    <div class="item"><div class="item-main">
      <div class="item-top">
        <div class="item-title"><span class="badge badge-info">${esc(a.kind)}</span>${esc(a.note || a.planId || a.id)}</div>
        <div class="item-size text-green">${fmtBytes(a.totalReclaimedBytes)}</div>
      </div>
      <div class="item-meta">${new Date(a.finishedAt).toLocaleString()} · 成功 ${a.succeeded} / 失败 ${a.failed}</div>
    </div></div>`).join('');
}

async function openPlanPreview() {
  try {
    const plan = await api('plans', {
      method: 'POST',
      body: JSON.stringify({ findingIds: Array.from(state.selected) }),
    });
    state.currentPlan = plan;
    $('#planSummary').textContent = `计划 ID：${plan.id} · 预计释放（去重块统计）：${fmtBytes(plan.totalEstimatedBytes)} · 有效至 ${new Date(plan.expiresAt).toLocaleTimeString()}`;
    $('#planItems').innerHTML = plan.items.map((it) => `
      <div class="plan-row">
        <div><span class="badge badge-${esc(it.riskLevel)}">${esc(it.riskLevel)}</span> <strong>${esc(it.action)}</strong> · ${fmtBytes(it.estimatedBytes)}</div>
        <div class="item-path">${esc(it.path)}</div>
        ${it.openFileWarning ? `<div class="warn">⚠ ${esc(it.openFileWarning)}</div>` : ''}
      </div>`).join('');
    $('#planConfirmCheck').checked = false;
    $('#btnApplyPlan').disabled = true;
    $('#planModal').classList.remove('hidden');
  } catch (err) {
    alert(`生成计划失败：${err.message}`);
  }
}

document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    $(`#tab-${btn.dataset.tab}`).classList.add('active');
    if (btn.dataset.tab === 'docker') loadDockerAudit();
    if (btn.dataset.tab === 'rules') loadRules();
    if (btn.dataset.tab === 'monitor') loadMonitor();
    if (btn.dataset.tab === 'history') loadHistory();
  });
});

document.querySelectorAll('.chip').forEach((c) => {
  c.addEventListener('click', () => {
    document.querySelectorAll('.chip').forEach((x) => x.classList.remove('active'));
    c.classList.add('active');
    state.filter = c.dataset.filter;
    renderFindings();
  });
});

$('#guideTargetSelect').addEventListener('change', (e) => {
  state.guideMount = e.target.value;
  renderFindings();
});
$('#btnCaps').addEventListener('click', async () => renderCaps(await api('capabilities?force=true')));
$('#btnDocker').addEventListener('click', () => document.querySelector('.tab[data-tab="docker"]').click());
$('#btnScan').addEventListener('click', startAsyncScan);
$('#btnCancelScan').addEventListener('click', async () => {
  if (!state.activeScanId) return;
  try { await api(`scans/${encodeURIComponent(state.activeScanId)}/cancel`, { method: 'POST' }); } catch {}
});
$('#btnDupScan').addEventListener('click', runDuplicatesScan);
$('#btnSelectSafe').addEventListener('click', () => {
  if (!state.scan) return;
  state.scan.findings.forEach((f) => { if (f.riskLevel === 'safe' && f.selectable) state.selected.add(f.id); });
  renderFindings();
});
$('#btnClearSel').addEventListener('click', () => { state.selected.clear(); renderFindings(); });
$('#btnPreviewPlan').addEventListener('click', openPlanPreview);
$('#btnCloseModal').addEventListener('click', () => $('#planModal').classList.add('hidden'));
$('#btnCancelPlan').addEventListener('click', () => $('#planModal').classList.add('hidden'));
$('#planConfirmCheck').addEventListener('change', (e) => { $('#btnApplyPlan').disabled = !e.target.checked; });
$('#btnApplyPlan').addEventListener('click', async () => {
  if (!state.currentPlan) return;
  const btn = $('#btnApplyPlan');
  btn.disabled = true;
  try {
    const entry = await api(`plans/${encodeURIComponent(state.currentPlan.id)}/apply`, {
      method: 'POST',
      body: JSON.stringify({ argsHash: state.currentPlan.argsHash, confirmAccepted: true }),
    });
    $('#planModal').classList.add('hidden');
    alert(`执行完成：成功 ${entry.succeeded} 项，失败 ${entry.failed} 项，实际回收约 ${fmtBytes(entry.totalReclaimedBytes)}`);
    await loadHistory();
    await startAsyncScan();
  } catch (err) {
    alert(`执行失败：${err.message}`);
  } finally {
    btn.disabled = false;
  }
});
$('#btnSaveRules').addEventListener('click', async () => {
  const overrides = state.rules.map((r) => {
    const roots = $(`input[data-roots="${r.id}"]`).value.split(',').map((s) => s.trim()).filter((s) => s.startsWith('/'));
    return {
      id: r.id,
      enabled: $(`input[data-rid="${r.id}"]`).checked,
      minAgeDays: Number($(`input[data-age="${r.id}"]`).value || 0),
      customRoots: roots.length ? roots : undefined,
    };
  });
  await api('rules', { method: 'PUT', body: JSON.stringify({ overrides }) });
  alert('规则配置已保存');
});
$('#btnResetRules').addEventListener('click', async () => {
  if (!confirm('确认清空所有自定义规则覆写并恢复默认？')) return;
  await api('rules', { method: 'PUT', body: JSON.stringify({ overrides: [] }) });
  await loadRules();
  alert('已恢复默认规则');
});
$('#btnSaveMon').addEventListener('click', async () => {
  const st = await api('monitor', {
    method: 'PUT',
    body: JSON.stringify({
      enabled: $('#monEnabled').checked,
      intervalSec: Number($('#monInterval').value),
      highWatermark: Number($('#monHigh').value),
      lowWatermark: Number($('#monLow').value),
      cooldownSec: Number($('#monCooldown').value),
      notifyOnHigh: $('#monNotify').checked,
    }),
  });
  await loadMonitor();
  alert('巡检配置已保存' + (st.config.enabled ? '（已启用只读告警）' : '（当前关闭）'));
});
$('#btnRunMon').addEventListener('click', async () => {
  await api('monitor/run-now', { method: 'POST' });
  await loadMonitor();
});
$('#btnTestAlert').addEventListener('click', async () => {
  try {
    const r = await api('alerts/test', { method: 'POST' });
    alert(r.message || '测试通知已发送');
  } catch (err) {
    alert(`发送失败：${err.message}`);
  }
});

(async function init() {
  try { renderCaps(await api('capabilities')); } catch {}
  try { renderScan(await api('scans/latest')); } catch {}
})();
