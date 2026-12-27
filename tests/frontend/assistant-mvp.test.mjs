import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';
import { computed, ref } from '../../src/LinuxWebTool.WebHost/wwwroot/app/vendor/vue.esm-browser.prod.js';

import {
  RISK,
  MODE,
  ERROR_CODES,
  evaluatePolicy,
  redactString,
  sanitizeValue,
  classifyMcpName,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/policy.js';
import { createUiRegistry } from '../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/registry.js';
import { createBackend } from '../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/backend.js';
import {
  createTransport,
  parseEventEnvelope,
  buildEventsUrl,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/transport.js';
import { renderMarkdown, sanitizeUrl } from '../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantMarkdown.js';
import {
  appendAssistantDelta,
  appendThinkingDelta,
  applyCancelTool,
  applyToolResult,
  cancelAssistantMessage,
  completeAssistantMessage,
  createAssistantMessage,
  createToolCard,
  historyRecordsToMessages,
  riskMetaOf,
  toolStatusMeta,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantCardState.js';
import * as AssistantCardState from '../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantCardState.js';
import * as AssistantContextState from '../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantContextState.js';
import * as AssistantCommands from '../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantCommands.js';
import {
  MAX_IMAGE_SOURCE_BYTES,
  MAX_TEXT_SOURCE_BYTES,
  validateAttachmentFile,
  validateImageMeta,
  validateTextMeta,
  detectImageMime,
  attachmentToUploadPayload,
  displayAttachment,
  snapshotAttachments,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantAttachmentCore.js';
import { processImageFile, captureScreenshot } from '../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantAttachments.js';
import * as IconRegistry from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/icons.js';
import { buildFileBreadcrumbs, shouldShowBreadcrumbSeparator } from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/filePaths.js';

function makeEl(tag, attrs = {}, options = {}) {
  const element = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    attributes: new Map(Object.entries(attrs).map(([key, value]) => [key, String(value)])),
    children: [],
    childNodes: [],
    textContent: options.text || '',
    value: options.value !== undefined ? options.value : (attrs.value || ''),
    style: {},
    scrollTop: 0,
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; },
    hasAttribute(name) { return this.attributes.has(name); },
    setAttribute(name, value) { this.attributes.set(name, String(value)); },
    click() { this.clicked = (this.clicked || 0) + 1; if (options.onClick) options.onClick(this); },
    dispatchEvent(event) { (this.events || (this.events = [])).push(event.type); },
    append(child) {
      this.childNodes.push(child);
      if ((child.nodeType || 1) === 1) this.children.push(child);
      return child;
    },
    withText(text) {
      this.childNodes.push({ nodeType: 3, textContent: text });
      return this;
    },
  };
  return element;
}

function makeDom() {
  const body = makeEl('body');
  const title = makeEl('h1', {}, { text: 'Plugins' }).withText('Plugins');
  const username = makeEl('input', { type: 'text', name: 'username', placeholder: 'user' }, { value: 'alice' });
  const password = makeEl('input', { type: 'password', name: 'password' }, { value: 'sup3r-secret-pw' });
  const sensitive = makeEl('div', { 'data-sensitive': 'true' }, { text: 'token=leak-me' });
  const button = makeEl('button', { name: 'refresh' }).withText('刷新');
  const select = makeEl('select', { name: 'profile' });
  const optionA = makeEl('option', { value: 'all' }).withText('全部');
  const optionB = makeEl('option', { value: 'resident' }).withText('常驻');
  select.append(optionA);
  select.append(optionB);
  body.append(title);
  body.append(username);
  body.append(password);
  body.append(sensitive);
  body.append(button);
  body.append(select);
  const doc = {
    title: '插件中心',
    body,
    querySelector(selector) {
      if (selector === '.ready') return button;
      if (selector === 'button[data-missing]') return null;
      return null;
    },
  };
  return { doc, body, button, username, password, select, optionB, sensitive };
}

test('POLICY-01: R0-R4 matrix and approval hash binding', () => {
  assert.equal(evaluatePolicy({ risk: RISK.R0, mode: MODE.READ_ONLY }).allowed, true);
  assert.equal(evaluatePolicy({ risk: RISK.R1, mode: MODE.READ_ONLY }).code, ERROR_CODES.POLICY_DENIED);
  assert.equal(evaluatePolicy({ risk: RISK.R1, mode: MODE.READ_WRITE }).allowed, true);

  const missingApproval = evaluatePolicy({ risk: RISK.R2, mode: MODE.READ_WRITE });
  assert.equal(missingApproval.allowed, false);
  assert.equal(missingApproval.code, ERROR_CODES.APPROVAL_MISMATCH);

  const missingHash = evaluatePolicy({ risk: RISK.R2, mode: MODE.READ_WRITE, approvalId: 'a1' });
  assert.equal(missingHash.code, ERROR_CODES.APPROVAL_MISMATCH);

  const wrongHash = evaluatePolicy({
    risk: RISK.R3, mode: MODE.READ_WRITE, allowR3: true,
    approvalId: 'a2', argsHash: 'tampered', expectedArgsHash: 'approved-hash',
  });
  assert.equal(wrongHash.allowed, false);
  assert.equal(wrongHash.code, ERROR_CODES.APPROVAL_MISMATCH);

  const r3Disabled = evaluatePolicy({
    risk: RISK.R3, mode: MODE.READ_WRITE, allowR3: false,
    approvalId: 'a3', argsHash: 'hash',
  });
  assert.equal(r3Disabled.code, ERROR_CODES.POLICY_DENIED);

  const r3Allowed = evaluatePolicy({
    risk: RISK.R3, mode: MODE.READ_WRITE, allowR3: true,
    approvalId: 'a4', argsHash: 'hash', expectedArgsHash: 'hash',
  });
  assert.equal(r3Allowed.allowed, true);
  assert.equal(r3Allowed.strongConfirm, true);

  for (const mode of [MODE.READ_ONLY, MODE.READ_WRITE]) {
    const r4 = evaluatePolicy({ risk: RISK.R4, mode, approvalId: 'a', argsHash: 'h' });
    assert.equal(r4.allowed, false);
    assert.equal(r4.code, ERROR_CODES.FORBIDDEN_BY_POLICY);
  }
  assert.equal(evaluatePolicy({ risk: 'RX', mode: MODE.READ_WRITE }).code, ERROR_CODES.FORBIDDEN_BY_POLICY);
  assert.equal(classifyMcpName('auth_change_credential'), RISK.R4);
  assert.equal(classifyMcpName('plugins_list'), RISK.R0);
  assert.equal(classifyMcpName('terminal_execute_command'), RISK.R3);
});

test('POLICY-02: recursive redaction and truncation', () => {
  assert.match(redactString('Authorization: Bearer abc123456'), /\[REDACTED\]/);
  assert.match(redactString('password=hunter2'), /password=\[REDACTED\]/);
  const value = sanitizeValue({
    password: 'plain-password',
    nested: {
      token: 'secret-token',
      header: 'Authorization: Bearer abcdef123456',
      list: ['sk-abcdefghijk', 'ok'],
    },
    longText: 'x'.repeat(120),
    hugeArray: Array.from({ length: 12 }, (_, index) => index),
  }, { maxDepth: 5, maxArray: 3, maxString: 40 });
  assert.equal(value.password, '[REDACTED]');
  assert.equal(value.nested.token, '[REDACTED]');
  assert.doesNotMatch(value.nested.header, /abcdef123456/);
  assert.doesNotMatch(value.nested.list[0], /sk-abcdefghijk/);
  assert.ok(value.longText.length <= 40);
  assert.match(value.longText, /truncated/);
  assert.equal(value.hugeArray.length, 4);
  assert.match(value.hugeArray[3], /truncated/);

  const cyclic = { name: 'ok' };
  cyclic.self = cyclic;
  const sanitizedCycle = sanitizeValue(cyclic);
  assert.equal(sanitizedCycle.self, '[CIRCULAR]');
});

test('REG-01: snapshot masks password/sensitive nodes and refs work', async () => {
  const dom = makeDom();
  let route = '#/plugins';
  let clock = 1000;
  const navigations = [];
  const registry = createUiRegistry({
    document: dom.doc,
    getRoute: () => ({ route, title: dom.doc.title }),
    navigate: (next) => navigations.push(next),
    now: () => clock,
    refTtlMs: 5000,
  });

  const snapshot = await registry.execute('ui.snapshot', {});
  assert.equal(snapshot.ok, true);
  const serialized = JSON.stringify(snapshot.data);
  assert.doesNotMatch(serialized, /sup3r-secret-pw/);
  assert.doesNotMatch(serialized, /leak-me/);
  assert.equal(snapshot.data.route, '#/plugins');
  const usernameNode = snapshot.data.nodes.find((node) => node.name === 'username');
  assert.ok(usernameNode);
  assert.equal(usernameNode.value, 'alice');
  assert.ok(/^el_[a-f0-9]{8}$/.test(usernameNode.ref));

  const fill = await registry.execute('ui.fill', { ref: usernameNode.ref, value: 'bob' });
  assert.equal(fill.ok, true);
  assert.equal(dom.username.value, 'bob');
  assert.ok(dom.username.events.includes('input'));

  const buttonNode = snapshot.data.nodes.find((node) => node.tag === 'button');
  const click = await registry.execute('ui.click', { ref: buttonNode.ref });
  assert.equal(click.ok, true);
  assert.equal(dom.button.clicked, 1);

  const selectNode = snapshot.data.nodes.find((node) => node.tag === 'select');
  const selected = await registry.execute('ui.select', { ref: selectNode.ref, option: 'resident' });
  assert.equal(selected.ok, true);
  assert.equal(dom.select.value, 'resident');

  const scroll = await registry.execute('ui.scroll', { ref: selectNode.ref, delta: 120 });
  assert.equal(scroll.ok, true);
  assert.equal(dom.select.scrollTop, 120);

  const routeResult = await registry.execute('ui.navigate', { route: '#/system' });
  assert.equal(routeResult.ok, true);
  assert.deepEqual(navigations, ['#/system']);
  const external = await registry.execute('ui.navigate', { route: 'https://evil.example/x' });
  assert.equal(external.ok, false);
  const scriptRoute = await registry.execute('ui.navigate', { route: 'javascript:alert(1)' });
  assert.equal(scriptRoute.ok, false);

  const waited = await registry.execute('ui.wait_for', { selector: '.ready', timeoutMs: 100 });
  assert.equal(waited.ok, true);
});

test('REG-02: STALE_REF on DOM change, route change and expiry; register/unregister', async () => {
  const dom = makeDom();
  let route = '#/plugins';
  let clock = 1000;
  const registry = createUiRegistry({
    document: dom.doc,
    getRoute: () => ({ route, title: dom.doc.title }),
    navigate: () => {},
    now: () => clock,
    refTtlMs: 5000,
  });

  const first = await registry.execute('ui.snapshot', {});
  const buttonRef = first.data.nodes.find((node) => node.tag === 'button').ref;

  const unregister = registry.register('ui.custom_action', () => ({ ok: true, data: { custom: true } }));
  assert.equal(registry.has('ui.custom_action'), true);
  assert.equal((await registry.execute('ui.custom_action', {})).data.custom, true);
  unregister();
  assert.equal(registry.has('ui.custom_action'), false);
  assert.equal((await registry.execute('ui.custom_action', {})).error.code, ERROR_CODES.UNKNOWN_TOOL);

  const missing = await registry.execute('ui.click', { ref: 'el_deadbeef' });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, ERROR_CODES.STALE_REF);

  dom.body.append(makeEl('div', { id: 'new-node' }, { text: 'changed' }));
  const afterUnrelatedDomChange = await registry.execute('ui.click', { ref: buttonRef });
  assert.equal(afterUnrelatedDomChange.ok, true);

  const buttonEl = registry.getRefs().get(buttonRef).element;
  buttonEl.isConnected = false;
  const afterDisconnect = await registry.execute('ui.click', { ref: buttonRef });
  assert.equal(afterDisconnect.ok, false);
  assert.equal(afterDisconnect.error.code, ERROR_CODES.STALE_REF);
  buttonEl.isConnected = true;

  const second = await registry.execute('ui.snapshot', {});
  const secondRef = second.data.nodes.find((node) => node.tag === 'button').ref;
  route = '#/system';
  const afterRouteChange = await registry.execute('ui.click', { ref: secondRef });
  assert.equal(afterRouteChange.error.code, ERROR_CODES.STALE_REF);

  const third = await registry.execute('ui.snapshot', {});
  const thirdRef = third.data.nodes.find((node) => node.tag === 'button').ref;
  clock += 6000;
  const afterExpiry = await registry.execute('ui.click', { ref: thirdRef });
  assert.equal(afterExpiry.error.code, ERROR_CODES.STALE_REF);
});

test('BACKEND-01: R0 allowlist, R2 whitelist, MCP adapter and sanitized truncation', async () => {
  const calls = [];
  const request = async (url, options = {}) => {
    calls.push({ url, options });
    return {
      ok: true,
      status: 200,
      data: {
        password: 'backend-secret',
        token: 'backend-token',
        nested: { authorization: 'Bearer abcdefgh123456' },
        longText: 'y'.repeat(100),
        list: [1, 2, 3, 4, 5, 6],
      },
    };
  };
  const backend = createBackend({ request, maxString: 32, maxArray: 3 });

  const overview = await backend.execute('api.get', { path: '/api/Overview?limit=5' });
  assert.equal(overview.ok, true);
  assert.equal(calls[0].url, '/Overview?limit=5');
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(overview.data.password, '[REDACTED]');
  assert.equal(overview.data.token, '[REDACTED]');
  assert.equal(overview.data.nested.authorization, '[REDACTED]');
  assert.ok(overview.data.longText.length <= 32);
  assert.match(overview.data.longText, /truncated/);
  assert.equal(overview.data.list.length, 4);

  const before = calls.length;
  const denied = await backend.execute('api.get', { path: '/api/Auth/Login' });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, ERROR_CODES.POLICY_DENIED);
  assert.equal(calls.length, before);

  const traversed = await backend.execute('api.get', { path: '/api/Overview/../Auth/Check' });
  assert.equal(traversed.ok, false);
  assert.equal(calls.length, before);

  const listed = await backend.execute('mcp.list_tools', {});
  assert.equal(listed.ok, true);
  const mcpCall = calls[calls.length - 1];
  assert.equal(mcpCall.url, '/../mcp');
  assert.equal(mcpCall.options.method, 'POST');
  assert.equal(mcpCall.options.body.method, 'tools/list');

  const mcpDenied = await backend.execute('mcp.call_tool', { tool: 'auth_change_credential' });
  assert.equal(mcpDenied.ok, false);
  assert.equal(mcpDenied.error.code, ERROR_CODES.FORBIDDEN_BY_POLICY);

  const started = await backend.execute('plugin_control', { pluginId: 'demo', action: 'start' });
  assert.equal(started.ok, true);
  assert.equal(calls[calls.length - 1].url, '/Plugins/demo/Start');
  assert.equal(calls[calls.length - 1].options.method, 'POST');

  const stopDenied = await backend.execute('plugin_control', { pluginId: 'demo', action: 'stop' });
  assert.equal(stopDenied.ok, false);
  assert.equal(stopDenied.error.code, ERROR_CODES.POLICY_DENIED);

  const workflow = await backend.execute('workflow_run', { workflowId: 'wf-1' });
  assert.equal(workflow.ok, true);
  assert.equal(calls[calls.length - 1].url, '/Workflows/wf-1/Run');
  assert.equal(calls[calls.length - 1].options.method, 'POST');

  const created = await backend.execute('api.create', { path: '/api/Workflows', body: { name: 'demo' } });
  assert.equal(created.ok, true);
  assert.equal(calls[calls.length - 1].url, '/Workflows');
  assert.equal(calls[calls.length - 1].options.method, 'POST');

  const updated = await backend.execute('api.update', { path: '/api/Schedules/sch-1', body: { name: 'job' } });
  assert.equal(updated.ok, true);
  assert.equal(calls[calls.length - 1].url, '/Schedules/sch-1');
  assert.equal(calls[calls.length - 1].options.method, 'PUT');

  const createDenied = await backend.execute('api.create', { path: '/api/Auth/ChangeCredential', body: {} });
  assert.equal(createDenied.ok, false);
  assert.equal(createDenied.error.code, ERROR_CODES.POLICY_DENIED);
});

