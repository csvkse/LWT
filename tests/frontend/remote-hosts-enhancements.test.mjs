import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  encodeInputFrame, encodeResizeFrame, encodePingFrame, parseServerFrame,
  clampTerminalSize, describeTerminalCloseCode, shouldAutoReconnect, reconnectDelayForAttempt,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/remoteTerminalProtocol.js';
import { filterHosts, parseTags, uniqueTagList, stripAnsi } from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/remoteHostFilters.js';
import { resolveHostStatus, statusLabel } from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/remoteHostStatus.js';
import { evaluateHardwareHealth, acknowledgeHardwareAlerts } from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/hardwareHealth.js';
import { buildRemoteHealthInput, summarizeRemoteSnapshot, normalizeRemoteMetrics, describeRemoteSnapshotIssue, describeMetricsErrorCode } from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/remoteMetrics.js';
import { createUploadQueue } from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/remoteUploadQueue.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const readApp = (rel) => fs.readFileSync(path.join(repoRoot, 'src/LinuxWebTool.WebHost/wwwroot/app', rel), 'utf8');

test('REMOTE-TERM-01: v2 帧编解码/尺寸夹取/关闭码与重连退避', () => {
  assert.equal(encodeInputFrame('ls\r'), '{"type":"input","data":"ls\\r"}');
  const resize = JSON.parse(encodeResizeFrame(999, 1));
  assert.deepEqual(resize, { type: 'resize', cols: 500, rows: 8 });
  assert.deepEqual(clampTerminalSize(0, 0), { cols: 20, rows: 8 });
  assert.equal(JSON.parse(encodePingFrame(123)).ts, 123);
  assert.deepEqual(parseServerFrame('{"type":"output","data":"hi"}'), { type: 'output', data: 'hi' });
  assert.deepEqual(parseServerFrame('plain text'), { type: 'output', data: 'plain text' });
  assert.equal(parseServerFrame('{"type":"pong","ts":5}').type, 'pong');
  assert.match(describeTerminalCloseCode(4409, ''), /接管/);
  assert.equal(shouldAutoReconnect(1000), false);
  assert.equal(shouldAutoReconnect(4409), true);
  assert.equal(reconnectDelayForAttempt(0), 2000);
  assert.equal(reconnectDelayForAttempt(99), 30000);
});

test('REMOTE-FILTER-01: 标签解析/分组与状态筛选/ANSI 清洗', () => {
  assert.deepEqual(parseTags(' a, b ,, c '), ['a', 'b', 'c']);
  const hosts = [
    { id: '1', name: 'web-1', host: '10.0.0.1', protocol: 'ssh', tags: 'prod,web', groupId: 'g1', status: 'online', enabled: true }, // security-gate: allow-lan-ip
    { id: '2', name: 'db-1', host: '10.0.0.2', protocol: 'ssh', tags: ['db'], groupId: null, status: 'offline', enabled: true }, // security-gate: allow-lan-ip
    { id: '3', name: 'old', host: '10.0.0.3', protocol: 'ssh', tags: '', groupId: 'g1', enabled: false }, // security-gate: allow-lan-ip
  ];
  assert.deepEqual(uniqueTagList(hosts), ['db', 'prod', 'web']);
  assert.equal(filterHosts(hosts, { groupId: 'g1' }).length, 2);
  assert.equal(filterHosts(hosts, { groupId: '__ungrouped__' }).length, 1);
  assert.equal(filterHosts(hosts, { tag: 'prod' }).length, 1);
  assert.equal(filterHosts(hosts, { query: 'db' }).length, 1);
  assert.equal(resolveHostStatus(hosts[2]), 'disabled');
  assert.equal(resolveHostStatus(hosts[0]), 'online');
  assert.equal(statusLabel('authFailed'), '认证失败');
  assert.equal(stripAnsi('\x1b[31mred\x1b[0m ok'), 'red ok');
});

