using System.Diagnostics;
using System.Net;
using System.Net.Http;
using System.Text.Json;
using LinuxWebTool.Infrastructure.Features.RemoteHost.Security;
using LinuxWebTool.Infrastructure.Shared.Persistence;
using LinuxWebTool.Infrastructure.Shared.Persistence.Entities;
using LinuxWebTool.WebHost.Composition;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.WebHost.Features.Nodes;

/// <summary>
/// 纳管节点探活服务：先查 /_agent/ping 获取非敏感元信息，再用已存 AgentToken 调 /_agent/invoke/health 验证鉴权。
/// 结果回写 SQLite 并返回更新后的节点状态。
/// </summary>
public sealed class ManagedNodeProbeService(
    ManagedNodeStore store,
    HostCredentialProtector protector,
    ILogger<ManagedNodeProbeService> logger)
{
    private const int ProbeTimeoutMs = 3000;
    private const string PingPath = "/_agent/ping";
    private const string AuthCheckPath = "/_agent/invoke/health";

    private static readonly HttpClient Client = new(new SocketsHttpHandler
    {
        UseProxy = false,
        AllowAutoRedirect = false,
        AutomaticDecompression = DecompressionMethods.None,
        UseCookies = false,
        ConnectTimeout = TimeSpan.FromMilliseconds(ProbeTimeoutMs),
    })
    {
        Timeout = Timeout.InfiniteTimeSpan,
    };

    public async Task<ManagedNodeProbeResult> ProbeAsync(ManagedNodeEntity entity, CancellationToken ct = default)
    {
        var endpoint = (entity.Endpoint ?? string.Empty).TrimEnd('/');
        var now = DateTime.UtcNow;
        var stopwatch = Stopwatch.StartNew();

        AgentPingResponse? ping;
        try
        {
            ping = await GetPingAsync(endpoint, ct);
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !ct.IsCancellationRequested)
        {
            logger.LogDebug(ex, "探测节点失败: {Endpoint}", endpoint);
            ping = null;
        }

        if (ping is null || !string.Equals(ping.Protocol, AgentNodeIdentity.Protocol, StringComparison.Ordinal)
            || string.IsNullOrWhiteSpace(ping.NodeId))
        {
            stopwatch.Stop();
            return await PersistAsync(entity, "offline", null, null, stopwatch.ElapsedMilliseconds, now,
                $"无法连接节点或响应协议不匹配: {endpoint}", ct);
        }

        var latency = (int)Math.Min(int.MaxValue, stopwatch.ElapsedMilliseconds);
        if (string.IsNullOrWhiteSpace(entity.NodeId))
        {
            entity.NodeId = ping.NodeId;
        }

        var token = protector.Decrypt(entity.EncryptedToken, entity.TokenNonce, entity.TokenTag);
        if (string.IsNullOrWhiteSpace(token))
        {
            if (!string.IsNullOrEmpty(entity.EncryptedToken))
            {
                return await PersistAsync(entity, "auth_failed", ping.Version, ping.OsArch, latency, now,
                    "已存令牌解密失败，请重新录入 AgentToken", ct);
            }

            return await PersistAsync(entity, "online", ping.Version, ping.OsArch, latency, now,
                "节点在线（未配置 AgentToken，未验证受保护接口）", ct);
        }

        var authState = await CheckAuthAsync(endpoint, token, ct);
        return authState switch
        {
            AuthState.Ok => await PersistAsync(entity, "online", ping.Version, ping.OsArch, latency, now, null, ct),
            AuthState.AuthFailed => await PersistAsync(entity, "auth_failed", ping.Version, ping.OsArch, latency, now,
                "节点令牌校验失败（401/403）", ct),
            _ => await PersistAsync(entity, "offline", ping.Version, ping.OsArch, latency, now,
                "节点可访问但鉴权检查异常", ct),
        };
    }

    private async Task<ManagedNodeProbeResult> PersistAsync(
        ManagedNodeEntity entity,
        string status,
        string? version,
        string? osArch,
        long latencyMs,
        DateTime seenAt,
        string? message,
        CancellationToken ct)
    {
        entity.LastStatus = status;
        entity.LastVersion = version ?? entity.LastVersion;
        entity.LastOsArch = osArch ?? entity.LastOsArch;
        entity.LastLatencyMs = (int)Math.Clamp(latencyMs, 0, int.MaxValue);
        entity.LastSeenAt = seenAt;
        try
        {
            await store.UpdateProbeResultAsync(entity);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogWarning(ex, "回写节点探活状态失败: {Id}", entity.Id);
        }

        return ToResult(entity, message);
    }

    private static async Task<AgentPingResponse?> GetPingAsync(string endpoint, CancellationToken ct)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(ProbeTimeoutMs);
        using var request = new HttpRequestMessage(HttpMethod.Get, $"{endpoint}{PingPath}");
        using var response = await Client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
        if (!response.IsSuccessStatusCode)
        {
            return null;
        }

        await using var stream = await response.Content.ReadAsStreamAsync(timeout.Token);
        return await JsonSerializer.DeserializeAsync(stream, AppJsonSerializerContext.Default.AgentPingResponse, timeout.Token);
    }

    private static async Task<AuthState> CheckAuthAsync(string endpoint, string token, CancellationToken ct)
    {
        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(ProbeTimeoutMs);
            using var request = new HttpRequestMessage(HttpMethod.Get, $"{endpoint}{AuthCheckPath}");
            request.Headers.TryAddWithoutValidation(AgentModeGateMiddleware.TokenHeaderName, token);
            using var response = await Client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
            if (response.IsSuccessStatusCode)
            {
                return AuthState.Ok;
            }

            return response.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden
                ? AuthState.AuthFailed
                : AuthState.Unavailable;
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !ct.IsCancellationRequested)
        {
            return AuthState.Unavailable;
        }
    }

    private enum AuthState
    {
        Ok,
        AuthFailed,
        Unavailable,
    }

    public static ManagedNodeProbeResult ToResult(ManagedNodeEntity entity, string? message = null) => new(
        entity.Id,
        string.IsNullOrWhiteSpace(entity.NodeId) ? null : entity.NodeId,
        entity.Name,
        entity.Endpoint,
        entity.Mode,
        !string.IsNullOrEmpty(entity.EncryptedToken),
        entity.Tags,
        entity.Remark,
        entity.LastStatus,
        entity.LastVersion,
        entity.LastOsArch,
        entity.LastLatencyMs,
        entity.LastSeenAt,
        entity.CreatedAt,
        entity.UpdatedAt,
        message);
}
