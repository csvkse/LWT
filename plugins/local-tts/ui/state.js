// Pure state/formatting helpers for the local-tts console UI.
// Kept free of DOM access so they can be unit-tested under Node.

export const BACKEND_LABELS = Object.freeze({
  piper: 'Piper 本地 CLI（默认，离线）',
  kokoro: 'Kokoro ONNX（原生本地，按需子进程）',
  'local-openai': '本机 OpenAI 兼容服务（Kokoro-FastAPI 等）',
  'edge-tts': 'Edge TTS（非官方在线，默认关闭）',
  'openai-compatible': '在线 OpenAI 兼容（付费，需显式开启）',
  azure: 'Azure Speech REST（付费，需显式开启）',
});

export const PROVIDER_LABELS = Object.freeze({
  openai: '在线 OpenAI 兼容 API Key',
  azure: 'Azure Speech Key',
  'local-openai': '本机 OpenAI 兼容服务 Key（可选）',
});

export const ENGINE_LABELS = Object.freeze({
  piper: 'Piper',
  kokoro: 'Kokoro ONNX',
});

export const MODEL_STATUS_LABELS = Object.freeze({
  installed: '已安装',
  not_installed: '未安装',
  partial: '部分文件缺失',
  corrupt: '校验失败',
  unverified: '手动模型（不可卸载）',
  error: '目录异常',
  disabled: '已停用',
});

export function backendLabel(id) {
  return BACKEND_LABELS[id] || id || '—';
}

export function providerLabel(id) {
  return PROVIDER_LABELS[id] || id || '—';
}

export function engineLabel(id) {
  return ENGINE_LABELS[id] || id || '—';
}

export function modelStatusLabel(status) {
  return MODEL_STATUS_LABELS[status] || status || '未知';
}

export function formatBytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return '0 B';
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatDuration(ms) {
  const v = Number(ms);
  if (!Number.isFinite(v) || v < 0) return '—';
  if (v < 1000) return `${Math.round(v)} ms`;
  return `${(v / 1000).toFixed(2)} s`;
}

export function formatDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function friendlyError(err) {
  if (!err) return '发生未知错误';
  const status = err.status;
  if (status === 401) return '会话已失效或未通过平台鉴权，请重新登录 LWT 后再试。';
  if (status === 403 && err.code === 'online_disabled') return err.message || '在线合成默认关闭，请先在配置中显式开启。';
  if (status === 403 && err.code === 'forbidden_caller') return '该操作仅允许平台管理员会话访问。';
  if (status === 403) return err.message || '请求被同源策略拦截，请从插件页面内操作。';
  if (status === 404) return err.message || '目标不存在或已被清理。';
  if (status === 413) return err.message || '文本超过长度上限。';
  if (status === 422) return err.message || '后端尚未配置完成。';
  if (status === 429) return err.message || '合成并发已达上限，请稍后再试。';
  if (status === 504) return err.message || '合成超时，请缩短文本或稍后重试。';
  if (status === 502) return err.message || '合成服务返回异常。';
  if (status >= 500) return `服务暂时不可用：${err.message || '请稍后重试'}`;
  return err.message || `请求失败（HTTP ${status || '未知'}）`;
}

/** Build the PUT /api/settings payload from form fields. */
export function formToSettingsPayload(form) {
  const num = (v) => (v === '' || v === null || v === undefined ? undefined : Number(v));
  return {
    backend: form.backend,
    onlineEnabled: Boolean(form.onlineEnabled),
    fallbackEnabled: form.fallbackEnabled === undefined ? true : Boolean(form.fallbackEnabled),
    fallbackOrder: Array.isArray(form.fallbackOrder) ? form.fallbackOrder.slice() : undefined,
    maxChars: num(form.maxChars),
    timeoutSec: num(form.timeoutSec),
    maxConcurrency: num(form.maxConcurrency),
    cacheMaxMB: num(form.cacheMaxMB),
    maxDurationSec: num(form.maxDurationSec),
    defaultSpeed: num(form.defaultSpeed),
    piper: {
      binary: form.piperBinary,
      modelDir: form.piperModelDir,
      defaultVoice: form.piperDefaultVoice,
      speakerId: num(form.piperSpeakerId),
    },
    kokoro: {
      python: form.kokoroPython,
      modelDir: form.kokoroModelDir,
      modelId: form.kokoroModelId,
      modelFile: form.kokoroModelFile,
      voicesFile: form.kokoroVoicesFile,
      defaultVoice: form.kokoroDefaultVoice,
    },
    localOpenAI: {
      baseUrl: form.localOpenAIBaseUrl,
      model: form.localOpenAIModel,
      defaultVoice: form.localOpenAIDefaultVoice,
    },
    edgeTTS: {
      binary: form.edgeBinary,
      ffmpeg: form.edgeFFmpeg,
      defaultVoice: form.edgeDefaultVoice,
      enabled: Boolean(form.edgeEnabled),
      allowFallback: Boolean(form.edgeAllowFallback),
    },
    onlineOpenAI: {
      baseUrl: form.onlineOpenAIBaseUrl,
      model: form.onlineOpenAIModel,
      defaultVoice: form.onlineOpenAIDefaultVoice,
    },
    azure: {
      region: form.azureRegion,
      endpoint: form.azureEndpoint,
      defaultVoice: form.azureDefaultVoice,
    },
  };
}

