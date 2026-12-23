using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net.Sockets;
using LinuxWebTool.Infrastructure.Shared.Persistence.Entities;

namespace LinuxWebTool.Infrastructure.Features.RemoteHost.Status;

public enum RemoteHostReachability
{
    Unknown,
    Checking,
    Online,
    Offline,
    AuthFailed,
    Disabled
}

public sealed record RemoteHostProbeSnapshot(
    string HostId,
    RemoteHostReachability Status,
    int? LatencyMs,
    string? StatusText,
    DateTimeOffset CheckedAt,
    int ConsecutiveFailures = 0,
    int? HandshakeMs = null);

public sealed class RemoteHostProbeOptions
{
    public bool AliveProbeEnabled { get; set; } = true;
    public int AliveProbeIntervalSeconds { get; set; } = 60;
    public int AliveProbeTimeoutSeconds { get; set; } = 3;
    public int AliveProbeMaxConcurrency { get; set; } = 6;
    public int StatusCacheSeconds { get; set; } = 60;
}

/// <summary>
/// 远程主机轻量 TCP 连通性探测与状态缓存。不验证凭据，避免触发 sshd 锁定；
/// 采用 TTL 缓存 + 单飞 + 信号量并发上限，防止探测风暴。
/// </summary>
public sealed class RemoteHostStatusService(RemoteHostProbeOptions options)
{
    private sealed class Entry
    {
        public required RemoteHostProbeSnapshot Snapshot { get; set; }
        public DateTimeOffset ExpiresAt { get; set; }
    }

    private readonly ConcurrentDictionary<string, Entry> _cache = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, Lazy<Task<RemoteHostProbeSnapshot>>> _inFlight = new(StringComparer.OrdinalIgnoreCase);
    private readonly SemaphoreSlim _concurrency = new(Math.Max(1, options.AliveProbeMaxConcurrency), Math.Max(1, options.AliveProbeMaxConcurrency));

    public RemoteHostProbeSnapshot? GetSnapshot(string hostId, bool enabled = true)
    {
        if (!enabled)
        {
            return new RemoteHostProbeSnapshot(hostId, RemoteHostReachability.Disabled, null, "已停用", DateTimeOffset.UtcNow);
        }
        return _cache.TryGetValue(hostId, out var entry) ? entry.Snapshot : null;
    }

    public void Invalidate(string hostId) => _cache.TryRemove(hostId, out _);

    public void Clear() => _cache.Clear();

    public void SetAuthProbeResult(string hostId, bool success, int? latencyMs, string? error, int? handshakeMs = null)
    {
        var now = DateTimeOffset.UtcNow;
        var snapshot = new RemoteHostProbeSnapshot(
            hostId,
            success ? RemoteHostReachability.Online : RemoteHostReachability.AuthFailed,
            success ? latencyMs : null,
            success ? "认证成功" : (string.IsNullOrWhiteSpace(error) ? "认证失败" : error),
            now,
            success ? 0 : 1,
            success ? handshakeMs : null);
        Store(hostId, snapshot, now);
    }

    public async Task<RemoteHostProbeSnapshot> ProbeAsync(RemoteHostEntity entity, bool force = false, CancellationToken cancellationToken = default)
    {
        if (!entity.Enabled)
        {
            var disabled = new RemoteHostProbeSnapshot(entity.Id, RemoteHostReachability.Disabled, null, "已停用", DateTimeOffset.UtcNow);
            return disabled;
        }

        if (!options.AliveProbeEnabled && !force)
        {
            return _cache.TryGetValue(entity.Id, out var cached)
                ? cached.Snapshot
                : new RemoteHostProbeSnapshot(entity.Id, RemoteHostReachability.Unknown, null, "探测已关闭", DateTimeOffset.UtcNow);
        }

        var now = DateTimeOffset.UtcNow;
        if (!force && _cache.TryGetValue(entity.Id, out var entry) && entry.ExpiresAt > now)
        {
            return entry.Snapshot;
        }

        var lazy = _inFlight.GetOrAdd(entity.Id, _ => new Lazy<Task<RemoteHostProbeSnapshot>>(
            () => RunProbeAsync(entity, cancellationToken), LazyThreadSafetyMode.ExecutionAndPublication));
        try
        {
            return await lazy.Value.ConfigureAwait(false);
        }
        finally
        {
            _inFlight.TryRemove(new KeyValuePair<string, Lazy<Task<RemoteHostProbeSnapshot>>>(entity.Id, lazy));
        }
    }

