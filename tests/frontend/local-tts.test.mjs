// local-tts plugin console regression tests.
//
// Covers: subpath base/route resolution (deep links + Assets mount), API client
// same-origin subpath requests, real DOM event wiring through the shipped
// app.js (settings save, credential save without echo, synthesis, preview,
// voice selection via hash route, cache clear, status/log view), and the
// manifest contract (local default, trusted caller ACL, platform_session).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PLUGIN_DIR = path.join(ROOT, 'plugins', 'local-tts');
const MOUNT = '/plugins/local-tts/';

const { resolveApiBase, resolveUiBase, routeHref, parseRoute, createApi } =
  await import(new URL('../../plugins/local-tts/ui/api.js', import.meta.url));
const stateMod = await import(new URL('../../plugins/local-tts/ui/state.js', import.meta.url));

// ---------------------------------------------------------------------------
// Minimal DOM sufficient for the shipped app.js.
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

const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

const SETTINGS = {
  backend: 'piper',
  onlineEnabled: false,
  fallbackEnabled: true,
  fallbackOrder: ['piper', 'kokoro', 'local-openai'],
  maxChars: 1200,
  timeoutSec: 20,
  maxConcurrency: 2,
  cacheMaxMB: 64,
  maxDurationSec: 60,
  defaultSpeed: 1,
  piper: { binary: 'piper', modelDir: '/app/data/plugins/local-tts/state/models', defaultVoice: 'en_US-lessac-medium', speakerId: -1 },
  kokoro: { python: 'python3', modelDir: '/app/data/plugins/local-tts/state/kokoro/models', modelId: '', modelFile: 'kokoro-v1.0.onnx', voicesFile: 'voices-v1.0.bin', defaultVoice: 'af_heart' },
  localOpenAI: { baseUrl: 'http://127.0.0.1:8880/v1', model: 'kokoro', defaultVoice: 'af_heart' },
  edgeTTS: { binary: 'edge-tts', ffmpeg: 'ffmpeg', defaultVoice: 'en-US-JennyNeural', enabled: false, allowFallback: false },
  onlineOpenAI: { baseUrl: 'https://api.example.com/v1', model: 'tts-1', defaultVoice: 'alloy' },
  azure: { region: '', endpoint: '', defaultVoice: 'en-US-JennyNeural' },
};

const STATUS = {
  ok: true,
  version: '0.1.0',
  activeBackend: 'piper',
  onlineEnabled: false,
  fallbackEnabled: true,
  fallbackOrder: ['piper', 'kokoro', 'local-openai'],
  backends: {
    piper: { name: 'piper', available: true, configured: true, online: false, detail: 'Piper 本地合成就绪', voiceCount: 1, running: false, memoryBytes: 0 },
    kokoro: { name: 'kokoro', available: true, configured: true, online: false, detail: 'Kokoro ONNX 本地合成就绪', voiceCount: 7, running: true, memoryBytes: 4096 },
    'local-openai': { name: 'local-openai', available: true, configured: true, online: false, detail: '本机 OpenAI 兼容语音服务', voiceCount: 7 },
    'edge-tts': { name: 'edge-tts', available: false, configured: false, online: true, detail: 'Edge TTS 默认关闭', voiceCount: 6 },
    'openai-compatible': { name: 'openai-compatible', available: false, configured: false, online: true, paid: true, detail: '在线合成关闭', voiceCount: 6 },
    azure: { name: 'azure', available: false, configured: false, online: true, paid: true, detail: '尚未配置 Azure 区域', voiceCount: 6 },
  },
  cache: { entries: 1, bytes: 2048, maxBytes: 64 * 1024 * 1024, maxEntries: 512 },
  inFlight: 0,
  maxConcurrency: 2,
  maxChars: 1200,
  timeoutSec: 20,
  maxDurationSec: 60,
  defaultSpeed: 1,
  time: '2026-12-25T08:00:00Z',
};

const META = {
  version: '0.1.0',
  backends: ['piper', 'kokoro', 'local-openai', 'edge-tts', 'openai-compatible', 'azure'],
  providers: ['openai', 'azure', 'local-openai'],
  limits: {
    maxChars: [1, 4000], timeoutSec: [3, 60], maxConcurrency: [1, 4],
    cacheMaxMB: [1, 1024], maxDurationSec: [5, 300], speed: [0.5, 2],
  },
  samples: {
    en: 'Hello! This is a voice preview.',
    zh: '你好！这是音色试听。',
  },
};

const VOICES = {
  activeBackend: 'piper',
  defaultVoice: 'en_US-lessac-medium',
  defaultSpeed: 1,
  onlineEnabled: false,
  backends: META.backends,
  voices: [{ id: 'en_US-lessac-medium', label: 'en_US-lessac-medium', lang: 'en-US', source: 'piper' }],
  byBackend: {
    piper: [
      { id: 'en_US-lessac-medium', label: 'en_US-lessac-medium', lang: 'en-US', source: 'piper' },
      { id: 'zh_CN-huayan-medium', label: 'zh_CN-huayan-medium', lang: 'zh-CN', source: 'piper' },
    ],
    kokoro: [{ id: 'af_heart', label: 'af_heart（美式女声）', lang: 'en-US', source: 'kokoro' }],
    'local-openai': [{ id: 'af_heart', label: 'Kokoro af_heart（美式女声）', lang: 'en-US', source: 'local-openai' }],
    'edge-tts': [],
    'openai-compatible': [],
    azure: [],
  },
};

