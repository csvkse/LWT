// Agents Hub AITool local development update panel interaction tests.
//
// Exercises the shipped inline UI script (function extraction + event wiring)
// against the real Hub API paths for status/apply/rollback and async job polling.
// No real credentials, containers or remote hosts are involved.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { test } from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const HTML = fs.readFileSync(path.join(ROOT, 'plugins', 'agents-hub', 'ui', 'index.html'), 'utf8');
const scriptMatch = HTML.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/);
assert.ok(scriptMatch, 'agents-hub inline <script> not found');
const SCRIPT = scriptMatch[1];

const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, label, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await wait(5);
  }
  throw new Error(`timed out waiting for ${label}`);
}

test('AGD-UI-01: inline script compiles and dev update markup/options are present', () => {
  assert.doesNotThrow(() => new vm.Script(SCRIPT));
  for (const id of [
    'aitool-dev-wrap', 'aitool-dev-status', 'aitool-dev-version', 'aitool-dev-scope',
    'aitool-dev-inbox', 'aitool-dev-trust', 'aitool-dev-active', 'btn-aitool-dev-status',
    'btn-aitool-dev-apply', 'btn-aitool-dev-rollback', 'aitool-dev-msg', 'aitool-dev-job',
    'aitool-dev-history',
  ]) {
    assert.ok(HTML.includes(`id="${id}"`), `missing dev panel element ${id}`);
  }
  for (const scope of ['web', 'cli', 'service', 'all']) {
    assert.ok(HTML.includes(`<option value="${scope}">`), `missing scope option ${scope}`);
  }
  for (const fn of [
    'renderAitoolDevPanel', 'loadAitoolDevStatus', 'applyAitoolDevUpdate',
    'rollbackAitoolDevUpdate', 'initAitoolDevPanel',
  ]) {
    assert.ok(SCRIPT.includes(`function ${fn}(`), `missing function ${fn}`);
  }
});

