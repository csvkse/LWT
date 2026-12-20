using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Mcp.Contracts;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Infrastructure.Shared.Persistence.Entities;
using LinuxWebTool.Infrastructure.Shared.Support;
using LinuxWebTool.WebHost.Features.Plugins.Gateway;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.WebHost.Features.Mcp.Engine.Providers;

/// <summary>
/// 动态插件 MCP 工具提供者（Option C 平台级能力）：
/// 自动发现所有已启用、运行中且在 manifest.interface.mcp 中声明 enabled=true 的插件，
/// 合并静态工具声明与实时 JSON-RPC tools/list 探测（短 TTL 缓存，监听插件变更事件即时失效），
/// 并通过 Streamable HTTP (JSON-RPC 2.0 POST, 兼容 application/json 与 text/event-stream) 透明转发执行。
/// </summary>
public sealed partial class DynamicPluginMcpToolProvider : IDynamicMcpToolProvider, IDisposable
{
    private static readonly JsonElement DefaultEmptySchema = JsonDocument.Parse("""{"type":"object","properties":{}}""").RootElement.Clone();
    private static readonly TimeSpan CacheTtl = TimeSpan.FromSeconds(30);
    private static readonly TimeSpan DiscoveryTimeout = TimeSpan.FromSeconds(5);
    private static readonly TimeSpan CallTimeout = TimeSpan.FromSeconds(30);

    private sealed record CachedPluginTools(
        int Port,
        string Endpoint,
        DateTimeOffset ExpiresAt,
        IReadOnlyList<McpToolDefinition> Tools);

    private sealed record ToolBinding(
        string PluginId,
        int Port,
        string Endpoint,
        McpToolDefinition Definition);

    private readonly IPluginManager _pluginManager;
    private readonly IHttpClientFactory _httpClientFactory;
    private readonly ISecretScrubber? _secretScrubber;
    private readonly ILogger<DynamicPluginMcpToolProvider>? _logger;
    private readonly ConcurrentDictionary<string, CachedPluginTools> _cache = new(StringComparer.OrdinalIgnoreCase);

    public DynamicPluginMcpToolProvider(
        IPluginManager pluginManager,
        IHttpClientFactory httpClientFactory,
        ISecretScrubber? secretScrubber = null,
        ILogger<DynamicPluginMcpToolProvider>? logger = null)
    {
        _pluginManager = pluginManager;
        _httpClientFactory = httpClientFactory;
        _secretScrubber = secretScrubber;
        _logger = logger;
        _pluginManager.OnPluginStateOrManifestChanged += InvalidateCache;
    }

    public string ModuleName => "plugins";

    public bool IsPermitted(ApiKeyEntity? callerKey) => callerKey == null || callerKey.AllowPlugins;

    // 静态构建阶段返回空列表；动态工具统一由 GetToolsAsync 异步加载，避免 sync-over-async 死锁。
    public IReadOnlyList<McpToolDefinition> GetTools(ApiKeyEntity? callerKey) => [];

    public void InvalidateCache() => _cache.Clear();

    public void Dispose() => _pluginManager.OnPluginStateOrManifestChanged -= InvalidateCache;

    public async ValueTask<IReadOnlyList<McpToolDefinition>> GetToolsAsync(ApiKeyEntity? callerKey, CancellationToken ct = default)
    {
        if (!IsPermitted(callerKey))
        {
            return [];
        }

        var bindings = await DiscoverBindingsAsync(ct);
        return bindings.Values.Select(b => b.Definition).ToList();
    }

    public async ValueTask<bool> CanHandleAsync(string toolName, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(toolName))
        {
            return false;
        }

