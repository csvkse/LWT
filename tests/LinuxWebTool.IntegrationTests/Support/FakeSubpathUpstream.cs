using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Text;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.IntegrationTests.Support;

/// <summary>
/// 进程内一次性 Kestrel 假上游，覆盖子路径反代端到端验收所需的 HTTP / SSE / WebSocket 行为。
/// 绑定回环随机端口，<see cref="BaseUrl"/> 与 <see cref="Port"/> 在启动后有效。
/// </summary>
public sealed class FakeSubpathUpstream : IAsyncDisposable
{
    private readonly WebApplication _app;

    private FakeSubpathUpstream(WebApplication app, int port)
    {
        _app = app;
        Port = port;
        BaseUrl = $"http://127.0.0.1:{port}";
    }

    /// <summary>上游 HTTP 基地址，如 <c>http://127.0.0.1:51234</c>（无尾斜杠）。</summary>
    public string BaseUrl { get; }

    /// <summary>上游实际监听端口。</summary>
    public int Port { get; }

    /// <summary>预留一个当前空闲的回环 TCP 端口；监听器立即释放，供其他 Kestrel 或「关闭端口」用例复用。</summary>
    public static int ReserveFreePort() => ReserveFreePort(Array.Empty<int>());

    /// <summary>预留一个当前空闲且不与 <paramref name="excluded"/> 重合的回环 TCP 端口。</summary>
    public static int ReserveFreePort(params int[] excluded)
    {
        for (var attempt = 0; attempt < 100; attempt++)
        {
            using var listener = new TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            var port = ((IPEndPoint)listener.LocalEndpoint).Port;
            listener.Stop();
            if (Array.IndexOf(excluded, port) < 0)
            {
                return port;
            }
        }

        throw new InvalidOperationException("无法预留互不冲突的回环测试端口");
    }

    /// <summary>启动假上游。Kestrel 以 0 端口监听，实际端口在启动后从地址特性回读，避免预留端口的竞态。</summary>
    public static async Task<FakeSubpathUpstream> StartAsync()
    {
        return await StartAsync(MapEndpoints);
    }

    /// <summary>
    /// 启动一个「一次性引导令牌」型假上游：源码与 dsh 的 browser-auth 同形。
    /// <c>GET /</c> 无令牌时 401；带正确 <c>?token=</c> 时 303 到 <c>./</c> 并下发 Cookie；
    /// <c>GET /entry</c> 返回平台入口引导所需的 <c>{ "url": "/?token=…" }</c>。
    /// </summary>
    public static Task<FakeSubpathUpstream> StartBootstrapGateAsync()
    {
        return StartAsync(app =>
        {
            app.MapGet("/", (HttpContext context) =>
            {
                var token = context.Request.Query["token"].ToString();
                if (string.Equals(token, "bootstrap-token", StringComparison.Ordinal))
                {
                    context.Response.StatusCode = StatusCodes.Status303SeeOther;
                    context.Response.Headers.Location = "./";
                    context.Response.Headers.Append("Set-Cookie", "gate=v1.abc; Path=/; HttpOnly; SameSite=Strict");
                    return Task.CompletedTask;
                }

                context.Response.StatusCode = StatusCodes.Status401Unauthorized;
                context.Response.ContentType = "text/plain; charset=utf-8";
                return context.Response.WriteAsync("authentication required; reopen the URL printed at startup");
            });

            // Deliberately answers 401, so "non-root paths are never bootstrapped" is
            // asserted against a real upstream 401 rather than a 404 routing miss.
            app.MapGet("/api/thing", (HttpContext context) =>
            {
                context.Response.StatusCode = StatusCodes.Status401Unauthorized;
                return Task.CompletedTask;
            });

            app.MapGet("/entry", () => Results.Json(new { ok = true, url = "/?token=bootstrap-token" }));
        });
    }

    private static async Task<FakeSubpathUpstream> StartAsync(Action<WebApplication> map)
    {
        var builder = WebApplication.CreateBuilder(new WebApplicationOptions
        {
            ApplicationName = typeof(FakeSubpathUpstream).Assembly.GetName().Name,
            ContentRootPath = AppContext.BaseDirectory,
            EnvironmentName = "Testing",
        });

        // 测试输出目录带有生产 appsettings.json（Urls=0.0.0.0:5270），必须清空以免与生产端口或同进程其他宿主冲突。
        builder.WebHost.UseSetting(WebHostDefaults.ServerUrlsKey, string.Empty);
        builder.WebHost.ConfigureKestrel(options => options.Listen(IPAddress.Loopback, 0));
        builder.Logging.ClearProviders();

        var app = builder.Build();
        app.UseWebSockets();
        map(app);

        try
        {
            await app.StartAsync();
        }
        catch
        {
            await app.DisposeAsync();
            throw;
        }

        var port = GetBoundPort(app);
        return new FakeSubpathUpstream(app, port);
    }

