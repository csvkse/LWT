using LinuxWebTool.Contracts.Features.SelfUpdate.Contracts;

namespace LinuxWebTool.WebHost.Features.Nodes;

/// <summary>主控端节点高危运维预检请求。</summary>
public sealed record NodeOpsPrepareRequest(
    string? Action,
    string? Mode = null,
    bool? RestoreDatabase = null,
    bool? Paused = null);

/// <summary>主控端节点高危运维预检响应。</summary>
public sealed record NodeOpsPrepareResponse(
    string ConfirmToken,
    string RiskLevel,
    string? RequireTypedTarget,
    string Summary,
    List<string> Warnings,
    DateTimeOffset ExpiresAtUtc);

/// <summary>主控端节点运维聚合摘要（供前端运维抽屉展示）。</summary>
public sealed record NodeOpsSummaryResponse(
    string ManagedNodeId,
    string? NodeId,
    string Name,
    string Endpoint,
    string? Mode,
    bool IsModeLockedByEnv,
    bool MaintenancePaused,
    bool AgentInvokeEnabled,
    string? TokenSource,
    string? Version,
    string? OsArch,
    bool LauncherActive,
    bool CanRollback,
    string? State,
    string? CurrentSlotId,
    string? PreviousSlotId,
    string? HotFrontendSlotId,
    List<RuntimeSlotInfo> Slots,
    bool SelfUpdateAvailable,
    string? Message = null);

/// <summary>主控端节点运维执行通用结果（永不含令牌明文）。</summary>
public sealed record NodeOpsActionResult(
    bool Success,
    string Message,
    string? Mode = null,
    bool? MaintenancePaused = null,
    bool? TokenRotated = null,
    string? Detail = null,
    BundleUploadStageResult? Bundle = null,
    StageUpdateResponse? Stage = null,
    RollbackUpdateResponse? Rollback = null);

/// <summary>主控端两阶段轮换令牌请求（无逻辑参数，支持空 Body）。</summary>
public sealed record NodeOpsRotateTokenRequest(
    string? ConfirmToken = null,
    string? TypedTarget = null);

/// <summary>主控端切换远端节点部署模式请求。</summary>
public sealed record NodeOpsSwitchModeRequest(
    string? Mode,
    string? ConfirmToken,
    string? TypedTarget = null);

/// <summary>主控端维护挂起/恢复请求。</summary>
public sealed record NodeOpsMaintenanceRequest(
    bool Paused,
    string? ConfirmToken,
    string? TypedTarget = null);

/// <summary>主控端重启远端节点请求。</summary>
public sealed record NodeOpsRestartRequest(
    bool DetachPlugins,
    string? ConfirmToken,
    string? TypedTarget = null);

/// <summary>主控端内核包双向推拉请求。</summary>
public sealed record NodeOpsKernelRequest(
    bool AutoActivate,
    string? UpdatePolicy,
    bool DetachPlugins,
    string? ConfirmToken,
    string? TypedTarget = null);

/// <summary>主控端触发远端 ReleaseBundle 升级请求。</summary>
public sealed record NodeOpsUpgradeReleaseRequest(
    string? Tag,
    string? AssetUrl,
    string? ExpectedSha256,
    string? ProxyPrefix,
    string? Policy,
    int? IdleGraceSeconds,
    bool AutoApplyHotLayers,
    bool AutoActivate,
    bool DetachPlugins,
    string? ConfirmToken,
    string? TypedTarget = null);

/// <summary>主控端触发远端槽位回滚请求。</summary>
public sealed record NodeOpsRollbackRequest(
    string? TargetSlotId,
    bool RestoreDatabase,
    bool Force,
    string? ConfirmToken,
    string? TypedTarget = null);
