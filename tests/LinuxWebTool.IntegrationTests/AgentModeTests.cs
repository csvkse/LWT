using System.Net;
using System.Net.Http.Headers;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using LinuxWebTool.IntegrationTests.Support;
using LinuxWebTool.WebHost;
using LinuxWebTool.WebHost.Composition;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Xunit;

namespace LinuxWebTool.IntegrationTests;

public sealed class AgentModeTests
{
    private const string AgentToken = "agent-token-123";

    // 测试宿主共享进程级 Quartz 静态 LoggerFactory 引用，按仓库既有 TestServerFixture 模式常驻不释放。
    private static readonly Lazy<Task<AgentModeTestHost>> AgentMainHost =
        new(() => StartHostAsync("agent", token: AgentToken, discoveryEnabled: true, discoveryPort: GetFreeUdpPort()));
    private static readonly Lazy<Task<AgentModeTestHost>> AgentNoDiscoveryHost =
        new(() => StartHostAsync("agent", token: AgentToken, discoveryEnabled: false));
    private static readonly Lazy<Task<AgentModeTestHost>> AgentCidrHost =
        new(() => StartHostAsync("agent", token: AgentToken, discoveryEnabled: false, allowedCidrs: "10.0.0.0/8"));
    private static readonly Lazy<Task<AgentModeTestHost>> FullManagedHost =
        new(() => StartHostAsync("full", token: AgentToken, discoveryEnabled: false));
    private static readonly Lazy<Task<AgentModeTestHost>> FullHotTokenHost =
        new(() => StartHostAsync("full", token: null, discoveryEnabled: true, discoveryPort: GetFreeUdpPort()));

    [Fact]
    public async Task AgentMode_ExternalRoutesHiddenAndLoopbackHealthAllowed()
    {
        var host = await AgentMainHost.Value;
        var client = host.Client;

        var appResponse = await SendAsync(client, HttpMethod.Get, "/app/", "203.0.113.10");
        Assert.Equal(HttpStatusCode.NotFound, appResponse.StatusCode);

        var loginResponse = await SendAsync(client, HttpMethod.Post, "/api/Auth/Login", "203.0.113.10",
            json: "{\"username\":\"admin\",\"password\":\"integration-test-password\"}");
        Assert.Equal(HttpStatusCode.NotFound, loginResponse.StatusCode);

        var statusResponse = await SendAsync(client, HttpMethod.Get, "/api/SystemStatus", "203.0.113.10");
        Assert.Equal(HttpStatusCode.NotFound, statusResponse.StatusCode);

        var nonLoopbackHealth = await SendAsync(client, HttpMethod.Get, "/health", "203.0.113.10");
        Assert.Equal(HttpStatusCode.NotFound, nonLoopbackHealth.StatusCode);

        var loopbackHealth = await SendAsync(client, HttpMethod.Get, "/health", "127.0.0.1");
        Assert.Equal(HttpStatusCode.OK, loopbackHealth.StatusCode);

        var loopbackStatus = await SendAsync(client, HttpMethod.Get, "/api/SystemStatus", "127.0.0.1");
        Assert.Equal(HttpStatusCode.NotFound, loopbackStatus.StatusCode);

        var loopbackRoot = await SendAsync(client, HttpMethod.Get, "/", "127.0.0.1");
        Assert.Equal(HttpStatusCode.NotFound, loopbackRoot.StatusCode);
    }

