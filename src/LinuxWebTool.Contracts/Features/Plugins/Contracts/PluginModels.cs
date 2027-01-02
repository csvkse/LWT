namespace LinuxWebTool.Contracts.Features.Plugins.Contracts;

public enum PluginProfile
{
    Resident = 0,
    OneShot = 1,
    Serverless = 2,
    Wasm = 3
}

public enum PluginLifecycle
{
    Interpreted = 0,    // 纯解释型脚本 (Python, Node, Bash, Ps)，无需构建
    PrebuiltBinary = 1, // 预编译分发的二进制 (直接运行 ELF/PE/Wasm)
    SourceCompiled = 2  // 源码编译型，必须声明 build 契约节点
}

public enum InterfaceProtocol
{
    Http = 0,           // HTTP / REST 端点
    UnixSocket = 1,     // Unix Domain Socket (UDS) 零端口高吞吐通信
    StdioJsonRpc = 2,   // 标准输入输出 JSON-RPC 2.0 管道 (MCP / LSP 风格)
    WasmAbi = 3,        // WebAssembly 内存导出符号
    CliArgs = 4         // POSIX 命令行参数
}

public enum PluginRuntime
{
    Node = 0,
    Python = 1,
    DotNet = 2,
    Bash = 3,
    PowerShell = 4,
    Native = 5,
    Go = 6,
    Wasm = 7
}

public enum PluginState
{
    Stopped = 0,
    Starting = 1,
    Running = 2,
    Crashed = 3,
    Backoff = 4,
    Degraded = 5,
    Disabled = 6,
    MissingRuntime = 7,
    MissingDependencies = 8,
    Probing = 9,
    Draining = 10
}

public sealed record PluginNetworkConfig
{
    public string Mode { get; init; } = "none"; // "none" | "path" | "port"
    public int? Port { get; init; }
    public string? PortEnv { get; init; }
    public string? PathPrefix { get; init; }
    public bool SupportHttp { get => Mode == "port" || Mode == "path" || Port > 0; init { if (value && Mode == "none") Mode = "port"; } }
    public string PortConflictPolicy { get; init; } = "avoid"; // "avoid" | "strict"

    public string AuthMode { get; init; } = "inherit"; // "inherit" | "hybrid" | "apikey" | "anonymous"
    public IReadOnlyList<string> PublicPaths { get; init; } = [];
    public bool RequireInternalSecret { get; init; } = false;

    /// <summary>
    /// 插件内部具名额外端口声明（见 <see cref="PluginExtraPortConfig"/>）。
    /// 本属性只持有引用；分配、环境变量注入与占用回收由平台负责。
    /// </summary>
    public IReadOnlyList<PluginExtraPortConfig> ExtraPorts { get; init; } = [];
}

public sealed record PluginStorageConfig
{
    public bool EnableSqlite { get; init; }
    public bool EnableKv { get; init; }

    /// <summary>
    /// 需要只读共享其数据卷路径的同级插件 ID 列表。每个引用注入
    /// <c>LWT_VOLUME_&lt;ID 大写&gt;</c>（指向该插件的数据卷目录），供跨插件路径协作。
    /// </summary>
    public IReadOnlyList<string> VolumeRefs { get; init; } = [];
}

/// <summary>
/// 插件安全策略声明（清单 v3 可选节点）。
/// <see cref="AllowedCallers"/> 约束哪些插件可通过宿主透明互调网关调用本插件；
/// 未声明或为空时默认拒绝插件间调用（平台管理会话不受影响）。
/// </summary>
public sealed record PluginSecuritySpec
{
    public IReadOnlyList<string> AllowedCallers { get; init; } = [];
    /// <summary>插件声明申请的宿主受控代理能力（如 remote-hosts:exec、managed-nodes:exec），缺省为空（默认拒绝）。</summary>
    public IReadOnlyList<string> HostCapabilities { get; init; } = [];
}

public sealed record PluginSupervisionConfig
{
    public bool AutoRestart { get; init; } = true;
    public bool? AutoStart { get; init; }
    public int FlappingThresholdSec { get; init; } = 10;
    public int MaxCrashRetries { get; init; } = 5;
    public int MaxRestarts { get => MaxCrashRetries; init => MaxCrashRetries = value; }
}

