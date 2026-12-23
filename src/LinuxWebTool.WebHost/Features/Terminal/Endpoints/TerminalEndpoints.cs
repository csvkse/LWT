using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using LinuxWebTool.WebHost.Composition;
namespace LinuxWebTool.WebHost.Features.Terminal.Endpoints;

public static class TerminalEndpoints
{
    private const int CloseAuthExpired = 4401;
    private const int CloseSessionMissing = 4404;
    private const int CloseSessionBusy = 4409;
    private const int CloseSessionExited = 4410;
    private const int CloseReplacedByTakeover = 4411;

    private static Task CloseWithStatusAsync(WebSocket socket, int status, string reason) =>
        socket.State is WebSocketState.Open or WebSocketState.CloseReceived
            ? SocketCloseAsync(socket, status, reason)
            : Task.CompletedTask;

    private static async Task SocketCloseAsync(WebSocket socket, int status, string reason)
    {
        try { await socket.CloseOutputAsync((WebSocketCloseStatus)status, reason, CancellationToken.None).ConfigureAwait(false); }
        catch { }
    }

    public static IEndpointRouteBuilder MapTerminalEndpoints(this IEndpointRouteBuilder app)
    {
        app.MapGet("/api/terminal/ws/{sessionId}", async (string sessionId, HttpContext context, IPtySessionManager pty) =>
        {
            if (!context.WebSockets.IsWebSocketRequest)
            {
                context.Response.StatusCode = StatusCodes.Status400BadRequest;
                return;
            }

            // WebSocket 握手鉴权：统一信任 UseAuthentication（HttpOnly Cookie / Bearer）、
            // ResourceTicketMiddleware（?ticket=tkt_*）以及 PTY 一次性附着票据；彻底废除 ?token= JWT。
            var isAuthenticated = context.User?.Identity?.IsAuthenticated == true;
            var ticket = context.Request.Query["ticket"].ToString();
            if (!string.IsNullOrEmpty(ticket) && !ticket.StartsWith("tkt_", StringComparison.Ordinal))
            {
                isAuthenticated = pty.ConsumeAttachmentTicket(sessionId, ticket);
            }

            if (!isAuthenticated)
            {
                context.Response.StatusCode = StatusCodes.Status401Unauthorized;
                return;
            }

            var session = pty.GetSession(sessionId);
            if (session is null || session.HasExited)
            {
                context.Response.StatusCode = StatusCodes.Status404NotFound;
                return;
            }

            var framed = context.Request.Query["v"] == "2";
            var after = long.TryParse(context.Request.Query["after"], out var requestedSequence) ? Math.Max(0, requestedSequence) : 0;
            var takeover = context.Request.Query["takeover"] == "1";
            var readOnly = context.Request.Query["readonly"] == "1";
            IPtyAttachment? attached;
            try { attached = pty.Attach(sessionId, after, takeover, readOnly); }
            catch (InvalidOperationException)
            {
                context.Response.StatusCode = StatusCodes.Status409Conflict;
                return;
            }
            if (attached is null)
            {
                using var rejected = await context.WebSockets.AcceptWebSocketAsync().ConfigureAwait(false);
                await CloseWithStatusAsync(rejected, CloseSessionExited, "session_exited").ConfigureAwait(false);
                return;
            }
            await using var attachment = attached;
            using var webSocket = await context.WebSockets.AcceptWebSocketAsync().ConfigureAwait(false);
            using var cts = CancellationTokenSource.CreateLinkedTokenSource(context.RequestAborted);
            var streamEnded = false;
            // 串行化所有 WebSocket 写操作（输出帧 / pong / Close），避免并发 SendAsync 触发 Abort。
            using var writeLock = new SemaphoreSlim(1, 1);

            async Task SendTextLockedAsync(string text, CancellationToken token)
            {
                await writeLock.WaitAsync(token).ConfigureAwait(false);
                try
                {
                    await webSocket.SendAsync(Encoding.UTF8.GetBytes(text).AsMemory(), WebSocketMessageType.Text, true, token).ConfigureAwait(false);
                }
                finally { writeLock.Release(); }
            }

            async Task CloseLockedAsync(int status, string reason)
            {
                await writeLock.WaitAsync().ConfigureAwait(false);
                try { await CloseWithStatusAsync(webSocket, status, reason).ConfigureAwait(false); }
                finally { writeLock.Release(); }
            }

            var sendTask = Task.Run(async () =>
            {
                var streamCompletedNormally = false;
                try
                {
                    await foreach (var frame in attachment.ReadAllAsync(cts.Token).ConfigureAwait(false))
                    {
                        var text = framed ? JsonSerializer.Serialize(frame, AppJsonSerializerContext.Default.TerminalOutputFrame)
                            : frame.Truncated ? "\r\n[历史输出已截断]\r\n" : frame.Data;
                        await SendTextLockedAsync(text, cts.Token).ConfigureAwait(false);
                    }
                    streamEnded = true;
                    streamCompletedNormally = true;
                }
                catch (Exception ex) when (ex is IOException or OperationCanceledException or WebSocketException) { }
                finally
                {
                    if (streamCompletedNormally)
                    {
                        // 先发送 Close 帧，再延迟取消 Receive，避免取消 token 使 ManagedWebSocket 直接进入 Aborted 而无法发送 4411/4410。
                        if (attachment.WasReplaced)
                            await CloseLockedAsync(CloseReplacedByTakeover, "replaced_by_takeover").ConfigureAwait(false);
                        else
                            await CloseLockedAsync(CloseSessionExited, "session_exited").ConfigureAwait(false);
                        cts.CancelAfter(1000);
                    }
                    else
                    {
                        cts.Cancel();
                    }
                }
            }, cts.Token);

            var inBuffer = new byte[4096];
            try
            {
                while (webSocket.State == WebSocketState.Open && !cts.IsCancellationRequested)
                {
                    using var message = new MemoryStream();
                    ValueWebSocketReceiveResult result;
                    do
                    {
                        result = await webSocket.ReceiveAsync(inBuffer.AsMemory(), cts.Token).ConfigureAwait(false);
                        if (result.MessageType == WebSocketMessageType.Close) break;
                        if (result.MessageType != WebSocketMessageType.Text || message.Length + result.Count > 65536)
                            throw new WebSocketException("终端输入消息无效或过大");
                        message.Write(inBuffer, 0, result.Count);
                    } while (!result.EndOfMessage);
                    if (result.MessageType == WebSocketMessageType.Close) break;
                    if (message.Length > 0)
                    {
                        var text = Encoding.UTF8.GetString(message.ToArray());
                        var isControlJson = framed || text.StartsWith("{\"type\":\"resize\"", StringComparison.Ordinal)
                            || (attachment.IsReadOnly && text.StartsWith("{\"type\":\"input\"", StringComparison.Ordinal));
                        if (isControlJson)
                        {
                            using var doc = JsonDocument.Parse(text);
                            var root = doc.RootElement;
                            var type = root.GetProperty("type").GetString();
                            if (type == "resize")
                            {
                                var cols = root.GetProperty("cols").GetInt32();
                                var rows = root.GetProperty("rows").GetInt32();
                                if (cols < 1 || cols > 500 || rows < 1 || rows > 200) continue;
                                if (attachment.IsReadOnly) continue;
                                await attachment.ResizeAsync(cols, rows, cts.Token).ConfigureAwait(false);
                                continue;
                            }
                            if (type == "ping")
                            {
                                if (!framed) continue;
                                long? ts = null;
                                if (root.TryGetProperty("ts", out var tsElement))
                                {
                                    if (tsElement.ValueKind == JsonValueKind.Number && tsElement.TryGetInt64(out var numberTs)) ts = numberTs;
                                    else if (tsElement.ValueKind == JsonValueKind.String && long.TryParse(tsElement.GetString(), out var stringTs)) ts = stringTs;
                                }
                                var pong = JsonSerializer.Serialize(new TerminalPongFrame("pong", ts), AppJsonSerializerContext.Default.TerminalPongFrame);
                                await SendTextLockedAsync(pong, cts.Token).ConfigureAwait(false);
                                continue;
                            }
                            if (type != "input") continue;
                            text = root.GetProperty("data").GetString() ?? "";
                            if (attachment.IsReadOnly) continue;
                        }
                        if (attachment.IsReadOnly) continue;

                        ReadOnlyMemory<byte> toWrite = Encoding.UTF8.GetBytes(text);
                        if (OperatingSystem.IsWindows() && session is not WindowsConPtySession)
                        {
                            var normalized = text.Replace("\r\n", "\n").Replace('\r', '\n').Replace("\n", "\r\n");
                            toWrite = Encoding.UTF8.GetBytes(normalized);
                        }
                        await attachment.WriteInputAsync(toWrite, cts.Token).ConfigureAwait(false);
                    }
                }
            }
            catch { }
            finally
            {
                cts.Cancel();
                await sendTask.ConfigureAwait(false);
                if (webSocket.State == WebSocketState.Open)
                {
                    if (attachment.WasReplaced)
                        await CloseLockedAsync(CloseReplacedByTakeover, "replaced_by_takeover").ConfigureAwait(false);
                    else if (streamEnded)
                        await CloseLockedAsync(CloseSessionExited, "session_exited").ConfigureAwait(false);
                    else
                    {
                        try { await webSocket.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "closed", CancellationToken.None).ConfigureAwait(false); }
                        catch { }
                    }
                }
                else if (webSocket.State == WebSocketState.CloseReceived)
                    await webSocket.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "detached", CancellationToken.None).ConfigureAwait(false);
            }
        });

        return app;
    }
}