    private async Task<RemoteHostProbeSnapshot> RunProbeAsync(RemoteHostEntity entity, CancellationToken cancellationToken)
    {
        await _concurrency.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var timeout = TimeSpan.FromSeconds(Math.Clamp(options.AliveProbeTimeoutSeconds, 1, 15));
            var result = await ProbeTcpAsync(entity.Host, entity.Port, timeout, cancellationToken).ConfigureAwait(false);
            var now = DateTimeOffset.UtcNow;
            var previous = _cache.TryGetValue(entity.Id, out var prior) ? prior.Snapshot : null;

            RemoteHostProbeSnapshot snapshot;
            if (result.Online)
            {
                snapshot = new RemoteHostProbeSnapshot(entity.Id, RemoteHostReachability.Online, result.LatencyMs, "在线", now, 0);
            }
            else
            {
                // 后台探测连续 2 次失败才从 Online 降为 Offline，避免瞬时抖动误报；从未在线直接标记 Offline。
                var failures = (previous?.ConsecutiveFailures ?? (previous?.Status == RemoteHostReachability.Offline ? 1 : 0)) + 1;
                var wasOnline = previous?.Status == RemoteHostReachability.Online;
                var status = wasOnline && failures < 2 ? RemoteHostReachability.Online : RemoteHostReachability.Offline;
                snapshot = new RemoteHostProbeSnapshot(
                    entity.Id,
                    status,
                    status == RemoteHostReachability.Online ? previous?.LatencyMs : null,
                    status == RemoteHostReachability.Online ? "在线" : (result.Error ?? "不可达"),
                    now,
                    failures);
            }

            Store(entity.Id, snapshot, now);
            return snapshot;
        }
        finally
        {
            _concurrency.Release();
        }
    }

    private void Store(string hostId, RemoteHostProbeSnapshot snapshot, DateTimeOffset now)
    {
        var ttl = TimeSpan.FromSeconds(Math.Clamp(options.StatusCacheSeconds, 5, 600));
        _cache[hostId] = new Entry { Snapshot = snapshot, ExpiresAt = now.Add(ttl) };
    }

    public static async Task<(bool Online, int? LatencyMs, string? Error)> ProbeTcpAsync(
        string host,
        int port,
        TimeSpan timeout,
        CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrWhiteSpace(host) || port is < 1 or > 65535)
        {
            return (false, null, "无效的主机地址或端口");
        }

        var sw = Stopwatch.StartNew();
        try
        {
            using var client = new TcpClient();
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            linked.CancelAfter(timeout);
            await client.ConnectAsync(host.Trim(), port, linked.Token).ConfigureAwait(false);
            sw.Stop();
            return (true, (int)sw.ElapsedMilliseconds, null);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            return (false, null, "连接超时");
        }
        catch (Exception ex) when (ex is SocketException or IOException or InvalidOperationException)
        {
            return (false, null, ex.Message);
        }
    }
}

public static class RemoteHostReachabilityExtensions
{
    public static string ToWireString(this RemoteHostReachability status) => status switch
    {
        RemoteHostReachability.Online => "online",
        RemoteHostReachability.Offline => "offline",
        RemoteHostReachability.AuthFailed => "authFailed",
        RemoteHostReachability.Checking => "checking",
        RemoteHostReachability.Disabled => "disabled",
        _ => "unknown"
    };

    public static string ToDisplayText(this RemoteHostReachability status) => status switch
    {
        RemoteHostReachability.Online => "在线",
        RemoteHostReachability.Offline => "离线",
        RemoteHostReachability.AuthFailed => "认证失败",
        RemoteHostReachability.Checking => "检测中",
        RemoteHostReachability.Disabled => "已停用",
        _ => "未检测"
    };
}
