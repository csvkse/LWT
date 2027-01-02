'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createRuntime } = require('../lib/runtime');
const {
  isExactSemver,
  compareSemverDesc,
  createNpmVersionSource,
  createGithubReleaseVersionSource,
  resolveRequestedVersion
} = require('../lib/versions');

test('compareSemverDesc orders release above prerelease and higher versions first', () => {
  const input = ['0.2.2-rc.5', '1.0.0-rc.1', '1.0.0', '0.4.0-rc.2', '0.4.1-alpha.2'];
  const sorted = [...input].sort(compareSemverDesc);
  assert.deepEqual(sorted, ['1.0.0', '1.0.0-rc.1', '0.4.1-alpha.2', '0.4.0-rc.2', '0.2.2-rc.5']);
});

test('isExactSemver distinguishes semver from dist-tags', () => {
  assert.equal(isExactSemver('0.4.0-rc.2'), true);
  assert.equal(isExactSemver('1.37.13'), true);
  assert.equal(isExactSemver('latest'), false);
  assert.equal(isExactSemver('alpha'), false);
  assert.equal(isExactSemver('auto'), false);
});

test('createNpmVersionSource caches and sorts versions', async () => {
  let calls = 0;
  const src = createNpmVersionSource({
    packageName: '@deepseek-ai/dsh',
    getRegistry: () => 'https://registry.npmmirror.com',
    fetchFn: async () => {
      calls += 1;
      return {
        status: 200,
        headers: {},
        data: {
          'dist-tags': { latest: '0.4.0-rc.2', alpha: '0.4.1-alpha.2' },
          versions: { '0.2.2-rc.5': {}, '0.4.0-rc.2': {}, '0.4.1-alpha.2': {} }
        }
      };
    }
  });

  const first = await src.fetchVersions();
  assert.equal(first.latest, '0.4.0-rc.2');
  assert.deepEqual(first.versions, ['0.4.1-alpha.2', '0.4.0-rc.2', '0.2.2-rc.5']);
  await src.fetchVersions();
  assert.equal(calls, 1);
  await src.fetchVersions({ refresh: true });
  assert.equal(calls, 2);
});

test('resolveRequestedVersion skips registry for exact semver and resolves tags', async () => {
  const src = createNpmVersionSource({
    packageName: '@deepseek-ai/dsh',
    getRegistry: () => 'https://registry.npmmirror.com',
    fetchFn: async () => ({
      status: 200,
      headers: {},
      data: { 'dist-tags': { latest: '0.4.0-rc.2', alpha: '0.4.1-alpha.2' }, versions: {} }
    })
  });
  assert.deepEqual(await resolveRequestedVersion('0.2.2-rc.5', src), { version: '0.2.2-rc.5', resolvedFromTag: null });
  const r = await resolveRequestedVersion('latest', src);
  assert.equal(r.version, '0.4.0-rc.2');
  assert.equal(r.resolvedFromTag, 'latest');
});

test('createGithubReleaseVersionSource parses tags and respects 429 cooldown', async () => {
  let calls = 0;
  const src = createGithubReleaseVersionSource({
    repo: 'example/orca',
    fetchFn: async () => {
      calls += 1;
      if (calls === 1) {
        return {
          status: 200,
          headers: {},
          data: [
            { tag_name: 'v1.4.315', draft: false, prerelease: false },
            { tag_name: 'v1.5.0-rc.1', draft: false, prerelease: true }
          ]
        };
      }
      const err = new Error('HTTP 429');
      err.status = 429;
      err.headers = { 'retry-after': '60' };
      throw err;
    }
  });
  const first = await src.fetchVersions();
  assert.equal(first.latest, '1.4.315');
  assert.deepEqual(first.versions, ['1.5.0-rc.1', '1.4.315']);
});

test('runtime staging commit and pruneVersions(keep, maxKept) isolate backups', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-rt-ver-'));
  try {
    const rt = createRuntime({ volumeDir: tmp, cacheTtlMs: 0 });
    for (const v of ['1.0.0', '1.1.0', '1.2.0', '1.3.0']) {
      const staged = rt.createStagingDir(v);
      fs.writeFileSync(path.join(staged, 'marker.txt'), v);
      rt.commitVersionTree(staged, v);
      rt.activateVersion(v);
    }
    const removed = rt.pruneVersions('1.3.0', 3);
    assert.equal(removed.length, 1);
    assert.equal(rt.listVersions().length, 3);
    rt.cleanupTransientDirs();
    assert.equal(fs.existsSync(rt.stagingDir), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
