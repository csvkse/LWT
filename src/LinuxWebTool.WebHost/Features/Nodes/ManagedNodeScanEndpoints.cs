using System.Text;
using System.Text.Json;
using LinuxWebTool.WebHost.Composition;
using LinuxWebTool.WebHost.Shared.Routes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;

namespace LinuxWebTool.WebHost.Features.Nodes;

/// <summary>
/// 局域网双轨扫描 SSE 实时进度端点：POST /api/Nodes/scan/stream（仅管理员 JWT，禁止普通 API Key）。
/// 按标准 SSE 格式推送 started / stage / progress / discovered / completed / stage(done) 事件。
/// </summary>
public static class ManagedNodeScanEndpoints
{
    public const string StreamRoutePattern = "/api/Nodes/scan/stream";

    public static IEndpointRouteBuilder MapManagedNodeScanEndpoints(this IEndpointRouteBuilder app)
    {
        app.MapPost(StreamRoutePattern, HandleStreamAsync).RequireAuthorization();
        return app;
    }

    private static async Task HandleStreamAsync(HttpContext context, LanNodeScanner scanner)
    {
        var ct = context.RequestAborted;

        if (string.Equals(context.User?.FindFirst("TokenType")?.Value, "ApiKey", StringComparison.OrdinalIgnoreCase))
        {
            await WriteErrorAsync(context, StatusCodes.Status403Forbidden, "仅管理员会话可访问流式扫描");
            return;
        }

        ManagedNodeScanRequest? request;
        try
        {
            request = await ReadRequestAsync(context.Request, ct);
        }
        catch (JsonException)
        {
            await WriteErrorAsync(context, StatusCodes.Status400BadRequest, "请求体不是有效的扫描参数 JSON");
            return;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return;
        }

        if (!LanNodeScanner.TryResolveExplicitCidrs(request?.Cidrs, out _, out var error))
        {
            await WriteErrorAsync(context, StatusCodes.Status400BadRequest, error ?? "CIDR 参数无效");
            return;
        }

        if (request?.Ports is { Count: > 0 } && request.Ports.Any(p => p is < 1 or > 65535))
        {
            await WriteErrorAsync(context, StatusCodes.Status400BadRequest, "端口必须在 1~65535 范围内");
            return;
        }

        context.Response.StatusCode = StatusCodes.Status200OK;
        context.Response.ContentType = "text/event-stream; charset=utf-8";
        context.Response.Headers.CacheControl = "no-cache";
        context.Response.Headers["X-Accel-Buffering"] = "no";

        try
        {
            await scanner.ScanAsync(request, streamEvent => WriteEventAsync(context, streamEvent, ct), ct);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            // 客户端断开或取消：优雅结束流，不向日志抛异常。
        }
        catch (IOException) when (ct.IsCancellationRequested)
        {
        }
    }

    private static async ValueTask<ManagedNodeScanRequest?> ReadRequestAsync(HttpRequest request, CancellationToken ct)
    {
        using var reader = new StreamReader(request.Body, Encoding.UTF8, detectEncodingFromByteOrderMarks: false, leaveOpen: true);
        var body = await reader.ReadToEndAsync(ct);
        if (string.IsNullOrWhiteSpace(body))
        {
            return null;
        }

        return JsonSerializer.Deserialize(body, AppJsonSerializerContext.Default.ManagedNodeScanRequest);
    }

    private static async ValueTask WriteEventAsync(HttpContext context, ManagedNodeScanStreamEvent streamEvent, CancellationToken ct)
    {
        var (eventType, json) = streamEvent switch
        {
            ManagedNodeScanStartedEvent e => (e.EventType, JsonSerializer.Serialize(e, AppJsonSerializerContext.Default.ManagedNodeScanStartedEvent)),
            ManagedNodeScanStageEvent e => (e.EventType, JsonSerializer.Serialize(e, AppJsonSerializerContext.Default.ManagedNodeScanStageEvent)),
            ManagedNodeScanProgressEvent e => (e.EventType, JsonSerializer.Serialize(e, AppJsonSerializerContext.Default.ManagedNodeScanProgressEvent)),
            ManagedNodeScanDiscoveredEvent e => (e.EventType, JsonSerializer.Serialize(e.Node, AppJsonSerializerContext.Default.DiscoveredNodeDto)),
            ManagedNodeScanCompletedEvent e => (e.EventType, JsonSerializer.Serialize(e.Response, AppJsonSerializerContext.Default.ManagedNodeScanResponse)),
            _ => (streamEvent.EventType, "{}"),
        };

        var payload = $"event: {eventType}\ndata: {json}\n\n";
        await context.Response.WriteAsync(payload, Encoding.UTF8, ct);
        await context.Response.Body.FlushAsync(ct);
    }

    private static async Task WriteErrorAsync(HttpContext context, int statusCode, string message)
    {
        context.Response.StatusCode = statusCode;
        context.Response.ContentType = "application/json; charset=utf-8";
        await JsonSerializer.SerializeAsync(
            context.Response.Body,
            new MessageResponse(message),
            AppJsonSerializerContext.Default.MessageResponse,
            context.RequestAborted);
    }
}
