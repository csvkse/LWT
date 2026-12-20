using System.Text;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Mcp.Contracts;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;

namespace LinuxWebTool.WebHost.Features.Mcp.Engine.Providers;

public sealed partial class PluginsMcpToolProvider
{
    private const string RemoteBuildPluginId = "remote-build";

    private async Task<McpToolExecutionResult> CallRemoteBuildAsync(
        HttpMethod method,
        string pathAndQuery,
        string? jsonBody = null)
    {
        var plugin = await pluginManager.GetByIdAsync(RemoteBuildPluginId);
        if (plugin is null || plugin.State != PluginState.Running || !plugin.AllocatedPort.HasValue)
        {
            return McpToolExecutionResult.Error(
                $"插件 '{RemoteBuildPluginId}' 未运行或未分配端口（当前状态: {plugin?.State.ToString() ?? "未安装"}）");
        }

        var client = httpClientFactory.CreateClient();
        var uri = $"http://127.0.0.1:{plugin.AllocatedPort.Value}/{pathAndQuery.TrimStart('/')}";
        using var req = new HttpRequestMessage(method, uri);
        req.Headers.TryAddWithoutValidation("X-LWT-Caller-Plugin", "mcp");
        if (!string.IsNullOrEmpty(jsonBody))
        {
            req.Content = new StringContent(jsonBody, Encoding.UTF8, "application/json");
        }

        try
        {
            using var resp = await client.SendAsync(req);
            var text = Scrub(await resp.Content.ReadAsStringAsync());
            return resp.IsSuccessStatusCode
                ? McpToolExecutionResult.Success(text)
                : McpToolExecutionResult.Error($"[HTTP {(int)resp.StatusCode}] {text}");
        }
        catch (Exception ex)
        {
            return McpToolExecutionResult.Error($"调用 remote-build 失败: {Scrub(ex.Message)}");
        }
    }

    private Task<McpToolExecutionResult> HandleRemoteBuildListProjectsAsync() =>
        CallRemoteBuildAsync(HttpMethod.Get, "/api/projects");

    private Task<McpToolExecutionResult> HandleRemoteBuildListHostsAsync() =>
        CallRemoteBuildAsync(HttpMethod.Get, "/api/hosts");

    private Task<McpToolExecutionResult> HandleRemoteBuildProbeHostAsync(JsonElement args)
    {
        if (!args.TryGetProperty("host_id", out var h) || string.IsNullOrWhiteSpace(h.GetString()))
            return Task.FromResult(McpToolExecutionResult.Error("缺少 host_id 参数"));
        return CallRemoteBuildAsync(HttpMethod.Post, $"/api/hosts/{Uri.EscapeDataString(h.GetString()!.Trim())}/probe");
    }

    private Task<McpToolExecutionResult> HandleRemoteBuildGcAsync(JsonElement args)
    {
        if (!args.TryGetProperty("host_id", out var h) || string.IsNullOrWhiteSpace(h.GetString()))
            return Task.FromResult(McpToolExecutionResult.Error("缺少 host_id 参数"));
        var dryRun = !args.TryGetProperty("dry_run", out var d) || d.ValueKind != JsonValueKind.False;
        return CallRemoteBuildAsync(HttpMethod.Post, $"/api/hosts/{Uri.EscapeDataString(h.GetString()!.Trim())}/gc?dryRun={(dryRun ? "true" : "false")}");
    }

    private Task<McpToolExecutionResult> HandleRemoteBuildPlanAsync(JsonElement args)
    {
        if (!args.TryGetProperty("project_id", out var p) || string.IsNullOrWhiteSpace(p.GetString()))
            return Task.FromResult(McpToolExecutionResult.Error("缺少 project_id 参数"));
        var body = JsonSerializer.Serialize(new Dictionary<string, string> { ["projectId"] = p.GetString()!.Trim() });
        return CallRemoteBuildAsync(HttpMethod.Post, "/api/builds/plan", body);
    }

