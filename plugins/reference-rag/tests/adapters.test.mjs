import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createAdapter } = require('../lib/adapters');
const { detectHardwareProfile } = require('../lib/strategies/hardware');
const { validateKnowledgeSourcePath } = require('../lib/config');

test('Adapter factory resolves all three modes', () => {
  assert.equal(createAdapter('embedded-remote', { volumeDir: '/tmp/v' }).name, 'embedded-remote');
  assert.equal(createAdapter('external-endpoint').name, 'external-endpoint');
  assert.equal(createAdapter('docker-sidecar', { volumeDir: '/tmp/v' }).name, 'docker-sidecar');
});

test('EmbeddedRemoteProcessAdapter sets memory hard limit and anti-flapping env vars', () => {
  const adapter = createAdapter('embedded-remote', { volumeDir: '/tmp/rag-vol', webPort: 18127 });
  const env = adapter.buildChildEnv({
    gcHeapHardLimitMb: 384,
    indexerDebounceMs: 1500,
    indexerConcurrency: 2,
    enableBm25Fallback: true
  }, { upstreamApiKey: 'sk-test-placeholder-123456' });

  assert.equal(env.DOTNET_GCServer, '0');
  assert.equal(env.DOTNET_GCHeapHardLimit, '0x18000000');
  assert.equal(env.REFERENCERAG_PROFILE, 'remote');
  assert.equal(env.REFERENCERAG_INDEXER_DEBOUNCE_MS, '1500');
  assert.equal(env.REFERENCERAG_ENABLE_BM25_FALLBACK, 'true');
});

test('Hardware strategy auto-detect chain falls back cleanly', () => {
  const cuda = detectHardwareProfile('auto', { hasNvidia: () => true, hasPath: () => false });
  assert.equal(cuda.id, 'cuda');

  const rocm = detectHardwareProfile('auto', { hasNvidia: () => false, hasPath: (p) => p === '/dev/kfd' || p === '/dev/dri' });
  assert.equal(rocm.id, 'rocm');

  const intel = detectHardwareProfile('auto', { hasNvidia: () => false, hasPath: (p) => p === '/dev/dri' });
  assert.equal(intel.id, 'intel');

  const cpu = detectHardwareProfile('auto', { hasNvidia: () => false, hasPath: () => false });
  assert.equal(cpu.id, 'cpu');
});

test('Knowledge source path whitelist blocks /etc and /root while allowing obsidian-vault', () => {
  const prev = process.env.LWT_VOLUME_OBSIDIAN_VAULT;
  process.env.LWT_VOLUME_OBSIDIAN_VAULT = '/tmp/mock-obsidian-vault';
  try {
    assert.equal(validateKnowledgeSourcePath('/etc/passwd', '/tmp/vol').ok, false);
    assert.equal(validateKnowledgeSourcePath('/root/.ssh', '/tmp/vol').ok, false);
    assert.equal(validateKnowledgeSourcePath('/data/lwt/works/notes', '/tmp/vol').ok, true);
    assert.equal(validateKnowledgeSourcePath('/tmp/mock-obsidian-vault/main', '/tmp/vol').ok, true);
  } finally {
    if (prev === undefined) delete process.env.LWT_VOLUME_OBSIDIAN_VAULT;
    else process.env.LWT_VOLUME_OBSIDIAN_VAULT = prev;
  }
});

test('embedded stop waits for process exit before a restart', async () => {
  const adapter = createAdapter('embedded-remote', { volumeDir: '/tmp/rag-test' });
  await adapter.start({ embeddedBinaryPath: process.execPath });
  const child = adapter.child;
  try {
    await adapter.stop();
    assert.ok(child.exitCode !== null || child.signalCode !== null);
    assert.equal(adapter.child, null);
  } finally {
    if (!child.killed) child.kill();
  }
});