function makeBackend() {
  const calls = [];
  const backend = {
    calls,
    settings: JSON.parse(JSON.stringify(SETTINGS)),
    credentials: {
      openai: { provider: 'openai', hasKey: false, maskedTail: '' },
      azure: { provider: 'azure', hasKey: false, maskedTail: '' },
      'local-openai': { provider: 'local-openai', hasKey: false, maskedTail: '' },
    },
    cacheEntries: 1,
    models: {
      engines: ['piper', 'kokoro'],
      totalBytes: 1024,
      storageMaxBytes: 2 * 1024 * 1024 * 1024,
      catalogs: { piper: '/state/catalogs/piper.json', kokoro: '/state/catalogs/kokoro.json' },
      download: null,
      models: {
        piper: [
          { engine: 'piper', id: 'en_US-lessac-medium', version: '1.0.0', source: 'https://example.com/voices', license: 'CC-BY 4.0', installed: false, enabled: false, active: false, sizeBytes: 1024, status: 'not_installed', detail: '尚未下载', files: [{ name: 'en_US-lessac-medium.onnx', size: 1024, sha256: 'a'.repeat(64), url: 'https://example.com/a.onnx' }] },
          { engine: 'piper', id: 'zh_CN-huayan-medium', version: '1.0.0', source: 'https://example.com/voices', installed: true, enabled: false, active: false, sizeBytes: 2048, status: 'installed', detail: '已启用', files: [{ name: 'zh_CN-huayan-medium.onnx', size: 2048, sha256: 'b'.repeat(64), url: 'https://example.com/b.onnx' }] },
          { engine: 'piper', id: 'manual_voice', version: 'manual', source: '管理员本地提供', installed: true, enabled: false, active: false, sizeBytes: 512, status: 'unverified', detail: '非可信目录托管', files: [] },
        ],
        kokoro: [
          { engine: 'kokoro', id: 'v1.0', version: '1.0.0', source: 'https://example.com/kokoro', installed: true, enabled: true, active: true, sizeBytes: 4096, status: 'installed', detail: '当前激活模型', files: [{ name: 'kokoro-v1.0.onnx', size: 4096, sha256: 'c'.repeat(64), url: 'https://example.com/k.onnx' }] },
        ],
      },
    },
    fetch: async (url, init = {}) => {
      const method = init.method || 'GET';
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ url, method, body });
      const reqPath = String(url).split('?')[0];
      assert.ok(reqPath.startsWith(`${MOUNT}api/`), `request escaped mount prefix: ${url}`);
      const p = reqPath.slice(`${MOUNT}api/`.length);
      if (p === 'meta') return jsonResponse(200, META);
      if (p === 'settings' && method === 'GET') return jsonResponse(200, { settings: backend.settings, credentials: backend.credentials });
      if (p === 'settings' && method === 'PUT') {
        const next = { ...backend.settings, ...(body || {}) };
        backend.settings = next;
        return jsonResponse(200, { settings: next, credentials: backend.credentials, resetCredentials: [] });
      }
      if (p === 'status') {
        return jsonResponse(200, {
          ...STATUS,
          activeBackend: backend.settings.backend,
          onlineEnabled: backend.settings.onlineEnabled,
          cache: { ...STATUS.cache, entries: backend.cacheEntries },
        });
      }
      if (p === 'voices') return jsonResponse(200, { ...VOICES, activeBackend: backend.settings.backend, defaultVoice: backend.settings.piper.defaultVoice });
      if (p === 'credentials' && method === 'GET') return jsonResponse(200, { credentials: backend.credentials });
      if (p.startsWith('credentials/') && method === 'PUT') {
        const provider = decodeURIComponent(p.slice('credentials/'.length));
        const key = String(body?.apiKey || '');
        backend.credentials[provider] = { provider, hasKey: Boolean(key), maskedTail: key ? key.slice(-4) : '' };
        return jsonResponse(200, { credential: backend.credentials[provider], credentials: backend.credentials });
      }
      if (p === 'synthesize') {
        return jsonResponse(200, {
          audioId: 'a'.repeat(64), url: `${MOUNT}api/audio/${'a'.repeat(64)}`, apiPath: `audio/${'a'.repeat(64)}`,
          backend: body.backend || backend.settings.backend, voice: body.voice || 'en_US-lessac-medium',
          speed: body.speed || 1, format: 'wav', bytes: 4096, durationMs: 120, cached: false, sha256: 'f'.repeat(64), chars: [...String(body.text || '').trim()].length,
        });
      }
      if (p === 'preview') {
        return jsonResponse(200, {
          audioId: 'b'.repeat(64), url: `${MOUNT}api/audio/${'b'.repeat(64)}`, apiPath: `audio/${'b'.repeat(64)}`,
          backend: body.backend || backend.settings.backend, voice: body.voice || 'en_US-lessac-medium',
          speed: body.speed || 1, format: 'wav', bytes: 2048, durationMs: 80, cached: false, sha256: 'e'.repeat(64), chars: 60,
        });
      }
      if (p === 'cache' && method === 'DELETE') {
        const removed = backend.cacheEntries;
        backend.cacheEntries = 0;
        return jsonResponse(200, { removed, freedBytes: removed * 2048, cache: { ...STATUS.cache, entries: 0, bytes: 0 } });
      }
      if (p === 'logs') {
        return jsonResponse(200, { lines: [{ time: '2026-12-25T08:00:00Z', level: 'info', message: 'synthesized backend=piper' }] });
      }
      if (p === 'models' && method === 'GET') {
        return jsonResponse(200, backend.models);
      }
      if (p.startsWith('models/') && p.endsWith('/release') && method === 'POST') {
        const engine = decodeURIComponent(p.slice('models/'.length, -'/release'.length));
        return jsonResponse(200, { engine, killed: 1 });
      }
      if (p.startsWith('models/') && p.endsWith('/download') && method === 'POST') {
        const engine = decodeURIComponent(p.slice('models/'.length, -'/download'.length));
        const id = body?.id;
        const list = backend.models.models[engine] || [];
        const m = list.find((x) => x.id === id);
        if (!m) return jsonResponse(404, { error: '未知模型', code: 'not_found' });
        m.installed = true; m.status = 'installed'; m.detail = '已下载并校验 SHA256';
        backend.models.download = { engine, id, state: 'done', bytesDone: m.sizeBytes, totalBytes: m.sizeBytes, percent: 100 };
        return jsonResponse(200, { model: m });
      }
      if (p.startsWith('models/') && p.endsWith('/activate') && method === 'POST') {
        const parts = p.split('/');
        const engine = decodeURIComponent(parts[1]);
        const id = decodeURIComponent(parts[2]);
        const list = backend.models.models[engine] || [];
        for (const m of list) { m.active = m.id === id; m.enabled = m.id === id; }
        return jsonResponse(200, { model: list.find((x) => x.id === id), settings: backend.settings });
      }
      if (p.startsWith('models/') && p.endsWith('/disable') && method === 'POST') {
        const parts = p.split('/');
        const engine = decodeURIComponent(parts[1]);
        const id = decodeURIComponent(parts[2]);
        const list = backend.models.models[engine] || [];
        for (const m of list) { if (m.id === id) { m.active = false; m.enabled = false; m.status = 'disabled'; } }
        return jsonResponse(200, { model: list.find((x) => x.id === id), settings: backend.settings });
      }
      if (p.startsWith('models/') && method === 'DELETE') {
        const parts = p.split('/');
        const engine = decodeURIComponent(parts[1]);
        const id = decodeURIComponent(parts[2]);
        const list = backend.models.models[engine] || [];
        const idx = list.findIndex((x) => x.id === id);
        if (idx >= 0) { list[idx].installed = false; list[idx].status = 'not_installed'; list[idx].detail = '已卸载'; }
        return jsonResponse(200, { model: idx >= 0 ? list[idx] : { engine, id } });
      }
      return jsonResponse(404, { error: 'not found', code: 'not_found' });
    },
  };
  return backend;
}

