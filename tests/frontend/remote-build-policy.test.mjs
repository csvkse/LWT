import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  EXIT_ASK_USER_LOCAL,
  EXIT_OK,
  classifyHealthFailure,
  deriveAdminEnvFile,
  evaluateAutoStartGate,
  evaluateRemoteBuildGate,
  filterNodesByRequiredTags,
  loadBuildNodesConfig,
  sortBuildNodesByPriority,
  verifyProbeMatchesTags,
} from '../../scripts/build-remote-first.mjs';

const require = createRequire(import.meta.url);
const { checkCommand } = require('../../scripts/check-remote-build-guard.cjs');

const NODES_URL = new URL('../../scripts/remote-build-nodes.json', import.meta.url);
const AGENTS_URL = new URL('../../AGENTS.md', import.meta.url);
const CLAUDE_SETTINGS_URL = new URL('../../.claude/settings.json', import.meta.url);
const GUARD_PATH = new URL('../../scripts/check-remote-build-guard.cjs', import.meta.url).pathname;

test('RBF-01: 多节点优先级排序（跳过 disabled、数值升序、支持覆写）', () => {
  const sample = [
    { id: 'dev70', priority: 30, enabled: true },
    { id: 'pfd70', priority: 20, enabled: false },
    { id: 'pfd71', priority: 10, enabled: true },
    { id: 'arm-b', priority: 15, enabled: true },
    { id: 'arm-a', priority: 15, enabled: true },
  ];
  assert.deepEqual(
    sortBuildNodesByPriority(sample).map((n) => n.id),
    ['pfd71', 'arm-a', 'arm-b', 'dev70'],
  );
  assert.deepEqual(
    sortBuildNodesByPriority(sample, ['dev70', 'pfd71']).map((n) => n.id),
    ['dev70', 'pfd71', 'arm-a', 'arm-b'],
  );
});

test('RBF-02: Fail-Closed 门禁禁止静默回退本地构建，仅显式授权+原因放行', () => {
  const allDown = [
    { node: { id: 'pfd71', priority: 10 }, ok: false, reason: 'timeout' },
    { node: { id: 'pfd70', priority: 20 }, ok: false, reason: 'conn refused' },
  ];
  const blocked = evaluateRemoteBuildGate({ probeResults: allDown, allowLocal: false });
  assert.equal(blocked.decision, 'block_ask_user');
  assert.equal(blocked.exitCode, EXIT_ASK_USER_LOCAL);

  const missingReason = evaluateRemoteBuildGate({ probeResults: allDown, allowLocal: true, localReason: '   ' });
  assert.equal(missingReason.decision, 'block_ask_user');
  assert.equal(missingReason.exitCode, EXIT_ASK_USER_LOCAL);

  const approved = evaluateRemoteBuildGate({ probeResults: allDown, allowLocal: true, localReason: '用户已批准临时本地构建' });
  assert.equal(approved.decision, 'local');
  assert.equal(approved.exitCode, EXIT_OK);
});

test('RBF-03: 高优先级节点宕机时自动故障转移到次优先级健康节点', () => {
  const results = [
    { node: { id: 'pfd71', priority: 10 }, ok: false, reason: 'down' },
    { node: { id: 'pfd70', priority: 20 }, ok: true, reason: 'healthy' },
  ];
  const picked = evaluateRemoteBuildGate({ probeResults: results });
  assert.equal(picked.decision, 'remote');
  assert.equal(picked.selectedNode.id, 'pfd70');
  assert.equal(picked.exitCode, EXIT_OK);
});

test('RBF-04: remote-build-nodes.json 无秘密且 AGENTS.md 已固化 REMOTE-BUILD-FIRST 规则', async () => {
  const cfg = loadBuildNodesConfig();
  assert.equal(cfg.schemaVersion, 1);
  assert.equal(cfg.defaultPolicy, 'remote_first_ask_local');
  assert.ok(cfg.nodes.some((n) => n.id === 'pfd71' && n.enabled === true && Number.isFinite(n.priority)));

  const [rawCfg, agents] = await Promise.all([
    readFile(NODES_URL, 'utf8'),
    readFile(AGENTS_URL, 'utf8'),
  ]);
  assert.doesNotMatch(rawCfg, /lwt_live_|BEGIN [A-Z ]*PRIVATE KEY/);
  assert.match(agents, /REMOTE-BUILD-FIRST/);
  assert.match(agents, /build-remote-first\.mjs/);
  assert.match(agents, /remote-build-nodes\.json/);
  assert.match(agents, /check-remote-build-guard\.cjs/);
});

