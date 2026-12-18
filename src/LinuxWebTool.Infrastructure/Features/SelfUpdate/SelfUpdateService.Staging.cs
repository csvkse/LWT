using LinuxWebTool.Contracts.Features.SelfUpdate.Contracts;

namespace LinuxWebTool.Infrastructure.Features.SelfUpdate;

public sealed partial class SelfUpdateService
{

    public async Task<StageUpdateResponse> StageReleaseAsync(StageReleaseRequest request, CancellationToken cancellationToken = default)
    {
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var policy = NormalizePolicy(request.Policy);
            if (policy is null)
            {
                return StageFailure($"无效的激活策略：{request.Policy}");
            }

            string assetUrl;
            string assetName;
            string expectedSha;

            if (!string.IsNullOrWhiteSpace(request.AssetUrl))
            {
                if (!SelfUpdateRuntimeProbe.IsValidSha256(request.ExpectedSha256))
                {
                    return StageFailure("直接指定 assetUrl 时必须提供合法的 expectedSha256 校验值");
                }
                assetUrl = request.AssetUrl.Trim();
                expectedSha = request.ExpectedSha256!.Trim().ToLowerInvariant();
                assetName = Path.GetFileName(new Uri(assetUrl).AbsolutePath);
            }
            else
            {
                var repo = GitHubReleaseUpdateClient.DefaultRepo;
                GitHubReleaseInfo? release;
                if (!string.IsNullOrWhiteSpace(request.Tag))
                {
                    release = await _releaseClient.GetReleaseByTagAsync(repo, request.Tag.Trim(), request.ProxyPrefix, cancellationToken).ConfigureAwait(false);
                }
                else
                {
                    release = await _releaseClient.GetLatestReleaseAsync(repo, includePrerelease: false, request.ProxyPrefix, cancellationToken).ConfigureAwait(false);
                }
                if (release is null)
                {
                    return StageFailure("未找到可用的 GitHub Release");
                }

                var expectedBundleName = GitHubReleaseUpdateClient.MatchBundleAssetName(_releaseClient.CurrentArch, _releaseClient.CurrentLibc);
                var matched = FindMatchingAsset(release, expectedBundleName, _releaseClient.CurrentArch, _releaseClient.CurrentLibc);
                if (matched is null)
                {
                    return StageFailure($"Release {release.Tag} 未包含匹配当前环境（{_releaseClient.Libc}/{_releaseClient.Arch}）的升级包");
                }

                assetUrl = matched.DownloadUrl;
                assetName = matched.Name;
                expectedSha = SelfUpdateRuntimeProbe.IsValidSha256(request.ExpectedSha256)
                    ? request.ExpectedSha256!.Trim().ToLowerInvariant()
                    : await _releaseClient.ResolveSha256Async(release, matched.Name, request.ProxyPrefix, cancellationToken).ConfigureAwait(false)
                        ?? "";
                if (!SelfUpdateRuntimeProbe.IsValidSha256(expectedSha))
                {
                    return StageFailure($"Release {release.Tag} 缺少 {matched.Name} 的 SHA256 校验值，拒绝暂存");
                }
            }

            var candidateId = NewCandidateId("release");
            var stagingRoot = Path.Combine(_stagingDir, candidateId);
            var archivePath = Path.Combine(_stagingDir, $"{candidateId}.download");
            Directory.CreateDirectory(_stagingDir);
            Directory.CreateDirectory(stagingRoot);
            try
            {
                await using (var file = new FileStream(archivePath, FileMode.Create, FileAccess.Write, FileShare.None))
                {
                    await _releaseClient.DownloadAndVerifyAsync(assetUrl, expectedSha, request.ProxyPrefix, file, cancellationToken).ConfigureAwait(false);
                }

                await ExtractArchiveAsync(archivePath, stagingRoot, assetName, cancellationToken).ConfigureAwait(false);
                var sourceRoot = FindManifestRoot(stagingRoot);
                if (sourceRoot is null)
                {
                    return StageFailure("升级包中未找到 manifest.json");
                }

                var manifest = ReadJson(Path.Combine(sourceRoot, "manifest.json"), SelfUpdateJsonContext.Default.UpdateManifest);
                if (manifest is null)
                {
                    return StageFailure("manifest.json 解析失败或为空");
                }

                var validationError = ValidateManifest(manifest, sourceRoot);
                if (validationError is not null)
                {
                    return StageFailure(validationError);
                }

                return await CompleteStagingAsync(
                    manifest,
                    sourceRoot,
                    candidateId,
                    policy,
                    request.IdleGraceSeconds,
                    request.AutoApplyHotLayers,
                    request.DetachPlugins,
                    cancellationToken).ConfigureAwait(false);
            }
            finally
            {
                DeleteFileIfExists(archivePath);
                TryDeleteStagingCandidate(candidateId);
            }
        }
        catch (Exception ex)
        {
            _logger?.LogWarning(ex, "从 GitHub Release 暂存更新失败");
            return StageFailure($"暂存失败：{ex.Message}");
        }
        finally
        {
            _gate.Release();
        }
    }

    public async Task<StageUpdateResponse> StageLocalAsync(StageLocalRequest request, CancellationToken cancellationToken = default)
    {
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (string.IsNullOrWhiteSpace(request.SourcePath))
            {
                return StageFailure("sourcePath 不能为空");
            }
            var policy = NormalizePolicy(request.Policy);
            if (policy is null)
            {
                return StageFailure($"无效的激活策略：{request.Policy}");
            }
            if (!Directory.Exists(request.SourcePath))
            {
                return StageFailure($"本地构建目录不存在：{request.SourcePath}");
            }

            var sourceFull = Path.GetFullPath(request.SourcePath);
            var runtimeFull = Path.GetFullPath(_runtimeDir);
            if (IsSameOrChild(sourceFull, runtimeFull) || IsSameOrChild(runtimeFull, sourceFull))
            {
                return StageFailure("本地构建目录不能位于运行时目录内，也不能包含运行时目录");
            }

            var candidateId = NewCandidateId("local");
            var stagingRoot = Path.Combine(_stagingDir, candidateId);
            Directory.CreateDirectory(stagingRoot);
            try
            {
                CopyDirectory(sourceFull, stagingRoot);
                var sourceRoot = FindManifestRoot(stagingRoot);
                UpdateManifest? manifest;
                if (sourceRoot is not null && File.Exists(Path.Combine(sourceRoot, "manifest.json")))
                {
                    manifest = ReadJson(Path.Combine(sourceRoot, "manifest.json"), SelfUpdateJsonContext.Default.UpdateManifest);
                    if (manifest is null)
                    {
                        return StageFailure("manifest.json 解析失败");
                    }
                    if (!string.IsNullOrWhiteSpace(request.VersionLabel))
                    {
                        manifest = manifest with { Version = request.VersionLabel.Trim() };
                    }
                    sourceRoot ??= stagingRoot;
                }
                else
                {
                    sourceRoot = stagingRoot;
                    manifest = BuildLocalManifest(sourceRoot, request.VersionLabel);
                    if (manifest is null)
                    {
                        return StageFailure("本地构建目录未发现 wwwroot / plugins / bin 中的任何内容");
                    }
                    WriteJson(Path.Combine(sourceRoot, "manifest.json"), manifest, SelfUpdateJsonContext.Default.UpdateManifest);
                }

                if (string.IsNullOrWhiteSpace(manifest.Version))
                {
                    manifest = manifest with { Version = request.VersionLabel?.Trim() ?? $"local-{NowUtc():yyyyMMddHHmmss}" };
                    WriteJson(Path.Combine(sourceRoot, "manifest.json"), manifest, SelfUpdateJsonContext.Default.UpdateManifest);
                }

                var validationError = ValidateManifest(manifest, sourceRoot);
                if (validationError is not null)
                {
                    return StageFailure(validationError);
                }

                return await CompleteStagingAsync(
                    manifest,
                    sourceRoot,
                    candidateId,
                    policy,
                    request.IdleGraceSeconds,
                    request.AutoApplyHotLayers,
                    request.DetachPlugins,
                    cancellationToken).ConfigureAwait(false);
            }
            finally
            {
                TryDeleteStagingCandidate(candidateId);
            }
        }
        catch (Exception ex)
        {
            _logger?.LogWarning(ex, "暂存本地更新失败");
            return StageFailure($"暂存失败：{ex.Message}");
        }
        finally
        {
            _gate.Release();
        }
    }

    private async Task<StageUpdateResponse> CompleteStagingAsync(
        UpdateManifest manifest,
        string sourceRoot,
        string candidateId,
        string policy,
        int? idleGraceSeconds,
        bool autoApplyHotLayers,
        bool detachPlugins,
        CancellationToken cancellationToken)
    {
        var layer = InferLayer(manifest);
        var slotId = BuildSlotId(manifest.Version, layer);
        var releaseDir = Path.Combine(_releasesDir, slotId);
        Directory.CreateDirectory(_releasesDir);
        try
        {
            CopyDirectory(sourceRoot, releaseDir);
            WriteJson(Path.Combine(releaseDir, "manifest.json"), manifest, SelfUpdateJsonContext.Default.UpdateManifest);
        }
        catch
        {
            TryDeleteDirectory(releaseDir);
            throw;
        }

        var grace = Math.Clamp(idleGraceSeconds ?? 60, 0, 86400);
        var isHot = layer != "L3";

        if (isHot && autoApplyHotLayers)
        {
            try
            {
                await ApplyHotFromReleaseAsync(slotId, manifest, cancellationToken).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                _logger?.LogWarning(ex, "无损热更应用失败：slot={SlotId}", slotId);
                return StageFailure($"热更应用失败：{ex.Message}");
            }
            ListAndPruneSlots();
            return new StageUpdateResponse
            {
                Success = true,
                Message = $"已应用无损热更（{layer}），立即生效",
                Layer = layer,
                AppliedHot = true,
                RequiresRestart = false,
                PendingActivation = false,
                SlotId = slotId,
                CandidateId = candidateId,
                Manifest = manifest,
            };
        }

        var pending = new PendingUpdatePlan
        {
            SlotId = slotId,
            CandidateId = candidateId,
            Layer = layer,
            Policy = policy,
            IdleGraceSeconds = grace,
            Version = manifest.Version,
            Commit = manifest.Commit,
            DetachPlugins = detachPlugins,
            CreatedAtUtc = NowUtc(),
        };
        WritePending(pending);
        var state = ReadState();
        WriteState(state with
        {
            Status = policy == SelfUpdatePolicies.WhenIdle ? "WaitingIdle" : "ReadyForActivation",
            LastError = null,
        });
        ListAndPruneSlots();

        return new StageUpdateResponse
        {
            Success = true,
            Message = isHot
                ? $"已暂存（{layer}），等待激活"
                : $"已暂存（{layer}），等待激活策略：{policy}",
            Layer = layer,
            AppliedHot = false,
            RequiresRestart = !isHot,
            PendingActivation = true,
            SlotId = slotId,
            CandidateId = candidateId,
            Manifest = manifest,
            Pending = pending,
        };
    }

    private static string? ValidateManifest(UpdateManifest manifest, string sourceRoot)
    {
        if (manifest.SchemaVersion != 1)
        {
            return $"不支持的 manifest schemaVersion：{manifest.SchemaVersion}";
        }
        if (string.IsNullOrWhiteSpace(manifest.Version))
        {
            return "manifest.version 不能为空";
        }
        if (string.IsNullOrWhiteSpace(manifest.Entry?.Command))
        {
            return "manifest.entry.command 不能为空";
        }

        var currentArch = SelfUpdateRuntimeProbe.DetectArch();
        var manifestArch = SelfUpdateRuntimeProbe.NormalizeArch(manifest.Arch);
        if (!string.Equals(manifestArch, currentArch, StringComparison.OrdinalIgnoreCase))
        {
            return $"架构不匹配：更新包为 {manifest.Arch}，当前环境为 {currentArch}";
        }

        var currentLibc = SelfUpdateRuntimeProbe.DetectLibc();
        var manifestLibc = SelfUpdateRuntimeProbe.NormalizeLibc(manifest.Libc);
        if (!string.Equals(manifestLibc, currentLibc, StringComparison.OrdinalIgnoreCase))
        {
            return $"libc 不匹配：更新包为 {manifest.Libc}，当前环境为 {currentLibc}";
        }

        if (!string.IsNullOrWhiteSpace(manifest.MinBaseImageVersion))
        {
            var currentBase = ReadImageBaseVersionStatic();
            if (!string.IsNullOrWhiteSpace(currentBase)
                && SelfUpdateRuntimeProbe.CompareVersions(currentBase, manifest.MinBaseImageVersion) < 0)
            {
                return $"基础镜像版本过低：当前 {currentBase}，更新包要求 >= {manifest.MinBaseImageVersion}，请先升级镜像";
            }
        }

        var layers = manifest.Layers ?? new UpdateLayers();
        if (layers.Frontend is null && layers.Backend is null && (layers.Plugins is null || layers.Plugins.Count == 0))
        {
            return "manifest.layers 未声明任何变更层";
        }
        if (layers.Frontend is not null && !Directory.Exists(Path.Combine(sourceRoot, "wwwroot")))
        {
            return "更新包声明了前端层但缺少 wwwroot 目录";
        }
        if (layers.Backend is not null)
        {
            var binDir = Path.Combine(sourceRoot, "bin");
            if (!Directory.Exists(binDir) || !Directory.EnumerateFiles(binDir).Any())
            {
                return "更新包声明了后端层但缺少 bin 目录或可执行文件";
            }
        }
        if (layers.Plugins is { Count: > 0 })
        {
            foreach (var pluginId in layers.Plugins.Keys)
            {
                if (!IsSafeSlotId(pluginId) || !Directory.Exists(Path.Combine(sourceRoot, "plugins", pluginId)))
                {
                    return $"更新包声明的插件目录缺失或名称非法：{pluginId}";
                }
            }
        }
        return null;
    }

    private static string? ReadImageBaseVersionStatic()
    {
        var env = Environment.GetEnvironmentVariable("LWT_IMAGE_BASE_VERSION");
        if (!string.IsNullOrWhiteSpace(env))
        {
            return env.Trim();
        }
        try
        {
            return File.Exists("/app/IMAGE_BASE_VERSION") ? File.ReadAllText("/app/IMAGE_BASE_VERSION").Trim() : null;
        }
        catch
        {
            return null;
        }
    }

    private UpdateManifest? BuildLocalManifest(string root, string? versionLabel)
    {
        var wwwroot = Path.Combine(root, "wwwroot");
        var pluginsDir = Path.Combine(root, "plugins");
        var binDir = Path.Combine(root, "bin");

        UpdateFrontendLayer? frontend = null;
        if (Directory.Exists(wwwroot))
        {
            var (sha, count) = ComputeDirectoryDigest(wwwroot);
            frontend = new UpdateFrontendLayer { Sha256 = sha, FileCount = count };
        }

        Dictionary<string, string>? plugins = null;
        if (Directory.Exists(pluginsDir))
        {
            plugins = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var dir in Directory.EnumerateDirectories(pluginsDir))
            {
                var id = Path.GetFileName(dir);
                if (!IsSafeSlotId(id))
                {
                    continue;
                }
                var (sha, _) = ComputeDirectoryDigest(dir);
                plugins[id] = "sha256:" + sha;
            }
            if (plugins.Count == 0)
            {
                plugins = null;
            }
        }

        UpdateBackendLayer? backend = null;
        string runtimeMode = "aot";
        if (Directory.Exists(binDir) && Directory.EnumerateFiles(binDir, "*", SearchOption.AllDirectories).Any())
        {
            var (sha, _) = ComputeDirectoryDigest(binDir);
            var ptyPath = Path.Combine(binDir, "liblinuxwebtool_pty.so");
            backend = new UpdateBackendLayer
            {
                Sha256 = sha,
                PtyLibSha256 = File.Exists(ptyPath) ? ComputeFileSha256(ptyPath) : null,
            };
            if (File.Exists(Path.Combine(binDir, "LinuxWebTool.WebHost.dll")))
            {
                runtimeMode = "jit";
            }
        }

        if (frontend is null && plugins is null && backend is null)
        {
            return null;
        }

        return new UpdateManifest
        {
            SchemaVersion = 1,
            Version = string.IsNullOrWhiteSpace(versionLabel) ? $"local-{NowUtc():yyyyMMddHHmmss}" : versionLabel.Trim(),
            BuildTimeUtc = NowUtc(),
            Arch = SelfUpdateRuntimeProbe.DetectArch(),
            Libc = SelfUpdateRuntimeProbe.DetectLibc(),
            RuntimeMode = runtimeMode,
            Entry = new UpdateEntry
            {
                Command = runtimeMode == "jit" ? "./LinuxWebTool.WebHost.dll" : "./LinuxWebTool.WebHost",
                Args = [],
            },
            Layers = new UpdateLayers
            {
                Frontend = frontend,
                Plugins = plugins,
                Backend = backend,
            },
        };
    }

    private static string? FindManifestRoot(string stagingRoot)
    {
        if (File.Exists(Path.Combine(stagingRoot, "manifest.json")))
        {
            return stagingRoot;
        }
        var dirs = Directory.EnumerateDirectories(stagingRoot).ToArray();
        if (dirs.Length == 1 && File.Exists(Path.Combine(dirs[0], "manifest.json")))
        {
            return dirs[0];
        }
        return null;
    }


    private static bool IsSameOrChild(string candidate, string parent)
    {
        var normalizedCandidate = Path.GetFullPath(candidate).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        var normalizedParent = Path.GetFullPath(parent).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        if (string.Equals(normalizedCandidate, normalizedParent, StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }
        return normalizedCandidate.StartsWith(normalizedParent + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
    }


    private void TryDeleteStagingCandidate(string candidateId)
    {
        if (IsSafeSlotId(candidateId))
        {
            TryDeleteDirectory(Path.Combine(_stagingDir, candidateId));
        }
    }

    private string NewCandidateId(string prefix)
    {
        var id = $"{prefix}-{NowUtc():yyyyMMddHHmmss}-{Guid.NewGuid():N}";
        return id.Length > 64 ? id[..64] : id;
    }

    private string BuildSlotId(string version, string layer)
    {
        var sanitized = new string(version.Trim().TrimStart('v', 'V')
            .Select(ch => char.IsLetterOrDigit(ch) || ch is '.' or '-' or '_' ? ch : '-')
            .ToArray());
        if (sanitized.Length > 32)
        {
            sanitized = sanitized[..32];
        }
        if (string.IsNullOrWhiteSpace(sanitized))
        {
            sanitized = "update";
        }
        var layerTag = layer.Replace("+", "-").ToLowerInvariant();
        var id = $"slot-{sanitized}-{layerTag}-{NowUtc():yyyyMMddHHmmss}-{Guid.NewGuid():N}"[..^24];
        return id.Length > 100 ? id[..100] : id;
    }

    private static string? NormalizePolicy(string? policy)
    {
        if (string.IsNullOrWhiteSpace(policy))
        {
            return SelfUpdatePolicies.Manual;
        }
        var value = policy.Trim();
        if (string.Equals(value, SelfUpdatePolicies.WhenIdle, StringComparison.OrdinalIgnoreCase))
        {
            return SelfUpdatePolicies.WhenIdle;
        }
        if (string.Equals(value, SelfUpdatePolicies.Manual, StringComparison.OrdinalIgnoreCase))
        {
            return SelfUpdatePolicies.Manual;
        }
        if (string.Equals(value, SelfUpdatePolicies.Immediate, StringComparison.OrdinalIgnoreCase))
        {
            return SelfUpdatePolicies.Immediate;
        }
        return null;
    }

    private static StageUpdateResponse StageFailure(string message) => new()
    {
        Success = false,
        Message = message,
    };
}