async function bootConsole({ backend, hash = '', pathname = MOUNT, speech = null } = {}) {
  const byId = {};
  const tabs = ['config', 'voices', 'models', 'status'].map((name) => {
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
  if (speech) win.speechSynthesis = speech.speechSynthesis;
  const globals = ['window', 'document', 'location', 'Audio'];
  if (speech) globals.push('SpeechSynthesisUtterance');
  const saved = {};
  for (const key of globals) saved[key] = Object.getOwnPropertyDescriptor(globalThis, key);
  const prevFetch = globalThis.fetch;
  const install = (key, value) => Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  install('window', win);
  install('document', document);
  install('location', location);
  if (speech) install('SpeechSynthesisUtterance', speech.Utterance);
  // Deliberately no Audio constructor: playback failure must be reported, not throw.
  delete globalThis.Audio;
  globalThis.fetch = backend.fetch;
  const bootId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const url = `${new URL('../../plugins/local-tts/ui/app.js', import.meta.url).href}?boot=${bootId}`;
  const restore = () => {
    globalThis.fetch = prevFetch;
    for (const key of globals) {
      const desc = saved[key];
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    }
  };
  await import(url);
  for (let i = 0; i < 60; i++) {
    await wait(10);
    if (byId.main.children.length > 0) break;
  }
  await wait(30);
  return {
    byId, tabs, location, winListeners, restore,
    dispatchHash(nextHash) {
      location.hash = nextHash;
      for (const fn of winListeners.hashchange || []) fn();
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Subpath / deep-link helpers and API client
// ---------------------------------------------------------------------------
test('LT-01: subpath base resolves under /plugins/local-tts for deep paths and Assets mount', () => {
  for (const p of ['/plugins/local-tts', '/plugins/local-tts/', '/plugins/local-tts/index.html', '/plugins/local-tts/voices/af_heart']) {
    assert.equal(resolveApiBase(p), '/plugins/local-tts/api/', p);
    assert.equal(resolveUiBase(p), '/plugins/local-tts/', p);
  }
  assert.equal(resolveApiBase('/'), '/api/');
  assert.equal(resolveApiBase('/local-tts/api/synthesize'), '/local-tts/api/');
  assert.equal(resolveApiBase('/api/Plugins/local-tts/Assets/index.html'), '/plugins/local-tts/api/');
  assert.equal(resolveApiBase('/api/Plugins/local-tts/Assets/index.html?x=1#/voices'), '/plugins/local-tts/api/');
  assert.equal(resolveUiBase('/api/Plugins/local-tts/Assets/index.html'), '/plugins/local-tts/');
  assert.equal(routeHref('/plugins/local-tts/', 'voices/af_heart'), '/plugins/local-tts/#/voices/af_heart');
  assert.equal(routeHref('/plugins/local-tts/', 'config'), '/plugins/local-tts/#/config');
});

test('LT-02: hash routes cover config/voices deep links/status and fall back safely', () => {
  assert.deepEqual(parseRoute(''), { name: 'config' });
  assert.deepEqual(parseRoute('#/config'), { name: 'config' });
  assert.deepEqual(parseRoute('#/voices'), { name: 'voices', voice: '' });
  assert.deepEqual(parseRoute('#/voices/af_heart'), { name: 'voices', voice: 'af_heart' });
  assert.deepEqual(parseRoute('#/status'), { name: 'status' });
  assert.deepEqual(parseRoute('#/unknown/x'), { name: 'config' });
});

test('LT-03: API client sends same-origin subpath requests and surfaces status/code', async () => {
  const seen = [];
  const api = createApi({
    base: '/plugins/local-tts/api/',
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      if (url.endsWith('synthesize')) return jsonResponse(403, { error: '在线合成默认关闭', code: 'online_disabled' });
      return jsonResponse(200, { ok: true });
    },
  });
  await api.getStatus();
  assert.equal(seen[0].url, '/plugins/local-tts/api/status');
  assert.equal(seen[0].init.credentials, 'same-origin');
  await assert.rejects(() => api.synthesize({ text: 'hi', backend: 'azure' }), (err) => {
    assert.equal(err.status, 403);
    assert.equal(err.code, 'online_disabled');
    assert.match(stateMod.friendlyError(err), /在线合成默认关闭/);
    return true;
  });
  assert.equal(api.audioUrl('abc'), '/plugins/local-tts/api/audio/abc');
});

test('LT-04: state helpers build/validate settings payload and synthesis input', () => {
  const form = stateMod.settingsToForm(SETTINGS);
  assert.equal(form.backend, 'piper');
  assert.equal(form.onlineEnabled, false);
  assert.equal(form.maxChars, '1200');
  const payload = stateMod.formToSettingsPayload({ ...form, maxChars: '800', backend: 'azure', onlineEnabled: true });
  assert.equal(payload.maxChars, 800);
  assert.equal(payload.backend, 'azure');
  assert.equal(payload.piper.speakerId, -1);
  const limits = META.limits;
  assert.deepEqual(stateMod.validateSettingsForm(form, limits), []);
  assert.ok(stateMod.validateSettingsForm({ ...form, maxChars: '0' }, limits).length > 0);
  assert.ok(stateMod.validateSettingsForm({ ...form, backend: 'azure', onlineEnabled: false }, limits).length > 0);
  assert.ok(stateMod.validateSettingsForm({ ...form, backend: 'azure', onlineEnabled: true, azureRegion: '', azureEndpoint: '' }, limits).length > 0);
  assert.equal(stateMod.validateSynthInput({ text: 'hello', maxChars: 10, speed: 1 }), '');
  assert.match(stateMod.validateSynthInput({ text: '   ', maxChars: 10, speed: 1 }), /请输入/);
  assert.match(stateMod.validateSynthInput({ text: 'hello', maxChars: 3, speed: 1 }), /超过上限/);
  assert.match(stateMod.validateSynthInput({ text: 'hello', maxChars: 10, speed: 5 }), /语速/);
});

// ---------------------------------------------------------------------------
// 2. Real UI events through shipped app.js
// ---------------------------------------------------------------------------
test('LT-05: console boots in local default mode and synthesizes via real click events', async (t) => {
  const backend = makeBackend();
  const ui = await bootConsole({ backend, hash: '#/config' });
  t.after(ui.restore);

  const text = ui.byId.main.fullText();
  assert.match(text, /仅本地（禁止外发）/);
  assert.match(text, /文本合成与试听/);
  assert.ok(ui.byId.main.byId('synthesize-btn'));
  assert.equal(ui.byId.main.byId('synth-backend').value, 'piper');
  assert.equal(ui.byId.main.byId('synth-voice').value, 'en_US-lessac-medium');

  // Edit text + speed through real input events, then click synthesize.
  const ta = ui.byId.main.byId('synth-text');
  ta.value = 'Good morning, learners.';
  ta.dispatch('input', { target: { value: 'Good morning, learners.' } });
  const speed = ui.byId.main.byId('synth-speed');
  speed.value = '1.2';
  speed.dispatch('input', { target: { value: '1.2' } });
  ui.byId.main.byId('synthesize-btn').click();
  await wait(80);

  const synth = backend.calls.find((c) => c.url.endsWith('/api/synthesize'));
  assert.ok(synth, 'synthesize request missing');
  assert.equal(synth.method, 'POST');
  assert.equal(synth.body.text, 'Good morning, learners.');
  assert.equal(synth.body.speed, 1.2);
  assert.equal(synth.body.format, 'wav');
  assert.equal(synth.body.voice, 'en_US-lessac-medium');
  assert.equal(synth.body.backend, undefined); // active backend omitted

  const after = ui.byId.main.fullText();
  assert.match(after, /合成完成/);
  assert.ok(ui.byId.main.byId('synth-audio'));
  assert.equal(ui.byId.main.byId('synth-audio').attrs.src, `/plugins/local-tts/api/audio/${'a'.repeat(64)}`);

  // Without an Audio constructor, clicking play reports an error rather than throwing.
  ui.byId.main.byId('play-synth-btn').click();
  await wait(10);
  assert.match(ui.byId.main.fullText(), /不支持音频播放/);

  // Preview button uses the preview endpoint.
  ui.byId.main.byId('preview-btn').click();
  await wait(80);
  const preview = backend.calls.find((c) => c.url.endsWith('/api/preview'));
  assert.ok(preview, 'preview request missing');
  assert.equal(preview.body.voice, 'en_US-lessac-medium');
  assert.ok(ui.byId.main.byId('preview-audio'));
});

test('LT-06: settings and credentials issue same-origin writes without echoing secrets', async (t) => {
  const backend = makeBackend();
  const ui = await bootConsole({ backend, hash: '#/config' });
  t.after(ui.restore);

  // Invalid input is blocked client-side with no PUT.
  const maxChars = ui.byId.main.byId('maxChars');
  maxChars.value = '0';
  maxChars.dispatch('change', { target: { value: '0' } });
  ui.byId.main.byId('save-settings-btn').click();
  await wait(30);
  assert.ok(!backend.calls.some((c) => c.url.endsWith('/api/settings') && c.method === 'PUT'));
  assert.match(ui.byId.main.fullText(), /配置校验未通过/);

  // Selecting an online backend without enabling online is blocked.
  const backendSel = ui.byId.main.byId('backend');
  backendSel.value = 'azure';
  backendSel.dispatch('change', { target: { value: 'azure' } });
  ui.byId.main.byId('save-settings-btn').click();
  await wait(30);
  assert.ok(!backend.calls.some((c) => c.url.endsWith('/api/settings') && c.method === 'PUT'));
  assert.match(ui.byId.main.fullText(), /显式开启/);

  // Valid update: enable online + azure + set maxChars, then save.
  const online = ui.byId.main.byId('onlineEnabled');
  online.checked = true;
  online.dispatch('change', { target: { checked: true } });
  maxChars.value = '900';
  maxChars.dispatch('change', { target: { value: '900' } });
  const azureRegion = ui.byId.main.byId('azureRegion');
  azureRegion.value = 'eastasia';
  azureRegion.dispatch('change', { target: { value: 'eastasia' } });
  ui.byId.main.byId('save-settings-btn').click();
  await wait(80);
  const put = backend.calls.find((c) => c.url.endsWith('/api/settings') && c.method === 'PUT');
  assert.ok(put, 'PUT settings missing');
  assert.equal(put.body.backend, 'azure');
  assert.equal(put.body.onlineEnabled, true);
  assert.equal(put.body.maxChars, 900);
  assert.equal(put.body.azure.region, 'eastasia');
  assert.equal(put.body.piper.modelDir, '/app/data/plugins/local-tts/state/models');

  // Credential save sends the key once and renders only the masked tail.
  const keyInput = ui.byId.main.byId('cred-azure');
  keyInput.value = 'azure-test-key-123456';
  keyInput.dispatch('input', { target: { value: 'azure-test-key-123456' } });
  ui.byId.main.byId('save-cred-azure').click();
  await wait(80);
  const cred = backend.calls.find((c) => c.url.endsWith('/api/credentials/azure') && c.method === 'PUT');
  assert.ok(cred, 'credential PUT missing');
  assert.equal(cred.body.apiKey, 'azure-test-key-123456');
  const domText = ui.byId.main.fullText();
  assert.ok(!domText.includes('azure-test-key-123456'), 'plaintext key leaked into DOM');
  assert.match(domText, /尾号 3456/);
  assert.equal(ui.byId.main.byId('cred-azure').value, '');
});

test('LT-07: deep-linked voices route previews a voice and status route shows cache/logs and clears cache', async (t) => {
  const backend = makeBackend();
  const ui = await bootConsole({ backend, hash: '#/voices/af_heart' });
  t.after(ui.restore);

  // The deep link targets a voice on another backend; the route view renders.
  assert.equal(ui.tabs.find((x) => x.dataset.nav === 'voices').classList.contains('active'), true);
  assert.match(ui.byId.main.fullText(), /音色选择与试听/);
  // Switch backend to local-openai so the af_heart voice is listed, then click preview.
  const sel = ui.byId.main.byId('voices-backend');
  sel.value = 'local-openai';
  sel.dispatch('change', { target: { value: 'local-openai' } });
  await wait(20);
  const card = ui.byId.main.findAll((n) => n.dataset && n.dataset.voice === 'af_heart')[0];
  assert.ok(card, 'af_heart card missing');
  const previewBtn = card.findAll((n) => n.dataset && n.dataset.action === 'preview')[0];
  assert.ok(previewBtn);
  previewBtn.click();
  await wait(80);
  const preview = backend.calls.find((c) => c.url.endsWith('/api/preview'));
  assert.ok(preview, 'preview request missing');
  assert.equal(preview.body.voice, 'af_heart');
  assert.equal(preview.body.backend, 'local-openai');
  assert.ok(ui.byId.main.byId('preview-audio'));

  // Navigate to the status view: cache stats, backend readiness and logs render.
  ui.dispatchHash('#/status');
  await wait(80);
  assert.equal(ui.tabs.find((x) => x.dataset.nav === 'status').classList.contains('active'), true);
  const statusText = ui.byId.main.fullText();
  assert.match(statusText, /运行状态/);
  assert.match(statusText, /后端就绪状态/);
  assert.match(statusText, /synthesized backend=piper/);
  assert.match(statusText, /1 条/);

  // Clear cache via real click; stats refresh to 0 entries.
  ui.byId.main.byId('clear-cache-btn');
  // The clear button lives on the config view; navigate back and click it.
  ui.dispatchHash('#/config');
  await wait(80);
  ui.byId.main.byId('clear-cache-btn').click();
  await wait(80);
  const del = backend.calls.find((c) => c.url.endsWith('/api/cache') && c.method === 'DELETE');
  assert.ok(del, 'cache DELETE missing');
  assert.match(ui.byId.toast.textContent, /已清理 1 个缓存文件/);
});

test('LT-08: manifest declares local default, trusted caller ACL, subpath ingress and platform session', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'plugin.json'), 'utf8'));
  assert.equal(manifest.manifestVersion, 3);
  assert.equal(manifest.id, 'local-tts');
  assert.equal(manifest.profile, 'Resident');
  assert.equal(manifest.archetype.protocol, 'Http');
  assert.equal(manifest.network.mode, 'port');
  assert.equal(manifest.network.supportHttp, true);
  assert.equal(manifest.network.portConflictPolicy, 'avoid');
  assert.equal(manifest.ingress.routes[0].security.auth, 'platform_session');
  assert.equal(manifest.ingress.routes[0].transport.mode, 'subpath_proxy');
  assert.equal(manifest.ingress.routes[0].target.stripPrefix, true);
  assert.deepEqual(manifest.security.allowedCallers, ['daily-english']);
  assert.equal(manifest.ui.entry, 'ui/index.html');
  assert.ok(manifest.build.command.includes('CGO_ENABLED=0'));
  assert.ok(manifest.interface.services['local-tts-api'].operations.includes('synthesize'));
  assert.ok(manifest.interface.services['local-tts-api'].operations.includes('audio'));
  // UI assets are present and index loads app.js/styles.css relatively.
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'index.html'), 'utf8');
  assert.ok(html.includes('./app.js'));
  assert.ok(html.includes('./styles.css'));
  assert.ok(!html.includes('http://') && !html.includes('https://'));
  for (const f of ['app.js', 'api.js', 'controller.js', 'state.js', 'styles.css']) {
    assert.ok(fs.existsSync(path.join(PLUGIN_DIR, 'ui', f)), `missing ui/${f}`);
  }
  // Console JS must never hardcode the plugin port or call an absolute host:
  // API modules carry no host at all; app.js only has placeholder hints in form inputs.
  for (const f of ['api.js', 'controller.js', 'state.js']) {
    const src = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', f), 'utf8');
    assert.ok(!/localhost:\d+|127\.0\.0\.1:\d+/.test(src), `${f} hardcodes a host`);
  }
  const appSrc = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'app.js'), 'utf8');
  assert.ok(!/fetch\s*\(/.test(appSrc), 'app.js must go through the relative API client');
  assert.ok(!/127\.0\.0\.1:\d+\/api|localhost:\d+\/api/.test(appSrc), 'app.js hardcodes an API host');
});


