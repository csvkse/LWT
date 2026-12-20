using System.Diagnostics;
using System.Text;
using LinuxWebTool.Contracts.Features.Commands.Contracts;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Contracts.Features.Workflows.Contracts;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.Infrastructure.Features.Workflows.Adapters;

/// <summary>
/// 工作流统一插件服务活动 (Activity: plugin / extension)
/// </summary>
public sealed class ExtensionActionActivity(
    IPluginManager pluginManager,
    ILogger<ExtensionActionActivity> logger) : IWorkflowActivity
{
    public string ActivityType => "extension";

    public async Task<ActivityResult> ExecuteAsync(ActivityExecutionContext context, CancellationToken cancellationToken = default)
    {
        var sw = Stopwatch.StartNew();
        var step = context.Step;
        var p = step.Parameters ?? new Dictionary<string, string>();

        p.TryGetValue("extensionId", out var extId);
        if (string.IsNullOrWhiteSpace(extId)) p.TryGetValue("extension_id", out extId);
        if (string.IsNullOrWhiteSpace(extId)) p.TryGetValue("pluginId", out extId);
        if (string.IsNullOrWhiteSpace(extId)) p.TryGetValue("plugin_id", out extId);

        if (string.IsNullOrWhiteSpace(extId))
        {
            return new ActivityResult(
                Status: ExecutionStatus.Failure,
                ExitCode: -1,
                Output: string.Empty,
                ErrorOutput: "插件/扩展服务步骤缺少必填的 'pluginId' 或 'extensionId' 参数",
                DurationMs: 0,
                TimedOut: false
            );
        }

        p.TryGetValue("action", out var action);
        if (string.IsNullOrWhiteSpace(action)) action = "status";

        p.TryGetValue("param", out var paramVal);

        try
        {
            logger.LogInformation("工作流执行插件动作: [{PluginId}] {Action}", extId, action);
            var result = await pluginManager.ExecuteActionAsync(new PluginActionRequest
            {
                PluginId = extId,
                Action = action,
                Param = paramVal
            }, cancellationToken);

            sw.Stop();
            var isSuccess = result.Status == "succeeded";

            var failureStatus = IsPausePolicy(step.FailurePolicy) ? ExecutionStatus.Paused : ExecutionStatus.Failure;

            return new ActivityResult(
                Status: isSuccess ? ExecutionStatus.Success : failureStatus,
                ExitCode: result.ExitCode ?? (isSuccess ? 0 : 1),
                Output: isSuccess ? (result.Message ?? "动作执行成功") : string.Empty,
                ErrorOutput: isSuccess ? string.Empty : (result.Error ?? result.Message ?? "动作执行失败"),
                DurationMs: sw.ElapsedMilliseconds,
                TimedOut: false
            );
        }
        catch (Exception ex)
        {
            sw.Stop();
            logger.LogError(ex, "工作流执行插件动作异常: [{PluginId}] {Action}", extId, action);
            var failureStatus = IsPausePolicy(step.FailurePolicy) ? ExecutionStatus.Paused : ExecutionStatus.Failure;
            return new ActivityResult(
                Status: failureStatus,
                ExitCode: -1,
                Output: string.Empty,
                ErrorOutput: $"插件服务异常: {ex.Message}",
                DurationMs: sw.ElapsedMilliseconds,
                TimedOut: false
            );
        }
    }

    private static bool IsPausePolicy(string? policy)
    {
        if (string.IsNullOrWhiteSpace(policy)) return true;
        return policy.Equals("PauseOnFailure", StringComparison.OrdinalIgnoreCase) ||
               policy.Equals("Pause", StringComparison.OrdinalIgnoreCase);
    }
}

