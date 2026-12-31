import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcile } from '../ui/memory.js';

const snapshot = { kb: 'book', path: '/memory', files: { 'chapters/a.md': 'hash' } };
const connector = { id: 'folder', kind: 'Folder', targetPath: snapshot.path, enabled: true, filePattern: '*.md' };
const plan = { isComplete: true, diskCount: 1, errors: [], ambiguous: [], excludedByRule: [],
  retainedIndexPaths: [], deferredPaths: [], diskOnly: [], indexOnly: [], parseFailures: [], modified: [], planToken: 'token' };

test('unchanged folder skips job, changes require a token and another preview', async () => {
  let dirty = false, jobs = 0;
  const request = async (path, body) => {
    if (path.endsWith('/connectors')) return [connector];
    if (path.endsWith('/reconciliation')) return dirty ? { ...plan, modified: Object.keys(snapshot.files) } : plan;
    assert.equal(path, 'knowledge-bases/book/jobs');
    assert.deepEqual(body, { connectorId: 'folder', reconciliationToken: 'token', confirmReconciliation: false });
    jobs++;
    dirty = false;
    return { status: 4 };
  };
  await reconcile(snapshot, false, request);
  assert.equal(jobs, 0);
  dirty = true;
  await reconcile(snapshot, false, request);
  assert.equal(jobs, 1);
});

test('wrong root, incomplete scan, missing token and deletions never auto-submit', async () => {
  for (const change of [{ isComplete: false }, { indexOnly: ['lost.md'] }, { modified: ['a'], planToken: null }]) {
    await assert.rejects(reconcile(snapshot, false, async path => {
      if (path.endsWith('/connectors')) return [connector];
      assert.ok(path.endsWith('/reconciliation'));
      return { ...plan, ...change };
    }), /目录|确认|令牌/);
  }
  await assert.rejects(reconcile(snapshot, false, async () => [{ ...connector, targetPath: '/' }]), /Folder/);
});