// ---------------------------------------------------------------------------
// 3. Six backends, fallback priority, model management, browser speech
// ---------------------------------------------------------------------------
test('LT-09: six-backend state helpers validate edge consent, fallback order and command names', async () => {
  const st = stateMod;
  assert.ok(st.BACKEND_LABELS['kokoro']);
  assert.ok(st.BACKEND_LABELS['edge-tts']);
  const form = st.settingsToForm(SETTINGS);
  assert.equal(form.kokoroPython, 'python3');
  assert.equal(form.edgeBinary, 'edge-tts');
  assert.equal(form.edgeEnabled, false);
  assert.equal(form.edgeAllowFallback, false);
  assert.deepEqual(form.fallbackOrder, ['piper', 'kokoro', 'local-openai']);
  const payload = st.formToSettingsPayload({ ...form, fallbackOrder: ['kokoro', 'piper'], edgeEnabled: true, edgeAllowFallback: true, onlineEnabled: true });
  assert.deepEqual(payload.fallbackOrder, ['kokoro', 'piper']);
  assert.equal(payload.edgeTTS.enabled, true);
  assert.equal(payload.edgeTTS.allowFallback, true);
  assert.equal(payload.kokoro.python, 'python3');
  // Edge selection requires both explicit online consent and edge enable.
  assert.ok(st.validateSettingsForm({ ...form, backend: 'edge-tts', onlineEnabled: false }, META.limits).some((e) => e.includes('在线')));
  assert.ok(st.validateSettingsForm({ ...form, backend: 'edge-tts', onlineEnabled: true, edgeEnabled: false }, META.limits).some((e) => e.includes('Edge TTS')));
  assert.deepEqual(st.validateSettingsForm({ ...form, backend: 'edge-tts', onlineEnabled: true, edgeEnabled: true, edgeAllowFallback: false }, META.limits), []);
  // Fallback consent rules.
  assert.ok(st.validateSettingsForm({ ...form, edgeAllowFallback: true, edgeEnabled: false }, META.limits).some((e) => e.includes('自动降级')));
  assert.ok(st.validateSettingsForm({ ...form, fallbackOrder: ['piper', 'edge-tts'], onlineEnabled: true, edgeEnabled: true, edgeAllowFallback: false }, META.limits).some((e) => e.includes('Edge TTS')));
  assert.deepEqual(st.validateSettingsForm({ ...form, fallbackOrder: ['piper', 'edge-tts'], onlineEnabled: true, edgeEnabled: true, edgeAllowFallback: true }, META.limits), []);
  assert.ok(st.validateSettingsForm({ ...form, fallbackOrder: ['piper', 'azure'], onlineEnabled: false }, META.limits).length > 0);
  // Arbitrary command paths rejected client-side too.
  assert.ok(st.validateSettingsForm({ ...form, piperBinary: '/bin/sh' }, META.limits).some((e) => e.includes('命令名')));
  assert.ok(st.validateSettingsForm({ ...form, kokoroPython: '/usr/bin/python3' }, META.limits).some((e) => e.includes('命令名')));
  assert.ok(st.validateSettingsForm({ ...form, edgeBinary: './edge-tts' }, META.limits).some((e) => e.includes('命令名')));
  assert.ok(st.validateSettingsForm({ ...form, edgeFFmpeg: '/usr/bin/ffmpeg' }, META.limits).some((e) => e.includes('命令名')));
  // Fixed per-engine whitelist: arbitrary bare PATH commands are rejected too.
  assert.ok(st.validateSettingsForm({ ...form, piperBinary: 'sh' }, META.limits).some((e) => e.includes('白名单')));
  assert.ok(st.validateSettingsForm({ ...form, kokoroPython: 'curl' }, META.limits).some((e) => e.includes('白名单')));
  assert.ok(st.validateSettingsForm({ ...form, edgeBinary: 'bash' }, META.limits).some((e) => e.includes('白名单')));
  assert.ok(st.validateSettingsForm({ ...form, edgeFFmpeg: 'node' }, META.limits).some((e) => e.includes('白名单')));
  assert.deepEqual(st.validateSettingsForm({ ...form, kokoroPython: 'python' }, META.limits), []);
  // Fallback order editing + eligibility.
  assert.deepEqual(st.moveOrderItem(['piper', 'kokoro', 'local-openai'], 1, -1), ['kokoro', 'piper', 'local-openai']);
  assert.deepEqual(st.moveOrderItem(['piper'], 0, -1), ['piper']);
  assert.deepEqual(st.removeOrderItem(['piper', 'kokoro'], 'piper'), ['kokoro']);
  assert.deepEqual(st.addOrderItem(['piper'], 'kokoro'), ['piper', 'kokoro']);
  assert.deepEqual(st.addOrderItem(['piper'], 'piper'), ['piper']);
  assert.equal(st.canUseAsFallback('openai-compatible', form), false);
  assert.equal(st.canUseAsFallback('azure', form), false);
  assert.equal(st.canUseAsFallback('edge-tts', form), false);
  assert.equal(st.canUseAsFallback('edge-tts', { ...form, onlineEnabled: true, edgeEnabled: true, edgeAllowFallback: true }), true);
  // Chinese/English preview samples.
  assert.equal(st.previewTextForVoice({ id: 'zh_CN-huayan-medium', lang: 'zh-CN' }, META.samples), META.samples.zh);
  assert.equal(st.previewTextForVoice({ id: 'en_US-lessac-medium', lang: 'en-US' }, META.samples), META.samples.en);
  assert.equal(st.previewTextForVoice({ id: 'af_heart' }, META.samples), META.samples.en);
});

