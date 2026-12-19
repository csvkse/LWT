namespace LinuxWebTool.WebHost.Features.Nodes;

/// <summary>配置同步模式与域常量。</summary>
public static class ConfigSyncConstants
{
    public const int SchemaVersion = 1;
    public const int MaxLightweightFileBytes = 5 * 1024 * 1024; // 5 MiB per file in JSON bundle
    public const long MaxBundleTotalBytes = 64L * 1024 * 1024; // 64 MiB JSON bundle safety cap
    public const int MaxSnapshotsRetained = 10;

    public const string ModeMerge = "merge";
    public const string ModeReplaceScope = "replace-scope";
    public const string ModeReplaceFull = "replace-full";

    public const string DirectionPush = "push";
    public const string DirectionPull = "pull";

    public const string ScopeMounts = "mounts";
    public const string ScopePluginsConfig = "plugins-config";
    public const string ScopeAgents = "agents";
    public const string ScopeOps = "ops";
    public const string ScopeAdmin = "admin";
    public const string ScopeNetworkIdentity = "network-identity";

    public static readonly IReadOnlyList<string> AllDefaultScopes =
    [
        ScopeMounts,
        ScopePluginsConfig,
        ScopeAgents,
        ScopeOps
    ];

    public static readonly IReadOnlyList<string> AllKnownScopes =
    [
        ScopeMounts,
        ScopePluginsConfig,
        ScopeAgents,
        ScopeOps,
        ScopeNetworkIdentity,
        ScopeAdmin
    ];
}

/// <summary>无损类型化的 SQLite 单元格值（AOT 安全，零 object 装箱）。</summary>
public sealed record ConfigSyncCell
{
    /// <summary>null | text | int | real | blob</summary>
    public string Kind { get; init; } = "null";
    public string? TextValue { get; init; }
    public long? IntValue { get; init; }
    public double? RealValue { get; init; }
    public string? BlobBase64 { get; init; }

    public static ConfigSyncCell Null { get; } = new() { Kind = "null" };
    public static ConfigSyncCell FromText(string? value) => value is null ? Null : new() { Kind = "text", TextValue = value };
    public static ConfigSyncCell FromInt(long value) => new() { Kind = "int", IntValue = value };
    public static ConfigSyncCell FromReal(double value) => new() { Kind = "real", RealValue = value };
    public static ConfigSyncCell FromBlob(byte[] bytes) => new() { Kind = "blob", BlobBase64 = Convert.ToBase64String(bytes) };
}

/// <summary>单张配置表导出的切片数据。</summary>
public sealed record ConfigSyncTableSlice
{
    public string TableName { get; init; } = string.Empty;
    public string Domain { get; init; } = string.Empty;
    public string KeyColumn { get; init; } = "Id";
    public IReadOnlyList<string> SecretColumns { get; init; } = [];
    public IReadOnlyList<Dictionary<string, ConfigSyncCell>> Rows { get; init; } = [];
}

/// <summary>配置文件条目（mount-creds / plugins_data/volumes / admin.json 等）。</summary>
public sealed record ConfigSyncFileItem
{
    public string Domain { get; init; } = string.Empty;
    public string SubScope { get; init; } = string.Empty;
    /// <summary>相对于 DataPaths.Root 的规范化 POSIX 相对路径。</summary>
    public string RelativePath { get; init; } = string.Empty;
    public long Size { get; init; }
    public string Sha256 { get; init; } = string.Empty;
    public bool IsSecret { get; init; }
    public bool IsUnixPrivate { get; init; }
    public string? ContentBase64 { get; init; }
}

/// <summary>跨节点配置同步包（版本化、带 SHA-256 清单与脱敏凭据信封标记）。</summary>
public sealed record ConfigSyncBundle
{
    public int SchemaVersion { get; init; } = ConfigSyncConstants.SchemaVersion;
    public string SourceNodeId { get; init; } = string.Empty;
    public DateTimeOffset ExportedAt { get; init; } = DateTimeOffset.UtcNow;
    public bool IncludeSecrets { get; init; }
    public IReadOnlyList<string> Scopes { get; init; } = [];
    public IReadOnlyList<string> PluginIds { get; init; } = [];
    public IReadOnlyList<ConfigSyncTableSlice> Tables { get; init; } = [];
    public IReadOnlyList<ConfigSyncFileItem> Files { get; init; } = [];
    public string Sha256 { get; init; } = string.Empty;
}

/// <summary>导出配置包请求。</summary>
public sealed record ConfigSyncExportRequest
{
    public IReadOnlyList<string>? Scopes { get; init; }
    public IReadOnlyList<string>? PluginIds { get; init; }
    public bool IncludeSecrets { get; init; } = true;
    public bool IncludeNetworkIdentity { get; init; }
    public bool IncludeAdmin { get; init; }
    public bool ManifestOnly { get; init; }
}

