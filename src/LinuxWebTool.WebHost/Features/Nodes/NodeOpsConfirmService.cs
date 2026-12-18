using System.Security.Cryptography;
using System.Text;

namespace LinuxWebTool.WebHost.Features.Nodes;

/// <summary>节点高危运维 confirmToken 校验结果。</summary>
public sealed record NodeOpsConfirmValidation(bool Success, string Error);

/// <summary>
/// 主控端节点高危运维一次性确认令牌：线程安全内存实现，3 分钟 TTL，单次消费。
/// 令牌绑定 nodeId + action（及风险等级），消费即失效。
/// </summary>
public sealed class NodeOpsConfirmService
{
    public static readonly TimeSpan DefaultTtl = TimeSpan.FromMinutes(3);
    private const int MaxEntries = 4096;

    private sealed record Entry(
        string NodeId,
        string Action,
        string RiskLevel,
        string? RequireTypedTarget,
        DateTimeOffset ExpiresAt);

    private readonly TimeProvider _time;
    private readonly TimeSpan _ttl;
    private readonly object _gate = new();
    private readonly Dictionary<string, Entry> _entries = new(StringComparer.Ordinal);

    public NodeOpsConfirmService() : this(TimeProvider.System, DefaultTtl)
    {
    }

    public NodeOpsConfirmService(TimeProvider timeProvider) : this(timeProvider, DefaultTtl)
    {
    }

    public NodeOpsConfirmService(TimeProvider timeProvider, TimeSpan ttl)
    {
        _time = timeProvider;
        _ttl = ttl;
    }

    public NodeOpsPrepareResponse Prepare(
        string nodeId,
        string action,
        string riskLevel,
        string summary,
        IEnumerable<string> warnings,
        string? requireTypedTarget)
    {
        var normalizedNodeId = (nodeId ?? string.Empty).Trim();
        var normalizedAction = NormalizeAction(action);
        var normalizedRisk = (riskLevel ?? string.Empty).Trim().ToUpperInvariant();
        var now = _time.GetUtcNow();
        var expiresAt = now + _ttl;
        var token = Base64UrlEncode(RandomNumberGenerator.GetBytes(32));
        var key = HashToken(token);

        lock (_gate)
        {
            PruneLocked(now);
            if (_entries.Count >= MaxEntries)
            {
                var oldest = _entries.MinBy(kv => kv.Value.ExpiresAt);
                if (!string.IsNullOrEmpty(oldest.Key))
                {
                    _entries.Remove(oldest.Key);
                }
            }
            _entries[key] = new Entry(normalizedNodeId, normalizedAction, normalizedRisk, requireTypedTarget, expiresAt);
        }

        return new NodeOpsPrepareResponse(
            token,
            normalizedRisk,
            requireTypedTarget,
            summary ?? string.Empty,
            warnings?.ToList() ?? new List<string>(),
            expiresAt);
    }

    public NodeOpsConfirmValidation ValidateAndConsume(
        string? confirmToken,
        string nodeId,
        string action,
        string? expectedRiskLevel = null)
    {
        if (string.IsNullOrWhiteSpace(confirmToken))
        {
            return new NodeOpsConfirmValidation(false, "缺少确认令牌 confirmToken，请先执行 ops/prepare 预检");
        }

        var now = _time.GetUtcNow();
        var key = HashToken(confirmToken.Trim());
        Entry? entry;
        lock (_gate)
        {
            if (!_entries.TryGetValue(key, out entry))
            {
                PruneLocked(now);
                return new NodeOpsConfirmValidation(false, "确认令牌不存在、已过期或已被使用，请重新发起预检");
            }

            // 一次性令牌：一旦提交即消费，禁止重放。
            _entries.Remove(key);
            PruneLocked(now);
        }

        if (entry.ExpiresAt <= now)
        {
            return new NodeOpsConfirmValidation(false, "确认令牌已过期，请重新发起预检");
        }

        if (!string.Equals(entry.NodeId, (nodeId ?? string.Empty).Trim(), StringComparison.OrdinalIgnoreCase))
        {
            return new NodeOpsConfirmValidation(false, "确认令牌与目标节点不匹配");
        }

        if (!string.Equals(entry.Action, NormalizeAction(action), StringComparison.Ordinal))
        {
            return new NodeOpsConfirmValidation(false, "确认令牌与实际执行动作不匹配");
        }

        if (!string.IsNullOrWhiteSpace(expectedRiskLevel) &&
            !string.Equals(entry.RiskLevel, expectedRiskLevel.Trim(), StringComparison.OrdinalIgnoreCase))
        {
            return new NodeOpsConfirmValidation(false, "操作风险等级与预检不一致，请重新发起预检");
        }

        return new NodeOpsConfirmValidation(true, string.Empty);
    }

    private void PruneLocked(DateTimeOffset now)
    {
        if (_entries.Count == 0)
        {
            return;
        }

        List<string>? expired = null;
        foreach (var kv in _entries)
        {
            if (kv.Value.ExpiresAt <= now)
            {
                (expired ??= new List<string>()).Add(kv.Key);
            }
        }

        if (expired is not null)
        {
            foreach (var key in expired)
            {
                _entries.Remove(key);
            }
        }
    }

    private static string NormalizeAction(string? action) =>
        (action ?? string.Empty).Trim().ToLowerInvariant().Replace('_', '-');

    private static string HashToken(string token) =>
        Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(token)));

    private static string Base64UrlEncode(byte[] bytes) =>
        Convert.ToBase64String(bytes).Replace('+', '-').Replace('/', '_').TrimEnd('=');
}
