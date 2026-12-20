using System.Text;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Mcp.Contracts;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.WebHost.Features.Plugins.Gateway;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.WebHost.Features.Mcp.Engine.Providers;

public sealed partial class DynamicPluginMcpToolProvider
{
    private async ValueTask<IReadOnlyList<McpToolDefinition>?> ProbeLiveToolsAsync(
        string pluginId,
        int port,
        string endpoint,
        string? internalSecret,
        CancellationToken ct)
    {
        try
        {
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(DiscoveryTimeout);

            var client = _httpClientFactory.CreateClient();
            using var req = new HttpRequestMessage(HttpMethod.Post, $"http://127.0.0.1:{port}{endpoint}");
            req.Headers.TryAddWithoutValidation("X-LWT-Caller-Plugin", "mcp");
            req.Headers.TryAddWithoutValidation("Accept", "application/json, text/event-stream");
            PluginOutboundHeaderPolicy.TryInjectInternalSecret(req, internalSecret);
            req.Content = new StringContent(
                """{"jsonrpc":"2.0","id":"lwt-discover","method":"tools/list","params":{}}""",
                Encoding.UTF8,
                "application/json");

            using var resp = await client.SendAsync(req, timeoutCts.Token);
            if (!resp.IsSuccessStatusCode)
            {
                return null;
            }

            var raw = await resp.Content.ReadAsStringAsync(timeoutCts.Token);
            var json = ExtractJsonRpcPayload(resp.Content.Headers.ContentType?.MediaType, raw);
            if (string.IsNullOrWhiteSpace(json))
            {
                return null;
            }

            using var doc = JsonDocument.Parse(json);
            if (!doc.RootElement.TryGetProperty("result", out var res) ||
                !res.TryGetProperty("tools", out var toolsEl) ||
                toolsEl.ValueKind != JsonValueKind.Array)
            {
                return null;
            }

            var list = new List<McpToolDefinition>();
            foreach (var item in toolsEl.EnumerateArray())
            {
                if (!item.TryGetProperty("name", out var nameEl) || string.IsNullOrWhiteSpace(nameEl.GetString()))
                {
                    continue;
                }

                var desc = item.TryGetProperty("description", out var descEl) ? descEl.GetString() ?? string.Empty : string.Empty;
                var schema = item.TryGetProperty("inputSchema", out var schemaEl) && schemaEl.ValueKind == JsonValueKind.Object
                    ? schemaEl.Clone()
                    : DefaultEmptySchema;

                list.Add(new McpToolDefinition(nameEl.GetString()!, desc, schema));
            }

            return list;
        }
        catch (Exception ex)
        {
            _logger?.LogDebug(ex, "探测插件 '{PluginId}' 实时 MCP tools/list 失败，将回退清单声明", pluginId);
            return null;
        }
    }

    private static List<McpToolDefinition> ConvertDeclaredTools(IReadOnlyList<PluginMcpToolDefinition> declared)
    {
        var list = new List<McpToolDefinition>(declared.Count);
        foreach (var item in declared)
        {
            if (string.IsNullOrWhiteSpace(item.Name))
            {
                continue;
            }

            var schema = item.InputSchema.HasValue && item.InputSchema.Value.ValueKind == JsonValueKind.Object
                ? item.InputSchema.Value.Clone()
                : DefaultEmptySchema;
            list.Add(new McpToolDefinition(item.Name, item.Description ?? string.Empty, schema));
        }

        return list;
    }

    private static string BuildToolCallPayload(string toolName, JsonElement? arguments)
    {
        using var ms = new MemoryStream();
        using (var w = new Utf8JsonWriter(ms))
        {
            w.WriteStartObject();
            w.WriteString("jsonrpc", "2.0");
            w.WriteString("id", "lwt-call");
            w.WriteString("method", "tools/call");
            w.WriteStartObject("params");
            w.WriteString("name", toolName);
            w.WritePropertyName("arguments");
            if (arguments.HasValue && arguments.Value.ValueKind == JsonValueKind.Object)
            {
                arguments.Value.WriteTo(w);
            }
            else
            {
                w.WriteStartObject();
                w.WriteEndObject();
            }
            w.WriteEndObject();
            w.WriteEndObject();
        }

        return Encoding.UTF8.GetString(ms.ToArray());
    }

