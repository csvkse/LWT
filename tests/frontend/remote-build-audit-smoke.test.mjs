import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  createAuditSession,
  redactSensitiveText,
  redactObject,
  pruneAuditRuns,
  verifyArtifactSha256,
  generateRunId,
} from '../../scripts/remote-build-audit.mjs';
import { verifyProbeMatchesTags } from '../../scripts/build-remote-first.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

function makeTempDir(prefix = 'lwt-rb-audit-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('redactSensitiveText masks tokens, passwords, and private keys', () => {
  const raw = [
    'LWT_API_KEY=sk_test_1234567890abcdef',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
    'DEPLOY_SSH_PASSWORD="super-secret-value!"',
    '-----BEGIN OPENSSH PRIVATE KEY-----\nabc123\ndef456\n-----END OPENSSH PRIVATE KEY-----', // security-gate:ignore SEC-PRIVATE-KEY reason=redaction-test-fixture
  ].join('\n');
  const clean = redactSensitiveText(raw);
  assert.ok(!clean.includes('sk_test_1234567890abcdef'));
  assert.ok(!clean.includes('eyJhbGciOiJIUzI1NiJ9'));
  assert.ok(!clean.includes('super-secret-value!'));
  assert.ok(!clean.includes('abc123'));
  assert.ok(clean.includes('<REDACTED>'));
});

test('redactObject masks sensitive nested keys without mutating source', () => {
  const src = {
    host: '10.126.1.77', // security-gate: allow-lan-ip
    apiKey: 'secret-key-xyz',
    nested: {
      password: 'my-password',
      token: 'tok-999',
      safe: 'hello',
    },
  };
  const out = redactObject(src);
  assert.equal(out.host, '10.126.1.77');
  assert.equal(out.apiKey, '<REDACTED>');
  assert.equal(out.nested.password, '<REDACTED>');
  assert.equal(out.nested.token, '<REDACTED>');
  assert.equal(out.nested.safe, 'hello');
  assert.equal(src.apiKey, 'secret-key-xyz');
});

