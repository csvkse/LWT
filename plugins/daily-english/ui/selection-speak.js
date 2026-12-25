// Interactive page-wide word/sentence pronunciation (selection popover + click-to-speak).
// Inspired by AITool's selection translator & TTS state machine, adapted to
// vanilla ESM with zero innerHTML usage and server-backed local-tts caching.

export const MAX_SPEAK_CHARS = 500;
const WORD_CHAR_RE = /[A-Za-z'-]/;
const ENGLISH_RE = /[A-Za-z]/;
const STORAGE_KEY = 'daily-english:click-speak-enabled';

/**
 * Normalize selected text for pronunciation. Returns empty string if there is
 * no pronounceable English content.
 */
export function normalizeSpeakText(raw) {
  const cleaned = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!cleaned || !ENGLISH_RE.test(cleaned)) return '';
  if (cleaned.length > MAX_SPEAK_CHARS) {
    return cleaned.slice(0, MAX_SPEAK_CHARS).trim();
  }
  return cleaned;
}

/**
 * Extract the English word and its [start, end] offsets surrounding `offset`.
 * Supports contractions and hyphenated words (e.g. "don't", "well-known").
 */
export function extractEnglishWordRangeAt(text, offset) {
  if (typeof text !== 'string' || !text.length) return null;
  let idx = Number(offset);
  if (!Number.isFinite(idx) || idx < 0) return null;
  if (idx >= text.length) idx = text.length - 1;
  if (!WORD_CHAR_RE.test(text[idx])) {
    if (idx > 0 && WORD_CHAR_RE.test(text[idx - 1])) idx -= 1;
    else return null;
  }
  let start = idx;
  let end = idx + 1;
  while (start > 0 && WORD_CHAR_RE.test(text[start - 1])) start -= 1;
  while (end < text.length && WORD_CHAR_RE.test(text[end])) end += 1;
  while (start < end && (text[start] === "'" || text[start] === '-')) start += 1;
  while (end > start && (text[end - 1] === "'" || text[end - 1] === '-')) end -= 1;
  const word = text.slice(start, end);
  if (!word || !ENGLISH_RE.test(word)) return null;
  return { word, start, end };
}

/**
 * Extract the English word surrounding `offset` inside a text string.
 */
export function extractEnglishWordAt(text, offset) {
  const hit = extractEnglishWordRangeAt(text, offset);
  return hit ? hit.word : '';
}

/**
 * Compute viewport-clamped fixed coordinates for the floating speak popover.
 */
export function computePopoverPosition(rect, viewport, popSize = { width: 196, height: 38 }) {
  const vw = Math.max(320, Number(viewport && viewport.width) || 1024);
  const vh = Math.max(240, Number(viewport && viewport.height) || 768);
  const pw = Math.max(80, Number(popSize && popSize.width) || 196);
  const ph = Math.max(28, Number(popSize && popSize.height) || 38);
  const pad = 8;
  const gap = 8;

  const centerX = (rect.left + rect.right) / 2;
  let left = Math.round(centerX - pw / 2);
  left = Math.max(pad, Math.min(left, vw - pw - pad));

  let top = Math.round(rect.top - ph - gap);
  if (top < pad) {
    top = Math.round(rect.bottom + gap);
  }
  if (top + ph + pad > vh) {
    top = Math.max(pad, vh - ph - pad);
  }
  return { left, top };
}

function isInteractiveTarget(node) {
  const el = node && node.nodeType === 1 ? node : node && node.parentElement;
  if (!el || typeof el.closest !== 'function') return false;
  return Boolean(el.closest('button, a, input, select, textarea, label, [role="button"], .speak-popover'));
}

function getCaretPoint(x, y) {
  if (typeof document.caretPositionFromPoint === 'function') {
    const pos = document.caretPositionFromPoint(x, y);
    if (pos && pos.offsetNode && pos.offsetNode.nodeType === 3) {
      return { node: pos.offsetNode, offset: pos.offset };
    }
  }
  if (typeof document.caretRangeFromPoint === 'function') {
    const range = document.caretRangeFromPoint(x, y);
    if (range && range.startContainer && range.startContainer.nodeType === 3) {
      return { node: range.startContainer, offset: range.startOffset };
    }
  }
  return null;
}

