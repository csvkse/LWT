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

public sealed partial class NodeConfigSyncEngine
{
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