test('LT-10: fallback priority can be reordered, removed and edge added only after explicit consent', async (t) => {
  const backend = makeBackend();
  const ui = await bootConsole({ backend, hash: '#/config' });
  t.after(ui.restore);

  // All six backends are offered and fallback card lists the local order.
  const options = ui.byId.main.findAll((n) => n.tagName === 'option' && n.parent && n.parent.id === 'backend');
  assert.deepEqual(options.map((o) => o.value), ['piper', 'kokoro', 'local-openai', 'edge-tts', 'openai-compatible', 'azure']);
  let items = ui.byId.main.findAll((n) => n.dataset && n.dataset.backend && n.className === 'order-item');
  assert.deepEqual(items.map((n) => n.dataset.backend), ['piper', 'kokoro', 'local-openai']);

  // Edge is not addable before consent: only kokoro/local-openai/piper are candidates.
  let addSel = ui.byId.main.byId('fallback-add-select');
  let addOpts = ui.byId.main.findAll((n) => n.tagName === 'option' && n.parent && n.parent.id === 'fallback-add-select');
  assert.ok(!addOpts.some((o) => o.value === 'edge-tts'), 'edge offered without consent');

  // Move kokoro up via real click.
  const up = ui.byId.main.findAll((n) => n.dataset && n.dataset.action === 'fallback-up' && n.dataset.backend === 'kokoro')[0];
  up.click();
  await wait(20);
  items = ui.byId.main.findAll((n) => n.dataset && n.dataset.backend && n.className === 'order-item');
  assert.deepEqual(items.map((n) => n.dataset.backend), ['kokoro', 'piper', 'local-openai']);

  // Remove local-openai.
  const remove = ui.byId.main.findAll((n) => n.dataset && n.dataset.action === 'fallback-remove' && n.dataset.backend === 'local-openai')[0];
  remove.click();
  await wait(20);
  items = ui.byId.main.findAll((n) => n.dataset && n.dataset.backend && n.className === 'order-item');
  assert.deepEqual(items.map((n) => n.dataset.backend), ['kokoro', 'piper']);

  // Grant explicit online + edge + fallback consent, then edge becomes addable.
  for (const id of ['onlineEnabled', 'edgeEnabled', 'edgeAllowFallback']) {
    const cb = ui.byId.main.byId(id);
    cb.checked = true;
    cb.dispatch('change', { target: { checked: true } });
  }
  await wait(20);
  addSel = ui.byId.main.byId('fallback-add-select');
  assert.ok(addSel, 'fallback add select missing after consent');
  addSel.value = 'edge-tts';
  addSel.dispatch('change', { target: { value: 'edge-tts' } });
  await wait(20);
  ui.byId.main.byId('fallback-add-btn').click();
  await wait(20);
  items = ui.byId.main.findAll((n) => n.dataset && n.dataset.backend && n.className === 'order-item');
  assert.deepEqual(items.map((n) => n.dataset.backend), ['kokoro', 'piper', 'edge-tts']);
  assert.match(ui.byId.main.fullText(), /在线·已授权/);

  // Save sends the reordered list and edge consent flags.
  ui.byId.main.byId('save-settings-btn').click();
  await wait(100);
  const put = backend.calls.find((c) => c.url.endsWith('/api/settings') && c.method === 'PUT');
  assert.ok(put, 'PUT settings missing');
  assert.deepEqual(put.body.fallbackOrder, ['kokoro', 'piper', 'edge-tts']);
  assert.equal(put.body.onlineEnabled, true);
  assert.equal(put.body.edgeTTS.enabled, true);
  assert.equal(put.body.edgeTTS.allowFallback, true);
});

