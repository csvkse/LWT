import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rangeFor, drafts } from '../../plugins/story-studio/ui/novel.js';

test('定位含 emoji 的重复段落，保留段内换行，分隔行不误选', () => {
  const text = '甲😀\n乙\n \n甲😀\n乙';
  assert.deepEqual(rangeFor(text, 9, 9), { start: 8, end: 13, original: '甲😀\n乙' });
  assert.equal(rangeFor(text, 6, 6), null);
  assert.deepEqual(rangeFor(text, 0, 3), { start: 0, end: 3, original: '甲😀' });
  assert.equal(rangeFor('~~~\n代码\n~~~', 5, 5), null);
});

test('保存中输入需再次提交，冲突保留草稿', async () => {
  const writes = [];
  let reject = false;
  const state = drafts(async () => {
    writes.push(writes.length);
    if (writes.length === 1) state.edit();
    if (reject) throw Error('409');
  }, () => {});
  state.edit();
  await Promise.all([state.flush(), state.flush()]);
  assert.equal(writes.length, 2);
  assert.equal(state.dirty, false);
  reject = true;
  state.edit();
  await assert.rejects(state.flush(), /409/);
  assert.equal(state.dirty, true);
  reject = false;
  await state.flush();
  assert.equal(state.dirty, false);
});
