using System.Reflection;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Contracts.Features.SelfUpdate.Contracts;
using LinuxWebTool.Infrastructure.Shared.Support;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.Infrastructure.Features.SelfUpdate;

/// <summary>
/// 本地无损热更新与容器内免换镜像升级核心服务。
/// 支持 GitHub Release / 本地目录暂存、L1/L2 无损热更、L3 待激活切换与回滚。
/// </summary>
public sealed partial class SelfUpdateService : ISelfUpdateService, IDisposable
{
    private const int MaxRetainedSlots = 3;
    private const int ExitCodeApplyUpgrade = 42;
    private const int ExitCodeRollback = 43;

    private readonly IPluginManager _pluginManager;
    private readonly IActiveWorkloadService _workloads;
    private readonly IGitHubReleaseUpdateClient _releaseClient;
    private readonly IHostApplicationLifetime _lifetime;
    private readonly DataPaths _dataPaths;
    private readonly IConfiguration _configuration;
    private readonly ILogger<SelfUpdateService>? _logger;
    private readonly TimeProvider _time;
    private readonly SemaphoreSlim _gate = new(1, 1);

    private readonly string _runtimeDir;
    private readonly string _releasesDir;
    private readonly string _stagingDir;
    private readonly string _pluginsRoot;

    public SelfUpdateService(
        IPluginManager pluginManager,
        IActiveWorkloadService workloads,
        IGitHubReleaseUpdateClient releaseClient,
        IHostApplicationLifetime lifetime,
        DataPaths dataPaths,
        IConfiguration configuration,
        ILogger<SelfUpdateService>? logger = null,
        TimeProvider? timeProvider = null)
    {
        _pluginManager = pluginManager;
        _workloads = workloads;
        _releaseClient = releaseClient;
        _lifetime = lifetime;
        _dataPaths = dataPaths;
        _configuration = configuration;
        _logger = logger;
        _time = timeProvider ?? TimeProvider.System;

        var configuredRuntime = Environment.GetEnvironmentVariable("LWT_RUNTIME_DIR");
        _runtimeDir = !string.IsNullOrWhiteSpace(configuredRuntime)
            ? Path.GetFullPath(configuredRuntime)
            : Path.Combine(dataPaths.Root, "runtime");
        _releasesDir = Path.Combine(_runtimeDir, "releases");
        _stagingDir = Path.Combine(_runtimeDir, "staging");
        var configuredPlugins = configuration["Plugins:Root"];
        _pluginsRoot = !string.IsNullOrWhiteSpace(configuredPlugins)
            ? dataPaths.Resolve(configuredPlugins)
            : Path.Combine(dataPaths.Root, "plugins");
    }

    private string StatePath => Path.Combine(_runtimeDir, "state.json");
    private string PendingPath => Path.Combine(_runtimeDir, "pending.json");
    private string SwitchRequestPath => Path.Combine(_runtimeDir, "switch-request.json");
    private string WwwrootLivePath => Path.Combine(_runtimeDir, "wwwroot-live");

    public async Task<SelfUpdateStatusResponse> GetStatusAsync(CancellationToken cancellationToken = default)
    {
        var state = ReadState();
        var pending = ReadPending();
        var workloads = await _workloads.GetSnapshotAsync(cancellationToken).ConfigureAwait(false);
        var currentSlotId = ResolveSlotLink("current") ?? state.ActiveSlotId;
        var previousSlotId = ResolveSlotLink("previous") ?? state.PreviousSlotId;
        var hotSlotId = ResolveSlotLink("wwwroot-live") ?? state.ActiveHotSlotId;
        var manifest = currentSlotId is null ? null : ReadSlotManifest(currentSlotId);
        var imageBuildId = ReadImageBuildId();
        var baseVersion = ReadImageBaseVersion();

        var status = state.Status;
        if (pending is not null && (string.IsNullOrWhiteSpace(status) || status is "Idle" or "active" or "active_hot"))
        {
            status = string.Equals(pending.Policy, SelfUpdatePolicies.WhenIdle, StringComparison.OrdinalIgnoreCase)
                ? "WaitingIdle"
                : "WaitingManual";
        }

        return new SelfUpdateStatusResponse
        {
            CurrentVersion = manifest?.Version ?? ReadEntryVersion(),
            RunningSlotId = Environment.GetEnvironmentVariable("LWT_RUNTIME_SLOT"),
            ImageBuildId = imageBuildId ?? baseVersion,
            Arch = SelfUpdateRuntimeProbe.DetectArch(),
            Libc = SelfUpdateRuntimeProbe.DetectLibc(),
            RuntimeMode = manifest?.RuntimeMode ?? SelfUpdateRuntimeProbe.DetectRuntimeMode(),
            LauncherActive = string.Equals(Environment.GetEnvironmentVariable("LWT_LAUNCHER_ACTIVE"), "1", StringComparison.Ordinal),
            State = string.IsNullOrWhiteSpace(status) ? "Idle" : status,
            RuntimeDir = _runtimeDir,
            Pending = pending,
            Workloads = workloads,
            CanRollback = previousSlotId is not null || state.PreviousHotSlotId is not null,
            CurrentSlotId = currentSlotId,
            PreviousSlotId = previousSlotId,
            HotFrontendSlotId = hotSlotId,
            LastRollbackReason = state.RollbackReason ?? ReadRollbackReason(currentSlotId, status),
            LastActivatedAtUtc = state.LastActivatedAtUtc,
            LastError = state.LastError,
        };
    }

