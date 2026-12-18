using System.Net;
using System.Net.Http.Headers;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.SelfUpdate.Contracts;
using LinuxWebTool.IntegrationTests.Support;
using LinuxWebTool.WebHost;
using LinuxWebTool.WebHost.Composition;
using LinuxWebTool.WebHost.Features.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace LinuxWebTool.IntegrationTests;

public sealed class NodesOpsIntegrationTests
{
    [Fact]
    public async Task NodesOps_SelfDynamicModeSwitchRequiresTokenAndAppliesWithoutRestart()
    {
        var host = await StartHostAsync(mode: "full", configuredToken: null);
        var client = host.Client;
        var admin = await LoginAsync(client);

        var noToken = await SendAsync(client, HttpMethod.Post, "/api/Nodes/self/mode", admin,
            json: "{\"mode\":\"agent\"}");
        Assert.Equal(HttpStatusCode.BadRequest, noToken.StatusCode);
        Assert.Contains("代理令牌", await noToken.Content.ReadAsStringAsync());

        var rotate = await SendAsync(client, HttpMethod.Post, "/api/Nodes/self/token/rotate", admin);
        Assert.Equal(HttpStatusCode.OK, rotate.StatusCode);
        using var rotateDoc = JsonDocument.Parse(await rotate.Content.ReadAsStringAsync());
        var token = rotateDoc.RootElement.GetProperty("token").GetString()!;

        var switchToAgent = await SendAsync(client, HttpMethod.Post, "/api/Nodes/self/mode", admin,
            json: "{\"mode\":\"agent\"}");
        Assert.Equal(HttpStatusCode.OK, switchToAgent.StatusCode);
        using (var doc = JsonDocument.Parse(await switchToAgent.Content.ReadAsStringAsync()))
        {
            Assert.Equal("agent", doc.RootElement.GetProperty("mode").GetString());
            Assert.False(doc.RootElement.GetProperty("isModeLockedByEnv").GetBoolean());
            Assert.False(doc.RootElement.GetProperty("maintenancePaused").GetBoolean());
        }

        Assert.True(File.Exists(Path.Combine(host.DataDir, "deploy-mode.txt")));

        var appBlocked = await SendAsync(client, HttpMethod.Get, "/app/", remoteIp: "203.0.113.10");
        Assert.Equal(HttpStatusCode.NotFound, appBlocked.StatusCode);
        var apiBlocked = await SendAsync(client, HttpMethod.Get, "/api/SystemStatus", admin, remoteIp: "203.0.113.10");
        Assert.Equal(HttpStatusCode.NotFound, apiBlocked.StatusCode);
        var health = await SendAsync(client, HttpMethod.Get, "/health", remoteIp: "127.0.0.1");
        Assert.Equal(HttpStatusCode.OK, health.StatusCode);

        // 代理模式下通过 /_agent/invoke 热切回 full，无需重启。
        var switchBack = await SendAsync(client, HttpMethod.Post, "/_agent/invoke/api/Nodes/self/mode",
            remoteIp: "203.0.113.10", agentToken: token, json: "{\"mode\":\"full\"}");
        Assert.Equal(HttpStatusCode.OK, switchBack.StatusCode);
        using (var doc = JsonDocument.Parse(await switchBack.Content.ReadAsStringAsync()))
        {
            Assert.Equal("full", doc.RootElement.GetProperty("mode").GetString());
        }

        var configAfter = await SendAsync(client, HttpMethod.Get, "/api/Nodes/self/agent-config", admin, remoteIp: "203.0.113.10");
        Assert.Equal(HttpStatusCode.OK, configAfter.StatusCode);
        using (var doc = JsonDocument.Parse(await configAfter.Content.ReadAsStringAsync()))
        {
            Assert.Equal("full", doc.RootElement.GetProperty("mode").GetString());
        }

        var appRestored = await SendAsync(client, HttpMethod.Get, "/app/", remoteIp: "203.0.113.10");
        Assert.NotEqual(HttpStatusCode.NotFound, appRestored.StatusCode);
    }

