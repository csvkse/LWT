namespace LinuxWebTool.Infrastructure.Features.BackupSync.Exclusions.Gitignore;

/// <summary>排除规则匹配结果（含命中的原始规则与所在行号，便于调试与前端“测试路径”）。</summary>
public sealed record ExcludeMatchResult(bool IsExcluded, string? MatchedRule = null, int RuleIndex = -1, int SourceLine = 0);

/// <summary>排除规则匹配器接口（策略/适配器边界，屏蔽具体语法实现）。</summary>
public interface IExcludeRuleMatcher
{
    int RuleCount { get; }

    /// <summary>判断相对路径是否被排除（包含父目录被排除时不可重新纳入的 .gitignore 语义）。</summary>
    ExcludeMatchResult Match(string relativePath, bool isDirectory);
}