    public async Task<ReleaseCheckResponse> CheckReleaseAsync(ReleaseCheckRequest request, CancellationToken cancellationToken = default)
    {
        try
        {
            var repo = string.IsNullOrWhiteSpace(request.Repo) ? GitHubReleaseUpdateClient.DefaultRepo : request.Repo.Trim();
            var release = await _releaseClient.GetLatestReleaseAsync(repo, request.IncludePrerelease, request.ProxyPrefix, cancellationToken).ConfigureAwait(false);
            if (release is null)
            {
                return new ReleaseCheckResponse
                {
                    Success = false,
                    Message = "未找到可用的 GitHub Release",
                    Repo = repo,
                    Arch = _releaseClient.CurrentArch,
                    Libc = _releaseClient.CurrentLibc,
                };
            }

            var expectedName = GitHubReleaseUpdateClient.MatchBundleAssetName(_releaseClient.CurrentArch, _releaseClient.CurrentLibc);
            var matched = FindMatchingAsset(release, expectedName, _releaseClient.CurrentArch, _releaseClient.CurrentLibc);
            var expectedSha = matched is null
                ? null
                : await _releaseClient.ResolveSha256Async(release, matched.Name, request.ProxyPrefix, cancellationToken).ConfigureAwait(false);

            var assets = new List<ReleaseAssetInfo>();
            foreach (var asset in release.Assets)
            {
                var isBundle = asset.Name.EndsWith(".tar.gz", StringComparison.OrdinalIgnoreCase)
                    && asset.Name.Contains("lwt-bundle", StringComparison.OrdinalIgnoreCase);
                var isMatched = matched is not null && string.Equals(asset.Name, matched.Name, StringComparison.OrdinalIgnoreCase);
                var sha = isMatched ? expectedSha : null;
                assets.Add(new ReleaseAssetInfo
                {
                    Name = asset.Name,
                    DownloadUrl = asset.DownloadUrl,
                    SizeBytes = asset.SizeBytes,
                    Sha256 = sha,
                    Matched = isMatched,
                    IsBundle = isBundle,
                });
            }

            var currentVersion = ReadEntryVersion();
            var updateAvailable = matched is not null
                && SelfUpdateRuntimeProbe.CompareVersions(release.Tag, currentVersion) > 0;

            return new ReleaseCheckResponse
            {
                Success = matched is not null,
                Message = matched is null
                    ? $"Release {release.Tag} 未包含匹配当前环境（{_releaseClient.Libc}/{_releaseClient.Arch}）的升级包"
                    : updateAvailable ? $"发现新版本 {release.Tag}" : $"当前已是最新版本（{release.Tag}）",
                Repo = repo,
                Tag = release.Tag,
                Name = release.Name,
                PublishedAt = release.PublishedAt,
                IsPrerelease = release.IsPrerelease,
                ReleaseNotes = release.Body,
                Arch = _releaseClient.CurrentArch,
                Libc = _releaseClient.CurrentLibc,
                UpdateAvailable = updateAvailable,
                MatchedAssetName = matched?.Name,
                MatchedAssetUrl = matched?.DownloadUrl,
                MatchedSizeBytes = matched?.SizeBytes ?? 0,
                ExpectedSha256 = expectedSha,
                Assets = assets,
            };
        }
        catch (Exception ex)
        {
            _logger?.LogWarning(ex, "检查 GitHub Release 失败");
            return new ReleaseCheckResponse
            {
                Success = false,
                Message = $"检查更新失败：{ex.Message}",
                Repo = string.IsNullOrWhiteSpace(request.Repo) ? GitHubReleaseUpdateClient.DefaultRepo : request.Repo.Trim(),
                Arch = _releaseClient.CurrentArch,
                Libc = _releaseClient.CurrentLibc,
            };
        }
    }

