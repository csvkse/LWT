using LinuxWebTool.WebHost.Features.Files.Services;

namespace LinuxWebTool.WebHost.Features.Files.Adapters;

internal static class ReadOnlyMountDetector
{
    public const string ReadOnlyMountMessage = "当前路径位于只读 (ro) 挂载点，禁止写入";
    public const string ReadOnlyMountCode = "read_only_mount";
    private const string MountInfoPath = "/proc/self/mountinfo";

    public static IResult ForbiddenResult() =>
        FileOperationService.MessageError(ReadOnlyMountMessage, StatusCodes.Status403Forbidden, ReadOnlyMountCode);

    /// <summary>
    /// 统一写入路径只读守卫（仅校验实际发生写入/删除/改名的目标路径，严禁传入只读源路径）。
    /// </summary>
    public static IResult? GuardWritePaths(string? target, params string?[] writePaths)
    {
        if (!OperatingSystem.IsLinux()) return null;
        if (!string.IsNullOrWhiteSpace(target) && target.StartsWith("docker:", StringComparison.OrdinalIgnoreCase)) return null;

        var isHostTarget = string.Equals(target, "host", StringComparison.OrdinalIgnoreCase);
        var mountInfoPath = isHostTarget ? "/proc/1/mountinfo" : null;
        foreach (var raw in writePaths)
        {
            if (string.IsNullOrWhiteSpace(raw)) continue;

            string normalized;
            try
            {
                normalized = isHostTarget ? HostPathResolver.NormalizePosixPath(raw) : FileBrowserPath.Normalize(raw);
            }
            catch
            {
                continue;
            }

            if (IsReadOnlyPath(normalized, mountInfoPath))
            {
                return ForbiddenResult();
            }

            // 容器目标额外用内核 statvfs(ST_RDONLY) 兜底校验符号链接穿透等 mountinfo 难以直接反映的场景
            if (!isHostTarget && IsSymlinkPathReadOnlyViaStatvfs(normalized))
            {
                return ForbiddenResult();
            }
        }

        return null;
    }

    public static bool IsAnyReadOnly(IEnumerable<string?> paths, string? mountInfoPath = null)
    {
        foreach (var path in paths)
        {
            if (!string.IsNullOrWhiteSpace(path) && IsReadOnlyPath(path, mountInfoPath))
            {
                return true;
            }
        }
        return false;
    }

    private static bool IsSymlinkPathReadOnlyViaStatvfs(string normalizedPath)
    {
        try
        {
            if (!ArchivePathGuard.IsSymbolicLinkPath(normalizedPath))
            {
                return false;
            }
            return LinuxStatxHelper.TryIsReadOnlyMount(normalizedPath, out var isRo) && isRo;
        }
        catch
        {
            return false;
        }
    }

    public static bool IsReadOnlyPath(string? physicalPath, string? mountInfoPath = null)
    {
        if (!OperatingSystem.IsLinux() || string.IsNullOrWhiteSpace(physicalPath))
        {
            return false;
        }

        try
        {
            var infoPath = string.IsNullOrWhiteSpace(mountInfoPath) ? MountInfoPath : mountInfoPath;
            if (!File.Exists(infoPath))
            {
                return false;
            }
            return ParseReadOnlyPath(physicalPath, File.ReadAllText(infoPath));
        }
        catch
        {
            return false;
        }
    }

    internal static bool ParseReadOnlyPath(string physicalPath, string mountInfoContent)
    {
        var normalized = NormalizePath(physicalPath);
        if (normalized.Length == 0 || string.IsNullOrWhiteSpace(mountInfoContent))
        {
            return false;
        }

        string? bestMount = null;
        var bestCandidates = new List<(int MountId, int ParentId, bool IsReadOnly, int Order)>();
        var order = 0;
        foreach (var line in mountInfoContent.Split('\n', StringSplitOptions.RemoveEmptyEntries))
        {
            var currentOrder = order++;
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

            var mountPoint = NormalizePath(Decode(prefix[4]));
            if (!Covers(mountPoint, normalized))
            {
                continue;
            }
            if (bestMount is not null && mountPoint.Length < bestMount.Length)
            {
                continue;
            }
            var isReadOnly = HasRoOption(prefix.Length > 5 ? prefix[5] : string.Empty)
                || HasRoOption(suffix.Length > 2 ? suffix[2] : string.Empty);
            var mountId = int.TryParse(prefix[0], out var mid) ? mid : -1;
            var parentId = int.TryParse(prefix[1], out var pid) ? pid : -1;

            if (bestMount is null || mountPoint.Length > bestMount.Length)
            {
                bestMount = mountPoint;
                bestCandidates.Clear();
            }

            bestCandidates.Add((mountId, parentId, isReadOnly, currentOrder));
        }

        if (bestCandidates.Count == 0)
        {
            return false;
        }
        if (bestCandidates.Count == 1)
        {
            return bestCandidates[0].IsReadOnly;
        }

        // 同一挂载点存在堆叠挂载时，沿 parent_id 链取最顶层（不被其他同路径挂载覆盖），并列时取 mountinfo 中靠后的条目。
        var parentIds = new HashSet<int>();
        foreach (var candidate in bestCandidates)
        {
            if (candidate.ParentId >= 0)
            {
                parentIds.Add(candidate.ParentId);
            }
        }

        var topMost = bestCandidates[0];
        var foundTopLeaf = false;
        foreach (var candidate in bestCandidates)
        {
            var isLeaf = candidate.MountId < 0 || !parentIds.Contains(candidate.MountId);
            if (isLeaf)
            {
                if (!foundTopLeaf || candidate.Order > topMost.Order)
                {
                    topMost = candidate;
                    foundTopLeaf = true;
                }
            }
            else if (!foundTopLeaf && candidate.Order > topMost.Order)
            {
                topMost = candidate;
            }
        }

        return topMost.IsReadOnly;
    }

    private static bool Covers(string mountPoint, string path)
    {
        if (mountPoint == "/")
        {
            return true;
        }
        if (string.Equals(path, mountPoint, StringComparison.Ordinal))
        {
            return true;
        }
        return path.StartsWith(mountPoint + "/", StringComparison.Ordinal);
    }

    private static bool HasRoOption(string options)
    {
        if (string.IsNullOrEmpty(options))
        {
            return false;
        }
        foreach (var option in options.Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries))
        {
            if (string.Equals(option, "ro", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }

    private static string NormalizePath(string path)
    {
        if (string.IsNullOrWhiteSpace(path))
        {
            return string.Empty;
        }
        var trimmed = path.Trim();
        if (trimmed.Length > 1)
        {
            trimmed = trimmed.TrimEnd('/');
        }
        return trimmed.Length == 0 ? "/" : trimmed;
    }

    private static string Decode(string value) => value
        .Replace("\\040", " ", StringComparison.Ordinal)
        .Replace("\\011", "\t", StringComparison.Ordinal)
        .Replace("\\012", "\n", StringComparison.Ordinal)
        .Replace("\\134", "\\", StringComparison.Ordinal);
}