test('LT-11: Edge TTS stays default-off, blocks unsafe selection and previews zh/en voices', async (t) => {
  const backend = makeBackend();
  const ui = await bootConsole({ backend, hash: '#/config' });
  t.after(ui.restore);

  // Selecting edge as synth backend before enabling shows the disabled hint.
  const synthBackend = ui.byId.main.byId('synth-backend');
  synthBackend.value = 'edge-tts';
  synthBackend.dispatch('change', { target: { value: 'edge-tts' } });
  await wait(20);
  assert.match(ui.byId.main.fullText(), /Edge TTS 默认关闭/);

  // Attempting to save edge as default backend without consent is blocked client-side.
  const backendSel = ui.byId.main.byId('backend');
  backendSel.value = 'edge-tts';
  backendSel.dispatch('change', { target: { value: 'edge-tts' } });
  ui.byId.main.byId('save-settings-btn').click();
  await wait(30);
  assert.ok(!backend.calls.some((c) => c.url.endsWith('/api/settings') && c.method === 'PUT'));
  assert.match(ui.byId.main.fullText(), /显式开启/);

  // Enable online + edge (not fallback), then save succeeds.
  const online = ui.byId.main.byId('onlineEnabled');
  online.checked = true;
  online.dispatch('change', { target: { checked: true } });
  const edgeEnabled = ui.byId.main.byId('edgeEnabled');
  edgeEnabled.checked = true;
  edgeEnabled.dispatch('change', { target: { checked: true } });
  ui.byId.main.byId('save-settings-btn').click();
  await wait(100);
  const put = backend.calls.find((c) => c.url.endsWith('/api/settings') && c.method === 'PUT');
  assert.ok(put, 'PUT settings missing');
  assert.equal(put.body.backend, 'edge-tts');
  assert.equal(put.body.edgeTTS.enabled, true);
  assert.equal(put.body.edgeTTS.allowFallback, false);
  assert.equal(put.body.fallbackOrder.includes('edge-tts'), false);

  // Voices page: switching to piper lists both zh and en voices; zh preview uses the zh voice id.
  ui.dispatchHash('#/voices');
  await wait(80);
  const voicesBackend = ui.byId.main.byId('voices-backend');
  voicesBackend.value = 'piper';
  voicesBackend.dispatch('change', { target: { value: 'piper' } });
  await wait(20);
  const zhCard = ui.byId.main.findAll((n) => n.dataset && n.dataset.voice === 'zh_CN-huayan-medium')[0];
  assert.ok(zhCard, 'zh voice card missing');
  zhCard.findAll((n) => n.dataset && n.dataset.action === 'preview')[0].click();
  await wait(80);
  const preview = backend.calls.filter((c) => c.url.endsWith('/api/preview')).pop();
  assert.ok(preview);
  assert.equal(preview.body.voice, 'zh_CN-huayan-medium');
  assert.equal(preview.body.backend, 'piper');

  // Edge voices are empty until enabled; status shows edge default-off detail.
  ui.dispatchHash('#/status');
  await wait(80);
  assert.match(ui.byId.main.fullText(), /Edge TTS 默认关闭/);
});