/** Convert settings response into editable form strings. */
export function settingsToForm(settings) {
  const s = settings || {};
  const piper = s.piper || {};
  const kokoro = s.kokoro || {};
  const local = s.localOpenAI || {};
  const edge = s.edgeTTS || {};
  const online = s.onlineOpenAI || {};
  const azure = s.azure || {};
  return {
    backend: s.backend || 'piper',
    onlineEnabled: Boolean(s.onlineEnabled),
    fallbackEnabled: s.fallbackEnabled === undefined ? true : Boolean(s.fallbackEnabled),
    fallbackOrder: Array.isArray(s.fallbackOrder) ? s.fallbackOrder.slice() : ['piper', 'kokoro', 'local-openai'],
    maxChars: String(s.maxChars ?? 1200),
    timeoutSec: String(s.timeoutSec ?? 20),
    maxConcurrency: String(s.maxConcurrency ?? 2),
    cacheMaxMB: String(s.cacheMaxMB ?? 64),
    maxDurationSec: String(s.maxDurationSec ?? 60),
    defaultSpeed: String(s.defaultSpeed ?? 1),
    piperBinary: piper.binary || 'piper',
    piperModelDir: piper.modelDir || '',
    piperDefaultVoice: piper.defaultVoice || '',
    piperSpeakerId: String(piper.speakerId ?? -1),
    kokoroPython: kokoro.python || 'python3',
    kokoroModelDir: kokoro.modelDir || '',
    kokoroModelId: kokoro.modelId || '',
    kokoroModelFile: kokoro.modelFile || 'kokoro-v1.0.onnx',
    kokoroVoicesFile: kokoro.voicesFile || 'voices-v1.0.bin',
    kokoroDefaultVoice: kokoro.defaultVoice || 'af_heart',
    localOpenAIBaseUrl: local.baseUrl || '',
    localOpenAIModel: local.model || '',
    localOpenAIDefaultVoice: local.defaultVoice || '',
    edgeBinary: edge.binary || 'edge-tts',
    edgeFFmpeg: edge.ffmpeg || 'ffmpeg',
    edgeDefaultVoice: edge.defaultVoice || 'en-US-JennyNeural',
    edgeEnabled: Boolean(edge.enabled),
    edgeAllowFallback: Boolean(edge.allowFallback),
    onlineOpenAIBaseUrl: online.baseUrl || '',
    onlineOpenAIModel: online.model || '',
    onlineOpenAIDefaultVoice: online.defaultVoice || '',
    azureRegion: azure.region || '',
    azureEndpoint: azure.endpoint || '',
    azureDefaultVoice: azure.defaultVoice || '',
  };
}