test('TRANSPORT-01: event envelope validation and session/tab lease requests', async () => {
  const calls = [];
  const request = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.endsWith('/api/sessions')) {
      return { ok: true, status: 201, data: { sessionId: 's_1', mode: 'read_only', state: 'IDLE', controllerClientId: 'tab-test' } };
    }
    return { ok: true, status: 200, data: { sessionId: 's_1', mode: 'read_only', state: 'IDLE' } };
  };
  const transport = createTransport({ request, tabId: 'tab-test' });

  assert.equal(parseEventEnvelope('{bad json').ok, false);
  assert.equal(parseEventEnvelope('{"type":"unknown","sessionId":"s_1"}').ok, false);
  assert.equal(parseEventEnvelope(JSON.stringify({ type: 'hello', sessionId: 'other' }), 's_1').ok, false);
  assert.equal(parseEventEnvelope(JSON.stringify({ type: 'tool_request', sessionId: 's_1', callId: 'c1', name: 'ui.get_route', risk: 'R9' })).ok, false);
  assert.equal(parseEventEnvelope(JSON.stringify({ type: 'hello', sessionId: 's_1' }), 's_1').ok, true);
  assert.equal(parseEventEnvelope(JSON.stringify({ type: 'approval_request', sessionId: 's_1', approvalId: 'a1' })).ok, false);

  const created = await transport.createSession({ mode: 'read_only', title: 'demo' });
  assert.equal(created.ok, true);
  assert.equal(calls[0].url, '/plugins/ui-assistant/api/sessions');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.body.clientId, 'tab-test');
  assert.equal(transport.tabId, 'tab-test');
  assert.equal(transport.getState().sessionId, 's_1');

  await transport.getSession('s_1');
  assert.equal(calls[1].options.method, 'GET');
  assert.match(calls[1].url, /\/plugins\/ui-assistant\/api\/sessions\/s_1\?clientId=tab-test$/);

  await transport.setMode('s_1', 'read_write');
  assert.equal(calls[2].options.method, 'PUT');
  assert.equal(calls[2].options.body.clientId, 'tab-test');
  assert.equal(calls[2].options.body.mode, 'read_write');
  assert.equal(transport.getState().mode, 'read_write');

  const eventsUrl = buildEventsUrl('s_1', 'tab-test');
  assert.match(eventsUrl, /\/plugins\/ui-assistant\/api\/sessions\/s_1\/events\?clientId=tab-test$/);

  const mismatch = await transport.handleEvent({ type: 'state', sessionId: 's_other', state: 'IDLE' });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.code, ERROR_CODES.SESSION_LOCKED);
});

test('TRANSPORT-02: tool_request local policy, approval binding, sanitized tool-results and cancel', async () => {
  const calls = [];
  const request = async (url, options = {}) => {
    calls.push({ url, options });
    return { ok: true, status: 202, data: { accepted: true } };
  };
  const executed = [];
  let nextResult = { ok: true, data: { route: '#/plugins', password: 'leak', longText: 'z'.repeat(80) } };
  const executeTool = async (name, args) => {
    executed.push({ name, args });
    return nextResult;
  };
  const transport = createTransport({
    request,
    tabId: 'tab-test',
    executeTool,
    maxString: 24,
    toolTimeoutMs: 5000,
  });
  await transport.handleEvent({ type: 'hello', sessionId: 's_1', session: { sessionId: 's_1', mode: 'read_only', state: 'IDLE' } });

  const okResult = await transport.handleEvent({
    type: 'tool_request', sessionId: 's_1', callId: 'c1', name: 'ui.get_route', arguments: {}, risk: 'R0',
  });
  assert.equal(okResult.ok, true);
  assert.equal(executed.length, 1);
  assert.equal(executed[0].name, 'ui.get_route');
  const posted = calls[calls.length - 1];
  assert.equal(posted.url, '/plugins/ui-assistant/api/sessions/s_1/tool-results');
  assert.equal(posted.options.method, 'POST');
  assert.equal(posted.options.body.clientId, 'tab-test');
  assert.equal(posted.options.body.callId, 'c1');
  assert.equal(posted.options.body.ok, true);
  assert.equal(posted.options.body.data.password, '[REDACTED]');
  assert.ok(posted.options.body.data.longText.length <= 24);

  const deniedReadOnly = await transport.handleEvent({
    type: 'tool_request', sessionId: 's_1', callId: 'c2', name: 'ui.navigate', arguments: { route: '#/system' }, risk: 'R1',
  });
  assert.equal(deniedReadOnly.ok, false);
  assert.equal(deniedReadOnly.error.code, ERROR_CODES.POLICY_DENIED);
  assert.equal(executed.length, 1);
  const deniedPost = calls[calls.length - 1].options.body;
  assert.equal(deniedPost.ok, false);
  assert.equal(deniedPost.error.code, ERROR_CODES.POLICY_DENIED);
  assert.equal(deniedPost.meta.deniedBy, 'client_policy');

  await transport.handleEvent({ type: 'hello', sessionId: 's_1', session: { sessionId: 's_1', mode: 'read_write', state: 'IDLE' } });
  const missingApproval = await transport.handleEvent({
    type: 'tool_request', sessionId: 's_1', callId: 'c3', name: 'plugin_control', arguments: { pluginId: 'demo', action: 'start' }, risk: 'R2',
  });
  assert.equal(missingApproval.error.code, ERROR_CODES.APPROVAL_MISMATCH);
  assert.equal(executed.length, 1);

  await transport.handleEvent({
    type: 'approval_request', sessionId: 's_1', approvalId: 'a1', callId: 'c4', tool: 'plugin_control', risk: 'R2', argsSummary: 'start demo', argsHash: 'hash-a1',
  });
  await transport.handleEvent({ type: 'approval_resolved', sessionId: 's_1', approvalId: 'a1', callId: 'c4', status: 'approved' });
  nextResult = { ok: true, data: { started: true } };
  const approvedCall = await transport.handleEvent({
    type: 'tool_request', sessionId: 's_1', callId: 'c4', name: 'plugin_control', arguments: { pluginId: 'demo', action: 'start' }, risk: 'R2', approvalId: 'a1',
  });
  assert.equal(approvedCall.ok, true);
  assert.equal(executed.length, 2);
  assert.equal(calls[calls.length - 1].options.body.ok, true);

  await transport.handleEvent({
    type: 'approval_request', sessionId: 's_1', approvalId: 'a2', callId: 'c5', tool: 'plugin_control', risk: 'R2', argsSummary: 'x', argsHash: 'good-hash',
  });
  const tampered = await transport.handleEvent({
    type: 'tool_request', sessionId: 's_1', callId: 'c5', name: 'plugin_control', arguments: {}, risk: 'R2', approvalId: 'a2', argsHash: 'bad-hash',
  });
  assert.equal(tampered.ok, false);
  assert.equal(tampered.error.code, ERROR_CODES.APPROVAL_MISMATCH);
  assert.equal(executed.length, 2);

  await transport.handleEvent({
    type: 'approval_request', sessionId: 's_1', approvalId: 'a3', callId: 'c6', tool: 'terminal_execute_command', risk: 'R3', argsSummary: 'ls', argsHash: 'hash-r3',
  });
  const r3Blocked = await transport.handleEvent({
    type: 'tool_request', sessionId: 's_1', callId: 'c6', name: 'terminal_execute_command', arguments: { command: 'ls' }, risk: 'R3', approvalId: 'a3',
  });
  assert.equal(r3Blocked.ok, false);
  assert.equal(r3Blocked.error.code, ERROR_CODES.POLICY_DENIED);

  const r3Transport = createTransport({ request, tabId: 'tab-r3', executeTool, allowR3: true, toolTimeoutMs: 5000 });
  await r3Transport.handleEvent({ type: 'hello', sessionId: 's_2', session: { sessionId: 's_2', mode: 'read_write', state: 'IDLE' } });
  await r3Transport.handleEvent({
    type: 'approval_request', sessionId: 's_2', approvalId: 'a4', callId: 'c7', tool: 'terminal_execute_command', risk: 'R3', argsSummary: 'ls', argsHash: 'hash-r3-ok',
  });
  nextResult = { ok: true, data: { output: 'ok' } };
  const r3Allowed = await r3Transport.handleEvent({
    type: 'tool_request', sessionId: 's_2', callId: 'c7', name: 'terminal_execute_command', arguments: { command: 'ls' }, risk: 'R3', approvalId: 'a4',
  });
  assert.equal(r3Allowed.ok, true);
  r3Transport.close();

  let releasePending;
  const slowExecute = () => new Promise((resolve) => { releasePending = resolve; });
  const cancelTransport = createTransport({ request, tabId: 'tab-cancel', executeTool: slowExecute, toolTimeoutMs: 10000 });
  const pending = cancelTransport.handleEvent({
    type: 'tool_request', sessionId: 's_3', callId: 'c8', name: 'ui.get_route', arguments: {}, risk: 'R0', deadlineMs: 5000,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  await cancelTransport.handleEvent({ type: 'cancel_tool', sessionId: 's_3', callId: 'c8', reason: 'timeout' });
  const cancelled = await pending;
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.error.code, ERROR_CODES.CANCELLED);
  releasePending?.({ ok: true, data: {} });
  cancelTransport.close();
  transport.close();
});

test('TRANSPORT-03: SSE open, heartbeat/error reconnect backoff and manual close', async () => {
  const sources = [];
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      this.closed = false;
      sources.push(this);
    }
    addEventListener(type, handler) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(handler);
    }
    emit(type, payload) {
      for (const handler of this.listeners.get(type) || []) handler({ data: JSON.stringify(payload) });
    }
    close() { this.closed = true; }
  }
  const request = async () => ({ ok: true, status: 202, data: { accepted: true } });
  const transport = createTransport({
    request,
    tabId: 'tab-sse',
    EventSourceImpl: FakeEventSource,
    reconnectDelays: [10],
    heartbeatTimeoutMs: 25,
  });
  const seen = [];
  transport.connectEvents('s_9', { hello: (event) => seen.push(event.sessionId), connection: (status) => seen.push(status.status) });
  assert.equal(sources.length, 1);
  assert.match(sources[0].url, /\/plugins\/ui-assistant\/api\/sessions\/s_9\/events\?clientId=tab-sse&delivery=1$/);
  sources[0].onopen();
  assert.equal(transport.getState().connected, true);
  sources[0].emit('hello', { type: 'hello', sessionId: 's_9', session: { sessionId: 's_9', mode: 'read_only' } });
  assert.ok(seen.includes('connected'));
  assert.ok(seen.includes('s_9'));

  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.ok(sources.length >= 2, 'heartbeat timeout should trigger reconnect');
  sources[sources.length - 1].onerror();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(sources.length >= 3, 'error should trigger reconnect with backoff');
  const countBeforeClose = sources.length;
  transport.closeEvents();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(sources.length, countBeforeClose, 'manual close must stop reconnecting');
});

