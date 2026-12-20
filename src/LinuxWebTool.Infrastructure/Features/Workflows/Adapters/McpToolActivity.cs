using System.Diagnostics;
using LinuxWebTool.Contracts.Features.Commands.Contracts;
using LinuxWebTool.Contracts.Features.Mcp.Contracts;
using LinuxWebTool.Contracts.Features.Workflows.Contracts;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.Infrastructure.Features.Workflows.Adapters;

/// <summary>
/// 工作流统一 MCP 工具活动 (Activity: mcp) —— 通过 IMcpToolDispatcher 调用任意内置或动态插件 MCP 工具。
/// </summary>
public sealed class McpToolActivity(
    IMcpToolDispatcher mcpDispatcher,
    ILogger<McpToolActivity> logger) : IWorkflowActivity
{
    public string ActivityType => "mcp";

    public async Task<ActivityResult> ExecuteAsync(ActivityExecutionContext context, CancellationToken cancellationToken = default)
    {
        var sw = Stopwatch.StartNew();
        var step = context.Step;
        var p = step.Parameters ?? new Dictionary<string, string>();
        var failureStatus = IsPausePolicy(step.FailurePolicy) ? ExecutionStatus.Paused : ExecutionStatus.Failure;

        p.TryGetValue("toolName", out var toolName);
        if (string.IsNullOrWhiteSpace(toolName)) p.TryGetValue("tool_name", out toolName);
        if (string.IsNullOrWhiteSpace(toolName)) p.TryGetValue("tool", out toolName);

        if (string.IsNullOrWhiteSpace(toolName))
        {
            return new ActivityResult(
                Status: failureStatus,
                ExitCode: -1,
                Output: string.Empty,
                ErrorOutput: "mcp 步骤缺少必填的 'toolName' 参数",
                DurationMs: 0,
                TimedOut: false);
        }

        p.TryGetValue("arguments", out var argumentsJson);
        if (string.IsNullOrWhiteSpace(argumentsJson)) p.TryGetValue("args", out argumentsJson);

        try
        {
            logger.LogInformation("工作流调用 MCP 工具: {ToolName}", toolName);
            var res = await mcpDispatcher.InvokeToolAsync(toolName.Trim(), argumentsJson, "workflow", cancellationToken);
            sw.Stop();

            return new ActivityResult(
                Status: res.Success ? ExecutionStatus.Success : failureStatus,
                ExitCode: res.StatusCode,
                Output: res.Success ? res.Output : string.Empty,
                ErrorOutput: res.Success ? string.Empty : (string.IsNullOrWhiteSpace(res.ErrorOutput) ? res.Output : res.ErrorOutput),
                DurationMs: sw.ElapsedMilliseconds,
                TimedOut: res.StatusCode == 504);
        }
        catch (Exception ex)
        {
            sw.Stop();
            logger.LogError(ex, "工作流执行 MCP 工具异常: {ToolName}", toolName);
            return new ActivityResult(
                Status: failureStatus,
                ExitCode: -1,
                Output: string.Empty,
                ErrorOutput: $"MCP 工具异常: {ex.Message}",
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
