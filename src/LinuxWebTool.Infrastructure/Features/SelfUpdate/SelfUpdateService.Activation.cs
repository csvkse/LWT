using LinuxWebTool.Contracts.Features.SelfUpdate.Contracts;
using Microsoft.Data.Sqlite;

namespace LinuxWebTool.Infrastructure.Features.SelfUpdate;

public sealed partial class SelfUpdateService
{
    private const string DbBackupRelativePath = "db-backup/linuxweb.db";
    private const string DetachPluginsMarkerName = ".detach-plugins-once";

    private string LiveDatabasePath => _dataPaths.PathFor("linuxweb.db");

    private string DetachPluginsMarkerPath => Path.Combine(_runtimeDir, DetachPluginsMarkerName);
    public async Task<ActivateUpdateResponse> ActivateAsync(ActivateUpdateRequest request, CancellationToken cancellationToken = default)
    {
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var pending = ReadPending();
            var slotId = string.IsNullOrWhiteSpace(request.SlotId) ? pending?.SlotId : request.SlotId.Trim();
            if (string.IsNullOrWhiteSpace(slotId) || !IsSafeSlotId(slotId))
            {
                return ActivateFailure("没有可激活的目标槽位");
            }
            var releaseDir = Path.Combine(_releasesDir, slotId);
            if (!Directory.Exists(releaseDir))
            {
                return ActivateFailure($"目标槽位不存在：{slotId}");
            }
            var manifest = ReadSlotManifest(slotId);
            if (manifest is null)
            {
                return ActivateFailure($"目标槽位缺少有效 manifest.json：{slotId}");
            }

            var layer = InferLayer(manifest);
            if (layer != "L3")
            {
                try
                {
                    await ApplyHotFromReleaseAsync(slotId, manifest, cancellationToken).ConfigureAwait(false);
                }
                catch (Exception ex)
                {
                    return ActivateFailure($"热更应用失败：{ex.Message}");
                }
                DeleteFileIfExists(PendingPath);
                DeleteFileIfExists(SwitchRequestPath);
                return new ActivateUpdateResponse
                {
                    Success = true,
                    Message = $"已应用无损热更（{layer}）",
                    State = "AppliedHot",
                    SlotId = slotId,
                    Stopping = false,
                    ExitCode = null,
                };
            }

            var explicitPolicy = string.IsNullOrWhiteSpace(request.Policy) ? null : NormalizePolicy(request.Policy);
            if (!string.IsNullOrWhiteSpace(request.Policy) && explicitPolicy is null)
            {
                return ActivateFailure($"无效的激活策略：{request.Policy}");
            }
            var effectivePolicy = explicitPolicy ?? pending?.Policy ?? SelfUpdatePolicies.Manual;
            if (NormalizePolicy(effectivePolicy) is null)
            {
                effectivePolicy = SelfUpdatePolicies.Manual;
            }
            var graceSeconds = Math.Clamp(request.IdleGraceSeconds ?? pending?.IdleGraceSeconds ?? 60, 0, 86400);
            var plan = new PendingUpdatePlan
            {
                SlotId = slotId,
                CandidateId = pending is not null && string.Equals(pending.SlotId, slotId, StringComparison.OrdinalIgnoreCase)
                    ? pending.CandidateId
                    : slotId,
                Layer = layer,
                Policy = effectivePolicy,
                IdleGraceSeconds = graceSeconds,
                Version = manifest.Version,
                Commit = manifest.Commit,
                DetachPlugins = request.DetachPlugins || pending?.DetachPlugins == true,
                CreatedAtUtc = pending?.CreatedAtUtc ?? NowUtc(),
            };
            var workloads = await _workloads.GetSnapshotAsync(cancellationToken).ConfigureAwait(false);

            if (effectivePolicy == SelfUpdatePolicies.WhenIdle)
            {
                WritePending(plan);
                var idleLongEnough = workloads.IsIdle
                    && workloads.IdleSinceUtc is { } idleSince
                    && (NowUtc() - idleSince).TotalSeconds >= graceSeconds;
                if (!idleLongEnough)
                {
                    var state = ReadState();
                    WriteState(state with
                    {
                        Status = "WaitingIdle",
                        ActiveLayer = state.ActiveLayer,
                        LastError = null,
                    });
                    return new ActivateUpdateResponse
                    {
                        Success = true,
                        Message = workloads.IsIdle
                            ? $"已设置为空闲自动激活，空闲宽限期 {graceSeconds} 秒"
                            : $"已设置为空闲自动激活，当前有 {workloads.TotalActive} 项活跃任务",
                        State = "WaitingIdle",
                        SlotId = slotId,
                        Stopping = false,
                        Pending = plan,
                        BlockingWorkloads = workloads.Items,
                    };
                }
            }
            else if (explicitPolicy == SelfUpdatePolicies.Manual)
            {
                WritePending(plan);
                var state = ReadState();
                WriteState(state with { Status = "WaitingManual", LastError = null });
                return new ActivateUpdateResponse
                {
                    Success = true,
                    Message = "已设置为手动确认激活",
                    State = "WaitingManual",
                    SlotId = slotId,
                    Stopping = false,
                    Pending = plan,
                    BlockingWorkloads = workloads.Items,
                };
            }
            else if (effectivePolicy != SelfUpdatePolicies.Immediate && !request.Force && !workloads.IsIdle)
            {
                var state = ReadState();
                WriteState(state with { Status = "WaitingManual", LastError = null });
                return new ActivateUpdateResponse
                {
                    Success = false,
                    Message = $"当前存在 {workloads.TotalActive} 项活跃任务，无法立即激活；可等待任务结束或使用 force=true 忽略",
                    State = "WaitingManual",
                    SlotId = slotId,
                    Stopping = false,
                    Pending = plan,
                    BlockingWorkloads = workloads.Items,
                };
            }

            if (!TryBackupDatabaseForSlot(slotId, out var backupRelativePath, out var backupSha256, out var backupError))
            {
                return ActivateFailure($"数据库热备失败：{backupError}");
            }

            if (plan.DetachPlugins)
            {
                try
                {
                    Directory.CreateDirectory(_runtimeDir);
                    File.WriteAllText(DetachPluginsMarkerPath, NowUtc().ToString("O"));
                }
                catch (Exception ex)
                {
                    _logger?.LogWarning(ex, "写入升级插件保活标记失败：{Path}", DetachPluginsMarkerPath);
                }
            }
            else
            {
                DeleteFileIfExists(DetachPluginsMarkerPath);
            }

            WritePending(plan);
            var healthTimeoutSeconds = string.Equals(manifest.RuntimeMode, "jit", StringComparison.OrdinalIgnoreCase) ? 90 : 45;
            var payload = new SwitchRequestPayload
            {
                TargetSlotId = slotId,
                RestoreDatabase = false,
                DatabasePath = LiveDatabasePath,
                BackupDbPath = backupRelativePath is null ? null : Path.Combine(_releasesDir, slotId, backupRelativePath),
                HealthTimeoutSeconds = healthTimeoutSeconds,
                RequestedBy = "SelfUpdateService",
                CreatedAtUtc = NowUtc(),
            };
            WriteJson(SwitchRequestPath, payload, SelfUpdateJsonContext.Default.SwitchRequestPayload);
            var current = ReadState();
            WriteState(current with { Status = "Switching", LastError = null });

            RequestGracefulStop(ExitCodeApplyUpgrade);
            return new ActivateUpdateResponse
            {
                Success = true,
                Message = "已写入切换请求，应用即将优雅退出并由 lwt-launcher 激活新槽位",
                State = "Switching",
                SlotId = slotId,
                Stopping = true,
                ExitCode = ExitCodeApplyUpgrade,
                Pending = plan,
            };
        }
        finally
        {
            _gate.Release();
        }
    }

    public async Task<RollbackUpdateResponse> RollbackAsync(RollbackUpdateRequest request, CancellationToken cancellationToken = default)
    {
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var state = ReadState();
            var requestedTarget = string.IsNullOrWhiteSpace(request.TargetSlotId) ? null : request.TargetSlotId.Trim();
            if (requestedTarget is not null && !IsSafeSlotId(requestedTarget))
            {
                return RollbackFailure($"非法的目标槽位：{requestedTarget}");
            }

            var targetManifest = requestedTarget is null ? null : ReadSlotManifest(requestedTarget);
            var targetIsHotFrontend = requestedTarget is not null
                && targetManifest is not null
                && targetManifest.Layers.Backend is null
                && targetManifest.Layers.Frontend is not null;
            var currentIsHotFrontend = state.ActiveLayer is "L1" or "L1+L2";
            if (targetIsHotFrontend || (requestedTarget is null && currentIsHotFrontend))
            {
                if (request.RestoreDatabase)
                {
                    return RollbackFailure("前端热更层不包含数据库快照，无法执行 restoreDatabase");
                }
                var restored = RestorePreviousHotFrontend(requestedTarget);
                if (restored is null)
                {
                    return RollbackFailure("没有可回滚的前端热更槽位");
                }
                DeleteFileIfExists(PendingPath);
                return new RollbackUpdateResponse
                {
                    Success = true,
                    Message = $"前端热更已回滚至槽位 {restored}",
                    TargetSlotId = restored,
                    RequiresRestart = false,
                    Stopping = false,
                };
            }

            var targetSlotId = requestedTarget ?? ResolveSlotLink("previous") ?? state.PreviousSlotId;
            if (string.IsNullOrWhiteSpace(targetSlotId) || !IsSafeSlotId(targetSlotId))
            {
                return RollbackFailure("没有可回滚的上一稳定槽位");
            }
            if (!Directory.Exists(Path.Combine(_releasesDir, targetSlotId)))
            {
                return RollbackFailure($"回滚目标槽位不存在：{targetSlotId}");
            }

            var workloads = await _workloads.GetSnapshotAsync(cancellationToken).ConfigureAwait(false);
            if (!request.Force && !workloads.IsIdle)
            {
                return RollbackFailure($"当前存在 {workloads.TotalActive} 项活跃任务，无法回滚；请等待任务结束或使用 force=true");
            }

            string? backupDbPath = null;
            if (request.RestoreDatabase)
            {
                backupDbPath = Path.Combine(_releasesDir, targetSlotId, "db-backup", "linuxweb.db");
                if (!File.Exists(backupDbPath))
                {
                    return RollbackFailure($"目标槽位 {targetSlotId} 缺少数据库快照，无法执行 restoreDatabase");
                }
                var shaPath = backupDbPath + ".sha256";
                if (File.Exists(shaPath))
                {
                    var expected = ReadTrimmedFile(shaPath)?.Split(' ', StringSplitOptions.RemoveEmptyEntries).FirstOrDefault();
                    if (SelfUpdateRuntimeProbe.IsValidSha256(expected)
                        && !string.Equals(ComputeFileSha256(backupDbPath), expected, StringComparison.OrdinalIgnoreCase))
                    {
                        return RollbackFailure("目标槽位数据库快照 SHA256 校验失败，拒绝恢复");
                    }
                }
            }

            var payload = new SwitchRequestPayload
            {
                TargetSlotId = targetSlotId,
                RestoreDatabase = request.RestoreDatabase,
                DatabasePath = request.RestoreDatabase ? LiveDatabasePath : null,
                BackupDbPath = backupDbPath,
                RequestedBy = "SelfUpdateService",
                CreatedAtUtc = NowUtc(),
            };
            WriteJson(SwitchRequestPath, payload, SelfUpdateJsonContext.Default.SwitchRequestPayload);
            WriteState(state with { Status = "Switching", LastError = null });

            RequestGracefulStop(ExitCodeRollback);
            return new RollbackUpdateResponse
            {
                Success = true,
                Message = "已写入回滚切换请求，应用即将优雅退出并由 lwt-launcher 回滚至上一稳定槽位",
                TargetSlotId = targetSlotId,
                RequiresRestart = true,
                Stopping = true,
                ExitCode = ExitCodeRollback,
            };
        }
        finally
        {
            _gate.Release();
        }
    }

    private void RequestGracefulStop(int exitCode)
    {
        Environment.ExitCode = exitCode;
        _ = Task.Run(async () =>
        {
            try
            {
                await Task.Delay(250).ConfigureAwait(false);
                _lifetime.StopApplication();
            }
            catch (Exception ex)
            {
                _logger?.LogWarning(ex, "触发优雅停机失败：exitCode={ExitCode}", exitCode);
            }
        });
    }

    /// <summary>
    /// 激活 L3 前使用 SQLite 原生 VACUUM INTO 执行在线一致性热备，并写入 .sha256 与槽位元数据。
    /// 当前宿主尚未创建数据库文件时视为无需备份。
    /// </summary>
    private bool TryBackupDatabaseForSlot(string slotId, out string? backupRelativePath, out string? sha256, out string? error)
    {
        backupRelativePath = null;
        sha256 = null;
        error = null;

        var liveDbPath = LiveDatabasePath;
        if (!File.Exists(liveDbPath))
        {
            return true;
        }

        var backupPath = Path.Combine(_releasesDir, slotId, "db-backup", "linuxweb.db");
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(backupPath)!);
            DeleteFileIfExists(backupPath);
            DeleteFileIfExists(backupPath + "-wal");
            DeleteFileIfExists(backupPath + "-shm");

            var escapedTarget = backupPath.Replace("'", "''");
            using (var connection = new SqliteConnection($"Data Source={liveDbPath};Mode=ReadWrite;Pooling=False;Default Timeout=30"))
            {
                connection.Open();
                using var command = connection.CreateCommand();
                command.CommandText = $"VACUUM INTO '{escapedTarget}';";
                command.ExecuteNonQuery();
            }

            if (!File.Exists(backupPath))
            {
                error = "VACUUM INTO 未生成目标备份文件";
                return false;
            }

            sha256 = ComputeFileSha256(backupPath);
            var shaLine = $"{sha256}  linuxweb.db\n";
            File.WriteAllText(backupPath + ".sha256", shaLine);
            backupRelativePath = DbBackupRelativePath;

            var manifest = ReadSlotManifest(slotId);
            if (manifest is not null)
            {
                var updated = manifest with
                {
                    DbBackupPath = backupRelativePath,
                    DbBackupSha256 = sha256,
                };
                WriteJson(Path.Combine(_releasesDir, slotId, "manifest.json"), updated, SelfUpdateJsonContext.Default.UpdateManifest);
            }

            _logger?.LogInformation("升级前数据库在线热备完成：slot={SlotId}, path={BackupPath}, sha256={Sha256}", slotId, backupPath, sha256);
            return true;
        }
        catch (Exception ex)
        {
            _logger?.LogWarning(ex, "升级前数据库在线热备失败：slot={SlotId}", slotId);
            error = ex.Message;
            return false;
        }
    }

    private static ActivateUpdateResponse ActivateFailure(string message) => new()
    {
        Success = false,
        Message = message,
        State = "Failed",
    };

    private static RollbackUpdateResponse RollbackFailure(string message) => new()
    {
        Success = false,
        Message = message,
    };
}
