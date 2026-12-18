namespace LinuxWebTool.Contracts.Features.Services.Contracts;

/// <summary>
/// 宿主与服务环境探测器接口。
/// </summary>
public interface IServiceEnvironmentDetector
{
    Task<ServiceEnvironmentInfo> DetectAsync(CancellationToken cancellationToken = default);
}

/// <summary>
/// Systemd 单元智能分类器接口（微秒级内存启发式规则引擎）。
/// </summary>
public interface ISystemdUnitCategorizer
{
    (string Category, string Scope) Categorize(string unitName, string? description = null);
}

/// <summary>
/// Systemd 服务适配器接口（双模：本地原生 Linux + 特权容器 nsenter 宿主穿透 + Windows 降级）。
/// </summary>
public interface ISystemdServiceAdapter
{
    Task<IReadOnlyList<SystemdUnitItem>> ListUnitsAsync(SystemdQueryCriteria criteria, CancellationToken cancellationToken = default);
    Task<ServiceActionResult> ExecuteActionAsync(string unitName, ServiceActionType action, CancellationToken cancellationToken = default);
    Task<SystemdJournalResult> GetJournalAsync(SystemdJournalRequest request, CancellationToken cancellationToken = default);
    Task<string> GetUnitFileContentAsync(string unitName, CancellationToken cancellationToken = default);
}

/// <summary>
/// Docker 引擎适配器接口（Unix Domain Socket / Named Pipe 原生通信）。
/// </summary>
public interface IDockerEngineAdapter
{
    Task<IReadOnlyList<DockerContainerSummary>> ListContainersAsync(bool all = true, CancellationToken cancellationToken = default);
    Task<ServiceActionResult> ExecuteContainerActionAsync(DockerContainerActionRequest request, CancellationToken cancellationToken = default);
    Task<string> GetContainerLogsAsync(DockerLogsRequest request, CancellationToken cancellationToken = default);
    Task<IReadOnlyList<DockerImageSummary>> ListImagesAsync(CancellationToken cancellationToken = default);
    Task<DockerPruneResult> PruneAsync(DockerPruneRequest request, CancellationToken cancellationToken = default);
    Task<DockerDiskUsageSummary?> GetDiskUsageAsync(CancellationToken cancellationToken = default);
    Task<DockerContainerExecResult> ExecuteCommandAsync(string containerId, DockerContainerExecRequest request, CancellationToken cancellationToken = default);
    Task<DockerContainerInspect?> InspectContainerAsync(string containerId, CancellationToken cancellationToken = default);
    Task<DockerContainerConfigDetail?> InspectContainerConfigAsync(string containerId, CancellationToken cancellationToken = default);
    Task<ServiceActionResult> UpdateContainerResourcesAsync(string containerId, DockerUpdateResourcesRequest request, CancellationToken cancellationToken = default);
    Task<DockerRecreateResult> RecreateContainerAsync(string containerId, DockerRecreateContainerRequest request, CancellationToken cancellationToken = default);
    Task<DockerUpgradeResult> UpgradeContainerImageAsync(string containerId, DockerUpgradeContainerRequest request, CancellationToken cancellationToken = default);
    Task<IReadOnlyList<DockerImageUpdateItem>> CheckImageUpdatesAsync(string? containerId = null, CancellationToken cancellationToken = default);
    Task<Stream?> GetArchiveAsync(string containerId, string path, CancellationToken cancellationToken = default);
    Task<bool> PutArchiveAsync(string containerId, string path, Stream tarStream, CancellationToken cancellationToken = default);
}

/// <summary>
/// 宿主机运维适配器接口（主机/内核、进程、内存/Swap/CPU、全局代理）。
/// </summary>
public interface IHostOpsAdapter
{
    Task<HostOpsInfo> GetHostInfoAsync(ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default);
    Task<ServiceActionResult> UpdateHostnameAsync(HostnameUpdateRequest request, ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default);
    Task<ServiceActionResult> UpdateTimezoneAsync(TimezoneUpdateRequest request, ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default);
    Task<SysctlConfig> GetSysctlAsync(ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default);
    Task<ServiceActionResult> UpdateSysctlAsync(SysctlUpdateRequest request, ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default);

