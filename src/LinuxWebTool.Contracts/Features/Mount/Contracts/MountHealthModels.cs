namespace LinuxWebTool.Contracts.Features.Mount.Contracts;

/// <summary>SMB 挂载运行期健康状态。</summary>
public enum MountHealthState
{
    Unknown = 0,
    Healthy = 1,
    NotMounted = 2,
    ServerUnreachable = 3,
    Stale = 4,
    Recovering = 5,
    RecoveryFailed = 6,
    Unsupported = 7,
}

/// <summary>挂载健康探测结果。按 LocalPath 缓存，容量字段由磁盘采集按需使用。</summary>
public sealed record MountHealthSnapshot
{
    public string LocalPath { get; init; } = string.Empty;
    public MountHealthState State { get; init; }
    public DateTime? LastCheckedAt { get; init; }
    public DateTime? NextAttemptAt { get; init; }
    public string? LastError { get; init; }
    public int FailureCount { get; init; }
    public int RecoveryAttemptCount { get; init; }
    public MountExecutionPhase ExecutionPhase { get; init; }
    public MountManagementMode ManagementMode { get; init; }
    public MountFailureKind FailureKind { get; init; }
    public string? Trigger { get; init; }
    public DateTime? NextCheckAt { get; init; }
    public Guid? TaskId { get; init; }
    public string? Backend { get; init; }
    /// <summary>兼容旧字段：启动自动挂载 || 运行期自动恢复。</summary>
    public bool AutoMount { get; init; }
    public bool AutoMountOnStartup { get; init; }
    public bool AutoRecover { get; init; }
    public bool UserPaused { get; init; }
    /// <summary>同一规范化挂载点在内核 mountinfo 中的叠挂层数（正常为 1，&gt;1 表示存在重复叠挂异常）。</summary>
    public int MountStackCount { get; init; } = 1;
}
