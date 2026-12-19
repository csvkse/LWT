'use strict';

/**
 * Interactive preview for allowlisted proxy-browser sites.
 *
 * The Node broker owns every upstream request and every URL. The browser
 * receives only an inert, sanitized structural model (no HTML, no raw URLs,
 * no href/src/action attributes). Actions from the trusted shell reference
 * opaque server-side IDs (link/resource/form) bound to one real SessionManager
 * session; there is no blind URL fetch endpoint.
 *
 * Security invariants:
 *   - Every request and redirect hop passes EgressGuard.check (site allowlist,
 *     resource-host allowlist, DNS resolution, public/self-loop policy).
 *   - Connections are pinned to the validated DNS addresses; TLS keeps
 *     certificate validation enabled (rejectUnauthorized: true).
 *   - Only same-site navigation, configured resource hosts, bounded GET forms,
 *     bounded responses and bounded time are allowed.
 *   - No incoming client header (cookies, Authorization, X-LWT-*) is forwarded.
 *   - Untrusted HTML is tokenized and reduced to an allowlisted model; the UI
 *     renders it in an opaque sandbox without allow-same-origin.
 */

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');

const { EgressError, normalizeHost, hostMatchesPattern } = require('./egress');

const LIMITS = Object.freeze({
  htmlBytes: 1500000,
  imageBytes: 600000,
  timeoutMs: 15000,
  maxRedirects: 4,
  requestJsonBytes: 4096,
  maxFormFields: 4,
  maxHiddenFields: 12,
  maxFormFieldLen: 120,
  maxFormTotalLen: 300,
  maxUrlLen: 2048,
  maxNodes: 300,
  maxTextChars: 90000,
  maxLinks: 120,
  maxResources: 40,
  maxPreviews: 8
});

const SAFE_PAGE = /^page-[0-9]{1,5}$/;
const SAFE_LINK = /^l-[0-9]{1,4}$/;
const SAFE_RESOURCE = /^r-[0-9]{1,4}$/;
const SAFE_FORM = /^f-[0-9]{1,3}$/;
const SAFE_FIELD = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const SAFE_PAGE_ID = /^page-[0-9]{1,5}$/;
const SAFE_ACTION = /^[a-z][a-z0-9-]{0,31}$/;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const VERIFICATION_HINT_RE = /(?:captcha|verify|verification|challenge|security|seccaptcha|wappass|backurl)/i;
const USER_AGENT = 'LWT-Preview/1.0 (allowlisted read-only interactive preview)';
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function isPlainObject(value) {
  return !!value && Object.prototype.toString.call(value) === '[object Object]';
}

function safeCode(value, fallback) {
  const raw = String(value || '');
  return /^[a-z0-9_]{1,48}$/i.test(raw) ? raw : (fallback || 'preview_error');
}

function safeHostLabel(value) {
  const host = normalizeHost(value);
  return /^[a-z0-9.-]{1,253}$/.test(host) ? host : '';
}

