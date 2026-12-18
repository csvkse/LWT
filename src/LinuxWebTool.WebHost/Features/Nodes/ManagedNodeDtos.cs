namespace LinuxWebTool.WebHost.Features.Nodes;

/// <summary>纳管节点对外 DTO：永不含明文或密文 Token，仅暴露 hasToken。</summary>
public sealed record ManagedNodeItemResponse(
    string Id,
    string? NodeId,
    string Name,
    string Endpoint,
    string Mode,
    bool HasToken,
    string? Tags,
    string? Remark,
    string? LastStatus,
    string? LastVersion,
    string? LastOsArch,
    int? LastLatencyMs,
    DateTime? LastSeenAt,
    DateTime CreatedAt,
    DateTime UpdatedAt);

/// <summary>新增纳管节点请求。</summary>
public sealed record CreateManagedNodeRequest(
    string? Name,
    string? Endpoint,
    string? Mode = null,
    string? AgentToken = null,
    string? NodeId = null,
    string? Tags = null,
    string? Remark = null);

/// <summary>更新纳管节点请求；AgentToken 留空保留原令牌。</summary>
public sealed record UpdateManagedNodeRequest(
    string? Name = null,
    string? Endpoint = null,
    string? Mode = null,
    string? AgentToken = null,
    string? NodeId = null,
    string? Tags = null,
    string? Remark = null);

/// <summary>单节点探活结果（同时附带更新后的节点 DTO 字段）。</summary>
public sealed record ManagedNodeProbeResult(
    string Id,
    string? NodeId,
    string Name,
    string Endpoint,
    string Mode,
    bool HasToken,
    string? Tags,
    string? Remark,
    string? LastStatus,
    string? LastVersion,
    string? LastOsArch,
    int? LastLatencyMs,
    DateTime? LastSeenAt,
    DateTime CreatedAt,
    DateTime UpdatedAt,
    string? Message);

/// <summary>局域网双轨自动扫描请求。</summary>
public sealed record ManagedNodeScanRequest(
    List<string>? Cidrs = null,
    List<int>? Ports = null,
    bool? IncludeEasyTier = null,
    bool? IncludeUdpBroadcast = null,
    int? TimeoutMs = null);

/// <summary>扫描发现的单个候选节点。</summary>
public sealed record ManagedNodeScanFound(
    string NodeId,
    string Hostname,
    string Endpoint,
    string Mode,
    string Version,
    string OsArch,
    string Source,
    bool IsSelf,
    bool AlreadyManaged,
    string? ManagedNodeId,
    bool AgentInvokeEnabled = false);

/// <summary>局域网双轨自动扫描响应。</summary>
public sealed record ManagedNodeScanResponse(
    List<ManagedNodeScanFound> Nodes,
    bool BridgeNetworkHint,
    List<string> ScannedCidrs,
    int ProbedEndpointCount,
    long ElapsedMs,
    string? Message = null);

/// <summary>流式扫描事件中单个已发现节点的脱敏视图。</summary>
public sealed record DiscoveredNodeDto(
    string NodeId,
    string Hostname,
    string Endpoint,
    string Mode,
    string Version,
    string OsArch,
    string Source,
    bool IsSelf,
    bool AlreadyManaged,
    string? ManagedNodeId,
    bool AgentInvokeEnabled);

/// <summary>SSE 扫描事件基类。</summary>
public abstract record ManagedNodeScanStreamEvent
{
    public abstract string EventType { get; }
}

/// <summary>扫描开始事件。</summary>
public sealed record ManagedNodeScanStartedEvent(
    int TotalTargets,
    List<string> Cidrs,
    List<int> Ports,
    bool IncludeUdp,
    bool IncludeEasyTier,
    bool BridgeNetworkHint) : ManagedNodeScanStreamEvent
{
    public override string EventType => "started";
}

/// <summary>扫描阶段事件（stage：udp / cidr / done）。</summary>
public sealed record ManagedNodeScanStageEvent(
    string Stage,
    string Message) : ManagedNodeScanStreamEvent
{
    public override string EventType => "stage";
}

/// <summary>扫描进度事件（节流推送）。</summary>
public sealed record ManagedNodeScanProgressEvent(
    int Completed,
    int Total,
    int Percent,
    int FoundCount,
    long ElapsedMs) : ManagedNodeScanStreamEvent
{
    public override string EventType => "progress";
}

/// <summary>发现新节点事件。</summary>
public sealed record ManagedNodeScanDiscoveredEvent(DiscoveredNodeDto Node) : ManagedNodeScanStreamEvent
{
    public override string EventType => "discovered";
}

/// <summary>扫描完成事件。</summary>
public sealed record ManagedNodeScanCompletedEvent(ManagedNodeScanResponse Response) : ManagedNodeScanStreamEvent
{
    public override string EventType => "completed";
}

/// <summary>本机代理配置视图（不含任何令牌明文/哈希）。</summary>
public sealed record SelfAgentConfigDto(
    string NodeId,
    string Hostname,
    string Version,
    string OsArch,
    string Mode,
    bool AgentInvokeEnabled,
    string TokenSource,
    bool IsTokenLockedByEnv,
    bool DiscoveryEnabled,
    int DiscoveryPort,
    List<string> AllowedCidrs,
    bool EnablePlugins,
    bool IsModeLockedByEnv = false,
    bool MaintenancePaused = false);

/// <summary>运行时轮换令牌响应：明文令牌仅在本次响应中返回一次。</summary>
public sealed record RotateAgentTokenResponse(
    string Token,
    bool AgentInvokeEnabled,
    string TokenSource);

/// <summary>两阶段轮换 Begin 响应：明文新令牌仅在本次响应中返回一次，旧令牌在宽限期内仍有效。</summary>
public sealed record RotateTokenBeginResponse(
    string Token,
    DateTimeOffset ExpiresAtUtc,
    int GraceSeconds);

/// <summary>两阶段轮换 Commit 请求。</summary>
public sealed record RotateTokenCommitRequest(string? Token);

/// <summary>运行时切换部署模式请求。</summary>
public sealed record SetDeployModeRequest(string? Mode);

/// <summary>应用层维护挂起/恢复请求。</summary>
public sealed record SetMaintenanceRequest(bool Paused);
