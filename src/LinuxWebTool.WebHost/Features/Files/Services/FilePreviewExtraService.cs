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

public static class FilePreviewExtraService
{
    private const int DefaultThumbnailWidth = 1920;
    private const int MinThumbnailWidth = 240;
    private const int MaxThumbnailWidth = 2560;
    private const int MaxCachedThumbnails = 800;
    private const int MaxArchiveEntries = 1000;
    private const int MaxArchivePreviewBytes = 512 * 1024;
    private const long MaxArchiveDownloadBytes = 20L * 1024 * 1024;

    private static readonly SemaphoreSlim ThumbnailGate = new(3, 3);
    private static long _lastCleanupTicks;

    // ---------- 图片缩略图 ----------

    public static async Task<IResult?> GetThumbnailAsync(string normalizedPath, int maxWidth, HttpContext ctx, CancellationToken ct)
    {
        if (maxWidth <= 0) maxWidth = DefaultThumbnailWidth;
        var width = Math.Clamp(maxWidth, MinThumbnailWidth, MaxThumbnailWidth);

        var source = new FileInfo(normalizedPath);
        if (!source.Exists) return null;

        var cacheDir = ResolveCacheDir();
        var key = ComputeThumbnailKey(normalizedPath, source.Length, source.LastWriteTimeUtc.Ticks, width);
        var cacheFile = Path.Combine(cacheDir, key + ".jpg");

        if (System.IO.File.Exists(cacheFile))
        {
            return BuildThumbnailResult(cacheFile, ctx);
        }

        await ThumbnailGate.WaitAsync(ct);
        try
        {
            if (System.IO.File.Exists(cacheFile))
            {
                return BuildThumbnailResult(cacheFile, ctx);
            }

            Directory.CreateDirectory(cacheDir);
            var tmpOut = Path.Combine(cacheDir, key + "." + Guid.NewGuid().ToString("N") + ".tmp.jpg");
            try
            {
                var produced = await RunFfmpegAsync(normalizedPath, width, tmpOut, ct);
                if (!produced || !System.IO.File.Exists(tmpOut) || new FileInfo(tmpOut).Length == 0)
                {
                    TryDelete(tmpOut);
                    return null;
                }

                System.IO.File.Move(tmpOut, cacheFile, overwrite: true);
            }
            catch
            {
                TryDelete(tmpOut);
                return null;
            }

            ScheduleCacheCleanup(cacheDir);
            return BuildThumbnailResult(cacheFile, ctx);
        }
        finally
        {
            ThumbnailGate.Release();
        }
    }

    private static IResult BuildThumbnailResult(string cacheFile, HttpContext ctx)
    {
        ctx.Response.Headers.CacheControl = "private, max-age=3600";
        var fi = new FileInfo(cacheFile);
        var lastModified = new DateTimeOffset(fi.LastWriteTimeUtc, TimeSpan.Zero);
        var entityTag = new EntityTagHeaderValue(
            "\"" + fi.Length.ToString("x") + "-" + fi.LastWriteTimeUtc.Ticks.ToString("x") + "\"");
        return Results.File(cacheFile, "image/jpeg", lastModified: lastModified, entityTag: entityTag, enableRangeProcessing: false);
    }

