// daily-english plugin console regression tests.
//
// Covers: subpath base/route resolution (deep links), real DOM event wiring
// (buttons, radios, inputs) through the shipped app.js, browser-local speech
// degradation when no local English voice exists, and manifest/asset contract.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PLUGIN_DIR = path.join(ROOT, 'plugins', 'daily-english');
const UI_DIR = path.join(PLUGIN_DIR, 'ui');
const MOUNT = '/plugins/daily-english/';

const { resolveApiBase, resolveUiBase, routeHref, parseRoute, isValidDate, createApi } =
  await import(new URL('../../plugins/daily-english/ui/api.js', import.meta.url));
const stateMod = await import(new URL('../../plugins/daily-english/ui/state.js', import.meta.url));
const speechMod = await import(new URL('../../plugins/daily-english/ui/speech.js', import.meta.url));

// ---------------------------------------------------------------------------
// Minimal DOM sufficient for the shipped app.js (createElement/textContent,
// classList, dataset, event listeners). No innerHTML anywhere.
// ---------------------------------------------------------------------------
class FakeNode {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.attrs = {};
    this.dataset = {};
    this.listeners = {};
    this.className = '';
    this.id = '';
    this._text = '';
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    this.fragment = false;
    this.parent = null;
    const self = this;
    this.classList = {
      toggle(name, on) {
        const set = new Set(String(self.className || '').split(/\s+/).filter(Boolean));
        if (on) set.add(name); else set.delete(name);
        self.className = [...set].join(' ');
      },
      contains(name) { return String(self.className || '').split(/\s+/).includes(name); },
    };
  }
  appendChild(child) {
    if (child && child.fragment) {
      for (const node of child.children) { node.parent = this; this.children.push(node); }
      child.children = [];
      return child;
    }
    if (child) { child.parent = this; this.children.push(child); }
    return child;
  }
  replaceChildren(...nodes) {
    this.children = [];
    for (const node of nodes) this.appendChild(node);
  }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = String(v); }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  dispatch(type, event = {}) {
    for (const fn of this.listeners[type] || []) fn({ target: this, preventDefault() {}, stopPropagation() {}, ...event });
  }
  click() { this.dispatch('click'); }
  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v); }
  fullText() { return (this._text || '') + this.children.map((c) => c.fullText()).join(' '); }
  find(pred) {
    if (pred(this)) return this;
    for (const child of this.children) {
      const hit = child.find && child.find(pred);
      if (hit) return hit;
    }
    return null;
  }
  findAll(pred, out = []) {
    if (pred(this)) out.push(this);
    for (const child of this.children) if (child.findAll) child.findAll(pred, out);
    return out;
  }
  byId(id) { return this.find((n) => n.id === id); }
}

function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/json' : '') },
    json: async () => payload,
  };
}

const DAY = {
  date: '2026-12-24',
  level: 'A2',
  topic: 'daily-life',
  title: 'A Day',
  passage: [{ id: 'p1', text: 'Hello world.' }],
  vocab: [{ word: 'hello', definition: '你好', target: false }],
  lex: { tokens: 10, unique: 8, newTokens: 1, uniqueNew: 1, newRatio: 0.1, uniqueNewRatio: 0.125, method: 'lex-v1', wordlist: 'de-v1', preset: 'standard', targetHits: [] },
  media: { audio: { status: 'none', mode: 'browser-speech' } },
  questions: [],
  quality: { warnings: [] },
  status: 'ready',
  generatedBy: { source: 'llm', attempts: 1 },
};

const QUESTIONS = [
  { id: 'q1', type: 'listening_mcq', text: 'Listen and choose.', options: [{ id: 'A', text: 'sun' }, { id: 'B', text: 'moon' }] },
  { id: 'q2', type: 'cloze', text: 'I ___ to school.', blanks: [{ id: 'b1', hint: 'g' }], bank: ['go', 'went'] },
  { id: 'q3', type: 'reading_mcq', text: 'Why?', options: [{ id: 'A', text: 'Because' }, { id: 'B', text: 'No' }] },
  { id: 'q4', type: 'reading_short', text: 'Say something.' },
];

const RESULT = {
  earned: 6,
  maxScore: 8,
  percent: 75,
  needsReview: true,
  items: [
    { qid: 'q1', type: 'listening_mcq', correct: true, earned: 2, maxScore: 2, correctOption: 'A', explanation: 'x' },
    { qid: 'q2', type: 'cloze', correct: true, earned: 2, maxScore: 2, correctBlanks: ['go'], feedback: 'ok' },
    { qid: 'q3', type: 'reading_mcq', correct: true, earned: 1, maxScore: 2, correctOption: 'A' },
    { qid: 'q4', type: 'reading_short', correct: false, earned: 1, maxScore: 2, keywords: ['k'], needsReview: true, explanation: 'y' },
  ],
};

const SETTINGS = {
  plan: { enabled: false, time: '07:30', timezone: 'Asia/Shanghai', level: 'A2', catchUp: true },
  lex: { preset: 'standard', newRatioMaxA2: 0.08, newRatioMaxB1: 0.12, knownWords: [], targetWords: [] },
  endpoint: { base_url: 'https://api.example.com/v1', chat_model: 'gpt-x', timeout_sec: 45, max_retries: 1, tts_mode: 'browser-speech', configured: true },
  credential: { hasKey: true, maskedTail: '7890' },
  lexMeta: { formula: 'newRatio = x', method: 'lex-v1' },
  wordlistVersion: 'de-v1',
  timezones: ['UTC', 'Asia/Shanghai'],
};