/// <summary>冲突项解决决策：source（以源覆盖）| target（保留目标）。</summary>
public sealed record ConfigSyncConflictDecision
{
    public string ItemKey { get; init; } = string.Empty;
    public string Resolution { get; init; } = "source";
}

/// <summary>服务端 Dry-Run 预览请求（直接发往目标节点）。</summary>
public sealed record ConfigSyncSelfPreviewRequest
{
    public ConfigSyncBundle Bundle { get; init; } = new();
    public string Mode { get; init; } = ConfigSyncConstants.ModeMerge;
    public IReadOnlyList<ConfigSyncConflictDecision>? ConflictDecisions { get; init; }
}

/// <summary>服务端 Apply 执行请求（携带 planDigest 防止预检后漂移）。</summary>
public sealed record ConfigSyncSelfApplyRequest
{
    public ConfigSyncBundle Bundle { get; init; } = new();
    public string Mode { get; init; } = ConfigSyncConstants.ModeMerge;
    public string ExpectedPlanDigest { get; init; } = string.Empty;
    public IReadOnlyList<ConfigSyncConflictDecision>? ConflictDecisions { get; init; }
    public bool RestartAffectedPlugins { get; init; } = true;
}

/// <summary>单个配置域的 Diff 预览统计。</summary>
public sealed record ConfigSyncDomainDiff
{
    public string Domain { get; init; } = string.Empty;
    public string Label { get; init; } = string.Empty;
    public int Adds { get; init; }
    public int Updates { get; init; }
    public int Deletes { get; init; }
    public int Unchanged { get; init; }
    public int Conflicts { get; init; }
    public int SkippedSecrets { get; init; }
    public long FileBytes { get; init; }
    public IReadOnlyList<ConfigSyncItemDiff> Items { get; init; } = [];
}

/// <summary>单条配置/文件的脱敏 Diff 明细（永不含密钥明文）。</summary>
public sealed record ConfigSyncItemDiff
{
    /// <summary>表名或 "file"。</summary>
    public string Kind { get; init; } = string.Empty;
    public string Domain { get; init; } = string.Empty;
    public string ItemKey { get; init; } = string.Empty;
    public string DisplayName { get; init; } = string.Empty;
    /// <summary>add | update | delete | unchanged | conflict | skip</summary>
    public string Action { get; init; } = string.Empty;
    public bool HasSecret { get; init; }
    public bool SecretChanged { get; init; }
    public IReadOnlyList<string> ChangedFields { get; init; } = [];
    public string? Resolution { get; init; }
}

/// <summary>Dry-Run 预览响应。</summary>
public sealed record ConfigSyncPreviewResponse
{
    public string PlanDigest { get; init; } = string.Empty;
    public string BundleSha256 { get; init; } = string.Empty;
    public string Mode { get; init; } = ConfigSyncConstants.ModeMerge;
    public string Direction { get; init; } = ConfigSyncConstants.DirectionPush;
    public string SourceNodeId { get; init; } = string.Empty;
    public string TargetNodeId { get; init; } = string.Empty;
    public string RiskLevel { get; init; } = "L2";
    public string? RequireTypedTarget { get; init; }
    public bool IncludeSecrets { get; init; }
    public int TotalAdds { get; init; }
    public int TotalUpdates { get; init; }
    public int TotalDeletes { get; init; }
    public int TotalUnchanged { get; init; }
    public int TotalConflicts { get; init; }
    public int TotalFiles { get; init; }
    public long TotalBytes { get; init; }
    public IReadOnlyList<string> AffectedPlugins { get; init; } = [];
    public IReadOnlyList<string> Warnings { get; init; } = [];
    public IReadOnlyList<ConfigSyncDomainDiff> Domains { get; init; } = [];
}

/// <summary>Apply 执行结果。</summary>
public sealed record ConfigSyncApplyResponse
{
    public bool Success { get; init; }
    public string SnapshotId { get; init; } = string.Empty;
    public string PlanDigest { get; init; } = string.Empty;
    public string Mode { get; init; } = string.Empty;
    public int AppliedRows { get; init; }
    public int DeletedRows { get; init; }
    public int AppliedFiles { get; init; }
    public int DeletedFiles { get; init; }
    public int SkippedItems { get; init; }
    public IReadOnlyList<string> RestartedPlugins { get; init; } = [];
    public IReadOnlyList<string> Warnings { get; init; } = [];
    public string Message { get; init; } = string.Empty;
}

