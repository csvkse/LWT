import { formatLocalExact } from "./timeFormat.js";

const state = {
  hosts: [],
  projects: [],
  jobs: [],
  caps: null,
  activeJobId: null,
  activeJobPinned: false,
  es: null,
  pendingLines: [],
  flushTimer: null,
  domLineCount: 0,
  lastSeq: 0,
};

const PHASES = ["Queued", "Preflight", "Syncing", "PreparingEnv", "Building", "Testing", "CollectingArtifacts", "Cleaning", "Succeeded"];
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function fmtBytes(n) {
  if (!n) return "0 B";
  const u = ["B", "KB", "MB", "GB"];
  let i = 0; let v = Number(n);
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${u[i]}`;
}

function fmtDur(ms) {
  if (!ms) return "—";
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function toast(msg, isErr = false) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.toggle("err", isErr);
  el.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add("hidden"), 4500);
}

async function api(path, opts = {}) {
  const resp = await fetch(path.replace(/^\//, "./"), {
    headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
    ...opts,
  });
  const txt = await resp.text();
  let data = null;
  try { data = txt ? JSON.parse(txt) : null; } catch { data = txt; }
  if (!resp.ok) {
    throw new Error((data && data.error) || `HTTP ${resp.status}: ${txt.slice(0, 120)}`);
  }
  return data;
}

function switchTab(name) {
  $$(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  $$(".tab-panel").forEach((p) => p.classList.toggle("hidden", p.id !== `tab-${name}`));
  if (name === "hosts") loadBrokerOptions();
}

function badgeClass(st) {
  if (st === "Succeeded") return "ok";
  if (st === "Failed" || st === "TimedOut") return "err";
  if (st === "Cancelled") return "warn";
  return "run";
}

function triggerBadge(by) {
  if (!by) return "";
  if (by.startsWith("mcp")) return `<span class="badge run">🤖 ${esc(by)}</span>`;
  if (by === "file-watch") return `<span class="badge warn">👁 watch</span>`;
  if (by.startsWith("rerun")) return `<span class="badge">↻ rerun</span>`;
  return `<span class="badge">👤 ${esc(by)}</span>`;
}

function renderOverview() {
  const active = state.jobs.filter((j) => !["Succeeded", "Failed", "Cancelled", "TimedOut"].includes(j.state)).length;
  const done = state.jobs.filter((j) => ["Succeeded", "Failed", "TimedOut"].includes(j.state));
  const ok = done.filter((j) => j.state === "Succeeded").length;
  $("#statActive").textContent = String(active);
  $("#statSuccessRate").textContent = done.length ? `${Math.round((ok / done.length) * 100)}%` : "—";
  $("#statSuccessFoot").textContent = `${state.jobs.length} 次历史记录（成功 ${ok} / 结束 ${done.length}）`;
  $("#statEntities").textContent = `${state.projects.length} / ${state.hosts.length}`;
  if (state.caps) {
    $("#statInterop").textContent = state.caps.notifyConfigured ? "已连接" : "离线";
    $("#statInterop").className = `card-value ${state.caps.notifyConfigured ? "text-green" : "text-amber"}`;
  }

  const tbody = $("#jobsTbody");
  if (!state.jobs.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="empty">暂无构建记录，先在「远端主机」与「项目预设」中配置后发起构建。</td></tr>';
    return;
  }
  tbody.innerHTML = state.jobs.map((j) => `
    <tr>
      <td class="mono">${esc(j.id)} ${j.pinned ? '<span class="badge ok">📌</span>' : ""}<div class="sub">${esc(formatLocalExact(j.createdAt))} ${triggerBadge(j.triggeredBy)}</div></td>
      <td><strong>${esc(j.projectName)}</strong><div class="sub">${esc(j.hostName)} · ${esc(j.backend)}</div></td>
      <td><span class="badge ${badgeClass(j.state)}">${esc(j.state)}</span> <span class="sub">${esc(j.phase)}</span></td>
      <td class="mono">${esc(j.gitCommit || "—")}${j.gitDirty ? " *" : ""}<div class="sub">${j.sourceFiles || 0} 文件 · ${fmtBytes(j.sourceBytes)}</div></td>
      <td>${fmtDur(j.totalElapsedMs)}</td>
      <td>${j.errorClass ? `<span class="badge err">${esc(j.errorClass)}</span>` : "—"}</td>
      <td>
        <button class="btn btn-sm" data-open-job="${esc(j.id)}">查看</button>
        <button class="btn btn-sm" data-rerun-job="${esc(j.id)}">重跑</button>
      </td>
    </tr>
  `).join("");
}

function renderProjects() {
  const hostSel = $("#projHostSelect");
  hostSel.innerHTML = state.hosts.length
    ? state.hosts.map((h) => `<option value="${esc(h.id)}">${esc(h.name)} (${esc(h.backend)})</option>`).join("")
    : '<option value="">请先添加远端主机</option>';

  const box = $("#projectsList");
  if (!state.projects.length) {
    box.innerHTML = '<div class="sub">尚未配置任何项目预设。</div>';
    return;
  }
  box.innerHTML = state.projects.map((p) => {
    const host = state.hosts.find((h) => h.id === p.hostId);
    return `
      <div class="item-card">
        <div>
          <h4>${esc(p.name)} <span class="badge">${esc(p.artifactPolicy || "remote_only")}</span> ${p.watchEnabled ? '<span class="badge run">Watch</span>' : ""}</h4>
          <div class="item-meta">主机: ${esc(host ? host.name : p.hostId)} · 缓存: ${esc(p.cachePreset || "none")}</div>
          <div class="item-meta mono">${esc(p.localSourceDir)}</div>
          <div class="item-meta mono">$ ${esc(p.buildCommand)}</div>
        </div>
        <div class="actions">
          <button class="btn btn-sm btn-primary" data-run-proj="${esc(p.id)}">▶ 构建</button>
          <button class="btn btn-sm" data-edit-proj="${esc(p.id)}">编辑</button>
          <button class="btn btn-sm btn-danger" data-del-proj="${esc(p.id)}">删除</button>
        </div>
      </div>`;
  }).join("");
}

function renderHosts() {
  const box = $("#hostsList");
  if (!state.hosts.length) {
    box.innerHTML = '<div class="sub">尚未配置任何远端构建主机。</div>';
    return;
  }
  box.innerHTML = state.hosts.map((h) => `
    <div class="item-card">
      <div>
        <h4>${esc(h.name)} <span class="badge">${esc(h.backend)}</span></h4>
        <div class="item-meta">${esc(h.user || "")}${h.host ? "@" + esc(h.host) + ":" + (h.port || 22) : ""} ${esc(h.remoteHostId ? "RemoteHost=" + h.remoteHostId : "")} ${esc(h.managedNodeId ? "Node=" + h.managedNodeId : "")}</div>
        <div class="item-meta mono">base=${esc(h.remoteBaseDir)} · minFree=${h.minFreeDiskMB}MB · keep=${h.keepLastN}</div>
      </div>
      <div class="actions">
        <button class="btn btn-sm" data-probe-host="${esc(h.id)}">预检</button>
        <button class="btn btn-sm" data-gc-host="${esc(h.id)}">GC预览</button>
        <button class="btn btn-sm" data-reset-fp-host="${esc(h.id)}">重置指纹</button>
        <button class="btn btn-sm" data-edit-host="${esc(h.id)}">编辑</button>
        <button class="btn btn-sm btn-danger" data-del-host="${esc(h.id)}">删除</button>
      </div>
    </div>
  `).join("");
}

async function loadBrokerOptions() {
  try {
    const [rhs, nodes] = await Promise.all([api("api/broker/remote-hosts"), api("api/broker/nodes")]);
    $("#brokerRemoteSelect").innerHTML = (rhs || []).length
      ? rhs.map((r) => `<option value="${esc(r.id)}">${esc(r.name)} (${esc(r.host)}:${r.port})</option>`).join("")
      : '<option value="">无可用托管 RemoteHost</option>';
    $("#brokerNodeSelect").innerHTML = (nodes || []).length
      ? nodes.map((n) => `<option value="${esc(n.id)}">${esc(n.name)} (${esc(n.endpoint)})</option>`).join("")
      : '<option value="">无可用 LWT 节点</option>';
  } catch { /* ignore when offline */ }
}

function updateBackendFields() {
  const b = $("#hostBackend").value;
  $("#sshFields").classList.toggle("hidden", b === "host_broker" || b === "managed_node");
  $("#brokerRemoteFields").classList.toggle("hidden", b !== "host_broker");
  $("#brokerNodeFields").classList.toggle("hidden", b !== "managed_node");
}

function renderConsoleHeader(job) {
  if (!job) return;
  $("#consoleTitle").textContent = `${job.projectName} · ${job.id}`;
  $("#consoleMeta").textContent = `主机: ${job.hostName} (${job.backend}) · 产物策略: ${job.artifactPolicy} · 工作区: ${job.remoteWorkspaceDir}`;
  state.activeJobPinned = !!job.pinned;
  const isDone = ["Succeeded", "Failed", "Cancelled", "TimedOut"].includes(job.state);
  $("#btnPin").disabled = false;
  $("#btnPin").textContent = job.pinned ? "🔓 解除锁定" : "📌 锁定产物";
  $("#btnCancel").disabled = isDone;
  $("#btnRerun").disabled = false;
  $("#btnDiagnose").disabled = !isDone || job.state === "Succeeded";
  $("#btnExecArtifact").disabled = job.state !== "Succeeded";
  $("#btnStartDebug").disabled = job.state !== "Succeeded";
  $("#consoleProgress").style.width = `${job.progressPct || 0}%`;

  const idx = PHASES.indexOf(job.phase);
  $("#phaseBar").innerHTML = PHASES.map((ph, i) => {
    let cls = "";
    if (job.state === "Failed" && ph === job.phase) cls = "fail";
    else if (job.state === "Succeeded" || (idx >= 0 && i < idx)) cls = "done";
    else if (ph === job.phase) cls = "active";
    return `<span class="phase-chip ${cls}">${esc(ph)}</span>`;
  }).join("");

  $("#consoleStats").innerHTML = `
    <span>状态: <strong>${esc(job.state)}</strong></span>
    <span>进度: ${job.progressPct || 0}%${job.stepTotal ? ` (${job.stepCurrent}/${job.stepTotal})` : ""}</span>
    <span>警告: ${job.warningCount || 0}</span>
    <span>错误: ${job.errorCount || 0}</span>
    <span>耗时: ${fmtDur(job.totalElapsedMs)}</span>
    ${job.toolchainInfo ? `<span>工具链: ${esc(job.toolchainInfo)}</span>` : ""}
  `;

  const ab = $("#anomalyBox");
  if (job.errorClass && job.errorClass !== "cancelled_by_user") {
    ab.textContent = `异常分类: ${job.errorClass}\n摘要: ${job.errorSummary || ""}${job.nextActionHint ? "\n建议动作 (Agent Hint): " + job.nextActionHint : ""}\n去重键: ${job.dedupeKey || "—"} | 已通知: ${job.anomalyNotified ? "是" : "否"}${job.rootCauseLines?.length ? "\n\n【根因摘录】\n" + job.rootCauseLines.join("\n") : ""}`;
    ab.classList.remove("hidden");
  } else {
    ab.classList.add("hidden");
  }

  const db = $("#diagnosisBox");
  if (job.aiDiagnosis) {
    db.textContent = `🤖 AI 根因诊断 (${job.aiDiagnosisStatus || "done"}):\n${job.aiDiagnosis}`;
    db.classList.remove("hidden");
  } else {
    db.classList.add("hidden");
  }

  $("#artifactsMeta").textContent = `策略: ${job.artifactPolicy} · 远端目录: ${job.remoteJobDir}/out`;
  const al = $("#artifactsList");
  if (job.artifacts && job.artifacts.length) {
    al.innerHTML = job.artifacts.map((a) => `
      <div class="item-card" style="margin-top:6px">
        <div>
          <strong class="mono">${esc(a.name)}</strong> (${fmtBytes(a.size)})
          <div class="item-meta mono">SHA256: ${esc(a.sha256)}${a.localPath ? ` · 已拉取: ${esc(a.localPath)}` : ""}</div>
        </div>
        <a class="btn btn-sm" href="./api/builds/${encodeURIComponent(job.id)}/artifacts/${encodeURIComponent(a.name)}" target="_blank">⬇ 下载</a>
      </div>`).join("");
  } else {
    al.textContent = "暂无已登记产物（可在项目预设的「产物匹配路径」中声明）。";
  }

  const eh = $("#execHistoryBox");
  if (eh) {
    if (job.execHistory && job.execHistory.length) {
      eh.innerHTML = `<strong>产物透传执行记录（部署 / 冒烟 / 检查）</strong>` + job.execHistory.slice().reverse().map((r) => `
        <div class="item-card" style="margin-top:6px">
          <div>
            <span class="badge ${r.exitCode === 0 ? "ok" : "err"}">exit=${r.exitCode}</span>
            ${triggerBadge(r.triggeredBy)}
            <span class="mono">${esc(r.command)}</span>
            <div class="item-meta">${esc(formatLocalExact(r.startedAt))} · ${fmtDur(r.durationMs)}</div>
          </div>
        </div>`).join("");
    } else {
      eh.textContent = "";
    }
  }
}

function flushPendingLogs() {
  state.flushTimer = null;
  if (!state.pendingLines.length) return;
  const logEl = $("#consoleLog");
  const chunk = state.pendingLines.splice(0, state.pendingLines.length);
  const text = chunk.join("\n") + "\n";
  // Incremental text node append (O(batch) instead of O(N^2) full rewrite).
  logEl.appendChild(document.createTextNode(text));
  state.domLineCount += chunk.length;
  if (state.domLineCount > 2200) {
    while (logEl.childNodes.length > 80 && state.domLineCount > 1500) {
      logEl.removeChild(logEl.firstChild);
      state.domLineCount -= 25;
    }
  }
  logEl.scrollTop = logEl.scrollHeight;
}

function openJobConsole(jobId) {
  if (state.es) { state.es.close(); state.es = null; }
  if (state.flushTimer) { clearTimeout(state.flushTimer); state.flushTimer = null; }
  state.activeJobId = jobId;
  state.pendingLines = [];
  state.domLineCount = 0;
  state.lastSeq = 0;
  $("#consoleLog").textContent = "正在连接 SSE 实时日志流...\n";
  switchTab("console");

  const job = state.jobs.find((j) => j.id === jobId);
  if (job) renderConsoleHeader(job);

  const es = new EventSource(`./api/builds/${encodeURIComponent(jobId)}/stream`);
  state.es = es;
  const onEv = (ev) => {
    try {
      const payload = JSON.parse(ev.data);
      if (payload.seq > state.lastSeq) state.lastSeq = payload.seq;
      if (payload.line) {
        state.pendingLines.push(`[${payload.phase || ""}] ${payload.line}`);
        if (!state.flushTimer) state.flushTimer = setTimeout(flushPendingLogs, 150);
      }
      if (payload.type === "phase" || payload.type === "state" || payload.type === "done") {
        api(`api/builds/${encodeURIComponent(jobId)}`).then((fresh) => {
          renderConsoleHeader(fresh);
          refreshAll(false);
        }).catch(() => {});
      }
      if (payload.type === "done") {
        flushPendingLogs();
        es.close();
      }
    } catch { /* ignore */ }
  };
  ["state", "phase", "log", "progress", "done"].forEach((t) => es.addEventListener(t, onEv));
}

async function refreshAll(updateConsole = true) {
  try {
    const [hosts, projects, jobs, caps] = await Promise.all([
      api("api/hosts"),
      api("api/projects"),
      api("api/builds?limit=50"),
      api("api/capabilities"),
    ]);
    state.hosts = hosts || [];
    state.projects = projects || [];
    state.jobs = jobs || [];
    state.caps = caps;
    renderOverview();
    renderProjects();
    renderHosts();
    if (updateConsole && state.activeJobId) {
      const j = state.jobs.find((x) => x.id === state.activeJobId);
      if (j) renderConsoleHeader(j);
    }
  } catch (e) {
    toast("加载失败: " + e.message, true);
  }
}

function readProjectForm() {
  const f = $("#projectForm");
  const fd = new FormData(f);
  const split = (v) => String(v || "").split(",").map((x) => x.trim()).filter(Boolean);
  return {
    id: String(fd.get("id") || "").trim(),
    name: String(fd.get("name") || "").trim(),
    hostId: String(fd.get("hostId") || "").trim(),
    sourceMode: String(fd.get("sourceMode") || "git_remote"),
    gitRepoUrl: String(fd.get("gitRepoUrl") || "").trim(),
    gitRef: String(fd.get("gitRef") || "").trim(),
    gitAuthEnvKey: String(fd.get("gitAuthEnvKey") || "").trim(),
    gitShallow: f.gitShallow.checked,
    localSourceDir: String(fd.get("localSourceDir") || "").trim(),
    buildCommand: String(fd.get("buildCommand") || "").trim(),
    testCommand: String(fd.get("testCommand") || "").trim(),
    cachePreset: String(fd.get("cachePreset") || "none"),
    artifactPolicy: String(fd.get("artifactPolicy") || "remote_only"),
    artifactPaths: split(fd.get("artifactPaths")),
    extraExcludes: split(fd.get("extraExcludes")),
    includeGitDir: f.includeGitDir.checked,
    respectDockerIgnore: f.respectDockerIgnore.checked,
    notifyOnFailure: f.notifyOnFailure.checked,
    notifyOnRecovery: f.notifyOnRecovery.checked,
    notifyOnRegression: f.notifyOnRegression.checked,
    watchEnabled: f.watchEnabled.checked,
  };
}

function bindEvents() {
  $$(".tab").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));
  $("#hostBackend").addEventListener("change", updateBackendFields);
  $("#btnRefresh").addEventListener("click", () => refreshAll());
  $("#btnCaps").addEventListener("click", async () => {
    const c = await api("api/capabilities");
    toast(`可用工具: ${Object.keys(c.tools || {}).join(", ")} | notify-center: ${c.notifyConfigured ? "已连" : "离线"}`);
  });
  $("#btnQuickBuild").addEventListener("click", async () => {
    if (!state.projects.length) { switchTab("projects"); toast("请先创建至少一个项目预设"); return; }
    const j = await api("api/builds", { method: "POST", body: JSON.stringify({ projectId: state.projects[0].id }) });
    toast(`已启动构建 ${j.id}`);
    await refreshAll(false);
    openJobConsole(j.id);
  });

  $("#btnPin").addEventListener("click", async () => {
    if (!state.activeJobId) return;
    const nextPinned = !state.activeJobPinned;
    const updated = await api(`api/builds/${encodeURIComponent(state.activeJobId)}/pin`, {
      method: "POST",
      body: JSON.stringify({ pinned: nextPinned, note: nextPinned ? "控制台人工锁定" : "" }),
    });
    renderConsoleHeader(updated);
    toast(nextPinned ? "已锁定产物，远端 GC 将自动跳过" : "已解除产物锁定");
    refreshAll(false);
  });
  $("#btnCancel").addEventListener("click", async () => {
    if (!state.activeJobId) return;
    await api(`api/builds/${encodeURIComponent(state.activeJobId)}/cancel`, { method: "POST" });
    toast("已发送取消指令");
    refreshAll();
  });
  $("#btnRerun").addEventListener("click", async () => {
    if (!state.activeJobId) return;
    const j = await api(`api/builds/${encodeURIComponent(state.activeJobId)}/rerun`, { method: "POST" });
    await refreshAll(false);
    openJobConsole(j.id);
  });
  $("#artifactExecForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!state.activeJobId) return;
    const cmd = String(e.target.command.value || "").trim();
    if (!cmd) return toast("请输入要执行的命令", true);
    try {
      const prep = await api(`api/builds/${encodeURIComponent(state.activeJobId)}/exec/prepare`, {
        method: "POST",
        body: JSON.stringify({ command: cmd }),
      });
      if (prep.isHighRisk) {
        const ok = window.confirm(`检测到高危操作（${prep.riskReason || "变更远端环境"}）：\n${prep.preview}\n\n确认继续执行？`);
        if (!ok) return;
      }
      const rec = await api(`api/builds/${encodeURIComponent(state.activeJobId)}/exec`, {
        method: "POST",
        body: JSON.stringify({ command: cmd, confirmToken: prep.confirmToken }),
      });
      toast(`执行完成 (exit=${rec.exitCode}, ${fmtDur(rec.durationMs)})`);
      e.target.command.value = "";
      refreshAll();
    } catch (err) { toast(err.message, true); }
  });
  $("#btnStartDebug").addEventListener("click", async () => {
    if (!state.activeJobId) return;
    try {
      const preset = $("#debugPreset").value;
      const sess = await api(`api/builds/${encodeURIComponent(state.activeJobId)}/debug`, {
        method: "POST",
        body: JSON.stringify({ preset }),
      });
      toast(`调试会话已启动: ${sess.id}`);
      const box = $("#debugSessionsBox");
      box.innerHTML = `<div class="banner banner-info">🐞 <strong>${esc(sess.preset)}</strong> 运行中 (127.0.0.1:${sess.remotePort})\n隧道命令: <span class="mono">${esc(sess.forwardHint)}</span> <button class="btn btn-sm btn-danger" data-stop-debug="${esc(sess.id)}">停止</button></div>`;
    } catch (err) { toast(err.message, true); }
  });
  $("#btnDiagnose").addEventListener("click", async () => {
    if (!state.activeJobId) return;
    toast("正在发起 AI 根因诊断（仅发送脱敏摘要）...");
    const r = await api(`api/builds/${encodeURIComponent(state.activeJobId)}/diagnose`, { method: "POST" });
    if (r.job) renderConsoleHeader(r.job);
    if (r.error) toast(r.error, true);
  });

  $("#btnPlanPreview").addEventListener("click", async () => {
    try {
      const plan = await api("api/builds/plan", { method: "POST", body: JSON.stringify({ project: readProjectForm() }) });
      const box = $("#planPreviewBox");
      box.textContent = `策略: ${plan.ignoreStrategy}\n待同步: ${plan.fileCount} 文件 / ${fmtBytes(plan.totalBytes)} (排除 ${plan.excludedCount})\n远端目录: ${plan.remoteWorkspaceDir}\nGit: ${plan.gitBranch || "—"} ${plan.gitCommit || ""} ${plan.gitDirty ? "(WIP dirty)" : ""}\n敏感拦截: ${(plan.blockedSecrets || []).length} 项${plan.blockedSecrets?.length ? "\n  - " + plan.blockedSecrets.slice(0, 8).join("\n  - ") : ""}${plan.warnings?.length ? "\n提示:\n  - " + plan.warnings.join("\n  - ") : ""}`;
      box.classList.remove("hidden");
    } catch (e) { toast(e.message, true); }
  });

  $("#projectForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const p = readProjectForm();
      await api(p.id ? `api/projects/${encodeURIComponent(p.id)}` : "api/projects", {
        method: p.id ? "PUT" : "POST",
        body: JSON.stringify(p),
      });
      toast("项目预设已保存");
      e.target.reset();
      e.target.id.value = "";
      refreshAll();
    } catch (err) { toast(err.message, true); }
  });
  $("#btnProjReset").addEventListener("click", () => { $("#projectForm").reset(); $("#projectForm").id.value = ""; });

  $("#hostForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const fd = new FormData(e.target);
      const id = String(fd.get("id") || "").trim();
      const body = {
        id,
        name: String(fd.get("name") || "").trim(),
        backend: String(fd.get("backend") || "ssh_cli"),
        host: String(fd.get("host") || "").trim(),
        port: Number(fd.get("port") || 22),
        user: String(fd.get("user") || "").trim(),
        authType: String(fd.get("authType") || "key"),
        keyPath: String(fd.get("keyPath") || "").trim(),
        secret: String(fd.get("secret") || ""),
        credentialEnvKey: String(fd.get("credentialEnvKey") || "").trim(),
        remoteHostId: String(fd.get("remoteHostId") || "").trim(),
        managedNodeId: String(fd.get("managedNodeId") || "").trim(),
        remoteBaseDir: String(fd.get("remoteBaseDir") || "/var/lib/lwt-build").trim(),
        minFreeDiskMB: Number(fd.get("minFreeDiskMB") || 2048),
        keepLastN: Number(fd.get("keepLastN") || 5),
        dockerGcEnabled: e.target.dockerGcEnabled.checked,
        dockerPruneDangling: e.target.dockerPruneDangling.checked,
        dockerKeepStorageMB: Number(fd.get("dockerKeepStorageMB") || 4096),
      };
      await api(id ? `api/hosts/${encodeURIComponent(id)}` : "api/hosts", {
        method: id ? "PUT" : "POST",
        body: JSON.stringify(body),
      });
      toast("远端主机已保存");
      e.target.reset();
      e.target.id.value = "";
      updateBackendFields();
      refreshAll();
    } catch (err) { toast(err.message, true); }
  });
  $("#btnHostReset").addEventListener("click", () => { $("#hostForm").reset(); $("#hostForm").id.value = ""; updateBackendFields(); });

  document.body.addEventListener("click", async (e) => {
    const t = e.target;
    if (t.dataset.openJob) return openJobConsole(t.dataset.openJob);
    if (t.dataset.rerunJob) {
      const j = await api(`api/builds/${encodeURIComponent(t.dataset.rerunJob)}/rerun`, { method: "POST" });
      await refreshAll(false);
      return openJobConsole(j.id);
    }
    if (t.dataset.runProj) {
      try {
        const j = await api("api/builds", { method: "POST", body: JSON.stringify({ projectId: t.dataset.runProj }) });
        await refreshAll(false);
        return openJobConsole(j.id);
      } catch (err) { return toast(err.message, true); }
    }
    if (t.dataset.editProj) {
      const p = state.projects.find((x) => x.id === t.dataset.editProj);
      if (!p) return;
      const f = $("#projectForm");
      f.id.value = p.id; f.name.value = p.name; f.hostId.value = p.hostId;
      f.sourceMode.value = p.sourceMode || (p.gitRepoUrl ? "git_remote" : "git_bundle");
      f.gitRepoUrl.value = p.gitRepoUrl || ""; f.gitRef.value = p.gitRef || "";
      f.gitAuthEnvKey.value = p.gitAuthEnvKey || ""; f.gitShallow.checked = !!p.gitShallow;
      f.localSourceDir.value = p.localSourceDir || ""; f.buildCommand.value = p.buildCommand;
      f.testCommand.value = p.testCommand || ""; f.cachePreset.value = p.cachePreset || "none";
      f.artifactPolicy.value = p.artifactPolicy || "remote_only";
      f.artifactPaths.value = (p.artifactPaths || []).join(",");
      f.extraExcludes.value = (p.extraExcludes || []).join(",");
      f.includeGitDir.checked = !!p.includeGitDir;
      f.respectDockerIgnore.checked = !!p.respectDockerIgnore;
      f.notifyOnFailure.checked = p.notifyOnFailure !== false;
      f.notifyOnRecovery.checked = p.notifyOnRecovery !== false;
      f.notifyOnRegression.checked = !!p.notifyOnRegression;
      f.watchEnabled.checked = !!p.watchEnabled;
      return;
    }
    if (t.dataset.delProj) {
      await api(`api/projects/${encodeURIComponent(t.dataset.delProj)}`, { method: "DELETE" });
      return refreshAll();
    }
    if (t.dataset.probeHost) {
      const box = $("#probeResultBox");
      box.textContent = "正在预检..."; box.classList.remove("hidden");
      const r = await api(`api/hosts/${encodeURIComponent(t.dataset.probeHost)}/probe`, { method: "POST" });
      box.textContent = r.reachable
        ? `✅ 预检通过 (${r.elapsedMs}ms)\nOS/Arch: ${r.os}/${r.arch} · CPU: ${r.cpuCores}C · RAM: ${r.memAvailMB}/${r.memTotalMB}MB\n磁盘可用: ${r.diskFreeMB}/${r.diskTotalMB}MB (${r.diskUsedPct}%)\n指纹: ${r.hostFingerprint || "—"}${r.tools?.docker ? `\nDocker: ${r.dockerDaemonOk ? "就绪" : "不可用 (" + (r.dockerDaemonError || "") + ")"} · Rootless: ${r.dockerRootless ? "是" : "否"} · BuildKit GC: ${r.dockerBuildKitGc ? "已配" : "未配"}${r.dockerBuildx ? " · " + r.dockerBuildx : ""}${r.dockerDiskSummary ? "\nDocker 空间: " + r.dockerDiskSummary : ""}` : ""}\n工具链: ${Object.entries(r.tools || {}).map(([k, v]) => `${k}=${v}`).join("\n  ")}`
        : `❌ 预检失败: ${r.error}`;
      return;
    }
    if (t.dataset.gcHost) {
      const r = await api(`api/hosts/${encodeURIComponent(t.dataset.gcHost)}/gc?dryRun=true`, { method: "POST" });
      const box = $("#probeResultBox");
      box.textContent = `🧹 GC 预览: 将清理 ${r.removedJobs} 个历史任务，预计释放 ${r.reclaimedMB} MB（当前可用 ${r.diskFreeMB} MB）${typeof r.dockerDanglingCount === "number" && r.dockerDanglingCount > 0 ? `\nDocker 虚悬镜像: ${r.dockerDanglingCount} 个` : ""}\n${r.output}`;
      box.classList.remove("hidden");
      return;
    }
    if (t.dataset.resetFpHost) {
      await api(`api/hosts/${encodeURIComponent(t.dataset.resetFpHost)}/reset-fingerprint`, { method: "POST" });
      toast("已重置 SSH 主机指纹（下次预检将重新固定）");
      return refreshAll();
    }
    if (t.dataset.stopDebug) {
      await api(`api/debug/sessions/${encodeURIComponent(t.dataset.stopDebug)}/stop`, { method: "POST" });
      toast("已停止调试会话并回收远端进程组");
      $("#debugSessionsBox").textContent = "";
      return;
    }
    if (t.dataset.editHost) {
      const h = state.hosts.find((x) => x.id === t.dataset.editHost);
      if (!h) return;
      const f = $("#hostForm");
      f.id.value = h.id; f.name.value = h.name; f.backend.value = h.backend;
      f.host.value = h.host || ""; f.port.value = h.port || 22; f.user.value = h.user || "";
      f.authType.value = h.authType || "key"; f.keyPath.value = h.keyPath || "";
      f.credentialEnvKey.value = h.credentialEnvKey || "";
      f.remoteHostId.value = h.remoteHostId || ""; f.managedNodeId.value = h.managedNodeId || "";
      f.remoteBaseDir.value = h.remoteBaseDir || "/var/lib/lwt-build";
      f.minFreeDiskMB.value = h.minFreeDiskMB || 2048; f.keepLastN.value = h.keepLastN || 5;
      f.dockerGcEnabled.checked = !!h.dockerGcEnabled;
      f.dockerPruneDangling.checked = !!h.dockerPruneDangling;
      f.dockerKeepStorageMB.value = h.dockerKeepStorageMB || 4096;
      updateBackendFields();
      return;
    }
    if (t.dataset.delHost) {
      await api(`api/hosts/${encodeURIComponent(t.dataset.delHost)}`, { method: "DELETE" });
      return refreshAll();
    }
  });
}

bindEvents();
updateBackendFields();
refreshAll();
setInterval(() => {
  if (!$("#tab-overview").classList.contains("hidden")) refreshAll(false);
}, 6000);
