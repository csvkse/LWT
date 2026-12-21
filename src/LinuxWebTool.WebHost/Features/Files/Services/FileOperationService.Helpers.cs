using System.Formats.Tar;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Text;
using LinuxWebTool.WebHost.Composition;
using LinuxWebTool.WebHost.Features.Files.Adapters;
using LinuxWebTool.WebHost.Features.Files.Routes;

namespace LinuxWebTool.WebHost.Features.Files.Services;

public static partial class FileOperationService
{
    private static void CopyDirectoryMerge(string sourceDir, string destDir, string policy, CancellationToken ct, bool ensureWritable = false)
    {
        Directory.CreateDirectory(destDir);
        foreach (var info in new DirectoryInfo(sourceDir).EnumerateFileSystemInfos())
        {
            ct.ThrowIfCancellationRequested();
            CopyItem(info.FullName, Path.Combine(destDir, info.Name), policy, ct, ensureWritable);
        }
    }

    private static void CopyFileOrLink(string source, string dest, bool overwrite, bool ensureWritable = false)
    {
        var parent = Path.GetDirectoryName(dest);
        if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
        if (IsSymlink(source))
        {
            if (PathEntryExists(dest))
            {
                if (!overwrite) throw FileOperationException.Conflict("目标路径已存在", dest);
                File.Delete(dest);
            }
            var linkTarget = new FileInfo(source).LinkTarget ?? new DirectoryInfo(source).LinkTarget;
            if (linkTarget is null) throw FileOperationException.BadRequest("源符号链接目标无法读取");
            if (Directory.Exists(source)) Directory.CreateSymbolicLink(dest, linkTarget);
            else File.CreateSymbolicLink(dest, linkTarget);
            return;
        }
        if (overwrite && ensureWritable && File.Exists(dest)) EnsureOwnerWritable(dest);
        File.Copy(source, dest, overwrite);
        if (ensureWritable) EnsureOwnerWritable(dest);
        try { File.SetLastWriteTimeUtc(dest, File.GetLastWriteTimeUtc(source)); } catch { }
    }

    private static void EnsureOwnerWritable(string filePath)
    {
        if (!OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS()) return;
        try
        {
            if (IsSymlink(filePath)) return;
            var mode = File.GetUnixFileMode(filePath);
            if ((mode & UnixFileMode.UserWrite) == 0)
            {
                File.SetUnixFileMode(filePath, mode | UnixFileMode.UserWrite);
            }
        }
        catch
        {
            // 部分文件系统或无权限场景下忽略 chmod，保留原复制结果
        }
    }

    private static string UniquePath(string target, HashSet<string> used)
    {
        if (!PathEntryExists(target) && !used.Contains(target)) return target;
        var dir = Path.GetDirectoryName(target) ?? "/";
        var name = Path.GetFileName(target);
        var stem = Path.GetFileNameWithoutExtension(name);
        var ext = Path.GetExtension(name);
        for (var i = 1; i <= 999; i++)
        {
            var candidate = Path.Combine(dir, $"{stem}({i}){ext}");
            if (!PathEntryExists(candidate) && !used.Contains(candidate)) return candidate;
        }
        throw FileOperationException.Conflict("重名文件过多，无法生成唯一文件名", target);
    }

