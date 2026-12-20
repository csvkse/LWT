using System.Collections.Concurrent;
using System.Security.Cryptography;
using LinuxWebTool.Contracts.Features.Security.Contracts;

namespace LinuxWebTool.Infrastructure.Features.Security.Adapters;

/// <summary>
/// 短寿命资源访问票据服务：替代 URL 中拼装长效 JWT（?token=...）。
/// - SingleUse：原子单次消费即销毁（文件单次下载、附件导出、跨源终端附着）；
/// - Windowed：短时间窗口内绑定精确资源路径/HLS 会话 ID（外部播放器 Range/TS 分片）。
/// </summary>
public sealed class ResourceTicketService
{
    public const string TicketPrefix = "tkt_";
    private const int MaxActiveTickets = 2048;

    public sealed record ValidatedTicket(
        string TicketId,
        string SubjectId,
        string DisplayName,
        string SecurityStamp,
        string ResourcePath,
        string? ScopeKey,
        bool IsWindowed);

    private sealed class TicketEntry
    {
        public required string Id { get; init; }
        public required string SubjectId { get; init; }
        public required string DisplayName { get; init; }
        public required string SecurityStamp { get; init; }
        public required string ResourcePath { get; init; }
        public required string? ScopeKey { get; init; }
        public required bool IsWindowed { get; init; }
        public required DateTimeOffset ExpiresAtUtc { get; init; }
        public int Consumed;
    }

    private readonly ConcurrentDictionary<string, TicketEntry> _tickets = new(StringComparer.Ordinal);

    public IssueTicketResponse Issue(
        CallerIdentity caller,
        string resourcePath,
        string? scopeKey = null,
        bool windowed = false,
        int ttlSeconds = 60)
    {
        if (!caller.IsPrivilegedAdmin)
        {
            throw new InvalidOperationException("仅管理员会话可签发资源票据");
        }

        var normalizedPath = NormalizePath(resourcePath);
        if (string.IsNullOrEmpty(normalizedPath))
        {
            throw new ArgumentException("resourcePath 不能为空", nameof(resourcePath));
        }

        var maxTtl = windowed ? 7200 : 120;
        var clampedTtl = Math.Clamp(ttlSeconds, 10, maxTtl);
        var expiresAt = DateTimeOffset.UtcNow.AddSeconds(clampedTtl);

        if (_tickets.Count >= MaxActiveTickets)
        {
            PruneExpired();
        }

        var raw = TicketPrefix + Convert.ToHexString(RandomNumberGenerator.GetBytes(24)).ToLowerInvariant();
        _tickets[raw] = new TicketEntry
        {
            Id = raw,
            SubjectId = caller.SubjectId,
            DisplayName = caller.DisplayName,
            SecurityStamp = caller.SecurityStamp ?? string.Empty,
            ResourcePath = normalizedPath,
            ScopeKey = string.IsNullOrWhiteSpace(scopeKey) ? null : scopeKey.Trim(),
            IsWindowed = windowed,
            ExpiresAtUtc = expiresAt,
        };

        return new IssueTicketResponse(raw, expiresAt, windowed ? "windowed" : "single");
    }

    public ValidatedTicket? ValidateAndConsume(
        string? rawTicket,
        string requestPath,
        string? scopeKey,
        Func<string?, bool> validateSecurityStamp)
    {
        if (string.IsNullOrWhiteSpace(rawTicket))
        {
            return null;
        }

        var key = rawTicket.Trim();
        if (!key.StartsWith(TicketPrefix, StringComparison.Ordinal) || key.Length != TicketPrefix.Length + 48)
        {
            return null;
        }

        if (!_tickets.TryGetValue(key, out var entry))
        {
            return null;
        }

        if (entry.ExpiresAtUtc <= DateTimeOffset.UtcNow)
        {
            _tickets.TryRemove(key, out _);
            return null;
        }

        if (!validateSecurityStamp(entry.SecurityStamp))
        {
            _tickets.TryRemove(key, out _);
            return null;
        }

        var normReqPath = NormalizePath(requestPath);
        if (!string.Equals(entry.ResourcePath, normReqPath, StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }

        if (entry.ScopeKey is not null && !string.Equals(entry.ScopeKey, scopeKey?.Trim(), StringComparison.Ordinal))
        {
            return null;
        }

        if (!entry.IsWindowed)
        {
            if (Interlocked.Exchange(ref entry.Consumed, 1) != 0)
            {
                return null;
            }
            _tickets.TryRemove(key, out _);
        }

        return new ValidatedTicket(
            entry.Id,
            entry.SubjectId,
            entry.DisplayName,
            entry.SecurityStamp,
            entry.ResourcePath,
            entry.ScopeKey,
            entry.IsWindowed);
    }

    public void RevokeBySecurityStamp(string? stamp)
    {
        if (string.IsNullOrEmpty(stamp))
        {
            _tickets.Clear();
            return;
        }

        foreach (var kv in _tickets)
        {
            if (string.Equals(kv.Value.SecurityStamp, stamp, StringComparison.Ordinal))
            {
                _tickets.TryRemove(kv.Key, out _);
            }
        }
    }

    private void PruneExpired()
    {
        var now = DateTimeOffset.UtcNow;
        foreach (var kv in _tickets)
        {
            if (kv.Value.ExpiresAtUtc <= now)
            {
                _tickets.TryRemove(kv.Key, out _);
            }
        }
    }

    private static string NormalizePath(string path)
    {
        var trimmed = (path ?? string.Empty).Trim();
        if (trimmed.Length == 0) return string.Empty;
        var q = trimmed.IndexOf('?');
        if (q >= 0) trimmed = trimmed[..q];
        return trimmed.TrimEnd('/');
    }
}