    private static async Task<bool> RunFfmpegAsync(string sourcePath, int width, string outputPath, CancellationToken ct)
    {
        var psi = new ProcessStartInfo
        {
            FileName = "ffmpeg",
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true,
        };
        psi.ArgumentList.Add("-y");
        psi.ArgumentList.Add("-v");
        psi.ArgumentList.Add("error");
        psi.ArgumentList.Add("-i");
        psi.ArgumentList.Add(sourcePath);
        psi.ArgumentList.Add("-vf");
        psi.ArgumentList.Add($"scale='min({width},iw)':-2");
        psi.ArgumentList.Add("-frames:v");
        psi.ArgumentList.Add("1");
        psi.ArgumentList.Add("-q:v");
        psi.ArgumentList.Add("4");
        psi.ArgumentList.Add(outputPath);

        using var process = new Process { StartInfo = psi };
        try
        {
            if (!process.Start()) return false;
        }
        catch (Exception ex) when (ex is System.ComponentModel.Win32Exception or InvalidOperationException or IOException)
        {
            return false;
        }

        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeoutCts.CancelAfter(TimeSpan.FromSeconds(15));
        try
        {
            var stderrTask = process.StandardError.ReadToEndAsync(timeoutCts.Token);
            var stdoutTask = process.StandardOutput.ReadToEndAsync(timeoutCts.Token);
            await process.WaitForExitAsync(timeoutCts.Token);
            try { await Task.WhenAll(stderrTask, stdoutTask); } catch { }
            return process.ExitCode == 0;
        }
        catch (OperationCanceledException)
        {
            try { process.Kill(entireProcessTree: true); } catch { }
            return false;
        }
        catch
        {
            try { process.Kill(entireProcessTree: true); } catch { }
            return false;
        }
    }

    private static string ResolveCacheDir()
    {
        if (OperatingSystem.IsLinux()) return "/tmp/lwt-thumb-cache";
        return Path.Combine(Path.GetTempPath(), "lwt-thumb-cache");
    }

