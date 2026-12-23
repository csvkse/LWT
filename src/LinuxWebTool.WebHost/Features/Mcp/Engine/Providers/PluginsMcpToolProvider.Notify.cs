using System.Text;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Mcp.Contracts;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;

namespace LinuxWebTool.WebHost.Features.Mcp.Engine.Providers;

public sealed partial class PluginsMcpToolProvider
{
    private const string NotifyPluginId = "notify-center";

    private async Task<McpToolExecutionResult> CallNotifyCenterAsync(
        HttpMethod method,
        string pathAndQuery,
        string? jsonBody = null)
    {
        var plugin = await pluginManager.GetByIdAsync(NotifyPluginId);
        if (plugin is null || plugin.State != PluginState.Running || !plugin.AllocatedPort.HasValue)
        {
            return McpToolExecutionResult.Error(
                $"插件 '{NotifyPluginId}' 未运行或未分配端口（当前状态: {plugin?.State.ToString() ?? "未安装"}）");
        }

        var resp = await pluginManager.InvokeServiceAsync(new PluginInvokeRequest
        {
            PluginId = NotifyPluginId,
            ActionOrPath = pathAndQuery.TrimStart('/'),
            Method = method.Method,
            Payload = jsonBody,
            ContentType = "application/json",
            CallerAuth = "mcp",
        });

        var text = Scrub(resp.Output);
        return resp.Success
            ? McpToolExecutionResult.Success(text)
            : McpToolExecutionResult.Error($"[HTTP {resp.StatusCode}] {text}");
    }

    private async Task<McpToolExecutionResult> HandleNotifySendAsync(JsonElement args, McpRequestContext context)
    {
        if (!args.TryGetProperty("body", out var bodyProp) || string.IsNullOrWhiteSpace(bodyProp.GetString()))
        {
            return McpToolExecutionResult.Error("缺少 body 参数");
        }

        var wait = args.TryGetProperty("wait", out var wProp) && wProp.ValueKind == JsonValueKind.True;
        using var ms = new MemoryStream();
        using (var w = new Utf8JsonWriter(ms))
        {
            w.WriteStartObject();
            w.WriteString("title", args.TryGetProperty("title", out var t) ? t.GetString() ?? "LWT 通知" : "LWT 通知");
            if (args.TryGetProperty("summary", out var sum) && sum.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(sum.GetString()))
                w.WriteString("summary", sum.GetString());
            w.WriteString("body", bodyProp.GetString());
            if (args.TryGetProperty("severity", out var sev) && sev.ValueKind == JsonValueKind.String)
                w.WriteString("severity", sev.GetString());
            if (args.TryGetProperty("type", out var ntype) && ntype.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(ntype.GetString()))
                w.WriteString("type", ntype.GetString());
            if (args.TryGetProperty("route_by_tags", out var rbt) &&
                (rbt.ValueKind == JsonValueKind.True || rbt.ValueKind == JsonValueKind.False))
                w.WriteBoolean("routeByTags", rbt.GetBoolean());
            if (args.TryGetProperty("dedupe_key", out var dk) && dk.ValueKind == JsonValueKind.String)
                w.WriteString("dedupeKey", dk.GetString());
            if (args.TryGetProperty("origin_device_id", out var od) && od.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(od.GetString()))
                w.WriteString("originDeviceId", od.GetString());
            if (args.TryGetProperty("metadata", out var meta) && meta.ValueKind == JsonValueKind.Object)
            {
                w.WritePropertyName("metadata");
                meta.WriteTo(w);
            }
            if (args.TryGetProperty("encrypt", out var encProp) &&
                (encProp.ValueKind == JsonValueKind.True || encProp.ValueKind == JsonValueKind.False))
            {
                // 故意不暴露明文对称 key 参数，防止 AI 调用日志留痕；对称方案自动复用目标渠道配置的 e2eeKey。
                w.WriteStartObject("e2ee");
                w.WriteBoolean("enabled", encProp.GetBoolean());
                if (args.TryGetProperty("e2ee_scheme", out var es) && es.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(es.GetString()))
                    w.WriteString("scheme", es.GetString());
                if (args.TryGetProperty("e2ee_scope", out var esc) && esc.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(esc.GetString()))
                    w.WriteString("scope", esc.GetString());
                WriteStringArrayIfPresent(w, args, "e2ee_recipients", "recipients");
                w.WriteEndObject();
            }
            WriteStringArrayIfPresent(w, args, "tags", "tags");
            WriteStringArrayIfPresent(w, args, "channels", "channels");
            w.WriteString("source", "mcp");
            w.WriteEndObject();
        }

        var res = await CallNotifyCenterAsync(
            HttpMethod.Post,
            wait ? "api/v1/notify?wait=true" : "api/v1/notify",
            Encoding.UTF8.GetString(ms.ToArray()));

        await operationLogger.LogAsync(
            "MCP 发送通知", "通知中心", NotifyPluginId,
            $"成功: {!res.IsError}",
            success: !res.IsError, clientIp: context.ClientIp);
        return res;
    }

