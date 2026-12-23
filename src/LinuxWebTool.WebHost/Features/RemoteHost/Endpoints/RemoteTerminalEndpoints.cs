using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using LinuxWebTool.Infrastructure.Features.RemoteHost.Adapters;
using LinuxWebTool.WebHost.Composition;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;

namespace LinuxWebTool.WebHost.Features.RemoteHost.Endpoints;

public static class RemoteTerminalEndpoints
{
    public static IEndpointRouteBuilder MapRemoteTerminalEndpoints(this IEndpointRouteBuilder app)
    {
        app.MapGet("/api/remote-hosts/{id}/terminal/ws/{sessionId}", async (
            string id,
            string sessionId,
            HttpContext context,
            RemoteTerminalSessionManager sessions,
            IConfiguration configuration) =>
        {
            if (!context.WebSockets.IsWebSocketRequest)
            {
                context.Response.StatusCode = StatusCodes.Status400BadRequest;
                return;
            }

            // 1. 统一信任全局认证管线（HttpOnly Cookie / Bearer / ApiKey / ResourceTicket），彻底废除 ?token= JWT
            if (context.User?.Identity?.IsAuthenticated != true)
            {
                context.Response.StatusCode = StatusCodes.Status401Unauthorized;
                return;
            }

            // 2. 获取活动终端会话并校验主机归属
            var session = sessions.GetSession(sessionId);
            if (session is null || !string.Equals(session.HostId, id, StringComparison.OrdinalIgnoreCase))
            {
                context.Response.StatusCode = StatusCodes.Status404NotFound;
                return;
            }

            var v2Enabled = !string.Equals(configuration["RemoteHosts:EnableTerminalV2"], "false", StringComparison.OrdinalIgnoreCase);
            var framed = v2Enabled && string.Equals(context.Request.Query["v"], "2", StringComparison.Ordinal);

            // 3. 接受 WebSocket 连接
            using var webSocket = await context.WebSockets.AcceptWebSocketAsync().ConfigureAwait(false);
            using var cts = CancellationTokenSource.CreateLinkedTokenSource(context.RequestAborted);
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
                var acquired = await writeLock.WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false);
                if (!acquired) { try { webSocket.Abort(); } catch { } return; }
                try
                {
                    if (webSocket.State is WebSocketState.Open or WebSocketState.CloseReceived)
                    {
                        await webSocket.CloseAsync((WebSocketCloseStatus)status, reason, CancellationToken.None).ConfigureAwait(false);
                    }
                }
                catch { try { webSocket.Abort(); } catch { } }
                finally { writeLock.Release(); }
            }

            var remoteClosedNormally = false;

            // 发送任务：从 SSH 标准输出持续读取并泵送入 WebSocket
            var outputTask = Task.Run(async () =>
            {
                var outBuffer = new byte[4096];
                var decoder = Encoding.UTF8.GetDecoder();
                var charBuffer = new char[4096 * 2];
                try
                {
                    while (webSocket.State == WebSocketState.Open && !cts.IsCancellationRequested)
                    {
                        var bytesRead = await session.StandardOutput.ReadAsync(outBuffer.AsMemory(), cts.Token).ConfigureAwait(false);
                        if (bytesRead == 0) { remoteClosedNormally = true; break; }
                        if (!framed)
                        {
                            await writeLock.WaitAsync(cts.Token).ConfigureAwait(false);
                            try
                            {
                                await webSocket.SendAsync(outBuffer.AsMemory(0, bytesRead), WebSocketMessageType.Text, true, cts.Token).ConfigureAwait(false);
                            }
                            finally { writeLock.Release(); }
                            continue;
                        }

                        var charCount = decoder.GetChars(outBuffer, 0, bytesRead, charBuffer, 0, flush: false);
                        if (charCount <= 0) continue;
                        var text = new string(charBuffer, 0, charCount);
                        var payload = JsonSerializer.Serialize(new RemoteTerminalOutputFrame("output", text), AppJsonSerializerContext.Default.RemoteTerminalOutputFrame);
                        await SendTextLockedAsync(payload, cts.Token).ConfigureAwait(false);
                    }
                }
                catch (Exception ex) when (ex is IOException or OperationCanceledException or WebSocketException) { }
                finally
                {
                    if (remoteClosedNormally && framed && webSocket.State == WebSocketState.Open)
                    {
                        try
                        {
                            var exitFrame = JsonSerializer.Serialize(new RemoteTerminalExitFrame("exit", "session_closed"), AppJsonSerializerContext.Default.RemoteTerminalExitFrame);
                            await SendTextLockedAsync(exitFrame, CancellationToken.None).ConfigureAwait(false);
                        }
                        catch { }
                    }
                    cts.Cancel();
                }
            }, cts.Token);

            // 接收任务：从 WebSocket 接收键盘输入并写入 SSH 标准输入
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
                        if (message.Length + result.Count > 131072) throw new WebSocketException("终端输入消息过大");
                        message.Write(inBuffer, 0, result.Count);
                    } while (!result.EndOfMessage);

                    if (result.MessageType == WebSocketMessageType.Close) break;

                    sessions.Touch(sessionId);
                    if (message.Length == 0) continue;

                    if (!framed)
                    {
                        await session.StandardInput.WriteAsync(message.ToArray(), cts.Token).ConfigureAwait(false);
                        await session.StandardInput.FlushAsync(cts.Token).ConfigureAwait(false);
                        continue;
                    }

                    var text = Encoding.UTF8.GetString(message.ToArray());
                    RemoteTerminalClientFrame? frame = null;
                    try
                    {
                        frame = JsonSerializer.Deserialize(text, AppJsonSerializerContext.Default.RemoteTerminalClientFrame);
                    }
                    catch (JsonException) { continue; }
                    if (frame?.Type is null) continue;

                    switch (frame.Type.ToLowerInvariant())
                    {
                        case "input":
                            if (!string.IsNullOrEmpty(frame.Data))
                            {
                                await session.StandardInput.WriteAsync(Encoding.UTF8.GetBytes(frame.Data), cts.Token).ConfigureAwait(false);
                                await session.StandardInput.FlushAsync(cts.Token).ConfigureAwait(false);
                            }
                            break;
                        case "resize":
                            if (frame.Cols is >= 1 and <= 500 && frame.Rows is >= 1 and <= 200)
                            {
                                await session.ResizeAsync(frame.Cols.Value, frame.Rows.Value, cts.Token).ConfigureAwait(false);
                            }
                            break;
                        case "ping":
                            var pong = JsonSerializer.Serialize(new RemoteTerminalPongFrame("pong", frame.Ts), AppJsonSerializerContext.Default.RemoteTerminalPongFrame);
                            await SendTextLockedAsync(pong, cts.Token).ConfigureAwait(false);
                            break;
                    }
                }
            }
            catch (Exception ex) when (ex is IOException or OperationCanceledException or WebSocketException or JsonException) { }
            finally
            {
                if (remoteClosedNormally && webSocket.State == WebSocketState.Open)
                {
                    await CloseLockedAsync(1000, "session_closed").ConfigureAwait(false);
                }
                else if (webSocket.State == WebSocketState.Open)
                {
                    await CloseLockedAsync(1000, "closing").ConfigureAwait(false);
                }
                cts.Cancel();
                try { await outputTask.ConfigureAwait(false); } catch { }
                await sessions.CloseSessionAsync(sessionId, CancellationToken.None).ConfigureAwait(false);
            }
        });

        return app;
    }
}
