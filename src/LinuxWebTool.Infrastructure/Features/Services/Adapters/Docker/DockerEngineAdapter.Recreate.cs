using System.Text.Json;
using System.Text.Json.Nodes;
using LinuxWebTool.Contracts.Features.Services.Contracts;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.Infrastructure.Features.Services.Adapters.Docker;

public sealed partial class DockerEngineAdapter
{
    public async Task<DockerRecreateResult> RecreateContainerAsync(
        string containerId,
        DockerRecreateContainerRequest request,
        CancellationToken cancellationToken = default)
    {
        var id = (containerId ?? request?.ContainerId ?? "").Trim();
        if (id.Length == 0) return FailRecreate("容器 ID 不能为空");
        if (request == null) return FailRecreate("请求体不能为空");

        InspectRaw? raw;
        try
        {
            raw = await GetInspectRawAsync(id, cancellationToken);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Recreate inspect failed for {ContainerId}", id);
            return FailRecreate("读取容器配置失败: " + ex.Message);
        }
        if (raw == null) return FailRecreate($"容器 [{id}] 不存在");
        if (IsSelfContainerId(raw.Detail.Id) || raw.Detail.IsSelfContainer)
        {
            return FailRecreate("禁止重建/升级 LWT 自身容器，请使用 deploy-remote.ps1 外部发布管线");
        }

        if (!TryBuildRecreatePayload(raw, request, out var payloadJson, out var error))
        {
            return FailRecreate(error);
        }

        var oldId = raw.Detail.Id;
        var name = raw.Detail.Name;
        if (string.IsNullOrWhiteSpace(name)) name = oldId[..Math.Min(12, oldId.Length)];
        var backupName = $"{name}-lwt-backup-{DateTimeOffset.UtcNow.ToUnixTimeSeconds()}";
        var stopTimeout = Math.Clamp(request.StopTimeoutSeconds, 1, 120);

        // 1) Stop old
        try
        {
            using var stopRes = await _longHttpClient.PostAsync($"/containers/{Uri.EscapeDataString(oldId)}/stop?t={stopTimeout}", null, cancellationToken);
            if (!stopRes.IsSuccessStatusCode && (int)stopRes.StatusCode != 304)
            {
                var err = await stopRes.Content.ReadAsStringAsync(cancellationToken);
                return FailRecreate($"停止旧容器失败: {ExtractDockerError(err)}");
            }
        }
        catch (Exception ex)
        {
            return FailRecreate("停止旧容器异常: " + ex.Message);
        }

        // 2) Rename old -> backup
        try
        {
            using var renameRes = await _longHttpClient.PostAsync(
                $"/containers/{Uri.EscapeDataString(oldId)}/rename?name={Uri.EscapeDataString(backupName)}",
                null,
                cancellationToken);
            if (!renameRes.IsSuccessStatusCode)
            {
                var err = await renameRes.Content.ReadAsStringAsync(cancellationToken);
                await TryStartContainerAsync(oldId, cancellationToken);
                return FailRecreate($"重命名旧容器失败: {ExtractDockerError(err)}");
            }
        }
        catch (Exception ex)
        {
            await TryStartContainerAsync(oldId, cancellationToken);
            return FailRecreate("重命名旧容器异常: " + ex.Message);
        }

        // 3) Create new
        string newId;
        try
        {
            using var createContent = new StringContent(payloadJson, System.Text.Encoding.UTF8, "application/json");
            using var createRes = await _longHttpClient.PostAsync(
                $"/containers/create?name={Uri.EscapeDataString(name)}",
                createContent,
                cancellationToken);
            var createBody = await createRes.Content.ReadAsStringAsync(cancellationToken);
            if (!createRes.IsSuccessStatusCode)
            {
                var rolled = await RollbackOldContainerAsync(oldId, name, null, cancellationToken);
                return new DockerRecreateResult
                {
                    Success = false,
                    RolledBack = rolled,
                    BackupContainerName = backupName,
                    Message = $"创建新容器失败: {ExtractDockerError(createBody)}" + (rolled ? "；已自动回滚恢复旧容器" : "；旧容器回滚失败，请人工检查备份容器 " + backupName)
                };
            }
            using var createDoc = JsonDocument.Parse(createBody);
            newId = createDoc.RootElement.TryGetProperty("Id", out var idEl) ? idEl.GetString() ?? "" : "";
            if (newId.Length == 0)
            {
                var rolled = await RollbackOldContainerAsync(oldId, name, null, cancellationToken);
                return new DockerRecreateResult
                {
                    Success = false,
                    RolledBack = rolled,
                    BackupContainerName = backupName,
                    Message = "Docker 未返回新容器 ID" + (rolled ? "；已自动回滚恢复旧容器" : "；旧容器回滚失败")
                };
            }
        }
        catch (Exception ex)
        {
            var rolled = await RollbackOldContainerAsync(oldId, name, null, cancellationToken);
            return new DockerRecreateResult
            {
                Success = false,
                RolledBack = rolled,
                BackupContainerName = backupName,
                Message = "创建新容器异常: " + ex.Message + (rolled ? "；已自动回滚恢复旧容器" : "；旧容器回滚失败")
            };
        }

        // 4) Start new
        try
        {
            using var startRes = await _longHttpClient.PostAsync($"/containers/{Uri.EscapeDataString(newId)}/start", null, cancellationToken);
            if (!startRes.IsSuccessStatusCode && (int)startRes.StatusCode != 304)
            {
                var err = await startRes.Content.ReadAsStringAsync(cancellationToken);
                var rolled = await RollbackOldContainerAsync(oldId, name, newId, cancellationToken);
                return new DockerRecreateResult
                {
                    Success = false,
                    RolledBack = rolled,
                    BackupContainerName = backupName,
                    NewContainerId = null,
                    Message = $"启动新容器失败: {ExtractDockerError(err)}" + (rolled ? "；已删除坏容器并自动回滚旧容器" : "；回滚失败，请人工检查备份容器 " + backupName)
                };
            }
        }
        catch (Exception ex)
        {
            var rolled = await RollbackOldContainerAsync(oldId, name, newId, cancellationToken);
            return new DockerRecreateResult
            {
                Success = false,
                RolledBack = rolled,
                BackupContainerName = backupName,
                Message = "启动新容器异常: " + ex.Message + (rolled ? "；已自动回滚旧容器" : "；回滚失败")
            };
        }

        // 5) Verify running / healthcheck
        var (verifyOk, verifyErr) = await VerifyContainerRunningAsync(newId, cancellationToken);
        if (!verifyOk)
        {
            var rolled = await RollbackOldContainerAsync(oldId, name, newId, cancellationToken);
            return new DockerRecreateResult
            {
                Success = false,
                RolledBack = rolled,
                BackupContainerName = backupName,
                Message = $"新容器健康探测失败: {verifyErr}" + (rolled ? "；已自动回滚旧容器" : "；回滚失败")
            };
        }

        // 6) Cleanup or keep backup
        if (!request.KeepBackup)
        {
            try
            {
                using var delRes = await _longHttpClient.DeleteAsync($"/containers/{Uri.EscapeDataString(oldId)}?force=true&v=false", cancellationToken);
                _ = delRes;
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "Failed to remove backup container {Backup}", backupName);
            }
        }