test('BACKEND-02: case-insensitive read allowlist, semantic operations and expanded endpoints', async () => {
  const calls = [];
  const request = async (url, options = {}) => {
    calls.push({ url, options });
    return { ok: true, status: 200, data: { ok: true } };
  };
  const backend = createBackend({ request });
  for (const path of ['/api/plugins', '/api/Plugins', '/API/PLUGINS', '/api/plugins/?search=x']) {
    const result = await backend.execute('api.get', { path });
    assert.equal(result.ok, true, `${path} should be allowed`);
    assert.match(calls[calls.length - 1].url, /^\/Plugins(\?search=x)?$/);
  }
  const examples = [
    ['/api/plugins/demo', '/Plugins/demo'],
    ['/api/Commands/demo/History', '/Commands/demo/History'],
    ['/api/SmbMounts?limit=5', '/SmbMounts?limit=5'],
    ['/api/rclonemounts/Support', '/RcloneMounts/Support'],
    ['/api/History', '/History'],
    ['/api/systemstatus/history', '/SystemStatus/History'],
    ['/api/Gateway/Routes', '/Gateway/Routes'],
    ['/api/logs/files', '/Logs/Files'],
    ['/api/EasyTier/Engine/Status', '/EasyTier/Engine/Status'],
  ];
  for (const [path, expected] of examples) {
    const result = await backend.execute('api.get', { path });
    assert.equal(result.ok, true, `${path} should be allowed`);
    assert.equal(calls[calls.length - 1].url, expected);
  }
  const byOperation = await backend.execute('api.get', { operation: 'plugins.list' });
  assert.equal(byOperation.ok, true);
  assert.equal(calls[calls.length - 1].url, '/Plugins');
  for (const deniedPath of ['/api/Auth/Login', '/api/api-keys', '/api/plugins/demo/Storage/Kv', '/api/plugins/demo/Config', '/api/Overview/../Auth/Check']) {
    const before = calls.length;
    const denied = await backend.execute('api.get', { path: deniedPath });
    assert.equal(denied.ok, false, `${deniedPath} must be denied`);
    assert.equal(denied.error.code, ERROR_CODES.POLICY_DENIED);
    assert.equal(calls.length, before);
  }
});

test('REG-03: 200-node snapshot, selector/keyword/offset/limit filters and semantic cards', async () => {
  const linked = [];
  const makeNode = (tag, attrs = {}, text = '') => {
    const element = makeEl(tag, attrs, { text });
    element.isConnected = true;
    linked.push(element);
    return element;
  };
  const body = makeNode('body');
  for (let i = 0; i < 220; i += 1) body.append(makeNode('button', { 'aria-label': `Action ${i}` }, `Action ${i}`));
  const doc = { title: 'Plugins', body, querySelector: () => null };
  const registry = createUiRegistry({ document: doc, getRoute: () => ({ route: '#/plugins', title: 'Plugins' }), navigate: () => {}, now: () => 1000 });
  const large = await registry.execute('ui.snapshot', { maxNodes: 200 });
  assert.equal(large.ok, true);
  assert.equal(large.data.nodes.length, 200);
  assert.equal(large.data.truncated, true);
  assert.ok(large.data.totalNodes >= 220);
  assert.ok(large.data.nodes[0].ref);

  const cardsBody = makeNode('body');
  const list = makeNode('div', { id: 'cards', 'data-assistant-region': 'plugins' });
  for (const name of ['Alpha', 'Beta', 'Gamma']) {
    const card = makeNode('div', { 'data-assistant-card': 'true', 'data-assistant-title': `Plugin ${name}` });
    card.append(makeNode('h3', {}, `Plugin ${name}`));
    card.append(makeNode('button', {}, `Open ${name}`));
    card.append(makeNode('button', { 'aria-label': 'Delete' }, '删除'));
    list.append(card);
  }
  cardsBody.append(list);
  const cardsDoc = {
    title: 'Plugins',
    body: cardsBody,
    querySelector(selector) { if (selector === '###') throw new Error('invalid selector'); return selector === '#cards' ? list : null; },
  };
  const cardRegistry = createUiRegistry({ document: cardsDoc, getRoute: () => ({ route: '#/plugins', title: 'Plugins' }), navigate: () => {}, now: () => 1000 });
  const scoped = await cardRegistry.execute('ui.snapshot', { selector: '#cards' });
  assert.equal(scoped.ok, true);
  const betaCard = scoped.data.nodes.find((node) => node.title === 'Plugin Beta');
  assert.ok(betaCard, 'semantic card title should be extracted');
  assert.deepEqual(betaCard.actions, ['Open Beta', 'Delete']);
  assert.ok(scoped.data.nodes.some((node) => node.tag === 'button' && node.text === 'Open Beta'));

  const filtered = await cardRegistry.execute('ui.snapshot', { selector: '#cards', keyword: 'beta' });
  assert.equal(filtered.ok, true);
  assert.ok(filtered.data.matchedNodes > 0 && filtered.data.matchedNodes < filtered.data.totalNodes);
  assert.ok(filtered.data.nodes.every((node) => JSON.stringify(node).toLowerCase().includes('beta')));
  assert.ok(filtered.data.nodes.some((node) => node.title === 'Plugin Beta'));

  const page = await cardRegistry.execute('ui.snapshot', { selector: '#cards', offset: 1, limit: 2 });
  assert.equal(page.ok, true);
  assert.equal(page.data.nodes.length, 2);
  assert.equal(page.data.offset, 1);
  assert.equal(page.data.limit, 2);
  assert.equal(page.data.truncated, true);
  assert.notEqual(page.data.nodes[0].ref, scoped.data.nodes[0].ref);

  const invalid = await cardRegistry.execute('ui.snapshot', { selector: '###' });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, ERROR_CODES.INVALID_SCHEMA);

  const navigated = [];
  const pageRegistry = createUiRegistry({
    document: cardsDoc,
    getRoute: () => ({ route: '#/plugins', title: 'Plugins' }),
    navigate: (route) => navigated.push(route),
    now: () => 1000,
  });
  const opened = await pageRegistry.execute('ui.open_page', { page: 'system' });
  assert.equal(opened.ok, true);
  assert.deepEqual(navigated, ['#/system']);
  assert.equal((await pageRegistry.execute('ui.open_page', { page: 'unknown' })).ok, false);
});

