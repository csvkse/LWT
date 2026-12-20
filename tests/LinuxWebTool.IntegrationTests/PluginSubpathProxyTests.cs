using System.Diagnostics;
using System.Net;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Infrastructure.Features.Plugins.Adapters;
using LinuxWebTool.IntegrationTests.Support;
using Xunit;

namespace LinuxWebTool.IntegrationTests;

/// <summary>
/// 子路径反代端到端验收：真实 Kestrel 宿主 + 真实 YARP 转发器 + 进程内假上游。
/// 覆盖 HTTP 剥前缀、状态码透传、无响应体 502、Set-Cookie / Location 改写、WebSocket 回声、
/// SSE 非缓冲流式，以及上游不可达时的平台 502。
/// </summary>
public sealed class PluginSubpathProxyTests : IClassFixture<PluginSubpathProxyTests.Fixture>
{
    private static readonly TimeSpan NetworkTimeout = TimeSpan.FromSeconds(15);
    private readonly Fixture _fixture;

    public PluginSubpathProxyTests(Fixture fixture) => _fixture = fixture;

    [Fact]
    public async Task Http_IsForwarded_WithStrippedPrefix()
    {
        using var timeout = new CancellationTokenSource(NetworkTimeout);
        var body = await _fixture.Harness.Client.GetStringAsync("/plugins/probe/api/echo", timeout.Token);

        using var doc = JsonDocument.Parse(body);
        Assert.Equal("/api/echo", doc.RootElement.GetProperty("path").GetString());
    }

    [Fact]
    public async Task PluginRoot_ServesUpstreamHtml_WithBaseHref()
    {
        using var timeout = new CancellationTokenSource(NetworkTimeout);
        using var res = await _fixture.Harness.Client.GetAsync("/plugins/probe/", timeout.Token);

        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        Assert.Equal("text/html", res.Content.Headers.ContentType?.MediaType);

        var body = await res.Content.ReadAsStringAsync(timeout.Token);
        Assert.Contains("<base href=\"./\">", body);
    }

    [Fact]
    public async Task UpstreamStatusCodes_PassThrough()
    {
        using var timeout = new CancellationTokenSource(NetworkTimeout);
        using var res = await _fixture.Harness.Client.GetAsync("/plugins/probe/api/status/418", timeout.Token);

        Assert.Equal((HttpStatusCode)418, res.StatusCode);
    }

    [Fact]
    public async Task UpstreamBodyless502_IsNotRewritten()
    {
        using var timeout = new CancellationTokenSource(NetworkTimeout);
        using var res = await _fixture.Harness.Client.GetAsync("/plugins/probe/api/status/502", timeout.Token);

        Assert.Equal(HttpStatusCode.BadGateway, res.StatusCode);
        Assert.Equal(0, res.Content.Headers.ContentLength);

        var body = await res.Content.ReadAsStringAsync(timeout.Token);
        Assert.DoesNotContain("插件后端服务访问失败", body);
        Assert.DoesNotContain("message", body);
    }

    [Fact]
    public async Task SetCookiePath_IsRewritten_AndOtherAttributesPreserved()
    {
        using var timeout = new CancellationTokenSource(NetworkTimeout);
        using var res = await _fixture.Harness.Client.GetAsync("/plugins/probe/login", timeout.Token);

        var raw = Assert.Single(res.Headers.GetValues("Set-Cookie"));
        Assert.Contains("Path=/plugins/probe/", raw);
        Assert.Contains("HttpOnly", raw);
        Assert.Contains("SameSite=Strict", raw);
        Assert.Contains("sid=v1.abc", raw);
    }

    [Fact]
    public async Task Location_IsPrefixed()
    {
        using var timeout = new CancellationTokenSource(NetworkTimeout);
        using var res = await _fixture.Harness.Client.GetAsync("/plugins/probe/login", timeout.Token);

        Assert.Equal("/plugins/probe/app", res.Headers.Location?.OriginalString);
    }

