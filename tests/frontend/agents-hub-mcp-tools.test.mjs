import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { test } from 'node:test';

const htmlPath = path.resolve(process.cwd(), 'plugins/agents-hub/ui/index.html');
const html = fs.readFileSync(htmlPath, 'utf8');
const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/);
assert.ok(scriptMatch, 'agents-hub inline <script> not found');
const script = scriptMatch[1];

test('agents-hub inline script compiles without syntax errors', () => {
  assert.doesNotThrow(() => new vm.Script(script));
});

function extractFunction(name) {
  const prefixes = [`async function ${name}(`, `function ${name}(`];
  let start = -1;
  for (const p of prefixes) {
    start = script.indexOf(p);
    if (start >= 0) break;
  }
  assert.ok(start >= 0, `missing function ${name}`);
  const braceStart = script.indexOf('{', start);
  let depth = 0;
  let inString = null;
  let escaped = false;
  for (let i = braceStart; i < script.length; i += 1) {
    const ch = script[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === inString) {
        inString = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      inString = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return script.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

function makeFakeElement(id = '') {
  const classes = new Set();
  const listeners = new Map();
  return {
    id,
    innerHTML: '',
    textContent: '',
    value: '',
    disabled: false,
    style: {},
    dataset: {},
    className: '',
    classList: {
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
      contains: (c) => classes.has(c),
    },
    addEventListener: (ev, fn) => {
      const list = listeners.get(ev) || [];
      list.push(fn);
      listeners.set(ev, list);
    },
    querySelectorAll: () => [],
  };
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

test('refreshMcpWithFeedback shows busy spinner, blocks double click, and restores state', async () => {
  const nodes = new Map([
    ['btn-refresh-mcp', makeFakeElement('btn-refresh-mcp')],
    ['mcp-matrix-wrap', makeFakeElement('mcp-matrix-wrap')],
  ]);
  nodes.get('btn-refresh-mcp').innerHTML = '↻ 刷新探测';

  const indicators = [];
  const toasts = [];
  let resolveLoad;
  let loadCalls = 0;

  const source = [
    extractFunction('setButtonBusy'),
    'let refreshMcpBusy = false;',
    extractFunction('refreshMcpWithFeedback'),
  ].join('\n\n');

  const ctx = {
    esc,
    $: (id) => nodes.get(id) || makeFakeElement(id),
    setTabIndicator: (tab, text) => indicators.push({ tab, text }),
    toast: (msg, kind) => toasts.push({ msg, kind }),
    loadMcp: () => {
      loadCalls += 1;
      return new Promise((resolve) => { resolveLoad = resolve; });
    },
  };
  vm.createContext(ctx);
  vm.runInContext(source, ctx);

  const btn = nodes.get('btn-refresh-mcp');
  const p1 = ctx.refreshMcpWithFeedback();
  const p2 = ctx.refreshMcpWithFeedback();
  assert.equal(loadCalls, 1, 'concurrent double click must be ignored');
  assert.equal(btn.disabled, true);
  assert.ok(btn.classList.contains('is-loading'));
  assert.ok(btn.innerHTML.includes('btn-spinner'));
  assert.ok(btn.innerHTML.includes('探测中'));
  assert.deepEqual(indicators[0], { tab: 'mcp', text: '探测中…' });

  resolveLoad({ ok: true, serverCount: 2, installedCount: 5, agentCount: 8 });
  await Promise.all([p1, p2]);

  assert.equal(btn.disabled, false);
  assert.equal(btn.classList.contains('is-loading'), false);
  assert.equal(btn.innerHTML, '↻ 刷新探测');
  assert.deepEqual(indicators.at(-1), { tab: 'mcp', text: '' });
  assert.equal(toasts.at(-1).kind, 'ok');
  assert.match(toasts.at(-1).msg, /2 个 MCP.*5 \/ 8/);
});

test('renderMcpToolsModal escapes untrusted tool metadata and filters by search', () => {
  const nodes = new Map([
    ['mcp-tools-modal', makeFakeElement('mcp-tools-modal')],
    ['mcp-tools-title', makeFakeElement('mcp-tools-title')],
    ['mcp-tools-transport', makeFakeElement('mcp-tools-transport')],
    ['mcp-tools-status', makeFakeElement('mcp-tools-status')],
    ['mcp-tools-refresh', makeFakeElement('mcp-tools-refresh')],
    ['mcp-tools-search', makeFakeElement('mcp-tools-search')],
    ['mcp-tools-meta', makeFakeElement('mcp-tools-meta')],
    ['mcp-tools-body', makeFakeElement('mcp-tools-body')],
    ['mcp-tools-foot-msg', makeFakeElement('mcp-tools-foot-msg')],
  ]);
  const state = {
    mcp: {
      servers: [{ id: 'demo', name: 'Demo MCP', transport: 'http' }],
      probingIds: new Set(),
      toolsModalId: 'demo',
      toolsQuery: '',
      toolCache: {
        demo: {
          serverId: 'demo',
          status: 'ok',
          protocolVersion: '2025-06-18',
          serverName: 'demo-srv',
          toolCount: 2,
          durationMs: 42,
          probedAt: '2026-12-19T04:00:00Z',
          tools: [
            {
              name: 'browser_click',
              title: 'Click <img src=x onerror=alert(1)>',
              description: 'Clicks element <script>evil()</script>',
              inputSchema: {
                type: 'object',
                properties: { selector: { type: 'string', description: 'CSS selector' } },
                required: ['selector'],
              },
            },
            {
              name: 'browser_navigate',
              description: 'Opens a URL',
            },
          ],
        },
      },
    },
  };

  const source = [
    extractFunction('setButtonBusy'),
    extractFunction('formatProbeTime'),
    extractFunction('mcpSchemaTypeLabel'),
    extractFunction('renderMcpToolCard'),
    extractFunction('renderMcpToolsModal'),
  ].join('\n\n');

  const ctx = {
    state,
    esc,
    MCP_TRANSPORT_LABEL: { stdio: 'stdio', http: 'http', sse: 'sse' },
    $: (id) => nodes.get(id) || makeFakeElement(id),
    closeMcpToolsModal: () => {},
    probeMcpServer: () => {},
    toast: () => {},
    navigator: {},
  };
  vm.createContext(ctx);
  vm.runInContext(source, ctx);

  ctx.renderMcpToolsModal();
  const body = nodes.get('mcp-tools-body').innerHTML;
  assert.equal(nodes.get('mcp-tools-modal').style.display, 'flex');
  assert.ok(body.includes('browser_click'));
  assert.ok(body.includes('browser_navigate'));
  assert.ok(!body.includes('<script>evil()</script>'));
  assert.ok(!body.includes('<img src=x'));
  assert.ok(body.includes('&lt;script&gt;evil()&lt;/script&gt;'));
  assert.ok(body.includes('参数 1（必填 1）'));

  state.mcp.toolsQuery = 'navigate';
  ctx.renderMcpToolsModal();
  const filteredBody = nodes.get('mcp-tools-body').innerHTML;
  assert.ok(filteredBody.includes('browser_navigate'));
  assert.ok(!filteredBody.includes('browser_click'));
  assert.match(nodes.get('mcp-tools-foot-msg').textContent, /1 \/ 2/);
});

test('probeMcpServer updates toolCache and notifies user on ok and error', async () => {
  const nodes = new Map();
  const toasts = [];
  let matrixRenders = 0;
  let modalRenders = 0;
  const state = {
    mcp: {
      servers: [{ id: 'srv-1', name: 'InfiniWeb', transport: 'http' }],
      probingIds: new Set(),
      toolsModalId: 'srv-1',
      toolCache: {},
    },
  };
  const responses = [
    { ok: true, result: { serverId: 'srv-1', status: 'ok', toolCount: 3, durationMs: 88, tools: [{ name: 'a' }, { name: 'b' }, { name: 'c' }] } },
    { ok: true, result: { serverId: 'srv-1', status: 'error', error: 'HTTP 401: bad key', durationMs: 12, tools: [] } },
  ];

  const source = extractFunction('probeMcpServer');
  const ctx = {
    state,
    api: async () => responses.shift(),
    renderMcpMatrix: () => { matrixRenders += 1; },
    renderMcpToolsModal: () => { modalRenders += 1; },
    toast: (msg, kind) => toasts.push({ msg, kind }),
    encodeURIComponent,
  };
  vm.createContext(ctx);
  vm.runInContext(source, ctx);

  await ctx.probeMcpServer('srv-1');
  assert.equal(state.mcp.probingIds.has('srv-1'), false);
  assert.equal(state.mcp.toolCache['srv-1'].toolCount, 3);
  assert.equal(toasts.at(-1).kind, 'ok');
  assert.match(toasts.at(-1).msg, /3 个工具/);
  assert.ok(matrixRenders >= 2);
  assert.ok(modalRenders >= 2);

  await ctx.probeMcpServer('srv-1');
  assert.equal(state.mcp.toolCache['srv-1'].status, 'error');
  assert.equal(toasts.at(-1).kind, 'err');
  assert.match(toasts.at(-1).msg, /HTTP 401/);
});

test('HTML contains MCP probe-all button, tool modal, and row tool controls', () => {
  assert.ok(html.includes('id="mcp-btn-probe-all"'));
  assert.ok(html.includes('id="mcp-tools-modal"'));
  assert.ok(html.includes('id="mcp-tools-refresh"'));
  assert.ok(html.includes('id="mcp-tools-search"'));
  assert.ok(html.includes('data-row-tools='));
  assert.ok(html.includes('id="btn-refresh-mcp"'));
  assert.ok(html.includes('refreshMcpWithFeedback'));
  assert.ok(html.includes('refreshAgentsWithFeedback'));
  assert.doesNotMatch(script, /addEventListener\(\s*'click'\s*,\s*\(\)\s*=>\s*load(?:Mcp|Agents)\(/, 'refresh/probe buttons must not bypass busy-feedback wrappers');
});

test('refreshAgentsWithFeedback and refreshMcpWithFeedback restore button state on errors', async () => {
  const nodes = new Map([
    ['btn-refresh-agents', makeFakeElement('btn-refresh-agents')],
    ['btn-refresh-mcp', makeFakeElement('btn-refresh-mcp')],
  ]);
  nodes.get('btn-refresh-agents').innerHTML = '↻ 刷新探测';
  nodes.get('btn-refresh-mcp').innerHTML = '↻ 刷新探测';
  const toasts = [];
  const indicators = [];

  const source = [
    extractFunction('setButtonBusy'),
    'let refreshAgentsBusy = false;',
    extractFunction('refreshAgentsWithFeedback'),
    'let refreshMcpBusy = false;',
    extractFunction('refreshMcpWithFeedback'),
  ].join('\n\n');

  const ctx = {
    esc,
    state: { agentsCatalog: [] },
    $: (id) => nodes.get(id) || makeFakeElement(id),
    setTabIndicator: (tab, text) => indicators.push({ tab, text }),
    toast: (msg, kind) => toasts.push({ msg, kind }),
    loadAgents: async () => { throw new Error('probe timeout'); },
    loadMcp: async () => ({ ok: false, error: 'backend offline' }),
  };
  vm.createContext(ctx);
  vm.runInContext(source, ctx);

  await ctx.refreshAgentsWithFeedback();
  assert.equal(nodes.get('btn-refresh-agents').disabled, false);
  assert.equal(nodes.get('btn-refresh-agents').innerHTML, '↻ 刷新探测');
  assert.deepEqual(indicators.at(-1), { tab: 'agents', text: '' });
  assert.equal(toasts.at(-1).kind, 'err');
  assert.match(toasts.at(-1).msg, /probe timeout/);

  await ctx.refreshMcpWithFeedback();
  assert.equal(nodes.get('btn-refresh-mcp').disabled, false);
  assert.equal(nodes.get('btn-refresh-mcp').innerHTML, '↻ 刷新探测');
  assert.deepEqual(indicators.at(-1), { tab: 'mcp', text: '' });
  assert.equal(toasts.at(-1).kind, 'err');
  assert.match(toasts.at(-1).msg, /backend offline/);
});