        return new DockerRecreateResult
        {
            Success = true,
            Message = $"容器 [{name}] 已安全重建并运行",
            NewContainerId = newId,
            BackupContainerName = request.KeepBackup ? backupName : null,
            RolledBack = false
        };
    }

    public async Task<DockerUpgradeResult> UpgradeContainerImageAsync(
        string containerId,
        DockerUpgradeContainerRequest request,
        CancellationToken cancellationToken = default)
    {
        var id = (containerId ?? request?.ContainerId ?? "").Trim();
        if (id.Length == 0) return FailUpgrade("容器 ID 不能为空");
        request ??= new DockerUpgradeContainerRequest();

        InspectRaw? raw;
        try
        {
            raw = await GetInspectRawAsync(id, cancellationToken);
        }
        catch (Exception ex)
        {
            return FailUpgrade("读取容器配置失败: " + ex.Message);
        }
        if (raw == null) return FailUpgrade($"容器 [{id}] 不存在");
        if (IsSelfContainerId(raw.Detail.Id) || raw.Detail.IsSelfContainer)
        {
            return FailUpgrade("禁止升级 LWT 自身容器，请使用 deploy-remote.ps1 外部发布管线");
        }

        var imageRef = (string.IsNullOrWhiteSpace(request.Image) ? raw.Detail.Image : request.Image!).Trim();
        if (imageRef.Length == 0) return FailUpgrade("无法解析容器镜像名称");
        if (imageRef.Contains(' ') || imageRef.Any(char.IsControl)) return FailUpgrade("镜像名称不合法");

        var (fromImage, tag, normalizedRef) = SplitImageReference(imageRef);
        if (fromImage.Length == 0) return FailUpgrade("镜像名称不合法");

        var oldImageId = raw.Detail.ImageId;

        // Pull latest image
        try
        {
            var pullUrl = $"/images/create?fromImage={Uri.EscapeDataString(fromImage)}";
            if (!string.IsNullOrEmpty(tag)) pullUrl += $"&tag={Uri.EscapeDataString(tag)}";
            using var pullRes = await _longHttpClient.PostAsync(pullUrl, null, cancellationToken);
            var pullBody = await pullRes.Content.ReadAsStringAsync(cancellationToken);
            if (!pullRes.IsSuccessStatusCode)
            {
                return FailUpgrade($"拉取镜像失败 ({(int)pullRes.StatusCode}): {ExtractDockerError(pullBody)}", oldImageId);
            }
            var pullError = TryExtractPullError(pullBody);
            if (!string.IsNullOrEmpty(pullError))
            {
                return FailUpgrade("拉取镜像失败: " + pullError, oldImageId);
            }
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Pull image failed for {Image}", normalizedRef);
            return FailUpgrade("拉取镜像异常: " + ex.Message, oldImageId);
        }

        // Resolve new image id
        string newImageId;
        try
        {
            using var imgRes = await _longHttpClient.GetAsync($"/images/{Uri.EscapeDataString(normalizedRef)}/json", cancellationToken);
            var imgBody = await imgRes.Content.ReadAsStringAsync(cancellationToken);
            if (!imgRes.IsSuccessStatusCode)
            {
                return FailUpgrade($"解析最新镜像 ID 失败: {ExtractDockerError(imgBody)}", oldImageId);
            }
            using var imgDoc = JsonDocument.Parse(imgBody);
            newImageId = imgDoc.RootElement.TryGetProperty("Id", out var idEl) ? idEl.GetString() ?? "" : "";
            if (newImageId.Length == 0)
            {
                return FailUpgrade("无法获取最新镜像 ID", oldImageId);
            }
        }
        catch (Exception ex)
        {
            return FailUpgrade("解析最新镜像 ID 异常: " + ex.Message, oldImageId);
        }

        if (string.Equals(oldImageId, newImageId, StringComparison.OrdinalIgnoreCase))
        {
            return new DockerUpgradeResult
            {
                Success = true,
                Upgraded = false,
                OldImageId = oldImageId,
                NewImageId = newImageId,
                Message = "已是最新镜像，容器未重启"
            };
        }

        var recreate = await RecreateContainerAsync(id, new DockerRecreateContainerRequest
        {
            Image = imageRef,
            KeepBackup = request.KeepBackup
        }, cancellationToken);

        if (!recreate.Success)
        {
            return new DockerUpgradeResult
            {
                Success = false,
                Upgraded = false,
                OldImageId = oldImageId,
                NewImageId = newImageId,
                BackupContainerName = recreate.BackupContainerName,
                RolledBack = recreate.RolledBack,
                Message = "镜像升级失败: " + recreate.Message
            };
        }

        return new DockerUpgradeResult
        {
            Success = true,
            Upgraded = true,
            OldImageId = oldImageId,
            NewImageId = newImageId,
            NewContainerId = recreate.NewContainerId,
            BackupContainerName = recreate.BackupContainerName,
            Message = "镜像已升级并安全重建容器"
        };
    }

    private async Task<(bool Ok, string Error)> VerifyContainerRunningAsync(string containerId, CancellationToken cancellationToken)
    {
        var deadline = DateTimeOffset.UtcNow.AddSeconds(30);
        while (true)
        {
            try
            {
                using var res = await _longHttpClient.GetAsync($"/containers/{Uri.EscapeDataString(containerId)}/json", cancellationToken);
                if (!res.IsSuccessStatusCode)
                {
                    return (false, $"无法读取新容器状态 ({(int)res.StatusCode})");
                }
                var json = await res.Content.ReadAsStringAsync(cancellationToken);
                using var doc = JsonDocument.Parse(json);
                if (!doc.RootElement.TryGetProperty("State", out var state) ||
                    !state.TryGetProperty("Running", out var runEl) ||
                    !runEl.GetBoolean())
                {
                    return (false, "新容器未处于运行状态");
                }

                string? health = null;
                if (state.TryGetProperty("Health", out var healthEl) &&
                    healthEl.TryGetProperty("Status", out var hs))
                {
                    health = hs.GetString();
                }

                if (string.IsNullOrEmpty(health))
                {
                    return (true, "");
                }
                if (string.Equals(health, "healthy", StringComparison.OrdinalIgnoreCase))
                {
                    return (true, "");
                }
                if (string.Equals(health, "unhealthy", StringComparison.OrdinalIgnoreCase))
                {
                    return (false, "容器健康检查状态为 unhealthy");
                }
                if (string.Equals(health, "none", StringComparison.OrdinalIgnoreCase))
                {
                    return (true, "");
                }
            }
            catch (Exception ex)
            {
                return (false, "读取容器状态异常: " + ex.Message);
            }

            if (DateTimeOffset.UtcNow >= deadline)
            {
                return (false, "容器健康检查 30 秒内未就绪");
            }
            await Task.Delay(1000, cancellationToken);
        }
    }

    private async Task<bool> RollbackOldContainerAsync(string oldId, string originalName, string? badNewId, CancellationToken cancellationToken)
    {
        if (!string.IsNullOrEmpty(badNewId))
        {
            try
            {
                using var delRes = await _longHttpClient.DeleteAsync($"/containers/{Uri.EscapeDataString(badNewId)}?force=true&v=false", cancellationToken);
                _ = delRes;
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "Rollback: failed to remove bad container {NewId}", badNewId);
            }
        }

        try
        {
            using var renameRes = await _longHttpClient.PostAsync(
                $"/containers/{Uri.EscapeDataString(oldId)}/rename?name={Uri.EscapeDataString(originalName)}",
                null,
                cancellationToken);
            if (!renameRes.IsSuccessStatusCode)
            {
                var err = await renameRes.Content.ReadAsStringAsync(cancellationToken);
                _logger.LogError("Rollback rename failed: {Error}", ExtractDockerError(err));
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Rollback rename failed for {OldId}", oldId);
        }

        return await TryStartContainerAsync(oldId, cancellationToken);
    }

    private async Task<bool> TryStartContainerAsync(string containerId, CancellationToken cancellationToken)
    {
        try
        {
            using var startRes = await _longHttpClient.PostAsync($"/containers/{Uri.EscapeDataString(containerId)}/start", null, cancellationToken);
            if (startRes.IsSuccessStatusCode || (int)startRes.StatusCode == 304) return true;
            var err = await startRes.Content.ReadAsStringAsync(cancellationToken);
            _logger.LogError("Rollback start failed: {Error}", ExtractDockerError(err));
            return false;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Rollback start failed for {Id}", containerId);
            return false;
        }
    }

    private (string FromImage, string Tag, string NormalizedRef) SplitImageReference(string imageRef)
    {
        var refTrim = imageRef.Trim();
        if (refTrim.Contains('@'))
        {
            return (refTrim, "", refTrim);
        }
        var lastSlash = refTrim.LastIndexOf('/');
        var lastColon = refTrim.LastIndexOf(':');
        if (lastColon > lastSlash)
        {
            var repo = refTrim[..lastColon];
            var tag = refTrim[(lastColon + 1)..];
            if (repo.Length == 0 || tag.Length == 0) return ("", "", "");
            return (repo, tag, $"{repo}:{tag}");
        }
        return (refTrim, "latest", $"{refTrim}:latest");
    }

    private static string TryExtractPullError(string body)
    {
        if (string.IsNullOrWhiteSpace(body)) return "";
        foreach (var line in body.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            try
            {
                using var doc = JsonDocument.Parse(line);
                var root = doc.RootElement;
                if (root.TryGetProperty("errorDetail", out var ed) && ed.TryGetProperty("message", out var msg))
                {
                    return msg.GetString() ?? "unknown error";
                }
                if (root.TryGetProperty("error", out var err))
                {
                    return err.GetString() ?? "unknown error";
                }
            }
            catch { }
        }
        return "";
    }

    private static string ExtractDockerError(string body)
    {
        if (string.IsNullOrWhiteSpace(body)) return "无错误详情";
        try
        {
            using var doc = JsonDocument.Parse(body);
            if (doc.RootElement.TryGetProperty("message", out var msg))
            {
                return msg.GetString() ?? body;
            }
        }
        catch { }
        var oneLine = body.Replace('\r', ' ').Replace('\n', ' ').Trim();
        return oneLine.Length > 300 ? oneLine[..300] : oneLine;
    }

    private static ServiceActionResult FailAction(string message) => new() { Success = false, Message = message };

    private static DockerRecreateResult FailRecreate(string message) => new() { Success = false, Message = message };

    private static DockerUpgradeResult FailUpgrade(string message, string oldImageId = "") => new()
    {
        Success = false,
        Upgraded = false,
        OldImageId = oldImageId,
        Message = message
    };
}