    public async Task<MessageResponse> CancelPendingAsync(CancelPendingRequest request, CancellationToken cancellationToken = default)
    {
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var pending = ReadPending();
            if (pending is null)
            {
                return new MessageResponse { Message = "当前没有待激活更新" };
            }

            if (request.CleanStaging)
            {
                TryDeleteDirectory(Path.Combine(_stagingDir, pending.CandidateId));
                if (!string.IsNullOrWhiteSpace(pending.SlotId))
                {
                    var slotDir = Path.Combine(_releasesDir, pending.SlotId);
                    if (!string.Equals(pending.SlotId, ResolveSlotLink("current"), StringComparison.OrdinalIgnoreCase)
                        && !string.Equals(pending.SlotId, ResolveSlotLink("previous"), StringComparison.OrdinalIgnoreCase))
                    {
                        TryDeleteDirectory(slotDir);
                    }
                }
            }

            DeleteFileIfExists(PendingPath);
            var state = ReadState();
            WriteState(state with { Status = "Idle", LastError = null });
            return new MessageResponse { Message = request.CleanStaging ? "已取消待激活计划并清理暂存" : "已取消待激活计划" };
        }
        finally
        {
            _gate.Release();
        }
    }

    public async Task<IReadOnlyList<RuntimeSlotInfo>> GetSlotsAsync(CancellationToken cancellationToken = default)
    {
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            return ListAndPruneSlots();
        }
        finally
        {
            _gate.Release();
        }
    }

    public void Dispose() => _gate.Dispose();

    // ---------- 公共基础工具 ----------

    private DateTimeOffset NowUtc() => _time.GetUtcNow();

    private static GitHubReleaseAssetInfo? FindMatchingAsset(GitHubReleaseInfo release, string expectedName, string arch, string libc)
    {
        var exact = release.Assets.FirstOrDefault(asset =>
            string.Equals(asset.Name, expectedName, StringComparison.OrdinalIgnoreCase));
        if (exact is not null)
        {
            return exact;
        }

        var normalizedArch = SelfUpdateRuntimeProbe.NormalizeArch(arch);
        var normalizedLibc = SelfUpdateRuntimeProbe.NormalizeLibc(libc);
        var assetArch = SelfUpdateRuntimeProbe.AssetArch(normalizedArch);
        return release.Assets.FirstOrDefault(asset =>
        {
            var lower = asset.Name.ToLowerInvariant();
            if (!lower.Contains("lwt-bundle") || !lower.Contains("linux") || !lower.Contains(normalizedLibc))
            {
                return false;
            }
            return lower.Contains($"-{assetArch}.") || lower.Contains($"-{normalizedArch}.");
        });
    }

    private T? ReadJson<T>(string path, JsonTypeInfo<T> JsonTypeInfo) where T : class
    {
        try
        {
            if (!File.Exists(path))
            {
                return null;
            }
            var raw = File.ReadAllBytes(path);
            if (raw.Length == 0)
            {
                return null;
            }
            return JsonSerializer.Deserialize(raw, JsonTypeInfo);
        }
        catch (Exception ex)
        {
            _logger?.LogWarning(ex, "读取自更新状态文件失败：{Path}", path);
            return null;
        }
    }

    private void WriteJson<T>(string path, T value, JsonTypeInfo<T> JsonTypeInfo)
    {
        EnsureParentDirectory(path);
        var raw = JsonSerializer.SerializeToUtf8Bytes(value, JsonTypeInfo);
        var temp = $"{path}.tmp-{Guid.NewGuid():N}";
        File.WriteAllBytes(temp, raw);
        File.Move(temp, path, overwrite: true);
    }

    private static void EnsureParentDirectory(string path)
    {
        var dir = Path.GetDirectoryName(path);
        if (!string.IsNullOrWhiteSpace(dir))
        {
            Directory.CreateDirectory(dir);
        }
    }

    private SelfUpdateStateFile ReadState() =>
        ReadJson(StatePath, SelfUpdateJsonContext.Default.SelfUpdateStateFile) ?? new SelfUpdateStateFile();

    private void WriteState(SelfUpdateStateFile state)
    {
        Directory.CreateDirectory(_runtimeDir);
        WriteJson(StatePath, state with { UpdatedAtUtc = NowUtc().ToString("O") }, SelfUpdateJsonContext.Default.SelfUpdateStateFile);
    }

    private PendingUpdatePlan? ReadPending() =>
        ReadJson(PendingPath, SelfUpdateJsonContext.Default.PendingUpdatePlan);

    private void WritePending(PendingUpdatePlan pending)
    {
        Directory.CreateDirectory(_runtimeDir);
        WriteJson(PendingPath, pending, SelfUpdateJsonContext.Default.PendingUpdatePlan);
    }

    private string? ReadRollbackReason(string? currentSlotId, string? status)
    {
        var record = ReadJson(Path.Combine(_runtimeDir, "rollback-reason.json"), SelfUpdateJsonContext.Default.SelfUpdateRollbackRecord);
        if (record is null || string.IsNullOrWhiteSpace(record.Reason))
        {
            return null;
        }
        // 若后续已成功切换并稳定运行在新的槽位上，不再透出历史旧槽位的回滚原因，避免排障误导。
        var isActiveHealthy = string.Equals(status, "active", StringComparison.OrdinalIgnoreCase);
        if (isActiveHealthy && !string.IsNullOrWhiteSpace(currentSlotId)
            && !string.Equals(record.ActiveSlotId, currentSlotId, StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }
        return record.Reason;
    }

    private UpdateManifest? ReadSlotManifest(string slotId)
    {
        if (!IsSafeSlotId(slotId))
        {
            return null;
        }
        return ReadJson(Path.Combine(_releasesDir, slotId, "manifest.json"), SelfUpdateJsonContext.Default.UpdateManifest);
    }

    private string? ResolveSlotLink(string linkName)
    {
        var linkPath = Path.Combine(_runtimeDir, linkName);
        try
        {
            if (Directory.Exists(linkPath))
            {
                if (new DirectoryInfo(linkPath).LinkTarget is not null)
                {
                    var resolved = Directory.ResolveLinkTarget(linkPath, returnFinalTarget: true);
                    if (resolved is not null)
                    {
                        return ExtractSlotId(resolved.FullName);
                    }
                }
                // 真实目录：视为槽位根目录，取其目录名（Launcher 兼容路径）
                return ExtractSlotId(linkPath);
            }
            if (File.Exists(linkPath))
            {
                var target = new FileInfo(linkPath).LinkTarget;
                if (!string.IsNullOrWhiteSpace(target))
                {
                    return ExtractSlotId(target);
                }
                // Windows 回退指针文件：内容为相对槽位路径
                var content = File.ReadAllText(linkPath).Trim();
                return string.IsNullOrWhiteSpace(content) ? null : ExtractSlotId(content);
            }
        }
        catch (Exception ex)
        {
            _logger?.LogDebug(ex, "解析运行时软链失败：{Path}", linkPath);
        }
        return null;
    }

    private string? ExtractSlotId(string path)
    {
        var normalized = path.Replace('\\', '/').TrimEnd('/');
        if (normalized.Length == 0)
        {
            return null;
        }
        var leaf = normalized[(normalized.LastIndexOf('/') + 1)..];
        return IsSafeSlotId(leaf) ? leaf : null;
    }

    private static bool IsSafeSlotId(string? slotId)
    {
        if (string.IsNullOrWhiteSpace(slotId))
        {
            return false;
        }
        if (slotId is "." or ".." || slotId.Contains('/') || slotId.Contains('\\') || slotId.Contains("..", StringComparison.Ordinal))
        {
            return false;
        }
        return slotId.All(ch => char.IsLetterOrDigit(ch) || ch is '-' or '_' or '.');
    }

    private string? ReadImageBuildId()
    {
        var env = Environment.GetEnvironmentVariable("LWT_IMAGE_BUILD_ID");
        if (!string.IsNullOrWhiteSpace(env))
        {
            return env.Trim();
        }
        return ReadTrimmedFile("/app/IMAGE_BUILD_ID");
    }

    private string? ReadImageBaseVersion()
    {
        var env = Environment.GetEnvironmentVariable("LWT_IMAGE_BASE_VERSION");
        if (!string.IsNullOrWhiteSpace(env))
        {
            return env.Trim();
        }
        return ReadTrimmedFile("/app/IMAGE_BASE_VERSION");
    }

    private static string? ReadTrimmedFile(string path)
    {
        try
        {
            return File.Exists(path) ? File.ReadAllText(path).Trim() : null;
        }
        catch
        {
            return null;
        }
    }

    private static string ReadEntryVersion()
    {
        var assembly = Assembly.GetEntryAssembly() ?? typeof(SelfUpdateService).Assembly;
        var info = assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion;
        if (!string.IsNullOrWhiteSpace(info))
        {
            var plus = info.IndexOf('+');
            return plus > 0 ? info[..plus] : info;
        }
        return assembly.GetName().Version?.ToString() ?? "0.0.0";
    }

    private void TryDeleteDirectory(string path)
    {
        try
        {
            if (Directory.Exists(path))
            {
                var full = Path.GetFullPath(path);
                if (full.StartsWith(_runtimeDir + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                {
                    Directory.Delete(full, recursive: true);
                }
            }
        }
        catch (Exception ex)
        {
            _logger?.LogWarning(ex, "清理自更新目录失败：{Path}", path);
        }
    }

    private static void DeleteFileIfExists(string path)
    {
        try
        {
            if (File.Exists(path))
            {
                File.Delete(path);
            }
        }
        catch
        {
            // 清理失败不影响主流程
        }
    }

    private IReadOnlyList<RuntimeSlotInfo> ListAndPruneSlots()
    {
        if (!Directory.Exists(_releasesDir))
        {
            return [];
        }

        var currentId = ResolveSlotLink("current");
        var previousId = ResolveSlotLink("previous");
        var hotId = ResolveSlotLink("wwwroot-live");
        var slots = new List<RuntimeSlotInfo>();
        foreach (var dir in Directory.EnumerateDirectories(_releasesDir))
        {
            var slotId = Path.GetFileName(dir);
            if (!IsSafeSlotId(slotId))
            {
                continue;
            }
            UpdateManifest? manifest = null;
            try
            {
                manifest = ReadJson(Path.Combine(dir, "manifest.json"), SelfUpdateJsonContext.Default.UpdateManifest);
            }
            catch
            {
                manifest = null;
            }
            var createdAt = manifest?.BuildTimeUtc ?? Directory.GetCreationTimeUtc(dir);
            slots.Add(new RuntimeSlotInfo
            {
                SlotId = slotId,
                Version = manifest?.Version,
                Commit = manifest?.Commit,
                Arch = manifest?.Arch,
                Libc = manifest?.Libc,
                RuntimeMode = manifest?.RuntimeMode,
                CreatedAtUtc = createdAt,
                IsCurrent = string.Equals(slotId, currentId, StringComparison.OrdinalIgnoreCase),
                IsPrevious = string.Equals(slotId, previousId, StringComparison.OrdinalIgnoreCase),
                IsHotFrontend = string.Equals(slotId, hotId, StringComparison.OrdinalIgnoreCase),
                HasDbBackup = File.Exists(Path.Combine(dir, "db-backup", "linuxweb.db")),
                Path = dir,
                Layer = InferLayer(manifest),
            });
        }

        var ordered = slots.OrderByDescending(slot => slot.CreatedAtUtc ?? DateTimeOffset.MinValue).ToList();
        var keep = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var slot in ordered)
        {
            if (slot.IsCurrent || slot.IsPrevious || slot.IsHotFrontend)
            {
                keep.Add(slot.SlotId);
            }
        }
        foreach (var slot in ordered)
        {
            if (keep.Count >= MaxRetainedSlots)
            {
                break;
            }
            keep.Add(slot.SlotId);
        }
        foreach (var slot in ordered)
        {
            if (!keep.Contains(slot.SlotId))
            {
                TryDeleteDirectory(slot.Path);
            }
        }
        return ordered.Where(slot => keep.Contains(slot.SlotId)).ToArray();
    }

    private static string InferLayer(UpdateManifest? manifest)
    {
        if (manifest?.Layers is null)
        {
            return "";
        }
        if (manifest.Layers.Backend is not null)
        {
            return "L3";
        }
        if (manifest.Layers.Plugins is { Count: > 0 })
        {
            return manifest.Layers.Frontend is not null ? "L1+L2" : "L2";
        }
        return manifest.Layers.Frontend is not null ? "L1" : "";
    }
}
