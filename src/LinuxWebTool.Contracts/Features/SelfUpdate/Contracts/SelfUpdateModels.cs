namespace LinuxWebTool.Contracts.Features.SelfUpdate.Contracts;

/// <summary>激活策略常量。</summary>
public static class SelfUpdatePolicies
{
    public const string WhenIdle = "WhenIdle";
    public const string Manual = "Manual";
    public const string Immediate = "Immediate";
}

/// <summary>单个活跃任务维度快照。</summary>
public sealed record WorkloadItem
{
    public string Category { get; init; } = "";
    public int Count { get; init; }
    public string Summary { get; init; } = "";
}

/// <summary>活跃任务整体快照。</summary>
public sealed record ActiveWorkloadSnapshot
{
    public bool IsIdle { get; init; } = true;
    public int TotalActive { get; init; }
    public DateTimeOffset? IdleSinceUtc { get; init; }
    public IReadOnlyList<WorkloadItem> Items { get; init; } = [];
}

/// <summary>更新清单的入口描述（与 manifest.json 契约一致）。</summary>
public sealed record UpdateEntry
{
    public string Command { get; init; } = "./LinuxWebTool.WebHost";
    public IReadOnlyList<string> Args { get; init; } = [];
}

/// <summary>前端层摘要。</summary>
public sealed record UpdateFrontendLayer
{
    public string? Sha256 { get; init; }
    public int FileCount { get; init; }
}

/// <summary>后端与原生库摘要。</summary>
public sealed record UpdateBackendLayer
{
    public string? Sha256 { get; init; }
    public string? PtyLibSha256 { get; init; }
}

/// <summary>变更分层描述。</summary>
public sealed record UpdateLayers
{
    public UpdateFrontendLayer? Frontend { get; init; }
    public Dictionary<string, string>? Plugins { get; init; }
    public UpdateBackendLayer? Backend { get; init; }
}

/// <summary>升级包 manifest.json。</summary>
public sealed record UpdateManifest
{
    public int SchemaVersion { get; init; } = 1;
    public string Version { get; init; } = "";
    public string? Commit { get; init; }
    public DateTimeOffset? BuildTimeUtc { get; init; }
    public string Arch { get; init; } = "amd64";
    public string Libc { get; init; } = "musl";
    public string RuntimeMode { get; init; } = "aot";
    public string? MinBaseImageVersion { get; init; }
    public UpdateEntry Entry { get; init; } = new();
    public UpdateLayers Layers { get; init; } = new();
    public string? DbBackupPath { get; init; }
    public string? DbBackupSha256 { get; init; }
}

/// <summary>待激活计划（pending.json）。</summary>
public sealed record PendingUpdatePlan
{
    public string SlotId { get; init; } = "";
    public string CandidateId { get; init; } = "";
    public string Layer { get; init; } = "L3";
    public string Policy { get; init; } = SelfUpdatePolicies.Manual;
    public int IdleGraceSeconds { get; init; } = 60;
    public string? Version { get; init; }
    public string? Commit { get; init; }
    public bool DetachPlugins { get; init; }
    public DateTimeOffset CreatedAtUtc { get; init; }
}

/// <summary>切换请求（switch-request.json）。</summary>
public sealed record SwitchRequestPayload
{
    public string TargetSlotId { get; init; } = "";
    public bool RestoreDatabase { get; init; }
    public string? DatabasePath { get; init; }
    public string? BackupDbPath { get; init; }
    public int? HealthTimeoutSeconds { get; init; }
    public string? RequestedBy { get; init; }
    public DateTimeOffset CreatedAtUtc { get; init; }
}

/// <summary>当前版本、运行环境、状态机与活跃任务总览。</summary>
public sealed record SelfUpdateStatusResponse
{
    public string CurrentVersion { get; init; } = "";
    public string? RunningSlotId { get; init; }
    public string? ImageBuildId { get; init; }
    public string Arch { get; init; } = "";
    public string Libc { get; init; } = "";
    public string RuntimeMode { get; init; } = "aot";
    public bool LauncherActive { get; init; }
    public string State { get; init; } = "Idle";
    public string RuntimeDir { get; init; } = "";
    public PendingUpdatePlan? Pending { get; init; }
    public ActiveWorkloadSnapshot Workloads { get; init; } = new();
    public bool CanRollback { get; init; }
    public string? CurrentSlotId { get; init; }
    public string? PreviousSlotId { get; init; }
    public string? HotFrontendSlotId { get; init; }
    public string? LastRollbackReason { get; init; }
    public string? LastActivatedAtUtc { get; init; }
    public string? LastError { get; init; }
}

/// <summary>检查 GitHub Release 请求。</summary>
public sealed record ReleaseCheckRequest
{
    public string? Repo { get; init; }
    public string? ProxyPrefix { get; init; }
    public bool IncludePrerelease { get; init; }
}

/// <summary>Release 资产条目。</summary>
public sealed record ReleaseAssetInfo
{
    public string Name { get; init; } = "";
    public string DownloadUrl { get; init; } = "";
    public long SizeBytes { get; init; }
    public string? Sha256 { get; init; }
    public bool Matched { get; init; }
    public bool IsBundle { get; init; }
}

/// <summary>GitHub Release 检查结果。</summary>
public sealed record ReleaseCheckResponse
{
    public bool Success { get; init; }
    public string Message { get; init; } = "";
    public string Repo { get; init; } = "";
    public string Tag { get; init; } = "";
    public string Name { get; init; } = "";
    public DateTimeOffset? PublishedAt { get; init; }
    public bool IsPrerelease { get; init; }
    public string ReleaseNotes { get; init; } = "";
    public string Arch { get; init; } = "";
    public string Libc { get; init; } = "";
    public bool UpdateAvailable { get; init; }
    public string? MatchedAssetName { get; init; }
    public string? MatchedAssetUrl { get; init; }
    public long MatchedSizeBytes { get; init; }
    public string? ExpectedSha256 { get; init; }
    public IReadOnlyList<ReleaseAssetInfo> Assets { get; init; } = [];
}

/// <summary>从 GitHub Release 暂存更新请求。</summary>
public sealed record StageReleaseRequest
{
    public string? Tag { get; init; }
    public string? AssetUrl { get; init; }
    public string? ExpectedSha256 { get; init; }
    public string? ProxyPrefix { get; init; }
    public string? Policy { get; init; }
    public int? IdleGraceSeconds { get; init; }
    public bool AutoApplyHotLayers { get; init; } = true;
    public bool DetachPlugins { get; init; }
}

/// <summary>从本地目录暂存更新请求。</summary>
public sealed record StageLocalRequest
{
    public string SourcePath { get; init; } = "";
    public string? VersionLabel { get; init; }
    public string? Policy { get; init; }
    public int? IdleGraceSeconds { get; init; }
    public bool AutoApplyHotLayers { get; init; } = true;
    public bool DetachPlugins { get; init; }
}

/// <summary>暂存结果。</summary>
public sealed record StageUpdateResponse
{
    public bool Success { get; init; }
    public string Message { get; init; } = "";
    public string Layer { get; init; } = "";
    public bool AppliedHot { get; init; }
    public bool RequiresRestart { get; init; }
    public bool PendingActivation { get; init; }
    public string? SlotId { get; init; }
    public string? CandidateId { get; init; }
    public UpdateManifest? Manifest { get; init; }
    public PendingUpdatePlan? Pending { get; init; }
}
