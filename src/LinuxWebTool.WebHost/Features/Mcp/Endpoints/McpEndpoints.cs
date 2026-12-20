using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;
using LinuxWebTool.Contracts.Features.Mcp.Contracts;
using LinuxWebTool.Contracts.Features.Security.Contracts;
using LinuxWebTool.Infrastructure.Shared.Persistence.Entities;
using LinuxWebTool.WebHost.Composition;
using LinuxWebTool.WebHost.Features.Mcp.Engine;

namespace LinuxWebTool.WebHost.Features.Mcp.Endpoints;

/// <summary>
/// MCP SSE 与 Streamable HTTP JSON-RPC 路由端点。
/// 加固特性：
/// 1. SSE 会话强绑定所有者身份（CallerKind + SubjectId + SecurityStamp），阻止跨凭据劫持 /mcp/message。
/// 2. 凭据吊销/改密/登出/禁用 Key 时通过 DisconnectByOwner 立即断开全部活跃 SSE 长连接。
/// 3. 请求体硬上限 2 MiB（超限返回 413），有界推送队列（256），最大并发会话 128 与 15 分钟空闲回收。
/// </summary>
public static class McpEndpoints
{
    public const int MaxRpcBodyBytes = 2 * 1024 * 1024;
    public const int MaxActiveSessions = 128;
    public const int SessionChannelCapacity = 256;
    private static readonly TimeSpan SessionIdleTimeout = TimeSpan.FromMinutes(15);

    private static readonly ConcurrentDictionary<string, McpSessionContext> Sessions = new();

    /// <summary>
    /// 按凭据所有者主动踢出全部活跃 MCP SSE 会话（用于登出、改密、API Key 禁用或删除）。
    /// </summary>
    public static void DisconnectByOwner(CallerKind kind, string subjectId)
    {
        if (string.IsNullOrWhiteSpace(subjectId))
        {
            return;
        }

        foreach (var (id, session) in Sessions)
        {
            if (session.OwnerKind == kind &&
                string.Equals(session.OwnerSubjectId, subjectId, StringComparison.OrdinalIgnoreCase))
            {
                if (Sessions.TryRemove(id, out var removed))
                {
                    removed.Terminate();
                }
            }
        }
    }

