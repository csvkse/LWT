using System.Collections.Concurrent;
using System.Diagnostics;
using LinuxWebTool.Contracts.Features.RemoteHost.Contracts;
using LinuxWebTool.Contracts.Features.SystemStatus.Contracts;
using LinuxWebTool.Infrastructure.Features.RemoteHost.Adapters;
using LinuxWebTool.Infrastructure.Shared.Persistence.Entities;
using Microsoft.Extensions.Logging;
using Renci.SshNet.Common;

namespace LinuxWebTool.Infrastructure.Features.RemoteHost.Metrics;

public sealed class RemoteHostMetricsOptions
{
    public bool MetricsEnabled { get; set; } = true;
    public int MetricsCacheSeconds { get; set; } = 15;
    public int MetricsTimeoutSeconds { get; set; } = 8;
    public int MetricsConnectTimeoutSeconds { get; set; } = 10;
    public int MetricsMaxConcurrency { get; set; } = 4;
    public int MetricsOutputMaxBytes { get; set; } = 262144;
    public int NegativeCacheSeconds { get; set; } = 10;
}

/// <summary>
/// 无 Agent 只读远程指标采集服务：
/// - 固定只读脚本单次 SSH Exec；
/// - TTL 缓存 + 负缓存 + 每主机单飞 + 全局并发上限；
/// - 超时/失败静默降级，返回空指标 + warnings，不抛出 500；
/// - 过期缓存可返回 stale 旧值，避免阻塞请求线程。
/// </summary>
public sealed class RemoteHostMetricsService(
    RemoteHostClientFactory factory,
    RemoteHostMetricsOptions options,
    ILogger<RemoteHostMetricsService> logger)
{
    private sealed class CacheEntry
    {
        public required RemoteHostMetricsSnapshot Snapshot { get; set; }
        public DateTimeOffset ExpiresAt { get; set; }
    }

    private readonly ConcurrentDictionary<string, CacheEntry> _cache = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, Lazy<Task<RemoteHostMetricsSnapshot>>> _inFlight = new(StringComparer.OrdinalIgnoreCase);
    private readonly SemaphoreSlim _concurrency = new(Math.Max(1, options.MetricsMaxConcurrency), Math.Max(1, options.MetricsMaxConcurrency));

    public void Invalidate(string hostId) => _cache.TryRemove(hostId, out _);

    public async Task<RemoteHostMetricsSnapshot> GetSnapshotAsync(
        RemoteHostEntity entity,
        bool force = false,
        CancellationToken cancellationToken = default)
    {
        if (!options.MetricsEnabled)
        {
            return Empty(entity.Id, disabled: true, warnings: ["metrics_disabled"], errorCode: null);
        }
        if (!entity.Enabled || !entity.MonitorEnabled)
        {
            return Empty(entity.Id, disabled: true, warnings: ["monitor_disabled"], errorCode: null);
        }

        var now = DateTimeOffset.UtcNow;
        var hasCache = _cache.TryGetValue(entity.Id, out var cached);
        if (!force && hasCache && cached!.ExpiresAt > now)
        {
            return cached.Snapshot;
        }

        var lazy = _inFlight.GetOrAdd(entity.Id, _ => new Lazy<Task<RemoteHostMetricsSnapshot>>(
            () => CollectAndStoreAsync(entity), LazyThreadSafetyMode.ExecutionAndPublication));

        var commandTimeoutSeconds = Math.Clamp(options.MetricsTimeoutSeconds, 1, 30);
        var connectTimeoutSeconds = Math.Clamp(options.MetricsConnectTimeoutSeconds, 1, 30);
        var timeoutMs = (connectTimeoutSeconds + commandTimeoutSeconds) * 1000 + 800;
        var completed = await Task.WhenAny(lazy.Value, Task.Delay(timeoutMs, cancellationToken)).ConfigureAwait(false);
        if (completed == lazy.Value)
        {
            try { return await lazy.Value.ConfigureAwait(false); }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "远程指标采集失败: {HostId}", entity.Id);
                return hasCache
                    ? WithStale(cached!.Snapshot)
                    : Empty(entity.Id, disabled: false, warnings: ["collect_failed"], errorCode: "collect_failed", errorType: ex.GetType().Name);
            }
            finally
            {
                _inFlight.TryRemove(new KeyValuePair<string, Lazy<Task<RemoteHostMetricsSnapshot>>>(entity.Id, lazy));
            }
        }

        cancellationToken.ThrowIfCancellationRequested();
        return hasCache
            ? WithStale(cached!.Snapshot)
            : Empty(entity.Id, disabled: false, warnings: ["collect_timeout"], errorCode: "collect_timeout",
                diagnostics: [$"metrics_command_timeout:{commandTimeoutSeconds}s"]);
    }

    private async Task<RemoteHostMetricsSnapshot> CollectAndStoreAsync(RemoteHostEntity entity)
    {
        await _concurrency.WaitAsync().ConfigureAwait(false);
        try
        {
            var sw = Stopwatch.StartNew();
            var timeoutSeconds = Math.Clamp(options.MetricsTimeoutSeconds, 1, 30);
            var connectTimeoutSeconds = Math.Clamp(options.MetricsConnectTimeoutSeconds, 1, 30);
            var timeout = TimeSpan.FromSeconds(timeoutSeconds);
            var connectTimeout = TimeSpan.FromSeconds(connectTimeoutSeconds);
            RemoteHostMetricsSnapshot snapshot;
            try
            {
                await using var adapter = factory.CreateAdapter(entity);
                using var cts = new CancellationTokenSource(connectTimeout + timeout + TimeSpan.FromSeconds(1));
                var response = await adapter.ExecuteCommandAsync(RemoteHostMetricsScript.LinuxReadOnly, timeout, cts.Token, connectTimeout).ConfigureAwait(false);
                sw.Stop();
                var rawOutput = response.Output ?? string.Empty;
                var maxBytes = Math.Clamp(options.MetricsOutputMaxBytes, 4096, 4 * 1024 * 1024);
                var truncated = rawOutput.Length > maxBytes;
                if (truncated) rawOutput = rawOutput[..maxBytes];
                var parsed = RemoteHostMetricsParser.Parse(rawOutput);
                var warnings = parsed.Warnings.ToList();
                if (truncated) warnings.Add("output_truncated");
                var diagnostics = new List<string>
                {
                    $"command_timeout:{timeoutSeconds}s",
                    $"duration_ms:{sw.ElapsedMilliseconds}"
                };
                if (!string.IsNullOrWhiteSpace(response.ErrorOutput))
                {
                    diagnostics.Add("stderr_present");
                }
                var partial = parsed.Partial || truncated;
                var errorCode = parsed.Metrics.Count == 0 ? (parsed.ErrorCode ?? "collect_failed") : parsed.ErrorCode;
                snapshot = new RemoteHostMetricsSnapshot(
                    entity.Id, DateTimeOffset.UtcNow, sw.ElapsedMilliseconds,
                    Stale: false, Partial: partial, Disabled: false,
                    Warnings: warnings, Metrics: parsed.Metrics,
                    ErrorCode: errorCode,
                    Diagnostics: diagnostics,
                    Engine: "ssh-exec");

                if (partial && parsed.Metrics.Count > 0)
                {
                    logger.LogInformation("远程主机指标部分采集成功: {HostId}, DurationMs={DurationMs}, Warnings={Warnings}",
                        entity.Id, sw.ElapsedMilliseconds, string.Join(',', warnings));
                }
            }
            catch (Exception ex) when (ex is not OutOfMemoryException)
            {
                sw.Stop();
                var isTimeout = ex is SshOperationTimeoutException or TimeoutException or TaskCanceledException or OperationCanceledException;
                var errorCode = isTimeout ? "collect_timeout" : "collect_failed";
                logger.LogWarning(ex,
                    "远程主机指标采集异常: {HostId}, DurationMs={DurationMs}, TimeoutSeconds={TimeoutSeconds}, ErrorType={ErrorType}",
                    entity.Id, sw.ElapsedMilliseconds, timeoutSeconds, ex.GetType().Name);
                snapshot = new RemoteHostMetricsSnapshot(
                    entity.Id, DateTimeOffset.UtcNow, sw.ElapsedMilliseconds,
                    Stale: false, Partial: true, Disabled: false,
                    Warnings: [errorCode], Metrics: [],
                    ErrorCode: errorCode,
                    Diagnostics: [$"error_type:{ex.GetType().Name}", $"command_timeout:{timeoutSeconds}s"],
                    Engine: "ssh-exec");
            }

            var ttlSeconds = snapshot.Metrics.Count == 0
                ? Math.Clamp(options.NegativeCacheSeconds, 3, 600)
                : Math.Clamp(options.MetricsCacheSeconds, 1, 600);
            _cache[entity.Id] = new CacheEntry
            {
                Snapshot = snapshot,
                ExpiresAt = DateTimeOffset.UtcNow.AddSeconds(ttlSeconds)
            };
            return snapshot;
        }
        finally
        {
            _concurrency.Release();
        }
    }

    private static RemoteHostMetricsSnapshot WithStale(RemoteHostMetricsSnapshot snapshot) => snapshot with { Stale = true };

    private static RemoteHostMetricsSnapshot Empty(
        string hostId,
        bool disabled,
        IReadOnlyList<string> warnings,
        string? errorCode = null,
        IReadOnlyList<string>? diagnostics = null,
        string? errorType = null)
    {
        var diag = diagnostics ?? (errorType != null ? new[] { $"error_type:{errorType}" } : null);
        return new(
            hostId, DateTimeOffset.UtcNow, 0, Stale: false, Partial: true, Disabled: disabled,
            Warnings: warnings, Metrics: [], ErrorCode: errorCode, Diagnostics: diag, Engine: "ssh-exec");
    }
}
