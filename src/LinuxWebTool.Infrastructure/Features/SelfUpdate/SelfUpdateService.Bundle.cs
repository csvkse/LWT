using System.Buffers;
using System.Formats.Tar;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.SelfUpdate.Contracts;

namespace LinuxWebTool.Infrastructure.Features.SelfUpdate;

public sealed partial class SelfUpdateService
{
    private const string BundleManifestFileName = "lwt-bundle-manifest.json";
    private const long MaxBundleUploadBytes = 300L * 1024 * 1024;
    private const int BundleRestartDelayMs = 300;

    private static readonly HashSet<string> ExcludedBundleDirectories = new(StringComparer.OrdinalIgnoreCase)
    {
        "data",
        "logs",
        "env",
        "runtime",
        ".git",
    };

    private static readonly HashSet<string> ExcludedBundleFileNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "admin.json",
        "agent-token.sha256",
        "node-id.txt",
        "appsettings.Development.json",
        "lwt-bundle-manifest.json",
        ".env",
    };

    private static readonly HashSet<string> ExcludedBundleExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".db",
        ".db-wal",
        ".db-shm",
        ".db-journal",
        ".key",
    };

    public async Task<BundleExportDescriptor> ExportBundleAsync(
        Stream destination,
        string? sourceRootOverride = null,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(destination);

        var sourceRoot = ResolveBundleSourceRoot(sourceRootOverride);
        if (!Directory.Exists(sourceRoot))
        {
            throw new DirectoryNotFoundException($"内核包导出源目录不存在：{sourceRoot}");
        }

        var includeExternalPhysicalWwwroot = string.IsNullOrWhiteSpace(sourceRootOverride);
        var entries = CollectBundleFiles(sourceRoot, includeExternalPhysicalWwwroot);
        var manifest = new RuntimeBundleManifest
        {
            Version = ReadEntryVersion(),
            Os = SelfUpdateRuntimeProbe.DetectBundleOs(),
            Arch = SelfUpdateRuntimeProbe.DetectBundleArch(),
            Libc = SelfUpdateRuntimeProbe.DetectBundleLibc(),
            PublishMode = SelfUpdateRuntimeProbe.DetectPublishMode(),
            CreatedAtUtc = NowUtc(),
            FileCount = entries.Count + 1,
        };

        using var hashing = new HashingWriteStream(destination);
        await using (var gzip = new GZipStream(hashing, CompressionLevel.Optimal, leaveOpen: true))
        {
            using var tar = new TarWriter(gzip, TarEntryFormat.Pax, leaveOpen: true);
            var manifestBytes = JsonSerializer.SerializeToUtf8Bytes(manifest, SelfUpdateJsonContext.Default.RuntimeBundleManifest);
            using (var manifestStream = new MemoryStream(manifestBytes, writable: false))
            {
                var manifestEntry = new PaxTarEntry(TarEntryType.RegularFile, BundleManifestFileName)
                {
                    DataStream = manifestStream,
                };
                await tar.WriteEntryAsync(manifestEntry, cancellationToken).ConfigureAwait(false);
            }

            foreach (var entry in entries)
            {
                cancellationToken.ThrowIfCancellationRequested();
                await using var fileStream = new FileStream(entry.FullPath, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, useAsync: true);
                var tarEntry = new PaxTarEntry(TarEntryType.RegularFile, entry.ArchivePath)
                {
                    DataStream = fileStream,
                };
                await tar.WriteEntryAsync(tarEntry, cancellationToken).ConfigureAwait(false);
            }
        }

        await hashing.FlushAsync(cancellationToken).ConfigureAwait(false);
        return new BundleExportDescriptor
        {
            Sha256 = hashing.GetSha256Hex(),
            SizeBytes = hashing.BytesWritten,
            Manifest = manifest,
        };
    }

    public async Task<BundleUploadStageResult> StageBundleUploadAsync(
        Stream uploadStream,
        string? expectedSha256,
        bool autoActivate,
        string? updatePolicy,
        bool detachPlugins,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(uploadStream);

        string? expected = null;
        if (!string.IsNullOrWhiteSpace(expectedSha256))
        {
            expected = expectedSha256.Trim().ToLowerInvariant();
            if (!SelfUpdateRuntimeProbe.IsValidSha256(expected))
            {
                return UploadFailure(400, "X-LWT-Bundle-Sha256 格式非法，必须为 64 位十六进制 SHA-256");
            }
        }

        string? requestedPolicy = null;
        if (!string.IsNullOrWhiteSpace(updatePolicy))
        {
            requestedPolicy = NormalizePolicy(updatePolicy);
            if (requestedPolicy is null)
            {
                return UploadFailure(400, $"无效的更新策略：{updatePolicy}");
            }
        }
        var effectivePolicy = requestedPolicy ?? (autoActivate ? SelfUpdatePolicies.Immediate : SelfUpdatePolicies.Manual);

        var tempRoot = Path.Combine(Path.GetTempPath(), "lwt-bundle-upload-" + Guid.NewGuid().ToString("N"));
        var archivePath = Path.Combine(tempRoot, "bundle.tar.gz");
        var extractRoot = Path.Combine(tempRoot, "extract");
        Directory.CreateDirectory(tempRoot);
        try
        {
            string actualSha;
            try
            {
                actualSha = await CopyUploadWithShaAsync(uploadStream, archivePath, cancellationToken).ConfigureAwait(false);
            }
            catch (InvalidOperationException ex) when (ex.Message.Contains("最大允许体积", StringComparison.Ordinal))
            {
                return UploadFailure(413, ex.Message);
            }

            if (expected is not null && !string.Equals(expected, actualSha, StringComparison.OrdinalIgnoreCase))
            {
                return UploadFailure(
                    400,
                    $"SHA-256 校验失败：期望 {expected}，实际 {actualSha}",
                    sha256: actualSha);
            }

            try
            {
                await ExtractBundleArchiveAsync(archivePath, extractRoot, cancellationToken).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is InvalidDataException or InvalidOperationException or IOException)
            {
                return UploadFailure(400, $"内核包解析失败：{ex.Message}", sha256: actualSha);
            }

            var manifestPath = Path.Combine(extractRoot, BundleManifestFileName);
            if (!File.Exists(manifestPath))
            {
                return UploadFailure(
                    400,
                    $"内核包根目录缺少 {BundleManifestFileName}",
                    sha256: actualSha);
            }

            var bundleManifest = ReadJson(manifestPath, SelfUpdateJsonContext.Default.RuntimeBundleManifest);
            if (bundleManifest is null)
            {
                return UploadFailure(
                    400,
                    $"{BundleManifestFileName} 解析失败或为空",
                    sha256: actualSha);
            }

            var localFingerprint = new RuntimeBundleManifest
            {
                Version = ReadEntryVersion(),
                Os = SelfUpdateRuntimeProbe.DetectBundleOs(),
                Arch = SelfUpdateRuntimeProbe.DetectBundleArch(),
                Libc = SelfUpdateRuntimeProbe.DetectBundleLibc(),
                PublishMode = SelfUpdateRuntimeProbe.DetectPublishMode(),
                CreatedAtUtc = NowUtc(),
            };
            var incompatibleMessage = ValidateBundleCompatibility(bundleManifest, localFingerprint);
            if (incompatibleMessage is not null)
            {
                return UploadFailure(
                    409,
                    incompatibleMessage,
                    sha256: actualSha,
                    bundleManifest: bundleManifest);
            }

            DeleteFileIfExists(manifestPath);
            var slotSourceRoot = NormalizeExtractedBundle(extractRoot);
            var stageResult = await StageLocalAsync(
                new StageLocalRequest
                {
                    SourcePath = slotSourceRoot,
                    VersionLabel = string.IsNullOrWhiteSpace(bundleManifest.Version) ? null : bundleManifest.Version,
                    Policy = effectivePolicy,
                    AutoApplyHotLayers = false,
                    DetachPlugins = detachPlugins,
                },
                cancellationToken).ConfigureAwait(false);
            if (!stageResult.Success)
            {
                return new BundleUploadStageResult
                {
                    StatusCode = 400,
                    Success = false,
                    Message = stageResult.Message,
                    Sha256 = actualSha,
                    BundleManifest = bundleManifest,
                    Stage = stageResult,
                };
            }

            ActivateUpdateResponse? activation = null;
            if (autoActivate)
            {
                activation = await ActivateAsync(
                    new ActivateUpdateRequest
                    {
                        SlotId = stageResult.SlotId,
                        Policy = effectivePolicy,
                        DetachPlugins = detachPlugins,
                    },
                    cancellationToken).ConfigureAwait(false);
            }

            var success = !autoActivate || activation?.Success == true;
            return new BundleUploadStageResult
            {
                StatusCode = 200,
                Success = success,
                Message = activation?.Message ?? stageResult.Message,
                Sha256 = actualSha,
                BundleManifest = bundleManifest,
                Stage = stageResult,
                Activation = activation,
            };
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (Exception ex)
        {
            _logger?.LogWarning(ex, "流式上传内核包入槽失败");
            return UploadFailure(500, $"内核包入槽失败：{ex.Message}");
        }
        finally
        {
            TryDeleteTempDirectory(tempRoot);
        }
    }

    public Task<RestartResponse> RestartAsync(RestartRequest? request, CancellationToken cancellationToken = default)
    {
        var detachPlugins = request?.DetachPlugins == true;
        var launcherActive = string.Equals(Environment.GetEnvironmentVariable("LWT_LAUNCHER_ACTIVE"), "1", StringComparison.Ordinal);
        var exitCode = 0;
        var message = "已接受重启请求，300ms 后将优雅停止并由容器/systemd 重新拉起";
        var smoothLauncherRestart = false;

        if (launcherActive)
        {
            var slotId = ResolveSlotLink("current");
            if (!string.IsNullOrWhiteSpace(slotId)
                && IsSafeSlotId(slotId)
                && Directory.Exists(Path.Combine(_releasesDir, slotId)))
            {
                try
                {
                    var payload = new SwitchRequestPayload
                    {
                        TargetSlotId = slotId,
                        RestoreDatabase = false,
                        DatabasePath = LiveDatabasePath,
                        RequestedBy = "SelfUpdateService.Restart",
                        CreatedAtUtc = NowUtc(),
                    };
                    WriteJson(SwitchRequestPath, payload, SelfUpdateJsonContext.Default.SwitchRequestPayload);
                    exitCode = ExitCodeApplyUpgrade;
                    smoothLauncherRestart = true;
                    message = "已接受重启请求，300ms 后将通过 lwt-launcher 平滑重启当前槽位";
                }
                catch (Exception ex)
                {
                    _logger?.LogWarning(ex, "写入平滑重启切换请求失败，降级为优雅停止");
                }
            }
            else
            {
                message = "已接受重启请求，300ms 后将优雅停止并由 lwt-launcher/容器重新拉起";
            }
        }

        if (detachPlugins)
        {
            try
            {
                Directory.CreateDirectory(_runtimeDir);
                File.WriteAllText(DetachPluginsMarkerPath, NowUtc().ToString("O"));
            }
            catch (Exception ex)
            {
                _logger?.LogWarning(ex, "写入重启插件保活标记失败：{Path}", DetachPluginsMarkerPath);
            }
        }
        else
        {
            DeleteFileIfExists(DetachPluginsMarkerPath);
        }

        var plannedExitCode = smoothLauncherRestart ? exitCode : 0;
        _ = Task.Run(async () =>
        {
            try
            {
                await Task.Delay(BundleRestartDelayMs).ConfigureAwait(false);
                if (plannedExitCode != 0)
                {
                    Environment.ExitCode = plannedExitCode;
                }
                _lifetime.StopApplication();
            }
            catch (Exception ex)
            {
                _logger?.LogWarning(ex, "触发平滑重启失败：exitCode={ExitCode}", plannedExitCode);
            }
        });

        return Task.FromResult(new RestartResponse
        {
            Accepted = true,
            Message = message,
            LauncherActive = launcherActive,
        });
    }

    private string ResolveBundleSourceRoot(string? sourceRootOverride)
    {
        if (!string.IsNullOrWhiteSpace(sourceRootOverride))
        {
            return Path.GetFullPath(sourceRootOverride);
        }

        var slotId = Environment.GetEnvironmentVariable("LWT_RUNTIME_SLOT");
        if (string.IsNullOrWhiteSpace(slotId) || !IsSafeSlotId(slotId))
        {
            var launcherActive = string.Equals(Environment.GetEnvironmentVariable("LWT_LAUNCHER_ACTIVE"), "1", StringComparison.Ordinal);
            slotId = launcherActive ? ResolveSlotLink("current") : null;
        }
        else
        {
            var envSlotDir = Path.Combine(_releasesDir, slotId.Trim());
            if (Directory.Exists(envSlotDir))
            {
                return envSlotDir;
            }
            slotId = null;
        }

        if (!string.IsNullOrWhiteSpace(slotId) && IsSafeSlotId(slotId))
        {
            var slotDir = Path.Combine(_releasesDir, slotId);
            if (Directory.Exists(slotDir))
            {
                return slotDir;
            }
        }

        return AppContext.BaseDirectory;
    }
}
