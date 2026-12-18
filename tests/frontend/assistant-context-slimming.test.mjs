import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createUiRegistry } from '../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/registry.js';
import { applyToolResult, createToolCard } from '../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantCardState.js';
import { createTransport } from '../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/transport.js';

function makeEl(tag, attrs = {}, options = {}) {
  const element = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    attributes: new Map(Object.entries(attrs).map(([key, value]) => [key, String(value)])),
    children: [],
    childNodes: [],
    textContent: options.text ?? '',
    parentNode: null,
    disabled: false,
    value: options.value ?? '',
    isConnected: true,
    get id() { return this.attributes.get('id') || ''; },
    get name() { return this.attributes.get('name') || ''; },
    get type() { return this.attributes.get('type') || ''; },
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; },
    hasAttribute(name) { return this.attributes.has(name); },
    append(...kids) { for (const kid of kids) { kid.parentNode = this; this.children.push(kid); this.childNodes.push(kid); } },
    querySelector() { return null; },
    dispatchEvent() { return true; },
  };
  if (element.textContent) {
    const textNode = { nodeType: 3, textContent: element.textContent, nodeValue: element.textContent };
    element.childNodes.push(textNode);
  }
  return element;
}

function makeHeavyDom() {
  const body = makeEl('body');
  const header = makeEl('header', { 'aria-label': '顶栏' });
  header.append(makeEl('h1', {}, { text: '插件中心' }));
  header.append(makeEl('button', { id: 'refresh', 'aria-label': '刷新' }, { text: '刷新' }));
  body.append(header);
  const list = makeEl('div', { id: 'cards', 'data-assistant-region': 'plugins' });
  for (let i = 0; i < 40; i += 1) {
    const card = makeEl('div', { 'data-assistant-card': 'true', 'data-assistant-title': `Plugin ${i}` });
    card.append(makeEl('h3', {}, { text: `Plugin ${i}` }));
    card.append(makeEl('p', { class: 'description' }, { text: `Long description for plugin ${i} `.repeat(8) }));
    card.append(makeEl('button', { 'aria-label': `Open ${i}` }, { text: `Open ${i}` }));
    card.append(makeEl('button', { 'aria-label': `Delete ${i}` }, { text: `Delete ${i}` }));
    list.append(card);
  }
  body.append(list);
  return { title: 'Plugins', body, querySelector: () => null };
}

test('SNAP-COMPACT-01: default snapshot returns compact semantic tree, full detail is opt-in', async () => {
  const doc = makeHeavyDom();
  const registry = createUiRegistry({ document: doc, getRoute: () => ({ route: '#/plugins', title: 'Plugins' }), navigate: () => {}, now: () => 1000 });

  const compact = await registry.execute('ui.snapshot', {});
  assert.equal(compact.ok, true);
  assert.equal(compact.data.detail, 'compact');
  assert.ok(compact.data.nodes.length > 0);
  assert.ok(compact.data.nodes.length < 200);
  assert.ok(compact.data.nodes.every((node) => node.interactive || node.title || node.ariaLabel || node.tag === 'h1' || node.tag === 'h3' || node.actions));
  const card = compact.data.nodes.find((node) => node.title === 'Plugin 7');
  assert.ok(card);
  assert.deepEqual(card.actions, ['Open 7', 'Delete 7']);
  assert.equal(card.depth, undefined);
  assert.ok(compact.data.nodes.find((node) => node.tag === 'button' && node.text === 'Open 7'));
  assert.ok(compact.data.truncated);
  assert.match(compact.data.hint, /keyword|offset\/limit/);

  const full = await registry.execute('ui.snapshot', { detail: 'full', maxNodes: 300 });
  assert.equal(full.ok, true);
  assert.equal(full.data.detail, 'full');
  assert.ok(full.data.nodes.length > compact.data.nodes.length);
  const compactBytes = Buffer.byteLength(JSON.stringify(compact.data));
  const fullBytes = Buffer.byteLength(JSON.stringify(full.data));
  assert.ok(compactBytes * 2 < fullBytes, `compact ${compactBytes} should be far smaller than full ${fullBytes}`);

  const page = await registry.execute('ui.snapshot', { keyword: 'Plugin 7' });
  assert.equal(page.ok, true);
  assert.ok(page.data.nodes.every((node) => JSON.stringify(node).toLowerCase().includes('plugin 7')));
  assert.ok(page.data.nodes.some((node) => node.title === 'Plugin 7'));
});

test('CARD-FULL-01: oversized result keeps summary preview and expandable full local payload', () => {
  const card = createToolCard({ callId: 'c_big', name: 'api.get', risk: 'R0' }, 1000);
  const full = { items: Array.from({ length: 60 }, (_, i) => ({ id: i, name: `row-${i}` })) };
  // Server SSE summary arrives first (no data), then the local executor emits the full result.
  applyToolResult(card, { callId: 'c_big', ok: true, truncated: true, resultRef: 'res_abc123', preview: '{"truncated":true,"summary":"JSON array with 60 items"}', durationMs: 12 });
  assert.equal(card.resultRef, 'res_abc123');
  assert.equal(card.truncated, true);
  assert.equal(card.fullResult, null);
  applyToolResult(card, { callId: 'c_big', ok: true, data: full });
  assert.equal(card.fullResult, full);
  assert.equal(card.resultRef, 'res_abc123');
  assert.equal(card.truncated, true);
  assert.equal(JSON.stringify(card.fullResult), JSON.stringify(full));
  // A later SSE summary must not wipe the locally retained full result.
  applyToolResult(card, { callId: 'c_big', ok: true, truncated: true, resultRef: 'res_abc123', preview: '{"truncated":true}' });
  assert.equal(card.fullResult, full);
});

test('TRANSPORT-FULL-02: oversized snapshot result emits full data locally for card expansion', async () => {
  const events = [];
  const posted = [];
  const transport = createTransport({
    tabId: 'tab-ctx',
    request: async (url, options) => {
      if (String(url).endsWith('/tool-results')) posted.push(options.body);
      return { ok: true, status: 202, data: { accepted: true } };
    },
    onEvent: (type, payload) => events.push({ type, payload }),
    executeTool: async () => ({
      ok: true,
      data: { route: '#/plugins', detail: 'compact', nodes: Array.from({ length: 60 }, (_, i) => ({ ref: `el_${i}`, tag: 'button', interactive: true, text: `Action ${i}` })) },
    }),
  });
  await transport.handleEvent({ type: 'hello', sessionId: 's_ctx', session: { sessionId: 's_ctx', mode: 'read_only', state: 'IDLE' } });
  const result = await transport.handleEvent({
    type: 'tool_request', sessionId: 's_ctx', callId: 'c_ctx', name: 'ui.snapshot', arguments: {}, risk: 'R0',
  });
  assert.equal(result.ok, true);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].data.nodes.length, 60);
  const local = events.find((ev) => ev.type === 'tool_result');
  assert.ok(local);
  assert.equal(local.payload.data.nodes.length, 60);
  const card = createToolCard({ callId: 'c_ctx', name: 'ui.snapshot', risk: 'R0' });
  applyToolResult(card, { callId: 'c_ctx', ok: true, truncated: true, resultRef: 'res_ctx', preview: '{"truncated":true}' });
  applyToolResult(card, local.payload);
  assert.equal(card.fullResult.nodes.length, 60);
  transport.close();
});
