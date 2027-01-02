(function initLwtObsidianBindWidget() {
  'use strict';

  if (window.__LWT_OBSIDIAN_BIND_WIDGET_LOADED__) return;
  window.__LWT_OBSIDIAN_BIND_WIDGET_LOADED__ = true;

  const STYLE_ID = 'lwt-obw-styles';
  // Static asset mount /api/Plugins/story-studio/Assets/... needs the subpath proxy base.
  const API_BASE = window.location.pathname.toLowerCase().includes('/api/plugins/story-studio/assets/')
    ? '/plugins/story-studio/api/v1/obsidian-binding'
    : './api/v1/obsidian-binding';
  const VAULTS_API = '/plugins/obsidian-vault/api/v1/vaults';
  const FETCH_TIMEOUT_MS = 15000;

  const STRATEGY_LABELS = {
    mirror_one_way: '单向镜像 (mirror_one_way)',
    bidir_incremental: '双向增量 (bidir_incremental)',
    on_demand_snapshot: '按需快照 (on_demand_snapshot)',
    symlink_bind: '符号链接 (symlink_bind)',
  };

  const ALL_STRATEGIES = [
    'mirror_one_way',
    'bidir_incremental',
    'on_demand_snapshot',
    'symlink_bind',
  ];

  const CONFLICT_LABELS = {
    keep_both_rename: '保留双方并重命名 (keep_both_rename)',
    source_wins: '源插件优先 (source_wins)',
    obsidian_wins: 'Obsidian 优先 (obsidian_wins)',
    manual: '人工介入 (manual)',
  };

  const ALL_CONFLICTS = [
    'keep_both_rename',
    'source_wins',
    'obsidian_wins',
    'manual',
  ];

  const STATE_META = {
    UNBOUND: { label: '未绑定', tone: 'muted' },
    VALIDATING: { label: '同步中', tone: 'syncing' },
    BINDING: { label: '同步中', tone: 'syncing' },
    SYNCING: { label: '同步中', tone: 'syncing' },
    UNBINDING: { label: '同步中', tone: 'syncing' },
    BOUND: { label: '已绑定', tone: 'ok' },
    DRIFTED: { label: '待同步', tone: 'warn' },
    CONFLICT: { label: '冲突', tone: 'conflict' },
    ERROR: { label: '异常', tone: 'error' },
  };

  const TRANSIENT_STATES = new Set(['VALIDATING', 'BINDING', 'SYNCING', 'UNBINDING']);

  const state = {
    spec: null,
    bindings: [],
    vaults: [],
    vaultsLoaded: false,
    vaultsError: '',
    manualVaultMode: false,
    statusWarning: '',
    loadingStatus: false,
    loadingModal: false,
    submittingBind: false,
    busyIds: new Set(),
    modalOpen: false,
    pollTimer: null,
    pollCount: 0,
    cleanupMode: 'keep_files',
  };

  let triggerBtn = null;
  let badgeEl = null;
  let modalOverlay = null;
  let modalBodyEl = null;
  let toastWrap = null;

  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      .lwt-obw-trigger {
        --obw-bg: var(--bg, var(--rh-bg, #0f141c));
        --obw-surface: var(--surface, var(--rh-surface, var(--panel, #171e29)));
        --obw-surface-2: var(--surface-2, var(--rh-surface-2, var(--panel-alt, #1f2937)));
        --obw-border: var(--border, var(--rh-border, #2c384a));
        --obw-text: var(--text, var(--rh-text, #e6edf5));
        --obw-muted: var(--muted, var(--rh-muted, #93a4ba));
        --obw-accent: var(--accent, var(--rh-primary, #3b82f6));
        --obw-accent-hover: var(--accent-hover, var(--rh-primary-hover, #2563eb));
        --obw-ok: var(--ok, var(--rh-ok, #22c55e));
        --obw-warn: var(--warn, var(--rh-warn, #f59e0b));
        --obw-danger: var(--err, var(--rh-danger, var(--danger, #ef4444)));
        --obw-radius: var(--radius, var(--rh-radius, 8px));
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 5px 10px;
        border-radius: var(--obw-radius);
        border: 1px solid var(--obw-border);
        background: var(--obw-surface-2);
        color: var(--obw-text);
        font: inherit;
        font-size: 13px;
        line-height: 1.3;
        cursor: pointer;
        white-space: nowrap;
        flex-shrink: 0;
        transition: border-color 0.15s ease, background 0.15s ease;
      }
      .lwt-obw-trigger:hover {
        border-color: var(--obw-accent);
        background: var(--obw-surface);
      }
      .lwt-obw-trigger:focus-visible {
        outline: 2px solid var(--obw-accent);
        outline-offset: 2px;
      }
      .lwt-obw-icon {
        font-size: 14px;
        line-height: 1;
      }
      .lwt-obw-badge {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 1px 7px;
        border-radius: 999px;
        font-size: 11px;
        font-weight: 600;
        border: 1px solid transparent;
        background: rgba(148, 163, 184, 0.14);
        color: var(--obw-muted);
      }
      .lwt-obw-dot {
        width: 6px;
        height: 6px;
        border-radius: 50%;
        background: currentColor;
        flex-shrink: 0;
      }
      .lwt-obw-badge[data-tone="ok"] {
        background: rgba(34, 197, 94, 0.16);
        border-color: rgba(34, 197, 94, 0.35);
        color: var(--obw-ok);
      }
      .lwt-obw-badge[data-tone="syncing"] {
        background: rgba(59, 130, 246, 0.16);
        border-color: rgba(59, 130, 246, 0.38);
        color: var(--obw-accent);
      }
      .lwt-obw-badge[data-tone="syncing"] .lwt-obw-dot {
        animation: lwt-obw-pulse 1.1s ease-in-out infinite;
      }
      .lwt-obw-badge[data-tone="warn"] {
        background: rgba(245, 158, 11, 0.16);
        border-color: rgba(245, 158, 11, 0.38);
        color: var(--obw-warn);
      }
      .lwt-obw-badge[data-tone="conflict"],
      .lwt-obw-badge[data-tone="error"] {
        background: rgba(239, 68, 68, 0.16);
        border-color: rgba(239, 68, 68, 0.4);
        color: var(--obw-danger);
      }
      @keyframes lwt-obw-pulse {
        0%, 100% { opacity: 1; transform: scale(1); }
        50% { opacity: 0.35; transform: scale(0.75); }
      }

      .lwt-obw-overlay {
        --obw-bg: var(--bg, var(--rh-bg, #0f141c));
        --obw-surface: var(--surface, var(--rh-surface, var(--panel, #171e29)));
        --obw-surface-2: var(--surface-2, var(--rh-surface-2, var(--panel-alt, #1f2937)));
        --obw-border: var(--border, var(--rh-border, #2c384a));
        --obw-text: var(--text, var(--rh-text, #e6edf5));
        --obw-muted: var(--muted, var(--rh-muted, #93a4ba));
        --obw-accent: var(--accent, var(--rh-primary, #3b82f6));
        --obw-accent-hover: var(--accent-hover, var(--rh-primary-hover, #2563eb));
        --obw-ok: var(--ok, var(--rh-ok, #22c55e));
        --obw-warn: var(--warn, var(--rh-warn, #f59e0b));
        --obw-danger: var(--err, var(--rh-danger, var(--danger, #ef4444)));
        --obw-radius: var(--radius, var(--rh-radius, 10px));
        position: fixed;
        inset: 0;
        z-index: 9990;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 16px;
        background: rgba(5, 8, 15, 0.68);
        backdrop-filter: blur(3px);
        color: var(--obw-text);
        font-family: inherit;
      }
      .lwt-obw-overlay.lwt-obw-hidden {
        display: none;
      }
      .lwt-obw-modal {
        width: 100%;
        max-width: 620px;
        max-height: min(88vh, 760px);
        display: flex;
        flex-direction: column;
        background: var(--obw-surface);
        border: 1px solid var(--obw-border);
        border-radius: var(--obw-radius);
        box-shadow: 0 20px 48px rgba(0, 0, 0, 0.48);
        overflow: hidden;
      }
      .lwt-obw-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 14px 16px;
        border-bottom: 1px solid var(--obw-border);
        background: var(--obw-surface-2);
        flex-shrink: 0;
      }
      .lwt-obw-title-wrap {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
      }
      .lwt-obw-title {
        margin: 0;
        font-size: 16px;
        font-weight: 600;
        color: var(--obw-text);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .lwt-obw-header-actions {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
      }
      .lwt-obw-body {
        padding: 16px;
        overflow-y: auto;
        display: flex;
        flex-direction: column;
        gap: 14px;
        min-height: 0;
      }
      .lwt-obw-section {
        display: flex;
        flex-direction: column;
        gap: 10px;
        padding: 12px;
        border-radius: var(--obw-radius);
        border: 1px solid var(--obw-border);
        background: var(--obw-bg);
      }
      .lwt-obw-section-title {
        margin: 0;
        font-size: 13px;
        font-weight: 600;
        color: var(--obw-text);
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      .lwt-obw-alert {
        padding: 8px 10px;
        border-radius: 6px;
        font-size: 12px;
        border: 1px solid rgba(245, 158, 11, 0.35);
        background: rgba(245, 158, 11, 0.12);
        color: var(--obw-warn);
        word-break: break-word;
      }
      .lwt-obw-alert-err {
        border-color: rgba(239, 68, 68, 0.38);
        background: rgba(239, 68, 68, 0.12);
        color: var(--obw-danger);
      }
      .lwt-obw-binding-card {
        display: flex;
        flex-direction: column;
        gap: 8px;
        padding: 10px 12px;
        border-radius: 8px;
        border: 1px solid var(--obw-border);
        background: var(--obw-surface);
      }
      .lwt-obw-binding-head {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      .lwt-obw-binding-path {
        font-size: 13px;
        font-weight: 600;
        color: var(--obw-text);
        word-break: break-all;
      }
      .lwt-obw-meta {
        font-size: 12px;
        color: var(--obw-muted);
        display: flex;
        flex-wrap: wrap;
        gap: 6px 12px;
      }
      .lwt-obw-actions-row {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px;
      }
      .lwt-obw-grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 10px 12px;
      }
      .lwt-obw-field {
        display: flex;
        flex-direction: column;
        gap: 4px;
        font-size: 12px;
        color: var(--obw-muted);
      }
      .lwt-obw-field-full {
        grid-column: 1 / -1;
      }
      .lwt-obw-field-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      .lwt-obw-link-btn {
        background: none;
        border: none;
        padding: 0;
        color: var(--obw-accent);
        font: inherit;
        font-size: 11px;
        cursor: pointer;
        text-decoration: underline;
      }
      .lwt-obw-input,
      .lwt-obw-select {
        width: 100%;
        padding: 7px 10px;
        border-radius: 6px;
        border: 1px solid var(--obw-border);
        background: var(--obw-surface);
        color: var(--obw-text);
        font: inherit;
        font-size: 13px;
        min-width: 0;
      }
      .lwt-obw-input:focus,
      .lwt-obw-select:focus {
        outline: none;
        border-color: var(--obw-accent);
      }
      .lwt-obw-hint {
        font-size: 11px;
        color: var(--obw-muted);
      }
      .lwt-obw-checks {
        display: flex;
        flex-wrap: wrap;
        gap: 8px 16px;
        font-size: 12px;
        color: var(--obw-text);
      }
      .lwt-obw-check {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        cursor: pointer;
      }
      .lwt-obw-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 5px;
        padding: 6px 12px;
        border-radius: 6px;
        border: 1px solid var(--obw-border);
        background: var(--obw-surface-2);
        color: var(--obw-text);
        font: inherit;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        white-space: nowrap;
        transition: opacity 0.15s ease, border-color 0.15s ease, background 0.15s ease;
      }
      .lwt-obw-btn:hover:not(:disabled) {
        border-color: var(--obw-accent);
      }
      .lwt-obw-btn:disabled {
        opacity: 0.55;
        cursor: not-allowed;
      }
      .lwt-obw-btn-primary {
        background: var(--obw-accent);
        border-color: var(--obw-accent);
        color: #ffffff;
      }
      .lwt-obw-btn-primary:hover:not(:disabled) {
        background: var(--obw-accent-hover);
        border-color: var(--obw-accent-hover);
      }
      .lwt-obw-btn-danger {
        color: var(--obw-danger);
        border-color: rgba(239, 68, 68, 0.45);
        background: rgba(239, 68, 68, 0.1);
      }
      .lwt-obw-btn-danger:hover:not(:disabled) {
        background: rgba(239, 68, 68, 0.2);
        border-color: var(--obw-danger);
      }
      .lwt-obw-select-sm {
        padding: 4px 8px;
        font-size: 12px;
        width: auto;
      }
      .lwt-obw-empty {
        font-size: 12px;
        color: var(--obw-muted);
        padding: 6px 0;
      }
      .lwt-obw-toast-wrap {
        --obw-surface: var(--surface, var(--rh-surface, var(--panel, #171e29)));
        --obw-border: var(--border, var(--rh-border, #2c384a));
        --obw-text: var(--text, var(--rh-text, #e6edf5));
        --obw-ok: var(--ok, var(--rh-ok, #22c55e));
        --obw-warn: var(--warn, var(--rh-warn, #f59e0b));
        --obw-danger: var(--err, var(--rh-danger, var(--danger, #ef4444)));
        position: fixed;
        right: 16px;
        bottom: 16px;
        z-index: 10010;
        display: flex;
        flex-direction: column;
        gap: 8px;
        max-width: min(360px, calc(100vw - 32px));
        pointer-events: none;
      }
      .lwt-obw-toast {
        pointer-events: auto;
        padding: 9px 12px;
        border-radius: 8px;
        border: 1px solid var(--obw-border);
        background: var(--obw-surface);
        color: var(--obw-text);
        font-size: 13px;
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.38);
        word-break: break-word;
      }
      .lwt-obw-toast[data-kind="ok"] { border-left: 3px solid var(--obw-ok); }
      .lwt-obw-toast[data-kind="warn"] { border-left: 3px solid var(--obw-warn); }
      .lwt-obw-toast[data-kind="error"] { border-left: 3px solid var(--obw-danger); }

      @media (max-width: 640px) {
        .lwt-obw-grid {
          grid-template-columns: 1fr;
        }
        .lwt-obw-trigger {
          font-size: 12px;
          padding: 4px 8px;
        }
        .lwt-obw-modal {
          max-height: 92vh;
        }
      }
    `;
    document.head.appendChild(style);
  }

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'className') node.className = v;
        else if (k === 'textContent') node.textContent = v;
        else if (k === 'dataset' && typeof v === 'object') {
          for (const [dk, dv] of Object.entries(v)) {
            if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
          }
        } else if (k.startsWith('on') && typeof v === 'function') {
          node.addEventListener(k.slice(2).toLowerCase(), v);
        } else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'required') {
          node[k] = Boolean(v);
        } else {
          node.setAttribute(k, String(v));
        }
      }
    }
    if (children !== undefined && children !== null) {
      const list = Array.isArray(children) ? children : [children];
      for (const child of list) {
        if (child === undefined || child === null || child === false) continue;
        if (typeof child === 'string' || typeof child === 'number') {
          node.appendChild(document.createTextNode(String(child)));
        } else {
          node.appendChild(child);
        }
      }
    }
    return node;
  }

  function showToast(message, kind) {
    if (!toastWrap) {
      toastWrap = el('div', { className: 'lwt-obw-toast-wrap', 'aria-live': 'polite' });
      document.body.appendChild(toastWrap);
    }
    const item = el('div', {
      className: 'lwt-obw-toast',
      dataset: { kind: kind || 'info' },
      textContent: String(message || ''),
    });
    toastWrap.appendChild(item);
    setTimeout(() => {
      item.remove();
    }, 3600);
  }

  function extractErrorMessage(data, fallback) {
    if (!data || typeof data !== 'object') return fallback;
    if (typeof data.error === 'string' && data.error.trim()) return data.error.trim();
    if (data.error && typeof data.error === 'object' && typeof data.error.message === 'string' && data.error.message.trim()) {
      return data.error.message.trim();
    }
    if (typeof data.errorMessage === 'string' && data.errorMessage.trim()) return data.errorMessage.trim();
    if (typeof data.message === 'string' && data.message.trim()) return data.message.trim();
    return fallback;
  }

  async function requestJSON(url, options) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const init = Object.assign({ credentials: 'same-origin', signal: controller.signal }, options || {});
      if (init.body && typeof init.body === 'object' && !(init.body instanceof FormData)) {
        init.headers = Object.assign({ 'Content-Type': 'application/json' }, init.headers || {});
        init.body = JSON.stringify(init.body);
      }
      const resp = await fetch(url, init);
      const data = await resp.json().catch(() => null);
      if (!resp.ok) {
        throw new Error(extractErrorMessage(data, `HTTP ${resp.status}`));
      }
      return data || {};
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new Error('请求超时，请稍后重试');
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  function normalizeState(raw) {
    const key = String(raw || 'UNBOUND').toUpperCase();
    return STATE_META[key] ? key : 'UNBOUND';
  }

  function summarizeBindings(bindings) {
    const active = (bindings || []).filter((b) => b && normalizeState(b.state) !== 'UNBOUND');
    if (active.length === 0) {
      return { state: 'UNBOUND', label: '未绑定', tone: 'muted', count: 0 };
    }
    const states = active.map((b) => normalizeState(b.state));
    let picked = 'BOUND';
    if (states.includes('CONFLICT')) picked = 'CONFLICT';
    else if (states.some((s) => TRANSIENT_STATES.has(s))) picked = 'SYNCING';
    else if (states.includes('ERROR')) picked = 'ERROR';
    else if (states.includes('DRIFTED')) picked = 'DRIFTED';

    const meta = STATE_META[picked] || STATE_META.BOUND;
    const suffix = active.length > 1 ? ` (${active.length})` : '';
    return { state: picked, label: meta.label + suffix, tone: meta.tone, count: active.length };
  }

  function updateTriggerBadge() {
    if (!badgeEl) return;
    const summary = summarizeBindings(state.bindings);
    badgeEl.dataset.tone = summary.tone;
    badgeEl.textContent = '';
    badgeEl.appendChild(el('span', { className: 'lwt-obw-dot', 'aria-hidden': 'true' }));
    badgeEl.appendChild(document.createTextNode(summary.label));
    if (triggerBtn) {
      triggerBtn.title = `Obsidian 绑定状态：${summary.label}`;
    }
  }

  function scheduleTransientPoll() {
    if (state.pollTimer) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
    const hasTransient = state.bindings.some((b) => b && TRANSIENT_STATES.has(normalizeState(b.state)));
    if (!hasTransient) {
      state.pollCount = 0;
      return;
    }
    if (state.pollCount >= 12) return;
    state.pollCount += 1;
    state.pollTimer = setTimeout(() => {
      refreshStatus({ silent: true });
    }, 4000);
  }

  async function refreshStatus(opts) {
    const silent = Boolean(opts && opts.silent);
    state.loadingStatus = true;
    try {
      const data = await requestJSON(`${API_BASE}/status`);
      state.bindings = Array.isArray(data.bindings) ? data.bindings : [];
      state.statusWarning = typeof data.warning === 'string' ? data.warning : '';
      updateTriggerBadge();
      scheduleTransientPoll();
      if (state.modalOpen) renderModalBody();
      return state.bindings;
    } catch (err) {
      state.statusWarning = err.message || '获取绑定状态失败';
      if (!silent) {
        showToast(`获取绑定状态失败：${state.statusWarning}`, 'error');
      }
      if (state.modalOpen) renderModalBody();
      return state.bindings;
    } finally {
      state.loadingStatus = false;
    }
  }

  async function loadSpec() {
    if (state.spec) return state.spec;
    try {
      const data = await requestJSON(`${API_BASE}/spec`);
      if (data && typeof data === 'object') {
        state.spec = data;
      }
    } catch (err) {
      state.statusWarning = state.statusWarning || `读取插件绑定规范失败：${err.message}`;
    }
    return state.spec;
  }

  async function loadVaults() {
    try {
      const data = await requestJSON(VAULTS_API);
      const list = Array.isArray(data.vaults) ? data.vaults : (Array.isArray(data) ? data : []);
      state.vaults = list.filter((v) => v && v.id);
      state.vaultsLoaded = true;
      state.vaultsError = '';
      if (state.vaults.length === 0) {
        state.manualVaultMode = true;
      }
    } catch (err) {
      state.vaults = [];
      state.vaultsLoaded = false;
      state.vaultsError = err.message || '无法连接 obsidian-vault 插件';
      state.manualVaultMode = true;
    }
  }

  function formatTime(iso) {
    if (!iso) return '尚未同步';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString();
  }

  function resolveVaultDisplay(vaultId) {
    const found = state.vaults.find((v) => v.id === vaultId);
    return found && found.name ? `${found.name} (${vaultId})` : vaultId;
  }

  function validateSubdir(raw) {
    const s = String(raw || '').trim().replace(/\\/g, '/');
    if (!s) return '请输入目标子目录前缀';
    if (s.startsWith('/')) return '子目录必须是相对路径，不能以 / 开头';
    const segs = s.split('/').filter(Boolean);
    if (segs.length === 0) return '请输入有效的子目录前缀';
    for (const seg of segs) {
      if (seg === '..' || seg === '.') return '子目录不能包含 . 或 ..';
      const lower = seg.toLowerCase();
      if (lower === '.obsidian' || lower === '.git' || lower === '.trash' || lower === '.lwt-binding.json') {
        return `子目录不能包含保留名称 ${seg}`;
      }
    }
    return '';
  }

  async function handleBindSubmit(formValues) {
    const vaultId = String(formValues.vaultId || '').trim();
    const targetSubdir = String(formValues.targetSubdir || '').trim().replace(/^\/+|\/+$/g, '');
    if (!vaultId) {
      showToast('请选择或输入目标 Vault ID', 'warn');
      return;
    }
    const subdirErr = validateSubdir(targetSubdir);
    if (subdirErr) {
      showToast(subdirErr, 'warn');
      return;
    }

    const slotId = formValues.slotId || (state.spec && state.spec.slots && state.spec.slots[0] && state.spec.slots[0].slotId) || 'default';
    const pluginId = (state.spec && state.spec.pluginId) || '';
    const adapterType = (state.spec && state.spec.adapterType) || '';
    const idempotencyKey = `ui:${pluginId || 'plugin'}:${slotId}:${vaultId}:${targetSubdir}`;

    state.submittingBind = true;
    renderModalBody();
    try {
      const payload = {
        idempotencyKey,
        sourcePluginId: pluginId,
        slotId,
        adapterType,
        vaultId,
        targetSubdir,
        strategy: formValues.strategy,
        conflictPolicy: formValues.conflictPolicy,
        initialSync: Boolean(formValues.initialSync),
        withFolderNote: Boolean(formValues.withFolderNote),
      };
      const res = await requestJSON(`${API_BASE}/bind`, {
        method: 'POST',
        body: payload,
      });
      const msg = res && res.idempotentHit ? '已复用相同 Obsidian 绑定配置' : '已成功绑定到 Obsidian Vault';
      showToast(msg, 'ok');
      await refreshStatus({ silent: true });
    } catch (err) {
      showToast(`绑定失败：${err.message}`, 'error');
    } finally {
      state.submittingBind = false;
      if (state.modalOpen) renderModalBody();
    }
  }

  async function handleSyncBinding(binding) {
    if (!binding || !binding.id || state.busyIds.has(binding.id)) return;
    state.busyIds.add(binding.id);
    renderModalBody();
    try {
      const res = await requestJSON(`${API_BASE}/sync`, {
        method: 'POST',
        body: {
          bindingId: binding.id,
          slotId: binding.slotId || '',
          trigger: 'manual',
        },
      });
      const added = Number(res.added || 0);
      const updated = Number(res.updated || 0);
      const deleted = Number(res.deleted || 0);
      const conflicts = Array.isArray(res.conflicts) ? res.conflicts.length : 0;
      if (conflicts > 0 || normalizeState(res.state) === 'CONFLICT') {
        showToast(`同步完成但存在 ${conflicts} 处冲突，请检查冲突记录`, 'warn');
      } else {
        showToast(`同步完成：新增 ${added} / 更新 ${updated} / 删除 ${deleted}`, 'ok');
      }
      await refreshStatus({ silent: true });
    } catch (err) {
      showToast(`同步失败：${err.message}`, 'error');
    } finally {
      state.busyIds.delete(binding.id);
      if (state.modalOpen) renderModalBody();
    }
  }

  async function handleUnbind(binding) {
    if (!binding || !binding.id || state.busyIds.has(binding.id)) return;
    const mode = state.cleanupMode || 'keep_files';
    const modeLabel = mode === 'trash_files' ? '并将目标目录移入 Vault 回收站 (.trash)' : '并保留 Vault 内已有笔记文件';
    if (!window.confirm(`确认解除与 ${binding.targetSubdir} 的 Obsidian 绑定（${modeLabel}）？`)) {
      return;
    }
    state.busyIds.add(binding.id);
    renderModalBody();
    try {
      const url = `${API_BASE}/${encodeURIComponent(binding.id)}?cleanupMode=${encodeURIComponent(mode)}`;
      await requestJSON(url, { method: 'DELETE' });
      showToast('已解除 Obsidian 绑定', 'ok');
      await refreshStatus({ silent: true });
    } catch (err) {
      showToast(`解绑失败：${err.message}`, 'error');
    } finally {
      state.busyIds.delete(binding.id);
      if (state.modalOpen) renderModalBody();
    }
  }

  function renderStateBadge(rawState) {
    const key = normalizeState(rawState);
    const meta = STATE_META[key] || STATE_META.UNBOUND;
    return el('span', { className: 'lwt-obw-badge', dataset: { tone: meta.tone } }, [
      el('span', { className: 'lwt-obw-dot', 'aria-hidden': 'true' }),
      meta.label,
    ]);
  }

  function buildExistingBindingsSection() {
    const active = state.bindings.filter((b) => b && normalizeState(b.state) !== 'UNBOUND');
    const cleanupSelect = el('select', {
      className: 'lwt-obw-select lwt-obw-select-sm',
      'aria-label': '解绑清理策略',
      onChange: (e) => {
        state.cleanupMode = e.target.value;
      },
    }, [
      el('option', { value: 'keep_files', selected: state.cleanupMode === 'keep_files', textContent: '解绑时保留文件' }),
      el('option', { value: 'trash_files', selected: state.cleanupMode === 'trash_files', textContent: '解绑时移入 .trash' }),
    ]);

    const section = el('section', { className: 'lwt-obw-section' }, [
      el('div', { className: 'lwt-obw-section-title' }, [
        el('span', { textContent: `当前绑定 (${active.length})` }),
        active.length > 0 ? cleanupSelect : null,
      ]),
    ]);

    if (active.length === 0) {
      section.appendChild(el('div', { className: 'lwt-obw-empty', textContent: '尚未建立 Obsidian Vault 绑定，可在下方一键创建。' }));
      return section;
    }

    for (const b of active) {
      const busy = state.busyIds.has(b.id);
      const stats = b.stats || {};
      const conflictCount = Number(stats.conflictCount || (Array.isArray(b.conflicts) ? b.conflicts.length : 0));
      const card = el('div', { className: 'lwt-obw-binding-card' }, [
        el('div', { className: 'lwt-obw-binding-head' }, [
          el('div', { className: 'lwt-obw-binding-path', textContent: `${resolveVaultDisplay(b.vaultId)} / ${b.targetSubdir}` }),
          renderStateBadge(b.state),
        ]),
        el('div', { className: 'lwt-obw-meta' }, [
          el('span', { textContent: `槽位：${b.slotId || 'default'}` }),
          el('span', { textContent: `策略：${STRATEGY_LABELS[b.strategy] || b.strategy}` }),
          el('span', { textContent: `冲突：${CONFLICT_LABELS[b.conflictPolicy] || b.conflictPolicy || 'default'}` }),
          el('span', { textContent: `已同步：${Number(stats.syncedCount || 0)} / ${Number(stats.totalFiles || 0)}` }),
          el('span', { textContent: `最近同步：${formatTime(b.lastSyncedAt)}` }),
          conflictCount > 0 ? el('span', { textContent: `未决冲突：${conflictCount}` }) : null,
        ]),
        b.lastError
          ? el('div', { className: 'lwt-obw-alert lwt-obw-alert-err', textContent: `最近错误：${b.lastError}` })
          : null,
        el('div', { className: 'lwt-obw-actions-row' }, [
          el('button', {
            type: 'button',
            className: 'lwt-obw-btn lwt-obw-btn-primary',
            disabled: busy,
            textContent: busy ? '处理中...' : '立即同步',
            onClick: () => handleSyncBinding(b),
          }),
          el('button', {
            type: 'button',
            className: 'lwt-obw-btn lwt-obw-btn-danger',
            disabled: busy,
            textContent: '解绑',
            onClick: () => handleUnbind(b),
          }),
        ]),
      ]);
      section.appendChild(card);
    }
    return section;
  }

  function buildBindFormSection() {
    const slots = (state.spec && Array.isArray(state.spec.slots) && state.spec.slots.length > 0)
      ? state.spec.slots
      : [{
          slotId: 'default',
          label: '默认导出槽位',
          defaultSubdir: (state.spec && state.spec.pluginId) || 'lwt-plugin',
          supportedStrategies: ALL_STRATEGIES,
          defaultStrategy: 'mirror_one_way',
          defaultConflictPolicy: 'keep_both_rename',
        }];

    let activeSlot = slots[0];

    const slotSelect = el('select', { className: 'lwt-obw-select', name: 'slotId' },
      slots.map((s) => el('option', {
        value: s.slotId,
        textContent: s.label ? `${s.label} (${s.slotId})` : s.slotId,
      }))
    );

    const subdirInput = el('input', {
      type: 'text',
      className: 'lwt-obw-input',
      name: 'targetSubdir',
      required: true,
      placeholder: '例如：LWT/signal-watch',
      value: activeSlot.defaultSubdir || '',
    });

    const strategySelect = el('select', { className: 'lwt-obw-select', name: 'strategy' });
    const conflictSelect = el('select', { className: 'lwt-obw-select', name: 'conflictPolicy' },
      ALL_CONFLICTS.map((c) => el('option', {
        value: c,
        selected: c === (activeSlot.defaultConflictPolicy || 'keep_both_rename'),
        textContent: CONFLICT_LABELS[c] || c,
      }))
    );

    function syncSlotControls(slot) {
      activeSlot = slot || slots[0];
      const supported = Array.isArray(activeSlot.supportedStrategies) && activeSlot.supportedStrategies.length > 0
        ? new Set(activeSlot.supportedStrategies)
        : new Set(ALL_STRATEGIES);
      const preferred = activeSlot.defaultStrategy || (activeSlot.supportedStrategies && activeSlot.supportedStrategies[0]) || 'mirror_one_way';

      strategySelect.textContent = '';
      for (const st of ALL_STRATEGIES) {
        const isSupported = supported.has(st);
        strategySelect.appendChild(el('option', {
          value: st,
          selected: st === preferred,
          disabled: !isSupported,
          textContent: isSupported ? STRATEGY_LABELS[st] : `${STRATEGY_LABELS[st]}（当前槽位不支持）`,
        }));
      }
      if (activeSlot.defaultSubdir) {
        subdirInput.value = activeSlot.defaultSubdir;
      }
      if (activeSlot.defaultConflictPolicy && ALL_CONFLICTS.includes(activeSlot.defaultConflictPolicy)) {
        conflictSelect.value = activeSlot.defaultConflictPolicy;
      }
    }

    syncSlotControls(activeSlot);
    slotSelect.addEventListener('change', () => {
      const next = slots.find((s) => s.slotId === slotSelect.value);
      syncSlotControls(next);
    });

    const useDropdown = !state.manualVaultMode && state.vaults.length > 0;
    let vaultControl;
    if (useDropdown) {
      vaultControl = el('select', { className: 'lwt-obw-select', name: 'vaultId', required: true },
        state.vaults.map((v) => el('option', {
          value: v.id,
          disabled: Boolean(v.readOnly),
          textContent: `${v.name || v.id} (${v.id})${v.readOnly ? ' [只读]' : ''}`,
        }))
      );
    } else {
      vaultControl = el('input', {
        type: 'text',
        className: 'lwt-obw-input',
        name: 'vaultId',
        required: true,
        placeholder: '输入目标 Vault ID（例如：default）',
      });
    }

    const initialSyncCheck = el('input', { type: 'checkbox', name: 'initialSync', checked: true });
    const folderNoteCheck = el('input', { type: 'checkbox', name: 'withFolderNote', checked: true });

    const vaultHead = el('div', { className: 'lwt-obw-field-head' }, [
      el('span', { textContent: '目标 Obsidian Vault' }),
      state.vaults.length > 0
        ? el('button', {
            type: 'button',
            className: 'lwt-obw-link-btn',
            textContent: useDropdown ? '改为手动输入 ID' : '改为下拉选择',
            onClick: () => {
              state.manualVaultMode = !state.manualVaultMode;
              renderModalBody();
            },
          })
        : null,
    ]);

    const vaultHint = !useDropdown
      ? el('span', {
          className: 'lwt-obw-hint',
          textContent: state.vaultsError
            ? `未能拉取 Vault 列表（${state.vaultsError}），已降级为手动输入。`
            : '未检测到可用 Vault，请手动输入目标 Vault ID。',
        })
      : null;

    const form = el('form', {
      className: 'lwt-obw-section',
      onSubmit: (e) => {
        e.preventDefault();
        handleBindSubmit({
          slotId: slotSelect.value,
          vaultId: vaultControl.value,
          targetSubdir: subdirInput.value,
          strategy: strategySelect.value,
          conflictPolicy: conflictSelect.value,
          initialSync: initialSyncCheck.checked,
          withFolderNote: folderNoteCheck.checked,
        });
      },
    }, [
      el('div', { className: 'lwt-obw-section-title' }, [
        el('span', { textContent: '新建一键绑定' }),
        state.spec && state.spec.pluginName
          ? el('span', { className: 'lwt-obw-hint', textContent: `${state.spec.pluginName} (${state.spec.pluginId})` })
          : null,
      ]),
      el('div', { className: 'lwt-obw-grid' }, [
        slots.length > 1
          ? el('label', { className: 'lwt-obw-field lwt-obw-field-full' }, [
              el('span', { textContent: '导出槽位 (Slot)' }),
              slotSelect,
            ])
          : null,
        el('label', { className: 'lwt-obw-field' }, [
          vaultHead,
          vaultControl,
          vaultHint,
        ]),
        el('label', { className: 'lwt-obw-field' }, [
          el('span', { textContent: '目标子目录前缀' }),
          subdirInput,
          el('span', { className: 'lwt-obw-hint', textContent: 'Vault 内相对路径，不可含 .. 或保留目录' }),
        ]),
        el('label', { className: 'lwt-obw-field' }, [
          el('span', { textContent: '同步策略' }),
          strategySelect,
        ]),
        el('label', { className: 'lwt-obw-field' }, [
          el('span', { textContent: '冲突策略' }),
          conflictSelect,
        ]),
      ]),
      el('div', { className: 'lwt-obw-checks' }, [
        el('label', { className: 'lwt-obw-check' }, [initialSyncCheck, '绑定后立即执行首次同步']),
        el('label', { className: 'lwt-obw-check' }, [folderNoteCheck, '生成目录索引页 (Folder Note)']),
      ]),
      el('div', { className: 'lwt-obw-actions-row' }, [
        el('button', {
          type: 'submit',
          className: 'lwt-obw-btn lwt-obw-btn-primary',
          disabled: state.submittingBind,
          textContent: state.submittingBind ? '绑定中...' : '一键绑定',
        }),
      ]),
    ]);

    return form;
  }

  function renderModalBody() {
    if (!modalBodyEl) return;
    modalBodyEl.textContent = '';

    if (state.loadingModal) {
      modalBodyEl.appendChild(el('div', { className: 'lwt-obw-empty', textContent: '正在加载 Obsidian 绑定配置与状态...' }));
      return;
    }

    if (state.statusWarning) {
      modalBodyEl.appendChild(el('div', {
        className: 'lwt-obw-alert',
        textContent: `状态提示：${state.statusWarning}`,
      }));
    }

    modalBodyEl.appendChild(buildExistingBindingsSection());
    modalBodyEl.appendChild(buildBindFormSection());
  }

  function ensureModal() {
    if (modalOverlay) return;
    modalBodyEl = el('div', { className: 'lwt-obw-body' });

    const refreshBtn = el('button', {
      type: 'button',
      className: 'lwt-obw-btn',
      textContent: '刷新',
      onClick: async () => {
        await Promise.all([refreshStatus(), loadVaults()]);
        renderModalBody();
      },
    });
    const closeBtn = el('button', {
      type: 'button',
      className: 'lwt-obw-btn',
      'aria-label': '关闭弹窗',
      textContent: '✕',
      onClick: closeModal,
    });

    const card = el('div', { className: 'lwt-obw-modal' }, [
      el('div', { className: 'lwt-obw-header' }, [
        el('div', { className: 'lwt-obw-title-wrap' }, [
          el('span', { className: 'lwt-obw-icon', 'aria-hidden': 'true', textContent: '💎' }),
          el('h2', { className: 'lwt-obw-title', id: 'lwt-obw-modal-title', textContent: '绑定到 Obsidian Vault' }),
        ]),
        el('div', { className: 'lwt-obw-header-actions' }, [refreshBtn, closeBtn]),
      ]),
      modalBodyEl,
    ]);

    modalOverlay = el('div', {
      className: 'lwt-obw-overlay lwt-obw-hidden',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-labelledby': 'lwt-obw-modal-title',
      onClick: (e) => {
        if (e.target === modalOverlay) closeModal();
      },
    }, [card]);

    document.body.appendChild(modalOverlay);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.modalOpen) closeModal();
    });
  }

  async function openModal() {
    ensureModal();
    state.modalOpen = true;
    state.loadingModal = true;
    modalOverlay.classList.remove('lwt-obw-hidden');
    renderModalBody();

    await Promise.all([loadSpec(), refreshStatus({ silent: true }), loadVaults()]);
    state.loadingModal = false;
    if (state.modalOpen) renderModalBody();
  }

  function closeModal() {
    if (!modalOverlay) return;
    state.modalOpen = false;
    modalOverlay.classList.add('lwt-obw-hidden');
  }

  function mountTrigger() {
    if (triggerBtn && triggerBtn.isConnected) return;

    badgeEl = el('span', { className: 'lwt-obw-badge', dataset: { tone: 'muted' } }, [
      el('span', { className: 'lwt-obw-dot', 'aria-hidden': 'true' }),
      '未绑定',
    ]);
    triggerBtn = el('button', {
      type: 'button',
      id: 'lwt-obsidian-bind-btn',
      className: 'lwt-obw-trigger',
      onClick: openModal,
    }, [
      el('span', { className: 'lwt-obw-icon', 'aria-hidden': 'true', textContent: '💎' }),
      el('span', { textContent: '绑定到 Obsidian' }),
      badgeEl,
    ]);

    const actionsContainer = document.querySelector('.topbar-actions');
    if (actionsContainer) {
      actionsContainer.appendChild(triggerBtn);
      return;
    }

    const topbar = document.querySelector('.topbar');
    if (topbar) {
      const statusPill = topbar.querySelector('#status-pill');
      if (statusPill) {
        topbar.insertBefore(triggerBtn, statusPill);
      } else {
        topbar.appendChild(triggerBtn);
      }
      return;
    }

    const rhHeader = document.querySelector('.rh-header');
    if (rhHeader) {
      rhHeader.appendChild(triggerBtn);
      return;
    }

    const header = document.querySelector('header');
    if (header) {
      header.appendChild(triggerBtn);
      return;
    }

    document.body.prepend(triggerBtn);
  }

  function bootstrap() {
    injectStyles();
    mountTrigger();
    refreshStatus({ silent: true });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrap, { once: true });
  } else {
    bootstrap();
  }
})();
