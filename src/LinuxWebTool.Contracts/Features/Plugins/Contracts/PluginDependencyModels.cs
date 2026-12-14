namespace LinuxWebTool.Contracts.Features.Plugins.Contracts;

/// <summary>依赖探测声明：用于在容器内执行探针命令并判定依赖是否可用。</summary>
public sealed record PluginDependencyProbeConfig
{
    public string Command { get; init; } = "";
    public IReadOnlyList<string> Args { get; init; } = [];
}

/// <summary>单个插件依赖项声明与探测结果快照。</summary>
public sealed record PluginDependencyConfig
{
    public required string Id { get; init; }
    public required string Name { get; init; }
    public string Scope { get; init; } = "container";
    public string Kind { get; init; } = "binary";
    public string? InstallDocumentationUrl { get; init; }
    public string ProbeStatus { get; init; } = "Unknown";
    public bool Required { get; init; }
    public bool Recommended { get; init; } = true;
    public string Description { get; init; } = "";
    public PluginDependencyProbeConfig? Probe { get; init; }
    public IReadOnlyDictionary<string, string>? InstallGuide { get; init; }
    public bool IsInstalled { get; init; }
}

/// <summary>依赖作用域归一化规则：容器内探测、宿主/外部仅提示。</summary>
public static class PluginDependencyScopeRules
{
    public static string Normalize(string? scope) => scope?.Trim().ToLowerInvariant() switch
    {
        null or "" => "container",
        "container" => "container",
        "host" => "host",
        "external" => "external",
        _ => "unknown"
    };

    public static bool ShouldProbeInCurrentProcess(string? scope) => Normalize(scope) == "container";

    public static bool BlocksPluginReadiness(string? scope, bool required, bool isInstalled) =>
        Normalize(scope) == "container" && required && !isInstalled;
}

/// <summary>插件清单中的依赖节点（支持旧式 Runners/Binaries 与新版 Items 双形态）。</summary>
[System.Text.Json.Serialization.JsonConverter(typeof(PluginDependenciesJsonConverter))]
public sealed record PluginDependencies
{
    public IReadOnlyList<string> Runners { get; init; } = [];
    public IReadOnlyList<string> Binaries { get; init; } = [];
    public IReadOnlyList<PluginDependencyConfig> Items { get; init; } = [];
}
