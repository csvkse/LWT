using System.Collections.Concurrent;
using LinuxWebTool.Contracts.Features.RemoteHost.Contracts;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.Infrastructure.Features.RemoteHost.Adapters;

/// <summary>远程终端会话超过主机/全局上限时抛出，由控制器映射为 429。</summary>
public sealed class RemoteTerminalLimitException(string message) : Exception(message);

/// <summary>活动远程交互终端会话管理器：支持会话上限、空闲超时清理与按主机关闭。</summary>
public sealed class RemoteTerminalSessionManager : IAsyncDisposable
{
    private sealed class SessionEntry
    {
        public required IRemoteTerminalSession Session { get; init; }
        public required string HostId { get; init; }
        public DateTimeOffset LastActivityAt { get; set; }
    }

    private readonly ConcurrentDictionary<string, SessionEntry> _sessions = new();
    private readonly ILogger<RemoteTerminalSessionManager> _logger;
    private readonly int _maxPerHost;
    private readonly int _maxGlobal;
    private readonly TimeSpan _idleTimeout;
    private readonly Timer _cleanupTimer;
    private bool _disposed;

    public RemoteTerminalSessionManager(ILogger<RemoteTerminalSessionManager> logger, IConfiguration? configuration = null)
    {
        _logger = logger;
        _maxPerHost = Math.Max(1, int.TryParse(configuration?["RemoteHosts:MaxTerminalSessionsPerHost"], out var perHost) ? perHost : 8);
        _maxGlobal = Math.Max(_maxPerHost, int.TryParse(configuration?["RemoteHosts:MaxTerminalSessionsGlobal"], out var global) ? global : 32);
        var idleMinutes = int.TryParse(configuration?["RemoteHosts:TerminalIdleMinutes"], out var mins) ? mins : 30;
        _idleTimeout = TimeSpan.FromMinutes(Math.Clamp(idleMinutes, 1, 1440));
        _cleanupTimer = new Timer(_ => _ = CleanupIdleAsync(), null, TimeSpan.FromMinutes(1), TimeSpan.FromMinutes(1));
    }

    public int ActiveCount => _sessions.Count;

    public int CountByHost(string hostId)
        => _sessions.Values.Count(entry => string.Equals(entry.HostId, hostId, StringComparison.OrdinalIgnoreCase));

    public void RegisterSession(IRemoteTerminalSession session)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        _ = CleanupIdleAsync();

        if (CountByHost(session.HostId) >= _maxPerHost)
        {
            throw new RemoteTerminalLimitException($"该主机已达到最大终端会话数上限 ({_maxPerHost})");
        }
        if (_sessions.Count >= _maxGlobal)
        {
            throw new RemoteTerminalLimitException($"系统已达到最大远程终端会话数上限 ({_maxGlobal})");
        }

        _sessions[session.SessionId] = new SessionEntry
        {
            Session = session,
            HostId = session.HostId,
            LastActivityAt = DateTimeOffset.UtcNow
        };
    }

    public IRemoteTerminalSession? GetSession(string sessionId)
    {
        if (!_sessions.TryGetValue(sessionId, out var entry)) return null;
        if (DateTimeOffset.UtcNow - entry.LastActivityAt > _idleTimeout)
        {
            _ = CloseSessionAsync(sessionId);
            return null;
        }
        return entry.Session;
    }

    public string? GetSessionHostId(string sessionId)
        => _sessions.TryGetValue(sessionId, out var entry) ? entry.HostId : null;

    public void Touch(string sessionId)
    {
        if (_sessions.TryGetValue(sessionId, out var entry))
        {
            entry.LastActivityAt = DateTimeOffset.UtcNow;
        }
    }

    public async Task<bool> CloseSessionAsync(string sessionId, CancellationToken cancellationToken = default)
    {
        if (_sessions.TryRemove(sessionId, out var entry))
        {
            try
            {
                await entry.Session.TerminateAsync(cancellationToken).ConfigureAwait(false);
                await entry.Session.DisposeAsync().ConfigureAwait(false);
                return true;
            }
            catch (Exception ex)
            {
                _logger.LogDebug(ex, "关闭远程终端会话异常: {SessionId}", sessionId);
            }
        }
        return false;
    }

    public async Task<int> CloseByHostAsync(string hostId, CancellationToken cancellationToken = default)
    {
        var ids = _sessions
            .Where(pair => string.Equals(pair.Value.HostId, hostId, StringComparison.OrdinalIgnoreCase))
            .Select(pair => pair.Key)
            .ToList();
        var closed = 0;
        foreach (var id in ids)
        {
            if (await CloseSessionAsync(id, cancellationToken).ConfigureAwait(false)) closed++;
        }
        return closed;
    }

    private async Task CleanupIdleAsync()
    {
        if (_disposed) return;
        var now = DateTimeOffset.UtcNow;
        var stale = _sessions
            .Where(pair => now - pair.Value.LastActivityAt > _idleTimeout)
            .Select(pair => pair.Key)
            .ToList();
        foreach (var id in stale)
        {
            _logger.LogDebug("清理空闲超时的远程终端会话: {SessionId}", id);
            await CloseSessionAsync(id).ConfigureAwait(false);
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (_disposed) return;
        _disposed = true;
        await _cleanupTimer.DisposeAsync().ConfigureAwait(false);
        foreach (var (_, entry) in _sessions)
        {
            try
            {
                await entry.Session.TerminateAsync().ConfigureAwait(false);
                await entry.Session.DisposeAsync().ConfigureAwait(false);
            }
            catch { }
        }
        _sessions.Clear();
    }
}
