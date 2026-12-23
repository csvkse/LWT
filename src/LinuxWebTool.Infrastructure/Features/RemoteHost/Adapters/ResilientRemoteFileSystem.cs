using System.Collections.Concurrent;
using LinuxWebTool.Contracts.Features.RemoteHost.Contracts;
using Microsoft.Extensions.Logging;
using Renci.SshNet;
using Renci.SshNet.Common;

namespace LinuxWebTool.Infrastructure.Features.RemoteHost.Adapters;

/// <summary>
/// 具备自愈与智能降级能力的双轨远程文件系统
/// 首选 SFTP 协议；仅当远端出现协议流污染（.bashrc 打印 OSC 133 / MOTD 导致超时挂死）、
/// 超时或未开启 SFTP 子系统时降级至基于 SSH Exec 的命令行文件引擎。
/// 路径权限拒绝/不存在属于正常业务错误，绝不触发降级。
/// </summary>
public sealed class ResilientRemoteFileSystem : IRemoteFileSystem
{
    private sealed record DegradedState(string Reason, DateTimeOffset DetectedAt, DateTimeOffset Until, string Engine);

    private static readonly ConcurrentDictionary<string, DegradedState> DegradedSftpHosts = new(StringComparer.OrdinalIgnoreCase);

    public static bool IsHostSftpDegraded(string hostId)
    {
        return DegradedSftpHosts.TryGetValue(hostId, out var state) && DateTimeOffset.UtcNow < state.Until;
    }

    public static string? GetDegradedReason(string hostId)
    {
        return DegradedSftpHosts.TryGetValue(hostId, out var state) && DateTimeOffset.UtcNow < state.Until
            ? state.Reason
            : null;
    }

    /// <summary>主机配置变更或手动重试后清除 SFTP 降级缓存。</summary>
    public static void InvalidateDegradedState(string hostId)
    {
        DegradedSftpHosts.TryRemove(hostId, out _);
    }

    private readonly string _hostId;
    private readonly SshClient _sshClient;
    private readonly SftpClient? _sftpClient;
    private readonly ILogger? _logger;
    private IRemoteFileSystem? _activeFs;
    private bool _disposed;

    public ResilientRemoteFileSystem(
        string hostId,
        SshClient sshClient,
        SftpClient? sftpClient = null,
        ILogger? logger = null)
    {
        _hostId = hostId;
        _sshClient = sshClient;
        _sftpClient = sftpClient;
        _logger = logger;
    }

    public string WorkingDirectory => _activeFs?.WorkingDirectory ?? "/";

    public RemoteFileSystemDiagnostics Diagnostics
    {
        get
        {
            var engine = _activeFs is SshExecRemoteFileSystem ? "exec" : "sftp";
            var reason = engine == "exec" ? GetDegradedReason(_hostId) : null;
            IReadOnlyList<string> warnings = engine == "exec" && reason != null
                ? [$"sftp_degraded:{reason}"]
                : Array.Empty<string>();
            return new RemoteFileSystemDiagnostics(engine, engine == "exec", reason, warnings);
        }
    }

