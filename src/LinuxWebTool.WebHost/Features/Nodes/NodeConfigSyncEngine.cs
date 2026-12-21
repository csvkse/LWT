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
public sealed partial class NodeConfigSyncEngine(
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
}
