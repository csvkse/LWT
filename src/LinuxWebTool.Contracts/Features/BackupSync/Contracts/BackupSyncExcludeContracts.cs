namespace LinuxWebTool.Contracts.Features.BackupSync.Contracts;

/// <summary>探测排除规则请求</summary>
public sealed record ProbeExcludesRequest
{
    public string Path { get; init; } = string.Empty;
}

/// <summary>排除规则推荐项</summary>
public sealed record ExcludeRecommendationItem
{
    public string Pattern { get; init; } = string.Empty;
    public string Category { get; init; } = string.Empty;
    public string Reason { get; init; } = string.Empty;
    public List<string> MatchedPaths { get; init; } = [];
    public bool IsRecommended { get; init; } = true;
    public string ImpactLevel { get; init; } = "High"; // High | Medium | Low
}

/// <summary>常用排除规则预设模板</summary>
public sealed record ExcludePresetTemplate
{
    public string Name { get; init; } = string.Empty;
    public string Description { get; init; } = string.Empty;
    public List<string> Patterns { get; init; } = [];
}

/// <summary>探测排除规则响应</summary>
public sealed record ProbeExcludesResponse
{
    public bool Success { get; init; }
    public string Message { get; init; } = string.Empty;
    public string ScannedPath { get; init; } = string.Empty;
    public List<string> DetectedTechStacks { get; init; } = [];
    public List<ExcludeRecommendationItem> Recommendations { get; init; } = [];
    public List<ExcludePresetTemplate> PresetTemplates { get; init; } = [];
}

/// <summary>排除规则导入预演请求（支持 .gitignore / GoodSync .tix / LWT JSON）。</summary>
public sealed record ExcludeRuleImportPreviewRequest
{
    public string Content { get; init; } = string.Empty;
    public string Format { get; init; } = "auto"; // auto | gitignore | tix | json
    public string? JobName { get; init; }         // .tix 多任务时指定任务名
}

public sealed record ExcludeImportJobSummary
{
    public string Name { get; init; } = string.Empty;
    public int IncludedCount { get; init; }
    public int ExcludedCount { get; init; }
    public int RuleCount { get; init; }
}

public sealed record ExcludeRuleImportPreviewResponse
{
    public bool Success { get; init; }
    public string Message { get; init; } = string.Empty;
    public string SourceFormat { get; init; } = string.Empty;
    public string SelectedJob { get; init; } = string.Empty;
    public string NormalizedRules { get; init; } = string.Empty;
    public int RuleCount { get; init; }
    public List<string> Warnings { get; init; } = [];
    public List<ExcludeImportJobSummary> Jobs { get; init; } = [];
}

/// <summary>将排除规则直接应用到指定已保存任务。</summary>
public sealed record ApplyTaskExcludeImportRequest
{
    public string Content { get; init; } = string.Empty;
    public string Format { get; init; } = "auto";
    public string? JobName { get; init; }
    public bool? IncludeTreeGitignores { get; init; }
}

public sealed record ApplyTaskExcludeImportResponse
{
    public bool Success { get; init; }
    public string Message { get; init; } = string.Empty;
    public string ExcludeRules { get; init; } = string.Empty;
    public int RuleCount { get; init; }
    public List<string> Warnings { get; init; } = [];
}

/// <summary>导出规则请求（gitignore | tix | json）。</summary>
public sealed record ExportExcludeRulesRequest
{
    public string Rules { get; init; } = string.Empty;
    public string Format { get; init; } = "gitignore";
    public string? JobName { get; init; }
}

public sealed record ExportExcludeRulesResponse
{
    public bool Success { get; init; }
    public string Message { get; init; } = string.Empty;
    public string Format { get; init; } = string.Empty;
    public string Filename { get; init; } = string.Empty;
    public string Content { get; init; } = string.Empty;
    public List<string> Warnings { get; init; } = [];
}

/// <summary>LWT JSON 导出文档结构。</summary>
public sealed record ExcludeRulesExportDocument
{
    public int Version { get; init; } = 1;
    public string Format { get; init; } = "lwt-exclude-rules";
    public string Syntax { get; init; } = "gitignore";
    public string Rules { get; init; } = string.Empty;
}

/// <summary>测试相对路径命中哪条规则（调试工具）。</summary>
public sealed record TestExcludeRuleRequest
{
    public string Rules { get; init; } = string.Empty;
    public string Path { get; init; } = string.Empty;
    public bool IsDirectory { get; init; }
    public string? SourcePath { get; init; }
    public bool IncludeTreeGitignores { get; init; }
}

public sealed record TestExcludeRuleResponse
{
    public bool Success { get; init; }
    public string Message { get; init; } = string.Empty;
    public bool IsExcluded { get; init; }
    public string? MatchedRule { get; init; }
    public int MatchedLine { get; init; }
    public string Source { get; init; } = "user"; // user | tree
}
