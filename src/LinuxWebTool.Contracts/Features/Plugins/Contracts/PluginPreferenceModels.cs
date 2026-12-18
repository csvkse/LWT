namespace LinuxWebTool.Contracts.Features.Plugins.Contracts;

/// <summary>
/// 插件中心预设暗黑语义色板白名单（禁止任意颜色注入，保障 WCAG 对比度）。
/// </summary>
public static class PluginVisualTokens
{
    public static readonly IReadOnlySet<string> AllowedColors = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "cyan", "emerald", "amber", "violet", "rose", "sky", "fuchsia", "slate"
    };

    public static string NormalizeColor(string? color, string fallback = "cyan")
    {
        if (string.IsNullOrWhiteSpace(color)) return fallback;
        var trimmed = color.Trim().ToLowerInvariant();
        return AllowedColors.Contains(trimmed) ? trimmed : fallback;
    }
}

public sealed record PluginGroupDto
{
    public string Id { get; init; } = "";
    public string Name { get; init; } = "";
    public string ColorToken { get; init; } = "cyan";
    public string Icon { get; init; } = "📁";
    public int SortOrder { get; init; }
    public bool IsCollapsed { get; init; }
    public string CreatedAt { get; init; } = "";
}

public sealed record PluginGroupUpsertRequest
{
    public string Name { get; init; } = "";
    public string? ColorToken { get; init; }
    public string? Icon { get; init; }
    public int SortOrder { get; init; }
    public bool IsCollapsed { get; init; }
}

public sealed record PluginUserPrefDto
{
    public string PluginId { get; init; } = "";
    public string? GroupId { get; init; }
    public bool IsFavorite { get; init; }
    public bool PinToDock { get; init; }
    public bool IsArchived { get; init; }
    public string? ColorToken { get; init; }
    public string? CustomIcon { get; init; }
    public string? Alias { get; init; }
    public int SortOrder { get; init; }
    public int UseCount { get; init; }
    public string? LastUsedAt { get; init; }
}

public sealed record PluginUserPrefUpdateRequest
{
    public string? GroupId { get; init; }
    public bool? IsFavorite { get; init; }
    public bool? PinToDock { get; init; }
    public bool? IsArchived { get; init; }
    public string? ColorToken { get; init; }
    public string? CustomIcon { get; init; }
    public string? Alias { get; init; }
    public int? SortOrder { get; init; }
    public bool ClearGroup { get; init; }
    public bool ClearColor { get; init; }
}

public sealed record WorkspaceUiPrefUpdateRequest
{
    public string Key { get; init; } = "";
    public string Value { get; init; } = "";
}

/// <summary>单插件工作台增强与色彩跟随配置（JSON 原文由前端 schema 归一化）。</summary>
public sealed record WorkbenchPreferenceDto
{
    public string PluginId { get; init; } = "";
    public string ConfigJson { get; init; } = "";
}

public sealed record WorkbenchPreferenceUpdateRequest
{
    public string? ConfigJson { get; init; }
}

public sealed record PluginPreferencesBundleDto
{
    public IReadOnlyList<PluginGroupDto> Groups { get; init; } = [];
    public IReadOnlyList<PluginUserPrefDto> PluginPrefs { get; init; } = [];
    public IReadOnlyDictionary<string, string> UiPrefs { get; init; } = new Dictionary<string, string>();
}
