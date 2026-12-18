using LinuxWebTool.Contracts.Features.SelfUpdate.Contracts;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.Infrastructure.Features.SelfUpdate;

/// <summary>
/// 每 5s 轮询 pending.json：当策略为 WhenIdle 且连续空闲时长达到 idleGraceSeconds 时自动激活 L3 待生效槽位。
/// </summary>
public sealed class SelfUpdateActivationWorker(
    ISelfUpdateService selfUpdateService,
    ILogger<SelfUpdateActivationWorker>? logger = null) : BackgroundService
{
    private static readonly TimeSpan PollInterval = TimeSpan.FromSeconds(5);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(PollInterval);
        try
        {
            while (await timer.WaitForNextTickAsync(stoppingToken).ConfigureAwait(false))
            {
                await TickAsync(stoppingToken).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
            // 正常停机
        }
    }

    private async Task TickAsync(CancellationToken cancellationToken)
    {
        try
        {
            var status = await selfUpdateService.GetStatusAsync(cancellationToken).ConfigureAwait(false);
            var pending = status.Pending;
            if (pending is null
                || !string.Equals(pending.Policy, SelfUpdatePolicies.WhenIdle, StringComparison.OrdinalIgnoreCase)
                || string.Equals(pending.Layer, "L1", StringComparison.OrdinalIgnoreCase)
                || string.Equals(pending.Layer, "L2", StringComparison.OrdinalIgnoreCase)
                || string.Equals(pending.Layer, "L1+L2", StringComparison.OrdinalIgnoreCase))
            {
                return;
            }

            var workloads = status.Workloads;
            if (!workloads.IsIdle || workloads.IdleSinceUtc is not { } idleSince)
            {
                return;
            }
            if ((DateTimeOffset.UtcNow - idleSince).TotalSeconds < Math.Max(0, pending.IdleGraceSeconds))
            {
                return;
            }

            logger?.LogInformation("空闲窗口达标，自动激活待生效更新：slot={SlotId}", pending.SlotId);
            var result = await selfUpdateService.ActivateAsync(new ActivateUpdateRequest
            {
                SlotId = pending.SlotId,
                Policy = SelfUpdatePolicies.WhenIdle,
                IdleGraceSeconds = pending.IdleGraceSeconds,
                DetachPlugins = pending.DetachPlugins,
            }, cancellationToken).ConfigureAwait(false);
            if (!result.Success)
            {
                logger?.LogWarning("自动激活未执行：{Message}", result.Message);
            }
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            logger?.LogWarning(ex, "SelfUpdateActivationWorker 轮询失败");
        }
    }
}