    private static bool PathEntryExists(string path) => ArchivePathGuard.PathEntryExists(path);
    private static bool IsSymlink(string path) => ArchivePathGuard.IsSymbolicLinkPath(path);
    private static bool IsWithin(string path, string root) => ArchivePathGuard.IsWithinOrEqual(path, root);
    private static bool PathEquals(string a, string b) => string.Equals(Path.GetFullPath(a).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar), Path.GetFullPath(b).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar), OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal);

    private static string DetectArchiveFormat(string archivePath)
    {
        var lower = Path.GetFileName(archivePath).ToLowerInvariant();
        if (lower.EndsWith(".zip", StringComparison.Ordinal)) return "zip";
        if (lower.EndsWith(".tar.gz", StringComparison.Ordinal) || lower.EndsWith(".tgz", StringComparison.Ordinal)) return "tar.gz";
        if (lower.EndsWith(".tar", StringComparison.Ordinal)) return "tar";
        throw new FileOperationException("仅支持 .zip / .tar / .tar.gz / .tgz 压缩包", StatusCodes.Status415UnsupportedMediaType, "unsupported_format");
    }

    private static HashSet<string>? NormalizeEntryFilters(IReadOnlyCollection<string>? entryPaths)
    {
        if (entryPaths is null || entryPaths.Count == 0) return null;
        var filters = new HashSet<string>(StringComparer.Ordinal);
        foreach (var entry in entryPaths)
        {
            if (string.IsNullOrWhiteSpace(entry)) continue;
            ArchivePathGuard.ValidateEntryName(entry.Trim().TrimStart('.', '/'));
            filters.Add(entry.Replace('\\', '/').Trim().TrimStart('.', '/').TrimEnd('/'));
        }
        return filters.Count == 0 ? null : filters;
    }

    private static bool IsSelected(string entryName, HashSet<string>? filters)
    {
        if (filters is null) return true;
        var normalized = entryName.Replace('\\', '/').TrimStart('.', '/').TrimEnd('/');
        foreach (var filter in filters)
            if (normalized == filter || normalized.StartsWith(filter + "/", StringComparison.Ordinal)) return true;
        return false;
    }

    private sealed class ExtractState(string root, string policy, HashSet<string>? filters)
    {
        public string Root { get; } = root;
        public string Policy { get; } = policy;
        public HashSet<string>? Filters { get; } = filters;
        public long TotalBytes { get; set; }
        public int Entries { get; set; }
        public int Files { get; set; }

        public string ResolveTarget(string entryName)
        {
            if (++Entries > ArchivePathGuard.MaxArchiveEntries)
                throw FileOperationException.BadRequest("归档条目数量超过安全上限");
            ArchivePathGuard.ValidateEntryName(entryName);
            var target = ArchivePathGuard.ResolveSafeExtractPath(Root, entryName);
            if (Policy == "rename" && PathEntryExists(target)) target = UniquePath(target, new HashSet<string>());
            return target;
        }

        public void EnsureWritableTarget(string target)
        {
            ArchivePathGuard.EnsureNoSymlinkAncestors(Root, target);
            if (!PathEntryExists(target)) return;
            if (Policy == "rename") return;
            if (Policy == "overwrite")
            {
                if (Directory.Exists(target) && !IsSymlink(target))
                    throw FileOperationException.Conflict("目标路径已存在同名目录", target);
                File.Delete(target);
                return;
            }
            throw FileOperationException.Conflict("目标路径已存在", target);
        }

        public void AccountBytes(long declared, long compressed, long actual)
        {
            TotalBytes += actual;
            if (TotalBytes > ArchivePathGuard.MaxExtractBytes)
                throw new FileOperationException("归档解压大小超过安全上限", StatusCodes.Status413PayloadTooLarge, "archive_too_large");
            if (declared > ArchivePathGuard.RatioCheckMinimumBytes && compressed > 0 && declared / compressed > ArchivePathGuard.MaxCompressionRatio)
                throw new FileOperationException("归档压缩比异常，已拒绝解压", StatusCodes.Status413PayloadTooLarge, "archive_bomb");
        }
    }

    private static async Task ExtractZipAsync(string archivePath, ExtractState state, CancellationToken ct)
    {
        await using var stream = new FileStream(archivePath, FileMode.Open, FileAccess.Read, FileShare.Read);
        using var archive = new ZipArchive(stream, ZipArchiveMode.Read);
        foreach (var entry in archive.Entries)
        {
            ct.ThrowIfCancellationRequested();
            var entryName = entry.FullName;
            if (!IsSelected(entryName, state.Filters)) continue;
            if (IsZipSymlink(entry))
                throw FileOperationException.BadRequest($"拒绝包含符号链接的压缩包条目：{entry.FullName}", "symlink_entry");
            var target = state.ResolveTarget(entryName);
            if (string.IsNullOrEmpty(entry.Name) || entryName.EndsWith('/') || entryName.EndsWith('\\'))
            {
                ArchivePathGuard.EnsureNoSymlinkAncestors(state.Root, target);
                Directory.CreateDirectory(target);
                continue;
            }
            state.EnsureWritableTarget(target);
            var parent = Path.GetDirectoryName(target);
            if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
            await using var input = entry.Open();
            await using var output = new FileStream(target, FileMode.Create, FileAccess.Write, FileShare.None);
            var actual = await CopyCountAsync(input, output, ct).ConfigureAwait(false);
            state.AccountBytes(entry.Length, entry.CompressedLength, actual);
            state.Files++;
        }
    }

    private static bool IsZipSymlink(ZipArchiveEntry entry)
    {
        var mode = (entry.ExternalAttributes >> 16) & 0xF000;
        return mode == 0xA000;
    }

    private static async Task ExtractTarAsync(string archivePath, bool gzip, ExtractState state, CancellationToken ct)
    {
        await using var fs = new FileStream(archivePath, FileMode.Open, FileAccess.Read, FileShare.Read);
        await using var gz = gzip ? new GZipStream(fs, CompressionMode.Decompress, leaveOpen: true) : null;
        Stream stream = gzip ? gz! : fs;
        using var reader = new TarReader(stream, leaveOpen: true);
        while (await reader.GetNextEntryAsync(copyData: false, ct).ConfigureAwait(false) is { } entry)
        {
            ct.ThrowIfCancellationRequested();
            if (entry.EntryType is TarEntryType.SymbolicLink or TarEntryType.HardLink)
                throw FileOperationException.BadRequest($"拒绝包含符号链接或硬链接的归档条目：{entry.Name}", "symlink_entry");
            if (entry.EntryType is TarEntryType.BlockDevice or TarEntryType.CharacterDevice or TarEntryType.Fifo)
                throw FileOperationException.BadRequest($"拒绝包含设备或管道条目的归档：{entry.Name}", "special_entry");
            if (!IsSelected(entry.Name, state.Filters)) continue;
            if (entry.EntryType is TarEntryType.Directory or TarEntryType.DirectoryList)
            {
                var dirTarget = state.ResolveTarget(entry.Name);
                ArchivePathGuard.EnsureNoSymlinkAncestors(state.Root, dirTarget);
                Directory.CreateDirectory(dirTarget);
                continue;
            }
            if (entry.EntryType is not (TarEntryType.RegularFile or TarEntryType.V7RegularFile or TarEntryType.ContiguousFile)) continue;
            var target = state.ResolveTarget(entry.Name);
            state.EnsureWritableTarget(target);
            var parent = Path.GetDirectoryName(target);
            if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
            await using var output = new FileStream(target, FileMode.Create, FileAccess.Write, FileShare.None);
            var actual = entry.DataStream is null ? 0 : await CopyCountAsync(entry.DataStream, output, ct).ConfigureAwait(false);
            state.AccountBytes(Math.Max(entry.Length, actual), 0, actual);
            state.Files++;
        }
    }

    private static async Task<long> CopyCountAsync(Stream input, Stream output, CancellationToken ct)
    {
        var buffer = new byte[BufferSize];
        long total = 0;
        while (true)
        {
            var read = await input.ReadAsync(buffer, ct).ConfigureAwait(false);
            if (read <= 0) break;
            total += read;
            if (total > ArchivePathGuard.MaxExtractBytes) throw FileOperationException.BadRequest("归档条目过大", "archive_too_large");
            await output.WriteAsync(buffer.AsMemory(0, read), ct).ConfigureAwait(false);
        }
        return total;
    }

    private static async Task AddSourceToZipAsync(string source, string prefix, ZipArchive archive, bool includeSymlinks, CompressionLevel level, Func<int> count, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var name = string.IsNullOrEmpty(prefix) ? Path.GetFileName(source.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)) : prefix;
        if (IsSymlink(source))
        {
            if (!includeSymlinks) return;
            var linkTarget = new FileInfo(source).LinkTarget ?? new DirectoryInfo(source).LinkTarget ?? "";
            var entry = archive.CreateEntry(name + ".symlink", level);
            entry.ExternalAttributes = (0xA000 | 0x1FF) << 16;
            await using var es = entry.Open();
            await es.WriteAsync(Encoding.UTF8.GetBytes(linkTarget), ct).ConfigureAwait(false);
            count();
            return;
        }
        if (Directory.Exists(source))
        {
            var dirEntry = archive.CreateEntry(name.TrimEnd('/') + "/", level);
            try { dirEntry.LastWriteTime = Directory.GetLastWriteTimeUtc(source); } catch { }
            foreach (var info in new DirectoryInfo(source).EnumerateFileSystemInfos())
                await AddSourceToZipAsync(info.FullName, name.TrimEnd('/') + "/" + info.Name, archive, includeSymlinks, level, count, ct).ConfigureAwait(false);
            return;
        }
        var fileEntry = archive.CreateEntry(name, level);
        try { fileEntry.LastWriteTime = File.GetLastWriteTimeUtc(source); } catch { }
        await using var fs = new FileStream(source, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        await using var stream = fileEntry.Open();
        await fs.CopyToAsync(stream, ct).ConfigureAwait(false);
        count();
    }

    private static async Task AddSourceToTarAsync(string source, string prefix, TarWriter writer, bool includeSymlinks, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var name = string.IsNullOrEmpty(prefix) ? Path.GetFileName(source.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)) : prefix;
        if (IsSymlink(source))
        {
            if (!includeSymlinks) return;
            var linkTarget = new FileInfo(source).LinkTarget ?? new DirectoryInfo(source).LinkTarget ?? "";
            await writer.WriteEntryAsync(new PaxTarEntry(TarEntryType.SymbolicLink, name) { LinkName = linkTarget }, ct).ConfigureAwait(false);
            return;
        }
        if (Directory.Exists(source))
        {
            await writer.WriteEntryAsync(new PaxTarEntry(TarEntryType.Directory, name.TrimEnd('/') + "/"), ct).ConfigureAwait(false);
            foreach (var info in new DirectoryInfo(source).EnumerateFileSystemInfos())
                await AddSourceToTarAsync(info.FullName, name.TrimEnd('/') + "/" + info.Name, writer, includeSymlinks, ct).ConfigureAwait(false);
            return;
        }
        await using var fs = new FileStream(source, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        var entry = new PaxTarEntry(TarEntryType.RegularFile, name) { DataStream = fs };
        await writer.WriteEntryAsync(entry, ct).ConfigureAwait(false);
    }

    private static CompressionLevel ParseCompressionLevel(string? value) => (value ?? "").Trim().ToLowerInvariant() switch
    {
        "none" or "nocompression" or "store" => CompressionLevel.NoCompression,
        "fast" or "fastest" => CompressionLevel.Fastest,
        _ => CompressionLevel.Optimal
    };
}
