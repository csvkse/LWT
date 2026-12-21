using System.Buffers;
using System.Formats.Tar;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.SelfUpdate.Contracts;

namespace LinuxWebTool.Infrastructure.Features.SelfUpdate;

public sealed partial class SelfUpdateService
{
    private static List<BundleFileEntry> CollectBundleFiles(string sourceRoot, bool includeExternalPhysicalWwwroot)
    {
        var entries = new List<BundleFileEntry>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        CollectBundleDirectory(sourceRoot, "", entries, seen);

        if (includeExternalPhysicalWwwroot
            && !entries.Any(entry => entry.ArchivePath.StartsWith("wwwroot/", StringComparison.OrdinalIgnoreCase))
            && !Directory.Exists(Path.Combine(sourceRoot, "wwwroot")))
        {
            var physicalWwwroot = ResolvePhysicalWwwroot(sourceRoot);
            if (physicalWwwroot is not null)
            {
                CollectBundleDirectory(physicalWwwroot, "wwwroot", entries, seen);
            }
        }

        entries.Sort((left, right) => string.CompareOrdinal(left.ArchivePath, right.ArchivePath));
        return entries;
    }

    private static void CollectBundleDirectory(
        string directory,
        string relativePrefix,
        List<BundleFileEntry> entries,
        HashSet<string> seen)
    {
        foreach (var file in Directory.EnumerateFiles(directory))
        {
            var name = Path.GetFileName(file);
            if (IsExcludedBundleFile(name))
            {
                continue;
            }
            if (IsReparsePoint(file))
            {
                continue;
            }
            var archivePath = string.IsNullOrEmpty(relativePrefix) ? name : $"{relativePrefix}/{name}";
            if (!seen.Add(archivePath))
            {
                continue;
            }
            entries.Add(new BundleFileEntry(Path.GetFullPath(file), archivePath));
        }

        foreach (var subDirectory in Directory.EnumerateDirectories(directory))
        {
            var name = Path.GetFileName(subDirectory);
            if (ExcludedBundleDirectories.Contains(name) || IsReparsePoint(subDirectory))
            {
                continue;
            }
            var archivePrefix = string.IsNullOrEmpty(relativePrefix) ? name : $"{relativePrefix}/{name}";
            CollectBundleDirectory(subDirectory, archivePrefix, entries, seen);
        }
    }