        var bindings = await DiscoverBindingsAsync(ct);
        return bindings.ContainsKey(toolName);
    }

    public async ValueTask<McpToolExecutionResult?> TryExecuteAsync(
        string toolName,
        JsonElement? arguments,
        McpRequestContext context)
    {
        var bindings = await DiscoverBindingsAsync(context.CancellationToken);
        if (!bindings.TryGetValue(toolName, out var binding))
        {
            return null;
        }

        var plugin = await _pluginManager.GetByIdAsync(binding.PluginId, context.CancellationToken);
        if (plugin is null || !plugin.Manifest.IsEnabled || plugin.State != PluginState.Running || !plugin.AllocatedPort.HasValue)
        {
            _cache.TryRemove(binding.PluginId, out _);
            return McpToolExecutionResult.Error(
                $"插件 '{binding.PluginId}' 未运行或已禁用（当前状态: {plugin?.State.ToString() ?? "未安装"}）");
        }

        var mcp = plugin.Manifest.Interface?.Mcp;
        if (mcp is null || !mcp.Enabled || !IsCallerAllowed(plugin.Manifest))
        {
            return McpToolExecutionResult.Error($"插件 '{binding.PluginId}' 未授权 MCP 调用");
        }

        var payload = BuildToolCallPayload(toolName, arguments);
        var url = $"http://127.0.0.1:{plugin.AllocatedPort.Value}{binding.Endpoint}";

        using var req = new HttpRequestMessage(HttpMethod.Post, url);
        req.Headers.TryAddWithoutValidation("X-LWT-Caller-Plugin", "mcp");
        req.Headers.TryAddWithoutValidation("Accept", "application/json, text/event-stream");
        PluginOutboundHeaderPolicy.TryInjectInternalSecret(req, plugin.InternalSecret);
        req.Content = new StringContent(payload, Encoding.UTF8, "application/json");

        try
        {
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(context.CancellationToken);
            timeoutCts.CancelAfter(CallTimeout);

            var client = _httpClientFactory.CreateClient();
            using var resp = await client.SendAsync(req, timeoutCts.Token);
            var rawBody = await resp.Content.ReadAsStringAsync(timeoutCts.Token);
            var scrubbed = Scrub(rawBody);

            if (!resp.IsSuccessStatusCode)
            {
                return McpToolExecutionResult.Error($"[HTTP {(int)resp.StatusCode}] {scrubbed}");
            }

            return ParseToolCallResponse(resp.Content.Headers.ContentType?.MediaType, scrubbed);
        }
        catch (OperationCanceledException) when (!context.CancellationToken.IsCancellationRequested)
        {
            return McpToolExecutionResult.Error($"调用插件 '{binding.PluginId}' MCP 工具 '{toolName}' 超时（>{CallTimeout.TotalSeconds:0}s）");
        }
        catch (Exception ex)
        {
            return McpToolExecutionResult.Error($"调用插件 '{binding.PluginId}' MCP 工具 '{toolName}' 失败: {Scrub(ex.Message)}");
        }
    }

    private async ValueTask<Dictionary<string, ToolBinding>> DiscoverBindingsAsync(CancellationToken ct)
    {
        var result = new Dictionary<string, ToolBinding>(StringComparer.OrdinalIgnoreCase);
        var plugins = await _pluginManager.GetAllAsync(ct: ct);

        var eligible = new List<(PluginInstanceDto Plugin, PluginMcpSpec Mcp, string Endpoint)>();
        foreach (var plugin in plugins)
        {
            var mcp = plugin.Manifest.Interface?.Mcp;
            if (mcp is null || !mcp.Enabled || !plugin.Manifest.IsEnabled || plugin.State != PluginState.Running || !plugin.AllocatedPort.HasValue)
            {
                continue;
            }
            if (!IsCallerAllowed(plugin.Manifest))
            {
                continue;
            }

            var endpoint = NormalizeEndpoint(mcp.Endpoint);
            if (endpoint is null)
            {
                _logger?.LogWarning("插件 '{PluginId}' 的 interface.mcp.endpoint 非法: {Endpoint}", plugin.Manifest.Id, mcp.Endpoint);
                continue;
            }

            eligible.Add((plugin, mcp, endpoint));
        }

        if (eligible.Count == 0)
        {
            return result;
        }

        // 并行探测各插件 MCP tools/list，彻底消除串行超时累加阻塞
        var probeTasks = eligible
            .Select(item => ResolvePluginToolsAsync(item.Plugin, item.Mcp, item.Endpoint, ct).AsTask())
            .ToArray();
        var allTools = await Task.WhenAll(probeTasks);

        for (var i = 0; i < eligible.Count; i++)
        {
            var (plugin, mcp, endpoint) = eligible[i];
            foreach (var tool in allTools[i])
            {
                if (!MatchesPrefix(tool.Name, mcp.ToolPrefix))
                {
                    _logger?.LogWarning(
                        "忽略插件 '{PluginId}' 未满足 toolPrefix '{Prefix}' 的 MCP 工具 '{Tool}'",
                        plugin.Manifest.Id, mcp.ToolPrefix, tool.Name);
                    continue;
                }

                // 首个注册者优先，避免后加载插件劫持同名工具
                result.TryAdd(tool.Name, new ToolBinding(plugin.Manifest.Id, plugin.AllocatedPort!.Value, endpoint, tool));
            }
        }

        return result;
    }

    private async ValueTask<IReadOnlyList<McpToolDefinition>> ResolvePluginToolsAsync(
        PluginInstanceDto plugin,
        PluginMcpSpec mcp,
        string endpoint,
        CancellationToken ct)
    {
        var port = plugin.AllocatedPort!.Value;
        var now = DateTimeOffset.UtcNow;

        if (_cache.TryGetValue(plugin.Manifest.Id, out var cached) &&
            cached.Port == port &&
            string.Equals(cached.Endpoint, endpoint, StringComparison.Ordinal) &&
            cached.ExpiresAt > now)
        {
            return cached.Tools;
        }

        IReadOnlyList<McpToolDefinition>? discovered = await ProbeLiveToolsAsync(
            plugin.Manifest.Id, port, endpoint, plugin.InternalSecret, ct);
        var merged = discovered is { Count: > 0 } ? discovered : ConvertDeclaredTools(mcp.Tools);
        _cache[plugin.Manifest.Id] = new CachedPluginTools(port, endpoint, now.Add(CacheTtl), merged);
        return merged;
    }

    private string Scrub(string? text) => _secretScrubber is null ? (text ?? string.Empty) : _secretScrubber.Scrub(text);
}
