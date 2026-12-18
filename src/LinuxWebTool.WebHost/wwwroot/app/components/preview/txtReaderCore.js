// 纯模块：TXT 小说章节识别/切片/进度导航与阅读偏好（无 Vue/DOM 依赖）。
// 章节规则借鉴 ReferenceRAG 分层策略：卷/部 → 章/节 → 特殊章节 → 中文序号 → 【...】。
export const READER_PREFS_KEY = 'lwt.reader.prefs.v1';
export const READER_PROGRESS_KEY = 'lwt.reader.progress.v1';
export const READER_MAX_CHAPTERS = 5000;
export const READER_MAX_PROGRESS = 50;
export const READER_MAX_FULL_BYTES = 4 * 1024 * 1024;
export const READER_WINDOW_MAX = 5;
export const READER_THEMES = [
  { id: 'dark', label: '暗夜' },
  { id: 'paper', label: '暖纸' },
  { id: 'ink', label: '墨黑' },
  { id: 'light', label: '柔白' },
];
export const READER_WIDTHS = [
  { id: 'narrow', label: '窄', px: 640 },
  { id: 'medium', label: '适中', px: 760 },
  { id: 'wide', label: '宽', px: 920 },
];
export const READER_PAGINATION_MODES = [
  { id: 'scroll', label: '连贯滚动' },
  { id: 'paged', label: '仿真翻页' },
];
export const READER_LINE_HEIGHTS = [1.6, 1.8, 2.0];
export const DEFAULT_READER_PREFS = Object.freeze({
  wrap: true,
  fontSize: 17,
  lineHeight: 1.8,
  theme: 'dark',
  continuous: true,
  width: 'medium',
  paginationMode: 'scroll',
});

const CN_NUM = '[零〇一二三四五六七八九十百千万两0-9０-９]+';
const VOLUME_PREFIX_RE = new RegExp(`^(?:第${CN_NUM}[卷部篇]|卷${CN_NUM}|(?:Part|Volume|Book)\\s*(?:[0-9]+|[IVXLCDM]+))`, 'i');
const CHAPTER_PREFIX_RE = new RegExp(`^(?:第${CN_NUM}[章节回]|(?:Chapter|Chap\\.?)\\s*(?:[0-9]+|[IVXLCDM]+))`, 'i');
const SPECIAL_RE = /^(?:序章|序言|序幕|楔子|引子|前言|后记|尾声|终章|番外(?:篇)?|Prologue|Epilogue|Preface|Introduction|Afterword)(?=$|[\s:：\-—·.、])/i;
const BRACKET_RE = /^【[^】\n]{1,50}】$/;
const CN_NUMERIC_RE = /^[零〇一二三四五六七八九十百千万两]{1,6}(?:[、.．\s　]+\S.{0,45})?$/;
const SENTENCE_MARK_RE = /[。；;]/;
const BAD_ENDING_RE = /[，,、：:]$/;

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

export function normalizeReaderPrefs(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const theme = READER_THEMES.some((item) => item.id === src.theme) ? src.theme : DEFAULT_READER_PREFS.theme;
  const width = READER_WIDTHS.some((item) => item.id === src.width) ? src.width : DEFAULT_READER_PREFS.width;
  const paginationMode = READER_PAGINATION_MODES.some((item) => item.id === src.paginationMode)
    ? src.paginationMode
    : DEFAULT_READER_PREFS.paginationMode;
  return {
    wrap: src.wrap !== false,
    fontSize: Math.round(clampNumber(src.fontSize, 12, 22, DEFAULT_READER_PREFS.fontSize)),
    lineHeight: Number(clampNumber(src.lineHeight, 1.4, 2.2, DEFAULT_READER_PREFS.lineHeight).toFixed(2)),
    theme,
    continuous: src.continuous !== false,
    width,
    paginationMode,
  };
}

export function loadReaderPrefs(io = {}) {
  const read = typeof io.readUiStorage === 'function' ? io.readUiStorage : null;
  return normalizeReaderPrefs(read ? read(READER_PREFS_KEY, null) : null);
}

export function saveReaderPrefs(prefs, io = {}) {
  const normalized = normalizeReaderPrefs(prefs);
  if (typeof io.writeUiStorage === 'function') io.writeUiStorage(READER_PREFS_KEY, normalized);
  return normalized;
}

export function readerProgressKey(target, path) {
  return `${target || 'container'}|${path || ''}`;
}

function normalizeProgress(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    chapterIndex: Math.max(0, Math.floor(clampNumber(raw.chapterIndex, 0, 1e9, 0))),
    scrollTop: Math.max(0, clampNumber(raw.scrollTop, 0, 1e9, 0)),
    percent: clampNumber(raw.percent, 0, 1, 0),
    updatedAt: Number(raw.updatedAt) || Date.now(),
  };
}

