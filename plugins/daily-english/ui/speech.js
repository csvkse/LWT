// Browser-local English speech via window.speechSynthesis.
//
// First release never calls an upstream TTS / audio endpoint. Only voices with
// localService === true and an English lang tag are acceptable. When no local
// English voice exists the listener is recorded as "untested" (未测), which is
// reported separately and NOT converted into a full score. Playback is
// cancellable and leaving the view cancels speech.

export const LISTEN_STATE = Object.freeze({
  IDLE: 'idle',
  UNSUPPORTED: 'unsupported',
  READY: 'ready',
  SPEAKING: 'speaking',
  DONE: 'done',
  ERROR: 'error',
});

export function isEnglishVoice(voice) {
  if (!voice) return false;
  const lang = String(voice.lang || '').toLowerCase();
  return lang.startsWith('en');
}

/**
 * Pick the best local English voice. Returns null when none is available.
 * Prefers en-US/en-GB, avoids network voices (localService === false).
 */
export function pickLocalEnglishVoice(voices, preferredLang = 'en-US') {
  const list = Array.isArray(voices) ? voices : [];
  const local = list.filter((v) => v && v.localService === true && isEnglishVoice(v));
  if (local.length === 0) return null;
  const pref = String(preferredLang || 'en-US').toLowerCase();
  const exact = local.find((v) => String(v.lang || '').toLowerCase() === pref);
  if (exact) return exact;
  const sameFamily = local.find((v) => String(v.lang || '').toLowerCase().slice(0, 2) === pref.slice(0, 2));
  if (sameFamily) return sameFamily;
  return local[0];
}

/**
 * Speech controller. `windowLike` only needs { speechSynthesis, SpeechSynthesisUtterance? }.
 * Events are reported through onChange(state).
 */
