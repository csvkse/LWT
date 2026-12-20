// CodeMirror 6 + Obsidian-style Live Preview 统一导出入口（含 @codemirror/merge 并发冲突对比）。
// 核心设计参考 silverbulletmd/silverbullet 与 @atomic-editor/editor：
// - 光标所在行自动展开原始 Markdown 语法，移开后通过 Decoration.replace / WidgetType 行内渲染；
// - 严格守卫 view.composing，避免中文 IME 拼音输入组合态被装饰刷新打断。

import { EditorState, RangeSetBuilder, Compartment } from '@codemirror/state';
import {
  EditorView,
  Decoration,
  ViewPlugin,
  WidgetType,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  drawSelection,
  dropCursor,
  placeholder,
} from '@codemirror/view';
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import {
  syntaxHighlighting,
  syntaxTree,
  HighlightStyle,
  indentOnInput,
  bracketMatching,
  foldGutter,
} from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { autocompletion, closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { searchKeymap, highlightSelectionMatches, openSearchPanel } from '@codemirror/search';
import { MergeView } from '@codemirror/merge';

class CheckboxWidget extends WidgetType {
  constructor(checked, pos) {
    super();
    this.checked = checked;
    this.pos = pos;
  }
  eq(other) {
    return other.checked === this.checked && other.pos === this.pos;
  }
  toDOM(view) {
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.className = 'cm-obs-checkbox';
    input.checked = this.checked;
    input.setAttribute('aria-label', this.checked ? '已完成任务' : '未完成任务');
    input.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const next = this.checked ? '[ ]' : '[x]';
      view.dispatch({ changes: { from: this.pos, to: this.pos + 3, insert: next } });
    });
    return input;
  }
  ignoreEvent() {
    return true;
  }
}

class ImageWidget extends WidgetType {
  constructor(src, alt) {
    super();
    this.src = src;
    this.alt = alt;
  }
  eq(other) {
    return other.src === this.src && other.alt === this.alt;
  }
  toDOM() {
    const wrap = document.createElement('span');
    wrap.className = 'cm-obs-embed-wrap';
    const img = document.createElement('img');
    img.src = this.src;
    img.alt = this.alt || '';
    img.loading = 'lazy';
    img.className = 'cm-obs-embed-img';
    img.addEventListener('error', () => {
      wrap.textContent = `⚠ 图片未找到: ${this.alt || ''}`;
      wrap.classList.add('cm-obs-embed-missing');
    });
    wrap.appendChild(img);
    return wrap;
  }
  ignoreEvent() {
    return false;
  }
}

class WikilinkWidget extends WidgetType {
  constructor(target, label, onOpenLink) {
    super();
    this.target = target;
    this.label = label;
    this.onOpenLink = onOpenLink;
  }
  eq(other) {
    return other.target === this.target && other.label === this.label;
  }
  toDOM() {
    const a = document.createElement('a');
    a.className = 'cm-obs-wikilink';
    a.textContent = this.label;
    a.title = `跳转到 ${this.target}`;
    a.href = '#';
    a.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (typeof this.onOpenLink === 'function') this.onOpenLink(this.target);
    });
    return a;
  }
  ignoreEvent() {
    return true;
  }
}

class FrontmatterWidget extends WidgetType {
  constructor(summary) {
    super();
    this.summary = summary;
  }
  eq(other) {
    return other.summary === this.summary;
  }
  toDOM() {
    const div = document.createElement('span');
    div.className = 'cm-obs-frontmatter-pill';
    div.textContent = this.summary || 'YAML 属性（点击展开编辑）';
    return div;
  }
}

function activeLineNumbers(state) {
  const lines = new Set();
  for (const r of state.selection.ranges) {
    const startLine = state.doc.lineAt(r.from).number;
    const endLine = state.doc.lineAt(r.to).number;
    for (let ln = startLine; ln <= endLine; ln++) lines.add(ln);
  }
  return lines;
}

function isSelectionInRange(state, from, to) {
  for (const r of state.selection.ranges) {
    if (r.from <= to && r.to >= from) return true;
  }
  return false;
}