public sealed record PluginUiConfig
{
    public string? Entry { get; init; }
    public string? Title { get; init; }
    public string? Icon { get; init; }

    /// <summary>可选工作台增强声明（scrollbar/enhancers/custom*Asset），由平台原样透传至前端。</summary>
    public System.Text.Json.JsonElement? Workbench { get; init; }
}

public sealed record PluginCustomAction
{
    public required string Action { get; init; }
    public required string Label { get; init; }
    public string? Icon { get; init; }
    public bool RequireParam { get; init; }
    public string? ParamPlaceholder { get; init; }
    public string Executor { get; init; } = "script";
    public NativeCommandDefinition? Command { get; init; }
}

public sealed record PluginConfigField
{
    public required string Field { get; init; }
    public required string Label { get; init; }
    public string Type { get; init; } = "text"; // text, password, number, boolean
    public bool Required { get; init; }
    public string? DefaultValue { get; init; }
}

// 依赖相关契约（PluginDependencyProbeConfig / PluginDependencyConfig /
// PluginDependencyScopeRules / PluginDependencies）已按领域拆分至 PluginDependencyModels.cs。

public sealed record PluginVersioningSpec
{
    public bool Enabled { get; init; } = true;
    public string Source { get; init; } = "npm";
    public string? Package { get; init; }
    public string? Repo { get; init; }
    public string DefaultSpec { get; init; } = "latest";
    public int MaxKeptVersions { get; init; } = 3;
}

public sealed record PluginManifest
{
    public int ManifestVersion { get; init; } = 1;
    public required string Id { get; init; }
    public required string Name { get; init; }
    public string Version { get; init; } = "1.0.0";
    public string Description { get; init; } = "";
    public string Icon { get; init; } = "🧩";
    public string Category { get; init; } = "General";
    public bool IsEnabled { get; init; } = true;
    public bool Enabled => IsEnabled;
    public string Target { get; init; } = "container";

    public PluginProfile Profile { get; init; } = PluginProfile.Resident;
    public PluginRuntime Runtime { get; init; } = PluginRuntime.Node;
    public string Entrypoint { get; init; } = "";
    public IReadOnlyList<string> Arguments { get; init; } = [];
    public IReadOnlyDictionary<string, string> Environment { get; init; } = new Dictionary<string, string>();
    public string Source { get; init; } = "package";
    public string ProgramRef { get; init; } = "";

    public PluginNetworkConfig? Network { get; init; }
    public PluginIngressConfig? Ingress { get; init; }
    public PluginStorageConfig? Storage { get; init; }
    public PluginSecuritySpec? Security { get; init; }
    public PluginSupervisionConfig? Supervision { get; init; }
    public PluginUiConfig? Ui { get; init; }
    public IReadOnlyList<PluginCustomAction> CustomActions { get; init; } = [];
    public IReadOnlyList<PluginConfigField> ConfigForm { get; init; } = [];

    /// <summary>
    /// 平台级共享环境配置集引用（Phase 3）。按声明顺序合并，后出现的 profile 覆盖先出现的；
    /// <see cref="Environment"/> 显式声明的键与平台保留键始终优先，不被共享配置集覆盖。
    /// </summary>
    public IReadOnlyList<string> EnvRefs { get; init; } = [];

    public PluginDependencies? Dependencies { get; init; }
    public IReadOnlyList<PluginDependencyConfig>? OptionalDependencies { get; init; }
    public IReadOnlyDictionary<string, string>? InstallGuide { get; init; }

    // Schema v3.1 通用多维架构核心字段
    public PluginArchetype? Archetype { get; init; }
    public PluginLayoutSpec? Layout { get; init; }
    public PluginBuildSpec? Build { get; init; }
    public PluginInterfaceSpec? Interface { get; init; }
    public PluginResourceSpec? Resources { get; init; }
    public PluginProbeSpec? Probes { get; init; }
    public IReadOnlyList<string> Permissions { get; init; } = [];
    public System.Text.Json.JsonElement? ConfigSchema { get; init; }
    public PluginEventsSpec? Events { get; init; }
    public PluginVersioningSpec? Versioning { get; init; }

