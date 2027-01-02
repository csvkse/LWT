// Lightweight zero-build native ESM paragraph & line-level Diff engine + renderer.
// Supports LCS paragraph/line diffing, inline/split views, intra-paragraph change highlights,
// and collapsible unchanged-context folding (<16ms on typical novel chapters).

const MAX_DP_CELLS = 360000; // 600 x 600 changed units (~2-4ms in JS with Int32Array)
const LOOKAHEAD_WINDOW = 48;

function defaultEl(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  for (const c of children) {
    if (typeof c === 'string') node.appendChild(document.createTextNode(c));
    else if (c) node.appendChild(c);
  }
  return node;
}

function countWords(text) {
  return String(text || '').replace(/\s+/g, '').length;
}

function normalizeNewlines(text) {
  return String(text || '').replace(/\r\n?/g, '\n');
}

export function splitDiffUnits(text, mode = 'paragraph') {
  const normalized = normalizeNewlines(text);
  if (!normalized) return [];
  if (mode === 'line') {
    return normalized.split('\n');
  }
  // Paragraph mode: split by line breaks and skip blank separator lines so
  // single-newline and double-newline novel manuscripts compare cleanly.
  const out = [];
  for (const raw of normalized.split('\n')) {
    if (raw.trim() !== '') out.push(raw);
  }
  return out;
}

function lcsDiffSlice(a, b) {
  const m = a.length;
  const n = b.length;
  const cols = n + 1;
  const dp = new Int32Array((m + 1) * cols);

  for (let i = m - 1; i >= 0; i--) {
    const ai = a[i];
    const rowOff = i * cols;
    const nextOff = (i + 1) * cols;
    for (let j = n - 1; j >= 0; j--) {
      if (ai === b[j]) {
        dp[rowOff + j] = dp[nextOff + j + 1] + 1;
      } else {
        const down = dp[nextOff + j];
        const right = dp[rowOff + j + 1];
        dp[rowOff + j] = down >= right ? down : right;
      }
    }
  }

  const ops = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ type: 'equal', text: a[i] });
      i++;
      j++;
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
      ops.push({ type: 'del', text: a[i] });
      i++;
    } else {
      ops.push({ type: 'add', text: b[j] });
      j++;
    }
  }
  while (i < m) ops.push({ type: 'del', text: a[i++] });
  while (j < n) ops.push({ type: 'add', text: b[j++] });
  return ops;
}

function greedyWindowDiffSlice(a, b) {
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push({ type: 'equal', text: a[i] });
      i++;
      j++;
      continue;
    }
    let bestDi = -1;
    let bestDj = -1;
    let bestDist = Infinity;
    const maxI = Math.min(a.length, i + LOOKAHEAD_WINDOW);
    const maxJ = Math.min(b.length, j + LOOKAHEAD_WINDOW);
    for (let di = i; di < maxI; di++) {
      for (let dj = j; dj < maxJ; dj++) {
        if (a[di] === b[dj]) {
          const dist = (di - i) + (dj - j);
          if (dist < bestDist) {
            bestDist = dist;
            bestDi = di;
            bestDj = dj;
          }
          break;
        }
      }
    }
    if (bestDi < 0) {
      ops.push({ type: 'del', text: a[i++] });
      ops.push({ type: 'add', text: b[j++] });
    } else {
      while (i < bestDi) ops.push({ type: 'del', text: a[i++] });
      while (j < bestDj) ops.push({ type: 'add', text: b[j++] });
    }
  }
  while (i < a.length) ops.push({ type: 'del', text: a[i++] });
  while (j < b.length) ops.push({ type: 'add', text: b[j++] });
  return ops;
}

function buildRows(ops) {
  const rows = [];
  let idx = 0;
  while (idx < ops.length) {
    const op = ops[idx];
    if (op.type === 'equal') {
      rows.push({
        type: 'equal',
        before: { text: op.text, no: op.oldNo },
        after: { text: op.text, no: op.newNo },
      });
      idx++;
      continue;
    }
    const dels = [];
    const adds = [];
    while (idx < ops.length && ops[idx].type !== 'equal') {
      if (ops[idx].type === 'del') dels.push(ops[idx]);
      else adds.push(ops[idx]);
      idx++;
    }
    const maxLen = Math.max(dels.length, adds.length);
    for (let k = 0; k < maxLen; k++) {
      const d = dels[k] || null;
      const a = adds[k] || null;
      if (d && a) {
        rows.push({
          type: 'change',
          before: { text: d.text, no: d.oldNo },
          after: { text: a.text, no: a.newNo },
        });
      } else if (d) {
        rows.push({
          type: 'del',
          before: { text: d.text, no: d.oldNo },
          after: null,
        });
      } else if (a) {
        rows.push({
          type: 'add',
          before: null,
          after: { text: a.text, no: a.newNo },
        });
      }
    }
  }
  return rows;
}

