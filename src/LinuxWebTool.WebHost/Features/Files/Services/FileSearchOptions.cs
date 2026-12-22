namespace LinuxWebTool.WebHost.Features.Files.Services;

/// <summary>文件搜索索引资源与安全配额配置（低占用优先，默认关闭 FTS5）。</summary>
public sealed class FileSearchOptions
{
    public const string SectionName = "FileSearch";

    public bool EnableFts5 { get; set; }
    public int MaxIndexEntries { get; set; } = 1_000_000;
    public int MaxDepth { get; set; } = 64;
    public int BatchSize { get; set; } = 2000;
    public int BatchDelayMs { get; set; } = 2;
    public int MaxQueryConnections { get; set; } = 2;
    public int SqliteCacheKiB { get; set; } = 2048;
    public int DefaultLimit { get; set; } = 100;
    public int MaxLimit { get; set; } = 500;
    public int QueryTimeoutMs { get; set; } = 2000;
    public int LiveMaxEntries { get; set; } = 20_000;
    public int LiveMaxDepth { get; set; } = 12;
    public int LiveTimeoutMs { get; set; } = 800;
    public int LiveConcurrency { get; set; } = 2;
    public int BuildMaxSeconds { get; set; } = 900;
    public long MinFreeBytes { get; set; } = 32L * 1024 * 1024;
    public bool SkipNoiseDirectories { get; set; } = true;
    public int CacheTtlSeconds { get; set; } = 5;
    public int CacheMaxEntries { get; set; } = 128;
    public int IncrementalDebounceMs { get; set; } = 600;
    public string[] SensitiveDirectories { get; set; } = [".ssh", ".gnupg"];
    public string[] NoiseDirectories { get; set; } = [".git", "node_modules"];
}