/// <summary>主控端发起的配置同步预检请求。</summary>
public sealed record NodeConfigSyncPreviewRequest
{
    /// <summary>push | pull</summary>
    public string Direction { get; init; } = ConfigSyncConstants.DirectionPush;
    /// <summary>merge | replace-scope | replace-full</summary>
    public string Mode { get; init; } = ConfigSyncConstants.ModeMerge;
    public IReadOnlyList<string>? Scopes { get; init; }
    public IReadOnlyList<string>? PluginIds { get; init; }
    public bool IncludeSecrets { get; init; } = true;
    public bool IncludeNetworkIdentity { get; init; }
    public bool IncludeAdmin { get; init; }
    public IReadOnlyList<ConfigSyncConflictDecision>? ConflictDecisions { get; init; }
}

/// <summary>主控端发起的配置同步执行请求。</summary>
public sealed record NodeConfigSyncApplyRequest
{
    public string Direction { get; init; } = ConfigSyncConstants.DirectionPush;
    public string Mode { get; init; } = ConfigSyncConstants.ModeMerge;
    public IReadOnlyList<string>? Scopes { get; init; }
    public IReadOnlyList<string>? PluginIds { get; init; }
    public bool IncludeSecrets { get; init; } = true;
    public bool IncludeNetworkIdentity { get; init; }
    public bool IncludeAdmin { get; init; }
    public bool RestartAffectedPlugins { get; init; } = true;
    /// <summary>P3：可选顺带流式同步大体积工作台运行时与 /root Agent 目录。</summary>
    public bool IncludeRuntime { get; init; }
    public bool IncludeRootAgents { get; init; }
    public string ExpectedPlanDigest { get; init; } = string.Empty;
    public string? ConfirmToken { get; init; }
    public IReadOnlyList<ConfigSyncConflictDecision>? ConflictDecisions { get; init; }
}

/// <summary>同步前自动快照元信息。</summary>
public sealed record ConfigSyncSnapshotInfo
{
    public string SnapshotId { get; init; } = string.Empty;
    public DateTimeOffset CreatedAt { get; init; }
    public string Mode { get; init; } = string.Empty;
    public string SourceNodeId { get; init; } = string.Empty;
    public IReadOnlyList<string> Scopes { get; init; } = [];
    public long SizeBytes { get; init; }
    public int FileCount { get; init; }
    public bool HasDatabaseBackup { get; init; }
}

/// <summary>回滚请求与结果。</summary>
public sealed record ConfigSyncRollbackRequest
{
    public string SnapshotId { get; init; } = string.Empty;
    public string? Direction { get; init; }
    public string? ConfirmToken { get; init; }
    public bool RestartAffectedPlugins { get; init; } = true;
}

public sealed record ConfigSyncRollbackResponse
{
    public bool Success { get; init; }
    public string SnapshotId { get; init; } = string.Empty;
    public int RestoredTables { get; init; }
    public int RestoredFiles { get; init; }
    public IReadOnlyList<string> RestartedPlugins { get; init; } = [];
    public string Message { get; init; } = string.Empty;
}

/// <summary>节点本地可同步域目录信息（供前端选择器渲染）。</summary>
public sealed record ConfigSyncPluginVolumeInfo
{
    public string PluginId { get; init; } = string.Empty;
    public long SizeBytes { get; init; }
    public int FileCount { get; init; }
    public bool IsHeavyRuntime { get; init; }
    public bool HasSecrets { get; init; }
}

public sealed record ConfigSyncDomainCatalogItem
{
    public string Id { get; init; } = string.Empty;
    public string Label { get; init; } = string.Empty;
    public string Description { get; init; } = string.Empty;
    public bool DefaultSelected { get; init; }
    public IReadOnlyList<string> Tables { get; init; } = [];
}

public sealed record ConfigSyncCatalogResponse
{
    public string NodeId { get; init; } = string.Empty;
    public IReadOnlyList<ConfigSyncDomainCatalogItem> Domains { get; init; } = [];
    public IReadOnlyList<ConfigSyncPluginVolumeInfo> PluginVolumes { get; init; } = [];
    public IReadOnlyList<string> RootAgentDirs { get; init; } = [];
    public IReadOnlyList<string> PermanentExclusions { get; init; } = [];
}

/// <summary>P3 大体积运行时 / Agent 目录流式同步请求与结果。</summary>
public sealed record ConfigSyncRuntimeStreamRequest
{
    public string Direction { get; init; } = ConfigSyncConstants.DirectionPush;
    public bool IncludeRuntime { get; init; } = true;
    public bool IncludeRootAgents { get; init; } = true;
    public IReadOnlyList<string>? RuntimePluginIds { get; init; }
    public string? ConfirmToken { get; init; }
}

public sealed record ConfigSyncRuntimeStreamResult
{
    public bool Success { get; init; }
    public int TransferredFiles { get; init; }
    public long TransferredBytes { get; init; }
    public int SkippedFiles { get; init; }
    public IReadOnlyList<string> IncludedRoots { get; init; } = [];
    public string Message { get; init; } = string.Empty;
}
