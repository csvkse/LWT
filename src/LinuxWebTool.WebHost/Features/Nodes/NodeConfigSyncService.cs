using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using LinuxWebTool.Infrastructure.Features.RemoteHost.Security;
using LinuxWebTool.Infrastructure.Shared.Persistence.Entities;
using LinuxWebTool.WebHost.Composition;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.WebHost.Features.Nodes;

/// <summary>
/// 主控端远程节点配置同步编排服务（复用 /_agent/invoke/ 通道与 NodeOpsException 语义）。
/// 支持 Push / Pull 双向预检、Apply、快照查询/回滚及 P3 大体积运行时 Tar+Gzip 流式推拉。
/// </summary>
public sealed class NodeConfigSyncService(
    NodeConfigSyncEngine engine,
    NodeConfigSyncArchive archive,
    HostCredentialProtector protector,
    AgentNodeIdentity identity,
    ILogger<NodeConfigSyncService> logger)
{
    private const string AgentPrefix = "/_agent/invoke/";
    private const int DefaultTimeoutSeconds = 60;
    private const int StreamTimeoutSeconds = 900;

    private static readonly HttpClient Client = new(new SocketsHttpHandler
    {
        UseProxy = false,
        AllowAutoRedirect = false,
        AutomaticDecompression = DecompressionMethods.None,
        UseCookies = false,
        ConnectTimeout = TimeSpan.FromSeconds(5),
        EnableMultipleHttp2Connections = true,
    })
    {
        Timeout = Timeout.InfiniteTimeSpan,
    };

    public async Task<ConfigSyncCatalogResponse> GetRemoteCatalogAsync(ManagedNodeEntity entity, CancellationToken ct)
    {
        var (endpoint, token) = ResolveConnection(entity);
        var (code, body) = await SendJsonAsync(HttpMethod.Get, endpoint, token, "api/Nodes/self/config-sync/catalog", null, ct, DefaultTimeoutSeconds);
        if (!IsSuccess(code))
            throw new NodeOpsException(MapStatus(code), $"获取远端配置域目录失败: {ExtractMessage(body, $"HTTP {(int)code}")}");
        return JsonSerializer.Deserialize(body, AppJsonSerializerContext.Default.ConfigSyncCatalogResponse)
            ?? throw new NodeOpsException(StatusCodes.Status502BadGateway, "远端配置域目录格式无效");
    }

    public async Task<ConfigSyncPreviewResponse> PreviewAsync(
        ManagedNodeEntity entity,
        NodeConfigSyncPreviewRequest request,
        CancellationToken ct)
    {
        var (endpoint, token) = ResolveConnection(entity);
        var direction = NormalizeDirection(request.Direction);
        var mode = NodeConfigSyncSchema.NormalizeMode(request.Mode);
        var exportReq = new ConfigSyncExportRequest
        {
            Scopes = request.Scopes,
            PluginIds = request.PluginIds,
            IncludeSecrets = request.IncludeSecrets,
            IncludeNetworkIdentity = request.IncludeNetworkIdentity,
            IncludeAdmin = request.IncludeAdmin,
            ManifestOnly = false,
        };

        if (direction == ConfigSyncConstants.DirectionPull)
        {
            var bundle = await FetchRemoteBundleAsync(endpoint, token, exportReq, ct);
            return engine.Preview(identity.NodeId, bundle, mode, request.ConflictDecisions, direction);
        }

        // Push: export locally -> send to remote for Server-Side Dry-Run
        var localBundle = engine.ExportBundle(identity.NodeId, exportReq);
        var selfReq = new ConfigSyncSelfPreviewRequest
        {
            Bundle = localBundle,
            Mode = mode,
            ConflictDecisions = request.ConflictDecisions,
        };
        var payload = JsonSerializer.SerializeToUtf8Bytes(selfReq, AppJsonSerializerContext.Default.ConfigSyncSelfPreviewRequest);
        var (code, body) = await SendJsonAsync(HttpMethod.Post, endpoint, token, "api/Nodes/self/config-sync/preview", payload, ct, DefaultTimeoutSeconds);
        if (!IsSuccess(code))
            throw new NodeOpsException(MapStatus(code), $"远端预检失败: {ExtractMessage(body, $"HTTP {(int)code}")}");

        var resp = JsonSerializer.Deserialize(body, AppJsonSerializerContext.Default.ConfigSyncPreviewResponse)
            ?? throw new NodeOpsException(StatusCodes.Status502BadGateway, "远端预检响应格式无效");
        return resp with
        {
            Direction = direction,
            RequireTypedTarget = mode == ConfigSyncConstants.ModeReplaceFull ? entity.Name : resp.RequireTypedTarget,
        };
    }

    public async Task<ConfigSyncApplyResponse> ApplyAsync(
        ManagedNodeEntity entity,
        NodeConfigSyncApplyRequest request,
        CancellationToken ct)
    {
        var (endpoint, token) = ResolveConnection(entity);
        var direction = NormalizeDirection(request.Direction);
        var mode = NodeConfigSyncSchema.NormalizeMode(request.Mode);
        var exportReq = new ConfigSyncExportRequest
        {
            Scopes = request.Scopes,
            PluginIds = request.PluginIds,
            IncludeSecrets = request.IncludeSecrets,
            IncludeNetworkIdentity = request.IncludeNetworkIdentity,
            IncludeAdmin = request.IncludeAdmin,
            ManifestOnly = false,
        };

        ConfigSyncApplyResponse applyResp;
        if (direction == ConfigSyncConstants.DirectionPull)
        {
            var bundle = await FetchRemoteBundleAsync(endpoint, token, exportReq, ct);
            applyResp = await engine.ApplyAsync(identity.NodeId, new ConfigSyncSelfApplyRequest
            {
                Bundle = bundle,
                Mode = mode,
                ExpectedPlanDigest = request.ExpectedPlanDigest,
                ConflictDecisions = request.ConflictDecisions,
                RestartAffectedPlugins = request.RestartAffectedPlugins,
            }, ct);
        }
        else
        {
            var localBundle = engine.ExportBundle(identity.NodeId, exportReq);
            var selfReq = new ConfigSyncSelfApplyRequest
            {
                Bundle = localBundle,
                Mode = mode,
                ExpectedPlanDigest = request.ExpectedPlanDigest,
                ConflictDecisions = request.ConflictDecisions,
                RestartAffectedPlugins = request.RestartAffectedPlugins,
            };
            var payload = JsonSerializer.SerializeToUtf8Bytes(selfReq, AppJsonSerializerContext.Default.ConfigSyncSelfApplyRequest);
            var (code, body) = await SendJsonAsync(HttpMethod.Post, endpoint, token, "api/Nodes/self/config-sync/apply", payload, ct, StreamTimeoutSeconds);
            if (!IsSuccess(code))
                throw new NodeOpsException(MapStatus(code), $"远端应用配置失败: {ExtractMessage(body, $"HTTP {(int)code}")}");
            applyResp = JsonSerializer.Deserialize(body, AppJsonSerializerContext.Default.ConfigSyncApplyResponse)
                ?? throw new NodeOpsException(StatusCodes.Status502BadGateway, "远端应用响应格式无效");
        }

        // P3：如勾选大体积工作台运行时或 /root Agent 目录，紧随执行流式 tar.gz 推拉
        if (request.IncludeRuntime || request.IncludeRootAgents)
        {
            try
            {
                var streamRes = await TransferRuntimeStreamAsync(entity, new ConfigSyncRuntimeStreamRequest
                {
                    Direction = direction,
                    IncludeRuntime = request.IncludeRuntime,
                    IncludeRootAgents = request.IncludeRootAgents,
                    RuntimePluginIds = request.PluginIds,
                }, ct);
                applyResp = applyResp with
                {
                    AppliedFiles = applyResp.AppliedFiles + streamRes.TransferredFiles,
                    Message = $"{applyResp.Message}；{streamRes.Message}",
                };
            }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "P3 运行时流式同步部分失败: {NodeId}", entity.Id);
                var warns = applyResp.Warnings.ToList();
                warns.Add($"大体积运行时流式同步失败: {ex.Message}");
                applyResp = applyResp with { Warnings = warns };
            }
        }

        return applyResp;
    }

    public async Task<IReadOnlyList<ConfigSyncSnapshotInfo>> ListSnapshotsAsync(ManagedNodeEntity entity, string? direction, CancellationToken ct)
    {
        if (NormalizeDirection(direction) == ConfigSyncConstants.DirectionPull)
            return engine.ListSnapshots();

        var (endpoint, token) = ResolveConnection(entity);
        var (code, body) = await SendJsonAsync(HttpMethod.Get, endpoint, token, "api/Nodes/self/config-sync/snapshots", null, ct, DefaultTimeoutSeconds);
        if (!IsSuccess(code))
            throw new NodeOpsException(MapStatus(code), $"获取远端快照列表失败: {ExtractMessage(body, $"HTTP {(int)code}")}");
        return JsonSerializer.Deserialize(body, AppJsonSerializerContext.Default.ListConfigSyncSnapshotInfo) ?? [];
    }

    public async Task<ConfigSyncRollbackResponse> RollbackAsync(ManagedNodeEntity entity, ConfigSyncRollbackRequest request, CancellationToken ct)
    {
        if (NormalizeDirection(request.Direction) == ConfigSyncConstants.DirectionPull)
            return await engine.RollbackAsync(request.SnapshotId, request.RestartAffectedPlugins, ct);

        var (endpoint, token) = ResolveConnection(entity);
        var payload = JsonSerializer.SerializeToUtf8Bytes(request, AppJsonSerializerContext.Default.ConfigSyncRollbackRequest);
        var (code, body) = await SendJsonAsync(HttpMethod.Post, endpoint, token, "api/Nodes/self/config-sync/rollback", payload, ct, StreamTimeoutSeconds);
        if (!IsSuccess(code))
            throw new NodeOpsException(MapStatus(code), $"远端回滚失败: {ExtractMessage(body, $"HTTP {(int)code}")}");
        return JsonSerializer.Deserialize(body, AppJsonSerializerContext.Default.ConfigSyncRollbackResponse)
            ?? throw new NodeOpsException(StatusCodes.Status502BadGateway, "远端回滚响应格式无效");
    }

    /// <summary>P3：零临时大文件落盘的双向 tar.gz 流式推拉。</summary>
    public async Task<ConfigSyncRuntimeStreamResult> TransferRuntimeStreamAsync(
        ManagedNodeEntity entity,
        ConfigSyncRuntimeStreamRequest request,
        CancellationToken ct)
    {
        var (endpoint, token) = ResolveConnection(entity);
        var direction = NormalizeDirection(request.Direction);
        var query = $"?includeRuntime={request.IncludeRuntime.ToString().ToLowerInvariant()}&includeRootAgents={request.IncludeRootAgents.ToString().ToLowerInvariant()}";
        if (request.RuntimePluginIds is { Count: > 0 })
            query += "&pluginIds=" + Uri.EscapeDataString(string.Join(',', request.RuntimePluginIds));

        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeoutCts.CancelAfter(TimeSpan.FromSeconds(StreamTimeoutSeconds));

        if (direction == ConfigSyncConstants.DirectionPull)
        {
            var url = $"{endpoint}{AgentPrefix}api/Nodes/self/config-sync/runtime-archive{query}";
            using var req = new HttpRequestMessage(HttpMethod.Get, url);
            req.Headers.TryAddWithoutValidation(AgentModeGateMiddleware.TokenHeaderName, token);
            using var resp = await Client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, timeoutCts.Token);
            if (!resp.IsSuccessStatusCode)
            {
                var err = await resp.Content.ReadAsStringAsync(timeoutCts.Token);
                throw new NodeOpsException(MapStatus(resp.StatusCode), $"拉取远端运行时流失败: {ExtractMessage(err, $"HTTP {(int)resp.StatusCode}")}");
            }
            await using var stream = await resp.Content.ReadAsStreamAsync(timeoutCts.Token);
            return await archive.ImportRuntimeArchiveAsync(stream, timeoutCts.Token);
        }

        // Push: stream local tar.gz directly into remote HTTP POST body
        var pushUrl = $"{endpoint}{AgentPrefix}api/Nodes/self/config-sync/runtime-archive";
        using var pushReq = new HttpRequestMessage(HttpMethod.Post, pushUrl)
        {
            Content = new PushStreamContent(async (outStream, tokenCt) =>
            {
                await archive.ExportRuntimeArchiveAsync(outStream, request.IncludeRuntime, request.IncludeRootAgents, request.RuntimePluginIds, tokenCt);
            }, "application/gzip"),
        };
        pushReq.Headers.TryAddWithoutValidation(AgentModeGateMiddleware.TokenHeaderName, token);
        using var pushResp = await Client.SendAsync(pushReq, HttpCompletionOption.ResponseHeadersRead, timeoutCts.Token);
        var body = await pushResp.Content.ReadAsStringAsync(timeoutCts.Token);
        if (!pushResp.IsSuccessStatusCode)
            throw new NodeOpsException(MapStatus(pushResp.StatusCode), $"推送运行时流失败: {ExtractMessage(body, $"HTTP {(int)pushResp.StatusCode}")}");
        return JsonSerializer.Deserialize(body, AppJsonSerializerContext.Default.ConfigSyncRuntimeStreamResult)
            ?? throw new NodeOpsException(StatusCodes.Status502BadGateway, "远端运行时流导入响应无效");
    }

    private async Task<ConfigSyncBundle> FetchRemoteBundleAsync(string endpoint, string token, ConfigSyncExportRequest req, CancellationToken ct)
    {
        var payload = JsonSerializer.SerializeToUtf8Bytes(req, AppJsonSerializerContext.Default.ConfigSyncExportRequest);
        var (code, body) = await SendJsonAsync(HttpMethod.Post, endpoint, token, "api/Nodes/self/config-sync/export", payload, ct, StreamTimeoutSeconds);
        if (!IsSuccess(code))
            throw new NodeOpsException(MapStatus(code), $"从远端导出配置包失败: {ExtractMessage(body, $"HTTP {(int)code}")}");
        return JsonSerializer.Deserialize(body, AppJsonSerializerContext.Default.ConfigSyncBundle)
            ?? throw new NodeOpsException(StatusCodes.Status502BadGateway, "远端配置包格式无效");
    }

    private (string Endpoint, string Token) ResolveConnection(ManagedNodeEntity entity)
    {
        var endpoint = (entity.Endpoint ?? string.Empty).Trim().TrimEnd('/');
        if (string.IsNullOrWhiteSpace(endpoint))
            throw new NodeOpsException(StatusCodes.Status400BadRequest, "远程节点地址无效");
        var token = protector.Decrypt(entity.EncryptedToken, entity.TokenNonce, entity.TokenTag);
        if (string.IsNullOrWhiteSpace(token))
            throw new NodeOpsException(StatusCodes.Status400BadRequest, "远程节点未配置有效的 AgentToken");
        return (endpoint, token);
    }

    private static async Task<(HttpStatusCode Status, string Body)> SendJsonAsync(
        HttpMethod method,
        string endpoint,
        string token,
        string relativePath,
        byte[]? jsonBody,
        CancellationToken ct,
        int timeoutSeconds)
    {
        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeoutCts.CancelAfter(TimeSpan.FromSeconds(timeoutSeconds));
        var url = $"{endpoint}{AgentPrefix}{relativePath.TrimStart('/')}";
        using var req = new HttpRequestMessage(method, url);
        req.Headers.TryAddWithoutValidation(AgentModeGateMiddleware.TokenHeaderName, token);
        if (jsonBody is not null)
        {
            req.Content = new ByteArrayContent(jsonBody);
            req.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
        }
        try
        {
            using var resp = await Client.SendAsync(req, HttpCompletionOption.ResponseContentRead, timeoutCts.Token);
            var body = await resp.Content.ReadAsStringAsync(timeoutCts.Token);
            return (resp.StatusCode, body);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new NodeOpsException(StatusCodes.Status504GatewayTimeout, $"远端配置同步请求超时（{timeoutSeconds}s）");
        }
        catch (HttpRequestException ex)
        {
            throw new NodeOpsException(StatusCodes.Status502BadGateway, $"无法连接远端节点: {ex.Message}");
        }
    }

    private static bool IsSuccess(HttpStatusCode code) => (int)code is >= 200 and < 300;
    private static int MapStatus(HttpStatusCode code) => (int)code >= 400 ? (int)code : StatusCodes.Status502BadGateway;
    private static string NormalizeDirection(string? d) =>
        string.Equals(d?.Trim(), ConfigSyncConstants.DirectionPull, StringComparison.OrdinalIgnoreCase)
            ? ConfigSyncConstants.DirectionPull
            : ConfigSyncConstants.DirectionPush;

    private static string ExtractMessage(string body, string fallback)
    {
        if (string.IsNullOrWhiteSpace(body)) return fallback;
        try
        {
            using var doc = JsonDocument.Parse(body);
            if (doc.RootElement.ValueKind == JsonValueKind.Object &&
                doc.RootElement.TryGetProperty("message", out var msg) &&
                msg.ValueKind == JsonValueKind.String)
                return msg.GetString() ?? fallback;
        }
        catch { }
        return body.Length > 300 ? body[..300] : body;
    }

    /// <summary>AOT 安全的单向流式 HttpContent，避免大体积运行时归档整体入内存。</summary>
    private sealed class PushStreamContent : HttpContent
    {
        private readonly Func<Stream, CancellationToken, Task> _writer;

        public PushStreamContent(Func<Stream, CancellationToken, Task> writer, string contentType)
        {
            _writer = writer;
            Headers.ContentType = new MediaTypeHeaderValue(contentType);
        }

        protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context)
            => _writer(stream, CancellationToken.None);

        protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context, CancellationToken cancellationToken)
            => _writer(stream, cancellationToken);

        protected override bool TryComputeLength(out long length)
        {
            length = -1;
            return false;
        }
    }
}
