namespace LinuxWebTool.Contracts.Features.Services.Contracts;

#region 网络网卡管理与安全模式
public sealed record NetworkInterfaceInfo
{
    public string Name { get; init; } = "";
    public string State { get; init; } = "";
    public bool IsUp { get; init; }
    public bool IsLoopback { get; init; }
    public string MacAddress { get; init; } = "";
    public int Mtu { get; init; }
    public IReadOnlyList<string> Ipv4Addresses { get; init; } = [];
    public IReadOnlyList<string> Ipv6Addresses { get; init; } = [];
    public string DefaultGateway { get; init; } = "";
    public bool HasDefaultRoute { get; init; }
    public bool IsProbeInterface { get; init; }
}

public sealed record NetworkTopologyResponse
{
    public IReadOnlyList<NetworkInterfaceInfo> Interfaces { get; init; } = [];
    public IReadOnlyList<string> DefaultGateways { get; init; } = [];
    public string ProtocolStack { get; init; } = "unknown";
    public bool IsSupported { get; init; }
    public string Message { get; init; } = "";
}

public sealed record NetworkApplyRequest
{
    public required string Interface { get; init; }
    /// <summary>static / dhcp / disable / enable。</summary>
    public string Action { get; init; } = "static";
    /// <summary>静态 IPv4 CIDR，如 192.168.1.20/24。</summary>
    public string? Ipv4Address { get; init; }
    public string? Gateway { get; init; }
    public IReadOnlyList<string> DnsServers { get; init; } = [];
    public string? ConfirmToken { get; init; }
    public string? TypedTarget { get; init; }
}

public sealed record NetworkApplyResponse
{
    public bool Success { get; init; }
    public string Message { get; init; } = "";
    public string TransactionId { get; init; } = "";
    public string Interface { get; init; } = "";
    public string Action { get; init; } = "";
    public string ProtocolStack { get; init; } = "";
    public DateTimeOffset? RevertAtUtc { get; init; }
    public int RollbackSeconds { get; init; }
    public string BackupPath { get; init; } = "";
}

public sealed record NetworkPendingResponse
{
    public bool HasPending { get; init; }
    public string TransactionId { get; init; } = "";
    public string Interface { get; init; } = "";
    public string Action { get; init; } = "";
    public string Status { get; init; } = "";
    public DateTimeOffset? RevertAtUtc { get; init; }
    public int RemainingSeconds { get; init; }
}

public sealed record NetworkTransactionActionRequest
{
    public string? TransactionId { get; init; }
}

public sealed record NetworkTransactionActionResult
{
    public bool Success { get; init; }
    public string Message { get; init; } = "";
    public string TransactionId { get; init; } = "";
    public string Status { get; init; } = "";
}

public enum NetworkChangeStatus
{
    Pending = 0,
    Committed = 1,
    Reverted = 2
}

public sealed record NetworkChangeTransaction
{
    public string TransactionId { get; init; } = "";
    public string InterfaceName { get; init; } = "";
    public string Action { get; init; } = "";
    public string ProtocolStack { get; init; } = "";
    public string BackupPath { get; init; } = "";
    public string UserId { get; init; } = "";
    public DateTimeOffset CreatedAtUtc { get; init; }
    public DateTimeOffset RevertAtUtc { get; init; }
    public int RollbackSeconds { get; init; }
    public NetworkChangeStatus Status { get; init; }
}

public sealed record NetworkChangeBeginResult
{
    public bool Success { get; init; }
    public string ErrorCode { get; init; } = "";
    public string Message { get; init; } = "";
    public NetworkChangeTransaction? Transaction { get; init; }
}

public sealed record NetworkChangeActionResult
{
    public bool Success { get; init; }
    public string ErrorCode { get; init; } = "";
    public string Message { get; init; } = "";
    public NetworkChangeTransaction? Transaction { get; init; }
}

/// <summary>
/// 网络变更 60 秒失联自愈事务状态机（内存追踪，宿主侧独立看门狗负责真实回滚）。
/// </summary>
public interface INetworkSafeModeService
{
    NetworkChangeBeginResult TryBegin(string interfaceName, string action, string protocolStack, string backupPath, string userId, int rollbackSeconds = 60);
    NetworkChangeTransaction? GetPending();
    int GetRemainingSeconds();
    NetworkChangeActionResult TryConfirm(string? transactionId, string userId);
    NetworkChangeActionResult TryRevert(string? transactionId, string reason);
    IReadOnlyList<NetworkChangeTransaction> SweepExpired();
    NetworkPendingResponse GetPendingResponse();
}

public interface INetworkOpsAdapter
{
    Task<NetworkTopologyResponse> GetTopologyAsync(CancellationToken cancellationToken = default, ServiceTargetScope scope = ServiceTargetScope.Host);
    Task<NetworkApplyResponse> ApplyAsync(NetworkApplyRequest request, string userId, CancellationToken cancellationToken = default);
    Task<NetworkTransactionActionResult> ConfirmCommitAsync(string? transactionId, string userId, CancellationToken cancellationToken = default);
    Task<NetworkTransactionActionResult> RevertNowAsync(string? transactionId, string reason, CancellationToken cancellationToken = default);
    NetworkPendingResponse GetPendingResponse();
}
#endregion
