import test from 'node:test';
import assert from 'node:assert/strict';
import { CHM_FSM_STATES, createChmPreviewFsm } from '../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/useChmPreviewFsm.js';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('CHM FSM: openFile loads meta and defaultTopic cleanly', async () => {
  const states = [];
  const fsm = createChmPreviewFsm({
    softDelayMs: 60,
    async fetchMeta() {
      return {
        title: '测试手册',
        defaultTopic: 'intro.htm',
        encoding: 'utf-8',
        toc: [{ title: '简介', topic: 'intro.htm', children: [] }],
        flatTopics: ['intro.htm', 'ch1.htm'],
      };
    },
    async fetchTopic(_path, topic) {
      return { topic, title: '简介', html: '<p>hello</p>', prevTopic: null, nextTopic: 'ch1.htm' };
    },
    onChange(snap) { states.push(snap.state); },
  });

  const ok = await fsm.openFile('/docs/a.chm');
  assert.equal(ok, true);
  assert.equal(fsm.getSnapshot().state, CHM_FSM_STATES.READY);
  assert.equal(fsm.getSnapshot().topicHtml, '<p>hello</p>');
  assert.ok(states.includes(CHM_FSM_STATES.LOADING_META));
  assert.ok(states.includes(CHM_FSM_STATES.READY));
  fsm.dispose();
});

test('CHM FSM: fast topic switch stays in LoadingTopicSoft without hard skeleton flicker', async () => {
  const states = [];
  const fsm = createChmPreviewFsm({
    softDelayMs: 120,
    async fetchMeta() {
      return { title: '手册', defaultTopic: 'a.htm', encoding: 'utf-8', toc: [], flatTopics: ['a.htm', 'b.htm'] };
    },
    async fetchTopic(_path, topic) {
      await delay(15);
      return { topic, title: topic, html: `<p>${topic}</p>`, prevTopic: null, nextTopic: null };
    },
    onChange(snap) { states.push(snap.state); },
  });

  await fsm.openFile('/docs/a.chm');
  states.length = 0;

  await fsm.selectTopic('b.htm');
  assert.deepEqual(states, [CHM_FSM_STATES.LOADING_TOPIC_SOFT, CHM_FSM_STATES.READY]);
  assert.equal(fsm.getSnapshot().topicHtml, '<p>b.htm</p>');
  fsm.dispose();
});

test('CHM FSM: rapid clicks discard stale out-of-order responses', async () => {
  const fsm = createChmPreviewFsm({
    softDelayMs: 150,
    async fetchMeta() {
      return { title: '手册', defaultTopic: 'a.htm', encoding: 'utf-8', toc: [], flatTopics: ['a.htm', 'b.htm', 'c.htm'] };
    },
    async fetchTopic(_path, topic) {
      if (topic === 'b.htm') await delay(80);
      else await delay(10);
      return { topic, title: topic, html: `<p>${topic}</p>`, prevTopic: null, nextTopic: null };
    },
  });

  await fsm.openFile('/docs/a.chm');
  const p1 = fsm.selectTopic('b.htm');
  const p2 = fsm.selectTopic('c.htm');
  await Promise.all([p1, p2]);

  assert.equal(fsm.getSnapshot().currentTopic, 'c.htm');
  assert.equal(fsm.getSnapshot().topicHtml, '<p>c.htm</p>');
  fsm.dispose();
});

test('CHM FSM: error state recovers via retry', async () => {
  let failOnce = true;
  const fsm = createChmPreviewFsm({
    softDelayMs: 50,
    async fetchMeta() {
      if (failOnce) {
        failOnce = false;
        throw new Error('临时错误');
      }
      return { title: '恢复成功', defaultTopic: 'a.htm', encoding: 'utf-8', toc: [], flatTopics: ['a.htm'] };
    },
    async fetchTopic(_path, topic) {
      return { topic, title: 'A', html: '<p>ok</p>', prevTopic: null, nextTopic: null };
    },
  });

  const first = await fsm.openFile('/docs/a.chm');
  assert.equal(first, false);
  assert.equal(fsm.getSnapshot().state, CHM_FSM_STATES.ERROR_META);

  const second = await fsm.retry();
  assert.equal(second, true);
  assert.equal(fsm.getSnapshot().state, CHM_FSM_STATES.READY);
  assert.equal(fsm.getSnapshot().title, '恢复成功');
  fsm.dispose();
});
