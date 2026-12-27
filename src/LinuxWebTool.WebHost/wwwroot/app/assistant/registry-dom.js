// 轻量 DOM 读取辅助：同时兼容真实 DOM 与测试夹具，禁止读取密码/敏感节点值。
import { redactString, truncateString } from './policy.js';

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK']);

// Assistant's own UI (panel, dialogs, FAB) must never leak into snapshots or DOM signatures.
export function isAssistantOwnElement(el) {
  if (!el) return false;
  if (hasAttr(el, 'data-assistant-panel') || hasAttr(el, 'data-assistant-fab') || hasAttr(el, 'data-floating-dock')
    || hasAttr(el, 'data-workbench-frame-host') || hasAttr(el, 'data-workspace-tray')) return true;
  const role = attrOf(el, 'role').toLowerCase();
  const label = `${attrOf(el, 'aria-label')} ${attrOf(el, 'data-assistant-panel')}`;
  if (role === 'dialog' && /助手|审批|无限制模式/.test(label)) return true;
  if (attrOf(el, 'aria-label').includes('助手')) return true;
  return false;
}

export function tagOf(el) {
  return String(el?.tagName || el?.nodeName || '').toUpperCase();
}

export function attrOf(el, name) {
  if (!el) return '';
  if (typeof el.getAttribute === 'function') {
    try {
      const value = el.getAttribute(name);
      if (value !== null && value !== undefined) return String(value);
    } catch { /* ignore */ }
  }
  if (el.attributes) {
    if (typeof el.attributes.get === 'function') {
      const value = el.attributes.get(name);
      if (value !== null && value !== undefined) return String(value);
    } else if (typeof el.attributes === 'object' && name in el.attributes) {
      const value = el.attributes[name];
      return value === undefined || value === null ? '' : String(value);
    }
  }
  if (name.startsWith('data-') && name in el) return String(el[name]);
  if (name === 'type' && typeof el.type === 'string') return el.type;
  if (name === 'name' && typeof el.name === 'string') return el.name;
  if (name === 'id' && typeof el.id === 'string') return el.id;
  return '';
}

export function hasAttr(el, name) {
  if (!el) return false;
  if (typeof el.hasAttribute === 'function') {
    try { return Boolean(el.hasAttribute(name)); } catch { /* ignore */ }
  }
  if (el.attributes) {
    if (typeof el.attributes.has === 'function') return el.attributes.has(name);
    if (typeof el.attributes === 'object' && name in el.attributes) return true;
  }
  return name in el;
}

export function childElements(el) {
  if (!el) return [];
  if (Array.isArray(el.children)) return el.children;
  if (el.childNodes && typeof el.childNodes.length === 'number') {
    return Array.from(el.childNodes).filter((node) => (node?.nodeType ?? 1) === 1);
  }
  return [];
}

function childNodesOf(el) {
  if (!el) return [];
  if (el.childNodes && typeof el.childNodes.length === 'number') return Array.from(el.childNodes);
  return childElements(el);
}

export function isSensitiveElement(el) {
  const tag = tagOf(el);
  const type = attrOf(el, 'type').toLowerCase();
  const autocomplete = attrOf(el, 'autocomplete').toLowerCase();
  if (tag === 'INPUT') {
    if (type === 'password') return true;
    if (autocomplete.includes('password') || autocomplete.includes('cc-') || autocomplete.includes('one-time-code')) return true;
  }
  if (hasAttr(el, 'data-sensitive') || hasAttr(el, 'data-assistant-sensitive')) return true;
  const marker = `${attrOf(el, 'name')} ${attrOf(el, 'id')} ${attrOf(el, 'data-field')}`;
  return /password|passwd|pwd|secret|token|api[-_]?key|credential/i.test(marker);
}

export function collectText(el, budget = 200) {
  const nodes = childNodesOf(el);
  if (nodes.length === 0) {
    const own = typeof el?.textContent === 'string' ? el.textContent : '';
    return truncateString(redactString(own.trim()), budget);
  }
  let out = '';
  for (const node of nodes) {
    if (out.length >= budget) break;
    const nodeType = node?.nodeType ?? (node?.tagName || node?.nodeName ? 1 : 3);
    if (nodeType === 3) {
      out += String(node.textContent ?? node.nodeValue ?? '');
    } else if (nodeType === 1 && !isSensitiveElement(node) && !isSkippedTag(node)) {
      out += collectText(node, budget - out.length);
    }
    if (out.length > 400) break;
  }
  return truncateString(redactString(out.replace(/\s+/g, ' ').trim()), budget);
}

export function domSignature(doc) {
  const root = doc?.body || doc?.documentElement || null;
  if (!root) return 'empty';
  const parts = [];
  let count = 0;
  function walk(el, depth) {
    if (!el || count > 4000 || depth > 40) return;
    const tag = tagOf(el);
    if (SKIP_TAGS.has(tag) || isAssistantOwnElement(el)) return;
    if (isSensitiveElement(el)) {
      parts.push(`${tag}:sensitive`);
      return;
    }
    count += 1;
    const kids = childElements(el);
    parts.push(`${tag}#${attrOf(el, 'id')}.${attrOf(el, 'class')}[${attrOf(el, 'name')}:${attrOf(el, 'type')}]${kids.length}`);
    for (const kid of kids) walk(kid, depth + 1);
  }
  walk(root, 0);
  return parts.join('|');
}

