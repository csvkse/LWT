// 纯 CSV/TSV 解析核心：引号转义、CRLF、分隔符探测/手动切换、过滤搜索与 500 行截断标记。

export const MAX_CSV_PREVIEW_ROWS = 500;
export const CSV_ROW_LIMIT = MAX_CSV_PREVIEW_ROWS;

export const CSV_DELIMITER_OPTIONS = [
  { value: 'auto', label: '自动检测' },
  { value: ',', label: '逗号 CSV' },
  { value: '\t', label: '制表符 TSV' },
  { value: ';', label: '分号 CSV' },
];

/** 探测首行非空文本的分隔符：制表符多于逗号时为 TSV，否则 CSV。 */
export function detectDelimiter(text) {
  const firstLine = String(text ?? '').split(/\r?\n/).find((line) => line.trim().length > 0) || '';
  let commas = 0;
  let tabs = 0;
  let inQuotes = false;
  for (let i = 0; i < firstLine.length; i += 1) {
    const ch = firstLine[i];
    if (ch === '"') {
      if (inQuotes && firstLine[i + 1] === '"') i += 1;
      else inQuotes = !inQuotes;
    } else if (!inQuotes) {
      if (ch === ',') commas += 1;
      else if (ch === '\t') tabs += 1;
    }
  }
  return tabs > commas ? '\t' : ',';
}

/** 将 auto / tsv / tab / 显式字符统一解析为实际分隔符。 */
export function resolveDelimiter(text, delimiter = 'auto') {
  const raw = String(delimiter ?? 'auto').trim();
  const lower = raw.toLowerCase();
  if (!raw || lower === 'auto') return detectDelimiter(text);
  if (lower === 'tsv' || lower === 'tab' || raw === '\\t') return '\t';
  return raw;
}

export function delimiterLabelOf(delimiter) {
  return delimiter === '\t' ? 'TSV' : 'CSV';
}

/** 解析 CSV/TSV 文本为二维数组；未传分隔符时自动探测。 */
export function parseCsv(text, delimiter) {
  const source = String(text ?? '').replace(/^﻿/, '');
  const sep = delimiter === undefined || delimiter === null || delimiter === '' || delimiter === 'auto'
    ? detectDelimiter(source)
    : String(delimiter);
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') { field += '"'; i += 1; }
        else inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === sep) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && source[i + 1] === '\n') i += 1;
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((item) => !(item.length === 1 && item[0] === ''));
}

export function parseDelimited(text, delimiter = 'auto') {
  const sep = resolveDelimiter(text, delimiter);
  return { delimiter: sep, rows: parseCsv(text, sep) };
}

/** 按关键词（多词 AND）过滤行；空查询返回浅拷贝。 */
export function filterCsvRows(rows, query = '') {
  const list = Array.isArray(rows) ? rows : [];
  const needle = String(query ?? '').trim().toLowerCase();
  if (!needle) return list.slice();
  const terms = needle.split(/\s+/).filter(Boolean);
  return list.filter((row) => {
    const cells = Array.isArray(row)
      ? row
      : (row && typeof row === 'object' ? Object.values(row) : [row]);
    const haystack = cells.map((cell) => String(cell ?? '').toLowerCase()).join('\n');
    return terms.every((term) => haystack.includes(term));
  });
}

/** 一次构建表格预览状态：保留表头、过滤正文、最多展示 500 行并标记截断。 */
export function buildCsvPreview(text, options = {}) {
  const delimiter = resolveDelimiter(text, options.delimiter ?? 'auto');
  const rows = parseCsv(text, delimiter);
  const header = rows[0] || [];
  const allBody = rows.slice(1);
  const query = options.query ?? options.search ?? '';
  const filteredBody = filterCsvRows(allBody, query);
  const requestedLimit = Number(options.maxRows ?? options.limit);
  const rowLimit = Number.isFinite(requestedLimit) && requestedLimit > 0
    ? Math.floor(requestedLimit)
    : MAX_CSV_PREVIEW_ROWS;
  const body = filteredBody.slice(0, rowLimit);
  const totalRows = allBody.length;
  const totalCols = rows.reduce((max, row) => Math.max(max, row.length), 0);
  return {
    delimiter,
    delimiterLabel: delimiterLabelOf(delimiter),
    rows,
    header,
    body,
    allBody,
    filteredBody,
    totalRows,
    totalCols,
    matchedRows: filteredBody.length,
    rowLimit,
    truncated: filteredBody.length > rowLimit,
    sourceTruncated: totalRows > rowLimit,
  };
}

export const parseCsvPreview = buildCsvPreview;
export const parseCsvTable = buildCsvPreview;
export const summarizeCsv = buildCsvPreview;
