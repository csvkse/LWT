// DOM layer for the daily-english console. All dynamic content is rendered
// through createElement + textContent (never raw HTML injection), so model-provided
// text cannot inject markup.

import { createApi, parseRoute, resolveApiBase, resolveUiBase } from './api.js';
import { createController } from './controller.js';
import { initSelectionSpeak } from './selection-speak.js';
import {
  formatDateCN,
  formatDateTime,
  formatPercent,
  formatRatio,
  friendlyError,
  levelLabel,
  sourceLabel,
  splitClozeText,
  statusLabel,
  summarizeCompletion,
  summarizeResult,
  completionLabel,
  playbackLabel,
  topicLabel,
  typeLabel,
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

const apiBase = resolveApiBase(location.pathname);
const uiBase = resolveUiBase(location.pathname);
const api = createApi({ base: apiBase });

const root = document.getElementById('app');
const mainEl = document.getElementById('main');
const toastEl = document.getElementById('toast');

let lastSnapshot = null;
const liveRefs = {};

const ctl = createController({
  api,
  onChange: (snap) => {
    lastSnapshot = snap;
    render(snap);
  },
});

// --- routing ----------------------------------------------------------------
function currentRoute() {
  return parseRoute(location.hash);
}
ctl.setRouteProvider(currentRoute);

function syncHashFor(name, extra) {
  const route = name === 'day' ? `day/${extra}` : name;
  const target = `#/${route}`;
  if (location.hash !== target) location.hash = target;
}

window.addEventListener('hashchange', () => {
  ctl.navigate(currentRoute());
});

// --- rendering ----------------------------------------------------------------
function render(snap) {
  if (!snap) return;
  const activeNav = snap.view === 'settings' ? 'settings' : (snap.view === 'history' ? 'history' : 'today');
  document.querySelectorAll('.tab[data-nav]').forEach((a) => {
    const on = a.dataset.nav === activeNav;
    a.classList.toggle('active', on);
    if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  renderToast(snap.toast);
  const frag = document.createDocumentFragment();
  if (snap.loading && !snap.booted) {
    frag.appendChild(h('p', { class: 'booting' }, '正在加载每日英语…'));
  } else if (snap.bootError) {
    frag.appendChild(h('div', { class: 'alert err', role: 'alert' },
      h('div', { class: 'alert-body' },
        h('div', { class: 'alert-title' }, '无法加载插件数据'),
        h('div', { class: 'alert-meta' }, snap.bootError),
      ),
      h('button', { class: 'btn small', type: 'button', onClick: () => ctl.init() }, '重试'),
    ));
  } else if (snap.view === 'settings') {
    frag.appendChild(renderSettings(snap));
  } else if (snap.view === 'history') {
    frag.appendChild(renderHistory(snap));
  } else if (snap.view === 'day' && snap.dayView && snap.dayView.day) {
    frag.appendChild(renderDayView(snap));
  } else {
    frag.appendChild(renderToday(snap));
  }
  mainEl.replaceChildren(frag);
}

function renderToast(toast) {
  if (!toast) {
    toastEl.hidden = true;
    toastEl.textContent = '';
    toastEl.className = 'toast';
    return;
  }
  toastEl.hidden = false;
  toastEl.textContent = toast.message;
  toastEl.className = `toast ${toast.kind === 'error' ? 'err' : (toast.kind === 'success' ? 'success' : '')}`.trim();
}

// --- Today ---------------------------------------------------------------------
function renderToday(snap) {
  const wrap = document.createDocumentFragment();
  const today = snap.today;
  const s = snap.settingsPayload && snap.settingsPayload.settings ? snap.settingsPayload.settings : null;
  const credentialOk = s && s.credential && s.credential.hasKey;
  const endpointOk = s && s.endpoint && s.endpoint.base_url;
  const sched = snap.settingsPayload && snap.settingsPayload.scheduler ? snap.settingsPayload.scheduler : null;

  if (!credentialOk || !endpointOk) {
    wrap.appendChild(h('div', { class: 'alert warn', role: 'status' },
      h('div', { class: 'alert-body' },
        h('div', { class: 'alert-title' }, '尚未配置模型端点或凭据'),
        h('div', { class: 'alert-meta' }, '未配置时点击生成会记录为失败且不会生成空白内容；可先前往设置填写 https 端点（或本机 ai-gateway 固定地址）与 API Key。'),
      ),
      h('a', { class: 'btn small', href: `${uiBase}#/settings` }, '前往设置'),
    ));
  }
  if (sched && sched.enabled) {
    wrap.appendChild(h('div', { class: 'alert', role: 'status' },
      h('div', { class: 'alert-body' },
        h('div', { class: 'alert-title' }, '每日定时已启用'),
        h('div', { class: 'alert-meta' }, `按 ${sched.timezone} ${sched.time} 自动生成 · 下次计划：${sched.next_run_at ? formatDateTime(sched.next_run_at) : '—'}${sched.running ? '' : '（调度器未运行）'}`),
      ),
    ));
  }

  const genCard = h('section', { class: 'card', 'aria-labelledby': 'gen-title' },
    h('div', { class: 'card-head' },
      h('div', null,
        h('h2', { id: 'gen-title' }, '今日学习'),
        h('p', { class: 'card-sub' }, `${formatDateCN(today)} · 每天一篇英语短文与练习`),
      ),
      s ? badge(levelLabel(s.plan && s.plan.level), 'accent') : null,
    ),
    h('div', { class: 'field-grid' },
      h('div', { class: 'field' },
        h('label', { for: 'gen-level' }, '难度'),
        h('select', { id: 'gen-level', value: snap.genLevel || (s && s.plan && s.plan.level) || 'A2', onChange: (e) => ctl.setGenLevel(e.target.value) },
          h('option', { value: '', selected: !snap.genLevel }, '跟随计划默认'),
          h('option', { value: 'A2', selected: snap.genLevel === 'A2' }, 'A2 · 基础（60–100 词）'),
          h('option', { value: 'B1', selected: snap.genLevel === 'B1' }, 'B1 · 进阶（100–160 词）'),
        ),
      ),
      h('div', { class: 'field' },
        h('label', { for: 'gen-topic' }, '主题'),
        h('select', { id: 'gen-topic', value: snap.genTopic, onChange: (e) => ctl.setGenTopic(e.target.value) },
          h('option', { value: '', selected: !snap.genTopic }, '自动选择（避开近 7 天）'),
          (snap.meta && snap.meta.topics ? snap.meta.topics : []).map((t) =>
            h('option', { value: t, selected: snap.genTopic === t }, topicLabel(t))),
        ),
      ),
    ),
    h('div', { class: 'actions', style: 'margin-top:12px' },
      h('button', {
        class: 'btn primary', type: 'button', id: 'generate-btn',
        disabled: snap.generating,
        onClick: () => ctl.generate({ date: today }),
      }, snap.generating ? h('span', { class: 'spinner', 'aria-hidden': 'true' }) : null, snap.generating ? '正在生成…' : '生成今日短文'),
      h('a', { class: 'btn', href: `${uiBase}#/history` }, '查看历史存档'),
    ),
    snap.generating ? h('p', { class: 'muted', role: 'status', style: 'margin:10px 0 0' }, '后台正在请求模型生成短文与题目，完成后会自动打开。可停留本页等待。') : null,
    snap.error ? h('div', { class: 'alert err', role: 'alert', style: 'margin-top:10px' }, h('div', { class: 'alert-body' }, snap.error)) : null,
  );
  wrap.appendChild(genCard);

  const recent = snap.days.filter((d) => !d.deleted).slice(0, 5);
  wrap.appendChild(h('section', { class: 'card', 'aria-labelledby': 'recent-title' },
    h('div', { class: 'card-head' }, h('h2', { id: 'recent-title' }, '最近存档')),
    recent.length === 0
      ? emptyState('🗂️', '还没有学习记录', '点击“生成今日短文”开始第一篇。')
      : h('ul', { class: 'attempt-list' },
          recent.map((d) => h('li', { class: 'attempt-item' },
            h('div', null,
              h('a', { class: 'btn small ghost', href: `${uiBase}#/day/${d.date}` }, d.date),
              ' ',
              h('span', null, d.title || '（无标题）'),
            ),
            h('div', { class: 'actions' },
              badge(statusLabel(d.status), d.status === 'ready' ? 'ok' : (d.status === 'failed' ? 'err' : 'warn')),
              badge(`生词 ${formatRatio(d.newTokenRatio)}`),
              d.attempt ? badge(`最高 ${formatPercent(d.attempt.best)}`, 'accent') : badge('未测', ''),
            ),
          ))),
  ));
  return wrap;
}

// --- Day / exercise view -----------------------------------------------------------
function renderDayView(snap) {
  const wrap = document.createDocumentFragment();
  const view = snap.dayView;
  const day = view.day;
  const untested = Boolean(snap.listeningUntested[day.date]);
  const warnings = (day.quality && day.quality.warnings) || [];

  wrap.appendChild(h('div', { class: 'actions' },
    h('a', { class: 'btn small ghost', href: `${uiBase}#/today` }, '← 返回今日'),
    h('a', { class: 'btn small ghost', href: `${uiBase}#/history` }, '历史存档'),
  ));

  const headCard = h('section', { class: 'card', 'aria-labelledby': 'day-title' },
    h('div', { class: 'card-head' },
      h('div', null,
        h('h2', { id: 'day-title' }, day.title || '英语短文'),
        h('p', { class: 'card-sub' }, `${formatDateCN(day.date)} · ${levelLabel(day.level)} · ${topicLabel(day.topic)} · ${sourceLabel(day.generatedBy && day.generatedBy.source)}`),
      ),
      h('div', { class: 'actions' },
        badge(`生词比例 ${formatRatio(day.lex && day.lex.newRatio)}`),
        day.generatedBy && day.generatedBy.source === 'template' ? badge('模板降级', 'warn') : null,
        warnings.includes('new_ratio_exceeds') ? badge('生词超出上限', 'warn') : null,
      ),
    ),
    warnings.includes('template_fallback')
      ? h('div', { class: 'alert warn', role: 'status', style: 'margin-bottom:10px' },
          h('div', { class: 'alert-body' },
            h('div', { class: 'alert-title' }, '模型不可用，已使用内置模板短文'),
            h('div', { class: 'alert-meta' }, `原因：${(day.generatedBy && day.generatedBy.fallbackReason) || '请求失败'}。题目与判分仍可正常使用；稍后可重新生成该日期。`),
          ))
      : null,
    warnings.includes('new_ratio_exceeds')
      ? h('div', { class: 'alert warn', role: 'status', style: 'margin-bottom:10px' },
          h('div', { class: 'alert-body' }, '服务端计算生词比例超过本级别上限（已保留当日内容，仅作提示）。'))
      : null,
    h('div', { class: 'card-head', style: 'margin-bottom:6px' },
      h('h3', null, '短文'),
      h('div', { class: 'actions' },
        h('button', { class: 'btn small', type: 'button', id: 'speak-passage-btn', onClick: () => ctl.playPassage() }, '🔊 播放短文'),
        h('button', { class: 'btn small ghost', type: 'button', id: 'replay-audio-btn', onClick: () => ctl.replayAudio() }, '↻ 倍速重播'),
        h('select', {
          id: 'audio-rate', class: 'rate-select', value: String(snap.audio && snap.audio.rate ? snap.audio.rate : 1),
          'aria-label': '播放倍速',
          onChange: (e) => ctl.setAudioRate(e.target.value),
        }, [0.75, 1, 1.25, 1.5].map((r) => h('option', { value: String(r), selected: Number(snap.audio && snap.audio.rate) === r }, `${r}x`))),
        h('button', { class: 'btn small ghost', type: 'button', id: 'stop-speech-btn', onClick: () => ctl.stopSpeech() }, '停止'),
      ),
    ),
    renderAudioStatus(snap, day),
    h('div', { class: 'passage', lang: 'en' }, (day.passage || []).map((p) => h('p', null, p.text))),
    renderSpeechStatus(snap),
    day.lex ? h('p', { class: 'card-sub', style: 'margin-top:10px' },
      `生词口径（${day.lex.method} / ${day.lex.wordlist} / 词表：${day.lex.preset === 'practical' ? '实用词表' : '标准词表'}）：` +
      `表外词元 ${day.lex.newTokens} / 总词元 ${day.lex.tokens} = ${formatRatio(day.lex.newRatio)}（去重后 ${day.lex.uniqueNew}/${day.lex.unique} = ${formatRatio(day.lex.uniqueNewRatio)}）` +
      ((day.lex.targetHits && day.lex.targetHits.length) ? ` · 命中计划词表：${day.lex.targetHits.join(', ')}` : ''),
    ) : null,
  );
  wrap.appendChild(headCard);

  if (day.vocab && day.vocab.length) {
    wrap.appendChild(h('section', { class: 'card', 'aria-labelledby': 'vocab-title' },
      h('h3', { id: 'vocab-title', class: 'section-title' }, '生词与释义'),
      h('ul', { class: 'vocab-list' },
        day.vocab.map((v) => h('li', { class: 'vocab-item' },
          h('div', { class: 'vocab-word' }, v.word, v.phonetic ? h('span', { class: 'phonetic' }, v.phonetic) : null, v.target ? badge('计划词', 'accent') : null),
          h('div', { class: 'vocab-def', lang: 'zh-CN' }, v.definition || '—'),
        )),
      ),
    ));
  }

  const questions = snap.questions;
  if (!questions.length) {
    wrap.appendChild(h('section', { class: 'card' },
      snap.loadingDay ? h('p', { class: 'muted' }, '正在加载题目…') : emptyState('📝', '暂无可用题目', '请返回并重新生成。'),
    ));
    return wrap;
  }

  const comp = summarizeCompletion(questions, snap.answers, { listeningUntested: untested, playback: snap.playback || {}, playbackKnown: Boolean(snap.playbackKnown) });
  const resSummary = snap.result ? summarizeResult(snap.result, questions, { listeningUntested: untested }) : null;

  if (snap.result) {
    wrap.appendChild(renderResultCard(snap, resSummary, comp));
  }

  const qCard = h('section', { class: 'card', 'aria-labelledby': 'questions-title' },
    h('div', { class: 'card-head' },
      h('div', null,
        h('h3', { id: 'questions-title' }, snap.result ? '本次作答与解析' : '练习题目'),
        h('p', { class: 'card-sub' }, snap.result
          ? '已提交：下方显示每题对错与解析。'
          : `已作答 ${comp.answered}/${comp.total} 题 · 有效计入 ${comp.counted}/${comp.total} 题（完成度 ${formatPercent(comp.completionPercent)}）。提交前不显示答案，判分在服务端完成。`),
      ),
      untested ? badge('听力：未测（无本地英语音色）', 'warn') : null,
    ),
    h('div', { class: 'question-list' },
      questions.map((q, idx) => renderQuestion(snap, q, idx, untested)),
    ),
  );
  wrap.appendChild(qCard);

  if (!snap.result) {
    wrap.appendChild(h('section', { class: 'card' },
      h('div', { class: 'actions' },
        h('button', {
          class: 'btn primary', type: 'button', id: 'submit-btn',
          disabled: snap.submitting || snap.answers.__none,
          onClick: () => ctl.submit(),
        }, snap.submitting ? h('span', { class: 'spinner', 'aria-hidden': 'true' }) : null, snap.submitting ? '正在判分…' : '提交判分'),
        h('button', { class: 'btn ghost', type: 'button', onClick: () => ctl.openDay(day.date) }, '重置作答'),
      ),
      snap.error ? h('div', { class: 'alert err', role: 'alert', style: 'margin-top:10px' }, h('div', { class: 'alert-body' }, snap.error)) : null,
    ));
  } else {
    wrap.appendChild(h('section', { class: 'card' },
      h('h3', { class: 'section-title' }, '重测与回顾'),
      h('p', { class: 'muted', style: 'margin:0 0 10px' }, '重测复用已保存的题目与答案，不调用模型；默认重新洗牌题序与选项顺序，并隐藏上次结果。'),
      h('div', { class: 'actions' },
        h('button', { class: 'btn primary', type: 'button', id: 'retest-btn', disabled: snap.loadingDay, onClick: () => ctl.retest({ reshuffle: true, hidePrevious: true }) },
          snap.loadingDay ? h('span', { class: 'spinner', 'aria-hidden': 'true' }) : null, '洗牌重测'),
        h('button', { class: 'btn ghost', type: 'button', onClick: () => ctl.loadAttempts(day.date) }, '查看成绩历史'),
        h('button', { class: 'btn danger ghost', type: 'button', onClick: () => { if (typeof confirm === 'function' && confirm('确定软删除该日存档？原始文件仍会保留。')) ctl.deleteDay(day.date); } }, '软删除本日'),
      ),
      (snap.attempts && snap.attempts.length)
        ? h('ul', { class: 'attempt-list', style: 'margin-top:12px' },
            snap.attempts.map((a, i) => h('li', { class: 'attempt-item' },
              h('div', null, `第 ${snap.attempts.length - i} 次 · ${a.retest ? '重测' : '首测'} · ${a.submittedAt ? formatDateTime(a.submittedAt) : '未提交'}`),
              h('div', { class: 'actions' },
                a.result ? badge(`${a.result.earned}/${a.result.maxScore}（${formatPercent(a.result.percent)}）`, 'accent') : badge('未提交'),
              ),
            )),
          )
        : null,
    ));
  }
  return wrap;
}

function renderAudioStatus(snap, day) {
  const a = snap.audio || {};
  const mode = a.mode || (day && day.media && day.media.audio && day.media.audio.mode) || 'browser-speech';
  const items = a.items || (day && day.media && day.media.audio && day.media.audio.items) || {};
  const keys = ['passage', ...((day.questions || []).filter((q) => q.type === 'listening_mcq').map((q) => q.id))];
  const ready = keys.filter((k) => items[k] && items[k].status === 'ready').length;
  const parts = [];
  parts.push(mode === 'local-tts' ? `语音：local-tts 本地音频（已就绪 ${ready}/${keys.length}）` : '语音：浏览器本地音色（local-tts 未启用或不可用）');
  if (a.prefetching) parts.push('后台生成中…');
  if (a.message) parts.push(a.message);
  const failed = keys.filter((k) => items[k] && items[k].status === 'failed');
  if (failed.length) parts.push(`${failed.length} 段音频生成失败，已回退浏览器本地音色`);
  const unsupported = mode === 'browser-speech' && !(snap.speech && snap.speech.supported !== false);
  if (unsupported) parts.push('当前浏览器不支持本地朗读');
  return h('div', { class: 'speech-status', role: 'status', id: 'audio-status' },
    parts.join(' · '),
    mode === 'local-tts' && ready < keys.length
      ? h('button', { class: 'btn small ghost', type: 'button', id: 'prefetch-audio-btn', style: 'margin-left:8px', onClick: () => ctl.prefetchAudio() }, '生成本地音频')
      : null,
  );
}

function renderSpeechStatus(snap) {
  const sp = snap.speech || {};
  if (!sp.message) return null;
  const kind = sp.status === 'error' || sp.status === 'unsupported' ? 'err' : (sp.status === 'done' ? 'ok' : '');
  return h('div', { class: `speech-status ${kind}`.trim(), role: 'status', id: 'speech-status' }, sp.message);
}

function renderResultCard(snap, summary, comp) {
  const pct = summary ? summary.percent : 0;
  return h('section', { class: 'card result-card', 'aria-labelledby': 'result-title' },
    h('div', { class: 'card-head' },
      h('h3', { id: 'result-title' }, '本次成绩'),
      summary && summary.needsReview ? badge('含需自评简答题', 'warn') : null,
    ),
    h('div', { class: 'score-row' },
      h('span', { class: 'score-big' }, summary ? `${summary.earned}/${summary.maxScore}` : '—'),
      h('span', { class: 'score-sub' }, summary ? `得分率 ${formatPercent(summary.percent)}` : ''),
    ),
    summary ? h('p', { class: 'card-sub', id: 'completion-summary' }, `完成度：${completionLabel(summary)}` +
      (summary.playbackKnown ? '' : '（旧记录未保存播放状态，不伪造已播放）')) : null,
    summary && summary.playbackKnown && summary.listeningExcluded > 0
      ? h('div', { class: 'alert warn', role: 'status' },
          h('div', { class: 'alert-body' },
            h('div', { class: 'alert-title' }, `${summary.listeningExcluded} 道听力题未成功播放，未计入得分与完成度`),
            h('div', { class: 'alert-meta' }, '即使填写了答案也不计分；请点击“播放听力题目”成功播放后重测。'),
          ))
      : null,
    h('div', { class: 'progress', role: 'img', 'aria-label': `得分率 ${formatPercent(pct)}` },
      h('span', { style: `width:${Math.max(0, Math.min(100, pct))}%` }),
    ),
    summary && summary.listeningUntested
      ? h('div', { class: 'alert warn', role: 'status' },
          h('div', { class: 'alert-body' },
            h('div', { class: 'alert-title' }, '听力记未测（无本地英语音色）'),
            h('div', { class: 'alert-meta' }, `本设备无本地英语音色，${summary.listeningCount} 道听力题记为未测并单列完成度，不折算为满分。非听力部分得分（仅作参考）：${summary.testedEarned}/${summary.testedMax}（${formatPercent(summary.testedPercent)}）。`),
          ))
      : null,
    summary && summary.needsReview && !summary.listeningUntested
      ? h('p', { class: 'muted', style: 'margin:8px 0 0' }, '简答题为关键词匹配判分，结果带“需自评”标记，请结合解析自行核对。')
      : null,
  );
}

function renderQuestion(snap, q, idx, untested) {
  const res = snap.result && snap.result.items ? snap.result.items.find((it) => it.qid === q.id) : null;
  const cls = ['question'];
  if (res) {
    cls.push(res.correct ? 'correct' : 'incorrect');
    if (res.needsReview) cls.push('needs-review');
  }
  const head = h('div', { class: 'q-head' },
    h('span', { class: 'q-index' }, `第 ${idx + 1} 题`),
    badge(typeLabel(q.type), 'accent'),
    res ? badge(res.correct ? `正确 +${res.earned}` : `得分 ${res.earned}/${res.maxScore}`, res.correct ? 'ok' : (res.earned > 0 ? 'warn' : 'err')) : null,
    res && res.needsReview ? badge('需自评', 'warn') : null,
  );

  let body;
  if (q.type === 'listening_mcq') {
    const answer = snap.answers[q.id] || '';
    const letterFromRes = res && res.correctOption ? res.correctOption : '';
    body = h('div', null,
      h('p', { class: 'q-text' }, q.text),
      h('div', { class: 'actions', style: 'margin-bottom:8px' },
        h('button', {
          class: 'btn small', type: 'button', dataset: { playListening: q.id },
          onClick: () => ctl.playListening(q.id),
        }, '▶ 播放听力题目'),
        h('button', {
          class: 'btn small ghost', type: 'button', dataset: { replayListening: q.id },
          onClick: () => ctl.playListening(q.id),
        }, '↻ 重播'),
        h('span', { class: 'badge', dataset: { playbackBadge: q.id } },
          playbackLabel(snap.playback && snap.playback[q.id], snap.playbackKnown)),
        untested ? badge('听力未测 · 可直接阅读作答', 'warn') : null,
      ),
      h('fieldset', { class: 'options' },
        h('legend', { class: 'muted', style: 'font-size:12px;padding:0;margin-bottom:4px' }, '选择一个选项'),
        (q.options || []).map((o) => {
          const selected = answer === o.id;
          let optCls = 'option';
          if (selected) optCls += ' selected';
          if (res && letterFromRes === o.id) optCls += ' correct-answer';
          if (res && selected && letterFromRes !== o.id) optCls += ' wrong-answer';
          return h('label', { class: optCls },
            h('input', {
              type: 'radio', name: `q_${q.id}`, value: o.id, checked: selected,
              disabled: Boolean(res),
              onChange: () => ctl.setMCQ(q.id, o.id),
            }),
            h('span', { class: 'opt-letter' }, `${o.id}.`),
            h('span', null, o.text),
          );
        }),
      ),
    );
  } else if (q.type === 'reading_mcq') {
    const answer = snap.answers[q.id] || '';
    const letterFromRes = res && res.correctOption ? res.correctOption : '';
    body = h('div', null,
      h('p', { class: 'q-text' }, q.text),
      h('fieldset', { class: 'options' },
        h('legend', { class: 'muted', style: 'font-size:12px;padding:0;margin-bottom:4px' }, '选择一个选项'),
        (q.options || []).map((o) => {
          const selected = answer === o.id;
          let optCls = 'option';
          if (selected) optCls += ' selected';
          if (res && letterFromRes === o.id) optCls += ' correct-answer';
          if (res && selected && letterFromRes !== o.id) optCls += ' wrong-answer';
          return h('label', { class: optCls },
            h('input', {
              type: 'radio', name: `q_${q.id}`, value: o.id, checked: selected,
              disabled: Boolean(res),
              onChange: () => ctl.setMCQ(q.id, o.id),
            }),
            h('span', { class: 'opt-letter' }, `${o.id}.`),
            h('span', null, o.text),
          );
        }),
      ),
    );
  } else if (q.type === 'cloze') {
    const cur = snap.answers[q.id] || {};
    const resCorrect = res && Array.isArray(res.correctBlanks) ? res.correctBlanks : [];
    const parts = splitClozeText(q.text);
    let blankNo = 0;
    const inline = h('p', { class: 'cloze-text', lang: 'en' });
    for (const part of parts) {
      if (part.kind === 'text') {
        inline.appendChild(document.createTextNode(part.text));
      } else {
        const blank = (q.blanks || [])[blankNo];
        blankNo++;
        if (!blank) continue;
        const val = cur[blank.id] || '';
        const cls = ['cloze-blank'];
        if (res) cls.push(res.correct ? 'correct' : (val && resCorrect[blankNo - 1] && val.trim().toLowerCase() === String(resCorrect[blankNo - 1]).toLowerCase() ? 'correct' : 'incorrect'));
        const input = h('input', {
          class: cls.join(' '), type: 'text', value: val, 'aria-label': `第 ${idx + 1} 题第 ${blankNo} 空（首字母提示 ${blank.hint || ''}）`,
          autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', lang: 'en',
          disabled: Boolean(res),
          onInput: (e) => ctl.setCloze(q.id, blank.id, e.target.value),
        });
        inline.appendChild(input);
      }
    }
    body = h('div', null,
      inline,
      q.bank && q.bank.length
        ? h('ul', { class: 'bank', 'aria-label': '词库（乱序）' }, q.bank.map((w) => h('li', { class: 'bank-chip' }, w)))
        : null,
      (q.blanks || []).some((b) => b.hint)
        ? h('p', { class: 'card-sub', style: 'margin:0 0 8px' }, '提示：' + q.blanks.map((b) => `${b.id} 首字母“${b.hint || '—'}”`).join('，'))
        : null,
    );
  } else {
    const val = snap.answers[q.id] || '';
    body = h('div', null,
      h('p', { class: 'q-text' }, q.text),
      h('label', { class: 'muted', for: `short_${q.id}`, style: 'font-size:13px' }, '用英文简短作答'),
      h('input', {
        id: `short_${q.id}`, class: 'input short-input', type: 'text', value: val, lang: 'en', autocomplete: 'off', disabled: Boolean(res),
        onInput: (e) => ctl.setShort(q.id, e.target.value),
      }),
    );
  }

  const fb = [];
  if (res) {
    if (res.feedback) {
      fb.push(h('div', { class: `feedback ${res.correct ? 'ok' : 'err'}` }, res.feedback));
    }
    if (Array.isArray(res.correctBlanks) && res.correctBlanks.length) {
      const vars = Array.isArray(res.variants) ? res.variants : [];
      fb.push(h('div', { class: 'feedback' }, '参考答案：' + res.correctBlanks.map((a, i) => {
        const acc = vars[i] && vars[i].length > 1 ? `（可接受：${vars[i].filter((x) => x.toLowerCase() !== String(a).toLowerCase()).join(' / ')}）` : '';
        return `${i + 1}. ${a}${acc}`;
      }).join('；')));
    }
    if (Array.isArray(res.keywords) && res.keywords.length) {
      fb.push(h('div', { class: 'feedback' }, '参考关键词：' + res.keywords.join(', ')));
    }
    if (res.explanation) {
      fb.push(h('div', { class: 'feedback' }, '解析：' + res.explanation));
    }
  }
  return h('article', { class: cls.join(' '), dataset: { qid: q.id, qtype: q.type } }, head, h('div', { class: 'q-body' }, body, fb));
}

// --- History ---------------------------------------------------------------------
function renderHistory(snap) {
  const wrap = document.createDocumentFragment();
  const days = snap.days;
  if (snap.loading) {
    wrap.appendChild(h('p', { class: 'muted' }, '正在加载历史存档…'));
    return wrap;
  }
  const head = h('section', { class: 'card' },
    h('div', { class: 'card-head' },
      h('div', null,
        h('h2', null, '历史存档'),
        h('p', { class: 'card-sub' }, '回看每日短文与题目，查看成绩与重测记录（重测不调用模型）。'),
      ),
      h('div', { class: 'actions' },
        h('button', { class: 'btn small', type: 'button', onClick: () => ctl.loadHistory() }, '刷新'),
      ),
    ),
    snap.error ? h('div', { class: 'alert err', role: 'alert' }, h('div', { class: 'alert-body' }, snap.error)) : null,
    days.length === 0
      ? emptyState('📅', '暂无历史存档', '生成第一篇后，这里会按日期存档。')
      : h('div', null,
          // Desktop table
          h('div', { class: 'table-wrap' },
            h('table', { class: 'days-table' },
              h('thead', null, h('tr', null,
                h('th', null, '日期'), h('th', null, '标题'), h('th', null, '难度'), h('th', null, '状态'),
                h('th', null, '来源'), h('th', null, '生词比例'), h('th', null, '成绩（最高/次数）'), h('th', null, '操作'),
              )),
              h('tbody', null, days.map((d) => h('tr', null,
                h('td', { class: 'num' }, d.date),
                h('td', null, d.title || '—'),
                h('td', null, levelLabel(d.level)),
                h('td', null, badge(statusLabel(d.status), d.status === 'ready' ? 'ok' : (d.status === 'failed' ? 'err' : 'warn'))),
                h('td', null, sourceLabel(d.source)),
                h('td', { class: 'num' }, formatRatio(d.newTokenRatio)),
                h('td', { class: 'num' }, d.attempt ? `${formatPercent(d.attempt.best)} · ${d.attempt.count} 次${d.attempt.playbackKnown === false ? ' · 播放未知' : (d.attempt.excludedListening ? ` · 完成度 ${formatPercent(d.attempt.lastCompletion)}` : '')}` : '未测'),
                h('td', null, h('div', { class: 'actions' },
                  h('a', { class: 'btn small ghost', href: `${uiBase}#/day/${d.date}` }, '打开'),
                  h('button', { class: 'btn small ghost', type: 'button', onClick: () => ctl.loadAttempts(d.date) }, '成绩'),
                )),
              ))),
            ),
          ),
          // Mobile cards
          h('ul', { class: 'days-cards' }, days.map((d) => h('li', { class: 'day-card' },
            h('div', { class: 'row' },
              h('strong', null, d.date),
              h('div', { class: 'actions' },
                badge(statusLabel(d.status), d.status === 'ready' ? 'ok' : (d.status === 'failed' ? 'err' : 'warn')),
                d.source === 'template' ? badge('模板降级', 'warn') : null,
              ),
            ),
            h('div', { class: 'title' }, d.title || '（无标题）'),
            h('div', { class: 'meta' },
              h('span', null, levelLabel(d.level)),
              h('span', null, `生词 ${formatRatio(d.newTokenRatio)}`),
              h('span', null, d.attempt ? `最高 ${formatPercent(d.attempt.best)}（${d.attempt.count} 次）${d.attempt.playbackKnown === false ? ' · 播放未知' : ''}` : '未测'),
            ),
            h('div', { class: 'actions', style: 'margin-top:8px' },
              h('a', { class: 'btn small primary', href: `${uiBase}#/day/${d.date}` }, '打开'),
              h('button', { class: 'btn small', type: 'button', onClick: () => ctl.loadAttempts(d.date) }, '查看成绩'),
            ),
          ))),
        ),
  );
  wrap.appendChild(head);

  if (snap.historyDayDate && snap.historyDayAttempts && snap.historyDayAttempts.length) {
    wrap.appendChild(h('section', { class: 'card' },
      h('div', { class: 'card-head' }, h('h3', null, `${snap.historyDayDate} 成绩记录`)),
      h('ul', { class: 'attempt-list' },
        snap.historyDayAttempts.map((a, i) => h('li', { class: 'attempt-item' },
          h('div', null, `第 ${snap.historyDayAttempts.length - i} 次 · ${a.retest ? '重测' : '首测'} · ${a.submittedAt ? formatDateTime(a.submittedAt) : '未提交'}${a.elapsedMs ? ` · 用时 ${Math.round(a.elapsedMs / 1000)} 秒` : ''}`),
          h('div', { class: 'actions' }, a.result ? badge(`${a.result.earned}/${a.result.maxScore}（${formatPercent(a.result.percent)}）`, 'accent') : badge('未提交'),
            a.result && a.result.playbackKnown === false ? badge('播放状态未知', 'warn') : (a.result ? badge(`完成度 ${formatPercent(a.result.completionPercent)}`, '') : null)),
        )),
      ),
    ));
  }
  return wrap;
}

// --- Settings -------------------------------------------------------------------------
function renderSettings(snap) {
  const wrap = document.createDocumentFragment();
  const form = snap.settingsForm;
  const sp = snap.settingsPayload && snap.settingsPayload.settings ? snap.settingsPayload.settings : null;
  if (!form) {
    wrap.appendChild(h('p', { class: 'muted' }, '正在加载设置…'));
    return wrap;
  }
  const sched = snap.settingsPayload && snap.settingsPayload.scheduler ? snap.settingsPayload.scheduler : null;
  const timezones = (sp && sp.timezones) || ['UTC', 'Asia/Shanghai'];
  const tzList = timezones.includes(form.planTimezone) ? timezones : [form.planTimezone, ...timezones];

  const field = (labelFor, labelText, control, hint) => h('div', { class: 'field' },
    h('label', { for: labelFor }, labelText),
    control,
    hint ? h('span', { class: 'hint' }, hint) : null,
  );

  const settingsCard = h('section', { class: 'card', 'aria-labelledby': 'settings-title' },
    h('div', { class: 'card-head' },
      h('div', null,
        h('h2', { id: 'settings-title' }, '学习计划与模型设置'),
        h('p', { class: 'card-sub' }, '凭据仅保存在插件独立状态目录（0600），接口永不回显明文；不读取 env/ 或其他插件存储。'),
      ),
      h('div', { class: 'actions' }, sp && sp.endpoint && sp.endpoint.configured ? badge('模型已配置', 'ok') : badge('模型未配置', 'warn')),
    ),
    snap.settingsErrors && snap.settingsErrors.length
      ? h('div', { class: 'alert err', role: 'alert', style: 'margin-bottom:12px' },
          h('div', { class: 'alert-body' },
            h('ul', { class: 'alert-list' }, snap.settingsErrors.map((e) => h('li', null, e))),
          ))
      : null,

    h('div', { class: 'settings-section' },
      h('h3', { class: 'section-title' }, '每日计划'),
      h('div', { class: 'field-grid' },
        h('div', { class: 'field' },
          h('label', { class: 'check' },
            h('input', { type: 'checkbox', id: 'planEnabled', checked: form.planEnabled, onChange: (e) => ctl.setFormField('planEnabled', e.target.checked) }),
            '启用插件内定时生成（默认关闭）',
          ),
          h('span', { class: 'hint' }, '每个安装实例一个计划；若另建宿主 ScheduleTask 调用同一接口，幂等不会重复生成。'),
        ),
        field('planTime', '每日生成时间（本地时区）', h('input', { id: 'planTime', type: 'time', value: form.planTime, onChange: (e) => ctl.setFormField('planTime', e.target.value) })),
        field('planTimezone', '时区（IANA）', h('select', { id: 'planTimezone', value: form.planTimezone, onChange: (e) => ctl.setFormField('planTimezone', e.target.value) },
          tzList.map((tz) => h('option', { value: tz, selected: tz === form.planTimezone }, tz)),
        ), `也可通过 TZ 环境变量指定默认时区；当前计划：${sched && sched.next_run_at ? formatDateTime(sched.next_run_at) : '未启用'}`),
        field('planLevel', '默认难度', h('select', { id: 'planLevel', value: form.planLevel, onChange: (e) => ctl.setFormField('planLevel', e.target.value) },
          h('option', { value: 'A2', selected: form.planLevel === 'A2' }, 'A2 · 基础（60–100 词）'),
          h('option', { value: 'B1', selected: form.planLevel === 'B1' }, 'B1 · 进阶（100–160 词）'),
        )),
        h('div', { class: 'field' },
          h('label', { class: 'check' },
            h('input', { type: 'checkbox', id: 'planCatchUp', checked: form.planCatchUp, onChange: (e) => ctl.setFormField('planCatchUp', e.target.checked) }),
            '重启后补跑今日错过的一次（catchUp，最多 1 次）',
          ),
        ),
      ),
    ),

    h('div', { class: 'settings-section' },
      h('h3', { class: 'section-title' }, '词表与生词比例（服务端确定性计算）'),
      h('p', { class: 'card-sub', style: 'margin:0' }, (sp && sp.lexMeta && sp.lexMeta.formula) || 'newRatio = 表外词元数 / 总词元数'),
      h('div', { class: 'field-grid' },
        field('preset', '词表预设', h('select', { id: 'preset', value: form.preset, onChange: (e) => ctl.setFormField('preset', e.target.value) },
          h('option', { value: 'standard', selected: form.preset === 'standard' }, '标准词表（A2/B1 分级）'),
          h('option', { value: 'practical', selected: form.preset === 'practical' }, '实用词表（生活/工作/旅行常用词并入已知）'),
        ), `词表版本：${(sp && sp.wordlistVersion) || 'de-v1'}`),
        field('newRatioMaxA2', 'A2 生词比例上限（0–0.30，如 0.08=8%）', h('input', { id: 'newRatioMaxA2', type: 'number', step: '0.01', min: '0', max: '0.3', value: form.newRatioMaxA2, onChange: (e) => ctl.setFormField('newRatioMaxA2', e.target.value) })),
        field('newRatioMaxB1', 'B1 生词比例上限（0–0.30，如 0.12=12%）', h('input', { id: 'newRatioMaxB1', type: 'number', step: '0.01', min: '0', max: '0.3', value: form.newRatioMaxB1, onChange: (e) => ctl.setFormField('newRatioMaxB1', e.target.value) })),
      ),
      h('div', { class: 'field-grid' },
        field('knownWords', '已掌握词表（每行或逗号分隔）', h('textarea', { id: 'knownWords', value: form.knownWordsText, placeholder: '例如：\napple, project', onInput: (e) => ctl.setFormField('knownWordsText', e.target.value) }), '这些词不计为生词。'),
        field('targetWords', '计划词表（希望遇见的目标词）', h('textarea', { id: 'targetWords', value: form.targetWordsText, placeholder: '例如：\nroutine\nmaintain', onInput: (e) => ctl.setFormField('targetWordsText', e.target.value) }), '短文中命中会计入 targetHits 并在生词卡标注“计划词”。'),
      ),
    ),

    h('div', { class: 'settings-section' },
      h('h3', { class: 'section-title' }, '模型端点（唯一外部依赖：chat/completions）'),
      h('div', { class: 'field-grid' },
        field('baseUrl', 'Base URL（https；本机网关固定地址例外，基址已含 /v1）', h('input', { id: 'baseUrl', type: 'url', inputmode: 'url', value: form.baseUrl, placeholder: 'https://api.example.com/v1', onChange: (e) => ctl.setFormField('baseUrl', e.target.value) }), '校验：仅允许 https，额外仅允许本机 ai-gateway 固定地址 http://127.0.0.1:18096/v1；禁止 userinfo、查询参数、片段；更换基址会解绑旧凭据，需要重新输入 Key。'),
        field('chatModel', '模型名称', h('input', { id: 'chatModel', type: 'text', value: form.chatModel, placeholder: 'gpt-4o-mini', onChange: (e) => ctl.setFormField('chatModel', e.target.value) })),
        field('timeoutSec', '单次超时（秒，5–45）', h('input', { id: 'timeoutSec', type: 'number', min: '5', max: '45', step: '1', value: form.timeoutSec, onChange: (e) => ctl.setFormField('timeoutSec', e.target.value) }), '总计预算 95 秒；仅对 5xx/429/网络错误重试。'),
        field('maxRetries', '重试次数（0–2）', h('input', { id: 'maxRetries', type: 'number', min: '0', max: '2', step: '1', value: form.maxRetries, onChange: (e) => ctl.setFormField('maxRetries', e.target.value) })),
      ),
      h('div', { class: 'field-grid' },
        field('ttsMode', '语音合成方式', h('select', { id: 'ttsMode', value: form.ttsMode, onChange: (e) => ctl.setFormField('ttsMode', e.target.value) },
          h('option', { value: 'auto', selected: form.ttsMode === 'auto' }, '自动（local-tts 可用时优先，否则浏览器本地音色）'),
          h('option', { value: 'local-tts', selected: form.ttsMode === 'local-tts' }, 'local-tts 本地语音合成（失败回退浏览器）'),
          h('option', { value: 'browser-speech', selected: form.ttsMode === 'browser-speech' }, '仅浏览器本地音色'),
        ), (sp && sp.endpoint && sp.endpoint.tts_available) ? `local-tts 可用；当前生效：${(sp.endpoint.tts_active === 'local-tts') ? 'local-tts' : '浏览器本地音色'}` : 'local-tts 不可用（未注入宿主互调环境或插件未运行），将使用浏览器本地音色'),
        field('ttsVoice', 'local-tts 音色（可选，留空用插件默认）', h('input', { id: 'ttsVoice', type: 'text', value: form.ttsVoice, placeholder: 'en_US-lessac-medium', onChange: (e) => ctl.setFormField('ttsVoice', e.target.value) })),
        field('ttsSpeed', '合成语速（0.5–2.0，播放倍速可另调）', h('input', { id: 'ttsSpeed', type: 'number', min: '0.5', max: '2', step: '0.05', value: form.ttsSpeed, onChange: (e) => ctl.setFormField('ttsSpeed', e.target.value) })),
      ),
      h('p', { class: 'card-sub', style: 'margin:0' }, '音频通过宿主互调网关调用受信任的 local-tts 插件生成并缓存于本插件状态目录；不可用或失败时回退浏览器本地英语音色（仅 localService=true），无音色时提示并记为未测/未播放。'),
    ),

    h('div', { class: 'actions', style: 'margin-top:16px' },
      h('button', { class: 'btn primary', type: 'button', id: 'save-settings-btn', disabled: snap.saving, onClick: () => ctl.saveSettings() },
        snap.saving ? h('span', { class: 'spinner', 'aria-hidden': 'true' }) : null, snap.saving ? '正在保存…' : '保存设置'),
      h('button', { class: 'btn', type: 'button', id: 'test-endpoint-btn', disabled: snap.testing, onClick: () => ctl.testEndpoint() },
        snap.testing ? h('span', { class: 'spinner', 'aria-hidden': 'true' }) : null, snap.testing ? '正在测试…' : '测试已保存端点'),
    ),
    snap.testResult ? h('div', { class: `alert ${snap.testResult.ok ? 'ok' : 'err'}`, role: 'status', style: 'margin-top:10px' },
      h('div', { class: 'alert-body' },
        h('div', { class: 'alert-title' }, snap.testResult.ok ? '端点连通' : '端点不可用'),
        h('div', { class: 'alert-meta' }, snap.testResult.ok ? `延迟 ${snap.testResult.latency_ms} ms` : (snap.testResult.error || '未知错误')),
      )) : null,
  );
  wrap.appendChild(settingsCard);

  const credCard = h('section', { class: 'card', 'aria-labelledby': 'cred-title' },
    h('div', { class: 'card-head' },
      h('h3', { id: 'cred-title' }, 'API 凭据'),
      snap.credentialHasKey ? badge(`已保存 · 尾号 ${snap.credentialMasked || '****'}`, 'ok') : badge('未保存', 'warn'),
    ),
    h('p', { class: 'card-sub', style: 'margin:0 0 10px' }, '仅存储于插件独立状态目录 secrets.json（0600）。保存后接口只返回 hasKey 与尾号，绝不回显明文；留空保存表示清除。'),
    h('div', { class: 'credential-row' },
      h('input', {
        class: 'input', id: 'apiKey', type: 'password', autocomplete: 'new-password', spellcheck: 'false',
        placeholder: snap.credentialHasKey ? '输入新 Key 以替换，留空则清除' : '输入 API Key',
        value: snap.credentialInput,
        onInput: (e) => ctl.setCredentialInput(e.target.value),
      }),
      h('button', { class: 'btn', type: 'button', id: 'save-credential-btn', disabled: snap.saving, onClick: () => ctl.saveCredential() }, '保存凭据'),
    ),
  );
  wrap.appendChild(credCard);

  if (sp && sp.credential && sp.credential.updatedAt) {
    wrap.appendChild(h('p', { class: 'saved-note' }, `凭据更新时间：${formatDateTime(sp.credential.updatedAt)} · 词表版本 ${sp.wordlistVersion} · 口径 ${sp.lexMeta && sp.lexMeta.method}`));
  }
  return wrap;
}

// --- boot ---------------------------------------------------------------------------
async function boot() {
  initSelectionSpeak({ api });
  await ctl.init();
  // Reflect the initial route in the hash so deep links like #/day/2026-12-24 work.
  if (!location.hash) {
    syncHashFor('today');
  }
}

boot().catch((err) => {
  mainEl.replaceChildren(h('div', { class: 'alert err', role: 'alert' },
    h('div', { class: 'alert-body' }, `初始化失败：${friendlyError(err)}`),
  ));
});