    Task<ProcessDetail?> GetProcessDetailAsync(int pid, ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default);
    Task<ServiceActionResult> SignalProcessAsync(int pid, ProcessSignalRequest request, ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default);
    Task<ServiceActionResult> ReniceProcessAsync(int pid, ProcessReniceRequest request, ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default);

    Task<MemoryStateInfo> GetMemoryStateAsync(ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default);
    Task<ServiceActionResult> UpdateSwappinessAsync(SwappinessUpdateRequest request, ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default);
    Task<ServiceActionResult> DropCachesAsync(DropCachesRequest request, ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default);
    Task<ServiceActionResult> ManageSwapfileAsync(SwapfileRequest request, ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default);

    Task<CpuGovernorInfo> GetCpuGovernorAsync(ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default);
    Task<ServiceActionResult> UpdateCpuGovernorAsync(CpuGovernorUpdateRequest request, ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default);

    Task<ProxyConfigResponse> GetProxyConfigAsync(ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default);
    Task<ServiceActionResult> UpdateProxyConfigAsync(ProxyConfigUpdateRequest request, ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default);
    Task<ProxyTestResult> TestProxyAsync(ProxyTestRequest request, ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default);
}

/// <summary>
/// 系统级服务配置适配器接口（SSH, Samba, 网络, DNS, 防火墙）。
/// </summary>
public interface ISystemServiceConfigAdapter
{
    Task<SshServiceConfig> GetSshConfigAsync(CancellationToken cancellationToken = default);
    Task<ServiceActionResult> UpdateSshConfigAsync(UpdateSshConfigRequest request, CancellationToken cancellationToken = default);

    Task<SambaServiceConfig> GetSambaConfigAsync(CancellationToken cancellationToken = default);
    Task<SambaShareItem?> GetSambaShareAsync(string shareName, CancellationToken cancellationToken = default);
    Task<ServiceActionResult> CreateSambaShareAsync(SaveSingleSambaShareRequest request, CancellationToken cancellationToken = default);
    Task<ServiceActionResult> UpdateSambaShareAsync(string shareName, SaveSingleSambaShareRequest request, CancellationToken cancellationToken = default);
    Task<ServiceActionResult> DeleteSambaShareAsync(string shareName, CancellationToken cancellationToken = default);
    Task<ServiceActionResult> UpdateSambaSharesAsync(IReadOnlyList<SambaShareItem> shares, CancellationToken cancellationToken = default);
    Task<ServiceActionResult> SaveSambaConfigAsync(SaveSambaConfigRequest request, CancellationToken cancellationToken = default);
    Task<IReadOnlyList<SambaUserItem>> ListSambaUsersAsync(CancellationToken cancellationToken = default);
    Task<ServiceActionResult> CreateSambaUserAsync(CreateSambaUserRequest request, CancellationToken cancellationToken = default);
    Task<ServiceActionResult> UpdateSambaUserPasswordAsync(UpdateSambaUserPasswordRequest request, CancellationToken cancellationToken = default);
    Task<ServiceActionResult> DeleteSambaUserAsync(string username, CancellationToken cancellationToken = default);
    Task<ServiceActionResult> InstallSambaOnHostAsync(CancellationToken cancellationToken = default);
    Task<IReadOnlyList<SambaSessionItem>> GetSambaSessionsAsync(CancellationToken cancellationToken = default);

    Task<IReadOnlyList<NetworkInterfaceDetail>> GetNetworkInterfacesAsync(CancellationToken cancellationToken = default);
    Task<DnsResolverConfig> GetDnsConfigAsync(CancellationToken cancellationToken = default);

    Task<FirewallStatusInfo> GetFirewallStatusAsync(CancellationToken cancellationToken = default);
    Task<ServiceActionResult> UpdateFirewallRuleAsync(UpdateFirewallRuleRequest request, CancellationToken cancellationToken = default);
}

/// <summary>
/// 服务管理中枢统一编排器门面。
/// </summary>
public interface IServicesHubOrchestrator
{
    Task<ServiceEnvironmentInfo> GetEnvironmentAsync(CancellationToken cancellationToken = default);
}