    [Fact]
    public async Task AgentMode_PingIsGatedByDiscoveryAndExposesOnlyNonSensitiveFingerprint()
    {
        var enabledHost = await AgentMainHost.Value;
        {
            var client = enabledHost.Client;
            var response = await SendAsync(client, HttpMethod.Get, "/_agent/ping", "203.0.113.10");
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);

            using var doc = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
            var root = doc.RootElement;
            Assert.False(string.IsNullOrWhiteSpace(root.GetProperty("nodeId").GetString()));
            Assert.False(string.IsNullOrWhiteSpace(root.GetProperty("hostname").GetString()));
            Assert.False(string.IsNullOrWhiteSpace(root.GetProperty("version").GetString()));
            Assert.False(string.IsNullOrWhiteSpace(root.GetProperty("osArch").GetString()));
            Assert.Equal("agent", root.GetProperty("mode").GetString());
            Assert.Equal("lwt-agent-v1", root.GetProperty("protocol").GetString());
            Assert.True(root.GetProperty("agentInvokeEnabled").GetBoolean());
            Assert.False(root.GetProperty("maintenancePaused").GetBoolean());

            var names = root.EnumerateObject().Select(p => p.Name).OrderBy(n => n, StringComparer.Ordinal).ToArray();
            Assert.Equal(new[] { "agentInvokeEnabled", "hostname", "maintenancePaused", "mode", "nodeId", "osArch", "protocol", "version" }, names);
            Assert.DoesNotContain(names, n => n.Contains("token", StringComparison.OrdinalIgnoreCase)
                || n.Contains("secret", StringComparison.OrdinalIgnoreCase)
                || n.Contains("password", StringComparison.OrdinalIgnoreCase)
                || n.Contains("user", StringComparison.OrdinalIgnoreCase));
        }

