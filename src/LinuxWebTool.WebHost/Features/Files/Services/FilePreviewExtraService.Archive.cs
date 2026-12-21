using System.Diagnostics;
using System.Formats.Tar;
using System.IO.Compression;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using LinuxWebTool.WebHost.Shared.Routes;
using Microsoft.Net.Http.Headers;

namespace LinuxWebTool.WebHost.Features.Files.Services;

public static partial class FilePreviewExtraService
{
    private static string ResolveZipEntry(string baseDir, string relativeHref)
    {
        var href = relativeHref.Trim();
        var cut = href.IndexOfAny(['#', '?']);
        if (cut >= 0) href = href[..cut];
        href = href.Replace('\\', '/');
        if (href.Length == 0) return "";

        var combined = href.StartsWith('/')
            ? href.TrimStart('/')
            : (string.IsNullOrEmpty(baseDir) ? href : baseDir + "/" + href);

        var parts = combined.Split('/', StringSplitOptions.RemoveEmptyEntries);
        var stack = new List<string>(parts.Length);
        foreach (var part in parts)
        {
            if (part == ".") continue;
            if (part == "..")
            {
                if (stack.Count > 0) stack.RemoveAt(stack.Count - 1);
                continue;
            }
            stack.Add(part);
        }
        return string.Join('/', stack);
    }

    private static bool TryNormalizeZipEntry(string entryPath, out string normalized)
    {
        normalized = "";
        if (string.IsNullOrWhiteSpace(entryPath)) return false;
        if (entryPath.Contains('\0')) return false;

        var unified = entryPath.Replace('\\', '/');
        var parts = unified.Split('/', StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length == 0) return false;
        foreach (var part in parts)
        {
            if (part == "..") return false;
        }

        normalized = string.Join('/', parts);
        return normalized.Length > 0;
    }

    private static bool IsExternalReference(string value)
    {
        if (string.IsNullOrWhiteSpace(value)) return true;
        var trimmed = value.Trim();
        return trimmed.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
            || trimmed.StartsWith("https://", StringComparison.OrdinalIgnoreCase)
            || trimmed.StartsWith("//", StringComparison.Ordinal)
            || trimmed.StartsWith("data:", StringComparison.OrdinalIgnoreCase)
            || trimmed.StartsWith("blob:", StringComparison.OrdinalIgnoreCase);
    }

    private static string StripUnsafeContent(string html)
    {
        html = ScriptRegex.Replace(html, "");
        html = IframeRegex.Replace(html, "");
        html = StyleRegex.Replace(html, "");
        html = InlineEventRegex.Replace(html, "");
        return html;
    }

    private static string ResolveEpubAssetMimeType(string entryPath)
    {
        var ext = Path.GetExtension(entryPath).ToLowerInvariant();
        return ext switch
        {
            ".jpg" or ".jpeg" => "image/jpeg",
            ".png" => "image/png",
            ".gif" => "image/gif",
            ".webp" => "image/webp",
            ".svg" => "image/svg+xml",
            ".css" => "text/css; charset=utf-8",
            _ => "application/octet-stream",
        };
    }

    private static readonly Regex BodyRegex = new(
        @"<body\b[^>]*>(.*?)</body\s*>",
        RegexOptions.IgnoreCase | RegexOptions.Singleline | RegexOptions.Compiled);

    private static readonly Regex ScriptRegex = new(
        @"<script\b[^>]*>.*?</script\s*>",
        RegexOptions.IgnoreCase | RegexOptions.Singleline | RegexOptions.Compiled);

    private static readonly Regex IframeRegex = new(
        @"<iframe\b[^>]*>.*?</iframe\s*>",
        RegexOptions.IgnoreCase | RegexOptions.Singleline | RegexOptions.Compiled);

    private static readonly Regex StyleRegex = new(
        @"<style\b[^>]*>.*?</style\s*>",
        RegexOptions.IgnoreCase | RegexOptions.Singleline | RegexOptions.Compiled);

