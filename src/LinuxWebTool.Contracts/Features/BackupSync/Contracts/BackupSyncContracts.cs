namespace LinuxWebTool.Contracts.Features.BackupSync.Contracts;

public enum TaskMode
{
    Sync = 1,     // 直接同步
    Backup = 2    // 增量版本备份
}

public enum SyncDirection
{
    OneWayMirror = 1,   // 单向镜像（目标跟随源端）
    OneWayAddOnly = 2   // 单向累加（源端删除时不删目标）
}

public enum DeleteHandling
{
    PermanentDelete = 1, // 立即永久删除
    MoveToTrash = 2      // 暂存到目标回收站
}

/// <summary>备份与同步任务 DTO</summary>
public sealed record BackupSyncTaskItem
{
    public Guid Id { get; init; }
    public string Name { get; init; } = string.Empty;
    public TaskMode Mode { get; init; } = TaskMode.Backup;
    public string SourcePath { get; init; } = string.Empty;
    public string TargetPath { get; init; } = string.Empty;
    public bool Enabled { get; init; } = true;

    // 调度配置（Quartz Cron）
    public string CronExpression { get; init; } = "0 0 2 * * ?";
    public string CronDescription { get; init; } = "每天 02:00";

    // 同步专属配置 (Mode == Sync)
    public SyncDirection SyncDirection { get; init; } = SyncDirection.OneWayMirror;
    public DeleteHandling DeleteHandling { get; init; } = DeleteHandling.MoveToTrash;
    public int TrashRetentionDays { get; init; } = 30;

    // 增量备份专属配置 (Mode == Backup)
    public int KeepLastCount { get; init; } = 5;      // 兜底保留最近 N 次
    public int KeepDays { get; init; } = 7;           // 保留最近 D 天
    public int KeepWeeks { get; init; } = 4;          // 保留最近 W 周
    public int KeepMonths { get; init; } = 12;        // 保留最近 M 月

    // 过滤排除规则（.gitignore 语法多行文本）
    public string ExcludeRules { get; init; } = string.Empty;

    /// <summary>是否启用源目录内嵌套 .gitignore 规则（默认关闭）。</summary>
    public bool IncludeTreeGitignores { get; init; }

    /// <summary>已弃用：旧版分号分隔模式列表，仅作向后兼容的只读派生视图。</summary>
    public List<string> ExcludePatterns { get; init; } = [];

    // 运行状态跟踪
    public DateTime? LastRunTime { get; init; }
    public string? LastRunStatus { get; init; }
    public string? LastRunMessage { get; init; }
    public DateTime? NextRunTime { get; init; }
    public int ConsecutiveFailures { get; init; } = 0;
    public string? AutoPausedReason { get; init; }
    public DateTime CreateTime { get; init; }
    public DateTime UpdateTime { get; init; }
}

/// <summary>创建或更新备份/同步任务请求</summary>
public sealed record SaveBackupSyncTaskRequest
{
    public string Name { get; init; } = string.Empty;
    public TaskMode Mode { get; init; } = TaskMode.Backup;
    public string SourcePath { get; init; } = string.Empty;
    public string TargetPath { get; init; } = string.Empty;
    public bool Enabled { get; init; } = true;
    public string CronExpression { get; init; } = "0 0 2 * * ?";
    public SyncDirection SyncDirection { get; init; } = SyncDirection.OneWayMirror;
    public DeleteHandling DeleteHandling { get; init; } = DeleteHandling.MoveToTrash;
    public int TrashRetentionDays { get; init; } = 30;
    public int KeepLastCount { get; init; } = 5;
    public int KeepDays { get; init; } = 7;
    public int KeepWeeks { get; init; } = 4;
    public int KeepMonths { get; init; } = 12;
    /// <summary>.gitignore 语法排除规则文本（首选）。</summary>
    public string? ExcludeRules { get; init; }
    /// <summary>已弃用：旧版模式列表；当 ExcludeRules 为空时按旧规则转换后保存。</summary>
    public List<string>? ExcludePatterns { get; init; }
    /// <summary>是否读取源目录树内 .gitignore（可选，默认关闭）。</summary>
    public bool? IncludeTreeGitignores { get; init; }
}

/// <summary>快照元数据记录</summary>
public sealed record BackupSnapshotItem
{
    public string SnapshotId { get; init; } = string.Empty; // 目录名 如 20261011_020000
    public Guid TaskId { get; init; }
    public DateTime CreatedAt { get; init; }
    public long TotalFiles { get; init; }
    public long TotalSizeBytes { get; init; }
    public string SnapshotPath { get; init; } = string.Empty;
    public string Tag { get; init; } = string.Empty; // Daily / Weekly / Monthly / Manual / Latest
    public bool IsPinned { get; init; } = false;    // 是否已锁定保护（防止批量清理误删）
    public string? Note { get; init; }              // 用户自定义快照备注
}