export function computeDiff(before, after, { mode = 'paragraph' } = {}) {
  const diffMode = mode === 'line' ? 'line' : 'paragraph';
  const a = splitDiffUnits(before, diffMode);
  const b = splitDiffUnits(after, diffMode);

  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);

  let midOps;
  if (aMid.length === 0) {
    midOps = bMid.map(text => ({ type: 'add', text }));
  } else if (bMid.length === 0) {
    midOps = aMid.map(text => ({ type: 'del', text }));
  } else if (aMid.length * bMid.length <= MAX_DP_CELLS) {
    midOps = lcsDiffSlice(aMid, bMid);
  } else {
    midOps = greedyWindowDiffSlice(aMid, bMid);
  }

  const ops = [];
  let oldNo = 1;
  let newNo = 1;
  let added = 0;
  let deleted = 0;
  let equal = 0;

  for (let i = 0; i < prefix; i++) {
    ops.push({ type: 'equal', text: a[i], oldNo: oldNo++, newNo: newNo++ });
    equal++;
  }
  for (const op of midOps) {
    if (op.type === 'equal') {
      ops.push({ type: 'equal', text: op.text, oldNo: oldNo++, newNo: newNo++ });
      equal++;
    } else if (op.type === 'del') {
      ops.push({ type: 'del', text: op.text, oldNo: oldNo++, newNo: null });
      deleted++;
    } else {
      ops.push({ type: 'add', text: op.text, oldNo: null, newNo: newNo++ });
      added++;
    }
  }
  for (let i = a.length - suffix; i < a.length; i++) {
    ops.push({ type: 'equal', text: a[i], oldNo: oldNo++, newNo: newNo++ });
    equal++;
  }

  const rows = buildRows(ops);
  const beforeWords = countWords(before);
  const afterWords = countWords(after);
  const changed = rows.filter(r => r.type === 'change').length;

  return {
    mode: diffMode,
    ops,
    rows,
    hasChanges: added > 0 || deleted > 0,
    stats: {
      added,
      deleted,
      equal,
      changed,
      totalBefore: a.length,
      totalAfter: b.length,
      beforeWords,
      afterWords,
      deltaWords: afterWords - beforeWords,
    },
  };
}

function appendHighlightedText(container, text, peerText, kind) {
  const s = String(text || '');
  if (!peerText || s.length > 2000 || peerText.length > 2000) {
    container.appendChild(document.createTextNode(s));
    return;
  }
  const a = Array.from(s);
  const b = Array.from(peerText);
  const minLen = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
    suffix++;
  }
  const shared = prefix + suffix;
  const midStart = prefix;
  const midEnd = a.length - suffix;
  if (shared === 0 || shared < minLen * 0.15 || midEnd <= midStart) {
    container.appendChild(document.createTextNode(s));
    return;
  }
  if (midStart > 0) {
    container.appendChild(document.createTextNode(a.slice(0, midStart).join('')));
  }
  const mark = document.createElement('mark');
  mark.className = 'diff-inline-mark ' + (kind === 'del' ? 'is-del' : 'is-add');
  mark.textContent = a.slice(midStart, midEnd).join('');
  container.appendChild(mark);
  if (midEnd < a.length) {
    container.appendChild(document.createTextNode(a.slice(midEnd).join('')));
  }
}

function partitionVisible(items, isEqualFn, onlyChanges, contextLines) {
  if (!onlyChanges) return items.map(item => ({ kind: 'item', item }));
  const keep = new Uint8Array(items.length);
  for (let i = 0; i < items.length; i++) {
    if (!isEqualFn(items[i])) {
      const from = Math.max(0, i - contextLines);
      const to = Math.min(items.length - 1, i + contextLines);
      for (let k = from; k <= to; k++) keep[k] = 1;
    }
  }
  const segments = [];
  let i = 0;
  while (i < items.length) {
    if (keep[i]) {
      segments.push({ kind: 'item', item: items[i] });
      i++;
      continue;
    }
    const start = i;
    while (i < items.length && !keep[i]) i++;
    const hidden = items.slice(start, i);
    if (hidden.length === 1) {
      segments.push({ kind: 'item', item: hidden[0] });
    } else {
      segments.push({ kind: 'fold', items: hidden });
    }
  }
  return segments;
}

