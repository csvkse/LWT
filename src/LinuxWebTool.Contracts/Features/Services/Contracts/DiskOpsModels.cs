namespace LinuxWebTool.Contracts.Features.Services.Contracts;

#region 磁盘拓扑与 SMART
public sealed record DiskBlockDevice
{
    public string Name { get; init; } = "";
    public string KName { get; init; } = "";
    public string Path { get; init; } = "";
    public string Type { get; init; } = "";
    public long SizeBytes { get; init; }
    public string FsType { get; init; } = "";
    public string Uuid { get; init; } = "";
    public string MountPoint { get; init; } = "";
    public string Model { get; init; } = "";
    public string Serial { get; init; } = "";
    public bool Rotational { get; init; }
    public string Transport { get; init; } = "";
    public bool Removable { get; init; }
    public string ParentKName { get; init; } = "";
    public bool IsSystemDisk { get; init; }
    public bool IsMounted { get; init; }
    public IReadOnlyList<DiskBlockDevice> Children { get; init; } = [];
}

public sealed record DiskTopologyResponse
{
    public IReadOnlyList<DiskBlockDevice> Devices { get; init; } = [];
    public bool IsSupported { get; init; }
    public string Message { get; init; } = "";
}

public sealed record DiskSmartAttribute
{
    public int Id { get; init; }
    public string Name { get; init; } = "";
    public int Value { get; init; }
    public int Worst { get; init; }
    public int Threshold { get; init; }
    public string Raw { get; init; } = "";
    public bool Failing { get; init; }
}

public sealed record DiskSmartInfo
{
    public string Device { get; init; } = "";
    public bool Supported { get; init; }
    public bool Healthy { get; init; }
    public string HealthStatus { get; init; } = "";
    public string Model { get; init; } = "";
    public string Serial { get; init; } = "";
    public long? CapacityBytes { get; init; }
    public double? TemperatureCelsius { get; init; }
    public long? PowerOnHours { get; init; }
    public IReadOnlyList<DiskSmartAttribute> Attributes { get; init; } = [];
    public int ExitCode { get; init; }
    public string Message { get; init; } = "";
}

public sealed record DiskMountToggleRequest
{
    /// <summary>设备短名（sda1 / nvme0n1p1）或 /dev/... 路径。</summary>
    public required string Device { get; init; }
    /// <summary>挂载点（挂载必填；卸载可留空由当前拓扑反查）。</summary>
    public string? MountPoint { get; init; }
    /// <summary>mount / unmount。</summary>
    public string Action { get; init; } = "mount";
    public string? ConfirmToken { get; init; }
    public string? TypedTarget { get; init; }
}

/// <summary>
/// 磁盘分区请求（L3 极高危：需 confirmToken + typedTarget 精确匹配完整设备路径）。
/// </summary>
public sealed record DiskPartitionRequest
{
    /// <summary>完整设备路径（如 /dev/sdb / /dev/nvme0n1）。</summary>
    public required string Device { get; init; }
    /// <summary>分区表类型，当前仅支持 gpt。</summary>
    public string PartitionTable { get; init; } = "gpt";
    /// <summary>分区大小（MiB），为空表示占用剩余全部空间。</summary>
    public int? SizeMb { get; init; }
    public string? ConfirmToken { get; init; }
    public string? TypedTarget { get; init; }
}

/// <summary>
/// 分区格式化请求（L3 极高危：需 confirmToken + typedTarget 精确匹配完整分区路径）。
/// </summary>
public sealed record DiskFormatRequest
{
    /// <summary>完整分区路径（如 /dev/sdb1 / /dev/nvme0n1p1）。</summary>
    public required string Device { get; init; }
    /// <summary>文件系统类型：ext4 / xfs / btrfs / exfat / ntfs。</summary>
    public required string FileSystem { get; init; }
    /// <summary>可选卷标（仅允许字母数字与 _ . -）。</summary>
    public string? Label { get; init; }
    public string? ConfirmToken { get; init; }
    public string? TypedTarget { get; init; }
}

public interface IDiskOpsAdapter
{
    Task<DiskTopologyResponse> GetTopologyAsync(CancellationToken cancellationToken = default);
    Task<DiskSmartInfo> GetSmartAsync(string device, CancellationToken cancellationToken = default);
    Task<ServiceActionResult> MountToggleAsync(DiskMountToggleRequest request, CancellationToken cancellationToken = default);
    Task<ServiceActionResult> PartitionAsync(DiskPartitionRequest request, CancellationToken cancellationToken = default);
    Task<ServiceActionResult> FormatAsync(DiskFormatRequest request, CancellationToken cancellationToken = default);
}
#endregion