test('LT-12: model management page downloads with progress, activates, disables, confirms uninstall and releases memory', async (t) => {
  const backend = makeBackend();
  const ui = await bootConsole({ backend, hash: '#/models' });
  t.after(ui.restore);

  // Models tab active and all engines rendered.
  assert.equal(ui.tabs.find((x) => x.dataset.nav === 'models').classList.contains('active'), true);
  const text0 = ui.byId.main.fullText();
  assert.match(text0, /模型管理（Piper \/ Kokoro ONNX）/);
  assert.match(text0, /en_US-lessac-medium/);
  assert.match(text0, /zh_CN-huayan-medium/);
  assert.match(text0, /manual_voice/);
  assert.match(text0, /手动模型（不可卸载）/);
  assert.match(text0, /当前激活/);
  assert.match(text0, /运行中/);
  assert.match(text0, /可信目录/);

  // Manual (unverified) model has no uninstall button; active model has no uninstall/activate.
  const manualRow = ui.byId.main.findAll((n) => n.dataset && n.dataset.model === 'manual_voice')[0];
  assert.ok(manualRow);
  assert.ok(!manualRow.findAll((n) => n.dataset && n.dataset.action === 'uninstall').length, 'manual model offered uninstall');
  const kokoroActive = ui.byId.main.findAll((n) => n.dataset && n.dataset.model === 'v1.0')[0];
  assert.ok(kokoroActive);
  assert.ok(!kokoroActive.findAll((n) => n.dataset && n.dataset.action === 'uninstall').length, 'active model offered uninstall');

  // Download the not-installed piper model.
  const row = ui.byId.main.findAll((n) => n.dataset && n.dataset.model === 'en_US-lessac-medium')[0];
  const dlBtn = row.findAll((n) => n.dataset && n.dataset.action === 'download')[0];
  assert.ok(dlBtn);
  dlBtn.click();
  await wait(120);
  const dl = backend.calls.find((c) => c.url.endsWith('/api/models/piper/download') && c.method === 'POST');
  assert.ok(dl, 'download POST missing');
  assert.deepEqual(dl.body, { id: 'en_US-lessac-medium' });
  assert.match(ui.byId.main.fullText(), /已完成/);

  // Activate the freshly installed model.
  const row2 = ui.byId.main.findAll((n) => n.dataset && n.dataset.model === 'en_US-lessac-medium')[0];
  row2.findAll((n) => n.dataset && n.dataset.action === 'activate')[0].click();
  await wait(120);
  assert.ok(backend.calls.some((c) => c.url.endsWith('/api/models/piper/en_US-lessac-medium/activate') && c.method === 'POST'));
  assert.match(ui.byId.main.fullText(), /已切换并激活/);

  // Disable it again, then uninstall requires explicit confirmation.
  const row3 = ui.byId.main.findAll((n) => n.dataset && n.dataset.model === 'en_US-lessac-medium')[0];
  row3.findAll((n) => n.dataset && n.dataset.action === 'disable')[0].click();
  await wait(120);
  assert.ok(backend.calls.some((c) => c.url.endsWith('/api/models/piper/en_US-lessac-medium/disable') && c.method === 'POST'));
  const row4 = ui.byId.main.findAll((n) => n.dataset && n.dataset.model === 'en_US-lessac-medium')[0];
  row4.findAll((n) => n.dataset && n.dataset.action === 'uninstall')[0].click();
  await wait(20);
  assert.ok(ui.byId.main.byId('uninstall-confirm'), 'confirm dialog missing');
  assert.ok(!backend.calls.some((c) => c.url.endsWith('/api/models/piper/en_US-lessac-medium') && c.method === 'DELETE'), 'delete fired before confirm');
  // Cancel keeps the model.
  ui.byId.main.byId('cancel-uninstall-btn').click();
  await wait(20);
  assert.ok(!ui.byId.main.byId('uninstall-confirm'));
  // Confirm deletes.
  ui.byId.main.findAll((n) => n.dataset && n.dataset.model === 'en_US-lessac-medium')[0]
    .findAll((n) => n.dataset && n.dataset.action === 'uninstall')[0].click();
  await wait(20);
  ui.byId.main.byId('confirm-uninstall-btn').click();
  await wait(120);
  const del = backend.calls.find((c) => c.url.endsWith('/api/models/piper/en_US-lessac-medium') && c.method === 'DELETE');
  assert.ok(del, 'DELETE missing after confirm');
  assert.match(ui.byId.main.fullText(), /已卸载/);

  // Release memory for Kokoro.
  ui.byId.main.byId('release-kokoro-btn').click();
  await wait(120);
  assert.ok(backend.calls.some((c) => c.url.endsWith('/api/models/kokoro/release') && c.method === 'POST'));
  assert.match(ui.byId.main.fullText(), /已释放 Kokoro ONNX 运行内存/);
});