export function renderDiffView(before, after, options = {}) {
  const el = options.el || defaultEl;
  const unitName = m => (m === 'line' ? '行' : '段');
  const state = {
    mode: options.mode === 'line' ? 'line' : 'paragraph',
    layout: options.layout === 'split' ? 'split' : 'inline',
    onlyChanges: Boolean(options.onlyChanges),
    contextLines: Number.isInteger(options.contextLines) ? Math.max(0, options.contextLines) : 1,
  };
  const beforeLabel = options.beforeLabel || '原稿';
  const afterLabel = options.afterLabel || '候选';
  const showToolbar = options.showToolbar !== false;
  const onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null;

  const root = el('div', { class: 'diff-view' });
  const toolbar = el('div', { class: 'diff-toolbar' });
  const body = el('div', { class: 'diff-body' });
  if (showToolbar) root.append(toolbar);
  root.append(body);

  function notifyState() {
    if (onStateChange) onStateChange({ ...state });
  }

  function renderInlineRow(row) {
    const frag = document.createDocumentFragment();
    if (row.type === 'equal') {
      const node = el('div', { class: 'diff-block is-equal' }, [
        el('span', { class: 'diff-gutter', text: `${row.before.no}` }),
        el('span', { class: 'diff-sign', text: ' ' }),
        el('div', { class: 'diff-text', text: row.before.text || ' ' }),
      ]);
      frag.appendChild(node);
      return frag;
    }
    if (row.before) {
      const textEl = el('div', { class: 'diff-text' });
      appendHighlightedText(textEl, row.before.text || ' ', row.after?.text, 'del');
      frag.appendChild(el('div', { class: 'diff-block is-del' }, [
        el('span', { class: 'diff-gutter', text: `${row.before.no}` }),
        el('span', { class: 'diff-sign', text: '−' }),
        textEl,
      ]));
    }
    if (row.after) {
      const textEl = el('div', { class: 'diff-text' });
      appendHighlightedText(textEl, row.after.text || ' ', row.before?.text, 'add');
      frag.appendChild(el('div', { class: 'diff-block is-add' }, [
        el('span', { class: 'diff-gutter', text: `${row.after.no}` }),
        el('span', { class: 'diff-sign', text: '+' }),
        textEl,
      ]));
    }
    return frag;
  }

  function renderSplitRow(row) {
    const leftCell = el('div', {
      class: 'diff-split-cell ' + (row.before ? (row.type === 'equal' ? 'is-equal' : 'is-del') : 'is-empty'),
    });
    if (row.before) {
      const textEl = el('div', { class: 'diff-text' });
      if (row.type === 'change') appendHighlightedText(textEl, row.before.text || ' ', row.after?.text, 'del');
      else textEl.textContent = row.before.text || ' ';
      leftCell.append(
        el('span', { class: 'diff-gutter', text: `${row.before.no}` }),
        textEl,
      );
    }

    const rightCell = el('div', {
      class: 'diff-split-cell ' + (row.after ? (row.type === 'equal' ? 'is-equal' : 'is-add') : 'is-empty'),
    });
    if (row.after) {
      const textEl = el('div', { class: 'diff-text' });
      if (row.type === 'change') appendHighlightedText(textEl, row.after.text || ' ', row.before?.text, 'add');
      else textEl.textContent = row.after.text || ' ';
      rightCell.append(
        el('span', { class: 'diff-gutter', text: `${row.after.no}` }),
        textEl,
      );
    }

    return el('div', { class: 'diff-split-row is-' + row.type }, [leftCell, rightCell]);
  }

  function draw() {
    const diff = computeDiff(before, after, { mode: state.mode });
    const unit = unitName(state.mode);
    const { stats } = diff;
    const deltaSign = stats.deltaWords > 0 ? `+${stats.deltaWords}` : `${stats.deltaWords}`;

    if (showToolbar) {
      const statsWrap = el('div', { class: 'diff-stats' }, [
        el('span', { class: 'diff-pill is-add', text: `+${stats.added} ${unit}` }),
        el('span', { class: 'diff-pill is-del', text: `-${stats.deleted} ${unit}` }),
        el('span', { class: 'diff-pill is-equal', text: `未变 ${stats.equal} ${unit}` }),
        el('span', {
          class: 'diff-pill is-words',
          text: `${stats.beforeWords} → ${stats.afterWords} 字 (${deltaSign})`,
        }),
      ]);

      const modeInlineBtn = el('button', {
        type: 'button',
        class: 'btn btn-sm diff-toggle-btn' + (state.layout === 'inline' ? ' active' : ''),
        text: '行内',
        onclick: () => {
          if (state.layout === 'inline') return;
          state.layout = 'inline';
          notifyState();
          draw();
        },
      });
      const modeSplitBtn = el('button', {
        type: 'button',
        class: 'btn btn-sm diff-toggle-btn' + (state.layout === 'split' ? ' active' : ''),
        text: '并排',
        onclick: () => {
          if (state.layout === 'split') return;
          state.layout = 'split';
          notifyState();
          draw();
        },
      });
      const granBtn = el('button', {
        type: 'button',
        class: 'btn btn-sm diff-toggle-btn',
        text: state.mode === 'paragraph' ? '按段对比' : '按行对比',
        title: '切换段落级 / 行级对比粒度',
        onclick: () => {
          state.mode = state.mode === 'paragraph' ? 'line' : 'paragraph';
          notifyState();
          draw();
        },
      });

      const foldCb = el('input', { type: 'checkbox' });
      foldCb.checked = state.onlyChanges;
      foldCb.onchange = () => {
        state.onlyChanges = foldCb.checked;
        notifyState();
        draw();
      };
      const foldLabel = el('label', { class: 'diff-fold-toggle' }, [foldCb, `只看变动${unit}`]);

      toolbar.replaceChildren(
        statsWrap,
        el('div', { class: 'diff-controls' }, [
          foldLabel,
          granBtn,
          el('div', { class: 'diff-layout-switch', role: 'group', 'aria-label': '对比视图' }, [
            modeInlineBtn,
            modeSplitBtn,
          ]),
        ]),
      );
    }

    body.replaceChildren();
    if (!diff.rows.length) {
      body.append(el('div', { class: 'diff-empty', text: '内容为空。' }));
      return;
    }
    if (!diff.hasChanges) {
      body.append(el('div', { class: 'diff-empty', text: `与${beforeLabel}内容完全一致，无变动。` }));
      if (state.onlyChanges) return;
    }

    const segments = partitionVisible(
      diff.rows,
      row => row.type === 'equal',
      state.onlyChanges && diff.hasChanges,
      state.contextLines,
    );

    if (state.layout === 'split') {
      const table = el('div', { class: 'diff-split' });
      table.append(el('div', { class: 'diff-split-head' }, [
        el('div', { class: 'diff-split-col-title', text: `${beforeLabel}（${stats.beforeWords} 字）` }),
        el('div', { class: 'diff-split-col-title', text: `${afterLabel}（${stats.afterWords} 字）` }),
      ]));
      const frag = document.createDocumentFragment();
      for (const seg of segments) {
        if (seg.kind === 'item') {
          frag.appendChild(renderSplitRow(seg.item));
        } else {
          const foldBtn = el('button', {
            type: 'button',
            class: 'diff-fold-bar',
            text: `⋯ 展开 ${seg.items.length} 个未变${unit} ⋯`,
            onclick: () => {
              const expanded = document.createDocumentFragment();
              for (const hiddenRow of seg.items) expanded.appendChild(renderSplitRow(hiddenRow));
              foldBtn.replaceWith(expanded);
            },
          });
          frag.appendChild(foldBtn);
        }
      }
      table.appendChild(frag);
      body.append(table);
    } else {
      const list = el('div', { class: 'diff-inline' });
      const frag = document.createDocumentFragment();
      for (const seg of segments) {
        if (seg.kind === 'item') {
          frag.appendChild(renderInlineRow(seg.item));
        } else {
          const foldBtn = el('button', {
            type: 'button',
            class: 'diff-fold-bar',
            text: `⋯ 展开 ${seg.items.length} 个未变${unit} ⋯`,
            onclick: () => {
              const expanded = document.createDocumentFragment();
              for (const hiddenRow of seg.items) expanded.appendChild(renderInlineRow(hiddenRow));
              foldBtn.replaceWith(expanded);
            },
          });
          frag.appendChild(foldBtn);
        }
      }
      list.appendChild(frag);
      body.append(list);
    }
  }

  draw();
  return root;
}
