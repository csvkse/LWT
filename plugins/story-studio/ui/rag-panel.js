// ReferenceRAG cross-plugin integration UI helpers (settings card, cite badge, and folder indexing)
import { apiJSON } from './api.js';

const STATE_LABELS = {
  HEALTHY: { text: '已就绪 (HEALTHY)', cls: 'ok' },
  DEGRADED: { text: '降级检索 (DEGRADED)', cls: 'warn' },
  STOPPED: { text: '未启动 (STOPPED)', cls: 'muted' },
  FORBIDDEN: { text: '未授权 (缺 allowedCallers)', cls: 'err' },
  NOT_INSTALLED: { text: '未安装', cls: 'muted' },
  CIRCUIT_OPEN: { text: '熔断冷却中', cls: 'warn' },
  UNCONFIGURED: { text: '未接入宿主通信', cls: 'muted' },
  ERROR: { text: '连接异常', cls: 'err' }
};

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export async function fetchRagStatus(refresh = false) {
  try {
    return await apiJSON(`/rag/status${refresh ? '?refresh=1' : ''}`);
  } catch (err) {
    return { configured: false, available: false, state: 'ERROR', message: err.message };
  }
}

export async function fetchRagSources() {
  try {
    const res = await apiJSON('/rag/sources');
    return Array.isArray(res?.sources) ? res.sources : [];
  } catch {
    return [];
  }
}

/**
 * Mounts the ReferenceRAG integration settings card into a container element.
 * Returns a getter `readRagForm()` that reads current form values for PUT /api/settings.
 */
export function mountRagSettingsCard(container, currentRag = {}) {
  const rag = {
    enabled: Boolean(currentRag?.enabled),
    auto_recall_rp: currentRag?.auto_recall_rp !== false,
    auto_recall_novel: currentRag?.auto_recall_novel !== false,
    top_k: Number(currentRag?.top_k) || 4,
    score_threshold: Number(currentRag?.score_threshold) || 0.50,
    timeout_ms: Number(currentRag?.timeout_ms) || 2500
  };

  const card = document.createElement('div');
  card.className = 'card rag-card';
  card.innerHTML = `
    <div class="rag-card-head">
      <div>
        <div class="card-title">📚 知识库联动（ReferenceRAG）</div>
        <div class="muted" style="font-size:12px">语义化 Lorebook++、外部 Obsidian 考据/文风召回与作品目录索引</div>
      </div>
      <span class="rag-status-pill muted" data-rag-pill>检测中…</span>
    </div>
    <div class="rag-card-actions">
      <label class="rag-toggle">
        <input type="checkbox" data-rag-enabled ${rag.enabled ? 'checked' : ''} />
        <span>启用 ReferenceRAG 知识库联动</span>
      </label>
      <div class="rag-btn-group">
        <button type="button" class="btn btn-sm" data-rag-probe>重新检测</button>
        <a class="btn btn-sm" href="/plugins/reference-rag/" target="_blank" rel="noopener">打开控制台 ↗</a>
      </div>
    </div>
    <div class="muted" style="font-size:12px;margin-top:6px" data-rag-sources-info></div>
    <details class="rag-advanced">
      <summary>高级检索参数</summary>
      <div class="rag-grid">
        <label><input type="checkbox" data-rag-rp ${rag.auto_recall_rp ? 'checked' : ''} /> RP 自动召回</label>
        <label><input type="checkbox" data-rag-novel ${rag.auto_recall_novel ? 'checked' : ''} /> 小说自动召回</label>
        <label>TopK 上限 <input type="number" min="1" max="10" step="1" data-rag-topk value="${rag.top_k}" /></label>
        <label>相关性阈值 <input type="number" min="0" max="1" step="0.05" data-rag-thresh value="${rag.score_threshold}" /></label>
        <label>超时预算(ms) <input type="number" min="500" max="10000" step="100" data-rag-timeout value="${rag.timeout_ms}" /></label>
      </div>
    </details>
  `;
  container.appendChild(card);

  const pill = card.querySelector('[data-rag-pill]');
  const info = card.querySelector('[data-rag-sources-info]');
  const probeBtn = card.querySelector('[data-rag-probe]');

  let probing = false;
  async function runProbe(refresh = false) {
    if (probing) return;
    probing = true;
    probeBtn.disabled = true;
    pill.className = 'rag-status-pill muted';
    pill.textContent = '检测中…';
    try {
      const st = await fetchRagStatus(refresh);
      const meta = STATE_LABELS[st.state] || STATE_LABELS.ERROR;
      pill.className = `rag-status-pill ${meta.cls}`;
      pill.textContent = `● ${meta.text}`;
      if (st.available) {
        const sources = await fetchRagSources();
        info.textContent = sources.length
          ? `已发现 ${sources.length} 个可用知识库：${sources.slice(0, 4).map((s) => s.name).join('、')}${sources.length > 4 ? '…' : ''}`
          : '已连通 ReferenceRAG，当前暂无可用知识库。';
      } else {
        info.textContent = st.message || '当前不可用，创作时将自动无感降级为纯本地 Lorebook。';
      }
    } finally {
      setTimeout(() => {
        probing = false;
        probeBtn.disabled = false;
      }, 1500);
    }
  }

  probeBtn.addEventListener('click', () => runProbe(true));
  runProbe(false);

  return function readRagForm() {
    return {
      enabled: Boolean(card.querySelector('[data-rag-enabled]')?.checked),
      auto_recall_rp: Boolean(card.querySelector('[data-rag-rp]')?.checked),
      auto_recall_novel: Boolean(card.querySelector('[data-rag-novel]')?.checked),
      top_k: Math.max(1, Math.min(10, Number(card.querySelector('[data-rag-topk]')?.value) || 4)),
      score_threshold: Math.max(0, Math.min(1, Number(card.querySelector('[data-rag-thresh]')?.value) || 0.5)),
      timeout_ms: Math.max(500, Math.min(10000, Number(card.querySelector('[data-rag-timeout]')?.value) || 2500))
    };
  };
}