    private Task<McpToolExecutionResult> HandleNotifyInboxListAsync(JsonElement args)
    {
        var qs = new List<string>();
        if (args.TryGetProperty("limit", out var l) && l.TryGetInt32(out var lim))
            qs.Add($"limit={Math.Clamp(lim, 1, 200)}");
        if (args.TryGetProperty("unread_only", out var u) && u.ValueKind == JsonValueKind.True)
            qs.Add("unreadOnly=true");
        if (args.TryGetProperty("cursor", out var c) && c.ValueKind == JsonValueKind.String && !string.IsNullOrEmpty(c.GetString()))
            qs.Add($"cursor={Uri.EscapeDataString(c.GetString()!)}");
        if (args.TryGetProperty("severity", out var s) && s.ValueKind == JsonValueKind.String && !string.IsNullOrEmpty(s.GetString()))
            qs.Add($"severity={Uri.EscapeDataString(s.GetString()!)}");
        if (args.TryGetProperty("type", out var ntype) && ntype.ValueKind == JsonValueKind.String && !string.IsNullOrEmpty(ntype.GetString()))
            qs.Add($"type={Uri.EscapeDataString(ntype.GetString()!)}");
        if (args.TryGetProperty("tag", out var tag) && tag.ValueKind == JsonValueKind.String && !string.IsNullOrEmpty(tag.GetString()))
            qs.Add($"tag={Uri.EscapeDataString(tag.GetString()!)}");
        if (args.TryGetProperty("tag_group", out var tagGroup) && tagGroup.ValueKind == JsonValueKind.String && !string.IsNullOrEmpty(tagGroup.GetString()))
            qs.Add($"tagGroup={Uri.EscapeDataString(tagGroup.GetString()!)}");

        var path = qs.Count > 0 ? $"api/v1/inbox?{string.Join('&', qs)}" : "api/v1/inbox";
        return CallNotifyCenterAsync(HttpMethod.Get, path);
    }

    private async Task<McpToolExecutionResult> HandleNotifyInboxAckAsync(JsonElement args, McpRequestContext context)
    {
        if (!args.TryGetProperty("ids", out var idsProp) || idsProp.ValueKind != JsonValueKind.Array)
        {
            return McpToolExecutionResult.Error("缺少 ids 数组参数");
        }

        using var ms = new MemoryStream();
        using (var w = new Utf8JsonWriter(ms))
        {
            w.WriteStartObject();
            WriteStringArrayIfPresent(w, args, "ids", "ids");
            w.WriteString("action", args.TryGetProperty("action", out var a) ? a.GetString() ?? "read" : "read");
            w.WriteEndObject();
        }

        var res = await CallNotifyCenterAsync(HttpMethod.Post, "api/v1/inbox/ack", Encoding.UTF8.GetString(ms.ToArray()));
        await operationLogger.LogAsync(
            "MCP 通知确认", "通知中心", NotifyPluginId,
            $"成功: {!res.IsError}",
            success: !res.IsError, clientIp: context.ClientIp);
        return res;
    }

    private Task<McpToolExecutionResult> HandleNotifyChannelTestAsync(JsonElement args)
    {
        if (!args.TryGetProperty("channel_id", out var cid) || string.IsNullOrWhiteSpace(cid.GetString()))
        {
            return Task.FromResult(McpToolExecutionResult.Error("缺少 channel_id 参数"));
        }
        return CallNotifyCenterAsync(
            HttpMethod.Post,
            $"api/v1/channels/{Uri.EscapeDataString(cid.GetString()!.Trim())}/test",
            "{}");
    }

    private Task<McpToolExecutionResult> HandleNotifyE2eeDevicesAsync(JsonElement args)
    {
        var includeRevoked = args.TryGetProperty("include_revoked", out var ir) && ir.ValueKind == JsonValueKind.True;
        var path = includeRevoked ? "api/v1/e2ee/devices?includeRevoked=true" : "api/v1/e2ee/devices";
        return CallNotifyCenterAsync(HttpMethod.Get, path);
    }

    private static void WriteStringArrayIfPresent(Utf8JsonWriter w, JsonElement args, string sourceProp, string targetProp)
    {
        if (!args.TryGetProperty(sourceProp, out var arr) || arr.ValueKind != JsonValueKind.Array)
        {
            return;
        }
        w.WriteStartArray(targetProp);
        foreach (var item in arr.EnumerateArray())
        {
            if (item.ValueKind == JsonValueKind.String)
            {
                w.WriteStringValue(item.GetString());
            }
        }
        w.WriteEndArray();
    }
}
