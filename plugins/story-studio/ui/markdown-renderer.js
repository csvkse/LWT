// MarkdownRendererContext + Strategy/Adapter Pattern.
// Default: BuiltinStreamingMarkdownStrategy (zero-dependency, XSS-safe, streaming-aware GFM).
// Optional: ExternalMarkedAdapter for future vendor marked + DOMPurify integration.

export function escapeHtml(raw) {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function sanitizeUrl(url) {
  const s = String(url || '').trim();
  if (/^(https?:|mailto:|\/|#)/i.test(s)) return s;
  return '';
}

export class BuiltinStreamingMarkdownStrategy {
  constructor() {
    this.name = 'builtin-safe-gfm';
  }

  render(raw, { streaming = false } = {}) {
    let text = String(raw || '').replace(/\r\n?/g, '\n');
    if (streaming) {
      text = this._closeUnfinishedFences(text);
    }
    return this._parseBlocks(text.split('\n'));
  }

  _closeUnfinishedFences(text) {
    const matches = text.match(/^```/gm);
    if (matches && matches.length % 2 === 1) {
      return text + '\n```';
    }
    return text;
  }

  _parseInline(raw) {
    const codeSlots = [];
    let s = escapeHtml(raw);
    // Protect inline code spans first.
    s = s.replace(/`([^`\n]+)`/g, (_, code) => {
      const idx = codeSlots.length;
      codeSlots.push(`<code>${code}</code>`);
      return `\u0000CODE${idx}\u0000`;
    });
    // Safe links [label](url)
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, href) => {
      const safe = sanitizeUrl(href.replace(/&amp;/g, '&'));
      if (!safe) return label;
      return `<a href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    });
    // Bold, italic, strikethrough
    s = s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/__(.+?)__/g, '<strong>$1</strong>');
    s = s.replace(/~~(.+?)~~/g, '<del>$1</del>');
    s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
    // Restore inline code
    s = s.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codeSlots[Number(idx)] || '');
    return s;
  }

  _parseBlocks(lines) {
    const out = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      // 1. Blank line
      if (!line.trim()) {
        i++;
        continue;
      }

      // 2. Fenced code block
      const fenceMatch = line.match(/^```([\w-]*)\s*$/);
      if (fenceMatch) {
        const lang = escapeHtml(fenceMatch[1] || '');
        const codeLines = [];
        i++;
        while (i < lines.length && !/^```\s*$/.test(lines[i])) {
          codeLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++; // consume closing fence
        const langAttr = lang ? ` data-lang="${lang}"` : '';
        out.push(`<pre class="md-pre"${langAttr}><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
        continue;
      }

      // 3. Heading (# to ####)
      const hMatch = line.match(/^(#{1,4})\s+(.+)$/);
      if (hMatch) {
        const level = Math.min(4, hMatch[1].length);
        out.push(`<h${level} class="md-h${level}">${this._parseInline(hMatch[2])}</h${level}>`);
        i++;
        continue;
      }

      // 4. Horizontal rule
      if (/^(\s*[-*_]\s*){3,}$/.test(line)) {
        out.push('<hr class="md-hr">');
        i++;
        continue;
      }

      // 5. Blockquote (> ...)
      if (/^\s*>\s?/.test(line)) {
        const qLines = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          qLines.push(lines[i].replace(/^\s*>\s?/, ''));
          i++;
        }
        out.push(`<blockquote class="md-quote">${this._parseBlocks(qLines)}</blockquote>`);
        continue;
      }

      // 6. Simple GFM Table
      if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
        const splitRow = (r) => r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
        const headers = splitRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
          rows.push(splitRow(lines[i]));
          i++;
        }
        const th = headers.map(h => `<th>${this._parseInline(h)}</th>`).join('');
        const tb = rows.map(r => `<tr>${r.map(c => `<td>${this._parseInline(c)}</td>`).join('')}</tr>`).join('');
        out.push(`<div class="md-table-wrap"><table class="md-table"><thead><tr>${th}</tr></thead><tbody>${tb}</tbody></table></div>`);
        continue;
      }

      // 7. Unordered list (- / * / +)
      if (/^\s*[-*+]\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          items.push(`<li>${this._parseInline(lines[i].replace(/^\s*[-*+]\s+/, ''))}</li>`);
          i++;
        }
        out.push(`<ul class="md-list">${items.join('')}</ul>`);
        continue;
      }

      // 8. Ordered list (1. )
      if (/^\s*\d+\.\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          items.push(`<li>${this._parseInline(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>`);
          i++;
        }
        out.push(`<ol class="md-list">${items.join('')}</ol>`);
        continue;
      }

      // 9. Paragraph (collect contiguous normal lines)
      const pLines = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^```/.test(lines[i]) &&
        !/^#{1,4}\s+/.test(lines[i]) &&
        !/^\s*>\s?/.test(lines[i]) &&
        !/^\s*[-*+]\s+/.test(lines[i]) &&
        !/^\s*\d+\.\s+/.test(lines[i]) &&
        !/^(\s*[-*_]\s*){3,}$/.test(lines[i])
      ) {
        pLines.push(this._parseInline(lines[i]));
        i++;
      }
      out.push(`<p class="md-p">${pLines.join('<br>')}</p>`);
    }

    return out.join('');
  }
}

// Adapter placeholder for external marked + DOMPurify vendor libraries.
export class ExternalMarkedAdapter {
  constructor(markedLib, domPurifyLib) {
    this.name = 'marked-dompurify';
    this.marked = markedLib;
    this.purifier = domPurifyLib;
  }

  render(raw) {
    const html = this.marked.parse(String(raw || ''));
    return this.purifier ? this.purifier.sanitize(html) : html;
  }
}

export class MarkdownRendererContext {
  constructor(strategy = new BuiltinStreamingMarkdownStrategy()) {
    this.strategy = strategy;
  }

  setStrategy(strategy) {
    if (strategy && typeof strategy.render === 'function') {
      this.strategy = strategy;
    }
  }

  render(raw, opts = {}) {
    return this.strategy.render(raw, opts);
  }

  renderStreaming(raw) {
    return this.strategy.render(raw, { streaming: true });
  }
}

export const defaultMarkdownRenderer = new MarkdownRendererContext();
