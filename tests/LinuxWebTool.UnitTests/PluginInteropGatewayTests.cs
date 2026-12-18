using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Infrastructure.Features.Plugins;
using LinuxWebTool.Infrastructure.Features.Plugins.Broker;
using LinuxWebTool.Infrastructure.Features.Plugins.Supervisor;
using LinuxWebTool.WebHost.Composition;
using LinuxWebTool.WebHost.Features.Plugins.Routes;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace LinuxWebTool.UnitTests;

public class PluginInteropGatewayTests
{
    // ---------- Manifest / ACL / 密钥解析 ----------

    [Fact]
    public void Manifest_SecurityAllowedCallers_RoundTripsThroughSourceGenContext()
    {
        const string json = """
        {
          "id": "ui-assistant",
          "name": "UI Assistant",
          "security": { "allowedCallers": ["agents-hub"] }
        }
        """;

        var manifest = JsonSerializer.Deserialize(json, AppJsonSerializerContext.Default.PluginManifest);

        Assert.NotNull(manifest);
        var callers = manifest!.Security?.AllowedCallers;
        Assert.NotNull(callers);
        Assert.Equal("agents-hub", Assert.Single(callers!));
    }

    [Fact]
    public void InteropAuth_ResolvesCallerByIdentitySecret_NotByForgedHeader()
    {
        var secrets = new Dictionary<string, string>
        {
            ["agents-hub"] = "secret-agents-hub",
            ["ui-assistant"] = "secret-ui-assistant"
        };

        Assert.Equal("agents-hub", PluginInteropAuth.ResolveCallerPluginId("secret-agents-hub", secrets));
        Assert.Equal("ui-assistant", PluginInteropAuth.ResolveCallerPluginId("secret-ui-assistant", secrets));
        Assert.Null(PluginInteropAuth.ResolveCallerPluginId("forged-secret", secrets));
        Assert.Null(PluginInteropAuth.ResolveCallerPluginId("", secrets));
        Assert.Null(PluginInteropAuth.ResolveCallerPluginId(null, secrets));
    }

    [Fact]
    public void InteropAuth_AllowedCallers_DefaultsDenyPluginButAllowPlatform()
    {
        var manifest = new PluginManifest
        {
            Id = "ui-assistant",
            Name = "UI Assistant",
            Security = new PluginSecuritySpec { AllowedCallers = ["agents-hub"] }
        };

        Assert.True(PluginInteropAuth.IsCallerAllowed(manifest, null));
        Assert.True(PluginInteropAuth.IsCallerAllowed(manifest, "agents-hub"));
        Assert.False(PluginInteropAuth.IsCallerAllowed(manifest, "other-plugin"));

        var noSecurity = new PluginManifest { Id = "locked", Name = "Locked" };
        Assert.True(PluginInteropAuth.IsCallerAllowed(noSecurity, null));
        Assert.False(PluginInteropAuth.IsCallerAllowed(noSecurity, "agents-hub"));

        var emptySecurity = noSecurity with { Security = new PluginSecuritySpec() };
        Assert.False(PluginInteropAuth.IsCallerAllowed(emptySecurity, "agents-hub"));
    }

