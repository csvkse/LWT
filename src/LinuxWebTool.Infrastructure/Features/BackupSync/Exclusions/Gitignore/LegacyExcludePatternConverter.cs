using System.Text;

namespace LinuxWebTool.Infrastructure.Features.BackupSync.Exclusions.Gitignore;

/// <summary>
/// 将旧版自定义排除规则（分号/逗号/换行分隔）转换为 .gitignore 语法。
/// 语义差异：旧版大小写不敏感且目录/文件通配混用；迁移后遵循 .gitignore（Linux 区分大小写、带尾斜杠仅匹配目录）。
/// </summary>
public static class LegacyExcludePatternConverter
{
    public static List<string> SplitLegacy(string? legacy)
    {
        if (string.IsNullOrWhiteSpace(legacy)) return [];
        return legacy.Split([',', ';', '\r', '\n'], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).ToList();
    }

    public static string ToGitignore(IEnumerable<string>? patterns)
    {
        if (patterns is null) return string.Empty;
        var lines = new List<string>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var raw in patterns)
        {
            if (string.IsNullOrWhiteSpace(raw)) continue;
            var normalized = raw.Trim().Replace('\\', '/').Trim('/');
            if (normalized.Length == 0) continue;
            // 防止旧版字面量被误解析为注释或否定
            if (normalized[0] is '#' or '!') normalized = "\\" + normalized;
            if (!seen.Add(normalized)) continue;
            lines.Add(normalized);
        }
        return string.Join('\n', lines);
    }

    public static string ToGitignore(string? legacy)
        => ToGitignore(SplitLegacy(legacy));

    public static string NormalizeRulesText(string? rulesText)
    {
        if (string.IsNullOrWhiteSpace(rulesText)) return string.Empty;
        var text = rulesText.TrimStart('﻿').Replace("\r\n", "\n").Replace('\r', '\n');
        var lines = text.Split('\n');
        var sb = new StringBuilder();
        foreach (var line in lines)
        {
            if (sb.Length > 0) sb.Append('\n');
            sb.Append(line.TrimEnd());
        }
        return sb.ToString().Trim('\n');
    }
}