/// <summary>
/// 工作流常驻服务与守护活动 (Activity: worker)
/// </summary>
public sealed class WorkerServiceActivity(
    IPluginManager pluginManager,
    ILogger<WorkerServiceActivity> logger) : IWorkflowActivity
{
    public string ActivityType => "worker";

    public async Task<ActivityResult> ExecuteAsync(ActivityExecutionContext context, CancellationToken cancellationToken = default)
    {
        var sw = Stopwatch.StartNew();
        var step = context.Step;
        var p = step.Parameters ?? new Dictionary<string, string>();

        p.TryGetValue("workerId", out var workerId);
        if (string.IsNullOrWhiteSpace(workerId)) p.TryGetValue("worker_id", out workerId);
        if (string.IsNullOrWhiteSpace(workerId)) p.TryGetValue("pluginId", out workerId);

        if (string.IsNullOrWhiteSpace(workerId))
        {
            return new ActivityResult(
                Status: ExecutionStatus.Failure,
                ExitCode: -1,
                Output: string.Empty,
                ErrorOutput: "Worker/Plugin 步骤缺少必填的 'pluginId' 或 'workerId' 参数",
                DurationMs: 0,
                TimedOut: false
            );
        }

        p.TryGetValue("operation", out var operation);
        if (string.IsNullOrWhiteSpace(operation)) operation = "invoke";

        var failureStatus = IsPausePolicy(step.FailurePolicy) ? ExecutionStatus.Paused : ExecutionStatus.Failure;

        try
        {
            logger.LogInformation("工作流执行服务操作: [{PluginId}] {Op}", workerId, operation);

            switch (operation.ToLowerInvariant())
            {
                case "start":
                {
                    var ok = await pluginManager.StartAsync(workerId, cancellationToken);
                    sw.Stop();
                    return new ActivityResult(
                        Status: ok ? ExecutionStatus.Success : failureStatus,
                        ExitCode: ok ? 0 : 1,
                        Output: ok ? $"插件服务 '{workerId}' 启动成功" : string.Empty,
                        ErrorOutput: ok ? string.Empty : $"插件服务 '{workerId}' 启动失败",
                        DurationMs: sw.ElapsedMilliseconds,
                        TimedOut: false);
                }

                case "stop":
                {
                    var ok = await pluginManager.StopAsync(workerId, cancellationToken);
                    sw.Stop();
                    return new ActivityResult(
                        Status: ok ? ExecutionStatus.Success : failureStatus,
                        ExitCode: ok ? 0 : 1,
                        Output: ok ? $"插件服务 '{workerId}' 已停止" : string.Empty,
                        ErrorOutput: ok ? string.Empty : $"插件服务 '{workerId}' 停止失败",
                        DurationMs: sw.ElapsedMilliseconds,
                        TimedOut: false);
                }

                case "restart":
                {
                    var ok = await pluginManager.RestartAsync(workerId, cancellationToken);
                    sw.Stop();
                    return new ActivityResult(
                        Status: ok ? ExecutionStatus.Success : failureStatus,
                        ExitCode: ok ? 0 : 1,
                        Output: ok ? $"插件服务 '{workerId}' 重启成功" : string.Empty,
                        ErrorOutput: ok ? string.Empty : $"插件服务 '{workerId}' 重启失败",
                        DurationMs: sw.ElapsedMilliseconds,
                        TimedOut: false);
                }

                case "invoke":
                default:
                {
                    var plugin = await pluginManager.GetByIdAsync(workerId, cancellationToken);
                    if (plugin == null)
                    {
                        sw.Stop();
                        return new ActivityResult(
                            Status: failureStatus,
                            ExitCode: -1,
                            Output: string.Empty,
                            ErrorOutput: $"未找到插件服务 '{workerId}'",
                            DurationMs: sw.ElapsedMilliseconds,
                            TimedOut: false);
                    }

                    if (plugin.State == PluginState.Disabled)
                    {
                        sw.Stop();
                        return new ActivityResult(
                            Status: failureStatus,
                            ExitCode: -1,
                            Output: string.Empty,
                            ErrorOutput: $"插件服务 '{workerId}' 已被显式禁用，工作流无法调用",
                            DurationMs: sw.ElapsedMilliseconds,
                            TimedOut: false);
                    }

                    if (plugin.State != PluginState.Running || !plugin.AllocatedPort.HasValue)
                    {
                        var startOk = await pluginManager.StartAsync(workerId, cancellationToken);
                        if (!startOk)
                        {
                            sw.Stop();
                            return new ActivityResult(
                                Status: failureStatus,
                                ExitCode: -1,
                                Output: string.Empty,
                                ErrorOutput: $"插件服务 '{workerId}' 未在运行且自动拉起失败",
                                DurationMs: sw.ElapsedMilliseconds,
                                TimedOut: false);
                        }
                        plugin = await pluginManager.GetByIdAsync(workerId, cancellationToken);
                    }

                    p.TryGetValue("subPath", out var subPath);
                    if (string.IsNullOrWhiteSpace(subPath)) p.TryGetValue("sub_path", out subPath);
                    subPath = subPath?.TrimStart('/') ?? string.Empty;

                    p.TryGetValue("method", out var method);
                    method = string.IsNullOrWhiteSpace(method) ? "GET" : method.ToUpperInvariant();

                    p.TryGetValue("body", out var body);
                    p.TryGetValue("contentType", out var contentType);
                    p.TryGetValue("maxRetries", out var maxRetriesRaw);
                    var maxRetries = int.TryParse(maxRetriesRaw, out var mr) ? Math.Clamp(mr, 0, 3) : 0;

                    // 统一经由 IPluginManager.InvokeServiceAsync -> PluginBroker 调用，
                    // 自动注入 X-LWT-Internal-Secret 与 X-LWT-Caller-Auth=workflow，复用超时、响应上限与 Polly 重试。
                    var brokerResp = await pluginManager.InvokeServiceAsync(new PluginInvokeRequest
                    {
                        PluginId = workerId,
                        ActionOrPath = subPath,
                        Method = method,
                        Payload = body,
                        ContentType = string.IsNullOrWhiteSpace(contentType) ? "application/json" : contentType,
                        CallerAuth = "workflow",
                        MaxRetries = maxRetries,
                    }, cancellationToken);
                    sw.Stop();

                    return new ActivityResult(
                        Status: brokerResp.Success ? ExecutionStatus.Success : failureStatus,
                        ExitCode: brokerResp.StatusCode,
                        Output: brokerResp.Success ? (brokerResp.Output ?? string.Empty) : string.Empty,
                        ErrorOutput: brokerResp.Success ? string.Empty : (brokerResp.Output ?? $"HTTP 状态码: {brokerResp.StatusCode}"),
                        DurationMs: sw.ElapsedMilliseconds,
                        TimedOut: brokerResp.StatusCode == 504);
                }
            }
        }
        catch (Exception ex)
        {
            sw.Stop();
            logger.LogError(ex, "工作流执行服务操作异常: [{PluginId}] {Op}", workerId, operation);
            return new ActivityResult(
                Status: failureStatus,
                ExitCode: -1,
                Output: string.Empty,
                ErrorOutput: $"插件服务异常: {ex.Message}",
                DurationMs: sw.ElapsedMilliseconds,
                TimedOut: false);
        }
    }

    private static bool IsPausePolicy(string? policy)
    {
        if (string.IsNullOrWhiteSpace(policy)) return true;
        return policy.Equals("PauseOnFailure", StringComparison.OrdinalIgnoreCase) ||
               policy.Equals("Pause", StringComparison.OrdinalIgnoreCase);
    }
}