    private Task<McpToolExecutionResult> HandleRemoteBuildStartAsync(JsonElement args)
    {
        if (!args.TryGetProperty("project_id", out var p) || string.IsNullOrWhiteSpace(p.GetString()))
            return Task.FromResult(McpToolExecutionResult.Error("缺少 project_id 参数"));
        using var ms = new MemoryStream();
        using (var w = new Utf8JsonWriter(ms))
        {
            w.WriteStartObject();
            w.WriteString("projectId", p.GetString()!.Trim());
            w.WriteString("triggeredBy", "mcp");
            if (args.TryGetProperty("clean_cache", out var cc) && cc.ValueKind == JsonValueKind.True)
                w.WriteBoolean("cleanCache", true);
            if (args.TryGetProperty("idempotency_key", out var ik) && ik.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(ik.GetString()))
                w.WriteString("idempotencyKey", ik.GetString()!.Trim());
            if (args.TryGetProperty("wait_seconds", out var ws) && ws.TryGetInt32(out var waitSec) && waitSec > 0)
                w.WriteNumber("waitSeconds", Math.Clamp(waitSec, 1, 300));
            w.WriteEndObject();
        }
        return CallRemoteBuildAsync(HttpMethod.Post, "/api/builds", Encoding.UTF8.GetString(ms.ToArray()));
    }

    private Task<McpToolExecutionResult> HandleRemoteBuildStatusAsync(JsonElement args)
    {
        if (!args.TryGetProperty("job_id", out var j) || string.IsNullOrWhiteSpace(j.GetString()))
            return Task.FromResult(McpToolExecutionResult.Error("缺少 job_id 参数"));
        var jobId = Uri.EscapeDataString(j.GetString()!.Trim());
        var compact = !args.TryGetProperty("compact", out var c) || c.ValueKind != JsonValueKind.False;
        return CallRemoteBuildAsync(HttpMethod.Get, compact ? $"/api/builds/{jobId}/digest" : $"/api/builds/{jobId}");
    }

    private Task<McpToolExecutionResult> HandleRemoteBuildLogsAsync(JsonElement args)
    {
        if (!args.TryGetProperty("job_id", out var j) || string.IsNullOrWhiteSpace(j.GetString()))
            return Task.FromResult(McpToolExecutionResult.Error("缺少 job_id 参数"));
        var jobId = j.GetString()!.Trim();
        var afterSeq = args.TryGetProperty("after_seq", out var a) && a.TryGetInt64(out var n) && n >= 0 ? n : 0;
        var limit = args.TryGetProperty("limit", out var l) && l.TryGetInt32(out var m) ? Math.Clamp(m, 1, 2000) : 200;
        var errorsOnly = args.TryGetProperty("errors_only", out var e) && e.ValueKind == JsonValueKind.True;
        return CallRemoteBuildAsync(HttpMethod.Get, $"/api/builds/{Uri.EscapeDataString(jobId)}/events?afterSeq={afterSeq}&limit={limit}&errorsOnly={(errorsOnly ? "true" : "false")}");
    }

    private Task<McpToolExecutionResult> HandleRemoteBuildCancelAsync(JsonElement args)
    {
        if (!args.TryGetProperty("job_id", out var j) || string.IsNullOrWhiteSpace(j.GetString()))
            return Task.FromResult(McpToolExecutionResult.Error("缺少 job_id 参数"));
        return CallRemoteBuildAsync(HttpMethod.Post, $"/api/builds/{Uri.EscapeDataString(j.GetString()!.Trim())}/cancel");
    }

    private Task<McpToolExecutionResult> HandleRemoteBuildPinAsync(JsonElement args)
    {
        if (!args.TryGetProperty("job_id", out var j) || string.IsNullOrWhiteSpace(j.GetString()))
            return Task.FromResult(McpToolExecutionResult.Error("缺少 job_id 参数"));
        var pinned = !args.TryGetProperty("pinned", out var p) || p.ValueKind != JsonValueKind.False;
        var note = args.TryGetProperty("note", out var n) && n.ValueKind == JsonValueKind.String ? n.GetString() ?? "" : "";
        var body = JsonSerializer.Serialize(new Dictionary<string, object> { ["pinned"] = pinned, ["note"] = note });
        return CallRemoteBuildAsync(HttpMethod.Post, $"/api/builds/{Uri.EscapeDataString(j.GetString()!.Trim())}/pin", body);
    }