test('MARKDOWN-01: safe Markdown rendering, tables, code blocks and XSS sanitization', () => {
  const rendered = renderMarkdown([
    '# Title',
    '',
    'Hello **bold** and *italic* with `code` and [docs](https://example.com/docs).',
    '',
    '- one',
    '- two',
    '',
    '| Name | Value |',
    '| --- | --- |',
    '| a | 1 |',
    '',
    '```js',
    'const x = 1;',
    '```',
  ].join('\n'));
  assert.match(rendered, /<h1 class="assistant-md-heading[^"]*">Title<\/h1>/);
  assert.match(rendered, /<strong>bold<\/strong>/);
  assert.match(rendered, /<em>italic<\/em>/);
  assert.match(rendered, /<code class="assistant-md-inline-code[^"]*">code<\/code>/);
  assert.match(rendered, /<a[^>]+href="https:\/\/example.com\/docs"[^>]+target="_blank"[^>]+rel="noopener noreferrer"/);
  assert.match(rendered, /<ul class="assistant-md-list[^"]*"><li>one<\/li><li>two<\/li><\/ul>/);
  assert.match(rendered, /<div class="assistant-table-wrap[^"]*assistant-md-table-wrap[^"]*max-w-full[^"]*overflow-x-auto[^"]*">/);
  assert.match(rendered, /<table class="assistant-md-table[^"]*">/);
  assert.match(rendered, /<th[^>]*>Name<\/th><th[^>]*>Value<\/th>/);
  assert.match(rendered, /<td[^>]*>a<\/td><td[^>]*>1<\/td>/);
  assert.match(rendered, /<span class="assistant-code-lang[^"]*">js<\/span>/);
  assert.match(rendered, /data-copy-code="true"/);
  assert.match(rendered, /<code class="language-js">const x = 1;<\/code>/);

  const xss = renderMarkdown([
    '<script>alert(1)</script>',
    '<img src=x onerror="alert(1)">',
    '[click](javascript:alert(1))',
    '[data](data:text/html;base64,PHNjcmlwdD4=)',
    '<a href="javascript:alert(1)">raw</a>',
  ].join('\n\n'));
  assert.doesNotMatch(xss, /<script/i);
  assert.doesNotMatch(xss, /<img/i);
  assert.doesNotMatch(xss, /href="javascript:/i);
  assert.doesNotMatch(xss, /href="data:/i);
  assert.match(xss, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.equal(sanitizeUrl('javascript:alert(1)'), '');
  assert.equal(sanitizeUrl('data:text/html,x'), '');
  assert.equal(sanitizeUrl('https://example.com/x'), 'https://example.com/x');
});

test('MARKDOWN-02: table wrapped in independent scroll container with styled cells and sanitized content', () => {
  const rendered = renderMarkdown([
    '| 类型 | 权限 | 说明 |',
    '| --- | --- | --- |',
    '| SMB · RO | 只读 | <script>alert(1)</script> [x](javascript:alert(1)) [ok](https://example.com/a) **粗** |',
  ].join('\n'));
  assert.match(rendered, /^<div class="assistant-table-wrap assistant-md-table-wrap my-2 max-w-full overflow-x-auto rounded-lg border border-line-subtle"><table class="assistant-md-table w-max min-w-full border-collapse text-xs">/);
  assert.match(rendered, /<\/table><\/div>$/);
  assert.match(rendered, /<th[^>]*px-2\.5 py-1\.5[^>]*bg-surface-1[^>]*whitespace-nowrap[^>]*>类型<\/th>/);
  assert.match(rendered, /<td[^>]*px-2\.5 py-1\.5[^>]*whitespace-nowrap[^>]*>SMB · RO<\/td>/);
  assert.doesNotMatch(rendered, /<script/i);
  assert.match(rendered, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(rendered, /href="javascript:/i);
  assert.match(rendered, /<a[^>]+href="https:\/\/example\.com\/a"[^>]*>ok<\/a>/);
  assert.match(rendered, /<strong>粗<\/strong>/);
  assert.equal((rendered.match(/assistant-table-wrap/g) || []).length, 1);
});

test('CARDS-01: thinking/tool card state machine, risk badges and history replay mapping', () => {
  assert.equal(riskMetaOf('R0').cls, 'badge-info');
  assert.equal(riskMetaOf('R1').cls, 'badge-action');
  assert.equal(riskMetaOf('R2').cls, 'badge-warning');
  assert.equal(riskMetaOf('R3').cls, 'badge-danger');

  const assistant = createAssistantMessage('m_thinking');
  appendThinkingDelta(assistant, 'abc');
  appendThinkingDelta(assistant, 'def');
  assert.equal(assistant.thinking, 'abcdef');
  assert.equal(assistant.thinkingStreaming, true);
  appendAssistantDelta(assistant, 'answer');
  assert.equal(assistant.text, 'answer');
  assert.equal(assistant.streaming, true);
  completeAssistantMessage(assistant, { durationMs: 1250, usage: { totalTokens: 12 } });
  assert.equal(assistant.thinkingStreaming, false);
  assert.equal(assistant.streaming, false);
  assert.equal(assistant.durationMs, 1250);
  assert.equal(assistant.usage.totalTokens, 12);
  const cancelled = cancelAssistantMessage(createAssistantMessage('m_c'), 'user_cancelled');
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.streaming, false);

  const card = createToolCard({
    callId: 'c1', name: 'plugin_control', title: '启动插件', risk: 'R2', riskReason: '写操作',
    argsSummary: 'start demo', arguments: { pluginId: 'demo', action: 'start' },
  }, 1000);
  assert.equal(card.status, 'running');
  assert.equal(card.startedAt, 1000);
  assert.equal(toolStatusMeta(card).label, '执行中…');
  applyToolResult(card, { callId: 'c1', ok: true, durationMs: 321, summary: 'ok', preview: '{"started":true}', truncated: true });
  assert.equal(card.status, 'ok');
  assert.equal(card.durationMs, 321);
  assert.equal(card.preview, '{"started":true}');
  assert.equal(card.truncated, true);
  assert.equal(toolStatusMeta(card).label, '已完成');
  const failed = applyToolResult(createToolCard({ callId: 'c2', name: 'ui.click', risk: 'R1' }, 1000), {
    ok: false, durationMs: 10, error: { code: 'STALE_REF', message: 'stale' },
  });
  assert.equal(failed.status, 'error');
  assert.equal(toolStatusMeta(failed).label, '失败');
  const cancelledCard = applyCancelTool(createToolCard({ callId: 'c3', name: 'ui.snapshot', risk: 'R0' }, 1000), { reason: 'timeout' });
  assert.equal(cancelledCard.status, 'cancelled');
  assert.equal(toolStatusMeta(cancelledCard).label, '已取消');

  const replay = historyRecordsToMessages([
    { kind: 'message', role: 'user', content: 'hello', messageId: 'u1' },
    { kind: 'message', role: 'assistant', content: 'hi', messageId: 'a1' },
    { kind: 'tool', callId: 'c9', toolName: 'ui.snapshot', title: '快照', risk: 'R0', argsSummary: '{}', ok: true, durationMs: 5, messageId: 'a1' },
  ]);
  assert.equal(replay.length, 2);
  assert.equal(replay[1].toolCards.length, 1);
  assert.equal(replay[1].toolCards[0].status, 'ok');
});

test('TRANSPORT-04: thinking/phase events, cancel-turn and history session requests', async () => {
  const calls = [];
  const request = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.endsWith('/history?clientId=tab-h')) return { ok: true, status: 200, data: { sessionId: 's_1', messages: [] } };
    if (url.endsWith('/cancel-turn')) return { ok: true, status: 202, data: { cancelled: true, state: 'IDLE' } };
    return { ok: true, status: 200, data: [] };
  };
  const transport = createTransport({ request, tabId: 'tab-h' });
  const events = [];
  transport.connectEvents('s_1', { onEvent: (type, payload) => events.push({ type, payload }) });
  await transport.handleEvent({ type: 'thinking_delta', sessionId: 's_1', messageId: 'm1', delta: '思考' });
  await transport.handleEvent({ type: 'phase', sessionId: 's_1', phase: 'thinking' });
  await transport.handleEvent({ type: 'turn_cancelled', sessionId: 's_1', messageId: 'm1', reason: 'user_cancelled' });
  assert.ok(events.some((item) => item.type === 'thinking_delta' && item.payload.delta === '思考'));
  assert.ok(events.some((item) => item.type === 'phase' && item.payload.phase === 'thinking'));
  assert.ok(events.some((item) => item.type === 'turn_cancelled' && item.payload.reason === 'user_cancelled'));

  const listed = await transport.listSessions(20);
  assert.equal(listed.ok, true);
  assert.equal(calls[calls.length - 1].url, '/plugins/ui-assistant/api/sessions?limit=20');
  assert.equal(calls[calls.length - 1].options.method, 'GET');

  const history = await transport.getHistory('s_1');
  assert.equal(history.ok, true);
  assert.equal(calls[calls.length - 1].url, '/plugins/ui-assistant/api/sessions/s_1/history?clientId=tab-h');

  const cancelled = await transport.cancelTurn('s_1');
  assert.equal(cancelled.ok, true);
  assert.equal(calls[calls.length - 1].url, '/plugins/ui-assistant/api/sessions/s_1/cancel-turn');
  assert.equal(calls[calls.length - 1].options.method, 'POST');
  assert.equal(calls[calls.length - 1].options.body.clientId, 'tab-h');

  assert.equal(parseEventEnvelope(JSON.stringify({ type: 'thinking_delta', sessionId: 's_1', delta: 'x' }), 's_1').ok, true);
  assert.equal(parseEventEnvelope(JSON.stringify({ type: 'thinking_delta', sessionId: 's_1' }), 's_1').ok, false);
  assert.equal(parseEventEnvelope(JSON.stringify({ type: 'phase', sessionId: 's_1', phase: 'streaming' }), 's_1').ok, true);
  assert.equal(parseEventEnvelope(JSON.stringify({ type: 'phase', sessionId: 's_1' }), 's_1').ok, false);
  assert.equal(parseEventEnvelope(JSON.stringify({ type: 'turn_cancelled', sessionId: 's_1', reason: 'user_cancelled' }), 's_1').ok, true);
  transport.close();
});

test('TRANSPORT-05: ui.snapshot nodes array beyond 50 survives tool-result sanitization', async () => {
  const request = async () => ({ ok: true, status: 202, data: { accepted: true } });
  let posted = null;
  const transport = createTransport({
    request: async (url, options) => { if (String(url).endsWith('/tool-results')) posted = options.body; return request(url, options); },
    tabId: 'tab-big',
    executeTool: async () => ({
      ok: true,
      data: { route: '#/plugins', nodes: Array.from({ length: 200 }, (_, index) => ({ ref: `el_${index}`, tag: 'button', text: `Action ${index}` })) },
    }),
  });
  await transport.handleEvent({ type: 'hello', sessionId: 's_big', session: { sessionId: 's_big', mode: 'read_only', state: 'IDLE' } });
  const result = await transport.handleEvent({
    type: 'tool_request', sessionId: 's_big', callId: 'c_big', name: 'ui.snapshot', arguments: { maxNodes: 200 }, risk: 'R0',
  });
  assert.equal(result.ok, true);
  assert.equal(result.data.nodes.length, 200);
  assert.equal(posted.ok, true);
  assert.equal(posted.data.nodes.length, 200);
  assert.equal(posted.data.nodes[199].ref, 'el_199');
  transport.close();
});


test('POLICY-03: auto_approve allows server autoApproved R1/R2 and still forbids R4', async () => {
  assert.equal(MODE.AUTO_APPROVE, 'auto_approve');
  const r2 = evaluatePolicy({ risk: RISK.R2, mode: MODE.AUTO_APPROVE, autoApproved: true });
  assert.equal(r2.allowed, true);
  assert.equal(r2.autoApproved, true);
  assert.equal(evaluatePolicy({ risk: RISK.R1, mode: MODE.AUTO_APPROVE, autoApproved: true }).allowed, true);
  const missingMarker = evaluatePolicy({ risk: RISK.R2, mode: MODE.AUTO_APPROVE });
  assert.equal(missingMarker.allowed, false);
  assert.equal(missingMarker.code, ERROR_CODES.POLICY_DENIED);
  assert.equal(evaluatePolicy({ risk: RISK.R3, mode: MODE.AUTO_APPROVE, autoApproved: true, allowR3: false }).code, ERROR_CODES.POLICY_DENIED);
  assert.equal(evaluatePolicy({ risk: RISK.R3, mode: MODE.AUTO_APPROVE, autoApproved: true, allowR3: true }).allowed, true);
  for (const autoApproved of [true, false]) {
    const r4 = evaluatePolicy({ risk: RISK.R4, mode: MODE.AUTO_APPROVE, autoApproved });
    assert.equal(r4.allowed, false);
    assert.equal(r4.code, ERROR_CODES.FORBIDDEN_BY_POLICY);
  }

  const calls = [];
  const request = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.endsWith('/api/sessions')) return { ok: true, status: 201, data: { sessionId: 's_auto', mode: 'auto_approve', state: 'IDLE' } };
    return { ok: true, status: 202, data: { accepted: true } };
  };
  const executed = [];
  const transport = createTransport({
    request,
    tabId: 'tab-auto',
    executeTool: async (name) => { executed.push(name); return { ok: true, data: { ok: true } }; },
  });
  await transport.createSession({ mode: 'auto_approve', title: 'demo' });
  assert.equal(calls[0].options.body.mode, 'auto_approve');
  assert.equal(transport.getState().mode, 'auto_approve');
  await transport.handleEvent({ type: 'hello', sessionId: 's_auto', session: { sessionId: 's_auto', mode: 'auto_approve', state: 'IDLE' } });
  const autoR2 = await transport.handleEvent({
    type: 'tool_request', sessionId: 's_auto', callId: 'c1', name: 'plugin_control', arguments: { pluginId: 'demo', action: 'start' }, risk: 'R2', autoApproved: true,
  });
  assert.equal(autoR2.ok, true);
  assert.deepEqual(executed, ['plugin_control']);
  const autoR4 = await transport.handleEvent({
    type: 'tool_request', sessionId: 's_auto', callId: 'c2', name: 'auth.change_credential', arguments: {}, risk: 'R4', autoApproved: true,
  });
  assert.equal(autoR4.ok, false);
  assert.equal(autoR4.error.code, ERROR_CODES.FORBIDDEN_BY_POLICY);
  assert.equal(executed.length, 1);
  transport.close();
});

