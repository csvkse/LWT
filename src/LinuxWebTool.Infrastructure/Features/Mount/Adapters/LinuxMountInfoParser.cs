namespace LinuxWebTool.Infrastructure.Features.Mount.Adapters;

internal sealed record MountMetadata(string MountPoint, string FileSystem, string Source, bool IsLocal)
{
    public string MountId { get; init; } = "";
    public string ParentId { get; init; } = "";
    public string MajorMinor { get; init; } = "";
    public string SharedGroup { get; init; } = "";
}

/// <summary>解析 /proc/[1|self]/mountinfo。读取文件本身不触发文件系统 stat，失效挂载不会阻塞。</summary>
internal static class LinuxMountInfoParser
{
    /// <summary>循环卸载叠挂层的安全上限，防止异常状态下无限循环。</summary>
    internal const int MaxUnmountLayerAttempts = 5;

    private static readonly HashSet<string> VirtualFileSystems = new(StringComparer.OrdinalIgnoreCase)
    {
        "proc", "sysfs", "devtmpfs", "devpts", "tmpfs", "mqueue", "cgroup", "cgroup2", "overlay",
        "squashfs", "securityfs", "pstore", "bpf", "tracefs", "debugfs", "configfs", "fusectl", "hugetlbfs", "ramfs",
    };

    public static IReadOnlyList<MountMetadata> Parse(string content, bool includeVirtual = false)
    {
        if (string.IsNullOrWhiteSpace(content))
        {
            return [];
        }

        var result = new List<MountMetadata>();
        foreach (var line in content.Split('\n', StringSplitOptions.RemoveEmptyEntries))
        {
            var separator = line.IndexOf(" - ", StringComparison.Ordinal);
            if (separator <= 0)
            {
                continue;
            }

            var prefix = line[..separator].Split(' ', StringSplitOptions.RemoveEmptyEntries);
            var suffix = line[(separator + 3)..].Split(' ', StringSplitOptions.RemoveEmptyEntries);
            if (prefix.Length < 5 || suffix.Length < 2)
            {
                continue;
            }

            var fileSystem = suffix[0];
            if (!includeVirtual && VirtualFileSystems.Contains(fileSystem))
            {
                continue;
            }

            var mountPoint = Decode(prefix[4]);
            var source = Decode(suffix[1]);
            var sharedGroup = string.Empty;
            for (var i = 6; i < prefix.Length; i++)
            {
                if (prefix[i].StartsWith("shared:", StringComparison.Ordinal))
                {
                    sharedGroup = prefix[i];
                    break;
                }
            }
            var isLocal = source.StartsWith("/dev/", StringComparison.Ordinal)
                && !source.StartsWith("/dev/loop", StringComparison.Ordinal);
            result.Add(new MountMetadata(mountPoint, fileSystem, source, isLocal)
            {
                MountId = prefix[0],
                ParentId = prefix[1],
                MajorMinor = prefix[2],
                SharedGroup = sharedGroup,
            });
        }

        return result;
    }

    /// <summary>卸下顶层后暴露出的记录是否确为下层叠挂（挂载 ID 更小），用于避免把并发重挂误判为叠挂层。</summary>
    internal static bool IsLowerMountLayer(string beforeMountId, string afterMountId) =>
        long.TryParse(beforeMountId, out var before)
        && long.TryParse(afterMountId, out var after)
        && after < before;

    private static string Decode(string value) => value
        .Replace("\\040", " ", StringComparison.Ordinal)
        .Replace("\\011", "\t", StringComparison.Ordinal)
        .Replace("\\012", "\n", StringComparison.Ordinal)
        .Replace("\\134", "\\", StringComparison.Ordinal);
}
