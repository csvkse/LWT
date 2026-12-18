using System.Security.Cryptography;
using System.Text;
using LinuxWebTool.Contracts.Features.Services.Contracts;

namespace LinuxWebTool.Application.Features.Services;

/// <summary>
/// 高危操作一次性确认令牌存储：线程安全内存实现，60 秒 TTL，单次消费。
/// 令牌绑定 userId + action + target + sha256(argsCanonicalJson)，L3 额外绑定 typedTarget。
/// </summary>
public sealed class HighRiskConfirmService : IHighRiskConfirmService
{
    public static readonly TimeSpan DefaultTtl = TimeSpan.FromSeconds(60);
    private const int MaxEntries = 10_000;

    private sealed record Entry(
        string UserId,
        string Action,
        string Target,
        string ArgsHash,
        HighRiskLevel RiskLevel,
        string? RequireTypedTarget,
        ServiceTargetScope Scope,
        DateTimeOffset ExpiresAt);

    private readonly TimeProvider _timeProvider;
    private readonly TimeSpan _ttl;
    private readonly object _gate = new();
    private readonly Dictionary<string, Entry> _entries = new(StringComparer.Ordinal);
    private readonly Dictionary<string, DateTimeOffset> _consumed = new(StringComparer.Ordinal);

    public HighRiskConfirmService() : this(TimeProvider.System, DefaultTtl)
    {
    }

    public HighRiskConfirmService(TimeProvider timeProvider) : this(timeProvider, DefaultTtl)
    {
    }

    public HighRiskConfirmService(TimeProvider timeProvider, TimeSpan ttl)
    {
        _timeProvider = timeProvider;
        _ttl = ttl;
    }

    public HighRiskPrepareResponse Prepare(
        string userId,
        string action,
        string target,
        string argsCanonicalJson,
        HighRiskLevel riskLevel,
        string preview,
        string? requireTypedTarget,
        ServiceTargetScope scope = ServiceTargetScope.Host)
    {
        var uid = userId ?? "";
        var act = (action ?? "").Trim();
        var tgt = (target ?? "").Trim();
        var argsHash = HashArgs(argsCanonicalJson, scope);
        var scopedPreview = ServiceTargetScopeResolver.ApplyPreviewPrefix(preview, scope);

        var now = _timeProvider.GetUtcNow();
        var expiresAt = now + _ttl;
        var token = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32))
            .Replace('+', '-').Replace('/', '_').TrimEnd('=');
        var key = HashToken(token);

        lock (_gate)
        {
            PruneLocked(now);
            if (_entries.Count >= MaxEntries)
            {
                // 极端情况下剔除最早过期的条目，避免内存无限增长。
                var oldest = _entries.MinBy(kv => kv.Value.ExpiresAt);
                if (!string.IsNullOrEmpty(oldest.Key)) _entries.Remove(oldest.Key);
            }
            _entries[key] = new Entry(uid, act, tgt, argsHash, riskLevel, requireTypedTarget, scope, expiresAt);
        }

        return new HighRiskPrepareResponse
        {
            RiskLevel = riskLevel,
            Preview = scopedPreview,
            RequireTypedTarget = requireTypedTarget,
            ConfirmToken = token,
            ExpiresAt = expiresAt,
            Scope = scope
        };
    }

    public HighRiskValidationResult ValidateAndConsume(
        string? confirmToken,
        string userId,
        string action,
        string target,
        string argsCanonicalJson,
        string? typedTarget,
        ServiceTargetScope scope = ServiceTargetScope.Host)
    {
        if (string.IsNullOrWhiteSpace(confirmToken))
        {
            return Fail("MISSING", "缺少确认令牌 confirmToken，请先执行预检获取");
        }

        var now = _timeProvider.GetUtcNow();
        var key = HashToken(confirmToken.Trim());

        Entry? entry;
        lock (_gate)
        {
            if (!_entries.TryGetValue(key, out entry))
            {
                PruneLocked(now);
                if (_consumed.TryGetValue(key, out var consumedExpiry) && consumedExpiry > now)
                {
                    return Fail("REPLAY", "确认令牌已被使用，禁止重放");
                }
                return Fail("NOT_FOUND", "确认令牌不存在或已失效，请重新发起预检");
            }

            // 一次性令牌：无论校验是否通过，一旦提交即原子消费，防止对 typedTarget 暴力试探。
            _entries.Remove(key);
            if (entry.ExpiresAt <= now)
            {
                PruneLocked(now);
                return Fail("EXPIRED", "确认令牌已过期，请重新发起预检");
            }
            _consumed[key] = entry.ExpiresAt;
            PruneLocked(now);
        }

        if (!string.Equals(entry.UserId, userId ?? "", StringComparison.Ordinal))
        {
            return Fail("USER_MISMATCH", "确认令牌与当前用户不匹配");
        }

        var act = (action ?? "").Trim();
        if (!string.Equals(entry.Action, act, StringComparison.Ordinal))
        {
            return Fail("ACTION_MISMATCH", "确认令牌与实际执行动作不匹配");
        }

        var tgt = (target ?? "").Trim();
        if (!string.Equals(entry.Target, tgt, StringComparison.Ordinal))
        {
            return Fail("TARGET_MISMATCH", "确认令牌与实际操作目标不匹配");
        }

        if (entry.Scope != scope)
        {
            return Fail("SCOPE_MISMATCH", $"确认令牌作用域不匹配（签发于 [{ServiceTargetScopeResolver.Label(entry.Scope)}]，当前为 [{ServiceTargetScopeResolver.Label(scope)}]），已拒绝执行");
        }

        if (!string.Equals(entry.ArgsHash, HashArgs(argsCanonicalJson, scope), StringComparison.Ordinal))
        {
            return Fail("ARGS_MISMATCH", "操作参数与预检阶段不一致（argsHash 校验失败），已拒绝执行");
        }

        if (entry.RiskLevel >= HighRiskLevel.L3)
        {
            var expected = entry.RequireTypedTarget ?? "";
            var actual = (typedTarget ?? "").Trim();
            if (expected.Length == 0 || !string.Equals(expected, actual, StringComparison.Ordinal))
            {
                return Fail("TYPED_TARGET_MISMATCH", "L3 高危操作必须手动输入精确目标标识，输入不匹配已拒绝执行");
            }
        }

        return new HighRiskValidationResult { Success = true };
    }

    private void PruneLocked(DateTimeOffset now)
    {
        if (_entries.Count > 0)
        {
            List<string>? expired = null;
            foreach (var kv in _entries)
            {
                if (kv.Value.ExpiresAt <= now)
                {
                    (expired ??= []).Add(kv.Key);
                }
            }
            if (expired != null)
            {
                foreach (var k in expired) _entries.Remove(k);
            }
        }

        if (_consumed.Count > 0)
        {
            List<string>? stale = null;
            foreach (var kv in _consumed)
            {
                if (kv.Value <= now) (stale ??= []).Add(kv.Key);
            }
            if (stale != null)
            {
                foreach (var k in stale) _consumed.Remove(k);
            }
        }
    }

    private static string HashArgs(string? argsCanonicalJson, ServiceTargetScope scope)
    {
        var canonical = HighRiskArgsCanonicalizer.Canonicalize(argsCanonicalJson);
        var scoped = $"{ServiceTargetScopeResolver.ToWireValue(scope)}:{canonical}";
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(scoped))).ToLowerInvariant();
    }

    private static string HashToken(string token)
    {
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(token))).ToLowerInvariant();
    }

    private static HighRiskValidationResult Fail(string code, string message) => new()
    {
        Success = false,
        ErrorCode = code,
        ErrorMessage = message
    };
}
