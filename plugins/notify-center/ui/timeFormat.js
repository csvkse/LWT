// 零依赖原生 Intl 时间格式化工具（对齐主站 format.js / filePermissions.js 约定）
// 统一处理：UTC -> 本地时区、Go 零值/非法时间拦截、智能相对时间、语义化 <time> 与无损原地刷新。

const MIN_VALID_YEAR = 1971;
const JUST_NOW_SEC = 45;
const MINUTE_SEC = 60;
const HOUR_SEC = 3600;
const DAY_SEC = 86400;
const DEFAULT_SOURCE_SKEW_SEC = 30;

const rtfCache = new Map();

function getRelativeFormatter(locale) {
  const key = locale || 'zh-CN';
  let fmt = rtfCache.get(key);
  if (!fmt && typeof Intl !== 'undefined' && typeof Intl.RelativeTimeFormat === 'function') {
    fmt = new Intl.RelativeTimeFormat(key, { numeric: 'auto' });
    rtfCache.set(key, fmt);
  }
  return fmt || null;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function escAttr(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

export function parseValidDate(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime()) || value.getFullYear() < MIN_VALID_YEAR) return null;
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    const ms = value < 1e12 ? value * 1000 : value;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) || d.getFullYear() < MIN_VALID_YEAR ? null : d;
  }
  const str = String(value).trim();
  if (!str || /^0{4}-/.test(str)) return null;
  const d = new Date(str);
  if (Number.isNaN(d.getTime()) || d.getFullYear() < MIN_VALID_YEAR) return null;
  return d;
}

export function formatLocalExact(value) {
  const d = parseValidDate(value);
  if (!d) return '-';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function formatLocalClock(value) {
  const d = parseValidDate(value);
  if (!d) return '-';
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatUtcExact(value) {
  const d = parseValidDate(value);
  if (!d) return '-';
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}Z`;
}

export function formatTimezoneOffset(value) {
  const d = parseValidDate(value) || new Date();
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const hh = pad2(Math.floor(abs / 60));
  const mm = pad2(abs % 60);
  let tzName = '';
  try {
    tzName = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {
    tzName = '';
  }
  return tzName ? `UTC${sign}${hh}:${mm} · ${tzName}` : `UTC${sign}${hh}:${mm}`;
}

export function isSameLocalDay(a, b) {
  return a.getFullYear() === b.getFullYear()
    && a.getMonth() === b.getMonth()
    && a.getDate() === b.getDate();
}

export function isYesterdayLocal(target, now) {
  const y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  return isSameLocalDay(target, y);
}

export function formatRelative(value, nowValue = new Date(), locale = 'zh-CN') {
  const d = parseValidDate(value);
  const now = parseValidDate(nowValue) || new Date();
  if (!d) return '-';
  const diffSec = Math.round((d.getTime() - now.getTime()) / 1000);
  const absSec = Math.abs(diffSec);
  const isZh = /^zh/i.test(locale || 'zh-CN');
  const rtf = getRelativeFormatter(locale);

  if (absSec < JUST_NOW_SEC) {
    if (diffSec <= 0) return isZh ? '刚刚' : (rtf ? rtf.format(0, 'second') : 'just now');
    return rtf ? rtf.format(diffSec, 'second') : `${diffSec}s later`;
  }
  if (absSec < HOUR_SEC) {
    const mins = Math.round(diffSec / MINUTE_SEC) || (diffSec < 0 ? -1 : 1);
    return rtf ? rtf.format(mins, 'minute') : `${Math.abs(mins)}m`;
  }
  if (absSec < DAY_SEC) {
    const hours = Math.round(diffSec / HOUR_SEC) || (diffSec < 0 ? -1 : 1);
    return rtf ? rtf.format(hours, 'hour') : `${Math.abs(hours)}h`;
  }
  if (absSec < 30 * DAY_SEC) {
    const days = Math.round(diffSec / DAY_SEC) || (diffSec < 0 ? -1 : 1);
    return rtf ? rtf.format(days, 'day') : `${Math.abs(days)}d`;
  }
  if (absSec < 365 * DAY_SEC) {
    const months = Math.round(diffSec / (30 * DAY_SEC)) || (diffSec < 0 ? -1 : 1);
    return rtf ? rtf.format(months, 'month') : `${Math.abs(months)}mo`;
  }
  const years = Math.round(diffSec / (365 * DAY_SEC)) || (diffSec < 0 ? -1 : 1);
  return rtf ? rtf.format(years, 'year') : `${Math.abs(years)}y`;
}

export function formatSkewShort(seconds) {
  const abs = Math.abs(Math.round(seconds));
  if (abs < MINUTE_SEC) return `${abs}秒`;
  if (abs < HOUR_SEC) return `${Math.round(abs / MINUTE_SEC)}分钟`;
  if (abs < DAY_SEC) return `${Math.round(abs / HOUR_SEC)}小时`;
  return `${Math.round(abs / DAY_SEC)}天`;
}

export function hasSignificantSourceSkew(receivedValue, sourceValue, thresholdSec = DEFAULT_SOURCE_SKEW_SEC) {
  const rec = parseValidDate(receivedValue);
  const src = parseValidDate(sourceValue);
  if (!rec || !src) return false;
  return Math.abs(rec.getTime() - src.getTime()) >= thresholdSec * 1000;
}

export function formatSmartTime(value, nowValue = new Date(), opts = {}) {
  const d = parseValidDate(value);
  if (!d) return '-';
  const now = parseValidDate(nowValue) || new Date();
  const mode = opts.mode || 'smart';
  const locale = opts.locale || 'zh-CN';
  const isZh = /^zh/i.test(locale);

  if (mode === 'exact') {
    const exact = formatLocalExact(d);
    if (opts.withRelative) return `${exact} (${formatRelative(d, now, locale)})`;
    return exact;
  }

  if (mode === 'retry') {
    const exact = formatLocalExact(d);
    const rel = formatRelative(d, now, locale);
    return d.getTime() <= now.getTime()
      ? `${exact} (${isZh ? '已到期 · ' : ''}${rel})`
      : `${exact} (${rel})`;
  }

  const diffSec = Math.round((d.getTime() - now.getTime()) / 1000);
  if (diffSec > 0) {
    if (diffSec < DAY_SEC) return formatRelative(d, now, locale);
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${formatLocalClock(d)}`;
  }

  const absSec = Math.abs(diffSec);
  if (absSec < JUST_NOW_SEC) return isZh ? '刚刚' : formatRelative(d, now, locale);
  if (absSec < HOUR_SEC) return formatRelative(d, now, locale);
  if (isSameLocalDay(d, now)) return `${formatRelative(d, now, locale)} · ${formatLocalClock(d)}`;
  if (isYesterdayLocal(d, now)) return `${isZh ? '昨天' : 'Yesterday'} ${formatLocalClock(d)}`;
  if (d.getFullYear() === now.getFullYear()) return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${formatLocalClock(d)}`;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${formatLocalClock(d)}`;
}