test('REMOTE-METRICS-01: 远程指标映射与阈值告警/确认/回落', () => {
  const snapshot = {
    hostId: 'h1', stale: false, partial: false, disabled: false, warnings: [],
    metrics: [
      { id: 'cpu', kind: 'cpu', name: 'CPU', value: 96, unit: '%', status: 'unknown' },
      { id: 'memory', kind: 'memory', name: '内存', value: 50, total: 100, used: 50, unit: '%', status: 'unknown' },
      { id: 'disk:/', kind: 'disk', name: '/', value: 70, total: 100, used: 70, unit: '%', status: 'ok' },
    ],
  };
  const normalized = normalizeRemoteMetrics(snapshot.metrics);
  assert.equal(normalized[0].status, 'ok');
  const summary = summarizeRemoteSnapshot(snapshot);
  assert.equal(summary.cpu.value, 96);
  assert.equal(summary.maxDisk.name, '/');
  let result = evaluateHardwareHealth(buildRemoteHealthInput(snapshot), undefined, null);
  assert.equal(result.overall, 'critical');
  assert.equal(result.alerts.length, 1);
  let state = acknowledgeHardwareAlerts(result.state);
  result = evaluateHardwareHealth(buildRemoteHealthInput(snapshot), undefined, state);
  assert.equal(result.alerts.length, 0);
  assert.equal(result.items[0].status, 'acknowledged');
  const low = { ...snapshot, metrics: [{ ...snapshot.metrics[0], value: 30 }] };
  result = evaluateHardwareHealth(buildRemoteHealthInput(low), undefined, result.state);
  assert.equal(result.overall, 'ok');
  const offline = buildRemoteHealthInput({ disabled: true, metrics: [] });
  assert.deepEqual(offline, []);
});

test('REMOTE-UPLOAD-01: 上传队列并发限制/取消/重试/超限拒绝', async () => {
  let active = 0; let peak = 0; const resolvers = [];
  const queue = createUploadQueue({
    concurrency: 2,
    maxBytes: 100,
    uploadFn: ({ item, onProgress, signal }) => new Promise((resolve) => {
      active += 1; peak = Math.max(peak, active);
      onProgress(30);
      resolvers.push(() => { active -= 1; resolve(signal.aborted ? { ok: false, message: 'aborted' } : { ok: true }); });
    }),
  });
  const ids = queue.enqueue([
    { name: 'a.txt', size: 10 }, { name: 'b.txt', size: 10 }, { name: 'c.txt', size: 10 }, { name: 'big.txt', size: 500 },
  ], { dir: '/tmp' });
  assert.equal(ids.length, 4);
  assert.equal(queue.getItems()[3].status, 'error');
  assert.equal(peak, 2);
  queue.cancel(ids[0]);
  assert.equal(queue.getItems()[0].status, 'uploading');
  resolvers.shift()?.();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(queue.getItems()[0].status, 'cancelled');
  queue.retry(ids[0]);
  assert.equal(queue.getItems()[0].status, 'queued');
  while (resolvers.length) resolvers.shift()?.();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(peak, 2);
  queue.dispose();
});

test('REMOTE-WIRING-01: 远程终端/监控/文件/视图接入契约', () => {
  const view = readApp('views/RemoteHostsView.js');
  const modal = readApp('components/remote-hosts/RemoteHostTerminalModal.js');
  const files = readApp('components/remote-hosts/RemoteHostFilesPanel.js');
  const monitor = readApp('composables/useRemoteHostMonitor.js');
  const server = readApp('composables/useRemoteTerminalSession.js');
  assert.match(view, /onDeactivated[\s\S]*?suspendTerminal\(\)/);
  assert.match(view, /onActivated[\s\S]*?resumeTerminal\(\)/);
  assert.match(modal, /TerminalSearchBar/);
  assert.match(modal, /latencyLevel/);
  assert.match(modal, /Reconnect|reconnectPending/);
  assert.match(server, /useRemoteTerminalTransport/);
  assert.match(server, /sendResize/);
  assert.match(files, /dragenter|onDragEnter/);
  assert.match(files, /chmod/);
  assert.match(monitor, /evaluateHardwareHealth/);
  assert.ok(view.split(/\r?\n/).length <= 500, 'RemoteHostsView 应显著瘦身');
});

test('REMOTE-S8-01: 指标失败原因/诊断与空态透出模型', () => {
  const timeout = {
    hostId: 's8', disabled: false, stale: false, partial: true, metrics: [],
    warnings: ['collect_timeout'], errorCode: 'collect_timeout',
    diagnostics: ['error_type:SshOperationTimeoutException', 'command_timeout:8s'],
  };
  assert.equal(describeMetricsErrorCode('collect_timeout'), '采集超时');
  assert.match(describeRemoteSnapshotIssue(timeout), /采集超时/);
  assert.match(describeRemoteSnapshotIssue(timeout), /command_timeout:8s/);
  const summary = summarizeRemoteSnapshot(timeout);
  assert.equal(summary.hasData, false);
  assert.equal(summary.errorCode, 'collect_timeout');
  assert.deepEqual(summary.diagnostics, timeout.diagnostics);
  assert.deepEqual(summary.warnings, ['collect_timeout']);
  assert.equal(describeRemoteSnapshotIssue({ ...timeout, diagnostics: [], warnings: ['collect_failed'], errorCode: null }), '采集失败');
  assert.equal(describeRemoteSnapshotIssue({ disabled: true, warnings: ['monitor_disabled'] }), '');
});

