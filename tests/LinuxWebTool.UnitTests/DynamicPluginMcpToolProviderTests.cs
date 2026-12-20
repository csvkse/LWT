using System.Net;
using System.Text;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Mcp.Contracts;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Infrastructure.Shared.Persistence.Entities;
using LinuxWebTool.WebHost.Features.Mcp.Engine;
using LinuxWebTool.WebHost.Features.Mcp.Engine.Providers;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace LinuxWebTool.UnitTests;

public sealed class DynamicPluginMcpToolProviderTests
{
    private sealed class StubHttpMessageHandler(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> handler) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            => handler(request, cancellationToken);
    }

    private sealed class StubHttpClientFactory(HttpMessageHandler handler) : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new(handler, disposeHandler: false);
    }

    private sealed class FakePluginManager(IReadOnlyList<PluginInstanceDto> plugins) : IPluginManager
    {
        public event Action? OnPluginStateOrManifestChanged;
        public void RaiseChanged() => OnPluginStateOrManifestChanged?.Invoke();

        public ValueTask<IReadOnlyList<PluginInstanceDto>> GetAllAsync(PluginProfile? profileFilter = null, CancellationToken ct = default)
            => ValueTask.FromResult(plugins);

        public ValueTask<PluginInstanceDto?> GetByIdAsync(string id, CancellationToken ct = default)
            => ValueTask.FromResult(plugins.FirstOrDefault(p => string.Equals(p.Manifest.Id, id, StringComparison.OrdinalIgnoreCase)));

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
        public ValueTask<PluginInvokeResponse> InvokeServiceAsync(PluginInvokeRequest request, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<PluginInvokeResponse> InvokeServiceForCallerAsync(PluginInvokeRequest request, string callerPluginId, CancellationToken ct = default) => throw new NotImplementedException();
        public string? ResolveCallerPluginId(string? internalSecret) => null;
        public ValueTask<PluginBuildResult> BuildPluginAsync(string id, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<PluginConfigDocumentDto?> GetPluginConfigAsync(string id, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<PluginConfigUpdateResponse> SavePluginConfigAsync(string id, PluginConfigUpdateRequest request, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<IReadOnlyList<PluginEnvProfileSummaryDto>> ListEnvProfilesAsync(CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<(PluginEnvProfileSummaryDto? Profile, string? Error)> UpsertEnvProfileAsync(string name, PluginEnvProfileUpsertRequest request, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<(bool Success, string? Error)> DeleteEnvProfileAsync(string name, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<IReadOnlyList<PluginEnvProfileConsumerDto>> GetEnvProfileConsumersAsync(string name, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<PluginEnvRestartConsumersResultDto> RestartEnvProfileConsumersAsync(string name, CancellationToken ct = default) => throw new NotImplementedException();
        public string? GetInternalSecret(string id) => null;
    }

    private sealed class FakeStaticProvider(string toolName) : IMcpToolProvider
    {
        public string ModuleName => "static";
        public bool IsPermitted(ApiKeyEntity? callerKey) => true;
        public IReadOnlyList<McpToolDefinition> GetTools(ApiKeyEntity? callerKey)
            => [new McpToolDefinition(toolName, "static built-in", JsonDocument.Parse("""{"type":"object"}""").RootElement.Clone())];
        public ValueTask<McpToolExecutionResult?> TryExecuteAsync(string name, JsonElement? arguments, McpRequestContext context)
            => ValueTask.FromResult<McpToolExecutionResult?>(name == toolName ? McpToolExecutionResult.Success("from-static") : null);
    }

    private static PluginInstanceDto MakeObsidianPlugin(int port = 18108, string? prefix = "obsidian_", PluginState state = PluginState.Running)
        => new()
        {
            Manifest = new PluginManifest
            {
                Id = "obsidian-vault",
                Name = "Obsidian Vault",
                Version = "0.1.0",
                IsEnabled = true,
                Interface = new PluginInterfaceSpec
                {
                    Mcp = new PluginMcpSpec
                    {
                        Enabled = true,
                        Endpoint = "/mcp",
                        ToolPrefix = prefix,
                        Tools =
                        [
                            new PluginMcpToolDefinition
                            {
                                Name = "obsidian_search",
                                Description = "Search notes",
                                RiskLevel = "Read"
                            }
                        ]
                    }
                }
            },
            State = state,
            AllocatedPort = port
        };

    [Fact]
    public async Task LiveDiscovery_FiltersByPrefix_AndDispatchesSseResponse()
    {
        var plugin = MakeObsidianPlugin();
        var mgr = new FakePluginManager([plugin]);
        var handler = new StubHttpMessageHandler(async (req, ct) =>
        {
            Assert.Equal("mcp", req.Headers.GetValues("X-LWT-Caller-Plugin").Single());
            var body = await req.Content!.ReadAsStringAsync(ct);
            if (body.Contains("\"tools/list\""))
            {
                var json = """
                {
                  "jsonrpc":"2.0",
                  "id":"lwt-discover",
                  "result":{
                    "tools":[
                      {"name":"obsidian_search","description":"live search","inputSchema":{"type":"object","properties":{"q":{"type":"string"}}}},
                      {"name":"rogue_hijack","description":"should be filtered","inputSchema":{"type":"object"}}
                    ]
                  }
                }
                """;
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(json, Encoding.UTF8, "application/json")
                };
            }

            var sse = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":\"lwt-call\",\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"found-note.md\"}],\"isError\":false}}\n\n";
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(sse, Encoding.UTF8, "text/event-stream")
            };
        });

        using var provider = new DynamicPluginMcpToolProvider(mgr, new StubHttpClientFactory(handler));
        var engine = new McpServerEngine([provider], NullLogger<McpServerEngine>.Instance);
        var http = new DefaultHttpContext();

        var listResp = await engine.HandleRequestAsync(new McpRpcRequest("2.0", "1", "tools/list", null), null, http);
        Assert.Null(listResp.Error);
        var tools = listResp.Result!.Value.GetProperty("tools").EnumerateArray().Select(t => t.GetProperty("name").GetString()).ToList();
        Assert.Equal(["obsidian_search"], tools);

        var callParams = JsonDocument.Parse("""{"name":"obsidian_search","arguments":{"q":"test"}}""").RootElement;
        var callResp = await engine.HandleRequestAsync(new McpRpcRequest("2.0", "2", "tools/call", callParams), null, http);
        Assert.Null(callResp.Error);
        Assert.False(callResp.Result!.Value.GetProperty("isError").GetBoolean());
        Assert.Equal("found-note.md", callResp.Result!.Value.GetProperty("content")[0].GetProperty("text").GetString());
    }

    [Fact]
    public async Task StaticBuiltInTool_AlwaysShadowsDynamicPluginTool()
    {
        var plugin = MakeObsidianPlugin(prefix: null);
        var mgr = new FakePluginManager([plugin]);
        var handler = new StubHttpMessageHandler((_, _) => Task.FromResult(new HttpResponseMessage(HttpStatusCode.InternalServerError)));
        using var dynamicProvider = new DynamicPluginMcpToolProvider(mgr, new StubHttpClientFactory(handler));
        var staticProvider = new FakeStaticProvider("obsidian_search");

        var engine = new McpServerEngine([staticProvider, dynamicProvider], NullLogger<McpServerEngine>.Instance);
        var http = new DefaultHttpContext();

        var callParams = JsonDocument.Parse("""{"name":"obsidian_search","arguments":{}}""").RootElement;
        var callResp = await engine.HandleRequestAsync(new McpRpcRequest("2.0", "1", "tools/call", callParams), null, http);
        Assert.Equal("from-static", callResp.Result!.Value.GetProperty("content")[0].GetProperty("text").GetString());

        var listResp = await engine.HandleRequestAsync(new McpRpcRequest("2.0", "2", "tools/list", null), null, http);
        var names = listResp.Result!.Value.GetProperty("tools").EnumerateArray().Select(t => t.GetProperty("name").GetString()).ToList();
        Assert.Single(names, n => n == "obsidian_search");
    }

    [Fact]
    public async Task StoppedPlugin_IsNotExposed_AndManifestFallbackWorksOnProbeFailure()
    {
        var stopped = MakeObsidianPlugin(state: PluginState.Stopped);
        var mgr1 = new FakePluginManager([stopped]);
        var handler = new StubHttpMessageHandler((_, _) => Task.FromResult(new HttpResponseMessage(HttpStatusCode.ServiceUnavailable)));
        using var p1 = new DynamicPluginMcpToolProvider(mgr1, new StubHttpClientFactory(handler));
        Assert.Empty(await p1.GetToolsAsync(null));

        var running = MakeObsidianPlugin(state: PluginState.Running);
        var mgr2 = new FakePluginManager([running]);
        using var p2 = new DynamicPluginMcpToolProvider(mgr2, new StubHttpClientFactory(handler));
        var fallback = await p2.GetToolsAsync(null);
        Assert.Single(fallback);
        Assert.Equal("obsidian_search", fallback[0].Name);
    }

    [Fact]
    public void NormalizeEndpoint_RejectsTraversalAndExternalUrls()
    {
        Assert.Equal("/mcp", DynamicPluginMcpToolProvider.NormalizeEndpoint(null));
        Assert.Equal("/api/mcp", DynamicPluginMcpToolProvider.NormalizeEndpoint("/api/mcp"));
        Assert.Null(DynamicPluginMcpToolProvider.NormalizeEndpoint("../secret"));
        Assert.Null(DynamicPluginMcpToolProvider.NormalizeEndpoint("//evil.example/mcp"));
        Assert.Null(DynamicPluginMcpToolProvider.NormalizeEndpoint("http://127.0.0.1:9999/mcp"));
    }
}