export function createSpeechController({ windowLike, utteranceFactory, onChange } = {}) {
  const synth = windowLike && windowLike.speechSynthesis ? windowLike.speechSynthesis : null;
  const mkUtterance = utteranceFactory
    || ((windowLike && windowLike.SpeechSynthesisUtterance) || (typeof SpeechSynthesisUtterance !== 'undefined' ? SpeechSynthesisUtterance : null));
  let current = null;
  let state = {
    status: LISTEN_STATE.IDLE,
    voice: null,
    message: '',
    supported: Boolean(synth && mkUtterance),
    playedText: '',
  };
  let voicesBound = false;
  let pendingText = '';
  let pendingHandlers = null;
  let cancelTimer = null;
  let token = 0;

  function emit(patch) {
    state = { ...state, ...patch };
    if (typeof onChange === 'function') onChange({ ...state });
    return { ...state };
  }

  function listVoices() {
    if (!synth) return [];
    try {
      return synth.getVoices() || [];
    } catch {
      return [];
    }
  }

  function refreshVoice() {
    const voice = pickLocalEnglishVoice(listVoices());
    if (voice && (!state.voice || state.voice.name !== voice.name || state.voice.lang !== voice.lang)) {
      state = { ...state, voice };
    }
    if (voice && pendingText && typeof synth.speak === 'function') {
      const text = pendingText;
      const handlers = pendingHandlers;
      pendingText = '';
      pendingHandlers = null;
      if (cancelTimer) {
        clearTimeout(cancelTimer);
        cancelTimer = null;
      }
      startSpeaking(text, handlers);
    }
    return voice;
  }

  function bindVoicesChanged() {
    if (voicesBound || !synth) return;
    voicesBound = true;
    const add = synth.addEventListener ? synth.addEventListener.bind(synth) : null;
    if (typeof synth.onvoiceschanged !== 'undefined' || add) {
      if (add) add('voiceschanged', () => refreshVoice());
      else {
        const prev = synth.onvoiceschanged;
        synth.onvoiceschanged = (...args) => {
          if (typeof prev === 'function') prev(...args);
          refreshVoice();
        };
      }
    }
  }

  /** Current availability without side effects. */
  function availability() {
    if (!synth || !mkUtterance) {
      return { ok: false, reason: 'browser-unsupported', message: '当前浏览器不支持本地英语朗读（speechSynthesis 不可用）。' };
    }
    const voice = pickLocalEnglishVoice(listVoices());
    if (!voice) {
      return { ok: false, reason: 'no-local-voice', message: '当前设备没有本地英语音色，请更换设备或安装系统英语语音包；听力将记为未测，不折算为满分。' };
    }
    return { ok: true, voice, message: `本地音色：${voice.name}（${voice.lang}）` };
  }

  function startSpeaking(text, handlers) {
    const clean = String(text || '').trim();
    if (!clean) return emit({ status: LISTEN_STATE.ERROR, message: '没有可朗读的文本。' });
    bindVoicesChanged();
    const avail = availability();
    if (!avail.ok) {
      return emit({ status: LISTEN_STATE.UNSUPPORTED, voice: null, message: avail.message });
    }
    try {
      synth.cancel();
    } catch { /* ignore */ }
    let utt;
    try {
      // SpeechSynthesisUtterance is a class and requires `new`; injected test
      // factories are plain/arrow functions and must be called directly.
      try {
        utt = new mkUtterance(clean);
      } catch {
        utt = mkUtterance(clean);
      }
    } catch {
      return emit({ status: LISTEN_STATE.ERROR, message: '创建朗读任务失败。' });
    }
    if (!utt || typeof utt !== 'object') {
      return emit({ status: LISTEN_STATE.ERROR, message: '创建朗读任务失败。' });
    }
    utt.lang = avail.voice.lang || 'en-US';
    utt.voice = avail.voice;
    utt.rate = handlers && handlers.rate ? handlers.rate : 0.95;
    utt.pitch = 1;
    utt.onstart = () => {
      emit({ status: LISTEN_STATE.SPEAKING, message: '正在朗读…', playedText: clean });
      if (handlers && typeof handlers.onStart === 'function') handlers.onStart({ voice: avail.voice });
    };
    utt.onend = () => {
      if (current === utt) current = null;
      emit({ status: LISTEN_STATE.DONE, message: '朗读完成。' });
      if (handlers && typeof handlers.onDone === 'function') handlers.onDone({ ok: true, voice: avail.voice, reason: 'done' });
    };
    utt.onerror = (event) => {
      if (current === utt) current = null;
      const errCode = event && event.error ? String(event.error) : 'unknown';
      if (errCode === 'canceled' || errCode === 'interrupted') {
        emit({ status: LISTEN_STATE.IDLE, message: '已停止朗读。' });
        if (handlers && typeof handlers.onCancel === 'function') handlers.onCancel();
        return;
      }
      emit({ status: LISTEN_STATE.ERROR, message: `朗读失败（${errCode}）。` });
      if (handlers && typeof handlers.onDone === 'function') handlers.onDone({ ok: false, reason: errCode });
    };
    current = utt;
    emit({ status: LISTEN_STATE.READY, voice: avail.voice, message: '已准备朗读。', playedText: '' });
    try {
      synth.speak(utt);
    } catch {
      current = null;
      return emit({ status: LISTEN_STATE.ERROR, message: '朗读启动失败。' });
    }
    return { ...state };
  }

  /**
   * Speak text. If voices are not loaded yet, waits for voiceschanged (and
   * reports a pending state) instead of giving up immediately.
   * handlers: { onDone(result), onCancel(), rate }
   */
  function speak(text, handlers = {}) {
    const clean = String(text || '').trim();
    if (!clean) {
      return emit({ status: LISTEN_STATE.ERROR, message: '没有可朗读的文本。' });
    }
    if (!synth || !mkUtterance) {
      const avail = availability();
      emit({ status: LISTEN_STATE.UNSUPPORTED, voice: null, message: avail.message });
      if (typeof handlers.onDone === 'function') handlers.onDone({ ok: false, reason: 'browser-unsupported' });
      return { ...state };
    }
    bindVoicesChanged();
    const voice = pickLocalEnglishVoice(listVoices());
    if (voice) return startSpeaking(clean, handlers);
    // Voices may load asynchronously. Wait briefly; if still none, mark untested.
    pendingText = clean;
    pendingHandlers = handlers;
    const myToken = ++token;
    emit({ status: LISTEN_STATE.IDLE, message: '正在等待本地英语音色加载…' });
    const waitMs = handlers.waitMs === undefined ? 900 : handlers.waitMs;
    const waitTimer = setTimeout(() => {
      if (token !== myToken || pendingText !== clean) return; // already started or cancelled
      pendingText = '';
      pendingHandlers = null;
      cancelTimer = null;
      const avail = availability();
      emit({ status: LISTEN_STATE.UNSUPPORTED, voice: null, message: avail.message });
      if (typeof handlers.onDone === 'function') handlers.onDone({ ok: false, reason: avail.reason });
    }, waitMs);
    if (typeof waitTimer.unref === 'function') waitTimer.unref();
    current = null;
    cancelTimer = waitTimer;
    return { ...state };
  }

  /** Cancel any pending or active speech. Safe to call on view leave. */
  function cancel() {
    token++;
    pendingText = '';
    pendingHandlers = null;
    if (cancelTimer) {
      clearTimeout(cancelTimer);
      cancelTimer = null;
    }
    current = null;
    if (synth && typeof synth.cancel === 'function') {
      try {
        synth.cancel();
      } catch { /* ignore */ }
    }
    if (state.status !== LISTEN_STATE.IDLE) {
      emit({ status: LISTEN_STATE.IDLE, message: '已停止朗读。' });
    }
  }

  return {
    availability,
    refreshVoice,
    speak,
    cancel,
    getState: () => ({ ...state }),
  };
}

