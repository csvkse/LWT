using LinuxWebTool.Contracts.Features.SelfUpdate.Contracts;
using LinuxWebTool.Contracts.Features.Terminal.Contracts;
using LinuxWebTool.Infrastructure.Features.BackupSync.Progress;
using LinuxWebTool.Infrastructure.Features.Scheduling.Adapters;
using LinuxWebTool.Infrastructure.Features.Transcode.Adapters;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.Infrastructure.Features.SelfUpdate;

/// <summary>
/// 活跃任务探针：聚合 PTY 会话、转码任务、备份同步、定时调度作业与活动 HTTP 请求。
/// 维护连续空闲起点 idleSinceUtc，供 WhenIdle 自动激活策略使用。
/// </summary>
public sealed class ActiveWorkloadService(
    IPtySessionManager ptySessionManager,
    TranscodeQueueService transcodeQueueService,
    BackupProgressTracker backupProgressTracker,
    IScheduleManager scheduleManager,
    IActiveRequestTracker activeRequestTracker,
    ILogger<ActiveWorkloadService>? logger = null,
    TimeProvider? timeProvider = null) : IActiveWorkloadService
{
    private readonly TimeProvider _time = timeProvider ?? TimeProvider.System;
    private readonly object _idleLock = new();
    private DateTimeOffset? _idleSinceUtc;

    public async Task<ActiveWorkloadSnapshot> GetSnapshotAsync(CancellationToken cancellationToken = default)
    {
        var items = new List<WorkloadItem>();

        AddIfActive(items, "pty", CollectPtyItems());
        AddIfActive(items, "transcode", CollectTranscodeItems());
        AddIfActive(items, "backup", CollectBackupItems());
        AddIfActive(items, "schedule", await CollectScheduleItemsAsync(cancellationToken).ConfigureAwait(false));

        var activeRequests = activeRequestTracker.ActiveCount;
        if (activeRequests > 0)
        {
            items.Add(new WorkloadItem
            {
                Category = "http",
                Count = activeRequests,
                Summary = $"{activeRequests} 个进行中的 HTTP 请求",
            });
        }

        var total = items.Sum(item => item.Count);
        var now = _time.GetUtcNow();
        DateTimeOffset? idleSince;
        lock (_idleLock)
        {
            if (total > 0)
            {
                _idleSinceUtc = null;
                idleSince = null;
            }
            else
            {
                _idleSinceUtc ??= now;
                idleSince = _idleSinceUtc;
            }
        }

        return new ActiveWorkloadSnapshot
        {
            IsIdle = total == 0,
            TotalActive = total,
            IdleSinceUtc = idleSince,
            Items = items,
        };
    }

    private static void AddIfActive(List<WorkloadItem> items, string _, WorkloadItem? item)
    {
        if (item is null || item.Count <= 0)
        {
            return;
        }
        items.Add(item);
    }

    private WorkloadItem? CollectPtyItems()
    {
        try
        {
            var sessions = ptySessionManager.ListSessions()
                .Where(session => string.Equals(session.State, "RunningAttached", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(session.State, "RunningDetached", StringComparison.OrdinalIgnoreCase))
                .ToArray();
            if (sessions.Length == 0)
            {
                return null;
            }

            var names = sessions
                .Select(session => string.IsNullOrWhiteSpace(session.Name) ? session.SessionId : session.Name)
                .Take(5)
                .ToArray();
            var suffix = sessions.Length > names.Length ? $" 等 {sessions.Length} 个" : "";
            return new WorkloadItem
            {
                Category = "pty",
                Count = sessions.Length,
                Summary = $"活跃终端会话：{string.Join("、", names)}{suffix}",
            };
        }
        catch (Exception ex)
        {
            logger?.LogDebug(ex, "采集 PTY 活跃会话失败");
            return null;
        }
    }

    private WorkloadItem? CollectTranscodeItems()
    {
        var count = transcodeQueueService.RunningCount;
        if (count <= 0)
        {
            return null;
        }
        return new WorkloadItem
        {
            Category = "transcode",
            Count = count,
            Summary = $"{count} 个媒体转码任务正在执行",
        };
    }

    private WorkloadItem? CollectBackupItems()
    {
        try
        {
            var active = backupProgressTracker.GetActiveSnapshots();
            if (active.Count == 0)
            {
                return null;
            }
            var names = active.Select(snapshot => snapshot.TaskName).Where(name => !string.IsNullOrWhiteSpace(name)).Take(5).ToArray();
            return new WorkloadItem
            {
                Category = "backup",
                Count = active.Count,
                Summary = names.Length > 0
                    ? $"运行中的备份同步任务：{string.Join("、", names)}"
                    : $"{active.Count} 个备份同步任务正在运行",
            };
        }
        catch (Exception ex)
        {
            logger?.LogDebug(ex, "采集备份同步活跃任务失败");
            return null;
        }
    }

    private async Task<WorkloadItem?> CollectScheduleItemsAsync(CancellationToken cancellationToken)
    {
        try
        {
            var running = await scheduleManager.GetRunningJobsAsync(cancellationToken).ConfigureAwait(false);
            if (running.Count == 0)
            {
                return null;
            }
            var names = running.Take(5).ToArray();
            var suffix = running.Count > names.Length ? $" 等 {running.Count} 个" : "";
            return new WorkloadItem
            {
                Category = "schedule",
                Count = running.Count,
                Summary = $"正在执行的定时作业：{string.Join("、", names)}{suffix}",
            };
        }
        catch (Exception ex)
        {
            logger?.LogDebug(ex, "采集定时调度活跃作业失败");
            return null;
        }
    }
}