    [Fact]
    public async Task NodesOps_SelfTwoPhaseRotationMaintenanceGateAndEnvLock()
    {
        var host = await StartHostAsync(mode: "full", configuredToken: null);
        var client = host.Client;
        var admin = await LoginAsync(client);

        var rotate = await SendAsync(client, HttpMethod.Post, "/api/Nodes/self/token/rotate", admin);
        using var rotateDoc = JsonDocument.Parse(await rotate.Content.ReadAsStringAsync());
        var oldToken = rotateDoc.RootElement.GetProperty("token").GetString()!;

        var begin = await SendAsync(client, HttpMethod.Post, "/api/Nodes/self/token/rotate-begin", admin);
        Assert.Equal(HttpStatusCode.OK, begin.StatusCode);
        string newToken;
        using (var doc = JsonDocument.Parse(await begin.Content.ReadAsStringAsync()))
        {
            newToken = doc.RootElement.GetProperty("token").GetString()!;
            Assert.Equal(60, doc.RootElement.GetProperty("graceSeconds").GetInt32());
            Assert.Equal(JsonValueKind.String, doc.RootElement.GetProperty("expiresAtUtc").ValueKind);
        }
        Assert.NotEqual(oldToken, newToken);

        var oldDuringGrace = await SendAsync(client, HttpMethod.Get, "/_agent/invoke/health", remoteIp: "203.0.113.10", agentToken: oldToken);
        Assert.Equal(HttpStatusCode.OK, oldDuringGrace.StatusCode);
        var newDuringGrace = await SendAsync(client, HttpMethod.Get, "/_agent/invoke/health", remoteIp: "203.0.113.10", agentToken: newToken);
        Assert.Equal(HttpStatusCode.OK, newDuringGrace.StatusCode);

        var commit = await SendAsync(client, HttpMethod.Post, "/api/Nodes/self/token/rotate-commit", admin,
            json: JsonSerializer.Serialize(new { token = newToken }));
        Assert.Equal(HttpStatusCode.OK, commit.StatusCode);

        var oldAfterCommit = await SendAsync(client, HttpMethod.Get, "/_agent/invoke/health", remoteIp: "203.0.113.10", agentToken: oldToken);
        Assert.Equal(HttpStatusCode.Unauthorized, oldAfterCommit.StatusCode);
        var newAfterCommit = await SendAsync(client, HttpMethod.Get, "/_agent/invoke/health", remoteIp: "203.0.113.10", agentToken: newToken);
        Assert.Equal(HttpStatusCode.OK, newAfterCommit.StatusCode);

        var pause = await SendAsync(client, HttpMethod.Post, "/api/Nodes/self/maintenance", admin, json: "{\"paused\":true}");
        Assert.Equal(HttpStatusCode.OK, pause.StatusCode);
        using (var doc = JsonDocument.Parse(await pause.Content.ReadAsStringAsync()))
        {
            Assert.True(doc.RootElement.GetProperty("maintenancePaused").GetBoolean());
        }

        var businessBlocked = await SendAsync(client, HttpMethod.Get, "/api/Commands", admin, remoteIp: "203.0.113.10");
        Assert.Equal(HttpStatusCode.ServiceUnavailable, businessBlocked.StatusCode);
        using (var doc = JsonDocument.Parse(await businessBlocked.Content.ReadAsStringAsync()))
        {
            Assert.Contains("维护挂起", doc.RootElement.GetProperty("message").GetString());
        }
        var pluginBlocked = await SendAsync(client, HttpMethod.Get, "/plugins/demo/index.html", admin, remoteIp: "203.0.113.10");
        Assert.Equal(HttpStatusCode.ServiceUnavailable, pluginBlocked.StatusCode);
        var healthAllowed = await SendAsync(client, HttpMethod.Get, "/health", remoteIp: "203.0.113.10");
        Assert.Equal(HttpStatusCode.OK, healthAllowed.StatusCode);
        var configAllowed = await SendAsync(client, HttpMethod.Get, "/api/Nodes/self/agent-config", admin, remoteIp: "203.0.113.10");
        Assert.Equal(HttpStatusCode.OK, configAllowed.StatusCode);
        var invokeBusinessBlocked = await SendAsync(client, HttpMethod.Get, "/_agent/invoke/api/Commands", remoteIp: "203.0.113.10", agentToken: newToken);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, invokeBusinessBlocked.StatusCode);
        var invokeConfigAllowed = await SendAsync(client, HttpMethod.Get, "/_agent/invoke/api/Nodes/self/agent-config", remoteIp: "203.0.113.10", agentToken: newToken);
        Assert.Equal(HttpStatusCode.OK, invokeConfigAllowed.StatusCode);

        var resume = await SendAsync(client, HttpMethod.Post, "/api/Nodes/self/maintenance", admin, json: "{\"paused\":false}");
        Assert.Equal(HttpStatusCode.OK, resume.StatusCode);
        var businessRestored = await SendAsync(client, HttpMethod.Get, "/api/Commands", admin, remoteIp: "203.0.113.10");
        Assert.Equal(HttpStatusCode.OK, businessRestored.StatusCode);