    public async Task InitializeAsync(CancellationToken cancellationToken = default)
    {
        // 1. 若外部已明确指定无 SFTP 或处于 SFTP 降级窗口期（有效期 10 分钟）
        if (_sftpClient == null)
        {
            _logger?.LogInformation("远程主机 {HostId} 未启用 SFTP 子系统，直接启用 SSH Exec 文件系统引擎", _hostId);
            _activeFs = new SshExecRemoteFileSystem(_sshClient, ownsClient: false, _logger);
            return;
        }

        if (DegradedSftpHosts.TryGetValue(_hostId, out var degraded) && DateTimeOffset.UtcNow < degraded.Until)
        {
            _logger?.LogInformation("远程主机 {HostId} 处于 SFTP 降级窗口期 ({Reason})，直接启用 SSH Exec 文件系统引擎", _hostId, degraded.Reason);
            _activeFs = new SshExecRemoteFileSystem(_sshClient, ownsClient: false, _logger);
            return;
        }

        DegradedSftpHosts.TryRemove(_hostId, out _);

        // 2. 快速探测 SFTP 子系统连通性（1.0 秒保护，杜绝死等）
        try
        {
            using var probeCts = new CancellationTokenSource(TimeSpan.FromSeconds(1));
            using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, probeCts.Token);

            await Task.Run(() => _sftpClient.Connect(), linkedCts.Token);

            if (_sftpClient.IsConnected)
            {
                _activeFs = new SshRemoteFileSystem(_sftpClient);
                return;
            }
        }
        catch (Exception ex)
        {
            _logger?.LogWarning(ex, "远程主机 {HostId} SFTP 子系统探测失败或超时，自动降级为 SSH Exec 文件系统引擎", _hostId);
            DegradeSftp(ClassifyDegradeReason(ex));
        }

