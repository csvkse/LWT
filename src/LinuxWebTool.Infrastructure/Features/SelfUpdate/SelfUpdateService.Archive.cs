using System.Formats.Tar;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;

namespace LinuxWebTool.Infrastructure.Features.SelfUpdate;

public sealed partial class SelfUpdateService
{
    private const long MaxExtractBytes = 4L * 1024 * 1024 * 1024;
    private const int MaxExtractEntries = 200_000;

    private static (string Sha256, int FileCount) ComputeDirectoryDigest(string dir)
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var count = 0;
        foreach (var file in Directory.EnumerateFiles(dir, "*", SearchOption.AllDirectories).OrderBy(path => path, StringComparer.Ordinal))
        {
            var rel = Path.GetRelativePath(dir, file).Replace('\\', '/');
            var info = new FileInfo(file);
            var line = $"{rel}|{info.Length}|{info.LastWriteTimeUtc.Ticks}\n";
            hash.AppendData(Encoding.UTF8.GetBytes(line));
            count++;
        }
        return (Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant(), count);
    }

    private static string ComputeFileSha256(string path)
    {
        using var stream = File.OpenRead(path);
        return Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant();
    }

    private static async Task ExtractArchiveAsync(string archivePath, string destinationRoot, string assetName, CancellationToken cancellationToken)
    {
        var normalizedName = assetName.ToLowerInvariant();
        if (normalizedName.EndsWith(".zip", StringComparison.Ordinal))
        {
            await ExtractZipAsync(archivePath, destinationRoot, cancellationToken).ConfigureAwait(false);
            return;
        }

        await using var fileStream = File.OpenRead(archivePath);
        Stream tarStream = fileStream;
        GZipStream? gzip = null;
        if (normalizedName.EndsWith(".gz", StringComparison.Ordinal) || normalizedName.EndsWith(".tgz", StringComparison.Ordinal))
        {
            gzip = new GZipStream(fileStream, CompressionMode.Decompress);
            tarStream = gzip;
        }
        try
        {
            await ExtractTarAsync(tarStream, destinationRoot, cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            if (gzip is not null)
            {
                await gzip.DisposeAsync().ConfigureAwait(false);
            }
        }
    }

    private static async Task ExtractZipAsync(string archivePath, string destinationRoot, CancellationToken cancellationToken)
    {
        EnsureDirectory(destinationRoot);
        var destFull = Path.GetFullPath(destinationRoot);
        await using var stream = File.OpenRead(archivePath);
        using var archive = new ZipArchive(stream, ZipArchiveMode.Read);
        long totalBytes = 0;
        var entries = 0;
        foreach (var entry in archive.Entries)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (++entries > MaxExtractEntries)
            {
                throw new InvalidOperationException("归档条目数量超过安全上限");
            }
            var target = ResolveSafeExtractPath(destFull, entry.FullName);
            if (string.IsNullOrEmpty(entry.Name))
            {
                Directory.CreateDirectory(target);
                continue;
            }
            totalBytes += entry.Length;
            if (totalBytes > MaxExtractBytes)
            {
                throw new InvalidOperationException("归档解压大小超过安全上限");
            }
            EnsureParentDirectory(target);
            await using var input = entry.Open();
            await using var output = new FileStream(target, FileMode.Create, FileAccess.Write, FileShare.None);
            await input.CopyToAsync(output, cancellationToken).ConfigureAwait(false);
        }
    }

    private static async Task ExtractTarAsync(Stream tarStream, string destinationRoot, CancellationToken cancellationToken)
    {
        EnsureDirectory(destinationRoot);
        var destFull = Path.GetFullPath(destinationRoot);
        using var reader = new TarReader(tarStream, leaveOpen: true);
        long totalBytes = 0;
        var entries = 0;
        while (await reader.GetNextEntryAsync(copyData: false, cancellationToken: cancellationToken).ConfigureAwait(false) is { } entry)
        {
            if (++entries > MaxExtractEntries)
            {
                throw new InvalidOperationException("归档条目数量超过安全上限");
            }
            if (entry.EntryType is TarEntryType.SymbolicLink or TarEntryType.HardLink)
            {
                throw new InvalidOperationException($"拒绝包含符号链接或硬链接的归档条目：{entry.Name}");
            }
            var target = ResolveSafeExtractPath(destFull, entry.Name);
            if (entry.EntryType is TarEntryType.Directory)
            {
                Directory.CreateDirectory(target);
                continue;
            }
            if (entry.EntryType is not (TarEntryType.RegularFile or TarEntryType.V7RegularFile or TarEntryType.ContiguousFile))
            {
                continue;
            }
            totalBytes += entry.Length;
            if (totalBytes > MaxExtractBytes)
            {
                throw new InvalidOperationException("归档解压大小超过安全上限");
            }
            EnsureParentDirectory(target);
            await using var output = new FileStream(target, FileMode.Create, FileAccess.Write, FileShare.None);
            if (entry.DataStream is not null)
            {
                await entry.DataStream.CopyToAsync(output, cancellationToken).ConfigureAwait(false);
            }
        }
    }

    private static string ResolveSafeExtractPath(string destinationRootFull, string entryName)
    {
        if (string.IsNullOrWhiteSpace(entryName))
        {
            throw new InvalidOperationException("归档包含空路径条目");
        }
        var normalized = entryName.Replace('\\', '/');
        if (normalized.StartsWith('/') || Path.IsPathRooted(normalized) || normalized.Contains('\0'))
        {
            throw new InvalidOperationException($"拒绝穿越解压路径：{entryName}");
        }
        foreach (var segment in normalized.Split('/'))
        {
            if (segment == "..")
            {
                throw new InvalidOperationException($"拒绝穿越解压路径：{entryName}");
            }
        }
        var target = Path.GetFullPath(Path.Combine(destinationRootFull, normalized));
        var prefix = destinationRootFull.EndsWith(Path.DirectorySeparatorChar)
            ? destinationRootFull
            : destinationRootFull + Path.DirectorySeparatorChar;
        if (!target.StartsWith(prefix, StringComparison.Ordinal) && !string.Equals(target, destinationRootFull, StringComparison.Ordinal))
        {
            throw new InvalidOperationException($"拒绝穿越解压路径：{entryName}");
        }
        return target;
    }

    private static void CopyDirectory(string source, string destination)
    {
        Directory.CreateDirectory(destination);
        foreach (var dir in Directory.EnumerateDirectories(source, "*", SearchOption.AllDirectories))
        {
            var rel = Path.GetRelativePath(source, dir);
            Directory.CreateDirectory(Path.Combine(destination, rel));
        }
        foreach (var file in Directory.EnumerateFiles(source, "*", SearchOption.AllDirectories))
        {
            var rel = Path.GetRelativePath(source, file);
            var target = Path.Combine(destination, rel);
            EnsureParentDirectory(target);
            File.Copy(file, target, overwrite: true);
        }
    }

    private static void EnsureDirectory(string path) => Directory.CreateDirectory(path);
}
