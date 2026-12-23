using System.Text.Json.Serialization;

namespace LinuxWebTool.Contracts.Features.RemoteHost.Contracts;

/// <summary>远程文件项元数据</summary>
public sealed record RemoteFileEntry(
    [property: JsonPropertyName("name")] string Name,
    [property: JsonPropertyName("path")] string Path,
    [property: JsonPropertyName("size")] long Size,
    [property: JsonPropertyName("isDirectory")] bool IsDirectory,
    [property: JsonPropertyName("lastModified")] DateTimeOffset? LastModified,
    [property: JsonPropertyName("permissions")] string? Permissions);

/// <summary>远程文件系统引擎诊断（引擎类型、SFTP 降级状态与警告）</summary>
public sealed record RemoteFileSystemDiagnostics(
    [property: JsonPropertyName("engine")] string Engine,
    [property: JsonPropertyName("degraded")] bool Degraded,
    [property: JsonPropertyName("degradedReason")] string? DegradedReason,
    [property: JsonPropertyName("warnings")] IReadOnlyList<string> Warnings)
{
    public static readonly RemoteFileSystemDiagnostics Default = new("sftp", false, null, Array.Empty<string>());
}

/// <summary>远程文件列表响应契约</summary>
public sealed record RemoteFileListResponse(
    [property: JsonPropertyName("currentPath")] string CurrentPath,
    [property: JsonPropertyName("entries")] IReadOnlyList<RemoteFileEntry> Entries,
    [property: JsonPropertyName("engine")] string Engine = "sftp",
    [property: JsonPropertyName("degraded")] bool Degraded = false,
    [property: JsonPropertyName("degradedReason")] string? DegradedReason = null,
    [property: JsonPropertyName("warnings")] IReadOnlyList<string>? Warnings = null,
    [property: JsonPropertyName("workingDirectory")] string? WorkingDirectory = null);

/// <summary>远程文件结构化错误响应（保留 message 兼容旧前端）</summary>
public sealed record RemoteFileErrorResponse(
    [property: JsonPropertyName("message")] string Message,
    [property: JsonPropertyName("errorCode")] string ErrorCode,
    [property: JsonPropertyName("detail")] string? Detail = null,
    [property: JsonPropertyName("retryable")] bool Retryable = false,
    [property: JsonPropertyName("workingDirectory")] string? WorkingDirectory = null);

/// <summary>远程文本文件内容响应契约</summary>
public sealed record RemoteFileContentResponse(
    [property: JsonPropertyName("path")] string Path,
    [property: JsonPropertyName("content")] string Content,
    [property: JsonPropertyName("size")] long Size);

/// <summary>保存远程文本文件内容请求契约</summary>
public sealed record SaveRemoteFileContentRequest(
    [property: JsonPropertyName("path")] string Path,
    [property: JsonPropertyName("content")] string Content);

/// <summary>远程文件目录管理动作请求契约</summary>
public sealed record RemoteFileActionRequest(
    [property: JsonPropertyName("action")] string Action, // "mkdir", "delete", "rename"
    [property: JsonPropertyName("path")] string Path,
    [property: JsonPropertyName("destination")] string? Destination = null,
    [property: JsonPropertyName("recursive")] bool Recursive = false,
    [property: JsonPropertyName("mode")] string? Mode = null);

/// <summary>远程文件系统抽象契约</summary>
public interface IRemoteFileSystem : IAsyncDisposable
{
    string WorkingDirectory => "/";

    /// <summary>当前文件引擎诊断信息（用于前端透出降级/警告原因）。</summary>
    RemoteFileSystemDiagnostics Diagnostics => RemoteFileSystemDiagnostics.Default;

    Task<IReadOnlyList<RemoteFileEntry>> ListDirectoryAsync(string path, CancellationToken cancellationToken = default);
    Task<Stream> OpenReadStreamAsync(string path, CancellationToken cancellationToken = default);
    Task WriteFileStreamAsync(string path, Stream content, CancellationToken cancellationToken = default);
    Task<string> ReadTextAsync(string path, CancellationToken cancellationToken = default);
    Task WriteTextAsync(string path, string content, CancellationToken cancellationToken = default);
    Task CreateDirectoryAsync(string path, CancellationToken cancellationToken = default);
    Task DeleteAsync(string path, bool recursive, CancellationToken cancellationToken = default);
    Task RenameAsync(string sourcePath, string destinationPath, CancellationToken cancellationToken = default);
    Task CopyAsync(string sourcePath, string destinationPath, CancellationToken cancellationToken = default);

    /// <summary>修改权限（mode 为 3-4 位八进制字符串，如 644 / 0755）。</summary>
    Task ChangePermissionsAsync(string path, string mode, CancellationToken cancellationToken = default)
        => throw new NotSupportedException("当前文件系统不支持修改权限");
}
