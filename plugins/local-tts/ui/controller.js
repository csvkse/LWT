// Application controller: owns view state, async loading, settings form,
// voice audition, synthesis, model management and cache actions. The DOM layer
// (app.js) only renders snapshots and forwards events here, so every
// interaction is testable under Node with a mock API.

import { parseRoute } from './api.js';
import {
  addOrderItem,
  canUseAsFallback,
  formToSettingsPayload,
  friendlyError,
  moveOrderItem,
  previewTextForVoice,
  removeOrderItem,
  settingsToForm,
  validateSettingsForm,
  validateSynthInput,
} from './state.js';

export function createController({ api, audio, onChange, timers } = {}) {
  if (!api) throw new Error('api required');
  const setT = (timers && timers.setTimeout) || setTimeout;
  const clearT = (timers && timers.clearTimeout) || clearTimeout;

  const listeners = new Set();
  if (typeof onChange === 'function') listeners.add(onChange);

  let state = {
    view: 'config',
    route: { name: 'config' },
    booted: false,
    bootError: '',
    loading: false,
    toast: null,
    error: '',
    meta: null,
    settings: null,
    form: null,
    settingsErrors: [],
    saving: false,
    credentials: {},
    credentialInputs: {},
    status: null,
    statusLoading: false,
    voicesData: null,
    voicesLoading: false,
    selectedVoice: '',
    speed: 1,
    text: 'Hello! This is a test of local text to speech.',
    backend: '',
    synthBusy: false,
    synthResult: null,
    previewBusy: false,
    previewResult: null,
    previewText: '',
    clearingCache: false,
    playingId: '',
    audioError: '',
    logs: [],
    logsLoading: false,
    modelsData: null,
    modelsLoading: false,
    modelBusyKey: '',
    modelProgress: null,
    modelNotice: null,
    confirmUninstall: null,
    // Local browser speechSynthesis fallback (client-only; never pretends to be server-side).
    browserSpeechSupported: false,
    browserVoices: [],
    browserVoiceURI: '',
    browserSpeaking: false,
    browserError: '',
  };

  let toastTimer = null;
  let audioCtl = audio || null;
  let synthUtter = null;
  let modelPollTimer = null;

  function emit() {
    const snap = snapshot();
    for (const fn of listeners) {
      try { fn(snap); } catch { /* listeners must not break the controller */ }
    }
  }

  function snapshot() {
    return {
      ...state,
      settingsErrors: state.settingsErrors.slice(),
      credentials: { ...state.credentials },
      credentialInputs: { ...state.credentialInputs },
      logs: state.logs.slice(),
      browserVoices: state.browserVoices.slice(),
    };
  }

  function patch(p) {
    state = { ...state, ...p };
    emit();
    return snapshot();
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

  function currentVoiceList(snap = state) {
    const vd = snap.voicesData;
    if (!vd) return [];
    const backend = snap.backend || vd.activeBackend;
    if (vd.byBackend && Array.isArray(vd.byBackend[backend])) return vd.byBackend[backend];
    return Array.isArray(vd.voices) ? vd.voices : [];
  }

  function currentVoiceObject(snap = state) {
    const id = snap.selectedVoice;
    return currentVoiceList(snap).find((v) => v.id === id) || (id ? { id } : null);
  }

  function pickDefaultVoice(snap = state) {
    const vd = snap.voicesData;
    const list = currentVoiceList(snap);
    const backend = snap.backend || (vd && vd.activeBackend) || '';
    if (!list.length) return '';
    let def = '';
    if (vd && backend === vd.activeBackend) def = vd.defaultVoice || '';
    if (def && list.some((v) => v.id === def)) return def;
    return list[0].id;
  }

  // --- browser speechSynthesis (local client fallback) ----------------------
  function detectBrowserSpeech() {
    const supported = typeof window !== 'undefined' && typeof window.speechSynthesis !== 'undefined' && typeof SpeechSynthesisUtterance !== 'undefined';
    if (!supported) return { browserSpeechSupported: false, browserVoices: [] };
    let voices = [];
    try {
      voices = typeof window.speechSynthesis.getVoices === 'function' ? window.speechSynthesis.getVoices() : [];
    } catch {
      voices = [];
    }
    voices = Array.isArray(voices) ? voices.map((v) => ({ uri: v.voiceURI || v.name || '', name: v.name || v.voiceURI || '', lang: v.lang || '' })) : [];
    return { browserSpeechSupported: true, browserVoices: voices };
  }

  function refreshBrowserVoices() {
    const info = detectBrowserSpeech();
    let uri = state.browserVoiceURI;
    if (uri && !info.browserVoices.some((v) => v.uri === uri)) uri = '';
    patch(info.browserSpeechSupported ? { ...info, browserVoiceURI: uri } : { browserSpeechSupported: false, browserVoices: [], browserVoiceURI: '' });
  }

  function setBrowserVoice(uri) {
    patch({ browserVoiceURI: uri || '' });
  }

  function browserSpeak(text) {
    const info = detectBrowserSpeech();
    if (!info.browserSpeechSupported) {
      patch({ browserSpeechSupported: false, browserError: '当前浏览器不支持 SpeechSynthesis 本机试听' });
      return false;
    }
    const t = String(text || '').trim();
    if (!t) {
      patch({ browserError: '请输入要试听的文本' });
      return false;
    }
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(t);
      const voices = typeof window.speechSynthesis.getVoices === 'function' ? window.speechSynthesis.getVoices() : [];
      const chosen = voices.find((v) => (v.voiceURI || v.name) === state.browserVoiceURI);
      if (chosen) utter.voice = chosen;
      utter.rate = Math.min(2, Math.max(0.5, Number(state.speed) || 1));
      utter.onend = () => { state = { ...state, browserSpeaking: false }; emit(); };
      utter.onerror = () => { state = { ...state, browserSpeaking: false, browserError: '浏览器本机朗读失败' }; emit(); };
      synthUtter = utter;
      window.speechSynthesis.speak(utter);
      patch({ browserSpeaking: true, browserError: '' });
      return true;
    } catch {
      patch({ browserSpeaking: false, browserError: '浏览器本机朗读失败' });
      return false;
    }
  }

  function stopBrowserSpeak() {
    try {
      if (typeof window !== 'undefined' && window.speechSynthesis) window.speechSynthesis.cancel();
    } catch { /* ignore */ }
    synthUtter = null;
    patch({ browserSpeaking: false });
  }

  // --- navigation ---------------------------------------------------------
  function navigate(route) {
    const r = route || { name: 'config' };
    const view = r.name === 'voices' ? 'voices' : (r.name === 'status' ? 'status' : (r.name === 'models' ? 'models' : 'config'));
    const p = { route: r, view };
    if (r.name === 'voices' && r.voice) p.selectedVoice = r.voice;
    patch(p);
    if (r.name === 'status') {
      loadLogs();
      refreshStatus();
    }
    if (r.name === 'models') {
      refreshModels();
    }
  }

  function setRouteProvider() {}

  // --- boot ----------------------------------------------------------------
  async function init() {
    patch({ loading: true, bootError: '' });
    try {
      const [meta, settingsRes, status, voicesData] = await Promise.all([
        api.getMeta(),
        api.getSettings(),
        api.getStatus(),
        api.getVoices(),
      ]);
      const form = settingsToForm(settingsRes.settings);
      const creds = settingsRes.credentials || {};
      const speech = detectBrowserSpeech();
      const snapState = {
        meta,
        settings: settingsRes.settings,
        form,
        credentials: creds,
        status,
        voicesData,
        speed: Number(settingsRes.settings?.defaultSpeed ?? 1),
        backend: settingsRes.settings?.backend || '',
        booted: true,
        loading: false,
        bootError: '',
        ...speech,
      };
      state = { ...state, ...snapState };
      state.selectedVoice = pickDefaultVoice(state);
      emit();
    } catch (err) {
      patch({ loading: false, bootError: friendlyError(err), booted: false });
    }
  }

  async function refreshStatus() {
    patch({ statusLoading: true });
    try {
      const status = await api.getStatus();
      patch({ status, statusLoading: false });
      return status;
    } catch (err) {
      patch({ statusLoading: false });
      notify('status_failed', friendlyError(err), 'err');
      return null;
    }
  }

  async function refreshVoices() {
    patch({ voicesLoading: true });
    try {
      const voicesData = await api.getVoices();
      state = { ...state, voicesData, voicesLoading: false };
      const list = currentVoiceList(state);
      if (!list.some((v) => v.id === state.selectedVoice)) {
        state.selectedVoice = pickDefaultVoice(state);
      }
      emit();
      return voicesData;
    } catch (err) {
      patch({ voicesLoading: false });
      notify('voices_failed', friendlyError(err), 'err');
      return null;
    }
  }

  async function loadLogs() {
    patch({ logsLoading: true });
    try {
      const res = await api.logs();
      patch({ logs: Array.isArray(res?.lines) ? res.lines : [], logsLoading: false });
    } catch {
      patch({ logsLoading: false });
    }
  }

  // --- settings -------------------------------------------------------------
  function setFormField(name, value) {
    if (!state.form) return;
    state = { ...state, form: { ...state.form, [name]: value } };
    emit();
  }

  function resetForm() {
    if (!state.settings) return;
    patch({ form: settingsToForm(state.settings), settingsErrors: [] });
  }

  async function saveSettings() {
    if (!state.form) return false;
    const errors = validateSettingsForm(state.form, state.meta?.limits);
    if (errors.length) {
      patch({ settingsErrors: errors });
      return false;
    }
    patch({ saving: true, settingsErrors: [] });
    try {
      const payload = formToSettingsPayload(state.form);
      const res = await api.putSettings(payload);
      const settings = res.settings;
      state = {
        ...state,
        settings,
        form: settingsToForm(settings),
        credentials: res.credentials || state.credentials,
        backend: settings.backend,
        saving: false,
      };
      const reset = Array.isArray(res.resetCredentials) ? res.resetCredentials : [];
      if (reset.length) {
        notify('credential_reset', `端点已变更，已清除旧凭据：${reset.join(', ')}`, 'warn');
      } else {
        notify('settings_saved', '配置已保存', 'ok');
      }
      emit();
      await Promise.all([refreshStatus(), refreshVoices()]);
      return true;
    } catch (err) {
      patch({ saving: false });
      notify('save_failed', friendlyError(err), 'err');
      return false;
    }
  }

  // --- fallback order editing ----------------------------------------------
  function fallbackMove(index, delta) {
    if (!state.form) return;
    const next = moveOrderItem(state.form.fallbackOrder, index, delta);
    state = { ...state, form: { ...state.form, fallbackOrder: next } };
    emit();
  }

  function fallbackRemove(id) {
    if (!state.form) return;
    const next = removeOrderItem(state.form.fallbackOrder, id);
    state = { ...state, form: { ...state.form, fallbackOrder: next } };
    emit();
  }

  function fallbackAdd(id) {
    if (!state.form) return false;
    if (!canUseAsFallback(id, state.form)) {
      notify('fallback_denied', '该后端未获显式授权，不能加入自动降级列表', 'warn');
      return false;
    }
    const next = addOrderItem(state.form.fallbackOrder, id);
    state = { ...state, form: { ...state.form, fallbackOrder: next } };
    emit();
    return true;
  }

  // --- credentials ----------------------------------------------------------
  function setCredentialInput(provider, value) {
    state = { ...state, credentialInputs: { ...state.credentialInputs, [provider]: value } };
    emit();
  }

  async function saveCredential(provider) {
    const input = state.credentialInputs[provider] || '';
    patch({ saving: true });
    try {
      const res = await api.putCredential(provider, input);
      const credentials = res.credentials || { ...state.credentials, [provider]: res.credential };
      state = { ...state, credentials, saving: false, credentialInputs: { ...state.credentialInputs, [provider]: '' } };
      notify('credential_saved', input ? '凭据已保存（仅显示尾号）' : '凭据已清除', 'ok');
      emit();
      await refreshStatus();
      return true;
    } catch (err) {
      patch({ saving: false });
      notify('credential_failed', friendlyError(err), 'err');
      return false;
    }
  }

  // --- synthesis & preview --------------------------------------------------
  function setText(text) {
    patch({ text });
  }

  function setSpeed(speed) {
    patch({ speed });
  }

  function setVoice(voice) {
    patch({ selectedVoice: voice });
  }

  function setBackend(backend) {
    state = { ...state, backend };
    if (state.voicesData) {
      const list = currentVoiceList(state);
      if (!list.some((v) => v.id === state.selectedVoice)) {
        state.selectedVoice = pickDefaultVoice(state);
      }
    }
    emit();
  }

  function buildSynthPayload() {
    const payload = {
      text: state.text,
      voice: state.selectedVoice,
      speed: Number(state.speed) || 1,
      format: 'wav',
    };
    const active = state.voicesData?.activeBackend;
    if (state.backend && state.backend !== active) payload.backend = state.backend;
    return payload;
  }

  async function synthesize() {
    const maxChars = state.settings?.maxChars || state.meta?.defaults?.maxChars || 1200;
    const err = validateSynthInput({ text: state.text, maxChars, speed: state.speed });
    if (err) {
      notify('invalid_input', err, 'warn');
      return null;
    }
    patch({ synthBusy: true, audioError: '' });
    try {
      const res = await api.synthesize(buildSynthPayload());
      patch({ synthBusy: false, synthResult: res });
      notify('synthesized', res.cached ? '命中缓存，已就绪' : '合成完成', 'ok');
      return res;
    } catch (e) {
      patch({ synthBusy: false });
      notify('synth_failed', friendlyError(e), 'err');
      return null;
    }
  }

  async function previewVoice(voice) {
    const v = voice || state.selectedVoice;
    if (!v) {
      notify('no_voice', '当前后端没有可用音色', 'warn');
      return null;
    }
    const payload = { voice: v, speed: Number(state.speed) || 1, format: 'wav' };
    const active = state.voicesData?.activeBackend;
    if (state.backend && state.backend !== active) payload.backend = state.backend;
    patch({ previewBusy: true, audioError: '', previewText: '' });
    try {
      const res = await api.preview(payload);
      patch({ previewBusy: false, previewResult: res, selectedVoice: v });
      notify('preview_ready', '试听音频已生成', 'ok');
      return res;
    } catch (e) {
      patch({ previewBusy: false });
      notify('preview_failed', friendlyError(e), 'err');
      return null;
    }
  }

  function ensureAudio() {
    if (audioCtl) return audioCtl;
    if (typeof Audio !== 'undefined') {
      audioCtl = {
        play(url) {
          const el = new Audio(url);
          el.play();
          return el;
        },
        stop() {},
      };
      return audioCtl;
    }
    return null;
  }

  function playAudio(meta) {
    if (!meta || !meta.audioId) return false;
    const ctl = ensureAudio();
    if (!ctl) {
      patch({ audioError: '当前环境不支持音频播放，可直接打开音频地址。' });
      return false;
    }
    try {
      if (typeof ctl.stop === 'function') ctl.stop();
      const url = api.audioUrl ? api.audioUrl(meta.audioId) : meta.url;
      ctl.play(url);
      patch({ playingId: meta.audioId, audioError: '' });
      return true;
    } catch {
      patch({ playingId: '', audioError: '无法播放音频，请检查浏览器音频权限。' });
      return false;
    }
  }

  function stopAudio() {
    if (audioCtl && typeof audioCtl.stop === 'function') audioCtl.stop();
    patch({ playingId: '' });
  }

  async function clearCache() {
    patch({ clearingCache: true });
    try {
      const res = await api.clearCache();
      patch({ clearingCache: false });
      notify('cache_cleared', `已清理 ${res.removed} 个缓存文件`, 'ok');
      await refreshStatus();
      return res;
    } catch (e) {
      patch({ clearingCache: false });
      notify('cache_clear_failed', friendlyError(e), 'err');
      return null;
    }
  }

  // --- models --------------------------------------------------------------
  function stopModelPoll() {
    if (modelPollTimer) {
      clearT(modelPollTimer);
      modelPollTimer = null;
    }
  }

  function scheduleModelPoll() {
    if (modelPollTimer) return;
    modelPollTimer = setT(async () => {
      modelPollTimer = null;
      const prog = state.modelProgress || state.modelsData?.download;
      if (prog && prog.state === 'downloading') {
        const data = await refreshModels({ silent: true });
        if (data?.download?.state === 'downloading') scheduleModelPoll();
      }
    }, 500);
    if (typeof modelPollTimer.unref === 'function') modelPollTimer.unref();
  }

  async function refreshModels({ silent = false } = {}) {
    if (!api.getModels) return null;
    if (!silent) patch({ modelsLoading: true });
    try {
      const data = await api.getModels();
      const prog = data?.download || state.modelProgress;
      state = { ...state, modelsData: data, modelsLoading: false, modelProgress: prog || null };
      emit();
      if (prog && prog.state === 'downloading') scheduleModelPoll();
      return data;
    } catch (err) {
      patch({ modelsLoading: false });
      if (!silent) notify('models_failed', friendlyError(err), 'err');
      return null;
    }
  }

  async function downloadModel(engine, id) {
    if (!api.downloadModel) return null;
    const key = `${engine}:${id}`;
    patch({ modelBusyKey: key, modelNotice: null, modelProgress: { engine, id, state: 'downloading', bytesDone: 0, totalBytes: 0, percent: 0 } });
    scheduleModelPoll();
    try {
      const res = await api.downloadModel(engine, id);
      stopModelPoll();
      patch({ modelBusyKey: '', modelProgress: { engine, id, state: 'done', bytesDone: res?.model?.sizeBytes || 0, totalBytes: res?.model?.sizeBytes || 0, percent: 100 } });
      notify('model_downloaded', `模型已下载并校验：${id}`, 'ok');
      await refreshModels({ silent: true });
      return res;
    } catch (err) {
      stopModelPoll();
      patch({ modelBusyKey: '', modelProgress: { engine, id, state: 'error', error: friendlyError(err) } });
      notify('model_download_failed', friendlyError(err), 'err');
      await refreshModels({ silent: true });
      return null;
    }
  }

  async function activateModel(engine, id) {
    if (!api.activateModel) return null;
    const key = `${engine}:${id}`;
    patch({ modelBusyKey: key });
    try {
      const res = await api.activateModel(engine, id);
      patch({ modelBusyKey: '', modelNotice: { kind: 'ok', text: `已切换并激活：${id}` } });
      notify('model_activated', `已切换并激活：${id}`, 'ok');
      const [settingsRes] = await Promise.all([api.getSettings(), refreshModels({ silent: true }), refreshStatus(), refreshVoices()]);
      if (settingsRes?.settings) {
        state = { ...state, settings: settingsRes.settings, form: settingsToForm(settingsRes.settings), backend: settingsRes.settings.backend };
        emit();
      }
      return res;
    } catch (err) {
      patch({ modelBusyKey: '', modelNotice: { kind: 'err', text: friendlyError(err) } });
      notify('model_activate_failed', friendlyError(err), 'err');
      return null;
    }
  }

  async function disableModel(engine, id) {
    if (!api.disableModel) return null;
    const key = `${engine}:${id}`;
    patch({ modelBusyKey: key });
    try {
      const res = await api.disableModel(engine, id);
      patch({ modelBusyKey: '', modelNotice: { kind: 'ok', text: `已停用：${id}` } });
      notify('model_disabled', `已停用：${id}`, 'ok');
      const [settingsRes] = await Promise.all([api.getSettings(), refreshModels({ silent: true }), refreshStatus(), refreshVoices()]);
      if (settingsRes?.settings) {
        state = { ...state, settings: settingsRes.settings, form: settingsToForm(settingsRes.settings) };
        emit();
      }
      return res;
    } catch (err) {
      patch({ modelBusyKey: '', modelNotice: { kind: 'err', text: friendlyError(err) } });
      notify('model_disable_failed', friendlyError(err), 'err');
      return null;
    }
  }

  function requestUninstallModel(engine, id) {
    patch({ confirmUninstall: { engine, id } });
  }

  function cancelUninstallModel() {
    patch({ confirmUninstall: null });
  }

  async function confirmUninstallModel() {
    const target = state.confirmUninstall;
    if (!target) return null;
    const { engine, id } = target;
    const key = `${engine}:${id}`;
    patch({ confirmUninstall: null, modelBusyKey: key });
    try {
      const res = await api.uninstallModel(engine, id);
      patch({ modelBusyKey: '', modelNotice: { kind: 'ok', text: `已卸载：${id}` } });
      notify('model_uninstalled', `已卸载：${id}`, 'ok');
      await Promise.all([refreshModels({ silent: true }), refreshStatus(), refreshVoices()]);
      return res;
    } catch (err) {
      patch({ modelBusyKey: '', modelNotice: { kind: 'err', text: friendlyError(err) } });
      notify('model_uninstall_failed', friendlyError(err), 'err');
      return null;
    }
  }

  async function releaseEngine(engine) {
    if (!api.releaseEngine) return null;
    const key = `${engine}:__release`;
    patch({ modelBusyKey: key });
    try {
      const res = await api.releaseEngine(engine);
      patch({ modelBusyKey: '', modelNotice: { kind: 'ok', text: `已释放 ${engineLabelText(engine)} 运行内存（结束 ${res?.killed ?? 0} 个进程）` } });
      notify('engine_released', `已释放运行内存（结束 ${res?.killed ?? 0} 个进程）`, 'ok');
      await Promise.all([refreshModels({ silent: true }), refreshStatus()]);
      return res;
    } catch (err) {
      patch({ modelBusyKey: '', modelNotice: { kind: 'err', text: friendlyError(err) } });
      notify('engine_release_failed', friendlyError(err), 'err');
      return null;
    }
  }

  function engineLabelText(engine) {
    return engine === 'kokoro' ? 'Kokoro ONNX' : (engine === 'piper' ? 'Piper' : (engine === 'edge-tts' ? 'Edge TTS' : engine));
  }

  function clearModelNotice() {
    patch({ modelNotice: null });
  }

  return {
    snapshot,
    init,
    navigate,
    setRouteProvider,
    refreshStatus,
    refreshVoices,
    loadLogs,
    setFormField,
    resetForm,
    saveSettings,
    fallbackMove,
    fallbackRemove,
    fallbackAdd,
    setCredentialInput,
    saveCredential,
    setText,
    setSpeed,
    setVoice,
    setBackend,
    synthesize,
    previewVoice,
    playAudio,
    stopAudio,
    clearCache,
    refreshModels,
    downloadModel,
    activateModel,
    disableModel,
    requestUninstallModel,
    cancelUninstallModel,
    confirmUninstallModel,
    releaseEngine,
    clearModelNotice,
    refreshBrowserVoices,
    setBrowserVoice,
    browserSpeak,
    stopBrowserSpeak,
    previewTextForVoice,
    parseRoute,
  };
}