/// <summary>快照目录树节点（用于快照内容在线浏览）</summary>
public sealed record SnapshotFileNode
{
    public string Name { get; init; } = string.Empty;
    public string RelativePath { get; init; } = string.Empty;
    public bool IsDirectory { get; init; }
    public long SizeBytes { get; init; }
    public DateTime LastModified { get; init; }
    public List<SnapshotFileNode>? Children { get; init; }
}

/// <summary>批量删除快照请求</summary>
public sealed record BatchDeleteSnapshotsRequest
{
    public Guid TaskId { get; init; }
    public List<string> SnapshotIds { get; init; } = []; // 手动勾选的 SnapshotId 列表
    public DateTime? OlderThan { get; init; }             // 可选：早于此时间的快照
    public int? KeepLatestCount { get; init; }            // 可选：仅保留最新 N 个
    public bool SkipPinned { get; init; } = true;         // 是否自动跳过已锁定快照（默认强安全保护）
}

/// <summary>批量删除快照执行与演练结果</summary>
public sealed record BatchDeleteSnapshotsResult
{
    public int TotalTargeted { get; init; }               // 命中的目标快照总数
    public int DeletedCount { get; init; }                // 实际删除/预演删除的快照数
    public int SkippedPinnedCount { get; init; }          // 因锁定而被保护跳过的快照数
    public long EstimatedReclaimedBytes { get; init; }    // 预估释放的磁盘空间字节数
    public List<string> AffectedSnapshotIds { get; init; } = [];
}

/// <summary>锁定/解锁快照请求</summary>
public sealed record TogglePinSnapshotRequest
{
    public bool Pinned { get; init; }
    public string? Note { get; init; }
}

/// <summary>还原快照请求</summary>
public sealed record RestoreSnapshotRequest
{
    public string? TargetRestorePath { get; init; }       // 为空则还原覆盖到源目录
    public bool CleanTargetBeforeRestore { get; init; }   // 还原前是否清空目标目录
}

/// <summary>还原快照结果</summary>
public sealed record RestoreSnapshotResult
{
    public int RestoredFilesCount { get; init; }
    public long RestoredBytes { get; init; }
    public string TargetDirectory { get; init; } = string.Empty;
    public long DurationMs { get; init; }
}

/// <summary>保留修剪预演结果</summary>
public sealed record PrunePreviewResult
{
    public List<BackupSnapshotItem> KeptSnapshots { get; init; } = [];
    public List<BackupSnapshotItem> PrunedSnapshots { get; init; } = [];
    public long ReclaimableSizeBytes { get; init; }
}

/// <summary>Cron 预演计算请求</summary>
public sealed record CronPreviewRequest
{
    public string CronExpression { get; init; } = string.Empty;
    public int Count { get; init; } = 5;
}

/// <summary>Cron 预演计算响应</summary>
public sealed record CronPreviewResponse
{
    public string NormalizedCron { get; init; } = string.Empty;
    public List<DateTime> NextRunTimes { get; init; } = [];
    public bool IsValid { get; init; }
    public string? ErrorMessage { get; init; }
}

/// <summary>任务即时运行结果响应</summary>
public sealed record TaskRunResultResponse
{
    public bool Success { get; init; }
    public string Message { get; init; } = string.Empty;
    public long DurationMs { get; init; }
    public long ProcessedFiles { get; init; }
    public long ProcessedBytes { get; init; }
}

/// <summary>备份与同步执行记录 DTO</summary>
public sealed record BackupSyncRecordItem
{
    public Guid Id { get; init; }
    public Guid TaskId { get; init; }
    public string TaskName { get; init; } = string.Empty;
    public TaskMode Mode { get; init; } = TaskMode.Backup;
    public int TriggerType { get; init; } = 1; // 1 = 手动, 2 = 定时调度
    public string Status { get; init; } = string.Empty; // Running, Success, Failed, AutoPaused, Interrupted
    public DateTime StartTime { get; init; }
    public DateTime? EndTime { get; init; }
    public long DurationMs { get; init; }
    public long ProcessedFiles { get; init; }
    public long ProcessedBytes { get; init; }
    public long AddedFiles { get; init; }
    public long UpdatedFiles { get; init; }
    public long DeletedFiles { get; init; }
    public long SkippedFiles { get; init; }
    public string? Summary { get; init; }
    public string? ErrorMessage { get; init; }
    public string? ClientIp { get; init; }
}

/// <summary>执行记录查询条件</summary>
public sealed record BackupSyncRecordQuery
{
    public Guid? TaskId { get; init; }
    public string? Status { get; init; }
    public int? Page { get; init; } = 1;
    public int? PageSize { get; init; } = 20;
}

