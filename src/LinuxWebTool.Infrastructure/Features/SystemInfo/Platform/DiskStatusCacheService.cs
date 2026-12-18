using System.Collections.Concurrent;
using System.Diagnostics;
namespace LinuxWebTool.Infrastructure.Features.SystemInfo.Platform;

/// <summary>
/// 后台磁盘采集：读 mountinfo 只做字符串解析，容量逐挂载点调用有超时的 df。
/// 失效 SMB 只保留健康状态，不做容量探测；全局 df 永远不会被系统状态请求触发。
/// </summary>
public sealed class DiskStatusCacheService(
    DiskStatusCache cache,
    MountStateMachineService mountHealth,
    ILogger<DiskStatusCacheService> logger) : BackgroundService
{
    private static readonly TimeSpan RefreshInterval = TimeSpan.FromSeconds(30);
    private static readonly int ProbeTimeoutMs = 5_000;

    /// <summary>df 探测失败后的重试冷却：挂载会话卡死时，避免每轮刷新都被阻塞的 df 拖满整个周期。</summary>
    private static readonly TimeSpan CapacityProbeRetryDelay = TimeSpan.FromMinutes(2);

    private readonly ConcurrentDictionary<string, (DateTime RetryAfter, string Error)> _capacityProbeFailures =
        new(StringComparer.Ordinal);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(RefreshInterval);
        do
        {
            try
            {
                cache.SetSnapshot(await CollectAsync(stoppingToken));
            }
            catch (OperationCanceledException)
            {
                return;
            }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "系统状态磁盘缓存刷新失败");
            }
        }
        while (await timer.WaitForNextTickAsync(stoppingToken));
    }

    private async Task<IReadOnlyList<DiskStatus>> CollectAsync(CancellationToken cancellationToken)
    {
        if (OperatingSystem.IsWindows())
        {
            return CollectWindowsDisks();
        }

        if (!OperatingSystem.IsLinux())
        {
            return [];
        }

        var metadataWithCounts = DeduplicateByMountPointWithCounts(ReadMountInfo());
        var stackCounts = new Dictionary<string, int>(StringComparer.Ordinal);
        foreach (var entry in metadataWithCounts)
        {
            stackCounts[MountOperationCoordinator.NormalizePath(entry.Mount.MountPoint)] = entry.StackCount;
        }
        mountHealth.UpdateMountStackCounts(stackCounts);

        var disks = new List<DiskStatus>();
        foreach (var (mount, stackCount) in metadataWithCounts)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var isManaged = SystemStatusProvider.ManagedMountPoints.ContainsKey(
                MountOperationCoordinator.NormalizePath(mount.MountPoint));
            if (!mount.IsLocal && mount.MountPoint != "/" && !isManaged)
            {
                continue;
            }

            var health = mountHealth.GetSnapshot(mount.MountPoint);
            if (isManaged && health is { State: not MountHealthState.Healthy })
            {
                disks.Add(CreateUnavailableDisk(mount, health, stackCount));
                continue;
            }

            // rclone 对不支持 about 的远端可能报告合成容量，不显示为真实磁盘用量。
            if (isManaged && mount.FileSystem == "fuse.rclone")
            {
                disks.Add(new DiskStatus
                {
                    Mount = mount.MountPoint,
                    FileSystem = mount.FileSystem,
                    Health = health?.State.ToString() ?? MountHealthState.Unknown.ToString(),
                    LastCheckedAt = health?.LastCheckedAt,
                    MountStackCount = stackCount,
                });
                continue;
            }

            var capacity = await ProbeCapacityWithRetryBackoffAsync(mount, cancellationToken);
            disks.Add(capacity.Success
                ? capacity.Disk! with { MountStackCount = stackCount }
                : CreateCapacityFailedDisk(mount, health, capacity.Error ?? "磁盘容量探测失败", stackCount));
        }

        foreach (var health in mountHealth.GetSnapshots())
        {
            if (disks.Any(d => MountOperationCoordinator.NormalizePath(d.Mount) == health.LocalPath))
            {
                continue;
            }

            disks.Add(new DiskStatus
            {
                Mount = health.LocalPath,
                FileSystem = health.Backend is "webdav" or "rclone" ? "fuse.rclone" : "cifs",
                Health = health.State.ToString(),
                Error = health.LastError,
                LastCheckedAt = health.LastCheckedAt,
            });
        }

        return disks;
    }

    private static List<DiskStatus> CollectWindowsDisks()
    {
        return DriveInfo.GetDrives()
            .Where(d => d.IsReady && d.DriveType == DriveType.Fixed)
            .Select(d =>
            {
                var total = d.TotalSize;
                var free = d.AvailableFreeSpace;
                return new DiskStatus
                {
                    Mount = d.Name,
                    FileSystem = d.DriveFormat,
                    TotalBytes = total,
                    UsedBytes = total - free,
                    FreeBytes = free,
                    UsagePercent = total > 0 ? Math.Round(100.0 * (total - free) / total, 1) : 0,
                    Health = MountHealthState.Healthy.ToString(),
                    LastCheckedAt = DateTime.Now,
                };
            })
            .ToList();
    }

    private static IReadOnlyList<MountMetadata> ReadMountInfo()
    {
        var content = TryReadFile("/proc/1/mountinfo") ?? TryReadFile("/proc/self/mountinfo");
        return content is null ? [] : LinuxMountInfoParser.Parse(content);
    }

    /// <summary>
    /// 按规范化挂载点去重：同一路径出现多层叠挂时，Linux VFS 实际生效的是最后一条（顶层）记录，
    /// 采集仅保留该记录，避免状态页重复展示同一挂载点。
    /// </summary>
    internal static IReadOnlyList<MountMetadata> DeduplicateByMountPoint(IEnumerable<MountMetadata> mounts) =>
        DeduplicateByMountPointWithCounts(mounts).Select(x => x.Mount).ToList();

    /// <summary>
    /// 按规范化挂载点去重并统计真实叠挂层数（StackCount &gt; 1 表示存在内核叠挂异常）。
    /// 对于宿主机 rshared self-bind 传播产生的同一次挂载双生副本（相同 MajorMinor / Source / SharedGroup 且非父子叠挂），
    /// 折叠计为同一层，避免误报叠挂。
    /// </summary>
    internal static IReadOnlyList<(MountMetadata Mount, int StackCount)> DeduplicateByMountPointWithCounts(
        IEnumerable<MountMetadata> mounts)
    {
        var grouped = new List<List<MountMetadata>>();
        var indexByPath = new Dictionary<string, int>(StringComparer.Ordinal);
        foreach (var mount in mounts)
        {
            var key = MountOperationCoordinator.NormalizePath(mount.MountPoint);
            if (key.Length == 0)
            {
                continue;
            }
            if (indexByPath.TryGetValue(key, out var index))
            {
                grouped[index].Add(mount);
            }
            else
            {
                indexByPath[key] = grouped.Count;
                grouped.Add([mount]);
            }
        }

        var result = new List<(MountMetadata Mount, int StackCount)>(grouped.Count);
        foreach (var entries in grouped)
        {
            var distinctLayers = new List<MountMetadata>();
            foreach (var entry in entries)
            {
                var matchedReplica = false;
                for (var i = 0; i < distinctLayers.Count; i++)
                {
                    if (IsSharedPeerReplica(distinctLayers[i], entry))
                    {
                        distinctLayers[i] = entry;
                        matchedReplica = true;
                        break;
                    }
                }
                if (!matchedReplica)
                {
                    distinctLayers.Add(entry);
                }
            }
            result.Add((entries[^1], distinctLayers.Count));
        }

        return result;
    }

    private static bool IsSharedPeerReplica(MountMetadata a, MountMetadata b)
    {
        if (!string.IsNullOrEmpty(a.MountId) && !string.IsNullOrEmpty(b.MountId)
            && (a.ParentId == b.MountId || b.ParentId == a.MountId))
        {
            return false;
        }

        if (string.IsNullOrEmpty(a.ParentId) || string.IsNullOrEmpty(b.ParentId) || a.ParentId == b.ParentId)
        {
            return false;
        }

        if (string.IsNullOrEmpty(a.MajorMinor) || a.MajorMinor != b.MajorMinor)
        {
            return false;
        }

        if (!string.Equals(a.FileSystem, b.FileSystem, StringComparison.Ordinal)
            || !string.Equals(a.Source, b.Source, StringComparison.Ordinal))
        {
            return false;
        }

        return !string.IsNullOrEmpty(a.SharedGroup) && a.SharedGroup == b.SharedGroup;
    }

    private static string? TryReadFile(string path)
    {
        try
        {
            return File.Exists(path) ? File.ReadAllText(path) : null;
        }
        catch
        {
            return null;
        }
    }

    private static DiskStatus CreateUnavailableDisk(MountMetadata mount, MountHealthSnapshot health, int stackCount = 1) => new()
    {
        Mount = mount.MountPoint,
        FileSystem = mount.FileSystem,
        Health = health.State.ToString(),
        Error = health.LastError,
        LastCheckedAt = health.LastCheckedAt,
        MountStackCount = stackCount,
    };

    /// <summary>容量探测带失败冷却：df 卡死时先停探两分钟，冷却期内直接复用上次错误，避免刷新周期被拖满。</summary>
    private async Task<(bool Success, DiskStatus? Disk, string? Error)> ProbeCapacityWithRetryBackoffAsync(
        MountMetadata mount,
        CancellationToken cancellationToken)
    {
        if (_capacityProbeFailures.TryGetValue(mount.MountPoint, out var failure) && DateTime.Now < failure.RetryAfter)
        {
            return (false, null, failure.Error);
        }

        var result = await ProbeCapacityAsync(mount, cancellationToken);
        if (result.Success)
        {
            _capacityProbeFailures.TryRemove(mount.MountPoint, out _);
        }
        else
        {
            _capacityProbeFailures[mount.MountPoint] =
                (DateTime.Now.Add(CapacityProbeRetryDelay), result.Error ?? "磁盘容量探测失败");
        }

        return result;
    }

    /// <summary>容量探测失败时：挂载本身健康（健康检查走 ls 且已通过）就保留"正常"，只标注容量不可用，不误报"检测中"。</summary>
    private static DiskStatus CreateCapacityFailedDisk(MountMetadata mount, MountHealthSnapshot? health, string error, int stackCount = 1) => new()
    {
        Mount = mount.MountPoint,
        FileSystem = mount.FileSystem,
        Health = health is { State: MountHealthState.Healthy }
            ? MountHealthState.Healthy.ToString()
            : MountHealthState.Unknown.ToString(),
        Error = error,
        LastCheckedAt = DateTime.Now,
        MountStackCount = stackCount,
    };

    private static async Task<(bool Success, DiskStatus? Disk, string? Error)> ProbeCapacityAsync(
        MountMetadata mount,
        CancellationToken cancellationToken)
    {
        var output = await TryHostDfAsync(mount.MountPoint, cancellationToken)
            ?? await RunAsync("df", ["-kP", "--", mount.MountPoint], ProbeTimeoutMs, cancellationToken);
        if (string.IsNullOrWhiteSpace(output))
        {
            return (false, null, "df 无输出或执行超时");
        }

        foreach (var line in output.Split('\n', StringSplitOptions.RemoveEmptyEntries).Skip(1))
        {
            var parts = line.Split(' ', StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length < 6)
            {
                continue;
            }

            var totalKb = ParseLong(parts[1]);
            var usedKb = ParseLong(parts[2]);
            var freeKb = ParseLong(parts[3]);
            if (totalKb <= 0)
            {
                continue;
            }

            return (true, new DiskStatus
            {
                Mount = mount.MountPoint,
                FileSystem = mount.FileSystem,
                TotalBytes = totalKb * 1024,
                UsedBytes = usedKb * 1024,
                FreeBytes = freeKb * 1024,
                UsagePercent = Math.Round(100.0 * usedKb / totalKb, 1),
                Health = MountHealthState.Healthy.ToString(),
                LastCheckedAt = DateTime.Now,
            }, null);
        }

        return (false, null, "df 输出无法解析");
    }

    private static async Task<string?> TryHostDfAsync(string mountPoint, CancellationToken cancellationToken)
    {
        if (!File.Exists("/proc/1/ns/mnt") || !File.Exists("/usr/bin/nsenter"))
        {
            return null;
        }

        return await RunAsync(
            "/usr/bin/nsenter",
            ["-t", "1", "-m", "--", "/usr/bin/df", "-kP", "--", mountPoint],
            ProbeTimeoutMs,
            cancellationToken);
    }

    private static async Task<string?> RunAsync(
        string fileName,
        IReadOnlyList<string> arguments,
        int timeoutMs,
        CancellationToken cancellationToken)
    {
        try
        {
            using var process = new Process
            {
                StartInfo = new ProcessStartInfo
                {
                    FileName = fileName,
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    CreateNoWindow = true,
                },
            };
            foreach (var argument in arguments)
            {
                process.StartInfo.ArgumentList.Add(argument);
            }

            process.Start();
            var stdoutTask = process.StandardOutput.ReadToEndAsync(cancellationToken);
            var stderrTask = process.StandardError.ReadToEndAsync(cancellationToken);
            try
            {
                await process.WaitForExitAsync(cancellationToken).WaitAsync(TimeSpan.FromMilliseconds(timeoutMs), cancellationToken);
            }
            catch (TimeoutException)
            {
                try { process.Kill(entireProcessTree: true); } catch { }
                return null;
            }

            var stdout = await stdoutTask;
            await stderrTask;
            return process.HasExited && process.ExitCode == 0 ? stdout : null;
        }
        catch
        {
            return null;
        }
    }

    private static long ParseLong(string? value) =>
        long.TryParse(value, System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out var result)
            ? result
            : 0;
}