test('LAYOUT-01: three-state layout, fixed default height, persisted width/height and top-edge resize', async () => {
  const store = new Map();
  const listeners = new Map();
  const win = {
    innerHeight: 900,
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
    removeEventListener(type, fn) { listeners.set(type, (listeners.get(type) || []).filter((item) => item !== fn)); },
  };
  const context = vm.createContext({ window: win });
  const source = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantPanelLayout.js', import.meta.url), 'utf8');
  const module = new vm.SourceTextModule(source, { context });
  const deps = {
    vue: { computed, ref, onUnmounted() {} },
    '../api/client.js': {
      readUiStorage: (key, fallback) => (store.has(key) ? store.get(key) : fallback),
      writeUiStorage: (key, value) => { store.set(key, value); return true; },
    },
  };
  await module.link((name) => {
    const values = deps[name];
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    }, { context });
  });
  await module.evaluate();
  const {
    useAssistantPanelLayout, clampPanelHeight, DEFAULT_PANEL_HEIGHT,
    resolveAssistantPanelClass, FLOAT_PANEL_CLASS, DOCK_PANEL_CLASS, FULLSCREEN_PANEL_CLASS,
  } = module.namespace;
  assert.equal(DEFAULT_PANEL_HEIGHT, 'clamp(500px, 74vh, 780px)');
  assert.equal(resolveAssistantPanelClass('float'), FLOAT_PANEL_CLASS);
  assert.equal(resolveAssistantPanelClass('dock'), DOCK_PANEL_CLASS);
  assert.equal(resolveAssistantPanelClass('fullscreen'), FULLSCREEN_PANEL_CLASS);
  assert.match(FLOAT_PANEL_CLASS, /bottom-\[calc\(var\(--tabbar-height,64px\)\+env\(safe-area-inset-bottom,0px\)\+0\.75rem\)\]/);
  assert.match(FLOAT_PANEL_CLASS, /max-h-\[calc\(100dvh-var\(--tabbar-height,64px\)-env\(safe-area-inset-bottom,0px\)-0\.75rem-env\(safe-area-inset-top,0px\)-0\.75rem\)\]/);
  assert.doesNotMatch(FLOAT_PANEL_CLASS, /84px/, '展开面板不再为底层 .fab 预留 84px 空档');
  assert.match(FLOAT_PANEL_CLASS, /md:bottom-20/);
  assert.match(FLOAT_PANEL_CLASS, /md:max-h-\[calc\(100dvh-5rem-env\(safe-area-inset-top,0px\)-0\.75rem\)\]/);
  assert.match(DOCK_PANEL_CLASS, /top-12 right-0 bottom-0/);
  assert.match(FULLSCREEN_PANEL_CLASS, /inset-0/);
  assert.match(FULLSCREEN_PANEL_CLASS, /h-\[100dvh\]/);
  assert.equal(clampPanelHeight(100), 360);
  assert.equal(clampPanelHeight(5000), 1200);

  const layout = useAssistantPanelLayout({});
  assert.equal(layout.layout.value, 'float');
  assert.equal(layout.fullscreen.value, false);
  assert.equal(layout.panelStyle.value.height, DEFAULT_PANEL_HEIGHT);
  assert.equal(layout.panelStyle.value.width, '416px');

  layout.setLayout('dock');
  assert.equal(layout.layout.value, 'dock');
  assert.equal(layout.fullscreen.value, false);
  assert.equal(layout.panelStyle.value.height, undefined);
  assert.equal(store.get('lwt_ui_assistant_panel_layout'), 'dock');

  layout.setLayout('fullscreen');
  assert.equal(layout.fullscreen.value, true);
  assert.deepEqual({ ...layout.panelStyle.value }, {});

  layout.setLayout('float');
  layout.startHeightResize({
    button: 0,
    clientY: 600,
    currentTarget: { parentElement: { getBoundingClientRect: () => ({ height: 500 }) } },
  });
  for (const fn of listeners.get('pointermove') || []) fn({ clientY: 420 });
  for (const fn of listeners.get('pointerup') || []) fn({});
  assert.equal(layout.height.value, 680);
  assert.equal(store.get('lwt_ui_assistant_panel_height'), 680);
  assert.equal(layout.panelStyle.value.height, '680px');
});

test('REG-04: ui.snapshot and ref signatures exclude the assistant panel itself', async () => {
  const body = makeEl('body');
  const action = makeEl('button', { 'aria-label': '刷新' }, { text: '刷新' });
  const panel = makeEl('section', { role: 'dialog', 'aria-label': '通用AI助手', 'data-assistant-panel': 'true' });
  panel.append(makeEl('button', { 'aria-label': '停止生成' }, { text: '停止' }).withText('停止'));
  panel.append(makeEl('div', {}, { text: '思考中 3351 字' }));
  body.append(action);
  body.append(panel);
  const doc = { title: 'Plugins', body, querySelector: () => null };
  let clock = 1000;
  const registry = createUiRegistry({ document: doc, getRoute: () => ({ route: '#/plugins', title: 'Plugins' }), now: () => clock, refTtlMs: 5000 });
  const first = await registry.execute('ui.snapshot', {});
  assert.equal(first.ok, true);
  assert.equal(JSON.stringify(first.data).includes('思考中'), false);
  assert.equal(JSON.stringify(first.data).includes('停止生成'), false);
  const ref = first.data.nodes.find((node) => (node.ariaLabel || '') === '刷新').ref;
  panel.append(makeEl('div', {}, { text: '助手新输出' }));
  clock += 10;
  const click = await registry.execute('ui.click', { ref });
  assert.equal(click.ok, true, 'assistant panel mutations must not invalidate page refs');
});

async function loadAssistantContextModule() {
  const source = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantPanelContext.js', import.meta.url), 'utf8');
  const context = vm.createContext({});
  const module = new vm.SourceTextModule(source, { context });
  const deps = { vue: { computed, ref }, './AssistantContextState.js': AssistantContextState };
  await module.link((name) => {
    const values = deps[name];
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    }, { context });
  });
  await module.evaluate();
  return module.namespace;
}

async function loadAssistantSessionModule({ storedId = '' } = {}) {
  const source = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantPanelSession.js', import.meta.url), 'utf8');
  const context = vm.createContext({ setTimeout, clearTimeout, setInterval, clearInterval, window: undefined, document: undefined });
  const module = new vm.SourceTextModule(source, { context });
  const panelContext = await loadAssistantContextModule();
  const deps = {
    vue: { computed, ref, onUnmounted() {} },
    './transport.js': { createTransport: () => { throw new Error('unexpected transport'); } },
    './policy.js': { isValidMode: (value) => ['read_only', 'read_write', 'auto_approve'].includes(value) },
    './AssistantPanelHistory.js': {
      useAssistantHistory: () => ({
        historyOpen: ref(false), historyItems: ref([]), historyLoading: ref(false),
        toggleHistory() {}, refreshHistory() {}, selectHistory() {},
      }),
    },
    './AssistantPanelContext.js': panelContext,
    './AssistantCommands.js': AssistantCommands,
    './AssistantPanelAttachments.js': {
      useAssistantAttachments: () => ({
        pending: ref([]), uploading: ref(false),
        addFiles: async () => [], addSiteFile: async () => null, captureScreen: async () => null,
        remove() {}, clear() {}, snapshot: () => [],
        uploadList: async () => ({ ok: true, ids: [], metas: [], inline: [], display: [] }),
      }),
    },
    './AssistantSessionStorage.js': {
      readActiveSessionId: () => storedId, writeActiveSessionId() {}, clearActiveSessionId() {},
    },
    './AssistantCardState.js': AssistantCardState,
  };
  await module.link((name) => {
    const values = deps[name];
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    }, { context });
  });
  await module.evaluate();
  return module.namespace;
}

async function loadAssistantPanelModule() {
  const source = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantPanel.js', import.meta.url), 'utf8');
  const context = vm.createContext({});
  const module = new vm.SourceTextModule(source, { context });
  const compactSpy = [];
  const fakeSession = {
    mode: ref('read_only'), offline: ref(false), connecting: ref(false), busy: ref(false), status: ref('idle'),
    connection: ref('idle'), contextUsage: ref(null), compacting: ref(false), canCompact: ref(true),
    compactContext: () => { compactSpy.push(true); return Promise.resolve(true); },
    applyPreset: (prompt) => { compactSpy.push(prompt); return Promise.resolve(); },
  };
  const dockUpdates = [];
  const deps = {
    vue: { computed, defineComponent: (options) => options, watch: () => {}, onUnmounted: () => {} },
    '../store/floatingActions.js': { useFloatingActionRegistration: (descriptor) => { fakeSession._dockDescriptor = descriptor; return { update: (patch) => dockUpdates.push(patch), unregister() {}, setVisible() {} }; } },
    '../store/assistantPanelState.js': { bindAssistantPanelController: () => () => {}, syncAssistantPanelState: () => {} },
    '../components/AppIcon.js': { default: { name: 'AppIcon' } },
    './AssistantMessages.js': { default: { name: 'AssistantMessages' } },
    './AssistantComposer.js': { default: { name: 'AssistantComposer' } },
    './AssistantHistory.js': { default: { name: 'AssistantHistory' } },
    './AssistantContextBar.js': { default: { name: 'AssistantContextBar' } },
    './AssistantLightbox.js': { default: { name: 'AssistantLightbox' }, useAssistantLightbox: () => ({ open: ref(false), items: ref([]), index: ref(0), openAt: () => {}, close: () => {}, setIndex: () => {} }) },
    './AssistantPanelSession.js': { useAssistantSession: () => fakeSession },
    './AssistantPanelLayout.js': {
      useAssistantPanelLayout: () => ({ open: ref(false), toggleOpen() {}, layout: ref('float'), panelStyle: {}, fullscreen: ref(false) }),
      resolveAssistantPanelClass: () => 'fixed right-3 z-modal rounded-xl',
    },
  };
  await module.link((name) => {
    const values = deps[name];
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    }, { context });
  });
  await module.evaluate();
  return { panel: module.namespace.default, namespace: module.namespace, fakeSession, compactSpy, dockUpdates };
}

async function loadAssistantLightboxModule() {
  const source = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantLightbox.js', import.meta.url), 'utf8');
  const context = vm.createContext({});
  const module = new vm.SourceTextModule(source, { context });
  const deps = {
    vue: { computed, defineComponent: (options) => options, onUnmounted() {}, ref, watch() {} },
    '../components/AppIcon.js': { default: { name: 'AppIcon' } },
    '../api/client.js': { buildAuthorizedUrl: (path, params = {}) => `${path}?clientId=${params.clientId || ''}`, downloadBlob() {} },
    './protocol.js': { toClientPath: (path) => path },
    './AssistantAttachments.js': { formatBytes: (value) => `${value} B`, downloadAttachment: async () => ({ ok: true }) },
  };
  await module.link((name) => {
    const values = deps[name];
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    }, { context });
  });
  await module.evaluate();
  return module.namespace;
}

function makeSessionStub(sent) {
  const stub = {
    getConfig: async () => ({ ok: true, data: { allowR3: false } }),
    createSession: async () => ({ ok: true, data: { sessionId: 's_q' } }),
    connectEvents: () => {},
    sendMessage: async (_sid, text) => { sent.push(text); return { ok: true, data: { accepted: true } }; },
    cancelTurn: async () => ({ ok: true }),
    closeEvents: () => {}, close: () => {}, deleteSession: async () => ({ ok: true }),
    takeover: async () => ({ ok: true }), setMode: async () => ({ ok: true }), setAllowR3: () => {}, getHistory: async () => ({ ok: true, data: {} }),
    getContext: async () => ({ ok: true, data: { contextWindow: 128000, estimatedTokens: 1200, usagePct: 1 } }),
    compact: async () => ({ ok: true, data: { compacted: true, tokensBefore: 2000, tokensAfter: 400, summaryId: 'sum-local', strategy: 'trim' } }),
    exportSession: async () => ({ ok: true }),
  };
  return stub;
}

test('SESSION-00: session exposes status and connection refs consumed by panel header', async () => {
  const { useAssistantSession } = await loadAssistantSessionModule();
  const session = useAssistantSession({ createTransport: () => makeSessionStub([]) });
  assert.equal(session.status.value, 'idle');
  assert.equal(session.connection.value, 'idle');
});

