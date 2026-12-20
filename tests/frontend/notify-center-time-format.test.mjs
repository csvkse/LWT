import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  buildTimeTooltip,
  formatLocalExact,
  formatRelative,
  formatSmartTime,
  formatUtcExact,
  hasSignificantSourceSkew,
  parseValidDate,
  refreshTimeElements,
  renderTimeTag,
} from '../../plugins/notify-center/ui/timeFormat.js';

const pad = (n) => String(n).padStart(2, '0');
const expectedLocal = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

test('parseValidDate rejects empty, invalid, Go zero, and <= 1970 values', () => {
  assert.equal(parseValidDate(null), null);
  assert.equal(parseValidDate(''), null);
  assert.equal(parseValidDate('not-a-date'), null);
  assert.equal(parseValidDate('0001-01-01T00:00:00Z'), null);
  assert.equal(parseValidDate('0000-01-01T00:00:00Z'), null);
  assert.equal(parseValidDate('1970-01-01T00:00:00Z'), null);
  assert.equal(parseValidDate(0), null);
  assert.equal(formatSmartTime('0001-01-01T00:00:00Z'), '-');
  assert.equal(renderTimeTag('0001-01-01T00:00:00Z'), '<span>-</span>');
});

test('formatLocalExact and formatUtcExact handle UTC, offsets, and fractional seconds', () => {
  const isoZ = '2026-12-20T04:15:47.123456Z';
  const isoOffset = '2026-12-20T12:15:47.987+08:00';
  const d = new Date(isoZ);

  assert.equal(formatLocalExact(isoZ), expectedLocal(d));
  assert.equal(formatLocalExact(isoOffset), expectedLocal(d));
  assert.equal(formatUtcExact(isoZ), '2026-12-20 04:15:47Z');
  assert.equal(formatUtcExact(isoOffset), '2026-12-20 04:15:47Z');
});

test('formatSmartTime renders just-now, minutes, same-day, yesterday, this-year, cross-year, and future retry', () => {
  const now = new Date('2026-12-20T12:23:51+08:00');
  const secAgo = new Date(now.getTime() - 15 * 1000);
  const minAgo = new Date(now.getTime() - 8 * 60 * 1000);
  const hourAgo = new Date(now.getTime() - 2 * 3600 * 1000);
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 21, 5, 0);
  const sameYear = new Date(now.getFullYear(), 0, 15, 9, 30, 0);
  const lastYear = new Date(now.getFullYear() - 1, 11, 31, 23, 50, 0);
  const futureRetry = new Date(now.getTime() + 15 * 1000);

  assert.equal(formatSmartTime(secAgo, now), '刚刚');
  assert.equal(formatSmartTime(minAgo, now), formatRelative(minAgo, now));
  assert.match(formatSmartTime(hourAgo, now), /小时前 · \d{2}:\d{2}$/);
  assert.equal(formatSmartTime(yesterday, now), '昨天 21:05');
  assert.equal(formatSmartTime(sameYear, now), '01-15 09:30');
  assert.equal(formatSmartTime(lastYear, now), `${lastYear.getFullYear()}-12-31 23:50`);
  assert.match(formatSmartTime(futureRetry, now, { mode: 'retry' }), /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \(.+秒钟?后\)/);
  assert.match(formatSmartTime(minAgo, now, { mode: 'retry' }), /已到期/);
});

test('tooltip and renderTimeTag include local, UTC, and optional source skew info safely', () => {
  const rec = '2026-12-20T04:15:47Z';
  const src = '2026-12-20T04:00:47Z';
  const tip = buildTimeTooltip(rec, { sourceValue: src });

  assert.match(tip, /本地时间：/);
  assert.match(tip, /UTC 时间：2026-12-20 04:15:47Z/);
  assert.match(tip, /源端时间：.+早于接收 15分钟/);
  assert.equal(hasSignificantSourceSkew(rec, src), true);
  assert.equal(hasSignificantSourceSkew(rec, '2026-12-20T04:15:30Z'), false);

  const html = renderTimeTag(rec, { mode: 'smart', sourceValue: src }, new Date('2026-12-20T04:23:51Z'));
  assert.match(html, /^<time class="lwt-time"/);
  assert.match(html, /datetime="2026-12-20T04:15:47\.000Z"/);
  assert.match(html, /data-source-ts="2026-12-20T04:00:47\.000Z"/);
  assert.match(html, /title="[^"]*UTC 时间：2026-12-20 04:15:47Z/);
});

test('refreshTimeElements updates existing DOM nodes in place', () => {
  const attrs = new Map([
    ['data-ts', '2026-12-20T04:15:47.000Z'],
    ['data-mode', 'smart'],
    ['data-rel', '0'],
  ]);
  const fakeEl = {
    textContent: '刚刚',
    getAttribute: (k) => attrs.get(k) ?? null,
    setAttribute: (k, v) => attrs.set(k, v),
  };
  const fakeRoot = {
    querySelectorAll: (sel) => (sel === 'time[data-lwt-time="1"]' ? [fakeEl] : []),
  };
  const count = refreshTimeElements(fakeRoot, new Date('2026-12-20T04:25:47.000Z'));
  assert.equal(count, 1);
  assert.equal(fakeEl.textContent, formatRelative('2026-12-20T04:15:47Z', '2026-12-20T04:25:47Z'));
  assert.match(attrs.get('title'), /UTC 时间：2026-12-20 04:15:47Z/);
});

test('notify-center ui/index.html removes raw UTC string formatter and wires timeFormat.js', () => {
  const htmlPath = path.resolve(process.cwd(), 'plugins/notify-center/ui/index.html');
  const html = fs.readFileSync(htmlPath, 'utf8');
  assert.doesNotMatch(html, /replace\('T',\s*' '\)\.replace\(\/\\\.\\d\+Z\$\/,\s*'Z'\)/);
  assert.match(html, /import \* as TimeFormat from '\.\/timeFormat\.js';/);
  assert.match(html, /onTimeFormatReady/);
  assert.match(html, /renderTime\(n\.createdAtUtc/);
  assert.match(html, /sourceCreatedAtUtc/);
  assert.doesNotMatch(html, /startsWith\('0001-'\)/);
});

test('main frontend formatTime and AssistantContextState avoid raw UTC and Go zero dates', async () => {
  const { formatTime } = await import('../../src/LinuxWebTool.WebHost/wwwroot/app/utils/format.js');
  const { contextTooltip, summaryCardMeta } = await import('../../src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantContextState.js');

  assert.equal(formatTime('0001-01-01T00:00:00Z'), '—');
  assert.equal(formatTime('1970-01-01T00:00:00Z'), '—');
  assert.equal(formatTime('invalid'), '—');
  const sample = '2026-12-20T04:15:47.123Z';
  const expected = formatTime(sample);
  assert.match(expected, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.match(contextTooltip({ lastCompactedAt: sample }), new RegExp(expected));
  assert.doesNotMatch(contextTooltip({ lastCompactedAt: sample }), /04:15:47\.123Z/);
  assert.equal(summaryCardMeta({ coveredTurns: 3, createdAt: sample }), `覆盖 3 轮 · ${expected}`);

  const canonical = fs.readFileSync(path.resolve(process.cwd(), 'plugins/_runtime/ui/timeFormat.js'), 'utf8');
  const notifyCopy = fs.readFileSync(path.resolve(process.cwd(), 'plugins/notify-center/ui/timeFormat.js'), 'utf8');
  assert.equal(notifyCopy, canonical);
});