    private static McpToolExecutionResult ParseToolCallResponse(string? mediaType, string body)
    {
        var json = ExtractJsonRpcPayload(mediaType, body);
        if (string.IsNullOrWhiteSpace(json))
        {
            return McpToolExecutionResult.Error("插件 MCP 端点返回空响应");
        }

        try
        {
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;
            if (root.TryGetProperty("error", out var err) && err.ValueKind == JsonValueKind.Object)
            {
                var msg = err.TryGetProperty("message", out var m) ? m.GetString() : err.GetRawText();
                return McpToolExecutionResult.Error(msg ?? "插件 MCP 调用报错");
            }

            if (root.TryGetProperty("result", out var res) && res.ValueKind == JsonValueKind.Object)
            {
                var isError = res.TryGetProperty("isError", out var errFlag) && errFlag.ValueKind == JsonValueKind.True;
                var parts = new List<string>();
                if (res.TryGetProperty("content", out var content) && content.ValueKind == JsonValueKind.Array)
                {
                    foreach (var c in content.EnumerateArray())
                    {
                        if (c.TryGetProperty("text", out var textEl) && textEl.ValueKind == JsonValueKind.String)
                        {
                            parts.Add(textEl.GetString() ?? string.Empty);
                        }
                        else
                        {
                            parts.Add(c.GetRawText());
                        }
                    }
                }

                var combined = parts.Count > 0 ? string.Join("\n", parts) : res.GetRawText();
                return isError ? McpToolExecutionResult.Error(combined) : McpToolExecutionResult.Success(combined);
            }

            return McpToolExecutionResult.Success(body);
        }
        catch
        {
            return McpToolExecutionResult.Error($"无法解析插件 MCP 响应: {body}");
        }
    }

    internal static string? ExtractJsonRpcPayload(string? mediaType, string body)
    {
        if (string.IsNullOrWhiteSpace(body))
        {
            return null;
        }

        var isSse = mediaType is not null && mediaType.Contains("text/event-stream", StringComparison.OrdinalIgnoreCase);
        if (!isSse && body.TrimStart().StartsWith('{'))
        {
            return body;
        }

        string? lastData = null;
        foreach (var rawLine in body.Split('\n'))
        {
            var line = rawLine.Trim();
            if (line.StartsWith("data:", StringComparison.OrdinalIgnoreCase))
            {
                var candidate = line[5..].Trim();
                if (!string.IsNullOrEmpty(candidate) && candidate != "[DONE]")
                {
                    lastData = candidate;
                }
            }
        }

        return lastData ?? body;
    }

    internal static string? NormalizeEndpoint(string? endpoint)
    {
        var value = string.IsNullOrWhiteSpace(endpoint) ? "/mcp" : endpoint.Trim();
        if (!value.StartsWith('/') || value.StartsWith("//", StringComparison.Ordinal) ||
            value.Contains("..", StringComparison.Ordinal) || value.Contains("://", StringComparison.Ordinal))
        {
            return null;
        }

        return value;
    }

    private static bool MatchesPrefix(string toolName, string? prefix)
        => string.IsNullOrWhiteSpace(prefix) || toolName.StartsWith(prefix, StringComparison.OrdinalIgnoreCase);

    private static bool IsCallerAllowed(PluginManifest manifest)
    {
        var allowed = manifest.Security?.AllowedCallers;
        if (allowed is not { Count: > 0 })
        {
            return true;
        }

        return allowed.Any(c =>
            string.Equals(c, "mcp", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(c, "*", StringComparison.Ordinal));
    }
}