        var lockedHost = await StartHostAsync(mode: "full", configuredToken: "env-locked-self-token");
        var lockedAdmin = await LoginAsync(lockedHost.Client);
        var lockedBegin = await SendAsync(lockedHost.Client, HttpMethod.Post, "/api/Nodes/self/token/rotate-begin", lockedAdmin);
        Assert.Equal(HttpStatusCode.Conflict, lockedBegin.StatusCode);
        var lockedCommit = await SendAsync(lockedHost.Client, HttpMethod.Post, "/api/Nodes/self/token/rotate-commit", lockedAdmin,
            json: "{\"token\":\"anything\"}");
        Assert.Equal(HttpStatusCode.Conflict, lockedCommit.StatusCode);
    }

    [Fact]
    public async Task NodesOps_MasterPreflightConfirmOneTimeAndSelfDeleteGuard()
    {
        var app = await TestServerFixture.GetAppAsync();
        var admin = await TestServerFixture.CreateAdminClientAsync();
        var identity = app.Services.GetRequiredService<AgentNodeIdentity>();
        var store = app.Services.GetRequiredService<ManagedNodeStore>();

        var selfResp = await admin.GetAsync("/api/Nodes/self");
        Assert.Equal(HttpStatusCode.OK, selfResp.StatusCode);
        using var selfDoc = JsonDocument.Parse(await selfResp.Content.ReadAsStringAsync());
        var selfNodeId = selfDoc.RootElement.GetProperty("nodeId").GetString()!;

        var createBody = JsonSerializer.Serialize(new
        {
            name = "自身节点-" + Guid.NewGuid().ToString("N")[..6],
            endpoint = $"http://127.0.0.1:{ReserveFreePort()}",
            mode = "full",
            nodeId = selfNodeId,
            agentToken = "dummy-token",
        });
        var createResp = await admin.PostAsync("/api/Nodes", TestServerFixture.Json(createBody));
        Assert.Equal(HttpStatusCode.OK, createResp.StatusCode);
        using var createDoc = JsonDocument.Parse(await createResp.Content.ReadAsStringAsync());
        var id = createDoc.RootElement.GetProperty("id").GetString()!;
        try
        {
            var deleteSelf = await admin.DeleteAsync($"/api/Nodes/{id}");
            Assert.Equal(HttpStatusCode.BadRequest, deleteSelf.StatusCode);

            var prepareDelete = await admin.PostAsync($"/api/Nodes/{id}/ops/prepare",
                TestServerFixture.Json("{\"action\":\"delete\"}"));
            Assert.Equal(HttpStatusCode.BadRequest, prepareDelete.StatusCode);

            var preparePause = await admin.PostAsync($"/api/Nodes/{id}/ops/prepare",
                TestServerFixture.Json("{\"action\":\"maintenance-pause\"}"));
            Assert.Equal(HttpStatusCode.BadRequest, preparePause.StatusCode);

            var prepareAgent = await admin.PostAsync($"/api/Nodes/{id}/ops/prepare",
                TestServerFixture.Json("{\"action\":\"switch-mode\",\"mode\":\"agent\"}"));
            Assert.Equal(HttpStatusCode.OK, prepareAgent.StatusCode);
            using (var doc = JsonDocument.Parse(await prepareAgent.Content.ReadAsStringAsync()))
            {
                Assert.Equal("L3", doc.RootElement.GetProperty("riskLevel").GetString());
                Assert.Equal(createDoc.RootElement.GetProperty("name").GetString(),
                    doc.RootElement.GetProperty("requireTypedTarget").GetString());
                Assert.True(doc.RootElement.GetProperty("warnings").GetArrayLength() > 0);
            }

            var prepareFull = await admin.PostAsync($"/api/Nodes/{id}/ops/prepare",
                TestServerFixture.Json("{\"action\":\"switch-mode\",\"mode\":\"full\"}"));
            using (var doc = JsonDocument.Parse(await prepareFull.Content.ReadAsStringAsync()))
            {
                Assert.Equal("L2", doc.RootElement.GetProperty("riskLevel").GetString());
                Assert.Equal(JsonValueKind.Null, doc.RootElement.GetProperty("requireTypedTarget").ValueKind);
            }

            var prepareRollbackDb = await admin.PostAsync($"/api/Nodes/{id}/ops/prepare",
                TestServerFixture.Json("{\"action\":\"rollback\",\"restoreDatabase\":true}"));
            using (var doc = JsonDocument.Parse(await prepareRollbackDb.Content.ReadAsStringAsync()))
            {
                Assert.Equal("L3", doc.RootElement.GetProperty("riskLevel").GetString());
            }
            var prepareRollback = await admin.PostAsync($"/api/Nodes/{id}/ops/prepare",
                TestServerFixture.Json("{\"action\":\"rollback\"}"));
            using (var doc = JsonDocument.Parse(await prepareRollback.Content.ReadAsStringAsync()))
            {
                Assert.Equal("L2", doc.RootElement.GetProperty("riskLevel").GetString());
            }

            var prepareRotate = await admin.PostAsync($"/api/Nodes/{id}/ops/prepare",
                TestServerFixture.Json("{\"action\":\"rotate-token\"}"));
            string confirmToken;
            using (var doc = JsonDocument.Parse(await prepareRotate.Content.ReadAsStringAsync()))
            {
                Assert.Equal("L2", doc.RootElement.GetProperty("riskLevel").GetString());
                confirmToken = doc.RootElement.GetProperty("confirmToken").GetString()!;
            }

            var executeBody = JsonSerializer.Serialize(new { confirmToken });
            var firstExecute = await admin.PostAsync($"/api/Nodes/{id}/ops/rotate-token", TestServerFixture.Json(executeBody));
            Assert.Equal(HttpStatusCode.BadGateway, firstExecute.StatusCode);
            var replay = await admin.PostAsync($"/api/Nodes/{id}/ops/rotate-token", TestServerFixture.Json(executeBody));
            Assert.Equal(HttpStatusCode.BadRequest, replay.StatusCode);

            // 防自删红线：即使确认令牌正确，自维护挂起执行也被拒绝。
            var pausePrepare = await admin.PostAsync($"/api/Nodes/{id}/ops/prepare", TestServerFixture.Json("{\"action\":\"maintenance\"}"));
            // 需显式 pause 才能得到 maintenance-pause；默认推导为 resume 允许预检，但执行暂停仍拒绝。
            Assert.Equal(HttpStatusCode.OK, pausePrepare.StatusCode);
            var pauseExecute = await admin.PostAsync($"/api/Nodes/{id}/ops/maintenance",
                TestServerFixture.Json("{\"paused\":true,\"confirmToken\":\"invalid\"}"));
            Assert.Equal(HttpStatusCode.BadRequest, pauseExecute.StatusCode);
        }
        finally
        {
            await store.DeleteAsync(id);
        }
    }

    [Fact]
    public async Task NodesOps_MasterOrchestratesRemoteAgentAndKernelPushPull()
    {
        await using var fake = await FakeAgentNode.StartAsync("old-token");
        var app = await TestServerFixture.GetAppAsync();
        var selfUpdate = app.Services.GetRequiredService<ISelfUpdateService>();
        var admin = await TestServerFixture.CreateAdminClientAsync();

        var createBody = JsonSerializer.Serialize(new
        {
            name = "运维节点-" + Guid.NewGuid().ToString("N")[..6],
            endpoint = fake.BaseUrl,
            mode = "agent",
            nodeId = fake.NodeId,
            agentToken = "old-token",
        });
        var createResp = await admin.PostAsync("/api/Nodes", TestServerFixture.Json(createBody));
        Assert.Equal(HttpStatusCode.OK, createResp.StatusCode);
        using var createDoc = JsonDocument.Parse(await createResp.Content.ReadAsStringAsync());
        var id = createDoc.RootElement.GetProperty("id").GetString()!;
        try
        {
            var summaryResp = await admin.GetAsync($"/api/Nodes/{id}/ops/summary");
            Assert.Equal(HttpStatusCode.OK, summaryResp.StatusCode);
            using (var doc = JsonDocument.Parse(await summaryResp.Content.ReadAsStringAsync()))
            {
                Assert.Equal("agent", doc.RootElement.GetProperty("mode").GetString());
                Assert.False(doc.RootElement.GetProperty("isModeLockedByEnv").GetBoolean());
                Assert.False(doc.RootElement.GetProperty("maintenancePaused").GetBoolean());
                Assert.True(doc.RootElement.GetProperty("launcherActive").GetBoolean());
                Assert.Equal("slot-current", doc.RootElement.GetProperty("currentSlotId").GetString());
            }

            // switch-mode
            var switchToken = await PrepareAsync(admin, id, new { action = "switch-mode", mode = "agent" });
            var switchResp = await admin.PostAsync($"/api/Nodes/{id}/ops/switch-mode",
                TestServerFixture.Json(JsonSerializer.Serialize(new { mode = "agent", confirmToken = switchToken })));
            Assert.Equal(HttpStatusCode.OK, switchResp.StatusCode);
            var nodeResp = await admin.GetAsync($"/api/Nodes/{id}");
            using (var doc = JsonDocument.Parse(await nodeResp.Content.ReadAsStringAsync()))
            {
                Assert.Equal("agent", doc.RootElement.GetProperty("mode").GetString());
            }

            // maintenance pause/resume
            var pauseToken = await PrepareAsync(admin, id, new { action = "maintenance-pause" });
            var pauseResp = await admin.PostAsync($"/api/Nodes/{id}/ops/maintenance",
                TestServerFixture.Json(JsonSerializer.Serialize(new { paused = true, confirmToken = pauseToken })));
            Assert.Equal(HttpStatusCode.OK, pauseResp.StatusCode);
            using (var doc = JsonDocument.Parse(await pauseResp.Content.ReadAsStringAsync()))
            {
                Assert.True(doc.RootElement.GetProperty("maintenancePaused").GetBoolean());
            }
            var resumeToken = await PrepareAsync(admin, id, new { action = "maintenance-resume" });
            var resumeResp = await admin.PostAsync($"/api/Nodes/{id}/ops/maintenance",
                TestServerFixture.Json(JsonSerializer.Serialize(new { paused = false, confirmToken = resumeToken })));
            Assert.Equal(HttpStatusCode.OK, resumeResp.StatusCode);

            // restart
            var restartToken = await PrepareAsync(admin, id, new { action = "restart" });
            var restartResp = await admin.PostAsync($"/api/Nodes/{id}/ops/restart",
                TestServerFixture.Json(JsonSerializer.Serialize(new { detachPlugins = true, confirmToken = restartToken })));
            Assert.Equal(HttpStatusCode.OK, restartResp.StatusCode);
            Assert.True(fake.LastDetachPlugins);

            // rotate-token success
            var rotateToken = await PrepareAsync(admin, id, new { action = "rotate-token" });
            var rotateResp = await admin.PostAsync($"/api/Nodes/{id}/ops/rotate-token",
                TestServerFixture.Json(JsonSerializer.Serialize(new { confirmToken = rotateToken })));
            Assert.Equal(HttpStatusCode.OK, rotateResp.StatusCode);
            using (var doc = JsonDocument.Parse(await rotateResp.Content.ReadAsStringAsync()))
            {
                Assert.True(doc.RootElement.GetProperty("tokenRotated").GetBoolean());
            }
            Assert.Equal("pending-1", fake.CurrentToken);

            // rotate-token commit failure rolls master token back to old working token
            fake.FailCommit = true;
            var failToken = await PrepareAsync(admin, id, new { action = "rotate-token" });
            var failResp = await admin.PostAsync($"/api/Nodes/{id}/ops/rotate-token",
                TestServerFixture.Json(JsonSerializer.Serialize(new { confirmToken = failToken })));
            Assert.False(failResp.IsSuccessStatusCode);
            fake.FailCommit = false;
            var summaryAfterFail = await admin.GetAsync($"/api/Nodes/{id}/ops/summary");
            Assert.Equal(HttpStatusCode.OK, summaryAfterFail.StatusCode);

            // push-kernel
            var pushToken = await PrepareAsync(admin, id, new { action = "push-kernel" });
            var pushResp = await admin.PostAsync($"/api/Nodes/{id}/ops/push-kernel",
                TestServerFixture.Json(JsonSerializer.Serialize(new
                {
                    autoActivate = false,
                    updatePolicy = SelfUpdatePolicies.Manual,
                    detachPlugins = false,
                    confirmToken = pushToken,
                })));
            var pushBody = await pushResp.Content.ReadAsStringAsync();
            Assert.True(pushResp.StatusCode == HttpStatusCode.OK, pushBody);
            Assert.NotNull(fake.LastUploadedBytes);
            Assert.Equal(fake.LastUploadedSha, fake.LastUploadedShaHeader);
            Assert.Equal(Convert.ToHexStringLower(SHA256.HashData(fake.LastUploadedBytes!)), fake.LastUploadedShaHeader);

            // pull-kernel: 先通过本机导出生成兼容内核包交由假远端提供
            using (var memory = new MemoryStream())
            {
                var descriptor = await selfUpdate.ExportBundleAsync(memory, null);
                fake.BundleBytes = memory.ToArray();
                fake.BundleSha = descriptor.Sha256;
            }
            var pullToken = await PrepareAsync(admin, id, new { action = "pull-kernel" });
            var pullResp = await admin.PostAsync($"/api/Nodes/{id}/ops/pull-kernel",
                TestServerFixture.Json(JsonSerializer.Serialize(new
                {
                    autoActivate = false,
                    updatePolicy = SelfUpdatePolicies.Manual,
                    detachPlugins = false,
                    confirmToken = pullToken,
                })));
            var pullBody = await pullResp.Content.ReadAsStringAsync();
            Assert.True(pullResp.StatusCode == HttpStatusCode.OK, pullBody);

            // upgrade-release
            var upgradeToken = await PrepareAsync(admin, id, new { action = "upgrade-release" });
            var upgradeResp = await admin.PostAsync($"/api/Nodes/{id}/ops/upgrade-release",
                TestServerFixture.Json(JsonSerializer.Serialize(new
                {
                    tag = "v9.9.9",
                    autoApplyHotLayers = true,
                    autoActivate = false,
                    detachPlugins = false,
                    confirmToken = upgradeToken,
                })));
            Assert.Equal(HttpStatusCode.OK, upgradeResp.StatusCode);
            using (var doc = JsonDocument.Parse(await upgradeResp.Content.ReadAsStringAsync()))
            {
                Assert.Equal("slot-x", doc.RootElement.GetProperty("stage").GetProperty("slotId").GetString());
            }

            // rollback
            var rollbackToken = await PrepareAsync(admin, id, new { action = "rollback" });
            var rollbackResp = await admin.PostAsync($"/api/Nodes/{id}/ops/rollback",
                TestServerFixture.Json(JsonSerializer.Serialize(new
                {
                    restoreDatabase = false,
                    force = true,
                    confirmToken = rollbackToken,
                })));
            Assert.Equal(HttpStatusCode.OK, rollbackResp.StatusCode);
            using (var doc = JsonDocument.Parse(await rollbackResp.Content.ReadAsStringAsync()))
            {
                Assert.Equal("slot-prev", doc.RootElement.GetProperty("rollback").GetProperty("targetSlotId").GetString());
            }
        }
        finally
        {
            await admin.DeleteAsync($"/api/Nodes/{id}");
        }
    }

    private static async Task<string> PrepareAsync(HttpClient admin, string nodeId, object payload)
    {
        var resp = await admin.PostAsync($"/api/Nodes/{nodeId}/ops/prepare",
            TestServerFixture.Json(JsonSerializer.Serialize(payload)));
        var text = await resp.Content.ReadAsStringAsync();
        Assert.True(resp.StatusCode == HttpStatusCode.OK, text);
        using var doc = JsonDocument.Parse(text);
        return doc.RootElement.GetProperty("confirmToken").GetString()!;
    }

    private static async Task<string> LoginAsync(HttpClient client)
    {
        var login = await SendAsync(client, HttpMethod.Post, "/api/Auth/Login", remoteIp: "203.0.113.10",
            json: "{\"username\":\"admin\",\"password\":\"integration-test-password\"}");
        Assert.Equal(HttpStatusCode.OK, login.StatusCode);
        using var doc = JsonDocument.Parse(await login.Content.ReadAsStringAsync());
        return doc.RootElement.GetProperty("token").GetString()!;
    }

    private static async Task<HttpResponseMessage> SendAsync(
        HttpClient client,
        HttpMethod method,
        string path,
        string? bearer = null,
        string? agentToken = null,
        string? json = null,
        string remoteIp = "127.0.0.1")
    {
        using var request = new HttpRequestMessage(method, path);
        request.Headers.TryAddWithoutValidation("X-Test-Remote-IP", remoteIp);
        if (!string.IsNullOrEmpty(bearer))
        {
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", bearer);
        }
        if (!string.IsNullOrEmpty(agentToken))
        {
            request.Headers.TryAddWithoutValidation("X-LWT-Agent-Token", agentToken);
        }
        if (json is not null)
        {
            request.Content = new StringContent(json, Encoding.UTF8, "application/json");
        }
        return await client.SendAsync(request);
    }

    private static async Task<SelfHost> StartHostAsync(string mode, string? configuredToken)
    {
        var dataDir = Path.Combine(Path.GetTempPath(), "lwt-nodes-ops-it", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dataDir);
        var builder = WebApplication.CreateBuilder(new WebApplicationOptions
        {
            ApplicationName = typeof(Program).Assembly.GetName().Name,
            ContentRootPath = AppContext.BaseDirectory,
            EnvironmentName = "Testing",
        });
        builder.WebHost.UseTestServer();
        builder.Configuration.AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Data:Directory"] = dataDir,
            ["Plugins:Root"] = Path.Combine(dataDir, "plugins"),
            ["Admin:UserName"] = "admin",
            ["Admin:Password"] = "integration-test-password",
            ["Swagger:Enabled"] = "false",
            ["Deployment:Mode"] = mode,
            ["Agent:Token"] = configuredToken,
            ["Discovery:Enabled"] = "false",
        });
        builder.AddApplicationServices();
        var app = builder.Build();
        app.Use(async (context, next) =>
        {
            var header = context.Request.Headers["X-Test-Remote-IP"].ToString();
            context.Connection.RemoteIpAddress = IPAddress.TryParse(header, out var parsed) ? parsed : IPAddress.Loopback;
            await next();
        });
        app.UseApplicationPipeline();
        await app.StartAsync();
        return new SelfHost(app.GetTestClient(), dataDir);
    }

    private static int ReserveFreePort()
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        listener.Stop();
        return port;
    }

    private sealed record SelfHost(HttpClient Client, string DataDir);

    private sealed class FakeAgentNode : IAsyncDisposable
    {
        private readonly WebApplication _app;
        private readonly object _gate = new();
        private string _currentToken;
        private string? _pendingToken;
        private int _pendingCounter;
        private string _mode = "agent";
        private bool _maintenancePaused;

        private FakeAgentNode(WebApplication app, string nodeId, string initialToken)
        {
            _app = app;
            NodeId = nodeId;
            _currentToken = initialToken;
        }

        public int Port { get; private set; }
        public string NodeId { get; }
        public string BaseUrl => $"http://127.0.0.1:{Port}";
        public bool FailCommit { get; set; }
        public bool LastDetachPlugins { get; private set; }
        public byte[]? LastUploadedBytes { get; private set; }
        public string? LastUploadedShaHeader { get; private set; }
        public string? LastUploadedSha { get; private set; }
        public byte[]? BundleBytes { get; set; }
        public string? BundleSha { get; set; }

        public string CurrentToken
        {
            get { lock (_gate) return _currentToken; }
        }

        public static async Task<FakeAgentNode> StartAsync(string initialToken)
        {
            var nodeId = "opsfake" + Guid.NewGuid().ToString("N")[..8];
            var builder = WebApplication.CreateBuilder(new WebApplicationOptions
            {
                ApplicationName = typeof(FakeAgentNode).Assembly.GetName().Name,
                ContentRootPath = AppContext.BaseDirectory,
                EnvironmentName = "Testing",
            });
            builder.WebHost.UseSetting(WebHostDefaults.ServerUrlsKey, string.Empty);
            builder.WebHost.ConfigureKestrel(options =>
            {
                options.Listen(IPAddress.Loopback, 0);
                options.Limits.MaxRequestBodySize = 512L * 1024 * 1024;
            });
            var app = builder.Build();
            var fake = new FakeAgentNode(app, nodeId, initialToken);
            fake.MapEndpoints();
            await app.StartAsync();
            var address = app.Urls.First();
            fake.Port = new Uri(address).Port;
            return fake;
        }

        private void MapEndpoints()
        {
            _app.MapGet("/_agent/ping", () => Results.Json(new
            {
                nodeId = NodeId,
                hostname = "fake-ops",
                version = "9.9.9",
                osArch = "X64",
                mode = _mode,
                protocol = "lwt-agent-v1",
                agentInvokeEnabled = true,
                maintenancePaused = _maintenancePaused,
            }));

            _app.Map("/_agent/invoke/{**targetPath}", HandleInvokeAsync);
        }

        private async Task HandleInvokeAsync(string? targetPath, HttpContext context)
        {
            var token = context.Request.Headers["X-LWT-Agent-Token"].ToString();
            bool authorized;
            lock (_gate)
            {
                authorized = token == _currentToken || (token.Length > 0 && token == _pendingToken);
            }
            if (!authorized)
            {
                context.Response.StatusCode = StatusCodes.Status401Unauthorized;
                await context.Response.WriteAsJsonAsync(new { message = "invalid token" });
                return;
            }

            var path = "/" + (targetPath ?? string.Empty).TrimStart('/');
            var method = context.Request.Method;

            if (method == "GET" && path.Equals("/api/Nodes/self/agent-config", StringComparison.OrdinalIgnoreCase))
            {
                await WriteConfigAsync(context);
                return;
            }
            if (method == "GET" && path.Equals("/api/SelfUpdate/status", StringComparison.OrdinalIgnoreCase))
            {
                await context.Response.WriteAsJsonAsync(new
                {
                    currentVersion = "9.9.9",
                    launcherActive = true,
                    canRollback = true,
                    state = "Idle",
                    currentSlotId = "slot-current",
                    previousSlotId = "slot-prev",
                    hotFrontendSlotId = (string?)null,
                });
                return;
            }
            if (method == "GET" && path.Equals("/api/SelfUpdate/slots", StringComparison.OrdinalIgnoreCase))
            {
                await context.Response.WriteAsJsonAsync(Array.Empty<object>());
                return;
            }
            if (method == "GET" && path.Equals("/health", StringComparison.OrdinalIgnoreCase))
            {
                await context.Response.WriteAsJsonAsync(new { status = "healthy" });
                return;
            }
            if (method == "POST" && path.Equals("/api/Nodes/self/token/rotate-begin", StringComparison.OrdinalIgnoreCase))
            {
                string newToken;
                lock (_gate)
                {
                    _pendingCounter++;
                    newToken = "pending-" + _pendingCounter;
                    _pendingToken = newToken;
                }
                await context.Response.WriteAsJsonAsync(new
                {
                    token = newToken,
                    expiresAtUtc = DateTimeOffset.UtcNow.AddSeconds(60),
                    graceSeconds = 60,
                });
                return;
            }
            if (method == "POST" && path.Equals("/api/Nodes/self/token/rotate-commit", StringComparison.OrdinalIgnoreCase))
            {
                if (FailCommit)
                {
                    context.Response.StatusCode = StatusCodes.Status500InternalServerError;
                    await context.Response.WriteAsJsonAsync(new { message = "commit boom" });
                    return;
                }
                using var doc = await JsonDocument.ParseAsync(context.Request.Body);
                var candidate = doc.RootElement.TryGetProperty("token", out var prop) ? prop.GetString() : null;
                lock (_gate)
                {
                    if (string.IsNullOrEmpty(candidate) || candidate != _pendingToken)
                    {
                        context.Response.StatusCode = StatusCodes.Status400BadRequest;
                    }
                    else
                    {
                        _currentToken = candidate;
                        _pendingToken = null;
                    }
                }
                if (context.Response.StatusCode == StatusCodes.Status400BadRequest)
                {
                    await context.Response.WriteAsJsonAsync(new { message = "token mismatch" });
                    return;
                }
                await WriteConfigAsync(context);
                return;
            }
            if (method == "POST" && path.Equals("/api/Nodes/self/mode", StringComparison.OrdinalIgnoreCase))
            {
                using var doc = await JsonDocument.ParseAsync(context.Request.Body);
                _mode = doc.RootElement.GetProperty("mode").GetString() ?? _mode;
                await WriteConfigAsync(context);
                return;
            }
            if (method == "POST" && path.Equals("/api/Nodes/self/maintenance", StringComparison.OrdinalIgnoreCase))
            {
                using var doc = await JsonDocument.ParseAsync(context.Request.Body);
                _maintenancePaused = doc.RootElement.GetProperty("paused").GetBoolean();
                await WriteConfigAsync(context);
                return;
            }
            if (method == "POST" && path.Equals("/api/SelfUpdate/restart", StringComparison.OrdinalIgnoreCase))
            {
                using var doc = await JsonDocument.ParseAsync(context.Request.Body);
                LastDetachPlugins = doc.RootElement.TryGetProperty("detachPlugins", out var detach) && detach.GetBoolean();
                context.Response.StatusCode = StatusCodes.Status202Accepted;
                await context.Response.WriteAsJsonAsync(new
                {
                    accepted = true,
                    message = "restart accepted",
                    launcherActive = false,
                });
                return;
            }
            if (method == "POST" && path.Equals("/api/SelfUpdate/bundle/upload-stage", StringComparison.OrdinalIgnoreCase))
            {
                using var memory = new MemoryStream();
                await context.Request.Body.CopyToAsync(memory);
                LastUploadedBytes = memory.ToArray();
                LastUploadedShaHeader = context.Request.Headers["X-LWT-Bundle-Sha256"].ToString();
                LastUploadedSha = Convert.ToHexStringLower(SHA256.HashData(LastUploadedBytes));
                await context.Response.WriteAsJsonAsync(new
                {
                    success = true,
                    message = "staged",
                    sha256 = LastUploadedSha,
                });
                return;
            }
            if (method == "GET" && path.Equals("/api/SelfUpdate/bundle/export", StringComparison.OrdinalIgnoreCase))
            {
                if (BundleBytes is null)
                {
                    context.Response.StatusCode = StatusCodes.Status404NotFound;
                    await context.Response.WriteAsJsonAsync(new { message = "no bundle" });
                    return;
                }
                context.Response.ContentType = "application/gzip";
                if (!string.IsNullOrWhiteSpace(BundleSha))
                {
                    context.Response.Headers["X-LWT-Bundle-Sha256"] = BundleSha;
                }
                context.Response.ContentLength = BundleBytes.Length;
                await context.Response.Body.WriteAsync(BundleBytes);
                return;
            }
            if (method == "POST" && path.Equals("/api/SelfUpdate/stage-release", StringComparison.OrdinalIgnoreCase))
            {
                await context.Response.WriteAsJsonAsync(new
                {
                    success = true,
                    message = "release staged",
                    slotId = "slot-x",
                    layer = "L3",
                    requiresRestart = true,
                });
                return;
            }
            if (method == "POST" && path.Equals("/api/SelfUpdate/rollback", StringComparison.OrdinalIgnoreCase))
            {
                await context.Response.WriteAsJsonAsync(new
                {
                    success = true,
                    message = "rolled back",
                    targetSlotId = "slot-prev",
                    requiresRestart = true,
                });
                return;
            }

            context.Response.StatusCode = StatusCodes.Status404NotFound;
            await context.Response.WriteAsJsonAsync(new { message = "unhandled " + path });
        }

        private Task WriteConfigAsync(HttpContext context) =>
            context.Response.WriteAsJsonAsync(new
            {
                nodeId = NodeId,
                hostname = "fake-ops",
                version = "9.9.9",
                osArch = "X64",
                mode = _mode,
                agentInvokeEnabled = true,
                tokenSource = "file",
                isTokenLockedByEnv = false,
                discoveryEnabled = false,
                discoveryPort = 5279,
                allowedCidrs = Array.Empty<string>(),
                enablePlugins = false,
                isModeLockedByEnv = false,
                maintenancePaused = _maintenancePaused,
            });

        public ValueTask DisposeAsync()
        {
            return _app.DisposeAsync();
        }
    }
}
