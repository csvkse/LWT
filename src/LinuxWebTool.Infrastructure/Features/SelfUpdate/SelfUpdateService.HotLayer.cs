using LinuxWebTool.Contracts.Features.SelfUpdate.Contracts;
using LinuxWebTool.Infrastructure.Features.Plugins;

namespace LinuxWebTool.Infrastructure.Features.SelfUpdate;

public sealed partial class SelfUpdateService
{
    /// <summary>按 manifest 变更层执行 L1/L2 无损热更（释放槽位已复制完成）。</summary>
    private async Task ApplyHotFromReleaseAsync(string slotId, UpdateManifest manifest, CancellationToken cancellationToken)
    {
        var layers = manifest.Layers ?? new UpdateLayers();
        if (layers.Backend is not null)
        {
            throw new InvalidOperationException("包含后端变更的更新无法热应用，必须走 L3 槽位切换");
        }

        var applyFrontend = layers.Frontend is not null;
        var plugins = layers.Plugins is { Count: > 0 } ? layers.Plugins.Keys.ToArray() : [];
        if (!applyFrontend && plugins.Length == 0)
        {
            throw new InvalidOperationException("更新不包含可热应用的前端或插件层");
        }

        var state = ReadState();
        if (applyFrontend)
        {
            SwitchWwwrootLive(slotId);
        }

        if (plugins.Length > 0)
        {
            await ApplyPluginsAsync(slotId, plugins, cancellationToken).ConfigureAwait(false);
        }

        var oldHot = ResolveSlotLink("wwwroot-live");
        var layer = InferLayer(manifest);
        var next = state with
        {
            Status = "active_hot",
            ActiveLayer = layer,
            LastActivatedAtUtc = NowUtc().ToString("O"),
            RollbackReason = null,
            LastError = null,
            UpdatedAtUtc = NowUtc().ToString("O"),
        };
        if (applyFrontend)
        {
            var previousHot = state.ActiveHotSlotId ?? (string.Equals(oldHot, slotId, StringComparison.OrdinalIgnoreCase) ? null : oldHot);
            next = next with
            {
                PreviousHotSlotId = previousHot,
                ActiveHotSlotId = slotId,
            };
        }
        WriteState(next);
        _logger?.LogInformation("无损热更已应用：slot={SlotId}, layer={Layer}", slotId, layer);
    }

    /// <summary>原子切换 wwwroot-live 到目标槽位的前端目录（优先软链，Windows 无权限时降级目录复制）。</summary>
    private void SwitchWwwrootLive(string slotId)
    {
        var releaseWwwroot = Path.Combine(_releasesDir, slotId, "wwwroot");
        if (!Directory.Exists(releaseWwwroot))
        {
            throw new InvalidOperationException($"槽位 {slotId} 缺少 wwwroot 目录");
        }
        Directory.CreateDirectory(_runtimeDir);
        var stamp = Guid.NewGuid().ToString("N");
        var tempPath = Path.Combine(_runtimeDir, $".wwwroot-live.tmp-{stamp}");
        var backupPath = Path.Combine(_runtimeDir, $".wwwroot-live.bak-{stamp}");
        TryDeleteAny(tempPath);

        var createdLink = false;
        try
        {
            var relativeTarget = Path.Combine("releases", slotId, "wwwroot");
            Directory.CreateSymbolicLink(tempPath, relativeTarget);
            createdLink = true;
        }
        catch (Exception ex)
        {
            _logger?.LogDebug(ex, "创建 wwwroot-live 软链失败，降级为目录复制");
        }

        if (!createdLink)
        {
            CopyDirectory(releaseWwwroot, tempPath);
        }

        try
        {
            if (PathExists(WwwrootLivePath))
            {
                MovePath(WwwrootLivePath, backupPath);
            }
            try
            {
                Directory.Move(tempPath, WwwrootLivePath);
            }
            catch
            {
                if (PathExists(backupPath) && !PathExists(WwwrootLivePath))
                {
                    MovePath(backupPath, WwwrootLivePath);
                }
                throw;
            }
            TryDeleteAny(backupPath);
        }
        catch
        {
            TryDeleteAny(tempPath);
            throw;
        }
    }

