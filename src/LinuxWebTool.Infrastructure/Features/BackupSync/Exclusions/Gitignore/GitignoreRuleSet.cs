namespace LinuxWebTool.Infrastructure.Features.BackupSync.Exclusions.Gitignore;

/// <summary>.gitignore 规则集：解析、组合多层规则并评估路径（last-match-wins + 父目录排除不可重新纳入）。</summary>
public sealed class GitignoreRuleSet : IExcludeRuleMatcher
{
    private readonly List<GitignorePattern> _rules;
    private readonly bool _caseSensitive;

    public GitignoreRuleSet(IEnumerable<GitignorePattern> rules, bool caseSensitive)
    {
        _rules = rules.ToList();
        _caseSensitive = caseSensitive;
    }

    public int RuleCount => _rules.Count;
    public bool CaseSensitive => _caseSensitive;
    public IReadOnlyList<GitignorePattern> Rules => _rules;

    public static bool DefaultCaseSensitive => !OperatingSystem.IsWindows() && !OperatingSystem.IsMacOS();

    public static List<GitignorePattern> ParsePatterns(string? text, string baseDir = "", bool caseSensitive = true)
    {
        var result = new List<GitignorePattern>();
        if (string.IsNullOrWhiteSpace(text)) return result;

        var lines = text.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n');
        for (var i = 0; i < lines.Length; i++)
        {
            var pattern = GitignorePattern.Parse(lines[i], baseDir, i + 1);
            if (pattern is not null) result.Add(pattern);
        }
        return result;
    }

    public static GitignoreRuleSet Parse(string? text, bool? caseSensitive = null, string baseDir = "")
        => new(ParsePatterns(text, baseDir, caseSensitive ?? DefaultCaseSensitive), caseSensitive ?? DefaultCaseSensitive);

    public static GitignoreRuleSet FromPatterns(IEnumerable<GitignorePattern> patterns, bool? caseSensitive = null)
        => new(patterns, caseSensitive ?? DefaultCaseSensitive);

    /// <summary>完整评估：从最浅祖先目录逐层评估，父目录被排除时直接排除（忽略子级 ! 否定）。</summary>
    public ExcludeMatchResult Match(string relativePath, bool isDirectory)
    {
        var norm = NormalizeRelativePath(relativePath);
        if (norm is null) return new ExcludeMatchResult(false);
        if (norm.Length == 0) return new ExcludeMatchResult(false);

        var segments = norm.Split('/');
        var lastResult = new ExcludeMatchResult(false);
        for (var depth = 1; depth <= segments.Length; depth++)
        {
            var sub = depth == 1 ? segments[0] : string.Join('/', segments, 0, depth);
            var isDir = depth < segments.Length || isDirectory;
            var result = MatchSelf(sub, isDir);
            if (depth == segments.Length) lastResult = result;
            if (result.IsExcluded)
            {
                // 父目录被排除时不可通过后续 ! 规则重新纳入
                return result;
            }
        }
        return lastResult;
    }

    /// <summary>仅评估当前路径本身（调用方已保证所有祖先目录未被排除，用于高性能遍历器）。</summary>
    public ExcludeMatchResult MatchSelf(string relativePath, bool isDirectory)
    {
        var norm = NormalizeRelativePath(relativePath);
        if (norm is null || norm.Length == 0) return new ExcludeMatchResult(false);

        var excluded = false;
        string? matchedRule = null;
        var matchedIndex = -1;
        var matchedLine = 0;

        for (var i = 0; i < _rules.Count; i++)
        {
            var rule = _rules[i];
            if (!GitignoreGlob.MatchPattern(rule, norm, isDirectory, _caseSensitive)) continue;
            excluded = !rule.Negated;
            matchedRule = rule.RawLine;
            matchedIndex = i;
            matchedLine = rule.SourceLine;
        }

        return new ExcludeMatchResult(excluded, matchedRule, matchedIndex, matchedLine);
    }

    /// <summary>标准化相对路径并拒绝路径穿越；返回 null 表示非法路径。</summary>
    public static string? NormalizeRelativePath(string? path)
    {
        if (path is null) return null;
        var norm = path.Replace('\\', '/').Trim('/');
        if (norm.Length == 0) return string.Empty;
        foreach (var seg in norm.Split('/'))
        {
            if (seg is ".." or ".") return null;
        }
        return norm;
    }
}
