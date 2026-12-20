using System.Diagnostics;
using System.Text;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Commands.Contracts;
using LinuxWebTool.Contracts.Features.Mcp.Contracts;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Contracts.Shared.Contracts;
using LinuxWebTool.Infrastructure.Shared.Persistence;
using LinuxWebTool.Infrastructure.Shared.Persistence.Entities;
using Microsoft.Extensions.Logging;
using Polly;
using Polly.Retry;
using Quartz;

namespace LinuxWebTool.Infrastructure.Features.Scheduling.Adapters;

/// <summary>
/// 定时任务执行 Job：调度执行单机命令、远端主机分发命令或工作流管道。
/// 具备目标缺失与熔断保护自动跳过 (Skipped) 机制，防止调度器堵塞。
/// </summary>
[DisallowConcurrentExecution]
public class ScheduledCommandJob(
    ScheduleStore scheduleStore,
    CommandStore commandStore,
    ExecutionStore executionStore,
    RemoteHostStore remoteHostStore,
    HostCircuitBreaker circuitBreaker,
    IUnifiedExecutionEngine executionEngine,
    IPluginManager pluginManager,
    IMcpToolDispatcher mcpDispatcher,
    ILogger<ScheduledCommandJob> logger) : IJob
{
    public const string TaskIdKey = "taskId";

    public async Task Execute(IJobExecutionContext context)
    {
        var dataMap = context.MergedJobDataMap;
        if (!Guid.TryParse(dataMap.GetString(TaskIdKey), out var taskId))
        {
            logger.LogError("定时任务缺少有效的 taskId 参数：{JobKey}", context.JobDetail.Key);
            return;
        }

        var task = await scheduleStore.GetByIdAsync(taskId);
        if (task is null)
        {
            logger.LogWarning("定时任务不存在，跳过执行：{TaskId}", taskId);
            return;
        }

        var isManual = context.JobDetail.Key.Group == "LinuxCommandOnce";
        var triggerBy = isManual ? "manual" : "schedule";
        var source = isManual ? ExecutionSource.Manual : ExecutionSource.Schedule;

        try
        {
            // 1. 若为工作流类型
            if (task.TargetBizType == (int)TargetBizType.Workflow && !string.IsNullOrWhiteSpace(task.WorkflowId) && Guid.TryParse(task.WorkflowId, out var wfGuid))
            {
                logger.LogInformation("定时任务触发工作流执行: Task={Task}, WorkflowId={WfId}", task.Name, task.WorkflowId);
                ExecutionTarget? targetOverride = null;
                if (task.TargetHostMode == (int)TargetHostMode.SingleRemote && !string.IsNullOrWhiteSpace(task.TargetHostId))
                {
                    targetOverride = ExecutionTarget.Remote(task.TargetHostId);
                }

                var wfResult = await executionEngine.ExecuteWorkflowAsync(wfGuid, triggerBy, targetOverride);
                if (task.NotifyOnFailure && wfResult.OverallStatus != ExecutionStatus.Success)
                {
                    await TryNotifyFailureAsync(task, $"工作流执行状态: {wfResult.OverallStatus}", context.CancellationToken);
                }
                await scheduleStore.UpdateRunInfoAsync(task.Id, DateTime.Now, isManual ? null : context.NextFireTimeUtc?.LocalDateTime);
                return;
            }

            // 1b. 若为插件直调类型（经 PluginBroker 统一注入内部密钥与重试）
            if (task.TargetBizType == (int)TargetBizType.PluginInvoke)
            {
                await ExecutePluginInvokeTaskAsync(task, source, triggerBy, context.CancellationToken);
                await scheduleStore.UpdateRunInfoAsync(task.Id, DateTime.Now, isManual ? null : context.NextFireTimeUtc?.LocalDateTime);
                return;
            }

            // 1c. 若为 MCP 工具直调类型（统一覆盖内置与动态插件 MCP 工具）
            if (task.TargetBizType == (int)TargetBizType.McpTool)
            {
                await ExecuteMcpToolTaskAsync(task, source, triggerBy, context.CancellationToken);
                await scheduleStore.UpdateRunInfoAsync(task.Id, DateTime.Now, isManual ? null : context.NextFireTimeUtc?.LocalDateTime);
                return;
            }

            // 2. 指令业务类型
            var command = await commandStore.GetByIdAsync(task.CommandId);
            if (command is null)
            {
                var now = DateTime.Now;
                var skipMsg = $"[指令缺失] 任务引用的指令已被删除 (ID: {task.CommandId})";
                logger.LogWarning("定时任务 {Task} 引用的指令不存在：{CommandId}", task.Name, task.CommandId);
                await executionStore.InsertAsync(new ExecutionRecord
                {
                    Source = (int)source,
                    ScheduleTaskId = task.Id,
                    CommandId = task.CommandId,
                    CommandName = task.Name,
                    CommandText = $"[指令已删除 {task.CommandId}]",
                    Status = (int)ExecutionStatus.Skipped,
                    TriggerBy = triggerBy,
                    ErrorOutput = skipMsg,
                    StartTime = now,
                    EndTime = now,
                    TargetType = (int)TargetType.Local
                });
                await scheduleStore.UpdateRunInfoAsync(task.Id, now, isManual ? null : context.NextFireTimeUtc?.LocalDateTime);
                return;
            }

            // 3. 目标主机分发模式判定
            if (task.TargetHostMode == (int)TargetHostMode.MultiRemote && !string.IsNullOrWhiteSpace(task.TargetHostIds))
            {
                await ExecuteMultiHostTaskAsync(task, command, source, triggerBy);
                await scheduleStore.UpdateRunInfoAsync(task.Id, DateTime.Now, isManual ? null : context.NextFireTimeUtc?.LocalDateTime);
                return;
            }

            // 单主机 (本地 或 单远端主机)
            ExecutionTarget target;
            if (task.TargetHostMode == (int)TargetHostMode.SingleRemote)
            {
                if (string.IsNullOrWhiteSpace(task.TargetHostId))
                {
                    var now = DateTime.Now;
                    await executionStore.InsertAsync(new ExecutionRecord
                    {
                        Source = (int)source,
                        ScheduleTaskId = task.Id,
                        CommandId = command.Id,
                        CommandName = command.Name,
                        CommandText = command.CommandText,
                        Status = (int)ExecutionStatus.Skipped,
                        TriggerBy = triggerBy,
                        ErrorOutput = "[配置错误] 单主机模式未选择目标主机",
                        StartTime = now,
                        EndTime = now,
                        TargetType = (int)TargetType.RemoteHost
                    });
                    await scheduleStore.UpdateRunInfoAsync(task.Id, now, isManual ? null : context.NextFireTimeUtc?.LocalDateTime);
                    return;
                }

                var remoteHost = await remoteHostStore.GetByIdAsync(task.TargetHostId);
                if (remoteHost is null)
                {
                    var now = DateTime.Now;
                    var skipMsg = $"[目标缺失] 任务关联的主机 (ID: {task.TargetHostId}) 已被删除，任务已安全跳过";
                    logger.LogWarning("定时任务 {Task} 绑定的远程主机已被删除，已跳过执行以防调度器阻塞", task.Name);
                    await executionStore.InsertAsync(new ExecutionRecord
                    {
                        Source = (int)source,
                        ScheduleTaskId = task.Id,
                        CommandId = command.Id,
                        CommandName = command.Name,
                        CommandText = command.CommandText,
                        Status = (int)ExecutionStatus.Skipped,
                        TriggerBy = triggerBy,
                        ErrorOutput = skipMsg,
                        StartTime = now,
                        EndTime = now,
                        TargetType = (int)TargetType.RemoteHost,
                        TargetHostId = task.TargetHostId,
                        TargetHostName = "已删除主机"
                    });
                    await scheduleStore.UpdateRunInfoAsync(task.Id, now, isManual ? null : context.NextFireTimeUtc?.LocalDateTime);
                    return;
                }

                if (!circuitBreaker.AllowExecution(task.TargetHostId, out var openReason))
                {
                    var now = DateTime.Now;
                    var skipMsg = $"[熔断防护] {openReason}";
                    logger.LogWarning("定时任务 {Task} 绑定的远程主机处于熔断隔离期，已跳过执行", task.Name);
                    await executionStore.InsertAsync(new ExecutionRecord
                    {
                        Source = (int)source,
                        ScheduleTaskId = task.Id,
                        CommandId = command.Id,
                        CommandName = command.Name,
                        CommandText = command.CommandText,
                        Status = (int)ExecutionStatus.Skipped,
                        TriggerBy = triggerBy,
                        ErrorOutput = skipMsg,
                        StartTime = now,
                        EndTime = now,
                        TargetType = (int)TargetType.RemoteHost,
                        TargetHostId = task.TargetHostId,
                        TargetHostName = remoteHost.Name
                    });
                    await scheduleStore.UpdateRunInfoAsync(task.Id, now, isManual ? null : context.NextFireTimeUtc?.LocalDateTime);
                    return;
                }

                target = ExecutionTarget.Remote(task.TargetHostId);
            }
            else
            {
                target = ExecutionTarget.Local;
            }

            var timeoutSeconds = task.TimeoutSeconds ?? (command.TimeoutSeconds is null or <= 0 ? 60 : command.TimeoutSeconds.Value);
            var cmdContext = new CommandExecutionContext(
                CommandText: command.CommandText,
                ScriptType: command.ScriptType,
                Arguments: task.Arguments,
                TimeoutSeconds: timeoutSeconds,
                WorkingDirectory: null,
                Target: target,
                TriggerBy: triggerBy,
                CommandId: command.Id,
                ScheduleTaskId: task.Id,
                ExecutionTarget: !string.IsNullOrWhiteSpace(task.ExecutionTarget) ? task.ExecutionTarget : (command.ExecutionTarget ?? "container")
            );

            var result = await executionEngine.ExecuteCommandAsync(cmdContext, command.Name);
            if (task.NotifyOnFailure && result.Status != ExecutionStatus.Success)
            {
                await TryNotifyFailureAsync(task, result.ErrorOutput ?? $"命令执行状态: {result.Status} (exit={result.ExitCode})", context.CancellationToken);
            }

            await scheduleStore.UpdateRunInfoAsync(task.Id, DateTime.Now, isManual ? null : context.NextFireTimeUtc?.LocalDateTime);

            logger.LogInformation(
                "定时任务 {Task}（{Command}）执行完成：{Status}，耗时 {Duration}ms",
                task.Name, command.Name, result.Status, result.DurationMs);
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "定时任务 {Task} 执行未捕获异常", task.Name);
            if (task.NotifyOnFailure)
            {
                await TryNotifyFailureAsync(task, $"未捕获异常: {ex.Message}", context.CancellationToken);
            }
            await scheduleStore.UpdateRunInfoAsync(task.Id, DateTime.Now, isManual ? null : context.NextFireTimeUtc?.LocalDateTime);
        }
    }

    private async Task ExecutePluginInvokeTaskAsync(ScheduleTask task, ExecutionSource source, string triggerBy, CancellationToken ct)
    {
        var start = DateTime.Now;
        var sw = Stopwatch.StartNew();
        SchedulePluginInvokeConfig? cfg = null;
        try
        {
            if (!string.IsNullOrWhiteSpace(task.PluginConfigJson))
            {
                cfg = JsonSerializer.Deserialize(task.PluginConfigJson, WorkflowJsonContext.Default.SchedulePluginInvokeConfig);
            }
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "解析定时任务插件配置失败: Task={Task}", task.Name);
        }

        if (cfg is null || string.IsNullOrWhiteSpace(cfg.PluginId))
        {
            sw.Stop();
            var err = "[配置错误] 缺少有效的插件直调配置 (pluginId)";
            await executionStore.InsertAsync(new ExecutionRecord
            {
                Source = (int)source,
                ScheduleTaskId = task.Id,
                CommandId = Guid.Empty,
                CommandName = task.Name,
                CommandText = "[插件直调配置无效]",
                Status = (int)ExecutionStatus.Failure,
                TriggerBy = triggerBy,
                ErrorOutput = err,
                StartTime = start,
                EndTime = DateTime.Now,
                DurationMs = sw.ElapsedMilliseconds,
                TargetType = (int)TargetType.Local,
            });
            if (task.NotifyOnFailure) await TryNotifyFailureAsync(task, err, ct);
            return;
        }

        var method = string.IsNullOrWhiteSpace(cfg.Method) ? "GET" : cfg.Method.Trim().ToUpperInvariant();
        var opPath = (cfg.Path ?? string.Empty).Trim();
        var display = $"[插件] {cfg.PluginId} · {method} /{opPath.TrimStart('/')}";

        var plugin = await pluginManager.GetByIdAsync(cfg.PluginId, ct);
        if (plugin is not null && plugin.State != PluginState.Disabled && plugin.State != PluginState.Running && cfg.AutoStart)
        {
            logger.LogInformation("定时任务自动拉起未运行插件: {PluginId}", cfg.PluginId);
            await pluginManager.StartAsync(cfg.PluginId, ct);
        }

        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        if (task.TimeoutSeconds is > 0) timeoutCts.CancelAfter(TimeSpan.FromSeconds(task.TimeoutSeconds.Value));

        var resp = await pluginManager.InvokeServiceAsync(new PluginInvokeRequest
        {
            PluginId = cfg.PluginId,
            ActionOrPath = opPath,
            Method = method,
            Payload = cfg.Payload,
            ContentType = string.IsNullOrWhiteSpace(cfg.ContentType) ? "application/json" : cfg.ContentType,
            CallerAuth = "scheduler",
            MaxRetries = Math.Clamp(task.MaxRetries, 0, 3),
        }, timeoutCts.Token);
        sw.Stop();

        var status = resp.Success ? ExecutionStatus.Success : (resp.StatusCode == 504 ? ExecutionStatus.Timeout : ExecutionStatus.Failure);
        await executionStore.InsertAsync(new ExecutionRecord
        {
            Source = (int)source,
            ScheduleTaskId = task.Id,
            CommandId = Guid.Empty,
            CommandName = task.Name,
            CommandText = display,
            Status = (int)status,
            ExitCode = resp.StatusCode,
            TriggerBy = triggerBy,
            Output = resp.Success ? (resp.Output ?? string.Empty) : string.Empty,
            ErrorOutput = resp.Success ? string.Empty : (resp.Output ?? resp.Error ?? $"HTTP {resp.StatusCode}"),
            StartTime = start,
            EndTime = DateTime.Now,
            DurationMs = sw.ElapsedMilliseconds,
            TargetType = (int)TargetType.Local,
        });

        if (task.NotifyOnFailure && !resp.Success)
        {
            await TryNotifyFailureAsync(task, $"{display} 失败 (HTTP {resp.StatusCode}): {resp.Output ?? resp.Error}", ct);
        }
    }

    private async Task ExecuteMcpToolTaskAsync(ScheduleTask task, ExecutionSource source, string triggerBy, CancellationToken ct)
    {
        var start = DateTime.Now;
        var sw = Stopwatch.StartNew();
        ScheduleMcpToolConfig? cfg = null;
        try
        {
            if (!string.IsNullOrWhiteSpace(task.PluginConfigJson))
            {
                cfg = JsonSerializer.Deserialize(task.PluginConfigJson, WorkflowJsonContext.Default.ScheduleMcpToolConfig);
            }
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "解析定时任务 MCP 工具配置失败: Task={Task}", task.Name);
        }

        if (cfg is null || string.IsNullOrWhiteSpace(cfg.ToolName))
        {
            sw.Stop();
            var err = "[配置错误] 缺少有效的 MCP 工具名称 (toolName)";
            await executionStore.InsertAsync(new ExecutionRecord
            {
                Source = (int)source,
                ScheduleTaskId = task.Id,
                CommandId = Guid.Empty,
                CommandName = task.Name,
                CommandText = "[MCP 工具配置无效]",
                Status = (int)ExecutionStatus.Failure,
                TriggerBy = triggerBy,
                ErrorOutput = err,
                StartTime = start,
                EndTime = DateTime.Now,
                DurationMs = sw.ElapsedMilliseconds,
                TargetType = (int)TargetType.Local,
            });
            if (task.NotifyOnFailure) await TryNotifyFailureAsync(task, err, ct);
            return;
        }

        var display = $"[MCP] {cfg.ToolName}";
        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        if (task.TimeoutSeconds is > 0) timeoutCts.CancelAfter(TimeSpan.FromSeconds(task.TimeoutSeconds.Value));

        var maxRetries = Math.Clamp(task.MaxRetries, 0, 3);
        McpToolDispatchResult res;
        if (maxRetries == 0)
        {
            res = await mcpDispatcher.InvokeToolAsync(cfg.ToolName, cfg.ArgumentsJson, triggerBy, timeoutCts.Token);
        }
        else
        {
            var pipeline = new ResiliencePipelineBuilder<McpToolDispatchResult>()
                .AddRetry(new RetryStrategyOptions<McpToolDispatchResult>
                {
                    MaxRetryAttempts = maxRetries,
                    BackoffType = DelayBackoffType.Exponential,
                    Delay = TimeSpan.FromMilliseconds(250),
                    ShouldHandle = new PredicateBuilder<McpToolDispatchResult>()
                        .HandleResult(r => !r.Success && r.StatusCode is 502 or 503 or 504),
                })
                .Build();
            res = await pipeline.ExecuteAsync(
                async token => await mcpDispatcher.InvokeToolAsync(cfg.ToolName, cfg.ArgumentsJson, triggerBy, token),
                timeoutCts.Token);
        }
        sw.Stop();

        var status = res.Success ? ExecutionStatus.Success : (res.StatusCode == 504 ? ExecutionStatus.Timeout : ExecutionStatus.Failure);
        await executionStore.InsertAsync(new ExecutionRecord
        {
            Source = (int)source,
            ScheduleTaskId = task.Id,
            CommandId = Guid.Empty,
            CommandName = task.Name,
            CommandText = display,
            Status = (int)status,
            ExitCode = res.StatusCode,
            TriggerBy = triggerBy,
            Output = res.Success ? res.Output : string.Empty,
            ErrorOutput = res.Success ? string.Empty : res.ErrorOutput,
            StartTime = start,
            EndTime = DateTime.Now,
            DurationMs = sw.ElapsedMilliseconds,
            TargetType = (int)TargetType.Local,
        });

        if (task.NotifyOnFailure && !res.Success)
        {
            await TryNotifyFailureAsync(task, $"{display} 失败: {res.ErrorOutput}", ct);
        }
    }

    /// <summary>任务失败时异步经 notify-center 告警（失败仅记录日志，绝不阻塞调度器）。</summary>
    private async Task TryNotifyFailureAsync(ScheduleTask task, string reason, CancellationToken ct)
    {
        try
        {
            var notify = await pluginManager.GetByIdAsync("notify-center", ct);
            if (notify is null || notify.State != PluginState.Running)
            {
                return;
            }

            using var ms = new MemoryStream();
            using (var w = new Utf8JsonWriter(ms))
            {
                w.WriteStartObject();
                w.WriteString("title", $"定时任务失败：{task.Name}");
                w.WriteString("body", reason.Length > 1000 ? reason[..1000] : reason);
                w.WriteString("severity", "error");
                w.WriteString("source", $"scheduler:{task.Id:N}"[..18]);
                w.WriteStartArray("tags");
                w.WriteStringValue("scheduler");
                w.WriteStringValue("failure");
                w.WriteEndArray();
                w.WriteEndObject();
            }

            await pluginManager.InvokeServiceAsync(new PluginInvokeRequest
            {
                PluginId = "notify-center",
                ActionOrPath = "/api/v1/notify",
                Method = "POST",
                Payload = Encoding.UTF8.GetString(ms.ToArray()),
                ContentType = "application/json",
                CallerAuth = "scheduler",
            }, ct);
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "定时任务失败告警发送异常（已忽略）: Task={Task}", task.Name);
        }
    }

    private async Task ExecuteMultiHostTaskAsync(
        ScheduleTask task, 
        LinuxCommand command, 
        ExecutionSource source, 
        string triggerBy)
    {
        List<string> hostIds = [];
        try
        {
            if (task.TargetHostIds!.TrimStart().StartsWith("["))
            {
                hostIds = JsonSerializer.Deserialize(task.TargetHostIds, WorkflowJsonContext.Default.ListString) ?? [];
            }
            else
            {
                hostIds = task.TargetHostIds.Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries).ToList();
            }
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "解析 TargetHostIds 失败: {Json}", task.TargetHostIds);
            return;
        }

        var batchId = $"sched-multi-{Guid.NewGuid():N}";
        int stepOrder = 0;
        var timeoutSeconds = task.TimeoutSeconds ?? (command.TimeoutSeconds is null or <= 0 ? 60 : command.TimeoutSeconds.Value);

        foreach (var hostId in hostIds)
        {
            stepOrder++;
            var target = ExecutionTarget.Remote(hostId);
            var cmdContext = new CommandExecutionContext(
                CommandText: command.CommandText,
                ScriptType: command.ScriptType,
                Arguments: task.Arguments,
                TimeoutSeconds: timeoutSeconds,
                WorkingDirectory: null,
                Target: target,
                TriggerBy: triggerBy,
                CommandId: command.Id,
                ScheduleTaskId: task.Id,
                ExecutionTarget: !string.IsNullOrWhiteSpace(task.ExecutionTarget) ? task.ExecutionTarget : (command.ExecutionTarget ?? "container"),
                BatchId: batchId,
                StepOrder: stepOrder
            );

            var res = await executionEngine.ExecuteCommandAsync(cmdContext, command.Name);
            if (res.Status == ExecutionStatus.Failure && task.FailurePolicy == (int)FailurePolicy.FailFast)
            {
                logger.LogWarning("定时任务多主机分发在主机 {HostId} 失败，按 FailFast 策略中止后续主机分发", hostId);
                break;
            }
        }
    }
}