/**
 * Pick the fastest available native English voice from browser SpeechSynthesis.
 * Mirrors AITool's TtsStrategyRouter local-first selection.
 */
export function pickLocalEnglishVoice(voices) {
  if (!Array.isArray(voices) || voices.length === 0) return null;
  const enVoices = voices.filter((v) => v && typeof v.lang === 'string' && /^en([-_]|$)/i.test(v.lang));
  if (enVoices.length === 0) return null;
  const local = enVoices.find((v) => v.localService !== false && /en[-_]US/i.test(v.lang))
    || enVoices.find((v) => v.localService !== false)
    || enVoices.find((v) => /en[-_]US/i.test(v.lang))
    || enVoices[0];
  return local || null;
}

function getBrowserEnglishVoice() {
  if (typeof window === 'undefined' || !('speechSynthesis' in window) || typeof window.speechSynthesis.getVoices !== 'function') {
    return null;
  }
  try {
    return pickLocalEnglishVoice(window.speechSynthesis.getVoices());
  } catch {
    return null;
  }
}

function speakWithBrowser(text, speed, voice, { onStart, onEnd, onError } = {}) {
  if (typeof window === 'undefined' || !('speechSynthesis' in window) || typeof SpeechSynthesisUtterance === 'undefined') {
    return false;
  }
  try {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    if (voice) {
      u.voice = voice;
      u.lang = voice.lang || 'en-US';
    } else {
      u.lang = 'en-US';
    }
    u.rate = speed;
    u.onstart = () => onStart && onStart();
    u.onend = () => onEnd && onEnd();
    u.onerror = (ev) => onError && onError(ev);
    window.speechSynthesis.speak(u);
    return true;
  } catch {
    return false;
  }
}

