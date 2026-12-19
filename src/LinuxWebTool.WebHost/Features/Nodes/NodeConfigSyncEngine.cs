using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Infrastructure.Features.RemoteHost.Security;
using LinuxWebTool.Infrastructure.Shared.Persistence;
using LinuxWebTool.Infrastructure.Shared.Support;
using LinuxWebTool.WebHost.Composition;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.WebHost.Features.Nodes;

/// <summary>
/// 本地节点配置同步核心引擎：
/// - 导出无损类型化 SQLite 切片 + 受控配置文件（AES-GCM 凭据解密进信封，预览永不回显明文）；
/// - Server-Side Dry-Run 预览（按业务主键比对：add / update / delete / unchanged / conflict / skip）；
/// - 原子 Apply（planDigest 防漂移 + VACUUM INTO 快照 + 单事务写入 + 目标端 master.key 重加密 + 可选插件热重启）；
/// - 快照回滚与 P3 大体积流式归档委托。
/// </summary>
public sealed class NodeConfigSyncEngine(
    DbConnectionFactory dbFactory,
    DataPaths dataPaths,
    HostCredentialProtector protector,
    NodeConfigSyncArchive archive,
    IPluginManager pluginManager,
    ILogger<NodeConfigSyncEngine> logger)
{
    public const string PlainCredentialEnvelopeColumn = "__PlainCredential";
    private const string RootHomePrefix = "/root";

    private string VolumesRoot => Path.Combine(dataPaths.Root, "plugins_data", "volumes");

    public ConfigSyncCatalogResponse GetCatalog(string localNodeId)
    {
        var volumes = new List<ConfigSyncPluginVolumeInfo>();
        if (Directory.Exists(VolumesRoot))
        {
            foreach (var dir in Directory.GetDirectories(VolumesRoot).OrderBy(d => d, StringComparer.OrdinalIgnoreCase))
            {
                var pluginId = Path.GetFileName(dir);
                if (string.IsNullOrWhiteSpace(pluginId)) continue;
                var (size, count, hasSecrets) = ScanPluginVolumeSummary(dir);
                volumes.Add(new ConfigSyncPluginVolumeInfo
                {
                    PluginId = pluginId,
                    SizeBytes = size,
                    FileCount = count,
                    IsHeavyRuntime = NodeConfigSyncSchema.HeavyRuntimePluginIds.Contains(pluginId),
                    HasSecrets = hasSecrets,
                });
            }
        }

        var rootDirs = new List<string>();
        if (Directory.Exists(RootHomePrefix))
        {
            foreach (var rel in NodeConfigSyncSchema.DefaultRootAgentDirs)
            {
                if (Directory.Exists(Path.Combine(RootHomePrefix, rel.Replace('/', Path.DirectorySeparatorChar))))
                    rootDirs.Add(rel);
            }
        }

        return new ConfigSyncCatalogResponse
        {
            NodeId = localNodeId,
            Domains = NodeConfigSyncSchema.DomainCatalog,
            PluginVolumes = volumes,
            RootAgentDirs = rootDirs,
            PermanentExclusions = NodeConfigSyncSchema.PermanentExclusionDescriptions,
        };
    }

    public ConfigSyncBundle ExportBundle(string sourceNodeId, ConfigSyncExportRequest request)
    {
        var scopes = NodeConfigSyncSchema.NormalizeScopes(
            request.Scopes,
            request.IncludeNetworkIdentity,
            request.IncludeAdmin);
        var scopeSet = new HashSet<string>(scopes, StringComparer.OrdinalIgnoreCase);
        var pluginFilter = NormalizePluginIds(request.PluginIds);

        var tables = new List<ConfigSyncTableSlice>();
        using (var conn = dbFactory.CreateConnection())
        {
            conn.Open();
            foreach (var spec in NodeConfigSyncSchema.Tables)
            {
                if (!scopeSet.Contains(spec.Domain)) continue;
                if (!TableExists(conn, spec.TableName)) continue;
                tables.Add(ExportTable(conn, spec, request.IncludeSecrets));
            }
        }

        var files = new List<ConfigSyncFileItem>();
        long totalBytes = 0;

        if (scopeSet.Contains(ConfigSyncConstants.ScopeMounts))
        {
            CollectDirectoryFiles(
                Path.Combine(dataPaths.Root, "mount-creds"),
                ConfigSyncConstants.ScopeMounts,
                "mount-creds",
                "mount-creds",
                request.IncludeSecrets,
                request.ManifestOnly,
                files,
                ref totalBytes);
        }

        if ((scopeSet.Contains(ConfigSyncConstants.ScopePluginsConfig) || scopeSet.Contains(ConfigSyncConstants.ScopeAgents))
            && Directory.Exists(VolumesRoot))
        {
            foreach (var dir in Directory.GetDirectories(VolumesRoot).OrderBy(d => d, StringComparer.OrdinalIgnoreCase))
            {
                var pluginId = Path.GetFileName(dir);
                if (string.IsNullOrWhiteSpace(pluginId)) continue;
                if (pluginFilter is not null && !pluginFilter.Contains(pluginId)) continue;

                var isAgentVol = pluginId.Equals("agents-hub", StringComparison.OrdinalIgnoreCase)
                    || pluginId.Equals("acp-http", StringComparison.OrdinalIgnoreCase)
                    || pluginId.Equals("container-ssh", StringComparison.OrdinalIgnoreCase);
                var isHeavy = NodeConfigSyncSchema.HeavyRuntimePluginIds.Contains(pluginId);

                // 重型运行时默认不进 JSON 轻量包，走 P3 流式归档
                if (isHeavy) continue;

                var domain = isAgentVol ? ConfigSyncConstants.ScopeAgents : ConfigSyncConstants.ScopePluginsConfig;
                if (!scopeSet.Contains(domain)) continue;

                CollectDirectoryFiles(
                    dir,
                    domain,
                    pluginId,
                    $"plugins_data/volumes/{pluginId}",
                    request.IncludeSecrets,
                    request.ManifestOnly,
                    files,
                    ref totalBytes);
            }
        }

        if (scopeSet.Contains(ConfigSyncConstants.ScopeAdmin) && request.IncludeSecrets)
        {
            var adminPath = dataPaths.PathFor("admin.json");
            if (File.Exists(adminPath))
            {
                var item = BuildFileItem(adminPath, ConfigSyncConstants.ScopeAdmin, "admin", "admin.json", true, request.ManifestOnly);
                if (item is not null && totalBytes + item.Size <= ConfigSyncConstants.MaxBundleTotalBytes)
                {
                    files.Add(item);
                    totalBytes += item.Size;
                }
            }
        }

        var draft = new ConfigSyncBundle
        {
            SchemaVersion = ConfigSyncConstants.SchemaVersion,
            SourceNodeId = sourceNodeId,
            ExportedAt = DateTimeOffset.UtcNow,
            IncludeSecrets = request.IncludeSecrets,
            Scopes = scopes,
            PluginIds = pluginFilter?.OrderBy(x => x, StringComparer.OrdinalIgnoreCase).ToList() ?? [],
            Tables = tables,
            Files = files,
        };
        return draft with { Sha256 = ComputeBundleDigest(draft) };
    }

    public ConfigSyncPreviewResponse Preview(
        string targetNodeId,
        ConfigSyncBundle bundle,
        string? rawMode,
        IReadOnlyList<ConfigSyncConflictDecision>? conflictDecisions,
        string direction = ConfigSyncConstants.DirectionPush)
    {
        var mode = NodeConfigSyncSchema.NormalizeMode(rawMode);
        var decisions = BuildDecisionMap(conflictDecisions);
        var warnings = new List<string>();
        var affectedPlugins = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        if (mode == ConfigSyncConstants.ModeReplaceFull)
            warnings.Add("全量替换模式将删除目标节点在选中域中多余的条目（永久排除 jwt-secret.key / master.key / ManagedNodes / 日志与监控快照）。");
        else if (mode == ConfigSyncConstants.ModeReplaceScope)
            warnings.Add("部分替换模式将清空并重写所选领域，未勾选领域不受影响。");

        if (!bundle.IncludeSecrets)
            warnings.Add("本次同步未包含凭据：新增条目凭据留空，更新条目将保留目标节点现有凭据。");

        var domainBuckets = new Dictionary<string, List<ConfigSyncItemDiff>>(StringComparer.OrdinalIgnoreCase);
        var domainSkippedSecrets = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        var domainBytes = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);

        void AddDiff(string domain, ConfigSyncItemDiff diff, long fileBytes = 0)
        {
            if (!domainBuckets.TryGetValue(domain, out var list))
            {
                list = [];
                domainBuckets[domain] = list;
            }
            list.Add(diff);
            if (fileBytes > 0)
                domainBytes[domain] = domainBytes.GetValueOrDefault(domain) + fileBytes;
        }

        // 1. SQLite 表 Diff
        using (var conn = dbFactory.CreateConnection())
        {
            conn.Open();
            foreach (var slice in bundle.Tables)
            {
                var spec = NodeConfigSyncSchema.FindTable(slice.TableName);
                if (spec is null || !TableExists(conn, spec.TableName)) continue;

                var localRows = ReadTableRowsByKey(conn, spec);
                var incomingKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

                foreach (var row in slice.Rows)
                {
                    var key = GetKeyString(row, spec.KeyColumn);
                    if (string.IsNullOrEmpty(key)) continue;
                    incomingKeys.Add(key);

                    var display = GetDisplayString(row, spec.DisplayColumn, key);
                    var itemKey = $"{spec.TableName}:{key}";

                    if (!localRows.TryGetValue(key, out var localRow))
                    {
                        var hasSec = RowHasSecret(row, spec, bundle.IncludeSecrets);
                        AddDiff(spec.Domain, new ConfigSyncItemDiff
                        {
                            Kind = spec.TableName,
                            Domain = spec.Domain,
                            ItemKey = itemKey,
                            DisplayName = display,
                            Action = "add",
                            HasSecret = hasSec,
                            SecretChanged = hasSec,
                            ChangedFields = row.Keys.Where(k => !k.Equals(PlainCredentialEnvelopeColumn, StringComparison.Ordinal)).OrderBy(k => k).ToList(),
                        });
                        if (spec.TableName.Equals("plugin_user_pref", StringComparison.OrdinalIgnoreCase))
                            affectedPlugins.Add(key);
                        continue;
                    }

                    var (changedFields, secretChanged, hasSecret) = DiffRow(spec, localRow, row, bundle.IncludeSecrets);
                    if (changedFields.Count == 0 && !secretChanged)
                    {
                        AddDiff(spec.Domain, new ConfigSyncItemDiff
                        {
                            Kind = spec.TableName,
                            Domain = spec.Domain,
                            ItemKey = itemKey,
                            DisplayName = display,
                            Action = "unchanged",
                            HasSecret = hasSecret,
                        });
                        continue;
                    }

                    var resolved = decisions.GetValueOrDefault(itemKey);
                    var action = mode == ConfigSyncConstants.ModeMerge
                        ? (resolved == "target" ? "skip" : resolved == "source" ? "update" : "conflict")
                        : "update";

                    if (spec.TableName.Equals("plugin_user_pref", StringComparison.OrdinalIgnoreCase) && action != "skip")
                        affectedPlugins.Add(key);

                    AddDiff(spec.Domain, new ConfigSyncItemDiff
                    {
                        Kind = spec.TableName,
                        Domain = spec.Domain,
                        ItemKey = itemKey,
                        DisplayName = display,
                        Action = action,
                        HasSecret = hasSecret,
                        SecretChanged = secretChanged,
                        ChangedFields = changedFields,
                        Resolution = resolved,
                    });
                }

                if (mode is ConfigSyncConstants.ModeReplaceScope or ConfigSyncConstants.ModeReplaceFull)
                {
                    foreach (var (localKey, localRow) in localRows)
                    {
                        if (incomingKeys.Contains(localKey)) continue;
                        AddDiff(spec.Domain, new ConfigSyncItemDiff
                        {
                            Kind = spec.TableName,
                            Domain = spec.Domain,
                            ItemKey = $"{spec.TableName}:{localKey}",
                            DisplayName = GetDisplayString(localRow, spec.DisplayColumn, localKey),
                            Action = "delete",
                        });
                    }
                }
            }
        }

        // 2. 文件 Diff
        var incomingPaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var file in bundle.Files)
        {
            if (!NodeConfigSyncSchema.IsSafeRelativePath(file.RelativePath) ||
                NodeConfigSyncSchema.IsPermanentlyExcludedRelativePath(file.RelativePath))
                continue;

            var normPath = file.RelativePath.Replace('\\', '/');
            incomingPaths.Add(normPath);
            var itemKey = $"file:{normPath}";

            if (file.IsSecret && !bundle.IncludeSecrets)
            {
                domainSkippedSecrets[file.Domain] = domainSkippedSecrets.GetValueOrDefault(file.Domain) + 1;
                AddDiff(file.Domain, new ConfigSyncItemDiff
                {
                    Kind = "file",
                    Domain = file.Domain,
                    ItemKey = itemKey,
                    DisplayName = normPath,
                    Action = "skip",
                    HasSecret = true,
                });
                continue;
            }

            var fullPath = Path.Combine(dataPaths.Root, normPath.Replace('/', Path.DirectorySeparatorChar));
            if (!File.Exists(fullPath))
            {
                if (!string.IsNullOrWhiteSpace(file.SubScope) && file.Domain is ConfigSyncConstants.ScopePluginsConfig or ConfigSyncConstants.ScopeAgents)
                    affectedPlugins.Add(file.SubScope);
                AddDiff(file.Domain, new ConfigSyncItemDiff
                {
                    Kind = "file",
                    Domain = file.Domain,
                    ItemKey = itemKey,
                    DisplayName = normPath,
                    Action = "add",
                    HasSecret = file.IsSecret,
                    SecretChanged = file.IsSecret,
                }, file.Size);
                continue;
            }

            var localHash = ComputeFileSha256(fullPath);
            if (string.Equals(localHash, file.Sha256, StringComparison.OrdinalIgnoreCase))
            {
                AddDiff(file.Domain, new ConfigSyncItemDiff
                {
                    Kind = "file",
                    Domain = file.Domain,
                    ItemKey = itemKey,
                    DisplayName = normPath,
                    Action = "unchanged",
                    HasSecret = file.IsSecret,
                });
                continue;
            }

            var resolved = decisions.GetValueOrDefault(itemKey);
            var action = mode == ConfigSyncConstants.ModeMerge
                ? (resolved == "target" ? "skip" : resolved == "source" ? "update" : "conflict")
                : "update";

            if (action != "skip" && !string.IsNullOrWhiteSpace(file.SubScope) &&
                file.Domain is ConfigSyncConstants.ScopePluginsConfig or ConfigSyncConstants.ScopeAgents)
                affectedPlugins.Add(file.SubScope);

            AddDiff(file.Domain, new ConfigSyncItemDiff
            {
                Kind = "file",
                Domain = file.Domain,
                ItemKey = itemKey,
                DisplayName = normPath,
                Action = action,
                HasSecret = file.IsSecret,
                SecretChanged = file.IsSecret,
                Resolution = resolved,
            }, action == "skip" ? 0 : file.Size);
        }

        // Replace 模式下统计目标端待删除的多余文件
        if (mode is ConfigSyncConstants.ModeReplaceScope or ConfigSyncConstants.ModeReplaceFull)
        {
            var localFiles = EnumerateLocalFilesForScopes(bundle.Scopes, bundle.PluginIds, bundle.IncludeSecrets);
            foreach (var (domain, subScope, relPath, _) in localFiles)
            {
                if (incomingPaths.Contains(relPath)) continue;
                AddDiff(domain, new ConfigSyncItemDiff
                {
                    Kind = "file",
                    Domain = domain,
                    ItemKey = $"file:{relPath}",
                    DisplayName = relPath,
                    Action = "delete",
                });
                if (!string.IsNullOrWhiteSpace(subScope) && domain is ConfigSyncConstants.ScopePluginsConfig or ConfigSyncConstants.ScopeAgents)
                    affectedPlugins.Add(subScope);
            }
        }

        var domainDiffs = domainBuckets
            .OrderBy(kv => kv.Key, StringComparer.OrdinalIgnoreCase)
            .Select(kv => new ConfigSyncDomainDiff
            {
                Domain = kv.Key,
                Label = NodeConfigSyncSchema.GetDomainLabel(kv.Key),
                Adds = kv.Value.Count(i => i.Action == "add"),
                Updates = kv.Value.Count(i => i.Action == "update"),
                Deletes = kv.Value.Count(i => i.Action == "delete"),
                Unchanged = kv.Value.Count(i => i.Action == "unchanged"),
                Conflicts = kv.Value.Count(i => i.Action == "conflict"),
                SkippedSecrets = domainSkippedSecrets.GetValueOrDefault(kv.Key),
                FileBytes = domainBytes.GetValueOrDefault(kv.Key),
                Items = kv.Value,
            })
            .ToList();

        var totalDeletes = domainDiffs.Sum(d => d.Deletes);
        var riskLevel = mode == ConfigSyncConstants.ModeReplaceFull ? "L3"
            : (totalDeletes > 0 || mode == ConfigSyncConstants.ModeReplaceScope || bundle.Scopes.Contains(ConfigSyncConstants.ScopeAdmin)) ? "L2"
            : "L2";

        var planDigest = ComputePlanDigest(bundle.Sha256, mode, decisions);

        return new ConfigSyncPreviewResponse
        {
            PlanDigest = planDigest,
            BundleSha256 = bundle.Sha256,
            Mode = mode,
            Direction = direction,
            SourceNodeId = bundle.SourceNodeId,
            TargetNodeId = targetNodeId,
            RiskLevel = riskLevel,
            RequireTypedTarget = mode == ConfigSyncConstants.ModeReplaceFull ? targetNodeId : null,
            IncludeSecrets = bundle.IncludeSecrets,
            TotalAdds = domainDiffs.Sum(d => d.Adds),
            TotalUpdates = domainDiffs.Sum(d => d.Updates),
            TotalDeletes = totalDeletes,
            TotalUnchanged = domainDiffs.Sum(d => d.Unchanged),
            TotalConflicts = domainDiffs.Sum(d => d.Conflicts),
            TotalFiles = bundle.Files.Count,
            TotalBytes = domainDiffs.Sum(d => d.FileBytes),
            AffectedPlugins = affectedPlugins.OrderBy(p => p, StringComparer.OrdinalIgnoreCase).ToList(),
            Warnings = warnings,
            Domains = domainDiffs,
        };
    }

    public async Task<ConfigSyncApplyResponse> ApplyAsync(
        string targetNodeId,
        ConfigSyncSelfApplyRequest request,
        CancellationToken ct)
    {
        var bundle = request.Bundle;
        var mode = NodeConfigSyncSchema.NormalizeMode(request.Mode);
        var decisions = BuildDecisionMap(request.ConflictDecisions);

        // 重新计算并校验 Bundle 摘要与 PlanDigest（防 TOCTOU 漂移）
        var actualBundleSha = ComputeBundleDigest(bundle with { Sha256 = string.Empty });
        if (!string.IsNullOrEmpty(bundle.Sha256) &&
            !string.Equals(actualBundleSha, bundle.Sha256, StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException("配置同步包 SHA-256 校验失败，内容可能已被篡改");
        }
        var canonicalBundle = bundle with { Sha256 = actualBundleSha };
        var expectedDigest = ComputePlanDigest(actualBundleSha, mode, decisions);
        if (!string.IsNullOrWhiteSpace(request.ExpectedPlanDigest) &&
            !string.Equals(request.ExpectedPlanDigest.Trim(), expectedDigest, StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException("计划摘要 planDigest 不匹配，请重新执行预检后再提交");
        }

        var preview = Preview(targetNodeId, canonicalBundle, mode, request.ConflictDecisions);

        // 写前自动创建回滚快照（SQLite VACUUM INTO + 受影响文件）
        var filesToBackup = preview.Domains
            .SelectMany(d => d.Items)
            .Where(i => i.Kind == "file" && i.Action is "update" or "delete" or "conflict")
            .Select(i => i.DisplayName)
            .ToList();
        var snapshotId = archive.CreateSnapshot(mode, canonicalBundle.SourceNodeId, canonicalBundle.Scopes, filesToBackup);

        var appliedRows = 0;
        var deletedRows = 0;
        var appliedFiles = 0;
        var deletedFiles = 0;
        var skippedItems = 0;
        var warnings = new List<string>();

        // 1. 单事务应用 SQLite 配置表
        using (var conn = dbFactory.CreateConnection())
        {
            conn.Open();
            using var tx = conn.BeginTransaction();
            foreach (var slice in canonicalBundle.Tables)
            {
                var spec = NodeConfigSyncSchema.FindTable(slice.TableName);
                if (spec is null || !TableExists(conn, spec.TableName)) continue;

                var localColumns = GetTableColumns(conn, spec.TableName);
                var localRows = ReadTableRowsByKey(conn, spec);
                var incomingKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

                foreach (var rawRow in slice.Rows)
                {
                    var key = GetKeyString(rawRow, spec.KeyColumn);
                    if (string.IsNullOrEmpty(key)) continue;
                    incomingKeys.Add(key);

                    var itemKey = $"{spec.TableName}:{key}";
                    var existsLocally = localRows.TryGetValue(key, out var existingRow);
                    if (existsLocally && decisions.GetValueOrDefault(itemKey) == "target" && mode == ConfigSyncConstants.ModeMerge)
                    {
                        skippedItems++;
                        continue;
                    }

                    var effectiveRow = PrepareRowForWrite(spec, rawRow, existingRow, localColumns, canonicalBundle.IncludeSecrets);
                    UpsertRow(conn, tx, spec, effectiveRow);
                    appliedRows++;
                }

                if (mode is ConfigSyncConstants.ModeReplaceScope or ConfigSyncConstants.ModeReplaceFull)
                {
                    foreach (var localKey in localRows.Keys)
                    {
                        if (incomingKeys.Contains(localKey)) continue;
                        DeleteRow(conn, tx, spec, localKey);
                        deletedRows++;
                    }
                }
            }
            tx.Commit();
        }

        // 2. 原子落盘配置文件
        var incomingPaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var file in canonicalBundle.Files)
        {
            if (!NodeConfigSyncSchema.IsSafeRelativePath(file.RelativePath) ||
                NodeConfigSyncSchema.IsPermanentlyExcludedRelativePath(file.RelativePath))
            {
                skippedItems++;
                continue;
            }
            var norm = file.RelativePath.Replace('\\', '/');
            incomingPaths.Add(norm);

            var itemKey = $"file:{norm}";
            if ((file.IsSecret && !canonicalBundle.IncludeSecrets) ||
                (mode == ConfigSyncConstants.ModeMerge && decisions.GetValueOrDefault(itemKey) == "target") ||
                file.ContentBase64 is null)
            {
                skippedItems++;
                continue;
            }

            var bytes = Convert.FromBase64String(file.ContentBase64);
            var actualSha = Convert.ToHexStringLower(SHA256.HashData(bytes));
            if (!string.Equals(actualSha, file.Sha256, StringComparison.OrdinalIgnoreCase))
            {
                warnings.Add($"文件校验失败已跳过: {norm}");
                skippedItems++;
                continue;
            }

            var destPath = Path.Combine(dataPaths.Root, norm.Replace('/', Path.DirectorySeparatorChar));
            Directory.CreateDirectory(Path.GetDirectoryName(destPath)!);
            var tmpPath = destPath + ".sync-tmp";
            await File.WriteAllBytesAsync(tmpPath, bytes, ct);
            File.Move(tmpPath, destPath, overwrite: true);
            if (!OperatingSystem.IsWindows() && (file.IsUnixPrivate || NodeConfigSyncSchema.IsUnixPrivateFile(norm)))
            {
                try { File.SetUnixFileMode(destPath, UnixFileMode.UserRead | UnixFileMode.UserWrite); } catch { }
            }
            appliedFiles++;
        }

        if (mode is ConfigSyncConstants.ModeReplaceScope or ConfigSyncConstants.ModeReplaceFull)
        {
            foreach (var (_, _, relPath, fullPath) in EnumerateLocalFilesForScopes(canonicalBundle.Scopes, canonicalBundle.PluginIds, canonicalBundle.IncludeSecrets))
            {
                if (incomingPaths.Contains(relPath)) continue;
                try
                {
                    if (File.Exists(fullPath))
                    {
                        File.Delete(fullPath);
                        deletedFiles++;
                    }
                }
                catch (Exception ex)
                {
                    warnings.Add($"删除文件失败 {relPath}: {ex.Message}");
                }
            }
        }

        // 3. 可选热重启受影响的运行中常驻插件（零容器重启）
        var restarted = new List<string>();
        if (request.RestartAffectedPlugins && preview.AffectedPlugins.Count > 0)
        {
            try
            {
                var allPlugins = await pluginManager.GetAllAsync(ct: ct);
                var runningIds = allPlugins
                    .Where(p => p.State == PluginState.Running)
                    .Select(p => p.Id)
                    .ToHashSet(StringComparer.OrdinalIgnoreCase);

                foreach (var pid in preview.AffectedPlugins)
                {
                    if (!runningIds.Contains(pid)) continue;
                    try
                    {
                        if (await pluginManager.RestartAsync(pid, ct))
                            restarted.Add(pid);
                    }
                    catch (Exception ex)
                    {
                        warnings.Add($"重启插件 {pid} 失败: {ex.Message}");
                    }
                }
            }
            catch (Exception ex)
            {
                warnings.Add($"读取运行中插件列表失败: {ex.Message}");
            }
        }

        return new ConfigSyncApplyResponse
        {
            Success = true,
            SnapshotId = snapshotId,
            PlanDigest = expectedDigest,
            Mode = mode,
            AppliedRows = appliedRows,
            DeletedRows = deletedRows,
            AppliedFiles = appliedFiles,
            DeletedFiles = deletedFiles,
            SkippedItems = skippedItems,
            RestartedPlugins = restarted,
            Warnings = warnings,
            Message = $"配置同步完成：写入 {appliedRows} 条记录 / 删除 {deletedRows} 条 / 写入 {appliedFiles} 个文件 / 删除 {deletedFiles} 个文件（快照 {snapshotId}）",
        };
    }

    public IReadOnlyList<ConfigSyncSnapshotInfo> ListSnapshots() => archive.ListSnapshots();

    public async Task<ConfigSyncRollbackResponse> RollbackAsync(string snapshotId, bool restartAffectedPlugins, CancellationToken ct)
    {
        var (dbBackupPath, filesDir, info) = archive.OpenSnapshot(snapshotId);
        if (info is null)
            throw new InvalidOperationException($"快照不存在或已损坏: {snapshotId}");

        var restoredTables = 0;
        var restoredFiles = 0;
        var affectedPlugins = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        if (dbBackupPath is not null)
        {
            var scopes = new HashSet<string>(info.Scopes, StringComparer.OrdinalIgnoreCase);
            using var backupConn = new SqliteConnection($"Data Source={dbBackupPath};Mode=ReadOnly");
            backupConn.Open();
            using var conn = dbFactory.CreateConnection();
            conn.Open();
            using var tx = conn.BeginTransaction();

            foreach (var spec in NodeConfigSyncSchema.Tables)
            {
                if (scopes.Count > 0 && !scopes.Contains(spec.Domain)) continue;
                if (!TableExists(backupConn, spec.TableName) || !TableExists(conn, spec.TableName)) continue;
                var localCols = GetTableColumns(conn, spec.TableName);
                var rows = ReadTableRowsByKey(backupConn, spec);
                using (var del = conn.CreateCommand())
                {
                    del.Transaction = tx;
                    del.CommandText = $"DELETE FROM {spec.TableName};";
                    del.ExecuteNonQuery();
                }
                foreach (var row in rows.Values)
                {
                    var filtered = row.Where(kv => localCols.Contains(kv.Key)).ToDictionary(kv => kv.Key, kv => kv.Value, StringComparer.OrdinalIgnoreCase);
                    UpsertRow(conn, tx, spec, filtered);
                }
                restoredTables++;
            }
            tx.Commit();
        }

        if (Directory.Exists(filesDir))
        {
            foreach (var file in Directory.EnumerateFiles(filesDir, "*", SearchOption.AllDirectories))
            {
                var rel = Path.GetRelativePath(filesDir, file).Replace('\\', '/');
                if (!NodeConfigSyncSchema.IsSafeRelativePath(rel) || NodeConfigSyncSchema.IsPermanentlyExcludedRelativePath(rel))
                    continue;
                var dst = Path.Combine(dataPaths.Root, rel.Replace('/', Path.DirectorySeparatorChar));
                Directory.CreateDirectory(Path.GetDirectoryName(dst)!);
                File.Copy(file, dst, overwrite: true);
                restoredFiles++;
                if (rel.StartsWith("plugins_data/volumes/", StringComparison.OrdinalIgnoreCase))
                {
                    var segs = rel["plugins_data/volumes/".Length..].Split('/', StringSplitOptions.RemoveEmptyEntries);
                    if (segs.Length > 0) affectedPlugins.Add(segs[0]);
                }
            }
        }

        var restarted = new List<string>();
        if (restartAffectedPlugins && affectedPlugins.Count > 0)
        {
            try
            {
                var all = await pluginManager.GetAllAsync(ct: ct);
                foreach (var p in all.Where(x => x.State == PluginState.Running && affectedPlugins.Contains(x.Id)))
                {
                    if (await pluginManager.RestartAsync(p.Id, ct)) restarted.Add(p.Id);
                }
            }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "回滚后重启插件失败: {SnapshotId}", snapshotId);
            }
        }

        return new ConfigSyncRollbackResponse
        {
            Success = true,
            SnapshotId = snapshotId,
            RestoredTables = restoredTables,
            RestoredFiles = restoredFiles,
            RestartedPlugins = restarted,
            Message = $"已回滚至快照 {snapshotId}（恢复 {restoredTables} 张表、{restoredFiles} 个文件）",
        };
    }

    private ConfigSyncTableSlice ExportTable(SqliteConnection conn, ConfigSyncTableSpec spec, bool includeSecrets)
    {
        var rawRows = ReadTableRowsByKey(conn, spec);
        var exported = new List<Dictionary<string, ConfigSyncCell>>(rawRows.Count);
        foreach (var row in rawRows.Values)
        {
            var copy = new Dictionary<string, ConfigSyncCell>(row, StringComparer.OrdinalIgnoreCase);
            if (spec.HasEncryptedRemoteHostCredential)
            {
                if (includeSecrets)
                {
                    var plain = protector.Decrypt(
                        GetText(row, "EncryptedCredential"),
                        GetText(row, "CredentialNonce"),
                        GetText(row, "CredentialTag"));
                    copy[PlainCredentialEnvelopeColumn] = ConfigSyncCell.FromText(plain);
                }
                copy["EncryptedCredential"] = ConfigSyncCell.Null;
                copy["CredentialNonce"] = ConfigSyncCell.Null;
                copy["CredentialTag"] = ConfigSyncCell.Null;
            }
            else if (!includeSecrets)
            {
                foreach (var col in spec.SecretColumns)
                {
                    if (copy.ContainsKey(col)) copy[col] = ConfigSyncCell.Null;
                }
            }
            exported.Add(copy);
        }

        return new ConfigSyncTableSlice
        {
            TableName = spec.TableName,
            Domain = spec.Domain,
            KeyColumn = spec.KeyColumn,
            SecretColumns = spec.SecretColumns,
            Rows = exported,
        };
    }

    private Dictionary<string, ConfigSyncCell> PrepareRowForWrite(
        ConfigSyncTableSpec spec,
        Dictionary<string, ConfigSyncCell> incoming,
        Dictionary<string, ConfigSyncCell>? existing,
        HashSet<string> localColumns,
        bool includeSecrets)
    {
        var target = new Dictionary<string, ConfigSyncCell>(StringComparer.OrdinalIgnoreCase);
        foreach (var (col, val) in incoming)
        {
            if (col.Equals(PlainCredentialEnvelopeColumn, StringComparison.Ordinal)) continue;
            if (!localColumns.Contains(col)) continue;
            target[col] = val;
        }

        if (spec.HasEncryptedRemoteHostCredential)
        {
            if (includeSecrets && incoming.TryGetValue(PlainCredentialEnvelopeColumn, out var plainCell) &&
                plainCell.Kind == "text" && !string.IsNullOrEmpty(plainCell.TextValue))
            {
                var (cipher, nonce, tag) = protector.Encrypt(plainCell.TextValue);
                target["EncryptedCredential"] = ConfigSyncCell.FromText(cipher);
                target["CredentialNonce"] = ConfigSyncCell.FromText(nonce);
                target["CredentialTag"] = ConfigSyncCell.FromText(tag);
            }
            else if (existing is not null)
            {
                foreach (var c in spec.SecretColumns)
                    if (existing.TryGetValue(c, out var oldVal)) target[c] = oldVal;
            }
        }
        else if (!includeSecrets && existing is not null)
        {
            foreach (var c in spec.SecretColumns)
                if (existing.TryGetValue(c, out var oldVal)) target[c] = oldVal;
        }

        return target;
    }

    private (List<string> ChangedFields, bool SecretChanged, bool HasSecret) DiffRow(
        ConfigSyncTableSpec spec,
        Dictionary<string, ConfigSyncCell> local,
        Dictionary<string, ConfigSyncCell> incoming,
        bool includeSecrets)
    {
        var changed = new List<string>();
        var secretSet = new HashSet<string>(spec.SecretColumns, StringComparer.OrdinalIgnoreCase);
        var secretChanged = false;
        var hasSecret = false;

        if (spec.HasEncryptedRemoteHostCredential)
        {
            var localPlain = protector.Decrypt(GetText(local, "EncryptedCredential"), GetText(local, "CredentialNonce"), GetText(local, "CredentialTag"));
            var inPlain = includeSecrets ? GetText(incoming, PlainCredentialEnvelopeColumn) : null;
            hasSecret = !string.IsNullOrEmpty(localPlain) || !string.IsNullOrEmpty(inPlain);
            if (includeSecrets && !string.Equals(localPlain ?? string.Empty, inPlain ?? string.Empty, StringComparison.Ordinal))
            {
                secretChanged = true;
                changed.Add("Credential");
            }
        }

        foreach (var (col, inVal) in incoming)
        {
            if (col.Equals(PlainCredentialEnvelopeColumn, StringComparison.Ordinal)) continue;
            if (ConfigSyncTableSpec.VolatileColumns.Contains(col)) continue;
            if (col.Equals(spec.KeyColumn, StringComparison.OrdinalIgnoreCase)) continue;
            if (secretSet.Contains(col))
            {
                if (spec.HasEncryptedRemoteHostCredential) continue;
                var lVal = local.GetValueOrDefault(col) ?? ConfigSyncCell.Null;
                if (CellHasContent(inVal) || CellHasContent(lVal)) hasSecret = true;
                if (includeSecrets && !CellsEqual(lVal, inVal))
                {
                    secretChanged = true;
                    changed.Add(col);
                }
                continue;
            }
            var localVal = local.GetValueOrDefault(col) ?? ConfigSyncCell.Null;
            if (!CellsEqual(localVal, inVal)) changed.Add(col);
        }

        changed.Sort(StringComparer.OrdinalIgnoreCase);
        return (changed, secretChanged, hasSecret);
    }

    private static bool RowHasSecret(Dictionary<string, ConfigSyncCell> row, ConfigSyncTableSpec spec, bool includeSecrets)
    {
        if (!includeSecrets) return false;
        if (spec.HasEncryptedRemoteHostCredential)
            return !string.IsNullOrEmpty(GetText(row, PlainCredentialEnvelopeColumn));
        return spec.SecretColumns.Any(c => row.TryGetValue(c, out var v) && CellHasContent(v));
    }

    private void CollectDirectoryFiles(
        string absDir,
        string domain,
        string subScope,
        string relPrefix,
        bool includeSecrets,
        bool manifestOnly,
        List<ConfigSyncFileItem> dest,
        ref long totalBytes)
    {
        if (!Directory.Exists(absDir)) return;
        foreach (var file in Directory.EnumerateFiles(absDir, "*", new EnumerationOptions
        {
            RecurseSubdirectories = true,
            IgnoreInaccessible = true,
            AttributesToSkip = FileAttributes.ReparsePoint,
        }))
        {
            var relInDir = Path.GetRelativePath(absDir, file).Replace('\\', '/');
            var rel = $"{relPrefix}/{relInDir}";
            if (ShouldSkipLightweightFile(relInDir, rel)) continue;
            var isSecret = NodeConfigSyncSchema.IsSecretFileName(Path.GetFileName(file));
            if (isSecret && !includeSecrets)
            {
                var info = new FileInfo(file);
                dest.Add(new ConfigSyncFileItem
                {
                    Domain = domain,
                    SubScope = subScope,
                    RelativePath = rel,
                    Size = info.Length,
                    Sha256 = string.Empty,
                    IsSecret = true,
                    IsUnixPrivate = true,
                });
                continue;
            }
            var item = BuildFileItem(file, domain, subScope, rel, isSecret, manifestOnly);
            if (item is null) continue;
            if (totalBytes + item.Size > ConfigSyncConstants.MaxBundleTotalBytes) continue;
            dest.Add(item);
            totalBytes += item.Size;
        }
    }

    private static ConfigSyncFileItem? BuildFileItem(string absPath, string domain, string subScope, string rel, bool isSecret, bool manifestOnly)
    {
        try
        {
            var info = new FileInfo(absPath);
            if (!info.Exists || info.Length > ConfigSyncConstants.MaxLightweightFileBytes) return null;
            var bytes = File.ReadAllBytes(absPath);
            return new ConfigSyncFileItem
            {
                Domain = domain,
                SubScope = subScope,
                RelativePath = rel.Replace('\\', '/'),
                Size = bytes.Length,
                Sha256 = Convert.ToHexStringLower(SHA256.HashData(bytes)),
                IsSecret = isSecret,
                IsUnixPrivate = NodeConfigSyncSchema.IsUnixPrivateFile(rel),
                ContentBase64 = manifestOnly ? null : Convert.ToBase64String(bytes),
            };
        }
        catch
        {
            return null;
        }
    }

    private List<(string Domain, string SubScope, string RelPath, string FullPath)> EnumerateLocalFilesForScopes(
        IReadOnlyList<string> scopes,
        IReadOnlyList<string> pluginIds,
        bool includeSecrets)
    {
        var scopeSet = new HashSet<string>(scopes, StringComparer.OrdinalIgnoreCase);
        var pluginFilter = NormalizePluginIds(pluginIds);
        var results = new List<(string, string, string, string)>();

        void AddDir(string absDir, string domain, string subScope, string relPrefix)
        {
            if (!Directory.Exists(absDir)) return;
            foreach (var file in Directory.EnumerateFiles(absDir, "*", new EnumerationOptions
            {
                RecurseSubdirectories = true,
                IgnoreInaccessible = true,
                AttributesToSkip = FileAttributes.ReparsePoint,
            }))
            {
                var relInDir = Path.GetRelativePath(absDir, file).Replace('\\', '/');
                var rel = $"{relPrefix}/{relInDir}";
                if (ShouldSkipLightweightFile(relInDir, rel)) continue;
                if (!includeSecrets && NodeConfigSyncSchema.IsSecretFileName(Path.GetFileName(file))) continue;
                results.Add((domain, subScope, rel, file));
            }
        }

        if (scopeSet.Contains(ConfigSyncConstants.ScopeMounts))
            AddDir(Path.Combine(dataPaths.Root, "mount-creds"), ConfigSyncConstants.ScopeMounts, "mount-creds", "mount-creds");

        if ((scopeSet.Contains(ConfigSyncConstants.ScopePluginsConfig) || scopeSet.Contains(ConfigSyncConstants.ScopeAgents)) && Directory.Exists(VolumesRoot))
        {
            foreach (var dir in Directory.GetDirectories(VolumesRoot))
            {
                var pid = Path.GetFileName(dir);
                if (string.IsNullOrWhiteSpace(pid) || NodeConfigSyncSchema.HeavyRuntimePluginIds.Contains(pid)) continue;
                if (pluginFilter is not null && !pluginFilter.Contains(pid)) continue;
                var isAgentVol = pid.Equals("agents-hub", StringComparison.OrdinalIgnoreCase)
                    || pid.Equals("acp-http", StringComparison.OrdinalIgnoreCase)
                    || pid.Equals("container-ssh", StringComparison.OrdinalIgnoreCase);
                var domain = isAgentVol ? ConfigSyncConstants.ScopeAgents : ConfigSyncConstants.ScopePluginsConfig;
                if (scopeSet.Contains(domain)) AddDir(dir, domain, pid, $"plugins_data/volumes/{pid}");
            }
        }
        return results;
    }

    private static bool ShouldSkipLightweightFile(string relInDir, string fullRel)
    {
        if (NodeConfigSyncSchema.IsPermanentlyExcludedRelativePath(fullRel)) return true;
        var parts = relInDir.Split('/', StringSplitOptions.RemoveEmptyEntries);
        foreach (var seg in parts.SkipLast(1))
        {
            if (NodeConfigSyncSchema.IgnoredSubDirs.Contains(seg)) return true;
        }
        return false;
    }

    private static (long Size, int Count, bool HasSecrets) ScanPluginVolumeSummary(string dir)
    {
        long size = 0;
        var count = 0;
        var hasSecrets = false;
        foreach (var f in Directory.EnumerateFiles(dir, "*", new EnumerationOptions
        {
            RecurseSubdirectories = true,
            IgnoreInaccessible = true,
            AttributesToSkip = FileAttributes.ReparsePoint,
        }))
        {
            var name = Path.GetFileName(f);
            if (NodeConfigSyncSchema.IsSecretFileName(name)) hasSecrets = true;
            try { size += new FileInfo(f).Length; count++; } catch { }
        }
        return (size, count, hasSecrets);
    }

    private static Dictionary<string, string> BuildDecisionMap(IReadOnlyList<ConfigSyncConflictDecision>? decisions)
    {
        var map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (decisions is null) return map;
        foreach (var d in decisions)
        {
            if (string.IsNullOrWhiteSpace(d.ItemKey)) continue;
            var res = (d.Resolution ?? string.Empty).Trim().ToLowerInvariant();
            if (res is "source" or "target") map[d.ItemKey.Trim()] = res;
        }
        return map;
    }

    private static HashSet<string>? NormalizePluginIds(IReadOnlyList<string>? ids)
    {
        if (ids is null || ids.Count == 0) return null;
        var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var id in ids)
        {
            var t = id?.Trim();
            if (!string.IsNullOrEmpty(t) && !t.Contains('/') && !t.Contains("..")) set.Add(t);
        }
        return set.Count == 0 ? null : set;
    }

    public static string ComputeBundleDigest(ConfigSyncBundle bundle)
    {
        var canonical = JsonSerializer.SerializeToUtf8Bytes(
            bundle with { Sha256 = string.Empty, ExportedAt = DateTimeOffset.UnixEpoch },
            AppJsonSerializerContext.Default.ConfigSyncBundle);
        return Convert.ToHexStringLower(SHA256.HashData(canonical));
    }

    public static string ComputePlanDigest(string bundleSha, string mode, Dictionary<string, string> decisions)
    {
        var sb = new StringBuilder();
        sb.Append(bundleSha).Append('|').Append(mode);
        foreach (var kv in decisions.OrderBy(x => x.Key, StringComparer.OrdinalIgnoreCase))
            sb.Append('|').Append(kv.Key).Append('=').Append(kv.Value);
        return Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(sb.ToString())));
    }

    private static string ComputeFileSha256(string path)
    {
        using var fs = File.OpenRead(path);
        return Convert.ToHexStringLower(SHA256.HashData(fs));
    }

    private static bool TableExists(SqliteConnection conn, string tableName)
    {
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT 1 FROM sqlite_master WHERE type='table' AND name=$name LIMIT 1;";
        cmd.Parameters.AddWithValue("$name", tableName);
        return cmd.ExecuteScalar() is not null;
    }

    private static HashSet<string> GetTableColumns(SqliteConnection conn, string tableName)
    {
        var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        using var cmd = conn.CreateCommand();
        cmd.CommandText = $"PRAGMA table_info({tableName});";
        using var reader = cmd.ExecuteReader();
        while (reader.Read()) set.Add(reader.GetString(1));
        return set;
    }

    private static Dictionary<string, Dictionary<string, ConfigSyncCell>> ReadTableRowsByKey(SqliteConnection conn, ConfigSyncTableSpec spec)
    {
        var map = new Dictionary<string, Dictionary<string, ConfigSyncCell>>(StringComparer.OrdinalIgnoreCase);
        using var cmd = conn.CreateCommand();
        cmd.CommandText = $"SELECT * FROM {spec.TableName};";
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            var row = new Dictionary<string, ConfigSyncCell>(StringComparer.OrdinalIgnoreCase);
            for (var i = 0; i < reader.FieldCount; i++)
            {
                var name = reader.GetName(i);
                if (reader.IsDBNull(i)) row[name] = ConfigSyncCell.Null;
                else
                {
                    var ft = reader.GetFieldType(i);
                    if (ft == typeof(long) || ft == typeof(int)) row[name] = ConfigSyncCell.FromInt(reader.GetInt64(i));
                    else if (ft == typeof(double) || ft == typeof(float)) row[name] = ConfigSyncCell.FromReal(reader.GetDouble(i));
                    else if (ft == typeof(byte[])) row[name] = ConfigSyncCell.FromBlob((byte[])reader.GetValue(i));
                    else row[name] = ConfigSyncCell.FromText(reader.GetValue(i)?.ToString());
                }
            }
            var key = GetKeyString(row, spec.KeyColumn);
            if (!string.IsNullOrEmpty(key)) map[key] = row;
        }
        return map;
    }

    private static void UpsertRow(SqliteConnection conn, SqliteTransaction tx, ConfigSyncTableSpec spec, Dictionary<string, ConfigSyncCell> row)
    {
        if (row.Count == 0) return;
        var cols = row.Keys.ToList();
        var colList = string.Join(", ", cols);
        var paramList = string.Join(", ", cols.Select((_, i) => $"$p{i}"));
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = $"INSERT OR REPLACE INTO {spec.TableName} ({colList}) VALUES ({paramList});";
        for (var i = 0; i < cols.Count; i++)
        {
            var val = row[cols[i]];
            object dbVal = val.Kind switch
            {
                "int" => val.IntValue ?? 0L,
                "real" => val.RealValue ?? 0d,
                "text" => val.TextValue ?? string.Empty,
                "blob" => val.BlobBase64 is null ? DBNull.Value : Convert.FromBase64String(val.BlobBase64),
                _ => DBNull.Value,
            };
            cmd.Parameters.AddWithValue($"$p{i}", dbVal);
        }
        cmd.ExecuteNonQuery();
    }

    private static void DeleteRow(SqliteConnection conn, SqliteTransaction tx, ConfigSyncTableSpec spec, string key)
    {
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = $"DELETE FROM {spec.TableName} WHERE {spec.KeyColumn} = $k;";
        cmd.Parameters.AddWithValue("$k", key);
        cmd.ExecuteNonQuery();
    }

    private static string GetKeyString(Dictionary<string, ConfigSyncCell> row, string col) =>
        GetText(row, col) ?? string.Empty;

    private static string GetDisplayString(Dictionary<string, ConfigSyncCell> row, string col, string fallback)
    {
        var v = GetText(row, col);
        return string.IsNullOrWhiteSpace(v) ? fallback : v;
    }

    private static string? GetText(Dictionary<string, ConfigSyncCell> row, string col)
    {
        if (!row.TryGetValue(col, out var c) || c.Kind == "null") return null;
        return c.Kind switch
        {
            "text" => c.TextValue,
            "int" => c.IntValue?.ToString(),
            "real" => c.RealValue?.ToString(),
            _ => null,
        };
    }

    private static bool CellHasContent(ConfigSyncCell cell) => cell.Kind switch
    {
        "text" => !string.IsNullOrEmpty(cell.TextValue),
        "blob" => !string.IsNullOrEmpty(cell.BlobBase64),
        "int" => cell.IntValue.HasValue,
        "real" => cell.RealValue.HasValue,
        _ => false,
    };

    private static bool CellsEqual(ConfigSyncCell a, ConfigSyncCell b) =>
        a.Kind == b.Kind &&
        a.TextValue == b.TextValue &&
        a.IntValue == b.IntValue &&
        a.RealValue == b.RealValue &&
        a.BlobBase64 == b.BlobBase64;
}