    public static IEndpointRouteBuilder MapMcpEndpoints(this IEndpointRouteBuilder app)
    {
        // 1. SSE 握手端点: GET /mcp/sse
        app.MapGet("/mcp/sse", async (HttpContext context, McpServerEngine engine) =>
        {
            PruneIdleSessions();

            if (Sessions.Count >= MaxActiveSessions)
            {
                context.Response.StatusCode = StatusCodes.Status503ServiceUnavailable;
                context.Response.ContentType = "application/json; charset=utf-8";
                await context.Response.WriteAsJsonAsync(
                    new MessageResponse("MCP SSE 活跃会话数已达上限，请稍后重试"),
                    AppJsonSerializerContext.Default.MessageResponse);
                return;
            }

            var callerKey = context.Items["CurrentApiKey"] as ApiKeyEntity;
            var owner = ResolveOwner(context, callerKey);

            context.Response.Headers.ContentType = "text/event-stream";
            context.Response.Headers.CacheControl = "no-cache";
            context.Response.Headers.Connection = "keep-alive";

            var sessionId = Guid.NewGuid().ToString("N");
            var session = new McpSessionContext(sessionId, callerKey, owner.Kind, owner.SubjectId, owner.SecurityStamp);
            Sessions[sessionId] = session;

            using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(
                context.RequestAborted,
                session.DisconnectToken);

            var endpointUrl = $"/mcp/message?sessionId={sessionId}";
            await context.Response.WriteAsync($"event: endpoint\r\ndata: {endpointUrl}\r\n\r\n", linkedCts.Token);
            await context.Response.Body.FlushAsync(linkedCts.Token);

            try
            {
                await foreach (var msgJson in session.Channel.Reader.ReadAllAsync(linkedCts.Token))
                {
                    session.Touch();
                    await context.Response.WriteAsync($"event: message\r\ndata: {msgJson}\r\n\r\n", linkedCts.Token);
                    await context.Response.Body.FlushAsync(linkedCts.Token);
                }
            }
            catch (OperationCanceledException) { }
            finally
            {
                if (Sessions.TryRemove(sessionId, out var removed))
                {
                    removed.Terminate();
                }
                else
                {
                    session.Terminate();
                }
            }
        });

        // 2. SSE 上行消息端点: POST /mcp/message
        app.MapPost("/mcp/message", async (HttpContext context, McpServerEngine engine) =>
        {
            var sessionId = context.Request.Query["sessionId"].ToString();
            if (string.IsNullOrWhiteSpace(sessionId) || !Sessions.TryGetValue(sessionId, out var session))
            {
                context.Response.StatusCode = StatusCodes.Status404NotFound;
                return;
            }

            // 强校验会话所有者，阻断任意登录态/跨 Key 的会话劫持
            var callerKey = context.Items["CurrentApiKey"] as ApiKeyEntity;
            var owner = ResolveOwner(context, callerKey);
            if (!session.MatchesOwner(owner.Kind, owner.SubjectId, owner.SecurityStamp))
            {
                context.Response.StatusCode = StatusCodes.Status403Forbidden;
                context.Response.ContentType = "application/json; charset=utf-8";
                await context.Response.WriteAsJsonAsync(
                    new MessageResponse("无权向其他身份创建的 MCP 会话发送消息"),
                    AppJsonSerializerContext.Default.MessageResponse);
                return;
            }

            var (ok, bodyText) = await ReadBoundedBodyAsync(context, MaxRpcBodyBytes);
            if (!ok)
            {
                return;
            }

            if (string.IsNullOrWhiteSpace(bodyText))
            {
                return;
            }

            McpRpcRequest? rpcReq;
            try
            {
                rpcReq = JsonSerializer.Deserialize<McpRpcRequest>(bodyText, AppJsonSerializerContext.Default.Options);
            }
            catch (JsonException)
            {
                context.Response.StatusCode = StatusCodes.Status400BadRequest;
                return;
            }

            if (rpcReq == null)
            {
                context.Response.StatusCode = StatusCodes.Status400BadRequest;
                return;
            }

            session.Touch();
            var rpcResp = await engine.HandleRequestAsync(rpcReq, session.ApiKey, context);
            var respJson = JsonSerializer.Serialize(rpcResp, AppJsonSerializerContext.Default.Options);

            if (!session.Channel.Writer.TryWrite(respJson))
            {
                // 慢消费者队列已满：主动断开该会话防止内存无界增长
                if (Sessions.TryRemove(sessionId, out var removed))
                {
                    removed.Terminate();
                }
                context.Response.StatusCode = StatusCodes.Status503ServiceUnavailable;
                return;
            }

            context.Response.StatusCode = StatusCodes.Status202Accepted;
        });

        // 3. 直接 Streamable HTTP JSON-RPC 端点: POST /mcp
        app.MapPost("/mcp", async (HttpContext context, McpServerEngine engine) =>
        {
            var callerKey = context.Items["CurrentApiKey"] as ApiKeyEntity;

            var (ok, bodyText) = await ReadBoundedBodyAsync(context, MaxRpcBodyBytes);
            if (!ok)
            {
                return;
            }

            if (string.IsNullOrWhiteSpace(bodyText))
            {
                context.Response.StatusCode = StatusCodes.Status400BadRequest;
                return;
            }

            McpRpcRequest? rpcReq;
            try
            {
                rpcReq = JsonSerializer.Deserialize<McpRpcRequest>(bodyText, AppJsonSerializerContext.Default.Options);
            }
            catch (JsonException)
            {
                context.Response.StatusCode = StatusCodes.Status400BadRequest;
                return;
            }

            if (rpcReq == null)
            {
                context.Response.StatusCode = StatusCodes.Status400BadRequest;
                return;
            }

            var rpcResp = await engine.HandleRequestAsync(rpcReq, callerKey, context);
            context.Response.ContentType = "application/json; charset=utf-8";
            await JsonSerializer.SerializeAsync(context.Response.Body, rpcResp, AppJsonSerializerContext.Default.Options, context.RequestAborted);
        });

        return app;
    }

