namespace LinuxWebTool.Infrastructure.Features.Transcode.Adapters;

/// <summary>
/// 远程转码源票据提供者：
/// SourceUrl 绑定单文件下载路径的短时 windowed 资源票据，AuthToken 仅用于 Worker 请求头，禁止写入日志或 URL。
/// </summary>
public sealed record RemoteTranscodeSource(
    string SourceUrl,
    string WorkerBaseUrl,
    string AuthToken,
    DateTimeOffset ExpiresAtUtc);

/// <summary>为离线转码队列提供可读的远程 Worker 源描述（未配置远程转码或文件不可用时返回 null）。</summary>
public interface IRemoteTranscodeSourceProvider
{
    Task<RemoteTranscodeSource?> CreateRemoteSourceAsync(
        string physicalPath,
        int ttlSeconds = 600,
        CancellationToken ct = default);
}