    [Fact]
    public async Task Manager_InvokeService_EnforcesAllowedCallers_AndAllowsPlatformSession()
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), "lwt-interop-acl-" + Guid.NewGuid().ToString("N"));
        var pluginsRoot = Path.Combine(tempRoot, "plugins");
        var targetDir = Path.Combine(pluginsRoot, "ui-assistant");
        Directory.CreateDirectory(targetDir);

        try
        {
            await File.WriteAllTextAsync(Path.Combine(targetDir, "plugin.json"), """
            {
              "id": "ui-assistant",
              "name": "UI Assistant",
              "security": { "allowedCallers": ["agents-hub"] }
            }
            """);

            var manager = new PluginManager(tempRoot, pluginsRoot);
            var request = new PluginInvokeRequest
            {
                PluginId = "ui-assistant",
                ActionOrPath = "api/internal/integration/status"
            };

            var denied = await manager.InvokeServiceForCallerAsync(request, "other-plugin", CancellationToken.None);
            Assert.False(denied.Success);
            Assert.Equal(403, denied.StatusCode);

            // ACL 放行后进入 Broker；目标未运行 → 503（不是 403）。
            var allowed = await manager.InvokeServiceForCallerAsync(request, "agents-hub", CancellationToken.None);
            Assert.False(allowed.Success);
            Assert.Equal(503, allowed.StatusCode);

            // 平台会话不检查插件 ACL，保持原有行为（未运行 → 503）。
            var platform = await manager.InvokeServiceAsync(request, CancellationToken.None);
            Assert.False(platform.Success);
            Assert.Equal(503, platform.StatusCode);

            var missing = await manager.InvokeServiceAsync(new PluginInvokeRequest
            {
                PluginId = "does-not-exist",
                ActionOrPath = "api/internal/integration/status"
            }, CancellationToken.None);
            Assert.Equal(404, missing.StatusCode);
        }
        finally
        {
            try { if (Directory.Exists(tempRoot)) Directory.Delete(tempRoot, recursive: true); } catch { }
        }
    }

    // ---------- Broker HTTP 分支 ----------

    [Fact]
    public async Task Broker_Http_StripsForgedLwtHeaders_AndInjectsTargetSecretAndCaller()
    {
        var portManager = new PluginPortManager();
        var port = ReserveFreePort(portManager, "target-plugin");
        await using var server = new TestHttpServer(port, (_, _) =>
            Task.FromResult(new StubResponse(200, "application/json", "{\"ok\":true}")));
        var broker = new PluginBroker(CreateTestHttpClient());

        var manifest = new PluginManifest { Id = "target-plugin", Name = "Target" };
        var request = new PluginInvokeRequest
        {
            PluginId = "target-plugin",
            ActionOrPath = "api/internal/integration/status",
            Payload = "{\"source\":\"agents-hub\"}",
            ContentType = "application/json",
            Headers = new Dictionary<string, string>
            {
                ["X-LWT-Internal-Secret"] = "forged-secret",
                ["X-LWT-Caller-Plugin"] = "forged-caller",
                ["X-LWT-Plugin-Id"] = "forged-plugin",
                ["X-LWT-Caller-Auth"] = "platform",
                ["X-LWT-Any-Other"] = "evil",
                ["X-Custom"] = "kept"
            }
        };

        var response = await broker.InvokeServiceAsync(
            request,
            manifest,
            Directory.GetCurrentDirectory(),
            null,
            portManager,
            (_, _) => ValueTask.FromResult(PluginActionResult.Ok("unused")),
            targetInternalSecret: "target-real-secret",
            callerPluginId: "agents-hub");

        Assert.True(response.Success);
        Assert.Equal(200, response.StatusCode);
        Assert.Equal("{\"ok\":true}", response.Output);

        var captured = Assert.Single(server.Requests);
        Assert.Equal("POST", captured.Method);
        Assert.Equal("/api/internal/integration/status", captured.Path);
        Assert.Equal("{\"source\":\"agents-hub\"}", captured.Body);
        Assert.Equal("target-real-secret", captured.Header("X-LWT-Internal-Secret"));
        Assert.Equal("agents-hub", captured.Header("X-LWT-Caller-Plugin"));
        Assert.Equal("plugin", captured.Header("X-LWT-Caller-Auth"));
        Assert.Equal("target-plugin", captured.Header("X-LWT-Plugin-Id"));
        Assert.Null(captured.Header("X-LWT-Any-Other"));
        Assert.Equal("kept", captured.Header("X-Custom"));
    }

    [Fact]
    public async Task Broker_Http_EmptyPayload_UsesGet_AndPlatformCallHasNoCallerHeader()
    {
        var portManager = new PluginPortManager();
        var port = ReserveFreePort(portManager, "target-plugin");
        await using var server = new TestHttpServer(port, (_, _) =>
            Task.FromResult(new StubResponse(200, "text/plain", "pong")));
        var broker = new PluginBroker(CreateTestHttpClient());

        var manifest = new PluginManifest { Id = "target-plugin", Name = "Target" };
        var request = new PluginInvokeRequest
        {
            PluginId = "target-plugin",
            ActionOrPath = "/api/internal/integration/status",
            Headers = new Dictionary<string, string>
            {
                ["X-LWT-Internal-Secret"] = "forged",
                ["X-LWT-Caller-Plugin"] = "forged-caller"
            }
        };

        var response = await broker.InvokeServiceAsync(
            request,
            manifest,
            Directory.GetCurrentDirectory(),
            null,
            portManager,
            (_, _) => ValueTask.FromResult(PluginActionResult.Ok("unused")),
            targetInternalSecret: "target-real-secret",
            callerPluginId: null);

        Assert.True(response.Success);
        Assert.Equal("pong", response.Output);

        var captured = Assert.Single(server.Requests);
        Assert.Equal("GET", captured.Method);
        Assert.Equal("/api/internal/integration/status", captured.Path);
        Assert.Equal("target-real-secret", captured.Header("X-LWT-Internal-Secret"));
        Assert.Equal("target-plugin", captured.Header("X-LWT-Plugin-Id"));
        Assert.Null(captured.Header("X-LWT-Caller-Plugin"));
        Assert.Null(captured.Header("X-LWT-Caller-Auth"));
    }

    [Fact]
    public async Task Broker_Http_PreservesUpstreamErrorStatus()
    {
        var portManager = new PluginPortManager();
        var port = ReserveFreePort(portManager, "target-plugin");
        await using var server = new TestHttpServer(port, (_, _) =>
            Task.FromResult(new StubResponse(400, "application/json", "{\"error\":\"bad\"}")));
        var broker = new PluginBroker(CreateTestHttpClient());

        var response = await broker.InvokeServiceAsync(
            new PluginInvokeRequest { PluginId = "target-plugin", ActionOrPath = "x", Payload = "{}" },
            new PluginManifest { Id = "target-plugin", Name = "Target" },
            Directory.GetCurrentDirectory(),
            null,
            portManager,
            (_, _) => ValueTask.FromResult(PluginActionResult.Ok("unused")));

        Assert.False(response.Success);
        Assert.Equal(400, response.StatusCode);
        Assert.Equal("{\"error\":\"bad\"}", response.Output);
    }

    [Fact]
    public async Task Broker_Http_NotRunningOrNoPort_Returns503()
    {
        var broker = new PluginBroker(CreateTestHttpClient());
        var manifest = new PluginManifest { Id = "target-plugin", Name = "Target" };
        var request = new PluginInvokeRequest { PluginId = "target-plugin", ActionOrPath = "x" };

        var noPort = await broker.InvokeServiceAsync(
            request, manifest, Directory.GetCurrentDirectory(), null, new PluginPortManager(),
            (_, _) => ValueTask.FromResult(PluginActionResult.Ok("unused")));
        Assert.Equal(503, noPort.StatusCode);

        var portManager = new PluginPortManager();
        ReserveFreePort(portManager, "target-plugin");
        var stoppedState = new PluginStateMachine("target-plugin");
        var stopped = await broker.InvokeServiceAsync(
            request, manifest, Directory.GetCurrentDirectory(), stoppedState, portManager,
            (_, _) => ValueTask.FromResult(PluginActionResult.Ok("unused")));
        Assert.Equal(503, stopped.StatusCode);
        Assert.False(stopped.Success);
    }

    [Fact]
    public async Task Broker_Http_OversizeResponse_Returns502()
    {
        var portManager = new PluginPortManager();
        var port = ReserveFreePort(portManager, "target-plugin");
        await using var server = new TestHttpServer(port, (_, _) =>
            Task.FromResult(new StubResponse(200, "text/plain", new string('x', 256))));
        var broker = new PluginBroker(CreateTestHttpClient(), maxResponseBytes: 64);

        var response = await broker.InvokeServiceAsync(
            new PluginInvokeRequest { PluginId = "target-plugin", ActionOrPath = "x" },
            new PluginManifest { Id = "target-plugin", Name = "Target" },
            Directory.GetCurrentDirectory(),
            null,
            portManager,
            (_, _) => ValueTask.FromResult(PluginActionResult.Ok("unused")));

        Assert.False(response.Success);
        Assert.Equal(502, response.StatusCode);
    }

    [Fact]
    public async Task Broker_Http_Timeout_Returns504()
    {
        var portManager = new PluginPortManager();
        var port = ReserveFreePort(portManager, "target-plugin");
        await using var server = new TestHttpServer(port, async (_, ct) =>
        {
            await Task.Delay(TimeSpan.FromSeconds(3), ct);
            return new StubResponse(200, "text/plain", "late");
        });
        var broker = new PluginBroker(CreateTestHttpClient(), requestTimeout: TimeSpan.FromMilliseconds(150));

        var response = await broker.InvokeServiceAsync(
            new PluginInvokeRequest { PluginId = "target-plugin", ActionOrPath = "x" },
            new PluginManifest { Id = "target-plugin", Name = "Target" },
            Directory.GetCurrentDirectory(),
            null,
            portManager,
            (_, _) => ValueTask.FromResult(PluginActionResult.Ok("unused")));

        Assert.False(response.Success);
        Assert.Equal(504, response.StatusCode);
    }

    // ---------- Controller 双轨鉴权 ----------

    [Fact]
    public async Task Controller_Invoke_MissingOrInvalidInternalSecret_Returns401()
    {
        var manager = CreateFakeManager();
        var fake = (FakePluginManagerProxy)(object)manager;

        var missing = await InvokeControllerAsync(manager, new DefaultHttpContext(), new PluginInvokeRequest
        {
            PluginId = "ui-assistant",
            ActionOrPath = "api/internal/integration/status"
        });
        Assert.Equal(401, missing.StatusCode);
        Assert.Null(fake.LastCallerId);

        var invalidContext = new DefaultHttpContext();
        invalidContext.Request.Headers["X-LWT-Internal-Secret"] = "invalid-secret";
        fake.ResolvedCallerId = null;
        var invalid = await InvokeControllerAsync(manager, invalidContext, new PluginInvokeRequest
        {
            PluginId = "ui-assistant",
            ActionOrPath = "api/internal/integration/status"
        });
        Assert.Equal(401, invalid.StatusCode);
        Assert.Equal("invalid-secret", fake.LastSecret);
        Assert.Null(fake.LastCallerId);
    }

    [Fact]
    public async Task Controller_Invoke_ValidInternalSecret_ResolvesCallerAndReturns200()
    {
        var manager = CreateFakeManager();
        var fake = (FakePluginManagerProxy)(object)manager;
        fake.ResolvedCallerId = "agents-hub";
        fake.CallerResponse = new PluginInvokeResponse { Success = true, StatusCode = 200, Output = "ok" };

        var context = new DefaultHttpContext();
        context.Request.Headers["X-LWT-Internal-Secret"] = "agents-hub-secret";

        var result = await InvokeControllerAsync(manager, context, new PluginInvokeRequest
        {
            PluginId = "ui-assistant",
            ActionOrPath = "api/internal/integration/status"
        });

        Assert.Equal(200, result.StatusCode);
        Assert.Equal("agents-hub-secret", fake.LastResolvedSecret);
        Assert.Equal("agents-hub", fake.LastCallerId);
        Assert.Contains("ok", result.Body);
    }

    [Fact]
    public async Task Controller_Invoke_AclDenied_Returns403()
    {
        var manager = CreateFakeManager();
        var fake = (FakePluginManagerProxy)(object)manager;
        fake.ResolvedCallerId = "agents-hub";
        fake.CallerResponse = new PluginInvokeResponse
        {
            Success = false,
            StatusCode = 403,
            Output = "denied by acl"
        };

        var context = new DefaultHttpContext();
        context.Request.Headers["X-LWT-Internal-Secret"] = "agents-hub-secret";

        var result = await InvokeControllerAsync(manager, context, new PluginInvokeRequest
        {
            PluginId = "ui-assistant",
            ActionOrPath = "api/internal/integration/status"
        });

        Assert.Equal(403, result.StatusCode);
        Assert.Contains("denied by acl", result.Body);
    }

    [Fact]
    public async Task Controller_Invoke_PlatformSession_BypassesPluginAclAndSecret()
    {
        var manager = CreateFakeManager();
        var fake = (FakePluginManagerProxy)(object)manager;
        fake.PlatformResponse = new PluginInvokeResponse { Success = true, StatusCode = 200, Output = "platform" };

        var context = new DefaultHttpContext
        {
            User = new ClaimsPrincipal(new ClaimsIdentity(
                [new Claim(ClaimTypes.Name, "admin")], authenticationType: "TestJwt"))
        };

        var result = await InvokeControllerAsync(manager, context, new PluginInvokeRequest
        {
            PluginId = "ui-assistant",
            ActionOrPath = "api/internal/integration/status"
        });

        Assert.Equal(200, result.StatusCode);
        Assert.Contains("platform", result.Body);
        Assert.Null(fake.LastCallerId);
        Assert.Null(fake.LastResolvedSecret);
    }

    [Fact]
    public void Controller_OnlyInvokeIsAnonymous_OtherEndpointsKeepAuthorize()
    {
        Assert.NotNull(typeof(PluginsController).GetCustomAttribute<AuthorizeAttribute>());

        var invoke = typeof(PluginsController).GetMethod(nameof(PluginsController.InvokeService))!;
        Assert.NotNull(invoke.GetCustomAttribute<AllowAnonymousAttribute>());

        var getAll = typeof(PluginsController).GetMethod(nameof(PluginsController.GetAll))!;
        Assert.Null(getAll.GetCustomAttribute<AllowAnonymousAttribute>());
    }

    // ---------- 入站 X-LWT-* 清洗 ----------

    [Fact]
    public void LegacyProxyHeaderCopy_StripsAllForgedLwtHeaders()
    {
        var context = new DefaultHttpContext();
        context.Request.Headers["X-LWT-Internal-Secret"] = "forged";
        context.Request.Headers["X-LWT-Caller-Plugin"] = "forged-caller";
        context.Request.Headers["X-LWT-Plugin-Id"] = "forged-plugin";
        context.Request.Headers["X-LWT-Custom"] = "forged-custom";
        context.Request.Headers["Authorization"] = "Bearer user";
        context.Request.Headers["X-Normal"] = "kept";
        context.Request.Headers["Host"] = "evil.example.com";

        using var outgoing = new HttpRequestMessage();
        PipelineExtensions.CopyInboundPluginProxyHeaders(context.Request, outgoing);

        Assert.False(outgoing.Headers.Contains("X-LWT-Internal-Secret"));
        Assert.False(outgoing.Headers.Contains("X-LWT-Caller-Plugin"));
        Assert.False(outgoing.Headers.Contains("X-LWT-Plugin-Id"));
        Assert.False(outgoing.Headers.Contains("X-LWT-Custom"));
        Assert.False(outgoing.Headers.Contains("Host"));
        Assert.True(outgoing.Headers.Contains("Authorization"));
        Assert.Equal("kept", Assert.Single(outgoing.Headers.GetValues("X-Normal")));
    }

    // ---------- 测试基础设施 ----------

    private static HttpClient CreateTestHttpClient() =>
        new(new SocketsHttpHandler { UseProxy = false });

    private static int ReserveFreePort(PluginPortManager portManager, string pluginId)
    {
        var probe = new TcpListener(IPAddress.Loopback, 0);
        probe.Start();
        var port = ((IPEndPoint)probe.LocalEndpoint).Port;
        probe.Stop();
        portManager.AllocatePortWithDetails(pluginId, port, "strict");
        return port;
    }

    private static IPluginManager CreateFakeManager() =>
        DispatchProxy.Create<IPluginManager, FakePluginManagerProxy>();

    private static async Task<CapturedResult> InvokeControllerAsync(
        IPluginManager manager,
        DefaultHttpContext context,
        PluginInvokeRequest request)
    {
        context.Response.Body = new MemoryStream();
        var services = new ServiceCollection();
        services.AddSingleton<Microsoft.Extensions.Logging.ILoggerFactory>(NullLoggerFactory.Instance);
        context.RequestServices = services.BuildServiceProvider();
        var controller = new PluginsController(manager) { HttpContext = context };
        var result = await controller.InvokeService(request, CancellationToken.None);
        await result.ExecuteAsync(context);
        context.Response.Body.Position = 0;
        using var reader = new StreamReader(context.Response.Body, Encoding.UTF8, leaveOpen: true);
        var body = await reader.ReadToEndAsync();
        return new CapturedResult(context.Response.StatusCode, body);
    }

    private sealed record CapturedResult(int StatusCode, string Body);

    private sealed record StubResponse(int StatusCode, string ContentType, string Body);

    public class FakePluginManagerProxy : DispatchProxy
    {
        public string? ResolvedCallerId { get; set; }
        public string? LastSecret { get; private set; }
        public string? LastResolvedSecret { get; private set; }
        public string? LastCallerId { get; private set; }
        public PluginInvokeResponse? CallerResponse { get; set; }
        public PluginInvokeResponse? PlatformResponse { get; set; }

        protected override object? Invoke(MethodInfo? targetMethod, object?[]? args)
        {
            switch (targetMethod?.Name)
            {
                case nameof(IPluginManager.ResolveCallerPluginId):
                    LastSecret = args?[0] as string;
                    LastResolvedSecret = ResolvedCallerId is null ? null : (args?[0] as string);
                    return ResolvedCallerId;
                case nameof(IPluginManager.InvokeServiceForCallerAsync):
                    LastCallerId = args?[1] as string;
                    return ValueTask.FromResult(CallerResponse ?? new PluginInvokeResponse { Success = true, StatusCode = 200 });
                case nameof(IPluginManager.InvokeServiceAsync):
                    return ValueTask.FromResult(PlatformResponse ?? new PluginInvokeResponse { Success = true, StatusCode = 200 });
                default:
                    return DefaultReturn(targetMethod?.ReturnType);
            }
        }

        private static object? DefaultReturn(Type? returnType)
        {
            if (returnType is null) return null;
            if (returnType == typeof(void) || returnType == typeof(string)) return null;
            if (returnType == typeof(ValueTask)) return ValueTask.CompletedTask;
            if (returnType.IsGenericType && returnType.GetGenericTypeDefinition() == typeof(ValueTask<>))
            {
                return Activator.CreateInstance(returnType);
            }
            return returnType.IsValueType ? Activator.CreateInstance(returnType) : null;
        }
    }

    private sealed record CapturedRequest(
        string Method,
        string Path,
        Dictionary<string, List<string>> Headers,
        string Body)
    {
        public string? Header(string name) =>
            Headers.TryGetValue(name, out var values) ? string.Join(",", values) : null;
    }

    private sealed class TestHttpServer : IAsyncDisposable
    {
        private readonly TcpListener _listener;
        private readonly CancellationTokenSource _cts = new();
        private readonly Task _acceptLoop;
        private readonly Func<CapturedRequest, CancellationToken, Task<StubResponse>> _responder;

        public int Port { get; }
        public ConcurrentQueue<CapturedRequest> Requests { get; } = new();

        public TestHttpServer(int port, Func<CapturedRequest, CancellationToken, Task<StubResponse>> responder)
        {
            _responder = responder;
            _listener = new TcpListener(IPAddress.Loopback, port);
            _listener.Start();
            Port = port;
            _acceptLoop = Task.Run(AcceptLoopAsync);
        }

        private async Task AcceptLoopAsync()
        {
            while (!_cts.IsCancellationRequested)
            {
                TcpClient client;
                try
                {
                    client = await _listener.AcceptTcpClientAsync(_cts.Token);
                }
                catch (OperationCanceledException)
                {
                    break;
                }
                catch (ObjectDisposedException)
                {
                    break;
                }
                catch (SocketException)
                {
                    break;
                }

                _ = Task.Run(() => HandleClientAsync(client));
            }
        }

        private async Task HandleClientAsync(TcpClient client)
        {
            try
            {
                using (client)
                {
                    var stream = client.GetStream();
                    var raw = new MemoryStream();
                    var buffer = new byte[8192];
                    var headerEnd = -1;
                    while (headerEnd < 0)
                    {
                        var read = await stream.ReadAsync(buffer, _cts.Token);
                        if (read <= 0) return;
                        raw.Write(buffer, 0, read);
                        headerEnd = FindHeaderEnd(raw.GetBuffer(), (int)raw.Length);
                    }

                    var all = raw.ToArray();
                    var headerText = Encoding.ASCII.GetString(all, 0, headerEnd);
                    var lines = headerText.Split("\r\n");
                    var requestLine = lines[0].Split(' ');
                    var headers = new Dictionary<string, List<string>>(StringComparer.OrdinalIgnoreCase);
                    for (var i = 1; i < lines.Length; i++)
                    {
                        var colon = lines[i].IndexOf(':');
                        if (colon <= 0) continue;
                        var name = lines[i][..colon].Trim();
                        var value = lines[i][(colon + 1)..].Trim();
                        if (!headers.TryGetValue(name, out var list))
                        {
                            list = [];
                            headers[name] = list;
                        }
                        list.Add(value);
                    }

                    var contentLength = 0;
                    if (headers.TryGetValue("Content-Length", out var lengths)
                        && int.TryParse(lengths[0], out var parsed))
                    {
                        contentLength = parsed;
                    }

                    var bodyBytes = new List<byte>(contentLength);
                    var alreadyRead = all.Length - (headerEnd + 4);
                    for (var i = 0; i < alreadyRead && bodyBytes.Count < contentLength; i++)
                    {
                        bodyBytes.Add(all[headerEnd + 4 + i]);
                    }
                    while (bodyBytes.Count < contentLength)
                    {
                        var read = await stream.ReadAsync(buffer, _cts.Token);
                        if (read <= 0) break;
                        for (var i = 0; i < read && bodyBytes.Count < contentLength; i++)
                        {
                            bodyBytes.Add(buffer[i]);
                        }
                    }

                    var captured = new CapturedRequest(
                        requestLine[0],
                        requestLine[1],
                        headers,
                        Encoding.UTF8.GetString(bodyBytes.ToArray()));
                    Requests.Enqueue(captured);

                    var response = await _responder(captured, _cts.Token);
                    var body = Encoding.UTF8.GetBytes(response.Body);
                    var head = $"HTTP/1.1 {response.StatusCode} OK\r\nContent-Type: {response.ContentType}\r\nContent-Length: {body.Length}\r\nConnection: close\r\n\r\n";
                    var headBytes = Encoding.ASCII.GetBytes(head);
                    await stream.WriteAsync(headBytes, _cts.Token);
                    await stream.WriteAsync(body, _cts.Token);
                    await stream.FlushAsync(_cts.Token);
                }
            }
            catch
            {
                // 客户端超时/服务关闭导致的中断在测试中属预期路径。
            }
        }

        private static int FindHeaderEnd(byte[] buffer, int length)
        {
            for (var i = 0; i + 3 < length; i++)
            {
                if (buffer[i] == '\r' && buffer[i + 1] == '\n' && buffer[i + 2] == '\r' && buffer[i + 3] == '\n')
                {
                    return i;
                }
            }
            return -1;
        }

        public async ValueTask DisposeAsync()
        {
            _cts.Cancel();
            _listener.Stop();
            try { await _acceptLoop; } catch { }
        }
    }
}