function isVerificationPage(urlString, html) {
  try {
    const url = new URL(String(urlString || ''));
    if (/(?:^|\/)(?:captcha|verify|verification|challenge|security-check)(?:\/|$|[._-])/i.test(url.pathname)) return true;
  } catch (_) {}
  const head = String(html || '').slice(0, 6000);
  if (/<title[^>]*>[^<]*(?:安全验证|人机验证|验证码|security verification|captcha|verify you are human|just a moment)[^<]*<\/title>/i.test(head)) return true;
  if (/(?:id|class)\s*=\s*["'][^"']*(?:seccaptcha|geetest|nc_phone_captcha|verify-wrap|captcha-box)[^"']*["']/i.test(head)) return true;
  return false;
}

function blockedFormDetails(err) {
  if (!err || !err.details) return null;
  const details = err.details;
  if (details.redirectBlocked) {
    return {
      reason: details.verificationHint ? 'verification_required' : 'external_redirect_blocked',
      blockedHost: safeHostLabel(details.redirectHost || details.host)
    };
  }
  if (err.code === 'upstream_status' && [403, 429, 503].includes(details.upstreamStatus)) {
    return { reason: 'verification_required', blockedHost: safeHostLabel(details.host) };
  }
  return null;
}

function previewError(code, status, message, details) {
  return new EgressError(safeCode(code, 'preview_error'), status || 400, message || code, details);
}

/* -------------------------------------------------------------------------- */
/* Entity decoding and tolerant, allowlist-driven HTML tokenizer              */
/* -------------------------------------------------------------------------- */

const NAMED_ENTITIES = Object.freeze({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  copy: '©', reg: '®', trade: '™', deg: '°', plusmn: '±',
  middot: '·', times: '×', divide: '÷', frac12: '½',
  ndash: '–', mdash: '—', hellip: '…', lsquo: '‘', rsquo: '’',
  ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', bull: '•',
  larr: '←', rarr: '→', uarr: '↑', darr: '↓', harr: '↔',
  sect: '§', para: '¶', euro: '€', pound: '£', yen: '¥', cent: '¢'
});

function decodeEntities(value) {
  return String(value || '').replace(/&(#x[0-9a-fA-F]{1,8}|#[0-9]{1,8}|[a-zA-Z][a-zA-Z0-9]{1,31});?/g, (match, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return match;
      try { return String.fromCodePoint(code); } catch (_) { return match; }
    }
    const mapped = NAMED_ENTITIES[body.toLowerCase()];
    return mapped === undefined ? match : mapped;
  });
}

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const RAWTEXT_TAGS = new Set(['script', 'style', 'title', 'xmp', 'noembed', 'noframes', 'plaintext']);
const SKIP_SUBTREE_TAGS = new Set([
  'noscript', 'template', 'svg', 'math', 'canvas', 'video', 'audio', 'object', 'embed',
  'iframe', 'frame', 'frameset', 'select', 'option', 'optgroup', 'dialog', 'link', 'meta',
  'base', 'source', 'track'
]);

function readTag(html, lt) {
  const len = html.length;
  let j = lt + 1;
  let isEnd = false;
  if (html[j] === '/') { isEnd = true; j += 1; }
  if (j >= len || !/[a-zA-Z]/.test(html[j])) return null;
  const nameStart = j;
  while (j < len && /[a-zA-Z0-9:_-]/.test(html[j])) j += 1;
  const name = html.slice(nameStart, j).toLowerCase();
  const attrs = Object.create(null);
  let attrCount = 0;
  let selfClosing = false;
  if (isEnd) {
    const close = html.indexOf('>', j);
    return { isEnd: true, name, attrs, selfClosing: false, endIndex: close === -1 ? len : close + 1 };
  }
  while (j < len) {
    while (j < len && /\s/.test(html[j])) j += 1;
    if (j >= len) break;
    if (html[j] === '>') { j += 1; break; }
    if (html[j] === '/' && html[j + 1] === '>') { selfClosing = true; j += 2; break; }
    if (html[j] === '/') { j += 1; continue; }
    const aStart = j;
    while (j < len && !/[\s=>/]/.test(html[j])) j += 1;
    if (j === aStart) { j += 1; continue; }
    const attrName = html.slice(aStart, j).toLowerCase();
    while (j < len && /\s/.test(html[j])) j += 1;
    let value = '';
    if (html[j] === '=') {
      j += 1;
      while (j < len && /\s/.test(html[j])) j += 1;
      if (html[j] === '"' || html[j] === "'") {
        const quote = html[j];
        j += 1;
        const vStart = j;
        while (j < len && html[j] !== quote) j += 1;
        value = html.slice(vStart, j);
        if (j < len) j += 1;
      } else {
        const vStart = j;
        while (j < len && !/[\s>]/.test(html[j])) j += 1;
        value = html.slice(vStart, j);
      }
    }
    if (!(attrName in attrs) && attrCount < 64) {
      attrs[attrName] = decodeEntities(value).slice(0, 4096);
      attrCount += 1;
    }
  }
  return { isEnd: false, name, attrs, selfClosing, endIndex: j };
}

function findRawTextEnd(lowerHtml, from, tag) {
  const needle = `</${tag}`;
  let pos = lowerHtml.indexOf(needle, from);
  while (pos !== -1) {
    const after = lowerHtml[pos + needle.length];
    if (after === undefined || after === '>' || /\s|\//.test(after)) {
      const gt = lowerHtml.indexOf('>', pos + needle.length);
      return gt === -1 ? lowerHtml.length : gt + 1;
    }
    pos = lowerHtml.indexOf(needle, pos + needle.length);
  }
  return lowerHtml.length;
}

function tokenizeHtml(html) {
  const input = String(html || '');
  const lower = input.toLowerCase();
  const len = input.length;
  const root = { tag: '#document', attrs: Object.create(null), children: [] };
  const stack = [{ tag: '#document', node: root }];
  const counters = {
    scripts: 0, styleElements: 0, externalStyles: 0, framesOrObjects: 0, handlersRejected: 0
  };
  const maxElements = 15000;
  const maxDepth = 64;
  const maxStoredText = 500000;
  let elements = 0;
  let storedText = 0;
  let title = '';
  let i = 0;
  let skipState = null;

  function appendText(raw) {
    if (!raw) return;
    const parent = stack[stack.length - 1];
    if (!parent || !parent.node) return;
    const decoded = decodeEntities(raw);
    if (!decoded) return;
    if (storedText >= maxStoredText) return;
    const clipped = decoded.length > maxStoredText - storedText ? decoded.slice(0, maxStoredText - storedText) : decoded;
    storedText += clipped.length;
    parent.node.children.push(clipped);
  }

  while (i < len) {
    const lt = input.indexOf('<', i);
    if (lt === -1) {
      if (!skipState) appendText(input.slice(i));
      break;
    }
    if (lt > i && !skipState) appendText(input.slice(i, lt));

    if (input.startsWith('<!--', lt)) {
      const end = input.indexOf('-->', lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (input.startsWith('<![CDATA[', lt)) {
      const end = input.indexOf(']]>', lt + 9);
      if (!skipState && end !== -1) appendText(input.slice(lt + 9, end));
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (input[lt + 1] === '!') {
      const end = input.indexOf('>', lt + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }
    if (input[lt + 1] === '?') {
      const end = input.indexOf('>', lt + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }

    const tag = readTag(input, lt);
    if (!tag) {
      if (!skipState) appendText('<');
      i = lt + 1;
      continue;
    }

    if (skipState) {
      if (tag.isEnd && tag.name === skipState.tag) {
        skipState.depth -= 1;
        if (skipState.depth <= 0) skipState = null;
      } else if (!tag.isEnd && tag.name === skipState.tag && !tag.selfClosing && !VOID_TAGS.has(tag.name)) {
        skipState.depth += 1;
      }
      i = tag.endIndex;
      continue;
    }

    if (tag.isEnd) {
      for (let idx = stack.length - 1; idx >= 1; idx -= 1) {
        if (stack[idx].tag === tag.name) {
          stack.length = idx;
          break;
        }
      }
      i = tag.endIndex;
      continue;
    }

    const name = tag.name;
    if (name === 'script') counters.scripts += 1;
    if (name === 'style') counters.styleElements += 1;
    if (name === 'link' && /(?:^|\s)stylesheet(?:\s|$)/i.test(tag.attrs.rel || '')) counters.externalStyles += 1;
    if (name === 'iframe' || name === 'frame' || name === 'object' || name === 'embed') counters.framesOrObjects += 1;
    for (const attrName of Object.keys(tag.attrs)) {
      if (/^on/i.test(attrName) || attrName === 'style') counters.handlersRejected += 1;
    }

    if (RAWTEXT_TAGS.has(name)) {
      const end = findRawTextEnd(lower, tag.endIndex, name);
      if (name === 'title' && !title) {
        const closeAt = lower.lastIndexOf('</title', end);
        const rawEnd = closeAt >= tag.endIndex ? closeAt : end;
        title = decodeEntities(input.slice(tag.endIndex, rawEnd)).replace(/\s+/g, ' ').trim().slice(0, 160);
      }
      i = end;
      continue;
    }

    if (SKIP_SUBTREE_TAGS.has(name)) {
      if (!tag.selfClosing && !VOID_TAGS.has(name)) skipState = { tag: name, depth: 1 };
      i = tag.endIndex;
      continue;
    }

    if (name === 'textarea') {
      const end = findRawTextEnd(lower, tag.endIndex, name);
      const closeAt = lower.lastIndexOf('</textarea', end);
      const rawEnd = closeAt >= tag.endIndex ? closeAt : end;
      const parent = stack[stack.length - 1];
      if (parent && parent.node && elements < maxElements && stack.length <= maxDepth) {
        const node = { tag: 'textarea', attrs: tag.attrs, children: [decodeEntities(input.slice(tag.endIndex, rawEnd)).slice(0, 2000)] };
        parent.node.children.push(node);
        elements += 1;
      }
      i = end;
      continue;
    }

    const parent = stack[stack.length - 1];
    let node = null;
    if (parent && parent.node && elements < maxElements && stack.length <= maxDepth) {
      node = { tag: name, attrs: tag.attrs, children: [] };
      parent.node.children.push(node);
      elements += 1;
    }
    if (!VOID_TAGS.has(name) && !tag.selfClosing) {
      stack.push({ tag: name, node });
    }
    i = tag.endIndex;
  }

  return { root, title, counters, elements };
}

/* -------------------------------------------------------------------------- */
/* URL policy derived from the configured site (no hardcoded site policy)     */
/* -------------------------------------------------------------------------- */

function allowedProtocols(site) {
  try {
    return [new URL(site.entryUrl).protocol];
  } catch (_) {
    return ['https:'];
  }
}

function isAllowedPageUrl(raw, baseUrl, site) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || value.startsWith('#')) return null;
  if (value.length > LIMITS.maxUrlLen) return null;
  let url;
  try { url = new URL(value, baseUrl); } catch (_) { return null; }
  if (!allowedProtocols(site).includes(url.protocol)) return null;
  if (url.username || url.password) return null;
  if (normalizeHost(url.hostname) !== normalizeHost(site.authority)) return null;
  url.hash = '';
  return url.toString();
}

function isAllowedResourceUrl(raw, baseUrl, site) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || value.length > LIMITS.maxUrlLen) return null;
  let url;
  try { url = new URL(value, baseUrl); } catch (_) { return null; }
  if (!allowedProtocols(site).includes(url.protocol)) return null;
  if (url.username || url.password) return null;
  const host = normalizeHost(url.hostname);
  const resources = Array.isArray(site.allowedResourceHosts) ? site.allowedResourceHosts : [];
  if (!resources.some((pattern) => hostMatchesPattern(host, pattern))) return null;
  url.hash = '';
  return url.toString();
}

/* -------------------------------------------------------------------------- */
/* Sanitizing parser: DOM-ish tree -> inert structural model                  */
/* -------------------------------------------------------------------------- */

const ALLOWED_TAGS = new Set([
  'main', 'header', 'section', 'article', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'ul', 'ol', 'li',
  'table', 'thead', 'tbody', 'tr', 'th', 'td', 'strong', 'em', 'b', 'i', 'code', 'pre',
  'blockquote', 'div', 'span', 'a', 'form', 'label', 'input', 'textarea', 'button', 'img',
  'output', 'br', 'hr', 'sup', 'sub', 'figure', 'figcaption', 'dl', 'dt', 'dd'
]);
const TEXT_TAGS = new Set([
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
  'strong', 'em', 'b', 'i', 'code', 'pre', 'blockquote', 'span', 'sup', 'sub', 'figure',
  'figcaption', 'dl', 'dt', 'dd', 'output', 'label'
]);
const FLATTEN_TAGS = new Set([
  'html', 'body', 'main', 'article', 'header', 'section', 'div', 'center', 'picture',
  'bdi', 'wbr', 'mark', 'small', 'abbr', 'cite', 'q', 'u', 's', 'time', 'data', 'font'
]);
const SKIP_WALK_TAGS = new Set([
  'script', 'style', 'noscript', 'template', 'svg', 'canvas', 'video', 'audio', 'object',
  'embed', 'iframe', 'frame', 'frameset', 'nav', 'footer', 'aside', 'link', 'meta', 'base',
  'title', 'head', 'dialog', 'select', 'option', 'optgroup', 'source', 'track', 'map', 'area',
  'math', 'button', 'input', 'textarea', 'label', 'form'
]);
const CHROME_CLASS_RE = /(?:^|[\s_-])(?:mw-editsection|mw-jump-link|mw-references-wrap|mw-cite-backlink|mw-hidden-catlinks|mw-normal-catlinks|mw-indicators|printfooter|catlinks|reflist|references|navbox|navbar|navigation|sidebar|toc|toclimit|table-of-contents|footer|header|menu|breadcrumb|advert|advertisement|promo|share|social|comments?|related|popup|modal|banner|skip-link|sistersitebox|authority-control|ambox|hatnote|metadata|noprint|shortdescription|side-box|vertical-navbox)(?:$|[\s_-])/i;
const MODEL_ATTR_ALLOW = Object.freeze({
  input: new Set(['type', 'name', 'placeholder', 'maxlength', 'required', 'class']),
  textarea: new Set(['name', 'placeholder', 'maxlength', 'rows', 'class']),
  button: new Set(['type', 'class']),
  img: new Set(['resourceId', 'alt', 'width', 'height', 'class']),
  a: new Set(['class']),
  form: new Set(['class']),
  '*': new Set(['class'])
});

function cleanText(value, maxLen) {
  const text = String(value == null ? '' : value).replace(/ /g, ' ').replace(/[\t\r\n ]+/g, ' ').trim();
  return maxLen ? text.slice(0, maxLen) : text;
}

function nodeText(node, maxLen, acc) {
  const state = acc || { value: '' };
  if (!node || state.value.length >= (maxLen || 400)) return state.value;
  if (typeof node === 'string') {
    state.value += cleanText(node);
    return state.value.slice(0, maxLen || 400);
  }
  for (const child of node.children || []) {
    nodeText(child, maxLen, state);
    if (state.value.length >= (maxLen || 400)) break;
  }
  return cleanText(state.value).slice(0, maxLen || 400);
}

function findFirstElement(root, predicate) {
  const queue = [root];
  while (queue.length) {
    const node = queue.shift();
    if (!node || typeof node === 'string') continue;
    if (node.tag !== '#document' && predicate(node)) return node;
    for (const child of node.children || []) {
      if (child && typeof child === 'object') queue.push(child);
    }
  }
  return null;
}

function collectElements(root, predicate, max) {
  const out = [];
  const walk = (node) => {
    if (!node || typeof node === 'string' || out.length >= max) return;
    if (node.tag !== '#document' && predicate(node)) out.push(node);
    for (const child of node.children || []) {
      if (out.length >= max) break;
      walk(child);
    }
  };
  walk(root);
  return out;
}

function checkModelSafety(model, maps) {
  let json = '';
  try { json = JSON.stringify(model); } catch (_) { return { ok: false, reason: 'unserializable', jsonBytes: 0 }; }
  let nodesOk = true;
  let refsOk = true;
  let count = 0;
  const walk = (list, depth) => {
    if (depth > 30) { nodesOk = false; return; }
    for (const node of list || []) {
      count += 1;
      if (count > LIMITS.maxNodes + 20) { nodesOk = false; return; }
      if (!isPlainObject(node)) { nodesOk = false; return; }
      if (node.t === 'text') {
        if (typeof node.text !== 'string') nodesOk = false;
        continue;
      }
      if (node.t === 'a') {
        if (typeof node.linkId !== 'string' || !SAFE_LINK.test(node.linkId) || !maps.links.has(node.linkId)) refsOk = false;
        walk(node.children, depth + 1);
        continue;
      }
      if (node.t === 'img') {
        const attrs = node.attrs || {};
        if (typeof attrs.resourceId !== 'string' || !SAFE_RESOURCE.test(attrs.resourceId) || !maps.resources.has(attrs.resourceId)) refsOk = false;
        for (const key of Object.keys(attrs)) {
          if (!MODEL_ATTR_ALLOW.img.has(key)) nodesOk = false;
          if (key === 'alt' || key === 'class') { if (typeof attrs[key] !== 'string') nodesOk = false; }
          if (key === 'width' || key === 'height') { if (typeof attrs[key] !== 'number') nodesOk = false; }
        }
        continue;
      }
      if (node.t === 'form') {
        if (typeof node.formId !== 'string' || !SAFE_FORM.test(node.formId) || !maps.forms.has(node.formId)) refsOk = false;
        walk(node.children, depth + 1);
        continue;
      }
      if (node.t === 'el') {
        if (typeof node.tag !== 'string' || !ALLOWED_TAGS.has(node.tag)) { nodesOk = false; continue; }
        const attrs = node.attrs || {};
        const allowed = MODEL_ATTR_ALLOW[node.tag] || MODEL_ATTR_ALLOW['*'];
        for (const key of Object.keys(attrs)) {
          if (!allowed.has(key)) nodesOk = false;
          if (key === 'class' && (typeof attrs[key] !== 'string' || !/^[a-z0-9 _-]{1,60}$/.test(attrs[key]))) nodesOk = false;
          if (key === 'href' || key === 'src' || key === 'action' || key === 'style' || /^on/i.test(key)) nodesOk = false;
        }
        walk(node.children, depth + 1);
        continue;
      }
      nodesOk = false;
    }
  };
  walk(model.nodes, 0);
  return {
    ok: nodesOk && refsOk && json.length <= 260000,
    nodesOk,
    refsOk,
    urlAttrPresent: /"(?:href|src|action|style)"\s*:/.test(json),
    containsUrlPattern: /https?:\/\//i.test(json),
    jsonBytes: json.length
  };
}

function parsePreviewHtml(html, baseUrl, site, pageId, limits) {
  const limit = limits || LIMITS;
  const tokenized = tokenizeHtml(html);
  const root = tokenized.root;
  const report = {
    inputBytes: typeof html === 'string' ? html.length : 0,
    title: null,
    scripts: tokenized.counters.scripts,
    styleElements: tokenized.counters.styleElements,
    externalStyles: tokenized.counters.externalStyles,
    framesOrObjects: tokenized.counters.framesOrObjects,
    handlersRejected: tokenized.counters.handlersRejected,
    unsafeElementsSkipped: 0,
    linksAccepted: 0,
    linksRejected: 0,
    imagesAccepted: 0,
    imagesRejected: 0,
    formsAccepted: 0,
    formsRejected: 0,
    hiddenFormDefaults: 0,
    nodes: 0,
    textChars: 0,
    truncated: false,
    upstreamStylesAccepted: 0
  };
  const maps = { links: new Map(), resources: new Map(), forms: new Map(), _linkSeq: 0, _resourceSeq: 0, _formSeq: 0 };

  const h1 = findFirstElement(root, (el) => el.tag === 'h1');
  const title = cleanText(tokenized.title, 120)
    || cleanText(h1 ? nodeText(h1, 120) : '', 120)
    || 'Untitled';
  report.title = title;

  function parseForm(formEl) {
    const attrs = formEl.attrs || {};
    const method = String(attrs.method || 'get').trim().toLowerCase();
    if (method !== 'get') { report.formsRejected += 1; return null; }
    const rawAction = attrs.action !== undefined && String(attrs.action).trim() ? String(attrs.action) : baseUrl;
    const action = isAllowedPageUrl(rawAction, baseUrl, site);
    if (!action) { report.formsRejected += 1; return null; }
    const schema = {};
    const hiddenDefaults = {};
    const fieldOrder = [];
    const children = [];
    let hasSubmit = false;
    let fieldCount = 0;
    let hiddenCount = 0;
    let score = 0;
    if (/search|query|find/i.test(action)) score += 3;
    if (/search/i.test(String(attrs.role || '') + ' ' + String(attrs.class || '') + ' ' + String(attrs.id || ''))) score += 2;

    const controls = collectElements(formEl, (el) => ['input', 'textarea', 'button'].includes(el.tag), 120);
    for (const control of controls) {
      if (control === formEl) continue;
      const tag = control.tag;
      const cAttrs = control.attrs || {};
      if (tag === 'button') {
        const type = String(cAttrs.type || 'submit').trim().toLowerCase();
        if (type !== 'submit') continue;
        if (hasSubmit) continue;
        hasSubmit = true;
        const text = cleanText(nodeText(control, 40), 40) || cleanText(cAttrs['aria-label'], 40) || 'Submit';
        children.push({ t: 'el', tag: 'button', attrs: { type: 'submit' }, children: [{ t: 'text', text }] });
        continue;
      }
      const name = String(cAttrs.name || '');
      if (tag === 'input' && String(cAttrs.type || 'text').trim().toLowerCase() === 'submit') {
        if (hasSubmit) continue;
        hasSubmit = true;
        const text = cleanText(cAttrs.value || cAttrs['aria-label'] || 'Submit', 40) || 'Submit';
        children.push({ t: 'el', tag: 'button', attrs: { type: 'submit' }, children: [{ t: 'text', text }] });
        continue;
      }
      if (!SAFE_FIELD.test(name)) continue;
      if (tag === 'input') {
        const type = String(cAttrs.type || 'text').trim().toLowerCase();
        if (type === 'hidden') {
          if (hiddenCount >= limit.maxHiddenFields || Object.prototype.hasOwnProperty.call(hiddenDefaults, name)) continue;
          const value = String(cAttrs.value || '');
          if (value.length <= limit.maxFormFieldLen && !CONTROL_CHARS.test(value)) {
            hiddenDefaults[name] = value;
            hiddenCount += 1;
            fieldOrder.push({ name, hidden: true });
            report.hiddenFormDefaults += 1;
          }
          continue;
        }
        if (!['text', 'search', 'email'].includes(type)) continue;
        if (fieldCount >= limit.maxFormFields || Object.prototype.hasOwnProperty.call(schema, name)) continue;
        if (type === 'search') score += 4;
        if (/^(?:q|wd|kw|query|search|word|s|keyword|text)$/i.test(name)) score += 3;
        const max = Math.min(limit.maxFormFieldLen, Math.max(1, Number.parseInt(cAttrs.maxlength || String(limit.maxFormFieldLen), 10) || limit.maxFormFieldLen));
        const required = Object.prototype.hasOwnProperty.call(cAttrs, 'required');
        const placeholder = cleanText(cAttrs.placeholder || cAttrs['aria-label'] || '', 80);
        schema[name] = { type, max, required };
        fieldCount += 1;
        fieldOrder.push({ name, hidden: false });
        const outAttrs = { type, name, maxlength: String(max) };
        if (placeholder) outAttrs.placeholder = placeholder;
        if (required) outAttrs.required = true;
        children.push({ t: 'el', tag: 'input', attrs: outAttrs, children: [] });
      } else if (tag === 'textarea') {
        if (fieldCount >= limit.maxFormFields || Object.prototype.hasOwnProperty.call(schema, name)) continue;
        const max = Math.min(limit.maxFormFieldLen, Math.max(1, Number.parseInt(cAttrs.maxlength || String(limit.maxFormFieldLen), 10) || limit.maxFormFieldLen));
        const placeholder = cleanText(cAttrs.placeholder || cAttrs['aria-label'] || '', 80);
        schema[name] = { type: 'textarea', max, required: Object.prototype.hasOwnProperty.call(cAttrs, 'required') };
        fieldCount += 1;
        fieldOrder.push({ name, hidden: false });
        const outAttrs = { name, maxlength: String(max), rows: '2' };
        if (placeholder) outAttrs.placeholder = placeholder;
        children.push({ t: 'el', tag: 'textarea', attrs: outAttrs, children: [] });
      }
    }
    if (!hasSubmit || fieldCount === 0) {
      report.formsRejected += 1;
      return null;
    }
    return { action, schema, hiddenDefaults, fieldOrder, children, score };
  }

  // Pick the best safe GET form (prefer search forms over unrelated top forms).
  let formNode = null;
  let bestForm = null;
  const forms = collectElements(root, (el) => el.tag === 'form', 40);
  for (const formEl of forms) {
    const candidate = parseForm(formEl);
    if (!candidate) continue;
    if (!bestForm || candidate.score > bestForm.score) {
      if (bestForm) report.formsRejected += 1;
      bestForm = candidate;
    } else {
      report.formsRejected += 1;
    }
  }
  if (bestForm) {
    const formId = `f-${maps._formSeq + 1}`;
    maps._formSeq += 1;
    maps.forms.set(formId, {
      actionUrl: bestForm.action,
      method: 'get',
      schema: bestForm.schema,
      hiddenDefaults: bestForm.hiddenDefaults,
      fieldOrder: bestForm.fieldOrder
    });
    report.formsAccepted += 1;
    formNode = { t: 'form', formId, attrs: { class: 'real-form' }, children: bestForm.children };
  }

  const budget = { nodes: 0, textChars: 0 };
  function visitElement(node, out, depth) {
    if (depth > 24 || budget.nodes >= limit.maxNodes || budget.textChars >= limit.maxTextChars) { report.truncated = true; return; }
    const tag = node.tag;
    const attrs = node.attrs || {};
    if (tag === 'form') { report.unsafeElementsSkipped += 1; return; }
    if (SKIP_WALK_TAGS.has(tag)) {
      report.unsafeElementsSkipped += 1;
      return;
    }
    if (Object.prototype.hasOwnProperty.call(attrs, 'hidden') || attrs['aria-hidden'] === 'true' || attrs.role === 'navigation') {
      report.unsafeElementsSkipped += 1;
      return;
    }
    if (CHROME_CLASS_RE.test(attrs.class || '') || /^(?:toc|mw-toc)/i.test(attrs.id || '')) {
      report.unsafeElementsSkipped += 1;
      return;
    }
    if (tag === 'a') {
      const href = attrs.href;
      const target = href ? isAllowedPageUrl(href, baseUrl, site) : null;
      if (!target) {
        if (href && !href.startsWith('#')) report.linksRejected += 1;
        walkChildren(node, out, depth);
        return;
      }
      if (maps._linkSeq >= limit.maxLinks) {
        report.linksRejected += 1;
        report.truncated = true;
        walkChildren(node, out, depth);
        return;
      }
      maps._linkSeq += 1;
      const id = `l-${maps._linkSeq}`;
      const label = cleanText(nodeText(node, 120), 120);
      const parsedTarget = new URL(target);
      maps.links.set(id, {
        url: target,
        label,
        host: normalizeHost(parsedTarget.hostname),
        path: parsedTarget.pathname
      });
      report.linksAccepted += 1;
      const linkNode = { t: 'a', linkId: id, attrs: { class: 'real-link' }, children: [] };
      walkChildren(node, linkNode.children, depth);
      if (linkNode.children.length === 0 && label) linkNode.children.push({ t: 'text', text: label });
      out.push(linkNode);
      budget.nodes += 1;
      return;
    }
    if (tag === 'img') {
      const rawSrc = attrs.src;
      const target = rawSrc ? isAllowedResourceUrl(rawSrc, baseUrl, site) : null;
      if (!target || maps._resourceSeq >= limit.maxResources) {
        report.imagesRejected += 1;
        return;
      }
      maps._resourceSeq += 1;
      const id = `r-${maps._resourceSeq}`;
      const parsedTarget = new URL(target);
      maps.resources.set(id, {
        url: target,
        host: normalizeHost(parsedTarget.hostname),
        path: parsedTarget.pathname
      });
      report.imagesAccepted += 1;
      let width = Number.parseInt(attrs.width || '0', 10);
      let height = Number.parseInt(attrs.height || '0', 10);
      if (!Number.isFinite(width) || width <= 0) width = 0;
      if (!Number.isFinite(height) || height <= 0) height = 0;
      if (width > 280) {
        if (height > 0) height = Math.max(1, Math.round(height * 280 / width));
        width = 280;
      }
      const imgAttrs = { resourceId: id, alt: cleanText(attrs.alt || '', 120), class: 'real-image' };
      if (width > 0) imgAttrs.width = width;
      if (height > 0) imgAttrs.height = height;
      budget.nodes += 1;
      out.push({ t: 'img', attrs: imgAttrs });
      return;
    }
    if (tag === 'br' || tag === 'hr') {
      budget.nodes += 1;
      out.push({ t: 'el', tag, attrs: { class: tag === 'hr' ? 'real-hr' : '' }, children: [] });
      return;
    }
    if (FLATTEN_TAGS.has(tag)) {
      walkChildren(node, out, depth);
      return;
    }
    if (TEXT_TAGS.has(tag)) {
      const elNode = { t: 'el', tag, attrs: {}, children: [] };
      walkChildren(node, elNode.children, depth);
      if (elNode.children.length > 0) {
        report.nodes += 1;
        budget.nodes += 1;
        out.push(elNode);
      }
      return;
    }
    report.unsafeElementsSkipped += 1;
  }

  function walkChildren(parentEl, out, depth) {
    if (depth > 24 || budget.nodes >= limit.maxNodes || budget.textChars >= limit.maxTextChars) { report.truncated = true; return; }
    for (const child of parentEl.children || []) {
      if (budget.nodes >= limit.maxNodes || budget.textChars >= limit.maxTextChars) { report.truncated = true; return; }
      if (typeof child === 'string') {
        const text = cleanText(child, 1200);
        if (!text) continue;
        budget.textChars += text.length;
        budget.nodes += 1;
        out.push({ t: 'text', text });
        continue;
      }
      if (!child || typeof child !== 'object') continue;
      visitElement(child, out, depth + 1);
    }
  }

  const mainEl = findFirstElement(root, (el) => el.tag === 'main');
  const articleEl = mainEl ? null : findFirstElement(root, (el) => el.tag === 'article');
  const roleMainEl = (mainEl || articleEl) ? null : findFirstElement(root, (el) => (el.attrs && String(el.attrs.role || '').toLowerCase() === 'main'));
  const container = mainEl || articleEl || roleMainEl || null;
  const contentNodes = [];
  if (container) walkChildren(container, contentNodes, 0);
  else walkChildren(root, contentNodes, 0);

  const nodes = [];
  if (formNode) nodes.push(formNode);
  for (const node of contentNodes) {
    if (nodes.length >= limit.maxNodes) { report.truncated = true; break; }
    nodes.push(node);
  }
  report.nodes = Math.max(report.nodes, nodes.length);
  const model = { pageId, title, nodes };
  const safety = checkModelSafety(model, maps);
  if (!safety.ok) throw previewError('model_rejected', 502, 'sanitized model failed safety validation');
  return { model, maps, report, safety };
}

/* -------------------------------------------------------------------------- */
/* Guarded, DNS-pinned HTTP(S) requests                                      */
/* -------------------------------------------------------------------------- */

function parseCharset(contentType) {
  const match = /charset\s*=\s*["']?([^;"'\s]+)/i.exec(String(contentType || ''));
  return match ? match[1].toLowerCase() : null;
}

function detectImageMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) return 'image/png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  const head6 = buffer.slice(0, 6).toString('ascii');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif';
  if (buffer.slice(0, 4).toString('ascii') === 'RIFF' && buffer.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

// Guard check then role-specific host policy (page vs resource) for one hop.
async function validateTargetAsync(guard, rawUrl, role, site, sites) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > LIMITS.maxUrlLen) {
    throw previewError('invalid_url', 400, 'target URL is missing or too long');
  }
  const validated = await guard.check(rawUrl, { site, sites: sites || [site], egressMode: site.egressMode || 'public-only' });
  const url = validated.url;
  if (!allowedProtocols(site).includes(url.protocol)) {
    throw previewError('protocol_not_allowed', 403, 'target protocol is not approved', { host: validated.host });
  }
  if (role === 'page') {
    if (validated.host !== normalizeHost(site.authority)) {
      throw previewError('role_host_not_allowed', 403, 'target host is not approved for navigation', { host: validated.host });
    }
  } else if (role === 'resource') {
    const resources = Array.isArray(site.allowedResourceHosts) ? site.allowedResourceHosts : [];
    const hostOk = resources.some((pattern) => hostMatchesPattern(validated.host, pattern));
    if (!hostOk) {
      throw previewError('role_host_not_allowed', 403, 'target host is not approved for resources', { host: validated.host });
    }
  } else {
    throw previewError('invalid_role', 400, 'target role is invalid');
  }
  return Object.assign({}, validated, { url, host: validated.host });
}

async function resolveRedirectTarget(guard, currentUrl, location, role, site, sites) {
  if (typeof location !== 'string' || location.length === 0 || location.length > 1024) {
    throw previewError('invalid_redirect', 502, 'redirect location is invalid');
  }
  let nextUrl;
  try { nextUrl = new URL(location, currentUrl).toString(); } catch (_) {
    throw previewError('invalid_redirect', 502, 'redirect location is invalid');
  }
  return validateTargetAsync(guard, nextUrl, role, site, sites);
}

function buildPinnedRequestOptions(validated, headers, timeoutMs) {
  const entries = (validated.entries || [])
    .map((item) => ({ address: item.address, family: item.family || net.isIP(item.address) || 4 }))
    .filter((item) => net.isIP(item.address));
  if (entries.length === 0) throw previewError('dns_failed', 502, 'no validated address available');
  const isHttps = validated.url.protocol === 'https:';
  const host = validated.host;
  const options = {
    hostname: host,
    port: validated.port || (isHttps ? 443 : 80),
    path: validated.url.pathname + validated.url.search,
    method: 'GET',
    headers,
    agent: false,
    lookup: (hostname, lookupOptions, callback) => {
      if (lookupOptions && typeof lookupOptions === 'object' && lookupOptions.all) callback(null, entries);
      else callback(null, entries[0].address, entries[0].family);
    }
  };
  if (isHttps) {
    options.rejectUnauthorized = true;
    // Advertise HTTP/1.1 only: some origins reset Node's default ClientHello
    // (no ALPN) while still serving HTTP/1.1 when ALPN is negotiated.
    options.ALPNProtocols = ['http/1.1'];
    if (!net.isIP(host)) options.servername = host;
  }
  return { options, isHttps, entries, timeoutMs: timeoutMs || LIMITS.timeoutMs };
}

// Operator-configured fixed egress proxy for a site (same control consumed by
// the proxy data plane). The target URL and every redirect hop have already
// passed EgressGuard.check; TLS to the origin keeps certificate validation on.
function parseUpstreamProxy(proxyUrl) {
  if (typeof proxyUrl !== 'string' || !proxyUrl.trim()) return null;
  let proxy;
  try {
    proxy = new URL(proxyUrl.trim());
  } catch (_) {
    throw previewError('invalid_proxy', 400, 'upstream proxy URL is invalid');
  }
  if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') {
    throw previewError('invalid_proxy', 400, 'upstream proxy must use http or https');
  }
  if (proxy.username || proxy.password) {
    throw previewError('invalid_proxy', 400, 'upstream proxy must not contain credentials');
  }
  return proxy;
}

