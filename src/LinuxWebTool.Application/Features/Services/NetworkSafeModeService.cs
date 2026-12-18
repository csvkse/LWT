using LinuxWebTool.Contracts.Features.Services.Contracts;

namespace LinuxWebTool.Application.Features.Services;

/// <summary>
/// 网络变更安全模式状态机：同一时刻仅允许一个待确认事务（60 秒 TTL）。
/// 超时或失败即转为 Reverted，确认后转为 Committed；线程安全。
/// </summary>
public sealed class NetworkSafeModeService : INetworkSafeModeService
{
    public const int DefaultRollbackSeconds = 60;

    private readonly TimeProvider _timeProvider;
    private readonly object _gate = new();
    private NetworkChangeTransaction? _pending;
    private readonly List<NetworkChangeTransaction> _expired = [];

    public NetworkSafeModeService() : this(TimeProvider.System)
    {
    }

    public NetworkSafeModeService(TimeProvider timeProvider)
    {
        _timeProvider = timeProvider;
    }

    public NetworkChangeBeginResult TryBegin(
        string interfaceName,
        string action,
        string protocolStack,
        string backupPath,
        string userId,
        int rollbackSeconds = DefaultRollbackSeconds)
    {
        var iface = (interfaceName ?? "").Trim();
        if (iface.Length == 0)
        {
            return new NetworkChangeBeginResult { Success = false, ErrorCode = "INVALID_INTERFACE", Message = "网卡名不能为空" };
        }
        if (rollbackSeconds <= 0) rollbackSeconds = DefaultRollbackSeconds;

        var now = _timeProvider.GetUtcNow();
        lock (_gate)
        {
            ExpireLocked(now);
            if (_pending is not null)
            {
                return new NetworkChangeBeginResult
                {
                    Success = false,
                    ErrorCode = "PENDING_CONFLICT",
                    Message = $"已有待确认的网络变更事务 [{_pending.TransactionId}]，请先确认保留或回滚"
                };
            }

            var tx = new NetworkChangeTransaction
            {
                TransactionId = Guid.NewGuid().ToString("N"),
                InterfaceName = iface,
                Action = (action ?? "").Trim(),
                ProtocolStack = (protocolStack ?? "").Trim(),
                BackupPath = backupPath ?? "",
                UserId = userId ?? "",
                CreatedAtUtc = now,
                RevertAtUtc = now.AddSeconds(rollbackSeconds),
                RollbackSeconds = rollbackSeconds,
                Status = NetworkChangeStatus.Pending
            };
            _pending = tx;
            return new NetworkChangeBeginResult { Success = true, Transaction = tx };
        }
    }

    public NetworkChangeTransaction? GetPending()
    {
        var now = _timeProvider.GetUtcNow();
        lock (_gate)
        {
            ExpireLocked(now);
            return _pending;
        }
    }

    public int GetRemainingSeconds()
    {
        var now = _timeProvider.GetUtcNow();
        lock (_gate)
        {
            ExpireLocked(now);
            if (_pending is null) return 0;
            var remaining = (_pending.RevertAtUtc - now).TotalSeconds;
            return remaining <= 0 ? 0 : (int)Math.Ceiling(remaining);
        }
    }

    public NetworkChangeActionResult TryConfirm(string? transactionId, string userId)
    {
        var now = _timeProvider.GetUtcNow();
        lock (_gate)
        {
            ExpireLocked(now);
            if (_pending is null)
            {
                return new NetworkChangeActionResult
                {
                    Success = false,
                    ErrorCode = "NO_PENDING",
                    Message = "当前没有待确认的网络变更事务"
                };
            }
            if (!MatchesTransaction(_pending, transactionId))
            {
                return new NetworkChangeActionResult
                {
                    Success = false,
                    ErrorCode = "TRANSACTION_MISMATCH",
                    Message = "事务 ID 与当前待确认网络变更不匹配"
                };
            }
            if (!string.IsNullOrEmpty(_pending.UserId) &&
                !string.Equals(_pending.UserId, userId ?? "", StringComparison.Ordinal))
            {
                return new NetworkChangeActionResult
                {
                    Success = false,
                    ErrorCode = "USER_MISMATCH",
                    Message = "仅发起变更的用户可以确认保留该事务"
                };
            }

            var committed = _pending with { Status = NetworkChangeStatus.Committed };
            _pending = null;
            return new NetworkChangeActionResult { Success = true, Message = "新网络配置已确认保留", Transaction = committed };
        }
    }

    public NetworkChangeActionResult TryRevert(string? transactionId, string reason)
    {
        var now = _timeProvider.GetUtcNow();
        lock (_gate)
        {
            ExpireLocked(now);
            if (_pending is null)
            {
                return new NetworkChangeActionResult
                {
                    Success = false,
                    ErrorCode = "NO_PENDING",
                    Message = "当前没有待回滚的网络变更事务"
                };
            }
            if (!MatchesTransaction(_pending, transactionId))
            {
                return new NetworkChangeActionResult
                {
                    Success = false,
                    ErrorCode = "TRANSACTION_MISMATCH",
                    Message = "事务 ID 与当前待确认网络变更不匹配"
                };
            }

            var reverted = _pending with { Status = NetworkChangeStatus.Reverted };
            _pending = null;
            return new NetworkChangeActionResult
            {
                Success = true,
                Message = string.IsNullOrWhiteSpace(reason) ? "已回滚网络配置" : reason,
                Transaction = reverted
            };
        }
    }

    public IReadOnlyList<NetworkChangeTransaction> SweepExpired()
    {
        var now = _timeProvider.GetUtcNow();
        lock (_gate)
        {
            ExpireLocked(now);
            if (_expired.Count == 0) return [];
            var result = _expired.ToList();
            _expired.Clear();
            return result;
        }
    }

    private void ExpireLocked(DateTimeOffset now)
    {
        if (_pending is null) return;
        if (now < _pending.RevertAtUtc) return;
        var expired = _pending with { Status = NetworkChangeStatus.Reverted };
        _pending = null;
        _expired.Add(expired);
    }

    private static bool MatchesTransaction(NetworkChangeTransaction tx, string? transactionId)
    {
        if (string.IsNullOrWhiteSpace(transactionId)) return true;
        return string.Equals(tx.TransactionId, transactionId.Trim(), StringComparison.Ordinal);
    }

    public NetworkPendingResponse GetPendingResponse()
    {
        var pending = GetPending();
        if (pending is null)
        {
            return new NetworkPendingResponse { HasPending = false, Status = NetworkChangeStatus.Reverted.ToString() };
        }
        return new NetworkPendingResponse
        {
            HasPending = true,
            TransactionId = pending.TransactionId,
            Interface = pending.InterfaceName,
            Action = pending.Action,
            Status = pending.Status.ToString(),
            RevertAtUtc = pending.RevertAtUtc,
            RemainingSeconds = GetRemainingSeconds()
        };
    }
}
