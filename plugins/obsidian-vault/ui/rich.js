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

function copyCodeText(text) {
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
  }
  return Promise.resolve(fallbackCopy(text));
}

function fallbackCopy(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); } catch { /* ignore */ }
  ta.remove();
}

function enhanceCodeBlocks(container) {
  const blocks = Array.from(container.querySelectorAll('pre > code'));
  const isNarrow = typeof window !== 'undefined' && window.innerWidth < 768;
  for (const codeEl of blocks) {
    const pre = codeEl.parentElement;
    if (!pre || pre.parentElement?.classList.contains('obs-code-card')) continue;
    if (codeEl.classList.contains('language-mermaid')) continue;
    const cls = Array.from(codeEl.classList).find((c) => c.startsWith('language-')) || '';
    const lang = cls ? decodeURIComponent(cls.slice('language-'.length)) : 'text';

    const card = document.createElement('div');
    card.className = `obs-code-card${isNarrow ? ' is-wrap' : ''}`;
    card.setAttribute('data-no-drawer-swipe', '1');

    const head = document.createElement('div');
    head.className = 'obs-code-head';
    const badge = document.createElement('span');
    badge.className = 'obs-code-lang';
    badge.textContent = lang.toUpperCase();

    const actions = document.createElement('div');
    actions.className = 'obs-code-actions';

    const wrapBtn = document.createElement('button');
    wrapBtn.type = 'button';
    wrapBtn.className = `obs-code-copy${isNarrow ? ' active' : ''}`;
    wrapBtn.textContent = isNarrow ? '换行' : '横滑';
    wrapBtn.title = '切换代码块自动换行 / 横向滚动';
    wrapBtn.addEventListener('click', () => {
      const wrapped = card.classList.toggle('is-wrap');
      wrapBtn.textContent = wrapped ? '换行' : '横滑';
      wrapBtn.classList.toggle('active', wrapped);
    });

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'obs-code-copy';
    copyBtn.textContent = '复制';
    copyBtn.addEventListener('click', async () => {
      await copyCodeText(codeEl.textContent || '');
      copyBtn.textContent = '已复制';
      copyBtn.classList.add('copied');
      setTimeout(() => { copyBtn.textContent = '复制'; copyBtn.classList.remove('copied'); }, 1500);
    });

    actions.appendChild(wrapBtn);
    actions.appendChild(copyBtn);
    head.appendChild(badge);
    head.appendChild(actions);

    pre.replaceWith(card);
    card.appendChild(head);
    card.appendChild(pre);
  }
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

  // 1b. 普通代码块增强：语言徽章 + 一键复制（兼容 HTTP 局域网无 clipboard API 环境）+ 移动端防误触抽屉
  enhanceCodeBlocks(container);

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