test('REMOTE-S8-02: 文件会话默认主目录/降级诊断/前端空态与告警透出契约', () => {
  const session = readApp('composables/useRemoteFileSession.js');
  const files = readApp('components/remote-hosts/RemoteHostFilesPanel.js');
  const monitorPanel = readApp('components/remote-hosts/RemoteHostMonitorPanel.js');
  const monitor = readApp('composables/useRemoteHostMonitor.js');

  // 首次打开默认 ~（由后端 fs.WorkingDirectory 解析），不再硬编码 /
  assert.match(session, /\|\|\s*'~'/);
  assert.match(session, /function goHome\(\)/);
  assert.match(session, /goHome/);
  assert.match(session, /degradedReason/);
  assert.match(session, /workingDirectory/);
  assert.match(session, /errorCode/);
  // 权限/错误时清空条目并展示原因，不误报空目录
  assert.match(files, /meta\.degraded/);
  assert.match(files, /meta\.warnings/);
  assert.match(files, /返回主目录/);
  assert.match(files, /!error && visibleEntries\.length === 0/);
  // 监控空态也展示失败原因/警告/重试
  assert.match(monitorPanel, /!summary\.hasData/);
  assert.match(monitorPanel, /summary\.errorCode/);
  assert.match(monitorPanel, /summary\.diagnostics/);
  assert.match(monitorPanel, /失败原因/);
  assert.match(monitorPanel, /重试/);
  // useRemoteHostMonitor 汇总 200 响应中的 errorCode/diagnostics/warnings
  assert.match(monitor, /hostErrors/);
  assert.match(monitor, /describeRemoteSnapshotIssue/);
});

test('REMOTE-S8-03: 后端错误分类/Exec 兼容/POSIX 指标脚本关键契约', () => {
  const readRepo = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');
  const resilient = readRepo('src/LinuxWebTool.Infrastructure/Features/RemoteHost/Adapters/ResilientRemoteFileSystem.cs');
  const exec = readRepo('src/LinuxWebTool.Infrastructure/Features/RemoteHost/Adapters/SshExecRemoteFileSystem.cs');
  const script = readRepo('src/LinuxWebTool.Infrastructure/Features/RemoteHost/Metrics/RemoteHostMetricsScript.cs');
  const parser = readRepo('src/LinuxWebTool.Infrastructure/Features/RemoteHost/Metrics/RemoteHostMetricsParser.cs');
  const controller = readRepo('src/LinuxWebTool.WebHost/Features/RemoteHost/Routes/RemoteHostFilesController.cs');

  assert.match(resilient, /SftpPermissionDeniedException/);
  assert.match(resilient, /RemoteFilePermissionDeniedException/);
  assert.match(resilient, /InvalidateDegradedState/);
  assert.match(resilient, /ShouldFallbackToExec/);
  assert.match(exec, /ParseLsOutput/);
  assert.match(exec, /chmod ""\$M"" ""\$P""/);
  assert.doesNotMatch(exec, /\/bin\/sh -c/);
  assert.match(exec, /ShellCandidates/);
  assert.match(script, /@@WARN:/);
  assert.match(script, /df -Pk "\$H"/);
  assert.match(parser, /@@WARN:/);
  assert.match(parser, /MemFree/);
  assert.match(controller, /PATH_PERMISSION_DENIED/);
  assert.match(controller, /string\? path = null/);
});

test('REMOTE-GATE-A: 异常分类/诊断语义与默认 ~ 契约', async () => {
  const { describeRemoteSnapshotIssue } = await import('../../src/LinuxWebTool.WebHost/wwwroot/app/utils/remoteMetrics.js');
  assert.equal(describeRemoteSnapshotIssue({ hostId: 'x', disabled: false, errorCode: null, warnings: [], diagnostics: ['partial_metric'], metrics: [] }), '');
  assert.equal(describeRemoteSnapshotIssue({ hostId: 'x', disabled: false, warnings: ['monitor_disabled'] }), '');
  const resilient = fs.readFileSync(path.join(repoRoot, 'src/LinuxWebTool.Infrastructure/Features/RemoteHost/Adapters/ResilientRemoteFileSystem.cs'), 'utf8');
  assert.doesNotMatch(resilient, /ex is SshException\s*\|\|\s*_activeFs/);
  assert.doesNotMatch(resilient, /catch\s*\(Exception ex\) when \(ex is SshOperationTimeoutException or SshException/);
  assert.match(resilient, /ex is SshException\s*&&\s*ex is not SftpPermissionDeniedException/);
  const session = readApp('composables/useRemoteFileSession.js');
  assert.doesNotMatch(session, /lastPathByHost\.get\(nextHost\.id\)\s*\|\|\s*'\/'/);
});
