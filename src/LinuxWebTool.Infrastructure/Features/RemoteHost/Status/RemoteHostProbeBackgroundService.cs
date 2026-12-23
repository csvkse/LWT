using LinuxWebTool.Infrastructure.Shared.Persistence;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.Infrastructure.Features.RemoteHost.Status;

/// <summary>后台周期探测启用且开启监控的远程主机连通状态（仅 TCP 轻探）。</summary>
public sealed class RemoteHostProbeBackgroundService(
    RemoteHostStore store,
    RemoteHostStatusService statusService,
    RemoteHostProbeOptions options,
    ILogger<RemoteHostProbeBackgroundService> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (!options.AliveProbeEnabled) return;
        var interval = TimeSpan.FromSeconds(Math.Clamp(options.AliveProbeIntervalSeconds, 10, 3600));
        // 启动延迟，避免与主机启动初始化抢占资源
        try { await Task.Delay(TimeSpan.FromSeconds(5), stoppingToken).ConfigureAwait(false); }
        catch (OperationCanceledException) { return; }

        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                var hosts = (await store.GetAllAsync().ConfigureAwait(false))
                    .Where(h => h.Enabled && h.MonitorEnabled)
                    .ToList();
                await Task.WhenAll(hosts.Select(async host =>
                {
                    try { await statusService.ProbeAsync(host, force: true, stoppingToken).ConfigureAwait(false); }
                    catch (Exception ex) when (ex is not OperationCanceledException)
                    {
                        logger.LogDebug(ex, "后台探测远程主机失败: {HostId}", host.Id);
                    }
                })).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                logger.LogDebug(ex, "远程主机后台探测循环异常");
            }

            try { await Task.Delay(interval, stoppingToken).ConfigureAwait(false); }
            catch (OperationCanceledException) { break; }
        }
    }
}
