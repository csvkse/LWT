// Pure state/formatting helpers for the daily-english console UI.
// Kept free of DOM access so they can be unit-tested under Node.

export function pad2(n) {
  return String(n).padStart(2, '0');
}

/** Format a Date as YYYY-MM-DD in local time. */
export function localDateString(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** Format ratio (0..1) as a percentage with two decimals. */
export function formatRatio(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return `${(n * 100).toFixed(2)}%`;
}

export function formatPercent(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return `${n.toFixed(1)}%`;
}

export function formatBytesLike() {
  return '';
}

export function formatDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return `${localDateString(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatDateCN(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return String(date || '');
  const [y, m, d] = date.split('-');
  return `${y} 年 ${Number(m)} 月 ${Number(d)} 日`;
}

export function levelLabel(level) {
  if (level === 'A2') return 'A2 · 基础';
  if (level === 'B1') return 'B1 · 进阶';
  return String(level || '—');
}

export const TOPIC_LABELS = Object.freeze({
  'daily-life': '日常生活',
  school: '校园学习',
  work: '职场工作',
  health: '健康生活',
  travel: '旅行出行',
  environment: '环境自然',
  technology: '科技数码',
  community: '社区邻里',
});

export function topicLabel(topic) {
  return TOPIC_LABELS[topic] || topic || '综合';
}

export function typeLabel(type) {
  switch (type) {
    case 'listening_mcq': return '听力单选';
    case 'cloze': return '完形填空';
    case 'reading_mcq': return '阅读理解（单选）';
    case 'reading_short': return '阅读理解（简答）';
    default: return type || '题目';
  }
}

export function statusLabel(status) {
  switch (status) {
    case 'generating': return '生成中';
    case 'pending': return '等待中';
    case 'ready': return '已完成';
    case 'failed': return '生成失败';
    default: return status || '未知';
  }
}

export function sourceLabel(source) {
  if (source === 'llm') return 'AI 生成';
  if (source === 'template') return '模板降级';
  return source || '—';
}

/** Pick a friendly Chinese message for an API error. */
export function friendlyError(err) {
  if (!err) return '发生未知错误';
  const status = err.status;
  if (status === 401) return '会话已失效或未通过平台鉴权，请重新登录 LWT 后再试。';
  if (status === 403) return '写请求被同源策略拦截，请从插件页面内操作。';
  if (status === 409 && err.payload && err.payload.busy) return '已有生成任务正在进行，请稍候片刻。';
  if (status === 409) return err.message || '当前状态冲突，请刷新后重试。';
  if (status === 422) return err.message || '尚未配置模型端点或凭据。';
  if (status === 429) return '请求过于频繁，请稍后再试。';
  if (status >= 500) return `服务暂时不可用：${err.message || '请稍后重试'}`;
  return err.message || `请求失败（HTTP ${status || '未知'}）`;
}

/** Parse words typed into a textarea (comma/space/newline separated). */
export function parseWordList(text) {
  const seen = new Set();
  const out = [];
  for (const raw of String(text || '').split(/[\s,，;；]+/)) {
    const w = raw.trim().toLowerCase();
    if (!w || seen.has(w)) continue;
    seen.add(w);
    out.push(w);
  }
  return out;
}

/** Format a word list for the textarea. */
export function formatWordList(list) {
  return Array.isArray(list) ? list.join('\n') : '';
}

/**
 * Build the submission payload for the current attempt.
 * - MCQ answers are stored as displayed option letters (A/B/C/D)
 * - cloze answers as { b1: 'word', ... }
 * - short answers as trimmed strings
 */
export function buildAnswerPayload(questions, answers) {
  const out = {};
  for (const q of Array.isArray(questions) ? questions : []) {
    const v = answers ? answers[q.id] : undefined;
    if (q.type === 'listening_mcq' || q.type === 'reading_mcq') {
      if (typeof v === 'string' && /^[A-Z]$/.test(v)) out[q.id] = v;
    } else if (q.type === 'cloze') {
      const obj = {};
      let any = false;
      for (const b of q.blanks || []) {
        const raw = v && typeof v === 'object' ? v[b.id] : '';
        if (typeof raw === 'string' && raw.trim() !== '') {
          obj[b.id] = raw.trim();
          any = true;
        }
      }
      if (any) out[q.id] = obj;
    } else if (q.type === 'reading_short') {
      if (typeof v === 'string' && v.trim() !== '') out[q.id] = v.trim();
    }
  }
  return out;
}

/**
 * Compute completion info.
 * - answered: questions with a non-empty answer.
 * - counted: answered questions that count toward completion/score. For new
 *   attempts (playbackKnown=true) a listening question only counts when the
 *   server-persisted playback state says it actually played; filled answers
 *   without successful playback do NOT count.
 * - listeningUntested=true means no usable voice/audio; reported separately
 *   and never converted into a full score.
 */
export function summarizeCompletion(questions, answers, { listeningUntested = false, playback = {}, playbackKnown = false } = {}) {
  const qs = Array.isArray(questions) ? questions : [];
  let answered = 0;
  let counted = 0;
  let listeningTotal = 0;
  let listeningAnswered = 0;
  let listeningPlayed = 0;
  let excludedListening = 0;
  for (const q of qs) {
    const isAnswered = checkAnswered(q, answers);
    if (isAnswered) answered++;
    if (q.type === 'listening_mcq') {
      listeningTotal++;
      if (isAnswered) listeningAnswered++;
      const ps = playback ? playback[q.id] : null;
      const played = Boolean(ps && ps.played);
      if (played) listeningPlayed++;
      if (playbackKnown) {
        if (isAnswered && played) counted++;
        if (!played) excludedListening++;
      } else if (isAnswered) {
        counted++;
      }
      continue;
    }
    if (isAnswered) counted++;
  }
  return {
    answered,
    counted,
    total: qs.length,
    completionPercent: qs.length > 0 ? Math.round((counted / qs.length) * 1000) / 10 : 0,
    listeningTotal,
    listeningAnswered,
    listeningPlayed,
    excludedListening,
    playbackKnown: Boolean(playbackKnown),
    listeningUntested: Boolean(listeningUntested),
    allAnswered: qs.length > 0 && answered === qs.length,
  };
}

export function checkAnswered(q, answers) {
  const v = answers ? answers[q.id] : undefined;
  if (q.type === 'listening_mcq' || q.type === 'reading_mcq') {
    return typeof v === 'string' && /^[A-Z]$/.test(v);
  }
  if (q.type === 'cloze') {
    if (!v || typeof v !== 'object') return false;
    return (q.blanks || []).some((b) => typeof v[b.id] === 'string' && v[b.id].trim() !== '');
  }
  if (q.type === 'reading_short') {
    return typeof v === 'string' && v.trim() !== '';
  }
  return false;
}

/**
 * Split a cloze question text into text / blank segments for rendering.
 * Blank markers are 3+ underscores.
 */
export function splitClozeText(text) {
  const parts = [];
  const re = /_{3,}/g;
  let last = 0;
  let m;
  const str = String(text || '');
  while ((m = re.exec(str)) !== null) {
    if (m.index > last) parts.push({ kind: 'text', text: str.slice(last, m.index) });
    parts.push({ kind: 'blank' });
    last = m.index + m[0].length;
  }
  if (last < str.length) parts.push({ kind: 'text', text: str.slice(last) });
  return parts;
}

/**
 * Summarize attempt result for display. Listening questions are split out and
 * marked untested when the device had no local voice; they are excluded from
 * the "tested" completion display but still appear with their server result.
 */
export function summarizeResult(result, questions, { listeningUntested = false } = {}) {
  if (!result) return null;
  const items = Array.isArray(result.items) ? result.items : [];
  const qById = new Map((Array.isArray(questions) ? questions : []).map((q) => [q.id, q]));
  let listeningCount = 0;
  let listeningEarned = 0;
  let listeningExcluded = 0;
  let testedMax = 0;
  let testedEarned = 0;
  for (const it of items) {
    const q = qById.get(it.qid);
    const isListening = it.type === 'listening_mcq' || (q && q.type === 'listening_mcq');
    if (isListening) {
      listeningCount++;
      listeningEarned += Number(it.earned) || 0;
      if (it.counted === false) listeningExcluded++;
    } else {
      testedMax += Number(it.maxScore) || 0;
      testedEarned += Number(it.earned) || 0;
    }
  }
  const known = result.playbackKnown === true;
  const excluded = Number(result.excludedListening) || listeningExcluded;
  const untested = Boolean(listeningUntested) && listeningCount > 0;
  const totalQuestions = Number(result.totalQuestions) || items.length;
  const countedQuestions = Number(result.countedQuestions) || items.length;
  const completionPercent = result.completionPercent !== undefined
    ? Number(result.completionPercent)
    : (totalQuestions > 0 ? Math.round((countedQuestions / totalQuestions) * 1000) / 10 : 0);
  return {
    earned: result.earned,
    maxScore: result.maxScore,
    percent: result.percent,
    needsReview: Boolean(result.needsReview),
    listeningCount,
    listeningEarned,
    listeningExcluded: excluded,
    listeningUntested: untested,
    playbackKnown: known,
    totalQuestions,
    countedQuestions,
    completionPercent,
    testedMax,
    testedEarned,
    testedPercent: testedMax > 0 ? Math.round((testedEarned / testedMax) * 1000) / 10 : 0,
  };
}

/** Short label for a listening playback state (truthful, never fabricated). */
export function playbackLabel(ps, playbackKnown) {
  if (!playbackKnown) return '播放状态未知';
  if (!ps) return '未播放';
  if (ps.played) return '已播放';
  if (ps.status === 'failed') return ps.reason ? `播放失败（${ps.reason}）` : '播放失败';
  if (ps.status === 'playing') return '播放中';
  return '未播放';
}

/** Completion badge text for a graded result: e.g. "6/6 完成度 75%". */
export function completionLabel(summary) {
  if (!summary) return '';
  if (!summary.playbackKnown) return '完成度未知（旧记录）';
  return `${summary.countedQuestions}/${summary.totalQuestions} 完成度 ${formatPercent(summary.completionPercent)}`;
}

/** Insert / update an answer and return a new answers object. */
export function setAnswer(answers, qid, value) {
  return { ...(answers || {}), [qid]: value };
}

export function setClozeAnswer(answers, qid, blankId, value) {
  const cur = (answers && answers[qid]) || {};
  return { ...(answers || {}), [qid]: { ...cur, [blankId]: value } };
}

/** Default editable settings form model from a GET /api/settings payload. */
export function settingsToForm(payload) {
  const s = payload && payload.settings ? payload.settings : payload || {};
  const plan = s.plan || {};
  const lex = s.lex || {};
  const ep = s.endpoint || {};
  return {
    planEnabled: Boolean(plan.enabled),
    planTime: plan.time || '07:30',
    planTimezone: plan.timezone || 'UTC',
    planLevel: plan.level || s.level || 'A2',
    planCatchUp: plan.catchUp !== false,
    preset: lex.preset || 'standard',
    newRatioMaxA2: Number(lex.newRatioMaxA2 ?? 0.08),
    newRatioMaxB1: Number(lex.newRatioMaxB1 ?? 0.12),
    knownWordsText: formatWordList(lex.knownWords),
    targetWordsText: formatWordList(lex.targetWords),
    baseUrl: ep.base_url || '',
    chatModel: ep.chat_model || '',
    timeoutSec: Number(ep.timeout_sec || 45),
    maxRetries: Number(ep.max_retries ?? 1),
    ttsMode: ep.tts_mode || 'auto',
    ttsVoice: ep.tts_voice || '',
    ttsSpeed: Number(ep.tts_speed || 1),
  };
}

/** Convert the form model into a PUT /api/settings payload. */
export function formToSettingsPayload(form) {
  const ratio = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };
  return {
    plan: {
      enabled: Boolean(form.planEnabled),
      time: String(form.planTime || '').trim(),
      timezone: String(form.planTimezone || '').trim(),
      level: form.planLevel === 'B1' ? 'B1' : 'A2',
      catchUp: Boolean(form.planCatchUp),
    },
    lex: {
      preset: form.preset === 'practical' ? 'practical' : 'standard',
      newRatioMaxA2: ratio(form.newRatioMaxA2),
      newRatioMaxB1: ratio(form.newRatioMaxB1),
      knownWords: parseWordList(form.knownWordsText),
      targetWords: parseWordList(form.targetWordsText),
    },
    endpoint: {
      base_url: String(form.baseUrl || '').trim(),
      chat_model: String(form.chatModel || '').trim(),
      timeout_sec: Math.round(Number(form.timeoutSec) || 45),
      max_retries: Math.max(0, Math.min(2, Math.round(Number(form.maxRetries) || 0))),
      tts_mode: ['auto', 'local-tts', 'browser-speech'].includes(form.ttsMode) ? form.ttsMode : 'auto',
      tts_voice: String(form.ttsVoice || '').trim(),
      tts_speed: Number.isFinite(Number(form.ttsSpeed)) ? Number(form.ttsSpeed) : 1,
    },
  };
}

/** Client-side validation mirroring the server (fast feedback before PUT). */
export function validateSettingsForm(form) {
  const errors = [];
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(form.planTime || '').trim())) {
    errors.push('计划时间必须为 HH:MM（24 小时制）');
  }
  if (!String(form.planTimezone || '').trim()) errors.push('时区不能为空');
  for (const [label, v] of [['A2 生词上限', form.newRatioMaxA2], ['B1 生词上限', form.newRatioMaxB1]]) {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > 0.3) errors.push(`${label}必须在 0 到 0.30 之间（即 0%–30%）`);
  }
  const base = String(form.baseUrl || '').trim();
  if (base) {
    if (/[?#]/.test(base)) errors.push('base_url 不能携带查询参数或片段');
    try {
      const u = new URL(base);
      const isHttps = u.protocol === 'https:';
      // Mirror the server: only https, plus the exact co-located ai-gateway base.
      const isLocalGateway = u.protocol === 'http:'
        && u.host === '127.0.0.1:18096'
        && (u.pathname === '/v1' || u.pathname === '/v1/')
        && !u.username && !u.password && !u.search && !u.hash
        && !/%/.test(base);
      if (!isHttps && !isLocalGateway) {
        errors.push('base_url 必须为 https 地址（仅额外允许本机 ai-gateway 固定地址 http://127.0.0.1:18096/v1），且不含账号、查询参数或片段');
      }
      if (!isHttps && /^https:/i.test(base) === false && !/^http:\/\//i.test(base)) {
        errors.push('base_url 协议不受支持');
      }
      if (u.username || u.password) errors.push('base_url 不能包含用户名或密码');
    } catch { errors.push('base_url 无法解析'); }
  }
  if (!String(form.chatModel || '').trim()) errors.push('模型名称不能为空');
  const t = Number(form.timeoutSec);
  if (!Number.isFinite(t) || t < 5 || t > 45) errors.push('单次超时必须在 5 到 45 秒之间');
  const r = Number(form.maxRetries);
  if (!Number.isFinite(r) || r < 0 || r > 2) errors.push('重试次数必须在 0 到 2 之间');
  if (form.ttsMode !== undefined && !['auto', 'local-tts', 'browser-speech'].includes(form.ttsMode)) errors.push('语音合成方式无效');
  if (form.ttsVoice !== undefined && !/^[A-Za-z0-9._-]{0,64}$/.test(String(form.ttsVoice || '').trim())) errors.push('local-tts 音色名称仅支持字母、数字、点、下划线和连字符');
  if (form.ttsSpeed !== undefined) {
    const sp = Number(form.ttsSpeed);
    if (!Number.isFinite(sp) || sp < 0.5 || sp > 2) errors.push('合成语速必须在 0.5 到 2.0 之间');
  }
  return errors;
}
