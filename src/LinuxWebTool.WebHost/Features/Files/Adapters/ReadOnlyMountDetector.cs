namespace LinuxWebTool.WebHost.Features.Files.Adapters;

internal static class ReadOnlyMountDetector
{
    private const string MountInfoPath = "/proc/self/mountinfo";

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
        var bestReadOnly = false;
        foreach (var line in mountInfoContent.Split('\n', StringSplitOptions.RemoveEmptyEntries))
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

            if (bestMount is not null && mountPoint.Length == bestMount.Length)
            {
                if (isReadOnly)
                {
                    bestReadOnly = true;
                }
                continue;
            }

            bestMount = mountPoint;
            bestReadOnly = isReadOnly;
        }

        return bestReadOnly;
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