using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using LinuxWebTool.Contracts.Features.BackupSync.Contracts;
using LinuxWebTool.Infrastructure.Features.BackupSync.Adapters;
using LinuxWebTool.Infrastructure.Features.BackupSync.Exclusions.GoodSync;
using LinuxWebTool.Infrastructure.Features.BackupSync.Exclusions.Gitignore;

namespace LinuxWebTool.Infrastructure.Features.BackupSync.Exclusions;

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase, PropertyNameCaseInsensitive = true)]
[JsonSerializable(typeof(ExcludeRulesExportDocument))]
internal partial class ExcludeRuleJsonContext : JsonSerializerContext
{
}

/// <summary>
/// 排除规则导入/导出/预演/测试服务。所有入口共享大小与行数限制，不访问任务外的任意路径。
/// </summary>
public sealed class ExcludeRuleService
{
    public PreviewResult Preview(string? content, string? format, string? jobName)
    {
        var validation = ValidateContent(content);
        if (validation.Error is not null) return PreviewResult.Fail(validation.Error);
        var raw = validation.Content!;
        var resolvedFormat = ResolveFormat(format, raw);

        switch (resolvedFormat)
        {
            case "gitignore":
            {
                var normalized = LegacyExcludePatternConverter.NormalizeRulesText(raw);
                var count = ExcludeRuleEngine.Compile(normalized).RuleCount;
                return new PreviewResult(true, string.Empty, "gitignore", string.Empty, normalized, count, [], []);
            }
            case "json":
            {
                var (rules, error) = ImportJson(raw);
                if (error is not null) return PreviewResult.Fail(error);
                var normalized = LegacyExcludePatternConverter.NormalizeRulesText(rules);
                return new PreviewResult(true, string.Empty, "json", string.Empty, normalized, ExcludeRuleEngine.Compile(normalized).RuleCount, [], []);
            }
            case "tix":
            {
                var parsed = TixRuleCodec.Parse(raw);
                if (parsed.Jobs.Count == 0)
                {
                    return PreviewResult.Fail("未能从 .tix 内容中解析出 GoodSync 任务（缺少 <Job> 块）");
                }
                var jobsSummary = parsed.Jobs.Select(j => new ExcludeImportJobSummary
                {
                    Name = j.Name,
                    IncludedCount = j.IncludedRules.Count,
                    ExcludedCount = j.ExcludedRules.Count,
                    RuleCount = GitignoreRuleSet.ParsePatterns(j.GitignoreRules).Count
                }).ToList();

                TixJobFilter selected;
                var warnings = new List<string>(parsed.Warnings);
                if (!string.IsNullOrWhiteSpace(jobName))
                {
                    var found = parsed.Jobs.FirstOrDefault(j => string.Equals(j.Name, jobName.Trim(), StringComparison.OrdinalIgnoreCase));
                    if (found is null)
                    {
                        return PreviewResult.Fail($"未找到名为 \"{jobName}\" 的 GoodSync 任务");
                    }
                    selected = found;
                }
                else
                {
                    selected = parsed.Jobs[0];
                    if (parsed.Jobs.Count > 1)
                    {
                        warnings.Add($".tix 包含 {parsed.Jobs.Count} 个任务，默认使用第一个 \"{selected.Name}\"；可通过任务名参数选择其他任务");
                    }
                }
                warnings.AddRange(selected.Warnings);
                var normalized = LegacyExcludePatternConverter.NormalizeRulesText(selected.GitignoreRules);
                return new PreviewResult(true, string.Empty, "tix", selected.Name, normalized, ExcludeRuleEngine.Compile(normalized).RuleCount, warnings, jobsSummary);
            }
            default:
                return PreviewResult.Fail($"不支持的导入格式: {format}");
        }
    }

