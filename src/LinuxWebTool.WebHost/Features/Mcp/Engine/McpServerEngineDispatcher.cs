using System.Diagnostics;
using System.Text;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Mcp.Contracts;
using LinuxWebTool.WebHost.Composition;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;

namespace LinuxWebTool.WebHost.Features.Mcp.Engine;

/// <summary>
/// 宿主可信 MCP 工具调度器实现（复用 McpServerEngine，供定时任务与工作流直接调用全部内置与插件 MCP 工具）。
/// 通过 IServiceProvider 延迟解析 McpServerEngine，避免 WorkflowMcpToolProvider → ActivityRegistry → McpToolActivity → McpServerEngine 循环依赖。
/// </summary>
public sealed class McpServerEngineDispatcher(IServiceProvider serviceProvider) : IMcpToolDispatcher
{
    public async Task<IReadOnlyList<McpToolDefinition>> ListToolsAsync(CancellationToken ct = default)
    {
        var engine = serviceProvider.GetRequiredService<McpServerEngine>();
        var httpContext = new DefaultHttpContext { RequestAborted = ct };
        var req = new McpRpcRequest("2.0", "sched-list", "tools/list", null);
        var resp = await engine.HandleRequestAsync(req, callerKey: null, httpContext);
        if (resp.Error is not null || resp.Result is null)
        {
            return [];
        }

        if (!resp.Result.Value.TryGetProperty("tools", out var toolsEl) || toolsEl.ValueKind != JsonValueKind.Array)
        {
            return [];
        }

        var list = JsonSerializer.Deserialize(toolsEl.GetRawText(), AppJsonSerializerContext.Default.ListMcpToolDefinition);
        return list ?? [];
    }

    public async Task<McpToolDispatchResult> InvokeToolAsync(
        string toolName,
        string? argumentsJson,
        string triggerBy,
        CancellationToken ct = default)
    {
        var sw = Stopwatch.StartNew();
        if (string.IsNullOrWhiteSpace(toolName))
        {
            return new McpToolDispatchResult(false, 400, string.Empty, "MCP 工具名称不能为空", 0);
        }

        JsonElement paramsEl;
        try
        {
            using var ms = new MemoryStream();
            using (var w = new Utf8JsonWriter(ms))
            {
                w.WriteStartObject();
                w.WriteString("name", toolName.Trim());
                w.WritePropertyName("arguments");
                if (!string.IsNullOrWhiteSpace(argumentsJson))
                {
                    using var argsDoc = JsonDocument.Parse(argumentsJson);
                    argsDoc.RootElement.WriteTo(w);
                }
                else
                {
                    w.WriteStartObject();
                    w.WriteEndObject();
                }
                w.WriteEndObject();
            }
            using var doc = JsonDocument.Parse(ms.ToArray());
            paramsEl = doc.RootElement.Clone();
        }
        catch (JsonException ex)
        {
            sw.Stop();
            return new McpToolDispatchResult(false, 400, string.Empty, $"MCP 参数 JSON 无效: {ex.Message}", sw.ElapsedMilliseconds);
        }

        var httpContext = new DefaultHttpContext { RequestAborted = ct };
        httpContext.Items["LwtTriggerBy"] = triggerBy;

        var engine = serviceProvider.GetRequiredService<McpServerEngine>();
        var rpcReq = new McpRpcRequest("2.0", $"{triggerBy}-{Guid.NewGuid():N}", "tools/call", paramsEl);
        var resp = await engine.HandleRequestAsync(rpcReq, callerKey: null, httpContext);
        sw.Stop();

        if (resp.Error is not null)
        {
            return new McpToolDispatchResult(false, 500, string.Empty, $"{resp.Error.Message} (code={resp.Error.Code})", sw.ElapsedMilliseconds);
        }

        if (resp.Result is null)
        {
            return new McpToolDispatchResult(false, 500, string.Empty, "MCP 工具返回为空", sw.ElapsedMilliseconds);
        }

        var isError = resp.Result.Value.TryGetProperty("isError", out var errProp) && errProp.ValueKind == JsonValueKind.True;
        var textSb = new StringBuilder();
        if (resp.Result.Value.TryGetProperty("content", out var contentProp) && contentProp.ValueKind == JsonValueKind.Array)
        {
            foreach (var item in contentProp.EnumerateArray())
            {
                if (item.TryGetProperty("text", out var tProp) && tProp.ValueKind == JsonValueKind.String)
                {
                    if (textSb.Length > 0) textSb.AppendLine();
                    textSb.Append(tProp.GetString());
                }
            }
        }

        var text = textSb.ToString();
        return isError
            ? new McpToolDispatchResult(false, 500, string.Empty, text, sw.ElapsedMilliseconds)
            : new McpToolDispatchResult(true, 200, text, string.Empty, sw.ElapsedMilliseconds);
    }
}