        var disabledHost = await AgentNoDiscoveryHost.Value;
        var disabledResponse = await SendAsync(disabledHost.Client, HttpMethod.Get, "/_agent/ping", "203.0.113.10");
        Assert.Equal(HttpStatusCode.NotFound, disabledResponse.StatusCode);
    }

    [Fact]
    public async Task AgentMode_InvokeRequiresValidTokenAndExecutesTargetTransparently()
    {
        var host = await AgentMainHost.Value;
        var client = host.Client;

        var wrongToken = await SendAsync(client, HttpMethod.Get, "/_agent/invoke/api/Auth/Check", "203.0.113.10", token: "wrong-token");
        Assert.Equal(HttpStatusCode.Unauthorized, wrongToken.StatusCode);

        var missingToken = await SendAsync(client, HttpMethod.Get, "/_agent/invoke/api/Auth/Check", "203.0.113.10");
        Assert.Equal(HttpStatusCode.Unauthorized, missingToken.StatusCode);

        var invoked = await SendAsync(client, HttpMethod.Get, "/_agent/invoke/api/Auth/Check?probe=1", "203.0.113.10", token: AgentToken);
        Assert.Equal(HttpStatusCode.OK, invoked.StatusCode);
        using (var doc = JsonDocument.Parse(await invoked.Content.ReadAsStringAsync()))
        {
            Assert.Equal("AgentMaster", doc.RootElement.GetProperty("userName").GetString());
        }

        var bearerInvoked = await SendAsync(client, HttpMethod.Get, "/_agent/invoke/api/Auth/Check", "203.0.113.10", token: AgentToken, bearer: true);
        Assert.Equal(HttpStatusCode.OK, bearerInvoked.StatusCode);
    }

    [Fact]
    public async Task AgentMode_InvokeEnforcesAllowedCidrs()
    {
        var host = await AgentCidrHost.Value;
        var client = host.Client;

        var loopback = await SendAsync(client, HttpMethod.Get, "/_agent/invoke/api/Auth/Check", "127.0.0.1", token: AgentToken);
        Assert.Equal(HttpStatusCode.Forbidden, loopback.StatusCode);

        var allowed = await SendAsync(client, HttpMethod.Get, "/_agent/invoke/api/Auth/Check", "10.9.8.7", token: AgentToken);
        Assert.Equal(HttpStatusCode.OK, allowed.StatusCode);
    }

    [Fact]
    public async Task AgentMode_FullModeKeepsExistingRoutesAndSupportsTokenInvoke()
    {
        var plainApp = await TestServerFixture.GetAppAsync();
        using (var client = plainApp.GetTestClient())
        {
            var health = await SendAsync(client, HttpMethod.Get, "/health", "203.0.113.10");
            Assert.Equal(HttpStatusCode.OK, health.StatusCode);

            var status = await SendAsync(client, HttpMethod.Get, "/api/SystemStatus", "203.0.113.10");
            Assert.Equal(HttpStatusCode.Unauthorized, status.StatusCode);

            var login = await SendAsync(client, HttpMethod.Post, "/api/Auth/Login", "203.0.113.10",
                json: "{\"username\":\"admin\",\"password\":\"integration-test-password\"}");
            Assert.Equal(HttpStatusCode.OK, login.StatusCode);

            var pingDisabled = await SendAsync(client, HttpMethod.Get, "/_agent/ping", "203.0.113.10");
            Assert.Equal(HttpStatusCode.NotFound, pingDisabled.StatusCode);

            var invokeDisabled = await SendAsync(client, HttpMethod.Get, "/_agent/invoke/api/Auth/Check", "203.0.113.10", token: AgentToken);
            Assert.Equal(HttpStatusCode.Unauthorized, invokeDisabled.StatusCode);
        }

        var managedHost = await FullManagedHost.Value;
        var managed = await SendAsync(managedHost.Client, HttpMethod.Get, "/_agent/invoke/api/Auth/Check", "203.0.113.10", token: AgentToken);
        Assert.Equal(HttpStatusCode.OK, managed.StatusCode);
    }

    [Fact]
    public async Task AgentMode_FullModeRotatesAndRevokesTokenAtRuntimeWithoutRestart()
    {
        var host = await FullHotTokenHost.Value;
        var client = host.Client;
        var adminToken = await LoginAdminAsync(client);

        using (var configResp = await SendAsync(client, HttpMethod.Get, "/api/Nodes/self/agent-config", "203.0.113.10", token: adminToken, bearer: true))
        {
            Assert.Equal(HttpStatusCode.OK, configResp.StatusCode);
            using var doc = JsonDocument.Parse(await configResp.Content.ReadAsStringAsync());
            var root = doc.RootElement;
            Assert.False(string.IsNullOrWhiteSpace(root.GetProperty("nodeId").GetString()));
            Assert.Equal("full", root.GetProperty("mode").GetString());
            Assert.False(root.GetProperty("agentInvokeEnabled").GetBoolean());
            Assert.Equal("none", root.GetProperty("tokenSource").GetString());
            Assert.False(root.GetProperty("isTokenLockedByEnv").GetBoolean());
            Assert.True(root.GetProperty("discoveryEnabled").GetBoolean());
            Assert.Equal(JsonValueKind.Array, root.GetProperty("allowedCidrs").ValueKind);
            Assert.False(root.GetProperty("enablePlugins").GetBoolean());
        }

        var ping = await SendAsync(client, HttpMethod.Get, "/_agent/ping", "203.0.113.10");
        Assert.Equal(HttpStatusCode.OK, ping.StatusCode);
        Assert.False(await ReadAgentInvokeEnabledAsync(ping));

        var invokeDisabled = await SendAsync(client, HttpMethod.Get, "/_agent/invoke/api/Auth/Check", "203.0.113.10", token: "whatever-token");
        Assert.Equal(HttpStatusCode.Unauthorized, invokeDisabled.StatusCode);

        var rotate1 = await SendAsync(client, HttpMethod.Post, "/api/Nodes/self/token/rotate", "203.0.113.10", token: adminToken, bearer: true);
        Assert.Equal(HttpStatusCode.OK, rotate1.StatusCode);
        string token1;
        using (var doc = JsonDocument.Parse(await rotate1.Content.ReadAsStringAsync()))
        {
            token1 = doc.RootElement.GetProperty("token").GetString()!;
            Assert.Matches("^[0-9a-f]{64}$", token1);
            Assert.True(doc.RootElement.GetProperty("agentInvokeEnabled").GetBoolean());
            Assert.Equal("file", doc.RootElement.GetProperty("tokenSource").GetString());
        }

        var tokenFile = Path.Combine(host.DataDir, "agent-token.sha256");
        Assert.True(File.Exists(tokenFile));
        var storedHash = File.ReadAllText(tokenFile).Trim();
        var expectedHash = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(token1)));
        Assert.Equal(expectedHash, storedHash);
        Assert.NotEqual(token1, storedHash);

        ping = await SendAsync(client, HttpMethod.Get, "/_agent/ping", "203.0.113.10");
        Assert.True(await ReadAgentInvokeEnabledAsync(ping));
        var invokeOldAfterFirst = await SendAsync(client, HttpMethod.Get, "/_agent/invoke/api/Auth/Check", "203.0.113.10", token: "whatever-token");
        Assert.Equal(HttpStatusCode.Unauthorized, invokeOldAfterFirst.StatusCode);
        var invoke1 = await SendAsync(client, HttpMethod.Get, "/_agent/invoke/api/Auth/Check", "203.0.113.10", token: token1);
        Assert.Equal(HttpStatusCode.OK, invoke1.StatusCode);

        var rotate2 = await SendAsync(client, HttpMethod.Post, "/api/Nodes/self/token/rotate", "203.0.113.10", token: adminToken, bearer: true);
        Assert.Equal(HttpStatusCode.OK, rotate2.StatusCode);
        string token2;
        using (var doc = JsonDocument.Parse(await rotate2.Content.ReadAsStringAsync()))
        {
            token2 = doc.RootElement.GetProperty("token").GetString()!;
        }
        Assert.NotEqual(token1, token2);
        var invoke1AfterSecond = await SendAsync(client, HttpMethod.Get, "/_agent/invoke/api/Auth/Check", "203.0.112.10", token: token1);
        Assert.Equal(HttpStatusCode.Unauthorized, invoke1AfterSecond.StatusCode);
        var invoke2 = await SendAsync(client, HttpMethod.Get, "/_agent/invoke/api/Auth/Check", "203.0.113.10", token: token2);
        Assert.Equal(HttpStatusCode.OK, invoke2.StatusCode);

        var revoke = await SendAsync(client, HttpMethod.Delete, "/api/Nodes/self/token", "203.0.113.10", token: adminToken, bearer: true);
        Assert.Equal(HttpStatusCode.OK, revoke.StatusCode);
        using (var doc = JsonDocument.Parse(await revoke.Content.ReadAsStringAsync()))
        {
            var root = doc.RootElement;
            Assert.False(root.GetProperty("agentInvokeEnabled").GetBoolean());
            Assert.Equal("none", root.GetProperty("tokenSource").GetString());
            Assert.False(root.GetProperty("isTokenLockedByEnv").GetBoolean());
        }
        Assert.False(File.Exists(tokenFile));

        ping = await SendAsync(client, HttpMethod.Get, "/_agent/ping", "203.0.113.10");
        Assert.False(await ReadAgentInvokeEnabledAsync(ping));
        var invokeAfterRevoke = await SendAsync(client, HttpMethod.Get, "/_agent/invoke/api/Auth/Check", "203.0.113.10", token: token2);
        Assert.Equal(HttpStatusCode.Unauthorized, invokeAfterRevoke.StatusCode);
    }

    [Fact]
    public async Task AgentMode_FullModeTokenLockedByEnvReturnsConflict()
    {
        var host = await FullManagedHost.Value;
        var client = host.Client;
        var adminToken = await LoginAdminAsync(client);

        using (var configResp = await SendAsync(client, HttpMethod.Get, "/api/Nodes/self/agent-config", "203.0.113.10", token: adminToken, bearer: true))
        {
            Assert.Equal(HttpStatusCode.OK, configResp.StatusCode);
            using var doc = JsonDocument.Parse(await configResp.Content.ReadAsStringAsync());
            var root = doc.RootElement;
            Assert.True(root.GetProperty("agentInvokeEnabled").GetBoolean());
            Assert.Equal("env", root.GetProperty("tokenSource").GetString());
            Assert.True(root.GetProperty("isTokenLockedByEnv").GetBoolean());
        }

        var rotate = await SendAsync(client, HttpMethod.Post, "/api/Nodes/self/token/rotate", "203.0.113.10", token: adminToken, bearer: true);
        Assert.Equal(HttpStatusCode.Conflict, rotate.StatusCode);
        var revoke = await SendAsync(client, HttpMethod.Delete, "/api/Nodes/self/token", "203.0.113.10", token: adminToken, bearer: true);
        Assert.Equal(HttpStatusCode.Conflict, revoke.StatusCode);

        var invoke = await SendAsync(client, HttpMethod.Get, "/_agent/invoke/api/Auth/Check", "203.0.113.10", token: AgentToken);
        Assert.Equal(HttpStatusCode.OK, invoke.StatusCode);
    }

    private static async Task<string> LoginAdminAsync(HttpClient client)
    {
        var login = await SendAsync(client, HttpMethod.Post, "/api/Auth/Login", "203.0.113.10",
            json: "{\"username\":\"admin\",\"password\":\"integration-test-password\"}");
        Assert.Equal(HttpStatusCode.OK, login.StatusCode);
        using var doc = JsonDocument.Parse(await login.Content.ReadAsStringAsync());
        return doc.RootElement.GetProperty("token").GetString()!;
    }

    private static async Task<bool> ReadAgentInvokeEnabledAsync(HttpResponseMessage response)
    {
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        using var doc = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        return doc.RootElement.GetProperty("agentInvokeEnabled").GetBoolean();
    }

    private static async Task<HttpResponseMessage> SendAsync(
        HttpClient client,
        HttpMethod method,
        string path,
        string remoteIp,
        string? token = null,
        bool bearer = false,
        string? json = null)
    {
        using var request = new HttpRequestMessage(method, path);
        request.Headers.TryAddWithoutValidation("X-Test-Remote-IP", remoteIp);
        if (!string.IsNullOrEmpty(token))
        {
            if (bearer)
            {
                request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
            }
            else
            {
                request.Headers.TryAddWithoutValidation("X-LWT-Agent-Token", token);
            }
        }
        if (json is not null)
        {
            request.Content = new StringContent(json, Encoding.UTF8, "application/json");
        }
        return await client.SendAsync(request);
    }

    private static async Task<AgentModeTestHost> StartHostAsync(
        string mode,
        string? token,
        bool discoveryEnabled,
        int? discoveryPort = null,
        string? allowedCidrs = null)
    {
        var dataDir = Path.Combine(Path.GetTempPath(), "lwt-agent-it", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dataDir);
        var port = discoveryPort ?? (discoveryEnabled ? GetFreeUdpPort() : 5279);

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
            ["Agent:Token"] = token,
            ["Discovery:Enabled"] = discoveryEnabled ? "true" : "false",
            ["Discovery:Port"] = port.ToString(),
            ["Agent:AllowedCidrs"] = allowedCidrs,
        });

        builder.AddApplicationServices();
        var app = builder.Build();

        // 在业务管线之前模拟真实客户端源地址：默认回环，按测试头切换为非回环地址。
        app.Use(async (context, next) =>
        {
            var header = context.Request.Headers["X-Test-Remote-IP"].ToString();
            context.Connection.RemoteIpAddress = IPAddress.TryParse(header, out var parsed) ? parsed : IPAddress.Loopback;
            await next();
        });
        app.UseApplicationPipeline();
        await app.StartAsync();

        return new AgentModeTestHost(app, app.GetTestClient(), dataDir);
    }

    private static int GetFreeUdpPort()
    {
        using var udp = new UdpClient(new IPEndPoint(IPAddress.Loopback, 0));
        return ((IPEndPoint)udp.Client.LocalEndPoint!).Port;
    }

    private sealed class AgentModeTestHost(WebApplication app, HttpClient client, string dataDir)
    {
        public WebApplication App { get; } = app;
        public HttpClient Client { get; } = client;
        public string DataDir { get; } = dataDir;
    }
}