test('SESSION-01: queued input drains after turn_end and survives cancel', async () => {
  const { useAssistantSession } = await loadAssistantSessionModule();
  const sent = [];
  let handlers = null;
  const session = useAssistantSession({ createTransport: (opts) => { handlers = opts; return makeSessionStub(sent); } });
  session.input.value = 'first';
  await session.send();
  assert.deepEqual(sent, ['first']);
  assert.equal(session.busy.value, true);
  session.input.value = 'second';
  await session.send();
  session.input.value = 'third';
  await session.send();
  assert.deepEqual(sent, ['first'], 'busy input must queue instead of sending');
  assert.equal(session.queuedMessages.value.length, 2);
  assert.equal(session.input.value, '');
  handlers.onEvent('turn_completed', { messageId: 'm1' });
  await new Promise((resolve) => setTimeout(resolve, 140));
  assert.deepEqual(sent, ['first', 'second'], 'queue head should auto-send after turn completion');
  assert.equal(session.queuedMessages.value.length, 1);
  assert.equal(session.busy.value, true);
  handlers.onEvent('turn_cancelled', { messageId: 'm2', reason: 'user_cancelled' });
  assert.equal(session.busy.value, false);
  assert.equal(session.queuedMessages.value.length, 1, 'cancel must keep pending queue');
  assert.deepEqual(sent, ['first', 'second']);
  session.removeQueued(session.queuedMessages.value[0].id);
  assert.equal(session.queuedMessages.value.length, 0);
});

test('SESSION-02: turn error clears thinking/streaming flags and busy state', async () => {
  const { useAssistantSession } = await loadAssistantSessionModule();
  let handlers = null;
  const session = useAssistantSession({ createTransport: (opts) => { handlers = opts; return makeSessionStub([]); } });
  session.input.value = '查看状态页';
  await session.send();
  handlers.onEvent('thinking_delta', { messageId: 'm_err', delta: '我先看一下当前页面…' });
  const msg = session.messages.value.at(-1);
  assert.equal(msg.thinkingStreaming, true);
  handlers.onEvent('error', { code: 'LIMIT_REACHED', message: 'max tool steps reached' });
  assert.equal(session.busy.value, false);
  assert.equal(msg.thinkingStreaming, false);
  assert.equal(msg.streaming, false);
  assert.equal(msg.finalized, true);
});

test('SESSION-03: context usage events update bar state and manual compact posts and appends summary', async () => {
  const { useAssistantSession } = await loadAssistantSessionModule();
  const calls = [];
  let handlers = null;
  let currentTokens = 1200;
  const stub = makeSessionStub([]);
  stub.getContext = async () => ({ ok: true, data: { contextWindow: 128000, estimatedTokens: currentTokens, usagePct: 1 } });
  stub.compact = async (sid, payload) => {
    calls.push({ sid, payload });
    currentTokens = 400;
    return { ok: true, data: { compacted: true, tokensBefore: 2000, tokensAfter: 400, summaryId: 'sum-1', strategy: 'trim', contextWindow: 128000 } };
  };
  const session = useAssistantSession({ createTransport: (opts) => { handlers = opts; return stub; } });
  await session.ensureSession();
  handlers.onEvent('context_usage', { contextWindow: 128000, estimatedTokens: 1280, usagePct: 1 });
  assert.equal(session.contextUsage.value.estimatedTokens, 1280);
  assert.equal(session.canCompact.value, true);
  const ok = await session.compactContext('保留关键决策');
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sid, 's_q');
  assert.equal(calls[0].payload.instructions, '保留关键决策');
  assert.equal(session.messages.value.some((m) => m.role === 'summary' && m.summary.summaryId === 'sum-1'), true);
  assert.equal(session.contextUsage.value.estimatedTokens, 400);
  handlers.onEvent('context_compacted', { summaryId: 'sum-sse', tokensBefore: 3000, tokensAfter: 500, contextWindow: 128000 });
  assert.equal(session.contextUsage.value.estimatedTokens, 500);
  assert.equal(session.messages.value.filter((m) => m.role === 'summary').length, 2);
});

test('SESSION-04: slash commands and presets route through session actions', async () => {
  const { useAssistantSession } = await loadAssistantSessionModule();
  const sent = [];
  const modes = [];
  const stub = makeSessionStub(sent);
  stub.setMode = async (_sid, mode) => { modes.push(mode); return { ok: true }; };
  const session = useAssistantSession({ createTransport: () => stub });
  await session.ensureSession();
  session.input.value = '/help';
  await session.send();
  assert.match(session.noticeText.value, /\/compact/);
  session.input.value = '/mode read_write';
  await session.send();
  assert.deepEqual(modes, ['read_write']);
  assert.equal(session.mode.value, 'read_write');
  await session.applyPreset('检查系统状态');
  assert.deepEqual(sent, ['检查系统状态']);
  await session.stopTurn();
});

test('ASST-PANEL-00: AssistantPanel exports context bar binding and compact trigger', async () => {
  const { panel, compactSpy } = await loadAssistantPanelModule();
  assert.equal(panel.name, 'AssistantPanel');
  assert.equal(panel.components.AssistantContextBar.name, 'AssistantContextBar');
  assert.match(panel.template, /<AssistantContextBar\b/);
  assert.match(panel.template, /@compact="compactContext"/);
  assert.match(panel.template, /@preset="applyPreset"/);
  const setupResult = panel.setup({});
  await setupResult.compactContext();
  assert.equal(compactSpy.length, 1);
  const barSource = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantContextBar.js', import.meta.url), 'utf8');
  assert.match(barSource, /data-assistant-context="true"/);
  assert.match(barSource, /\$emit\('compact'\)/);
});