/**
 * Local audio-file playback helper (for server-synthesized WAV via local-tts).
 * Uses window.Audio when available; injectable for tests. Supports playback
 * rate (倍速重播) and reports actual start / failure so the caller can persist
 * server-side playback state truthfully.
 */
export function createAudioPlayback({ windowLike } = {}) {
  const AudioCtor = windowLike && typeof windowLike.Audio === 'function' ? windowLike.Audio : null;
  let current = null;

  function stop() {
    if (!current) return;
    try {
      current.onended = null;
      current.onerror = null;
      if (typeof current.pause === 'function') current.pause();
      current.currentTime = 0;
    } catch { /* ignore */ }
    current = null;
  }

  function supported() { return Boolean(AudioCtor); }

  /**
   * Play a URL. handlers: { rate, onStart(), onEnded(), onError(reason) }.
   * Returns { ok, reason? } for immediate failures.
   */
  function play(url, handlers = {}) {
    if (!AudioCtor) {
      if (typeof handlers.onError === 'function') handlers.onError('audio-unsupported');
      return { ok: false, reason: 'audio-unsupported' };
    }
    stop();
    let audio;
    try {
      audio = new AudioCtor(url);
    } catch {
      if (typeof handlers.onError === 'function') handlers.onError('audio-init');
      return { ok: false, reason: 'audio-init' };
    }
    audio.preload = 'auto';
    const rate = Number(handlers.rate);
    audio.playbackRate = Number.isFinite(rate) && rate > 0 ? rate : 1;
    let started = false;
    let settled = false;
    const fail = (reason) => {
      if (settled) return;
      settled = true;
      if (current === audio) current = null;
      if (typeof handlers.onError === 'function') handlers.onError(reason);
    };
    audio.onended = () => {
      if (current === audio) current = null;
      settled = true;
      if (typeof handlers.onEnded === 'function') handlers.onEnded();
    };
    audio.onerror = () => fail('audio-error');
    current = audio;
    let p;
    try {
      p = typeof audio.play === 'function' ? audio.play() : undefined;
    } catch {
      fail('audio-play');
      return { ok: false, reason: 'audio-play' };
    }
    const markStarted = () => {
      if (started) return;
      started = true;
      if (typeof handlers.onStart === 'function') handlers.onStart();
    };
    if (p && typeof p.then === 'function') {
      p.then(markStarted).catch((err) => {
        if (err && (err.name === 'AbortError' || err.name === 'NotAllowedError')) {
          fail(err.name === 'NotAllowedError' ? 'autoplay-blocked' : 'aborted');
          return;
        }
        fail('audio-play');
      });
    } else {
      markStarted();
    }
    return { ok: true };
  }

  return { supported, play, stop };
}
