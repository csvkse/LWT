/**
 * 终端内搜索纯函数模块：仅扫描 xterm buffer 文本，不发送任何 WS 数据。
 * 支持真实 xterm buffer（length/getLine）与测试用字符串数组/行对象数组。
 */

function readLineText(line) {
  if (line == null) return '';
  if (typeof line === 'string') return line;
  if (typeof line.translateToString === 'function') return line.translateToString(true);
  if (typeof line.text === 'string') return line.text;
  return '';
}

function resolveLines(buffer) {
  if (!buffer) return [];
  if (Array.isArray(buffer)) return buffer.map(readLineText);
  const length = Number(buffer.length) || 0;
  const lines = [];
  for (let row = 0; row < length; row++) {
    const line = typeof buffer.getLine === 'function' ? buffer.getLine(row) : null;
    lines.push(readLineText(line));
  }
  return lines;
}

/**
 * 在终端 buffer 中搜索关键字，返回全部匹配项（按行、列升序）。
 * @param {object|string[]} buffer xterm buffer.active 或行文本数组
 * @param {string} query 搜索关键字
 * @param {{caseSensitive?: boolean}} [options]
 * @returns {{row: number, col: number, length: number, text: string}[]}
 */
export function findTerminalMatches(buffer, query, options = {}) {
  const needle = String(query ?? '');
  if (!needle) return [];
  const caseSensitive = options.caseSensitive === true;
  const target = caseSensitive ? needle : needle.toLowerCase();
  const lines = resolveLines(buffer);
  const matches = [];
  for (let row = 0; row < lines.length; row++) {
    const raw = lines[row] || '';
    const haystack = caseSensitive ? raw : raw.toLowerCase();
    let from = 0;
    while (from <= haystack.length - target.length) {
      const idx = haystack.indexOf(target, from);
      if (idx === -1) break;
      matches.push({ row, col: idx, length: needle.length, text: raw.slice(idx, idx + needle.length) });
      from = idx + Math.max(1, target.length);
    }
  }
  return matches;
}

/** 计算下一个/上一个匹配索引（循环）；无匹配返回 -1。 */
export function stepMatchIndex(currentIndex, total, backward = false) {
  if (!total || total <= 0) return -1;
  if (currentIndex == null || currentIndex < 0 || currentIndex >= total) return backward ? total - 1 : 0;
  return backward ? (currentIndex - 1 + total) % total : (currentIndex + 1) % total;
}

/** 选中并滚动到指定匹配项；xterm 不支持对应 API 时安全忽略。 */
export function revealTerminalMatch(term, match, rows = 24) {
  if (!term || !match) return false;
  try {
    if (typeof term.select === 'function') term.select(match.col, match.row, match.length);
    if (typeof term.scrollToLine === 'function') {
      const viewport = Math.max(1, Number(term.rows) || rows || 24);
      const target = Math.max(0, match.row - Math.floor(viewport / 2));
      term.scrollToLine(target);
    }
    return true;
  } catch {
    return false;
  }
}

/** 清除终端选中区（关闭搜索时调用）。 */
export function clearTerminalSearchSelection(term) {
  if (!term || typeof term.clearSelection !== 'function') return;
  try { term.clearSelection(); } catch { /* 终端可能已释放 */ }
}

/** 从 xterm 实例读取 buffer 并搜索。 */
export function searchTerminalBuffer(term, query, options = {}) {
  const buffer = term?.buffer?.active;
  if (!buffer) return [];
  return findTerminalMatches(buffer, query, options);
}
