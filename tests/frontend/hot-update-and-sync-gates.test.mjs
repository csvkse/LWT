import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  buildHotBundleManifest,
  isLocalSelfTarget,
  parseEnvFile,
  resolveDotnet10Executable,
  resolveTargetContainerName,
  resolveTargetEnvFile,
  validateContainerName,
  verifyActivatedSlot,
  withSshKey,
} from '../../scripts/hot-update-bundle.mjs';
import { stripTerminalNoise, remoteProbePort } from '../../scripts/hot-update-plugin.mjs';
import { compareHashMaps } from '../../scripts/check-wwwroot-sync.mjs';

const SYNC_SCRIPT = new URL('../../scripts/check-wwwroot-sync.mjs', import.meta.url).pathname;
const GUARD_URL = new URL('../../scripts/check-self-container-guard.cjs', import.meta.url);
const HOT_URL = new URL('../../scripts/hot-update-bundle.mjs', import.meta.url);
const AGENTS_URL = new URL('../../AGENTS.md', import.meta.url);

test('HOTBUNDLE-01: resolveDotnet10Executable 跳过非 10.x SDK 并优先选择 /usr/share/dotnet/dotnet', () => {
  const picked = resolveDotnet10Executable({
    exists: (p) => p === '/usr/share/dotnet/dotnet',
    execSync: (bin) => (bin === '/usr/share/dotnet/dotnet' ? '10.0.405 [/usr/share/dotnet/sdk]\n' : '11.0.100 [/sdk]\n'),
  });
  assert.equal(picked.bin, '/usr/share/dotnet/dotnet');
  assert.match(picked.sdks[0], /^10\./);

  const missing = resolveDotnet10Executable({
    exists: () => false,
    execSync: () => '11.0.100 [/sdk]\n',
  });
  assert.equal(missing.bin, '');
});

test('HOTBUNDLE-02: manifest 结构、env 解析与自容器识别正确', () => {
  const env = parseEnvFile('DEPLOY_HOST=10.126.1.70\nWEB_PORT=5272\n# comment\nWEB_ADMIN_USER="admin"\n');
  assert.equal(env.DEPLOY_HOST, '10.126.1.70');
  assert.equal(env.WEB_PORT, '5272');
  assert.equal(env.WEB_ADMIN_USER, 'admin');

  const manifest = buildHotBundleManifest({ version: 'v-test', commit: 'abc1234', arch: 'amd64', libc: 'glibc', frontendFileCount: 390 });
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.runtimeMode, 'jit');
  assert.equal(manifest.layers.frontend.fileCount, 390);
  assert.equal(manifest.entry.command, '/usr/share/dotnet/dotnet');

  const self = { inContainer: true, isLwtContainer: true, trustedHostPorts: ['10.126.1.70:5272'] };
  assert.equal(isLocalSelfTarget({ DEPLOY_HOST: '10.126.1.70', WEB_PORT: '5272' }, self), true);
  assert.equal(isLocalSelfTarget({ DEPLOY_HOST: '10.126.1.71', WEB_PORT: '5272' }, self), false);
});

test('WWWROOT-SYNC-01: 精准拦截缺失/漂移文件，全量一致放行', () => {
  const diff = compareHashMaps({ a: '111', b: '222', c: '333' }, { a: '111', b: '999' });
  assert.equal(diff.ok, false);
  assert.deepEqual(diff.missing, ['c']);
  assert.deepEqual(diff.stale, ['b']);

  const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-sync-a-'));
  const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-sync-b-'));
  try {
    fs.writeFileSync(path.join(tmpA, 'app.css'), 'body{}');
    fs.writeFileSync(path.join(tmpB, 'app.css'), 'body{}');
    execFileSync('node', [SYNC_SCRIPT, '--local-dir', tmpA, '--target-dir', tmpB]);

    fs.writeFileSync(path.join(tmpB, 'app.css'), 'body{color:red}');
    let exitCode = 0;
    try {
      execFileSync('node', [SYNC_SCRIPT, '--local-dir', tmpA, '--target-dir', tmpB], { stdio: 'pipe' });
    } catch (err) {
      exitCode = err.status;
    }
    assert.equal(exitCode, 2, '存在漂移必须返回退出码 2');
  } finally {
    fs.rmSync(tmpA, { recursive: true, force: true });
    fs.rmSync(tmpB, { recursive: true, force: true });
  }
});

