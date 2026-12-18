using LinuxWebTool.Infrastructure.Features.BackupSync.Exclusions.Gitignore;

namespace LinuxWebTool.Infrastructure.Features.BackupSync.Adapters;

/// <summary>
/// 统一排除规则引擎门面：编译 .gitignore 规则文本并按目录剪枝枚举文件。
/// 支持可选的源目录内嵌套 .gitignore（默认关闭）：树内规则先于用户规则求值，用户规则拥有最终裁决权。
/// </summary>
public static class ExcludeRuleEngine
{
    public const int MaxRulesTextBytes = 256 * 1024;
    public const int MaxRulesLines = 5000;
    public const int MaxTreeGitignoreBytes = 256 * 1024;

    public static GitignoreRuleSet Compile(string? rulesText, bool? caseSensitive = null)
        => GitignoreRuleSet.Parse(rulesText, caseSensitive);

    public static List<FileInfo> EnumerateFilesWithPruning(
        DirectoryInfo rootDir,
        string rootPath,
        string? rulesText,
        bool includeTreeGitignores = false,
        CancellationToken ct = default)
    {
        var caseSensitive = GitignoreRuleSet.DefaultCaseSensitive;
        var userRules = GitignoreRuleSet.ParsePatterns(rulesText, baseDir: string.Empty, caseSensitive);
        var result = new List<FileInfo>();
        var queue = new Queue<(DirectoryInfo Dir, List<GitignorePattern> TreeRules)>();
        var rootTreeRules = includeTreeGitignores ? LoadDirectoryGitignore(rootDir, string.Empty, caseSensitive) : [];
        queue.Enqueue((rootDir, rootTreeRules));

        var normalizedRoot = Path.GetFullPath(rootPath);
        while (queue.Count > 0)
        {
            ct.ThrowIfCancellationRequested();
            var (current, treeRules) = queue.Dequeue();
            var matcher = BuildMatcher(treeRules, userRules, caseSensitive);

            try
            {
                foreach (var subDir in current.EnumerateDirectories())
                {
                    ct.ThrowIfCancellationRequested();
                    var relPath = Path.GetRelativePath(normalizedRoot, subDir.FullName).Replace('\\', '/').Trim('/');
                    if (matcher.MatchSelf(relPath, isDirectory: true).IsExcluded) continue;

                    if (includeTreeGitignores)
                    {
                        var childTreeRules = LoadDirectoryGitignore(subDir, relPath, caseSensitive);
                        if (childTreeRules.Count > 0)
                        {
                            var merged = new List<GitignorePattern>(treeRules.Count + childTreeRules.Count);
                            merged.AddRange(treeRules);
                            merged.AddRange(childTreeRules);
                            queue.Enqueue((subDir, merged));
                            continue;
                        }
                    }
                    queue.Enqueue((subDir, treeRules));
                }
            }
            catch (Exception ex) when (ex is UnauthorizedAccessException or IOException) { }

            try
            {
                foreach (var file in current.EnumerateFiles())
                {
                    ct.ThrowIfCancellationRequested();
                    var relPath = Path.GetRelativePath(normalizedRoot, file.FullName).Replace('\\', '/').Trim('/');
                    if (!matcher.MatchSelf(relPath, isDirectory: false).IsExcluded)
                    {
                        result.Add(file);
                    }
                }
            }
            catch (Exception ex) when (ex is UnauthorizedAccessException or IOException) { }
        }

        return result;
    }

    public static GitignoreRuleSet BuildMatcher(
        IReadOnlyList<GitignorePattern> treeRules,
        IReadOnlyList<GitignorePattern> userRules,
        bool caseSensitive)
    {
        if (treeRules.Count == 0) return new GitignoreRuleSet(userRules, caseSensitive);
        var merged = new List<GitignorePattern>(treeRules.Count + userRules.Count);
        merged.AddRange(treeRules);
        merged.AddRange(userRules);
        return new GitignoreRuleSet(merged, caseSensitive);
    }

    private static List<GitignorePattern> LoadDirectoryGitignore(DirectoryInfo dir, string baseDir, bool caseSensitive)
    {
        try
        {
            var file = Path.Combine(dir.FullName, ".gitignore");
            if (!File.Exists(file)) return [];
            var info = new FileInfo(file);
            if (info.Length <= 0 || info.Length > MaxTreeGitignoreBytes) return [];
            var text = File.ReadAllText(file);
            return GitignoreRuleSet.ParsePatterns(text, baseDir, caseSensitive);
        }
        catch (Exception ex) when (ex is UnauthorizedAccessException or IOException)
        {
            return [];
        }
    }
}