function extractFunction(name) {
  const prefixes = [`async function ${name}(`, `function ${name}(`];
  let start = -1;
  for (const p of prefixes) {
    start = SCRIPT.indexOf(p);
    if (start >= 0) break;
  }
  assert.ok(start >= 0, `missing function ${name}`);
  const braceStart = SCRIPT.indexOf('{', start);
  let depth = 0;
  let inString = null;
  let escaped = false;
  for (let i = braceStart; i < SCRIPT.length; i += 1) {
    const ch = SCRIPT[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === inString) inString = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      inString = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return SCRIPT.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

function makeElement(id) {
  const classes = new Set();
  const listeners = new Map();
  const el = {
    id,
    innerHTML: '',
    _text: '',
    textHistory: [],
    value: '',
    disabled: false,
    style: {},
    dataset: {},
    className: '',
    classList: {
      add: (...items) => items.forEach((item) => classes.add(item)),
      remove: (...items) => items.forEach((item) => classes.delete(item)),
      contains: (item) => classes.has(item),
    },
    addEventListener: (type, fn) => {
      const list = listeners.get(type) || [];
      list.push(fn);
      listeners.set(type, list);
    },
    dispatch: (type, event = { target: el }) => {
      const list = listeners.get(type) || [];
      for (const fn of list) fn(event);
    },
    querySelectorAll: () => [],
  };
  Object.defineProperty(el, 'textContent', {
    get: () => el._text,
    set: (v) => {
      el._text = String(v);
      el.textHistory.push(el._text);
    },
  });
  return el;
}

const DEV_IDS = [
  'aitool-dev-wrap', 'aitool-dev-status', 'aitool-dev-version', 'aitool-dev-scope',
  'aitool-dev-inbox', 'aitool-dev-trust', 'aitool-dev-active', 'btn-aitool-dev-status',
  'btn-aitool-dev-apply', 'btn-aitool-dev-rollback', 'aitool-dev-msg', 'aitool-dev-job',
  'aitool-dev-history', 'btn-aitool-status', 'btn-aitool-ensure', 'btn-aitool-probe',
  'btn-aitool-sync', 'toast',
];

function bootPanel({ status, jobs = {}, applyJobId = 'job-dev-1', rollbackJobId = 'job-dev-rb', statusFail = false }) {
  const nodes = new Map(DEV_IDS.map((id) => [id, makeElement(id)]));
  nodes.get('aitool-dev-scope').value = 'web';
  nodes.get('btn-aitool-dev-apply').innerHTML = '应用已签名收件箱';
  nodes.get('btn-aitool-dev-rollback').innerHTML = '回退上次开发更新';
  const calls = [];
  const toasts = [];
  const confirms = [];
  const runtimeLoads = [];
  const profileLoads = [];
  let statusHits = 0;
  const jobQueues = Object.fromEntries(Object.entries(jobs).map(([id, list]) => [id, [...list]]));

  const api = async (url, options = {}) => {
    const method = options.method || 'GET';
    const body = options.body ?? null;
    calls.push({ url, method, body });
    if (url === '/agents/aitoolcli/dev-update/status' && method === 'GET') {
      statusHits += 1;
      if (statusFail) throw new Error('dev status unavailable');
      return { ok: true, status: typeof status === 'function' ? status(statusHits) : status };
    }
    if (url === '/agents/aitoolcli/dev-update/apply' && method === 'POST') {
      assert.equal(body?.confirm, true, 'apply must send confirm=true');
      assert.ok(['web', 'cli', 'service', 'all'].includes(body?.scope), `bad scope ${body?.scope}`);
      return { ok: true, jobId: applyJobId, scope: body.scope };
    }
    if (url === '/agents/aitoolcli/dev-update/rollback' && method === 'POST') {
      assert.equal(body?.confirm, true, 'rollback must send confirm=true');
      return { ok: true, jobId: rollbackJobId };
    }
    if (url.startsWith('/jobs/') && method === 'GET') {
      const id = decodeURIComponent(url.slice('/jobs/'.length));
      const queue = jobQueues[id] || [];
      const next = queue.length > 1 ? queue.shift() : queue[0];
      assert.ok(next, `no job fixture for ${id}`);
      return { job: next };
    }
    throw new Error(`unexpected API request ${method} ${url}`);
  };

  const source = [
    extractFunction('setButtonBusy'),
    extractFunction('waitForJob'),
    extractFunction('aitoolDevJobStateLabel'),
    extractFunction('renderAitoolDevPanel'),
    extractFunction('loadAitoolDevStatus'),
    extractFunction('aitoolDevScopeValue'),
    extractFunction('aitoolDevConfirm'),
    extractFunction('runAitoolDevUpdateJob'),
    extractFunction('applyAitoolDevUpdate'),
    extractFunction('rollbackAitoolDevUpdate'),
    extractFunction('initAitoolDevPanel'),
  ].join('\n\n');

  const ctx = {
    state: {
      selectedAgent: 'aitoolcli',
      aitool: {
        runtime: null, profiles: [], loading: false, busy: false, error: '', probe: null,
        syncResult: null, selectedProfile: '', selectedModel: '',
        devStatus: null, devLoading: false, devBusy: false, devError: '', devJob: null, devScope: 'web',
      },
    },
    $: (id) => nodes.get(id) || null,
    esc: (v) => String(v ?? ''),
    api,
    toast: (msg, kind) => toasts.push({ msg, kind }),
    confirm: (msg) => { confirms.push(msg); return true; },
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(Number(ms) || 0, 2)),
    loadAitoolRuntime: async (force) => { runtimeLoads.push(force); return null; },
    loadAitoolServiceProfiles: async () => { profileLoads.push(true); return null; },
    console,
    Promise,
    Math,
    String,
    Number,
    Array,
    Object,
    JSON,
  };
  vm.createContext(ctx);
  vm.runInContext(source, ctx);
  ctx.initAitoolDevPanel();
  return {
    ctx, nodes, calls, toasts, confirms, runtimeLoads, profileLoads,
    getStatusHits: () => statusHits,
  };
}

const ENABLED_STATUS = {
  enabled: true,
  externalHost: false,
  inboxPath: '/data/agents-hub/dev-update/inbox/aitool-dev.tar.gz',
  trustPath: '/data/agents-hub/secrets/aitool-dev.pub.pem',
  active: {
    slot: 'dev-0.3.0-dev.1-100', version: '0.3.0-dev.1',
    devScope: 'service', devVersion: '0.3.0-dev.1', devSlot: true,
  },
  canRollback: true,
  history: [
    { scope: 'all', version: '0.2.0', action: 'switch', slot: 'dev-0.2.0-1', appliedAt: '2026-12-24T01:00:00Z' },
    { scope: 'service', version: '0.3.0-dev.1', action: 'switch', slot: 'dev-0.3.0-dev.1-100', appliedAt: '2026-12-24T02:00:00Z' },
  ],
};

test('AGD-UI-02: status button refreshes real dev-status path and renders version/scope/state', async () => {
  const ui = bootPanel({ status: ENABLED_STATUS });
  ui.nodes.get('btn-aitool-dev-status').dispatch('click');
  await waitFor(() => ui.nodes.get('aitool-dev-status').textContent.includes('已启用'), 'enabled status render');
  assert.equal(ui.calls.filter((c) => c.url === '/agents/aitoolcli/dev-update/status').length, 1);
  const statusText = ui.nodes.get('aitool-dev-status').textContent;
  assert.match(statusText, /已启用/);
  assert.match(statusText, /dev-0\.3\.0-dev\.1-100/);
  assert.match(statusText, /0\.3\.0-dev\.1/);
  assert.equal(ui.nodes.get('aitool-dev-version').value, '0.3.0-dev.1');
  assert.equal(ui.nodes.get('aitool-dev-inbox').textContent, ENABLED_STATUS.inboxPath);
  assert.equal(ui.nodes.get('aitool-dev-trust').textContent, ENABLED_STATUS.trustPath);
  assert.match(ui.nodes.get('aitool-dev-active').textContent, /范围：service/);
  assert.match(ui.nodes.get('aitool-dev-history').textContent, /共 2 条/);
  assert.equal(ui.nodes.get('aitool-dev-scope').disabled, false);
  assert.equal(ui.nodes.get('btn-aitool-dev-apply').disabled, false);
  assert.equal(ui.nodes.get('btn-aitool-dev-rollback').disabled, false);
  assert.equal(ui.nodes.get('aitool-dev-wrap').dataset.disabled, '0');
});

test('AGD-UI-03: disabled state blocks dev actions and leaves formal AITool controls untouched', async () => {
  const disabledStatus = {
    enabled: false,
    disabledReason: 'LWT_CONTAINER_NAME is required and must be linuxwebtool-dev',
    externalHost: false,
    inboxPath: '/x/inbox', trustPath: '/x/trust', active: {}, canRollback: false, history: [],
  };
  const ui = bootPanel({ status: disabledStatus });
  await ui.ctx.loadAitoolDevStatus();
  assert.equal(ui.nodes.get('aitool-dev-wrap').dataset.disabled, '1');
  assert.match(ui.nodes.get('aitool-dev-status').textContent, /已禁用/);
  assert.match(ui.nodes.get('aitool-dev-status').textContent, /LWT_CONTAINER_NAME/);
  assert.equal(ui.nodes.get('aitool-dev-scope').disabled, true);
  assert.equal(ui.nodes.get('btn-aitool-dev-apply').disabled, true);
  assert.equal(ui.nodes.get('btn-aitool-dev-rollback').disabled, true);
  // Formal runtime controls are not disabled by the dev-update gate.
  for (const id of ['btn-aitool-status', 'btn-aitool-ensure', 'btn-aitool-probe', 'btn-aitool-sync']) {
    assert.equal(ui.nodes.get(id).disabled, false, `${id} must stay usable`);
  }
  ui.nodes.get('btn-aitool-dev-apply').dispatch('click');
  await wait(10);
  assert.equal(ui.calls.some((c) => c.url.endsWith('/apply') || c.url.endsWith('/rollback')), false);
  assert.match(ui.nodes.get('aitool-dev-msg').textContent, /本地开发更新未启用/);
  assert.equal(ui.confirms.length, 0);

  const failing = bootPanel({ status: ENABLED_STATUS, statusFail: true });
  await failing.ctx.loadAitoolDevStatus();
  assert.equal(failing.nodes.get('btn-aitool-dev-apply').disabled, true);
  assert.match(failing.nodes.get('aitool-dev-status').textContent, /开发状态不可用/);
  assert.match(failing.nodes.get('aitool-dev-msg').textContent, /dev status unavailable/);
  for (const id of ['btn-aitool-status', 'btn-aitool-ensure']) {
    assert.equal(failing.nodes.get(id).disabled, false, `${id} must stay usable on status failure`);
  }
});

test('AGD-UI-04: scope selection + apply posts signed inbox job, polls job and renders progress/result', async () => {
  const ui = bootPanel({
    status: ENABLED_STATUS,
    jobs: {
      'job-dev-1': [
        { id: 'job-dev-1', state: 'running', percent: 45, message: 'verifying development signature and file digests' },
        {
          id: 'job-dev-1', state: 'succeeded', percent: 100, message: 'done',
          result: { scope: 'all', version: '0.3.0-dev.1', action: 'switch', slot: 'dev-0.3.0-dev.1-200', files: ['service/wwwroot/index.html'] },
        },
      ],
    },
  });
  await ui.ctx.loadAitoolDevStatus();
  const scopeEl = ui.nodes.get('aitool-dev-scope');
  scopeEl.value = 'all';
  scopeEl.dispatch('change');
  assert.equal(ui.ctx.state.aitool.devScope, 'all');
  ui.nodes.get('btn-aitool-dev-apply').dispatch('click');
  await waitFor(() => ui.nodes.get('aitool-dev-job').textContent.includes('已完成') && !ui.ctx.state.aitool.devBusy, 'apply job completion');

  const applyCall = ui.calls.find((c) => c.url === '/agents/aitoolcli/dev-update/apply' && c.method === 'POST');
  assert.ok(applyCall, 'apply API call missing');
  assert.deepEqual(JSON.parse(JSON.stringify(applyCall.body)), { confirm: true, scope: 'all' });
  assert.equal(ui.calls.filter((c) => c.url === '/jobs/job-dev-1').length, 2);
  assert.equal(ui.calls.some((c) => c.url.includes('/rollback')), false);
  assert.ok(ui.confirms.some((m) => m.includes('scope=all')));
  assert.ok(ui.nodes.get('aitool-dev-job').textHistory.some((t) => /执行中/.test(t) && /45%/.test(t)), 'running job state not rendered');
  const finalJob = ui.nodes.get('aitool-dev-job').textContent;
  assert.match(finalJob, /任务 job-dev-1/);
  assert.match(finalJob, /状态 已完成/);
  assert.match(finalJob, /结果：.*action=switch.*version=0\.3\.0-dev\.1.*slot=dev-0\.3\.0-dev\.1-200/);
  assert.equal(ui.toasts.at(-1).kind, 'ok');
  assert.deepEqual(ui.runtimeLoads, [true]);
  assert.equal(ui.profileLoads.length, 1);
  assert.equal(ui.getStatusHits(), 2, 'status must refresh after successful job');
  assert.equal(ui.nodes.get('btn-aitool-dev-apply').disabled, false);
});

test('AGD-UI-05: rollback posts real rollback path and failed jobs surface error while re-enabling controls', async () => {
  const ui = bootPanel({
    status: ENABLED_STATUS,
    rollbackJobId: 'job-dev-rb',
    jobs: {
      'job-dev-rb': [{
        id: 'job-dev-rb', state: 'succeeded', percent: 100, message: 'done',
        result: { scope: 'service', action: 'rollback_switch', slot: 'dev-0.3.0-dev.1-100', version: '0.3.0-dev.1' },
      }],
      'job-dev-1': [{
        id: 'job-dev-1', state: 'failed', percent: 70,
        error: 'dev_manifest_incomplete',
      }],
    },
  });
  await ui.ctx.loadAitoolDevStatus();
  ui.nodes.get('btn-aitool-dev-rollback').dispatch('click');
  await waitFor(() => ui.nodes.get('aitool-dev-job').textContent.includes('回退') && ui.nodes.get('aitool-dev-job').textContent.includes('已完成') && !ui.ctx.state.aitool.devBusy, 'rollback job completion');
  const rbCall = ui.calls.find((c) => c.url === '/agents/aitoolcli/dev-update/rollback' && c.method === 'POST');
  assert.ok(rbCall, 'rollback API call missing');
  assert.deepEqual(JSON.parse(JSON.stringify(rbCall.body)), { confirm: true });
  assert.ok(ui.confirms.some((m) => m.includes('回退')));
  assert.match(ui.nodes.get('aitool-dev-job').textContent, /action=rollback_switch/);

  // Failed apply keeps the failed job visible, shows the error and restores buttons.
  const statusHitsBefore = ui.getStatusHits();
  ui.nodes.get('btn-aitool-dev-apply').dispatch('click');
  await waitFor(() => ui.nodes.get('aitool-dev-job').textContent.includes('失败') && !ui.ctx.state.aitool.devBusy, 'failed apply job');
  assert.match(ui.nodes.get('aitool-dev-job').textContent, /dev_manifest_incomplete/);
  assert.match(ui.nodes.get('aitool-dev-msg').textContent, /dev_manifest_incomplete/);
  assert.equal(ui.toasts.at(-1).kind, 'err');
  assert.equal(ui.getStatusHits(), statusHitsBefore, 'failed job must not reload dev status as success');
  assert.equal(ui.nodes.get('btn-aitool-dev-apply').disabled, false);
  assert.equal(ui.nodes.get('btn-aitool-dev-rollback').disabled, false);
});