export function roleOf(el) {
  const explicit = attrOf(el, 'role');
  if (explicit) return explicit;
  const tag = tagOf(el);
  const type = attrOf(el, 'type').toLowerCase();
  if (tag === 'BUTTON') return 'button';
  if (tag === 'A') return 'link';
  if (tag === 'SELECT') return 'combobox';
  if (tag === 'TEXTAREA') return 'textbox';
  if (tag === 'INPUT') {
    if (type === 'checkbox' || type === 'radio' || type === 'submit' || type === 'button') return type === 'submit' ? 'button' : type;
    return 'textbox';
  }
  return attrOf(el, 'aria-label') ? 'group' : '';
}

export function makeRef(seq, tag, marker) {
  let hash = 2166136261;
  const seed = `${seq}:${tag}:${marker}`;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `el_${(hash >>> 0).toString(16).padStart(8, '0').slice(0, 8)}`;
}

export function fire(el, type, options) {
  if (!el || typeof el.dispatchEvent !== 'function') return;
  const EventCtor = options.Event || (typeof globalThis !== 'undefined' ? globalThis.Event : null);
  try {
    const event = typeof EventCtor === 'function' ? new EventCtor(type, { bubbles: true }) : { type, bubbles: true };
    el.dispatchEvent(event);
  } catch { /* ignore synthetic event failure */ }
}

export function isDisabled(el) {
  return Boolean(el?.disabled) || hasAttr(el, 'disabled') || attrOf(el, 'aria-disabled') === 'true';
}

export function isSkippedTag(el) {
  return SKIP_TAGS.has(tagOf(el)) || isAssistantOwnElement(el);
}

const INTERACTIVE_TAGS = new Set(['BUTTON', 'A', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY', 'DETAILS']);
const INTERACTIVE_ROLES = new Set(['button', 'link', 'textbox', 'combobox', 'checkbox', 'radio', 'tab', 'menuitem', 'option', 'switch']);
const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);

export function isInteractiveElement(el) {
  const tag = tagOf(el);
  if (INTERACTIVE_TAGS.has(tag)) return true;
  if (INTERACTIVE_ROLES.has(attrOf(el, 'role').toLowerCase())) return true;
  return hasAttr(el, 'tabindex') || hasAttr(el, 'contenteditable');
}

function firstTextByTag(el, tags, depth = 0, maxDepth = 4) {
  if (!el || depth > maxDepth) return '';
  if (tags.has(tagOf(el))) {
    const own = collectText(el, 120);
    if (own) return own;
  }
  for (const kid of childElements(el)) {
    if (isSensitiveElement(kid) || isSkippedTag(kid)) continue;
    const found = firstTextByTag(kid, tags, depth + 1, maxDepth);
    if (found) return found;
  }
  return '';
}

export function semanticTitleOf(el) {
  const explicit = attrOf(el, 'data-assistant-title').trim();
  if (explicit) return truncateString(redactString(explicit), 120);
  const tag = tagOf(el);
  if (HEADING_TAGS.has(tag)) {
    const heading = collectText(el, 120);
    if (heading) return heading;
  }
  const labelled = attrOf(el, 'aria-label').trim() || attrOf(el, 'title').trim();
  if (labelled) return truncateString(redactString(labelled), 120);
  if (hasAttr(el, 'data-assistant-card') || tag === 'ARTICLE' || tag === 'LI' || attrOf(el, 'data-assistant-region')) {
    const heading = firstTextByTag(el, HEADING_TAGS, 0, 3);
    if (heading) return heading;
  }
  return '';
}

export function collectActionLabels(el, max = 8, depth = 0, out = []) {
  if (!el || depth > 6 || out.length >= max) return out;
  for (const kid of childElements(el)) {
    if (out.length >= max) break;
    if (isSensitiveElement(kid) || isSkippedTag(kid)) continue;
    const tag = tagOf(kid);
    const role = attrOf(kid, 'role').toLowerCase();
    if (tag === 'BUTTON' || tag === 'A' || role === 'button' || role === 'link') {
      const label = (attrOf(kid, 'aria-label') || collectText(kid, 60) || attrOf(kid, 'title')).trim();
      if (label && !out.includes(label)) out.push(label);
    }
    collectActionLabels(kid, max, depth + 1, out);
  }
  return out;
}

export function nodeMatchesKeyword(node, keyword) {
  if (!keyword) return true;
  const haystack = [node.title, node.context, node.text, node.ariaLabel, node.name, node.id, node.placeholder, node.tag, node.role, (node.actions || []).join(' ')]
    .filter(Boolean).join(' ').toLowerCase();
  return haystack.includes(keyword);
}
