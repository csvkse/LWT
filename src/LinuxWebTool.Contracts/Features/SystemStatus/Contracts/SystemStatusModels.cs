namespace LinuxWebTool.Contracts.Features.SystemStatus.Contracts;

/// <summary>主机静态信息。</summary>
public sealed record HostInfo
{
    public string HostName { get; init; } = string.Empty;
    /// <summary>操作系统名称（发行版 / Windows 版本）。</summary>
    public string OsName { get; init; } = string.Empty;
    public string KernelVersion { get; init; } = string.Empty;
    public string Architecture { get; init; } = string.Empty;
    /// <summary>运行时长（秒）。</summary>
    public long UptimeSeconds { get; init; }
}

/// <summary>CPU 状态。</summary>
public sealed record CpuStatus
{
    public string ModelName { get; init; } = string.Empty;
    /// <summary>逻辑核心数。</summary>
    public int CoreCount { get; init; }
    /// <summary>使用率（0~100）。</summary>
    public double UsagePercent { get; init; }
    public double Load1 { get; init; }
    public double Load5 { get; init; }
    public double Load15 { get; init; }
}

/// <summary>内存状态（字节）。</summary>
public sealed record MemoryStatus
{
    public long TotalBytes { get; init; }
    public long UsedBytes { get; init; }
    public long AvailableBytes { get; init; }
    /// <summary>使用率（0~100）。</summary>
    public double UsagePercent { get; init; }
    public long SwapTotalBytes { get; init; }
    public long SwapUsedBytes { get; init; }
}

/// <summary>磁盘挂载点状态（字节）。</summary>
public sealed record DiskStatus
{
    public string Mount { get; init; } = string.Empty;
    public string FileSystem { get; init; } = string.Empty;
    public long TotalBytes { get; init; }
    public long UsedBytes { get; init; }
    public long FreeBytes { get; init; }
    /// <summary>使用率（0~100）。</summary>
    public double UsagePercent { get; init; }
    /// <summary>采集健康状态；异常时容量字段可能为 0。</summary>
    public string Health { get; init; } = MountHealthState.Unknown.ToString();
    public string? Error { get; init; }
    public DateTime? LastCheckedAt { get; init; }
    /// <summary>同一规范化挂载点在内核 mountinfo 中的叠挂层数（正常为 1，&gt;1 表示存在重复叠挂异常）。</summary>
    public int MountStackCount { get; init; } = 1;
}


/// <summary>网卡速率状态。</summary>
public sealed record NetworkStatus
{
    public string Name { get; init; } = string.Empty;
    /// <summary>采样窗口内平均发送速率（字节/秒）。</summary>
    public long SentBytesPerSec { get; init; }
    public long RecvBytesPerSec { get; init; }
    public long TotalSentBytes { get; init; }
    public long TotalRecvBytes { get; init; }
}

/// <summary>进程状态。</summary>
public sealed record ProcessStatus
{
    public int Pid { get; init; }
    public string Name { get; init; } = string.Empty;
    /// <summary>CPU 占用（0~100，单进程相对整机）。</summary>
    public double CpuPercent { get; init; }
    /// <summary>内存占用（0~100）。</summary>
    public double MemPercent { get; init; }
    public long MemBytes { get; init; }
    /// <summary>磁盘读取速率（字节/秒）。</summary>
    public long DiskReadBps { get; init; }
    /// <summary>磁盘写入速率（字节/秒）。</summary>
    public long DiskWriteBps { get; init; }
    /// <summary>网络发送速率（字节/秒）。</summary>
    public long NetSentBps { get; init; }
    /// <summary>网络接收速率（字节/秒）。</summary>
    public long NetRecvBps { get; init; }
}

/// <summary>硬件设备（PCI / USB / 加载内核模块），GPU 重点标记。</summary>
public sealed record HardwareDevice
{
    /// <summary>设备类型：gpu / pci / usb / kernel_module。</summary>
    public string Type { get; init; } = string.Empty;
    /// <summary>设备名称 / 标识。</summary>
    public string Name { get; init; } = string.Empty;
    /// <summary>设备描述。</summary>
    public string Description { get; init; } = string.Empty;
    /// <summary>是否为显卡 / GPU（VGA、3D、Display Controller 类）。</summary>
    public bool IsGpu { get; init; }
}

