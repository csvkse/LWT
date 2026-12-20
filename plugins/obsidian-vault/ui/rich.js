// 按需懒加载离线 Mermaid 与 KaTeX 渲染器（零外网 CDN，仅在笔记包含对应语法时才加载脚本）。

let mermaidReady = null;
let katexReady = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[data-lwt-vendor="${src}"]`);
    if (existing) {
      if (existing.dataset.loaded === '1') { resolve(); return; }
      existing.addEventListener('load', resolve, { once: true });
      existing.addEventListener('error', reject, { once: true });
      return;
    }
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.dataset.lwtVendor = src;
    s.addEventListener('load', () => { s.dataset.loaded = '1'; resolve(); }, { once: true });
    s.addEventListener('error', reject, { once: true });
    document.head.appendChild(s);
  });
}

function loadStyle(href) {
  if (document.querySelector(`link[data-lwt-vendor="${href}"]`)) return;
  const l = document.createElement('link');
  l.rel = 'stylesheet';
  l.href = href;
  l.dataset.lwtVendor = href;
  document.head.appendChild(l);
}

function ensureMermaid() {
  if (!mermaidReady) {
    mermaidReady = loadScript('./vendor/mermaid.min.js').then(() => {
      if (window.mermaid) {
        window.mermaid.initialize({
          startOnLoad: false,
          theme: 'dark',
          securityLevel: 'strict',
          fontFamily: 'Inter, PingFang SC, Microsoft YaHei, sans-serif',
        });
      }
      return window.mermaid;
    }).catch((err) => { mermaidReady = null; throw err; });
  }
  return mermaidReady;
}

function ensureKatex() {
  if (!katexReady) {
    loadStyle('./vendor/katex/katex.min.css');
    katexReady = loadScript('./vendor/katex/katex.min.js').then(() => window.katex).catch((err) => {
      katexReady = null;
      throw err;
    });
  }
  return katexReady;
}

let mermaidSeq = 0;
export async function enhanceRichContent(container) {
  if (!container) return;

  // 1. 渲染 Mermaid 围栏代码块（严格 securityLevel，失败平滑保留源码）
  const mermaidBlocks = Array.from(container.querySelectorAll('pre > code.language-mermaid'));
  if (mermaidBlocks.length > 0) {
    try {
      const mermaid = await ensureMermaid();
      if (mermaid) {
        for (const codeEl of mermaidBlocks) {
          const src = codeEl.textContent || '';
          const pre = codeEl.parentElement;
          if (!pre || !src.trim()) continue;
          try {
            const id = `lwt-mmd-${++mermaidSeq}`;
            const { svg } = await mermaid.render(id, src);
            const wrap = document.createElement('div');
            wrap.className = 'obs-mermaid-wrap';
            wrap.innerHTML = svg;
            pre.replaceWith(wrap);
          } catch (err) {
            const hint = document.createElement('div');
            hint.className = 'obs-mermaid-err text-xs muted';
            hint.textContent = `Mermaid 渲染失败: ${err?.message || '语法错误'}`;
            pre.before(hint);
          }
        }
      }
    } catch { /* keep raw code block */ }
  }

  // 2. 渲染块级 $$...$$ 与行内 $...$ KaTeX 公式（跳过 pre / code 节点）
  const textSample = container.textContent || '';
  if (!textSample.includes('$')) return;

  const hasMath = /\$\$[\s\S]+?\$\$|(?<!\\)\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\d)/.test(textSample);
  if (!hasMath) return;

  try {
    const katex = await ensureKatex();
    if (!katex) return;

    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const p = node.parentElement;
        if (!p) return NodeFilter.FILTER_REJECT;
        if (p.closest('pre, code, script, style, .katex, .obs-mermaid-wrap')) return NodeFilter.FILTER_REJECT;
        return node.nodeValue && node.nodeValue.includes('$') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      },
    });

    const targets = [];
    let cur;
    while ((cur = walker.nextNode())) targets.push(cur);

    const mathRe = /\$\$([\s\S]+?)\$\$|(?<!\\)\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\d)/g;
    for (const node of targets) {
      const txt = node.nodeValue;
      mathRe.lastIndex = 0;
      if (!mathRe.test(txt)) continue;
      mathRe.lastIndex = 0;
      const frag = document.createDocumentFragment();
      let lastIdx = 0;
      let m;
      while ((m = mathRe.exec(txt)) !== null) {
        if (m.index > lastIdx) frag.appendChild(document.createTextNode(txt.slice(lastIdx, m.index)));
        const isBlock = m[1] !== undefined;
        const expr = (isBlock ? m[1] : m[2]).trim();
        const span = document.createElement(isBlock ? 'div' : 'span');
        span.className = isBlock ? 'obs-math-block' : 'obs-math-inline';
        try {
          katex.render(expr, span, { displayMode: isBlock, throwOnError: false, trust: false });
        } catch {
          span.textContent = m[0];
        }
        frag.appendChild(span);
        lastIdx = m.index + m[0].length;
      }
      if (lastIdx < txt.length) frag.appendChild(document.createTextNode(txt.slice(lastIdx)));
      node.replaceWith(frag);
    }
  } catch { /* ignore math load failure */ }
}
