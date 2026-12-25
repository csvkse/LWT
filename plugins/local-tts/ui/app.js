// DOM layer for the local-tts console. All dynamic content is rendered via
// createElement + textContent (never raw HTML injection).

import { createApi, parseRoute, resolveApiBase, resolveUiBase } from './api.js';
import { createController } from './controller.js';
import {
  backendLabel,
  canUseAsFallback,
  engineLabel,
  formatBytes,
  formatDateTime,
  formatDuration,
  friendlyError,
  modelStatusLabel,
  previewTextForVoice,
  providerLabel,
  voiceLabel,
} from './state.js';

function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'value') el.value = v;
      else if (k === 'checked') el.checked = Boolean(v);
      else if (k === 'disabled') el.disabled = Boolean(v);
      else if (k === 'selected') el.selected = Boolean(v);
      else if (k === 'hidden') el.hidden = Boolean(v);
      else el.setAttribute(k, String(v));
    }
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    if (typeof c === 'string' || typeof c === 'number') el.appendChild(document.createTextNode(String(c)));
    else el.appendChild(c);
  }
  return el;
}

function badge(text, kind = '') {
  return h('span', { class: `badge ${kind}`.trim() }, text);
}

function emptyState(icon, title, desc) {
  return h('div', { class: 'empty-state' },
    h('div', { class: 'empty-icon', 'aria-hidden': 'true' }, icon),
    h('div', { class: 'empty-title' }, title),
    desc ? h('div', null, desc) : null,
  );
}

function field(id, label, control, hint) {
  return h('div', { class: 'field' },
    label ? h('label', { for: id }, label) : null,
    control,
    hint ? h('div', { class: 'hint' }, hint) : null,
  );
}

const apiBase = resolveApiBase(location.pathname);
const uiBase = resolveUiBase(location.pathname);
const api = createApi({ base: apiBase });

const root = document.getElementById('app');
const mainEl = document.getElementById('main');
const toastEl = document.getElementById('toast');

let audioEl = null;
const audioAdapter = {
  play(url) {
    if (audioEl && typeof audioEl.pause === 'function') {
      try { audioEl.pause(); } catch { /* ignore */ }
    }
    if (typeof Audio === 'function') {
      audioEl = new Audio(url);
      audioEl.play();
      return audioEl;
    }
    audioEl = null;
    return null;
  },
  stop() {
    if (audioEl && typeof audioEl.pause === 'function') {
      try { audioEl.pause(); audioEl.currentTime = 0; } catch { /* ignore */ }
    }
  },
};

const ctl = createController({
  api,
  audio: typeof Audio === 'function' ? audioAdapter : undefined,
  onChange: (snap) => render(snap),
});

function currentRoute() {
  return parseRoute(location.hash);
}
ctl.setRouteProvider(currentRoute);

function syncHashFor(name, extra) {
  const route = name === 'voices' && extra ? `voices/${encodeURIComponent(extra)}` : name;
  const target = `#/${route}`;
  if (location.hash !== target) location.hash = target;
}

window.addEventListener('hashchange', () => {
  ctl.navigate(currentRoute());
});

if (typeof window !== 'undefined' && window.speechSynthesis && typeof window.speechSynthesis.addEventListener === 'function') {
  window.speechSynthesis.addEventListener('voiceschanged', () => ctl.refreshBrowserVoices());
}