    [Fact]
    public async Task WebSocket_EchoesThroughProxy()
    {
        using var timeout = new CancellationTokenSource(NetworkTimeout);
        using var ws = new ClientWebSocket();
        var wsUri = new Uri("ws://127.0.0.1:" + _fixture.Harness.Port + "/plugins/probe/ws");
        await ws.ConnectAsync(wsUri, timeout.Token);

        await ws.SendAsync(Encoding.UTF8.GetBytes("ping"), WebSocketMessageType.Text, true, timeout.Token);

        var buffer = new byte[64];
        var result = await ws.ReceiveAsync(buffer, timeout.Token);
        Assert.Equal(WebSocketMessageType.Text, result.MessageType);
        Assert.Equal("ping", Encoding.UTF8.GetString(buffer, 0, result.Count));

        await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "done", timeout.Token);
    }

    [Fact]
    public async Task Sse_IsNotBuffered()
    {
        using var timeout = new CancellationTokenSource(NetworkTimeout);
        using var request = new HttpRequestMessage(HttpMethod.Get, "/plugins/probe/api/sse");

        // 上游首块立即 flush 后保持 10s。若代理整体缓冲，首块只能在响应结束时到达（约 10s），
        // 因此「首块到达耗时 < 5s」可以在缓冲回归时真实失败，而不是任何实现都能通过。
        var startedAt = Stopwatch.GetTimestamp();
        using var res = await _fixture.Harness.Client.SendAsync(
            request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);

        Assert.Equal("text/event-stream", res.Content.Headers.ContentType?.MediaType);

        var stream = await res.Content.ReadAsStreamAsync(timeout.Token);
        var firstChunk = new byte[64];
        var read = await stream.ReadAsync(firstChunk, timeout.Token);
        var timeToFirstByte = Stopwatch.GetElapsedTime(startedAt);

        Assert.True(read > 0, "SSE 首块数据必须在响应结束前到达（未被平台或转发器缓冲）");
        Assert.StartsWith("data: 1", Encoding.UTF8.GetString(firstChunk, 0, read));
        Assert.True(
            timeToFirstByte < TimeSpan.FromSeconds(5),
            $"SSE 首块字节到达耗时 {timeToFirstByte.TotalSeconds:F2}s，超过 5s 说明响应被整体缓冲");
    }

    [Fact]
    public async Task UnreachableUpstream_Returns502_NotUpstreamStatus()
    {
        using var timeout = new CancellationTokenSource(NetworkTimeout);
        using var res = await _fixture.Harness.Client.GetAsync("/plugins/dead/api/echo", timeout.Token);

        Assert.Equal(HttpStatusCode.BadGateway, res.StatusCode);

        // 平台合成的错误体经源生成序列化器写出，中文会转义为 \uXXXX，需反序列化后再断言语义。
        var body = await res.Content.ReadAsStringAsync(timeout.Token);
        using var doc = JsonDocument.Parse(body);
        Assert.Contains("插件后端服务访问失败", doc.RootElement.GetProperty("message").GetString());
    }

    [Fact]
    public async Task HttpReverseProxy_IsCollapsedIntoYarp_StripsPrefix_AndIsolatesSecretByAuthMode()
    {
        using var timeout = new CancellationTokenSource(NetworkTimeout);

        // 1. 匿名路由 (auth: "none")：完成剥前缀，但严禁注入 X-LWT-Internal-Secret，杜绝匿名访客冒充可信平台来源。
        var body = await _fixture.Harness.Client.GetStringAsync("/plugins/legacy/api/echo", timeout.Token);
        using var doc = JsonDocument.Parse(body);

        Assert.Equal("/api/echo", doc.RootElement.GetProperty("path").GetString());
        Assert.Equal(string.Empty, doc.RootElement.GetProperty("secret").GetString());

        // 2. 受保护路由 (auth: "platform_session") 经有效平台会话鉴权后，正确注入 X-LWT-Internal-Secret。
        using var authedReq = new HttpRequestMessage(HttpMethod.Get, "/plugins/secured/api/echo");
        authedReq.Headers.TryAddWithoutValidation("X-Test-Authenticated", "true");
        using var authedRes = await _fixture.Harness.Client.SendAsync(authedReq, timeout.Token);
        Assert.Equal(HttpStatusCode.OK, authedRes.StatusCode);
        using var authedDoc = JsonDocument.Parse(await authedRes.Content.ReadAsStringAsync(timeout.Token));
        Assert.Equal("test-internal-secret", authedDoc.RootElement.GetProperty("secret").GetString());
    }

    [Fact]
    public async Task ForgedCredentials_OnPlatformSessionRoute_Return401()
    {
        using var timeout = new CancellationTokenSource(NetworkTimeout);

        using var forgedCookie = new HttpRequestMessage(HttpMethod.Get, "/plugins/secured/api/echo");
        forgedCookie.Headers.Add("Cookie", "lwt_token=fake.jwt.token");
        using var cookieRes = await _fixture.Harness.Client.SendAsync(forgedCookie, timeout.Token);
        Assert.Equal(HttpStatusCode.Unauthorized, cookieRes.StatusCode);

        using var forgedBearer = new HttpRequestMessage(HttpMethod.Get, "/plugins/secured/api/echo");
        forgedBearer.Headers.TryAddWithoutValidation(
            "Authorization", "Bearer aaaaaaaaaaaaaaa.bbbbbbbbbbbbbbb.ccccccccccccccc");
        using var bearerRes = await _fixture.Harness.Client.SendAsync(forgedBearer, timeout.Token);
        Assert.Equal(HttpStatusCode.Unauthorized, bearerRes.StatusCode);
    }

    [Fact]
    public async Task AuthenticatedSession_OnPlatformSessionRoute_IsForwarded()
    {
        using var timeout = new CancellationTokenSource(NetworkTimeout);

        using var request = new HttpRequestMessage(HttpMethod.Get, "/plugins/secured/api/echo");
        request.Headers.Add("X-Test-Authenticated", "true");
        using var res = await _fixture.Harness.Client.SendAsync(request, timeout.Token);

        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
    }

    [Fact]
    public async Task ControlPlane_StripsPrefix_AndInjectsInternalSecret()
    {
        using var timeout = new CancellationTokenSource(NetworkTimeout);

        using var request = new HttpRequestMessage(HttpMethod.Get, "/plugins/cp/_control/install");
        request.Headers.Add("X-Test-Authenticated", "true");
        using var res = await _fixture.Harness.Client.SendAsync(request, timeout.Token);

        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync(timeout.Token));
        Assert.Equal("/install", doc.RootElement.GetProperty("path").GetString());
        Assert.Equal("test-internal-secret", doc.RootElement.GetProperty("secret").GetString());
    }

    [Fact]
    public async Task ControlPlane_WithoutVerifiedSession_Returns401()
    {
        using var timeout = new CancellationTokenSource(NetworkTimeout);

        using var request = new HttpRequestMessage(HttpMethod.Post, "/plugins/cp/_control/status");
        request.Headers.Add("Cookie", "lwt_token=fake.jwt.token");
        using var res = await _fixture.Harness.Client.SendAsync(request, timeout.Token);

        Assert.Equal(HttpStatusCode.Unauthorized, res.StatusCode);
    }

    [Fact]
    public async Task DataPlaneRoot_StillRoutesToWebPort()
    {
        using var timeout = new CancellationTokenSource(NetworkTimeout);

        using var request = new HttpRequestMessage(HttpMethod.Get, "/plugins/cp/");
        request.Headers.Add("X-Test-Authenticated", "true");
        using var res = await _fixture.Harness.Client.SendAsync(request, timeout.Token);

        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        Assert.Equal("text/html", res.Content.Headers.ContentType?.MediaType);
        var body = await res.Content.ReadAsStringAsync(timeout.Token);
        Assert.Contains("fake upstream", body);
    }

    [Fact]
    public async Task Origin_IsRewrittenToUpstreamAuthority_InLoopbackMode()
    {
        using var timeout = new CancellationTokenSource(NetworkTimeout);
        using var request = new HttpRequestMessage(HttpMethod.Get, "/plugins/probe/api/echo");
        request.Headers.TryAddWithoutValidation("Origin", "http://10.126.1.70:5271");
        using var res = await _fixture.Harness.Client.SendAsync(request, timeout.Token);

        using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync(timeout.Token));
        Assert.Equal($"http://127.0.0.1:{_fixture.UpstreamPort}", doc.RootElement.GetProperty("origin").GetString());
    }

    [Fact]
    public async Task Origin_IsPreserved_InPreserveMode()
    {
        using var timeout = new CancellationTokenSource(NetworkTimeout);
        using var request = new HttpRequestMessage(HttpMethod.Get, "/plugins/origin-preserve/api/echo");
        request.Headers.TryAddWithoutValidation("Origin", "http://10.126.1.70:5271");
        using var res = await _fixture.Harness.Client.SendAsync(request, timeout.Token);

        using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync(timeout.Token));
        Assert.Equal("http://10.126.1.70:5271", doc.RootElement.GetProperty("origin").GetString());
    }

    [Fact]
    public async Task Origin_IsNotAdded_WhenIncomingRequestHasNone()
    {
        using var timeout = new CancellationTokenSource(NetworkTimeout);
        var body = await _fixture.Harness.Client.GetStringAsync("/plugins/probe/api/echo", timeout.Token);

        using var doc = JsonDocument.Parse(body);
        Assert.Equal(string.Empty, doc.RootElement.GetProperty("origin").GetString());
    }

    [Fact]
    public void StandardEnv_InjectsDataRootsAndVolumeRefs()
    {
        var pluginDir = Path.Combine(Path.GetTempPath(), "lwt-env-tests", Guid.NewGuid().ToString("N"), "plugins", "probe-plugin");
        var manifest = new PluginManifest
        {
            Id = "probe-plugin",
            Name = "Probe",
            Storage = new PluginStorageConfig { VolumeRefs = ["cloudcli", "dsh", "bad id!"] },
        };

        var env = PluginStandardEnvBuilder.BuildStandardEnv(manifest, pluginDir, port: null, extraEnv: null);

        Assert.Equal("/data/lwt", env["LWT_DATA_ROOT"]);
        Assert.Equal(Path.Combine("/data/lwt", "works"), env["LWT_WORKSPACES_ROOT"]);
        Assert.Equal(Path.Combine("/data/lwt", ".agents"), env["LWT_AGENTS_ROOT"]);

        var volumesRoot = Path.Combine(Path.GetDirectoryName(Path.GetDirectoryName(pluginDir)!)!, "plugins_data", "volumes");
        Assert.Equal(volumesRoot, env["LWT_VOLUMES_ROOT"]);
        Assert.Equal(Path.Combine(volumesRoot, "cloudcli"), env["LWT_VOLUME_CLOUDCLI"]);
        Assert.Equal(Path.Combine(volumesRoot, "dsh"), env["LWT_VOLUME_DSH"]);
        Assert.Equal(Path.Combine(volumesRoot, "badid"), env["LWT_VOLUME_BADID"]);

        var trusted = env["LWT_TRUSTED_HOSTS"].Split(',');
        Assert.All(trusted, entry => Assert.Contains(':', entry));
        Assert.Equal(trusted.Length, trusted.Distinct(StringComparer.OrdinalIgnoreCase).Count());
    }

    /// <summary>共享夹具：一个假上游 + 一个已释放端口 + 一个只装配生产数据面的测试宿主。</summary>
    public sealed class Fixture : IAsyncLifetime
    {
        private FakeSubpathUpstream? _upstream;
        private FakeSubpathUpstream? _web;
        private PluginSubpathProxyHarness? _harness;

        public PluginSubpathProxyHarness Harness =>
            _harness ?? throw new InvalidOperationException("夹具尚未初始化");

        /// <summary>假上游监听端口，用于断言 loopback 模式下的 Host / Origin 改写结果。</summary>
        public int UpstreamPort =>
            _upstream?.Port ?? throw new InvalidOperationException("夹具尚未初始化");

        public async Task InitializeAsync()
        {
            _upstream = await FakeSubpathUpstream.StartAsync();
            _web = await FakeSubpathUpstream.StartAsync();
            var deadPort = FakeSubpathUpstream.ReserveFreePort(_upstream.Port, _web.Port);
            _harness = await PluginSubpathProxyHarness.StartAsync(
                _upstream.Port,
                deadPort,
                controlPort: _upstream.Port,
                webPort: _web.Port,
                securedPort: _upstream.Port);
        }

        public async Task DisposeAsync()
        {
            if (_harness is not null)
            {
                await _harness.DisposeAsync();
            }

            if (_web is not null)
            {
                await _web.DisposeAsync();
            }

            if (_upstream is not null)
            {
                await _upstream.DisposeAsync();
            }
        }
    }
}
