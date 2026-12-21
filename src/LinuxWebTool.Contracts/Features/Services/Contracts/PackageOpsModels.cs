namespace LinuxWebTool.Contracts.Features.Services.Contracts;

#region 系统软件包管理
public sealed record PackageStatusResponse
{
    public string Manager { get; init; } = "none";
    public bool Supported { get; init; }
    public int InstalledCount { get; init; }
    public int UpgradableCount { get; init; }
    public string Message { get; init; } = "";
    public ServiceTargetScope EffectiveScope { get; init; } = ServiceTargetScope.Host;
}

public sealed record PackageInfo
{
    public string Name { get; init; } = "";
    public string InstalledVersion { get; init; } = "";
    public string CandidateVersion { get; init; } = "";
    public string Description { get; init; } = "";
    public bool Upgradable { get; init; }
}

public sealed record PackageListQuery
{
    public string? Query { get; init; }
    public string? Filter { get; init; } = "all";
    public int? Limit { get; init; } = 100;
    public int? Offset { get; init; }
}

public sealed record PackageListResponse
{
    public IReadOnlyList<PackageInfo> Items { get; init; } = [];
    public int Total { get; init; }
    public int Offset { get; init; }
    public int Limit { get; init; }
    public bool Supported { get; init; }
    public string Manager { get; init; } = "none";
    public string Message { get; init; } = "";
    public ServiceTargetScope EffectiveScope { get; init; } = ServiceTargetScope.Host;
}

public sealed record PackageActionRequest
{
    /// <summary>update-index / install / upgrade / remove。</summary>
    public required string Action { get; init; }
    /// <summary>目标包名（install/upgrade/remove 必填）。</summary>
    public string? PackageName { get; init; }
    public string? ConfirmToken { get; init; }
    public string? TypedTarget { get; init; }
}

public interface IPackageOpsAdapter
{
    Task<PackageStatusResponse> GetStatusAsync(
        ServiceTargetScope scope = ServiceTargetScope.Host,
        CancellationToken cancellationToken = default);
    Task<PackageListResponse> ListAsync(
        PackageListQuery query,
        ServiceTargetScope scope = ServiceTargetScope.Host,
        CancellationToken cancellationToken = default);
    Task<ServiceActionResult> ExecuteActionAsync(
        PackageActionRequest request,
        ServiceTargetScope scope = ServiceTargetScope.Host,
        CancellationToken cancellationToken = default);
}
#endregion