/// <summary>动态硬件指标（GPU 利用率 / 温度 / 风扇 / 磁盘健康等）。</summary>
public sealed record HardwareMetric
{
    /// <summary>稳定标识，如 gpu0 / hwmon:coretemp:temp1 / disk:sda。</summary>
    public string Id { get; init; } = string.Empty;
    /// <summary>指标类型：gpu / temperature / fan / disk_smart / power 等。</summary>
    public string Kind { get; init; } = string.Empty;
    public string Name { get; init; } = string.Empty;
    /// <summary>主数值（利用率% / 温度°C / 转速 RPM / 功率 W）。</summary>
    public double? Value { get; init; }
    /// <summary>总量（如显存总量 MB）。</summary>
    public double? Total { get; init; }
    /// <summary>已用量（如显存已用 MB）。</summary>
    public double? Used { get; init; }
    public string Unit { get; init; } = string.Empty;
    /// <summary>ok | warning | critical | unknown | unavailable。</summary>
    public string Status { get; init; } = "unknown";
    /// <summary>数据来源：nvidia-smi | hwmon | thermal | sysfs。</summary>
    public string Source { get; init; } = string.Empty;
    public string? Detail { get; init; }
}

/// <summary>一次系统状态快照（即时全量）。</summary>
public sealed record SystemStatusResult
{
    public HostInfo Host { get; init; } = new();
    public CpuStatus Cpu { get; init; } = new();
    public MemoryStatus Memory { get; init; } = new();
    public IReadOnlyList<DiskStatus> Disks { get; init; } = [];
    public IReadOnlyList<NetworkStatus> Networks { get; init; } = [];
    public IReadOnlyList<ProcessStatus> TopCpuProcesses { get; init; } = [];
    public IReadOnlyList<ProcessStatus> TopMemProcesses { get; init; } = [];
    public IReadOnlyList<HardwareDevice> Hardware { get; init; } = [];
    /// <summary>动态硬件指标；默认空数组，向后兼容。</summary>
    public IReadOnlyList<HardwareMetric> HardwareMetrics { get; init; } = [];
    public DateTime SampledAt { get; init; }
}

/// <summary>历史曲线序列点（与快照表列对应）。</summary>
public sealed record StatusSnapshotPoint
{
    public DateTime Time { get; init; }
    /// <summary>CPU 使用率（0~100）。</summary>
    public double CpuUsage { get; init; }
    public double Load1 { get; init; }
    /// <summary>内存使用率（0~100）。</summary>
    public double MemUsage { get; init; }
    /// <summary>根分区使用率（0~100）。</summary>
    public double DiskRootUsage { get; init; }
    /// <summary>全网卡发送速率（字节/秒）。</summary>
    public long NetSentBps { get; init; }
    /// <summary>全网卡接收速率（字节/秒）。</summary>
    public long NetRecvBps { get; init; }
}

/// <summary>历史磁盘挂载点序列点（与磁盘快照表列对应）。</summary>
public sealed record DiskSnapshotPoint
{
    public DateTime Time { get; init; }
    public string Mount { get; init; } = string.Empty;
    public string FileSystem { get; init; } = string.Empty;
    public double UsagePercent { get; init; }
    public long TotalBytes { get; init; }
    public long UsedBytes { get; init; }
    public long FreeBytes { get; init; }
}

/// <summary>历史网卡序列点（与网络快照表列对应）。</summary>
public sealed record NetSnapshotPoint
{
    public DateTime Time { get; init; }
    public string Name { get; init; } = string.Empty;
    public long SentBytesPerSec { get; init; }
    public long RecvBytesPerSec { get; init; }
}

/// <summary>历史进程序列点（与进程快照表列对应）。</summary>
public sealed record ProcessSnapshotPoint
{
    public DateTime Time { get; init; }
    public int Pid { get; init; }
    public string Name { get; init; } = string.Empty;
    public double CpuPercent { get; init; }
    public double MemPercent { get; init; }
    public long MemBytes { get; init; }
    /// <summary>磁盘读取速率（字节/秒）。</summary>
    public long DiskReadBps { get; init; }
    /// <summary>磁盘写入速率（字节/秒）。</summary>
    public long DiskWriteBps { get; init; }
    /// <summary>网络发送速率（字节/秒）。</summary>
    public long NetSentBps { get; init; }
    /// <summary>网络接收速率（字节/秒）。</summary>
    public long NetRecvBps { get; init; }
}
