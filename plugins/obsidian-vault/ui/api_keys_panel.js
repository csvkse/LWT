// 类 LWT ApiKeysView 风格的 API & MCP 密钥管理与审计日志面板（纯原生 ESM）

const PRESET_META = {
  readonly_assistant: { label: '只读助手', desc: '仅读取、搜索与图谱查询，适合问答与检索 Agent', tone: 'read' },
  editor_agent: { label: '读写编辑', desc: '只读能力 + 笔记写入与批量执行（不含删除）', tone: 'exec' },
  vault_maintainer: { label: '知识库维护者', desc: '读写能力 + 软删除至 .trash/ 目录', tone: 'exec' },
  admin: { label: '全量业务', desc: '含彻底清理、强制覆盖与库管理（禁止操作密钥与审计）', tone: 'danger' },
};

const CAP_GROUPS = [
  {
    id: 'read',
    label: 'Read 只读权限',
    tone: 'read',
    caps: [
      { id: 'vault:read', label: 'vault:read', desc: '列出与查看笔记库元信息、目录树与书签' },
      { id: 'note:read', label: 'note:read', desc: '读取笔记正文、属性与反向链接' },
      { id: 'note:search', label: 'note:search', desc: '全文搜索、标签与任务查询' },
      { id: 'graph:read', label: 'graph:read', desc: '读取关系图谱与双向链接网络' },
    ],
  },
  {
    id: 'exec',
    label: 'Execute 读写与执行',
    tone: 'exec',
    caps: [
      { id: 'note:write', label: 'note:write', desc: '创建、更新、补丁编辑与重命名笔记' },
      { id: 'batch:exec', label: 'batch:exec', desc: '执行批量笔记读取或变更操作' },
      { id: 'mcp:invoke', label: 'mcp:invoke', desc: '通过 MCP Streamable HTTP 调用工具与资源' },
    ],
  },
  {
    id: 'danger',
    label: 'Dangerous 高危与管理',
    tone: 'danger',
    caps: [
      { id: 'note:delete', label: 'note:delete', desc: '删除笔记（软删除移入 .trash/）' },
      { id: 'note:purge', label: 'note:purge', desc: '永久清理回收站或物理删除文件' },
      { id: 'note:force_overwrite', label: 'note:force_overwrite', desc: '忽略 If-Match 乐观锁强制覆盖写入' },
      { id: 'vault:manage', label: 'vault:manage', desc: '触发重索引、管理 Vault 挂载配置' },
      { id: 'binding:manage', label: 'binding:manage', desc: '触发或管理跨插件 Obsidian 绑定' },
    ],
  },
];

