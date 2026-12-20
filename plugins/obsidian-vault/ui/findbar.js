// 页内查找栏：编辑模式复用 CM6 @codemirror/search；阅读模式纯原生文本节点 <mark> 高亮与导航。

export function createFindbarController({ barEl, inputEl, countEl, prevBtn, nextBtn, closeBtn, getContainer }) {
  let marks = [];
  let idx = -1;

  function clearMarks(container) {
    if (!container) return;
    const found = container.querySelectorAll('mark.obs-find-hit');
    for (const m of found) {
      const parent = m.parentNode;
      if (parent) {
        parent.replaceChild(document.createTextNode(m.textContent || ''), m);
        parent.normalize();
      }
    }
    marks = [];
    idx = -1;
    if (countEl) countEl.textContent = '';
  }

  function highlight(query) {
    const container = getContainer();
    clearMarks(container);
    const q = String(query || '').trim();
    if (!container || !q) return;

    const lowerQ = q.toLowerCase();
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const p = node.parentElement;
        if (!p || p.closest('script, style, .obs-find-hit')) return NodeFilter.FILTER_REJECT;
        return (node.nodeValue || '').toLowerCase().includes(lowerQ)
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_SKIP;
      },
    });
    const textNodes = [];
    let cur;
    while ((cur = walker.nextNode())) textNodes.push(cur);

    for (const tn of textNodes) {
      const raw = tn.nodeValue || '';
      const low = raw.toLowerCase();
      let pos = 0;
      const frag = document.createDocumentFragment();
      while (pos < raw.length) {
        const hit = low.indexOf(lowerQ, pos);
        if (hit < 0) { frag.appendChild(document.createTextNode(raw.slice(pos))); break; }
        if (hit > pos) frag.appendChild(document.createTextNode(raw.slice(pos, hit)));
        const mk = document.createElement('mark');
        mk.className = 'obs-find-hit';
        mk.textContent = raw.slice(hit, hit + q.length);
        frag.appendChild(mk);
        marks.push(mk);
        pos = hit + q.length;
      }
      tn.replaceWith(frag);
    }

    if (marks.length) {
      idx = 0;
      focusMark();
    } else if (countEl) {
      countEl.textContent = '0/0';
    }
  }

  function focusMark() {
    marks.forEach((m, i) => m.classList.toggle('current', i === idx));
    const cur = marks[idx];
    if (cur) cur.scrollIntoView({ block: 'center', behavior: 'smooth' });
    if (countEl) countEl.textContent = marks.length ? `${idx + 1}/${marks.length}` : '0/0';
  }

  function step(delta) {
    if (!marks.length) return;
    idx = (idx + delta + marks.length) % marks.length;
    focusMark();
  }

  function open(initialQuery) {
    barEl.classList.remove('hidden');
    if (typeof initialQuery === 'string' && initialQuery.trim()) {
      inputEl.value = initialQuery.trim();
    }
    inputEl.focus();
    inputEl.select();
    if (inputEl.value) highlight(inputEl.value);
  }

  function close() {
    barEl.classList.add('hidden');
    clearMarks(getContainer());
  }

  inputEl.addEventListener('input', () => highlight(inputEl.value));
  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
    else if (e.key === 'Escape') { e.preventDefault(); close(); }
  });
  prevBtn.addEventListener('click', () => step(-1));
  nextBtn.addEventListener('click', () => step(1));
  closeBtn.addEventListener('click', close);

  return { open, close, clear: () => clearMarks(getContainer()), isOpen: () => !barEl.classList.contains('hidden') };
}
