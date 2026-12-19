namespace LinuxWebTool.WebHost.Features.Files.Routes;

public sealed record FilePropertiesResponse(
    string Name,
    string Path,
    string Parent,
    string EntryType,
    bool IsDirectory,
    bool IsSymlink,
    string Extension,
    string MimeType,
    long SizeBytes,
    long? DiskBytes,
    DateTime ModifiedUtc,
    DateTime? AccessedUtc,
    DateTime? ChangedUtc,
    DateTime? CreatedUtc,
    string? ModeSymbolic,
    string? ModeOctal,
    uint? Uid,
    uint? Gid,
    string? UserName,
    string? GroupName,
    ulong? Inode,
    uint? HardLinks,
    uint? DevMajor,
    uint? DevMinor,
    string? LinkTarget,
    string? ResolvedTarget,
    bool? LinkTargetExists,
    bool IsReadOnly,
    bool HasExtendedStats,
    string Target);

public sealed record FileCalcSizeRequest(
    string Path,
    string Target = "container",
    bool FollowSymlinks = false,
    bool SameFileSystem = true);

public sealed record FileCalcSizeResponse(
    string Path,
    long TotalBytes,
    long DiskBytes,
    long FileCount,
    long DirCount,
    long SymlinkCount,
    bool Truncated,
    string? TruncatedReason,
    long ElapsedMs);

public sealed record FileChecksumRequest(
    string Path,
    string Algorithm = "sha256",
    string Target = "container");

public sealed record FileChecksumResponse(
    string Path,
    string Algorithm,
    string Hash,
    long SizeBytes,
    long ElapsedMs);

public sealed record FilePermissionsRequest(
    string Path,
    string Target = "container",
    string? ModeOctal = null,
    string? Owner = null,
    string? Group = null,
    bool Recursive = false);

public sealed record FilePermissionsResponse(
    bool Ok,
    string Path,
    string? ModeSymbolic,
    string? ModeOctal,
    uint? Uid,
    uint? Gid,
    string? UserName,
    string? GroupName,
    int UpdatedCount,
    bool Truncated,
    string? Message = null);