    private static int GetBoundPort(WebApplication app)
    {
        var address = app.Urls.FirstOrDefault()
            ?? throw new InvalidOperationException("假上游启动后未报告监听地址");
        return new Uri(address).Port;
    }

    private static void MapEndpoints(WebApplication app)
    {
        app.MapGet("/", () => Results.Content(
            "<!doctype html><html><head><base href=\"./\"></head><body>fake upstream</body></html>",
            "text/html"));

        app.MapGet("/api/echo", async (HttpContext context) =>
        {
            var secret = context.Request.Headers["X-LWT-Internal-Secret"].ToString();
            var origin = context.Request.Headers["Origin"].ToString();
            var payload = $"{{\"path\":\"{context.Request.Path.Value}\",\"host\":\"{context.Request.Host.Value}\",\"origin\":\"{origin}\",\"secret\":\"{secret}\"}}";
            context.Response.ContentType = "application/json; charset=utf-8";
            await context.Response.WriteAsync(payload);
        });

        app.MapGet("/api/status/418", (HttpContext context) =>
        {
            context.Response.StatusCode = StatusCodes.Status418ImATeapot;
            return Task.CompletedTask;
        });

        // 无响应体的上游 502：历史上曾被平台误判为转发失败并覆盖成平台 JSON。
        app.MapGet("/api/status/502", (HttpContext context) =>
        {
            context.Response.StatusCode = StatusCodes.Status502BadGateway;
            context.Response.ContentLength = 0;
            return Task.CompletedTask;
        });

        app.MapGet("/api/sse", async (HttpContext context) =>
        {
            context.Response.ContentType = "text/event-stream";
            await context.Response.WriteAsync("data: 1\n\n");
            await context.Response.Body.FlushAsync();
            try
            {
                // 保持 10 秒：若代理整体缓冲响应，客户端首块字节只能等响应结束才拿到，测试的 TTFB 断言据此失败。
                await Task.Delay(TimeSpan.FromSeconds(10), context.RequestAborted);
            }
            catch (OperationCanceledException)
            {
                // 客户端在流保持期间主动断开，属预期行为。
            }
        });

        app.MapGet("/login", (HttpContext context) =>
        {
            context.Response.StatusCode = StatusCodes.Status303SeeOther;
            context.Response.Headers.Location = "/app";
            context.Response.Headers.Append("Set-Cookie", "sid=v1.abc; Path=/; HttpOnly; SameSite=Strict");
            return Task.CompletedTask;
        });

        app.Map("/ws", EchoWebSocketAsync);

        // 控制面契约端点：平台 /_control 隔离后应把 /install、/status 原样送达，
        // 并带上平台注入的内部密钥。回声便于断言「已剥前缀」与「已验内部头」。
        app.Map("/install", ControlPlaneEcho);
        app.Map("/status", ControlPlaneEcho);
    }

    private static async Task ControlPlaneEcho(HttpContext context)
    {
        var payload = $"{{\"path\":\"{context.Request.Path.Value}\",\"secret\":\"{context.Request.Headers["X-LWT-Internal-Secret"]}\"}}";
        context.Response.ContentType = "application/json; charset=utf-8";
        await context.Response.WriteAsync(payload);
    }

    private static async Task EchoWebSocketAsync(HttpContext context)
    {
        if (!context.WebSockets.IsWebSocketRequest)
        {
            context.Response.StatusCode = StatusCodes.Status400BadRequest;
            return;
        }

        using var socket = await context.WebSockets.AcceptWebSocketAsync();
        var buffer = new byte[4096];
        while (socket.State == WebSocketState.Open)
        {
            WebSocketReceiveResult received;
            try
            {
                received = await socket.ReceiveAsync(buffer, context.RequestAborted);
            }
            catch (Exception) when (context.RequestAborted.IsCancellationRequested)
            {
                return;
            }

            if (received.MessageType == WebSocketMessageType.Close)
            {
                await socket.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
                return;
            }

            await socket.SendAsync(
                buffer.AsMemory(0, received.Count),
                received.MessageType,
                received.EndOfMessage,
                context.RequestAborted);
        }
    }

    /// <inheritdoc />
    public async ValueTask DisposeAsync() => await _app.DisposeAsync();
}
