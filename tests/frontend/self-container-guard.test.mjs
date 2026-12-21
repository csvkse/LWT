import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { evaluateSelfContainerGuard } = require('../../scripts/check-self-container-guard.cjs');

const GUARD_PATH = new URL('../../scripts/check-self-container-guard.cjs', import.meta.url).pathname;
const DEPLOY_URL = new URL('../../scripts/deploy-remote.ps1', import.meta.url);
const VERIFY_URL = new URL('../../scripts/verify-fast.ps1', import.meta.url);
const AGENTS_URL = new URL('../../AGENTS.md', import.meta.url);

function pfd70Deps() {
  return {
    hostname: 'e6e7c7b3087b',
    env: {
      HOSTNAME: 'e6e7c7b3087b',
      LWT_HOST_PUBLIC_IP: '10.126.1.70',
      LWT_HOST_EXTERNAL_PORT: '5272',
      LWT_HOST_INTERNAL_PORT: '5270',
      LWT_HOST_BASE_URL: 'http://10.126.1.70:5272',
      LWT_TRUSTED_HOSTS: '10.126.1.70:5272,10.126.1.70:5270,127.0.0.1:5272,localhost:5272',
    },
    exists: (p) => p === '/.dockerenv' || p === '/app/LinuxWebTool.WebHost.dll',
    readFile: () => '0::/../../init.scope',
  };
}

test('SELF-GUARD-01: 拦截容器内对自身 host:port 或 ID 的同步停机/替换操作', () => {
  const byHostPort = evaluateSelfContainerGuard({
    action: 'swap',
    targetHost: '10.126.1.70',
    targetPort: '5272',
    targetContainer: 'linuxwebtool-prodfordev',
  }, pfd70Deps());
  assert.equal(byHostPort.allowed, false);
  assert.equal(byHostPort.reason, 'matched-host-port');
  assert.match(byHostPort.message, /HotBundle -DetachPlugins/);

  const byId = evaluateSelfContainerGuard({
    action: 'stop',
    targetId: 'e6e7c7b3087b123456',
  }, pfd70Deps());
  assert.equal(byId.allowed, false);
  assert.equal(byId.reason, 'matched-container-id');

  const byCmd = evaluateSelfContainerGuard({
    command: 'docker stop -t 10 linuxwebtool-prodfordev && docker rename linuxwebtool-prodfordev bak',
    targetHost: '10.126.1.70',
    targetPort: '5272',
    targetContainer: 'linuxwebtool-prodfordev',
  }, pfd70Deps());
  assert.equal(byCmd.allowed, false);

  const byCmdNoHost = evaluateSelfContainerGuard({
    command: 'docker rm -f linuxwebtool-prodfordev',
    targetContainer: 'linuxwebtool-prodfordev',
  }, pfd70Deps());
  assert.equal(byCmdNoHost.allowed, false);
});

test('SELF-GUARD-02: 放行跨节点、安全热更通道、宿主机脱离会话执行、外部终端与显式覆盖', () => {
  assert.equal(evaluateSelfContainerGuard({
    action: 'swap',
    targetHost: '10.126.1.71',
    targetPort: '5272',
    targetContainer: 'linuxwebtool-prodfordev',
  }, pfd70Deps()).allowed, true, 'pfd70 操作 pfd71 允许');

  assert.equal(evaluateSelfContainerGuard({
    action: 'frontend-only',
    targetHost: '10.126.1.70',
    targetPort: '5272',
    targetContainer: 'linuxwebtool-prodfordev',
  }, pfd70Deps()).allowed, true, '前端热更允许');

  assert.equal(evaluateSelfContainerGuard({
    action: 'hot-bundle',
    targetHost: '10.126.1.70',
    targetPort: '5272',
  }, pfd70Deps()).allowed, true, 'HotBundle 允许');

  assert.equal(evaluateSelfContainerGuard({
    command: 'setsid nohup python3 /tmp/pfd70-swap.py </dev/null >/tmp/pfd70-swap.log 2>&1 &',
    targetHost: '10.126.1.70',
    targetPort: '5272',
    targetContainer: 'linuxwebtool-prodfordev',
  }, pfd70Deps()).allowed, true, '宿主机脱离会话执行允许');

  assert.equal(evaluateSelfContainerGuard({
    action: 'swap',
    targetHost: '10.126.1.70',
    targetPort: '5272',
    targetContainer: 'linuxwebtool-prodfordev',
    allowSelfRestart: true,
  }, pfd70Deps()).allowed, true, '显式覆盖允许');

  const outsideDeps = { hostname: 'dev-pc', env: {}, exists: () => false, readFile: () => '' };
  assert.equal(evaluateSelfContainerGuard({
    action: 'swap',
    targetHost: '10.126.1.70',
    targetPort: '5272',
    targetContainer: 'linuxwebtool-prodfordev',
  }, outsideDeps).allowed, true, '宿主机或外部终端允许');
});

test('SELF-GUARD-03: CLI 在当前真实容器环境正确返回退出码 2（自身）/ 0（他节点）', () => {
  // 对他节点（10.126.1.99:5272）应放行
  execFileSync('node', [GUARD_PATH, '--action', 'swap', '--target-host', '10.126.1.99', '--target-port', '5272', '--target-container', 'other']);

  // 若当前运行在 LWT 容器内，对自身 HOST:PORT 必须以 exit 2 拦截
  if (process.env.LWT_HOST_PUBLIC_IP && process.env.LWT_HOST_EXTERNAL_PORT) {
    let exitCode = 0;
    try {
      execFileSync('node', [
        GUARD_PATH,
        '--action', 'swap',
        '--target-host', process.env.LWT_HOST_PUBLIC_IP,
        '--target-port', process.env.LWT_HOST_EXTERNAL_PORT,
        '--target-container', 'linuxwebtool-prodfordev',
      ], { stdio: 'pipe' });
    } catch (err) {
      exitCode = err.status;
    }
    assert.equal(exitCode, 2, '当前容器内对自身同步 swap 必须返回退出码 2');
  }
});

test('SELF-GUARD-04: deploy-remote.ps1、verify-fast.mjs 与 AGENTS.md 已接入硬门禁契约', async () => {
  const verifyMjsUrl = new URL('../../scripts/verify-fast.mjs', import.meta.url);
  const [deploy, verifyMjs, agents] = await Promise.all([
    readFile(DEPLOY_URL, 'utf8'),
    readFile(verifyMjsUrl, 'utf8'),
    readFile(AGENTS_URL, 'utf8'),
  ]);
  assert.match(deploy, /AllowSelfContainerRestart/);
  assert.match(deploy, /check-self-container-guard\.cjs/);
  assert.match(verifyMjs, /self-container-guard\.test\.mjs/);
  assert.match(agents, /自宿主容器防自杀门禁/);
  assert.match(agents, /check-self-container-guard\.cjs/);
});
