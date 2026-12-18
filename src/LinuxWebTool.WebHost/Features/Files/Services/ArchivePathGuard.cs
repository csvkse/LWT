namespace LinuxWebTool.WebHost.Features.Files.Services;

/// <summary>
/// 压缩包解压路径守卫：防御 ZipSlip / 路径穿越与符号链接祖先逃逸。
/// </summary>
public static class ArchivePathGuard
{
    public const int MaxArchiveEntries = 200_000;
    public const long MaxExtractBytes = 8L * 1024 * 1024 * 1024;
    public const long RatioCheckMinimumBytes = 64L * 1024 * 1024;
    public const long MaxCompressionRatio = 200;

    public static void ValidateEntryName(string? entryName)
    {
        if (string.IsNullOrWhiteSpace(entryName))
        {
            throw new FileOperationException("压缩包包含空路径条目", StatusCodes.Status400BadRequest, "invalid_archive_entry");
        }

        var normalized = entryName.Replace('\\', '/');
        if (normalized.Contains('\0')
            || normalized.StartsWith('/')
            || Path.IsPathRooted(normalized)
            || (normalized.Length >= 2 && normalized[1] == ':'))
        {
            throw new FileOperationException($"拒绝穿越解压路径：{entryName}", StatusCodes.Status400BadRequest, "path_traversal");
        }

        foreach (var segment in normalized.Split('/'))
        {
            if (segment == "..")
            {
                throw new FileOperationException($"拒绝穿越解压路径：{entryName}", StatusCodes.Status400BadRequest, "path_traversal");
            }
        }
    }

    public static string ResolveSafeExtractPath(string destinationRootFull, string entryName)
    {
        ValidateEntryName(entryName);
        var destFull = Path.GetFullPath(destinationRootFull);
        var relative = entryName.Replace('\\', '/').TrimStart('/');
        var target = Path.GetFullPath(Path.Combine(destFull, relative));
        if (!IsWithinOrEqual(target, destFull))
        {
            throw new FileOperationException($"拒绝穿越解压路径：{entryName}", StatusCodes.Status400BadRequest, "path_traversal");
        }
        return target;
    }

    /// <summary>确保从解压根到目标父级之间不存在指向外部的符号链接，且目标自身不是符号链接。</summary>
    public static void EnsureNoSymlinkAncestors(string destinationRootFull, string targetFull)
    {
        var root = Path.GetFullPath(destinationRootFull).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        var target = Path.GetFullPath(targetFull);
        if (!IsWithinOrEqual(target, root))
        {
            throw new FileOperationException("解压目标超出根目录", StatusCodes.Status400BadRequest, "path_traversal");
        }

        var relative = Path.GetRelativePath(root, target);
        var current = root;
        var segments = relative.Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries);
        for (var index = 0; index < segments.Length; index++)
        {
            current = Path.Combine(current, segments[index]);
            if (!PathEntryExists(current))
            {
                continue;
            }

            if (IsSymbolicLinkPath(current))
            {
                throw new FileOperationException($"解压路径包含符号链接，拒绝写入：{relative}", StatusCodes.Status400BadRequest, "symlink_escape");
            }
        }
    }

    public static bool IsWithinOrEqual(string path, string root)
    {
        var comparison = OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
        var fullPath = Path.GetFullPath(path);
        var fullRoot = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        if (fullRoot.Length == 0) fullRoot = Path.DirectorySeparatorChar.ToString();
        if (string.Equals(fullPath.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar), fullRoot, comparison))
        {
            return true;
        }
        var prefix = fullRoot.EndsWith(Path.DirectorySeparatorChar) ? fullRoot : fullRoot + Path.DirectorySeparatorChar;
        return fullPath.StartsWith(prefix, comparison);
    }

    public static bool PathEntryExists(string path)
    {
        try
        {
            _ = File.GetAttributes(path);
            return true;
        }
        catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException or ArgumentException or NotSupportedException)
        {
            return false;
        }
        catch (UnauthorizedAccessException)
        {
            return true;
        }
    }

    public static bool IsSymbolicLinkPath(string path)
    {
        try
        {
            FileSystemInfo info = Directory.Exists(path) ? new DirectoryInfo(path) : new FileInfo(path);
            if (info.LinkTarget is not null) return true;
            var attributes = File.GetAttributes(path);
            return (attributes & FileAttributes.ReparsePoint) != 0;
        }
        catch
        {
            return false;
        }
    }

    public static string StripArchiveExtension(string archiveName)
    {
        var lower = archiveName.ToLowerInvariant();
        if (lower.EndsWith(".tar.gz", StringComparison.Ordinal))
        {
            return archiveName[..^".tar.gz".Length];
        }
        if (lower.EndsWith(".tgz", StringComparison.Ordinal))
        {
            return archiveName[..^".tgz".Length];
        }
        if (lower.EndsWith(".zip", StringComparison.Ordinal))
        {
            return archiveName[..^".zip".Length];
        }
        if (lower.EndsWith(".tar", StringComparison.Ordinal))
        {
            return archiveName[..^".tar".Length];
        }
        return Path.GetFileNameWithoutExtension(archiveName);
    }

    public static string NormalizeArchiveFormat(string? format)
    {
        var value = (format ?? "zip").Trim().ToLowerInvariant();
        return value switch
        {
            "zip" => "zip",
            "tar" => "tar",
            "tar.gz" or "tgz" or "targz" => "tar.gz",
            _ => throw new FileOperationException($"不支持的压缩格式：{format}（支持 zip / tar / tar.gz）", StatusCodes.Status415UnsupportedMediaType, "unsupported_format")
        };
    }

    public static string ArchiveExtension(string normalizedFormat) => normalizedFormat switch
    {
        "zip" => ".zip",
        "tar" => ".tar",
        "tar.gz" => ".tar.gz",
        _ => ".zip"
    };
}