    private static string? ResolvePhysicalWwwroot(string sourceRoot)
    {
        var candidates = new List<string>();
        var contentRoot = Environment.GetEnvironmentVariable("ASPNETCORE_CONTENTROOT");
        if (!string.IsNullOrWhiteSpace(contentRoot))
        {
            candidates.Add(Path.Combine(contentRoot, "wwwroot"));
        }
        candidates.Add(Path.Combine(Environment.CurrentDirectory, "wwwroot"));
        candidates.Add(Path.Combine(AppContext.BaseDirectory, "wwwroot"));
        candidates.Add("/app/wwwroot");
        foreach (var candidate in candidates)
        {
            if (string.IsNullOrWhiteSpace(candidate))
            {
                continue;
            }
            var full = Path.GetFullPath(candidate);
            if (string.Equals(full, sourceRoot, StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }
            if (Directory.Exists(full))
            {
                return full;
            }
        }
        return null;
    }

    private static bool IsExcludedBundleFile(string fileName)
    {
        if (ExcludedBundleFileNames.Contains(fileName))
        {
            return true;
        }
        var extension = Path.GetExtension(fileName);
        return !string.IsNullOrEmpty(extension) && ExcludedBundleExtensions.Contains(extension);
    }

    private static bool IsReparsePoint(string path)
    {
        try
        {
            return (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0;
        }
        catch
        {
            return true;
        }
    }

    private static string? ValidateBundleCompatibility(RuntimeBundleManifest bundle, RuntimeBundleManifest local)
    {
        var bundleOs = SelfUpdateRuntimeProbe.NormalizeOs(bundle.Os);
        var localOs = SelfUpdateRuntimeProbe.NormalizeOs(local.Os);
        var bundleArch = SelfUpdateRuntimeProbe.NormalizeArch(bundle.Arch);
        var localArch = SelfUpdateRuntimeProbe.NormalizeArch(local.Arch);
        var bundleLibc = SelfUpdateRuntimeProbe.NormalizeLibc(bundle.Libc);
        var localLibc = SelfUpdateRuntimeProbe.NormalizeLibc(local.Libc);
        var bundlePublishMode = SelfUpdateRuntimeProbe.NormalizePublishMode(bundle.PublishMode);
        var localPublishMode = SelfUpdateRuntimeProbe.NormalizePublishMode(local.PublishMode);

        if (string.Equals(bundleOs, localOs, StringComparison.OrdinalIgnoreCase)
            && string.Equals(bundleArch, localArch, StringComparison.OrdinalIgnoreCase)
            && string.Equals(bundleLibc, localLibc, StringComparison.OrdinalIgnoreCase)
            && string.Equals(bundlePublishMode, localPublishMode, StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }

        return $"运行时不兼容：内核包为 {bundle.Os}/{bundle.Arch}/{bundle.Libc}/{bundle.PublishMode}，本机为 {local.Os}/{local.Arch}/{local.Libc}/{local.PublishMode}";
    }

    private static async Task<string> CopyUploadWithShaAsync(Stream source, string destinationPath, CancellationToken cancellationToken)
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var buffer = ArrayPool<byte>.Shared.Rent(81920);
        long totalBytes = 0;
        try
        {
            await using var output = new FileStream(destinationPath, FileMode.Create, FileAccess.Write, FileShare.None, 81920, useAsync: true);
            while (true)
            {
                var read = await source.ReadAsync(buffer.AsMemory(0, buffer.Length), cancellationToken).ConfigureAwait(false);
                if (read <= 0)
                {
                    break;
                }
                totalBytes += read;
                if (totalBytes > MaxBundleUploadBytes)
                {
                    throw new InvalidOperationException($"上传内核包超过最大允许体积（{MaxBundleUploadBytes / (1024 * 1024)} MiB）");
                }
                hash.AppendData(buffer, 0, read);
                await output.WriteAsync(buffer.AsMemory(0, read), cancellationToken).ConfigureAwait(false);
            }
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
        }
        return Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant();
    }

    private static async Task ExtractBundleArchiveAsync(string archivePath, string destinationRoot, CancellationToken cancellationToken)
    {
        EnsureDirectory(destinationRoot);
        var destinationFull = Path.GetFullPath(destinationRoot);
        await using var fileStream = File.OpenRead(archivePath);
        await using var gzip = new GZipStream(fileStream, CompressionMode.Decompress);
        using var reader = new TarReader(gzip, leaveOpen: true);
        long totalBytes = 0;
        var entryCount = 0;
        while (await reader.GetNextEntryAsync(copyData: false, cancellationToken: cancellationToken).ConfigureAwait(false) is { } entry)
        {
            if (++entryCount > MaxExtractEntries)
            {
                throw new InvalidOperationException("归档条目数量超过安全上限");
            }
            if (entry.EntryType is TarEntryType.SymbolicLink or TarEntryType.HardLink)
            {
                throw new InvalidOperationException($"拒绝包含符号链接或硬链接的归档条目：{entry.Name}");
            }
            if (entry.EntryType is TarEntryType.Directory)
            {
                ResolveSafeExtractPath(destinationFull, entry.Name);
                continue;
            }
            if (entry.EntryType is not (TarEntryType.RegularFile or TarEntryType.V7RegularFile or TarEntryType.ContiguousFile))
            {
                continue;
            }
            var target = ResolveSafeExtractPath(destinationFull, entry.Name);
            totalBytes += entry.Length;
            if (totalBytes > MaxExtractBytes)
            {
                throw new InvalidOperationException("归档解压大小超过安全上限");
            }
            EnsureParentDirectory(target);
            await using var output = new FileStream(target, FileMode.Create, FileAccess.Write, FileShare.None, 81920, useAsync: true);
            if (entry.DataStream is not null)
            {
                await entry.DataStream.CopyToAsync(output, cancellationToken).ConfigureAwait(false);
            }
        }
    }

    private static string NormalizeExtractedBundle(string extractRoot)
    {
        if (File.Exists(Path.Combine(extractRoot, "manifest.json")))
        {
            return extractRoot;
        }
        if (File.Exists(Path.Combine(extractRoot, "bin", "manifest.json")))
        {
            return extractRoot;
        }

        var binDir = Path.Combine(extractRoot, "bin");
        if (Directory.Exists(binDir) && Directory.EnumerateFileSystemEntries(binDir).Any())
        {
            return extractRoot;
        }

        Directory.CreateDirectory(binDir);
        foreach (var file in Directory.GetFiles(extractRoot))
        {
            var name = Path.GetFileName(file);
            if (string.Equals(name, BundleManifestFileName, StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }
            var target = Path.Combine(binDir, name);
            if (!PathExists(target))
            {
                File.Move(file, target);
            }
        }
        foreach (var directory in Directory.GetDirectories(extractRoot))
        {
            var name = Path.GetFileName(directory);
            if (string.Equals(name, "bin", StringComparison.OrdinalIgnoreCase)
                || string.Equals(name, "wwwroot", StringComparison.OrdinalIgnoreCase)
                || string.Equals(name, "plugins", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }
            var target = Path.Combine(binDir, name);
            if (!PathExists(target))
            {
                Directory.Move(directory, target);
            }
        }
        return extractRoot;
    }

    private static BundleUploadStageResult UploadFailure(
        int statusCode,
        string message,
        string? sha256 = null,
        RuntimeBundleManifest? bundleManifest = null) => new()
        {
            StatusCode = statusCode,
            Success = false,
            Message = message,
            Sha256 = sha256,
            BundleManifest = bundleManifest,
        };

    private void TryDeleteTempDirectory(string path)
    {
        try
        {
            if (Directory.Exists(path))
            {
                Directory.Delete(path, recursive: true);
            }
        }
        catch (Exception ex)
        {
            _logger?.LogDebug(ex, "清理内核包上传临时目录失败：{Path}", path);
        }
    }

    private sealed record BundleFileEntry(string FullPath, string ArchivePath);

    private sealed class HashingWriteStream(Stream inner) : Stream
    {
        private readonly IncrementalHash _hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);

        public long BytesWritten { get; private set; }

        public override bool CanRead => false;
        public override bool CanSeek => false;
        public override bool CanWrite => inner.CanWrite;
        public override long Length => throw new NotSupportedException();
        public override long Position
        {
            get => throw new NotSupportedException();
            set => throw new NotSupportedException();
        }

        public override void Write(byte[] buffer, int offset, int count)
        {
            _hash.AppendData(buffer, offset, count);
            inner.Write(buffer, offset, count);
            BytesWritten += count;
        }

        public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
        {
            _hash.AppendData(buffer.Span);
            await inner.WriteAsync(buffer, cancellationToken).ConfigureAwait(false);
            BytesWritten += buffer.Length;
        }

        public override Task WriteAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken)
            => WriteAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();

        public override void Flush() => inner.Flush();

        public override Task FlushAsync(CancellationToken cancellationToken) => inner.FlushAsync(cancellationToken);

        public string GetSha256Hex() => Convert.ToHexString(_hash.GetHashAndReset()).ToLowerInvariant();

        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                _hash.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
