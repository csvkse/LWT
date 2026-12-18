namespace LinuxWebTool.Contracts.Features.SelfUpdate.Contracts;

/// <summary>活跃任务探针：聚合 PTY、转码、备份同步、定时作业与 HTTP 请求。</summary>
public interface IActiveWorkloadService
{
    Task<ActiveWorkloadSnapshot> GetSnapshotAsync(CancellationToken cancellationToken = default);
}

/// <summary>轻量活动 HTTP 请求计数追踪器。</summary>
public interface IActiveRequestTracker
{
    int ActiveCount { get; }

    void Enter();

    void Exit();

    IDisposable Track();
}

/// <summary>无损热更新引擎契约。</summary>
public interface ISelfUpdateService
{
    Task<SelfUpdateStatusResponse> GetStatusAsync(CancellationToken cancellationToken = default);

    Task<ReleaseCheckResponse> CheckReleaseAsync(ReleaseCheckRequest request, CancellationToken cancellationToken = default);

    Task<StageUpdateResponse> StageReleaseAsync(StageReleaseRequest request, CancellationToken cancellationToken = default);

    Task<StageUpdateResponse> StageLocalAsync(StageLocalRequest request, CancellationToken cancellationToken = default);

    Task<ActivateUpdateResponse> ActivateAsync(ActivateUpdateRequest request, CancellationToken cancellationToken = default);

    Task<MessageResponse> CancelPendingAsync(CancelPendingRequest request, CancellationToken cancellationToken = default);

    Task<RollbackUpdateResponse> RollbackAsync(RollbackUpdateRequest request, CancellationToken cancellationToken = default);

    Task<IReadOnlyList<RuntimeSlotInfo>> GetSlotsAsync(CancellationToken cancellationToken = default);

    Task<BundleExportDescriptor> ExportBundleAsync(Stream destination, string? sourceRootOverride = null, CancellationToken cancellationToken = default);

    Task<BundleUploadStageResult> StageBundleUploadAsync(
        Stream uploadStream,
        string? expectedSha256,
        bool autoActivate,
        string? updatePolicy,
        bool detachPlugins,
        CancellationToken cancellationToken = default);

    Task<RestartResponse> RestartAsync(RestartRequest? request, CancellationToken cancellationToken = default);
}
