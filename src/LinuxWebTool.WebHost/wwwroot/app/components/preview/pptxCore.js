// 纯 OOXML PPTX 解析核心：无 Vue 依赖，支持注入 parseXml，供演示文稿预览与单测复用。

const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const DEFAULT_ASPECT_RATIO = 16 / 9;
const PRESENTATION_PATH = 'ppt/presentation.xml';

function defaultParseXml(xml) {
  if (typeof DOMParser === 'undefined') throw new Error('DOMParser 不可用');
  return new DOMParser().parseFromString(xml, 'application/xml');
}

function localNameOf(node) {
  const raw = node && (node.localName || node.nodeName || node.tagName);
  if (!raw) return '';
  const text = String(raw);
  const idx = text.indexOf(':');
  return idx >= 0 ? text.slice(idx + 1) : text;
}

function childNodesOf(node) {
  if (!node) return [];
  const list = node.childNodes && node.childNodes.length ? node.childNodes : node.children;
  if (!list) return [];
  return Array.isArray(list) ? list : Array.from(list);
}

/** 按本地名收集后代元素，兼容命名空间 DOM 与简易测试 DOM。 */
function elements(node, local) {
  if (!node) return [];
  const target = String(local);
  try {
    if (typeof node.getElementsByTagNameNS === 'function') {
      const list = node.getElementsByTagNameNS('*', target);
      if (list && list.length) return Array.from(list);
    }
  } catch { /* ignore */ }
  try {
    if (typeof node.getElementsByTagName === 'function') {
      for (const name of [target, `p:${target}`, `a:${target}`, `r:${target}`]) {
        const list = node.getElementsByTagName(name);
        if (list && list.length) return Array.from(list);
      }
    }
  } catch { /* ignore */ }
  const out = [];
  const stack = childNodesOf(node).slice().reverse();
  while (stack.length) {
    const current = stack.pop();
    if (!current) continue;
    if (localNameOf(current) === target) out.push(current);
    const children = childNodesOf(current);
    for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]);
  }
  return out;
}

function textOf(node) {
  if (!node) return '';
  if (typeof node.textContent === 'string') return node.textContent;
  let out = '';
  const walk = (current) => {
    if (!current) return;
    if (typeof current.data === 'string') { out += current.data; return; }
    if (typeof current.nodeValue === 'string' && (current.nodeName === '#text' || current.nodeType === 3)) { out += current.nodeValue; return; }
    const children = childNodesOf(current);
    for (const child of children) walk(child);
  };
  walk(node);
  return out;
}

function attributeEntries(el) {
  const attrs = el && el.attributes;
  if (!attrs) return [];
  if (Array.isArray(attrs)) return attrs;
  if (typeof attrs.length === 'number') return Array.from(attrs);
  return Object.entries(attrs).map(([name, value]) => ({ name, value }));
}

function attrExact(el, name) {
  if (!el) return '';
  try {
    if (typeof el.getAttribute === 'function') {
      const value = el.getAttribute(name);
      if (value !== null && value !== undefined && value !== '') return String(value);
    }
  } catch { /* ignore */ }
  const attrs = el.attributes;
  if (attrs && !Array.isArray(attrs) && typeof attrs.length !== 'number') {
    const value = attrs[name];
    if (value !== undefined && value !== null && value !== '') return String(value);
  }
  return '';
}

function attrOf(el, names) {
  for (const name of names) {
    const value = attrExact(el, name);
    if (value) return value;
  }
  return '';
}

/** 读取 r:* 关系属性；优先匹配带前缀或关系命名空间，避免误取普通数字 id。 */
function relAttr(el, local) {
  if (!el) return '';
  const qualified = `r:${local}`;
  const direct = attrExact(el, qualified);
  if (direct) return direct;
  try {
    if (typeof el.getAttributeNS === 'function') {
      const value = el.getAttributeNS(REL_NS, local) || el.getAttributeNS('*', local);
      if (value) return String(value);
    }
  } catch { /* ignore */ }
  let plain = '';
  for (const attr of attributeEntries(el)) {
    if (!attr) continue;
    const name = String(attr.name || attr.nodeName || '');
    const value = attr.value ?? attr.nodeValue ?? '';
    if (value === '' || value === null || value === undefined) continue;
    if (name === qualified || name.endsWith(`:${local}`)) return String(value);
    if (name === local) plain = String(value);
  }
  return plain;
}