test('LT-13: browser SpeechSynthesis fallback is client-only and never calls the server', async (t) => {
  const spoken = [];
  let cancelCount = 0;
  const synthVoices = [
    { voiceURI: 'zh-local', name: '本地中文', lang: 'zh-CN' },
    { voiceURI: 'en-local', name: 'Local English', lang: 'en-US' },
  ];
  class FakeUtterance {
    constructor(text) { this.text = text; this.voice = null; this.rate = 1; this.onend = null; this.onerror = null; }
  }
  const speechSynthesis = {
    getVoices: () => synthVoices,
    speak(u) { spoken.push(u); if (typeof u.onend === 'function') u.onend(); },
    cancel() { cancelCount++; },
    addEventListener() {},
  };
  const backend = makeBackend();
  const ui = await bootConsole({ backend, hash: '#/config', speech: { speechSynthesis, Utterance: FakeUtterance } });
  t.after(ui.restore);

  const text = ui.byId.main.fullText();
  assert.match(text, /浏览器本机朗读（SpeechSynthesis 兜底）/);
  assert.match(text, /仅浏览器本地/);
  assert.match(text, /不经过服务端/);

  const voiceSel = ui.byId.main.byId('browser-voice');
  assert.ok(voiceSel);
  voiceSel.value = 'zh-local';
  voiceSel.dispatch('change', { target: { value: 'zh-local' } });
  await wait(20);
  const beforeCalls = backend.calls.length;
  ui.byId.main.byId('browser-speak-btn').click();
  await wait(20);
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].text, 'Hello! This is a test of local text to speech.');
  assert.equal(spoken[0].voice.voiceURI, 'zh-local');
  assert.equal(spoken[0].rate, 1);
  // No server request was made for local browser speech.
  assert.equal(backend.calls.length, beforeCalls, 'browser speech called the server');

  ui.byId.main.byId('browser-stop-btn').click();
  await wait(10);
  assert.ok(cancelCount >= 2, 'speechSynthesis.cancel not called');

  // Unsupported browser: the card is omitted rather than pretending to be a server backend.
  const backend2 = makeBackend();
  const ui2 = await bootConsole({ backend: backend2, hash: '#/config' });
  t.after(ui2.restore);
  assert.ok(!ui2.byId.main.byId('browser-speak-btn'), 'speech button shown without SpeechSynthesis support');
});

test('LT-14: status view reports six backends, fallback order, running memory and paid flags', async (t) => {
  const backend = makeBackend();
  const ui = await bootConsole({ backend, hash: '#/status' });
  t.after(ui.restore);

  const text = ui.byId.main.fullText();
  assert.match(text, /运行状态/);
  assert.match(text, /Kokoro ONNX/);
  assert.match(text, /Edge TTS/);
  assert.match(text, /在线·付费/);
  assert.match(text, /运行中 · 4\.0 KB/);
  assert.match(text, /Piper 本地 CLI（默认，离线） → Kokoro ONNX/);
  const rows = ui.byId.main.findAll((n) => n.className === 'backend-row');
  assert.equal(rows.length, 6);
});

test('LT-15: console HTML exposes models tab, no external hosts and no direct fetch in app.js', () => {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'index.html'), 'utf8');
  assert.ok(html.includes('data-nav="models"'));
  assert.ok(!html.includes('http://') && !html.includes('https://'));
  const appSrc = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'app.js'), 'utf8');
  assert.ok(!/fetch\s*\(/.test(appSrc));
  assert.ok(!/127\.0\.0\.1:\d+\/api|localhost:\d+\/api/.test(appSrc));
  const ctlSrc = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'controller.js'), 'utf8');
  assert.ok(!/fetch\s*\(/.test(ctlSrc));
  // No arbitrary delete path or command execution endpoints exposed by the console.
  const apiSrc = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'api.js'), 'utf8');
  assert.ok(!/exec|command|shell/i.test(apiSrc));
  // Every model call is scoped to /api/models/{engine}/{id} under the plugin base.
  assert.ok(apiSrc.includes('models/${encodeURIComponent(engine)}/download'));
  assert.ok(apiSrc.includes('models/${encodeURIComponent(engine)}/${encodeURIComponent(id)}'));
});
