using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Infrastructure.Features.Terminal.Platform;
using LinuxWebTool.WebHost;
using LinuxWebTool.WebHost.Composition;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace LinuxWebTool.IntegrationTests;

/// <summary>
/// 仿真 lwt-launcher 发布槽位运行态（cwd 与 ContentRootPath 均位于 .../runtime/releases/slot-ci/bin），
/// 验证终端默认目录、MCP 创建终端以及插件产物存储均不会被槽位路径污染。
/// </summary>
public sealed class RuntimeSlotIsolationTests
{
    [Fact]
    public async Task SlotRuntime_IsolatesTerminalCwd_McpTerminalCwd_AndArtifactStore()
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), "lwt-slot-it-" + Guid.NewGuid().ToString("N"));
        var dataDir = Path.Combine(tempRoot, "data");
        var slotBin = Path.Combine(dataDir, "runtime", "releases", "slot-ci-test", "bin");
        Directory.CreateDirectory(slotBin);

        var originalCwd = Directory.GetCurrentDirectory();
        WebApplication? app = null;
        try
        {
            Directory.SetCurrentDirectory(slotBin);

            var builder = WebApplication.CreateBuilder(new WebApplicationOptions
            {
                ApplicationName = typeof(Program).Assembly.GetName().Name,
                ContentRootPath = slotBin,
                EnvironmentName = "Testing",
            });
            builder.WebHost.UseTestServer();
            builder.Configuration.AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["Data:Directory"] = dataDir,
                ["Plugins:Root"] = Path.Combine(dataDir, "plugins"),
                ["Admin:UserName"] = "admin",
                ["Admin:Password"] = "slot-isolation-test-password",
                ["Swagger:Enabled"] = "false",
                ["Discovery:Enabled"] = "false",
            });
            builder.AddApplicationServices();
            app = builder.Build();
            app.UseApplicationPipeline();
            await app.StartAsync();

            // 1. 插件产物目录必须锚定在 Data:Directory/operations，而不是槽位 bin/data/operations
            var artifactStore = app.Services.GetRequiredService<IPluginArtifactStore>();
            var artifactDir = await artifactStore.AllocateArtifactDirectoryAsync("op-slot-check", CancellationToken.None);
            var expectedPrefix = Path.GetFullPath(Path.Combine(dataDir, "operations"));
            Assert.StartsWith(expectedPrefix, Path.GetFullPath(artifactDir), StringComparison.Ordinal);
            Assert.False(TerminalWorkingDirectoryResolver.IsRuntimeSlotPath(artifactDir),
                $"Artifact directory must not be inside runtime slot: {artifactDir}");

            // 登录管理员
            var client = app.GetTestClient();
            var loginResp = await client.PostAsync(
                "/api/Auth/Login",
                new StringContent("{\"username\":\"admin\",\"password\":\"slot-isolation-test-password\"}", Encoding.UTF8, "application/json"));
            loginResp.EnsureSuccessStatusCode();
            using var loginDoc = JsonDocument.Parse(await loginResp.Content.ReadAsStringAsync());
            var token = loginDoc.RootElement.GetProperty("token").GetString()!;
            client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);

            // 2. REST 默认容器终端创建不得落入槽位 bin 目录
            var createResp = await client.PostAsync(
                "/api/Terminal/Sessions",
                new StringContent("{\"columns\":80,\"rows\":24,\"target\":\"container\"}", Encoding.UTF8, "application/json"));
            Assert.Equal(HttpStatusCode.OK, createResp.StatusCode);
            using var createdDoc = JsonDocument.Parse(await createResp.Content.ReadAsStringAsync());
            var restSessionId = createdDoc.RootElement.GetProperty("sessionId").GetString()!;
            var restCwd = createdDoc.RootElement.GetProperty("workingDirectory").GetString();
            try
            {
                Assert.False(string.IsNullOrWhiteSpace(restCwd));
                Assert.False(TerminalWorkingDirectoryResolver.IsRuntimeSlotPath(restCwd),
                    $"REST default terminal cwd must not be inside runtime slot: {restCwd}");
            }
            finally
            {
                await client.DeleteAsync("/api/Terminal/Sessions/" + restSessionId);
            }

            // 3. MCP terminal_create_session 不传 working_directory 时也不得落入槽位 bin 目录
            var keyReq = new CreateApiKeyRequest(
                Name: "Slot Isolation MCP Key",
                AllowApi: false,
                AllowMcp: true,
                AllowTerminal: true,
                AllowSchedules: false,
                AllowFiles: false,
                AllowTranscode: false,
                AllowGateway: false);
            var keyResp = await client.PostAsync(
                "/api/ApiKeys",
                new StringContent(JsonSerializer.Serialize(keyReq, AppJsonSerializerContext.Default.CreateApiKeyRequest), Encoding.UTF8, "application/json"));
            keyResp.EnsureSuccessStatusCode();
            using var keyDoc = JsonDocument.Parse(await keyResp.Content.ReadAsStringAsync());
            var rawKey = keyDoc.RootElement.GetProperty("rawKey").GetString()!;

            var mcpClient = app.GetTestClient();
            mcpClient.DefaultRequestHeaders.Add("X-Api-Key", rawKey);
            var callPayload = JsonSerializer.Serialize(new
            {
                jsonrpc = "2.0",
                id = "slot-mcp-1",
                method = "tools/call",
                @params = new { name = "terminal_create_session", arguments = new { } }
            });
            var mcpResp = await mcpClient.PostAsync("/mcp", new StringContent(callPayload, Encoding.UTF8, "application/json"));
            Assert.Equal(HttpStatusCode.OK, mcpResp.StatusCode);
            using var mcpDoc = JsonDocument.Parse(await mcpResp.Content.ReadAsStringAsync());
            var resultText = mcpDoc.RootElement
                .GetProperty("result")
                .GetProperty("content")[0]
                .GetProperty("text")
                .GetString()!;
            using var toolDoc = JsonDocument.Parse(resultText);
            var mcpSessionId = toolDoc.RootElement.GetProperty("session_id").GetString()!;
            var mcpCwd = toolDoc.RootElement.GetProperty("working_dir").GetString();
            try
            {
                Assert.False(string.IsNullOrWhiteSpace(mcpCwd));
                Assert.False(TerminalWorkingDirectoryResolver.IsRuntimeSlotPath(mcpCwd),
                    $"MCP default terminal cwd must not be inside runtime slot: {mcpCwd}");
            }
            finally
            {
                await client.DeleteAsync("/api/Terminal/Sessions/" + mcpSessionId);
            }
        }
        finally
        {
            Directory.SetCurrentDirectory(originalCwd);
            if (app is not null)
            {
                // 与 AgentModeTests / TestServerFixture 保持一致：仅停止宿主而不释放 LoggerFactory，
                // 避免销毁进程级 Quartz 静态 LogProvider 持有的 LoggerFactory 引用导致后续测试报 ObjectDisposedException。
                await app.StopAsync();
            }
            try { if (Directory.Exists(tempRoot)) Directory.Delete(tempRoot, recursive: true); } catch { }
        }
    }
}
