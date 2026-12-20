using System.Net;
using System.Net.Sockets;
using System.Text;
using LinuxWebTool.Contracts.Features.Commands.Contracts;
using LinuxWebTool.Contracts.Features.Mcp.Contracts;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Contracts.Features.Workflows.Contracts;
using LinuxWebTool.Infrastructure.Features.Plugins.Broker;
using LinuxWebTool.Infrastructure.Features.Plugins.Supervisor;
using LinuxWebTool.Infrastructure.Features.Scheduling.Adapters;
using LinuxWebTool.Infrastructure.Features.Workflows.Adapters;
using LinuxWebTool.Infrastructure.Shared.Persistence;
using LinuxWebTool.Infrastructure.Shared.Persistence.Entities;
using Microsoft.Extensions.Logging.Abstractions;
using Quartz;
using Xunit;

namespace LinuxWebTool.UnitTests;

public sealed class PluginBrokerAndScheduleUnifiedTests
{
    [Fact]
    public async Task PluginBroker_Http_SupportsExplicitMethod_EmptyPost_CallerAuth_AndPollyRetry()
    {
        var captured = new List<(HttpMethod Method, string? Secret, string? CallerAuth)>();
        var callCount = 0;

        using var handler = new StubHttpHandler((req, _) =>
        {
            callCount++;
            var secret = req.Headers.TryGetValues("X-LWT-Internal-Secret", out var s) ? s.FirstOrDefault() : null;
            var caller = req.Headers.TryGetValues("X-LWT-Caller-Auth", out var c) ? c.FirstOrDefault() : null;
            captured.Add((req.Method, secret, caller));

            if (callCount == 1)
            {
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.ServiceUnavailable)
                {
                    Content = new StringContent("transient")
                });
            }

            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"ok\":true}", Encoding.UTF8, "application/json")
            });
        });

        using var client = new HttpClient(handler);
        var broker = new PluginBroker(client, TimeSpan.FromSeconds(5));
        var pm = new PluginPortManager();
        pm.AllocatePort("demo-http");

        var manifest = new PluginManifest
        {
            Id = "demo-http",
            Name = "Demo HTTP",
            Version = "1.0.0",
            Entrypoint = "demo-http",
            Interface = new PluginInterfaceSpec { Protocol = InterfaceProtocol.Http }
        };

        // Empty-body POST with Polly retry (503 -> 200) and CallerAuth=scheduler
        var postResp = await broker.InvokeServiceAsync(
            new PluginInvokeRequest
            {
                PluginId = "demo-http",
                ActionOrPath = "/providers/reconcile",
                Method = "POST",
                Payload = null,
                CallerAuth = "scheduler",
                MaxRetries = 2
            },
            manifest,
            Path.GetTempPath(),
            stateMachine: null,
            pm,
            (_, _) => ValueTask.FromResult(new PluginActionResult()),
            targetInternalSecret: "sec-123");

        Assert.True(postResp.Success);
        Assert.Equal(200, postResp.StatusCode);
        Assert.Equal(2, callCount);
        Assert.All(captured, c =>
        {
            Assert.Equal(HttpMethod.Post, c.Method);
            Assert.Equal("sec-123", c.Secret);
            Assert.Equal("scheduler", c.CallerAuth);
        });

        // Explicit PUT & DELETE
        var putResp = await broker.InvokeServiceAsync(
            new PluginInvokeRequest { PluginId = "demo-http", ActionOrPath = "/items/1", Method = "PUT", Payload = "{}" },
            manifest, Path.GetTempPath(), null, pm, (_, _) => ValueTask.FromResult(new PluginActionResult()));
        Assert.True(putResp.Success);
        Assert.Equal(HttpMethod.Put, captured[^1].Method);

        var delResp = await broker.InvokeServiceAsync(
            new PluginInvokeRequest { PluginId = "demo-http", ActionOrPath = "/items/1", Method = "DELETE" },
            manifest, Path.GetTempPath(), null, pm, (_, _) => ValueTask.FromResult(new PluginActionResult()));
        Assert.True(delResp.Success);
        Assert.Equal(HttpMethod.Delete, captured[^1].Method);

        // Unsupported method rejected cleanly
        var badResp = await broker.InvokeServiceAsync(
            new PluginInvokeRequest { PluginId = "demo-http", ActionOrPath = "/", Method = "TRACE" },
            manifest, Path.GetTempPath(), null, pm, (_, _) => ValueTask.FromResult(new PluginActionResult()));
        Assert.False(badResp.Success);
        Assert.Equal(400, badResp.StatusCode);
    }

    [Fact]
    public async Task PluginBroker_UnixSocket_ReadsMoreThan8KB_AndBlocksTraversal()
    {
        var tmpDir = Path.Combine(Path.GetTempPath(), $"lwt-uds-test-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tmpDir);
        var sockPath = Path.Combine(tmpDir, "svc.sock");
        var broker = new PluginBroker(new HttpClient(), TimeSpan.FromSeconds(5));
        var pm = new PluginPortManager();

        try
        {
            // Path traversal blocked
            var travManifest = new PluginManifest
            {
                Id = "demo-uds",
                Name = "Demo UDS",
                Version = "1.0.0",
                Entrypoint = "demo-uds",
                Interface = new PluginInterfaceSpec { Protocol = InterfaceProtocol.UnixSocket, SocketPath = "../outside.sock" }
            };
            var travResp = await broker.InvokeServiceAsync(
                new PluginInvokeRequest { PluginId = "demo-uds", ActionOrPath = "ping" },
                travManifest, tmpDir, null, pm, (_, _) => ValueTask.FromResult(new PluginActionResult()));
            Assert.False(travResp.Success);
            Assert.Equal(403, travResp.StatusCode);

            // Real UDS returning 16KB (> legacy 8192 limit)
            var expected = new string('X', 16 * 1024);
            using var listener = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
            listener.Bind(new UnixDomainSocketEndPoint(sockPath));
            listener.Listen(1);
            var serverTask = Task.Run(async () =>
            {
                using var conn = await listener.AcceptAsync();
                var buf = new byte[1024];
                _ = await conn.ReceiveAsync(buf, SocketFlags.None);
                await conn.SendAsync(Encoding.UTF8.GetBytes(expected), SocketFlags.None);
                conn.Shutdown(SocketShutdown.Both);
            });

            var manifest = new PluginManifest
            {
                Id = "demo-uds",
                Name = "Demo UDS",
                Version = "1.0.0",
                Entrypoint = "demo-uds",
                Interface = new PluginInterfaceSpec { Protocol = InterfaceProtocol.UnixSocket, SocketPath = "svc.sock" }
            };
            var resp = await broker.InvokeServiceAsync(
                new PluginInvokeRequest { PluginId = "demo-uds", ActionOrPath = "echo", Payload = "hi" },
                manifest, tmpDir, null, pm, (_, _) => ValueTask.FromResult(new PluginActionResult()));
            await serverTask;

            Assert.True(resp.Success);
            Assert.Equal(expected.Length, resp.Output?.Length);
        }
        finally
        {
            try { Directory.Delete(tmpDir, recursive: true); } catch { }
        }
    }

    [Fact]
    public async Task PluginBroker_StdioJsonRpc_WrapsAndReturnsResponseLine()
    {
        if (OperatingSystem.IsWindows()) return;

        var tmpDir = Path.Combine(Path.GetTempPath(), $"lwt-stdio-test-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tmpDir);
        var scriptPath = Path.Combine(tmpDir, "rpc.sh");
        await File.WriteAllTextAsync(scriptPath, "#!/bin/sh\nread line\necho \"$line\"\n");
        File.SetUnixFileMode(scriptPath, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);

        try
        {
            var broker = new PluginBroker(new HttpClient(), TimeSpan.FromSeconds(5));
            var manifest = new PluginManifest
            {
                Id = "demo-stdio",
                Name = "Demo Stdio",
                Version = "1.0.0",
                Entrypoint = "rpc.sh",
                Interface = new PluginInterfaceSpec { Protocol = InterfaceProtocol.StdioJsonRpc }
            };
            var resp = await broker.InvokeServiceAsync(
                new PluginInvokeRequest { PluginId = "demo-stdio", ActionOrPath = "tools/list", Payload = "{\"k\":\"v\"}" },
                manifest, tmpDir, null, new PluginPortManager(), (_, _) => ValueTask.FromResult(new PluginActionResult()));

            Assert.True(resp.Success);
            Assert.Contains("\"jsonrpc\":\"2.0\"", resp.Output);
            Assert.Contains("\"method\":\"tools/list\"", resp.Output);
        }
        finally
        {
            try { Directory.Delete(tmpDir, recursive: true); } catch { }
        }
    }

    [Fact]
    public async Task WorkerServiceActivity_RoutesInvokeThroughPluginManagerBroker()
    {
        var pm = new FakePluginManager();
        var activity = new WorkerServiceActivity(pm, NullLogger<WorkerServiceActivity>.Instance);
        var step = new WorkflowStep(
            Name: "Call Plugin",
            StepType: "Worker",
            ActivityType: "worker",
            Parameters: new Dictionary<string, string>
            {
                ["pluginId"] = "agents-hub",
                ["operation"] = "invoke",
                ["method"] = "POST",
                ["subPath"] = "/providers/reconcile",
                ["body"] = "",
                ["maxRetries"] = "2",
            });

        var result = await activity.ExecuteAsync(new ActivityExecutionContext(step, ExecutionTarget.Local, "workflow", "b1", 1, Guid.NewGuid(), new Dictionary<string, object?>()));
        Assert.Equal(ExecutionStatus.Success, result.Status);
        Assert.NotNull(pm.LastInvokeRequest);
        Assert.Equal("agents-hub", pm.LastInvokeRequest!.PluginId);
        Assert.Equal("POST", pm.LastInvokeRequest.Method);
        Assert.Equal("providers/reconcile", pm.LastInvokeRequest.ActionOrPath);
        Assert.Equal("workflow", pm.LastInvokeRequest.CallerAuth);
        Assert.Equal(2, pm.LastInvokeRequest.MaxRetries);
    }

    [Fact]
    public async Task McpToolActivity_InvokesDispatcherAndReturnsOutput()
    {
        var dispatcher = new FakeMcpDispatcher();
        var activity = new McpToolActivity(dispatcher, NullLogger<McpToolActivity>.Instance);
        var step = new WorkflowStep(
            Name: "Run MCP",
            StepType: "Mcp",
            ActivityType: "mcp",
            Parameters: new Dictionary<string, string>
            {
                ["toolName"] = "remote_build_list_hosts",
                ["arguments"] = "{}",
            });

        var result = await activity.ExecuteAsync(new ActivityExecutionContext(step, ExecutionTarget.Local, "workflow", "b2", 1, Guid.NewGuid(), new Dictionary<string, object?>()));
        Assert.Equal(ExecutionStatus.Success, result.Status);
        Assert.Equal("remote_build_list_hosts", dispatcher.LastTool);
        Assert.Equal("workflow", dispatcher.LastTriggerBy);
        Assert.Contains("ok-mcp", result.Output);
    }

    private sealed class StubHttpHandler(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> fn) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            => fn(request, cancellationToken);
    }

    private sealed class FakeMcpDispatcher : IMcpToolDispatcher
    {
        public string? LastTool { get; private set; }
        public string? LastTriggerBy { get; private set; }

        public Task<IReadOnlyList<McpToolDefinition>> ListToolsAsync(CancellationToken ct = default)
            => Task.FromResult<IReadOnlyList<McpToolDefinition>>([]);

        public Task<McpToolDispatchResult> InvokeToolAsync(string toolName, string? argumentsJson, string triggerBy, CancellationToken ct = default)
        {
            LastTool = toolName;
            LastTriggerBy = triggerBy;
            return Task.FromResult(new McpToolDispatchResult(true, 200, "ok-mcp", string.Empty, 1));
        }
    }

    private sealed class FakePluginManager : IPluginManager
    {
        public PluginInvokeRequest? LastInvokeRequest { get; private set; }
        public event Action? OnPluginStateOrManifestChanged { add { } remove { } }

        public ValueTask<PluginInstanceDto?> GetByIdAsync(string id, CancellationToken ct = default) =>
            ValueTask.FromResult<PluginInstanceDto?>(new PluginInstanceDto
            {
                State = PluginState.Running,
                AllocatedPort = 18084,
                Manifest = new PluginManifest { Id = id, Name = id, Version = "1.0.0", Entrypoint = id }
            });

        public ValueTask<PluginInvokeResponse> InvokeServiceAsync(PluginInvokeRequest request, CancellationToken ct = default)
        {
            LastInvokeRequest = request;
            return ValueTask.FromResult(new PluginInvokeResponse { Success = true, StatusCode = 200, Output = "{\"ok\":true}" });
        }

        public ValueTask<PluginInvokeResponse> InvokeServiceForCallerAsync(PluginInvokeRequest request, string callerPluginId, CancellationToken ct = default)
            => InvokeServiceAsync(request, ct);

        public ValueTask<IReadOnlyList<PluginInstanceDto>> GetAllAsync(PluginProfile? profileFilter = null, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<bool> StartAsync(string id, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<(bool Success, string? ErrorMessage)> StartWithResultAsync(string id, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<bool> StopAsync(string id, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<bool> StopAsync(string id, bool isManual, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<bool> RestartAsync(string id, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<bool> DeleteAsync(string id, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<PluginInstanceDto> CreateOrUpdateAsync(PluginCreateOrUpdateRequest request, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<IReadOnlyList<string>> GetLogsAsync(string id, int limit = 200, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<PluginSqliteInfo> GetSqliteInfoAsync(string id, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<IReadOnlyList<PluginKvItem>> GetKvListAsync(string id, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<PluginKvItem?> GetKvAsync(string id, string key, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<bool> SetKvAsync(string id, PluginKvItem item, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<bool> DeleteKvAsync(string id, string key, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<PluginRepoScanResult> ScanRepoAsync(string repoUrl, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<PluginBatchImportResult> ApplyRepoModulesAsync(PluginRepoApplyRequest request, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<PluginInstanceDto> ImportZipAsync(Stream zipStream, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<bool> SetEnabledAsync(string id, bool enabled, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<bool> SetAutoStartAsync(string id, bool autoStart, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<PluginSourceMetadata?> GetSourceMetadataAsync(string id, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<PluginCodeDto> GetCodeAsync(string id, string? filePath = null, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<bool> SaveCodeAsync(string id, PluginCodeSaveRequest request, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<PluginDebugRunResultDto> DebugRunAsync(string id, PluginDebugRunRequest request, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<bool> UploadFileAsync(string id, string relativePath, Stream fileStream, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<(Stream Stream, string ContentType, string FileName)> DownloadFileAsync(string id, string relativePath, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<bool> DeleteFileAsync(string id, string relativePath, CancellationToken ct = default) => throw new NotImplementedException();
        public string? ResolvePluginAssetPath(string id, string? relativePath) => throw new NotImplementedException();
        public ValueTask<PluginPortCheckResult> CheckPortAsync(string id, int port, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<PluginPortSwitchResult> SwitchPortAsync(string id, int newPort, bool restartIfRunning = true, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<PluginActionResult> ExecuteActionAsync(PluginActionRequest request, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<IReadOnlyList<string>> ListRevisionsAsync(string id, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<bool> SwitchRevisionAliasAsync(string id, string alias, string revisionName, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<IReadOnlyList<ServiceDescriptorDto>> DiscoverServicesAsync(CancellationToken ct = default) => throw new NotImplementedException();
        public string? ResolveCallerPluginId(string? internalSecret) => null;
        public ValueTask<PluginBuildResult> BuildPluginAsync(string id, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<PluginConfigDocumentDto?> GetPluginConfigAsync(string id, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<PluginConfigUpdateResponse> SavePluginConfigAsync(string id, PluginConfigUpdateRequest request, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<IReadOnlyList<PluginEnvProfileSummaryDto>> ListEnvProfilesAsync(CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<(PluginEnvProfileSummaryDto? Profile, string? Error)> UpsertEnvProfileAsync(string name, PluginEnvProfileUpsertRequest request, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<(bool Success, string? Error)> DeleteEnvProfileAsync(string name, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<IReadOnlyList<PluginEnvProfileConsumerDto>> GetEnvProfileConsumersAsync(string name, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<PluginEnvRestartConsumersResultDto> RestartEnvProfileConsumersAsync(string name, CancellationToken ct = default) => throw new NotImplementedException();
        public string? GetInternalSecret(string id) => "secret";
    }
}