    private static (CallerKind Kind, string SubjectId, string? SecurityStamp) ResolveOwner(
        HttpContext context,
        ApiKeyEntity? callerKey)
    {
        var identity = context.Features.Get<CallerIdentity>();
        if (identity is not null)
        {
            return (identity.Kind, identity.SubjectId, identity.SecurityStamp);
        }

        if (callerKey is not null)
        {
            return (CallerKind.ApiKey, callerKey.Id, null);
        }

        var userName = context.User?.Identity?.Name ?? "admin";
        var stamp = context.User?.FindFirst(JwtClaimNames.Stamp)?.Value;
        return (CallerKind.AdminSession, userName, stamp);
    }

    private static async Task<(bool Ok, string? Body)> ReadBoundedBodyAsync(HttpContext context, int maxBytes)
    {
        if (context.Request.ContentLength is { } cl && cl > maxBytes)
        {
            context.Response.StatusCode = StatusCodes.Status413PayloadTooLarge;
            context.Response.ContentType = "application/json; charset=utf-8";
            await context.Response.WriteAsJsonAsync(
                new MessageResponse($"MCP 请求体大小超出限制（最大 {maxBytes / (1024 * 1024)} MiB）"),
                AppJsonSerializerContext.Default.MessageResponse);
            return (false, null);
        }

        using var ms = new MemoryStream();
        var buffer = new byte[16 * 1024];
        var total = 0;

        while (true)
        {
            var read = await context.Request.Body.ReadAsync(buffer, context.RequestAborted);
            if (read == 0)
            {
                break;
            }

            total += read;
            if (total > maxBytes)
            {
                context.Response.StatusCode = StatusCodes.Status413PayloadTooLarge;
                context.Response.ContentType = "application/json; charset=utf-8";
                await context.Response.WriteAsJsonAsync(
                    new MessageResponse($"MCP 请求体大小超出限制（最大 {maxBytes / (1024 * 1024)} MiB）"),
                    AppJsonSerializerContext.Default.MessageResponse);
                return (false, null);
            }

            ms.Write(buffer, 0, read);
        }

        return (true, Encoding.UTF8.GetString(ms.GetBuffer(), 0, (int)ms.Length));
    }

    private static void PruneIdleSessions()
    {
        var cutoff = DateTimeOffset.UtcNow - SessionIdleTimeout;
        foreach (var (id, session) in Sessions)
        {
            if (session.LastActiveUtc < cutoff)
            {
                if (Sessions.TryRemove(id, out var removed))
                {
                    removed.Terminate();
                }
            }
        }
    }

    private sealed class McpSessionContext(
        string sessionId,
        ApiKeyEntity? apiKey,
        CallerKind ownerKind,
        string ownerSubjectId,
        string? securityStamp)
    {
        private readonly CancellationTokenSource _disconnectCts = new();
        private long _lastActiveTicks = DateTimeOffset.UtcNow.UtcTicks;

        public string SessionId { get; } = sessionId;
        public ApiKeyEntity? ApiKey { get; } = apiKey;
        public CallerKind OwnerKind { get; } = ownerKind;
        public string OwnerSubjectId { get; } = ownerSubjectId;
        public string? SecurityStamp { get; } = securityStamp;
        public CancellationToken DisconnectToken => _disconnectCts.Token;
        public DateTimeOffset LastActiveUtc => new(Interlocked.Read(ref _lastActiveTicks), TimeSpan.Zero);

        public Channel<string> Channel { get; } = System.Threading.Channels.Channel.CreateBounded<string>(
            new BoundedChannelOptions(SessionChannelCapacity)
            {
                SingleWriter = false,
                SingleReader = true,
                FullMode = BoundedChannelFullMode.DropWrite
            });

        public void Touch() => Interlocked.Exchange(ref _lastActiveTicks, DateTimeOffset.UtcNow.UtcTicks);

        public bool MatchesOwner(CallerKind kind, string subjectId, string? stamp)
        {
            if (OwnerKind != kind || !string.Equals(OwnerSubjectId, subjectId, StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }

            if (OwnerKind == CallerKind.AdminSession &&
                !string.IsNullOrEmpty(SecurityStamp) &&
                !string.Equals(SecurityStamp, stamp, StringComparison.Ordinal))
            {
                return false;
            }

            return true;
        }

        public void Terminate()
        {
            Channel.Writer.TryComplete();
            try
            {
                _disconnectCts.Cancel();
            }
            catch (ObjectDisposedException) { }
            finally
            {
                _disconnectCts.Dispose();
            }
        }
    }
}
