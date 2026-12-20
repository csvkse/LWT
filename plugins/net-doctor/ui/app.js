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

    // Privileged mode capabilities (strictly gated)
    const privOk = Boolean(caps.privilegedAvailable);
    const l2Ok = Boolean(caps.hostNsReady || caps.dockerHostProbeReady);
    $('priv-status-pill').className = `pill ${privOk ? 'pill-ok' : 'pill-crit'}`;
    $('priv-status-pill').textContent = privOk ? '可用（默认关闭）' : '不可用（非特权）';
    $('priv-meta').textContent = privOk
      ? `已检测到可用档位：${(caps.privilegedModes || []).join(', ')}${caps.dockerProbeImage ? ` · 探针镜像: ${caps.dockerProbeImage}` : ''}`
      : (caps.privilegedReason || '当前环境不具备特权模式能力');
    $('priv-chips').innerHTML = [
      `<span class="pill ${caps.rawSocketReady ? 'pill-ok' : 'pill-info'}">A 档 原始套接字: ${caps.rawSocketReady ? '就绪' : '无'}</span>`,
      `<span class="pill ${caps.hostNsReady ? 'pill-ok' : 'pill-info'}">B 档 宿主 NS: ${caps.hostNsReady ? '就绪' : '无'}</span>`,
      `<span class="pill ${caps.dockerHostProbeReady ? 'pill-ok' : 'pill-info'}">C 档 docker.sock: ${caps.dockerHostProbeReady ? `就绪 (${esc(caps.dockerVersion || '')})` : '无'}</span>`,
    ].join('');
    $('btn-run-priv').disabled = !privOk;
    $('priv-opt-icmp').disabled = !caps.rawSocketReady && !l2Ok;
    $('priv-opt-pmtu').disabled = !caps.rawSocketReady && !l2Ok;
    $('priv-opt-trace').disabled = !caps.rawSocketReady && !l2Ok;
    $('priv-opt-arp').disabled = !l2Ok;
    $('priv-opt-dhcp').disabled = !l2Ok;
    $('priv-opt-storm').disabled = !l2Ok;
    $('priv-opt-sysnet').disabled = !l2Ok;
    $('priv-opt-docker').disabled = !caps.dockerHostProbeReady;
    $('priv-pmtu-target').disabled = !privOk;
    $('priv-scan-cidr').disabled = !l2Ok;
    if (l2Ok) {
      $('priv-opt-arp').checked = true;
      $('priv-opt-dhcp').checked = true;
      $('priv-opt-storm').checked = true;
      $('priv-opt-sysnet').checked = true;
    }
    if (caps.dockerHostProbeReady) {
      $('priv-opt-docker').checked = true;
    }
  }

  function formatBytesCompact(b) {
    const n = Number(b) || 0;
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
    if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${n} B`;
  }

  function formatSysNetHtml(sn) {
    if (!sn) return '';
    const items = [];
    const ct = sn.conntrack ? `${sn.conntrack.used}/${sn.conntrack.max} (${sn.conntrack.percent}%)` : '不可用';
    const ep = sn.ephemeralPorts ? `${sn.ephemeralPorts.used}/${sn.ephemeralPorts.max} (${sn.ephemeralPorts.percent}%, ${sn.ephemeralPorts.detail || ''})` : '-';
    const fn = sn.fileNr ? `${sn.fileNr.used}/${sn.fileNr.max} (${sn.fileNr.percent}%)` : '-';
    items.push(`<div class="mini-item mono"><strong>资源水位 (${esc(sn.scope)})</strong> · conntrack: ${esc(ct)} · 临时端口: ${esc(ep)} · FD: ${esc(fn)}</div>`);
    const s = sn.sockets || {};
    const st = s.states || {};
    const otherStates = (st.FIN_WAIT1 || 0) + (st.FIN_WAIT2 || 0) + (st.LAST_ACK || 0) + (st.CLOSING || 0);
    items.push(`<div class="mini-item mono"><strong>Socket 状态</strong> · used=${s.socketsUsed || 0} tcpInuse=${s.tcpInUse || 0} LISTEN=${st.LISTEN || 0} EST=${st.ESTABLISHED || 0} TW=${s.tcpTimeWait || 0} CW=${st.CLOSE_WAIT || 0} SYN_RECV=${st.SYN_RECV || 0} SYN_SENT=${st.SYN_SENT || 0} other=${otherStates} orphan=${s.tcpOrphan || 0} udp=${s.udpInUse || 0}</div>`);
    const d = sn.deltas || {};
    const confidencePill = d.tcpOutSegs >= 500 || d.tcpRetransSegs >= 50
      ? '<span class="pill pill-info">高置信样本</span>'
      : d.tcpOutSegs > 0 ? '<span class="pill pill-warn">低流量样本</span>' : '';
    items.push(`<div class="mini-item mono"><strong>采样增量 (${sn.sampleWindowMs || 0}ms)</strong> ${confidencePill} · TCP重传=${d.tcpRetransSegs || 0}/${d.tcpOutSegs || 0} (${d.tcpRetransPercent || 0}%) · fast=${d.tcpFastRetrans || 0} lost=${d.tcpLostRetransmit || 0} synRetrans=${d.tcpSynRetrans || 0} timeout=${d.tcpTimeouts || 0} · overflow=${d.listenOverflows || 0} drop=${d.listenDrops || 0} backlogDrop=${d.tcpBacklogDrop || 0} · softnetDrop=${d.softnetDropped || 0} squeeze=${d.softnetTimeSqueeze || 0} · memPressure=${d.tcpMemoryPressures || 0} abort=${d.tcpAbortOnMemory || 0} · udpErr=${d.udpInErrors || 0}/${d.udpRcvbufErrors || 0}</div>`);
    const activeIfaces = (sn.interfaces || []).filter((i) => i.name !== 'lo' && (i.rxPps > 0 || i.txPps > 0 || i.rxDropped > 0 || i.txDropped > 0 || i.rxErrors > 0 || i.txErrors > 0 || i.multicastPps > 0));
    if (activeIfaces.length) {
      items.push(`<div class="mini-item mono"><strong>网卡速率/丢包</strong> · ${activeIfaces.map((i) => `${esc(i.name)} rx=${i.rxPps}pps tx=${i.txPps}pps mcast=${i.multicastPps || 0}pps drop=${i.rxDropped}/${i.txDropped} err=${i.rxErrors}/${i.txErrors}`).join(' | ')}</div>`);
    }
    const rPeers = sn.topRetransPeers || [];
    if (rPeers.length) {
      const rows = rPeers.map((p) => {
        const deltaCell = (p.deltaRetransCount > 0 || p.deltaRetransBytes > 0)
          ? `<span class="pill ${p.deltaRetransPct >= 5 ? 'pill-crit' : 'pill-warn'}">+${p.deltaRetransCount}次 / ${esc(formatBytesCompact(p.deltaRetransBytes))} (${p.deltaRetransPct}%)</span>`
          : `<span class="muted">0 (+${p.deltaSegsOut || 0}包)</span>`;
        const cumCls = p.cumRetransPct >= 2 ? 'pill-warn' : 'pill-info';
        return `<tr>
          <td class="mono">${esc(p.remote)}</td>
          <td class="mono">${esc(p.process || '-')}</td>
          <td class="mono">${deltaCell}</td>
          <td class="mono"><span class="pill ${cumCls}">${p.cumRetransPct || 0}%</span> ${esc(formatBytesCompact(p.cumRetransBytes))} / ${esc(formatBytesCompact(p.cumBytesSent))} (${p.cumRetransCount || 0}次)</td>
          <td class="mono">${p.rttMs || 0} / ${p.rttVarMs || 0} ms${p.rcvOooPack ? ` · ooo=${p.rcvOooPack}` : ''}</td>
        </tr>`;
      }).join('');
      items.push(`<div class="mini-item"><strong>Top 重传对端 / 进程 (${esc(sn.peerProbeSource || 'ss')}, 追踪 ${sn.totalPeersTracked || 0} 条连接)</strong><div class="table-wrap" style="margin-top:6px"><table><thead><tr><th>对端</th><th>进程</th><th>采样窗口重传</th><th>历史累计重传</th><th>RTT / 抖动</th></tr></thead><tbody>${rows}</tbody></table></div></div>`);
    }
    const cIPs = sn.topConnIps || [];
    if (cIPs.length) {
      const rows = cIPs.map((c) => `<tr>
        <td class="mono">${esc(c.ip)}</td>
        <td class="mono"><strong>${c.total}</strong></td>
        <td class="mono">${c.established || 0}</td>
        <td class="mono">${c.timeWait || 0}</td>
        <td class="mono">${c.closeWait || 0}</td>
        <td class="mono">${c.synRecv || 0} / ${c.synSent || 0}</td>
      </tr>`).join('');
      items.push(`<div class="mini-item"><strong>Top 连接数对端 IP</strong><div class="table-wrap" style="margin-top:6px"><table><thead><tr><th>对端 IP</th><th>总计</th><th>EST</th><th>TW</th><th>CW</th><th>SYN_R/S</th></tr></thead><tbody>${rows}</tbody></table></div></div>`);
    }
    return items.join('');
  }

  function renderPrivileged(pr) {
    if (!pr) {
      $('priv-result-card').classList.add('hidden');
      return;
    }
    $('priv-result-card').classList.remove('hidden');
    $('priv-result-meta').textContent = `模式: ${pr.mode}${pr.probeImage ? ` (${pr.probeImage})` : ''} · 耗时 ${pr.durationMs}ms${pr.scanInterface ? ` · 网卡 ${pr.scanInterface}` : ''}${pr.scanCidr ? ` · 网段 ${pr.scanCidr}` : ''}`;
    $('priv-findings').innerHTML = (pr.findings || []).map((f) => {
      const macMatch = (f.code === 'duplicate_mac' || f.code === 'arp_sweep_duplicate_mac') && (f.title || '').match(/([0-9a-f]{2}(?::[0-9a-f]{2}){5})/i);
      const trustBtn = macMatch ? ` <button class="btn btn-sm btn-secondary" data-trust-mac="${esc(macMatch[1])}" style="margin-left:8px;padding:1px 8px">标记为可信桥接 MAC</button>` : '';
      return `
      <div class="finding-item ${esc(f.severity)}">
        ${levelPill(f.severity)} <strong>${esc(f.title)}</strong>${trustBtn}
        <div class="muted text-sm">${esc(f.detail)}</div>
      </div>`;
    }).join('');
    $('priv-findings').querySelectorAll('[data-trust-mac]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const mac = btn.dataset.trustMac;
        const note = prompt(`为共享/桥接 MAC ${mac} 添加备注：`, '无线中继/桥接节点');
        if (note === null) return;
        await api('api/baselines/shared-mac', { method: 'POST', body: JSON.stringify({ mac, note }) });
        btn.disabled = true;
        btn.textContent = '已信任';
        await refreshSidePanels();
      });
    });

    const rawParts = [];
    if (pr.rawSocket?.icmp) {
      const i = pr.rawSocket.icmp;
      rawParts.push(`<div class="mini-item mono"><strong>ICMP Ping (${esc(i.target)})</strong>: ${i.received}/${i.sent} 收到 (loss ${i.lossPercent}%) · min/avg/max = ${i.minMs}/${i.avgMs}/${i.maxMs} ms ${i.error ? `<span class="muted">${esc(i.error)}</span>` : ''}</div>`);
    }
    if (pr.rawSocket?.pmtu) {
      const p = pr.rawSocket.pmtu;
      rawParts.push(`<div class="mini-item mono"><strong>Path MTU (${esc(p.target)})</strong>: <strong>${p.pathMtu || '未知'}</strong> (steps: ${esc((p.steps || []).join(' → '))}) ${p.error ? `<span class="muted">${esc(p.error)}</span>` : ''}</div>`);
    }
    if (pr.rawSocket?.trace) {
      const tr = pr.rawSocket.trace;
      const hops = (tr.hops || []).map((h) => `#${h.ttl} ${h.lost ? '*' : `${esc(h.ip)} (${h.rttMs}ms)`}`).join(' → ');
      rawParts.push(`<div class="mini-item mono"><strong>Traceroute (${esc(tr.target)})</strong> ${tr.reached ? '<span class="pill pill-ok">到达</span>' : ''}<div class="muted">${hops || '无数据'}</div></div>`);
    }
    $('priv-raw-view').innerHTML = rawParts.join('');

    if (pr.storm) {
      const st = pr.storm;
      $('priv-storm-view').innerHTML = st.error
        ? `<div class="mini-item muted">被动风暴采样失败: ${esc(st.error)}</div>`
        : `<div class="mini-item mono"><strong>被动广播/ARP 风暴采样 (${esc(st.interface)}, ${st.sampleMs}ms, 零发包)</strong> · total=${st.totalPps}pps · bcast=${st.broadcastPps}pps · mcast=${st.multicastPps}pps · arp=${st.arpPps}pps (reply=${st.arpReplyFrames}) · TopSrc=${esc(st.topSrcMac || '-')}(${st.topSrcCount || 0}) · TopBcast=${esc(st.topBroadcastMac || '-')}(${st.topBroadcastCount || 0})</div>`;
    } else {
      $('priv-storm-view').innerHTML = '';
    }

    $('priv-sysnet-view').innerHTML = pr.hostSysNet ? formatSysNetHtml(pr.hostSysNet) : '';

    const hostCols = [];
    if (pr.activeArpHosts?.length || pr.arpSweepError) {
      const body = pr.arpSweepError
        ? `<div class="muted">${esc(pr.arpSweepError)}</div>`
        : pr.activeArpHosts.map((h) => `<div class="mini-item mono">${esc(h.ip)} → ${esc(h.mac)} ${h.isGateway ? '<span class="pill pill-info">网关</span>' : ''} ${h.isDocker ? '<span class="pill pill-ok">Docker</span>' : ''}</div>`).join('');
      hostCols.push(`<div><h3>宿主机主动 ARP 扫描 (${(pr.activeArpHosts || []).length})</h3><div class="mini-list">${body}</div></div>`);
    }
    if (pr.dhcpServers?.length || pr.dhcpError || pr.mode === 'docker_ephemeral' || pr.mode === 'host_ns') {
      const body = pr.dhcpError
        ? `<div class="muted">${esc(pr.dhcpError)}</div>`
        : (pr.dhcpServers || []).length
          ? pr.dhcpServers.map((s) => `<div class="mini-item mono">Server: <strong>${esc(s.serverIp)}</strong> · 网关: ${esc((s.routers || []).join(','))} · DNS: ${esc((s.dnsServers || []).join(','))} · 租期: ${s.leaseSec}s</div>`).join('')
          : '<div class="muted">未收到 DHCPOFFER 响应（可能是静态 IP 网段或无 DHCP 服务器）</div>';
      hostCols.push(`<div><h3>Rogue DHCPv4 探测 (${(pr.dhcpServers || []).length})</h3><div class="mini-list">${body}</div></div>`);
    }
    if (pr.hostLan?.neighbors?.length) {
      const nbody = pr.hostLan.neighbors.map((n) => `<div class="mini-item mono">${esc(n.ip)} → ${esc(n.mac)} (${esc(n.interface)}) ${n.isGateway ? '<span class="pill pill-info">网关</span>' : ''}</div>`).join('');
      hostCols.push(`<div><h3>宿主机内核 ARP 缓存 (${pr.hostLan.neighbors.length})</h3><div class="mini-list">${nbody}</div></div>`);
    }
    $('priv-host-view').innerHTML = hostCols.join('');

    if (pr.dockerInventory) {
      $('priv-docker-view').classList.remove('hidden');
      const netLine = (pr.dockerInventory.networks || []).map((n) => `<div class="mini-item mono">网络 <strong>${esc(n.name)}</strong> (${esc(n.driver)}) · ${esc((n.subnets || []).join(', ') || '无子网')}</div>`).join('');
      const cLine = (pr.dockerInventory.containers || []).map((c) => `<div class="mini-item mono">容器 <strong>${esc(c.name)}</strong> · ${esc(c.networkMode)} · ${esc(c.ip || '-')} · ${esc(c.mac || '-')}</div>`).join('');
      $('priv-docker-list').innerHTML = netLine + cLine || '<div class="muted">无数据</div>';
    } else {
      $('priv-docker-view').classList.add('hidden');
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

    if (rep.sysNet) {
      $('sysnet-card').classList.remove('hidden');
      $('sysnet-meta').textContent = `视角: ${rep.sysNet.scope} · 采样窗口: ${rep.sysNet.sampleWindowMs}ms`;
      $('sysnet-body').innerHTML = formatSysNetHtml(rep.sysNet);
    } else {
      $('sysnet-card').classList.add('hidden');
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

  function fmtLocalTime(v) {
    if (!v || /^\s*0{4}-/.test(String(v))) return '-';
    const d = new Date(v);
    if (Number.isNaN(d.getTime()) || d.getFullYear() <= 1970) return '-';
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function renderMonitor(st) {
    if (!st) return;
    const cfg = st.config || {};
    $('mon-pill').className = `pill ${st.running ? 'pill-ok' : 'pill-info'}`;
    $('mon-pill').textContent = st.running ? `运行中 (${cfg.intervalSec}s)` : '已关闭';
    $('mon-enabled').checked = Boolean(cfg.enabled);
    $('mon-priv').checked = Boolean(cfg.includePrivileged);
    $('mon-notify').checked = cfg.notifyOnIssue !== false;
    $('mon-interval').value = cfg.intervalSec || 300;
    $('mon-cooldown').value = cfg.cooldownSec || 900;
    const parts = [];
    if (st.totalRuns) parts.push(`累计 ${st.totalRuns} 次`);
    if (st.suppressedCount) parts.push(`已去重抑制 ${st.suppressedCount} 次告警`);
    if (st.lastRunAt) parts.push(`上次: ${fmtLocalTime(st.lastRunAt)} (${st.lastLevel || '-'})`);
    if (st.lastError) parts.push(`告警错误: ${st.lastError}`);
    $('mon-meta').textContent = parts.length ? parts.join(' · ') : '默认关闭，开启后按低频周期执行全面体检并在异常时通过 notify-center 冷却去重推送。';
  }

  async function refreshSidePanels() {
    try {
      const [bl, hi, mon] = await Promise.all([api('api/baselines'), api('api/history?limit=10'), api('api/monitor')]);
      renderMonitor(mon);
      const gwItems = Object.entries(bl.gatewayMacs || {}).map(([ip, mac]) => `<div class="mini-item mono">网关 ${esc(ip)} → ${esc(mac)}</div>`);
      const sharedItems = Object.entries(bl.trustedSharedMacs || {}).map(([mac, note]) => `<div class="mini-item mono">可信共享 MAC ${esc(mac)}${note ? ` · ${esc(note)}` : ''} <button class="btn btn-sm btn-danger" data-del-mac="${esc(mac)}" style="margin-left:8px;padding:1px 6px">移除</button></div>`);
      const certItems = Object.values(bl.certFingerprints || {}).map((c) => `<div class="mini-item mono">${esc(c.host)} · ${esc((c.sha256Fingerprint || '').slice(0, 29))}…</div>`);
      $('baseline-view').innerHTML = [...gwItems, ...sharedItems, ...certItems].join('') || '<div class="muted">暂无基线记录</div>';
      $('baseline-view').querySelectorAll('[data-del-mac]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          await api(`api/baselines/shared-mac?mac=${encodeURIComponent(btn.dataset.delMac)}`, { method: 'DELETE' });
          await refreshSidePanels();
        });
      });
      $('history-view').innerHTML = (hi.items || []).map((h) => `
        <div class="mini-item" style="cursor:pointer" data-hid="${esc(h.id)}">
          ${levelPill(h.overallLevel)} <span class="mono" title="${esc(h.startedAt || '')}">${esc(fmtLocalTime(h.startedAt))}</span> · ${esc(h.summary)}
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
          includeSysNet: $('opt-sysnet').checked,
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

  $('btn-run-priv').addEventListener('click', async () => {
    const btn = $('btn-run-priv');
    btn.disabled = true;
    btn.textContent = '特权探测中...';
    try {
      const rep = await api('api/privileged/probe', {
        method: 'POST',
        body: JSON.stringify({
          includeIcmp: $('priv-opt-icmp').checked && !$('priv-opt-icmp').disabled,
          includePmtu: $('priv-opt-pmtu').checked && !$('priv-opt-pmtu').disabled,
          includeTrace: $('priv-opt-trace').checked && !$('priv-opt-trace').disabled,
          includeArpSweep: $('priv-opt-arp').checked && !$('priv-opt-arp').disabled,
          includeDhcp: $('priv-opt-dhcp').checked && !$('priv-opt-dhcp').disabled,
          includeStorm: $('priv-opt-storm').checked && !$('priv-opt-storm').disabled,
          includeSysNet: $('priv-opt-sysnet').checked && !$('priv-opt-sysnet').disabled,
          includeDocker: $('priv-opt-docker').checked && !$('priv-opt-docker').disabled,
          pmtuTarget: $('priv-pmtu-target').value.trim(),
          scanCidr: $('priv-scan-cidr').value.trim(),
          timeoutSec: 4,
        }),
      });
      renderPrivileged(rep);
      await refreshSidePanels();
    } catch (e) {
      alert('特权探测失败: ' + e.message);
    } finally {
      btn.disabled = !state.caps?.privilegedAvailable;
      btn.textContent = '执行特权探测';
    }
  });

  $('btn-mon-save').addEventListener('click', async () => {
    try {
      const st = await api('api/monitor', {
        method: 'PUT',
        body: JSON.stringify({
          enabled: $('mon-enabled').checked,
          includePrivileged: $('mon-priv').checked,
          notifyOnIssue: $('mon-notify').checked,
          intervalSec: Number($('mon-interval').value) || 300,
          cooldownSec: Number($('mon-cooldown').value) || 900,
        }),
      });
      renderMonitor(st);
      alert('定时巡检配置已保存');
    } catch (e) {
      alert('保存失败: ' + e.message);
    }
  });

  $('btn-mon-run').addEventListener('click', async () => {
    const btn = $('btn-mon-run');
    btn.disabled = true;
    btn.textContent = '巡检中...';
    try {
      const rep = await api('api/monitor/run-now', { method: 'POST' });
      renderReport(rep);
      if (rep.privileged) renderPrivileged(rep.privileged);
      await refreshSidePanels();
    } catch (e) {
      alert('巡检失败: ' + e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = '立即巡检一次';
    }
  });

  init().catch((e) => {
    $('env-badge').textContent = '初始化失败: ' + e.message;
  });
})();