function proxiedRequest(proxyUrl, validated, headers, timeoutMs) {
  let proxy;
  try {
    proxy = parseUpstreamProxy(proxyUrl);
  } catch (err) {
    return Promise.reject(err);
  }
  if (!proxy) return Promise.reject(previewError('invalid_proxy', 400, 'upstream proxy URL is invalid'));
  const isHttpsTarget = validated.url.protocol === 'https:';
  const host = validated.host;
  const port = validated.port || (isHttpsTarget ? 443 : 80);
  const requestPath = validated.url.pathname + validated.url.search;
  const proxyIsHttps = proxy.protocol === 'https:';
  const proxyTransport = proxyIsHttps ? https : http;
  const proxyPort = proxy.port ? Number(proxy.port) : (proxyIsHttps ? 443 : 80);
  const limitMs = timeoutMs || LIMITS.timeoutMs;

  if (!isHttpsTarget) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      const req = proxyTransport.request({
        hostname: proxy.hostname,
        port: proxyPort,
        method: 'GET',
        path: validated.url.toString(),
        headers: { ...headers, host },
        rejectUnauthorized: true,
        agent: false
      }, (res) => finish(resolve, res));
      const timer = setTimeout(() => {
        const err = previewError('upstream_timeout', 502, 'upstream request timed out');
        try { req.destroy(err); } catch (_) {}
        finish(reject, err);
      }, limitMs);
      req.on('error', () => finish(reject, previewError('upstream_network_error', 502, 'upstream request failed')));
      req.end();
    });
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let secureSocket = null;
    let activeReq = null;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (activeReq) activeReq.destroy(); } catch (_) {}
      try { if (secureSocket) secureSocket.destroy(); } catch (_) {}
      reject(err);
    };
    const timer = setTimeout(() => fail(previewError('upstream_timeout', 502, 'upstream request timed out')), limitMs);
    const connectReq = proxyTransport.request({
      hostname: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${host}:${port}`,
      headers: { host: `${host}:${port}` },
      rejectUnauthorized: true,
      agent: false
    });
    connectReq.on('error', () => fail(previewError('upstream_network_error', 502, 'upstream request failed')));
    connectReq.on('connect', (proxyRes, socket, head) => {
      if (settled) {
        try { socket.destroy(); } catch (_) {}
        return;
      }
      if (proxyRes.statusCode !== 200) {
        try { socket.destroy(); } catch (_) {}
        fail(previewError('upstream_proxy_error', 502, 'upstream proxy refused the tunnel'));
        return;
      }
      if (head && head.length) socket.unshift(head);
      secureSocket = tls.connect({
        socket,
        servername: net.isIP(host) ? undefined : host,
        rejectUnauthorized: true,
        ALPNProtocols: ['http/1.1']
      });
      secureSocket.on('error', () => fail(previewError('upstream_network_error', 502, 'upstream request failed')));
      secureSocket.once('secureConnect', () => {
        if (settled) return;
        activeReq = http.request({
          host,
          port,
          method: 'GET',
          path: requestPath,
          headers: { ...headers, host },
          agent: undefined,
          createConnection: () => secureSocket
        }, (res) => {
          if (settled) {
            try { res.destroy(); } catch (_) {}
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve(res);
        });
        activeReq.on('error', () => fail(previewError('upstream_network_error', 502, 'upstream request failed')));
        activeReq.end();
      });
    });
    connectReq.end();
  });
}

function pinnedRequest(validated, headers, timeoutMs, requestImpl) {
  let built;
  try {
    built = buildPinnedRequestOptions(validated, headers, timeoutMs);
  } catch (err) {
    return Promise.reject(err);
  }
  if (typeof requestImpl === 'function') return requestImpl(built.options, built);
  const mod = built.isHttps ? https : http;
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = mod.request(built.options, (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const err = previewError('upstream_timeout', 502, 'upstream request timed out');
      try { req.destroy(err); } catch (_) {}
      reject(err);
    }, built.timeoutMs);
    req.setTimeout(built.timeoutMs, () => {
      if (settled) return;
      settled = true;
      const err = previewError('upstream_timeout', 502, 'upstream request timed out');
      try { req.destroy(err); } catch (_) {}
      reject(err);
    });
    req.on('error', (err) => {
      if (settled && err && err.code === 'upstream_timeout') return;
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err && err.code === 'upstream_timeout') {
        reject(previewError('upstream_timeout', 502, 'upstream request timed out'));
        return;
      }
      reject(previewError('upstream_network_error', 502, 'upstream request failed', {
        reason: err && err.code ? safeCode(err.code, 'network_error') : 'network_error'
      }));
    });
    req.end();
  });
}

function readBoundedStream(stream, maxBytes, timeoutMs) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    let timer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(value);
    };
    const fail = (code) => {
      const error = previewError(safeCode(code, 'upstream_read_failed'), 502, 'upstream response read failed');
      try { stream.destroy(); } catch (_) {}
      finish(reject, error);
    };
    if (timeoutMs && Number.isFinite(timeoutMs)) {
      timer = setTimeout(() => {
        const error = previewError('upstream_timeout', 502, 'upstream response timed out');
        try { stream.destroy(); } catch (_) {}
        finish(reject, error);
      }, timeoutMs);
    }
    stream.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        fail('response_too_large');
        return;
      }
      chunks.push(buf);
    });
    stream.on('end', () => finish(resolve, { buffer: Buffer.concat(chunks), bytes: total }));
    stream.on('error', () => fail('upstream_stream_error'));
  });
}

async function requestGuarded(ctx, rawUrl, opts) {
  const { guard, sessionManager, sessionId, site, sites, stats } = ctx;
  const limits = ctx.limits || LIMITS;
  const timeoutMs = opts.timeoutMs || limits.timeoutMs;
  const maxRedirects = opts.maxRedirects !== undefined ? opts.maxRedirects : limits.maxRedirects;
  let current = rawUrl;
  for (let redirectCount = 0; ; redirectCount += 1) {
    if (ctx.isClosed && ctx.isClosed()) throw previewError('preview_closed', 409, 'preview is closed');
    const validated = await validateTargetAsync(guard, current, opts.role, site, sites);
    const preset = typeof ctx.getPreset === 'function' ? ctx.getPreset(site.fingerprintPresetId) : null;
    const headers = {
      'user-agent': (preset && preset.userAgent) || USER_AGENT,
      'accept': opts.accept,
      'accept-encoding': 'identity',
      'connection': 'close'
    };
    if (preset && preset.acceptLanguage) {
      headers['accept-language'] = preset.acceptLanguage;
    }
    let cookieHeader = '';
    try {
      cookieHeader = sessionManager.getCookieHeader(sessionId, validated.url.toString());
    } catch (_) {
      throw previewError('session_inactive', 409, 'preview session is no longer active');
    }
    if (cookieHeader) {
      headers.cookie = cookieHeader;
      if (stats) stats.cookieHeadersApplied += 1;
    }
    if (stats) stats.upstreamRequests += 1;
    let res;
    if (site && typeof site.upstreamProxyUrl === 'string' && site.upstreamProxyUrl.trim()) {
      if (typeof guard.checkUpstreamProxy === 'function') {
        await guard.checkUpstreamProxy(site.upstreamProxyUrl);
      }
      res = await proxiedRequest(site.upstreamProxyUrl, validated, headers, timeoutMs);
    } else {
      res = await pinnedRequest(validated, headers, timeoutMs, ctx.requestImpl);
    }
    const status = res.statusCode || 0;
    const contentType = String(res.headers['content-type'] || '').toLowerCase();
    const setCookies = Array.isArray(res.headers['set-cookie'])
      ? res.headers['set-cookie']
      : (res.headers['set-cookie'] ? [res.headers['set-cookie']] : []);
    if (setCookies.length > 0) {
      try {
        const applied = sessionManager.applySetCookie(sessionId, setCookies, validated.url.toString());
        if (stats) stats.setCookiesApplied += applied;
      } catch (_) {
        try { res.destroy(); } catch (_) {}
        throw previewError('session_inactive', 409, 'preview session is no longer active');
      }
    }
    if (REDIRECT_STATUSES.has(status)) {
      res.resume();
      if (redirectCount >= maxRedirects) {
        try { res.destroy(); } catch (_) {}
        throw previewError('too_many_redirects', 502, 'upstream redirect limit exceeded');
      }
      let next;
      try {
        next = await resolveRedirectTarget(guard, validated.url.toString(), res.headers.location, opts.role, site, sites);
      } catch (err) {
        try { res.destroy(); } catch (_) {}
        let hint = false;
        try {
          const loc = new URL(String(res.headers.location || ''), validated.url.toString());
          hint = VERIFICATION_HINT_RE.test((loc.hostname + loc.pathname + loc.search).toLowerCase());
        } catch (_) {}
        const details = Object.assign({}, err && err.details ? err.details : {}, {
          redirectBlocked: true,
          redirectStatus: status,
          redirectHost: safeHostLabel(err && err.details ? err.details.host : ''),
          fromHost: validated.host,
          verificationHint: hint
        });
        const code = safeCode(err && err.code, 'site_not_allowed');
        const statusCode = err && err.status ? err.status : 403;
        throw new EgressError(code, statusCode, (err && err.message) || 'redirect target is not allowed', details);
      }
      current = next.url.toString();
      continue;
    }
    if (status < 200 || status >= 300) {
      res.resume();
      try { res.destroy(); } catch (_) {}
      throw previewError('upstream_status', 502, 'upstream returned a non-success status', {
        upstreamStatus: status,
        host: validated.host
      });
    }
    if (opts.acceptType && !opts.acceptType.test(contentType)) {
      res.resume();
      try { res.destroy(); } catch (_) {}
      throw previewError('unexpected_content_type', 502, 'upstream content type is not approved');
    }
    const declared = Number(res.headers['content-length']);
    if (Number.isFinite(declared) && declared > opts.maxBytes) {
      try { res.destroy(); } catch (_) {}
      throw previewError('response_too_large', 502, 'upstream response exceeds size limit');
    }
    let body;
    try {
      body = await readBoundedStream(res, opts.maxBytes, timeoutMs);
    } catch (err) {
      throw err;
    }
    if (sessionManager.touchSession(sessionId) === null) {
      throw previewError('session_inactive', 409, 'preview session is no longer active');
    }
    const contentTypeShort = contentType.split(';')[0].trim();
    return {
      status,
      headers: res.headers,
      contentType,
      contentTypeShort,
      buffer: body.buffer,
      bytes: body.bytes,
      finalUrl: validated.url.toString(),
      host: validated.host,
      path: validated.url.pathname,
      redirects: redirectCount,
      validated
    };
  }
}

/* -------------------------------------------------------------------------- */
/* Session-bound broker                                                       */
/* -------------------------------------------------------------------------- */

class PreviewBroker {
  constructor(opts) {
    const options = opts || {};
    this.site = options.site;
    this.sites = options.sites || [this.site];
    this.guard = options.guard;
    this.sessionManager = options.sessionManager;
    this.sessionId = options.sessionId;
    this.limits = Object.assign({}, LIMITS, options.limits || {});
    this.requestImpl = options.requestImpl;
    this.getPreset = typeof options.getPreset === 'function' ? options.getPreset : null;
    this.closed = false;
    this.pageSeq = 0;
    this.history = [];
    this.current = null;
    this.lastError = null;
    this.stats = {
      upstreamRequests: 0, cookieHeadersApplied: 0, setCookiesApplied: 0, redirectsFollowed: 0, actions: 0, rejections: 0
    };
  }

  isClosed() {
    return this.closed;
  }

  sessionActive() {
    const session = this.sessionManager.getSession(this.sessionId);
    return !!session && session.state === 'ready';
  }

  touchOrThrow() {
    const session = this.sessionManager.getSession(this.sessionId);
    if (!session || session.state !== 'ready') {
      throw previewError('session_inactive', 409, 'preview session is no longer active');
    }
    if (this.sessionManager.touchSession(this.sessionId) === null) {
      throw previewError('session_inactive', 409, 'preview session is no longer active');
    }
    return session;
  }

  sessionSummary() {
    let cookieCount = 0;
    try {
      cookieCount = this.sessionManager.getSessionState(this.sessionId).cookies.length;
    } catch (_) {}
    const session = this.sessionManager.getSession(this.sessionId);
    return {
      previewId: this.sessionId,
      state: session ? session.state : 'closed',
      persistence: session ? session.persistence : 'ephemeral',
      cookieCount
    };
  }

  async fetchPage(rawUrl) {
    const result = await requestGuarded({
      guard: this.guard,
      sessionManager: this.sessionManager,
      sessionId: this.sessionId,
      site: this.site,
      sites: this.sites,
      limits: this.limits,
      requestImpl: this.requestImpl,
      getPreset: this.getPreset,
      stats: this.stats,
      isClosed: () => this.closed
    }, rawUrl, {
      role: 'page',
      maxBytes: this.limits.htmlBytes,
      timeoutMs: this.limits.timeoutMs,
      maxRedirects: this.limits.maxRedirects,
      accept: 'text/html,application/xhtml+xml;q=0.9',
      acceptType: /^text\/html\b/
    });
    const charset = parseCharset(result.contentType);
    let html;
    if (!charset || /^(utf-?8|us-ascii)$/.test(charset)) {
      html = result.buffer.toString('utf8');
    } else if (/^(gbk|gb2312|gb18030)$/.test(charset)) {
      try {
        html = new TextDecoder(charset).decode(result.buffer);
      } catch (_) {
        throw previewError('unsupported_charset', 502, 'upstream charset is not supported');
      }
    } else {
      throw previewError('unsupported_charset', 502, 'upstream charset is not supported');
    }
    return Object.assign({}, result, { html });
  }

  commitPage(result, html, opts) {
    const pageId = `page-${this.pageSeq + 1}`;
    const parsed = parsePreviewHtml(html, result.finalUrl, this.site, pageId, this.limits);
    if (!parsed.model.nodes || parsed.model.nodes.length === 0) {
      throw previewError('empty_model', 502, 'page produced no previewable content');
    }
    this.pageSeq += 1;
    if (opts && opts.back) {
      if (this.history.length > 1) {
        this.history.pop();
        this.history[this.history.length - 1] = result.finalUrl;
      }
    } else {
      this.history.push(result.finalUrl);
    }
    this.current = {
      pageId,
      title: parsed.model.title,
      model: parsed.model,
      links: parsed.maps.links,
      resources: parsed.maps.resources,
      forms: parsed.maps.forms,
      url: result.finalUrl,
      report: parsed.report
    };
    return parsed;
  }

  pagePayload(result, extra) {
    return Object.assign({
      pageId: this.current.pageId,
      title: this.current.title,
      nodes: this.current.model.nodes,
      status: result.status,
      upstream: { host: result.host, path: result.path },
      bytes: result.bytes,
      contentType: result.contentTypeShort,
      redirects: result.redirects,
      canGoBack: this.history.length > 1,
      session: this.sessionSummary()
    }, extra || {});
  }

  async open() {
    this.touchOrThrow();
    const result = await this.fetchPage(this.site.entryUrl);
    this.commitPage(result, result.html, { back: false });
    return this.pagePayload(result);
  }

  validateActionEnvelope(request) {
    if (!isPlainObject(request) || typeof request.action !== 'string' || !SAFE_ACTION.test(request.action)) {
      throw previewError('invalid_request', 400, 'preview action is invalid');
    }
    let rawLength = 0;
    try { rawLength = Buffer.byteLength(JSON.stringify(request)); } catch (_) { rawLength = Infinity; }
    if (rawLength > this.limits.requestJsonBytes) throw previewError('request_too_large', 413, 'preview action is too large');
    const schema = {
      navigate: ['action', 'pageId', 'linkId'],
      'resource-request': ['action', 'pageId', 'resourceId'],
      'submit-form': ['action', 'pageId', 'formId', 'values'],
      back: ['action']
    }[request.action];
    if (!schema) throw previewError('unknown_action', 400, 'preview action is not supported');
    for (const key of Object.keys(request)) {
      if (!schema.includes(key)) throw previewError('unexpected_field', 400, 'preview action contains an unexpected field');
    }
    for (const key of schema) {
      if (!Object.prototype.hasOwnProperty.call(request, key)) throw previewError('invalid_request', 400, 'preview action is missing a required field');
    }
    if (request.action !== 'back') {
      if (typeof request.pageId !== 'string' || !SAFE_PAGE_ID.test(request.pageId)) {
        throw previewError('invalid_page', 400, 'preview page id is invalid');
      }
      if (!this.current || request.pageId !== this.current.pageId) {
        throw previewError('page_stale', 409, 'preview page id is no longer current');
      }
    }
    return true;
  }

  validateFormValues(spec, values) {
    if (!isPlainObject(values)) throw previewError('invalid_values', 400, 'form values are invalid');
    const keys = Object.keys(values);
    if (keys.length === 0 || keys.length > this.limits.maxFormFields) {
      throw previewError('invalid_values', 400, 'form field count is invalid');
    }
    let total = 0;
    const clean = {};
    for (const key of keys) {
      if (!Object.prototype.hasOwnProperty.call(spec.schema, key)) {
        throw previewError('field_not_allowed', 400, 'form field is not allowed');
      }
      const value = values[key];
      if (typeof value !== 'string') throw previewError('field_invalid', 400, 'form value is invalid');
      const max = Math.min(this.limits.maxFormFieldLen, spec.schema[key].max);
      if (value.length > max) throw previewError('field_too_long', 400, 'form value is too long');
      if (CONTROL_CHARS.test(value)) throw previewError('field_invalid', 400, 'form value contains control characters');
      if (spec.schema[key].required && !value.trim()) throw previewError('field_required', 400, 'form field is required');
      total += value.length;
      clean[key] = value;
    }
    for (const key of Object.keys(spec.schema)) {
      if (spec.schema[key].required && !Object.prototype.hasOwnProperty.call(clean, key)) {
        throw previewError('field_required', 400, 'form field is required');
      }
    }
    if (total > this.limits.maxFormTotalLen) throw previewError('payload_too_large', 413, 'form payload is too large');
    const allValues = Object.assign({}, spec.hiddenDefaults, clean);
    if (Object.keys(allValues).length > this.limits.maxFormFields + this.limits.maxHiddenFields) {
      throw previewError('invalid_values', 400, 'form field count is invalid');
    }
    return { clean, allValues };
  }

  async handle(request) {
    this.touchOrThrow();
    this.validateActionEnvelope(request);
    this.stats.actions += 1;
    if (request.action === 'navigate') {
      if (typeof request.linkId !== 'string' || !SAFE_LINK.test(request.linkId)) {
        throw previewError('link_not_allowed', 400, 'link id is invalid');
      }
      const link = this.current.links.get(request.linkId);
      if (!link) throw previewError('link_not_allowed', 404, 'link is not part of the current page');
      const result = await this.fetchPage(link.url);
      this.commitPage(result, result.html, { back: false });
      if (result.redirects > 0) this.stats.redirectsFollowed += result.redirects;
      return { action: 'navigate', page: this.pagePayload(result) };
    }
    if (request.action === 'back') {
      if (this.history.length <= 1) throw previewError('history_empty', 409, 'no previous page in preview history');
      const target = this.history[this.history.length - 2];
      const result = await this.fetchPage(target);
      this.commitPage(result, result.html, { back: true });
      if (result.redirects > 0) this.stats.redirectsFollowed += result.redirects;
      return { action: 'back', page: this.pagePayload(result) };
    }
    if (request.action === 'resource-request') {
      if (typeof request.resourceId !== 'string' || !SAFE_RESOURCE.test(request.resourceId)) {
        throw previewError('resource_not_allowed', 400, 'resource id is invalid');
      }
      const resource = this.current.resources.get(request.resourceId);
      if (!resource) throw previewError('resource_not_allowed', 404, 'resource is not part of the current page');
      const result = await requestGuarded({
        guard: this.guard,
        sessionManager: this.sessionManager,
        sessionId: this.sessionId,
        site: this.site,
        sites: this.sites,
        limits: this.limits,
        requestImpl: this.requestImpl,
        stats: this.stats,
        isClosed: () => this.closed
      }, resource.url, {
        role: 'resource',
        maxBytes: this.limits.imageBytes,
        timeoutMs: this.limits.timeoutMs,
        maxRedirects: this.limits.maxRedirects,
        accept: 'image/png,image/jpeg,image/webp,image/gif;q=0.9',
        acceptType: /^image\/(png|jpeg|jpg|webp|gif)\b/
      });
      const declared = result.contentTypeShort.replace('image/jpg', 'image/jpeg');
      const detected = detectImageMime(result.buffer);
      if (!detected || detected !== declared) {
        throw previewError('invalid_image', 502, 'upstream image bytes do not match an approved raster type');
      }
      if (result.redirects > 0) this.stats.redirectsFollowed += result.redirects;
      return {
        action: 'resource-request',
        resource: {
          resourceId: request.resourceId,
          mime: detected,
          base64: result.buffer.toString('base64'),
          bytes: result.bytes,
          status: result.status,
          upstream: { host: result.host, path: result.path }
        }
      };
    }
    if (request.action === 'submit-form') {
      if (typeof request.formId !== 'string' || !SAFE_FORM.test(request.formId)) {
        throw previewError('form_not_allowed', 400, 'form id is invalid');
      }
      const spec = this.current.forms.get(request.formId);
      if (!spec) throw previewError('form_not_allowed', 404, 'form is not part of the current page');
      if (spec.method !== 'get') throw previewError('method_not_allowed', 405, 'only GET forms are allowed');
      const { clean, allValues } = this.validateFormValues(spec, request.values);
      let actionUrl;
      try {
        actionUrl = new URL(spec.actionUrl);
      } catch (_) {
        throw previewError('invalid_url', 400, 'form action is invalid');
      }
      actionUrl.hash = '';
      // Normal HTML GET form serialization: replace the action's query with the
      // successful controls in document order (hidden defaults + user fields).
      const params = new URLSearchParams();
      const order = Array.isArray(spec.fieldOrder) && spec.fieldOrder.length > 0
        ? spec.fieldOrder
        : Object.keys(allValues).map((name) => ({ name, hidden: false }));
      for (const entry of order) {
        const value = entry.hidden
          ? spec.hiddenDefaults[entry.name]
          : (Object.prototype.hasOwnProperty.call(clean, entry.name) ? clean[entry.name] : '');
        if (typeof value === 'string') params.append(entry.name, value);
      }
      actionUrl.search = params.toString();
      let result;
      try {
        result = await this.fetchPage(actionUrl.toString());
      } catch (err) {
        const blocked = blockedFormDetails(err);
        if (!blocked) throw err;
        return {
          action: 'submit-form',
          blocked: true,
          page: null,
          form: {
            submitted: false,
            blocked: true,
            method: 'GET',
            reason: blocked.reason,
            blockedHost: blocked.blockedHost,
            queryFields: Object.keys(clean).sort(),
            inputEchoMatched: false
          }
        };
      }
      if (isVerificationPage(result.finalUrl, result.html)) {
        return {
          action: 'submit-form',
          blocked: true,
          page: null,
          form: {
            submitted: false,
            blocked: true,
            method: 'GET',
            reason: 'verification_required',
            blockedHost: safeHostLabel(result.host),
            queryFields: Object.keys(clean).sort(),
            inputEchoMatched: false
          }
        };
      }
      const values = Object.values(clean).map((value) => value.trim()).filter((value) => value.length > 0);
      const probe = values.find((value) => value !== 'Special:Search') || values[0] || '';
      const inputEchoMatched = probe.length > 0 && result.html.toLowerCase().includes(probe.toLowerCase());
      this.commitPage(result, result.html, { back: false });
      if (result.redirects > 0) this.stats.redirectsFollowed += result.redirects;
      const form = {
        submitted: true,
        method: 'GET',
        queryFields: Object.keys(clean).sort(),
        inputEchoMatched
      };
      return { action: 'submit-form', page: this.pagePayload(result, { kind: 'form' }), form };
    }
    throw previewError('unknown_action', 400, 'preview action is not supported');
  }
}

/* -------------------------------------------------------------------------- */
/* Service: maps preview IDs to real SessionManager sessions                  */
/* -------------------------------------------------------------------------- */

function createPreviewService(opts) {
  const options = opts || {};
  const sessionManager = options.sessionManager;
  const guard = options.egressGuard;
  if (!sessionManager || !guard) throw new Error('preview service requires sessionManager and egressGuard');
  const maxPreviews = Number.isInteger(options.maxPreviews) && options.maxPreviews > 0 ? options.maxPreviews : LIMITS.maxPreviews;
  const limits = options.limits || {};
  const requestImpl = options.requestImpl;
  const getSites = typeof options.getSites === 'function' ? options.getSites : () => [];
  const getPreset = typeof options.getPreset === 'function' ? options.getPreset : null;
  const previews = new Map();
  let sweepTimer = null;
  if (options.autoSweep !== false) {
    sweepTimer = setInterval(() => {
      try { sweepIdle(); } catch (_) {}
    }, options.sweepIntervalMs || 15000);
    if (typeof sweepTimer.unref === 'function') sweepTimer.unref();
  }

  function makeError(code, status, message, details) {
    const err = previewError(code, status, message, details);
    return err;
  }

  async function open(site) {
    if (previews.size >= maxPreviews) {
      throw makeError('too_many_previews', 429, 'maximum concurrent previews reached');
    }
    const persistence = site && site.persistence === 'persistent' ? 'persistent' : 'ephemeral';
    const created = sessionManager.createSession({ site, channel: 'proxy', persistence });
    let broker = null;
    try {
      sessionManager.markStarting(created.sessionId);
      const ready = sessionManager.markReady(created.sessionId, { engine: 'preview-broker' });
      const sites = getSites();
      broker = new PreviewBroker({
        site,
        sites: Array.isArray(sites) && sites.length ? sites : [site],
        guard,
        sessionManager,
        sessionId: ready.sessionId,
        limits: Object.assign({}, LIMITS, limits),
        requestImpl,
        getPreset
      });
      previews.set(ready.sessionId, broker);
      const page = await broker.open();
      return { previewId: ready.sessionId, siteId: site.siteId, siteName: site.name || site.siteId, page };
    } catch (err) {
      if (broker) {
        try { broker.closed = true; } catch (_) {}
      }
      previews.delete(created.sessionId);
      try {
        const session = sessionManager.getSession(created.sessionId);
        if (session && session.state !== 'closed') sessionManager.closeSession(created.sessionId);
      } catch (_) {}
      throw err;
    }
  }

  function getBroker(previewId) {
    if (typeof previewId !== 'string' || !/^s-[a-f0-9]{8,64}$/.test(previewId)) {
      throw makeError('preview_not_found', 404, 'preview not found');
    }
    const broker = previews.get(previewId);
    if (!broker) throw makeError('preview_not_found', 404, 'preview not found');
    return broker;
  }

  async function action(previewId, request) {
    const broker = getBroker(previewId);
    if (broker.closed) {
      previews.delete(previewId);
      throw makeError('preview_not_found', 404, 'preview not found');
    }
    try {
      return await broker.handle(request);
    } catch (err) {
      broker.stats.rejections += 1;
      broker.lastError = safeCode(err && err.code, 'preview_error');
      if (err && err.code === 'session_inactive') {
        // The shared SessionManager closed/expired the bound session.
        try { dispose(previewId, { closeSession: false }); } catch (_) {}
      }
      throw err;
    }
  }

  function dispose(previewId, opts2) {
    const broker = previews.get(previewId);
    if (!broker) return null;
    previews.delete(previewId);
    broker.closed = true;
    let closedState = null;
    if (!opts2 || opts2.closeSession !== false) {
      try {
        const session = sessionManager.getSession(broker.sessionId);
        if (session && session.state !== 'closed') {
          const closed = sessionManager.closeSession(broker.sessionId);
          closedState = closed ? closed.state : null;
        } else {
          closedState = session ? session.state : 'closed';
        }
      } catch (_) {
        closedState = 'close_failed';
      }
    }
    let ephemeralDirExists = false;
    try {
      const dir = sessionManager.ephemeralDir(broker.sessionId);
      ephemeralDirExists = !!dir && require('node:fs').existsSync(dir);
    } catch (_) {}
    return {
      previewId: broker.sessionId,
      siteId: broker.site.siteId,
      closedState,
      ephemeralDirExists,
      activeSessionsAfter: (() => { try { return sessionManager.activeSessions().length; } catch (_) { return null; } })()
    };
  }

  function close(previewId) {
    const broker = getBroker(previewId);
    return dispose(broker.sessionId);
  }

  function sweepIdle() {
    for (const [previewId, broker] of [...previews.entries()]) {
      const session = sessionManager.getSession(broker.sessionId);
      if (!session || session.state !== 'ready') {
        dispose(previewId, { closeSession: false });
      }
    }
  }

  function stop() {
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
    for (const previewId of [...previews.keys()]) {
      try { dispose(previewId); } catch (_) {}
    }
  }

  function forgetSession(sessionId) {
    if (!sessionId || !previews.has(sessionId)) return false;
    dispose(sessionId, { closeSession: false });
    return true;
  }

  return {
    open,
    action,
    close,
    getBroker,
    sweepIdle,
    stop,
    forgetSession,
    list: () => [...previews.keys()],
    size: () => previews.size
  };
}

module.exports = {
  LIMITS,
  USER_AGENT,
  PreviewBroker,
  createPreviewService,
  parsePreviewHtml,
  tokenizeHtml,
  decodeEntities,
  isAllowedPageUrl,
  isAllowedResourceUrl,
  validateTarget: validateTargetAsync,
  resolveRedirectTarget,
  buildPinnedRequestOptions,
  parseUpstreamProxy,
  proxiedRequest,
  detectImageMime,
  readBoundedStream,
  checkModelSafety,
  previewError
};