export function initSelectionSpeak({ api, onToast } = {}) {
  if (
    typeof document === 'undefined' ||
    !document.body ||
    typeof document.addEventListener !== 'function' ||
    typeof window === 'undefined' ||
    typeof window.addEventListener !== 'function' ||
    !api ||
    typeof api.speakSnippet !== 'function'
  ) {
    return { destroy() {} };
  }

  let clickSpeakEnabled = true;
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === '0') clickSpeakEnabled = false;
  } catch {}

  const toggleBtn = document.getElementById('click-speak-toggle');
  function syncToggleUI() {
    if (!toggleBtn) return;
    toggleBtn.setAttribute('aria-pressed', clickSpeakEnabled ? 'true' : 'false');
    toggleBtn.classList.toggle('is-active', clickSpeakEnabled);
    toggleBtn.textContent = clickSpeakEnabled ? '🔊 点词发音' : '🔇 点词发音';
  }
  syncToggleUI();

  if (toggleBtn) {
    toggleBtn.addEventListener('click', () => {
      clickSpeakEnabled = !clickSpeakEnabled;
      try { localStorage.setItem(STORAGE_KEY, clickSpeakEnabled ? '1' : '0'); } catch {}
      syncToggleUI();
    });
  }

  // Build floating popover with createElement + textContent (zero innerHTML).
  const popover = document.createElement('div');
  popover.className = 'speak-popover';
  popover.setAttribute('role', 'toolbar');
  popover.setAttribute('aria-label', '划词发音');
  popover.hidden = true;

  const btnSpeak = document.createElement('button');
  btnSpeak.type = 'button';
  btnSpeak.className = 'speak-pop-btn primary';
  btnSpeak.textContent = '🔊 朗读';

  const btnSlow = document.createElement('button');
  btnSlow.type = 'button';
  btnSlow.className = 'speak-pop-btn';
  btnSlow.textContent = '🐢 0.75x';

  const btnLookup = document.createElement('button');
  btnLookup.type = 'button';
  btnLookup.className = 'speak-pop-btn';
  btnLookup.textContent = '📖 释义';

  const barRow = document.createElement('div');
  barRow.className = 'speak-pop-bar';
  barRow.append(btnSpeak, btnSlow, btnLookup);

  const cardBody = document.createElement('div');
  cardBody.className = 'speak-card-body';
  cardBody.hidden = true;

  popover.append(barRow, cardBody);
  document.body.appendChild(popover);

  // Non-invasive highlight overlay layer (never mutates page text nodes).
  const highlightLayer = document.createElement('div');
  highlightLayer.className = 'speak-highlight-layer';
  highlightLayer.setAttribute('aria-hidden', 'true');
  document.body.appendChild(highlightLayer);

  // Single-instance playback state + bounded Blob URL cache + in-flight dedupe.
  const blobCache = new Map();
  const inFlight = new Map();
  const lookupCache = new Map();
  const MAX_CACHE = 60;
  let currentAudio = null;
  let currentAbort = null;
  let lookupAbort = null;
  let currentSessionId = 0;
  let activeText = '';
  let activeContext = '';
  let activeRect = null;
  let activeRange = null;
  let state = 'idle'; // idle | loading | playing

  function cacheKeyFor(text, speed) {
    return `${speed.toFixed(2)}|${text.toLowerCase()}`;
  }

  function storeBlobUrl(key, url) {
    if (blobCache.size >= MAX_CACHE) {
      const oldest = blobCache.keys().next().value;
      const oldUrl = blobCache.get(oldest);
      blobCache.delete(oldest);
      try { URL.revokeObjectURL(oldUrl); } catch {}
    }
    blobCache.set(key, url);
  }

  function fetchServerAudioUrl(cleaned, speed, signal) {
    const key = cacheKeyFor(cleaned, speed);
    if (blobCache.has(key)) return Promise.resolve(blobCache.get(key));
    if (inFlight.has(key)) return inFlight.get(key);
    const p = api.speakSnippet(cleaned, speed, { signal }).then((blob) => {
      const url = URL.createObjectURL(blob);
      storeBlobUrl(key, url);
      return url;
    }).finally(() => {
      if (inFlight.get(key) === p) inFlight.delete(key);
    });
    inFlight.set(key, p);
    return p;
  }

  function prefetchServerAudio(text) {
    const cleaned = normalizeSpeakText(text);
    if (!cleaned || getBrowserEnglishVoice()) return;
    fetchServerAudioUrl(cleaned, 1.0).catch(() => {});
  }

  function clearHighlight() {
    highlightLayer.replaceChildren();
  }

  function renderHighlight(range) {
    clearHighlight();
    if (!range || typeof range.getClientRects !== 'function') return;
    const rects = range.getClientRects();
    for (const r of rects) {
      if (!r || r.width < 1 || r.height < 1) continue;
      const box = document.createElement('div');
      box.className = 'speak-highlight-box';
      box.style.left = `${Math.round(r.left) - 2}px`;
      box.style.top = `${Math.round(r.top) - 1}px`;
      box.style.width = `${Math.round(r.width) + 4}px`;
      box.style.height = `${Math.round(r.height) + 2}px`;
      highlightLayer.appendChild(box);
    }
  }

  function setState(next) {
    state = next;
    if (next === 'idle') {
      btnSpeak.textContent = '🔊 朗读';
      clearHighlight();
    } else if (next === 'loading') {
      btnSpeak.textContent = '⏳ 合成';
    } else {
      btnSpeak.textContent = '⏹ 停止';
    }
  }

  function stopPlayback() {
    currentSessionId += 1;
    if (currentAbort) {
      try { currentAbort.abort(); } catch {}
      currentAbort = null;
    }
    if (currentAudio) {
      try { currentAudio.pause(); currentAudio.currentTime = 0; } catch {}
      currentAudio = null;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try { window.speechSynthesis.cancel(); } catch {}
    }
    setState('idle');
  }

  function hidePopover() {
    if (lookupAbort) {
      try { lookupAbort.abort(); } catch {}
      lookupAbort = null;
    }
    popover.hidden = true;
    popover.classList.remove('is-expanded');
    cardBody.hidden = true;
    cardBody.replaceChildren();
    activeText = '';
    activeContext = '';
    activeRect = null;
    activeRange = null;
    if (state === 'idle') clearHighlight();
  }

  function repositionPopover(rect) {
    if (!rect || popover.hidden) return;
    const popRect = popover.getBoundingClientRect();
    const pos = computePopoverPosition(
      rect,
      { width: window.innerWidth, height: window.innerHeight },
      { width: popRect.width || 240, height: popRect.height || 40 },
    );
    popover.style.left = `${pos.left}px`;
    popover.style.top = `${pos.top}px`;
  }

  function showPopoverAt(rect, text, range = null, contextText = '') {
    const changed = text.toLowerCase() !== activeText.toLowerCase();
    activeText = text;
    activeRect = rect;
    if (contextText) activeContext = contextText;
    if (range) activeRange = range;
    if (changed) {
      popover.classList.remove('is-expanded');
      cardBody.hidden = true;
      cardBody.replaceChildren();
    }
    popover.hidden = false;
    repositionPopover(rect);
  }

  function renderLookupCard(data) {
    cardBody.replaceChildren();
    const head = document.createElement('div');
    head.className = 'speak-card-head';
    const title = document.createElement('strong');
    title.className = 'speak-card-word';
    title.textContent = data.text || activeText;
    head.appendChild(title);
    if (data.phonetic) {
      const ph = document.createElement('span');
      ph.className = 'speak-card-phonetic';
      ph.textContent = data.phonetic;
      head.appendChild(ph);
    }
    if (data.pos) {
      const pos = document.createElement('span');
      pos.className = 'speak-card-pos';
      pos.textContent = data.pos;
      head.appendChild(pos);
    }
    cardBody.appendChild(head);

    if (data.translation) {
      const tr = document.createElement('div');
      tr.className = 'speak-card-trans';
      tr.textContent = data.translation;
      cardBody.appendChild(tr);
    }

    if (Array.isArray(data.examples) && data.examples.length > 0) {
      const exWrap = document.createElement('div');
      exWrap.className = 'speak-card-section';
      const exTitle = document.createElement('div');
      exTitle.className = 'speak-card-label';
      exTitle.textContent = '例句';
      exWrap.appendChild(exTitle);
      for (const ex of data.examples.slice(0, 2)) {
        if (!ex || !ex.en) continue;
        const row = document.createElement('div');
        row.className = 'speak-card-example';
        const enRow = document.createElement('div');
        enRow.className = 'speak-card-ex-en';
        const enSpan = document.createElement('span');
        enSpan.textContent = ex.en;
        const playBtn = document.createElement('button');
        playBtn.type = 'button';
        playBtn.className = 'speak-card-mini-play';
        playBtn.textContent = '🔊';
        playBtn.title = '朗读例句';
        playBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          speakText(ex.en, 1.0);
        });
        enRow.append(enSpan, playBtn);
        row.appendChild(enRow);
        if (ex.zh) {
          const zhDiv = document.createElement('div');
          zhDiv.className = 'speak-card-ex-zh';
          zhDiv.textContent = ex.zh;
          row.appendChild(zhDiv);
        }
        exWrap.appendChild(row);
      }
      cardBody.appendChild(exWrap);
    }

    if (Array.isArray(data.collocations) && data.collocations.length > 0) {
      const colWrap = document.createElement('div');
      colWrap.className = 'speak-card-section';
      const colTitle = document.createElement('div');
      colTitle.className = 'speak-card-label';
      colTitle.textContent = '常见搭配';
      colWrap.appendChild(colTitle);
      const tags = document.createElement('div');
      tags.className = 'speak-card-tags';
      for (const c of data.collocations.slice(0, 4)) {
        const tag = document.createElement('span');
        tag.className = 'speak-card-tag';
        tag.textContent = String(c);
        tags.appendChild(tag);
      }
      colWrap.appendChild(tags);
      cardBody.appendChild(colWrap);
    }

    if (Array.isArray(data.keywords) && data.keywords.length > 0) {
      const kwWrap = document.createElement('div');
      kwWrap.className = 'speak-card-section';
      const kwTitle = document.createElement('div');
      kwTitle.className = 'speak-card-label';
      kwTitle.textContent = '重点词汇';
      kwWrap.appendChild(kwTitle);
      for (const kw of data.keywords.slice(0, 4)) {
        if (!kw || !kw.word) continue;
        const item = document.createElement('div');
        item.className = 'speak-card-kw';
        const w = document.createElement('strong');
        w.textContent = kw.word;
        const m = document.createElement('span');
        m.textContent = kw.meaning ? `：${kw.meaning}` : '';
        item.append(w, m);
        kwWrap.appendChild(item);
      }
      cardBody.appendChild(kwWrap);
    }

    if (data.grammar) {
      const gr = document.createElement('div');
      gr.className = 'speak-card-grammar';
      gr.textContent = `要点：${data.grammar}`;
      cardBody.appendChild(gr);
    }

    popover.classList.add('is-expanded');
    cardBody.hidden = false;
    repositionPopover(activeRect);
  }

  async function openLookupCard() {
    const text = activeText;
    if (!text || typeof api.lookupText !== 'function') return;
    const key = text.toLowerCase();
    if (lookupCache.has(key)) {
      renderLookupCard(lookupCache.get(key));
      return;
    }
    if (lookupAbort) {
      try { lookupAbort.abort(); } catch {}
    }
    const ac = new AbortController();
    lookupAbort = ac;

    cardBody.replaceChildren();
    const loading = document.createElement('div');
    loading.className = 'speak-card-loading';
    loading.textContent = '正在获取释义与例句…';
    cardBody.appendChild(loading);
    popover.classList.add('is-expanded');
    cardBody.hidden = false;
    repositionPopover(activeRect);

    try {
      const data = await api.lookupText(text, activeContext, { signal: ac.signal });
      if (lookupAbort !== ac) return;
      lookupAbort = null;
      lookupCache.set(key, data);
      renderLookupCard(data);
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (lookupAbort === ac) lookupAbort = null;
      cardBody.replaceChildren();
      const errDiv = document.createElement('div');
      errDiv.className = 'speak-card-error';
      errDiv.textContent = (err && err.message) || '查询失败，请稍后重试';
      cardBody.appendChild(errDiv);
      cardBody.hidden = false;
      repositionPopover(activeRect);
    }
  }

  async function speakText(text, speed = 1.0, anchorRect = null, range = null) {
    const cleaned = normalizeSpeakText(text);
    if (!cleaned) return;
    stopPlayback();
    const sessionId = currentSessionId;
    const targetRange = range || activeRange;
    if (anchorRect) showPopoverAt(anchorRect, cleaned, targetRange);
    if (targetRange) renderHighlight(targetRange);

    // Strategy 1: Native browser English voice (0ms latency, inspired by AITool TtsStrategyRouter).
    const nativeVoice = getBrowserEnglishVoice();
    if (nativeVoice) {
      let fellBack = false;
      const started = speakWithBrowser(cleaned, speed, nativeVoice, {
        onStart: () => {
          if (sessionId === currentSessionId) {
            setState('playing', speed < 1 ? '慢速极速' : '极速朗读');
          }
        },
        onEnd: () => {
          if (sessionId === currentSessionId) setState('idle');
        },
        onError: () => {
          if (sessionId !== currentSessionId || fellBack) return;
          fellBack = true;
          speakViaServer(cleaned, speed, sessionId);
        },
      });
      if (started) {
        setState('playing', speed < 1 ? '慢速极速' : '极速朗读');
        return;
      }
    }

    // Strategy 2: Server-backed local-tts (with speculative prefetch & cache).
    await speakViaServer(cleaned, speed, sessionId);
  }

  async function speakViaServer(cleaned, speed, sessionId) {
    const key = cacheKeyFor(cleaned, speed);
    let blobUrl = blobCache.get(key);
    if (!blobUrl) {
      setState('loading', '合成中…');
      const ac = new AbortController();
      currentAbort = ac;
      try {
        blobUrl = await fetchServerAudioUrl(cleaned, speed, ac.signal);
        if (sessionId !== currentSessionId) return;
        if (currentAbort === ac) currentAbort = null;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        if (sessionId !== currentSessionId) return;
        if (currentAbort === ac) currentAbort = null;
        setState('idle');
        if (typeof onToast === 'function') onToast('语音合成失败，请检查 local-tts 状态');
        return;
      }
    }

    if (sessionId !== currentSessionId) return;
    const audio = new Audio(blobUrl);
    currentAudio = audio;
    setState('playing', speed < 1 ? '慢速播放' : '播放中');
    audio.onended = () => {
      if (sessionId === currentSessionId && currentAudio === audio) {
        currentAudio = null;
        setState('idle');
      }
    };
    audio.onerror = () => {
      if (sessionId === currentSessionId && currentAudio === audio) {
        currentAudio = null;
        setState('idle');
      }
    };
    try {
      await audio.play();
    } catch {
      if (sessionId === currentSessionId && currentAudio === audio) {
        currentAudio = null;
        setState('idle');
      }
    }
  }

  btnSpeak.addEventListener('click', (e) => {
    e.stopPropagation();
    if (state !== 'idle') {
      stopPlayback();
    } else if (activeText) {
      speakText(activeText, 1.0);
    }
  });
  btnSlow.addEventListener('click', (e) => {
    e.stopPropagation();
    if (activeText) speakText(activeText, 0.75);
  });
  btnLookup.addEventListener('click', (e) => {
    e.stopPropagation();
    openLookupCard();
  });

  function handleSelectionEnd(e) {
    if (popover.contains(e.target)) return;
    setTimeout(() => {
      const sel = window.getSelection && window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
      if (isInteractiveTarget(sel.anchorNode)) return;
      const text = normalizeSpeakText(sel.toString());
      if (!text) return;
      const range = sel.getRangeAt(0).cloneRange();
      const rect = range.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) return;
      const ctxText = (sel.anchorNode && sel.anchorNode.textContent) ? sel.anchorNode.textContent.trim().slice(0, 300) : '';
      showPopoverAt(rect, text, range, ctxText);
      prefetchServerAudio(text);
    }, 10);
  }

  function handleClickWord(e) {
    if (popover.contains(e.target)) return;
    const sel = window.getSelection && window.getSelection();
    if (sel && !sel.isCollapsed && normalizeSpeakText(sel.toString())) return;

    if (!clickSpeakEnabled || isInteractiveTarget(e.target)) {
      hidePopover();
      return;
    }

    const caret = getCaretPoint(e.clientX, e.clientY);
    if (!caret) {
      hidePopover();
      return;
    }
    const hit = extractEnglishWordRangeAt(caret.node.textContent || '', caret.offset);
    if (!hit) {
      hidePopover();
      return;
    }
    let wordRange = null;
    let rect = { left: e.clientX - 10, right: e.clientX + 10, top: e.clientY - 12, bottom: e.clientY + 12 };
    if (typeof document.createRange === 'function') {
      try {
        wordRange = document.createRange();
        wordRange.setStart(caret.node, hit.start);
        wordRange.setEnd(caret.node, hit.end);
        const r = wordRange.getBoundingClientRect();
        if (r && (r.width > 0 || r.height > 0)) rect = r;
      } catch {
        wordRange = null;
      }
    }
    activeContext = (caret.node.textContent || '').trim().slice(0, 300);
    speakText(hit.word, 1.0, rect, wordRange);
  }

  function handleKeyDown(e) {
    if (e.key === 'Escape') {
      stopPlayback();
      hidePopover();
    }
  }

  function handleScroll() {
    if (state !== 'idle' && activeRange) {
      renderHighlight(activeRange);
    } else if (!popover.hidden && state === 'idle') {
      hidePopover();
    }
  }

  document.addEventListener('mouseup', handleSelectionEnd);
  document.addEventListener('touchend', handleSelectionEnd);
  document.addEventListener('click', handleClickWord);
  document.addEventListener('keydown', handleKeyDown);
  window.addEventListener('scroll', handleScroll, { passive: true });

  return {
    destroy() {
      stopPlayback();
      document.removeEventListener('mouseup', handleSelectionEnd);
      document.removeEventListener('touchend', handleSelectionEnd);
      document.removeEventListener('click', handleClickWord);
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('scroll', handleScroll);
      for (const u of blobCache.values()) {
        try { URL.revokeObjectURL(u); } catch {}
      }
      blobCache.clear();
      highlightLayer.remove();
      popover.remove();
    },
  };
}
