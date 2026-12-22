namespace LinuxWebTool.WebHost.Features.Files.Routes;

/// <summary>文件名/路径搜索与按需索引的请求/响应契约（AOT 源生成序列化）。</summary>
public sealed record FileSearchIndexInfo(
    string State,
    long Generation,
    DateTime? BuiltAtUtc,
    long IndexedEntries,
    string Coverage,
    string? Message,
    long ScannedEntries = 0,
    long ExcludedEntries = 0,
    int? ProgressPercent = null,
    bool FtsEnabled = false);

public sealed record FileSearchResponse(
    string Target,
    string Root,
    string Query,
    string Mode,
    List<FileEntryResponse> Entries,
    int Total,
    bool Truncated,
    string? NextCursor,
    long TookMs,
    FileSearchIndexInfo Index,
    string Source,
    bool TimedOut = false,
    bool Partial = false);

public sealed record FileIndexEnsureRequest
{
    public string Path { get; init; } = "/";
    public string Target { get; init; } = "container";
    public bool Force { get; init; }
    public bool IncludeHidden { get; init; } = true;
    public bool AllowRoot { get; init; }
}

public sealed record FileIndexEnsureResponse(
    string Target,
    string Root,
    string State,
    long Generation,
    long IndexedEntries,
    string? Message,
    bool Accepted);

public sealed record FileIndexStatusResponse(string Target, string Root, FileSearchIndexInfo Index);
