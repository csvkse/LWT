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
} from '../../scripts/hot-update-bundle.mjs';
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

  const out = execFileSync('node', [pluginScriptUrl.pathname, '--plugin', 'remote-build', '--target', 'dev', '--dry-run'], {
    encoding: 'utf8',
  });
  const parsed = JSON.parse(out);
  assert.equal(parsed.container, 'linuxwebtool-dev');
  assert.equal(parsed.envFile, 'env/.env.dev.70');
});