/**
 * Renders a compact collapsible citation badge for SSE rag_meta events.
 */
export function renderRagCiteBadge(meta) {
  if (!meta || meta.status !== 'hit' || !Array.isArray(meta.hits) || meta.hits.length === 0) return '';
  const engineLabel = meta.engine === 'bm25' ? 'BM25 关键词检索' : '混合语义检索';
  const items = meta.hits.map((h) => `
    <li class="rag-cite-item">
      <strong>${esc(h.title || h.sourceKey)}</strong>
      ${h.kbName ? `<span class="muted">[${esc(h.kbName)}]</span>` : ''}
      ${h.score ? `<span class="muted">(${Number(h.score).toFixed(2)})</span>` : ''}
      <div class="rag-cite-snippet">${esc((h.content || '').slice(0, 160))}</div>
    </li>
  `).join('');
  return `
    <details class="rag-cite-badge">
      <summary>📚 参考了 ${meta.hits.length} 条知识库片段（${meta.took_ms || 0}ms · ${engineLabel}）</summary>
      <ul class="rag-cite-list">${items}</ul>
    </details>
  `;
}

export function mountRagBindingPanel(container, { bindings = [], disabled = false, novelId = '', onSave } = {}) {
  let currentBindings = Array.isArray(bindings) ? bindings.map((b) => ({ ...b })) : [];
  let currentDisabled = Boolean(disabled);


  const box = document.createElement('details');
  box.className = 'rag-advanced';
  box.innerHTML = `
    <summary>📚 关联知识库（${currentBindings.length} 个${currentDisabled ? ' · 已暂停' : ''}）</summary>
    <div style="margin-top:8px;display:flex;flex-direction:column;gap:8px;">
      <label class="rag-toggle">
        <input type="checkbox" data-bind-disabled ${currentDisabled ? 'checked' : ''} />
        <span>当前${novelId ? '作品' : '会话'}临时关闭自动召回</span>
      </label>
      <div data-bind-list class="muted" style="font-size:12px;">正在加载知识库列表…</div>
    </div>
  `;
  container.appendChild(box);

  const listEl = box.querySelector('[data-bind-list]');
  const disabledCb = box.querySelector('[data-bind-disabled]');
  const summaryEl = box.querySelector('summary');

  function updateSummary() {
    summaryEl.textContent = `📚 关联知识库（${currentBindings.length} 个${currentDisabled ? ' · 已暂停' : ''}）`;
  }

  async function persist() {
    updateSummary();
    if (typeof onSave === 'function') {
      try { await onSave({ rag_bindings: currentBindings, rag_disabled: currentDisabled }); }
      catch (error) { summaryEl.textContent = error.message; }
    }
  }

  disabledCb.addEventListener('change', () => {
    currentDisabled = disabledCb.checked;
    persist();
  });

  fetchRagSources().then((sources) => {
    if (!sources.length) {
      listEl.textContent = '暂无可用知识库（请先在设置页检测 ReferenceRAG 连通性）。';
      return;
    }
    listEl.innerHTML = '';
    const byId = new Map(currentBindings.map((b) => [b.kb_id, b]));
    sources.forEach((src) => {
      const existing = byId.get(src.id);
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;gap:8px;margin:4px 0;flex-wrap:wrap;';
      row.innerHTML = `
        <label class="rag-toggle" style="flex:1;min-width:140px;">
          <input type="checkbox" ${existing ? 'checked' : ''} data-kb-id="${esc(src.id)}" />
          <span>${esc(src.name)}</span>
        </label>
        <select data-kb-role="${esc(src.id)}" class="btn btn-sm">
          <option value="lore" ${(!existing || existing.role === 'lore') ? 'selected' : ''}>考据/设定</option>
          <option value="style" ${(existing?.role === 'style') ? 'selected' : ''}>文风范本</option>
          <option value="story_memory" ${(existing?.role === 'story_memory') ? 'selected' : ''}>作品记忆</option>
        </select>
      `;
      const cb = row.querySelector('input[type="checkbox"]');
      const sel = row.querySelector('select');
      const syncRow = () => {
        currentBindings = currentBindings.filter((b) => b.kb_id !== src.id);
        if (cb.checked) {
          currentBindings.push({ kb_id: src.id, kb_name: src.name, role: sel.value });
        }
        persist();
      };
      cb.addEventListener('change', syncRow);
      sel.addEventListener('change', () => { if (cb.checked) syncRow(); });
      listEl.appendChild(row);
    });

  });
}
