namespace LinuxWebTool.Contracts.Features.Services.Contracts;

/// <summary>
/// 容器环境变量（敏感项掩码展示，重建时留空或回传掩码保留原值）。
/// </summary>
public sealed record DockerEnvVar
{
    public required string Name { get; init; }
    public string Value { get; init; } = "";
    public bool IsSensitive { get; init; }
}

/// <summary>
/// 容器端口绑定（容器端口 + 协议 -> 宿主端口）。
/// </summary>
public sealed record DockerPortBinding
{
    public int ContainerPort { get; init; }
    public string Protocol { get; init; } = "tcp";
    public string HostPort { get; init; } = "";
    public string HostIp { get; init; } = "";
}

/// <summary>
/// 容器设备映射（如 /dev/dri）。
/// </summary>
public sealed record DockerDeviceMapping
{
    public required string PathOnHost { get; init; }
    public string PathInContainer { get; init; } = "";
    public string CgroupPermissions { get; init; } = "rwm";
}

/// <summary>
/// 容器重启策略。
/// </summary>
public sealed record DockerRestartPolicyConfig
{
    public string Name { get; init; } = "no";
    public int MaximumRetryCount { get; init; }
}

/// <summary>
/// Docker 容器完整配置详情（用于动态参数编辑与重建基线）。
/// </summary>
public sealed record DockerContainerConfigDetail
{
    public required string Id { get; init; }
    public string Name { get; init; } = "";
    public string Image { get; init; } = "";
    public string ImageId { get; init; } = "";
    public int Pid { get; init; }
    public bool Running { get; init; }
    public bool Paused { get; init; }
    public bool Restarting { get; init; }
    public string? WorkingDir { get; init; }
    public string? User { get; init; }
    public IReadOnlyList<string> Command { get; init; } = [];
    public IReadOnlyList<string> Entrypoint { get; init; } = [];
    public IReadOnlyList<DockerEnvVar> Env { get; init; } = [];
    public IReadOnlyList<DockerPortBinding> PortBindings { get; init; } = [];
    public IReadOnlyList<string> Binds { get; init; } = [];
    public string NetworkMode { get; init; } = "";
    public DockerRestartPolicyConfig RestartPolicy { get; init; } = new();
    public long MemoryBytes { get; init; }
    public long MemorySwapBytes { get; init; }
    public long NanoCpus { get; init; }
    public long CpuShares { get; init; }
    public long? PidsLimit { get; init; }
    public bool Privileged { get; init; }
    public IReadOnlyList<DockerDeviceMapping> Devices { get; init; } = [];
    public bool IsSelfContainer { get; init; }
    public string? MergedDir { get; init; }
    public string? UpperDir { get; init; }
}

/// <summary>
/// L1 容器硬件资源热更新请求（不重启容器）。
/// </summary>
public sealed record DockerUpdateResourcesRequest
{
    public string? ContainerId { get; init; }
    public long? MemoryBytes { get; init; }
    public long? MemorySwapBytes { get; init; }
    public long? NanoCpus { get; init; }
    public long? CpuShares { get; init; }
    public long? PidsLimit { get; init; }
    public DockerRestartPolicyConfig? RestartPolicy { get; init; }
}

/// <summary>
/// L2/L3 容器安全重建请求。
/// </summary>
public sealed record DockerRecreateContainerRequest
{
    public string? ContainerId { get; init; }
    public string? ConfirmToken { get; init; }
    public string? TypedTarget { get; init; }
    public string? Image { get; init; }
    public IReadOnlyList<DockerEnvVar>? Env { get; init; }
    public IReadOnlyList<DockerPortBinding>? PortBindings { get; init; }
    public IReadOnlyList<string>? Binds { get; init; }
    public string? NetworkMode { get; init; }
    public DockerRestartPolicyConfig? RestartPolicy { get; init; }
    public bool? Privileged { get; init; }
    public IReadOnlyList<DockerDeviceMapping>? Devices { get; init; }
    public bool KeepBackup { get; init; } = true;
    public int StopTimeoutSeconds { get; init; } = 10;
}

/// <summary>
/// 容器重建结果。
/// </summary>
public sealed record DockerRecreateResult
{
    public bool Success { get; init; }
    public string Message { get; init; } = "";
    public string? NewContainerId { get; init; }
    public string? BackupContainerName { get; init; }
    public bool RolledBack { get; init; }
}

/// <summary>
/// L2 容器镜像一键升级请求。
/// </summary>
public sealed record DockerUpgradeContainerRequest
{
    public string? ContainerId { get; init; }
    public string? ConfirmToken { get; init; }
    public string? TypedTarget { get; init; }
    public string? Image { get; init; }
    public bool KeepBackup { get; init; } = true;
}

/// <summary>
/// 容器镜像升级结果。
/// </summary>
public sealed record DockerUpgradeResult
{
    public bool Success { get; init; }
    public bool Upgraded { get; init; }
    public string Message { get; init; } = "";
    public string OldImageId { get; init; } = "";
    public string NewImageId { get; init; } = "";
    public string? NewContainerId { get; init; }
    public string? BackupContainerName { get; init; }
    public bool RolledBack { get; init; }
}
