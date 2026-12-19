using System.Formats.Tar;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using LinuxWebTool.Infrastructure.Shared.Persistence;
using LinuxWebTool.Infrastructure.Shared.Support;
using LinuxWebTool.WebHost.Composition;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.WebHost.Features.Nodes;

/// <summary>
/// 配置同步快照与 P3 大体积运行时 Tar+Gzip 流式归档助手（零外部进程依赖，AOT 安全）。
/// </summary>
public sealed class NodeConfigSyncArchive(
    DataPaths dataPaths,
    DbConnectionFactory dbFactory,
    ILogger<NodeConfigSyncArchive> logger)
{
    private string SnapshotsRoot => Path.Combine(dataPaths.Root, "config-sync-snapshots");
    private string VolumesRoot => Path.Combine(dataPaths.Root, "plugins_data", "volumes");
    private const string RootHomePrefix = "/root";

    public string CreateSnapshot(
        string mode,
        string sourceNodeId,
        IReadOnlyList<string> scopes,
        IReadOnlyList<string> filesToBackup)
    {
        var snapshotId = $"snap-{DateTimeOffset.UtcNow:yyyyMMdd-HHmmss}-{RandomNumberGenerator.GetHexString(6).ToLowerInvariant()}";
        var snapDir = Path.Combine(SnapshotsRoot, snapshotId);
        var filesDir = Path.Combine(snapDir, "files");
        Directory.CreateDirectory(filesDir);

        // 1. SQLite VACUUM INTO 热备
        var dbBackupPath = Path.Combine(snapDir, "linuxweb.db");
        var hasDbBackup = false;
        try
        {
            using var conn = dbFactory.CreateConnection();
            conn.Open();
            using var cmd = conn.CreateCommand();
            var escaped = dbBackupPath.Replace("'", "''");
            cmd.CommandText = $"VACUUM INTO '{escaped}';";
            cmd.ExecuteNonQuery();
            hasDbBackup = File.Exists(dbBackupPath);
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "配置同步快照 SQLite VACUUM INTO 失败: {SnapshotId}", snapshotId);
        }

        // 2. 备份将被覆盖/删除的文件
        var backedUp = new List<string>();
        foreach (var rel in filesToBackup.Distinct(StringComparer.OrdinalIgnoreCase))
        {
            if (!NodeConfigSyncSchema.IsSafeRelativePath(rel) || NodeConfigSyncSchema.IsPermanentlyExcludedRelativePath(rel))
                continue;
            var src = Path.Combine(dataPaths.Root, rel.Replace('/', Path.DirectorySeparatorChar));
            if (!File.Exists(src)) continue;
            var dst = Path.Combine(filesDir, rel.Replace('/', Path.DirectorySeparatorChar));
            Directory.CreateDirectory(Path.GetDirectoryName(dst)!);
            File.Copy(src, dst, overwrite: true);
            backedUp.Add(rel.Replace('\\', '/'));
        }

        // 3. 写入快照清单
        var info = new ConfigSyncSnapshotInfo
        {
            SnapshotId = snapshotId,
            CreatedAt = DateTimeOffset.UtcNow,
            Mode = mode,
            SourceNodeId = sourceNodeId,
            Scopes = scopes,
            FileCount = backedUp.Count,
            HasDatabaseBackup = hasDbBackup,
            SizeBytes = ComputeDirectorySize(snapDir),
        };
        var manifestPath = Path.Combine(snapDir, "manifest.json");
        File.WriteAllBytes(manifestPath, JsonSerializer.SerializeToUtf8Bytes(info, AppJsonSerializerContext.Default.ConfigSyncSnapshotInfo));

        PruneOldSnapshots();
        return snapshotId;
    }

    public IReadOnlyList<ConfigSyncSnapshotInfo> ListSnapshots()
    {
        if (!Directory.Exists(SnapshotsRoot)) return [];
        var list = new List<ConfigSyncSnapshotInfo>();
        foreach (var dir in Directory.GetDirectories(SnapshotsRoot))
        {
            var manifest = Path.Combine(dir, "manifest.json");
            if (!File.Exists(manifest)) continue;
            try
            {
                var info = JsonSerializer.Deserialize(File.ReadAllBytes(manifest), AppJsonSerializerContext.Default.ConfigSyncSnapshotInfo);
                if (info is not null) list.Add(info);
            }
            catch (Exception ex)
            {
                logger.LogDebug(ex, "跳过损坏的快照清单: {Manifest}", manifest);
            }
        }
        return list.OrderByDescending(s => s.CreatedAt).ToList();
    }

    public (string? DbBackupPath, string FilesDir, ConfigSyncSnapshotInfo? Info) OpenSnapshot(string snapshotId)
    {
        if (string.IsNullOrWhiteSpace(snapshotId) || snapshotId.Contains('/') || snapshotId.Contains('\\') || snapshotId.Contains(".."))
            return (null, string.Empty, null);
        var snapDir = Path.Combine(SnapshotsRoot, snapshotId.Trim());
        var manifest = Path.Combine(snapDir, "manifest.json");
        if (!Directory.Exists(snapDir) || !File.Exists(manifest))
            return (null, string.Empty, null);
        var info = JsonSerializer.Deserialize(File.ReadAllBytes(manifest), AppJsonSerializerContext.Default.ConfigSyncSnapshotInfo);
        var dbPath = Path.Combine(snapDir, "linuxweb.db");
        return (File.Exists(dbPath) ? dbPath : null, Path.Combine(snapDir, "files"), info);
    }

    private void PruneOldSnapshots()
    {
        try
        {
            var snapshots = ListSnapshots();
            foreach (var old in snapshots.Skip(ConfigSyncConstants.MaxSnapshotsRetained))
            {
                var dir = Path.Combine(SnapshotsRoot, old.SnapshotId);
                if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
            }
        }
        catch (Exception ex)
        {
            logger.LogDebug(ex, "清理旧配置同步快照时出错");
        }
    }

    /// <summary>P3：将大体积工作台运行时与 /root Agent 工具链直接流式打包为 tar.gz。</summary>
    public async Task<(int FileCount, long Bytes, IReadOnlyList<string> IncludedRoots)> ExportRuntimeArchiveAsync(
        Stream output,
        bool includeRuntime,
        bool includeRootAgents,
        IReadOnlyList<string>? runtimePluginIds,
        CancellationToken ct)
    {
        var includedRoots = new List<string>();
        var fileCount = 0;
        long totalBytes = 0;

        await using (var gzip = new GZipStream(output, CompressionLevel.Fastest, leaveOpen: true))
        {
            await using (var tar = new TarWriter(gzip, TarEntryFormat.Pax, leaveOpen: true))
            {
                if (includeRuntime && Directory.Exists(VolumesRoot))
                {
                    var targets = (runtimePluginIds is { Count: > 0 }
                            ? runtimePluginIds
                            : NodeConfigSyncSchema.HeavyRuntimePluginIds.ToList())
                        .Where(id => !string.IsNullOrWhiteSpace(id) && !id.Contains('/') && !id.Contains(".."))
                        .Distinct(StringComparer.OrdinalIgnoreCase);

                    foreach (var pluginId in targets)
                    {
                        var dir = Path.Combine(VolumesRoot, pluginId);
                        if (!Directory.Exists(dir)) continue;
                        includedRoots.Add($"volumes/{pluginId}");
                        var (c, b) = await WriteDirectoryToTarAsync(tar, dir, $"data/plugins_data/volumes/{pluginId}", skipRuntimeIgnored: false, ct);
                        fileCount += c;
                        totalBytes += b;
                    }
                }

                if (includeRootAgents && Directory.Exists(RootHomePrefix))
                {
                    foreach (var rel in NodeConfigSyncSchema.DefaultRootAgentDirs)
                    {
                        var dir = Path.Combine(RootHomePrefix, rel.Replace('/', Path.DirectorySeparatorChar));
                        if (!Directory.Exists(dir)) continue;
                        includedRoots.Add($"root/{rel}");
                        var (c, b) = await WriteDirectoryToTarAsync(tar, dir, $"root/{rel}", skipRuntimeIgnored: true, ct);
                        fileCount += c;
                        totalBytes += b;
                    }
                }
            }

            if (fileCount == 0)
            {
                // Ensure an empty tar stream still emits the standard two 512-byte EOF blocks
                // so gzip produces a valid, decompressible empty .tar.gz archive instead of 0 bytes.
                await gzip.WriteAsync(new byte[1024], ct);
            }
            await gzip.FlushAsync(ct);
        }
        await output.FlushAsync(ct);

        return (fileCount, totalBytes, includedRoots);
    }

    /// <summary>P3：流式解包 tar.gz 到 plugins_data/volumes 或 /root（严格路径穿越与永久排除校验）。</summary>
    public async Task<ConfigSyncRuntimeStreamResult> ImportRuntimeArchiveAsync(Stream input, CancellationToken ct)
    {
        var transferredFiles = 0;
        long transferredBytes = 0;
        var skippedFiles = 0;
        var roots = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        await using var gzip = new GZipStream(input, CompressionMode.Decompress, leaveOpen: true);
        await using var tar = new TarReader(gzip, leaveOpen: true);

        while (await tar.GetNextEntryAsync(copyData: false, ct) is { } entry)
        {
            if (entry.EntryType is not (TarEntryType.RegularFile or TarEntryType.V7RegularFile))
                continue;

            var name = (entry.Name ?? string.Empty).Replace('\\', '/').TrimStart('/');
            if (!NodeConfigSyncSchema.IsSafeRelativePath(name))
            {
                skippedFiles++;
                continue;
            }

            string? destPath = null;
            if (name.StartsWith("data/plugins_data/volumes/", StringComparison.Ordinal))
            {
                var rel = name["data/".Length..];
                if (NodeConfigSyncSchema.IsPermanentlyExcludedRelativePath(rel))
                {
                    skippedFiles++;
                    continue;
                }
                destPath = Path.GetFullPath(Path.Combine(dataPaths.Root, rel.Replace('/', Path.DirectorySeparatorChar)));
                var allowedRoot = Path.GetFullPath(VolumesRoot);
                if (!destPath.StartsWith(allowedRoot + Path.DirectorySeparatorChar, StringComparison.Ordinal))
                {
                    skippedFiles++;
                    continue;
                }
                var segs = name["data/plugins_data/volumes/".Length..].Split('/', StringSplitOptions.RemoveEmptyEntries);
                if (segs.Length > 0) roots.Add($"volumes/{segs[0]}");
            }
            else if (name.StartsWith("root/", StringComparison.Ordinal))
            {
                var rel = name["root/".Length..];
                var allowedPrefix = NodeConfigSyncSchema.DefaultRootAgentDirs
                    .FirstOrDefault(p => rel.StartsWith(p + "/", StringComparison.Ordinal) || rel == p);
                if (allowedPrefix is null || IsExcludedRootAgentFile(rel))
                {
                    skippedFiles++;
                    continue;
                }
                destPath = Path.GetFullPath(Path.Combine(RootHomePrefix, rel.Replace('/', Path.DirectorySeparatorChar)));
                var allowedRoot = Path.GetFullPath(Path.Combine(RootHomePrefix, allowedPrefix.Replace('/', Path.DirectorySeparatorChar)));
                if (!destPath.StartsWith(allowedRoot + Path.DirectorySeparatorChar, StringComparison.Ordinal) && destPath != allowedRoot)
                {
                    skippedFiles++;
                    continue;
                }
                roots.Add($"root/{allowedPrefix}");
            }
            else
            {
                skippedFiles++;
                continue;
            }

            Directory.CreateDirectory(Path.GetDirectoryName(destPath)!);
            var tmpPath = destPath + ".sync-tmp";
            await using (var fs = new FileStream(tmpPath, FileMode.Create, FileAccess.Write, FileShare.None, 65536, useAsync: true))
            {
                if (entry.DataStream is not null)
                {
                    await entry.DataStream.CopyToAsync(fs, ct);
                }
                transferredBytes += fs.Length;
            }
            File.Move(tmpPath, destPath, overwrite: true);
            if (!OperatingSystem.IsWindows())
            {
                TryApplyUnixPermissions(destPath, entry.Mode);
            }
            transferredFiles++;
        }

        return new ConfigSyncRuntimeStreamResult
        {
            Success = true,
            TransferredFiles = transferredFiles,
            TransferredBytes = transferredBytes,
            SkippedFiles = skippedFiles,
            IncludedRoots = roots.OrderBy(x => x, StringComparer.OrdinalIgnoreCase).ToList(),
            Message = $"流式同步完成：{transferredFiles} 个文件（{transferredBytes / 1024.0 / 1024.0:F2} MiB），跳过 {skippedFiles} 个",
        };
    }

    private static async Task<(int Count, long Bytes)> WriteDirectoryToTarAsync(
        TarWriter tar,
        string rootDir,
        string tarPrefix,
        bool skipRuntimeIgnored,
        CancellationToken ct)
    {
        var count = 0;
        long bytes = 0;
        foreach (var file in Directory.EnumerateFiles(rootDir, "*", new EnumerationOptions
        {
            RecurseSubdirectories = true,
            IgnoreInaccessible = true,
            AttributesToSkip = FileAttributes.ReparsePoint,
        }))
        {
            ct.ThrowIfCancellationRequested();
            var rel = Path.GetRelativePath(rootDir, file).Replace('\\', '/');
            if (ShouldSkipArchiveRelativePath(rel, skipRuntimeIgnored)) continue;

            var tarName = $"{tarPrefix}/{rel}";
            try
            {
                var info = new FileInfo(file);
                if (!info.Exists) continue;
                var entry = new PaxTarEntry(TarEntryType.RegularFile, tarName)
                {
                    DataStream = File.OpenRead(file),
                };
                if (!OperatingSystem.IsWindows())
                {
                    entry.Mode = File.GetUnixFileMode(file);
                }
                await using (entry.DataStream)
                {
                    await tar.WriteEntryAsync(entry, ct);
                }
                count++;
                bytes += info.Length;
            }
            catch (IOException)
            {
                // 跳过并发删除或只读受阻的瞬时文件
            }
        }
        return (count, bytes);
    }

    private static bool ShouldSkipArchiveRelativePath(string rel, bool skipRuntimeIgnored)
    {
        var lower = rel.ToLowerInvariant();
        if (lower.EndsWith(".sock", StringComparison.Ordinal) ||
            lower.EndsWith(".pid", StringComparison.Ordinal) ||
            lower.EndsWith(".lock", StringComparison.Ordinal))
            return true;
        var fileName = Path.GetFileName(lower);
        if (NodeConfigSyncSchema.PermanentExcludedFiles.Contains(fileName)) return true;

        var segments = lower.Split('/', StringSplitOptions.RemoveEmptyEntries);
        foreach (var seg in segments.SkipLast(1))
        {
            if (seg is "run" or "logs" or ".cache" or "cache" or ".npm" or ".ssh" or "tmp" or "__pycache__")
                return true;
            if (skipRuntimeIgnored && seg is "node_modules")
                return true;
        }
        return false;
    }

    private static bool IsExcludedRootAgentFile(string rel) => ShouldSkipArchiveRelativePath(rel, skipRuntimeIgnored: true);

    private static void TryApplyUnixPermissions(string path, UnixFileMode mode)
    {
        if (OperatingSystem.IsWindows()) return;
        try
        {
            if (NodeConfigSyncSchema.IsUnixPrivateFile(path))
            {
                File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite);
            }
            else if (mode != UnixFileMode.None)
            {
                File.SetUnixFileMode(path, mode);
            }
        }
        catch
        {
            // 文件系统不支持 chmod 时忽略
        }
    }

    private static long ComputeDirectorySize(string dir)
    {
        if (!Directory.Exists(dir)) return 0;
        long total = 0;
        foreach (var f in Directory.EnumerateFiles(dir, "*", SearchOption.AllDirectories))
        {
            try { total += new FileInfo(f).Length; } catch { }
        }
        return total;
    }
}
