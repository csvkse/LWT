import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const SERVICE_URL = new URL('../../src/LinuxWebTool.WebHost/Features/Files/Services/VideoHlsStreamService.cs', import.meta.url);
const CONTROLLER_URL = new URL('../../src/LinuxWebTool.WebHost/Features/Files/Routes/FilesController.cs', import.meta.url);
const CLIENT_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoHlsClient.js', import.meta.url);

const [service, controller, client] = await Promise.all([
  readFile(SERVICE_URL, 'utf8'),
  readFile(CONTROLLER_URL, 'utf8'),
  readFile(CLIENT_URL, 'utf8'),
]);

test('HLS-SCHED-01: 调度短锁合并同键创建、锁外执行 I/O、容量不足快速拒绝', () => {
  assert.doesNotMatch(service, /_startGate/, '旧全局容量 1 启动锁必须移除，避免无关文件互相阻塞');
  assert.match(service, /private readonly object _scheduleLock = new\(\);/);
  assert.match(service, /private readonly Dictionary<string, StartFlight> _inFlightStarts/);
  assert.match(service, /_inFlightStarts\.TryGetValue\(sessionId, out var existingFlight\)/);
  assert.match(service, /if \(active \+ _reservedSlots >= MaxConcurrentSessions\)/);
  assert.match(service, /StatusCodes\.Status429TooManyRequests/);
  assert.match(service, /flight\.Waiters\+\+/);
  assert.match(service, /flight\.Waiters--/);
  assert.match(service, /if \(callerCancelled && lastWaiter\)/);
  assert.match(service, /flight\.Cts\.Cancel\(\)/);
  assert.match(service, /Task\.Run\(\(\) => RunFlightAsync\(flight\)\)/);
  assert.match(service, /_reservedSlots\+\+/);
  assert.match(service, /_reservedSlots--/);
  assert.doesNotMatch(service, /EnsureConcurrencyLimit/, '不再用抢占淘汰突破容量上限');

  const lockBody = service.slice(service.indexOf('lock (_scheduleLock)'), service.indexOf('(HlsSession? Session, string? Error, int Status, string Route, string Result) outcome;'));
  assert.ok(lockBody.length > 0);
  assert.doesNotMatch(lockBody, /await |SendAsync|Task\.Delay/, '创建调度锁内不得执行网络或异步 I/O');
});

test('HLS-SCHED-02: 统一 65 秒截止预算，剩余不足禁止启动注定失败的本机回退', () => {
  assert.match(service, /TimeSpan\.FromSeconds\(65\)/);
  assert.match(service, /public TimeSpan Remaining/);
  assert.match(service, /CapStage\(ProbeCap, trace\)/);
  assert.match(service, /CapStage\(RemoteReuseCheckCap, trace\)/);
  assert.match(service, /CapStage\(LocalFirstSegmentCap, trace\)/);
  assert.match(service, /var createCap = RemoteCreateCap < trace\.Remaining \? RemoteCreateCap : trace\.Remaining;/);
  assert.match(service, /var readyCap = RemoteReadyCap < trace\.Remaining \? RemoteReadyCap : trace\.Remaining;/);
  assert.match(service, /if \(trace\.Remaining < MinLocalFallbackBudget\)/);
  assert.match(service, /StatusCodes\.Status504GatewayTimeout/);
  assert.match(service, /budget_exhausted/);
  assert.match(service, /waitCts\.CancelAfter\(remaining\)/);
});

test('HLS-SCHED-03: 匿名阶段计时含首次进入控制器、取消与失败清理，不记录路径/票据', () => {
  assert.match(controller, /var trace = HlsRequestTrace\.Start\(\);[\s\S]*await PrepareContainerFileAsync\(path, target\)/,
    '计时必须从进入控制器即开始，早于路径准备与探测');
  assert.match(controller, /RecordRejectedRequest\(trace,/);
  assert.match(controller, /X-LWT-Hls-Request-Id/);
  assert.match(controller, /StartOrReuseSessionAsync\([\s\S]*audioIndex, trace, tuning\)/);
  assert.match(service, /public sealed class HlsRequestTrace/);
  assert.match(service, /RandomNumberGenerator\.GetBytes\(8\)/);
  assert.match(service, /"HLS request \{RequestId\} route=\{Route\} result=\{Result\} prepareMs=\{PrepareMs\} probeMs=\{ProbeMs\} scheduleWaitMs=\{ScheduleWaitMs\} createMs=\{CreateMs\} readyMs=\{ReadyMs\} totalMs=\{TotalMs\} budgetMs=\{BudgetMs\}"/);
  assert.doesNotMatch(service, /HLS request \{RequestId\}.*(physicalPath|sourceKey|ticket|token)/i,
    '阶段日志不得输出现实路径、票据或密钥');
  assert.match(service, /LastRequestId/);
  assert.match(service, /AttachRequestTimings\(/);
  assert.match(service, /CleanupIfAbandoned\(flight, outcome\)/);
  assert.match(service, /StopPendingSession\(flight\)/);
  assert.match(service, /TryDeleteRemoteSession\(cfgSnapshot, remoteId\)/);
  assert.match(service, /StatusHlsClientClosed/);
});

test('HLS-SCHED-04: 前端阶段计时与取消契约保持并透传 AbortSignal', () => {
  assert.match(client, /timeoutMs: 70000, signal/);
  assert.match(client, /err\.code = 'ABORTED'/);
  assert.match(client, /markPhase\('requesting'\)/);
  assert.match(client, /markPhase\('attaching'\)/);
  assert.match(client, /markPhase\('waiting-play'\)/);
  assert.match(client, /'waiting-user'/);
  assert.match(client, /markPhase\('failed'\)/);
  assert.match(client, /requesting: '等待会话'/);
  assert.doesNotMatch(client, /无法启动流畅播放会话.*hlsSessionId/, '请求中无 ID 时不伪造会话诊断');
});