    private static readonly Regex InlineEventRegex = new(
        @"\s+on[a-zA-Z]+\s*=\s*(?:""[^""]*""|'[^']*'|[^\s>]+)",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private static readonly Regex ImgTagRegex = new(
        @"<img\b[^>]*>",
        RegexOptions.IgnoreCase | RegexOptions.Singleline | RegexOptions.Compiled);

    private static readonly Regex SrcAttrRegex = new(
        @"\bsrc\s*=\s*([""'])([^""']+)\1",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private static readonly Regex TitleRegex = new(
        @"<title\b[^>]*>(.*?)</title\s*>",
        RegexOptions.IgnoreCase | RegexOptions.Singleline | RegexOptions.Compiled);

    // ---------- 压缩包清单 ----------

    public static IResult GetArchiveListing(string normalizedPath)
    {
        if (!System.IO.File.Exists(normalizedPath))
        {
            return Results.NotFound(new MessageResponse("压缩包不存在"));
        }

        var name = Path.GetFileName(normalizedPath).ToLowerInvariant();
        if (name.EndsWith(".zip", StringComparison.Ordinal))
        {
            return ListZipArchive(normalizedPath);
        }
        if (name.EndsWith(".tar.gz", StringComparison.Ordinal) || name.EndsWith(".tgz", StringComparison.Ordinal))
        {
            return ListTarArchive(normalizedPath, gzip: true, format: name.EndsWith(".tgz", StringComparison.Ordinal) ? "tar.gz" : "tar.gz");
        }
        if (name.EndsWith(".tar", StringComparison.Ordinal))
        {
            return ListTarArchive(normalizedPath, gzip: false, format: "tar");
        }

        return Results.BadRequest(new MessageResponse("仅支持 .zip / .tar / .tar.gz / .tgz 压缩包"));
    }

    private static IResult ListZipArchive(string normalizedPath)
    {
        try
        {
            using var fs = System.IO.File.Open(normalizedPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            using var archive = new ZipArchive(fs, ZipArchiveMode.Read, leaveOpen: false);
            var entries = new List<ArchiveEntryItem>();
            var total = 0;
            var truncated = false;

            foreach (var entry in archive.Entries)
            {
                total++;
                if (entries.Count >= MaxArchiveEntries)
                {
                    truncated = true;
                    continue;
                }

                var isDirectory = entry.FullName.EndsWith('/') || string.IsNullOrEmpty(entry.Name);
                DateTimeOffset? modifiedAt = null;
                try { modifiedAt = entry.LastWriteTime; } catch { }

                entries.Add(new ArchiveEntryItem(
                    entry.FullName,
                    isDirectory,
                    isDirectory ? 0 : entry.Length,
                    isDirectory ? 0 : entry.CompressedLength,
                    modifiedAt));
            }

            return Results.Ok(new ArchiveListResponse("zip", total, truncated, entries));
        }
        catch (Exception ex) when (ex is InvalidDataException or IOException or UnauthorizedAccessException)
        {
            return Results.BadRequest(new MessageResponse($"解析 ZIP 压缩包失败：{ex.Message}"));
        }
    }

    private static IResult ListTarArchive(string normalizedPath, bool gzip, string format)
    {
        try
        {
            using var fs = System.IO.File.Open(normalizedPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            GZipStream? gzStream = null;
            Stream tarStream = fs;
            if (gzip)
            {
                gzStream = new GZipStream(fs, CompressionMode.Decompress);
                tarStream = gzStream;
            }

            try
            {
                using var reader = new TarReader(tarStream, leaveOpen: true);
                var entries = new List<ArchiveEntryItem>();
                var total = 0;
                var truncated = false;
                TarEntry? entry;
                while ((entry = reader.GetNextEntry()) is not null)
                {
                    total++;
                    if (entries.Count >= MaxArchiveEntries)
                    {
                        truncated = true;
                        continue;
                    }

                    var isDirectory = entry.EntryType is TarEntryType.Directory or TarEntryType.DirectoryList;
                    var entryName = entry.Name.Replace('\\', '/');
                    entries.Add(new ArchiveEntryItem(
                        entryName,
                        isDirectory,
                        isDirectory ? 0 : entry.Length,
                        0,
                        entry.ModificationTime));
                }

                return Results.Ok(new ArchiveListResponse(format, total, truncated, entries));
            }
            finally
            {
                gzStream?.Dispose();
            }
        }
        catch (Exception ex) when (ex is InvalidDataException or IOException or UnauthorizedAccessException)
        {
            return Results.BadRequest(new MessageResponse($"解析 TAR 压缩包失败：{ex.Message}"));
        }
    }

    // ---------- 压缩包单条目只读提取 ----------

    public static async Task<IResult> GetArchiveEntryAsync(string normalizedPath, string entryPath, bool download, CancellationToken ct)
    {
        if (!System.IO.File.Exists(normalizedPath))
        {
            return Results.NotFound(new MessageResponse("压缩包不存在"));
        }

        if (!TryNormalizeArchiveRequestEntry(entryPath, out var safeEntry))
        {
            return Results.BadRequest(new MessageResponse("无效的压缩包条目路径"));
        }

        var name = Path.GetFileName(normalizedPath).ToLowerInvariant();
        if (name.EndsWith(".zip", StringComparison.Ordinal))
        {
            return await ReadZipArchiveEntryAsync(normalizedPath, safeEntry, download, ct);
        }
        if (name.EndsWith(".tar.gz", StringComparison.Ordinal) || name.EndsWith(".tgz", StringComparison.Ordinal))
        {
            return await ReadTarArchiveEntryAsync(normalizedPath, safeEntry, gzip: true, download, ct);
        }
        if (name.EndsWith(".tar", StringComparison.Ordinal))
        {
            return await ReadTarArchiveEntryAsync(normalizedPath, safeEntry, gzip: false, download, ct);
        }

        return Results.BadRequest(new MessageResponse("仅支持 .zip / .tar / .tar.gz / .tgz 压缩包"));
    }

    private static bool TryNormalizeArchiveRequestEntry(string entryPath, out string normalized)
    {
        normalized = "";
        if (string.IsNullOrWhiteSpace(entryPath) || entryPath.Contains('\0')) return false;

        var unified = entryPath.Replace('\\', '/');
        if (unified.StartsWith('/') || (unified.Length >= 2 && unified[1] == ':')) return false;

        try
        {
            var decoded = Uri.UnescapeDataString(unified).Replace('\\', '/');
            if (decoded.StartsWith('/') || (decoded.Length >= 2 && decoded[1] == ':')) return false;
            foreach (var part in decoded.Split('/', StringSplitOptions.RemoveEmptyEntries))
            {
                if (part == "..") return false;
            }
        }
        catch (UriFormatException)
        {
            return false;
        }

        foreach (var part in unified.Split('/', StringSplitOptions.RemoveEmptyEntries))
        {
            if (part == "..") return false;
        }

        return TryNormalizeZipEntry(unified, out normalized);
    }

    private static string NormalizeTarEntryName(string? name)
    {
        var unified = (name ?? "").Replace('\\', '/');
        while (unified.StartsWith("./", StringComparison.Ordinal)) unified = unified[2..];
        return unified.Trim('/');
    }

    private static async Task<IResult> ReadZipArchiveEntryAsync(string normalizedPath, string safeEntry, bool download, CancellationToken ct)
    {
        try
        {
            using var fs = System.IO.File.Open(normalizedPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            using var archive = new ZipArchive(fs, ZipArchiveMode.Read, leaveOpen: false);
            var entry = FindEntry(archive, safeEntry);
            if (entry is null)
            {
                return Results.NotFound(new MessageResponse("压缩包条目不存在"));
            }
            if (entry.FullName.EndsWith('/') || string.IsNullOrEmpty(entry.Name))
            {
                return Results.BadRequest(new MessageResponse("不能读取压缩包目录条目"));
            }

            using var stream = entry.Open();
            return await BuildArchiveEntryResultAsync(stream, entry.FullName, entry.Length, download, ct);
        }
        catch (Exception ex) when (ex is InvalidDataException or IOException or UnauthorizedAccessException or NotSupportedException)
        {
            return Results.BadRequest(new MessageResponse($"读取压缩包条目失败：{ex.Message}"));
        }
    }

    private static async Task<IResult> ReadTarArchiveEntryAsync(string normalizedPath, string safeEntry, bool gzip, bool download, CancellationToken ct)
    {
        try
        {
            using var fs = System.IO.File.Open(normalizedPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            GZipStream? gzStream = null;
            Stream tarStream = fs;
            if (gzip)
            {
                gzStream = new GZipStream(fs, CompressionMode.Decompress);
                tarStream = gzStream;
            }

            try
            {
                using var reader = new TarReader(tarStream, leaveOpen: true);
                TarEntry? entry;
                while ((entry = reader.GetNextEntry()) is not null)
                {
                    var entryName = NormalizeTarEntryName(entry.Name);
                    if (!string.Equals(entryName, safeEntry, StringComparison.Ordinal)
                        && !string.Equals(entryName, safeEntry, StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }
                    if (entry.EntryType is TarEntryType.Directory or TarEntryType.DirectoryList)
                    {
                        return Results.BadRequest(new MessageResponse("不能读取压缩包目录条目"));
                    }

                    return await BuildArchiveEntryResultAsync(entry.DataStream ?? Stream.Null, entry.Name, entry.Length, download, ct);
                }
                return Results.NotFound(new MessageResponse("压缩包条目不存在"));
            }
            finally
            {
                gzStream?.Dispose();
            }
        }
        catch (Exception ex) when (ex is InvalidDataException or IOException or UnauthorizedAccessException or NotSupportedException)
        {
            return Results.BadRequest(new MessageResponse($"读取压缩包条目失败：{ex.Message}"));
        }
    }

    private static async Task<IResult> BuildArchiveEntryResultAsync(Stream stream, string entryName, long declaredSize, bool download, CancellationToken ct)
    {
        var limit = download ? MaxArchiveDownloadBytes : MaxArchivePreviewBytes;
        if (download && declaredSize > MaxArchiveDownloadBytes)
        {
            return Results.Json(new MessageResponse("条目超过 20MB 下载上限"), statusCode: StatusCodes.Status413PayloadTooLarge);
        }

        using var ms = new MemoryStream();
        var buffer = new byte[64 * 1024];
        var truncated = false;
        int read;
        while ((read = await stream.ReadAsync(buffer.AsMemory(0, buffer.Length), ct)) > 0)
        {
            var remaining = limit - ms.Length;
            if (remaining <= 0)
            {
                truncated = true;
                break;
            }
            if (read > remaining)
            {
                ms.Write(buffer, 0, (int)remaining);
                truncated = true;
                break;
            }
            ms.Write(buffer, 0, read);
        }

        if (download && truncated)
        {
            return Results.Json(new MessageResponse("条目超过 20MB 下载上限"), statusCode: StatusCodes.Status413PayloadTooLarge);
        }

        var bytes = ms.ToArray();
        var size = declaredSize >= 0 ? declaredSize : bytes.LongLength;
        var normalizedName = entryName.Replace('\\', '/');

        if (download)
        {
            var fileName = Path.GetFileName(normalizedName);
            if (string.IsNullOrWhiteSpace(fileName)) fileName = "archive-entry.bin";
            return Results.File(bytes, ResolveArchiveEntryMimeType(entryName), fileDownloadName: fileName, enableRangeProcessing: false);
        }

        var isBinary = false;
        for (var i = 0; i < bytes.Length; i++)
        {
            if (bytes[i] == 0)
            {
                isBinary = true;
                break;
            }
        }

        var content = isBinary ? "" : Encoding.UTF8.GetString(bytes);
        return Results.Ok(new ArchiveEntryResponse(normalizedName, size, isBinary, truncated, content));
    }

    private static string ResolveArchiveEntryMimeType(string entryPath)
    {
        var ext = Path.GetExtension(entryPath).ToLowerInvariant();
        return ext switch
        {
            ".txt" or ".log" or ".md" or ".markdown" or ".csv" or ".tsv" or ".ini" or ".conf" or ".cfg" => "text/plain; charset=utf-8",
            ".json" => "application/json; charset=utf-8",
            ".xml" => "application/xml; charset=utf-8",
            ".html" or ".htm" => "text/html; charset=utf-8",
            ".css" => "text/css; charset=utf-8",
            ".js" or ".mjs" => "text/javascript; charset=utf-8",
            ".jpg" or ".jpeg" => "image/jpeg",
            ".png" => "image/png",
            ".gif" => "image/gif",
            ".webp" => "image/webp",
            ".svg" => "image/svg+xml",
            ".pdf" => "application/pdf",
            ".mp4" => "video/mp4",
            ".webm" => "video/webm",
            ".mp3" => "audio/mpeg",
            ".wav" => "audio/wav",
            ".zip" => "application/zip",
            _ => "application/octet-stream",
        };
    }
}