test('RBF-05: check-remote-build-guard 阻断直接本地构建及链式绕过，放行测试/远程/已授权回退', () => {
  const cleanEnv = {};
  assert.equal(checkCommand('dotnet build LinuxWebTool.slnx', cleanEnv).allowed, false);
  assert.equal(checkCommand('/usr/share/dotnet/dotnet publish src/LinuxWebTool.WebHost', cleanEnv).allowed, false);
  assert.equal(checkCommand('CGO_ENABLED=0 go build ./cmd/app', cleanEnv).allowed, false);
  assert.equal(checkCommand('docker build -t demo .', cleanEnv).allowed, false);
  // 链式绕过也必须拦截
  assert.equal(checkCommand('echo hi && dotnet build', cleanEnv).allowed, false);
  assert.equal(checkCommand('echo ok; go build ./...', cleanEnv).allowed, false);

  // 允许单测、远程包装与 ssh 远端命令
  assert.equal(checkCommand('dotnet test tests/LinuxWebTool.UnitTests', cleanEnv).allowed, true);
  assert.equal(checkCommand('go test -v ./...', cleanEnv).allowed, true);
  assert.equal(checkCommand('go vet ./...', cleanEnv).allowed, true);
  assert.equal(checkCommand('node scripts/build-remote-first.mjs --check-only', cleanEnv).allowed, true);
  assert.equal(checkCommand('ssh root@192.0.2.10 "dotnet build"', cleanEnv).allowed, true);

  // CI 与显式授权+原因放行；仅传 FLAG 无原因仍拦截
  assert.equal(checkCommand('dotnet build', { CI: 'true' }).allowed, true);
  assert.equal(checkCommand('dotnet build', { GITHUB_ACTIONS: 'true' }).allowed, true);
  assert.equal(checkCommand('dotnet build', { LWT_ALLOW_LOCAL_BUILD: '1' }).allowed, false);
  assert.equal(checkCommand('dotnet build', { LWT_ALLOW_LOCAL_BUILD: '1', LWT_LOCAL_BUILD_REASON: '用户已批准' }).allowed, true);
  assert.equal(checkCommand('LWT_ALLOW_LOCAL_BUILD=1 LWT_LOCAL_BUILD_REASON="approved" dotnet build', cleanEnv).allowed, true);
});

test('RBF-06: Claude PreToolUse Hook 实测返回退出码 2 且 .claude/settings.json 已绑定', async () => {
  const settings = JSON.parse(await readFile(CLAUDE_SETTINGS_URL, 'utf8'));
  const preToolUse = settings?.hooks?.PreToolUse || [];
  assert.ok(preToolUse.some((h) => h.matcher === 'Bash' && (h.hooks || []).some((x) => /check-remote-build-guard\.cjs --claude-hook/.test(x.command || ''))));

  const blocked = spawnSync(process.execPath, [GUARD_PATH, '--claude-hook'], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'dotnet build LinuxWebTool.slnx' } }),
    env: {},
    encoding: 'utf8',
  });
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /REMOTE-BUILD-FIRST 阻断/);

  const allowed = spawnSync(process.execPath, [GUARD_PATH, '--claude-hook'], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'node scripts/build-remote-first.mjs --check-only' } }),
    env: {},
    encoding: 'utf8',
  });
  assert.equal(allowed.status, 0);
});

test('RBF-07: --require 标签过滤与 probe 实时能力强校验（含 x86_64/amd64、aarch64/arm64 归一化）', () => {
  const nodes = [
    { id: 'pfd71', priority: 10, enabled: true, tags: ['linux', 'amd64', 'glibc', 'docker'] },
    { id: 'arm-box', priority: 20, enabled: true, tags: ['linux', 'arm64', 'musl', 'android'] },
  ];
  assert.deepEqual(filterNodesByRequiredTags(nodes, ['linux', 'x86_64', 'glibc']).map((n) => n.id), ['pfd71']);
  assert.deepEqual(filterNodesByRequiredTags(nodes, ['linux', 'aarch64', 'musl', 'android']).map((n) => n.id), ['arm-box']);
  assert.deepEqual(filterNodesByRequiredTags(nodes, ['windows']), []);

  const realProbe = { os: 'Linux', osId: 'debian', arch: 'x86_64', libc: 'glibc', dockerDaemonOk: true };
  assert.deepEqual(verifyProbeMatchesTags(realProbe, ['linux', 'amd64', 'glibc', 'docker', 'debian']), { ok: true, missing: [] });
  const mismatch = verifyProbeMatchesTags(realProbe, ['linux', 'arm64', 'musl', 'android']);
  assert.equal(mismatch.ok, false);
  assert.deepEqual(mismatch.missing, ['arm64', 'musl', 'android']);
});