    public PluginLifecycle GetEffectiveLifecycle() =>
        Archetype?.Lifecycle ?? (Profile == PluginProfile.Wasm ? PluginLifecycle.SourceCompiled : (Runtime == PluginRuntime.Go ? PluginLifecycle.SourceCompiled : PluginLifecycle.Interpreted));

    public InterfaceProtocol GetEffectiveProtocol() =>
        Interface?.Protocol ?? Archetype?.Protocol ?? (Profile == PluginProfile.Wasm ? InterfaceProtocol.WasmAbi : InterfaceProtocol.Http);

    public IReadOnlyList<PluginDependencyConfig> GetUnifiedDependencies()
    {
        if (OptionalDependencies != null && OptionalDependencies.Count > 0)
            return OptionalDependencies;
        if (Dependencies != null)
        {
            if (Dependencies.Items.Count > 0) return Dependencies.Items;
            var list = new List<PluginDependencyConfig>();
            foreach (var b in Dependencies.Binaries)
            {
                list.Add(new PluginDependencyConfig
                {
                    Id = b,
                    Name = b,
                    Required = true,
                    Recommended = true,
                    Description = $"系统依赖二进制工具: {b}",
                    Probe = new PluginDependencyProbeConfig { Command = b, Args = ["--version"] }
                });
            }
            return list;
        }
        return [];
    }
}

public sealed record PluginInstanceDto
{
    public required PluginManifest Manifest { get; init; }
    public string Id => Manifest.Id;
    public string Name => Manifest.Name;
    public PluginProfile Profile => Manifest.Profile;
    public PluginLifecycle Lifecycle => Manifest.GetEffectiveLifecycle();
    public InterfaceProtocol Protocol => Manifest.GetEffectiveProtocol();
    public PluginRuntime Runtime => Manifest.Runtime;
    public bool IsEnabled => Manifest.IsEnabled;
    public PluginState State { get; init; } = PluginState.Stopped;
    public int? AllocatedPort { get; init; }
    public bool IsPortAvoided { get; init; }
    public int? ConfiguredPort { get; init; }

    private IReadOnlyDictionary<string, int>? _allocatedExtraPorts;

    /// <summary>
    /// 平台分配给插件具名内部端口的实际值（名称 → 端口）。
    /// Ingress 的 <c>destination</c> 用 <c>{port:名称}</c> 引用，从而无需写死端口号。
    /// </summary>
    public IReadOnlyDictionary<string, int> AllocatedExtraPorts
    {
        get => _allocatedExtraPorts ?? new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        init => _allocatedExtraPorts = value;
    }

    /// <summary>
    /// 兼容性运行端口：优先取运行时分配端口，未启动时取预设配置端口。
    /// 解决 Webview 控制台及外部客户端序列化取值字段不匹配问题。
    /// </summary>
    public int? Port => AllocatedPort ?? ConfiguredPort;

    public string? PortConflictReason { get; init; }
    public int? ProcessId { get; init; }
    public string? AccessUrl { get; init; }
    public string? GatewayUrl => AccessUrl;
    public string? InternalSecret { get; init; }
    public string? StatusMessage { get; init; }
    public int CrashCount { get; init; }
    public DateTimeOffset? StartedAt { get; init; }
    public DateTimeOffset? LastCrashAt { get; init; }
    public bool IsMissingRuntime { get; init; }
    public string? MissingRuntimeMessage { get; init; }
    public bool IsMissingDependencies { get; init; }
    public string? MissingDependenciesMessage { get; init; }
    public bool AutoStart => Manifest.Supervision?.AutoStart ?? (Manifest.Profile == PluginProfile.Resident);
    public string? EffectiveInstallGuide { get; init; }
    public IReadOnlyList<PluginCustomAction> CustomActions => Manifest.CustomActions;
    public PluginUiConfig? Ui => Manifest.Ui;
    public IReadOnlyList<PluginDependencyConfig> Dependencies { get; init; } = [];
}