    public ExportResult Export(string? rules, string? format, string? jobName)
    {
        var normalized = LegacyExcludePatternConverter.NormalizeRulesText(rules);
        var validation = ValidateContent(normalized);
        if (validation.Error is not null) return ExportResult.Fail(validation.Error);

        switch ((format ?? "gitignore").Trim().ToLowerInvariant())
        {
            case "gitignore":
                return new ExportResult(true, string.Empty, "gitignore", "exclude-rules.gitignore", normalized, []);
            case "json":
            {
                var doc = new ExcludeRulesExportDocument { Rules = normalized };
                var json = JsonSerializer.Serialize(doc, ExcludeRuleJsonContext.Default.ExcludeRulesExportDocument);
                return new ExportResult(true, string.Empty, "json", "exclude-rules.json", json, []);
            }
            case "tix":
            {
                var result = TixRuleCodec.Export(normalized, string.IsNullOrWhiteSpace(jobName) ? "LWT Excludes" : jobName.Trim());
                return new ExportResult(true, string.Empty, "tix", "exclude-rules.tix", result.Content, result.Warnings);
            }
            default:
                return ExportResult.Fail($"不支持的导出格式: {format}");
        }
    }

    public TestExcludeRuleResponse TestPath(TestExcludeRuleRequest request)
    {
        var rulesValidation = ValidateContent(request.Rules ?? string.Empty);
        if (rulesValidation.Error is not null)
        {
            return new TestExcludeRuleResponse { Success = false, Message = rulesValidation.Error };
        }
        var rawPath = (request.Path ?? string.Empty).Trim();
        if (rawPath.Length == 0)
        {
            return new TestExcludeRuleResponse { Success = false, Message = "测试路径不能为空" };
        }
        if (Path.IsPathRooted(rawPath) || rawPath.StartsWith('/') || rawPath.StartsWith('\\') || rawPath.Contains('\0'))
        {
            return new TestExcludeRuleResponse { Success = false, Message = "测试路径必须是相对于源根目录的相对路径，不能为绝对路径" };
        }
        var normalizedPath = GitignoreRuleSet.NormalizeRelativePath(rawPath);
        if (normalizedPath is null)
        {
            return new TestExcludeRuleResponse { Success = false, Message = "测试路径禁止包含 .. 或 . 进行路径穿越" };
        }

        var caseSensitive = GitignoreRuleSet.DefaultCaseSensitive;
        var treeRules = new List<GitignorePattern>();
        if (request.IncludeTreeGitignores && !string.IsNullOrWhiteSpace(request.SourcePath))
        {
            treeRules = LoadTreeRulesAlongPath(request.SourcePath.Trim(), normalizedPath, request.IsDirectory, caseSensitive);
        }
        var userRules = GitignoreRuleSet.ParsePatterns(rulesValidation.Content, string.Empty, caseSensitive);
        var matcher = ExcludeRuleEngine.BuildMatcher(treeRules, userRules, caseSensitive);
        var result = matcher.Match(normalizedPath, request.IsDirectory);
        var source = result.RuleIndex >= 0 && result.RuleIndex < treeRules.Count ? "tree" : "user";
        return new TestExcludeRuleResponse
        {
            Success = true,
            Message = result.IsExcluded
                ? $"路径被规则排除（来源: {(source == "tree" ? "目录内 .gitignore" : "任务排除规则")}，行 {result.SourceLine}）"
                : "路径未被排除",
            IsExcluded = result.IsExcluded,
            MatchedRule = result.MatchedRule,
            MatchedLine = result.SourceLine,
            Source = source
        };
    }

    private static List<GitignorePattern> LoadTreeRulesAlongPath(string sourcePath, string relPath, bool isDir, bool caseSensitive)
    {
        var rules = new List<GitignorePattern>();
        string rootFull;
        try
        {
            rootFull = Path.GetFullPath(sourcePath);
            if (!Directory.Exists(rootFull)) return rules;
        }
        catch
        {
            return rules;
        }

        var segments = relPath.Split('/');
        var dirDepth = isDir ? segments.Length - 1 : segments.Length - 1;
        // 对目标目录本身不加载其内部 .gitignore；仅加载祖先目录（含源根）
        for (var depth = 0; depth <= dirDepth; depth++)
        {
            var relDir = depth == 0 ? string.Empty : string.Join('/', segments, 0, depth);
            var candidateDir = relDir.Length == 0 ? rootFull : Path.GetFullPath(Path.Combine(rootFull, relDir));
            if (!candidateDir.StartsWith(rootFull, StringComparison.OrdinalIgnoreCase) &&
                !candidateDir.StartsWith(rootFull, StringComparison.Ordinal))
            {
                continue;
            }
            try
            {
                var file = Path.Combine(candidateDir, ".gitignore");
                if (!File.Exists(file)) continue;
                var info = new FileInfo(file);
                if (info.Length <= 0 || info.Length > ExcludeRuleEngine.MaxTreeGitignoreBytes) continue;
                rules.AddRange(GitignoreRuleSet.ParsePatterns(File.ReadAllText(file), relDir, caseSensitive));
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                // 忽略不可读的目录内 .gitignore
            }
        }
        return rules;
    }

