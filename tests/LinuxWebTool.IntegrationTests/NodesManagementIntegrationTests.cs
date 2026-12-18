using System.Net;
using System.Net.Http.Headers;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Security.Contracts;
using LinuxWebTool.Infrastructure.Features.RemoteHost.Security;
using LinuxWebTool.Infrastructure.Shared.Persistence;
using LinuxWebTool.IntegrationTests.Support;
using LinuxWebTool.WebHost.Composition;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Xunit;

namespace LinuxWebTool.IntegrationTests;

/// <summary>主控端节点管理 CRUD / Token 脱敏 / 探活 / 双轨扫描 / YARP 透明代理集成测试。</summary>
public sealed class NodesManagementIntegrationTests
{
    private const string AgentToken = "agent-token-secret-123";

    [Fact]
    public async Task Nodes_Crud_EncryptsTokenAndHidesPlaintext()
    {
        var admin = await TestServerFixture.CreateAdminClientAsync();
        var suffix = Guid.NewGuid().ToString("N")[..8];
        var endpoint = $"http://127.0.0.1:{ReserveFreePort()}";
        string? id = null;
        try
        {
            var createBody = JsonSerializer.Serialize(
                new { name = $"节点-{suffix}", endpoint, mode = "agent", agentToken = AgentToken, tags = "lan", remark = "测试节点" });
            var createResp = await admin.PostAsync("/api/Nodes", TestServerFixture.Json(createBody));
            var createText = await createResp.Content.ReadAsStringAsync();
            Assert.Equal(HttpStatusCode.OK, createResp.StatusCode);
            Assert.DoesNotContain(AgentToken, createText);
            Assert.DoesNotContain("encryptedToken", createText, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("tokenNonce", createText, StringComparison.OrdinalIgnoreCase);

            using var doc = JsonDocument.Parse(createText);
            id = doc.RootElement.GetProperty("id").GetString()!;
            Assert.True(doc.RootElement.GetProperty("hasToken").GetBoolean());
            Assert.Equal($"节点-{suffix}", doc.RootElement.GetProperty("name").GetString());
            Assert.Equal(endpoint, doc.RootElement.GetProperty("endpoint").GetString());

            var app = await TestServerFixture.GetAppAsync();
            var store = app.Services.GetRequiredService<ManagedNodeStore>();
            var protector = app.Services.GetRequiredService<HostCredentialProtector>();
            var stored = await store.GetByIdAsync(id);
            Assert.NotNull(stored);
            Assert.NotEqual(AgentToken, stored!.EncryptedToken);
            Assert.Equal(AgentToken, protector.Decrypt(stored.EncryptedToken, stored.TokenNonce, stored.TokenTag));

            var listResp = await admin.GetAsync("/api/Nodes");
            Assert.Equal(HttpStatusCode.OK, listResp.StatusCode);
            Assert.Contains(id, await listResp.Content.ReadAsStringAsync());

            var updateBody = JsonSerializer.Serialize(new { name = $"节点-{suffix}-改", endpoint, mode = "full" });
            var updateResp = await admin.PutAsync($"/api/Nodes/{id}", TestServerFixture.Json(updateBody));
            Assert.Equal(HttpStatusCode.OK, updateResp.StatusCode);
            using (var updated = JsonDocument.Parse(await updateResp.Content.ReadAsStringAsync()))
            {
                Assert.Equal($"节点-{suffix}-改", updated.RootElement.GetProperty("name").GetString());
                Assert.Equal("full", updated.RootElement.GetProperty("mode").GetString());
                Assert.True(updated.RootElement.GetProperty("hasToken").GetBoolean());
            }
            var afterUpdate = await store.GetByIdAsync(id);
            Assert.Equal(AgentToken, protector.Decrypt(afterUpdate!.EncryptedToken, afterUpdate.TokenNonce, afterUpdate.TokenTag));

            var badEndpointResp = await admin.PostAsync("/api/Nodes", TestServerFixture.Json(
                JsonSerializer.Serialize(new { name = $"bad-{suffix}", endpoint = "ftp://127.0.0.1:21" })));
            Assert.Equal(HttpStatusCode.BadRequest, badEndpointResp.StatusCode);

            var duplicateEndpointResp = await admin.PostAsync("/api/Nodes", TestServerFixture.Json(
                JsonSerializer.Serialize(new { name = $"dup-{suffix}", endpoint })));
            Assert.Equal(HttpStatusCode.BadRequest, duplicateEndpointResp.StatusCode);

            var deleteResp = await admin.DeleteAsync($"/api/Nodes/{id}");
            Assert.Equal(HttpStatusCode.OK, deleteResp.StatusCode);
            id = null;

            var missingResp = await admin.GetAsync($"/api/Nodes/{Guid.NewGuid():N}");
            Assert.Equal(HttpStatusCode.NotFound, missingResp.StatusCode);
        }
        finally
        {
            if (id is not null)
            {
                await admin.DeleteAsync($"/api/Nodes/{id}");
            }
        }
    }

    [Fact]
    public async Task Nodes_Probe_ReportsOnlineAuthFailedAndOffline()
    {
        await using var agent = await FakeAgentNode.StartAsync(AgentToken);
        await using var agent2 = await FakeAgentNode.StartAsync(AgentToken);
        var admin = await TestServerFixture.CreateAdminClientAsync();
        var createdIds = new List<string>();
        try
        {
            var onlineId = await CreateNodeAsync(admin, "在线节点", agent.BaseUrl, AgentToken, createdIds);
            var probeResp = await admin.PostAsync($"/api/Nodes/{onlineId}/probe", null);
            var probeText = await probeResp.Content.ReadAsStringAsync();
            Assert.Equal(HttpStatusCode.OK, probeResp.StatusCode);
            using (var doc = JsonDocument.Parse(probeText))
            {
                Assert.Equal("online", doc.RootElement.GetProperty("lastStatus").GetString());
                Assert.Equal("9.9.9", doc.RootElement.GetProperty("lastVersion").GetString());
                Assert.Equal("X64", doc.RootElement.GetProperty("lastOsArch").GetString());
                Assert.True(doc.RootElement.GetProperty("lastLatencyMs").GetInt32() >= 0);
                Assert.Equal(JsonValueKind.String, doc.RootElement.GetProperty("lastSeenAt").ValueKind);
            }

            var wrongId = await CreateNodeAsync(admin, "错令牌节点", agent2.BaseUrl, "wrong-token", createdIds);
            var wrongProbe = await admin.PostAsync($"/api/Nodes/{wrongId}/probe", null);
            Assert.Equal(HttpStatusCode.OK, wrongProbe.StatusCode);
            using (var doc = JsonDocument.Parse(await wrongProbe.Content.ReadAsStringAsync()))
            {
                Assert.Equal("auth_failed", doc.RootElement.GetProperty("lastStatus").GetString());
            }

            var offlineId = await CreateNodeAsync(admin, "离线节点", $"http://127.0.0.1:{ReserveFreePort()}", AgentToken, createdIds);
            var offlineResp = await admin.PostAsync($"/api/Nodes/{offlineId}/probe", null);
            Assert.Equal(HttpStatusCode.OK, offlineResp.StatusCode);
            using (var doc = JsonDocument.Parse(await offlineResp.Content.ReadAsStringAsync()))
            {
                Assert.Equal("offline", doc.RootElement.GetProperty("lastStatus").GetString());
            }

            var allResp = await admin.PostAsync("/api/Nodes/probe-all", null);
            Assert.Equal(HttpStatusCode.OK, allResp.StatusCode);
            using (var doc = JsonDocument.Parse(await allResp.Content.ReadAsStringAsync()))
            {
                var statuses = doc.RootElement.EnumerateArray()
                    .Select(e => e.GetProperty("lastStatus").GetString())
                    .ToList();
                Assert.Contains("online", statuses);
                Assert.Contains("auth_failed", statuses);
                Assert.Contains("offline", statuses);
            }

            var nodeResp = await admin.GetAsync($"/api/Nodes/{onlineId}");
            using (var doc = JsonDocument.Parse(await nodeResp.Content.ReadAsStringAsync()))
            {
                Assert.Equal("online", doc.RootElement.GetProperty("lastStatus").GetString());
            }
        }
        finally
        {
            foreach (var id in createdIds)
            {
                await admin.DeleteAsync($"/api/Nodes/{id}");
            }
        }
    }

    [Fact]
    public async Task Nodes_Scan_FindsFakeAgentAndMarksManaged()
    {
        await using var agent = await FakeAgentNode.StartAsync(AgentToken);
        var admin = await TestServerFixture.CreateAdminClientAsync();
        var createdIds = new List<string>();
        try
        {
            var scanBody = JsonSerializer.Serialize(new
            {
                cidrs = new[] { "127.0.0.1/32" },
                ports = new[] { agent.Port },
                includeUdpBroadcast = false,
                timeoutMs = 500,
            });
            var scanResp = await admin.PostAsync("/api/Nodes/scan", TestServerFixture.Json(scanBody));
            var scanText = await scanResp.Content.ReadAsStringAsync();
            Assert.Equal(HttpStatusCode.OK, scanResp.StatusCode);
            using var doc = JsonDocument.Parse(scanText);
            var nodes = doc.RootElement.GetProperty("nodes").EnumerateArray().ToList();
            var found = nodes.Single(n => n.GetProperty("nodeId").GetString() == agent.NodeId);
            Assert.Equal(agent.BaseUrl, found.GetProperty("endpoint").GetString());
            Assert.False(found.GetProperty("alreadyManaged").GetBoolean());
            Assert.False(found.GetProperty("isSelf").GetBoolean());
            Assert.Equal("cidr", found.GetProperty("source").GetString());

            var managedId = await CreateNodeAsync(admin, "已纳管节点", agent.BaseUrl, AgentToken, createdIds, agent.NodeId);
            var scanResp2 = await admin.PostAsync("/api/Nodes/scan", TestServerFixture.Json(scanBody));
            using var doc2 = JsonDocument.Parse(await scanResp2.Content.ReadAsStringAsync());
            var found2 = doc2.RootElement.GetProperty("nodes").EnumerateArray()
                .Single(n => n.GetProperty("nodeId").GetString() == agent.NodeId);
            Assert.True(found2.GetProperty("alreadyManaged").GetBoolean());
            Assert.Equal(managedId, found2.GetProperty("managedNodeId").GetString());

            var oversizedResp = await admin.PostAsync("/api/Nodes/scan", TestServerFixture.Json(
                JsonSerializer.Serialize(new { cidrs = new[] { "10.0.0.0/16" }, includeUdpBroadcast = false })));
            Assert.Equal(HttpStatusCode.BadRequest, oversizedResp.StatusCode);
        }
        finally
        {
            foreach (var id in createdIds)
            {
                await admin.DeleteAsync($"/api/Nodes/{id}");
            }
        }
    }

    [Fact]
    public async Task Nodes_ScanStream_EmitsOrderedSseEventsAndCompletedResponse()
    {
        await using var agent = await FakeAgentNode.StartAsync(AgentToken);
        var admin = await TestServerFixture.CreateAdminClientAsync();

        var scanBody = JsonSerializer.Serialize(new
        {
            cidrs = new[] { "127.0.0.1/32" },
            ports = new[] { agent.Port },
            includeUdpBroadcast = false,
            timeoutMs = 500,
        });
        using var request = new HttpRequestMessage(HttpMethod.Post, "/api/Nodes/scan/stream")
        {
            Content = TestServerFixture.Json(scanBody),
        };
        using var response = await admin.SendAsync(request, HttpCompletionOption.ResponseHeadersRead);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("text/event-stream", response.Content.Headers.ContentType?.MediaType);
        Assert.Contains("no-cache", response.Headers.CacheControl?.ToString());
        Assert.True(response.Headers.TryGetValues("X-Accel-Buffering", out var accelValues));
        Assert.Contains("no", accelValues);

        var text = await response.Content.ReadAsStringAsync();
        var events = ParseSseEvents(text);

        Assert.Equal(new[] { "started", "stage", "progress", "discovered", "stage", "completed" },
            events.Select(e => e.Event).ToArray());

        using (var startedDoc = JsonDocument.Parse(events[0].Data))
        {
            var root = startedDoc.RootElement;
            Assert.Equal(1, root.GetProperty("totalTargets").GetInt32());
            Assert.Contains("127.0.0.1/32", root.GetProperty("cidrs").EnumerateArray().Select(x => x.GetString()));
            Assert.Contains(agent.Port, root.GetProperty("ports").EnumerateArray().Select(x => x.GetInt32()));
            Assert.False(root.GetProperty("includeUdp").GetBoolean());
            Assert.False(root.GetProperty("includeEasyTier").GetBoolean());
            Assert.True(root.TryGetProperty("bridgeNetworkHint", out var bridgeHint));
            Assert.True(bridgeHint.ValueKind is JsonValueKind.True or JsonValueKind.False);
        }

        using (var stageDoc = JsonDocument.Parse(events[1].Data))
        {
            Assert.Equal("cidr", stageDoc.RootElement.GetProperty("stage").GetString());
            Assert.False(string.IsNullOrWhiteSpace(stageDoc.RootElement.GetProperty("message").GetString()));
        }

        using (var progressDoc = JsonDocument.Parse(events[2].Data))
        {
            var root = progressDoc.RootElement;
            Assert.Equal(1, root.GetProperty("completed").GetInt32());
            Assert.Equal(1, root.GetProperty("total").GetInt32());
            Assert.Equal(100, root.GetProperty("percent").GetInt32());
            Assert.Equal(0, root.GetProperty("foundCount").GetInt32());
            Assert.True(root.GetProperty("elapsedMs").GetInt64() >= 0);
        }

        using (var discoveredDoc = JsonDocument.Parse(events[3].Data))
        {
            var root = discoveredDoc.RootElement;
            Assert.Equal(agent.NodeId, root.GetProperty("nodeId").GetString());
            Assert.Equal(agent.BaseUrl, root.GetProperty("endpoint").GetString());
            Assert.Equal("cidr", root.GetProperty("source").GetString());
            Assert.False(root.GetProperty("alreadyManaged").GetBoolean());
            Assert.False(root.GetProperty("isSelf").GetBoolean());
            Assert.True(root.GetProperty("agentInvokeEnabled").GetBoolean());
            Assert.True(root.TryGetProperty("managedNodeId", out _));
        }

        using (var doneStageDoc = JsonDocument.Parse(events[4].Data))
        {
            Assert.Equal("done", doneStageDoc.RootElement.GetProperty("stage").GetString());
        }

        using (var completedDoc = JsonDocument.Parse(events[5].Data))
        {
            var root = completedDoc.RootElement;
            var nodes = root.GetProperty("nodes").EnumerateArray().ToList();
            var found = Assert.Single(nodes, n => n.GetProperty("nodeId").GetString() == agent.NodeId);
            Assert.Equal(agent.BaseUrl, found.GetProperty("endpoint").GetString());
            Assert.True(found.GetProperty("agentInvokeEnabled").GetBoolean());
            Assert.Equal(1, root.GetProperty("probedEndpointCount").GetInt32());
            Assert.Contains("127.0.0.1/32", root.GetProperty("scannedCidrs").EnumerateArray().Select(x => x.GetString()));
        }
    }

    [Fact]
    public async Task Nodes_ScanStream_CancelsGracefullyWhenClientDisconnects()
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var hangingPort = ((IPEndPoint)listener.LocalEndpoint).Port;
        using var acceptCts = new CancellationTokenSource();
        var accepted = new List<TcpClient>();
        var acceptTask = Task.Run(async () =>
        {
            try
            {
                while (!acceptCts.IsCancellationRequested)
                {
                    var socket = await listener.AcceptTcpClientAsync(acceptCts.Token);
                    lock (accepted)
                    {
                        accepted.Add(socket);
                    }
                }
            }
            catch (OperationCanceledException)
            {
            }
            catch (ObjectDisposedException)
            {
            }
        });

        var host = await StartKestrelHostAsync();
        try
        {
            using var admin = host.Client;
            admin.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", await LoginKestrelAdminAsync(admin));

            using var requestCts = new CancellationTokenSource(TimeSpan.FromSeconds(20));
            var scanBody = JsonSerializer.Serialize(new
            {
                cidrs = new[] { "127.0.0.1/32" },
                ports = new[] { hangingPort },
                includeUdpBroadcast = false,
                timeoutMs = 15000,
            });
            using var request = new HttpRequestMessage(HttpMethod.Post, "/api/Nodes/scan/stream")
            {
                Content = TestServerFixture.Json(scanBody),
            };
            using var response = await admin.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, requestCts.Token);
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            Assert.Equal("text/event-stream", response.Content.Headers.ContentType?.MediaType);

            await using var stream = await response.Content.ReadAsStreamAsync(requestCts.Token);
            using var reader = new StreamReader(stream);
            Assert.Equal("event: started", await reader.ReadLineAsync(requestCts.Token));
            Assert.StartsWith("data: ", await reader.ReadLineAsync(requestCts.Token));
            Assert.Equal(string.Empty, await reader.ReadLineAsync(requestCts.Token));

            TcpClient? hangingSocket = null;
            var waitAccept = System.Diagnostics.Stopwatch.StartNew();
            while (waitAccept.ElapsedMilliseconds < 5000 && hangingSocket is null)
            {
                lock (accepted)
                {
                    hangingSocket = accepted.FirstOrDefault();
                }
                if (hangingSocket is null)
                {
                    await Task.Delay(20, requestCts.Token);
                }
            }
            Assert.NotNull(hangingSocket);

            // 客户端断开：必须优雅中止扫描，且探测连接在超时前被取消关闭。
            requestCts.Cancel();
            response.Dispose();

            using var closedCts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            var buffer = new byte[512];
            var closed = false;
            try
            {
                while (true)
                {
                    var read = await hangingSocket!.GetStream().ReadAsync(buffer, closedCts.Token);
                    if (read == 0)
                    {
                        closed = true;
                        break;
                    }
                }
            }
            catch (OperationCanceledException)
            {
            }
            catch (IOException)
            {
                closed = true;
            }
            Assert.True(closed, "客户端取消后服务端探测连接应在超时前关闭");

            var followUp = await admin.GetAsync("/api/Nodes");
            Assert.Equal(HttpStatusCode.OK, followUp.StatusCode);
        }
        finally
        {
            acceptCts.Cancel();
            listener.Stop();
            lock (accepted)
            {
                foreach (var socket in accepted)
                {
                    socket.Dispose();
                }
            }
            await acceptTask;
            // 与 AgentModeTests.TestServerFixture 保持一致：宿主常驻不释放，避免销毁进程级 Quartz 共享 LoggerFactory。
        }
    }

    private static async Task<(WebApplication App, HttpClient Client)> StartKestrelHostAsync()
    {
        var dataDir = Path.Combine(Path.GetTempPath(), "lwt-nodes-sse-it", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dataDir);
        var builder = WebApplication.CreateBuilder(new WebApplicationOptions
        {
            ApplicationName = typeof(LinuxWebTool.WebHost.Program).Assembly.GetName().Name,
            ContentRootPath = AppContext.BaseDirectory,
            EnvironmentName = "Testing",
        });
        builder.WebHost.UseSetting(WebHostDefaults.ServerUrlsKey, string.Empty);
        builder.WebHost.ConfigureKestrel(options => options.Listen(IPAddress.Loopback, 0));
        builder.Configuration.AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Data:Directory"] = dataDir,
            ["Plugins:Root"] = Path.Combine(dataDir, "plugins"),
            ["Admin:UserName"] = "admin",
            ["Admin:Password"] = "integration-test-password",
            ["Swagger:Enabled"] = "false",
            ["Discovery:Enabled"] = "false",
            ["Agent:Token"] = AgentToken,
        });
        builder.AddApplicationServices();
        var app = builder.Build();
        app.UseApplicationPipeline();
        await app.StartAsync();
        var address = app.Urls.First();
        var client = new HttpClient { BaseAddress = new Uri(address) };
        return (app, client);
    }

    private static async Task<string> LoginKestrelAdminAsync(HttpClient client)
    {
        var login = await client.PostAsync("/api/Auth/Login",
            TestServerFixture.Json("{\"username\":\"admin\",\"password\":\"integration-test-password\"}"));
        Assert.Equal(HttpStatusCode.OK, login.StatusCode);
        using var doc = JsonDocument.Parse(await login.Content.ReadAsStringAsync());
        return doc.RootElement.GetProperty("token").GetString()!;
    }

    [Fact]
    public async Task Nodes_Proxy_ForwardsTransparentlySanitizesHeadersAndBlocksRecursion()
    {
        await using var agent = await FakeAgentNode.StartAsync(AgentToken);
        var admin = await TestServerFixture.CreateAdminClientAsync();
        var createdIds = new List<string>();
        try
        {
            var nodeId = await CreateNodeAsync(admin, "代理节点", agent.BaseUrl, AgentToken, createdIds);

            using var request = new HttpRequestMessage(HttpMethod.Get, $"/api/Nodes/{nodeId}/proxy/api/echo?foo=1&token=should-strip");
            request.Headers.TryAddWithoutValidation("Cookie", "sid=secret-cookie");
            request.Headers.TryAddWithoutValidation("X-Custom", "yes");
            using var resp = await admin.SendAsync(request);
            var body = await resp.Content.ReadAsStringAsync();
            Assert.Equal(HttpStatusCode.OK, resp.StatusCode);
            using var doc = JsonDocument.Parse(body);
            var root = doc.RootElement;
            Assert.Equal("/_agent/invoke/api/echo", root.GetProperty("path").GetString());
            Assert.Equal("?foo=1", root.GetProperty("query").GetString());
            Assert.Equal(AgentToken, root.GetProperty("agentToken").GetString());
            Assert.False(root.GetProperty("hasAuthorization").GetBoolean());
            Assert.False(root.GetProperty("hasCookie").GetBoolean());
            Assert.Equal("yes", root.GetProperty("custom").GetString());
            Assert.False(string.IsNullOrWhiteSpace(root.GetProperty("forwardedFor").GetString()));

            var recursive = await admin.GetAsync($"/api/Nodes/{nodeId}/proxy/_agent/ping");
            Assert.Equal(HttpStatusCode.BadRequest, recursive.StatusCode);
            var nested = await admin.GetAsync($"/api/Nodes/{nodeId}/proxy/api/Nodes/{nodeId}/proxy/api/Auth/Check");
            Assert.Equal(HttpStatusCode.BadRequest, nested.StatusCode);

            var anonymous = await TestServerFixture.CreateAnonymousClientAsync();
            var unauthorized = await anonymous.GetAsync($"/api/Nodes/{nodeId}/proxy/health");
            Assert.Equal(HttpStatusCode.Unauthorized, unauthorized.StatusCode);

            var missingNode = await admin.GetAsync($"/api/Nodes/{Guid.NewGuid():N}/proxy/health");
            Assert.Equal(HttpStatusCode.NotFound, missingNode.StatusCode);

            var wrongTokenUpdate = await admin.PutAsync($"/api/Nodes/{nodeId}", TestServerFixture.Json(
                JsonSerializer.Serialize(new { agentToken = "wrong-token" })));
            Assert.Equal(HttpStatusCode.OK, wrongTokenUpdate.StatusCode);
            var wrong = await admin.GetAsync($"/api/Nodes/{nodeId}/proxy/health");
            Assert.Equal(HttpStatusCode.Unauthorized, wrong.StatusCode);
        }
        finally
        {
            foreach (var id in createdIds)
            {
                await admin.DeleteAsync($"/api/Nodes/{id}");
            }
        }
    }

    [Fact]
    public async Task Nodes_ApiKey_CannotAccessAdminOnlyEndpoints()
    {
        var admin = await TestServerFixture.CreateAdminClientAsync();
        var createPayload = new CreateApiKeyRequest(
            Name: "Nodes Test Key",
            AllowApi: true,
            AllowMcp: false,
            AllowTerminal: false,
            AllowSchedules: false,
            AllowFiles: false,
            AllowTranscode: false,
            AllowGateway: false);
        var createJson = JsonSerializer.Serialize(createPayload, AppJsonSerializerContext.Default.CreateApiKeyRequest);
        var createResp = await admin.PostAsync("/api/ApiKeys", TestServerFixture.Json(createJson));
        Assert.Equal(HttpStatusCode.OK, createResp.StatusCode);
        using var createDoc = JsonDocument.Parse(await createResp.Content.ReadAsStringAsync());
        var keyId = createDoc.RootElement.GetProperty("id").GetString()!;
        var rawKey = createDoc.RootElement.GetProperty("rawKey").GetString()!;
        try
        {
            var apiClient = await TestServerFixture.CreateApiKeyClientAsync(rawKey);
            var resp = await apiClient.GetAsync("/api/Nodes");
            Assert.Equal(HttpStatusCode.Forbidden, resp.StatusCode);
            var streamResp = await apiClient.PostAsync("/api/Nodes/scan/stream", TestServerFixture.Json("{}"));
            Assert.Equal(HttpStatusCode.Forbidden, streamResp.StatusCode);
        }
        finally
        {
            await admin.DeleteAsync($"/api/ApiKeys/{keyId}");
        }
    }

    private static List<(string Event, string Data)> ParseSseEvents(string text)
    {
        var result = new List<(string Event, string Data)>();
        foreach (var block in text.Split("\n\n", StringSplitOptions.RemoveEmptyEntries))
        {
            string? eventName = null;
            string? data = null;
            foreach (var line in block.Split('\n'))
            {
                var trimmed = line.TrimEnd('\r');
                if (trimmed.StartsWith("event: ", StringComparison.Ordinal))
                {
                    eventName = trimmed["event: ".Length..];
                }
                else if (trimmed.StartsWith("data: ", StringComparison.Ordinal))
                {
                    data = trimmed["data: ".Length..];
                }
            }
            if (eventName is not null && data is not null)
            {
                result.Add((eventName, data));
            }
        }
        return result;
    }

    private static async Task<string> CreateNodeAsync(
        HttpClient admin,
        string name,
        string endpoint,
        string? token,
        List<string> createdIds,
        string? nodeId = null)
    {
        var body = JsonSerializer.Serialize(new { name, endpoint, agentToken = token, nodeId });
        var resp = await admin.PostAsync("/api/Nodes", TestServerFixture.Json(body));
        var text = await resp.Content.ReadAsStringAsync();
        Assert.Equal(HttpStatusCode.OK, resp.StatusCode);
        using var doc = JsonDocument.Parse(text);
        var id = doc.RootElement.GetProperty("id").GetString()!;
        createdIds.Add(id);
        return id;
    }

    private static int ReserveFreePort()
    {
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        listener.Stop();
        return port;
    }

    private sealed class FakeAgentNode : IAsyncDisposable
    {
        private readonly WebApplication _app;

        private FakeAgentNode(WebApplication app, int port, string nodeId)
        {
            _app = app;
            Port = port;
            NodeId = nodeId;
        }

        public int Port { get; }
        public string BaseUrl => $"http://127.0.0.1:{Port}";
        public string NodeId { get; }

        public static async Task<FakeAgentNode> StartAsync(string expectedToken)
        {
            var nodeId = "fake" + Guid.NewGuid().ToString("N")[..10];
            var builder = WebApplication.CreateBuilder(new WebApplicationOptions
            {
                ApplicationName = typeof(FakeAgentNode).Assembly.GetName().Name,
                ContentRootPath = AppContext.BaseDirectory,
                EnvironmentName = "Testing",
            });
            builder.WebHost.UseSetting(WebHostDefaults.ServerUrlsKey, string.Empty);
            builder.WebHost.ConfigureKestrel(options => options.Listen(IPAddress.Loopback, 0));
            builder.Logging.ClearProviders();

            var app = builder.Build();
            app.MapGet("/_agent/ping", () => Results.Json(new
            {
                nodeId,
                hostname = "fake-agent",
                version = "9.9.9",
                osArch = "X64",
                mode = "agent",
                protocol = "lwt-agent-v1",
                agentInvokeEnabled = true,
            }));

            app.Map("/_agent/invoke/{**targetPath}", async (string? targetPath, HttpContext context) =>
            {
                var token = context.Request.Headers["X-LWT-Agent-Token"].ToString();
                if (!string.Equals(token, expectedToken, StringComparison.Ordinal))
                {
                    context.Response.StatusCode = StatusCodes.Status401Unauthorized;
                    await context.Response.WriteAsJsonAsync(new { message = "invalid token" });
                    return;
                }

                context.Response.StatusCode = StatusCodes.Status200OK;
                context.Response.ContentType = "application/json; charset=utf-8";
                await context.Response.WriteAsJsonAsync(new
                {
                    ok = true,
                    targetPath = targetPath ?? string.Empty,
                    path = context.Request.Path.Value ?? string.Empty,
                    query = context.Request.QueryString.Value ?? string.Empty,
                    agentToken = token,
                    hasAuthorization = context.Request.Headers.ContainsKey("Authorization"),
                    hasCookie = context.Request.Headers.ContainsKey("Cookie"),
                    custom = context.Request.Headers["X-Custom"].ToString(),
                    forwardedFor = context.Request.Headers["X-Forwarded-For"].ToString(),
                });
            });

            try
            {
                await app.StartAsync();
            }
            catch
            {
                await app.DisposeAsync();
                throw;
            }

            var address = app.Urls.FirstOrDefault()
                ?? throw new InvalidOperationException("假节点启动后未报告监听地址");
            return new FakeAgentNode(app, new Uri(address).Port, nodeId);
        }

        public async ValueTask DisposeAsync()
        {
            try
            {
                await _app.StopAsync();
            }
            catch
            {
                // 忽略停机异常。
            }
            await _app.DisposeAsync();
        }
    }
}