/// <summary>
/// 工作流统一通知活动 (Activity: notify) —— 通过 IPluginManager.InvokeServiceAsync 调用 notify-center 插件。
/// </summary>
public sealed class NotifyCenterActivity(
    IPluginManager pluginManager,
    ILogger<NotifyCenterActivity> logger) : IWorkflowActivity
{
    public string ActivityType => "notify";

    public async Task<ActivityResult> ExecuteAsync(ActivityExecutionContext context, CancellationToken cancellationToken = default)
    {
        var sw = Stopwatch.StartNew();
        var p = context.Step.Parameters ?? new Dictionary<string, string>();
        p.TryGetValue("title", out var title);
        p.TryGetValue("body", out var body);
        p.TryGetValue("severity", out var severity);
        p.TryGetValue("tags", out var tagsRaw);
        p.TryGetValue("channels", out var channelsRaw);
        p.TryGetValue("dedupeKey", out var dedupeKey);
        p.TryGetValue("e2eeEnabled", out var e2eeEnabledRaw);
        p.TryGetValue("e2eeScheme", out var e2eeScheme);
        p.TryGetValue("e2eeScope", out var e2eeScope);
        p.TryGetValue("e2eeRecipients", out var e2eeRecipientsRaw);

        if (string.IsNullOrWhiteSpace(title) && string.IsNullOrWhiteSpace(body))
        {
            return new ActivityResult(
                Status: ExecutionStatus.Failure,
                ExitCode: -1,
                Output: string.Empty,
                ErrorOutput: "notify 步骤缺少必填的 'title' 或 'body' 参数",
                DurationMs: 0,
                TimedOut: false);
        }

        using var ms = new MemoryStream();
        using (var w = new System.Text.Json.Utf8JsonWriter(ms))
        {
            w.WriteStartObject();
            w.WriteString("title", string.IsNullOrWhiteSpace(title) ? context.Step.Name : title);
            w.WriteString("body", body ?? string.Empty);
            w.WriteString("severity", string.IsNullOrWhiteSpace(severity) ? "info" : severity);
            w.WriteString("source", "workflow:" + context.WorkflowId.ToString("N")[..8]);
            if (!string.IsNullOrWhiteSpace(dedupeKey)) w.WriteString("dedupeKey", dedupeKey);
            WriteCsvArray(w, "tags", tagsRaw);
            WriteCsvArray(w, "channels", channelsRaw);
            if (bool.TryParse(e2eeEnabledRaw?.Trim(), out var e2eeEnabled))
            {
                // 仅支持无明文口令覆盖（对称方案复用渠道 e2eeKey，默认推荐 jwe-ecdh-p256 公钥加密）
                w.WriteStartObject("e2ee");
                w.WriteBoolean("enabled", e2eeEnabled);
                if (!string.IsNullOrWhiteSpace(e2eeScheme)) w.WriteString("scheme", e2eeScheme.Trim());
                if (!string.IsNullOrWhiteSpace(e2eeScope)) w.WriteString("scope", e2eeScope.Trim());
                WriteCsvArray(w, "recipients", e2eeRecipientsRaw);
                w.WriteEndObject();
            }
            w.WriteEndObject();
        }

        try
        {
            var resp = await pluginManager.InvokeServiceAsync(new PluginInvokeRequest
            {
                PluginId = "notify-center",
                ActionOrPath = "/api/v1/notify",
                Method = "POST",
                Payload = Encoding.UTF8.GetString(ms.ToArray()),
                ContentType = "application/json",
                CallerAuth = "workflow"
            }, cancellationToken);
            sw.Stop();
            return new ActivityResult(
                Status: resp.Success ? ExecutionStatus.Success : ExecutionStatus.Failure,
                ExitCode: resp.StatusCode,
                Output: resp.Success ? (resp.Output ?? string.Empty) : string.Empty,
                ErrorOutput: resp.Success ? string.Empty : (resp.Output ?? $"HTTP {resp.StatusCode}"),
                DurationMs: sw.ElapsedMilliseconds,
                TimedOut: false);
        }
        catch (Exception ex)
        {
            sw.Stop();
            logger.LogError(ex, "工作流 notify 步骤执行异常");
            return new ActivityResult(
                Status: ExecutionStatus.Failure,
                ExitCode: -1,
                Output: string.Empty,
                ErrorOutput: ex.Message,
                DurationMs: sw.ElapsedMilliseconds,
                TimedOut: false);
        }
    }

    private static void WriteCsvArray(System.Text.Json.Utf8JsonWriter w, string name, string? csv)
    {
        if (string.IsNullOrWhiteSpace(csv)) return;
        w.WriteStartArray(name);
        foreach (var part in csv.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            w.WriteStringValue(part);
        }
        w.WriteEndArray();
    }
}