test('ASST-FAB-01: assistant trigger registers into unified FloatingActionDock without standalone FAB DOM or collision anchors', async () => {
  const { panel, namespace, fakeSession } = await loadAssistantPanelModule();
  assert.equal(namespace.computeAssistantFabAnchor, undefined);
  assert.equal(namespace.resolveAssistantFabAnchor, undefined);
  const setupResult = panel.setup({});
  const descriptor = fakeSession._dockDescriptor;
  assert.equal(descriptor.id, 'ui-assistant');
  assert.equal(descriptor.label, '通用AI助手');
  assert.equal(descriptor.icon, 'bot');
  assert.equal(descriptor.variant, 'accent');
  assert.equal(descriptor.priority, 15);
  assert.equal(descriptor.order, 5);
  assert.equal(descriptor.badgeDotClass, '');
  assert.equal(typeof descriptor.onClick, 'function');
  // 面板打开时自动隐藏，关闭后恢复可见。
  assert.equal(descriptor.visible(), true);
  setupResult.open.value = true;
  assert.equal(descriptor.visible(), false);
  setupResult.open.value = false;
  assert.equal(descriptor.visible(), true);
  assert.doesNotMatch(panel.template, /data-assistant-fab/);
  assert.doesNotMatch(panel.template, /fabAnchorRef/);
  const source = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantPanel.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /querySelectorAll\('\.fab'\)/);
  assert.doesNotMatch(source, /addEventListener\('hashchange'/);
  assert.doesNotMatch(source, /attachFloatingControl/);
  assert.match(source, /useFloatingActionRegistration\(/);
  assert.match(source, /id: 'ui-assistant'/);
  assert.match(source, /visible: \(\) => !layout\.open\.value/);
  assert.match(source, /badgeDotClass/);
  assert.match(source, /bg-danger/);
  assert.match(source, /bg-action/);
});

test('ASST-RESP-01: narrow viewport panel bounds, header anti-overlap, layout switch and z-index over .fab', async () => {
  const { panel, namespace } = await loadAssistantPanelModule();
  const setupResult = panel.setup({});
  assert.match(setupResult.layoutClass.value, /fixed right-3 z-modal rounded-xl/);

  const source = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantPanel.js', import.meta.url), 'utf8');
  const layoutSource = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantPanelLayout.js', import.meta.url), 'utf8');

  // 顶部防裁切：浮窗同时约束移动端与桌面端 max-height，扣减底缘、安全区与顶缘 12px，且不低于 100dvh。
  const floatDef = layoutSource.match(/export const FLOAT_PANEL_CLASS = \[([\s\S]*?)\]\.join/);
  assert.ok(floatDef, 'float panel class must exist');
  const floatLine = floatDef[0];
  assert.match(floatLine, /bottom-\[calc\(var\(--tabbar-height,64px\)\+env\(safe-area-inset-bottom,0px\)\+0\.75rem\)\]/);
  assert.match(floatLine, /max-h-\[calc\(100dvh-var\(--tabbar-height,64px\)-env\(safe-area-inset-bottom,0px\)-0\.75rem-env\(safe-area-inset-top,0px\)-0\.75rem\)\]/);
  assert.doesNotMatch(floatLine, /84px/, '移动端展开面板紧贴底部导航上方，由 z-modal 覆盖底层 .fab');
  assert.match(floatLine, /md:max-h-\[calc\(100dvh-5rem-env\(safe-area-inset-top,0px\)-0\.75rem\)\]/);
  assert.match(layoutSource, /maxWidth: 'calc\(100vw - 1\.5rem\)'/);

  // 顶栏防重叠：标题可截断让位，布局切换在 <640px 隐藏，拖拽把手仅桌面端启用。
  assert.match(source, /<header[^>]*data-assistant-header="true"/);
  assert.match(source, /text-sm font-semibold text-fg-primary truncate min-w-0">通用AI助手<\/span>/);
  assert.match(source, /<span class="ml-1 hidden sm:inline">\{\{ modeLabel \}\}<\/span>/, '窄屏模式按钮仅显示图标，给标题留出可读宽度');
  assert.match(source, /class="hidden sm:flex items-center rounded border border-line-subtle overflow-hidden"[^>]*data-assistant-layout-switch="true"/);
  assert.match(source, /class="hidden md:block absolute left-0 top-0 bottom-0 w-(?:1\.5|2)[^\"]*cursor-ew-resize/);
  assert.match(source, /class="hidden md:block absolute left-0 right-0 top-0 h-(?:1\.5|2)[^\"]*cursor-ns-resize/);
  assert.doesNotMatch(source, /whitespace-nowrap shrink-0">通用AI助手/);

  // 层级：面板 z-modal 必须高于页面 .fab 与移动端导航，且低于审批/确认层 z-sheet。
  const tokens = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/design-system/tokens.primitive.css', import.meta.url), 'utf8');
  const zValue = (name) => Number(tokens.match(new RegExp(`--${name}:\\s*(\\d+)`))?.[1]);
  assert.ok(zValue('z-modal') > zValue('z-fab'), 'assistant panel must stack above .fab');
  assert.ok(zValue('z-modal') > zValue('z-nav'), 'assistant panel must stack above mobile tabbar');
  assert.ok(zValue('z-sheet') > zValue('z-modal'), 'approval dialogs stay above assistant panel');
  assert.match(layoutSource, /FLOAT_PANEL_CLASS = \[[\s\S]*?z-modal/);
});

test('ATTACH-01: rejects SVG and oversized image/text attachments with typed errors', async () => {
  const svg = validateAttachmentFile({ name: 'diagram.svg', type: 'image/svg+xml', size: 32 });
  assert.equal(svg.ok, false);
  assert.equal(svg.code, 'ATTACHMENT_FORBIDDEN');
  const svgByName = validateAttachmentFile({ name: 'diagram.SVG', type: 'text/plain', size: 32 });
  assert.equal(svgByName.code, 'ATTACHMENT_FORBIDDEN');

  const bigImage = validateImageMeta({ name: 'huge.png', type: 'image/png', size: MAX_IMAGE_SOURCE_BYTES + 1 });
  assert.equal(bigImage.ok, false);
  assert.equal(bigImage.code, 'ATTACHMENT_TOO_LARGE');
  const bigText = validateTextMeta({ name: 'huge.log', type: 'text/plain', size: MAX_TEXT_SOURCE_BYTES + 1 });
  assert.equal(bigText.ok, false);
  assert.equal(bigText.code, 'ATTACHMENT_TOO_LARGE');

  const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const disguised = await processImageFile({
    name: 'fake.png', type: 'image/png', size: svgBytes.length, arrayBuffer: async () => svgBytes,
  });
  assert.equal(disguised.ok, false);
  assert.equal(disguised.code, 'ATTACHMENT_FORBIDDEN');

  const pngHeader = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
  assert.equal(detectImageMime(pngHeader), 'image/png');
  assert.equal(validateImageMeta({ name: 'tiny.png', type: 'image/png', size: pngHeader.length }).ok, true);
  assert.equal(validateAttachmentFile({ name: 'notes.md', type: 'text/markdown', size: 12 }).kind, 'text');
});

test('ATTACH-02: multimodal payloads and lightbox state handle zoom, rotation and navigation', async () => {
  const image = validateAttachmentFile({ name: 'photo.png', type: 'image/png', size: 128 });
  const text = validateAttachmentFile({ name: 'notes.md', type: 'text/markdown', size: 24 });
  assert.equal(image.kind, 'image');
  assert.equal(text.kind, 'text');

  const imagePayload = attachmentToUploadPayload({
    kind: 'image', name: 'photo.png', mime: 'image/png', dataUrl: 'data:image/png;base64,AAAA',
  }, 'tab-m');
  assert.deepEqual(imagePayload, {
    clientId: 'tab-m', name: 'photo.png', mime: 'image/png', dataUrl: 'data:image/png;base64,AAAA',
  });
  const textPayload = attachmentToUploadPayload({
    kind: 'text', name: 'notes.md', mime: 'text/markdown', text: 'hello 世界',
  }, 'tab-m');
  assert.equal(textPayload.name, 'notes.md');
  assert.equal(Buffer.from(textPayload.data, 'base64').toString('utf8'), 'hello 世界');

  const displayed = displayAttachment({ kind: 'image', name: 'photo.png' }, { id: 'att_1', previewUrl: '/p/att_1' });
  assert.equal(displayed.id, 'att_1');
  assert.equal(displayed.attachmentId, 'att_1');
  assert.equal(displayed.previewUrl, '/p/att_1');
  const source = { kind: 'image', name: 'photo.png' };
  const snapshot = snapshotAttachments([source, { ...text }]);
  assert.equal(snapshot.length, 2);
  snapshot[0].name = 'changed.png';
  assert.equal(source.name, 'photo.png');

  const lightbox = await loadAssistantLightboxModule();
  assert.equal(lightbox.clampZoom(0.1), 0.5);
  assert.equal(lightbox.clampZoom(9), 3);
  assert.equal(lightbox.normalizeRotation(-90), 270);
  assert.equal(lightbox.stepLightboxIndex(0, -1, 3), 2);
  const state = lightbox.useAssistantLightbox();
  state.openAt([
    { name: 'a.png', dataUrl: 'data:image/png;base64,AAAA' },
    { name: 'b.png', previewUrl: '/plugins/ui-assistant/api/sessions/s_1/attachments/att_2' },
  ], 0);
  assert.equal(state.open.value, true);
  assert.equal(state.current.value.name, 'a.png');
  assert.equal(state.hasMultiple.value, true);
  state.next();
  assert.equal(state.index.value, 1);
  assert.equal(state.current.value.name, 'b.png');
  state.prev();
  assert.equal(state.index.value, 0);
  state.zoomBy(0.5);
  assert.equal(state.zoom.value, 1.5);
  state.setZoom(8);
  assert.equal(state.zoom.value, 3);
  state.rotate();
  assert.equal(state.rotation.value, 90);
  state.rotate(); state.rotate(); state.rotate();
  assert.equal(state.rotation.value, 0);
  state.close();
  assert.equal(state.open.value, false);
});


function makeTextNode(text) {
  return { nodeType: 3, textContent: String(text), cloneNode() { return makeTextNode(text); } };
}

function makeDomNode(tag, attrs = {}, children = []) {
  const attrsMap = new Map(Object.entries(attrs).map(([key, value]) => [key, String(value)]));
  const node = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    childNodes: [],
    style: { setProperty(prop, value) { this[prop] = value; } },
    attributes: attrsMap,
    getAttribute(name) { return attrsMap.has(name) ? attrsMap.get(name) : null; },
    hasAttribute(name) { return attrsMap.has(name); },
    setAttribute(name, value) { attrsMap.set(name, String(value)); },
    appendChild(child) { child.parentNode = this; this.childNodes.push(child); return child; },
    removeChild(child) { const idx = this.childNodes.indexOf(child); if (idx >= 0) this.childNodes.splice(idx, 1); return child; },
    cloneNode(deep) {
      const copy = makeDomNode(tag, Object.fromEntries(attrsMap));
      if (deep) for (const child of this.childNodes) copy.appendChild(child.cloneNode ? child.cloneNode(true) : child);
      return copy;
    },
  };
  for (const child of children) node.appendChild(child);
  return node;
}

function serializeFakeDom(node) {
  if (!node) return '';
  if (node.nodeType === 3) return String(node.textContent || '');
  const attrs = [...node.attributes.entries()].map(([k, v]) => ` ${k}="${String(v).replace(/"/g, '&quot;')}"`).join('');
  const style = Object.entries(node.style || {}).filter(([k, v]) => k !== 'setProperty' && typeof v === 'string' && v).map(([k, v]) => `${k}:${v}`).join(';');
  const styleAttr = style ? ` style="${style}"` : '';
  const tag = node.tagName.toLowerCase();
  return `<${tag}${attrs}${styleAttr}>${node.childNodes.map(serializeFakeDom).join('')}</${tag}>`;
}

async function loadAppIconModule() {
  const source = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/AppIcon.js', import.meta.url), 'utf8');
  const context = vm.createContext({});
  const module = new vm.SourceTextModule(source, { context });
  const deps = {
    vue: { defineComponent: (options) => options },
    '../utils/icons.js': IconRegistry,
  };
  await module.link((name) => {
    const values = deps[name];
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    }, { context });
  });
  await module.evaluate();
  return module.namespace;
}

test('ICON-01: camera/upload/file icons resolve non-empty SVG paths', async () => {
  const appIcon = await loadAppIconModule();
  assert.equal(appIcon.default.name, 'AppIcon');
  for (const name of ['camera', 'upload', 'file']) {
    const paths = appIcon.resolveIconPaths(name);
    assert.ok(Array.isArray(paths) && paths.length > 0, `${name} icon must have paths`);
    assert.ok(paths.every((d) => typeof d === 'string' && d.length > 3));
  }
});

test('ATTACH-03: HTTP intranet screenshot falls back to page capture, excludes assistant UI and retries tainted canvas', async () => {
  const body = makeDomNode('body', {}, [
    makeDomNode('main', {}, [makeTextNode('VISIBLE_PAGE'), makeDomNode('img', { src: 'https://cdn.example.com/pic.png' })]),
    makeDomNode('script', {}, [makeTextNode('SCRIPT_SECRET')]),
    makeDomNode('div', { 'data-assistant-panel': 'true' }, [makeTextNode('PANEL_SECRET')]),
    makeDomNode('div', { 'data-assistant-fab': 'true' }, [makeTextNode('FAB_SECRET')]),
    makeDomNode('div', {}, [makeTextNode('PAGE_BLOCK')]),
  ]);
  const root = makeDomNode('html', {}, [body]);
  const doc = { documentElement: root, body, createElement: (tag) => makeDomNode(tag) };
  const getComputedStyle = (node) => ({
    getPropertyValue: (prop) => (node === body && prop === 'background-color' ? 'rgb(255, 255, 255)' : (prop === 'display' ? 'block' : '')),
  });
  const svgs = [];
  const baseOptions = {
    navigator: {}, document: doc, viewportWidth: 1000, viewportHeight: 600,
    getComputedStyle,
    serialize: serializeFakeDom,
    createCanvas: (w, h) => ({ width: w, height: h, getContext: () => ({ drawImage() {} }) }),
    loadImage: async (_dataUrl, svg) => { svgs.push(svg); return { width: 1000, height: 600 }; },
    encodeCanvas: async () => ({ dataUrl: 'data:image/webp;base64,AAAA', mime: 'image/webp', byteSize: 128 }),
    now: () => 12345,
  };
  const result = await captureScreenshot(baseOptions);
  assert.equal(result.ok, true);
  assert.equal(result.attachment.name, 'screenshot-12345.webp');
  assert.equal(result.attachment.source, 'screenshot');
  assert.equal(result.attachment.captureMode, 'page');
  assert.equal(result.attachment.mime, 'image/webp');
  assert.match(svgs[0], /VISIBLE_PAGE/);
  assert.match(svgs[0], /rgb\(255, 255, 255\)/);
  assert.equal(svgs[0].includes('PANEL_SECRET'), false);
  assert.equal(svgs[0].includes('SCRIPT_SECRET'), false);
  assert.equal(svgs[0].includes('FAB_SECRET'), false);

  svgs.length = 0;
  let attempts = 0;
  const taintResult = await captureScreenshot({
    ...baseOptions,
    encodeCanvas: async () => {
      attempts += 1;
      if (attempts === 1) {
        const error = new Error('Tainted canvases may not be exported');
        error.name = 'SecurityError';
        throw error;
      }
      return { dataUrl: 'data:image/webp;base64,BBBB', mime: 'image/webp', byteSize: 96 };
    },
  });
  assert.equal(taintResult.ok, true);
  assert.equal(attempts, 2);
  assert.equal(svgs.length, 2);
  assert.equal(svgs[0].includes('https://cdn.example.com/pic.png'), true);
  assert.equal(svgs[1].includes('https://cdn.example.com/pic.png'), false);
  assert.match(svgs[1], /VISIBLE_PAGE/);
});

async function loadAssistantSiteFilePickerModule() {
  const source = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantSiteFilePicker.js', import.meta.url), 'utf8');
  const context = vm.createContext({});
  const module = new vm.SourceTextModule(source, { context });
  const deps = {
    vue: { computed, ref, defineComponent: (options) => options, watch() {} },
    '../api/client.js': { http: async () => ({ ok: true, data: { path: '/', entries: [] } }) },
    '../config.js': { API: { files: { list: '/Files', content: '/Files/Content' } } },
    '../utils/filePaths.js': { buildFileBreadcrumbs, shouldShowBreadcrumbSeparator },
    './AssistantAttachmentCore.js': { formatBytes: (value) => `${value} B` },
    '../components/AppIcon.js': { default: { name: 'AppIcon' } },
  };
  await module.link((name) => {
    const values = deps[name];
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    }, { context });
  });
  await module.evaluate();
  return module.namespace;
}

test('SITEFILE-01: assistant site file picker provides breadcrumbs and dirs-first keyword filtering', async () => {
  const picker = await loadAssistantSiteFilePickerModule();
  assert.equal(picker.default.name, 'AssistantSiteFilePicker');
  const crumbs = picker.siteBreadcrumbs('/data//lwt/works/');
  assert.deepEqual(crumbs, [
    { name: '/', path: '/' },
    { name: 'data', path: '/data' },
    { name: 'lwt', path: '/data/lwt' },
    { name: 'works', path: '/data/lwt/works' },
  ]);
  assert.equal(picker.normalizeSitePath('  /etc//hosts/  '), '/etc/hosts');
  assert.equal(picker.normalizeSitePath('/data/lwt/../etc'), '/data/etc');

  const entries = [
    { name: 'readme.md', path: '/readme.md', isDirectory: false, size: 2048, isTextual: true },
    { name: 'works', path: '/works', isDirectory: true, size: 0 },
    { name: 'logo.png', path: '/logo.png', isDirectory: false, size: 4096, isTextual: false },
    { name: 'app', path: '/app', isDirectory: true, size: 0 },
    { name: 'big.log', path: '/big.log', isDirectory: false, size: 200000, isTextual: true },
  ];
  const all = picker.filterSiteEntries(entries, '');
  assert.deepEqual(all.map((entry) => entry.name), ['app', 'works', 'big.log', 'logo.png', 'readme.md']);
  assert.equal(all.find((entry) => entry.name === 'logo.png').kind, 'image');
  assert.equal(all.find((entry) => entry.name === 'big.log').oversized, true);
  assert.equal(all.find((entry) => entry.name === 'app').kind, 'dir');

  const filtered = picker.filterSiteEntries(entries, 'LOGO');
  assert.deepEqual(filtered.map((entry) => entry.name), ['logo.png']);
  assert.equal(filtered[0].kind, 'image');
  assert.deepEqual(picker.filterSiteEntries(entries, 'missing').map((entry) => entry.name), []);
});

async function loadClientErrorModule(fetch) {
  const notices = [];
  const context = vm.createContext({
    fetch, AbortController, setTimeout, clearTimeout, URLSearchParams,
    localStorage: { getItem: () => '', removeItem() {}, setItem() {} },
    window: { location: { hash: '#/plugins' } },
  });
  const reqErrorsMod = new vm.SourceTextModule(
    await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/api/requestErrors.js', import.meta.url), 'utf8'),
    { context, identifier: 'requestErrors.js' },
  );
  await reqErrorsMod.link(() => { throw new Error('unexpected requestErrors import'); });
  await reqErrorsMod.evaluate();
  const source = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/api/client.js', import.meta.url), 'utf8');
  const client = new vm.SourceTextModule(source, { context });
  await client.link((specifier) => {
    if (specifier.endsWith('requestErrors.js')) return reqErrorsMod;
    if (specifier.endsWith('uploadTransport.js')) return new vm.SyntheticModule(['xhrUploadWithProgress'], function () { this.setExport('xhrUploadWithProgress', () => assert.fail('unexpected upload')); }, { context });
    if (specifier.endsWith('terminalLocation.js')) return new vm.SyntheticModule(['normalizeTerminalTarget', 'sanitizeRestoredTerminalDirectory'], function () {
      this.setExport('normalizeTerminalTarget', (v) => String(v || ''));
      this.setExport('sanitizeRestoredTerminalDirectory', (v) => String(v || ''));
    }, { context });
    if (specifier.endsWith('requestUrl.js')) return new vm.SyntheticModule(['buildUrl', 'isProxiedRequest'], function () {
      this.setExport('buildUrl', (url) => String(url || ''));
      this.setExport('isProxiedRequest', () => false);
    }, { context });
    if (specifier.endsWith('config.js')) return new vm.SyntheticModule(['API_BASE', 'LS_KEYS', 'getActiveNodeRoute', 'resolveRequestPath'], function () {
      this.setExport('API_BASE', ''); this.setExport('LS_KEYS', { token: 'token', user: 'user', activeNode: 'lwt_active_node' });
      this.setExport('getActiveNodeRoute', () => null);
      this.setExport('resolveRequestPath', (url) => (String(url).startsWith('/api/') ? String(url) : null));
    }, { context });
    if (specifier.endsWith('auth.js')) return new vm.SyntheticModule(['auth'], function () {
      this.setExport('auth', { token: '' });
    }, { context });
    return new vm.SyntheticModule(['toast'], function () {
      this.setExport('toast', { error: (message) => notices.push(message) });
    }, { context });
  });
  await client.evaluate();
  return { http: client.namespace.http, notices };
}

async function loadSessionOpsModule(call) {
  const source = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/transport-session-ops.js', import.meta.url), 'utf8');
  const context = vm.createContext({});
  const module = new vm.SourceTextModule(source, { context });
  await module.link((name) => new vm.SyntheticModule(['pluginEndpoint', 'toClientPath'], function () {
    this.setExport('pluginEndpoint', (...parts) => `/plugins/ui-assistant/${parts.join('/')}`);
    this.setExport('toClientPath', (path) => path);
  }, { context }));
  await module.evaluate();
  return module.namespace.createSessionOps({
    call: (url, options) => call(url, options),
    sessionUrl: (id, ...rest) => `/sessions/${id}${rest.length ? '/' + rest.join('/') : ''}`,
    withClientQuery: (path) => path,
    tabId: 'tab-test',
  });
}

test('CLIENT-409: nested ui-assistant conflict error is localized and resume opts out of generic toast', async () => {
  const { http, notices } = await loadClientErrorModule(async () => ({
    status: 409, ok: false,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify({ error: { code: 'SESSION_LOCKED', message: 'session is controlled by another tab' } }),
  }));
  const result = await http('/plugins/ui-assistant/api/sessions/s_1/resume', { method: 'POST', body: {}, suppressErrorToast: true });
  assert.equal(result.ok, false);
  assert.equal(result.status, 409);
  assert.match(result.message, /会话已被其他标签页接管/);
  assert.match(result.message, /SESSION_LOCKED/);
  assert.equal(result.data.error.message, result.message, 'inline errorTextOf consumers receive localized message');
  assert.equal(notices.length, 0, 'suppressed toast must stay silent');

  const loud = await http('/plugins/ui-assistant/api/sessions/s_1/compact', { method: 'POST', body: {} });
  assert.equal(loud.ok, false);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /会话已被其他标签页接管/);
});