    private Task<McpToolExecutionResult> HandleRemoteBuildExecArtifactAsync(JsonElement args)
    {
        if (!args.TryGetProperty("job_id", out var j) || string.IsNullOrWhiteSpace(j.GetString()))
            return Task.FromResult(McpToolExecutionResult.Error("缺少 job_id 参数"));
        if (!args.TryGetProperty("command", out var c) || string.IsNullOrWhiteSpace(c.GetString()))
            return Task.FromResult(McpToolExecutionResult.Error("缺少 command 参数"));
        using var ms = new MemoryStream();
        using (var w = new Utf8JsonWriter(ms))
        {
            w.WriteStartObject();
            w.WriteString("command", c.GetString()!.Trim());
            w.WriteString("triggeredBy", "mcp:exec");
            if (args.TryGetProperty("timeout_seconds", out var t) && t.TryGetInt32(out var ts) && ts > 0)
                w.WriteNumber("timeoutSeconds", Math.Clamp(ts, 1, 600));
            if (args.TryGetProperty("idempotency_key", out var ik) && ik.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(ik.GetString()))
                w.WriteString("idempotencyKey", ik.GetString()!.Trim());
            if (args.TryGetProperty("confirm_token", out var ct) && ct.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(ct.GetString()))
                w.WriteString("confirmToken", ct.GetString()!.Trim());
            w.WriteEndObject();
        }
        return CallRemoteBuildAsync(HttpMethod.Post, $"/api/builds/{Uri.EscapeDataString(j.GetString()!.Trim())}/exec", Encoding.UTF8.GetString(ms.ToArray()));
    }

    private Task<McpToolExecutionResult> HandleRemoteBuildDebugStartAsync(JsonElement args)
    {
        if (!args.TryGetProperty("job_id", out var j) || string.IsNullOrWhiteSpace(j.GetString()))
            return Task.FromResult(McpToolExecutionResult.Error("缺少 job_id 参数"));
        using var ms = new MemoryStream();
        using (var w = new Utf8JsonWriter(ms))
        {
            w.WriteStartObject();
            w.WriteString("preset", args.TryGetProperty("preset", out var pr) && pr.ValueKind == JsonValueKind.String ? pr.GetString() ?? "dlv" : "dlv");
            w.WriteString("triggeredBy", "mcp:debug");
            if (args.TryGetProperty("remote_port", out var rp) && rp.TryGetInt32(out var port) && port > 0)
                w.WriteNumber("remotePort", port);
            if (args.TryGetProperty("command", out var cmd) && cmd.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(cmd.GetString()))
                w.WriteString("command", cmd.GetString()!.Trim());
            if (args.TryGetProperty("idle_ttl_sec", out var ttl) && ttl.TryGetInt32(out var ttlSec) && ttlSec > 0)
                w.WriteNumber("idleTtlSec", ttlSec);
            w.WriteEndObject();
        }
        return CallRemoteBuildAsync(HttpMethod.Post, $"/api/builds/{Uri.EscapeDataString(j.GetString()!.Trim())}/debug", Encoding.UTF8.GetString(ms.ToArray()));
    }

    private Task<McpToolExecutionResult> HandleRemoteBuildDebugStopAsync(JsonElement args)
    {
        if (!args.TryGetProperty("session_id", out var s) || string.IsNullOrWhiteSpace(s.GetString()))
            return Task.FromResult(McpToolExecutionResult.Error("缺少 session_id 参数"));
        return CallRemoteBuildAsync(HttpMethod.Post, $"/api/debug/sessions/{Uri.EscapeDataString(s.GetString()!.Trim())}/stop");
    }
}