export function loadReaderProgress(target, path, io = {}) {
  const read = typeof io.readUiStorage === 'function' ? io.readUiStorage : null;
  const map = read ? read(READER_PROGRESS_KEY, null) : null;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return null;
  return normalizeProgress(map[readerProgressKey(target, path)]);
}

export function saveReaderProgress(target, path, progress, io = {}) {
  const entry = normalizeProgress(progress);
  if (!entry) return null;
  const key = readerProgressKey(target, path);
  const read = typeof io.readUiStorage === 'function' ? io.readUiStorage : null;
  const write = typeof io.writeUiStorage === 'function' ? io.writeUiStorage : null;
  const raw = read ? read(READER_PROGRESS_KEY, null) : null;
  const map = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
  delete map[key];
  const keys = Object.keys(map).sort((a, b) => (Number(map[a]?.updatedAt) || 0) - (Number(map[b]?.updatedAt) || 0));
  while (keys.length >= READER_MAX_PROGRESS) delete map[keys.shift()];
  map[key] = entry;
  if (write) write(READER_PROGRESS_KEY, map);
  return entry;
}

function headingLevelOf(rawLine) {
  const text = String(rawLine || '').trim().replace(/^﻿/, '');
  if (!text || text.length > 80) return 0;
  if (SENTENCE_MARK_RE.test(text) || BAD_ENDING_RE.test(text)) return 0;
  if (/(?:”|」|』)$/.test(text) && /[。！？!?]/.test(text.slice(0, -1))) return 0;
  if (text.length > 50 && /[，,!?！？]/.test(text)) return 0;
  if (BRACKET_RE.test(text)) return /[卷部篇]/.test(text) ? 1 : 2;
  if (VOLUME_PREFIX_RE.test(text)) return 1;
  const chapterMatch = text.match(CHAPTER_PREFIX_RE);
  if (chapterMatch) {
    const rawRest = text.slice(chapterMatch[0].length);
    if (rawRest && !/^[\s:：\-—·.、]/.test(rawRest)) {
      if (rawRest.length > 24 || /[，,！？!?]/.test(rawRest)) return 0;
    }
    return 2;
  }
  if (SPECIAL_RE.test(text)) return 2;
  if (CN_NUMERIC_RE.test(text) && /[\s　、.．]/.test(text)) return 2;
  return 0;
}

function chapterBodyChars(source, chapter) {
  const nl = source.indexOf('\n', chapter.start);
  if (nl < 0 || nl >= chapter.end) return 0;
  return source.slice(nl + 1, chapter.end).replace(/\s+/g, '').length;
}

function filterEmbeddedToc(source, list) {
  if (list.length < 2) return list;
  const bodies = list.map((c) => chapterBodyChars(source, c));
  const realTitles = new Set();
  let realCount = 0;
  for (let i = 0; i < list.length; i += 1) {
    if (bodies[i] > 0) { realTitles.add(list[i].title); realCount += 1; }
  }
  const hasDuplicateToc = list.some((c, i) => bodies[i] === 0 && realTitles.has(c.title));
  if (realCount < 2 && !hasDuplicateToc) return list;
  const keep = list.map(() => true);
  // 规则 1：正文为空且后文存在同名实章的条目，属内嵌目录假章
  for (let i = 0; i < list.length; i += 1) {
    if (bodies[i] === 0 && realTitles.has(list[i].title)) keep[i] = false;
  }
  // 规则 2：连续 ≥3 个（或位于书首连续 ≥2 个）空正文小节标题（level >= 2，中间无任何正文），属内嵌目录块
  let runStart = -1;
  for (let i = 0; i <= list.length; i += 1) {
    const isEmptyChapter = i < list.length && bodies[i] === 0 && list[i].level >= 2;
    if (isEmptyChapter) {
      if (runStart < 0) runStart = i;
    } else {
      if (runStart >= 0 && (i - runStart >= 3 || (runStart === 0 && i - runStart >= 2))) {
        for (let k = runStart; k < i; k += 1) keep[k] = false;
      }
      runStart = -1;
    }
  }
  const filtered = list.filter((_, i) => keep[i]);
  if (!filtered.length) return list;
  return filtered.map((c, idx) => ({
    ...c,
    index: idx,
    end: idx < filtered.length - 1 ? filtered[idx + 1].start : source.length,
  }));
}

// 扫描全文，返回章节元数据（行号 1 起）及超上限标记；无章节时章节目录为空数组，调用方平滑降级。
export function detectChapters(text) {
  const source = String(text ?? '');
  if (!source) return { chapters: [], truncated: false };
  const rawLines = source.split('\n');
  const rawChapters = [];
  let truncated = false;
  let charCursor = 0;
  for (let i = 0; i < rawLines.length; i += 1) {
    const rawLine = rawLines[i];
    const start = charCursor;
    charCursor += rawLine.length + 1;
    const level = headingLevelOf(rawLine.replace(/\r$/, ''));
    if (!level) continue;
    if (rawChapters.length >= READER_MAX_CHAPTERS) { truncated = true; break; }
    const title = rawLine.replace(/\r$/, '').trim().replace(/^﻿/, '');
    if (rawChapters.length) rawChapters[rawChapters.length - 1].end = start;
    rawChapters.push({ index: rawChapters.length, title, level, line: i + 1, start, end: source.length });
  }
  return { chapters: filterEmbeddedToc(source, rawChapters), truncated };
}

