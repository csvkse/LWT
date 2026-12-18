// 零外网依赖的共享安全 Markdown 渲染器：所有原始 HTML 均转义，链接/代码块走安全白名单。
// 原 assistant/AssistantMarkdown.js 迁移至此，供助手面板与文件预览共用。

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function sanitizeUrl(raw) {
  const url = String(raw ?? '').trim().replace(/[\u0000- \u007f]+/g, '');
  if (!url) return '';
  if (/^(?:javascript|vbscript|data|file):/i.test(url)) return '';
  if (/^(?:https?:\/\/|mailto:|tel:|#|\/(?!\/)|\.{1,2}\/)/i.test(url)) return url;
  return '';
}

function renderInline(input) {
  const tokens = [];
  const keep = (html) => { const id = `\u0000T${tokens.length}\u0000`; tokens.push(html); return id; };
  let text = String(input ?? '');
  text = text.replace(/`([^`\n]+)`/g, (_, code) => keep(`<code class="assistant-md-inline-code rounded bg-surface-0 px-1 py-0.5 font-mono text-xs text-fg-primary">${escapeHtml(code)}</code>`));
  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_, alt, url) => {
    const safe = sanitizeUrl(url);
    const label = escapeHtml(alt || 'image');
    if (!safe) return keep(label);
    return keep(`<a class="assistant-md-link text-action underline underline-offset-2 break-words" href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer">${label}</a>`);
  });
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_, label, url) => {
    const safe = sanitizeUrl(url);
    if (!safe) return keep(escapeHtml(label));
    return keep(`<a class="assistant-md-link text-action underline underline-offset-2 break-words" href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`);
  });
  text = escapeHtml(text);
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
  text = text.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  text = text.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  return text.replace(/\u0000T(\d+)\u0000/g, (_, index) => tokens[Number(index)] ?? '');
}

function splitTableRow(line) {
  let text = line.trim();
  if (text.startsWith('|')) text = text.slice(1);
  if (text.endsWith('|')) text = text.slice(0, -1);
  return text.split('|').map((cell) => cell.trim());
}

function isTableSeparator(line) {
  return /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(String(line || ''));
}

function isTableStart(lines, index) {
  return index + 1 < lines.length && lines[index].includes('|') && isTableSeparator(lines[index + 1]);
}

function renderCodeBlock(language, code) {
  const safeLang = /^[A-Za-z0-9_+-]{1,24}$/.test(language) ? language : 'code';
  return [
    '<div class="assistant-code-block assistant-md-code-block my-2 max-w-full rounded-lg border border-line-subtle bg-surface-0 overflow-hidden">',
    '<div class="assistant-code-head flex items-center justify-between gap-2 px-2.5 py-1.5 border-b border-line-subtle bg-surface-1 text-xs text-fg-muted">',
    `<span class="assistant-code-lang font-mono">${escapeHtml(safeLang)}</span>`,
    '<button type="button" class="assistant-code-copy text-xs text-action hover:underline" data-copy-code="true" aria-label="复制代码">复制</button>',
    '</div>',
    `<pre class="output-block assistant-code-pre max-w-full overflow-x-auto text-xs"><code class="language-${safeLang}">${escapeHtml(code)}</code></pre>`,
    '</div>',
  ].join('');
}

function isBlockStart(lines, index) {
  const line = lines[index] ?? '';
  return /^\s{0,3}```/.test(line)
    || /^\s{0,3}#{1,6}\s+/.test(line)
    || /^\s{0,3}>\s?/.test(line)
    || /^\s*(?:[-*+]|\d+\.)\s+/.test(line)
    || /^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)
    || isTableStart(lines, index);
}

export function renderMarkdown(markdown) {
  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^\s{0,3}```/.test(line)) {
      const language = line.trim().slice(3).trim().split(/\s+/)[0] || '';
      const codeLines = [];
      i += 1;
      while (i < lines.length && !/^\s{0,3}```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      out.push(renderCodeBlock(language, codeLines.join('\n')));
      continue;
    }
    if (/^\s*$/.test(line)) { i += 1; continue; }
    const heading = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      const headingClass = level <= 2
        ? 'mt-2 mb-1.5 first:mt-0 text-sm font-semibold leading-snug text-fg-primary'
        : (level <= 4 ? 'mt-2 mb-1 first:mt-0 text-xs font-semibold leading-snug text-fg-primary' : 'mt-1.5 mb-1 first:mt-0 text-xs font-semibold text-fg-secondary');
      out.push(`<h${level} class="assistant-md-heading ${headingClass}">${renderInline(heading[2])}</h${level}>`);
      i += 1;
      continue;
    }
    if (/^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      out.push('<hr class="assistant-md-hr my-2 border-line-subtle" />');
      i += 1;
      continue;
    }
    if (isTableStart(lines, i)) {
      const headers = splitTableRow(lines[i]);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && !/^\s*$/.test(lines[i])) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const headHtml = headers.map((cell) => `<th class="px-2.5 py-1.5 text-left text-xs font-semibold text-fg-primary bg-surface-1 whitespace-nowrap">${renderInline(cell)}</th>`).join('');
      const bodyHtml = rows.map((row) => `<tr class="border-t border-line-subtle">${headers.map((_, index) => `<td class="px-2.5 py-1.5 text-xs text-fg-primary align-top whitespace-nowrap">${renderInline(row[index] ?? '')}</td>`).join('')}</tr>`).join('');
      out.push(`<div class="assistant-table-wrap assistant-md-table-wrap my-2 max-w-full overflow-x-auto rounded-lg border border-line-subtle"><table class="assistant-md-table w-max min-w-full border-collapse text-xs"><thead><tr>${headHtml}</tr></thead><tbody>${bodyHtml}</tbody></table></div>`);
      continue;
    }
    if (/^\s{0,3}>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s{0,3}>\s?/, ''));
        i += 1;
      }
      out.push(`<blockquote class="assistant-md-quote my-2 border-l-2 border-line-strong pl-3 text-fg-secondary">${renderMarkdown(quoteLines.join('\n'))}</blockquote>`);
      continue;
    }
    if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) {
      const ordered = /^\s*\d+\.\s+/.test(line);
      const items = [];
      while (i < lines.length && /^\s*(?:[-*+]|\d+\.)\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*(?:[-*+]|\d+\.)\s+/, ''));
        i += 1;
      }
      const listHtml = items.map((item) => `<li>${renderInline(item).replace(/\n/g, '<br>')}</li>`).join('');
      out.push(ordered ? `<ol class="assistant-md-list my-1.5 pl-4 list-decimal space-y-1 text-fg-primary">${listHtml}</ol>` : `<ul class="assistant-md-list my-1.5 pl-4 list-disc space-y-1 text-fg-primary">${listHtml}</ul>`);
      continue;
    }
    const paragraph = [];
    while (i < lines.length && !/^\s*$/.test(lines[i]) && (paragraph.length === 0 || !isBlockStart(lines, i))) {
      paragraph.push(lines[i]);
      i += 1;
    }
    out.push(`<p class="assistant-md-paragraph my-1.5 leading-relaxed first:mt-0 last:mb-0 text-fg-primary break-words">${renderInline(paragraph.join('\n')).replace(/\n/g, '<br>')}</p>`);
  }
  return out.filter(Boolean).join('\n');
}

export async function copyToClipboard(text) {
  const value = String(text ?? '');
  if (!value) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch { /* fall through to legacy copy */ }
  try {
    if (typeof document === 'undefined') return false;
    const area = document.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const copied = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
    area.remove();
    return Boolean(copied);
  } catch {
    return false;
  }
}