function makeBackend({ day = DAY, todaySummary = true, existingAttempt = null, generateStatus = 'ready' } = {}) {
  const calls = [];
  const backend = {
    calls,
    submitted: false,
    speechSynthesis: { getVoices: () => [{ name: 'Cloud', lang: 'en-US', localService: false }], speak() { backend.speakCalls++; }, cancel() {} },
    speakCalls: 0,
    fetch: async (url, init = {}) => {
      const method = init.method || 'GET';
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ url, method, body });
      const reqPath = String(url).split('?')[0];
      // Every console request must stay under the subpath mount prefix.
      assert.ok(reqPath.startsWith(`${MOUNT}api/`), `request escaped mount prefix: ${url}`);
      const p = reqPath.slice(`${MOUNT}api/`.length);
      if (p === 'meta') return jsonResponse(200, { topics: ['daily-life'], levels: ['A2', 'B1'] });
      if (p === 'settings' && method === 'GET') return jsonResponse(200, { settings: SETTINGS, scheduler: { enabled: false, next_run_at: '' } });
      if (p === 'settings' && method === 'PUT') {
        const next = body || {};
        return jsonResponse(200, {
          settings: { ...SETTINGS, plan: { ...SETTINGS.plan, ...(next.plan || {}) }, lex: { ...SETTINGS.lex, ...(next.lex || {}) }, endpoint: { ...SETTINGS.endpoint, ...(next.endpoint || {}) } },
          scheduler: { enabled: false, next_run_at: '' },
        });
      }
      if (p === 'credential' && method === 'PUT') return jsonResponse(200, { hasKey: Boolean(body && body.apiKey), maskedTail: '7890' });
      if (p === 'settings/test') return jsonResponse(200, { chat: { ok: true, latency_ms: 12 } });
      if (p === 'days') {
        const days = todaySummary ? [{ date: day.date, level: day.level, status: day.status, title: day.title, topic: day.topic, newTokenRatio: 0.05, source: 'llm', attempt: null }] : [];
        return jsonResponse(200, { days, count: days.length });
      }
      if (p === 'days/generate') return jsonResponse(generateStatus === 'ready' ? 200 : 202, { date: body.date, status: generateStatus, jobId: generateStatus === 'ready' ? '' : 'job1' });
      const todayDate = stateMod.localDateString(new Date());
      if ((p === `days/${day.date}` || p === `days/${todayDate}`) && method === 'GET') {
        return jsonResponse(200, {
          day,
          attempt: null,
          activeAttempt: backend.submitted || existingAttempt ? { attemptId: 'a1', questions: QUESTIONS, submitted: Boolean(backend.submitted), result: backend.submitted ? RESULT : null } : undefined,
          jobStatus: '',
        });
      }
      const dayDate = p.split('/')[1] || day.date;
      if (p === `days/${dayDate}/attempts` && method === 'POST') { backend.submitted = false; return jsonResponse(201, { attemptId: 'a1', questions: QUESTIONS }); }
      if (p === `days/${dayDate}/attempts` && method === 'GET') {
        return jsonResponse(200, { attempts: [{ id: 'a1', retest: false, submitted: true, submittedAt: '2026-12-24T09:00:00Z', result: { earned: 6, maxScore: 8, percent: 75 } }] });
      }
      if (p === `days/${dayDate}/submit`) { backend.submitted = true; return jsonResponse(200, { attempt: { attemptId: 'a1' }, result: RESULT }); }
      if (p === `days/${dayDate}/retest`) return jsonResponse(201, { attemptId: 'a2', attempt: { attemptId: 'a2', questions: QUESTIONS } });
      if (p === `days/${dayDate}` && method === 'DELETE') return jsonResponse(200, { deleted: true });
      if (p === `days/${dayDate}/audio`) return jsonResponse(404, { reason: 'no_audio', mode: 'browser-speech' });
      return jsonResponse(404, { error: 'not found', code: 'not_found' });
    },
  };
  return backend;
}

const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