export function sliceChapter(text, chapters, index) {
  const source = String(text ?? '');
  const list = Array.isArray(chapters) ? chapters : [];
  if (!list.length) return source;
  const idx = Math.min(list.length - 1, Math.max(0, Math.floor(Number(index) || 0)));
  const chapter = list[idx];
  const start = Math.max(0, Number(chapter.start) || 0);
  const end = Number.isFinite(chapter.end) ? Math.min(source.length, chapter.end) : source.length;
  return source.slice(start, Math.max(start, end));
}

export function chapterIndexAtLine(chapters, line) {
  const list = Array.isArray(chapters) ? chapters : [];
  const target = Number(line) || 1;
  let result = 0;
  for (let i = 0; i < list.length; i += 1) {
    if ((Number(list[i].line) || 1) <= target) result = i;
    else break;
  }
  return result;
}

export function chapterNavigation(chapters, index) {
  const list = Array.isArray(chapters) ? chapters : [];
  const total = list.length;
  if (!total) return { index: -1, prev: -1, next: -1, total: 0 };
  const current = Math.min(total - 1, Math.max(0, Math.floor(Number(index) || 0)));
  return { index: current, prev: current > 0 ? current - 1 : -1, next: current < total - 1 ? current + 1 : -1, total };
}

export function computeChapterWindow(anchorIndex, endIndex, total, maxWindow = READER_WINDOW_MAX) {
  const count = Math.max(0, Math.floor(Number(total) || 0));
  if (!count) return [];
  const cap = Math.max(1, Math.floor(Number(maxWindow) || READER_WINDOW_MAX));
  const anchor = Math.min(count - 1, Math.max(0, Math.floor(Number(anchorIndex) || 0)));
  const end = Math.min(count - 1, Math.max(anchor, Math.floor(Number(endIndex) || anchor)));
  const start = Math.max(0, Math.min(anchor, end - cap + 1));
  const clampedStart = Math.max(start, end - cap + 1);
  const out = [];
  for (let i = clampedStart; i <= end; i += 1) out.push(i);
  return out;
}

export function appendNextChapterWindow(indices, total, maxWindow = READER_WINDOW_MAX) {
  const list = Array.isArray(indices) ? indices.filter((n) => Number.isInteger(n) && n >= 0) : [];
  const count = Math.max(0, Math.floor(Number(total) || 0));
  const cap = Math.max(1, Math.floor(Number(maxWindow) || READER_WINDOW_MAX));
  if (!count || !list.length) return { indices: list, appended: -1, trimmedHead: false };
  const last = list[list.length - 1];
  if (last >= count - 1) return { indices: list, appended: -1, trimmedHead: false };
  const nextIndex = last + 1;
  const merged = [...list, nextIndex];
  const trimmedHead = merged.length > cap;
  return { indices: trimmedHead ? merged.slice(merged.length - cap) : merged, appended: nextIndex, trimmedHead };
}

// 将章节文本拆为标题与正文段落：首行若为标题行则抽离为 heading，其余非空行清洗首尾全角/半角空格。
export function parseChapterBlocks(chapterText, fallbackTitle = '') {
  const rawLines = String(chapterText ?? '').split('\n');
  let heading = String(fallbackTitle ?? '').trim();
  let start = 0;
  if (rawLines.length) {
    const first = rawLines[0].replace(/\r$/, '').trim().replace(/^\ufeff/, '');
    if (headingLevelOf(first)) {
      heading = first;
      start = 1;
    }
  }
  const paragraphs = [];
  for (let i = start; i < rawLines.length; i += 1) {
    const line = rawLines[i].replace(/\r$/, '').replace(/^[\s\u3000]+|[\s\u3000]+$/g, '');
    if (line) paragraphs.push(line);
  }
  return { heading, paragraphs };
}

// 仿真翻页步进：在章内翻页，越过首页/末页时返回对应章节方向。
export function computePagedStep(currentPage, totalPages, delta) {
  const total = Math.max(0, Math.floor(Number(totalPages) || 0));
  if (!total) return { page: 0, chapterDelta: 0 };
  const current = Math.min(total - 1, Math.max(0, Math.floor(Number(currentPage) || 0)));
  const step = Math.trunc(Number(delta) || 0);
  if (!step) return { page: current, chapterDelta: 0 };
  const target = current + step;
  if (target < 0) return { page: 0, chapterDelta: -1 };
  if (target >= total) return { page: total - 1, chapterDelta: 1 };
  return { page: target, chapterDelta: 0 };
}
