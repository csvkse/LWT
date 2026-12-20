using System;
using System.Collections.Generic;
namespace LinuxWebTool.WebHost.Shared.Routes;

public record MessageResponse(string message);
public record IdResponse(Guid Id);
public record ScheduleStatusResponse(bool Enabled, DateTime? NextRunTime);
public record PagedResponse<T>(IEnumerable<T> items, int total);
public record ImportResponse(int imported, int skipped, List<string> messages);
public record RuleStatusResponse(bool Enabled, Guid Id);
public record UserInfoResponse(string userName);
public record FileContentResponse(string path, string name, long size, string content, bool Truncated = false, long TotalBytes = 0, long Offset = 0, bool IsBinary = false, string Mode = "text", string Encoding = "utf-8", long NextOffset = 0);
public record LogContentResponse(string name, int tail, string content);
public record ChangeCredentialResponse(string message, bool requireRelogin);
public record CommandItemResponse(Guid Id, string Name, string CommandText, int ScriptType, string? Description, Guid? GroupId, string? GroupName, bool IsPinned, int SortOrder, int? TimeoutSeconds, DateTime? LastExecTime, DateTime CreateTime, DateTime UpdateTime, string? DefaultTargetHostId = null, string ExecutionTarget = "container");
public record GroupItemResponse(Guid Id, string Name, int SortOrder, DateTime CreateTime, int UsageCount);
public record ReadFileErrorResponse(string message, bool tooLarge, bool binary);
public record CreateFileResponse(string message, string path);
public record RenameFileResponse(string message, string path);
public record DeleteFileErrorResponse(string message, bool needRecursive);
public record UploadFileResponse(string message, string path);
public record TranscodeJobBrief(Guid Id, string SourcePath, string? OutputPath, string? PresetName, int OutputMode, int Trigger, Guid? WatchRuleId, int Status, double Progress, string? SpeedText, long? DurationMs, string? ErrorOutput, long? SourceSizeBytes, long? OutputSizeBytes, DateTime QueueTime, DateTime? StartTime, DateTime? EndTime, bool UseHardwareAccel, string? HardwareBackend, bool UsedHardwareAccel, string? CommandLine, string? FallbackReason, string? FallbackFromCommand, bool IsFullCommand);


public record GroupBrief(Guid Id, string Name, int SortOrder, DateTime CreateTime, int UsageCount);
public record SmbMountItemResponse(
    Guid Id,
    string Name,
    string Server,
    string LocalPath,
    string? Username,
    string? Domain,
    string? Options,
    bool AutoMount,
    bool Enabled,
    string? Description,
    bool HasPassword,
    int Status,
    string StatusText,
    DateTime CreateTime,
    DateTime UpdateTime,
    MountHealthSnapshot? Health = null,
    bool AutoMountOnStartup = false, bool AutoRecover = false, bool UserPaused = false);
public record WebDavMountItemResponse(
    Guid Id, string Name, string Url, string LocalPath, string? Username,
    bool AutoMount, bool Enabled, string? Description, bool HasPassword,
    int Status, string StatusText, DateTime CreateTime, DateTime UpdateTime,
    MountHealthSnapshot? Health = null,
    bool AutoMountOnStartup = false, bool AutoRecover = false, bool UserPaused = false, string? Options = null);
public record RcloneMountItemResponse(
    Guid Id, string Name, string Kind, string LocalPath, string RemotePath,
    string? Host, int Port, string? Username, string? KeyFile, string? HostKey,
    string? Endpoint, string? Bucket, string? Region, string? AccessKeyId,
    bool HasPassword, bool HasSecretAccessKey, bool AutoMount, bool Enabled,
    string? Description, int Status, string StatusText, DateTime CreateTime,
    DateTime UpdateTime, MountHealthSnapshot? Health = null,
    bool HasPrivateKey = false,
    bool AutoMountOnStartup = false, bool AutoRecover = false, bool UserPaused = false, string? Options = null);

public sealed record HealthResponse(
    string Status,
    string Version,
    string Framework,
    string Os,
    string Architecture,
    long UptimeSeconds,
    bool Database);
public record SmbSupportResponse(bool Supported, string Message);
public record ResourceHistoryResponse(IEnumerable<StatusSnapshotPoint> System, IEnumerable<DiskSnapshotPoint> Disks, IEnumerable<NetSnapshotPoint> Networks, IEnumerable<ProcessSnapshotPoint> Processes);
public record PresetItemResponse(Guid Id, string Name, string Container, string? VideoCodec, int? VideoQuality, string? AudioCodec, string? AudioBitrate, string? ExtraArgs, string? Description, bool IsBuiltin, DateTime CreateTime);
public record WatchRuleItemResponse(Guid Id, string Name, string WatchPath, string? FilePatterns, Guid? PresetId, int OutputMode, bool Recursive, int Mode, int PollSeconds, bool Enabled, bool UseHardwareAccel, string? HardwareBackend, DateTime? LastScanTime);
public record FileEntryResponse(string Name, string Path, bool IsDirectory, long Size, DateTime Modified, string Extension, bool IsTextual, bool IsSymlink = false, bool? HasSubdirs = null);
public record FileListResponse(string Path, string? Parent, string Name, bool IsRoot, List<FileEntryResponse> Entries, bool IsVirtualRoot = false, string Target = "container", bool IsReadOnly = false);
public record ScheduleItemResponse(Guid Id, string Name, Guid CommandId, string CommandName, string CommandText, int ScriptType, string CronExpression, bool Enabled, Guid? GroupId, string? GroupName, bool IsPinned, int SortOrder, int? TimeoutSeconds, string? Arguments, DateTime? LastRunTime, DateTime? NextRunTime, DateTime CreateTime, DateTime UpdateTime, int TargetHostMode = 0, string? TargetHostId = null, string? TargetHostIds = null, int FailurePolicy = 0, int TargetBizType = 0, string? WorkflowId = null, string ExecutionTarget = "container", string? PluginConfigJson = null, int MaxRetries = 0, bool NotifyOnFailure = false, int MisfirePolicy = 0);
public record LogFileItemResponse(string Name, long LengthBytes, DateTime LastWriteTime);

public record EnqueueResponse(string message, int count, Guid? jobId = null);
public record EpubChapterSummary(int index, string title, string href);
public record EpubMetaResponse(string title, string author, List<EpubChapterSummary> chapters);
public record EpubChapterResponse(int index, string title, int totalChapters, string html);
public record ArchiveEntryItem(string path, bool isDirectory, long size, long compressedSize, DateTimeOffset? modifiedAt);
public record ArchiveListResponse(string format, int totalEntries, bool truncated, List<ArchiveEntryItem> entries);
public record ArchiveEntryResponse(string entryPath, long size, bool isBinary, bool truncated, string content);