/** Client-side validation mirroring server rules; returns error strings. */
export function validateSettingsForm(form, limits = {}) {
  const errors = [];
  const l = limits || {};
  const range = (name, label, value, bounds) => {
    const n = Number(value);
    const [min, max] = bounds || l[name] || [];
    if (!Number.isFinite(n) || (min !== undefined && n < min) || (max !== undefined && n > max)) {
      errors.push(`${label}需为 ${min ?? '?'}-${max ?? '?'} 的数字`);
    }
  };
  range('maxChars', '文本长度上限', form.maxChars);
  range('timeoutSec', '单次超时', form.timeoutSec);
  range('maxConcurrency', '最大并发', form.maxConcurrency);
  range('cacheMaxMB', '缓存上限', form.cacheMaxMB);
  range('maxDurationSec', '音频时长上限', form.maxDurationSec);
  range('defaultSpeed', '默认语速', form.defaultSpeed);
  if (form.backend === 'openai-compatible' || form.backend === 'azure') {
    if (!form.onlineEnabled) errors.push('选择在线后端前必须显式开启“允许在线合成”');
  }
  if (form.backend === 'edge-tts') {
    if (!form.onlineEnabled) errors.push('Edge TTS 属于在线服务，必须显式开启“允许在线合成”');
    if (!form.edgeEnabled) errors.push('选择 Edge TTS 前必须显式启用 Edge TTS');
  }
  if (form.edgeEnabled && !form.onlineEnabled) {
    errors.push('启用 Edge TTS 前必须显式开启“允许在线合成”');
  }
  if (form.edgeAllowFallback && !form.edgeEnabled) {
    errors.push('授权 Edge TTS 参与自动降级前必须显式启用 Edge TTS');
  }
  if (form.backend === 'azure' && !String(form.azureRegion || '').trim() && !String(form.azureEndpoint || '').trim()) {
    errors.push('Azure 后端需要填写区域（region）或完整端点');
  }
  if (Array.isArray(form.fallbackOrder)) {
    const seen = new Set();
    for (const b of form.fallbackOrder) {
      if (seen.has(b)) errors.push(`自动降级列表包含重复后端：${b}`);
      seen.add(b);
      if ((b === 'openai-compatible' || b === 'azure') && !form.onlineEnabled) {
        errors.push('自动降级列表包含在线后端但未启用在线合成');
      }
      if (b === 'edge-tts' && (!form.onlineEnabled || !form.edgeEnabled || !form.edgeAllowFallback)) {
        errors.push('自动降级列表包含 Edge TTS 但未显式启用并授权参与回退');
      }
    }
  }
  const commandWhitelist = {
    piperBinary: ['piper'],
    kokoroPython: ['python3', 'python'],
    edgeBinary: ['edge-tts'],
    edgeFFmpeg: ['ffmpeg'],
  };
  for (const [name, value, label] of [
    ['piperBinary', form.piperBinary, 'Piper 可执行文件'],
    ['kokoroPython', form.kokoroPython, 'Kokoro Python'],
    ['edgeBinary', form.edgeBinary, 'edge-tts 命令'],
    ['edgeFFmpeg', form.edgeFFmpeg, 'ffmpeg 命令'],
  ]) {
    const v = String(value || '').trim();
    if (!v) continue;
    if (/[\\/]/.test(v) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(v)) {
      errors.push(`${label}仅允许命令名（如 ${v.split(/[\\/]/).pop() || 'cmd'}），禁止任意路径`);
    } else if (!commandWhitelist[name].includes(v)) {
      errors.push(`${label}仅允许固定白名单命令名（${commandWhitelist[name].join(' / ')}），不能填写其它 PATH 命令`);
    }
  }
  return errors;
}

/** Validate synthesis/preview input before calling the API. */
export function validateSynthInput({ text, maxChars, speed }) {
  const t = String(text || '').trim();
  if (!t) return '请输入要合成的文本';
  if (maxChars && [...t].length > maxChars) return `文本长度 ${[...t].length} 超过上限 ${maxChars} 字符`;
  const sp = Number(speed);
  if (!Number.isFinite(sp) || sp < 0.5 || sp > 2.0) return '语速需在 0.5-2.0 之间';
  return '';
}

export function voiceLabel(v) {
  if (!v) return '—';
  return v.label ? `${v.label}${v.lang ? ` · ${v.lang}` : ''}` : v.id;
}

export function isZhVoice(v) {
  const lang = String(v?.lang || '').toLowerCase();
  const id = String(v?.id || '').toLowerCase();
  return lang.startsWith('zh') || id.startsWith('zh') || id.includes('xiaoxiao') || id.includes('yunxi') || id.startsWith('zf_') || id.startsWith('zm_');
}

/** Pick a preview sample sentence based on the voice language. */
export function previewTextForVoice(voice, samples = {}) {
  const en = samples.en || 'Hello! This is a voice preview.';
  const zh = samples.zh || '你好！这是音色试听。';
  return isZhVoice(voice) ? zh : en;
}

/** Move an item in a fallback order list; returns a new array. */
export function moveOrderItem(order, index, delta) {
  const arr = Array.isArray(order) ? order.slice() : [];
  const target = index + delta;
  if (index < 0 || index >= arr.length || target < 0 || target >= arr.length) return arr;
  [arr[index], arr[target]] = [arr[target], arr[index]];
  return arr;
}

/** Remove an item from a fallback order list; returns a new array. */
export function removeOrderItem(order, id) {
  return (Array.isArray(order) ? order : []).filter((b) => b !== id);
}

/** Append a backend to the fallback order if not present; returns a new array. */
export function addOrderItem(order, id) {
  const arr = Array.isArray(order) ? order.slice() : [];
  if (!id || arr.includes(id)) return arr;
  return [...arr, id];
}

/** Whether a backend may be added to the fallback order under current consent. */
export function canUseAsFallback(id, form) {
  if (!id) return false;
  if (id === 'openai-compatible' || id === 'azure') return false; // paid/online never implicit
  if (id === 'edge-tts') return Boolean(form.onlineEnabled && form.edgeEnabled && form.edgeAllowFallback);
  return true;
}
