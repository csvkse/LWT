namespace LinuxWebTool.Infrastructure.Features.BackupSync.Adapters;

/// <summary>
/// 兼容旧调用方的排除匹配门面。新代码请直接使用 <see cref="ExcludeRuleEngine"/> 与 IExcludeRuleMatcher。
/// 旧版模式列表会被视为 .gitignore 规则行（分号拆分不再发生在文件系统名中）。
/// </summary>
public static class ExcludePatternMatcher
{
    public static List<string> NormalizePatterns(IEnumerable<string>? patterns)
    {
        if (patterns is null) return [];
        var result = new List<string>();
        foreach (var p in patterns)
        {
            if (string.IsNullOrWhiteSpace(p)) continue;
            var normalized = p.Trim().Replace('\\', '/').Trim('/');
            if (!string.IsNullOrEmpty(normalized) && !result.Contains(normalized, StringComparer.OrdinalIgnoreCase))
            {
                result.Add(normalized);
            }
        }
        return result;
    }

    public static bool IsDirectoryExcluded(string dirName, string relativePath, IReadOnlyList<string> excludes)
    {
        if (excludes.Count == 0) return false;
        var rel = string.IsNullOrWhiteSpace(relativePath) ? dirName : relativePath;
        return ExcludeRuleEngine.Compile(string.Join('\n', excludes)).Match(rel, isDirectory: true).IsExcluded;
    }

    public static bool IsFileExcluded(string fileName, string relativePath, IReadOnlyList<string> excludes)
    {
        if (excludes.Count == 0) return false;
        var rel = string.IsNullOrWhiteSpace(relativePath) ? fileName : relativePath;
        return ExcludeRuleEngine.Compile(string.Join('\n', excludes)).Match(rel, isDirectory: false).IsExcluded;
    }

    public static List<FileInfo> EnumerateFilesWithPruning(
        DirectoryInfo rootDir,
        string rootPath,
        IReadOnlyList<string> normalizedExcludes,
        CancellationToken ct = default)
        => ExcludeRuleEngine.EnumerateFilesWithPruning(rootDir, rootPath, string.Join('\n', normalizedExcludes), includeTreeGitignores: false, ct);
}
