namespace LinuxWebTool.Contracts.Features.Plugins.Contracts;

public interface IPluginManager
{
    ValueTask<IReadOnlyList<PluginInstanceDto>> GetAllAsync(PluginProfile? profileFilter = null, CancellationToken ct = default);
    ValueTask<PluginInstanceDto?> GetByIdAsync(string id, CancellationToken ct = default);
    ValueTask<bool> StartAsync(string id, CancellationToken ct = default);
    ValueTask<(bool Success, string? ErrorMessage)> StartWithResultAsync(string id, CancellationToken ct = default);
    ValueTask<bool> StopAsync(string id, CancellationToken ct = default);
    ValueTask<bool> StopAsync(string id, bool isManual, CancellationToken ct = default);
    ValueTask<bool> RestartAsync(string id, CancellationToken ct = default);
    ValueTask<bool> DeleteAsync(string id, CancellationToken ct = default);
    ValueTask<PluginInstanceDto> CreateOrUpdateAsync(PluginCreateOrUpdateRequest request, CancellationToken ct = default);
    ValueTask<IReadOnlyList<string>> GetLogsAsync(string id, int limit = 200, CancellationToken ct = default);
    ValueTask<PluginSqliteInfo> GetSqliteInfoAsync(string id, CancellationToken ct = default);
    ValueTask<IReadOnlyList<PluginKvItem>> GetKvListAsync(string id, CancellationToken ct = default);
    ValueTask<PluginKvItem?> GetKvAsync(string id, string key, CancellationToken ct = default);
    ValueTask<bool> SetKvAsync(string id, PluginKvItem item, CancellationToken ct = default);
    ValueTask<bool> DeleteKvAsync(string id, string key, CancellationToken ct = default);
    ValueTask<PluginRepoScanResult> ScanRepoAsync(string repoUrl, CancellationToken ct = default);
    ValueTask<PluginBatchImportResult> ApplyRepoModulesAsync(PluginRepoApplyRequest request, CancellationToken ct = default);
    ValueTask<PluginInstanceDto> ImportZipAsync(Stream zipStream, CancellationToken ct = default);
    ValueTask<bool> SetEnabledAsync(string id, bool enabled, CancellationToken ct = default);
    ValueTask<bool> SetAutoStartAsync(string id, bool autoStart, CancellationToken ct = default);
    ValueTask<PluginSourceMetadata?> GetSourceMetadataAsync(string id, CancellationToken ct = default);
    ValueTask<PluginCodeDto> GetCodeAsync(string id, string? filePath = null, CancellationToken ct = default);
    ValueTask<bool> SaveCodeAsync(string id, PluginCodeSaveRequest request, CancellationToken ct = default);
    ValueTask<PluginDebugRunResultDto> DebugRunAsync(string id, PluginDebugRunRequest request, CancellationToken ct = default);
    ValueTask<bool> UploadFileAsync(string id, string relativePath, Stream fileStream, CancellationToken ct = default);
    ValueTask<(Stream Stream, string ContentType, string FileName)> DownloadFileAsync(string id, string relativePath, CancellationToken ct = default);
    ValueTask<bool> DeleteFileAsync(string id, string relativePath, CancellationToken ct = default);
    string? ResolvePluginAssetPath(string id, string? relativePath);
    ValueTask<PluginPortCheckResult> CheckPortAsync(string id, int port, CancellationToken ct = default);
    ValueTask<PluginPortSwitchResult> SwitchPortAsync(string id, int newPort, bool restartIfRunning = true, CancellationToken ct = default);
    ValueTask<PluginActionResult> ExecuteActionAsync(PluginActionRequest request, CancellationToken ct = default);
    ValueTask<IReadOnlyList<string>> ListRevisionsAsync(string id, CancellationToken ct = default);
    ValueTask<bool> SwitchRevisionAliasAsync(string id, string alias, string revisionName, CancellationToken ct = default);
    ValueTask<IReadOnlyList<ServiceDescriptorDto>> DiscoverServicesAsync(CancellationToken ct = default);
    ValueTask<PluginInvokeResponse> InvokeServiceAsync(PluginInvokeRequest request, CancellationToken ct = default);

    /// <summary>以已认证的插件调用方身份执行透明互调（受目标清单 security.allowedCallers 约束）。</summary>
    ValueTask<PluginInvokeResponse> InvokeServiceForCallerAsync(PluginInvokeRequest request, string callerPluginId, CancellationToken ct = default);

    /// <summary>用插件内部密钥恒定时间比对运行中常驻插件密钥表，解析真实调用方插件 ID；无效返回 null。</summary>
    string? ResolveCallerPluginId(string? internalSecret);
    ValueTask<PluginBuildResult> BuildPluginAsync(string id, CancellationToken ct = default);
    ValueTask<PluginConfigDocumentDto?> GetPluginConfigAsync(string id, CancellationToken ct = default);
    ValueTask<PluginConfigUpdateResponse> SavePluginConfigAsync(string id, PluginConfigUpdateRequest request, CancellationToken ct = default);

    /// <summary>列出平台级共享环境配置集（只返回变量名与更新时间，永不回显明文值）。</summary>
    ValueTask<IReadOnlyList<PluginEnvProfileSummaryDto>> ListEnvProfilesAsync(CancellationToken ct = default);

    /// <summary>创建或覆盖共享环境配置集；名或不合法时返回错误。</summary>
    ValueTask<(PluginEnvProfileSummaryDto? Profile, string? Error)> UpsertEnvProfileAsync(
        string name,
        PluginEnvProfileUpsertRequest request,
        CancellationToken ct = default);

    /// <summary>删除共享环境配置集。</summary>
    ValueTask<(bool Success, string? Error)> DeleteEnvProfileAsync(string name, CancellationToken ct = default);

    /// <summary>查询声明引用了指定共享环境配置集的插件及其授权/重启状态。</summary>
    ValueTask<IReadOnlyList<PluginEnvProfileConsumerDto>> GetEnvProfileConsumersAsync(string name, CancellationToken ct = default);

    /// <summary>一键重启引用了指定共享环境配置集且当前处于运行状态的已授权插件。</summary>
    ValueTask<PluginEnvRestartConsumersResultDto> RestartEnvProfileConsumersAsync(string name, CancellationToken ct = default);

    string? GetInternalSecret(string id);
    event Action? OnPluginStateOrManifestChanged;
}