    private static string ComputeThumbnailKey(string path, long length, long mtimeTicks, int width)
    {
        var raw = $"{path}|{length}|{mtimeTicks}|{width}";
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(raw));
        return Convert.ToHexString(hash).ToLowerInvariant();
    }

    private static void ScheduleCacheCleanup(string cacheDir)
    {
        var now = DateTime.UtcNow.Ticks;
        var last = Interlocked.Read(ref _lastCleanupTicks);
        if (now - last < TimeSpan.FromMinutes(1).Ticks) return;
        if (Interlocked.CompareExchange(ref _lastCleanupTicks, now, last) != last) return;

        _ = Task.Run(() =>
        {
            try
            {
                var dir = new DirectoryInfo(cacheDir);
                if (!dir.Exists) return;
                var files = dir.GetFiles("*.jpg");
                if (files.Length <= MaxCachedThumbnails) return;
                foreach (var file in files.OrderBy(f => f.LastWriteTimeUtc).Take(files.Length - MaxCachedThumbnails))
                {
                    try { file.Delete(); } catch { }
                }
            }
            catch { }
        });
    }

    private static void TryDelete(string path)
    {
        try { if (System.IO.File.Exists(path)) System.IO.File.Delete(path); } catch { }
    }

    // ---------- EPUB ----------

    private sealed record EpubStructure(string Title, string Author, List<EpubSpineItem> Spine);
    private sealed record EpubSpineItem(int Index, string EntryPath, string Title);

    public static IResult GetEpubMeta(string normalizedPath)
    {
        if (!System.IO.File.Exists(normalizedPath))
        {
            return Results.NotFound(new MessageResponse("EPUB 文件不存在"));
        }

        try
        {
            using var fs = System.IO.File.Open(normalizedPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            using var archive = new ZipArchive(fs, ZipArchiveMode.Read, leaveOpen: false);
            var structure = LoadEpubStructure(archive);
            var chapters = structure.Spine
                .Select(s => new EpubChapterSummary(s.Index, s.Title, s.EntryPath))
                .ToList();
            return Results.Ok(new EpubMetaResponse(structure.Title, structure.Author, chapters));
        }
        catch (Exception ex) when (ex is InvalidDataException or IOException or System.Xml.XmlException or UnauthorizedAccessException)
        {
            return Results.BadRequest(new MessageResponse($"解析 EPUB 失败：{ex.Message}"));
        }
    }

    public static IResult GetEpubChapter(string normalizedPath, int index, string originalPath, string target)
    {
        if (!System.IO.File.Exists(normalizedPath))
        {
            return Results.NotFound(new MessageResponse("EPUB 文件不存在"));
        }

        try
        {
            using var fs = System.IO.File.Open(normalizedPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            using var archive = new ZipArchive(fs, ZipArchiveMode.Read, leaveOpen: false);
            var structure = LoadEpubStructure(archive);
            if (index < 0 || index >= structure.Spine.Count)
            {
                return Results.NotFound(new MessageResponse("章节不存在"));
            }

            var chapter = structure.Spine[index];
            var entry = FindEntry(archive, chapter.EntryPath);
            if (entry is null)
            {
                return Results.NotFound(new MessageResponse("章节内容不存在"));
            }

            string rawHtml;
            using (var stream = entry.Open())
            using (var reader = new StreamReader(stream, Encoding.UTF8, detectEncodingFromByteOrderMarks: true))
            {
                rawHtml = reader.ReadToEnd();
            }

            var bodyMatch = BodyRegex.Match(rawHtml);
            var body = bodyMatch.Success ? bodyMatch.Groups[1].Value : rawHtml;
            body = StripUnsafeContent(body);

            var chapterDir = GetZipDirectory(chapter.EntryPath);
            var sanitizedTarget = string.IsNullOrWhiteSpace(target) ? "container" : target;
            body = ImgTagRegex.Replace(body, tagMatch =>
            {
                var tag = tagMatch.Value;
                return SrcAttrRegex.Replace(tag, srcMatch =>
                {
                    var value = srcMatch.Groups[2].Value;
                    if (IsExternalReference(value)) return srcMatch.Value;

                    var resolved = ResolveZipEntry(chapterDir, value);
                    if (resolved.Length == 0) return srcMatch.Value;

                    var url = $"/api/Files/EpubAsset?path={Uri.EscapeDataString(originalPath)}&target={Uri.EscapeDataString(sanitizedTarget)}&entry={Uri.EscapeDataString(resolved)}";
                    return $"src=\"{url}\" data-epub-entry=\"{WebUtility.HtmlEncode(resolved)}\"";
                });
            });

            return Results.Ok(new EpubChapterResponse(index, chapter.Title, structure.Spine.Count, body));
        }
        catch (Exception ex) when (ex is InvalidDataException or IOException or System.Xml.XmlException or UnauthorizedAccessException)
        {
            return Results.BadRequest(new MessageResponse($"读取 EPUB 章节失败：{ex.Message}"));
        }
    }

    public static Task<IResult> GetEpubAssetAsync(string normalizedPath, string entryPath, HttpContext ctx)
    {
        if (!System.IO.File.Exists(normalizedPath))
        {
            return Task.FromResult(Results.NotFound(new MessageResponse("EPUB 文件不存在")));
        }

        if (!TryNormalizeZipEntry(entryPath, out var safeEntry))
        {
            return Task.FromResult(Results.BadRequest(new MessageResponse("无效的 EPUB 资源路径")));
        }

        try
        {
            using var fs = System.IO.File.Open(normalizedPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            using var archive = new ZipArchive(fs, ZipArchiveMode.Read, leaveOpen: false);
            var entry = FindEntry(archive, safeEntry);
            if (entry is null)
            {
                return Task.FromResult(Results.NotFound(new MessageResponse("EPUB 资源不存在")));
            }

            using var entryStream = entry.Open();
            using var ms = new MemoryStream();
            entryStream.CopyTo(ms);
            var bytes = ms.ToArray();

            ctx.Response.Headers.CacheControl = "private, max-age=3600";
            return Task.FromResult(Results.File(bytes, ResolveEpubAssetMimeType(safeEntry)));
        }
        catch (Exception ex) when (ex is InvalidDataException or IOException or UnauthorizedAccessException)
        {
            return Task.FromResult(Results.BadRequest(new MessageResponse($"读取 EPUB 资源失败：{ex.Message}")));
        }
    }

    private static EpubStructure LoadEpubStructure(ZipArchive archive)
    {
        var containerEntry = FindEntry(archive, "META-INF/container.xml");
        if (containerEntry is null)
        {
            throw new InvalidDataException("缺少 META-INF/container.xml");
        }

        var containerDoc = LoadXml(containerEntry);
        var opfPath = containerDoc.Descendants()
            .FirstOrDefault(e => string.Equals(e.Name.LocalName, "rootfile", StringComparison.OrdinalIgnoreCase))
            ?.Attribute("full-path")?.Value;
        if (string.IsNullOrWhiteSpace(opfPath))
        {
            throw new InvalidDataException("未找到 OPF 路径");
        }

        var opfEntry = FindEntry(archive, opfPath);
        if (opfEntry is null)
        {
            throw new InvalidDataException("未找到 OPF 文件");
        }

        var opfDoc = LoadXml(opfEntry);
        var opfDir = GetZipDirectory(opfEntry.FullName);

        string title = "", author = "";
        var metadata = opfDoc.Descendants()
            .FirstOrDefault(e => string.Equals(e.Name.LocalName, "metadata", StringComparison.OrdinalIgnoreCase));
        if (metadata is not null)
        {
            title = metadata.Descendants()
                .FirstOrDefault(e => string.Equals(e.Name.LocalName, "title", StringComparison.OrdinalIgnoreCase))
                ?.Value?.Trim() ?? "";
            author = metadata.Descendants()
                .FirstOrDefault(e => string.Equals(e.Name.LocalName, "creator", StringComparison.OrdinalIgnoreCase))
                ?.Value?.Trim() ?? "";
        }

        var manifest = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        string? ncxHref = null;
        string? navHref = null;
        foreach (var item in opfDoc.Descendants().Where(e => string.Equals(e.Name.LocalName, "item", StringComparison.OrdinalIgnoreCase)))
        {
            var id = item.Attribute("id")?.Value;
            var href = item.Attribute("href")?.Value;
            if (string.IsNullOrWhiteSpace(id) || string.IsNullOrWhiteSpace(href)) continue;
            manifest[id] = href;

            var mediaType = item.Attribute("media-type")?.Value ?? "";
            var properties = item.Attribute("properties")?.Value ?? "";
            if (mediaType.Contains("dtbncx", StringComparison.OrdinalIgnoreCase) || href.EndsWith(".ncx", StringComparison.OrdinalIgnoreCase))
            {
                ncxHref ??= href;
            }
            if (properties.Split(' ', StringSplitOptions.RemoveEmptyEntries)
                    .Any(p => string.Equals(p, "nav", StringComparison.OrdinalIgnoreCase))
                || href.EndsWith("nav.xhtml", StringComparison.OrdinalIgnoreCase))
            {
                navHref ??= href;
            }
        }

        var spineElement = opfDoc.Descendants()
            .FirstOrDefault(e => string.Equals(e.Name.LocalName, "spine", StringComparison.OrdinalIgnoreCase));
        var tocId = spineElement?.Attribute("toc")?.Value;
        if (tocId is not null && manifest.TryGetValue(tocId, out var tocHref))
        {
            ncxHref ??= tocHref;
        }

        var tocTitles = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

        if (!string.IsNullOrWhiteSpace(ncxHref))
        {
            var ncxEntryPath = ResolveZipEntry(opfDir, ncxHref);
            var ncxEntry = FindEntry(archive, ncxEntryPath);
            if (ncxEntry is not null)
            {
                try
                {
                    var ncxDoc = LoadXml(ncxEntry);
                    var ncxDir = GetZipDirectory(ncxEntry.FullName);
                    foreach (var navPoint in ncxDoc.Descendants()
                        .Where(e => string.Equals(e.Name.LocalName, "navPoint", StringComparison.OrdinalIgnoreCase)))
                    {
                        var src = navPoint.Descendants()
                            .FirstOrDefault(e => string.Equals(e.Name.LocalName, "content", StringComparison.OrdinalIgnoreCase))
                            ?.Attribute("src")?.Value;
                        var label = navPoint.Descendants()
                            .FirstOrDefault(e => string.Equals(e.Name.LocalName, "text", StringComparison.OrdinalIgnoreCase))
                            ?.Value?.Trim();
                        if (string.IsNullOrWhiteSpace(src) || string.IsNullOrWhiteSpace(label)) continue;
                        var resolved = ResolveZipEntry(ncxDir, src);
                        tocTitles[resolved] = label;
                    }
                }
                catch { }
            }
        }

        if (!string.IsNullOrWhiteSpace(navHref))
        {
            var navEntryPath = ResolveZipEntry(opfDir, navHref);
            var navEntry = FindEntry(archive, navEntryPath);
            if (navEntry is not null)
            {
                try
                {
                    var navDoc = LoadXml(navEntry);
                    var navDir = GetZipDirectory(navEntry.FullName);
                    foreach (var anchor in navDoc.Descendants()
                        .Where(e => string.Equals(e.Name.LocalName, "a", StringComparison.OrdinalIgnoreCase)))
                    {
                        var href = anchor.Attribute("href")?.Value;
                        var label = anchor.Value?.Trim();
                        if (string.IsNullOrWhiteSpace(href) || string.IsNullOrWhiteSpace(label)) continue;
                        var resolved = ResolveZipEntry(navDir, href);
                        tocTitles.TryAdd(resolved, label);
                    }
                }
                catch { }
            }
        }

        var spine = new List<EpubSpineItem>();
        if (spineElement is not null)
        {
            foreach (var itemRef in spineElement.Descendants()
                .Where(e => string.Equals(e.Name.LocalName, "itemref", StringComparison.OrdinalIgnoreCase)))
            {
                var idRef = itemRef.Attribute("idref")?.Value;
                if (string.IsNullOrWhiteSpace(idRef) || !manifest.TryGetValue(idRef, out var href)) continue;

                var resolved = ResolveZipEntry(opfDir, href);
                var chapterTitle = tocTitles.TryGetValue(resolved, out var t) && !string.IsNullOrWhiteSpace(t)
                    ? t
                    : ResolveFallbackChapterTitle(archive, resolved, spine.Count);
                spine.Add(new EpubSpineItem(spine.Count, resolved, chapterTitle));
            }
        }

        return new EpubStructure(title, author, spine);
    }

    private static string ResolveFallbackChapterTitle(ZipArchive archive, string entryPath, int index)
    {
        var entry = FindEntry(archive, entryPath);
        if (entry is not null)
        {
            try
            {
                using var stream = entry.Open();
                using var reader = new StreamReader(stream, Encoding.UTF8, detectEncodingFromByteOrderMarks: true);
                var html = reader.ReadToEnd();
                var titleMatch = TitleRegex.Match(html);
                if (titleMatch.Success)
                {
                    var text = WebUtility.HtmlDecode(titleMatch.Groups[1].Value).Trim();
                    if (text.Length > 0) return text;
                }
            }
            catch { }
        }

        var name = Path.GetFileNameWithoutExtension(entryPath);
        return string.IsNullOrWhiteSpace(name) ? $"Chapter {index + 1}" : name;
    }

    private static XDocument LoadXml(ZipArchiveEntry entry)
    {
        using var stream = entry.Open();
        return XDocument.Load(stream);
    }

    private static ZipArchiveEntry? FindEntry(ZipArchive archive, string entryPath)
    {
        var normalized = entryPath.Replace('\\', '/').TrimStart('/');
        var exact = archive.Entries.FirstOrDefault(e =>
            string.Equals(e.FullName.Replace('\\', '/'), normalized, StringComparison.Ordinal));
        if (exact is not null) return exact;

        var decoded = Uri.UnescapeDataString(normalized);
        if (!string.Equals(decoded, normalized, StringComparison.Ordinal))
        {
            var decodedMatch = archive.Entries.FirstOrDefault(e =>
                string.Equals(e.FullName.Replace('\\', '/'), decoded, StringComparison.Ordinal));
            if (decodedMatch is not null) return decodedMatch;
        }

        return archive.Entries.FirstOrDefault(e =>
            string.Equals(e.FullName.Replace('\\', '/'), normalized, StringComparison.OrdinalIgnoreCase));
    }

    private static string GetZipDirectory(string entryPath)
    {
        var normalized = entryPath.Replace('\\', '/');
        var idx = normalized.LastIndexOf('/');
        return idx <= 0 ? "" : normalized[..idx];
    }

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