async function bootConsole(opts = {}) {
  const { backend, hash = '', pathname = MOUNT } = opts;
  const hasSpeechKey = Object.prototype.hasOwnProperty.call(opts, 'speechSynthesis');
  const byId = {};
  const tabs = ['today', 'history', 'settings'].map((name) => {
    const el = new FakeNode('a');
    el.dataset = { nav: name };
    el.className = 'tab';
    return el;
  });
  const document = {
    createElement: (tag) => new FakeNode(tag),
    createTextNode: (text) => { const n = new FakeNode('#text'); n._text = String(text); return n; },
    createDocumentFragment: () => { const f = new FakeNode('#frag'); f.fragment = true; return f; },
    getElementById: (id) => byId[id],
    querySelectorAll: (sel) => (sel === '.tab[data-nav]' ? tabs : []),
  };
  byId.app = new FakeNode('div');
  byId.main = new FakeNode('main');
  byId.toast = new FakeNode('div');

  const winListeners = {};
  const location = { pathname, hash };
  const win = {
    addEventListener(type, fn) { (winListeners[type] ||= []).push(fn); },
    location,
  };
  if (opts.Audio) win.Audio = opts.Audio;
  if (hasSpeechKey) {
    // Even `undefined` is applied explicitly so the VM never picks up a host global.
    win.speechSynthesis = opts.speechSynthesis;
    win.SpeechSynthesisUtterance = class Utterance {
      constructor(text) { this.text = text; this.lang = ''; this.voice = null; this.rate = 1; this.pitch = 1; }
    };
  }
  // app.js is a browser ES module. Load it directly as an ESM module (no
  // --experimental-vm-modules needed) with the DOM globals installed on
  // globalThis. A unique query string keeps each boot isolated.
  const globals = ['window', 'document', 'location', 'confirm'];
  const saved = {};
  for (const key of globals) saved[key] = Object.getOwnPropertyDescriptor(globalThis, key);
  const prevFetch = globalThis.fetch;
  const install = (key, value) => Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  install('window', win);
  install('document', document);
  install('location', location);
  install('confirm', () => true);
  globalThis.fetch = backend.fetch;
  const bootId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const url = `${new URL('../../plugins/daily-english/ui/app.js', import.meta.url).href}?boot=${bootId}`;
  const restore = () => {
    globalThis.fetch = prevFetch;
    for (const key of globals) {
      const desc = saved[key];
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    }
  };
  await import(url);
  // Let async boot() finish (it is not awaited by the module).
  for (let i = 0; i < 40; i++) {
    await wait(10);
    if (byId.main.children.length > 0) break;
  }
  await wait(20);
  return {
    byId, tabs, location, winListeners, restore,
    dispatchHash(nextHash) {
      location.hash = nextHash;
      for (const fn of winListeners.hashchange || []) fn();
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Subpath / deep-link helpers
// ---------------------------------------------------------------------------
test('DE-01: subpath base resolves under the /plugins/daily-english mount for any deep path', () => {
  for (const p of ['/plugins/daily-english', '/plugins/daily-english/', '/plugins/daily-english/index.html', '/plugins/daily-english/day/2026-12-24']) {
    assert.equal(resolveApiBase(p), '/plugins/daily-english/api/', p);
    assert.equal(resolveUiBase(p), '/plugins/daily-english/', p);
  }
  assert.equal(resolveApiBase('/'), '/api/');
  assert.equal(resolveApiBase('/daily-english/api/days'), '/daily-english/api/');
  assert.equal(resolveUiBase('/plugins/daily-english/day/2026-12-24'), '/plugins/daily-english/');
  assert.equal(routeHref('/plugins/daily-english/', '#/day/2026-12-24'), '/plugins/daily-english/#/day/2026-12-24');
  assert.equal(routeHref('/plugins/daily-english/', 'settings'), '/plugins/daily-english/#/settings');
  // Platform plugin-center static-asset mount (/api/Plugins/<id>/Assets/...).
  assert.equal(resolveApiBase('/api/Plugins/daily-english/Assets/index.html'), '/plugins/daily-english/api/');
  assert.equal(resolveApiBase('/api/Plugins/daily-english/Assets/index.html?x=1#/today'), '/plugins/daily-english/api/');
  assert.equal(resolveApiBase('/api/Plugins/daily-english/index.html'), '/plugins/daily-english/api/');
  assert.equal(resolveUiBase('/api/Plugins/daily-english/Assets/index.html'), '/plugins/daily-english/');
});

test('DE-02: hash routes cover today/history/settings/deep-linked day and reject bad dates', () => {
  assert.deepEqual(parseRoute(''), { name: 'today' });
  assert.deepEqual(parseRoute('#/history'), { name: 'history' });
  assert.deepEqual(parseRoute('#/settings'), { name: 'settings' });
  assert.deepEqual(parseRoute('#/day/2026-12-24'), { name: 'day', date: '2026-12-24', attemptId: '' });
  assert.deepEqual(parseRoute('#/day/2026-12-24/a1'), { name: 'day', date: '2026-12-24', attemptId: 'a1' });
  assert.deepEqual(parseRoute('#/unknown/x'), { name: 'today' });
  assert.equal(isValidDate('2026-12-24'), true);
  assert.equal(isValidDate('2026-02-30'), false);
  assert.equal(isValidDate('../etc/passwd'), false);
});

test('DE-03: API client sends same-origin subpath requests and surfaces status/code', async () => {
  const seen = [];
  const api = createApi({
    base: '/plugins/daily-english/api/',
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      if (url.endsWith('days/generate')) return jsonResponse(409, { error: '忙', code: 'busy', busy: true });
      return jsonResponse(200, { ok: true });
    },
  });
  await api.getSettings();
  assert.equal(seen[0].url, '/plugins/daily-english/api/settings');
  assert.equal(seen[0].init.credentials, 'same-origin');
  await assert.rejects(() => api.generate({ date: '2026-12-24' }), (err) => {
    assert.equal(err.status, 409);
    assert.equal(err.code, 'busy');
    assert.match(stateMod.friendlyError(err), /已有生成任务/);
    return true;
  });
});

// ---------------------------------------------------------------------------
// 2. Real UI events through shipped app.js
// ---------------------------------------------------------------------------
test('DE-04: console boots from a deep-linked day refresh, renders passage/questions, and answers via real UI events', async (t) => {
  const backend = makeBackend();
  const ui = await bootConsole({ backend, pathname: MOUNT, hash: '#/day/2026-12-24' });
  t.after(ui.restore);

  assert.equal(ui.location.hash, '#/day/2026-12-24');
  const text = ui.byId.main.fullText();
  assert.match(text, /A Day/);
  assert.match(text, /Hello world\./);
  assert.match(text, /生词比例 10\.00%/);
  // No answer leakage in the pre-submit DOM.
  assert.ok(!text.includes('correctOption'));
  assert.ok(!text.includes('参考答案'));

  const articles = ui.byId.main.findAll((n) => n.dataset && n.dataset.qid);
  assert.deepEqual(articles.map((a) => a.dataset.qid), ['q1', 'q2', 'q3', 'q4']);
  assert.deepEqual(articles.map((a) => a.dataset.qtype), ['listening_mcq', 'cloze', 'reading_mcq', 'reading_short']);

  // Real change event on a listening radio.
  const listenRadio = articles[0].findAll((n) => n.tagName === 'input' && n.attrs.type === 'radio')[0];
  assert.equal(listenRadio.value, 'A');
  listenRadio.dispatch('change');
  assert.match(ui.byId.main.fullText(), /已作答 1\/4 题/);

  // Cloze input (onInput) and short answer input (onInput).
  const clozeInput = articles[1].find((n) => n.tagName === 'input' && n.attrs.type === 'text');
  clozeInput.value = 'go';
  clozeInput.dispatch('input');
  const shortInput = articles[3].find((n) => n.tagName === 'input' && n.attrs.type === 'text');
  shortInput.value = 'It is fine.';
  shortInput.dispatch('input');
  assert.match(ui.byId.main.fullText(), /已作答 3\/4 题/);

  // Real click on submit -> payload carries only answered qids.
  ui.byId.main.byId('submit-btn').click();
  await wait(80);
  const submit = backend.calls.find((c) => c.url.endsWith('/submit'));
  assert.ok(submit, 'submit request missing');
  assert.deepEqual(submit.body, { attemptId: 'a1', answers: { q1: 'A', q2: { b1: 'go' }, q4: 'It is fine.' } });
  assert.equal(submit.url, '/plugins/daily-english/api/days/2026-12-24/submit');

  // After grading: result card, explanations, and retest control render.
  const after = ui.byId.main.fullText();
  assert.match(after, /本次成绩/);
  assert.match(after, /6\/8/);
  assert.match(after, /解析/);
  assert.ok(ui.byId.main.byId('retest-btn'));

  // Real click on retest -> POST retest (no model), UI resets answers.
  ui.byId.main.byId('retest-btn').click();
  await wait(80);
  assert.ok(backend.calls.some((c) => c.url.endsWith('/retest') && c.method === 'POST'));
  assert.match(ui.byId.main.fullText(), /已作答 0\/4 题/);
});

test('DE-05: hash navigation drives history and settings views and real form controls issue same-origin writes', async (t) => {
  const backend = makeBackend();
  const ui = await bootConsole({ backend, hash: '#/history' });
  t.after(ui.restore);
  assert.equal(ui.tabs.find((t) => t.dataset.nav === 'history').classList.contains('active'), true);
  assert.match(ui.byId.main.fullText(), /历史存档/);
  assert.match(ui.byId.main.fullText(), /2026-12-24/);

  ui.dispatchHash('#/settings');
  await wait(80);
  assert.equal(ui.tabs.find((t) => t.dataset.nav === 'settings').classList.contains('active'), true);
  assert.ok(ui.byId.main.byId('save-settings-btn'));

  // Real change event on the plan time input, then click save.
  const timeInput = ui.byId.main.byId('planTime');
  timeInput.value = '08:15';
  timeInput.dispatch('change', { target: { value: '08:15' } });
  ui.byId.main.byId('save-settings-btn').click();
  await wait(80);
  const put = backend.calls.find((c) => c.url.endsWith('/api/settings') && c.method === 'PUT');
  assert.ok(put, 'PUT settings missing');
  assert.equal(put.body.plan.time, '08:15');
  assert.equal(put.body.plan.enabled, false); // scheduler off by default

  // Real input + click on credential save keeps plaintext out of the DOM.
  const keyInput = ui.byId.main.byId('apiKey');
  keyInput.value = 'sk-proj-test-key';
  keyInput.dispatch('input');
  ui.byId.main.byId('save-credential-btn').click();
  await wait(80);
  const cred = backend.calls.find((c) => c.url.endsWith('/credential') && c.method === 'PUT');
  assert.ok(cred);
  assert.equal(cred.body.apiKey, 'sk-proj-test-key');
  assert.ok(!ui.byId.main.fullText().includes('sk-proj-test-key'));

  ui.dispatchHash('#/today');
  await wait(60);
  assert.equal(ui.tabs.find((t) => t.dataset.nav === 'today').classList.contains('active'), true);
});

test('DE-06: generating today through the real button uses the subpath endpoint and opens the day', async (t) => {
  const backend = makeBackend({ todaySummary: false, generateStatus: 'ready' });
  const ui = await bootConsole({ backend, hash: '#/today' });
  t.after(ui.restore);
  assert.match(ui.byId.main.fullText(), /还没有学习记录/);
  ui.byId.main.byId('generate-btn').click();
  await wait(120);
  const gen = backend.calls.find((c) => c.url === '/plugins/daily-english/api/days/generate' && c.method === 'POST');
  assert.ok(gen, 'generate POST missing');
  assert.ok(gen.body.date, 'generate should send a date');
  // After a ready response the console reloads days and opens the day view.
  assert.match(ui.byId.main.fullText(), /Hello world\./);
});

// ---------------------------------------------------------------------------
// 3. Listening fallback (no local English voice -> 未测, never full score)
// ---------------------------------------------------------------------------
test('DE-07: speech controller only accepts local English voices and marks untested when none exist', () => {
  const networkOnly = { getVoices: () => [{ name: 'Cloud', lang: 'en-US', localService: false }], speak() {}, cancel() {} };
  const uttFactory = (text) => ({ text });
  const ctl = speechMod.createSpeechController({ windowLike: { speechSynthesis: networkOnly }, utteranceFactory: uttFactory });
  assert.equal(speechMod.pickLocalEnglishVoice(networkOnly.getVoices()), null);
  assert.equal(ctl.availability().ok, false);
  assert.equal(ctl.availability().reason, 'no-local-voice');

  const withLocal = { getVoices: () => [{ name: 'Local', lang: 'en-GB', localService: true }] };
  assert.equal(speechMod.pickLocalEnglishVoice(withLocal.getVoices()).name, 'Local');

  const unsupported = speechMod.createSpeechController({ windowLike: {} });
  assert.equal(unsupported.availability().reason, 'browser-unsupported');
});

test('DE-08: with network-only TTS in the browser, playing listening never calls TTS and UI marks 未测 without inflating score', async (t) => {
  const backend = makeBackend();
  const ui = await bootConsole({ backend, hash: '#/day/2026-12-24', speechSynthesis: backend.speechSynthesis });
  t.after(ui.restore);

  assert.equal(backend.speakCalls, 0, 'network voice must never be spoken');
  const playBtn = ui.byId.main.find((n) => n.dataset && n.dataset.playListening);
  playBtn.click();
  await wait(30);
  assert.equal(backend.speakCalls, 0, 'no speechSynthesis.speak on a non-local voice');
  // No external audio request was made either.
  assert.ok(!backend.calls.some((c) => c.url.includes('/audio')));
  const text = ui.byId.main.fullText();
  assert.match(text, /没有本地英语音色/);
  assert.match(text, /听力未测/);
  assert.match(text, /听力：未测/);

  // Answer everything and submit: listening is reported untested and not counted as full score.
  const articles = ui.byId.main.findAll((n) => n.dataset && n.dataset.qid);
  articles[0].findAll((n) => n.tagName === 'input' && n.attrs.type === 'radio')[0].dispatch('change');
  const clozeInput = articles[1].find((n) => n.tagName === 'input' && n.attrs.type === 'text');
  clozeInput.value = 'go'; clozeInput.dispatch('input');
  articles[2].findAll((n) => n.tagName === 'input' && n.attrs.type === 'radio')[0].dispatch('change');
  const shortInput = articles[3].find((n) => n.tagName === 'input' && n.attrs.type === 'text');
  shortInput.value = 'Fine.'; shortInput.dispatch('input');
  ui.byId.main.byId('submit-btn').click();
  await wait(80);

  const resText = ui.byId.main.fullText();
  assert.match(resText, /听力记未测/);
  assert.match(resText, /不折算为满分/);
  assert.match(resText, /非听力部分得分/);
});

test('DE-09: static browser speech path works with a local English voice and cancels on navigation', async (t) => {
  const spoken = [];
  let cancelled = 0;
  class Utterance { constructor(text) { this.text = text; } }
  const synth = {
    getVoices: () => [{ name: 'Local EN', lang: 'en-US', localService: true }],
    speak(u) { spoken.push(u); u.onstart && u.onstart(); u.onend && u.onend(); },
    cancel() { cancelled += 1; },
  };
  const backend = makeBackend();
  const ui = await bootConsole({ backend, hash: '#/day/2026-12-24', speechSynthesis: synth });
  t.after(ui.restore);
  ui.byId.main.byId('speak-passage-btn').click();
  await wait(30);
  assert.equal(spoken.length, 1);
  assert.match(spoken[0].text, /Hello world\./);
  assert.equal(spoken[0].lang, 'en-US');
  assert.equal(spoken[0].voice.name, 'Local EN');
  assert.match(ui.byId.main.fullText(), /朗读完成|本地音色/);
  assert.ok(cancelled >= 1);
  // Navigating away cancels speech as well.
  ui.dispatchHash('#/history');
  await wait(60);
  assert.ok(cancelled >= 2);
});

// ---------------------------------------------------------------------------
// 4. Manifest & static asset contract (no external TTS, no inline scripts)
// ---------------------------------------------------------------------------
test('DE-09b: settings validation accepts only https or the exact local ai-gateway base URL', () => {
  const baseForm = {
    planTime: '07:30', planTimezone: 'Asia/Shanghai', newRatioMaxA2: 0.08, newRatioMaxB1: 0.12,
    chatModel: 'stable-code-latest', timeoutSec: 45, maxRetries: 1,
  };
  assert.deepEqual(stateMod.validateSettingsForm({ ...baseForm, baseUrl: 'https://api.example.com/v1' }), []);
  assert.deepEqual(stateMod.validateSettingsForm({ ...baseForm, baseUrl: 'http://127.0.0.1:18096/v1' }), []);
  assert.deepEqual(stateMod.validateSettingsForm({ ...baseForm, baseUrl: 'http://127.0.0.1:18096/v1/' }), []);
  for (const bad of [
    'http://127.0.0.1:18097/v1',
    'http://127.0.0.1:18096/v2',
    'http://127.0.0.1:18096/v1/extra',
    'http://127.0.0.1:18096/v1?x=1',
    'http://127.0.0.1:18096/v1#f',
    'http://localhost:18096/v1',
    'http://[::1]:18096/v1',
    'http://user:pass@127.0.0.1:18096/v1',
    'http://127.0.0.1:18096/v1//evil',
    'http://192.0.2.5:18096/v1',
    'ftp://127.0.0.1:18096/v1',
  ]) {
    const errs = stateMod.validateSettingsForm({ ...baseForm, baseUrl: bad });
    assert.ok(errs.length > 0, `${bad} must be rejected`);
  }
});

test('DE-10: manifest declares subpath_proxy platform_session ingress and browser-only speech; UI is complete', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'plugin.json'), 'utf8'));
  assert.equal(manifest.id, 'daily-english');
  assert.equal(manifest.profile, 'Resident');
  assert.equal(manifest.ingress.enabled, true);
  const route = manifest.ingress.routes[0];
  assert.equal(route.transport.mode, 'subpath_proxy');
  assert.equal(route.security.auth, 'platform_session');
  assert.equal(route.target.stripPrefix, true);

  const html = fs.readFileSync(path.join(UI_DIR, 'index.html'), 'utf8');
  assert.match(html, /<script type="module" src="\.\/app\.js"><\/script>/);
  assert.match(html, /href="\.\/styles\.css"/);
  assert.ok(!/https?:\/\//.test(html), 'UI must not embed external URLs');
  for (const file of ['index.html', 'styles.css', 'app.js', 'api.js', 'controller.js', 'state.js', 'speech.js']) {
    assert.ok(fs.existsSync(path.join(UI_DIR, file)), `missing ui/${file}`);
  }
  // No absolute /api/ literal or global TTS/network speech imports in UI code.
  for (const file of ['api.js', 'app.js', 'controller.js', 'state.js', 'speech.js']) {
    const src = fs.readFileSync(path.join(UI_DIR, file), 'utf8');
    assert.ok(!/['"`]\/api\//.test(src), `${file} hardcodes an absolute /api/ path`);
  }
  const speechSrc = fs.readFileSync(path.join(UI_DIR, 'speech.js'), 'utf8');
  assert.ok(!/speechSynthesis\.speak\(/.test(speechSrc.replace(/synth\.speak\(/g, '')), 'no direct global speech use');
  assert.ok(!/audio\/speech|fetch\(/.test(speechSrc), 'speech.js must not call any network TTS endpoint');
});


// ---------------------------------------------------------------------------
// 5. local-tts integration, playback-aware scoring, fallback & legacy
// ---------------------------------------------------------------------------
const AUDIO_DAY = {
  ...DAY,
  media: {
    audio: {
      status: 'ready', mode: 'local-tts', voice: 'en_US-lessac-medium', backend: 'piper',
      items: {
        passage: { status: 'ready', mode: 'local-tts', url: './api/days/2026-12-24/audio/passage', bytes: 2048 },
        q1: { status: 'ready', mode: 'local-tts', url: './api/days/2026-12-24/audio/q1', bytes: 1024 },
      },
    },
  },
};

function makeLocalBackend({ audioFail = false, legacy = false } = {}) {
  const backend = makeBackend({ day: AUDIO_DAY, existingAttempt: true });
  backend.playbackCalls = [];
  const origFetch = backend.fetch;
  backend.fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    const reqPath = String(url).split('?')[0];
    const p = reqPath.slice(`${MOUNT}api/`.length);
    if (p === 'days/2026-12-24/audio' && method === 'GET') {
      return jsonResponse(200, { date: '2026-12-24', mode: 'local-tts', items: AUDIO_DAY.media.audio.items, audio: AUDIO_DAY.media.audio, fallback: 'browser-speech' });
    }
    if (p === 'days/2026-12-24/audio/prefetch') return jsonResponse(200, { started: false, total: 2, ready: 2, mode: 'local-tts' });
    if (p === 'days/2026-12-24/playback') {
      backend.playbackCalls.push(body);
      const played = body.status === 'played';
      return jsonResponse(200, { attempt: { attemptId: 'a1', playbackKnown: true, playback: { [body.qid]: { played, status: body.status, method: body.method } } } });
    }
    if (p === 'days/2026-12-24' && method === 'GET') {
      return jsonResponse(200, {
        day: AUDIO_DAY, attempt: null,
        activeAttempt: { attemptId: 'a1', questions: QUESTIONS, submitted: false, playbackKnown: !legacy, playback: legacy ? undefined : {} },
        jobStatus: '',
      });
    }
    if (p === 'days/2026-12-24/submit') {
      backend.submitted = true;
      const result = legacy
        ? { earned: 8, maxScore: 8, percent: 100, totalQuestions: 8, countedQuestions: 8, completionPercent: 100, playbackKnown: false, items: [] }
        : { earned: 6, maxScore: 6, percent: 100, totalQuestions: 8, countedQuestions: 6, completionPercent: 75, playbackKnown: true, excludedListening: 2, items: [
            { qid: 'q1', type: 'listening_mcq', correct: true, earned: 0, maxScore: 0, counted: false, played: false, excludedReason: 'not_played' },
            { qid: 'q2', type: 'cloze', correct: true, earned: 2, maxScore: 2, counted: true },
            { qid: 'q3', type: 'reading_mcq', correct: true, earned: 2, maxScore: 2, counted: true },
            { qid: 'q4', type: 'reading_short', correct: true, earned: 2, maxScore: 2, counted: true },
          ] };
      return jsonResponse(200, { attempt: { attemptId: 'a1', result }, result });
    }
    return origFetch(url, init);
  };
  backend.audioFail = audioFail;
  return backend;
}

test('DE-11: local-tts audio plays via window.Audio under the mount, reports server-side played, and no-voice prompt is truthful', async (t) => {
  const played = [];
  class FakeAudio {
    constructor(url) { this.url = url; this.playbackRate = 1; this.currentTime = 0; played.push(this); }
    play() { this.onstarted = true; if (this.onerrorOnPlay) return Promise.reject(new Error('x')); return Promise.resolve(); }
    pause() {}
  }
  const backend = makeLocalBackend();
  const ui = await bootConsole({ backend, hash: '#/day/2026-12-24', speechSynthesis: backend.speechSynthesis, Audio: FakeAudio });
  t.after(ui.restore);
  assert.match(ui.byId.main.fullText(), /local-tts 本地音频/);
  // Set 1.5x rate through the real select change event.
  const rateSel = ui.byId.main.byId('audio-rate');
  rateSel.dispatch('change', { target: { value: '1.5' } });
  // Click the real listening play button.
  const playBtn = ui.byId.main.find((n) => n.dataset && n.dataset.playListening === 'q1');
  playBtn.click();
  await wait(40);
  assert.equal(played.length, 1, 'Audio should be constructed for local-tts asset');
  assert.equal(played[0].url, '/plugins/daily-english/api/days/2026-12-24/audio/q1');
  assert.equal(played[0].playbackRate, 1.5);
  await wait(20);
  const pb = backend.playbackCalls.find((c) => c.qid === 'q1');
  assert.ok(pb, 'playback report missing');
  assert.equal(pb.status, 'played');
  assert.equal(pb.method, 'local-tts');
  assert.equal(backend.speakCalls, 0, 'no browser speech when local audio works');
  assert.match(ui.byId.main.fullText(), /已播放/);

  // Answer all + submit -> completion 6/8 75% rendered, excluded listening noted.
  const articles = ui.byId.main.findAll((n) => n.dataset && n.dataset.qid);
  articles[0].findAll((n) => n.tagName === 'input' && n.attrs.type === 'radio')[0].dispatch('change');
  const clozeInput = articles[1].find((n) => n.tagName === 'input' && n.attrs.type === 'text');
  clozeInput.value = 'go'; clozeInput.dispatch('input');
  articles[2].findAll((n) => n.tagName === 'input' && n.attrs.type === 'radio')[0].dispatch('change');
  const shortInput = articles[3].find((n) => n.tagName === 'input' && n.attrs.type === 'text');
  shortInput.value = 'Fine.'; shortInput.dispatch('input');
  ui.byId.main.byId('submit-btn').click();
  await wait(80);
  const text = ui.byId.main.fullText();
  assert.match(text, /完成度：6\/8 完成度 75\.0%/);
  assert.match(text, /未成功播放，未计入得分与完成度/);
});

test('DE-12: local audio failure falls back to browser voice, and no-voice shows explicit prompt', async (t) => {
  class FailingAudio {
    constructor(url) { this.url = url; }
    play() { return Promise.reject(Object.assign(new Error('bad'), { name: 'NotSupportedError' })); }
    pause() {}
  }
  const spoken = [];
  const synth = {
    getVoices: () => [{ name: 'Local EN', lang: 'en-US', localService: true }],
    speak(u) { spoken.push(u); u.onstart && u.onstart(); u.onend && u.onend(); },
    cancel() {},
  };
  const backend = makeLocalBackend();
  const ui = await bootConsole({ backend, hash: '#/day/2026-12-24', speechSynthesis: synth, Audio: FailingAudio });
  t.after(ui.restore);
  const playBtn = ui.byId.main.find((n) => n.dataset && n.dataset.playListening === 'q1');
  playBtn.click();
  await wait(60);
  assert.equal(spoken.length, 1, 'browser speech fallback should run after audio error');
  assert.match(ui.byId.main.fullText(), /已回退浏览器本地音色/);
  const failedReport = backend.playbackCalls.find((c) => c.status === 'failed');
  assert.ok(failedReport, 'failed playback reported');
  assert.equal(failedReport.method, 'local-tts');
  assert.ok(spoken[0].text.includes('Listen and choose.'));

  // No local voice + failing local audio -> explicit prompt, never counted as played.
  const backend2 = makeLocalBackend();
  const ui2 = await bootConsole({ backend: backend2, hash: '#/day/2026-12-24', speechSynthesis: backend2.speechSynthesis, Audio: FailingAudio });
  t.after(ui2.restore);
  const btn2 = ui2.byId.main.find((n) => n.dataset && n.dataset.playListening === 'q1');
  btn2.click();
  await wait(60);
  const t2 = ui2.byId.main.fullText();
  assert.match(t2, /没有本地英语音色/);
  assert.match(t2, /听力未测/);
  assert.ok(!backend2.playbackCalls.some((c) => c.status === 'played'), 'must never report played when no audio succeeded');
});

test('DE-13: legacy attempts without playback state are labelled unknown and never fabricated', () => {
  const legacy = { earned: 8, maxScore: 8, percent: 100, items: [{ qid: 'q1', type: 'listening_mcq', correct: true, earned: 1, maxScore: 1 }] };
  const sum = stateMod.summarizeResult(legacy, QUESTIONS, {});
  assert.equal(sum.playbackKnown, false);
  assert.equal(sum.completionPercent, 100);
  assert.match(stateMod.completionLabel(sum), /完成度未知（旧记录）/);
  assert.equal(stateMod.playbackLabel(null, false), '播放状态未知');
  // New attempt: listening answer filled but not played -> not counted.
  const comp = stateMod.summarizeCompletion(QUESTIONS, { q1: 'A', q2: { b1: 'go' }, q3: 'A', q4: 'x' }, { playback: { q1: { played: false, status: 'unplayed' } }, playbackKnown: true });
  assert.equal(comp.counted, 3);
  assert.equal(comp.total, 4);
  assert.equal(comp.excludedListening, 1);
  // After successful playback the same filled answer counts.
  const comp2 = stateMod.summarizeCompletion(QUESTIONS, { q1: 'A', q2: { b1: 'go' }, q3: 'A', q4: 'x' }, { playback: { q1: { played: true, status: 'played' } }, playbackKnown: true });
  assert.equal(comp2.counted, 4);
  assert.equal(comp2.completionPercent, 100);
  assert.equal(stateMod.playbackLabel({ played: true, status: 'played' }, true), '已播放');
  assert.equal(stateMod.playbackLabel({ played: false, status: 'failed', reason: 'audio-error' }, true), '播放失败（audio-error）');
});

test('DE-14: local-tts plugin manifest keeps daily-english ACL and exposes chunked audio reader', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins', 'local-tts', 'plugin.json'), 'utf8'));
  assert.deepEqual(manifest.security.allowedCallers, ['daily-english']);
  assert.equal(manifest.network.port, 18123);
  const goSrc = fs.readFileSync(path.join(ROOT, 'plugins', 'local-tts', 'internal', 'server', 'server.go'), 'utf8');
  assert.match(goSrc, /GET \/api\/audio\/\{id\}\/chunk/);
  assert.match(goSrc, /MaxAudioChunkBytes/);
});


test('DE-16: selection-speak word extraction, normalization and popover clamping', async () => {
  const mod = await import('../../plugins/daily-english/ui/selection-speak.js');
  assert.equal(mod.extractEnglishWordAt('My name is Anna.', 4), 'name');
  assert.equal(mod.extractEnglishWordAt("I don't know.", 4), "don't");
  assert.equal(mod.extractEnglishWordAt('well-known author', 6), 'well-known');
  assert.equal(mod.extractEnglishWordAt('这是中文测试', 2), '');

  assert.equal(mod.normalizeSpeakText('  Hello   world!  '), 'Hello world!');
  assert.equal(mod.normalizeSpeakText('中文标点！？'), '');
  assert.equal(mod.normalizeSpeakText('a'.repeat(600)).length, mod.MAX_SPEAK_CHARS);

  const above = mod.computePopoverPosition({ left: 100, right: 200, top: 200, bottom: 220 }, { width: 800, height: 600 });
  assert.ok(above.top < 200, 'popover should appear above selection when space allows');
  const flipped = mod.computePopoverPosition({ left: 5, right: 20, top: 10, bottom: 30 }, { width: 390, height: 600 });
  assert.ok(flipped.top >= 30, 'popover should flip below when near top edge');
  assert.ok(flipped.left >= 8, 'popover should clamp inside left viewport margin');

  const picked = mod.pickLocalEnglishVoice([
    { name: 'Remote EN', lang: 'en-US', localService: false },
    { name: 'Local ZH', lang: 'zh-CN', localService: true },
    { name: 'Local EN-US', lang: 'en-US', localService: true },
  ]);
  assert.equal(picked && picked.name, 'Local EN-US');
  assert.equal(mod.pickLocalEnglishVoice([{ name: 'Local ZH', lang: 'zh-CN', localService: true }]), null);
});