test('OPS-409: session ops resume suppresses generic toast, compact keeps error surfaced', async () => {
  const calls = [];
  const ops = await loadSessionOpsModule(async (url, options) => { calls.push({ url, options }); return { ok: false, status: 409, data: null, message: 'x' }; });
  await ops.resume('s_1');
  assert.equal(calls[0].options.suppressErrorToast, true);
  await ops.resume('s_1', { takeover: true, suppressErrorToast: false });
  assert.equal(calls[1].options.suppressErrorToast, false);
  assert.equal(calls[1].options.body.takeover, true);
  await ops.compact('s_1', {});
  assert.equal(calls[2].options.suppressErrorToast, undefined);
});

test('CTX-409: context compact surfaces localized conflict reason and busy guard skips request', async () => {
  const { useAssistantSession } = await loadAssistantSessionModule();
  const stub = makeSessionStub([]);
  let compactCalls = 0;
  stub.compact = async () => {
    compactCalls += 1;
    return { ok: false, status: 409, data: { error: { code: 'SESSION_LOCKED', message: 'session is controlled by another tab' } }, message: '会话已被其他标签页接管（SESSION_LOCKED）' };
  };
  const session = useAssistantSession({ createTransport: () => stub });
  await session.ensureSession();
  const ok = await session.compactContext();
  assert.equal(ok, false);
  assert.equal(compactCalls, 1);
  assert.match(session.errorText.value, /会话已被其他标签页接管/);
  assert.doesNotMatch(session.errorText.value, /请求失败 \(409\)/);
  session.busy.value = true;
  assert.equal(await session.compactContext(), false);
  assert.equal(compactCalls, 1, 'busy state must not trigger a doomed compact request');
  assert.match(session.noticeText.value, /完成后再压缩/);
});

test('CTX-BAR: context bar disabled state exposes clear title reason', async () => {
  const source = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantContextBar.js', import.meta.url), 'utf8');
  assert.match(source, /助手正在处理消息，完成后再压缩/);
  assert.match(source, /会话尚未就绪，暂不可压缩/);
  assert.match(source, /disabledReason/);
});

test('SESSION-RESUME-HISTORY: ensureSession restores messages and preserves resumed mode', async () => {
  const { useAssistantSession } = await loadAssistantSessionModule({ storedId: 's_prev' });
  const stub = makeSessionStub([]);
  let historyCalls = 0;
  stub.resume = async (id) => ({ ok: true, data: { sessionId: id, mode: 'read_write' } });
  stub.getHistory = async (id) => {
    historyCalls += 1;
    assert.equal(id, 's_prev');
    return {
      ok: true,
      data: {
        sessionId: 's_prev',
        mode: 'read_only',
        messages: [
          { kind: 'message', role: 'user', content: '上一轮问题' },
          { kind: 'message', role: 'assistant', content: '上一轮回复' },
        ],
      },
    };
  };
  const session = useAssistantSession({ createTransport: () => stub });
  const ok = await session.ensureSession();
  assert.equal(ok, true);
  assert.equal(historyCalls, 1);
  assert.equal(session.sessionId.value, 's_prev');
  assert.equal(session.mode.value, 'read_write', 'resumed session mode must win over stale history mode');
  assert.equal(session.messages.value.length, 2);
  assert.equal(session.messages.value[0].text, '上一轮问题');
  assert.equal(session.messages.value[1].text, '上一轮回复');
});

test('MSG-EMPTY-HINT: empty-state hint reflects current mode instead of hardcoded read_only', async () => {
  const msgSource = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantMessages.js', import.meta.url), 'utf8');
  const panelSource = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantPanel.js', import.meta.url), 'utf8');
  assert.match(msgSource, /当前读写模式/);
  assert.match(msgSource, /当前无限制模式/);
  assert.match(msgSource, /\{\{\s*emptyHint\s*\}\}/);
  assert.doesNotMatch(msgSource, /默认只读模式/);
  assert.match(panelSource, /<AssistantMessages[^>]*:mode="mode"/);
});

test('TRANSPORT: rejected result delivery never reports success or repeats execution', async () => {
  const events = [];
  let runs = 0;
  const transport = createTransport({
    tabId: 'tab-test',
    request: async () => ({ ok: false, status: 409 }),
    executeTool: async () => { runs++; return { ok: true, data: {} }; },
    onEvent: (type, payload) => events.push({ type, payload }),
  });
  await transport.handleEvent({ type: 'hello', sessionId: 's_1', session: { sessionId: 's_1', mode: 'read_only' } });
  const result = await transport.handleEvent({ type: 'tool_request', sessionId: 's_1', callId: 'c1', name: 'ui.get_route', arguments: {}, risk: 'R0' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'TOOL_RESULT_UNCONFIRMED');
  assert.equal(events.filter(e => e.type === 'tool_request').length, 1);
  assert.equal(runs, 1);
  assert.deepEqual(events.filter(e => e.type === 'tool_result').map(e => e.payload.ok), [false]);
});

test('delivery: duplicate event, lost acknowledgement and recovery by receipt', async () => {
  let runs = 0;
  const transport = createTransport({
    tabId: 'tab-test',
    request: async (url) => url.includes('tool-received') ? { ok: true, data: { state: 'RECEIVED' } } : url.includes('tool-receipt') ? { ok: true, data: { state: 'ACCEPTED' } } : { ok: false, status: 0 },
    executeTool: async () => { runs++; return { ok: true, data: {} }; },
  });
  await transport.handleEvent({ type: 'hello', sessionId: 's_1', session: { sessionId: 's_1', mode: 'read_only' } });
  const event = { type: 'tool_request', sessionId: 's_1', callId: 'c1', name: 'ui.get_route', arguments: {}, risk: 'R0', deliveryId: 'd1' };
  const results = await Promise.all([transport.handleEvent(event), transport.handleEvent(event)]);
  assert.equal(runs, 1);
  assert.equal(results[0].ok, true);
});

test('IFRAME-01: same-origin plugin iframe snapshot, click, disconnect STALE_REF, cross-origin guard & password redaction', async () => {
  const dom = makeDom();
  let clicked = false;
  const scanBtn = makeEl('button', { id: 'btn-scan' }, { text: '开始扫描' });
  scanBtn.click = () => { clicked = true; };
  const pwdInput = makeEl('input', { type: 'password', name: 'secret' }, { value: 'top-secret' });
  const iframeBody = makeEl('body', {}, {});
  iframeBody.append(scanBtn, pwdInput);
  const sameOriginFrame = makeEl('iframe', { title: '系统清理与优化助手' }, {});
  sameOriginFrame.offsetWidth = 360;
  sameOriginFrame.offsetHeight = 600;
  sameOriginFrame.contentDocument = { title: '系统清理与优化助手', body: iframeBody };

  const crossOriginFrame = makeEl('iframe', { title: '外部页' }, {});
  crossOriginFrame.offsetWidth = 360;
  crossOriginFrame.offsetHeight = 600;
  Object.defineProperty(crossOriginFrame, 'contentDocument', {
    get() { throw new Error('SecurityError: cross-origin'); },
  });

  dom.doc.querySelectorAll = (sel) => (sel === 'iframe' ? [sameOriginFrame, crossOriginFrame] : []);

  const registry = createUiRegistry({
    document: dom.doc,
    getRoute: () => ({ route: '#/workbench', title: dom.doc.title }),
    navigate: () => {},
  });

  const snap = await registry.execute('ui.snapshot', { interactiveOnly: true, keyword: '扫描' });
  assert.equal(snap.ok, true);
  assert.equal(snap.data.crossOriginIframes, 1);
  const target = snap.data.nodes.find((n) => n.text === '开始扫描');
  assert.ok(target, 'should find button inside same-origin plugin iframe');
  assert.ok(String(target.context || '').includes('系统清理与优化助手'));
  assert.equal(snap.data.nodes.some((n) => n.name === 'secret'), false, 'password inside iframe must be skipped');

  const clickRes = await registry.execute('ui.click', { ref: target.ref });
  assert.equal(clickRes.ok, true);
  assert.equal(clicked, true);

  sameOriginFrame.isConnected = false;
  const staleRes = await registry.execute('ui.click', { ref: target.ref });
  assert.equal(staleRes.ok, false);
  assert.equal(staleRes.error.code, ERROR_CODES.STALE_REF);
});
