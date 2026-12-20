(() => {
  const state = {
    caps: null,
    routes: [],
    lastReport: null,
  };

  const API_BASE = (() => {
    const path = location.pathname || '/';
    if (/^\/api\/Plugins\/[^/]+\/Assets(?:\/|$)/i.test(path)) {
      return '/plugins/net-doctor/';
    }
    if (/\/plugins\/net-doctor\/?$/i.test(path)) {
      return path.endsWith('/') ? path : path + '/';
    }
    return '/';
  })();
  const authToken = new URLSearchParams(location.search).get('token') || '';

  const $ = (id) => document.getElementById(id);

  async function api(path, opts = {}) {
    const clean = String(path || '').replace(/^\/+/, '');
    const headers = {
      'Content-Type': 'application/json',
      ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
      ...(opts.headers || {}),
    };
    const res = await fetch(`${API_BASE}${clean}`, {
      credentials: 'same-origin',
      ...opts,
      headers,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}: ${txt || res.statusText}`);
    }
    return res.json();
  }

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function levelPill(level) {
    const map = { ok: ['正常', 'pill-ok'], warn: ['警告', 'pill-warn'], critical: ['异常', 'pill-crit'], info: ['提示', 'pill-info'] };
    const [label, cls] = map[level] || [level, 'pill-info'];
    return `<span class="pill ${cls}">${esc(label)}</span>`;
  }

  function verdictPill(v) {
    if (v === 'ok') return `<span class="pill pill-ok">正常</span>`;
    if (v === 'region_blocked_403') return `<span class="pill pill-warn">地区/IP 403</span>`;
    if (v === 'tls_handshake_timeout') return `<span class="pill pill-warn">TLS 握手超时</span>`;
    if (v === 'tls_mitm_suspect') return `<span class="pill pill-crit">疑似 TLS 劫持</span>`;
    if (v === 'proxy_unreachable') return `<span class="pill pill-crit">代理不可达</span>`;
    if (v === 'connect_timeout') return `<span class="pill pill-warn">连接超时</span>`;
    if (v === 'dns_error') return `<span class="pill pill-crit">DNS 错误</span>`;
    return `<span class="pill pill-info">${esc(v)}</span>`;
  }

  function dnsStatusPill(s) {
    if (s === 'consistent') return `<span class="pill pill-ok">一致</span>`;
    if (s === 'polluted_suspect') return `<span class="pill pill-warn">疑似污染</span>`;
    if (s === 'nxdomain_hijacked') return `<span class="pill pill-crit">NXDOMAIN 劫持</span>`;
    if (s === 'divergent_cdn') return `<span class="pill pill-info">CDN/分流差异</span>`;
    return `<span class="pill pill-info">${esc(s)}</span>`;
  }

  function renderRoutesEditor() {
    const host = $('route-list');
    host.innerHTML = '';
    state.routes.forEach((r, idx) => {
      const row = document.createElement('div');
      row.className = 'route-row';
      row.innerHTML = `
        <input type="text" value="${esc(r.name)}" placeholder="线路名称" data-k="name">
        <select data-k="type">
          <option value="direct" ${r.type === 'direct' ? 'selected' : ''}>Direct</option>
          <option value="http" ${r.type === 'http' ? 'selected' : ''}>HTTP 代理</option>
          <option value="socks5" ${r.type === 'socks5' ? 'selected' : ''}>SOCKS5</option>
        </select>
        <input type="text" value="${esc(r.proxyUrl || '')}" placeholder="如 http://127.0.0.1:10809 或 socks5://127.0.0.1:1080" data-k="proxyUrl" ${r.type === 'direct' ? 'disabled' : ''}>
        <button class="btn btn-sm btn-danger" data-del="${idx}">删除</button>
      `;
      row.querySelectorAll('input,select').forEach((el) => {
        el.addEventListener('change', () => {
          const k = el.dataset.k;
          state.routes[idx][k] = el.value;
          if (k === 'type') {
            if (el.value === 'direct') state.routes[idx].proxyUrl = '';
            renderRoutesEditor();
          }
        });
      });
      row.querySelector('[data-del]').addEventListener('click', () => {
        state.routes.splice(idx, 1);
        renderRoutesEditor();
      });
      host.appendChild(row);
    });
  }

  function renderCapabilities(caps) {
    state.caps = caps;
    const scope = caps.isContainer ? (caps.canAccessHostNet ? '容器 (可穿透宿主)' : '容器 (桥接视角)') : '宿主机';
    $('env-badge').textContent = `${scope} · ${caps.goVersion}`;
    $('opt-hostns').disabled = !caps.canAccessHostNet || !caps.isContainer;
    $('opt-nmap').disabled = !caps.tools?.nmap;

    const hints = [];
    if (caps.bridgeNetworkHint) hints.push(caps.bridgeNetworkHint);
    if (caps.customCAFiles?.length) hints.push(`发现自定义本地 CA 文件: ${caps.customCAFiles.join(', ')}`);
    const banner = $('env-banner');
    if (hints.length) {
      banner.textContent = hints.join(' | ');
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }
  }

  function renderReport(rep) {
    state.lastReport = rep;
    $('btn-export').disabled = false;
    $('summary-card').classList.remove('hidden');
    $('overall-level').innerHTML = levelPill(rep.overallLevel);
    $('overall-duration').textContent = `${rep.durationMs} ms`;
    $('overall-findings').textContent = `${(rep.findings || []).length}`;
    $('overall-summary').textContent = rep.summary || '-';

    $('findings-list').innerHTML = (rep.findings || []).map((f) => `
      <div class="finding-item ${esc(f.severity)}">
        ${levelPill(f.severity)} <strong>${esc(f.title)}</strong>
        <div class="muted text-sm">${esc(f.detail)}</div>
      </div>
    `).join('');

    $('routes-results').innerHTML = (rep.routes || []).map((rr) => {
      const eg = rr.egress || {};
      const egressStr = eg.ip ? `${esc(eg.ip)} (${esc(eg.ipVersion || '')}) · ${esc(eg.colo || '-')} / ${esc(eg.loc || '-')} · ${esc(eg.kex || '-')}` : esc(eg.error || '未获取');
      const mlkemBadgeCls = !rr.mlkem ? '' : (rr.mlkem.blackholeSuspect ? 'pill-crit' : (rr.mlkem.pqOk && rr.mlkem.classicOk ? 'pill-ok' : 'pill-warn'));
      const mlkemHtml = rr.mlkem ? `
        <span class="pill ${mlkemBadgeCls}">
          MLKEM768: ${rr.mlkem.pqOk ? rr.mlkem.pqLatencyMs + 'ms' : 'FAIL'} / X25519: ${rr.mlkem.classicOk ? rr.mlkem.classicLatencyMs + 'ms' : 'FAIL'}
        </span>` : '';
      const rows = (rr.targets || []).map((t) => {
        const certText = t.cert ? `${esc(t.cert.issuer)}<div class="mono muted">${esc((t.cert.sha256Fingerprint || '').slice(0, 29))}…${t.cert.baselineMatched === false ? ' <span class="pill pill-crit">指纹变化</span>' : ''}</div>` : '-';
        return `
          <tr>
            <td><strong>${esc(t.targetName)}</strong><div class="mono muted">${esc(t.url)}</div></td>
            <td>${verdictPill(t.verdict)}<div class="muted text-sm">${esc(t.verdictReason || '')}</div></td>
            <td class="mono">${t.statusCode || '-'} ${esc(t.proto || '')}${t.cfRay ? `<div class="muted">${esc(t.cfRay)}</div>` : ''}</td>
            <td class="mono">TLS ${t.tlsMs}ms / TTFB ${t.ttfbMs}ms<div class="muted">avg ${t.avgMs} / p95 ${t.p95Ms} / loss ${t.lossPercent}%</div></td>
            <td>${certText}</td>
          </tr>
        `;
      }).join('');
      const proxyTcpLabel = rr.route.proxyUrl ? `· 代理TCP: ${rr.proxyTcpMs == null ? '<1' : rr.proxyTcpMs}ms` : '';
      return `
        <div class="card">
          <div class="card-head">
            <div>
              <h2>${esc(rr.route.name)} <span class="pill ${rr.healthScore >= 80 ? 'pill-ok' : rr.healthScore >= 40 ? 'pill-warn' : 'pill-crit'}">${rr.healthScore}/100</span></h2>
              <div class="muted text-sm mono">出口: ${egressStr} ${proxyTcpLabel}</div>
            </div>
            <div>${mlkemHtml}</div>
          </div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>目标</th><th>判定</th><th>状态</th><th>分段耗时</th><th>TLS 证书</th></tr></thead>
              <tbody>${rows}</tbody>
            </table>
          </div>
        </div>
      `;
    }).join('');

    if (rep.dns) {
      $('dns-card').classList.remove('hidden');
      $('dns-meta').textContent = `DoH 线路: ${rep.dns.dohRouteId} · NXDOMAIN 劫持: ${rep.dns.nxdomainHijacked ? '是' : '否'}`;
      $('dns-tbody').innerHTML = (rep.dns.audits || []).map((a) => `
        <tr>
          <td class="mono">${esc(a.domain)}</td>
          <td class="mono">${(a.plain || []).map((p) => `${esc(p.resolver)}: ${esc(p.error || (p.ips || []).join(', ') || p.rcodeText)} (${p.latencyMs}ms)`).join('<br>')}</td>
          <td class="mono">${(a.doh || []).map((d) => `${esc(d.error || (d.ips || []).join(', ') || d.rcodeText)} (${d.latencyMs}ms)`).join('<br>')}</td>
          <td>${dnsStatusPill(a.status)}</td>
          <td class="muted">${esc(a.summary)}</td>
        </tr>
      `).join('');
    } else {
      $('dns-card').classList.add('hidden');
    }

    if (rep.lan) {
      $('lan-card').classList.remove('hidden');
      $('lan-meta').textContent = `视角: ${rep.lan.scope} · 默认网关: ${rep.lan.defaultGateway || '-'} ${rep.lan.gatewayMac ? '(' + rep.lan.gatewayMac + ')' : ''}`;
      $('iface-list').innerHTML = (rep.lan.interfaces || []).map((i) => `
        <div class="mini-item"><strong>${esc(i.name)}</strong> MTU=${i.mtu} ${i.mac ? `<span class="mono muted">${esc(i.mac)}</span>` : ''}<div class="mono muted">${esc((i.addrs || []).join(', '))}</div></div>
      `).join('') || '<div class="muted">无</div>';
      $('arp-list').innerHTML = (rep.lan.neighbors || []).map((n) => `
        <div class="mini-item mono">${esc(n.ip)} → ${esc(n.mac)} (${esc(n.interface)}) ${n.isGateway ? '<span class="pill pill-info">网关</span>' : ''}</div>
      `).join('') || '<div class="muted">暂无邻居记录</div>';
      if (rep.lan.nmapHosts?.length) {
        $('nmap-wrap').classList.remove('hidden');
        $('nmap-list').innerHTML = rep.lan.nmapHosts.map((h) => `<div class="mini-item mono">${esc(h.ip)} ${esc(h.mac || '')} ${esc(h.vendor || '')}</div>`).join('');
      } else {
        $('nmap-wrap').classList.add('hidden');
      }
    } else {
      $('lan-card').classList.add('hidden');
    }
  }

  async function refreshSidePanels() {
    try {
      const [bl, hi] = await Promise.all([api('api/baselines'), api('api/history?limit=10')]);
      const gwItems = Object.entries(bl.gatewayMacs || {}).map(([ip, mac]) => `<div class="mini-item mono">网关 ${esc(ip)} → ${esc(mac)}</div>`);
      const certItems = Object.values(bl.certFingerprints || {}).map((c) => `<div class="mini-item mono">${esc(c.host)} · ${esc((c.sha256Fingerprint || '').slice(0, 29))}…</div>`);
      $('baseline-view').innerHTML = [...gwItems, ...certItems].join('') || '<div class="muted">暂无基线记录</div>';
      $('history-view').innerHTML = (hi.items || []).map((h) => `
        <div class="mini-item" style="cursor:pointer" data-hid="${esc(h.id)}">
          ${levelPill(h.overallLevel)} <span class="mono">${esc(h.startedAt)}</span> · ${esc(h.summary)}
        </div>
      `).join('') || '<div class="muted">暂无记录</div>';
      $('history-view').querySelectorAll('[data-hid]').forEach((el) => {
        el.addEventListener('click', () => {
          const found = (hi.items || []).find((x) => x.id === el.dataset.hid);
          if (found) renderReport(found);
        });
      });
    } catch (_) {}
  }

  async function init() {
    const [caps, defs] = await Promise.all([api('api/capabilities'), api('api/defaults')]);
    renderCapabilities(caps);
    state.routes = defs.routes || [];
    renderRoutesEditor();
    await refreshSidePanels();
  }

  $('btn-add-route').addEventListener('click', () => {
    state.routes.push({ id: `manual-${Date.now()}`, name: '自定义代理', type: 'http', proxyUrl: 'http://127.0.0.1:10809', source: 'manual' });
    renderRoutesEditor();
  });

  $('btn-load-forwarder').addEventListener('click', async () => {
    try {
      const res = await api('api/forwarder/routes');
      if (!res.available || !res.routes?.length) {
        alert(res.message || '未检测到运行中的 socks5-forwarder 监听入口');
        return;
      }
      const existing = new Set(state.routes.map((r) => r.proxyUrl));
      res.routes.forEach((r) => { if (!existing.has(r.proxyUrl)) state.routes.push(r); });
      renderRoutesEditor();
    } catch (e) {
      alert('导入失败: ' + e.message);
    }
  });

  $('btn-run').addEventListener('click', async () => {
    const btn = $('btn-run');
    btn.disabled = true;
    btn.textContent = '体检中...';
    try {
      const rep = await api('api/diagnose', {
        method: 'POST',
        body: JSON.stringify({
          routes: state.routes,
          samples: 2,
          timeoutSec: 8,
          includeLan: $('opt-lan').checked,
          includeDns: $('opt-dns').checked,
          includeMlkem: $('opt-mlkem').checked,
          useHostNetNs: $('opt-hostns').checked,
          includeNmap: $('opt-nmap').checked,
          notifyOnIssue: $('opt-notify').checked,
        }),
      });
      renderReport(rep);
      await refreshSidePanels();
    } catch (e) {
      alert('体检失败: ' + e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = '一键全面体检';
    }
  });

  $('btn-export').addEventListener('click', () => {
    if (!state.lastReport) return;
    const blob = new Blob([JSON.stringify(state.lastReport, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `net-doctor-${state.lastReport.id}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  });

  $('btn-reset-baseline').addEventListener('click', async () => {
    if (!confirm('确认清空已保存的网关 MAC 和 TLS 证书指纹基线？')) return;
    await api('api/baselines', { method: 'DELETE' });
    await refreshSidePanels();
  });

  $('btn-alert-test').addEventListener('click', async () => {
    try {
      await api('api/alerts/test', { method: 'POST' });
      alert('测试告警已发送至 notify-center');
    } catch (e) {
      alert('发送失败: ' + e.message);
    }
  });

  init().catch((e) => {
    $('env-badge').textContent = '初始化失败: ' + e.message;
  });
})();