test('RBF-08: classifyHealthFailure 区分 503 插件未运行与宿主不可达', () => {
  const notRunning = classifyHealthFailure({
    status: 503,
    body: "插件 'remote-build' 未处于运行状态或未声明 HTTP 端口",
    hostHealth: { ok: true, status: 200 },
  });
  assert.equal(notRunning.kind, 'plugin_not_running');
  assert.equal(notRunning.pluginNotRunning, true);
  assert.match(notRunning.reason, /宿主健康但 remote-build 插件未运行/);

  const englishNotRunning = classifyHealthFailure({
    status: 503,
    body: JSON.stringify({ error: "Plugin 'remote-build' is not running" }),
    hostHealth: { ok: true, status: 200 },
  });
  assert.equal(englishNotRunning.kind, 'plugin_not_running');

  const hostUnhealthyWithPluginBody = classifyHealthFailure({
    status: 503,
    body: "插件 'remote-build' 未处于运行状态或未声明 HTTP 端口",
    hostHealth: { ok: false, status: 502 },
  });
  assert.equal(hostUnhealthyWithPluginBody.kind, 'host_unreachable');
  assert.equal(hostUnhealthyWithPluginBody.pluginNotRunning, false);
  assert.match(hostUnhealthyWithPluginBody.reason, /宿主不可达/);

  const hostUnreachableBody = classifyHealthFailure({
    status: 503,
    body: '宿主不可达',
    hostHealth: null,
  });
  assert.equal(hostUnreachableBody.kind, 'host_unreachable');
  assert.equal(hostUnreachableBody.pluginNotRunning, false);

  const connectionFailed = classifyHealthFailure({ status: 0, error: 'fetch failed' });
  assert.equal(connectionFailed.kind, 'host_unreachable');
  assert.match(connectionFailed.reason, /连接失败/);

  const generic503 = classifyHealthFailure({ status: 503, body: 'Service Unavailable', hostHealth: { ok: true, status: 200 } });
  assert.equal(generic503.kind, 'plugin_not_running');
  const otherStatus = classifyHealthFailure({ status: 500, body: 'boom' });
  assert.equal(otherStatus.kind, 'http_error');
});

test('RBF-09: deriveAdminEnvFile 从 agentEnvFile 推导管理员 env 文件', () => {
  assert.equal(deriveAdminEnvFile({ agentEnvFile: 'env/.env.prodfordev.71.agent' }), 'env/.env.prodfordev.71');
  assert.equal(deriveAdminEnvFile('env/.env.dev.70.agent'), 'env/.env.dev.70');
  assert.equal(
    deriveAdminEnvFile({ agentEnvFile: 'env/.env.prodfordev.71.agent', adminEnvFile: 'env/custom.env' }),
    'env/custom.env',
  );
  assert.equal(deriveAdminEnvFile({ agentEnvFile: 'env/.env.prodfordev.71' }), '');
  assert.equal(deriveAdminEnvFile({}), '');
  assert.equal(deriveAdminEnvFile(''), '');
});

test('RBF-10: --auto-start 门控默认关闭，仅显式开关且管理员 env 含密码时放行', () => {
  const node = { id: 'pfd71', agentEnvFile: 'env/.env.prodfordev.71.agent' };

  const defaultOff = evaluateAutoStartGate({
    autoStart: false,
    env: {},
    node,
    adminEnvExists: true,
    hasAdminPassword: true,
  });
  assert.equal(defaultOff.allowed, false);
  assert.equal(defaultOff.requested, false);
  assert.match(defaultOff.hint, /--auto-start/);

  const envNotOne = evaluateAutoStartGate({
    autoStart: false,
    env: { LWT_REMOTE_BUILD_AUTO_START: '0' },
    node,
    adminEnvExists: true,
    hasAdminPassword: true,
  });
  assert.equal(envNotOne.allowed, false);

  const envOn = evaluateAutoStartGate({
    autoStart: false,
    env: { LWT_REMOTE_BUILD_AUTO_START: '1' },
    node,
    adminEnvExists: true,
    hasAdminPassword: true,
  });
  assert.equal(envOn.allowed, true);
  assert.equal(envOn.adminEnvFile, 'env/.env.prodfordev.71');

  const flagOn = evaluateAutoStartGate({
    autoStart: true,
    env: {},
    node,
    adminEnvExists: true,
    hasAdminPassword: true,
  });
  assert.equal(flagOn.allowed, true);
  assert.equal(flagOn.adminEnvFile, 'env/.env.prodfordev.71');

  const missingDerived = evaluateAutoStartGate({
    autoStart: true,
    env: {},
    node: { id: 'n1', agentEnvFile: 'env/.env.prodfordev.71' },
    adminEnvExists: false,
    hasAdminPassword: false,
  });
  assert.equal(missingDerived.allowed, false);
  assert.match(missingDerived.reason, /管理员 env 文件/);

  const missingFile = evaluateAutoStartGate({
    autoStart: true,
    env: {},
    node,
    adminEnvExists: false,
    hasAdminPassword: false,
  });
  assert.equal(missingFile.allowed, false);
  assert.match(missingFile.reason, /管理员 env 文件不存在/);

  const missingPassword = evaluateAutoStartGate({
    autoStart: true,
    env: {},
    node,
    adminEnvExists: true,
    hasAdminPassword: false,
  });
  assert.equal(missingPassword.allowed, false);
  assert.match(missingPassword.reason, /WEB_ADMIN_PASSWORD/);
});
