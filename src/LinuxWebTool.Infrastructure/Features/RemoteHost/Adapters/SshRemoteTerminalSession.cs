using LinuxWebTool.Contracts.Features.RemoteHost.Contracts;
using Renci.SshNet;

namespace LinuxWebTool.Infrastructure.Features.RemoteHost.Adapters;

/// <summary>基于 SSH.NET ShellStream 的远程交互终端会话</summary>
public sealed class SshRemoteTerminalSession : IRemoteTerminalSession
{
    private readonly SshClient _client;
    private readonly ShellStream _stream;
    private readonly SemaphoreSlim _resizeLock = new(1, 1);
    private bool _disposed;

    public string SessionId { get; }
    public string HostId { get; }
    public Stream StandardInput => _stream;
    public Stream StandardOutput => _stream;

    public SshRemoteTerminalSession(string sessionId, string hostId, SshClient client, ShellStream stream)
    {
        SessionId = sessionId;
        HostId = hostId;
        _client = client;
        _stream = stream;
    }

    public async Task ResizeAsync(int columns, int rows, CancellationToken cancellationToken = default)
    {
        if (_disposed) return;
        if (columns is < 1 or > 500 || rows is < 1 or > 200) return;
        await _resizeLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (_disposed) return;
            await Task.Run(() => _stream.ChangeWindowSize((uint)columns, (uint)rows, 0, 0), cancellationToken).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            // 远端不支持窗口调整时静默降级，不中断会话
        }
        finally
        {
            _resizeLock.Release();
        }
    }

    public Task TerminateAsync(CancellationToken cancellationToken = default)
    {
        Dispose();
        return Task.CompletedTask;
    }

    public ValueTask DisposeAsync()
    {
        Dispose();
        return ValueTask.CompletedTask;
    }

    private void Dispose()
    {
        if (_disposed) return;
        _disposed = true;

        try { _stream.Dispose(); } catch { }
        try { _resizeLock.Dispose(); } catch { }
        try
        {
            if (_client.IsConnected) _client.Disconnect();
            _client.Dispose();
        }
        catch { }
    }
}
