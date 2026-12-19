using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.Infrastructure.Features.Terminal.Platform;

/// <summary>
/// 容器终端默认工作目录解析器：避免 lwt-launcher 以发布槽位 bin 目录作为 WebHost cwd 时，
/// 新建终端误落入不可变的 <c>.../runtime/releases/slot-*</c> 目录。
/// </summary>
public static class TerminalWorkingDirectoryResolver
{
    public const string DefaultWorkingDirectoryConfigKey = "Terminal:DefaultWorkingDirectory";

    public static bool IsRuntimeSlotPath(string? path)
    {
        if (string.IsNullOrWhiteSpace(path)) return false;
        var normalized = path.Replace('\\', '/').TrimEnd('/');
        return normalized.Contains("/runtime/releases/", StringComparison.OrdinalIgnoreCase)
            || normalized.EndsWith("/runtime/releases", StringComparison.OrdinalIgnoreCase);
    }

    public static string ResolveContainerDefault(IConfiguration? configuration = null, ILogger? logger = null)
    {
        var configured = configuration?[DefaultWorkingDirectoryConfigKey];
        if (OperatingSystem.IsLinux())
        {
            return ResolveLinux(
                configured,
                Environment.GetEnvironmentVariable("HOME"),
                Directory.GetCurrentDirectory(),
                IsAccessibleDirectory,
                logger);
        }

        return ResolveNonLinux(
            configured,
            Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
            Directory.GetCurrentDirectory(),
            IsAccessibleDirectory,
            logger);
    }

    internal static string ResolveLinux(
        string? configured,
        string? homeDir,
        string currentDir,
        Func<string, bool> isAccessibleDirectory,
        ILogger? logger = null)
    {
        if (TryAcceptConfigured(configured, isAccessibleDirectory, logger, out var explicitDir))
            return explicitDir;

        var candidates = new[] { homeDir, "/root", "/app", "/" };
        foreach (var candidate in candidates)
        {
            if (TryAcceptCandidate(candidate, isAccessibleDirectory, out var resolved))
                return resolved;
        }

        return TryAcceptCandidate(currentDir, isAccessibleDirectory, out var cwd) ? cwd : "/";
    }

    internal static string ResolveNonLinux(
        string? configured,
        string? userProfile,
        string currentDir,
        Func<string, bool> isAccessibleDirectory,
        ILogger? logger = null)
    {
        if (TryAcceptConfigured(configured, isAccessibleDirectory, logger, out var explicitDir))
            return explicitDir;

        var candidates = new[] { userProfile, currentDir, Path.GetPathRoot(AppContext.BaseDirectory) };
        foreach (var candidate in candidates)
        {
            if (TryAcceptCandidate(candidate, isAccessibleDirectory, out var resolved))
                return resolved;
        }

        return Path.GetPathRoot(AppContext.BaseDirectory) ?? "/";
    }

    private static bool TryAcceptConfigured(
        string? configured,
        Func<string, bool> isAccessibleDirectory,
        ILogger? logger,
        out string resolved)
    {
        resolved = string.Empty;
        if (string.IsNullOrWhiteSpace(configured)) return false;

        var trimmed = configured.Trim();
        if (!Path.IsPathFullyQualified(trimmed))
        {
            logger?.LogWarning("忽略非绝对路径的 {ConfigKey} 配置：{ConfiguredPath}", DefaultWorkingDirectoryConfigKey, trimmed);
            return false;
        }

        var full = NormalizeFullPath(trimmed);
        if (IsRuntimeSlotPath(full))
        {
            logger?.LogWarning("忽略指向发布槽位的 {ConfigKey} 配置：{ConfiguredPath}", DefaultWorkingDirectoryConfigKey, full);
            return false;
        }

        if (!isAccessibleDirectory(full))
        {
            logger?.LogWarning("{ConfigKey} 配置目录不存在或不可访问，已回退默认目录：{ConfiguredPath}", DefaultWorkingDirectoryConfigKey, full);
            return false;
        }

        resolved = full;
        return true;
    }

    private static bool TryAcceptCandidate(string? candidate, Func<string, bool> isAccessibleDirectory, out string resolved)
    {
        resolved = string.Empty;
        if (string.IsNullOrWhiteSpace(candidate)) return false;

        var trimmed = candidate.Trim();
        if (!Path.IsPathFullyQualified(trimmed)) return false;

        var full = NormalizeFullPath(trimmed);
        if (IsRuntimeSlotPath(full)) return false;
        if (!isAccessibleDirectory(full)) return false;

        resolved = full;
        return true;
    }

    private static string NormalizeFullPath(string path)
    {
        try
        {
            return Path.GetFullPath(path);
        }
        catch (Exception ex) when (ex is ArgumentException or NotSupportedException or PathTooLongException)
        {
            return path;
        }
    }

    private static bool IsAccessibleDirectory(string path)
    {
        try
        {
            if (!Directory.Exists(path)) return false;
            using var entries = Directory.EnumerateFileSystemEntries(path).GetEnumerator();
            entries.MoveNext();
            return true;
        }
        catch (Exception ex) when (ex is UnauthorizedAccessException or IOException or ArgumentException or NotSupportedException)
        {
            return false;
        }
    }
}
