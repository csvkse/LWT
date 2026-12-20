// JSON Canvas (.canvas) 轻量只读查看器：绝对定位卡片 + SVG 贝塞尔连线 + 滚轮缩放/拖拽平移/自适应视角。
// 零重型第三方库依赖，严格按 JSON Canvas 开放规范渲染 text / file / link / group 四类节点。

const CANVAS_COLORS = {
  '1': '#ef4444',
  '2': '#f97316',
  '3': '#eab308',
  '4': '#22c55e',
  '5': '#06b6d4',
  '6': '#a855f7',
};

function anchorPoint(node, side) {
  const x = Number(node.x) || 0;
  const y = Number(node.y) || 0;
  const w = Number(node.width) || 200;
  const h = Number(node.height) || 100;
  switch (side) {
    case 'top': return { x: x + w / 2, y };
    case 'bottom': return { x: x + w / 2, y: y + h };
    case 'left': return { x, y: y + h / 2 };
    case 'right': return { x: x + w, y: y + h / 2 };
    default: return { x: x + w / 2, y: y + h / 2 };
  }
}

export function createCanvasViewer({ stage, onOpenFile }) {
  let tx = 0;
  let ty = 0;
  let scale = 1;
  let dragging = false;
  let start = null;
  let inner = null;
  let bounds = { minX: 0, minY: 0, maxX: 800, maxY: 600 };

  function apply() {
    if (inner) inner.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
  }

  function fit() {
    const rect = stage.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const bw = Math.max(200, bounds.maxX - bounds.minX);
    const bh = Math.max(200, bounds.maxY - bounds.minY);
    const pad = 60;
    scale = Math.max(0.1, Math.min(1.5, Math.min((rect.width - pad) / bw, (rect.height - pad) / bh)));
    tx = (rect.width - bw * scale) / 2 - bounds.minX * scale;
    ty = (rect.height - bh * scale) / 2 - bounds.minY * scale;
    apply();
  }

  function render(canvasData) {
    stage.innerHTML = '';
    inner = document.createElement('div');
    inner.className = 'jc-world';
    stage.appendChild(inner);

    const nodes = Array.isArray(canvasData?.nodes) ? canvasData.nodes : [];
    const edges = Array.isArray(canvasData?.edges) ? canvasData.edges : [];
    if (!nodes.length) {
      inner.innerHTML = '<div class="muted" style="padding:40px">空画布</div>';
      return;
    }

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const nodeMap = new Map();
    for (const n of nodes) {
      nodeMap.set(n.id, n);
      minX = Math.min(minX, Number(n.x) || 0);
      minY = Math.min(minY, Number(n.y) || 0);
      maxX = Math.max(maxX, (Number(n.x) || 0) + (Number(n.width) || 200));
      maxY = Math.max(maxY, (Number(n.y) || 0) + (Number(n.height) || 100));
    }
    bounds = { minX, minY, maxX, maxY };

    // SVG 连线层
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('class', 'jc-edges');
    svg.style.position = 'absolute';
    svg.style.left = `${minX - 400}px`;
    svg.style.top = `${minY - 400}px`;
    const svgW = Math.max(1000, maxX - minX + 800);
    const svgH = Math.max(1000, maxY - minY + 800);
    svg.setAttribute('width', svgW);
    svg.setAttribute('height', svgH);
    svg.setAttribute('viewBox', `${minX - 400} ${minY - 400} ${svgW} ${svgH}`);

    const defs = document.createElementNS(svgNS, 'defs');
    const marker = document.createElementNS(svgNS, 'marker');
    marker.setAttribute('id', 'jc-arrow');
    marker.setAttribute('viewBox', '0 0 10 10');
    marker.setAttribute('refX', '9');
    marker.setAttribute('refY', '5');
    marker.setAttribute('markerWidth', '6');
    marker.setAttribute('markerHeight', '6');
    marker.setAttribute('orient', 'auto-start-reverse');
    const arrowPath = document.createElementNS(svgNS, 'path');
    arrowPath.setAttribute('d', 'M 0 1 L 10 5 L 0 9 z');
    arrowPath.setAttribute('fill', '#64748b');
    marker.appendChild(arrowPath);
    defs.appendChild(marker);
    svg.appendChild(defs);

    for (const e of edges) {
      const from = nodeMap.get(e.fromNode);
      const to = nodeMap.get(e.toNode);
      if (!from || !to) continue;
      const p1 = anchorPoint(from, e.fromSide || 'right');
      const p2 = anchorPoint(to, e.toSide || 'left');
      const dx = Math.abs(p2.x - p1.x) * 0.45;
      const dy = Math.abs(p2.y - p1.y) * 0.45;
      const c1 = { x: p1.x + (e.fromSide === 'left' ? -dx : e.fromSide === 'right' ? dx : 0), y: p1.y + (e.fromSide === 'top' ? -dy : e.fromSide === 'bottom' ? dy : 0) };
      const c2 = { x: p2.x + (e.toSide === 'left' ? -dx : e.toSide === 'right' ? dx : 0), y: p2.y + (e.toSide === 'top' ? -dy : e.toSide === 'bottom' ? dy : 0) };
      const p = document.createElementNS(svgNS, 'path');
      p.setAttribute('d', `M ${p1.x} ${p1.y} C ${c1.x} ${c1.y}, ${c2.x} ${c2.y}, ${p2.x} ${p2.y}`);
      p.setAttribute('fill', 'none');
      p.setAttribute('stroke', CANVAS_COLORS[e.color] || e.color || '#64748b');
      p.setAttribute('stroke-width', '2');
      p.setAttribute('marker-end', 'url(#jc-arrow)');
      svg.appendChild(p);
    }
    inner.appendChild(svg);

    // 节点层（group 在底层）
    const ordered = [...nodes.filter((n) => n.type === 'group'), ...nodes.filter((n) => n.type !== 'group')];
    for (const n of ordered) {
      const el = document.createElement('div');
      el.className = `jc-node jc-${n.type || 'text'}`;
      el.style.left = `${Number(n.x) || 0}px`;
      el.style.top = `${Number(n.y) || 0}px`;
      el.style.width = `${Number(n.width) || 200}px`;
      el.style.height = `${Number(n.height) || 100}px`;
      const accent = CANVAS_COLORS[n.color] || n.color;
      if (accent) el.style.borderColor = accent;

      if (n.type === 'group') {
        const lbl = document.createElement('div');
        lbl.className = 'jc-group-label';
        lbl.textContent = n.label || '';
        el.appendChild(lbl);
      } else if (n.type === 'file') {
        el.innerHTML = `<div class="jc-file-title">${escapeHtml(n.file || '')}</div><div class="muted text-xs">点击打开文件</div>`;
        el.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (typeof onOpenFile === 'function' && n.file) onOpenFile(n.file);
        });
      } else if (n.type === 'link') {
        const a = document.createElement('a');
        a.href = n.url || '#';
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = n.url || '链接';
        el.appendChild(a);
      } else {
        el.textContent = n.text || '';
      }
      inner.appendChild(el);
    }

    requestAnimationFrame(fit);
  }

  stage.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.jc-node.jc-file, .jc-node a')) return;
    dragging = true;
    start = { x: e.clientX - tx, y: e.clientY - ty };
    stage.setPointerCapture(e.pointerId);
  });
  stage.addEventListener('pointermove', (e) => {
    if (!dragging || !start) return;
    tx = e.clientX - start.x;
    ty = e.clientY - start.y;
    apply();
  });
  stage.addEventListener('pointerup', () => { dragging = false; start = null; });
  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    const rect = stage.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const factor = e.deltaY < 0 ? 1.15 : 0.87;
    const next = Math.max(0.1, Math.min(3, scale * factor));
    const ratio = next / scale;
    tx = sx - (sx - tx) * ratio;
    ty = sy - (sy - ty) * ratio;
    scale = next;
    apply();
  }, { passive: false });

  return { render, fit };
}

function escapeHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