test('createAuditSession writes audit.json atomically with 0600 mode', () => {
  const root = makeTempDir();
  try {
    const session = createAuditSession({
      rootDir: root,
      script: 'test-script.mjs',
      argv: ['--api-key', 'should-be-redacted'],
      writeLog: () => {},
    });
    session.recordPhase('probe', 42, 'ok');
    session.setResult({ ok: true, decision: 'remote', exitCode: 0 });
    const res = session.finalize();
    assert.ok(res && res.auditPath);
    assert.ok(fs.existsSync(res.auditPath));
    const parsed = JSON.parse(fs.readFileSync(res.auditPath, 'utf8'));
    assert.equal(parsed.schemaVersion, 1);
    assert.equal(parsed.runId, session.runId);
    assert.equal(parsed.result.ok, true);
    assert.ok(!JSON.stringify(parsed).includes('should-be-redacted'));
    if (process.platform !== 'win32') {
      const mode = fs.statSync(res.auditPath).mode & 0o777;
      assert.equal(mode, 0o600);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createAuditSession degrades gracefully when audit root is not writable', () => {
  const tmp = makeTempDir();
  const fileAsRoot = path.join(tmp, 'not-a-dir');
  fs.writeFileSync(fileAsRoot, 'blocker');
  const warnings = [];
  try {
    const session = createAuditSession({
      rootDir: fileAsRoot,
      script: 'test-script.mjs',
      writeLog: (msg) => warnings.push(msg),
    });
    session.setResult({ ok: true, exitCode: 0 });
    const res = session.finalize();
    assert.equal(res.auditPath, null);
    assert.equal(res.status, 'degraded');
    assert.ok(warnings.length >= 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('pruneAuditRuns keeps newest maxRuns directories', () => {
  const root = makeTempDir();
  try {
    for (let i = 1; i <= 5; i++) {
      const d = path.join(root, `20261222T00000${i}Z-run-${i}`);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'audit.json'), '{}');
      const t = new Date(Date.now() - (10 - i) * 60_000);
      fs.utimesSync(d, t, t);
    }
    const res = pruneAuditRuns(root, { maxRuns: 2, maxAgeDays: 365 });
    assert.equal(res.removed.length, 3);
    const remaining = fs.readdirSync(root).sort();
    assert.equal(remaining.length, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('verifyArtifactSha256 detects match and mismatch', () => {
  const dir = makeTempDir();
  try {
    const file = path.join(dir, 'hello.bin');
    const data = Buffer.from('remote-build-audit-test');
    fs.writeFileSync(file, data);
    const sha = crypto.createHash('sha256').update(data).digest('hex');

    const ok = verifyArtifactSha256({ path: 'hello.bin', sha256: sha }, { baseDir: dir });
    assert.equal(ok.exists, true);
    assert.equal(ok.verified, true);
    assert.equal(ok.actualSha256, sha);

    const bad = verifyArtifactSha256({ path: 'hello.bin', sha256: '0'.repeat(64) }, { baseDir: dir });
    assert.equal(bad.exists, true);
    assert.equal(bad.verified, false);
    assert.equal(bad.error, 'sha256_mismatch');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('generateRunId produces unique non-empty ids', () => {
  const a = generateRunId();
  const b = generateRunId();
  assert.ok(a.length > 10);
  assert.notEqual(a, b);
});

test('run-remote-build-smoke.mjs --dry-run outputs valid JSON plan', () => {
  const out = execFileSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts/run-remote-build-smoke.mjs'), '--dry-run'],
    { encoding: 'utf8' }
  );
  const report = JSON.parse(out);
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.mode, 'dry_run');
  assert.ok(Array.isArray(report.nodes));
  assert.ok(report.summary.nodesTotal >= 1);
});

test('build-remote-first.mjs --help exits cleanly and documents new flags', () => {
  const out = execFileSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts/build-remote-first.mjs'), '--help'],
    { encoding: 'utf8' }
  );
  assert.ok(out.includes('--no-audit'));
  assert.ok(out.includes('--verify-artifacts'));
});

test('verifyProbeMatchesTags accepts sdk-* tags when probe reports tools', () => {
  const probe = {
    os: 'linux',
    osId: 'debian',
    arch: 'amd64',
    libc: 'glibc',
    dockerDaemonOk: true,
    tools: {
      dotnet: '10.0.100',
      go: 'go version go1.24.0 linux/amd64',
      node: 'v22.16.0',
      gcc: 'gcc (Debian 14.2.0) 14.2.0',
    },
  };
  const res = verifyProbeMatchesTags(probe, [
    'linux', 'amd64', 'glibc', 'docker',
    'sdk-dotnet', 'sdk-go', 'sdk-node', 'sdk-gcc',
  ]);
  assert.equal(res.ok, true);
  assert.deepEqual(res.missing, []);
  assert.deepEqual(res.reasons, []);
});

test('verifyProbeMatchesTags reports explicit reasons when sdk tools are missing', () => {
  const probe = {
    os: 'linux',
    osId: 'debian',
    arch: 'amd64',
    libc: 'glibc',
    dockerDaemonOk: false,
    tools: {
      dotnet: '10.0.100',
      go: '',
      node: '   ',
    },
  };
  const res = verifyProbeMatchesTags(probe, ['sdk-dotnet', 'sdk-go', 'sdk-node', 'sdk-gcc']);
  assert.equal(res.ok, false);
  assert.deepEqual(res.missing, ['sdk-go', 'sdk-node', 'sdk-gcc']);
  assert.ok(res.reasons.includes('probe 缺少 go 工具链 (tag=sdk-go)'));
  assert.ok(res.reasons.includes('probe 缺少 node 工具链 (tag=sdk-node)'));
  assert.ok(res.reasons.includes('probe 缺少 gcc 工具链 (tag=sdk-gcc)'));
  assert.ok(!res.missing.includes('sdk-dotnet'));
});

test('verifyProbeMatchesTags keeps existing linux/docker validation and rejects missing tools object', () => {
  const res = verifyProbeMatchesTags(
    { os: 'linux', arch: 'amd64', libc: 'glibc', dockerDaemonOk: false, tools: {} },
    ['linux', 'docker', 'sdk-dotnet']
  );
  assert.equal(res.ok, false);
  assert.deepEqual(res.missing, ['docker', 'sdk-dotnet']);
  assert.ok(res.reasons.includes('probe 缺少 dotnet 工具链 (tag=sdk-dotnet)'));

  const noTools = verifyProbeMatchesTags({ os: 'linux', arch: 'amd64', libc: 'glibc' }, ['linux', 'sdk-gcc']);
  assert.equal(noTools.ok, false);
  assert.deepEqual(noTools.missing, ['sdk-gcc']);
});
