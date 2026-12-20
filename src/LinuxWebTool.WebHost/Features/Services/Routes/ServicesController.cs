using System.Security.Claims;
using System.Text.Json;
using System.Text.Json.Nodes;
using LinuxWebTool.Contracts.Features.Services.Contracts;
using LinuxWebTool.Infrastructure.Features.Services.Adapters.Host;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace LinuxWebTool.WebHost.Features.Services.Routes;

/// <summary>
/// 系统与基础设施运维中枢 (Services Hub) REST 控制器。
/// 专职负责 Linux 宿主系统级设施：Systemd、Docker 容器引擎、SSH、Samba、网络与防火墙。
/// </summary>
[ApiController]
[Route("api/[controller]")]
[Authorize]
public partial class ServicesController(
    IServicesHubOrchestrator orchestrator,
    ISystemdServiceAdapter systemdAdapter,
    IDockerEngineAdapter dockerAdapter,
    ISystemServiceConfigAdapter configAdapter,
    IHighRiskConfirmService highRiskConfirm,
    IDockerImageUpdateScannerService imageUpdateScanner,
    IHostOpsAdapter hostOpsAdapter,
    IDiskOpsAdapter diskOpsAdapter,
    INetworkOpsAdapter networkOpsAdapter,
    INetworkSafeModeService networkSafeMode,
    IPackageOpsAdapter packageOpsAdapter) : MinimalApi.ControllerBase
{
    [HttpGet("Environment")]
    public async Task<IResult> GetEnvironment(CancellationToken cancellationToken)
    {
        var scope = await ResolveRequestScopeAsync(cancellationToken);
        var env = await orchestrator.GetEnvironmentAsync(cancellationToken);
        var hostInfo = await hostOpsAdapter.GetHostInfoAsync(scope, cancellationToken);
        return Ok(env with
        {
            EffectiveScope = scope,
            Hostname = !string.IsNullOrWhiteSpace(hostInfo.Hostname) ? hostInfo.Hostname : env.Hostname,
            OperatingSystem = !string.IsNullOrWhiteSpace(hostInfo.OperatingSystem) ? hostInfo.OperatingSystem : env.OperatingSystem
        });
    }

    #region Systemd
    [HttpGet("Systemd/Units")]
    public async Task<IResult> GetSystemdUnits(
        [FromQuery] string? keyword,
        [FromQuery] string? state,
        [FromQuery] string? type,
        [FromQuery] string? category,
        [FromQuery] string? scope,
        CancellationToken cancellationToken)
    {
        var criteria = new SystemdQueryCriteria
        {
            FilterKeyword = keyword,
            ActiveState = state,
            UnitType = type,
            Category = category,
            Scope = scope
        };
        var list = await systemdAdapter.ListUnitsAsync(criteria, cancellationToken);
        return Ok(list);
    }

    [HttpPost("Systemd/Action")]
    public async Task<IResult> ExecuteSystemdAction([FromBody] ServiceActionRequest request, CancellationToken cancellationToken)
    {
        var result = await systemdAdapter.ExecuteActionAsync(request.ServiceId, request.Action, cancellationToken);
        return result.Success ? Ok(result) : BadRequest(result);
    }

    [HttpGet("Systemd/Journal")]
    public async Task<IResult> GetSystemdJournal([FromQuery] string unit, [FromQuery] int lines = 100, CancellationToken cancellationToken = default)
    {
        var result = await systemdAdapter.GetJournalAsync(new SystemdJournalRequest { UnitName = unit, Lines = lines }, cancellationToken);
        return Ok(result);
    }

    [HttpGet("Systemd/UnitFile")]
    public async Task<IResult> GetSystemdUnitFile([FromQuery] string unit, CancellationToken cancellationToken)
    {
        var content = await systemdAdapter.GetUnitFileContentAsync(unit, cancellationToken);
        return Ok(new SystemdUnitFileResponse { Unit = unit, Content = content });
    }
    #endregion

    #region Docker
    [HttpGet("Docker/Containers")]
    public async Task<IResult> GetDockerContainers([FromQuery] bool all = true, CancellationToken cancellationToken = default)
    {
        var list = await dockerAdapter.ListContainersAsync(all, cancellationToken);
        return Ok(list);
    }

    [HttpPost("Docker/Action")]
    public async Task<IResult> ExecuteDockerAction([FromBody] DockerContainerActionRequest request, CancellationToken cancellationToken)
    {
        var result = await dockerAdapter.ExecuteContainerActionAsync(request, cancellationToken);
        return result.Success ? Ok(result) : BadRequest(result);
    }

    [HttpGet("Docker/Logs")]
    public async Task<IResult> GetDockerLogs([FromQuery] string containerId, [FromQuery] int tail = 200, CancellationToken cancellationToken = default)
    {
        var logs = await dockerAdapter.GetContainerLogsAsync(new DockerLogsRequest { ContainerId = containerId, Tail = tail }, cancellationToken);
        return Ok(new DockerContainerLogsResponse { ContainerId = containerId, Logs = logs });
    }

    [HttpGet("Docker/Images")]
    public async Task<IResult> GetDockerImages(CancellationToken cancellationToken)
    {
        var images = await dockerAdapter.ListImagesAsync(cancellationToken);
        return Ok(images);
    }

    [HttpGet("Docker/DiskUsage")]
    public async Task<IResult> GetDockerDiskUsage(CancellationToken cancellationToken)
    {
        var usage = await dockerAdapter.GetDiskUsageAsync(cancellationToken);
        return usage != null ? Ok(usage) : BadRequest(new ServiceActionResult { Success = false, Message = "获取 Docker 磁盘占用失败（/system/df 不可用或超时，且未检测到可用 docker CLI）" });
    }

    [HttpPost("Docker/Prune")]
    public async Task<IResult> PruneDocker([FromBody] DockerPruneRequest request, CancellationToken cancellationToken)
    {
        var result = await dockerAdapter.PruneAsync(request, cancellationToken);
        return result.Success ? Ok(result) : BadRequest(result);
    }

    [HttpPost("Docker/Containers/{containerId}/Exec")]
    public async Task<IResult> ExecuteContainerCommand(string containerId, [FromBody] DockerContainerExecRequest request, CancellationToken cancellationToken)
    {
        var result = await dockerAdapter.ExecuteCommandAsync(containerId, request, cancellationToken);
        return result.Success ? Ok(result) : BadRequest(result);
    }

    [HttpGet("Docker/Containers/{containerId}/Inspect")]
    public async Task<IResult> InspectContainer(string containerId, CancellationToken cancellationToken)
    {
        var inspect = await dockerAdapter.InspectContainerConfigAsync(containerId, cancellationToken);
        return inspect != null ? Ok(inspect) : NotFound(new MessageResponse($"容器 [{containerId}] 不存在"));
    }

    [HttpPost("Docker/Containers/{containerId}/Resources")]
    public async Task<IResult> UpdateContainerResources(string containerId, [FromBody] DockerUpdateResourcesRequest request, CancellationToken cancellationToken)
    {
        var result = await dockerAdapter.UpdateContainerResourcesAsync(containerId, request, cancellationToken);
        return result.Success ? Ok(result) : BadRequest(result);
    }

    [HttpPost("Docker/Containers/{containerId}/Recreate")]
    public async Task<IResult> RecreateContainer(string containerId, [FromBody] DockerRecreateContainerRequest request, CancellationToken cancellationToken)
    {
        if (request == null) return BadRequest(new MessageResponse("请求体不能为空"));
        var argsJson = BuildRecreateArgsJson(request);
        var scope = await ResolveRequestScopeAsync(cancellationToken);
        var validation = highRiskConfirm.ValidateAndConsume(
            request.ConfirmToken,
            GetCurrentUserId(),
            "docker.recreate",
            containerId,
            argsJson,
            request.TypedTarget,
            scope);
        if (!validation.Success) return ConfirmFailure(validation);

        var result = await dockerAdapter.RecreateContainerAsync(containerId, request, cancellationToken);
        return result.Success ? Ok(result) : BadRequest(result);
    }

    [HttpPost("Docker/Containers/{containerId}/Upgrade")]
    public async Task<IResult> UpgradeContainerImage(string containerId, [FromBody] DockerUpgradeContainerRequest request, CancellationToken cancellationToken)
    {
        if (request == null) return BadRequest(new MessageResponse("请求体不能为空"));
        var argsJson = BuildUpgradeArgsJson(request);
        var scope = await ResolveRequestScopeAsync(cancellationToken);
        var validation = highRiskConfirm.ValidateAndConsume(
            request.ConfirmToken,
            GetCurrentUserId(),
            "docker.upgrade",
            containerId,
            argsJson,
            request.TypedTarget,
            scope);
        if (!validation.Success) return ConfirmFailure(validation);

        var result = await dockerAdapter.UpgradeContainerImageAsync(containerId, request, cancellationToken);
        return result.Success ? Ok(result) : BadRequest(result);
    }

    #region DockerImageUpdates
    [HttpGet("docker/image-updates")]
    public IResult GetDockerImageUpdates()
    {
        return Ok(imageUpdateScanner.GetReport());
    }

    [HttpPost("docker/image-updates/scan")]
    public async Task<IResult> ScanDockerImageUpdates([FromBody] DockerImageUpdateScanRequest request, CancellationToken cancellationToken)
    {
        var report = await imageUpdateScanner.ScanNowAsync(request?.ContainerId, cancellationToken);
        return Ok(report);
    }

    [HttpPut("docker/image-updates/schedule")]
    public async Task<IResult> UpdateDockerImageUpdateSchedule([FromBody] DockerImageScanSchedule request, CancellationToken cancellationToken)
    {
        if (request == null) return BadRequest(new MessageResponse("请求体不能为空"));
        if (!LinuxWebTool.Application.Features.Services.DockerImageUpdateScannerService.TryNormalizeDailyTime(request.DailyTime, out _))
        {
            return BadRequest(new MessageResponse("DailyTime 必须为 HH:mm 格式（00:00 ~ 23:59）"));
        }
        var updated = await imageUpdateScanner.UpdateScheduleAsync(request, cancellationToken);
        return Ok(updated);
    }
    #endregion

    #region HostAndKernel
    [HttpGet("host/info")]
    public async Task<IResult> GetHostInfo(CancellationToken cancellationToken)
    {
        var scope = await ResolveRequestScopeAsync(cancellationToken);
        return Ok(await hostOpsAdapter.GetHostInfoAsync(scope, cancellationToken));
    }

    [HttpPut("host/hostname")]
    public async Task<IResult> UpdateHostname([FromBody] HostnameUpdateRequest request, CancellationToken cancellationToken)
    {
        if (request == null) return BadRequest(new MessageResponse("请求体不能为空"));
        var scope = await ResolveRequestScopeAsync(cancellationToken);
        var result = await hostOpsAdapter.UpdateHostnameAsync(request, scope, cancellationToken);
        return result.Success ? Ok(result) : BadRequest(result);
    }

    [HttpPut("host/timezone")]
    public async Task<IResult> UpdateTimezone([FromBody] TimezoneUpdateRequest request, CancellationToken cancellationToken)
    {
        if (request == null) return BadRequest(new MessageResponse("请求体不能为空"));
        var scope = await ResolveRequestScopeAsync(cancellationToken);
        var result = await hostOpsAdapter.UpdateTimezoneAsync(request, scope, cancellationToken);
        return result.Success ? Ok(result) : BadRequest(result);
    }

    [HttpGet("host/sysctl")]
    public async Task<IResult> GetSysctl(CancellationToken cancellationToken)
    {
        var scope = await ResolveRequestScopeAsync(cancellationToken);
        return Ok(await hostOpsAdapter.GetSysctlAsync(scope, cancellationToken));
    }

    [HttpPut("host/sysctl")]
    public async Task<IResult> UpdateSysctl([FromBody] SysctlUpdateRequest request, CancellationToken cancellationToken)
    {
        if (request == null) return BadRequest(new MessageResponse("请求体不能为空"));
        var scope = await ResolveRequestScopeAsync(cancellationToken);
        var validation = highRiskConfirm.ValidateAndConsume(
            request.ConfirmToken,
            GetCurrentUserId(),
            "host.sysctl",
            "sysctl",
            BuildSysctlArgsJson(request),
            request.TypedTarget,
            scope);
        if (!validation.Success) return ConfirmFailure(validation);
        var result = await hostOpsAdapter.UpdateSysctlAsync(request, scope, cancellationToken);
        return result.Success ? Ok(result) : BadRequest(result);
    }
    #endregion

    #region Processes
    [HttpGet("processes/{pid:int}/detail")]
    public async Task<IResult> GetProcessDetail(int pid, CancellationToken cancellationToken)
    {
        var scope = await ResolveRequestScopeAsync(cancellationToken);
        var detail = await hostOpsAdapter.GetProcessDetailAsync(pid, scope, cancellationToken);
        return detail != null ? Ok(detail) : NotFound(new MessageResponse($"进程 [{pid}] 不存在"));
    }

    [HttpPost("processes/{pid:int}/signal")]
    public async Task<IResult> SignalProcess(int pid, [FromBody] ProcessSignalRequest request, CancellationToken cancellationToken)
    {
        if (request == null) return BadRequest(new MessageResponse("请求体不能为空"));
        var scope = await ResolveRequestScopeAsync(cancellationToken);
        var validation = highRiskConfirm.ValidateAndConsume(
            request.ConfirmToken,
            GetCurrentUserId(),
            "process.signal",
            pid.ToString(),
            BuildSignalArgsJson(request),
            request.TypedTarget,
            scope);
        if (!validation.Success) return ConfirmFailure(validation);
        var result = await hostOpsAdapter.SignalProcessAsync(pid, request, scope, cancellationToken);
        return result.Success ? Ok(result) : BadRequest(result);
    }

    [HttpPost("processes/{pid:int}/renice")]
    public async Task<IResult> ReniceProcess(int pid, [FromBody] ProcessReniceRequest request, CancellationToken cancellationToken)
    {
        if (request == null) return BadRequest(new MessageResponse("请求体不能为空"));
        var scope = await ResolveRequestScopeAsync(cancellationToken);
        var result = await hostOpsAdapter.ReniceProcessAsync(pid, request, scope, cancellationToken);
        return result.Success ? Ok(result) : BadRequest(result);
    }
    #endregion

    #region MemoryAndCpu
    [HttpGet("memory/state")]
    public async Task<IResult> GetMemoryState(CancellationToken cancellationToken)
    {
        var scope = await ResolveRequestScopeAsync(cancellationToken);
        return Ok(await hostOpsAdapter.GetMemoryStateAsync(scope, cancellationToken));
    }

    [HttpPut("memory/swappiness")]
    public async Task<IResult> UpdateSwappiness([FromBody] SwappinessUpdateRequest request, CancellationToken cancellationToken)
    {
        if (request == null) return BadRequest(new MessageResponse("请求体不能为空"));
        var scope = await ResolveRequestScopeAsync(cancellationToken);
        var result = await hostOpsAdapter.UpdateSwappinessAsync(request, scope, cancellationToken);
        return result.Success ? Ok(result) : BadRequest(result);
    }

    [HttpPost("memory/drop-caches")]
    public async Task<IResult> DropCaches([FromBody] DropCachesRequest request, CancellationToken cancellationToken)
    {
        if (request == null) return BadRequest(new MessageResponse("请求体不能为空"));
        var scope = await ResolveRequestScopeAsync(cancellationToken);
        var validation = highRiskConfirm.ValidateAndConsume(
            request.ConfirmToken,
            GetCurrentUserId(),
            "memory.drop_caches",
            "drop_caches",
            BuildDropCachesArgsJson(request),
            request.TypedTarget,
            scope);
        if (!validation.Success) return ConfirmFailure(validation);
        var result = await hostOpsAdapter.DropCachesAsync(request, scope, cancellationToken);
        return result.Success ? Ok(result) : BadRequest(result);
    }

    [HttpPost("memory/swapfile")]
    public async Task<IResult> ManageSwapfile([FromBody] SwapfileRequest request, CancellationToken cancellationToken)
    {
        if (request == null) return BadRequest(new MessageResponse("请求体不能为空"));
        var swapTarget = string.IsNullOrWhiteSpace(request.Path) ? "/swapfile" : request.Path.Trim();
        var scope = await ResolveRequestScopeAsync(cancellationToken);
        var validation = highRiskConfirm.ValidateAndConsume(
            request.ConfirmToken,
            GetCurrentUserId(),
            "memory.swapfile",
            swapTarget,
            BuildSwapfileArgsJson(request),
            request.TypedTarget,
            scope);
        if (!validation.Success) return ConfirmFailure(validation);
        var result = await hostOpsAdapter.ManageSwapfileAsync(request, scope, cancellationToken);
        return result.Success ? Ok(result) : BadRequest(result);
    }

    [HttpGet("cpu/governor")]
    public async Task<IResult> GetCpuGovernor(CancellationToken cancellationToken)
    {
        var scope = await ResolveRequestScopeAsync(cancellationToken);
        return Ok(await hostOpsAdapter.GetCpuGovernorAsync(scope, cancellationToken));
    }

    [HttpPut("cpu/governor")]
    public async Task<IResult> UpdateCpuGovernor([FromBody] CpuGovernorUpdateRequest request, CancellationToken cancellationToken)
    {
        if (request == null) return BadRequest(new MessageResponse("请求体不能为空"));
        var scope = await ResolveRequestScopeAsync(cancellationToken);
        var result = await hostOpsAdapter.UpdateCpuGovernorAsync(request, scope, cancellationToken);
        return result.Success ? Ok(result) : BadRequest(result);
    }
    #endregion

    #region GlobalProxy
    [HttpGet("proxy/config")]
    public async Task<IResult> GetProxyConfig(CancellationToken cancellationToken)
    {
        var scope = await ResolveRequestScopeAsync(cancellationToken);
        return Ok(await hostOpsAdapter.GetProxyConfigAsync(scope, cancellationToken));
    }

    [HttpPut("proxy/config")]
    public async Task<IResult> UpdateProxyConfig([FromBody] ProxyConfigUpdateRequest request, CancellationToken cancellationToken)
    {
        if (request == null) return BadRequest(new MessageResponse("请求体不能为空"));
        var scope = await ResolveRequestScopeAsync(cancellationToken);
        var validation = highRiskConfirm.ValidateAndConsume(
            request.ConfirmToken,
            GetCurrentUserId(),
            "proxy.update",
            "proxy",
            BuildProxyArgsJson(request),
            request.TypedTarget,
            scope);
        if (!validation.Success) return ConfirmFailure(validation);
        var result = await hostOpsAdapter.UpdateProxyConfigAsync(request, scope, cancellationToken);
        return result.Success ? Ok(result) : BadRequest(result);
    }

    [HttpPost("proxy/test")]
    public async Task<IResult> TestProxy([FromBody] ProxyTestRequest request, CancellationToken cancellationToken)
    {
        var scope = await ResolveRequestScopeAsync(cancellationToken);
        return Ok(await hostOpsAdapter.TestProxyAsync(request, scope, cancellationToken));
    }
    #endregion
    #endregion

    #region Disks
    [HttpGet("disks/topology")]
    public async Task<IResult> GetDiskTopology(CancellationToken cancellationToken)
    {
        return Ok(await diskOpsAdapter.GetTopologyAsync(cancellationToken));
    }

    [HttpGet("disks/{dev}/smart")]
    public async Task<IResult> GetDiskSmart(string dev, CancellationToken cancellationToken)
    {
        if (!IsSafeDeviceShortName(dev))
        {
            return BadRequest(new MessageResponse("设备名不合法：仅允许安全短名（如 sda / nvme0n1p1）"));
        }
        return Ok(await diskOpsAdapter.GetSmartAsync(dev, cancellationToken));
    }

    [HttpPost("disks/mount-toggle")]
    public async Task<IResult> DiskMountToggle([FromBody] DiskMountToggleRequest request, CancellationToken cancellationToken)
    {
        if (request == null) return BadRequest(new MessageResponse("请求体不能为空"));
        var normalizedDevice = NormalizeDeviceShortName(request.Device);
        if (!IsSafeDeviceShortName(normalizedDevice))
        {
            return BadRequest(new MessageResponse("设备名不合法：仅允许安全短名（如 sda1 / nvme0n1p1）"));
        }
        var normalizedRequest = request with { Device = normalizedDevice };
        var scope = await ResolveRequestScopeAsync(cancellationToken);
        var validation = highRiskConfirm.ValidateAndConsume(
            request.ConfirmToken,
            GetCurrentUserId(),
            "disk.mount_toggle",
            normalizedDevice,
            BuildDiskMountArgsJson(normalizedRequest),
            request.TypedTarget,
            scope);
        if (!validation.Success) return ConfirmFailure(validation);
        var result = await diskOpsAdapter.MountToggleAsync(normalizedRequest, cancellationToken);
        return result.Success ? Ok(result) : BadRequest(result);
    }

    [HttpPost("disks/partition")]
    public async Task<IResult> PartitionDisk([FromBody] DiskPartitionRequest request, CancellationToken cancellationToken)
    {
        if (request == null) return BadRequest(new MessageResponse("请求体不能为空"));
        var normalized = request with { Device = (request.Device ?? "").Trim() };
        var scope = await ResolveRequestScopeAsync(cancellationToken);
        var validation = highRiskConfirm.ValidateAndConsume(
            normalized.ConfirmToken,
            GetCurrentUserId(),
            "disk.partition",
            normalized.Device,
            BuildDiskPartitionArgsJson(normalized),
            normalized.TypedTarget,
            scope);
        if (!validation.Success) return ConfirmFailure(validation);
        var result = await diskOpsAdapter.PartitionAsync(normalized, cancellationToken);
        return result.Success ? Ok(result) : BadRequest(result);
    }

    [HttpPost("disks/format")]
    public async Task<IResult> FormatDisk([FromBody] DiskFormatRequest request, CancellationToken cancellationToken)
    {
        if (request == null) return BadRequest(new MessageResponse("请求体不能为空"));
        var normalized = request with
        {
            Device = (request.Device ?? "").Trim(),
            FileSystem = (request.FileSystem ?? "").Trim().ToLowerInvariant(),
            Label = (request.Label ?? "").Trim()
        };
        var scope = await ResolveRequestScopeAsync(cancellationToken);
        var validation = highRiskConfirm.ValidateAndConsume(
            normalized.ConfirmToken,
            GetCurrentUserId(),
            "disk.format",
            normalized.Device,
            BuildDiskFormatArgsJson(normalized),
            normalized.TypedTarget,
            scope);
        if (!validation.Success) return ConfirmFailure(validation);
        var result = await diskOpsAdapter.FormatAsync(normalized, cancellationToken);
        return result.Success ? Ok(result) : BadRequest(result);
    }
    #endregion

    #region Packages
    [HttpGet("packages/status")]
    public async Task<IResult> GetPackageStatus(CancellationToken cancellationToken)
    {
        var scope = await ResolveRequestScopeAsync(cancellationToken);
        return Ok(await packageOpsAdapter.GetStatusAsync(scope, cancellationToken));
    }

    [HttpGet("packages/list")]
    public async Task<IResult> ListPackages(
        [FromQuery] string? query,
        [FromQuery] string? filter,
        [FromQuery] int limit = 100,
        [FromQuery] int offset = 0,
        CancellationToken cancellationToken = default)
    {
        var scope = await ResolveRequestScopeAsync(cancellationToken);
        var result = await packageOpsAdapter.ListAsync(new PackageListQuery
        {
            Query = query,
            Filter = string.IsNullOrWhiteSpace(filter) ? "all" : filter,
            Limit = limit,
            Offset = offset
        }, scope, cancellationToken);
        return Ok(result);
    }

    [HttpPost("packages/action")]
    public async Task<IResult> ExecutePackageAction([FromBody] PackageActionRequest request, CancellationToken cancellationToken)
    {
        if (request == null) return BadRequest(new MessageResponse("请求体不能为空"));
        var action = PackageOpsAdapter.NormalizeAction(request.Action);
        if (action is null)
        {
            return BadRequest(new MessageResponse("仅支持 update-index / install / upgrade / remove 动作"));
        }
        var packageName = (request.PackageName ?? "").Trim();
        var normalized = request with { Action = action, PackageName = packageName };
        var scope = await ResolveRequestScopeAsync(cancellationToken);

        if (action != "update-index")
        {
            if (!PackageOpsAdapter.IsValidPackageName(packageName))
            {
                return BadRequest(new MessageResponse("包名不合法：仅允许字母数字与 . + _ -，且不能以特殊字符开头"));
            }
            if (action == "remove" && PackageOpsAdapter.IsProtectedPackage(packageName))
            {
                return BadRequest(new MessageResponse($"核心包 [{packageName}] 在防自杀黑名单中，禁止卸载"));
            }
            var riskAction = "packages." + action.Replace('-', '_');
            var validation = highRiskConfirm.ValidateAndConsume(
                normalized.ConfirmToken,
                GetCurrentUserId(),
                riskAction,
                packageName,
                BuildPackageActionArgsJson(normalized),
                normalized.TypedTarget,
                scope);
            if (!validation.Success) return ConfirmFailure(validation);
        }

        var result = await packageOpsAdapter.ExecuteActionAsync(normalized, scope, cancellationToken);
        return result.Success ? Ok(result) : BadRequest(result);
    }
    #endregion

    #region NetworkOps
    [HttpGet("network/interfaces")]
    public async Task<IResult> GetNetworkInterfacesTopology(CancellationToken cancellationToken)
    {
        var scope = await ResolveRequestScopeAsync(cancellationToken);
        return Ok(await networkOpsAdapter.GetTopologyAsync(cancellationToken, scope));
    }

    [HttpPost("network/apply")]
    public async Task<IResult> ApplyNetworkConfig([FromBody] NetworkApplyRequest request, CancellationToken cancellationToken)
    {
        if (request == null) return BadRequest(new MessageResponse("请求体不能为空"));
        var iface = (request.Interface ?? "").Trim();
        var scope = await ResolveRequestScopeAsync(cancellationToken);
        var validation = highRiskConfirm.ValidateAndConsume(
            request.ConfirmToken,
            GetCurrentUserId(),
            "network.apply",
            iface,
            BuildNetworkApplyArgsJson(request),
            request.TypedTarget,
            scope);
        if (!validation.Success) return ConfirmFailure(validation);
        var result = await networkOpsAdapter.ApplyAsync(request with { Interface = iface }, GetCurrentUserId(), cancellationToken);
        return result.Success ? Ok(result) : BadRequest(result);
    }

    [HttpGet("network/pending")]
    public IResult GetPendingNetworkTransaction()
    {
        return Ok(networkSafeMode.GetPendingResponse());
    }

    [HttpPost("network/confirm-commit")]
    public async Task<IResult> ConfirmNetworkCommit([FromBody] NetworkTransactionActionRequest? request, CancellationToken cancellationToken)
    {
        var result = await networkOpsAdapter.ConfirmCommitAsync(request?.TransactionId, GetCurrentUserId(), cancellationToken);
        return result.Success ? Ok(result) : BadRequest(result);
    }

    [HttpPost("network/revert-now")]
    public async Task<IResult> RevertNetworkNow([FromBody] NetworkTransactionActionRequest? request, CancellationToken cancellationToken)
    {
        var result = await networkOpsAdapter.RevertNowAsync(request?.TransactionId, "用户手动立即回滚", cancellationToken);
        return result.Success ? Ok(result) : BadRequest(result);
    }
    #endregion

    #region HighRiskOps
    [HttpPost("ops/prepare")]
    public async Task<IResult> PrepareHighRiskOperation([FromBody] HighRiskPrepareRequest request)
    {
        if (request == null) return BadRequest(new MessageResponse("请求体不能为空"));
        var action = (request.Action ?? "").Trim();
        var target = (request.Target ?? "").Trim();
        if (action.Length == 0 || target.Length == 0)
        {
            return BadRequest(new MessageResponse("action 与 target 不能为空"));
        }

        var cancellationToken = HttpContext?.RequestAborted ?? CancellationToken.None;
        var scope = await ResolveRequestScopeAsync(cancellationToken, request.Scope);
        var (riskLevel, requireTypedTarget, preview) = ResolveRiskProfile(action, target, request.Params, scope);
        var argsJson = HighRiskArgsCanonicalizer.Canonicalize(request.Params);
        var response = highRiskConfirm.Prepare(
            GetCurrentUserId(),
            action,
            target,
            argsJson,
            riskLevel,
            preview,
            requireTypedTarget,
            scope);
        return Ok(response);
    }

    #endregion

    #region Config
    [HttpGet("Config/Ssh")]
    public async Task<IResult> GetSshConfig(CancellationToken cancellationToken)
    {
        var cfg = await configAdapter.GetSshConfigAsync(cancellationToken);
        return Ok(cfg);
    }

    [HttpPost("Config/Ssh")]
    public async Task<IResult> UpdateSshConfig([FromBody] UpdateSshConfigRequest request, CancellationToken cancellationToken)
    {
        var res = await configAdapter.UpdateSshConfigAsync(request, cancellationToken);
        return res.Success ? Ok(res) : BadRequest(res);
    }

    [HttpGet("Config/Samba")]
    public async Task<IResult> GetSambaConfig(CancellationToken cancellationToken)
    {
        var cfg = await configAdapter.GetSambaConfigAsync(cancellationToken);
        return Ok(cfg);
    }

    [HttpPost("Config/Samba")]
    public async Task<IResult> UpdateSambaConfig([FromBody] SaveSambaConfigRequest request, CancellationToken cancellationToken)
    {
        var res = await configAdapter.SaveSambaConfigAsync(request, cancellationToken);
        return res.Success ? Ok(res) : BadRequest(res);
    }

    [HttpGet("Config/Samba/Shares/{shareName}")]
    public async Task<IResult> GetSambaShare(string shareName, CancellationToken cancellationToken)
    {
        var share = await configAdapter.GetSambaShareAsync(shareName, cancellationToken);
        return share != null ? Ok(share) : NotFound(new MessageResponse($"未找到共享 [{shareName}]"));
    }

    [HttpPost("Config/Samba/Shares")]
    public async Task<IResult> CreateSambaShare([FromBody] SaveSingleSambaShareRequest request, CancellationToken cancellationToken)
    {
        var res = await configAdapter.CreateSambaShareAsync(request, cancellationToken);
        return res.Success ? Ok(res) : BadRequest(res);
    }

    [HttpPut("Config/Samba/Shares/{shareName}")]
    public async Task<IResult> UpdateSambaShare(string shareName, [FromBody] SaveSingleSambaShareRequest request, CancellationToken cancellationToken)
    {
        var res = await configAdapter.UpdateSambaShareAsync(shareName, request, cancellationToken);
        return res.Success ? Ok(res) : BadRequest(res);
    }

    [HttpDelete("Config/Samba/Shares/{shareName}")]
    public async Task<IResult> DeleteSambaShare(string shareName, CancellationToken cancellationToken)
    {
        var res = await configAdapter.DeleteSambaShareAsync(shareName, cancellationToken);
        return res.Success ? Ok(res) : BadRequest(res);
    }

    [HttpGet("Config/Samba/Sessions")]
    public async Task<IResult> GetSambaSessions(CancellationToken cancellationToken)
    {
        var sessions = await configAdapter.GetSambaSessionsAsync(cancellationToken);
        return Ok(sessions);
    }

    [HttpGet("Config/Samba/Users")]
    public async Task<IResult> ListSambaUsers(CancellationToken cancellationToken)
    {
        var users = await configAdapter.ListSambaUsersAsync(cancellationToken);
        return Ok(users);
    }

    [HttpPost("Config/Samba/Users")]
    public async Task<IResult> CreateSambaUser([FromBody] CreateSambaUserRequest request, CancellationToken cancellationToken)
    {
        var res = await configAdapter.CreateSambaUserAsync(request, cancellationToken);
        return res.Success ? Ok(res) : BadRequest(res);
    }

    [HttpPut("Config/Samba/Users/Password")]
    public async Task<IResult> UpdateSambaUserPassword([FromBody] UpdateSambaUserPasswordRequest request, CancellationToken cancellationToken)
    {
        var res = await configAdapter.UpdateSambaUserPasswordAsync(request, cancellationToken);
        return res.Success ? Ok(res) : BadRequest(res);
    }

    [HttpDelete("Config/Samba/Users/{username}")]
    public async Task<IResult> DeleteSambaUser(string username, CancellationToken cancellationToken)
    {
        var res = await configAdapter.DeleteSambaUserAsync(username, cancellationToken);
        return res.Success ? Ok(res) : BadRequest(res);
    }

    [HttpPost("Config/Samba/Install")]
    public async Task<IResult> InstallSambaOnHost(CancellationToken cancellationToken)
    {
        var res = await configAdapter.InstallSambaOnHostAsync(cancellationToken);
        return res.Success ? Ok(res) : BadRequest(res);
    }

    [HttpGet("Config/Network")]
    public async Task<IResult> GetNetworkInterfaces(CancellationToken cancellationToken)
    {
        var nics = await configAdapter.GetNetworkInterfacesAsync(cancellationToken);
        return Ok(nics);
    }

    [HttpGet("Config/Dns")]
    public async Task<IResult> GetDnsConfig(CancellationToken cancellationToken)
    {
        var dns = await configAdapter.GetDnsConfigAsync(cancellationToken);
        return Ok(dns);
    }

    [HttpGet("Config/Firewall")]
    public async Task<IResult> GetFirewallStatus(CancellationToken cancellationToken)
    {
        var fw = await configAdapter.GetFirewallStatusAsync(cancellationToken);
        return Ok(fw);
    }

    [HttpPost("Config/Firewall/Rule")]
    public async Task<IResult> UpdateFirewallRule([FromBody] UpdateFirewallRuleRequest request, CancellationToken cancellationToken)
    {
        var res = await configAdapter.UpdateFirewallRuleAsync(request, cancellationToken);
        return res.Success ? Ok(res) : BadRequest(res);
    }
    #endregion
}