// --- rendering ----------------------------------------------------------------
function render(snap) {
  if (!snap) return;
  const views = ['config', 'voices', 'models', 'status'];
  const activeNav = views.includes(snap.view) ? snap.view : 'config';
  document.querySelectorAll('.tab[data-nav]').forEach((a) => {
    const on = a.dataset.nav === activeNav;
    a.classList.toggle('active', on);
    if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  renderToast(snap.toast);
  const frag = document.createDocumentFragment();
  if (snap.loading && !snap.booted) {
    frag.appendChild(h('p', { class: 'booting' }, '正在加载本地语音合成…'));
  } else if (snap.bootError) {
    frag.appendChild(h('div', { class: 'alert err', role: 'alert' },
      h('div', { class: 'alert-body' },
        h('div', { class: 'alert-title' }, '无法加载插件数据'),
        h('div', { class: 'alert-meta' }, snap.bootError),
      ),
      h('button', { class: 'btn small', type: 'button', onClick: () => ctl.init() }, '重试'),
    ));
  } else if (snap.view === 'voices') {
    frag.appendChild(renderVoices(snap));
  } else if (snap.view === 'models') {
    frag.appendChild(renderModels(snap));
  } else if (snap.view === 'status') {
    frag.appendChild(renderStatus(snap));
  } else {
    frag.appendChild(renderConfig(snap));
  }
  mainEl.replaceChildren(frag);
}

function renderToast(toast) {
  if (!toastEl) return;
  if (!toast) {
    toastEl.hidden = true;
    toastEl.textContent = '';
    toastEl.className = 'toast';
    return;
  }
  toastEl.hidden = false;
  toastEl.className = `toast ${toast.kind || ''}`.trim();
  toastEl.textContent = toast.message || '';
}

function voiceListFor(snap) {
  const vd = snap.voicesData;
  if (!vd) return [];
  const b = snap.backend || vd.activeBackend;
  if (vd.byBackend && Array.isArray(vd.byBackend[b])) return vd.byBackend[b];
  return Array.isArray(vd.voices) ? vd.voices : [];
}

function backendIsOnline(backend) {
  return backend === 'openai-compatible' || backend === 'azure' || backend === 'edge-tts';
}

function backendIsPaid(backend) {
  return backend === 'openai-compatible' || backend === 'azure';
}

function resultMetaText(result) {
  if (!result) return '';
  const parts = [backendLabel(result.backend), result.voice || '默认音色', formatDuration(result.durationMs), formatBytes(result.bytes)];
  if (result.cached) parts.push('缓存命中');
  if (result.fallbackFrom) parts.push(`由 ${backendLabel(result.fallbackFrom)} 降级`);
  return parts.join(' · ');
}

function renderBrowserSpeechCard(snap, { compact = false } = {}) {
  if (!snap.browserSpeechSupported) {
    if (compact) return null;
    return h('div', { class: 'browser-speech' },
      h('div', { class: 'card-sub' }, '本机浏览器朗读：当前浏览器不支持 SpeechSynthesis。'),
    );
  }
  const voices = snap.browserVoices || [];
  const options = [
    h('option', { value: '', selected: !snap.browserVoiceURI }, '（跟随浏览器默认）'),
    ...voices.map((v) => h('option', { value: v.uri, selected: v.uri === snap.browserVoiceURI }, `${v.name}${v.lang ? ` · ${v.lang}` : ''}`)),
  ];
  return h('div', { class: 'browser-speech' },
    h('div', { class: 'browser-speech-head' },
      h('strong', null, '浏览器本机朗读（SpeechSynthesis 兜底）'),
      badge('仅浏览器本地', 'ok'),
    ),
    h('p', { class: 'card-sub', style: 'margin:0' }, '使用浏览器内置语音在本机朗读，完全在浏览器内完成，不经过服务端、不上传文本；服务端合成不可用时可用作本机试听兜底。'),
    h('div', { class: 'field-grid', style: 'margin-top:8px' },
      field('browser-voice', '浏览器音色',
        h('select', { id: 'browser-voice', value: snap.browserVoiceURI, onChange: (e) => ctl.setBrowserVoice(e.target.value) }, options),
        voices.length ? `浏览器提供 ${voices.length} 个本机音色` : '浏览器尚未返回音色列表（voiceschanged 后自动刷新）'),
    ),
    h('div', { class: 'actions', style: 'margin-top:8px' },
      h('button', { class: 'btn small', type: 'button', id: 'browser-speak-btn', disabled: snap.browserSpeaking, onClick: () => ctl.browserSpeak(snap.text) }, snap.browserSpeaking ? '本机朗读中…' : '本机朗读文本框内容'),
      h('button', { class: 'btn small ghost', type: 'button', id: 'browser-stop-btn', onClick: () => ctl.stopBrowserSpeak() }, '停止本机朗读'),
      h('button', { class: 'btn small ghost', type: 'button', id: 'browser-refresh-btn', onClick: () => ctl.refreshBrowserVoices() }, '刷新浏览器音色'),
    ),
    snap.browserError ? h('div', { class: 'alert err', role: 'alert', style: 'margin-top:8px' }, h('div', { class: 'alert-body' }, snap.browserError)) : null,
  );
}

function renderSynthCard(snap) {
  const backend = snap.backend || (snap.voicesData && snap.voicesData.activeBackend) || 'piper';
  const voices = voiceListFor(snap);
  const onlineBackend = backendIsOnline(backend);
  const paidBackend = backendIsPaid(backend);
  const backends = snap.meta?.backends || ['piper', 'kokoro', 'local-openai', 'edge-tts', 'openai-compatible', 'azure'];
  const selected = snap.selectedVoice;
  const options = voices.length
    ? voices.map((v) => h('option', { value: v.id, selected: v.id === selected }, voiceLabel(v)))
    : [h('option', { value: '', selected: true }, '（当前后端暂无可用音色）')];

  const result = snap.synthResult;
  const audioRow = result
    ? h('div', { class: 'audio-row' },
      h('audio', { id: 'synth-audio', controls: true, preload: 'metadata', src: api.audioUrl(result.audioId) }),
      h('button', { class: 'btn small', type: 'button', id: 'play-synth-btn', onClick: () => ctl.playAudio(result) }, '播放'),
      h('button', { class: 'btn small ghost', type: 'button', id: 'stop-audio-btn', onClick: () => ctl.stopAudio() }, '停止'),
      h('span', { class: 'result-meta' }, resultMetaText(result)),
    )
    : null;

  let backendHint = '';
  if (backend === 'edge-tts') {
    backendHint = snap.voicesData?.onlineEnabled && snap.form?.edgeEnabled
      ? (snap.form?.edgeAllowFallback ? 'Edge TTS 已启用并授权参与自动降级（非官方在线服务）' : 'Edge TTS 已启用，仅显式请求时使用（未授权参与自动降级）')
      : 'Edge TTS 默认关闭，请求会被拒绝。';
  } else if (onlineBackend) {
    backendHint = snap.voicesData?.onlineEnabled ? (paidBackend ? '付费在线后端：将按量计费，仅在显式选择时调用。' : '在线合成已开启。') : '在线合成当前关闭，请求会被拒绝。';
  }

  return h('section', { class: 'card', 'aria-labelledby': 'synth-title' },
    h('div', { class: 'card-head' },
      h('h3', { id: 'synth-title' }, '文本合成与试听'),
      badge(paidBackend ? '付费在线后端' : (onlineBackend ? '在线后端' : '本地后端'), onlineBackend ? 'warn' : 'ok'),
    ),
    h('p', { class: 'card-sub', style: 'margin:0 0 10px' }, '默认使用本地 Piper 离线合成，不会向外部发送任何内容；在线后端（含 Edge TTS）仅在配置中显式开启后可用，付费后端永不参与自动降级。'),
    h('div', { class: 'field-grid' },
      field('synth-backend', '当前合成后端',
        h('select', { id: 'synth-backend', value: backend, onChange: (e) => ctl.setBackend(e.target.value) },
          backends.map((b) => h('option', { value: b, selected: b === backend }, backendLabel(b))),
        ),
        backendHint),
      field('synth-voice', '音色（中/英文）',
        h('select', { id: 'synth-voice', value: selected, onChange: (e) => ctl.setVoice(e.target.value) }, options),
        voices.length ? `共 ${voices.length} 个可选音色` : '请先安装/配置对应后端音色。'),
      field('synth-speed', '语速（0.5–2.0）',
        h('input', { id: 'synth-speed', type: 'number', min: '0.5', max: '2', step: '0.05', value: String(snap.speed), onInput: (e) => ctl.setSpeed(e.target.value) }),
        '1.0 为正常语速。'),
    ),
    h('div', { class: 'field', style: 'margin-top:12px' },
      h('label', { for: 'synth-text' }, `合成文本（最多 ${snap.settings?.maxChars ?? 1200} 字符）`),
      h('textarea', { id: 'synth-text', value: snap.text, placeholder: '输入要朗读的英文或中文文本…', onInput: (e) => ctl.setText(e.target.value) }, snap.text || ''),
    ),
    h('div', { class: 'actions', style: 'margin-top:12px' },
      h('button', { class: 'btn primary', type: 'button', id: 'synthesize-btn', disabled: snap.synthBusy, onClick: () => ctl.synthesize() },
        snap.synthBusy ? h('span', { class: 'spinner', 'aria-hidden': 'true' }) : null,
        snap.synthBusy ? '正在合成…' : '合成语音'),
      h('button', { class: 'btn', type: 'button', id: 'preview-btn', disabled: snap.previewBusy, onClick: () => ctl.previewVoice() },
        snap.previewBusy ? h('span', { class: 'spinner', 'aria-hidden': 'true' }) : null,
        snap.previewBusy ? '试听生成中…' : '试听当前音色'),
    ),
    snap.audioError ? h('div', { class: 'alert err', role: 'alert', style: 'margin-top:10px' }, h('div', { class: 'alert-body' }, snap.audioError)) : null,
    result ? h('div', { class: 'alert ok', role: 'status', style: 'margin-top:10px' },
      h('div', { class: 'alert-body' },
        h('div', { class: 'alert-title' }, '合成完成'),
        h('div', { class: 'alert-meta' }, `音频 ID：${result.audioId.slice(0, 12)}… · ${result.chars} 字符 · ${formatDuration(result.durationMs)}${result.fallbackFrom ? ` · 自动降级自 ${backendLabel(result.fallbackFrom)}` : ''}`),
      ),
    ) : null,
    audioRow,
    snap.previewResult && snap.previewResult.audioId !== (result && result.audioId)
      ? h('div', { class: 'audio-row' },
        h('span', { class: 'result-meta' }, `试听：${snap.previewResult.voice || '默认音色'} · ${formatDuration(snap.previewResult.durationMs)}`),
        h('audio', { id: 'preview-audio', controls: true, preload: 'metadata', src: api.audioUrl(snap.previewResult.audioId) }),
        h('button', { class: 'btn small', type: 'button', id: 'play-preview-btn', onClick: () => ctl.playAudio(snap.previewResult) }, '播放试听'),
      )
      : null,
    renderBrowserSpeechCard(snap),
  );
}

function renderFallbackCard(snap) {
  const form = snap.form || {};
  const order = Array.isArray(form.fallbackOrder) ? form.fallbackOrder : [];
  const allBackends = snap.meta?.backends || ['piper', 'kokoro', 'local-openai', 'edge-tts', 'openai-compatible', 'azure'];
  const addable = allBackends.filter((b) => !order.includes(b) && canUseAsFallback(b, form));
  const chosenAdd = addable.includes(form.fallbackAddChoice) ? form.fallbackAddChoice : (addable[0] || '');
  return h('section', { class: 'card', 'aria-labelledby': 'fallback-title' },
    h('div', { class: 'card-head' },
      h('h2', { id: 'fallback-title' }, '自动降级优先级'),
      badge(form.fallbackEnabled === false ? '已关闭自动降级' : '自动降级已开启', form.fallbackEnabled === false ? 'warn' : 'ok'),
    ),
    h('p', { class: 'card-sub', style: 'margin:0 0 10px' }, '主后端出现后端类失败时按以下顺序尝试。在线/付费后端（在线 OpenAI 兼容、Azure）永不隐式参与；Edge TTS 需同时开启在线合成、启用 Edge TTS 并显式授权参与回退。'),
    h('div', { class: 'checkbox-row' },
      h('input', { id: 'fallbackEnabled', type: 'checkbox', checked: form.fallbackEnabled !== false, onChange: (e) => ctl.setFormField('fallbackEnabled', e.target.checked) }),
      h('span', null, '启用自动降级'),
    ),
    order.length
      ? h('ol', { class: 'order-list' }, order.map((b, i) => h('li', { class: 'order-item', dataset: { backend: b } },
        h('span', { class: 'order-index' }, `${i + 1}.`),
        h('span', { class: 'order-name' }, backendLabel(b), ' ', b === 'edge-tts' ? badge('在线·已授权', 'warn') : badge('本地', 'ok')),
        h('div', { class: 'actions' },
          h('button', { class: 'btn small', type: 'button', dataset: { action: 'fallback-up', backend: b }, disabled: i === 0, onClick: () => ctl.fallbackMove(i, -1) }, '上移'),
          h('button', { class: 'btn small', type: 'button', dataset: { action: 'fallback-down', backend: b }, disabled: i === order.length - 1, onClick: () => ctl.fallbackMove(i, 1) }, '下移'),
          h('button', { class: 'btn small ghost', type: 'button', dataset: { action: 'fallback-remove', backend: b }, onClick: () => ctl.fallbackRemove(b) }, '移除'),
        ),
      )))
      : emptyState('🔁', '自动降级列表为空', '当前仅尝试主后端，失败后由调用方回退到浏览器本机朗读。'),
    h('div', { class: 'actions', style: 'margin-top:10px' },
      addable.length
        ? h('select', { id: 'fallback-add-select', value: chosenAdd, onChange: (e) => ctl.setFormField('fallbackAddChoice', e.target.value) },
          addable.map((b) => h('option', { value: b, selected: b === chosenAdd }, backendLabel(b))))
        : h('span', { class: 'muted' }, '没有可添加的后端（在线/付费后端不允许加入）。'),
      h('button', { class: 'btn small', type: 'button', id: 'fallback-add-btn', disabled: !addable.length, onClick: () => ctl.fallbackAdd(chosenAdd) }, '添加到降级列表'),
    ),
  );
}

function renderConfig(snap) {
  const wrap = document.createDocumentFragment();
  const form = snap.form || {};
  const limits = snap.meta?.limits || {};
  const creds = snap.credentials || {};
  const backends = snap.meta?.backends || ['piper', 'kokoro', 'local-openai', 'edge-tts', 'openai-compatible', 'azure'];

  wrap.appendChild(renderSynthCard(snap));

  const settingsCard = h('section', { class: 'card', 'aria-labelledby': 'cfg-title' },
    h('div', { class: 'card-head' },
      h('h2', { id: 'cfg-title' }, '后端与限额配置'),
      badge(snap.settings?.onlineEnabled ? '在线合成已开启' : '仅本地（禁止外发）', snap.settings?.onlineEnabled ? 'warn' : 'ok'),
    ),
    h('div', { class: 'field-grid' },
      field('backend', '默认后端',
        h('select', { id: 'backend', value: form.backend, onChange: (e) => ctl.setFormField('backend', e.target.value) },
          backends.map((b) => h('option', { value: b, selected: b === form.backend }, backendLabel(b))),
        )),
      field('onlineEnabled', '允许在线合成（默认关闭）',
        h('div', { class: 'checkbox-row' },
          h('input', { id: 'onlineEnabled', type: 'checkbox', checked: Boolean(form.onlineEnabled), onChange: (e) => ctl.setFormField('onlineEnabled', e.target.checked) }),
          h('span', null, '显式开启后才可调用 Edge TTS / 在线 OpenAI 兼容 / Azure Speech'),
        )),
      field('defaultSpeed', '默认语速（0.5–2.0）',
        h('input', { id: 'defaultSpeed', type: 'number', min: '0.5', max: '2', step: '0.05', value: form.defaultSpeed, onChange: (e) => ctl.setFormField('defaultSpeed', e.target.value) })),
    ),
    h('h3', { class: 'section-title' }, '限额（防止滥用与失控成本）'),
    h('div', { class: 'field-grid' },
      field('maxChars', `单次文本上限（${limits.maxChars?.[0] ?? 1}–${limits.maxChars?.[1] ?? 4000}）`,
        h('input', { id: 'maxChars', type: 'number', min: String(limits.maxChars?.[0] ?? 1), max: String(limits.maxChars?.[1] ?? 4000), value: form.maxChars, onChange: (e) => ctl.setFormField('maxChars', e.target.value) })),
      field('timeoutSec', `单次超时秒（${limits.timeoutSec?.[0] ?? 3}–${limits.timeoutSec?.[1] ?? 60}）`,
        h('input', { id: 'timeoutSec', type: 'number', min: String(limits.timeoutSec?.[0] ?? 3), max: String(limits.timeoutSec?.[1] ?? 60), value: form.timeoutSec, onChange: (e) => ctl.setFormField('timeoutSec', e.target.value) })),
      field('maxConcurrency', `最大并发（${limits.maxConcurrency?.[0] ?? 1}–${limits.maxConcurrency?.[1] ?? 4}）`,
        h('input', { id: 'maxConcurrency', type: 'number', min: String(limits.maxConcurrency?.[0] ?? 1), max: String(limits.maxConcurrency?.[1] ?? 4), value: form.maxConcurrency, onChange: (e) => ctl.setFormField('maxConcurrency', e.target.value) })),
      field('maxDurationSec', `音频时长上限秒（${limits.maxDurationSec?.[0] ?? 5}–${limits.maxDurationSec?.[1] ?? 300}）`,
        h('input', { id: 'maxDurationSec', type: 'number', min: String(limits.maxDurationSec?.[0] ?? 5), max: String(limits.maxDurationSec?.[1] ?? 300), value: form.maxDurationSec, onChange: (e) => ctl.setFormField('maxDurationSec', e.target.value) })),
      field('cacheMaxMB', `音频缓存上限 MB（${limits.cacheMaxMB?.[0] ?? 1}–${limits.cacheMaxMB?.[1] ?? 1024}）`,
        h('input', { id: 'cacheMaxMB', type: 'number', min: String(limits.cacheMaxMB?.[0] ?? 1), max: String(limits.cacheMaxMB?.[1] ?? 1024), value: form.cacheMaxMB, onChange: (e) => ctl.setFormField('cacheMaxMB', e.target.value) }),
        '超出后按最近最少使用自动淘汰。'),
    ),
    h('h3', { class: 'section-title' }, 'Piper 本地 CLI（默认后端，离线）'),
    h('div', { class: 'field-grid' },
      field('piperBinary', 'Piper 命令名（PATH 查找）',
        h('input', { id: 'piperBinary', type: 'text', value: form.piperBinary, placeholder: 'piper', onChange: (e) => ctl.setFormField('piperBinary', e.target.value) }),
        '固定白名单命令名（仅 piper），禁止任意路径或其它命令。'),
      field('piperModelDir', '模型目录（仅插件私有目录）',
        h('input', { id: 'piperModelDir', type: 'text', value: form.piperModelDir, placeholder: '/app/data/plugins/local-tts/state/models', onChange: (e) => ctl.setFormField('piperModelDir', e.target.value) }),
        '仅允许插件私有下载目录，模型请在「模型管理」页管理。'),
      field('piperDefaultVoice', '默认音色（模型名，不含 .onnx）',
        h('input', { id: 'piperDefaultVoice', type: 'text', value: form.piperDefaultVoice, placeholder: 'en_US-lessac-medium', onChange: (e) => ctl.setFormField('piperDefaultVoice', e.target.value) })),
      field('piperSpeakerId', '说话人编号（-1 自动）',
        h('input', { id: 'piperSpeakerId', type: 'number', min: '-1', max: '999', value: form.piperSpeakerId, onChange: (e) => ctl.setFormField('piperSpeakerId', e.target.value) })),
    ),
    h('h3', { class: 'section-title' }, 'Kokoro ONNX（原生本地，按需子进程，退出即释放内存）'),
    h('div', { class: 'field-grid' },
      field('kokoroPython', 'Python 命令名',
        h('input', { id: 'kokoroPython', type: 'text', value: form.kokoroPython, placeholder: 'python3', onChange: (e) => ctl.setFormField('kokoroPython', e.target.value) }),
        '固定白名单命令名（仅 python3 / python），禁止任意路径；需自行安装 kokoro-onnx。'),
      field('kokoroModelDir', 'Kokoro 模型目录（仅插件私有目录）',
        h('input', { id: 'kokoroModelDir', type: 'text', value: form.kokoroModelDir, placeholder: '/app/data/plugins/local-tts/state/kokoro/models', onChange: (e) => ctl.setFormField('kokoroModelDir', e.target.value) })),
      field('kokoroModelFile', '模型文件名（.onnx）',
        h('input', { id: 'kokoroModelFile', type: 'text', value: form.kokoroModelFile, placeholder: 'kokoro-v1.0.onnx', onChange: (e) => ctl.setFormField('kokoroModelFile', e.target.value) })),
      field('kokoroVoicesFile', '音色文件名（.bin）',
        h('input', { id: 'kokoroVoicesFile', type: 'text', value: form.kokoroVoicesFile, placeholder: 'voices-v1.0.bin', onChange: (e) => ctl.setFormField('kokoroVoicesFile', e.target.value) })),
      field('kokoroDefaultVoice', '默认音色',
        h('input', { id: 'kokoroDefaultVoice', type: 'text', value: form.kokoroDefaultVoice, placeholder: 'af_heart', onChange: (e) => ctl.setFormField('kokoroDefaultVoice', e.target.value) })),
      field('kokoroModelId', '激活的模型条目 ID（可选）',
        h('input', { id: 'kokoroModelId', type: 'text', value: form.kokoroModelId, placeholder: '留空表示使用手动文件', onChange: (e) => ctl.setFormField('kokoroModelId', e.target.value) })),
    ),
    h('h3', { class: 'section-title' }, '本机 OpenAI 兼容语音服务（如 Kokoro-FastAPI，仅回环）'),
    h('div', { class: 'field-grid' },
      field('localOpenAIBaseUrl', 'Base URL（回环地址）',
        h('input', { id: 'localOpenAIBaseUrl', type: 'url', value: form.localOpenAIBaseUrl, placeholder: 'http://127.0.0.1:8880/v1', onChange: (e) => ctl.setFormField('localOpenAIBaseUrl', e.target.value) }),
        '仅允许 127.0.0.1 / ::1 / localhost；请求 POST {baseUrl}/audio/speech。'),
      field('localOpenAIModel', '模型名称',
        h('input', { id: 'localOpenAIModel', type: 'text', value: form.localOpenAIModel, placeholder: 'kokoro', onChange: (e) => ctl.setFormField('localOpenAIModel', e.target.value) })),
      field('localOpenAIDefaultVoice', '默认音色',
        h('input', { id: 'localOpenAIDefaultVoice', type: 'text', value: form.localOpenAIDefaultVoice, placeholder: 'af_heart', onChange: (e) => ctl.setFormField('localOpenAIDefaultVoice', e.target.value) })),
    ),
    h('h3', { class: 'section-title' }, 'Edge TTS（非官方在线服务，默认关闭，需显式授权）'),
    h('div', { class: 'field-grid' },
      field('edgeBinary', 'edge-tts 命令名',
        h('input', { id: 'edgeBinary', type: 'text', value: form.edgeBinary, placeholder: 'edge-tts', onChange: (e) => ctl.setFormField('edgeBinary', e.target.value) }),
        '固定白名单命令名（仅 edge-tts）；文本经私有临时文件传递，不出现在命令行参数中。'),
      field('edgeFFmpeg', 'ffmpeg 命令名',
        h('input', { id: 'edgeFFmpeg', type: 'text', value: form.edgeFFmpeg, placeholder: 'ffmpeg', onChange: (e) => ctl.setFormField('edgeFFmpeg', e.target.value) }),
        '固定白名单命令名（仅 ffmpeg）。'),
      field('edgeDefaultVoice', '默认音色',
        h('input', { id: 'edgeDefaultVoice', type: 'text', value: form.edgeDefaultVoice, placeholder: 'en-US-JennyNeural', onChange: (e) => ctl.setFormField('edgeDefaultVoice', e.target.value) })),
      field('edgeEnabled', '启用 Edge TTS（默认关闭）',
        h('div', { class: 'checkbox-row' },
          h('input', { id: 'edgeEnabled', type: 'checkbox', checked: Boolean(form.edgeEnabled), onChange: (e) => ctl.setFormField('edgeEnabled', e.target.checked) }),
          h('span', null, '显式启用后可在显式请求时调用（同时需开启“允许在线合成”）'),
        )),
      field('edgeAllowFallback', '授权 Edge TTS 参与自动降级（默认关闭）',
        h('div', { class: 'checkbox-row' },
          h('input', { id: 'edgeAllowFallback', type: 'checkbox', checked: Boolean(form.edgeAllowFallback), onChange: (e) => ctl.setFormField('edgeAllowFallback', e.target.checked) }),
          h('span', null, '仅在你明确授权时才会把文本发送给 Edge 在线服务'),
        )),
    ),
    h('h3', { class: 'section-title' }, '在线 OpenAI 兼容（付费，需显式开启）'),
    h('div', { class: 'field-grid' },
      field('onlineOpenAIBaseUrl', 'Base URL（https）',
        h('input', { id: 'onlineOpenAIBaseUrl', type: 'url', value: form.onlineOpenAIBaseUrl, placeholder: 'https://api.example.com/v1', onChange: (e) => ctl.setFormField('onlineOpenAIBaseUrl', e.target.value) }),
        '仅 https，禁止内网/回环目标；更换地址会清除旧凭据。'),
      field('onlineOpenAIModel', '模型名称',
        h('input', { id: 'onlineOpenAIModel', type: 'text', value: form.onlineOpenAIModel, placeholder: 'tts-1', onChange: (e) => ctl.setFormField('onlineOpenAIModel', e.target.value) })),
      field('onlineOpenAIDefaultVoice', '默认音色',
        h('input', { id: 'onlineOpenAIDefaultVoice', type: 'text', value: form.onlineOpenAIDefaultVoice, placeholder: 'alloy', onChange: (e) => ctl.setFormField('onlineOpenAIDefaultVoice', e.target.value) })),
    ),
    h('h3', { class: 'section-title' }, 'Azure Speech REST（付费，需显式开启）'),
    h('div', { class: 'field-grid' },
      field('azureRegion', '区域（region，如 eastasia）',
        h('input', { id: 'azureRegion', type: 'text', value: form.azureRegion, placeholder: 'eastasia', onChange: (e) => ctl.setFormField('azureRegion', e.target.value) })),
      field('azureEndpoint', '完整端点（可选，覆盖 region）',
        h('input', { id: 'azureEndpoint', type: 'url', value: form.azureEndpoint, placeholder: 'https://<region>.tts.speech.microsoft.com/cognitiveservices/v1', onChange: (e) => ctl.setFormField('azureEndpoint', e.target.value) })),
      field('azureDefaultVoice', '默认音色',
        h('input', { id: 'azureDefaultVoice', type: 'text', value: form.azureDefaultVoice, placeholder: 'en-US-JennyNeural', onChange: (e) => ctl.setFormField('azureDefaultVoice', e.target.value) })),
    ),
    snap.settingsErrors && snap.settingsErrors.length
      ? h('div', { class: 'alert err', role: 'alert', style: 'margin-top:10px' },
        h('div', { class: 'alert-body' },
          h('div', { class: 'alert-title' }, '配置校验未通过'),
          snap.settingsErrors.map((e) => h('div', { class: 'alert-meta' }, e)),
        ))
      : null,
    h('div', { class: 'actions', style: 'margin-top:16px' },
      h('button', { class: 'btn primary', type: 'button', id: 'save-settings-btn', disabled: snap.saving, onClick: () => ctl.saveSettings() },
        snap.saving ? h('span', { class: 'spinner', 'aria-hidden': 'true' }) : null,
        snap.saving ? '正在保存…' : '保存配置'),
      h('button', { class: 'btn', type: 'button', id: 'reset-settings-btn', onClick: () => ctl.resetForm() }, '撤销修改'),
      h('button', { class: 'btn ghost', type: 'button', id: 'refresh-voices-btn', disabled: snap.voicesLoading, onClick: () => ctl.refreshVoices() }, '刷新音色'),
    ),
  );
  wrap.appendChild(settingsCard);
  wrap.appendChild(renderFallbackCard(snap));

  const credCard = h('section', { class: 'card', 'aria-labelledby': 'cred-title' },
    h('h3', { id: 'cred-title' }, 'API 凭据'),
    h('p', { class: 'card-sub', style: 'margin:0 0 10px' }, '仅存储于插件独立状态目录 secrets.json（0600）。保存后接口只返回 hasKey 与尾号，绝不回显明文；留空保存表示清除。本机服务凭据可选。'),
  );
  for (const provider of (snap.meta?.providers || ['openai', 'azure', 'local-openai'])) {
    const view = creds[provider] || { hasKey: false, maskedTail: '' };
    credCard.appendChild(h('div', { style: 'margin-top:10px' },
      h('div', { class: 'card-head' },
        h('span', { class: 'label' }, providerLabel(provider)),
        view.hasKey ? badge(`已保存 · 尾号 ${view.maskedTail || '****'}`, 'ok') : badge('未保存', 'warn'),
      ),
      h('div', { class: 'credential-row' },
        h('input', {
          class: 'input', id: `cred-${provider}`, type: 'password', autocomplete: 'new-password', spellcheck: 'false',
          placeholder: view.hasKey ? '输入新 Key 以替换，留空则清除' : '输入 API Key',
          value: (snap.credentialInputs && snap.credentialInputs[provider]) || '',
          onInput: (e) => ctl.setCredentialInput(provider, e.target.value),
        }),
        h('button', { class: 'btn', type: 'button', id: `save-cred-${provider}`, disabled: snap.saving, onClick: () => ctl.saveCredential(provider) }, '保存'),
      ),
    ));
  }
  wrap.appendChild(credCard);

  const cacheCard = h('section', { class: 'card', 'aria-labelledby': 'cache-title' },
    h('div', { class: 'card-head' },
      h('h3', { id: 'cache-title' }, '音频缓存'),
      badge(snap.status ? `${snap.status.cache.entries} 条 · ${formatBytes(snap.status.cache.bytes)}` : '—', ''),
    ),
    h('p', { class: 'card-sub', style: 'margin:0 0 10px' }, snap.status ? `上限 ${formatBytes(snap.status.cache.maxBytes)}（最多 ${snap.status.cache.maxEntries} 条），超出自动淘汰。` : '加载中…'),
    h('div', { class: 'actions' },
      h('button', { class: 'btn danger', type: 'button', id: 'clear-cache-btn', disabled: snap.clearingCache, onClick: () => ctl.clearCache() },
        snap.clearingCache ? h('span', { class: 'spinner', 'aria-hidden': 'true' }) : null,
        snap.clearingCache ? '正在清理…' : '清空缓存'),
      h('button', { class: 'btn ghost', type: 'button', id: 'refresh-status-btn', onClick: () => ctl.refreshStatus() }, '刷新状态'),
    ),
  );
  wrap.appendChild(cacheCard);
  return wrap;
}

function renderVoices(snap) {
  const wrap = document.createDocumentFragment();
  const backend = snap.backend || (snap.voicesData && snap.voicesData.activeBackend) || 'piper';
  const voices = voiceListFor(snap);
  const backends = snap.meta?.backends || ['piper', 'kokoro', 'local-openai', 'edge-tts', 'openai-compatible', 'azure'];
  const card = h('section', { class: 'card', 'aria-labelledby': 'voices-title' },
    h('div', { class: 'card-head' },
      h('h2', { id: 'voices-title' }, '音色选择与试听'),
      h('div', { class: 'actions' },
        badge(backendLabel(backend), backendIsOnline(backend) ? 'warn' : 'ok'),
        h('button', { class: 'btn small', type: 'button', id: 'refresh-voices-btn', disabled: snap.voicesLoading, onClick: () => ctl.refreshVoices() }, snap.voicesLoading ? '刷新中…' : '刷新音色'),
      ),
    ),
    h('p', { class: 'card-sub', style: 'margin:0 0 10px' }, '点击“试听”生成短句样例；选中音色后返回配置页可继续合成。中英文音色会分别使用中文/英文样例。'),
    h('div', { class: 'field-grid', style: 'margin-bottom:12px' },
      field('voices-backend', '切换后端查看音色',
        h('select', { id: 'voices-backend', value: backend, onChange: (e) => ctl.setBackend(e.target.value) },
          backends.map((b) => h('option', { value: b, selected: b === backend }, backendLabel(b))),
        )),
      field('voices-speed', '试听语速（0.5–2.0）',
        h('input', { id: 'voices-speed', type: 'number', min: '0.5', max: '2', step: '0.05', value: String(snap.speed), onInput: (e) => ctl.setSpeed(e.target.value) })),
    ),
  );
  if (!voices.length) {
    card.appendChild(emptyState('🎙️', '当前后端暂无可用音色', backend === 'edge-tts'
      ? 'Edge TTS 默认关闭：需同时开启“允许在线合成”并显式启用 Edge TTS。'
      : '请检查该后端的安装与配置（Piper 模型目录 / Kokoro 模型 / 服务地址 / 在线开关）。'));
  } else {
    const grid = h('div', { class: 'voice-grid' });
    for (const v of voices) {
      const selected = v.id === snap.selectedVoice;
      const busy = snap.previewBusy && snap.selectedVoice === v.id;
      grid.appendChild(h('div', { class: `voice-card ${selected ? 'selected' : ''}`.trim(), dataset: { voice: v.id } },
        h('div', { class: 'voice-name' }, v.label || v.id),
        h('div', { class: 'voice-meta' }, `${v.id}${v.lang ? ` · ${v.lang}` : ''}${v.source ? ` · ${v.source}` : ''}`),
        h('div', { class: 'actions' },
          h('button', { class: 'btn small', type: 'button', dataset: { action: 'select', voice: v.id }, onClick: () => ctl.setVoice(v.id) }, selected ? '已选中' : '选择'),
          h('button', { class: 'btn small primary', type: 'button', dataset: { action: 'preview', voice: v.id }, disabled: snap.previewBusy, onClick: () => ctl.previewVoice(v.id) },
            busy ? h('span', { class: 'spinner', 'aria-hidden': 'true' }) : null,
            busy ? '生成中…' : '试听'),
        ),
      ));
    }
    card.appendChild(grid);
  }
  if (snap.previewResult) {
    card.appendChild(h('div', { class: 'audio-row' },
      h('span', { class: 'result-meta' }, `试听结果：${snap.previewResult.voice || '默认音色'} · ${formatDuration(snap.previewResult.durationMs)} · ${formatBytes(snap.previewResult.bytes)}${snap.previewResult.cached ? ' · 缓存命中' : ''}`),
      h('audio', { id: 'preview-audio', controls: true, preload: 'metadata', src: api.audioUrl(snap.previewResult.audioId) }),
      h('button', { class: 'btn small', type: 'button', id: 'play-preview-btn', onClick: () => ctl.playAudio(snap.previewResult) }, '播放试听'),
      h('button', { class: 'btn small ghost', type: 'button', id: 'stop-audio-btn', onClick: () => ctl.stopAudio() }, '停止'),
    ));
  }
  const speechCard = renderBrowserSpeechCard(snap, { compact: true });
  if (speechCard) card.appendChild(speechCard);
  wrap.appendChild(card);
  return wrap;
}

function renderModelRow(snap, engine, m) {
  const busyKey = snap.modelBusyKey || '';
  const key = `${engine}:${m.id}`;
  const isBusy = busyKey === key;
  const activeBusy = busyKey.startsWith(`${engine}:`) && busyKey !== `${engine}:__release`;
  const statusKind = m.status === 'installed' ? (m.active ? 'ok' : '') : (m.status === 'unverified' ? 'warn' : (m.status === 'not_installed' ? '' : 'err'));
  const prog = snap.modelProgress && snap.modelProgress.engine === engine && snap.modelProgress.id === m.id ? snap.modelProgress : null;
  const files = Array.isArray(m.files) ? m.files : [];
  const canUninstall = m.installed && !m.active && !m.enabled && m.status !== 'unverified' && m.status !== 'manual';
  return h('div', { class: 'model-row', dataset: { engine, model: m.id } },
    h('div', { class: 'model-head' },
      h('div', null,
        h('strong', null, m.id),
        ' ',
        badge(modelStatusLabel(m.status), statusKind),
        m.active ? h('span', null, ' ', badge('当前激活', 'ok')) : null,
        m.enabled && !m.active ? h('span', null, ' ', badge('已启用', '')) : null,
        m.version ? h('span', { class: 'model-meta' }, ` · 版本 ${m.version}`) : null,
      ),
      h('div', { class: 'model-meta' }, `占用 ${formatBytes(m.sizeBytes || 0)}${m.license ? ` · 许可 ${m.license}` : ''}`),
    ),
    m.detail ? h('div', { class: 'model-detail' }, m.detail) : null,
    files.length
      ? h('details', { class: 'model-files' },
        h('summary', null, `文件与校验（${files.length}）`),
        h('ul', null, files.map((f) => h('li', null,
          h('code', null, f.name),
          ` · ${formatBytes(f.size || 0)}`,
          f.sha256 ? ` · SHA256 ${String(f.sha256).slice(0, 12)}…` : '',
          f.url ? ` · ${f.url}` : '',
        ))),
      )
      : null,
    prog ? h('div', { class: `model-progress ${prog.state || ''}`.trim(), role: 'status' },
      h('div', { class: 'progress-bar' }, h('div', { class: 'progress-fill', style: `width:${Math.max(0, Math.min(100, Number(prog.percent) || 0))}%` })),
      h('span', { class: 'progress-text' }, prog.state === 'downloading'
        ? `下载中 ${prog.percent || 0}%（${formatBytes(prog.bytesDone || 0)} / ${formatBytes(prog.totalBytes || 0)}）`
        : (prog.state === 'error' ? `下载失败：${prog.error || ''}` : `已完成（${formatBytes(prog.totalBytes || 0)}）`)),
    ) : null,
    h('div', { class: 'actions model-actions' },
      !m.installed && m.status !== 'unverified'
        ? h('button', { class: 'btn small primary', type: 'button', dataset: { action: 'download', engine, model: m.id }, disabled: activeBusy, onClick: () => ctl.downloadModel(engine, m.id) },
          isBusy ? h('span', { class: 'spinner', 'aria-hidden': 'true' }) : null,
          isBusy ? '下载中…' : '下载安装')
        : null,
      m.installed && !m.active
        ? h('button', { class: 'btn small', type: 'button', dataset: { action: 'activate', engine, model: m.id }, disabled: activeBusy, onClick: () => ctl.activateModel(engine, m.id) }, '校验并激活')
        : null,
      m.enabled || m.active
        ? h('button', { class: 'btn small', type: 'button', dataset: { action: 'disable', engine, model: m.id }, disabled: activeBusy, onClick: () => ctl.disableModel(engine, m.id) }, '停用')
        : null,
      canUninstall
        ? h('button', { class: 'btn small danger', type: 'button', dataset: { action: 'uninstall', engine, model: m.id }, disabled: activeBusy, onClick: () => ctl.requestUninstallModel(engine, m.id) }, '卸载')
        : null,
    ),
  );
}

function renderModels(snap) {
  const wrap = document.createDocumentFragment();
  const data = snap.modelsData;
  const engines = data?.engines || ['piper', 'kokoro'];
  const prog = snap.modelProgress || data?.download || null;
  const confirm = snap.confirmUninstall;

  const header = h('section', { class: 'card', 'aria-labelledby': 'models-title' },
    h('div', { class: 'card-head' },
      h('h2', { id: 'models-title' }, '模型管理（Piper / Kokoro ONNX）'),
      h('div', { class: 'actions' },
        badge(data ? `占用 ${formatBytes(data.totalBytes || 0)} / ${formatBytes(data.storageMaxBytes || 0)}` : '加载中…', ''),
        h('button', { class: 'btn small', type: 'button', id: 'refresh-models-btn', disabled: snap.modelsLoading, onClick: () => ctl.refreshModels() }, snap.modelsLoading ? '刷新中…' : '刷新'),
      ),
    ),
    h('p', { class: 'card-sub', style: 'margin:0' }, '仅允许从管理员提供的可信目录（SHA256 校验）下载、校验、激活、停用与卸载插件私有目录中的模型文件；手动放入的模型（未在可信目录登记）永不被删除。'),
    prog ? h('div', { class: `model-progress ${prog.state || ''}`.trim(), role: 'status', id: 'model-progress' },
      h('div', { class: 'progress-bar' }, h('div', { class: 'progress-fill', style: `width:${Math.max(0, Math.min(100, Number(prog.percent) || 0))}%` })),
      h('span', { class: 'progress-text' }, prog.state === 'downloading'
        ? `正在下载 ${prog.engine}/${prog.id}：${prog.percent || 0}%（${formatBytes(prog.bytesDone || 0)} / ${formatBytes(prog.totalBytes || 0)}）`
        : (prog.state === 'error' ? `下载失败 ${prog.engine}/${prog.id}：${prog.error || ''}` : `最近一次下载：${prog.engine}/${prog.id} 已完成`)),
    ) : null,
    snap.modelNotice ? h('div', { class: `alert ${snap.modelNotice.kind === 'err' ? 'err' : 'ok'}`, role: 'status', style: 'margin-top:10px' },
      h('div', { class: 'alert-body' }, snap.modelNotice.text),
      h('button', { class: 'btn small ghost', type: 'button', onClick: () => ctl.clearModelNotice() }, '关闭'),
    ) : null,
    confirm ? h('div', { class: 'alert warn', role: 'alertdialog', 'aria-label': '确认卸载模型', style: 'margin-top:10px', id: 'uninstall-confirm' },
      h('div', { class: 'alert-body' },
        h('div', { class: 'alert-title' }, `确认卸载 ${confirm.engine}/${confirm.id}？`),
        h('div', { class: 'alert-meta' }, '仅删除可信目录登记且位于插件私有目录内的模型文件，不会触碰其它文件与配置。'),
      ),
      h('div', { class: 'actions' },
        h('button', { class: 'btn small danger', type: 'button', id: 'confirm-uninstall-btn', onClick: () => ctl.confirmUninstallModel() }, '确认卸载'),
        h('button', { class: 'btn small', type: 'button', id: 'cancel-uninstall-btn', onClick: () => ctl.cancelUninstallModel() }, '取消'),
      ),
    ) : null,
  );
  wrap.appendChild(header);

  for (const engine of engines) {
    const models = (data?.models && data.models[engine]) || [];
    const st = snap.status?.backends?.[engine] || {};
    const releaseBusy = snap.modelBusyKey === `${engine}:__release`;
    const card = h('section', { class: 'card', 'aria-labelledby': `engine-${engine}-title` },
      h('div', { class: 'card-head' },
        h('h3', { id: `engine-${engine}-title` }, `${engineLabel(engine)} 模型`),
        h('div', { class: 'actions' },
          st.running ? badge(`运行中 ${st.memoryBytes ? formatBytes(st.memoryBytes) : ''}`, 'ok') : badge('未运行（按需启动）', ''),
          h('button', { class: 'btn small', type: 'button', id: `release-${engine}-btn`, dataset: { action: 'release', engine }, disabled: releaseBusy, onClick: () => ctl.releaseEngine(engine) },
            releaseBusy ? h('span', { class: 'spinner', 'aria-hidden': 'true' }) : null,
            releaseBusy ? '释放中…' : '释放运行内存'),
        ),
      ),
      h('p', { class: 'card-sub', style: 'margin:0 0 8px' }, `可信目录：${(data?.catalogs && data.catalogs[engine]) || '（未生成）'}`),
      models.length
        ? h('div', { class: 'model-list' }, models.map((m) => renderModelRow(snap, engine, m)))
        : emptyState('📦', '暂无模型条目', '由管理员通过 local-tts catalog 命令生成可信目录后在此下载与管理。'),
    );
    wrap.appendChild(card);
  }

  if (!data && snap.modelsLoading) {
    wrap.appendChild(h('p', { class: 'booting' }, '正在加载模型列表…'));
  }
  return wrap;
}

function renderStatus(snap) {
  const wrap = document.createDocumentFragment();
  const st = snap.status;
  if (!st) {
    wrap.appendChild(h('p', { class: 'booting' }, '正在加载状态…'));
    return wrap;
  }
  const order = Array.isArray(st.fallbackOrder) ? st.fallbackOrder : [];
  const overview = h('section', { class: 'card', 'aria-labelledby': 'status-title' },
    h('div', { class: 'card-head' },
      h('h2', { id: 'status-title' }, '运行状态'),
      h('div', { class: 'actions' },
        badge(st.onlineEnabled ? '在线合成已开启' : '仅本地', st.onlineEnabled ? 'warn' : 'ok'),
        h('button', { class: 'btn small', type: 'button', id: 'refresh-status-btn', disabled: snap.statusLoading, onClick: () => ctl.refreshStatus() }, snap.statusLoading ? '刷新中…' : '刷新'),
      ),
    ),
    h('div', { class: 'status-grid' },
      h('div', { class: 'stat' }, h('div', { class: 'stat-label' }, '当前后端'), h('div', { class: 'stat-value', id: 'stat-backend' }, backendLabel(st.activeBackend))),
      h('div', { class: 'stat' }, h('div', { class: 'stat-label' }, '缓存'), h('div', { class: 'stat-value', id: 'stat-cache' }, `${st.cache.entries} 条 · ${formatBytes(st.cache.bytes)} / ${formatBytes(st.cache.maxBytes)}`)),
      h('div', { class: 'stat' }, h('div', { class: 'stat-label' }, '并发（进行中 / 上限）'), h('div', { class: 'stat-value' }, `${st.inFlight} / ${st.maxConcurrency}`)),
      h('div', { class: 'stat' }, h('div', { class: 'stat-label' }, '文本 / 超时 / 时长上限'), h('div', { class: 'stat-value' }, `${st.maxChars} 字 · ${st.timeoutSec}s · ${st.maxDurationSec}s`)),
      h('div', { class: 'stat' }, h('div', { class: 'stat-label' }, '自动降级'), h('div', { class: 'stat-value', id: 'stat-fallback' }, st.fallbackEnabled ? (order.length ? order.map(backendLabel).join(' → ') : '已开启（列表为空）') : '已关闭')),
    ),
  );
  wrap.appendChild(overview);

  const backendsCard = h('section', { class: 'card', 'aria-labelledby': 'backends-title' },
    h('h3', { id: 'backends-title' }, '后端就绪状态'),
    h('div', { class: 'backend-list' },
      (snap.meta?.backends || Object.keys(st.backends || {})).map((b) => {
        const bs = (st.backends && st.backends[b]) || { name: b, available: false, detail: '未初始化' };
        const kind = bs.available ? 'ok' : (bs.online ? 'warn' : 'err');
        return h('div', { class: 'backend-row', dataset: { backend: b } },
          h('div', null, h('strong', null, backendLabel(b)), ' ', bs.online ? badge(bs.paid ? '在线·付费' : '在线', 'warn') : badge('本地', 'ok')),
          h('div', { class: 'actions' },
            bs.running ? badge(`运行中${bs.memoryBytes ? ` · ${formatBytes(bs.memoryBytes)}` : ''}`, 'ok') : null,
            badge(bs.available ? '可用' : (bs.configured ? '未就绪' : '未配置'), kind),
          ),
          h('div', { class: 'backend-detail' }, `${bs.detail || ''}${bs.voiceCount ? ` · ${bs.voiceCount} 个音色` : ''}`),
        );
      }),
    ),
  );
  wrap.appendChild(backendsCard);

  const logsCard = h('section', { class: 'card', 'aria-labelledby': 'logs-title' },
    h('div', { class: 'card-head' },
      h('h3', { id: 'logs-title' }, '最近日志（已脱敏）'),
      h('button', { class: 'btn small', type: 'button', id: 'refresh-logs-btn', disabled: snap.logsLoading, onClick: () => ctl.loadLogs() }, snap.logsLoading ? '加载中…' : '刷新日志'),
    ),
    snap.logs.length
      ? h('ul', { class: 'log-list' }, snap.logs.slice().reverse().map((l) => h('li', { class: 'log-item' },
        h('span', { class: `log-level ${l.level || ''}`.trim() }, l.level || 'info'),
        h('span', { class: 'muted' }, formatDateTime(l.time)),
        h('span', null, l.message || ''),
      )))
      : emptyState('📝', '暂无日志', '完成一次合成或配置变更后会显示在这里。'),
  );
  wrap.appendChild(logsCard);
  return wrap;
}

// --- boot ---------------------------------------------------------------------------
async function boot() {
  await ctl.init();
  if (!location.hash) {
    syncHashFor('config');
  } else {
    ctl.navigate(currentRoute());
  }
}

boot().catch((err) => {
  mainEl.replaceChildren(h('div', { class: 'alert err', role: 'alert' },
    h('div', { class: 'alert-body' }, `初始化失败：${friendlyError(err)}`),
  ));
});