export function buildTimeTooltip(value, opts = {}) {
  const d = parseValidDate(value);
  if (!d) return '';
  const lines = [
    `本地时间：${formatLocalExact(d)} (${formatTimezoneOffset(d)})`,
    `UTC 时间：${formatUtcExact(d)}`,
  ];
  const src = parseValidDate(opts.sourceValue);
  if (src) {
    const diffSec = Math.round((d.getTime() - src.getTime()) / 1000);
    if (Math.abs(diffSec) >= DEFAULT_SOURCE_SKEW_SEC) {
      const relation = diffSec >= 0
        ? `早于接收 ${formatSkewShort(diffSec)}`
        : `晚于接收 ${formatSkewShort(diffSec)}`;
      lines.push(`源端时间：${formatLocalExact(src)} (${relation})`);
    }
  }
  return lines.join('\n');
}

export function renderTimeTag(value, opts = {}, nowValue = new Date()) {
  const d = parseValidDate(value);
  if (!d) return '<span>-</span>';
  const mode = opts.mode || 'smart';
  const withRelative = Boolean(opts.withRelative);
  const src = parseValidDate(opts.sourceValue);
  const iso = d.toISOString();
  const label = formatSmartTime(d, nowValue, { mode, withRelative, locale: opts.locale });
  const title = buildTimeTooltip(d, { sourceValue: src });
  const extraClass = opts.className ? ` ${escAttr(opts.className)}` : '';
  const srcAttr = src ? ` data-source-ts="${escAttr(src.toISOString())}"` : '';
  return `<time class="lwt-time${extraClass}" datetime="${escAttr(iso)}" data-lwt-time="1" data-ts="${escAttr(iso)}" data-mode="${escAttr(mode)}" data-rel="${withRelative ? '1' : '0'}"${srcAttr} title="${escAttr(title)}">${escAttr(label)}</time>`;
}

export function refreshTimeElements(root = typeof document !== 'undefined' ? document : null, nowValue = new Date()) {
  if (!root || typeof root.querySelectorAll !== 'function') return 0;
  const now = parseValidDate(nowValue) || new Date();
  const nodes = root.querySelectorAll('time[data-lwt-time="1"]');
  let updated = 0;
  nodes.forEach((el) => {
    const ts = el.getAttribute('data-ts');
    const d = parseValidDate(ts);
    if (!d) return;
    const mode = el.getAttribute('data-mode') || 'smart';
    const withRelative = el.getAttribute('data-rel') === '1';
    const sourceTs = el.getAttribute('data-source-ts') || '';
    const nextText = formatSmartTime(d, now, { mode, withRelative });
    if (el.textContent !== nextText) el.textContent = nextText;
    const nextTitle = buildTimeTooltip(d, { sourceValue: sourceTs });
    if (el.getAttribute('title') !== nextTitle) el.setAttribute('title', nextTitle);
    updated++;
  });
  return updated;
}
