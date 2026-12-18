namespace LinuxWebTool.WebHost.Features.Files.Routes;

/// <summary>复制/移动请求（单文件、目录递归或多选批量）。</summary>
public sealed record FileTransferRequest
{
    public required string[] SourcePaths { get; init; }
    public required string DestinationDirectory { get; init; }
    public string Target { get; init; } = "container";
    public string ConflictPolicy { get; init; } = "error";
}

/// <summary>创建软链接/硬链接请求。</summary>
public sealed record FileLinkRequest
{
    public required string SourcePath { get; init; }
    public required string DestinationPath { get; init; }
    public string Target { get; init; } = "container";
    public string LinkKind { get; init; } = "symbolic";
}

/// <summary>解压请求：DestinationDirectory 为空表示压缩包所在目录，CreateSubfolder 为真时按压缩包名建子目录。</summary>
public sealed record ArchiveExtractRequest
{
    public required string ArchivePath { get; init; }
    public string? DestinationDirectory { get; init; }
    public bool CreateSubfolder { get; init; }
    public string Target { get; init; } = "container";
    public string ConflictPolicy { get; init; } = "error";
    public string[]? EntryPaths { get; init; }
}

/// <summary>压缩请求：支持单文件、目录递归或多选，格式 zip / tar / tar.gz。</summary>
public sealed record ArchiveCompressRequest
{
    public required string[] SourcePaths { get; init; }
    public string? DestinationPath { get; init; }
    public string Format { get; init; } = "zip";
    public string Target { get; init; } = "container";
    public string? CompressionLevel { get; init; }
    public bool IncludeSymlinks { get; init; }
}

/// <summary>文件操作整体响应。</summary>
public sealed record FileOperationResponse(
    bool Ok,
    string Message,
    List<FileOperationResult> Results,
    string? Code = null,
    List<string>? Conflicts = null);

/// <summary>单条文件操作结果。</summary>
public sealed record FileOperationResult(string Source, string Destination, string Status);
