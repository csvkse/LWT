import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { test } from 'node:test';

const htmlPath = path.resolve(process.cwd(), 'plugins/agents-hub/ui/index.html');
const html = fs.readFileSync(htmlPath, 'utf8');
const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/);
const script = scriptMatch ? scriptMatch[1] : '';

function extractFunction(name) {
  const start = script.indexOf(`async function ${name}(`);
  assert.ok(start >= 0, `missing async function ${name}`);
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

const source = [
  extractFunction('waitForJob'),
  extractFunction('runProviderJob'),
  extractFunction('handleProviderAction'),
].join('\n\n');

function makeHarness() {
  const calls = [];
  const toasts = [];
  const reloads = [];
  const confirmations = [];
  const nodes = new Map();
  const state = {
    selectedAgent: 'agy',
    providers: [{ id: 'agy-custom', label: 'agy custom', agents: ['agy'], hasKey: true, active: false }],
    activeByAgent: {},
    legacyActiveId: 'agy-custom',
    targets: { agy: '/tmp/agy.json' },
  };
  const confirmQueue = [];
  const jobResponses = [];
  const apiResponses = [];

  const context = {
    state,
    AGENT_LABELS: { agy: 'Antigravity CLI (agy)', claude: 'Claude Code' },
    confirm: (msg) => {
      confirmations.push(msg);
      return confirmQueue.length ? confirmQueue.shift() : true;
    },
    toast: (msg, kind) => toasts.push({ msg, kind }),
    esc: (v) => String(v),
    pluginActionErrorText: (_agent, message) => String(message || ''),
    api: async (url, options = {}) => {
      calls.push({ url, options });
      if (url === '/providers') return { providers: [], activeByAgent: {}, targets: {} };
      if (url.startsWith('/jobs/')) {
        if (!jobResponses.length) throw new Error('unexpected job poll');
        const next = jobResponses.shift();
        if (next instanceof Error) throw next;
        return { job: next };
      }
      if (apiResponses.length) {
        const next = apiResponses.shift();
        if (next instanceof Error) throw next;
        return next;
      }
      return { ok: true, jobId: 'job-1' };
    },
    loadProviders: async (force) => { reloads.push(force); },
    loadAgentDefaults: async () => {},
    renderAgentNav: () => {},
    renderProviderList: () => {},
    $: (id) => nodes.get(id) || { style: {}, textContent: '', value: '' },
    setTimeout: (fn) => { fn(); return 0; },
    clearTimeout: () => {},
    encodeURIComponent,
  };
  vm.createContext(context);
  vm.runInContext(source, context);
  return { context, state, calls, toasts, reloads, confirmations, jobResponses, apiResponses, confirmQueue };
}

test('legacy-active profile requires explicit confirmation and sends reviewedLegacy', async () => {
  const h = makeHarness();
  h.confirmQueue.push(false);
  await h.context.handleProviderAction('activate', 'agy-custom', { disabled: false });
  assert.equal(h.confirmations.length, 1);
  assert.equal(h.calls.length, 0, 'cancelled confirmation must not POST');

  h.confirmQueue.push(true);
  h.confirmations.length = 0;
  h.jobResponses.push({ state: 'succeeded' });
  await h.context.handleProviderAction('activate', 'agy-custom', { disabled: false });
  assert.equal(h.confirmations.length, 1);
  const post = h.calls.find((c) => c.url.endsWith('/activate'));
  assert.ok(post, 'activate POST missing');
  assert.equal(post.options.body.agent, 'agy');
  assert.equal(post.options.body.reviewedLegacy, 'agy-custom');
  assert.equal(h.toasts.at(-1).kind, 'ok');
  assert.equal(h.reloads.at(-1), true);
});

test('legacy review applies only when selected agent targets legacy profile and has no activeByAgent', async () => {
  const h = makeHarness();
  // Another agent's profile is unrelated to the legacy-active profile.
  h.state.providers.push({ id: 'claude-only', agents: ['claude'] });
  h.state.legacyActiveId = 'agy-custom';
  h.state.activeByAgent = { agy: 'agy-custom' };
  h.state.selectedAgent = 'claude';
  h.jobResponses.push({ state: 'succeeded' });
  await h.context.handleProviderAction('activate', 'claude-only', { disabled: false });
  assert.equal(h.confirmations.length, 0);
  const post = h.calls.find((c) => c.url.endsWith('/activate'));
  assert.equal(post.options.body.reviewedLegacy, undefined);
  assert.equal(h.toasts.at(-1).kind, 'ok');

  // Selected agent targets legacy profile and has no current activeByAgent: require confirmation.
  h.state.activeByAgent = {};
  h.state.selectedAgent = 'agy';
  h.confirmQueue.push(true);
  h.jobResponses.push({ state: 'succeeded' });
  await h.context.handleProviderAction('activate', 'agy-custom', { disabled: false });
  assert.equal(h.confirmations.length, 1);
  const legacyPost = h.calls.filter((c) => c.url.endsWith('/activate')).at(-1);
  assert.equal(legacyPost.options.body.reviewedLegacy, 'agy-custom');

  // Selected agent already has activeByAgent: no legacy confirmation needed.
  h.state.activeByAgent = { agy: 'agy-custom' };
  h.confirmations.length = 0;
  h.jobResponses.push({ state: 'succeeded' });
  await h.context.handleProviderAction('activate', 'agy-custom', { disabled: false });
  assert.equal(h.confirmations.length, 0);
  const activePost = h.calls.filter((c) => c.url.endsWith('/activate')).at(-1);
  assert.equal(activePost.options.body.reviewedLegacy, undefined);
});

test('runProviderJob consumes server jobId, polls to success, and surfaces failure', async () => {
  const h = makeHarness();

  h.jobResponses.push({ state: 'running' }, { state: 'succeeded' }, { state: 'failed', error: 'boom' });
  const ok = await h.context.runProviderJob({ jobId: 'job-7' }, 'applied', 'failed');
  assert.equal(ok, true);
  assert.equal(h.calls.filter((c) => c.url === '/jobs/job-7').length, 2);
  assert.equal(h.toasts.at(-1).kind, 'ok');
  assert.equal(h.toasts.at(-1).msg, 'applied');

  h.jobResponses.push({ state: 'failed', error: 'boom' });
  const fail = await h.context.runProviderJob({ jobId: 'job-8' }, 'applied', 'failed');
  assert.equal(fail, false);
  assert.equal(h.toasts.at(-1).kind, 'err');
  assert.match(h.toasts.at(-1).msg, /boom/);
  assert.equal(h.reloads.at(-1), true);
});

test('activate surfaces job failure instead of premature success', async () => {
  const h = makeHarness();
  h.state.activeByAgent = {};
  h.jobResponses.push({ state: 'failed', error: 'legacy activation must be reviewed before applying providers' });
  await h.context.handleProviderAction('activate', 'agy-custom', { disabled: false });
  assert.equal(h.toasts.at(-1).kind, 'err');
  assert.match(h.toasts.at(-1).msg, /legacy activation must be reviewed/);
  assert.ok(!h.toasts.some((t) => t.kind === 'ok' && t.msg.startsWith('已应用')));
});