test('HOTBUNDLE-03: 默认 detachPlugins=true 且门禁/文档已交叉引用', async () => {
  const [hot, guard, agents] = await Promise.all([
    readFile(HOT_URL, 'utf8'),
    readFile(GUARD_URL, 'utf8'),
    readFile(AGENTS_URL, 'utf8'),
  ]);
  assert.match(hot, /detachPlugins:\s*true/);
  assert.match(hot, /copyDirExcludingNodeModules\(WWWROOT_SRC,\s*wwwOut\)/);
  assert.match(guard, /hot-update-bundle\.mjs/);
  assert.match(agents, /hot-update-bundle\.mjs/);
  assert.match(agents, /check-wwwroot-sync\.mjs/);
});

test('HOTBUNDLE-04: verifyActivatedSlot 拦截静默回滚，匹配槽位放行', () => {
  assert.deepEqual(verifyActivatedSlot({ runningSlotId: 'slot-new' }, 'slot-new'), { ok: true, actual: 'slot-new' });
  assert.throws(
    () => verifyActivatedSlot({ runningSlotId: 'slot-old', lastRollbackReason: 'health check timeout' }, 'slot-new'),
    /期望 slot-new.*实际运行 slot-old.*health check timeout/,
  );
});

test('HOTBUNDLE-05: resolveTargetEnvFile 严格返回规范名 .env.<env>.<node> 且无历史名兜底', () => {
  assert.equal(resolveTargetEnvFile('pfd70'), 'env/.env.prodfordev.70');
  assert.equal(resolveTargetEnvFile('pfd71'), 'env/.env.prodfordev.71');
  assert.equal(resolveTargetEnvFile('dev'), 'env/.env.dev.70');
  assert.equal(resolveTargetEnvFile('prod'), 'env/.env.prod.60');
  assert.equal(resolveTargetEnvFile('unknown'), '');
});

test('HOTBUNDLE-06: resolveTargetContainerName 防止 dev 误推生产容器并拦截非法容器名', () => {
  assert.equal(resolveTargetContainerName('dev', { DOCKER_CONTAINER_NAME: 'linuxwebtool' }), 'linuxwebtool-dev');
  assert.equal(resolveTargetContainerName('dev', { DOCKER_CONTAINER_NAME: 'linuxwebtool-dev' }), 'linuxwebtool-dev');
  assert.equal(resolveTargetContainerName('pfd71', { DOCKER_CONTAINER_NAME: 'linuxwebtool-prodfordev' }), 'linuxwebtool-prodfordev');
  assert.equal(resolveTargetContainerName('prod', { DOCKER_CONTAINER_NAME: 'linuxwebtool' }), 'linuxwebtool');
  assert.equal(resolveTargetContainerName('dev', { DOCKER_CONTAINER_NAME: 'linuxwebtool' }, 'custom-dev'), 'custom-dev');
  assert.throws(() => validateContainerName('linuxwebtool; rm -rf /'), /非法容器名/);
});