/// <summary>清空或修剪执行记录请求</summary>
public sealed record ClearBackupSyncRecordsRequest
{
    public Guid? TaskId { get; init; }
    public int? OlderThanDays { get; init; }
    public int? KeepLatestCount { get; init; }
}

/// <summary>探测排除规则请求</summary>
public sealed record ProbeExcludesRequest
{
    public string Path { get; init; } = string.Empty;
}

/// <summary>排除规则推荐项</summary>
public sealed record ExcludeRecommendationItem
{
    public string Pattern { get; init; } = string.Empty;
    public string Category { get; init; } = string.Empty;
    public string Reason { get; init; } = string.Empty;
    public List<string> MatchedPaths { get; init; } = [];
    public bool IsRecommended { get; init; } = true;
    public string ImpactLevel { get; init; } = "High"; // High | Medium | Low
}

/// <summary>常用排除规则预设模板</summary>
public sealed record ExcludePresetTemplate
{
    public string Name { get; init; } = string.Empty;
    public string Description { get; init; } = string.Empty;
    public List<string> Patterns { get; init; } = [];
}

/// <summary>探测排除规则响应</summary>
public sealed record ProbeExcludesResponse
{
    public bool Success { get; init; }
    public string Message { get; init; } = string.Empty;
    public string ScannedPath { get; init; } = string.Empty;
    public List<string> DetectedTechStacks { get; init; } = [];
    public List<ExcludeRecommendationItem> Recommendations { get; init; } = [];
    public List<ExcludePresetTemplate> PresetTemplates { get; init; } = [];
}

/// <summary>排除规则导入预演请求（支持 .gitignore / GoodSync .tix / LWT JSON）。</summary>
public sealed record ExcludeRuleImportPreviewRequest
{
    public string Content { get; init; } = string.Empty;
    public string Format { get; init; } = "auto"; // auto | gitignore | tix | json
    public string? JobName { get; init; }         // .tix 多任务时指定任务名
}

public sealed record ExcludeImportJobSummary
{
    public string Name { get; init; } = string.Empty;
    public int IncludedCount { get; init; }
    public int ExcludedCount { get; init; }
    public int RuleCount { get; init; }
}

public sealed record ExcludeRuleImportPreviewResponse
{
    public bool Success { get; init; }
    public string Message { get; init; } = string.Empty;
    public string SourceFormat { get; init; } = string.Empty;
    public string SelectedJob { get; init; } = string.Empty;
    public string NormalizedRules { get; init; } = string.Empty;
    public int RuleCount { get; init; }
    public List<string> Warnings { get; init; } = [];
    public List<ExcludeImportJobSummary> Jobs { get; init; } = [];
}

/// <summary>将排除规则直接应用到指定已保存任务。</summary>
public sealed record ApplyTaskExcludeImportRequest
{
    public string Content { get; init; } = string.Empty;
    public string Format { get; init; } = "auto";
    public string? JobName { get; init; }
    public bool? IncludeTreeGitignores { get; init; }
}

public sealed record ApplyTaskExcludeImportResponse
{
    public bool Success { get; init; }
    public string Message { get; init; } = string.Empty;
    public string ExcludeRules { get; init; } = string.Empty;
    public int RuleCount { get; init; }
    public List<string> Warnings { get; init; } = [];
}

/// <summary>导出规则请求（gitignore | tix | json）。</summary>
public sealed record ExportExcludeRulesRequest
{
    public string Rules { get; init; } = string.Empty;
    public string Format { get; init; } = "gitignore";
    public string? JobName { get; init; }
}

public sealed record ExportExcludeRulesResponse
{
    public bool Success { get; init; }
    public string Message { get; init; } = string.Empty;
    public string Format { get; init; } = string.Empty;
    public string Filename { get; init; } = string.Empty;
    public string Content { get; init; } = string.Empty;
    public List<string> Warnings { get; init; } = [];
}

/// <summary>LWT JSON 导出文档结构。</summary>
public sealed record ExcludeRulesExportDocument
{
    public int Version { get; init; } = 1;
    public string Format { get; init; } = "lwt-exclude-rules";
    public string Syntax { get; init; } = "gitignore";
    public string Rules { get; init; } = string.Empty;
}

/// <summary>测试相对路径命中哪条规则（调试工具）。</summary>
public sealed record TestExcludeRuleRequest
{
    public string Rules { get; init; } = string.Empty;
    public string Path { get; init; } = string.Empty;
    public bool IsDirectory { get; init; }
    public string? SourcePath { get; init; }
    public bool IncludeTreeGitignores { get; init; }
}

public sealed record TestExcludeRuleResponse
{
    public bool Success { get; init; }
    public string Message { get; init; } = string.Empty;
    public bool IsExcluded { get; init; }
    public string? MatchedRule { get; init; }
    public int MatchedLine { get; init; }
    public string Source { get; init; } = "user"; // user | tree
}