function buildLivePreviewDecorations(view, opts) {
  const doc = view.state.doc;
  const activeLines = activeLineNumbers(view.state);
  const items = [];
  const push = (from, to, deco) => {
    if (from <= to && from >= 0 && to <= doc.length) items.push({ from, to, deco });
  };

  let fmEndLine = 0;

  // Frontmatter 检测（兼容 UTF-8 BOM + 仅文档首行 --- 开始）
  if (doc.lines >= 2 && doc.line(1).text.replace(/^\uFEFF+/, '').trim() === '---') {
    for (let ln = 2; ln <= Math.min(doc.lines, 120); ln++) {
      const txt = doc.line(ln).text.trim();
      if (txt === '---' || txt === '...') {
        fmEndLine = ln;
        break;
      }
    }
    if (fmEndLine > 0) {
      const fmFrom = doc.line(1).from;
      const fmTo = doc.line(fmEndLine).to;
      if (!isSelectionInRange(view.state, fmFrom, fmTo)) {
        const keyCount = Math.max(0, fmEndLine - 2);
        push(fmFrom, fmFrom, Decoration.replace({ widget: new FrontmatterWidget(`属性 · ${keyCount} 行（点击展开）`) }));
        for (let ln = 1; ln <= fmEndLine; ln++) {
          const line = doc.line(ln);
          push(line.from, line.from, Decoration.line({ class: 'cm-obs-fm-hidden-line' }));
          if (ln > 1) push(line.from, line.to, Decoration.replace({}));
        }
        push(doc.line(1).from, doc.line(1).to, Decoration.replace({ widget: new FrontmatterWidget(`YAML 属性 · ${keyCount} 行（点击编辑）`) }));
      } else {
        for (let ln = 1; ln <= fmEndLine; ln++) {
          push(doc.line(ln).from, doc.line(ln).from, Decoration.line({ class: 'cm-obs-fm-raw-line' }));
        }
      }
    }
  }

  // 使用 CM6 Lezer 语法树精准提取代码块与行内代码范围（100% CommonMark，彻底消灭视口滚动失步、嵌套围栏与多反引号误判）
  const tree = syntaxTree(view.state);
  const codeBlockRanges = [];
  const inlineCodeRanges = [];
  const codeMarkRanges = [];

  for (const { from, to } of view.visibleRanges) {
    tree.iterate({
      from,
      to,
      enter(node) {
        if (node.name === 'FencedCode') {
          codeBlockRanges.push({ from: node.from, to: node.to, fenced: true });
          const startLine = doc.lineAt(node.from).number;
          const endLine = doc.lineAt(Math.max(node.from, node.to)).number;
          for (let ln = startLine; ln <= endLine; ln++) {
            const line = doc.line(ln);
            if (fmEndLine > 0 && ln <= fmEndLine) continue;
            const isFenceLine = (ln === startLine || ln === endLine) && /^\s*(?:>\s*)*(?:`{3,}|~{3,})/.test(line.text);
            push(line.from, line.from, Decoration.line({ class: isFenceLine ? 'cm-obs-code-fence' : 'cm-obs-code-line' }));
          }
          return false;
        }
        if (node.name === 'CodeBlock') {
          codeBlockRanges.push({ from: node.from, to: node.to, fenced: false });
          const startLine = doc.lineAt(node.from).number;
          const endLine = doc.lineAt(Math.max(node.from, node.to)).number;
          for (let ln = startLine; ln <= endLine; ln++) {
            const line = doc.line(ln);
            if (fmEndLine > 0 && ln <= fmEndLine) continue;
            push(line.from, line.from, Decoration.line({ class: 'cm-obs-code-line' }));
          }
          return false;
        }
        if (node.name === 'InlineCode') {
          inlineCodeRanges.push([node.from, node.to]);
          push(node.from, node.to, Decoration.mark({ class: 'cm-obs-inline-code' }));
          if (!isSelectionInRange(view.state, node.from, node.to)) {
            let child = node.node.firstChild;
            while (child) {
              if (child.name === 'CodeMark') {
                codeMarkRanges.push([child.from, child.to]);
              }
              child = child.nextSibling;
            }
          }
          return false;
        }
      },
    });
  }
  for (const [mf, mt] of codeMarkRanges) {
    push(mf, mt, Decoration.replace({}));
  }

  const inCodeBlockLine = (line) => codeBlockRanges.some((r) => line.from >= r.from && line.from <= r.to);

  for (const { from, to } of view.visibleRanges) {
    let pos = from;
    while (pos <= to) {
      const line = doc.lineAt(pos);
      const ln = line.number;
      pos = line.to + 1;

      if (fmEndLine > 0 && ln <= fmEndLine) continue;
      if (inCodeBlockLine(line)) continue;

      const text = line.text;
      const trimmed = text.trim();
      const isActive = activeLines.has(ln);

      // 标题 (# ~ ######)
      const hMatch = /^(#{1,6})(\s+)(.*)$/.exec(text);
      if (hMatch) {
        const level = hMatch[1].length;
        push(line.from, line.from, Decoration.line({ class: `cm-obs-h cm-obs-h${level}` }));
        if (!isActive) {
          push(line.from, line.from + hMatch[1].length + hMatch[2].length, Decoration.replace({}));
        } else {
          push(line.from, line.from + hMatch[1].length, Decoration.mark({ class: 'cm-obs-syntax' }));
        }
      }

      // 分隔线
      if (!isActive && /^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
        push(line.from, line.from, Decoration.line({ class: 'cm-obs-hr-line' }));
        push(line.from, line.to, Decoration.replace({}));
        continue;
      }

      // Callout 头 (> [!NOTE] Title)
      const cMatch = /^(\s*>\s*)\[!([A-Za-z-]+)\]([+-]?)\s*(.*)$/.exec(text);
      if (cMatch) {
        const kind = cMatch[2].toLowerCase();
        push(line.from, line.from, Decoration.line({ class: `cm-obs-callout cm-obs-callout-${kind}` }));
        if (!isActive) {
          push(line.from, line.from + cMatch[1].length, Decoration.replace({}));
        }
      } else if (/^\s*>/.test(text)) {
        push(line.from, line.from, Decoration.line({ class: 'cm-obs-quote' }));
      }

      // 任务列表复选框 (- [ ] / - [x])
      const tMatch = /^(\s*)(?:[-*+]|\d+\.)\s+(\[[ xX]\])/.exec(text);
      if (tMatch) {
        const prefixLen = tMatch[0].length - 3;
        const boxStart = line.from + prefixLen;
        const checked = tMatch[2].toLowerCase() === '[x]';
        if (checked) push(line.from, line.from, Decoration.line({ class: 'cm-obs-task-done' }));
        if (!isActive) {
          push(line.from + tMatch[1].length, boxStart + 3, Decoration.replace({ widget: new CheckboxWidget(checked, boxStart) }));
        } else {
          push(boxStart, boxStart + 3, Decoration.replace({ widget: new CheckboxWidget(checked, boxStart) }));
        }
      }

      // 行内元素（自动跳过 Lezer InlineCode 范围，彻底避免行内代码里的 #tag / [[link]] / **bold** 被误渲染）
      const inlinePatterns = [
        { re: /!\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g, type: 'embed' },
        { re: /\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g, type: 'wikilink' },
        { re: /==([^=\n]+)==/g, type: 'highlight' },
        { re: /\*\*([^*\n]+)\*\*/g, type: 'bold' },
        { re: /~~([^~\n]+)~~/g, type: 'strike' },
        { re: /(?:^|[\s(])(#[A-Za-z\u4e00-\u9fa5][A-Za-z0-9_\-/\u4e00-\u9fa5]*)/g, type: 'tag' },
      ];

      const consumed = inlineCodeRanges.filter(([s, e]) => s < line.to && e > line.from);
      const overlaps = (a, b) => consumed.some(([s, e]) => a < e && b > s);

      for (const pat of inlinePatterns) {
        pat.re.lastIndex = 0;
        let m;
        while ((m = pat.re.exec(text)) !== null) {
          let mFrom = line.from + m.index;
          let mTo = mFrom + m[0].length;
          if (pat.type === 'tag') {
            const hashOffset = m[0].indexOf('#');
            mFrom += hashOffset;
          }
          if (overlaps(mFrom, mTo)) continue;
          const cursorInside = isSelectionInRange(view.state, mFrom, mTo);

          if (pat.type === 'embed') {
            consumed.push([mFrom, mTo]);
            const rawTarget = m[1].trim();
            const alt = (m[2] || rawTarget).trim();
            const isImg = /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i.test(rawTarget);
            if (!cursorInside && isImg && typeof opts.resolveAssetUrl === 'function') {
              push(mFrom, mTo, Decoration.replace({ widget: new ImageWidget(opts.resolveAssetUrl(rawTarget), alt) }));
            } else {
              push(mFrom, mTo, Decoration.mark({ class: 'cm-obs-syntax' }));
            }
          } else if (pat.type === 'wikilink') {
            consumed.push([mFrom, mTo]);
            const target = m[1].trim();
            const label = (m[2] || target).trim();
            if (!cursorInside) {
              push(mFrom, mTo, Decoration.replace({ widget: new WikilinkWidget(target, label, opts.onOpenLink) }));
            } else {
              push(mFrom, mTo, Decoration.mark({ class: 'cm-obs-wikilink-raw' }));
            }
          } else if (pat.type === 'code') {
            consumed.push([mFrom, mTo]);
            push(mFrom, mTo, Decoration.mark({ class: 'cm-obs-inline-code' }));
            if (!cursorInside) {
              push(mFrom, mFrom + 1, Decoration.replace({}));
              push(mTo - 1, mTo, Decoration.replace({}));
            }
          } else if (pat.type === 'highlight') {
            consumed.push([mFrom, mTo]);
            push(mFrom, mTo, Decoration.mark({ class: 'cm-obs-highlight' }));
            if (!cursorInside) {
              push(mFrom, mFrom + 2, Decoration.replace({}));
              push(mTo - 2, mTo, Decoration.replace({}));
            }
          } else if (pat.type === 'bold') {
            consumed.push([mFrom, mTo]);
            push(mFrom, mTo, Decoration.mark({ class: 'cm-obs-bold' }));
            if (!cursorInside) {
              push(mFrom, mFrom + 2, Decoration.replace({}));
              push(mTo - 2, mTo, Decoration.replace({}));
            }
          } else if (pat.type === 'strike') {
            consumed.push([mFrom, mTo]);
            push(mFrom, mTo, Decoration.mark({ class: 'cm-obs-strike' }));
            if (!cursorInside) {
              push(mFrom, mFrom + 2, Decoration.replace({}));
              push(mTo - 2, mTo, Decoration.replace({}));
            }
          } else if (pat.type === 'tag') {
            consumed.push([mFrom, mTo]);
            push(mFrom, mTo, Decoration.mark({ class: 'cm-obs-tag' }));
          }
        }
      }
    }
  }

  // RangeSetBuilder 要求按 from 升序、同 from 按 startSide 排序
  items.sort((a, b) => a.from - b.from || (a.deco.startSide || 0) - (b.deco.startSide || 0) || a.to - b.to);
  const builder = new RangeSetBuilder();
  let lastLineFrom = -1;
  let lastReplaceTo = -1;
  for (const item of items) {
    const isLine = item.deco.spec && item.deco.spec.class && item.from === item.to && !item.deco.spec.widget;
    if (isLine) {
      if (item.from === lastLineFrom) continue;
      lastLineFrom = item.from;
      builder.add(item.from, item.to, item.deco);
    } else if (item.deco.spec && item.deco.spec.widget) {
      if (item.from < lastReplaceTo) continue;
      builder.add(item.from, item.to, item.deco);
      lastReplaceTo = Math.max(lastReplaceTo, item.to);
    } else {
      if (item.from < lastReplaceTo && item.deco.spec && !item.deco.spec.class) continue;
      if (item.from >= 0 && item.to <= doc.length && item.from <= item.to) {
        try { builder.add(item.from, item.to, item.deco); } catch { /* ignore conflicting range */ }
      }
    }
  }
  return builder.finish();
}

export function createLivePreviewExtension(opts = {}) {
  return ViewPlugin.fromClass(
    class {
      constructor(view) {
        this.decorations = buildLivePreviewDecorations(view, opts);
      }
      update(update) {
        // 中文 IME 组合输入守卫：避免拼音候选阶段替换装饰导致吞字或光标错位
        if (update.view.composing) return;
        if (update.docChanged || update.selectionSet || update.viewportChanged) {
          this.decorations = buildLivePreviewDecorations(update.view, opts);
        }
      }
    },
    { decorations: (v) => v.decorations }
  );
}

const obsDarkHighlight = HighlightStyle.define([
  { tag: tags.heading1, color: '#7dd3fc', fontWeight: '700' },
  { tag: tags.heading2, color: '#a5b4fc', fontWeight: '700' },
  { tag: tags.heading3, color: '#6ee7b7', fontWeight: '700' },
  { tag: tags.heading4, color: '#fcd34d', fontWeight: '600' },
  { tag: tags.heading5, color: '#f9a8d4', fontWeight: '600' },
  { tag: tags.heading6, color: '#cbd5e1', fontWeight: '600' },
  { tag: tags.heading, color: '#7dd3fc', fontWeight: '700' },
  { tag: tags.strong, color: '#f0f6fc', fontWeight: '700' },
  { tag: tags.emphasis, color: '#c9d1d9', fontStyle: 'italic' },
  { tag: tags.link, color: '#58a6ff' },
  { tag: tags.url, color: '#58a6ff' },
  { tag: tags.monospace, color: '#79c0ff' },
  { tag: tags.keyword, color: '#ff7b72' },
  { tag: tags.string, color: '#a5d6ff' },
  { tag: tags.comment, color: '#8b949e', fontStyle: 'italic' },
  { tag: tags.number, color: '#79c0ff' },
  { tag: tags.quote, color: '#9ca3af', fontStyle: 'italic' },
  { tag: tags.processingInstruction, color: '#6e7681' },
]);

const obsBaseTheme = EditorView.theme({
  '&': {
    backgroundColor: 'transparent',
    color: 'var(--color-text-primary, #e6edf3)',
    fontSize: '15px',
    height: '100%',
  },
  '.cm-scroller': {
    fontFamily: 'var(--font-sans, "Inter", -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif)',
    lineHeight: '1.7',
    overflow: 'auto',
    padding: '16px 24px 80px',
  },
  '.cm-content': {
    maxWidth: '820px',
    margin: '0 auto',
    caretColor: 'var(--color-action, #38bdf8)',
  },
  '.cm-gutters': {
    backgroundColor: 'transparent',
    color: '#6e7681',
    border: 'none',
  },
  '.cm-activeLine': {
    backgroundColor: 'rgba(56, 189, 248, 0.06)',
  },
  '.cm-cursor': {
    borderLeftColor: 'var(--color-action, #38bdf8)',
  },
  '.cm-selectionBackground, ::selection': {
    backgroundColor: 'rgba(56, 189, 248, 0.25) !important',
  },
}, { dark: true });

export function createObsidianEditor({
  parent,
  doc = '',
  mode = 'live',
  readOnly = false,
  onChange,
  onSave,
  onOpenLink,
  resolveAssetUrl,
  getWikilinkCandidates,
  onCursorChange,
  onScroll,
}) {
  const modeCompartment = new Compartment();
  const readOnlyCompartment = new Compartment();

  const wikilinkSource = (context) => {
    const match = context.matchBefore(/\[\[[^\]|]*$/);
    if (!match || typeof getWikilinkCandidates !== 'function') return null;
    const query = match.text.slice(2).toLowerCase();
    const all = getWikilinkCandidates() || [];
    const options = all
      .filter((item) => !query || item.label.toLowerCase().includes(query) || item.path.toLowerCase().includes(query))
      .slice(0, 40)
      .map((item) => ({
        label: item.label,
        detail: item.folder || '',
        apply: `${item.target}]]`,
      }));
    return { from: match.from + 2, options, filter: false };
  };

  const modeExtension = (m) => (m === 'live'
    ? [createLivePreviewExtension({ onOpenLink, resolveAssetUrl })]
    : [lineNumbers(), highlightActiveLineGutter(), foldGutter()]);

  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [
        obsBaseTheme,
        syntaxHighlighting(obsDarkHighlight),
        history(),
        drawSelection(),
        dropCursor(),
        indentOnInput(),
        bracketMatching(),
        closeBrackets(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        EditorView.lineWrapping,
        placeholder('开始写作… 输入 [[ 可联想双链'),
        markdown({ base: markdownLanguage }),
        autocompletion({ override: [wikilinkSource] }),
        readOnlyCompartment.of(EditorState.readOnly.of(readOnly)),
        modeCompartment.of(modeExtension(mode)),
        keymap.of([
          { key: 'Mod-s', run: () => { if (typeof onSave === 'function') onSave(); return true; } },
          { key: 'Mod-b', run: (v) => wrapSelection(v, '**', '**') },
          { key: 'Mod-i', run: (v) => wrapSelection(v, '*', '*') },
          indentWithTab,
          ...closeBracketsKeymap,
          ...defaultKeymap,
          ...historyKeymap,
          ...searchKeymap,
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && typeof onChange === 'function') {
            onChange(update.state.doc.toString());
          }
          if ((update.selectionSet || update.docChanged) && typeof onCursorChange === 'function') {
            const head = update.state.selection.main.head;
            const ln = update.state.doc.lineAt(head);
            onCursorChange({ line: ln.number, col: head - ln.from + 1 });
          }
        }),
      ],
    }),
  });

  return {
    view,
    getValue: () => view.state.doc.toString(),
    setValue: (text) => {
      const current = view.state.doc.toString();
      if (current === text) return;
      view.dispatch({ changes: { from: 0, to: current.length, insert: text } });
    },
    setMode: (nextMode) => {
      view.dispatch({ effects: modeCompartment.reconfigure(modeExtension(nextMode)) });
    },
    setReadOnly: (flag) => {
      view.dispatch({ effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(Boolean(flag))) });
    },
    scrollToLine: (lineNo) => {
      const clamped = Math.max(1, Math.min(view.state.doc.lines, Number(lineNo) || 1));
      const line = view.state.doc.line(clamped);
      view.dispatch({
        selection: { anchor: line.from },
        effects: EditorView.scrollIntoView(line.from, { y: 'start', yMargin: 32 }),
      });
      // 短暂高亮目标行 DOM（若已渲染进视口）
      requestAnimationFrame(() => {
        try {
          const domInfo = view.domAtPos(line.from);
          const lineEl = domInfo?.node?.closest
            ? domInfo.node.closest('.cm-line')
            : domInfo?.node?.parentElement?.closest?.('.cm-line');
          if (lineEl) {
            lineEl.classList.remove('cm-obs-heading-flash');
            void lineEl.offsetWidth;
            lineEl.classList.add('cm-obs-heading-flash');
          }
        } catch { /* ignore */ }
      });
    },
    findHeadingLine: (text) => {
      const target = String(text || '').trim().toLowerCase();
      if (!target) return 0;
      for (let ln = 1; ln <= view.state.doc.lines; ln++) {
        const raw = view.state.doc.line(ln).text;
        const m = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(raw);
        if (m && m[1].trim().toLowerCase() === target) return ln;
      }
      return 0;
    },
    destroy: () => view.destroy(),
    openSearch: () => openSearchPanel(view),
    getScrollTop: () => view.scrollDOM.scrollTop,
    setScrollTop: (y) => { view.scrollDOM.scrollTop = Math.max(0, Number(y) || 0); },
    getCursor: () => {
      const head = view.state.selection.main.head;
      const ln = view.state.doc.lineAt(head);
      return { line: ln.number, col: head - ln.from + 1 };
    },
  };
}

function wrapSelection(view, prefix, suffix) {
  const { from, to } = view.state.selection.main;
  const selected = view.state.doc.sliceString(from, to);
  view.dispatch({
    changes: { from, to, insert: `${prefix}${selected}${suffix}` },
    selection: { anchor: from + prefix.length, head: to + prefix.length },
  });
  return true;
}

export function createConflictMergeView({ parent, localDoc, remoteDoc }) {
  const mv = new MergeView({
    parent,
    a: {
      doc: localDoc,
      extensions: [obsBaseTheme, syntaxHighlighting(obsDarkHighlight), markdown({ base: markdownLanguage }), EditorView.lineWrapping, EditorState.readOnly.of(true)],
    },
    b: {
      doc: remoteDoc,
      extensions: [obsBaseTheme, syntaxHighlighting(obsDarkHighlight), markdown({ base: markdownLanguage }), EditorView.lineWrapping, EditorState.readOnly.of(true)],
    },
  });
  return {
    view: mv,
    destroy: () => mv.destroy(),
  };
}

export { EditorView, EditorState, MergeView };
