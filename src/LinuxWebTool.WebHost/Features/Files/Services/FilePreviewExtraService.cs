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
}
