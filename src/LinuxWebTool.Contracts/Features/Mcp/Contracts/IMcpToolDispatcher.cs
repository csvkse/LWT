namespace LinuxWebTool.Contracts.Features.Mcp.Contracts;

/// <summary>定时任务与工作流统一调用 MCP 工具的返回结果（AOT 兼容）。</summary>
public sealed record McpToolDispatchResult(
    bool Success,
    int StatusCode,
    string Output,
    string ErrorOutput,
    long DurationMs);

/// <summary>
/// 跨层 MCP 工具调度器抽象（解耦 Infrastructure 与 WebHost 的 McpServerEngine）。
/// </summary>
public interface IMcpToolDispatcher
{
    Task<IReadOnlyList<McpToolDefinition>> ListToolsAsync(CancellationToken ct = default);
    Task<McpToolDispatchResult> InvokeToolAsync(string toolName, string? argumentsJson, string triggerBy, CancellationToken ct = default);
}