    private async Task ApplyPluginsAsync(string slotId, string[] pluginIds, CancellationToken cancellationToken)
    {
        Directory.CreateDirectory(_pluginsRoot);
        foreach (var pluginId in pluginIds)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (!IsSafeSlotId(pluginId))
            {
                throw new InvalidOperationException($"非法插件标识：{pluginId}");
            }
            var sourceDir = Path.Combine(_releasesDir, slotId, "plugins", pluginId);
            if (!Directory.Exists(sourceDir))
            {
                throw new InvalidOperationException($"槽位 {slotId} 缺少插件目录：{pluginId}");
            }
            var targetDir = Path.Combine(_pluginsRoot, pluginId);
            var stamp = Guid.NewGuid().ToString("N");
            var tempDir = Path.Combine(_pluginsRoot, $".lwt-staging-{pluginId}-{stamp}");
            var backupDir = Path.Combine(_pluginsRoot, $".lwt-backup-{pluginId}-{stamp}");
            CopyDirectory(sourceDir, tempDir);

            try
            {
                if (Directory.Exists(targetDir) || File.Exists(targetDir))
                {
                    MovePath(targetDir, backupDir);
                }
                try
                {
                    Directory.Move(tempDir, targetDir);
                }
                catch
                {
                    if (PathExists(backupDir) && !PathExists(targetDir))
                    {
                        MovePath(backupDir, targetDir);
                    }
                    throw;
                }

                var restarted = await _pluginManager.RestartAsync(pluginId, cancellationToken).ConfigureAwait(false);
                if (!restarted)
                {
                    var (started, error) = await _pluginManager.StartWithResultAsync(pluginId, cancellationToken).ConfigureAwait(false);
                    if (!started)
                    {
                        throw new InvalidOperationException($"插件 {pluginId} 启动失败：{error ?? "未知错误"}");
                    }
                }
                TryDeleteDirectory(backupDir);
                _logger?.LogInformation("插件热更完成并已重启：{PluginId}", pluginId);
            }
            catch
            {
                TryDeleteDirectory(tempDir);
                if (PathExists(backupDir) && !PathExists(targetDir))
                {
                    try { MovePath(backupDir, targetDir); } catch { /* 恢复失败保留现场 */ }
                }
                throw;
            }
        }
    }

    private string? RestorePreviousHotFrontend(string? requestedTargetSlotId)
    {
        var state = ReadState();
        var targetSlotId = requestedTargetSlotId ?? state.PreviousHotSlotId;
        if (string.IsNullOrWhiteSpace(targetSlotId))
        {
            return null;
        }
        if (!IsSafeSlotId(targetSlotId) || !Directory.Exists(Path.Combine(_releasesDir, targetSlotId, "wwwroot")))
        {
            return null;
        }

        var previousHot = state.ActiveHotSlotId;
        SwitchWwwrootLive(targetSlotId);
        WriteState(state with
        {
            Status = "rolled_back_hot",
            ActiveLayer = "L1",
            ActiveHotSlotId = targetSlotId,
            PreviousHotSlotId = previousHot,
            RollbackReason = $"前端热更已回滚至槽位 {targetSlotId}",
            LastError = null,
            UpdatedAtUtc = NowUtc().ToString("O"),
        });
        return targetSlotId;
    }

    private static bool PathExists(string path) => Directory.Exists(path) || File.Exists(path);

    private static void MovePath(string source, string destination)
    {
        if (Directory.Exists(source))
        {
            Directory.Move(source, destination);
        }
        else
        {
            File.Move(source, destination, overwrite: true);
        }
    }

    private void TryDeleteAny(string path)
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
            else if (File.Exists(path))
            {
                File.Delete(path);
            }
        }
        catch (Exception ex)
        {
            _logger?.LogDebug(ex, "清理路径失败：{Path}", path);
        }
    }
}