        _activeFs = new SshExecRemoteFileSystem(_sshClient, ownsClient: false, _logger);
    }

    private static string ClassifyDegradeReason(Exception ex) => ex switch
    {
        SshOperationTimeoutException or TimeoutException => "sftp_timeout",
        SshConnectionException => "sftp_connection_lost",
        SshAuthenticationException => "sftp_auth_failed",
        _ => "sftp_subsystem_unavailable",
    };

    private void DegradeSftp(string reason)
    {
        var now = DateTimeOffset.UtcNow;
        DegradedSftpHosts[_hostId] = new DegradedState(reason, now, now.AddMinutes(10), "exec");
        try
        {
            if (_sftpClient?.IsConnected == true) _sftpClient.Disconnect();
            _sftpClient?.Dispose();
        }
        catch { }
    }

    private static bool IsPermissionDenied(Exception ex) =>
        ex is SftpPermissionDeniedException ||
        (ex is UnauthorizedAccessException && ex is not RemoteFilePermissionDeniedException && !IsNotFound(ex));

    private static bool IsNotFound(Exception ex) => ex is SftpPathNotFoundException || ex is DirectoryNotFoundException;

    /// <summary>仅协议故障/超时/连接断开允许降级；权限与路径不存在必须原样抛出业务错误。</summary>
    private static bool ShouldFallbackToExec(Exception ex) =>
        ex is SshOperationTimeoutException or SshConnectionException
        || (ex is SshException && ex is not SftpPermissionDeniedException && ex is not SftpPathNotFoundException
            && ex is not SshAuthenticationException);

    private static Exception TranslateSftpException(Exception ex, string? path)
    {
        if (ex is SftpPermissionDeniedException)
        {
            return new RemoteFilePermissionDeniedException($"权限不足，无法访问远程路径: {path ?? "(default)"}", ex);
        }
        if (ex is SftpPathNotFoundException)
        {
            return new DirectoryNotFoundException($"远程路径不存在: {path ?? "(default)"}", ex);
        }
        return ex;
    }

    private async Task<T> ExecuteWithFallbackAsync<T>(
        Func<IRemoteFileSystem, Task<T>> operation,
        CancellationToken cancellationToken)
    {
        if (_activeFs == null)
        {
            await InitializeAsync(cancellationToken);
        }

        try
        {
            return await operation(_activeFs!);
        }
        catch (Exception ex) when (_activeFs is not SshExecRemoteFileSystem && (IsPermissionDenied(ex) || IsNotFound(ex)))
        {
            throw TranslateSftpException(ex, null);
        }
        catch (Exception ex) when (ShouldFallbackToExec(ex) && _activeFs is not SshExecRemoteFileSystem)
        {
            var reason = ClassifyDegradeReason(ex);
            _logger?.LogWarning(ex, "远程主机 {HostId} SFTP 操作失败 ({Reason})，触发运行时降级至 SSH Exec 引擎并重试", _hostId, reason);
            DegradeSftp(reason);
            _activeFs = new SshExecRemoteFileSystem(_sshClient, ownsClient: false, _logger);
            try
            {
                return await operation(_activeFs);
            }
            catch (Exception execEx)
            {
                _logger?.LogWarning(execEx, "远程主机 {HostId} SSH Exec 降级引擎执行失败", _hostId);
                throw new InvalidOperationException(
                    $"SFTP 引擎失败（{reason}），SSH Exec 降级引擎也失败: {execEx.Message}", execEx);
            }
        }
    }

    public Task<IReadOnlyList<RemoteFileEntry>> ListDirectoryAsync(string path, CancellationToken cancellationToken = default)
    {
        return ExecuteWithFallbackAsync(fs => fs.ListDirectoryAsync(path, cancellationToken), cancellationToken);
    }

    public Task<Stream> OpenReadStreamAsync(string path, CancellationToken cancellationToken = default)
    {
        return ExecuteWithFallbackAsync(fs => fs.OpenReadStreamAsync(path, cancellationToken), cancellationToken);
    }

    public Task WriteFileStreamAsync(string path, Stream content, CancellationToken cancellationToken = default)
    {
        return ExecuteWithFallbackAsync(async fs =>
        {
            await fs.WriteFileStreamAsync(path, content, cancellationToken);
            return true;
        }, cancellationToken);
    }

    public Task<string> ReadTextAsync(string path, CancellationToken cancellationToken = default)
    {
        return ExecuteWithFallbackAsync(fs => fs.ReadTextAsync(path, cancellationToken), cancellationToken);
    }

    public Task WriteTextAsync(string path, string content, CancellationToken cancellationToken = default)
    {
        return ExecuteWithFallbackAsync(async fs =>
        {
            await fs.WriteTextAsync(path, content, cancellationToken);
            return true;
        }, cancellationToken);
    }

    public Task CreateDirectoryAsync(string path, CancellationToken cancellationToken = default)
    {
        return ExecuteWithFallbackAsync(async fs =>
        {
            await fs.CreateDirectoryAsync(path, cancellationToken);
            return true;
        }, cancellationToken);
    }

    public Task DeleteAsync(string path, bool recursive, CancellationToken cancellationToken = default)
    {
        return ExecuteWithFallbackAsync(async fs =>
        {
            await fs.DeleteAsync(path, recursive, cancellationToken);
            return true;
        }, cancellationToken);
    }

    public Task RenameAsync(string sourcePath, string destinationPath, CancellationToken cancellationToken = default)
    {
        return ExecuteWithFallbackAsync(async fs =>
        {
            await fs.RenameAsync(sourcePath, destinationPath, cancellationToken);
            return true;
        }, cancellationToken);
    }

    public Task CopyAsync(string sourcePath, string destinationPath, CancellationToken cancellationToken = default)
    {
        return ExecuteWithFallbackAsync(async fs =>
        {
            await fs.CopyAsync(sourcePath, destinationPath, cancellationToken);
            return true;
        }, cancellationToken);
    }

    public Task ChangePermissionsAsync(string path, string mode, CancellationToken cancellationToken = default)
    {
        return ExecuteWithFallbackAsync(async fs =>
        {
            await fs.ChangePermissionsAsync(path, mode, cancellationToken);
            return true;
        }, cancellationToken);
    }

    public async ValueTask DisposeAsync()
    {
        if (_disposed) return;
        _disposed = true;

        if (_activeFs != null)
        {
            try { await _activeFs.DisposeAsync(); } catch { }
        }

        try
        {
            if (_sftpClient?.IsConnected == true) _sftpClient.Disconnect();
            _sftpClient?.Dispose();
        }
        catch { }

        try
        {
            if (_sshClient.IsConnected) _sshClient.Disconnect();
            _sshClient.Dispose();
        }
        catch { }
    }
}
