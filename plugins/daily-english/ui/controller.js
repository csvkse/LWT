// Application controller: owns view state, async loading, generation polling,
// grading submission, retests, settings and browser-local speech. The DOM
// layer (app.js) only renders snapshots and forwards user events here, which
// keeps every interaction testable under Node with a mock API.

import { parseRoute } from './api.js';
import {
  buildAnswerPayload,
  formToSettingsPayload,
  friendlyError,
  localDateString,
  settingsToForm,
  setAnswer,
  setClozeAnswer,
  summarizeCompletion,
  validateSettingsForm,
} from './state.js';
import { LISTEN_STATE, createAudioPlayback, createSpeechController } from './speech.js';

const POLL_MS = 1500;
const POLL_MAX_TICKS = 240; // ~6 minutes

export function createController({ api, speech, onChange, now = () => new Date(), timers } = {}) {
  if (!api) throw new Error('api required');
  const setT = (timers && timers.setTimeout) || setTimeout;
  const clearT = (timers && timers.clearTimeout) || clearTimeout;

  const listeners = new Set();
  if (typeof onChange === 'function') listeners.add(onChange);

  let state = {
    view: 'today',
    route: { name: 'today' },
    booted: false,
    bootError: '',
    loading: false,
    loadingDay: false,
    generating: false,
    submitting: false,
    saving: false,
    testing: false,
    deleting: false,
    toast: null,
    error: '',
    today: localDateString(now()),
    meta: { topics: [], levels: ['A2', 'B1'] },
    settingsPayload: null,
    settingsForm: null,
    settingsErrors: [],
    days: [],
    history: [],
    selectedDate: '',
    dayView: null,
    dayStatus: '',
    attemptId: '',
    questions: [],
    answers: {},
    result: null,
    attempts: [],
    historyDayDate: '',
    historyDayAttempts: [],
    genTopic: '',
    genLevel: '',
    generatedDates: {},
    speech: { status: LISTEN_STATE.IDLE, message: '', voice: null, supported: true, playedText: '' },
    playback: {},
    playbackKnown: false,
    audio: {
      mode: 'browser-speech',
      fallback: 'browser-speech',
      items: {},
      loading: false,
      prefetching: false,
      message: '',
      playingKey: '',
      playingKind: '',
      rate: 1,
      lastPlayedKey: '',
    },
    listeningUntested: {},
    credentialInput: '',
    credentialMasked: '',
    credentialHasKey: false,
  };

  let pollTimer = null;
  let pollDate = '';
  let pollTicks = 0;
  let speechCtl = speech;
  let audioCtl = null;
  let toastTimer = null;

  function emit() {
    const snap = snapshot();
    for (const fn of listeners) {
      try { fn(snap); } catch { /* listeners must not break the controller */ }
    }
  }

  function snapshot() {
    return {
      ...state,
      settingsPayload: state.settingsPayload,
      settingsForm: state.settingsForm ? { ...state.settingsForm } : null,
      days: state.days.slice(),
      history: state.history.slice(),
      questions: state.questions.map((q) => ({ ...q, options: q.options ? q.options.slice() : undefined, blanks: q.blanks ? q.blanks.slice() : undefined, bank: q.bank ? q.bank.slice() : undefined })),
      answers: cloneAnswers(state.answers),
      result: state.result,
      attempts: state.attempts.slice(),
      speech: { ...state.speech },
      playback: clonePlayback(state.playback),
      audio: { ...state.audio, items: { ...(state.audio.items || {}) } },
      listeningUntested: { ...state.listeningUntested },
    };
  }

  function patch(p) {
    state = { ...state, ...p };
    emit();
    return snapshot();
  }

  function clonePlayback(p) {
    const out = {};
    for (const k of Object.keys(p || {})) out[k] = { ...p[k] };
    return out;
  }

  function cloneAnswers(a) {
    const out = {};
    for (const k of Object.keys(a || {})) {
      const v = a[k];
      out[k] = v && typeof v === 'object' ? { ...v } : v;
    }
    return out;
  }

  function notify(code, message, kind = 'info') {
    patch({ toast: { code, message, kind } });
    if (toastTimer) clearT(toastTimer);
    toastTimer = setT(() => {
      state = { ...state, toast: null };
      emit();
    }, 3200);
    if (typeof toastTimer.unref === 'function') toastTimer.unref();
  }

  function openError(err) {
    return friendlyError(err);
  }

  // --- speech / audio wiring ------------------------------------------------
  function ensureSpeech() {
    if (speechCtl) return speechCtl;
    const win = typeof window !== 'undefined' ? window : null;
    speechCtl = createSpeechController({
      windowLike: win,
      onChange: (s) => {
        state = { ...state, speech: { ...s } };
        emit();
      },
    });
    return speechCtl;
  }

  function ensureAudio() {
    if (audioCtl) return audioCtl;
    const win = typeof window !== 'undefined' ? window : null;
    audioCtl = createAudioPlayback({ windowLike: win });
    return audioCtl;
  }

  function speechAvailability() {
    const ctl = ensureSpeech();
    if (ctl && typeof ctl.availability === 'function') return ctl.availability();
    return { ok: false, reason: 'no-local-voice', message: '未检测到本地英语音色。' };
  }

  function audioMode() {
    const day = state.dayView && state.dayView.day;
    const fromDay = day && day.media && day.media.audio ? day.media.audio.mode : '';
    return state.audio.mode || fromDay || 'browser-speech';
  }

  function audioItem(key) {
    const day = state.dayView && state.dayView.day;
    const items = (day && day.media && day.media.audio && day.media.audio.items) || state.audio.items || {};
    return items[key] || null;
  }

  function localAudioReady(key) {
    const it = audioItem(key);
    return Boolean(it && it.status === 'ready' && it.url);
  }

  function markListeningUntested(date, on) {
    if (!date) return;
    const untested = { ...state.listeningUntested };
    if (on) untested[date] = true;
    else delete untested[date];
    state = { ...state, listeningUntested: untested };
    emit();
  }

  async function reportPlayback(qid, status, method, reason = '') {
    const date = state.selectedDate;
    const attemptId = state.attemptId;
    if (!date || !attemptId || !qid) return;
    // Optimistic local mirror; server is the source of truth.
    if (status === 'played') {
      const prev = state.playback[qid] || {};
      const next = { ...prev, played: true, status: 'played', method };
      state = { ...state, playback: { ...state.playback, [qid]: next }, playbackKnown: true };
      emit();
    }
    if (typeof api.reportPlayback !== 'function') return;
    try {
      const res = await api.reportPlayback(date, { attemptId, qid, status, method, reason });
      const pa = res && res.attempt;
      if (pa && pa.playback) {
        state = {
          ...state,
          playback: clonePlayback(pa.playback),
          playbackKnown: Boolean(pa.playbackKnown),
        };
        emit();
      }
    } catch { /* offline/legacy server: local state still guides UI */ }
  }

  async function refreshAudio(date) {
    const target = date || state.selectedDate;
    if (!target) return null;
    const day = state.dayView && state.dayView.day;
    const dayAudio = (day && day.media && day.media.audio) || {};
    const items = dayAudio.items || {};
    const hasLocal = dayAudio.mode === 'local-tts' || Object.keys(items).length > 0;
    // Browser-only mode (legacy/fallback days): never probe the audio API.
    if (!hasLocal && audioMode() !== 'local-tts') {
      state = { ...state, audio: { ...state.audio, mode: 'browser-speech', loading: false } };
      emit();
      return null;
    }
    patch({ audio: { ...state.audio, loading: true } });
    try {
      if (typeof api.getAudio === 'function') {
        const sum = await api.getAudio(target);
        if (sum && (sum.items || sum.audio)) {
          const items = sum.items || (sum.audio && sum.audio.items) || {};
          const mode = sum.mode || (sum.audio && sum.audio.mode) || state.audio.mode;
          const fallback = sum.fallback || 'browser-speech';
          state = {
            ...state,
            audio: { ...state.audio, mode, fallback, items: { ...items }, loading: false },
          };
          emit();
          return sum;
        }
      }
    } catch (err) {
      // 404 no_audio is normal before generation.
      if (!(err && err.status === 404)) {
        state = { ...state, audio: { ...state.audio, loading: false } };
        emit();
      } else {
        state = { ...state, audio: { ...state.audio, loading: false } };
        emit();
      }
    }
    // Local mode with missing assets: request asynchronous historical backfill.
    if (day && day.status === 'ready' && audioMode() === 'local-tts' && typeof api.prefetchAudio === 'function') {
      try {
        const res = await api.prefetchAudio(target, { force: false });
        if (res && (res.started || res.running)) {
          state = {
            ...state,
            audio: { ...state.audio, prefetching: true, message: '正在后台生成本地音频，完成后可倍速播放。' },
          };
          emit();
        }
      } catch { /* ignore */ }
    }
    return null;
  }

  function setAudioRate(rate) {
    const n = Number(rate);
    const next = Number.isFinite(n) && n > 0 ? Math.min(2, Math.max(0.5, n)) : 1;
    patch({ audio: { ...state.audio, rate: next } });
  }

  function stopSpeech() {
    if (speechCtl && typeof speechCtl.cancel === 'function') speechCtl.cancel();
    if (audioCtl && typeof audioCtl.stop === 'function') audioCtl.stop();
    if (state.audio.playingKey) {
      state = { ...state, audio: { ...state.audio, playingKey: '', playingKind: '' } };
      emit();
    }
  }

  /** Speak via browser-local voice only. */
  function speakBrowser(text, { markListening = false, qid = '', date = '', onDone } = {}) {
    const ctl = ensureSpeech();
    const avail = speechAvailability();
    if (!avail.ok) {
      if (markListening && date) {
        markListeningUntested(date, true);
        reportPlayback(qid, 'failed', 'browser-speech', avail.reason);
      }
      state = {
        ...state,
        speech: { ...state.speech, status: LISTEN_STATE.UNSUPPORTED, message: avail.message, supported: avail.reason === 'no-local-voice' ? state.speech.supported : false },
      };
      emit();
      if (typeof onDone === 'function') onDone({ ok: false, reason: avail.reason });
      return { ok: false, reason: avail.reason, message: avail.message };
    }
    const handler = (res) => {
      if (typeof onDone === 'function') onDone(res);
    };
    if (ctl && typeof ctl.speak === 'function') {
      return ctl.speak(text, {
        rate: state.audio.rate && state.audio.rate !== 1 ? 0.95 * state.audio.rate : 0.95,
        onStart: () => {
          if (markListening && date && qid) {
            markListeningUntested(date, false);
            reportPlayback(qid, 'played', 'browser-speech');
          }
        },
        onDone: (res) => {
          if (!res.ok && res.reason === 'no-local-voice' && markListening && date) {
            markListeningUntested(date, true);
            reportPlayback(qid, 'failed', 'browser-speech', res.reason);
          }
          handler(res);
        },
      });
    }
    return { ok: false, reason: 'no-local-voice' };
  }

  function playLocalAudio(key, { kind = 'passage', qid = '', date = '', text = '', markListening = false, onDone } = {}) {
    const ctl = ensureAudio();
    const day = state.dayView && state.dayView.day;
    const item = audioItem(key);
    if (!day || !item || item.status !== 'ready' || !item.url) {
      return { ok: false, reason: 'audio-not-ready' };
    }
    const url = item.url.startsWith('./') ? item.url.slice(2) : item.url;
    // Resolve relative to the current plugin mount (api base minus api/).
    const apiBase = api.baseUrl || ['', 'api', ''].join('/');
    const uiBase = apiBase.replace(/api\/$/, '');
    const resolved = item.url.startsWith('/') ? item.url : `${uiBase}${url}`;
    const res = ctl.play(resolved, {
      rate: state.audio.rate,
      onStart: () => {
        state = {
          ...state,
          audio: { ...state.audio, playingKey: key, playingKind: kind, lastPlayedKey: key, message: '正在播放本地音频。' },
        };
        emit();
        if (markListening && qid && date) {
          markListeningUntested(date, false);
          reportPlayback(qid, 'played', 'local-tts');
        }
      },
      onEnded: () => {
        state = {
          ...state,
          audio: { ...state.audio, playingKey: '', playingKind: '', message: '本地音频播放完成。' },
        };
        emit();
        if (typeof onDone === 'function') onDone({ ok: true, method: 'local-tts' });
      },
      onError: (reason) => {
        state = {
          ...state,
          audio: { ...state.audio, playingKey: '', playingKind: '', message: `本地音频播放失败（${reason}），已回退浏览器本地音色。` },
        };
        emit();
        if (markListening && qid && date) reportPlayback(qid, 'failed', 'local-tts', reason);
        // Fallback to browser-local speech (never to a network TTS service).
        if (text) {
          speakBrowser(text, { markListening, qid, date, onDone });
        } else if (typeof onDone === 'function') {
          onDone({ ok: false, reason });
        }
      },
    });
    return res;
  }

  /** Play text (passage or listening question). Prefers local-tts WAV when
   *  ready, otherwise falls back to browser-local English voice. */
  function speak(text, { key = '', kind = 'passage', qid = '', markListening = false, onDone } = {}) {
    const date = state.selectedDate;
    if (key && localAudioReady(key)) {
      return playLocalAudio(key, { kind, qid, date, text, markListening, onDone });
    }
    return speakBrowser(text, { markListening, qid, date, onDone });
  }

  function playListening(qid, textOverride) {
    const day = state.dayView && state.dayView.day;
    const date = state.selectedDate;
    let text = textOverride;
    if (!text && day) {
      const q = (state.questions || []).find((x) => x.id === qid) || (day.questions || []).find((x) => x.id === qid);
      if (q) text = `${q.text} ${(q.options || []).map((o) => `${o.id}. ${o.text}`).join('. ')}`;
    }
    const res = speak(text || '', { key: qid, kind: 'listening', qid, markListening: true });
    if (!res.ok && res.reason === 'audio-not-ready') {
      // Local audio not generated yet: trigger backfill and fall back to browser voice.
      if (audioMode() === 'local-tts' && typeof api.prefetchAudio === 'function' && date) {
        api.prefetchAudio(date, { force: false }).catch(() => {});
      }
      return speakBrowser(text || '', { markListening: true, qid, date });
    }
    return res;
  }

  function playPassage() {
    const day = state.dayView && state.dayView.day;
    if (!day) return { ok: false, reason: 'no-day' };
    const text = (day.passage || []).map((p) => p.text).join('\n\n');
    return speak(text, { key: 'passage', kind: 'passage', markListening: false });
  }

  /** Replay the last played asset (passage or listening) at the current rate. */
  function replayAudio() {
    const key = state.audio.lastPlayedKey;
    if (!key) return { ok: false, reason: 'nothing-played' };
    if (key === 'passage') return playPassage();
    return playListening(key);
  }

  /** Explicitly retry generating local audio for the current day. */
  async function prefetchAudio() {
    const date = state.selectedDate;
    if (!date || typeof api.prefetchAudio !== 'function') return { ok: false };
    try {
      const res = await api.prefetchAudio(date, { force: false });
      patch({ audio: { ...state.audio, prefetching: Boolean(res && (res.started || res.running)) } });
      if (res && (res.started || res.running)) notify('audio-prefetch', '已开始生成本地音频，完成后刷新即可播放。', 'info');
      return res;
    } catch (err) {
      return { ok: false, error: openError(err) };
    }
  }

  // --- settings ------------------------------------------------------------
  function applySettingsPayload(payload) {
    const sp = payload && payload.settings ? payload.settings : payload;
    const form = settingsToForm(payload);
    const cred = (sp && sp.credential) || {};
    return {
      settingsPayload: payload,
      settingsForm: form,
      settingsErrors: [],
      credentialMasked: cred.maskedTail || '',
      credentialHasKey: Boolean(cred.hasKey),
    };
  }

  async function init() {
    patch({ loading: true, bootError: '' });
    try {
      const [meta, settings, days] = await Promise.all([
        api.getMeta ? api.getMeta() : Promise.resolve({ topics: [], levels: ['A2', 'B1'] }),
        api.getSettings(),
        api.listDays({ limit: 120 }),
      ]);
      const next = {
        meta: meta || state.meta,
        days: (days && days.days) || [],
        loading: false,
        booted: true,
        today: localDateString(now()),
        ...applySettingsPayload(settings),
      };
      state = { ...state, ...next };
      applyRoute(currentRouteFromHash(), { initial: true });
      emit();
      return snapshot();
    } catch (err) {
      patch({ loading: false, booted: true, bootError: openError(err) });
      return snapshot();
    }
  }

  let routeProvider = () => ({ name: 'today' });
  function currentRouteFromHash() {
    return routeProvider();
  }

  function setRouteProvider(fn) {
    routeProvider = fn;
  }

  async function applyRoute(route, { initial = false } = {}) {
    const r = route || { name: 'today' };
    state = { ...state, route: r };
    if (r.name === 'settings') {
      patch({ view: 'settings' });
      return;
    }
    if (r.name === 'history') {
      await loadHistory();
      return;
    }
    if (r.name === 'day' && r.date) {
      await openDay(r.date, r.attemptId || '');
      return;
    }
    // today view
    const today = localDateString(now());
    patch({ view: 'today', today, historyDayDate: '' });
    const todaySummary = state.days.find((d) => d.date === today);
    if (todaySummary && todaySummary.status === 'ready') {
      await openDay(today);
    } else if (todaySummary && todaySummary.status === 'generating') {
      // resume polling
      state = { ...state, selectedDate: today, dayStatus: 'generating', generating: true };
      startPolling(today);
      emit();
    } else if (todaySummary && todaySummary.status === 'failed' && !initial) {
      patch({ selectedDate: today, dayView: null, questions: [], answers: {}, result: null, dayStatus: 'failed', attemptId: '' });
    } else {
      patch({ selectedDate: today, dayView: null, questions: [], answers: {}, result: null, attemptId: '', dayStatus: '' });
    }
  }

  async function navigate(hashOrRoute) {
    stopSpeech();
    const route = typeof hashOrRoute === 'string' ? parseRoute(hashOrRoute) : hashOrRoute;
    await applyRoute(route);
    emit();
  }

  // --- days ----------------------------------------------------------------
  async function loadDays() {
    const res = await api.listDays({ limit: 120 });
    const days = (res && res.days) || [];
    patch({ days });
    return days;
  }

  async function loadHistory() {
    patch({ view: 'history', loading: true, error: '' });
    try {
      const days = await loadDays();
      patch({ loading: false });
      return days;
    } catch (err) {
      patch({ loading: false, error: openError(err) });
      return [];
    }
  }

  async function generate({ date, level, topic, source } = {}) {
    if (state.generating) return { ok: false, busy: true };
    const targetDate = date || state.selectedDate || localDateString(now());
    patch({ generating: true, error: '', toast: null, selectedDate: targetDate, dayStatus: 'generating' });
    try {
      const res = await api.generate({ date: targetDate, level: level || state.genLevel || undefined, topic: topic || state.genTopic || undefined, source });
      if (res && res.status === 'ready') {
        await loadDays();
        await openDay(targetDate);
        patch({ generating: false });
        notify('generated', '该日期已经生成过，已直接打开当日内容。', 'success');
        return { ok: true, ready: true, date: targetDate };
      }
      startPolling(targetDate);
      patch({ generating: true, dayStatus: 'generating' });
      return { ok: true, ready: false, date: targetDate, jobId: res && res.jobId };
    } catch (err) {
      const message = openError(err);
      patch({ generating: false, error: message, dayStatus: 'failed' });
      notify('generate-error', message, 'error');
      return { ok: false, error: message, status: err && err.status };
    }
  }

  function startPolling(date) {
    stopPolling();
    pollDate = date;
    pollTicks = 0;
    const tick = async () => {
      pollTicks++;
      if (pollTicks > POLL_MAX_TICKS) {
        stopPolling();
        patch({ generating: false, error: '生成耗时过长，已停止等待。可稍后刷新查看或重试。' });
        return;
      }
      try {
        const view = await api.getDay(date);
        const st = view && view.day ? view.day.status : 'failed';
        if (st === 'ready') {
          stopPolling();
          await loadDays();
          await openDay(date, '', { keepGeneratingFlag: false });
          patch({ generating: false });
          notify('generated-ready', '今日短文已生成。', 'success');
          return;
        }
        if (st === 'failed') {
          stopPolling();
          const errMsg = (view && view.day && view.day.error) || '生成失败';
          patch({ generating: false, dayView: view, dayStatus: 'failed', error: errMsg });
          return;
        }
        patch({ dayStatus: st || 'generating', generating: true });
      } catch (err) {
        // Transient polling errors are ignored until the next tick; 404 means
        // the day vanished.
        if (err && err.status === 404) {
          stopPolling();
          patch({ generating: false, error: openError(err) });
        }
      }
      if (pollDate === date) {
        pollTimer = setT(tick, POLL_MS);
        if (typeof pollTimer.unref === 'function') pollTimer.unref();
      }
    };
    pollTimer = setT(tick, POLL_MS);
    if (typeof pollTimer.unref === 'function') pollTimer.unref();
  }

  function stopPolling() {
    if (pollTimer) {
      clearT(pollTimer);
      pollTimer = null;
    }
    pollDate = '';
  }

  async function openDay(date, attemptId = '', { keepGeneratingFlag = false } = {}) {
    if (!date) return null;
    stopPolling();
    if (!keepGeneratingFlag) state = { ...state, generating: false };
    patch({ view: 'day', selectedDate: date, loadingDay: true, error: '', dayView: null, questions: [], answers: {}, result: null, attemptId: '', attempts: [] });
    try {
      const view = await api.getDay(date, attemptId || undefined);
      const day = view && view.day;
      let active = view && view.activeAttempt;
      if (day && day.status === 'ready' && !active) {
        // First visit: create the initial attempt (no model call).
        active = await api.startAttempt(date, { retest: false, shuffle: false, hidePrevious: false });
      }
      const questions = active && active.questions ? active.questions : [];
      const result = active && active.submitted && active.result ? active.result : null;
      const dayAudio = (day && day.media && day.media.audio) || {};
      patch({
        loadingDay: false,
        dayView: view,
        dayStatus: day ? day.status : 'failed',
        attemptId: active ? active.attemptId : '',
        questions,
        answers: {},
        result,
        playback: active && active.playback ? clonePlayback(active.playback) : {},
        playbackKnown: Boolean(active && active.playbackKnown),
        audio: {
          ...state.audio,
          mode: dayAudio.mode || state.audio.mode,
          items: { ...(dayAudio.items || {}) },
          playingKey: '',
          playingKind: '',
          message: '',
          lastPlayedKey: '',
        },
        selectedDate: date,
        view: 'day',
      });
      if (day && day.status === 'ready') {
        refreshAudio(date).catch(() => {});
      }
      return view;
    } catch (err) {
      patch({ loadingDay: false, error: openError(err), dayStatus: 'failed' });
      return null;
    }
  }

  async function deleteDay(date) {
    const target = date || state.selectedDate;
    if (!target) return { ok: false };
    patch({ deleting: true, error: '' });
    try {
      await api.deleteDay(target);
      await loadDays();
      patch({ deleting: false, dayView: null, questions: [], dayStatus: '', result: null });
      notify('deleted', '已软删除该日存档（原始文件仍保留供审计）。', 'success');
      return { ok: true };
    } catch (err) {
      const message = openError(err);
      patch({ deleting: false, error: message });
      notify('delete-error', message, 'error');
      return { ok: false, error: message };
    }
  }

  // --- answering -----------------------------------------------------------
  function setMCQ(qid, letter) {
    state = { ...state, answers: setAnswer(state.answers, qid, letter), result: null };
    emit();
  }

  function setCloze(qid, blankId, value) {
    state = { ...state, answers: setClozeAnswer(state.answers, qid, blankId, value), result: null };
    emit();
  }

  function setShort(qid, value) {
    state = { ...state, answers: setAnswer(state.answers, qid, value), result: null };
    emit();
  }

  function completion() {
    const date = state.selectedDate;
    return summarizeCompletion(state.questions, state.answers, {
      listeningUntested: Boolean(state.listeningUntested[date]),
      playback: state.playback,
      playbackKnown: Boolean(state.playbackKnown),
    });
  }

  async function submit() {
    if (state.submitting || !state.attemptId || !state.selectedDate) return { ok: false };
    const payload = buildAnswerPayload(state.questions, state.answers);
    if (Object.keys(payload).length === 0) {
      notify('empty-answers', '请先至少作答一题再提交。', 'error');
      return { ok: false, error: 'empty' };
    }
    patch({ submitting: true, error: '' });
    try {
      const res = await api.submit(state.selectedDate, { attemptId: state.attemptId, answers: payload });
      const result = (res && res.result) || (res && res.attempt && res.attempt.result) || null;
      await loadDays();
      patch({ submitting: false, result, answerSubmitted: true });
      notify('submitted', '已提交并完成判分。', 'success');
      return { ok: true, result };
    } catch (err) {
      const message = openError(err);
      patch({ submitting: false, error: message });
      notify('submit-error', message, 'error');
      return { ok: false, error: message, status: err && err.status };
    }
  }

  async function retest({ reshuffle = true, hidePrevious = true } = {}) {
    if (!state.selectedDate) return { ok: false };
    patch({ loadingDay: true, error: '' });
    try {
      const res = await api.retest(state.selectedDate, { reshuffle, hidePrevious });
      const active = (res && res.attempt) || res;
      patch({
        loadingDay: false,
        attemptId: active.attemptId,
        questions: active.questions || [],
        answers: {},
        result: null,
        answerSubmitted: false,
        playback: active && active.playback ? clonePlayback(active.playback) : {},
        playbackKnown: Boolean(active && active.playbackKnown),
        dayView: state.dayView ? {
          ...state.dayView,
          activeAttempt: active,
        } : state.dayView,
      });
      notify('retest', '已开始重测：题序与选项顺序已重新洗牌，不调用模型。', 'success');
      return { ok: true, attempt: active };
    } catch (err) {
      const message = openError(err);
      patch({ loadingDay: false, error: message });
      notify('retest-error', message, 'error');
      return { ok: false, error: message };
    }
  }

  async function loadAttempts(date) {
    const target = date || state.selectedDate;
    if (!target) return [];
    try {
      const res = await api.attempts(target);
      const list = (res && res.attempts) || [];
      patch({ attempts: list, historyDayDate: target, historyDayAttempts: list });
      return list;
    } catch (err) {
      patch({ error: openError(err) });
      return [];
    }
  }

  // --- settings actions ----------------------------------------------------
  async function saveSettings(formOverride) {
    const form = formOverride || state.settingsForm;
    const errors = validateSettingsForm(form);
    if (errors.length) {
      patch({ settingsErrors: errors, error: errors[0] });
      return { ok: false, errors };
    }
    patch({ saving: true, error: '', settingsErrors: [] });
    try {
      const payload = formToSettingsPayload(form);
      const res = await api.putSettings(payload);
      patch({ saving: false, ...applySettingsPayload(res) });
      notify('settings-saved', '设置已保存。', 'success');
      return { ok: true, settings: res };
    } catch (err) {
      const message = openError(err);
      patch({ saving: false, error: message, settingsErrors: [message] });
      notify('settings-error', message, 'error');
      return { ok: false, error: message };
    }
  }

  async function saveCredential(apiKey) {
    const key = apiKey !== undefined ? String(apiKey) : String(state.credentialInput || '');
    patch({ saving: true, error: '' });
    try {
      await api.putCredential(key);
      const res = await api.getSettings();
      patch({ saving: false, credentialInput: '', ...applySettingsPayload(res) });
      notify('credential-saved', key.trim() ? '凭据已保存（仅存于插件状态目录，不回显）。' : '凭据已清除。', 'success');
      return { ok: true };
    } catch (err) {
      const message = openError(err);
      patch({ saving: false, error: message });
      notify('credential-error', message, 'error');
      return { ok: false, error: message };
    }
  }

  async function testEndpoint() {
    patch({ testing: true, error: '', testResult: null });
    try {
      const res = await api.testEndpoint();
      const chat = res && res.chat ? res.chat : { ok: false, error: '未返回结果' };
      patch({ testing: false, testResult: chat });
      notify('test-done', chat.ok ? `连接成功（${chat.latency_ms} ms）。` : `连接失败：${chat.error || '未知错误'}`, chat.ok ? 'success' : 'error');
      return { ok: Boolean(chat.ok), chat };
    } catch (err) {
      const message = openError(err);
      patch({ testing: false, error: message, testResult: { ok: false, error: message } });
      notify('test-error', message, 'error');
      return { ok: false, error: message };
    }
  }

  return {
    init,
    snapshot,
    setRouteProvider,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    navigate,
    loadDays,
    loadHistory,
    generate,
    openDay,
    deleteDay,
    setMCQ,
    setCloze,
    setShort,
    completion,
    submit,
    retest,
    loadAttempts,
    saveSettings,
    saveCredential,
    testEndpoint,
    speak,
    speakBrowser,
    playListening,
    playPassage,
    playLocalAudio,
    replayAudio,
    prefetchAudio,
    refreshAudio,
    setAudioRate,
    reportPlayback,
    stopSpeech,
    speechAvailability,
    audioMode,
    _setAudio(s) { audioCtl = s; },
    setFormField(name, value) {
      state = { ...state, settingsForm: { ...(state.settingsForm || settingsToForm(state.settingsPayload || {})), [name]: value } };
      emit();
    },
    setCredentialInput(value) {
      patch({ credentialInput: String(value || '') });
    },
    setGenTopic(topic) { patch({ genTopic: topic || '' }); },
    setGenLevel(level) { patch({ genLevel: level || '' }); },
    stopPolling,
    _setSpeech(s) { speechCtl = s; },
    _state: () => state,
  };
}
