namespace LinuxWebTool.Contracts.Features.SelfUpdate.Contracts;

/// <summary>立即激活待生效更新请求。</summary>
public sealed record ActivateUpdateRequest
{
    public string? SlotId { get; init; }
    public bool Force { get; init; }
    public string? Policy { get; init; }
    public int? IdleGraceSeconds { get; init; }
    public bool DetachPlugins { get; init; }
}

/// <summary>激活结果。</summary>
public sealed record ActivateUpdateResponse
{
    public bool Success { get; init; }
    public string Message { get; init; } = "";
    public string State { get; init; } = "";
    public string? SlotId { get; init; }
    public bool Stopping { get; init; }
    public int? ExitCode { get; init; }
    public PendingUpdatePlan? Pending { get; init; }
    public IReadOnlyList<WorkloadItem> BlockingWorkloads { get; init; } = [];
}

/// <summary>取消待激活计划请求。</summary>
public sealed record CancelPendingRequest
{
    public bool CleanStaging { get; init; }
}

/// <summary>通用消息响应。</summary>
public sealed record MessageResponse
{
    public string Message { get; init; } = "";
}

/// <summary>回滚请求。</summary>
public sealed record RollbackUpdateRequest
{
    public string? TargetSlotId { get; init; }
    public bool RestoreDatabase { get; init; }
    public bool Force { get; init; }
}

/// <summary>回滚结果。</summary>
public sealed record RollbackUpdateResponse
{
    public bool Success { get; init; }
    public string Message { get; init; } = "";
    public string? TargetSlotId { get; init; }
    public bool RequiresRestart { get; init; }
    public bool Stopping { get; init; }
    public int? ExitCode { get; init; }
}

/// <summary>运行时槽位信息。</summary>
public sealed record RuntimeSlotInfo
{
    public string SlotId { get; init; } = "";
    public string? Version { get; init; }
    public string? Commit { get; init; }
    public string? Arch { get; init; }
    public string? Libc { get; init; }
    public string? RuntimeMode { get; init; }
    public DateTimeOffset? CreatedAtUtc { get; init; }
    public bool IsCurrent { get; init; }
    public bool IsPrevious { get; init; }
    public bool IsHotFrontend { get; init; }
    public bool HasDbBackup { get; init; }
    public string Path { get; init; } = "";
    public string? Layer { get; init; }
}

/// <summary>内核运行时包兼容性指纹（写入包根目录 lwt-bundle-manifest.json）。</summary>
public sealed record RuntimeBundleManifest
{
    public string Version { get; init; } = "";
    public string Os { get; init; } = "";
    public string Arch { get; init; } = "";
    public string Libc { get; init; } = "";
    public string PublishMode { get; init; } = "";
    public DateTimeOffset CreatedAtUtc { get; init; }
    public int FileCount { get; init; }
}

/// <summary>内核包导出结果元数据（用于响应头与流式下载）。</summary>
public sealed record BundleExportDescriptor
{
    public string Sha256 { get; init; } = "";
    public long SizeBytes { get; init; }
    public RuntimeBundleManifest Manifest { get; init; } = new();
}

/// <summary>内核包流式上传入槽结果。</summary>
public sealed record BundleUploadStageResult
{
    [System.Text.Json.Serialization.JsonIgnore]
    public int StatusCode { get; init; } = 200;
    public bool Success { get; init; }
    public string Message { get; init; } = "";
    public string? Sha256 { get; init; }
    public RuntimeBundleManifest? BundleManifest { get; init; }
    public StageUpdateResponse? Stage { get; init; }
    public ActivateUpdateResponse? Activation { get; init; }
}

/// <summary>平滑重启请求。</summary>
public sealed record RestartRequest
{
    public bool DetachPlugins { get; init; }
}

/// <summary>平滑重启响应。</summary>
public sealed record RestartResponse
{
    public bool Accepted { get; init; }
    public string Message { get; init; } = "";
    public bool LauncherActive { get; init; }
}
