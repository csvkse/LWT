// 轻量关系图谱控制器：按需动态加载 d3-force.bundle.js（13.7 KiB），Canvas 2D 60fps 渲染。
// 根治标签重叠：采用优先级排序的屏幕空间 AABB 碰撞裁剪（参考 Mapbox / Sigma.js / Cytoscape 业界方案），
// 支持拖拽节点、滚轮缩放、平移、悬停高亮邻居、分组图例过滤、标签开关、Fit View 自适应居中。

const PALETTE = ['#38bdf8', '#a5b4fc', '#34d399', '#fbbf24', '#f472b6', '#fb923c', '#2dd4bf', '#c084fc'];

let d3Promise = null;
function loadD3() {
  if (!d3Promise) d3Promise = import('./vendor/d3-force.bundle.js');
  return d3Promise;
}

export function createGraphController({ canvas, statsEl, legendEl, onOpenNote }) {
  let sim = null;
  let nodes = [];
  let edges = [];
  let adj = new Map();
  let groupColors = new Map();
  let groupCounts = new Map();
  let activeGroup = '';
  let showLabels = true;
  let hovered = null;
  let dragging = null;
  let panning = false;
  let panStart = null;
  let moved = false;
  let transform = { x: 0, y: 0, k: 1 };
  let dpr = Math.min(2, window.devicePixelRatio || 1);
  let width = 800;
  let height = 500;
  let rafId = 0;

  const ctx = canvas.getContext('2d');

  function colorForGroup(group) {
    if (!groupColors.has(group)) {
      groupColors.set(group, PALETTE[groupColors.size % PALETTE.length]);
    }
    return groupColors.get(group);
  }

  function resize() {
    const rect = canvas.parentElement?.getBoundingClientRect();
    if (!rect || rect.width < 10 || rect.height < 10) return;
    width = rect.width;
    height = rect.height;
    dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    scheduleDraw();
  }

  function fitView() {
    if (!nodes.length) return;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const n of nodes) {
      if (!Number.isFinite(n.x) || !Number.isFinite(n.y)) continue;
      minX = Math.min(minX, n.x);
      minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x);
      maxY = Math.max(maxY, n.y);
    }
    if (!Number.isFinite(minX)) return;
    const bw = Math.max(120, maxX - minX);
    const bh = Math.max(120, maxY - minY);
    const pad = 90;
    const k = Math.max(0.25, Math.min(2.2, Math.min((width - pad) / bw, (height - pad) / bh)));
    transform = {
      k,
      x: width / 2 - ((minX + maxX) / 2) * k,
      y: height / 2 - ((minY + maxY) / 2) * k,
    };
    scheduleDraw();
  }

  function toWorld(sx, sy) {
    return { x: (sx - transform.x) / transform.k, y: (sy - transform.y) / transform.k };
  }

  function toScreen(wx, wy) {
    return { x: wx * transform.k + transform.x, y: wy * transform.k + transform.y };
  }

  function radiusOf(n) {
    if (n.isCenter) return 10;
    return Math.min(13, 4.2 + Math.sqrt(n.degree || 0) * 1.45);
  }

  function pickNode(wx, wy) {
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i];
      const r = radiusOf(n) + 4 / transform.k;
      const dx = wx - n.x;
      const dy = wy - n.y;
      if (dx * dx + dy * dy <= r * r) return n;
    }
    return null;
  }

  function scheduleDraw() {
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      draw();
    });
  }

  function boxesOverlap(a, b) {
    return a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
  }

  function draw() {
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const activeSet = hovered ? adj.get(hovered.id) : null;

    // 1. 世界坐标系绘制连线与节点
    ctx.save();
    ctx.translate(transform.x, transform.y);
    ctx.scale(transform.k, transform.k);

    ctx.lineWidth = 1 / Math.max(0.6, transform.k);
    for (const e of edges) {
      const s = e.source;
      const t = e.target;
      const linkedHover = hovered && (s.id === hovered.id || t.id === hovered.id);
      const linkedGroup = activeGroup && (s.group === activeGroup || t.group === activeGroup);
      if (hovered) {
        ctx.strokeStyle = linkedHover ? 'rgba(56, 189, 248, 0.88)' : 'rgba(100, 116, 139, 0.08)';
      } else if (activeGroup) {
        ctx.strokeStyle = linkedGroup ? 'rgba(56, 189, 248, 0.45)' : 'rgba(100, 116, 139, 0.08)';
      } else {
        ctx.strokeStyle = 'rgba(100, 116, 139, 0.34)';
      }
      ctx.beginPath();
      ctx.moveTo(s.x, s.y);
      ctx.lineTo(t.x, t.y);
      ctx.stroke();
    }

    for (const n of nodes) {
      const r = radiusOf(n);
      let visible = true;
      if (hovered) visible = n.id === hovered.id || (activeSet && activeSet.has(n.id));
      else if (activeGroup) visible = n.group === activeGroup;

      ctx.globalAlpha = visible ? 1 : 0.16;
      ctx.fillStyle = n.isCenter ? '#f8fafc' : colorForGroup(n.group);
      ctx.beginPath();
      ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
      ctx.fill();
      if (n.isCenter || n.isFolderNote || (hovered && n.id === hovered.id)) {
        ctx.strokeStyle = n.isCenter ? '#38bdf8' : '#e2e8f0';
        ctx.lineWidth = (n.isCenter ? 2.4 : 1.2) / transform.k;
        ctx.stroke();
      }
    }
    ctx.restore();

    // 2. 屏幕坐标系绘制标签（AABB 碰撞检测，按优先级剔除重叠标签！）
    if (showLabels) {
      const candidates = [];
      for (const n of nodes) {
        let prio = n.degree || 0;
        let force = false;
        if (n.isCenter) { prio += 10000; force = true; }
        if (hovered && n.id === hovered.id) { prio += 9000; force = true; }
        else if (hovered && activeSet && activeSet.has(n.id)) { prio += 2000; }
        else if (hovered) { continue; }
        if (activeGroup && !hovered && n.group !== activeGroup) continue;
        if (!force && transform.k < 0.75 && prio < 8) continue;
        candidates.push({ n, prio, force });
      }
      candidates.sort((a, b) => b.prio - a.prio);

      const placed = [];
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      for (const { n, force } of candidates) {
        const sc = toScreen(n.x, n.y);
        if (sc.x < -80 || sc.x > width + 80 || sc.y < -40 || sc.y > height + 40) continue;
        const rPx = radiusOf(n) * transform.k;
        const fontSize = n.isCenter || (hovered && n.id === hovered.id) ? 12 : 11;
        ctx.font = `${n.isCenter ? '600' : '400'} ${fontSize}px Inter, PingFang SC, Microsoft YaHei, sans-serif`;
        const maxChars = hovered && n.id === hovered.id ? 36 : 16;
        const label = n.title.length > maxChars ? `${n.title.slice(0, maxChars)}…` : n.title;
        const tw = ctx.measureText(label).width;
        const padX = 5;
        const padY = 2;
        const x = sc.x;
        const y = sc.y + rPx + 4;
        const box = { x1: x - tw / 2 - padX, x2: x + tw / 2 + padX, y1: y - padY, y2: y + fontSize + padY };

        if (!force && placed.some((b) => boxesOverlap(box, b))) continue;
        placed.push(box);

        // 柔和深色衬底 pill，确保交叉连线之上清晰易读
        ctx.fillStyle = 'rgba(11, 15, 23, 0.82)';
        ctx.fillRect(box.x1, box.y1, box.x2 - box.x1, box.y2 - box.y1);
        ctx.fillStyle = n.isCenter ? '#7dd3fc' : (hovered && n.id === hovered.id ? '#f8fafc' : '#e2e8f0');
        ctx.fillText(label, x, y);
      }
    }

    ctx.restore();
  }

  function renderLegend() {
    if (!legendEl) return;
    legendEl.innerHTML = '';
    const groups = Array.from(groupCounts.entries()).sort((a, b) => b[1] - a[1]).slice(0, 8);
    for (const [g, count] of groups) {
      const chip = document.createElement('button');
      chip.className = `graph-legend-chip ${activeGroup === g ? 'active' : ''}`;
      chip.innerHTML = `<span class="graph-dot" style="background:${colorForGroup(g)}"></span>${escapeHtml(g)} ${count}`;
      chip.addEventListener('click', () => {
        activeGroup = activeGroup === g ? '' : g;
        renderLegend();
        scheduleDraw();
      });
      legendEl.appendChild(chip);
    }
  }

  async function render(data) {
    stop();
    resize();
    groupColors = new Map();
    groupCounts = new Map();
    activeGroup = '';
    nodes = (data.nodes || []).map((n) => {
      groupCounts.set(n.group, (groupCounts.get(n.group) || 0) + 1);
      colorForGroup(n.group);
      return { ...n };
    });
    edges = (data.edges || []).map((e) => ({ source: e.source, target: e.target }));
    adj = new Map();
    for (const n of nodes) adj.set(n.id, new Set());
    for (const e of edges) {
      adj.get(e.source)?.add(e.target);
      adj.get(e.target)?.add(e.source);
    }
    transform = { x: width / 2, y: height / 2, k: 1 };
    renderLegend();

    if (statsEl) {
      statsEl.textContent = `节点 ${nodes.length} · 连线 ${edges.length}${data.truncated ? `（全库共 ${data.totalAll} 篇，已按权重截断）` : ''}`;
    }
    if (nodes.length === 0) { scheduleDraw(); return; }

    const d3 = await loadD3();
    sim = d3.forceSimulation(nodes)
      .force('link', d3.forceLink(edges).id((d) => d.id).distance(68).strength(0.32))
      .force('charge', d3.forceManyBody().strength(-165).distanceMax(460))
      .force('collide', d3.forceCollide((d) => radiusOf(d) + 12))
      .force('center', d3.forceCenter(0, 0))
      .on('tick', scheduleDraw)
      .on('end', fitView);
    sim.alpha(1).restart();
  }

  function stop() {
    if (sim) { sim.stop(); sim = null; }
    hovered = null;
    dragging = null;
    panning = false;
  }

  function onPointerDown(e) {
    const rect = canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const w = toWorld(sx, sy);
    const hit = pickNode(w.x, w.y);
    moved = false;
    canvas.setPointerCapture(e.pointerId);
    if (hit) {
      dragging = hit;
      hit.fx = hit.x;
      hit.fy = hit.y;
      sim?.alphaTarget(0.25).restart();
    } else {
      panning = true;
      panStart = { sx, sy, tx: transform.x, ty: transform.y };
    }
  }

  function onPointerMove(e) {
    const rect = canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    if (dragging) {
      moved = true;
      const w = toWorld(sx, sy);
      dragging.fx = w.x;
      dragging.fy = w.y;
      scheduleDraw();
      return;
    }
    if (panning && panStart) {
      moved = true;
      transform.x = panStart.tx + (sx - panStart.sx);
      transform.y = panStart.ty + (sy - panStart.sy);
      scheduleDraw();
      return;
    }
    const w = toWorld(sx, sy);
    const hit = pickNode(w.x, w.y);
    if (hit !== hovered) {
      hovered = hit;
      canvas.style.cursor = hit ? 'pointer' : 'grab';
      scheduleDraw();
    }
  }

  function onPointerUp() {
    if (dragging) {
      const clicked = dragging;
      dragging.fx = null;
      dragging.fy = null;
      dragging = null;
      sim?.alphaTarget(0);
      if (!moved && typeof onOpenNote === 'function') onOpenNote(clicked.id);
    }
    panning = false;
    panStart = null;
  }

  function onWheel(e) {
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const factor = e.deltaY < 0 ? 1.15 : 0.87;
    const nextK = Math.max(0.2, Math.min(5, transform.k * factor));
    const ratio = nextK / transform.k;
    transform.x = sx - (sx - transform.x) * ratio;
    transform.y = sy - (sy - transform.y) * ratio;
    transform.k = nextK;
    scheduleDraw();
  }

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('wheel', onWheel, { passive: false });
  const ro = new ResizeObserver(resize);
  if (canvas.parentElement) ro.observe(canvas.parentElement);

  return {
    render,
    stop,
    resize,
    fitView,
    toggleLabels: () => { showLabels = !showLabels; scheduleDraw(); return showLabels; },
    destroy: () => {
      stop();
      ro.disconnect();
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('wheel', onWheel);
    },
  };
}

function escapeHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