test('HOTBUNDLE-07: hot-update-bundle 与 deploy-remote.ps1 流式传输、临时目录清理与切链防静默回滚契约', async () => {
  const deployUrl = new URL('../../scripts/deploy-remote.ps1', import.meta.url);
  const [hot, deploy] = await Promise.all([
    readFile(HOT_URL, 'utf8'),
    readFile(deployUrl, 'utf8'),
  ]);
  assert.doesNotMatch(hot, /fs\.readFileSync\(tarPath\)/);
  assert.match(hot, /streamFileToSsh\(/);
  assert.match(hot, /withSshKey\(/);
  assert.match(hot, /rm -rf \$\{remoteStageDir\}/);

  assert.doesNotMatch(deploy, /cmd\s+\/c/i);
  assert.match(deploy, /-not \$containerName\.EndsWith\("-dev"\)/);
  assert.match(deploy, /Invoke-SelfUpdateActivateWithRetry/);
  assert.match(deploy, /Assert-SelfUpdateSlotActive/);
  assert.match(deploy, /--exclude=node_modules/);
  assert.match(deploy, /rm -rf \$remoteStageDir/);
  assert.match(deploy, /Wait-SelfUpdateHealth \$selfUpdateWaitSec/);
});

test('HOTPLUGIN-01: hot-update-plugin 复用共享 SSH/容器助手、无 bash -c 展开漏洞并修正 dev 容器名', async () => {
  const pluginScriptUrl = new URL('../../scripts/hot-update-plugin.mjs', import.meta.url);
  const src = await readFile(pluginScriptUrl, 'utf8');
  assert.match(src, /resolveTargetContainerName/);
  assert.match(src, /streamFileToSsh/);
  assert.match(src, /withSshKey/);
  assert.doesNotMatch(src, /JSON\.stringify\(remoteCmd\)/);
  assert.match(src, /预检登录失败/);

  const tempEnvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-hotplugin-test-'));
  const fakeEnvPath = path.join(tempEnvDir, '.env.dev.70');
  fs.writeFileSync(fakeEnvPath, 'DEPLOY_HOST=127.0.0.1\nLWT_HOST_EXTERNAL_PORT=5271\nSSH_PRIVATE_KEY="DUMMY"\n', 'utf8');
  try {
    const out = execFileSync('node', [pluginScriptUrl.pathname, '--plugin', 'remote-build', '--target', 'dev', '--env', fakeEnvPath, '--dry-run'], {
      encoding: 'utf8',
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.container, 'linuxwebtool-dev');
    assert.equal(parsed.envFile, fakeEnvPath);
  } finally {
    fs.rmSync(tempEnvDir, { recursive: true, force: true });
  }
});

test('HOTBUNDLE-08: withSshKey 同时兼容同步与异步回调，且 Promise 结束后必定清理私钥', async () => {
  const fakeEnv = { _PRIVATE_KEY: '-----BEGIN TEST KEY-----\nDUMMY\n-----END TEST KEY-----\n' };

  let syncKeyPath = '';
  const syncVal = withSshKey(fakeEnv, (kp) => {
    syncKeyPath = kp;
    assert.equal(fs.existsSync(kp), true);
    return 42;
  });
  assert.equal(syncVal, 42);
  assert.equal(fs.existsSync(syncKeyPath), false, '同步回调结束后必须立即删除临时私钥');

  let asyncKeyPath = '';
  const asyncVal = await withSshKey(fakeEnv, async (kp) => {
    asyncKeyPath = kp;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fs.existsSync(kp), true, '异步回调 await 后临时私钥仍应存在');
    return 'ok';
  });
  assert.equal(asyncVal, 'ok');
  assert.equal(fs.existsSync(asyncKeyPath), false, '异步回调 resolve 后必须删除临时私钥');

  let rejectKeyPath = '';
  await assert.rejects(
    withSshKey(fakeEnv, async (kp) => {
      rejectKeyPath = kp;
      await new Promise((r) => setTimeout(r, 10));
      throw new Error('boom');
    }),
    /boom/,
  );
  assert.equal(fs.existsSync(rejectKeyPath), false, '异步回调 reject 后必须删除临时私钥');
});

test('HOTPLUGIN-02: stripTerminalNoise 清除 OSC 133 / ANSI / CRLF 控制序列', () => {
  const noisy = '\x1b]133;C\x07\x1b[32m200\x1b[0m\r\n\x1b]133;D;0\x07';
  assert.equal(stripTerminalNoise(noisy).trim(), '200');
  const titleSeq = '\x1b]0;root@host\x074190921\r\n';
  assert.equal(stripTerminalNoise(titleSeq).trim(), '4190921');
});

test('ACC-NO-HARDCODED-TARGET: acceptance-cases.json（含 base64 解码脚本）禁止硬编码容器名与节点端口', () => {
  const casesPath = new URL('../../scripts/acceptance-cases.json', import.meta.url);
  const manifest = JSON.parse(fs.readFileSync(casesPath, 'utf8'));
  const violations = [];
  for (const c of manifest.cases || []) {
    for (const step of c.steps || []) {
      const cmd = String(step.command || '');
      let textToCheck = cmd;
      const b64Match = cmd.match(/echo\s+([A-Za-z0-9+/=]{20,})\s*\|\s*base64\s+-d/);
      if (b64Match) {
        textToCheck += '\n' + Buffer.from(b64Match[1], 'base64').toString('utf8');
      }
      if (/\blinuxwebtool-(?:dev|prodfordev)\b/.test(textToCheck)) {
        violations.push(`${c.id}: 硬编码容器名（请改用 {{CONTAINER}}）`);
      }
      if (/127\.0\.0\.1:(?:5270|5271|5272)\b/.test(textToCheck)) {
        violations.push(`${c.id}: 硬编码本地端口（请改用 {{PORT}} 或 {{BASE_URL}}）`);
      }
      if (/\b10\.126\.1\.(?:60|70|71)\b/.test(textToCheck)) {
        violations.push(`${c.id}: 硬编码节点 IP（请改用 {{BASE_URL}}）`);
      }
    }
  }
  assert.deepEqual(violations, [], `验收用例存在硬编码目标:\n${violations.join('\n')}`);
});

test('HOTPLUGIN: only probe the allocated listener after a port conflict', () => {
  assert.equal(remoteProbePort({ allocatedPort: 18107, port: 18105 }, 18105), 18107);
  assert.throws(() => remoteProbePort({ allocatedPort: null, port: 18105 }, 18105));
  assert.equal(remoteProbePort({}, undefined), null);
});