function normalizePath(value) {
  const parts = String(value || '').replace(/\\/g, '/').split('/');
  const out = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

function resolveZipPath(baseDir, target) {
  const raw = String(target || '').trim();
  if (!raw || /^[a-z][a-z0-9+.-]*:/i.test(raw)) return '';
  if (raw.startsWith('/')) return normalizePath(raw);
  return normalizePath(`${baseDir ? `${baseDir}/` : ''}${raw}`);
}

function dirnameOf(path) {
  const clean = normalizePath(path);
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(0, idx) : '';
}

function relsPathFor(partPath) {
  const clean = normalizePath(partPath);
  const dir = dirnameOf(clean);
  const base = clean.slice(clean.lastIndexOf('/') + 1);
  return dir ? `${dir}/_rels/${base}.rels` : `_rels/${base}.rels`;
}

async function readZipEntryText(entry) {
  if (entry === null || entry === undefined) return '';
  if (typeof entry === 'string') return entry;
  if (typeof entry.async === 'function') {
    try { return String(await entry.async('string')); } catch { return ''; }
  }
  if (typeof entry === 'object' && typeof entry.content === 'string') return entry.content;
  return '';
}

async function readZipText(zip, path) {
  if (!zip) return '';
  const clean = normalizePath(path);
  if (!clean) return '';
  let entry = null;
  try {
    if (typeof zip.file === 'function') {
      entry = zip.file(clean);
      if (!entry) entry = zip.file(`/${clean}`);
    } else if (zip.files && typeof zip.files === 'object') {
      entry = zip.files[clean] || zip.files[`/${clean}`] || null;
    } else if (typeof zip === 'object') {
      entry = zip[clean] ?? zip[`/${clean}`] ?? null;
    }
  } catch { return ''; }
  return readZipEntryText(entry);
}

function listZipPaths(zip) {
  if (!zip) return [];
  if (zip.files && typeof zip.files === 'object') return Object.keys(zip.files);
  if (typeof zip.keys === 'function') return Array.from(zip.keys());
  if (typeof zip === 'object') return Object.keys(zip);
  return [];
}

function parseDocument(xml, parseXml) {
  const text = String(xml || '');
  if (!text.trim()) return null;
  try {
    return parseXml(text) || null;
  } catch {
    return null;
  }
}

function parseRelationships(doc) {
  const map = new Map();
  if (!doc) return map;
  for (const rel of elements(doc, 'Relationship')) {
    const id = attrOf(rel, ['Id', 'id']);
    if (!id) continue;
    const target = attrOf(rel, ['Target', 'target']);
    const type = attrOf(rel, ['Type', 'type']);
    if (target) map.set(id, { target, type });
  }
  return map;
}

function naturalSlideCompare(left, right) {
  const numOf = (value) => {
    const match = String(value).match(/slide(\d+)\.xml$/i);
    return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
  };
  const diff = numOf(left) - numOf(right);
  return diff !== 0 ? diff : String(left).localeCompare(String(right));
}

async function resolveSlidePaths(zip, parseXml) {
  const presDoc = parseDocument(await readZipText(zip, PRESENTATION_PATH), parseXml);
  const ordered = [];
  if (presDoc) {
    const relsDoc = parseDocument(await readZipText(zip, relsPathFor(PRESENTATION_PATH)), parseXml);
    const rels = parseRelationships(relsDoc);
    for (const slideId of elements(presDoc, 'sldId')) {
      const relId = relAttr(slideId, 'id');
      const rel = rels.get(relId);
      if (!rel) continue;
      const target = resolveZipPath('ppt', rel.target);
      if (target && !ordered.includes(target)) ordered.push(target);
    }
  }
  if (ordered.length) return ordered;
  return listZipPaths(zip)
    .map((path) => normalizePath(path))
    .filter((path) => /^ppt\/slides\/slide\d+\.xml$/i.test(path))
    .sort(naturalSlideCompare);
}

function readSlideSize(presDoc) {
  const size = elements(presDoc, 'sldSz')[0];
  if (!size) return DEFAULT_ASPECT_RATIO;
  const cx = Number(attrOf(size, ['cx']));
  const cy = Number(attrOf(size, ['cy']));
  if (Number.isFinite(cx) && Number.isFinite(cy) && cx > 0 && cy > 0) return cx / cy;
  return DEFAULT_ASPECT_RATIO;
}

function paragraphsOf(container) {
  return elements(container, 'p')
    .map((paragraph) => elements(paragraph, 't').map(textOf).join('').trim())
    .filter(Boolean);
}

function tableWithRowsAlias(rows) {
  try {
    Object.defineProperty(rows, 'rows', { value: rows, enumerable: false, configurable: true });
  } catch { /* ignore */ }
  return rows;
}

function extractTables(slideDoc) {
  const tables = [];
  for (const tbl of elements(slideDoc, 'tbl')) {
    const rows = elements(tbl, 'tr').map((tr) => elements(tr, 'tc').map((tc) => {
      const paragraphs = paragraphsOf(tc);
      if (paragraphs.length) return paragraphs.join('\n');
      return elements(tc, 't').map(textOf).join('').trim();
    }));
    if (rows.length) tables.push(tableWithRowsAlias(rows));
  }
  return tables;
}

function extractTextContent(slideDoc) {
  const shapes = elements(slideDoc, 'sp');
  let title = '';
  let titleShape = null;
  for (const shape of shapes) {
    const placeholder = elements(shape, 'ph')[0];
    const type = placeholder ? attrOf(placeholder, ['type']).toLowerCase() : '';
    if (type !== 'title' && type !== 'ctrTitle') continue;
    const candidate = paragraphsOf(shape).join(' ').trim();
    if (candidate) {
      title = candidate;
      titleShape = shape;
      break;
    }
  }
  const paragraphs = [];
  for (const shape of shapes) {
    if (shape === titleShape) continue;
    for (const paragraph of paragraphsOf(shape)) {
      if (paragraph) paragraphs.push(paragraph);
    }
  }
  if (!title && paragraphs.length) title = paragraphs.shift();
  return { title, paragraphs };
}

function extractImageEntries(slideDoc, rels, slidePath) {
  const slideDir = dirnameOf(slidePath);
  const entries = [];
  const seen = new Set();
  for (const blip of elements(slideDoc, 'blip')) {
    const relId = relAttr(blip, 'embed') || relAttr(blip, 'link');
    if (!relId) continue;
    const rel = rels.get(relId);
    let entry = '';
    if (rel && rel.target) entry = resolveZipPath(slideDir, rel.target);
    else if (/\.(png|jpe?g|gif|bmp|webp|svg|emf|wmf|tiff?)$/i.test(relId)) entry = resolveZipPath(slideDir, relId);
    if (entry && !seen.has(entry)) {
      seen.add(entry);
      entries.push(entry);
    }
  }
  return entries;
}

async function extractNotes(zip, slidePath, rels, parseXml) {
  let notesPath = '';
  for (const rel of rels.values()) {
    if (rel.type && /notesSlide$/i.test(rel.type)) {
      notesPath = resolveZipPath(dirnameOf(slidePath), rel.target);
      if (notesPath) break;
    }
  }
  if (!notesPath) {
    for (const rel of rels.values()) {
      if (/notesSlide\d+\.xml$/i.test(rel.target || '')) {
        notesPath = resolveZipPath(dirnameOf(slidePath), rel.target);
        if (notesPath) break;
      }
    }
  }
  if (!notesPath) return '';
  const notesDoc = parseDocument(await readZipText(zip, notesPath), parseXml);
  if (!notesDoc) return '';
  return paragraphsOf(notesDoc).join('\n');
}

async function parseSlide(zip, slidePath, index, parseXml) {
  const slideDoc = parseDocument(await readZipText(zip, slidePath), parseXml);
  if (!slideDoc) {
    return { index, title: '', paragraphs: [], tables: [], imageEntries: [], notes: '' };
  }
  const relsDoc = parseDocument(await readZipText(zip, relsPathFor(slidePath)), parseXml);
  const rels = parseRelationships(relsDoc);
  const { title, paragraphs } = extractTextContent(slideDoc);
  const tables = extractTables(slideDoc);
  const imageEntries = extractImageEntries(slideDoc, rels, slidePath);
  const notes = await extractNotes(zip, slidePath, rels, parseXml);
  return { index, title, paragraphs, tables, imageEntries, notes };
}

/**
 * 解析 PPTX 压缩包为可渲染幻灯片模型。
 * @param {object} zip JSZip 实例或含 file/files 的兼容对象。
 * @param {(xml: string) => Document} [parseXml] XML 解析器，默认使用 DOMParser。
 * @returns {Promise<{ aspectRatio: number, slides: Array<object> }>}
 */
export async function parsePptxArchive(zip, parseXml = defaultParseXml) {
  const parser = typeof parseXml === 'function' ? parseXml : defaultParseXml;
  const presDoc = parseDocument(await readZipText(zip, PRESENTATION_PATH), parser);
  const aspectRatio = readSlideSize(presDoc);
  const slidePaths = await resolveSlidePaths(zip, parser);
  const slides = [];
  for (let i = 0; i < slidePaths.length; i += 1) {
    slides.push(await parseSlide(zip, slidePaths[i], i, parser));
  }
  return { aspectRatio, slides };
}
