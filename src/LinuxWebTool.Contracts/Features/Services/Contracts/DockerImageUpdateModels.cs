using System.Text.Json.Serialization;

namespace LinuxWebTool.Contracts.Features.Services.Contracts;

/// <summary>
/// Docker 镜像远端更新检查结果状态。
/// </summary>
[JsonConverter(typeof(JsonStringEnumConverter<DockerImageUpdateStatus>))]
public enum DockerImageUpdateStatus
{
    UpdateAvailable = 0,
    UpToDate = 1,
    LocalOnly = 2,
    CheckFailed = 3
}

/// <summary>
/// 单个容器镜像的更新检查结果。
/// </summary>
public sealed record DockerImageUpdateItem
{
    public string ContainerId { get; init; } = "";
    public string ContainerName { get; init; } = "";
    public string Image { get; init; } = "";
    public string ImageId { get; init; } = "";
    public DockerImageUpdateStatus Status { get; init; }
    public string LocalDigest { get; init; } = "";
    public string RemoteDigest { get; init; } = "";
    public string Message { get; init; } = "";
    public DateTimeOffset CheckedAt { get; init; }
}

/// <summary>
/// 镜像每日定时扫描配置。
/// </summary>
public sealed record DockerImageScanSchedule
{
    public bool Enabled { get; init; } = true;
    /// <summary>本地时间 HH:mm，默认 03:30。</summary>
    public string DailyTime { get; init; } = "03:30";
}

/// <summary>
/// 镜像更新检查汇总报告（含持久化缓存与定时配置）。
/// </summary>
public sealed record DockerImageUpdateReport
{
    public DateTimeOffset? LastCheckedAt { get; init; }
    public DateTimeOffset? NextScheduledAt { get; init; }
    public bool Scanning { get; init; }
    public DockerImageScanSchedule Schedule { get; init; } = new();
    public IReadOnlyList<DockerImageUpdateItem> Items { get; init; } = [];
    public int TotalCount { get; init; }
    public int UpdateAvailableCount { get; init; }
    public string? Error { get; init; }
}

/// <summary>
/// 手动触发镜像更新扫描请求。
/// </summary>
public sealed record DockerImageUpdateScanRequest
{
    public string? ContainerId { get; init; }
}

/// <summary>
/// Docker 镜像更新扫描服务契约（手动触发 + 每日定时后台扫描 + 持久化缓存）。
/// </summary>
public interface IDockerImageUpdateScannerService
{
    DockerImageUpdateReport GetReport();
    Task<DockerImageUpdateReport> ScanNowAsync(string? containerId = null, CancellationToken cancellationToken = default);
    Task<DockerImageScanSchedule> UpdateScheduleAsync(DockerImageScanSchedule schedule, CancellationToken cancellationToken = default);
}