const ALL_KNOWN_CAPS = new Set(CAP_GROUPS.flatMap((g) => g.caps.map((c) => c.id)));

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function splitList(text) {
  return String(text || '')
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function toLocalDatetimeValue(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function createApiKeysPanel({
  modalEl,
  secretModalEl,
  api,
  pluginBase,
  mcpUrl,
  getVaults,
  toast,
  copyText,
  formatTime,
}) {
  const st = {
    tab: 'keys', // 'keys' | 'audit'
    keys: [],
    presets: {},
    capabilities: [],
    channels: ['rest', 'mcp'],
    loadingKeys: false,
    keySearch: '',
    editorOpen: false,
    editingId: null, // null for create
    form: null,
    capSearch: '',
    saving: false,
    auditEntries: [],
    loadingAudit: false,
    auditFilter: {
      outcome: '',
      channel: '',
      tokenId: '',
      vaultId: '',
      action: '',
      limit: 100,
    },
    secretData: null,
  };

  function defaultForm() {
    const presetCaps = st.presets.readonly_assistant || ['vault:read', 'note:read', 'note:search', 'graph:read', 'mcp:invoke'];
    return {
      name: '',
      preset: 'readonly_assistant',
      isEnabled: true,
      channels: ['rest', 'mcp'],
      capabilities: [...presetCaps],
      allowAllVaults: false,
      vaultScopes: {}, // vaultId -> { checked, readOnlyOverride, allowedPrefixes, deniedPrefixes }
      allowedTools: '',
      requestsPerMinute: 120,
      writesPerMinute: 30,
      maxPayloadKB: 1024,
      ipAllowlist: '',
      expiresAtLocal: '',
      hadExpiresAt: false,
    };
  }

  function formFromRecord(rec, isClone = false) {
    const scopeMap = {};
    for (const sc of rec.vaultScopes || []) {
      scopeMap[sc.vaultId] = {
        checked: true,
        readOnlyOverride: Boolean(sc.readOnlyOverride),
        allowedPrefixes: (sc.allowedPrefixes || []).join(', '),
        deniedPrefixes: (sc.deniedPrefixes || []).join(', '),
      };
    }
    return {
      name: isClone ? `${rec.name || '未命名'} (副本)` : (rec.name || ''),
      preset: rec.preset || '',
      isEnabled: isClone ? true : Boolean(rec.isEnabled),
      channels: Array.isArray(rec.channels) && rec.channels.length ? [...rec.channels] : ['rest'],
      capabilities: Array.isArray(rec.capabilities) ? [...rec.capabilities] : [],
      allowAllVaults: Boolean(rec.allowAllVaults),
      vaultScopes: scopeMap,
      allowedTools: (rec.allowedTools || []).join(', '),
      requestsPerMinute: rec.rateLimit?.requestsPerMinute || 120,
      writesPerMinute: rec.rateLimit?.writesPerMinute || 30,
      maxPayloadKB: rec.rateLimit?.maxPayloadBytes ? Math.max(1, Math.round(rec.rateLimit.maxPayloadBytes / 1024)) : 1024,
      ipAllowlist: (rec.ipAllowlist || []).join('\n'),
      expiresAtLocal: isClone ? '' : toLocalDatetimeValue(rec.expiresAt),
      hadExpiresAt: !isClone && Boolean(rec.expiresAt),
    };
  }

  function vaultNameById(id) {
    const v = (getVaults() || []).find((x) => x.id === id);
    return v ? v.name : id;
  }

  function summarizeVaultScopes(rec) {
    if (rec.allowAllVaults) return { text: '全部 Vault', warn: false };
    const scopes = rec.vaultScopes || [];
    if (!scopes.length) return { text: '未授权（Fail-Closed）', warn: true };
    const parts = scopes.slice(0, 3).map((sc) => {
      const name = vaultNameById(sc.vaultId);
      const flags = [];
      if (sc.readOnlyOverride) flags.push('只读');
      if (sc.allowedPrefixes?.length) flags.push(`+${sc.allowedPrefixes.length}前缀`);
      if (sc.deniedPrefixes?.length) flags.push(`-${sc.deniedPrefixes.length}排除`);
      return flags.length ? `${name}(${flags.join('/')})` : name;
    });
    if (scopes.length > 3) parts.push(`等 ${scopes.length} 个`);
    return { text: parts.join('、'), warn: false };
  }

  function buildDynamicCapGroups() {
    const groups = CAP_GROUPS.map((g) => ({ ...g, caps: [...g.caps] }));
    const extras = (st.capabilities || []).filter((c) => !ALL_KNOWN_CAPS.has(c));
    if (extras.length) {
      groups.push({
        id: 'other',
        label: '其他扩展权限',
        tone: 'exec',
        caps: extras.map((c) => ({ id: c, label: c, desc: '插件扩展能力' })),
      });
    }
    return groups;
  }

  async function loadPresets() {
    try {
      const data = await api('api-keys/presets');
      st.presets = data.presets || {};
      st.capabilities = data.capabilities || [];
      st.channels = Array.isArray(data.channels) && data.channels.length ? data.channels : ['rest', 'mcp'];
    } catch (e) {
      toast(`加载预设失败: ${e.message}`, true);
    }
  }

  async function loadKeys() {
    st.loadingKeys = true;
    render();
    try {
      const data = await api('api-keys');
      st.keys = Array.isArray(data.keys) ? data.keys : [];
    } catch (e) {
      toast(`加载密钥列表失败: ${e.message}`, true);
    } finally {
      st.loadingKeys = false;
      render();
    }
  }

  async function loadAudit() {
    st.loadingAudit = true;
    render();
    try {
      const p = new URLSearchParams();
      if (st.auditFilter.outcome) p.set('outcome', st.auditFilter.outcome);
      if (st.auditFilter.channel) p.set('channel', st.auditFilter.channel);
      if (st.auditFilter.tokenId) p.set('tokenId', st.auditFilter.tokenId);
      if (st.auditFilter.vaultId) p.set('vaultId', st.auditFilter.vaultId);
      if (st.auditFilter.action.trim()) p.set('action', st.auditFilter.action.trim());
      if (st.auditFilter.limit) p.set('limit', String(st.auditFilter.limit));
      const qs = p.toString();
      const data = await api(`audit${qs ? `?${qs}` : ''}`);
      st.auditEntries = Array.isArray(data.entries) ? data.entries : [];
    } catch (e) {
      toast(`加载审计日志失败: ${e.message}`, true);
    } finally {
      st.loadingAudit = false;
      render();
    }
  }

  function openSecretModal(rec, rawKey, title = '密钥已生成（仅展示一次）') {
    st.secretData = { rec, rawKey, title };
    renderSecretModal();
    secretModalEl.classList.remove('hidden');
  }

  function closeSecretModal() {
    secretModalEl.classList.add('hidden');
    st.secretData = null;
  }

  function renderSecretModal() {
    if (!secretModalEl || !st.secretData) return;
    const { rec, rawKey, title } = st.secretData;
    const extUrl = new URL(`${pluginBase}api/ext/v1/vaults`, window.location.origin).href;
    const mcpEndpoint = mcpUrl();
    const curlSnippet = `curl -sS -H "Authorization: Bearer ${rawKey}" "${extUrl}"`;
    const mcpJsonSnippet = JSON.stringify({
      mcpServers: {
        'obsidian-vault': {
          type: 'http',
          url: mcpEndpoint,
          headers: {
            Authorization: `Bearer ${rawKey}`,
          },
        },
      },
    }, null, 2);

    secretModalEl.innerHTML = `
      <div class="modal-card modal-lg">
        <div class="modal-header">
          <h3>🔑 ${escapeHtml(title)}</h3>
          <button class="icon-btn" data-ak-secret-close aria-label="关闭">×</button>
        </div>
        <div class="modal-body">
          <div class="ak-warn-banner">
            <strong>安全提示：</strong>完整明文密钥仅在此弹窗展示一次，后端仅保存 SHA-256 哈希，关闭后无法再次找回。
          </div>
          <div class="ak-secret-meta">
            <span>名称：<strong>${escapeHtml(rec?.name || '')}</strong></span>
            <span>前缀：<code>${escapeHtml(rec?.keyPrefix || '')}</code></span>
            <span>通道：${(rec?.channels || []).map((c) => `<span class="ak-badge ak-ch-${escapeHtml(c)}">${escapeHtml(c.toUpperCase())}</span>`).join(' ')}</span>
          </div>
          <div class="ak-snippet-block">
            <div class="ak-snippet-head">
              <span>完整 API / MCP 密钥</span>
              <button class="btn btn-primary btn-sm" data-ak-copy="key">复制密钥</button>
            </div>
            <pre class="ak-code-pre"><code>${escapeHtml(rawKey)}</code></pre>
          </div>
          <div class="ak-snippet-block">
            <div class="ak-snippet-head">
              <span>REST API 连通性测试（curl）</span>
              <button class="btn btn-sm" data-ak-copy="curl">复制 curl</button>
            </div>
            <pre class="ak-code-pre"><code>${escapeHtml(curlSnippet)}</code></pre>
          </div>
          <div class="ak-snippet-block">
            <div class="ak-snippet-head">
              <span>MCP Streamable HTTP 客户端配置（Claude / Cursor / VS Code）</span>
              <button class="btn btn-sm" data-ak-copy="mcp">复制 MCP JSON</button>
            </div>
            <pre class="ak-code-pre"><code>${escapeHtml(mcpJsonSnippet)}</code></pre>
          </div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-primary" data-ak-secret-close>我已妥善保存，关闭弹窗</button>
        </div>
      </div>
    `;

    secretModalEl.querySelectorAll('[data-ak-secret-close]').forEach((b) => b.addEventListener('click', closeSecretModal));
    secretModalEl.querySelector('[data-ak-copy="key"]')?.addEventListener('click', () => copyText(rawKey));
    secretModalEl.querySelector('[data-ak-copy="curl"]')?.addEventListener('click', () => copyText(curlSnippet));
    secretModalEl.querySelector('[data-ak-copy="mcp"]')?.addEventListener('click', () => copyText(mcpJsonSnippet));
  }

  function openCreateForm() {
    st.editingId = null;
    st.form = defaultForm();
    st.capSearch = '';
    st.editorOpen = true;
    render();
  }

  function openEditForm(rec, isClone = false) {
    st.editingId = isClone ? null : rec.id;
    st.form = formFromRecord(rec, isClone);
    st.capSearch = '';
    st.editorOpen = true;
    render();
  }

  function closeEditor() {
    st.editorOpen = false;
    st.editingId = null;
    st.form = null;
    render();
  }

  async function handleToggle(rec) {
    try {
      const next = !rec.isEnabled;
      await api(`api-keys/${encodeURIComponent(rec.id)}/toggle`, {
        method: 'POST',
        body: JSON.stringify({ isEnabled: next }),
      });
      toast(next ? `已启用「${rec.name}」` : `已禁用「${rec.name}」`);
      await loadKeys();
    } catch (e) {
      toast(e.message, true);
    }
  }

  async function handleRotate(rec) {
    if (!window.confirm(`确定轮换密钥「${rec.name}」吗？旧密钥将立即失效，需要更新客户端配置。`)) return;
    try {
      const res = await api(`api-keys/${encodeURIComponent(rec.id)}/rotate`, { method: 'POST' });
      toast(`已轮换密钥「${rec.name}」`);
      await loadKeys();
      if (res.rawKey) openSecretModal(res.key || rec, res.rawKey, '密钥已轮换（仅展示一次）');
    } catch (e) {
      toast(e.message, true);
    }
  }

  async function handleDelete(rec) {
    if (!window.confirm(`确定永久删除密钥「${rec.name}」（${rec.keyPrefix}）吗？此操作不可撤销。`)) return;
    try {
      await api(`api-keys/${encodeURIComponent(rec.id)}`, { method: 'DELETE' });
      toast(`已删除密钥「${rec.name}」`);
      await loadKeys();
    } catch (e) {
      toast(e.message, true);
    }
  }

  async function handleSaveForm() {
    const f = st.form;
    if (!f) return;
    const name = f.name.trim();
    if (!name) { toast('请输入密钥名称', true); return; }
    if (!f.channels.length) { toast('请至少选择一个启用通道（REST 或 MCP）', true); return; }

    const vaultScopes = [];
    if (!f.allowAllVaults) {
      for (const [vaultId, cfg] of Object.entries(f.vaultScopes)) {
        if (!cfg?.checked) continue;
        vaultScopes.push({
          vaultId,
          readOnlyOverride: Boolean(cfg.readOnlyOverride),
          allowedPrefixes: splitList(cfg.allowedPrefixes),
          deniedPrefixes: splitList(cfg.deniedPrefixes),
        });
      }
    }

    let expiresAt = null;
    if (f.expiresAtLocal) {
      const d = new Date(f.expiresAtLocal);
      if (Number.isNaN(d.getTime())) { toast('有效期时间格式无效', true); return; }
      expiresAt = d.toISOString();
    }

    const payload = {
      name,
      preset: f.preset || '',
      isEnabled: Boolean(f.isEnabled),
      channels: [...f.channels],
      capabilities: [...f.capabilities],
      allowAllVaults: Boolean(f.allowAllVaults),
      vaultScopes,
      allowedTools: splitList(f.allowedTools),
      rateLimit: {
        requestsPerMinute: Math.max(1, Number(f.requestsPerMinute) || 120),
        writesPerMinute: Math.max(1, Number(f.writesPerMinute) || 30),
        maxPayloadBytes: Math.max(1024, (Number(f.maxPayloadKB) || 1024) * 1024),
      },
      ipAllowlist: splitList(f.ipAllowlist),
    };
    if (expiresAt) payload.expiresAt = expiresAt;
    else if (st.editingId && f.hadExpiresAt) payload.clearExpiresAt = true;

    st.saving = true;
    render();
    try {
      if (st.editingId) {
        await api(`api-keys/${encodeURIComponent(st.editingId)}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        toast(`已更新密钥「${name}」`);
        closeEditor();
        await loadKeys();
      } else {
        const res = await api('api-keys', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        toast(`已创建密钥「${name}」`);
        closeEditor();
        await loadKeys();
        if (res.rawKey) openSecretModal(res.key, res.rawKey, '密钥创建成功（仅展示一次）');
      }
    } catch (e) {
      toast(e.message, true);
    } finally {
      st.saving = false;
      render();
    }
  }

  function renderKeysListHtml() {
    const q = st.keySearch.trim().toLowerCase();
    const list = st.keys.filter((k) => {
      if (!q) return true;
      return (k.name || '').toLowerCase().includes(q)
        || (k.keyPrefix || '').toLowerCase().includes(q)
        || (k.preset || '').toLowerCase().includes(q);
    });
    const enabledCount = st.keys.filter((k) => k.isEnabled).length;
    const mcpCount = st.keys.filter((k) => (k.channels || []).includes('mcp')).length;
    const restCount = st.keys.filter((k) => (k.channels || []).includes('rest')).length;

    const rowsHtml = st.loadingKeys
      ? '<div class="ak-empty">正在加载密钥列表…</div>'
      : !list.length
        ? `<div class="ak-empty">${st.keys.length ? '没有匹配的密钥记录' : '尚未创建任何 API & MCP 密钥。点击右上角「+ 新建密钥」开始配置外部接入权限。'}</div>`
        : list.map((k) => {
          const vs = summarizeVaultScopes(k);
          const presetInfo = PRESET_META[k.preset];
          const expired = k.expiresAt && new Date(k.expiresAt).getTime() < Date.now();
          const expLabel = k.expiresAt
            ? (expired ? `<span class="ak-badge ak-tone-danger">已过期</span>` : `有效至 ${escapeHtml(formatTime(k.expiresAt))}`)
            : '永不过期';
          const channelsHtml = (k.channels || []).map((ch) => `<span class="ak-badge ak-ch-${escapeHtml(ch)}">${escapeHtml(ch.toUpperCase())}</span>`).join('');
          return `
            <div class="ak-card ${k.isEnabled ? '' : 'is-disabled'}" data-key-id="${escapeHtml(k.id)}">
              <div class="ak-card-top">
                <div class="ak-card-title-wrap">
                  <span class="ak-card-name">${escapeHtml(k.name)}</span>
                  <code class="ak-prefix">${escapeHtml(k.keyPrefix || 'lwt_obs_...')}</code>
                  ${channelsHtml}
                  ${presetInfo ? `<span class="ak-badge ak-tone-${presetInfo.tone}">${escapeHtml(presetInfo.label)}</span>` : ''}
                </div>
                <div class="ak-card-actions">
                  <label class="ak-switch" title="${k.isEnabled ? '点击禁用' : '点击启用'}">
                    <input type="checkbox" data-ak-toggle="${escapeHtml(k.id)}" ${k.isEnabled ? 'checked' : ''} />
                    <span class="ak-switch-track"></span>
                    <span class="ak-switch-label">${k.isEnabled ? '启用' : '禁用'}</span>
                  </label>
                  <button class="btn btn-sm" data-ak-edit="${escapeHtml(k.id)}">编辑</button>
                  <button class="btn btn-sm" data-ak-clone="${escapeHtml(k.id)}">克隆</button>
                  <button class="btn btn-sm" data-ak-rotate="${escapeHtml(k.id)}">轮换</button>
                  <button class="btn btn-danger btn-sm" data-ak-delete="${escapeHtml(k.id)}">删除</button>
                </div>
              </div>
              <div class="ak-card-meta">
                <span class="${vs.warn ? 'ak-text-warn' : ''}"><strong>Vault 授权：</strong>${escapeHtml(vs.text)}</span>
                <span><strong>权限：</strong>${(k.capabilities || []).length} 项</span>
                <span><strong>限流：</strong>${k.rateLimit?.requestsPerMinute || 120} 次/分 · 写 ${k.rateLimit?.writesPerMinute || 30} 次/分</span>
                ${k.ipAllowlist?.length ? `<span><strong>IP 白名单：</strong>${k.ipAllowlist.length} 条</span>` : ''}
              </div>
              <div class="ak-card-foot muted text-xs">
                <span>最近使用：${k.lastUsedAt ? escapeHtml(formatTime(k.lastUsedAt)) : '尚未使用'}</span>
                <span>创建于：${escapeHtml(formatTime(k.createdAt) || '-')}</span>
                <span>有效期：${expLabel}</span>
              </div>
            </div>
          `;
        }).join('');

    return `
      <div class="ak-stats-row">
        <div class="ak-stat"><span class="ak-stat-num">${st.keys.length}</span><span class="ak-stat-lbl">总密钥数</span></div>
        <div class="ak-stat"><span class="ak-stat-num ak-text-ok">${enabledCount}</span><span class="ak-stat-lbl">已启用</span></div>
        <div class="ak-stat"><span class="ak-stat-num ak-text-accent">${restCount}</span><span class="ak-stat-lbl">REST 通道</span></div>
        <div class="ak-stat"><span class="ak-stat-num ak-text-purple">${mcpCount}</span><span class="ak-stat-lbl">MCP 通道</span></div>
      </div>
      <div class="ak-toolbar">
        <input id="ak-key-search" class="text-input flex-1" placeholder="按名称、前缀或预设筛选密钥…" value="${escapeHtml(st.keySearch)}" autocomplete="off" />
        <button class="btn btn-sm" id="ak-btn-refresh-keys">刷新</button>
        <button class="btn btn-primary btn-sm" id="ak-btn-create">+ 新建密钥</button>
      </div>
      <div class="ak-list">${rowsHtml}</div>
    `;
  }

  function renderEditorHtml() {
    const f = st.form;
    const vaults = getVaults() || [];
    const presetKeys = Object.keys(st.presets).length
      ? Object.keys(st.presets)
      : ['readonly_assistant', 'editor_agent', 'vault_maintainer', 'admin'];
    const groups = buildDynamicCapGroups();
    const capQuery = st.capSearch.trim().toLowerCase();

    const presetCardsHtml = presetKeys.map((pk) => {
      const meta = PRESET_META[pk] || { label: pk, desc: '', tone: 'exec' };
      const caps = st.presets[pk] || [];
      const active = f.preset === pk;
      return `
        <button type="button" class="ak-preset-card ${active ? 'active' : ''}" data-ak-preset="${escapeHtml(pk)}">
          <div class="ak-preset-head">
            <span class="ak-preset-title">${escapeHtml(meta.label)}</span>
            <span class="ak-badge ak-tone-${meta.tone}">${caps.length} 项</span>
          </div>
          <div class="ak-preset-desc">${escapeHtml(meta.desc || pk)}</div>
        </button>
      `;
    }).join('');

    const vaultRowsHtml = vaults.length
      ? vaults.map((v) => {
        const sc = f.vaultScopes[v.id] || { checked: false, readOnlyOverride: false, allowedPrefixes: '', deniedPrefixes: '' };
        return `
          <div class="ak-vault-row ${sc.checked ? 'is-checked' : ''}" data-ak-vault-row="${escapeHtml(v.id)}">
            <div class="ak-vault-row-head">
              <label class="checkbox-row">
                <input type="checkbox" data-ak-vault-check="${escapeHtml(v.id)}" ${sc.checked ? 'checked' : ''} />
                <strong>${escapeHtml(v.name)}</strong>
                <span class="muted text-xs">${escapeHtml(v.id)}</span>
                ${v.readOnly ? '<span class="ak-badge ak-tone-warn">库本身只读</span>' : ''}
              </label>
              ${sc.checked ? `
                <label class="checkbox-row text-xs">
                  <input type="checkbox" data-ak-vault-ro="${escapeHtml(v.id)}" ${sc.readOnlyOverride ? 'checked' : ''} />
                  单库只读覆写
                </label>
              ` : ''}
            </div>
            ${sc.checked ? `
              <div class="ak-vault-prefixes">
                <label class="ak-field-label">
                  <span>允许目录前缀（逗号分隔，留空表示全库）</span>
                  <input class="text-input text-xs" data-ak-vault-allow="${escapeHtml(v.id)}" value="${escapeHtml(sc.allowedPrefixes)}" placeholder="如：notes/, projects/" />
                </label>
                <label class="ak-field-label">
                  <span>排除目录前缀（Deny-Overrides，恒高于允许前缀）</span>
                  <input class="text-input text-xs" data-ak-vault-deny="${escapeHtml(v.id)}" value="${escapeHtml(sc.deniedPrefixes)}" placeholder="如：private/, secrets/" />
                </label>
              </div>
            ` : ''}
          </div>
        `;
      }).join('')
      : '<div class="muted text-xs">当前尚未挂载任何 Vault，可先勾选「允许全部笔记库」或挂载 Vault 后再编辑。</div>';

    const capGroupsHtml = groups.map((g) => {
      const visibleCaps = g.caps.filter((c) => !capQuery || c.id.toLowerCase().includes(capQuery) || c.desc.toLowerCase().includes(capQuery));
      if (!visibleCaps.length) return '';
      const checkedCount = g.caps.filter((c) => f.capabilities.includes(c.id)).length;
      const allChecked = checkedCount === g.caps.length;
      return `
        <div class="ak-cap-group">
          <div class="ak-cap-group-head">
            <label class="checkbox-row">
              <input type="checkbox" data-ak-cap-group="${escapeHtml(g.id)}" ${allChecked ? 'checked' : ''} />
              <span class="ak-badge ak-tone-${g.tone}">${escapeHtml(g.label)}</span>
              <span class="muted text-xs">${checkedCount} / ${g.caps.length}</span>
            </label>
          </div>
          <div class="ak-cap-grid">
            ${visibleCaps.map((c) => `
              <label class="ak-cap-item">
                <input type="checkbox" data-ak-cap="${escapeHtml(c.id)}" ${f.capabilities.includes(c.id) ? 'checked' : ''} />
                <div class="ak-cap-info">
                  <code>${escapeHtml(c.label)}</code>
                  <span class="muted text-xs">${escapeHtml(c.desc)}</span>
                </div>
              </label>
            `).join('')}
          </div>
        </div>
      `;
    }).join('');

    return `
      <div class="ak-editor">
        <div class="ak-editor-head">
          <div class="row gap-2">
            <button type="button" class="btn btn-sm" id="ak-btn-back">← 返回列表</button>
            <strong>${st.editingId ? '编辑 API & MCP 密钥' : '新建 API & MCP 密钥'}</strong>
          </div>
          <div class="row gap-2">
            <button type="button" class="btn btn-sm" id="ak-btn-cancel-edit">取消</button>
            <button type="button" class="btn btn-primary btn-sm" id="ak-btn-save" ${st.saving ? 'disabled' : ''}>${st.saving ? '保存中…' : (st.editingId ? '保存修改' : '创建并生成密钥')}</button>
          </div>
        </div>

        <!-- 第一段：基础配置与快捷预设 -->
        <section class="ak-section">
          <div class="ak-section-title">1. 基础配置与快捷预设</div>
          <div class="ak-presets-grid">${presetCardsHtml}</div>
          <div class="ak-form-grid-2 mt-2">
            <label class="ak-field-label">
              <span>密钥名称 *</span>
              <input id="ak-f-name" class="text-input" value="${escapeHtml(f.name)}" placeholder="如：Claude Desktop 只读助手" />
            </label>
            <div class="ak-field-label">
              <span>启用通道 *</span>
              <div class="row gap-2" style="min-height:30px">
                ${st.channels.map((ch) => `
                  <label class="checkbox-row">
                    <input type="checkbox" data-ak-channel="${escapeHtml(ch)}" ${f.channels.includes(ch) ? 'checked' : ''} />
                    <span class="ak-badge ak-ch-${escapeHtml(ch)}">${escapeHtml(ch.toUpperCase())}</span>
                  </label>
                `).join('')}
                <label class="checkbox-row" style="margin-left:auto">
                  <input id="ak-f-enabled" type="checkbox" ${f.isEnabled ? 'checked' : ''} />
                  立即启用
                </label>
              </div>
            </div>
          </div>
          <div class="ak-form-grid-3 mt-2">
            <label class="ak-field-label">
              <span>总限流（次/分钟）</span>
              <input id="ak-f-rpm" type="number" min="1" class="text-input" value="${escapeHtml(f.requestsPerMinute)}" />
            </label>
            <label class="ak-field-label">
              <span>写操作限流（次/分钟）</span>
              <input id="ak-f-wpm" type="number" min="1" class="text-input" value="${escapeHtml(f.writesPerMinute)}" />
            </label>
            <label class="ak-field-label">
              <span>单次负载上限（KB）</span>
              <input id="ak-f-payload" type="number" min="1" class="text-input" value="${escapeHtml(f.maxPayloadKB)}" />
            </label>
          </div>
          <div class="ak-form-grid-2 mt-2">
            <label class="ak-field-label">
              <span>有效期（留空表示永不过期）</span>
              <div class="row gap-1">
                <input id="ak-f-expires" type="datetime-local" class="text-input flex-1" value="${escapeHtml(f.expiresAtLocal)}" />
                <button type="button" class="btn btn-sm" data-ak-exp-days="30">30天</button>
                <button type="button" class="btn btn-sm" data-ak-exp-days="90">90天</button>
                <button type="button" class="btn btn-sm" data-ak-exp-days="0">永久</button>
              </div>
            </label>
            <label class="ak-field-label">
              <span>IP / CIDR 白名单（每行或逗号分隔，留空不限制）</span>
              <textarea id="ak-f-ips" class="text-input ak-textarea" rows="2" placeholder="10.126.1.0/24&#10;127.0.0.1/32">${escapeHtml(f.ipAllowlist)}</textarea>
            </label>
          </div>
        </section>

        <!-- 第二段：笔记库与目录边界 -->
        <section class="ak-section">
          <div class="ak-section-title row" style="justify-content:space-between">
            <span>2. 笔记库与目录边界（Fail-Closed + Deny-Overrides）</span>
            <label class="checkbox-row text-xs">
              <input id="ak-f-all-vaults" type="checkbox" ${f.allowAllVaults ? 'checked' : ''} />
              允许访问全部 Vault
            </label>
          </div>
          <div class="muted text-xs">系统恒强制排除 <code>.obsidian/</code>、<code>.git/</code>、<code>.lwt-binding.json</code>；未勾选任何 Vault 且未开启全库访问时拒绝所有请求。</div>
          ${f.allowAllVaults ? '<div class="info-box mt-1">已开启全部 Vault 访问权限（仍受下方功能权限矩阵与系统隐式保护目录约束）。</div>' : `<div class="ak-vault-list mt-1">${vaultRowsHtml}</div>`}
        </section>

        <!-- 第三段：功能权限与 MCP 工具矩阵 -->
        <section class="ak-section">
          <div class="ak-section-title row" style="justify-content:space-between;flex-wrap:wrap;gap:6px">
            <span>3. 功能权限矩阵（已选 ${f.capabilities.length} 项）</span>
            <input id="ak-cap-search" class="text-input text-xs" style="max-width:220px" placeholder="搜索权限项…" value="${escapeHtml(st.capSearch)}" autocomplete="off" />
          </div>
          <div class="ak-cap-groups">${capGroupsHtml || '<div class="muted text-xs">无匹配权限项</div>'}</div>
          <label class="ak-field-label mt-2">
            <span>MCP 工具白名单（可选，逗号分隔工具名；留空表示按上述能力自动动态裁剪）</span>
            <input id="ak-f-tools" class="text-input text-xs" value="${escapeHtml(f.allowedTools)}" placeholder="如：obsidian_list_vaults, obsidian_read_note, obsidian_search" />
          </label>
        </section>
      </div>
    `;
  }

  function renderAuditHtml() {
    const vaults = getVaults() || [];
    const af = st.auditFilter;
    const keyNameMap = new Map(st.keys.map((k) => [k.id, k.name]));

    const rowsHtml = st.loadingAudit
      ? '<tr><td colspan="8" class="ak-empty">正在查询审计日志…</td></tr>'
      : !st.auditEntries.length
        ? '<tr><td colspan="8" class="ak-empty">暂无匹配的审计记录</td></tr>'
        : st.auditEntries.map((e) => {
          const outcomeCls = e.outcome === 'allow'
            ? 'ak-tone-ok'
            : e.outcome === 'deny'
              ? 'ak-tone-danger'
              : e.outcome === 'conflict'
                ? 'ak-tone-warn'
                : 'ak-tone-danger';
          const tokenLabel = e.tokenId ? (keyNameMap.get(e.tokenId) ? `${keyNameMap.get(e.tokenId)} (${e.tokenId.slice(0, 8)})` : e.tokenId) : '-';
          const target = [e.vaultId ? vaultNameById(e.vaultId) : '', e.path || ''].filter(Boolean).join(' / ') || '-';
          return `
            <tr>
              <td class="ak-mono text-xs">${escapeHtml(formatTime(e.ts) || e.ts || '-')}</td>
              <td><span class="ak-badge ${outcomeCls}">${escapeHtml(e.outcome || '-')}</span></td>
              <td><span class="ak-badge ak-ch-${escapeHtml(e.channel || 'admin')}">${escapeHtml((e.channel || '-').toUpperCase())}</span></td>
              <td class="ak-mono text-xs">${escapeHtml(e.action || '-')}</td>
              <td class="text-xs">${escapeHtml(tokenLabel)}</td>
              <td class="ak-mono text-xs ak-cell-wrap">${escapeHtml(target)}</td>
              <td class="ak-mono text-xs">${escapeHtml(e.clientIp || '-')}</td>
              <td class="text-xs">${e.httpStatus ? `<code>${e.httpStatus}</code>` : ''}${e.latencyMs ? ` <span class="muted">${e.latencyMs}ms</span>` : ''}${e.reason ? `<div class="ak-text-danger">${escapeHtml(e.reason)}</div>` : ''}</td>
            </tr>
          `;
        }).join('');

    return `
      <div class="ak-audit-filters">
        <select id="ak-af-outcome" class="select-input">
          <option value="" ${!af.outcome ? 'selected' : ''}>全部结果</option>
          <option value="allow" ${af.outcome === 'allow' ? 'selected' : ''}>allow（放行）</option>
          <option value="deny" ${af.outcome === 'deny' ? 'selected' : ''}>deny（拒绝）</option>
          <option value="conflict" ${af.outcome === 'conflict' ? 'selected' : ''}>conflict（冲突）</option>
          <option value="error" ${af.outcome === 'error' ? 'selected' : ''}>error（错误）</option>
        </select>
        <select id="ak-af-channel" class="select-input">
          <option value="" ${!af.channel ? 'selected' : ''}>全部通道</option>
          <option value="rest" ${af.channel === 'rest' ? 'selected' : ''}>REST</option>
          <option value="mcp" ${af.channel === 'mcp' ? 'selected' : ''}>MCP</option>
          <option value="admin" ${af.channel === 'admin' ? 'selected' : ''}>Admin</option>
        </select>
        <select id="ak-af-token" class="select-input">
          <option value="">全部密钥</option>
          ${st.keys.map((k) => `<option value="${escapeHtml(k.id)}" ${af.tokenId === k.id ? 'selected' : ''}>${escapeHtml(k.name)} (${escapeHtml(k.keyPrefix)})</option>`).join('')}
        </select>
        <select id="ak-af-vault" class="select-input">
          <option value="">全部 Vault</option>
          ${vaults.map((v) => `<option value="${escapeHtml(v.id)}" ${af.vaultId === v.id ? 'selected' : ''}>${escapeHtml(v.name)}</option>`).join('')}
        </select>
        <input id="ak-af-action" class="text-input" style="max-width:170px" placeholder="按动作筛选…" value="${escapeHtml(af.action)}" />
        <select id="ak-af-limit" class="select-input" style="max-width:96px">
          <option value="50" ${af.limit === 50 ? 'selected' : ''}>50 条</option>
          <option value="100" ${af.limit === 100 ? 'selected' : ''}>100 条</option>
          <option value="200" ${af.limit === 200 ? 'selected' : ''}>200 条</option>
        </select>
        <button class="btn btn-primary btn-sm" id="ak-btn-query-audit">查询</button>
      </div>
      <div class="ak-table-wrap">
        <table class="ak-table">
          <thead>
            <tr>
              <th>时间</th>
              <th>结果</th>
              <th>通道</th>
              <th>动作</th>
              <th>密钥</th>
              <th>目标 Vault / 路径</th>
              <th>来源 IP</th>
              <th>状态 / 详情</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
    `;
  }

  function render() {
    if (!modalEl) return;
    const bodyHtml = st.tab === 'audit'
      ? renderAuditHtml()
      : (st.editorOpen ? renderEditorHtml() : renderKeysListHtml());

    modalEl.innerHTML = `
      <div class="modal-card modal-xl ak-modal-card">
        <div class="modal-header">
          <div class="row gap-2" style="flex-wrap:wrap">
            <h3>🔑 API & MCP 密钥管理</h3>
            <div class="segmented" role="tablist">
              <button type="button" data-ak-tab="keys" class="${st.tab === 'keys' ? 'active' : ''}">密钥列表 (${st.keys.length})</button>
              <button type="button" data-ak-tab="audit" class="${st.tab === 'audit' ? 'active' : ''}">审计日志</button>
            </div>
          </div>
          <button class="icon-btn" data-ak-close aria-label="关闭">×</button>
        </div>
        <div class="modal-body ak-modal-body">${bodyHtml}</div>
      </div>
    `;

    bindModalEvents();
  }

  function bindModalEvents() {
    modalEl.querySelector('[data-ak-close]')?.addEventListener('click', close);
    modalEl.querySelectorAll('[data-ak-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.akTab;
        if (st.tab === next) return;
        st.tab = next;
        if (next === 'audit') void loadAudit();
        else render();
      });
    });

    if (st.tab === 'keys' && !st.editorOpen) {
      const searchInput = modalEl.querySelector('#ak-key-search');
      searchInput?.addEventListener('input', (e) => {
        st.keySearch = e.target.value;
        const pos = e.target.selectionStart;
        render();
        const nextInput = modalEl.querySelector('#ak-key-search');
        if (nextInput) { nextInput.focus(); nextInput.setSelectionRange(pos, pos); }
      });
      modalEl.querySelector('#ak-btn-refresh-keys')?.addEventListener('click', () => loadKeys());
      modalEl.querySelector('#ak-btn-create')?.addEventListener('click', openCreateForm);
      modalEl.querySelectorAll('[data-ak-toggle]').forEach((el) => {
        el.addEventListener('change', () => {
          const rec = st.keys.find((k) => k.id === el.dataset.akToggle);
          if (rec) void handleToggle(rec);
        });
      });
      modalEl.querySelectorAll('[data-ak-edit]').forEach((el) => {
        el.addEventListener('click', () => {
          const rec = st.keys.find((k) => k.id === el.dataset.akEdit);
          if (rec) openEditForm(rec, false);
        });
      });
      modalEl.querySelectorAll('[data-ak-clone]').forEach((el) => {
        el.addEventListener('click', () => {
          const rec = st.keys.find((k) => k.id === el.dataset.akClone);
          if (rec) openEditForm(rec, true);
        });
      });
      modalEl.querySelectorAll('[data-ak-rotate]').forEach((el) => {
        el.addEventListener('click', () => {
          const rec = st.keys.find((k) => k.id === el.dataset.akRotate);
          if (rec) void handleRotate(rec);
        });
      });
      modalEl.querySelectorAll('[data-ak-delete]').forEach((el) => {
        el.addEventListener('click', () => {
          const rec = st.keys.find((k) => k.id === el.dataset.akDelete);
          if (rec) void handleDelete(rec);
        });
      });
    } else if (st.tab === 'keys' && st.editorOpen && st.form) {
      const f = st.form;
      modalEl.querySelector('#ak-btn-back')?.addEventListener('click', closeEditor);
      modalEl.querySelector('#ak-btn-cancel-edit')?.addEventListener('click', closeEditor);
      modalEl.querySelector('#ak-btn-save')?.addEventListener('click', () => handleSaveForm());

      modalEl.querySelectorAll('[data-ak-preset]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const pk = btn.dataset.akPreset;
          f.preset = pk;
          if (Array.isArray(st.presets[pk])) f.capabilities = [...st.presets[pk]];
          render();
        });
      });

      modalEl.querySelector('#ak-f-name')?.addEventListener('input', (e) => { f.name = e.target.value; });
      modalEl.querySelector('#ak-f-enabled')?.addEventListener('change', (e) => { f.isEnabled = e.target.checked; });
      modalEl.querySelector('#ak-f-rpm')?.addEventListener('input', (e) => { f.requestsPerMinute = e.target.value; });
      modalEl.querySelector('#ak-f-wpm')?.addEventListener('input', (e) => { f.writesPerMinute = e.target.value; });
      modalEl.querySelector('#ak-f-payload')?.addEventListener('input', (e) => { f.maxPayloadKB = e.target.value; });
      modalEl.querySelector('#ak-f-expires')?.addEventListener('input', (e) => { f.expiresAtLocal = e.target.value; });
      modalEl.querySelector('#ak-f-ips')?.addEventListener('input', (e) => { f.ipAllowlist = e.target.value; });
      modalEl.querySelector('#ak-f-tools')?.addEventListener('input', (e) => { f.allowedTools = e.target.value; });

      modalEl.querySelectorAll('[data-ak-exp-days]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const days = Number(btn.dataset.akExpDays);
          if (!days) {
            f.expiresAtLocal = '';
          } else {
            const d = new Date(Date.now() + days * 86400000);
            f.expiresAtLocal = toLocalDatetimeValue(d.toISOString());
          }
          const inp = modalEl.querySelector('#ak-f-expires');
          if (inp) inp.value = f.expiresAtLocal;
        });
      });

      modalEl.querySelectorAll('[data-ak-channel]').forEach((el) => {
        el.addEventListener('change', () => {
          const ch = el.dataset.akChannel;
          if (el.checked && !f.channels.includes(ch)) f.channels.push(ch);
          else if (!el.checked) f.channels = f.channels.filter((x) => x !== ch);
        });
      });

      modalEl.querySelector('#ak-f-all-vaults')?.addEventListener('change', (e) => {
        f.allowAllVaults = e.target.checked;
        render();
      });

      modalEl.querySelectorAll('[data-ak-vault-check]').forEach((el) => {
        el.addEventListener('change', () => {
          const vid = el.dataset.akVaultCheck;
          if (!f.vaultScopes[vid]) {
            f.vaultScopes[vid] = { checked: false, readOnlyOverride: false, allowedPrefixes: '', deniedPrefixes: '' };
          }
          f.vaultScopes[vid].checked = el.checked;
          render();
        });
      });
      modalEl.querySelectorAll('[data-ak-vault-ro]').forEach((el) => {
        el.addEventListener('change', () => {
          const vid = el.dataset.akVaultRo;
          if (f.vaultScopes[vid]) f.vaultScopes[vid].readOnlyOverride = el.checked;
        });
      });
      modalEl.querySelectorAll('[data-ak-vault-allow]').forEach((el) => {
        el.addEventListener('input', () => {
          const vid = el.dataset.akVaultAllow;
          if (f.vaultScopes[vid]) f.vaultScopes[vid].allowedPrefixes = el.value;
        });
      });
      modalEl.querySelectorAll('[data-ak-vault-deny]').forEach((el) => {
        el.addEventListener('input', () => {
          const vid = el.dataset.akVaultDeny;
          if (f.vaultScopes[vid]) f.vaultScopes[vid].deniedPrefixes = el.value;
        });
      });

      const capSearchEl = modalEl.querySelector('#ak-cap-search');
      capSearchEl?.addEventListener('input', (e) => {
        st.capSearch = e.target.value;
        const pos = e.target.selectionStart;
        render();
        const nextEl = modalEl.querySelector('#ak-cap-search');
        if (nextEl) { nextEl.focus(); nextEl.setSelectionRange(pos, pos); }
      });

      const groups = buildDynamicCapGroups();
      modalEl.querySelectorAll('[data-ak-cap-group]').forEach((el) => {
        const g = groups.find((x) => x.id === el.dataset.akCapGroup);
        if (g) {
          const cnt = g.caps.filter((c) => f.capabilities.includes(c.id)).length;
          el.indeterminate = cnt > 0 && cnt < g.caps.length;
        }
        el.addEventListener('change', () => {
          if (!g) return;
          const ids = g.caps.map((c) => c.id);
          if (el.checked) {
            for (const id of ids) if (!f.capabilities.includes(id)) f.capabilities.push(id);
          } else {
            f.capabilities = f.capabilities.filter((x) => !ids.includes(x));
          }
          f.preset = '';
          render();
        });
      });

      modalEl.querySelectorAll('[data-ak-cap]').forEach((el) => {
        el.addEventListener('change', () => {
          const cap = el.dataset.akCap;
          if (el.checked && !f.capabilities.includes(cap)) f.capabilities.push(cap);
          else if (!el.checked) f.capabilities = f.capabilities.filter((x) => x !== cap);
          f.preset = '';
          render();
        });
      });
    } else if (st.tab === 'audit') {
      modalEl.querySelector('#ak-af-outcome')?.addEventListener('change', (e) => { st.auditFilter.outcome = e.target.value; void loadAudit(); });
      modalEl.querySelector('#ak-af-channel')?.addEventListener('change', (e) => { st.auditFilter.channel = e.target.value; void loadAudit(); });
      modalEl.querySelector('#ak-af-token')?.addEventListener('change', (e) => { st.auditFilter.tokenId = e.target.value; void loadAudit(); });
      modalEl.querySelector('#ak-af-vault')?.addEventListener('change', (e) => { st.auditFilter.vaultId = e.target.value; void loadAudit(); });
      modalEl.querySelector('#ak-af-limit')?.addEventListener('change', (e) => { st.auditFilter.limit = Number(e.target.value) || 100; void loadAudit(); });
      const actInp = modalEl.querySelector('#ak-af-action');
      actInp?.addEventListener('input', (e) => { st.auditFilter.action = e.target.value; });
      actInp?.addEventListener('keydown', (e) => { if (e.key === 'Enter') void loadAudit(); });
      modalEl.querySelector('#ak-btn-query-audit')?.addEventListener('click', () => loadAudit());
    }
  }

  async function open(initialTab = 'keys') {
    st.tab = initialTab;
    st.editorOpen = false;
    modalEl.classList.remove('hidden');
    render();
    await Promise.all([loadPresets(), loadKeys()]);
    if (st.tab === 'audit') await loadAudit();
  }

  function close() {
    modalEl.classList.add('hidden');
  }

  function isOpen() {
    return !modalEl.classList.contains('hidden');
  }

  function isSecretOpen() {
    return !secretModalEl.classList.contains('hidden');
  }

  modalEl?.addEventListener('click', (e) => {
    if (e.target === modalEl) close();
  });

  return { open, close, closeSecretModal, isOpen, isSecretOpen };
}
