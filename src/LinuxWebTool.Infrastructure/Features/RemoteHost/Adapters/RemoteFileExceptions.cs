namespace LinuxWebTool.Infrastructure.Features.RemoteHost.Adapters;

/// <summary>远程文件路径权限不足（不得误判为 SFTP 协议故障或触发降级）。</summary>
public sealed class RemoteFilePermissionDeniedException : UnauthorizedAccessException
{
    public RemoteFilePermissionDeniedException(string message, Exception? innerException = null)
        : base(message, innerException)
    {
    }
}
