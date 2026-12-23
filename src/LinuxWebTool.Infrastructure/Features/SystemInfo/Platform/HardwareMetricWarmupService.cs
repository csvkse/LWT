namespace LinuxWebTool.Infrastructure.Features.SystemInfo.Platform;

/// <summary>启动后异步预热硬件指标缓存，并周期刷新，避免首次 GET 等待外部命令。</summary>
public sealed class HardwareMetricWarmupService(
    CachedHardwareMetricProvider metrics,
    SystemStatusOptions options) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (!options.HardwareMetricsEnabled) return;
        var interval = TimeSpan.FromSeconds(Math.Clamp(options.HardwareMetricsCacheSeconds, 2, 300));
        while (!stoppingToken.IsCancellationRequested)
        {
            try { await metrics.CollectAsync(stoppingToken).ConfigureAwait(false); }
            catch (OperationCanceledException) { break; }
            catch { /* 后台预热失败由负缓存兜底 */ }
            try { await Task.Delay(interval, stoppingToken).ConfigureAwait(false); }
            catch (OperationCanceledException) { break; }
        }
    }
}
