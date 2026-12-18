using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using LinuxWebTool.Contracts.Features.SelfUpdate.Contracts;
using LinuxWebTool.Infrastructure.Features.RemoteHost.Security;
using LinuxWebTool.Infrastructure.Shared.Persistence;
using LinuxWebTool.Infrastructure.Shared.Persistence.Entities;
using LinuxWebTool.WebHost.Composition;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.WebHost.Features.Nodes;

/// <summary>主控端节点运维上游调用异常（携带应返回给前端的 HTTP 状态码）。</summary>
public sealed class NodeOpsException(int statusCode, string message) : Exception(message)
{
    public int StatusCode { get; } = statusCode;
}

/// <summary>节点运维服务调用结果。</summary>
public sealed record NodeOpsServiceResult(bool Success, int StatusCode, NodeOpsActionResult Result);

/// <summary>
/// 主控端节点运维编排服务：聚合摘要、两阶段无损令牌轮换、模式切换、维护挂起、平滑重启、
/// 内核包双向推拉与 ReleaseBundle 升级/回滚代理。所有远端调用均走 /_agent/invoke 透明入口。
/// </summary>
public sealed class NodeOpsService(
    ManagedNodeStore store,
    HostCredentialProtector protector,
    ISelfUpdateService selfUpdateService,
    ILogger<NodeOpsService> logger)
{
    private const string AgentPrefix = "/_agent/invoke/";
    private const int DefaultTimeoutSeconds = 20;
    private const int BundleTimeoutSeconds = 600;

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

    public async Task<NodeOpsSummaryResponse> GetSummaryAsync(ManagedNodeEntity entity, CancellationToken ct)
    {
        var (endpoint, token) = ResolveConnection(entity);

        var configExchange = await SendJsonAsync(
            HttpMethod.Get, endpoint, token, "api/Nodes/self/agent-config", null, ct, DefaultTimeoutSeconds);
        if (!configExchange.IsSuccessStatusCode)
        {
            throw new NodeOpsException(MapRemoteStatus(configExchange.StatusCode),
                $"获取远端节点代理配置失败：{ExtractMessage(configExchange.Body, $"HTTP {(int)configExchange.StatusCode}")}");
        }

        var config = Deserialize(configExchange.Body, AppJsonSerializerContext.Default.SelfAgentConfigDto);
        if (config is null)
        {
            throw new NodeOpsException(StatusCodes.Status502BadGateway, "远端节点代理配置响应格式无效");
        }

        SelfUpdateStatusResponse? status = null;
        var selfUpdateAvailable = false;
        string? message = null;
        try
        {
            var statusExchange = await SendJsonAsync(
                HttpMethod.Get, endpoint, token, "api/SelfUpdate/status", null, ct, DefaultTimeoutSeconds);
            if (statusExchange.IsSuccessStatusCode)
            {
                status = Deserialize(statusExchange.Body, AppJsonSerializerContext.Default.SelfUpdateStatusResponse);
                selfUpdateAvailable = status is not null;
            }
            else
            {
                message = $"远端自更新状态不可用：{ExtractMessage(statusExchange.Body, $"HTTP {(int)statusExchange.StatusCode}")}";
            }
        }
        catch (NodeOpsException ex)
        {
            message = $"远端自更新状态不可用：{ex.Message}";
        }

        var slots = new List<RuntimeSlotInfo>();
        if (selfUpdateAvailable)
        {
            try
            {
                var slotsExchange = await SendJsonAsync(
                    HttpMethod.Get, endpoint, token, "api/SelfUpdate/slots", null, ct, DefaultTimeoutSeconds);
                if (slotsExchange.IsSuccessStatusCode)
                {
                    slots = Deserialize(slotsExchange.Body, AppJsonSerializerContext.Default.ListRuntimeSlotInfo)
                        ?? new List<RuntimeSlotInfo>();
                }
            }
            catch (NodeOpsException ex)
            {
                logger.LogDebug(ex, "读取远端节点槽位信息失败: {NodeId}", entity.Id);
            }
        }

        return new NodeOpsSummaryResponse(
            entity.Id,
            string.IsNullOrWhiteSpace(config.NodeId) ? entity.NodeId : config.NodeId,
            entity.Name,
            entity.Endpoint,
            config.Mode,
            config.IsModeLockedByEnv,
            config.MaintenancePaused,
            config.AgentInvokeEnabled,
            config.TokenSource,
            status?.CurrentVersion ?? config.Version,
            config.OsArch,
            status?.LauncherActive ?? false,
            status?.CanRollback ?? false,
            status?.State,
            status?.CurrentSlotId,
            status?.PreviousSlotId,
            status?.HotFrontendSlotId,
            slots,
            selfUpdateAvailable,
            message);
    }

    public async Task<NodeOpsServiceResult> RotateTokenAsync(ManagedNodeEntity entity, CancellationToken ct)
    {
        var (endpoint, oldToken) = ResolveConnection(entity);

        var begin = await SendJsonAsync(
            HttpMethod.Post, endpoint, oldToken, "api/Nodes/self/token/rotate-begin", null, ct, DefaultTimeoutSeconds);
        if (!begin.IsSuccessStatusCode)
        {
            return RemoteFailure(begin, "远端节点开始令牌轮换失败");
        }

        var beginPayload = Deserialize(begin.Body, AppJsonSerializerContext.Default.RotateTokenBeginResponse);
        if (beginPayload is null || string.IsNullOrWhiteSpace(beginPayload.Token))
        {
            return Fail(StatusCodes.Status502BadGateway, "远端节点未返回有效的新令牌");
        }

        var newToken = beginPayload.Token;

        // 探活：用新令牌调用远端受保护健康检查，确认宽限期双令牌已生效且通道畅通。
        var probe = await SendJsonAsync(HttpMethod.Get, endpoint, newToken, "health", null, ct, DefaultTimeoutSeconds);
        if (!probe.IsSuccessStatusCode)
        {
            return Fail(StatusCodes.Status502BadGateway,
                $"新令牌探活失败（HTTP {(int)probe.StatusCode}），已保留主控旧令牌，原连接不受影响");
        }

        var oldEncrypted = entity.EncryptedToken;
        var oldNonce = entity.TokenNonce;
        var oldTag = entity.TokenTag;
        var oldMode = entity.Mode;
        var oldUpdatedAt = entity.UpdatedAt;

        try
        {
            ApplyToken(entity, newToken);
            entity.UpdatedAt = DateTime.UtcNow;
            await store.UpdateAsync(entity);
        }
        catch (Exception ex)
        {
            RestoreToken(entity, oldEncrypted, oldNonce, oldTag, oldUpdatedAt);
            logger.LogWarning(ex, "更新主控节点新令牌失败: {NodeId}", entity.Id);
            return Fail(StatusCodes.Status500InternalServerError,
                "主控节点令牌更新失败，远端宽限期结束后请重试轮换；当前主控旧令牌保持可用");
        }

        var commitBody = Serialize(new RotateTokenCommitRequest(newToken), AppJsonSerializerContext.Default.RotateTokenCommitRequest);
        var commit = await SendJsonAsync(
            HttpMethod.Post, endpoint, newToken, "api/Nodes/self/token/rotate-commit", commitBody, ct, DefaultTimeoutSeconds);
        if (!commit.IsSuccessStatusCode)
        {
            RestoreToken(entity, oldEncrypted, oldNonce, oldTag, oldUpdatedAt);
            entity.Mode = oldMode;
            try
            {
                await store.UpdateAsync(entity);
            }
            catch (Exception ex)
            {
                logger.LogError(ex, "回滚主控节点旧令牌失败: {NodeId}", entity.Id);
            }

            return Fail(MapRemoteStatus(commit.StatusCode),
                $"远端提交令牌轮换失败，已回滚主控旧令牌：{ExtractMessage(commit.Body, $"HTTP {(int)commit.StatusCode}")}");
        }

        logger.LogInformation("节点 {NodeId} 两阶段无损令牌轮换完成", entity.Id);
        return Success(new NodeOpsActionResult(true, "令牌已通过两阶段无损轮换完成，旧令牌已失效", TokenRotated: true));
    }

    public async Task<NodeOpsServiceResult> SwitchModeAsync(ManagedNodeEntity entity, string mode, CancellationToken ct)
    {
        var (endpoint, token) = ResolveConnection(entity);
        var body = Serialize(new SetDeployModeRequest(mode), AppJsonSerializerContext.Default.SetDeployModeRequest);
        var exchange = await SendJsonAsync(
            HttpMethod.Post, endpoint, token, "api/Nodes/self/mode", body, ct, DefaultTimeoutSeconds);
        if (!exchange.IsSuccessStatusCode)
        {
            return RemoteFailure(exchange, "远端节点模式切换失败");
        }

        var config = Deserialize(exchange.Body, AppJsonSerializerContext.Default.SelfAgentConfigDto);
        var appliedMode = string.IsNullOrWhiteSpace(config?.Mode) ? mode : config!.Mode;
        entity.Mode = appliedMode;
        entity.UpdatedAt = DateTime.UtcNow;
        await store.UpdateAsync(entity);
        return Success(new NodeOpsActionResult(
            true,
            $"远端节点部署模式已切换为 {appliedMode}",
            Mode: appliedMode,
            MaintenancePaused: config?.MaintenancePaused));
    }

    public async Task<NodeOpsServiceResult> SetMaintenanceAsync(ManagedNodeEntity entity, bool paused, CancellationToken ct)
    {
        var (endpoint, token) = ResolveConnection(entity);
        var body = Serialize(new SetMaintenanceRequest(paused), AppJsonSerializerContext.Default.SetMaintenanceRequest);
        var exchange = await SendJsonAsync(
            HttpMethod.Post, endpoint, token, "api/Nodes/self/maintenance", body, ct, DefaultTimeoutSeconds);
        if (!exchange.IsSuccessStatusCode)
        {
            return RemoteFailure(exchange, "远端节点维护状态切换失败");
        }

        var config = Deserialize(exchange.Body, AppJsonSerializerContext.Default.SelfAgentConfigDto);
        var appliedPaused = config?.MaintenancePaused ?? paused;
        return Success(new NodeOpsActionResult(
            true,
            appliedPaused ? "远端节点已进入维护挂起状态" : "远端节点已恢复业务处理",
            Mode: config?.Mode,
            MaintenancePaused: appliedPaused));
    }

    public async Task<NodeOpsServiceResult> RestartAsync(ManagedNodeEntity entity, bool detachPlugins, CancellationToken ct)
    {
        var (endpoint, token) = ResolveConnection(entity);
        var body = Serialize(new RestartRequest { DetachPlugins = detachPlugins }, AppJsonSerializerContext.Default.RestartRequest);
        var exchange = await SendJsonAsync(
            HttpMethod.Post, endpoint, token, "api/SelfUpdate/restart", body, ct, DefaultTimeoutSeconds);
        if (!exchange.IsSuccessStatusCode)
        {
            return RemoteFailure(exchange, "触发远端节点平滑重启失败");
        }

        var response = Deserialize(exchange.Body, AppJsonSerializerContext.Default.RestartResponse);
        if (response is not null && !response.Accepted)
        {
            return Fail(StatusCodes.Status502BadGateway, response.Message ?? "远端节点拒绝重启请求");
        }

        return Success(new NodeOpsActionResult(
            true,
            response?.Message ?? "已触发远端节点平滑重启",
            Detail: response is null ? null : (response.LauncherActive ? "launcher" : "graceful-stop")));
    }

    public async Task<NodeOpsServiceResult> PushKernelAsync(
        ManagedNodeEntity entity,
        NodeOpsKernelRequest request,
        CancellationToken ct)
    {
        var (endpoint, token) = ResolveConnection(entity);
        var tempPath = Path.Combine(Path.GetTempPath(), "lwt-node-push-" + Guid.NewGuid().ToString("N") + ".tar.gz");
        try
        {
            BundleExportDescriptor descriptor;
            await using (var output = new FileStream(tempPath, FileMode.Create, FileAccess.Write, FileShare.Read, 81920, useAsync: true))
            {
                descriptor = await selfUpdateService.ExportBundleAsync(output, null, ct);
            }

            var query = new StringBuilder();
            query.Append("autoActivate=").Append(request.AutoActivate ? "true" : "false");
            query.Append("&detachPlugins=").Append(request.DetachPlugins ? "true" : "false");
            if (!string.IsNullOrWhiteSpace(request.UpdatePolicy))
            {
                query.Append("&updatePolicy=").Append(Uri.EscapeDataString(request.UpdatePolicy.Trim()));
            }

            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(TimeSpan.FromSeconds(BundleTimeoutSeconds));
            using var httpRequest = new HttpRequestMessage(
                HttpMethod.Post,
                BuildInvokeUri(endpoint, "api/SelfUpdate/bundle/upload-stage?" + query));
            httpRequest.Headers.TryAddWithoutValidation(AgentModeGateMiddleware.TokenHeaderName, token);
            httpRequest.Headers.TryAddWithoutValidation("X-LWT-Bundle-Sha256", descriptor.Sha256);
            await using var input = new FileStream(tempPath, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, useAsync: true);
            httpRequest.Content = new StreamContent(input);
            httpRequest.Content.Headers.ContentType = new MediaTypeHeaderValue("application/gzip");
            httpRequest.Content.Headers.ContentLength = descriptor.SizeBytes;

            using var response = await Client.SendAsync(httpRequest, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
            var responseBody = await response.Content.ReadAsStringAsync(timeout.Token);
            var bundle = Deserialize(responseBody, AppJsonSerializerContext.Default.BundleUploadStageResult);
            var success = response.IsSuccessStatusCode && (bundle?.Success ?? false);
            var message = bundle?.Message ?? ExtractMessage(responseBody, $"远端内核包入槽失败（HTTP {(int)response.StatusCode}）");
            if (!success)
            {
                var status = response.IsSuccessStatusCode ? StatusCodes.Status502BadGateway : MapRemoteStatus(response.StatusCode);
                return new NodeOpsServiceResult(false, status,
                    new NodeOpsActionResult(false, message, Bundle: bundle));
            }

            return Success(new NodeOpsActionResult(
                true,
                string.IsNullOrWhiteSpace(message) ? "本机内核包已推送至远端暂存槽位" : message,
                Detail: descriptor.Sha256,
                Bundle: bundle));
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "推送内核包至节点 {NodeId} 失败", entity.Id);
            return Fail(StatusCodes.Status502BadGateway, $"推送内核包失败：{ex.Message}");
        }
        finally
        {
            try { if (File.Exists(tempPath)) File.Delete(tempPath); } catch { }
        }
    }

    public async Task<NodeOpsServiceResult> PullKernelAsync(
        ManagedNodeEntity entity,
        NodeOpsKernelRequest request,
        CancellationToken ct)
    {
        var (endpoint, token) = ResolveConnection(entity);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(BundleTimeoutSeconds));
        try
        {
            using var httpRequest = new HttpRequestMessage(
                HttpMethod.Get,
                BuildInvokeUri(endpoint, "api/SelfUpdate/bundle/export"));
            httpRequest.Headers.TryAddWithoutValidation(AgentModeGateMiddleware.TokenHeaderName, token);
            using var response = await Client.SendAsync(httpRequest, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
            if (!response.IsSuccessStatusCode)
            {
                var errorBody = await response.Content.ReadAsStringAsync(timeout.Token);
                return new NodeOpsServiceResult(false, MapRemoteStatus(response.StatusCode),
                    new NodeOpsActionResult(false,
                        $"拉取远端内核包失败：{ExtractMessage(errorBody, $"HTTP {(int)response.StatusCode}")}"));
            }

            var expectedSha = response.Headers.TryGetValues("X-LWT-Bundle-Sha256", out var shaValues)
                ? shaValues.FirstOrDefault()
                : null;
            await using var stream = await response.Content.ReadAsStreamAsync(timeout.Token);
            var result = await selfUpdateService.StageBundleUploadAsync(
                stream,
                expectedSha,
                request.AutoActivate,
                request.UpdatePolicy,
                request.DetachPlugins,
                timeout.Token);
            var message = string.IsNullOrWhiteSpace(result.Message)
                ? (result.Success ? "已拉取远端内核包并入本机暂存槽位" : "远端内核包入槽失败")
                : result.Message;
            if (!result.Success)
            {
                var status = result.StatusCode is >= 400 and < 600 ? result.StatusCode : StatusCodes.Status502BadGateway;
                return new NodeOpsServiceResult(false, status,
                    new NodeOpsActionResult(false, message, Bundle: result));
            }

            return Success(new NodeOpsActionResult(true, message, Detail: result.Sha256, Bundle: result));
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "从节点 {NodeId} 拉取内核包失败", entity.Id);
            return Fail(StatusCodes.Status502BadGateway, $"拉取内核包失败：{ex.Message}");
        }
    }

    public async Task<NodeOpsServiceResult> UpgradeReleaseAsync(
        ManagedNodeEntity entity,
        NodeOpsUpgradeReleaseRequest request,
        CancellationToken ct)
    {
        var (endpoint, token) = ResolveConnection(entity);
        var stageRequest = new StageReleaseRequest
        {
            Tag = request.Tag,
            AssetUrl = request.AssetUrl,
            ExpectedSha256 = request.ExpectedSha256,
            ProxyPrefix = request.ProxyPrefix,
            Policy = request.Policy,
            IdleGraceSeconds = request.IdleGraceSeconds,
            AutoApplyHotLayers = request.AutoApplyHotLayers,
            DetachPlugins = request.DetachPlugins,
        };
        var body = Serialize(stageRequest, AppJsonSerializerContext.Default.StageReleaseRequest);
        var exchange = await SendJsonAsync(
            HttpMethod.Post, endpoint, token, "api/SelfUpdate/stage-release", body, ct, DefaultTimeoutSeconds * 3);
        if (!exchange.IsSuccessStatusCode)
        {
            return RemoteFailure(exchange, "远端节点 ReleaseBundle 升级暂存失败");
        }

        var stage = Deserialize(exchange.Body, AppJsonSerializerContext.Default.StageUpdateResponse);
        if (stage is null)
        {
            return Fail(StatusCodes.Status502BadGateway, "远端节点升级响应格式无效");
        }

        if (!stage.Success)
        {
            return new NodeOpsServiceResult(false, StatusCodes.Status400BadRequest,
                new NodeOpsActionResult(false, string.IsNullOrWhiteSpace(stage.Message) ? "远端 ReleaseBundle 暂存失败" : stage.Message, Stage: stage));
        }

        var message = stage.Message;
        if (request.AutoActivate && !string.IsNullOrWhiteSpace(stage.SlotId))
        {
            var activateBody = Serialize(
                new ActivateUpdateRequest
                {
                    SlotId = stage.SlotId,
                    Policy = request.Policy,
                    IdleGraceSeconds = request.IdleGraceSeconds,
                    DetachPlugins = request.DetachPlugins,
                },
                AppJsonSerializerContext.Default.ActivateUpdateRequest);
            var activateExchange = await SendJsonAsync(
                HttpMethod.Post, endpoint, token, "api/SelfUpdate/activate", activateBody, ct, DefaultTimeoutSeconds);
            if (!activateExchange.IsSuccessStatusCode)
            {
                return RemoteFailure(activateExchange, "远端节点已暂存但激活失败", stage);
            }

            var activation = Deserialize(activateExchange.Body, AppJsonSerializerContext.Default.ActivateUpdateResponse);
            if (activation is null || !activation.Success)
            {
                return new NodeOpsServiceResult(false, StatusCodes.Status400BadRequest,
                    new NodeOpsActionResult(false, activation?.Message ?? "远端节点激活失败", Stage: stage));
            }

            message = string.IsNullOrWhiteSpace(activation.Message) ? message : activation.Message;
        }

        return Success(new NodeOpsActionResult(
            true,
            string.IsNullOrWhiteSpace(message) ? "远端节点 ReleaseBundle 升级已受理" : message,
            Detail: stage.SlotId,
            Stage: stage));
    }

    public async Task<NodeOpsServiceResult> RollbackAsync(
        ManagedNodeEntity entity,
        NodeOpsRollbackRequest request,
        CancellationToken ct)
    {
        var (endpoint, token) = ResolveConnection(entity);
        var body = Serialize(
            new RollbackUpdateRequest
            {
                TargetSlotId = request.TargetSlotId,
                RestoreDatabase = request.RestoreDatabase,
                Force = request.Force,
            },
            AppJsonSerializerContext.Default.RollbackUpdateRequest);
        var exchange = await SendJsonAsync(
            HttpMethod.Post, endpoint, token, "api/SelfUpdate/rollback", body, ct, DefaultTimeoutSeconds);
        if (!exchange.IsSuccessStatusCode)
        {
            return RemoteFailure(exchange, "远端节点槽位回滚失败");
        }

        var rollback = Deserialize(exchange.Body, AppJsonSerializerContext.Default.RollbackUpdateResponse);
        if (rollback is null)
        {
            return Fail(StatusCodes.Status502BadGateway, "远端节点回滚响应格式无效");
        }

        return new NodeOpsServiceResult(
            rollback.Success,
            rollback.Success ? StatusCodes.Status200OK : StatusCodes.Status400BadRequest,
            new NodeOpsActionResult(
                rollback.Success,
                string.IsNullOrWhiteSpace(rollback.Message) ? (rollback.Success ? "远端节点槽位回滚已受理" : "远端节点槽位回滚失败") : rollback.Message,
                Detail: rollback.TargetSlotId,
                Rollback: rollback));
    }

    private (string Endpoint, string Token) ResolveConnection(ManagedNodeEntity entity)
    {
        var endpoint = (entity.Endpoint ?? string.Empty).Trim().TrimEnd('/');
        if (string.IsNullOrWhiteSpace(endpoint))
        {
            throw new NodeOpsException(StatusCodes.Status400BadRequest, "远程节点地址无效");
        }

        var token = protector.Decrypt(entity.EncryptedToken, entity.TokenNonce, entity.TokenTag);
        if (string.IsNullOrWhiteSpace(token))
        {
            throw new NodeOpsException(StatusCodes.Status400BadRequest, "远程节点未配置有效的 AgentToken");
        }

        return (endpoint, token);
    }

    private void ApplyToken(ManagedNodeEntity entity, string token)
    {
        var (cipher, nonce, tag) = protector.Encrypt(token);
        entity.EncryptedToken = cipher;
        entity.TokenNonce = nonce;
        entity.TokenTag = tag;
    }

    private static void RestoreToken(
        ManagedNodeEntity entity,
        string? encrypted,
        string? nonce,
        string? tag,
        DateTime oldUpdatedAt)
    {
        entity.EncryptedToken = encrypted;
        entity.TokenNonce = nonce;
        entity.TokenTag = tag;
        entity.UpdatedAt = oldUpdatedAt;
    }

    private static async Task<RemoteExchange> SendJsonAsync(
        HttpMethod method,
        string endpoint,
        string token,
        string targetPath,
        string? jsonBody,
        CancellationToken ct,
        int timeoutSeconds)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(timeoutSeconds));
        try
        {
            using var request = new HttpRequestMessage(method, BuildInvokeUri(endpoint, targetPath));
            request.Headers.TryAddWithoutValidation(AgentModeGateMiddleware.TokenHeaderName, token);
            if (jsonBody is not null)
            {
                request.Content = new StringContent(jsonBody, Encoding.UTF8, "application/json");
            }

            using var response = await Client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
            var body = await response.Content.ReadAsStringAsync(timeout.Token);
            return new RemoteExchange(response.StatusCode, body);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (OperationCanceledException)
        {
            throw new NodeOpsException(StatusCodes.Status504GatewayTimeout, "远端节点响应超时");
        }
        catch (Exception ex) when (ex is HttpRequestException or IOException)
        {
            throw new NodeOpsException(StatusCodes.Status502BadGateway, $"无法连接远端节点：{ex.Message}");
        }
    }

    private static string BuildInvokeUri(string endpoint, string targetPath) =>
        endpoint.TrimEnd('/') + AgentPrefix + targetPath.TrimStart('/');

    private static T? Deserialize<T>(string json, JsonTypeInfo<T> typeInfo)
    {
        if (string.IsNullOrWhiteSpace(json))
        {
            return default;
        }

        try
        {
            return JsonSerializer.Deserialize(json, typeInfo);
        }
        catch (JsonException)
        {
            return default;
        }
    }

    private static string Serialize<T>(T value, JsonTypeInfo<T> typeInfo) =>
        JsonSerializer.Serialize(value, typeInfo);

    private static string ExtractMessage(string? body, string fallback)
    {
        if (string.IsNullOrWhiteSpace(body))
        {
            return fallback;
        }

        try
        {
            using var doc = JsonDocument.Parse(body);
            if (doc.RootElement.ValueKind == JsonValueKind.Object)
            {
                foreach (var name in new[] { "message", "Message", "error", "Error" })
                {
                    if (doc.RootElement.TryGetProperty(name, out var prop) && prop.ValueKind == JsonValueKind.String)
                    {
                        var value = prop.GetString();
                        if (!string.IsNullOrWhiteSpace(value))
                        {
                            return value!;
                        }
                    }
                }
            }
        }
        catch (JsonException)
        {
            // 非 JSON 响应按兜底文案处理。
        }

        return fallback;
    }

    private static int MapRemoteStatus(HttpStatusCode statusCode)
    {
        var code = (int)statusCode;
        return code is 400 or 401 or 403 or 404 or 409 or 422 or 429 ? code : StatusCodes.Status502BadGateway;
    }

    private static NodeOpsServiceResult RemoteFailure(RemoteExchange exchange, string fallback, StageUpdateResponse? stage = null)
    {
        var status = MapRemoteStatus(exchange.StatusCode);
        var message = ExtractMessage(exchange.Body, $"{fallback}（HTTP {(int)exchange.StatusCode}）");
        return new NodeOpsServiceResult(false, status, new NodeOpsActionResult(false, message, Stage: stage));
    }

    private static NodeOpsServiceResult Success(NodeOpsActionResult result) =>
        new(true, StatusCodes.Status200OK, result);

    private static NodeOpsServiceResult Fail(int statusCode, string message) =>
        new(false, statusCode, new NodeOpsActionResult(false, message));

    private readonly record struct RemoteExchange(HttpStatusCode StatusCode, string Body)
    {
        public bool IsSuccessStatusCode => (int)StatusCode is >= 200 and <= 299;
    }
}