    private static (string Rules, string? Error) ImportJson(string raw)
    {
        try
        {
            using var doc = JsonDocument.Parse(raw);
            var root = doc.RootElement;
            if (root.ValueKind == JsonValueKind.Object)
            {
                foreach (var prop in root.EnumerateObject())
                {
                    if (string.Equals(prop.Name, "rules", StringComparison.OrdinalIgnoreCase) ||
                        string.Equals(prop.Name, "excludeRules", StringComparison.OrdinalIgnoreCase))
                    {
                        if (prop.Value.ValueKind == JsonValueKind.String) return (prop.Value.GetString() ?? string.Empty, null);
                        return (string.Empty, "JSON 中的 rules 字段必须为字符串");
                    }
                }
                return (string.Empty, "JSON 中缺少 rules 字段");
            }
            if (root.ValueKind == JsonValueKind.Array)
            {
                var lines = new List<string>();
                foreach (var item in root.EnumerateArray())
                {
                    if (item.ValueKind != JsonValueKind.String) return (string.Empty, "JSON 数组元素必须为字符串规则");
                    lines.Add(item.GetString() ?? string.Empty);
                }
                return (string.Join('\n', lines), null);
            }
            return (string.Empty, "不支持的 JSON 规则格式（需要对象或字符串数组）");
        }
        catch (JsonException ex)
        {
            return (string.Empty, $"JSON 解析失败: {ex.Message}");
        }
    }

    private static string ResolveFormat(string? format, string content)
    {
        var f = (format ?? "auto").Trim().ToLowerInvariant();
        if (f is not ("auto" or "")) return f;
        var trimmed = content.TrimStart();
        if (trimmed.StartsWith('<') || trimmed.Contains("<GoodSyncSettings", StringComparison.Ordinal) || trimmed.Contains("<Job>", StringComparison.Ordinal))
            return "tix";
        if (trimmed.StartsWith('{') || trimmed.StartsWith('[')) return "json";
        return "gitignore";
    }

    public static (string Normalized, string? Error) NormalizeAndValidate(string? rulesText)
    {
        var normalized = LegacyExcludePatternConverter.NormalizeRulesText(rulesText);
        var validation = ValidateContent(normalized);
        return validation.Error is not null ? (string.Empty, validation.Error) : (normalized, null);
    }

    private static (string? Content, string? Error) ValidateContent(string? content)
    {
        if (content is null) return (null, "导入内容不能为空");
        if (Encoding.UTF8.GetByteCount(content) > ExcludeRuleEngine.MaxRulesTextBytes)
            return (null, $"导入内容超过大小上限（{ExcludeRuleEngine.MaxRulesTextBytes / 1024} KB）");
        var lineCount = content.Count(c => c == '\n') + 1;
        if (lineCount > ExcludeRuleEngine.MaxRulesLines)
            return (null, $"导入内容超过行数上限（{ExcludeRuleEngine.MaxRulesLines} 行）");
        return (content, null);
    }

    public sealed record PreviewResult(
        bool Success,
        string Message,
        string SourceFormat,
        string SelectedJob,
        string NormalizedRules,
        int RuleCount,
        List<string> Warnings,
        List<ExcludeImportJobSummary> Jobs)
    {
        public static PreviewResult Fail(string message) => new(false, message, string.Empty, string.Empty, string.Empty, 0, [], []);
    }

    public sealed record ExportResult(
        bool Success,
        string Message,
        string Format,
        string Filename,
        string Content,
        List<string> Warnings)
    {
        public static ExportResult Fail(string message) => new(false, message, string.Empty, string.Empty, string.Empty, []);
    }
}
