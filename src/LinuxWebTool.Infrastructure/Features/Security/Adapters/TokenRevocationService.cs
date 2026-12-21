using System.Collections.Concurrent;
using Dapper;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.Infrastructure.Features.Security.Adapters;

/// <summary>
/// 持久化 JWT jti 吊销表：SQLite 持久化 + 进程内 O(1) 热镜像，确保单设备 Logout 跨容器重启依然生效。
/// </summary>
[DapperAot]
public sealed partial class TokenRevocationService
{
    private readonly DbConnectionFactory _factory;
    private readonly ILogger<TokenRevocationService> _logger;
    private readonly ConcurrentDictionary<string, long> _revoked = new(StringComparer.Ordinal);
    private long _lastPruneUnix;

    public TokenRevocationService(DbConnectionFactory factory, ILogger<TokenRevocationService> logger)
    {
        _factory = factory;
        _logger = logger;
        HydrateFromDb();
    }

    public bool IsRevoked(string? jti)
    {
        if (string.IsNullOrWhiteSpace(jti))
        {
            return false;
        }

        if (!_revoked.TryGetValue(jti, out var expUnix))
        {
            return false;
        }

        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        if (expUnix <= now)
        {
            _revoked.TryRemove(jti, out _);
            return false;
        }

        return true;
    }

    public async Task RevokeAsync(string jti, DateTimeOffset expiresAtUtc)
    {
        if (string.IsNullOrWhiteSpace(jti))
        {
            return;
        }

        var expUnix = expiresAtUtc.ToUnixTimeSeconds();
        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        if (expUnix <= now)
        {
            return;
        }

        _revoked[jti] = expUnix;
        try
        {
            using var db = _factory.CreateConnection();
            await db.ExecuteAsync(
                "INSERT INTO revoked_token (Jti, ExpiresAtUtc) VALUES (@Jti, @ExpiresAtUtc) ON CONFLICT(Jti) DO UPDATE SET ExpiresAtUtc = excluded.ExpiresAtUtc",
                new { Jti = jti, ExpiresAtUtc = expUnix });
            MaybePruneExpired(now);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "持久化 JWT 吊销记录失败 (jti={Jti})", jti);
        }
    }

    public async Task ClearAllAsync()
    {
        _revoked.Clear();
        try
        {
            using var db = _factory.CreateConnection();
            await db.ExecuteAsync("DELETE FROM revoked_token");
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "清空 JWT 吊销表失败");
        }
    }

    private void HydrateFromDb()
    {
        try
        {
            var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
            using var db = _factory.CreateConnection();
            // 仅执行无写锁竞争的纯查询（WAL 模式下不受审计表等写事务阻塞）；过期清理延后至后台异步执行。
            var rows = db.Query<RevokedRow>("SELECT Jti, ExpiresAtUtc FROM revoked_token WHERE ExpiresAtUtc > @Now", new { Now = now });
            foreach (var row in rows)
            {
                if (!string.IsNullOrWhiteSpace(row.Jti))
                {
                    _revoked[row.Jti] = row.ExpiresAtUtc;
                }
            }
            // 不更新 _lastPruneUnix，交由后台或下次 RevokeAsync 异步清理过期记录
            _ = Task.Run(async () =>
            {
                try
                {
                    using var pruneDb = _factory.CreateConnection();
                    await pruneDb.ExecuteAsync("DELETE FROM revoked_token WHERE ExpiresAtUtc <= @Now", new { Now = now });
                }
                catch { }
            });
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "初始化加载 revoked_token 失败（可能是首次建表前）");
        }
    }

    private void MaybePruneExpired(long nowUnix)
    {
        var last = Interlocked.Read(ref _lastPruneUnix);
        if (nowUnix - last < 3600)
        {
            return;
        }

        if (Interlocked.CompareExchange(ref _lastPruneUnix, nowUnix, last) != last)
        {
            return;
        }

        foreach (var kv in _revoked)
        {
            if (kv.Value <= nowUnix)
            {
                _revoked.TryRemove(kv.Key, out _);
            }
        }

        _ = Task.Run(async () =>
        {
            try
            {
                using var db = _factory.CreateConnection();
                await db.ExecuteAsync("DELETE FROM revoked_token WHERE ExpiresAtUtc <= @Now", new { Now = nowUnix });
            }
            catch { }
        });
    }

    private sealed class RevokedRow
    {
        public string Jti { get; set; } = string.Empty;
        public long ExpiresAtUtc { get; set; }
    }
}
