using System.Collections.Concurrent;
using System.Text;
using LinuxWebTool.WebHost.Shared.Routes;

namespace LinuxWebTool.WebHost.Features.Files.Services.Chm;

/// <summary>
/// CHM 预览编排服务：短 TTL LRU 句柄池、并发限流、路径守卫与元数据/正文/资产提取。
/// </summary>
public sealed class ChmPreviewService(
    IChmEngineAdapter engine,
    IChmEncodingStrategy encodingStrategy,
    IChmTocParser tocParser,
    IChmHtmlSanitizer sanitizer) : IDisposable
{
    private const int MaxTopicBytes = 4 * 1024 * 1024;
    private const int MaxAssetBytes = 16 * 1024 * 1024;
    private const int MaxMetaBytes = 2 * 1024 * 1024;
    private const int MaxCachedArchives = 8;
    private static readonly TimeSpan CacheIdleTtl = TimeSpan.FromSeconds(60);

    private readonly SemaphoreSlim _concurrencyGate = new(4, 4);
    private readonly ConcurrentDictionary<string, CachedArchive> _cache = new(StringComparer.Ordinal);

    public async Task<IResult> GetMetaAsync(string normalizedPath, CancellationToken ct)
    {
        if (!File.Exists(normalizedPath))
        {
            return Results.NotFound(new MessageResponse("CHM 文件不存在"));
        }

        await _concurrencyGate.WaitAsync(ct);
        try
        {
            var archived = GetOrOpenArchive(normalizedPath);
            return Results.Ok(archived.Meta);
        }
        catch (Exception ex) when (ex is InvalidDataException or InvalidOperationException or IOException or UnauthorizedAccessException)
        {
            return Results.BadRequest(new MessageResponse($"解析 CHM 失败：{ex.Message}"));
        }
        finally
        {
            _concurrencyGate.Release();
        }
    }

    public async Task<IResult> GetTopicAsync(string normalizedPath, string? topic, CancellationToken ct)
    {
        if (!File.Exists(normalizedPath))
        {
            return Results.NotFound(new MessageResponse("CHM 文件不存在"));
        }

        await _concurrencyGate.WaitAsync(ct);
        try
        {
            var archived = GetOrOpenArchive(normalizedPath);
            var requested = string.IsNullOrWhiteSpace(topic) ? archived.Meta.defaultTopic : topic;
            if (!TryResolveSafeEntry(archived, requested, out var entryPath))
            {
                return Results.NotFound(new MessageResponse("CHM 主题页面不存在"));
            }

            if (!archived.Session.TryReadEntry(entryPath, MaxTopicBytes, out var rawBytes, out var exceeded))
            {
                return exceeded
                    ? Results.BadRequest(new MessageResponse("CHM 页面超过 4MB 安全上限"))
                    : Results.NotFound(new MessageResponse("无法读取 CHM 主题页面"));
            }

            var enc = encodingStrategy.DetectEncoding(archived.Lcid, rawBytes);
            var rawHtml = enc.GetString(rawBytes);
            var title = sanitizer.ExtractTitle(rawHtml, Path.GetFileNameWithoutExtension(entryPath));
            var safeHtml = sanitizer.SanitizeAndRewrite(
                rawHtml,
                entryPath,
                candidate => TryResolveSafeEntry(archived, candidate, out var resolved) ? resolved : null);

            var flat = archived.Meta.flatTopics;
            var idx = flat.FindIndex(t => string.Equals(t, entryPath, StringComparison.OrdinalIgnoreCase));
            var prev = idx > 0 ? flat[idx - 1] : null;
            var next = idx >= 0 && idx < flat.Count - 1 ? flat[idx + 1] : null;

            return Results.Ok(new ChmTopicResponse(entryPath, title, safeHtml, prev, next));
        }
        catch (Exception ex) when (ex is InvalidDataException or InvalidOperationException or IOException or UnauthorizedAccessException)
        {
            return Results.BadRequest(new MessageResponse($"读取 CHM 页面失败：{ex.Message}"));
        }
        finally
        {
            _concurrencyGate.Release();
        }
    }

    public async Task<IResult> GetAssetAsync(string normalizedPath, string entry, HttpContext ctx, CancellationToken ct)
    {
        if (!File.Exists(normalizedPath))
        {
            return Results.NotFound(new MessageResponse("CHM 文件不存在"));
        }

        if (string.IsNullOrWhiteSpace(entry))
        {
            return Results.BadRequest(new MessageResponse("缺少 entry 参数"));
        }

        await _concurrencyGate.WaitAsync(ct);
        try
        {
            var archived = GetOrOpenArchive(normalizedPath);
            if (!TryResolveSafeEntry(archived, entry, out var entryPath))
            {
                return Results.NotFound(new MessageResponse("CHM 资源不存在"));
            }

            if (!archived.Session.TryReadEntry(entryPath, MaxAssetBytes, out var bytes, out var exceeded))
            {
                return exceeded
                    ? Results.BadRequest(new MessageResponse("CHM 资源超过 16MB 安全上限"))
                    : Results.NotFound(new MessageResponse("无法读取 CHM 资源"));
            }

            ctx.Response.Headers.CacheControl = "private, max-age=3600";
            return Results.File(bytes, ResolveMimeType(entryPath));
        }
        catch (Exception ex) when (ex is InvalidDataException or InvalidOperationException or IOException or UnauthorizedAccessException)
        {
            return Results.BadRequest(new MessageResponse($"读取 CHM 资源失败：{ex.Message}"));
        }
        finally
        {
            _concurrencyGate.Release();
        }
    }

    private CachedArchive GetOrOpenArchive(string normalizedPath)
    {
        EvictExpired();
        var fi = new FileInfo(normalizedPath);
        var fingerprint = $"{normalizedPath}|{fi.Length}|{fi.LastWriteTimeUtc.Ticks}";

        if (_cache.TryGetValue(fingerprint, out var existing))
        {
            existing.Touch();
            return existing;
        }

        var session = engine.Open(normalizedPath);
        try
        {
            var entries = session.EnumerateEntries();
            var entryMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            var htmlTopics = new List<string>();
            string? hhcCandidate = null;

            foreach (var e in entries)
            {
                var clean = e.Path.Replace('\\', '/').TrimStart('/');
                if (clean.Length == 0) continue;
                entryMap.TryAdd(clean, clean);

                if (clean.StartsWith('#') || clean.StartsWith('$') || clean.StartsWith("::")) continue;
                if (clean.EndsWith(".htm", StringComparison.OrdinalIgnoreCase)
                    || clean.EndsWith(".html", StringComparison.OrdinalIgnoreCase))
                {
                    htmlTopics.Add(clean);
                }
                else if (hhcCandidate is null && clean.EndsWith(".hhc", StringComparison.OrdinalIgnoreCase))
                {
                    hhcCandidate = clean;
                }
            }

            ChmSystemMetadata sysMeta = new(null, null, null, null);
            if (session.TryReadEntry("/#SYSTEM", MaxMetaBytes, out var sysBytes, out _))
            {
                sysMeta = encodingStrategy.ParseSystemMetadata(sysBytes);
            }

            var hhcPath = !string.IsNullOrWhiteSpace(sysMeta.ContentsFile)
                ? ChmHhcParser.NormalizeTopicRef(sysMeta.ContentsFile)
                : hhcCandidate;

            List<ChmTocNodeDto> toc = [];
            Encoding detectedEnc = Encoding.UTF8;
            if (!string.IsNullOrWhiteSpace(hhcPath)
                && entryMap.TryGetValue(hhcPath, out var actualHhc)
                && session.TryReadEntry(actualHhc, MaxMetaBytes, out var hhcBytes, out _))
            {
                detectedEnc = encodingStrategy.DetectEncoding(sysMeta.Lcid, hhcBytes);
                toc = tocParser.ParseHhc(detectedEnc.GetString(hhcBytes));
            }

            if (toc.Count == 0)
            {
                toc = tocParser.BuildFallbackToc(htmlTopics);
            }

            var flatTopics = new List<string>();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            CollectTopics(toc, entryMap, flatTopics, seen);
            foreach (var topic in htmlTopics)
            {
                if (seen.Add(topic)) flatTopics.Add(topic);
            }

            var defaultTopic = string.Empty;
            var sysDefault = ChmHhcParser.NormalizeTopicRef(sysMeta.DefaultTopic);
            if (!string.IsNullOrWhiteSpace(sysDefault) && entryMap.TryGetValue(sysDefault, out var resolvedDefault))
            {
                defaultTopic = resolvedDefault;
            }
            else if (flatTopics.Count > 0)
            {
                defaultTopic = flatTopics[0];
            }

            var title = string.IsNullOrWhiteSpace(sysMeta.Title)
                ? Path.GetFileNameWithoutExtension(normalizedPath)
                : sysMeta.Title;

            var meta = new ChmMetaResponse(title, defaultTopic, detectedEnc.WebName, toc, flatTopics);
            var created = new CachedArchive(session, entryMap, meta, sysMeta.Lcid);

            if (_cache.Count >= MaxCachedArchives)
            {
                EvictOldest();
            }

            if (!_cache.TryAdd(fingerprint, created))
            {
                session.Dispose();
                return _cache[fingerprint];
            }

            return created;
        }
        catch
        {
            session.Dispose();
            throw;
        }
    }

    private static void CollectTopics(
        List<ChmTocNodeDto> nodes,
        Dictionary<string, string> entryMap,
        List<string> flat,
        HashSet<string> seen)
    {
        var stack = new Stack<ChmTocNodeDto>();
        for (var i = nodes.Count - 1; i >= 0; i--)
        {
            stack.Push(nodes[i]);
        }

        while (stack.Count > 0)
        {
            var node = stack.Pop();
            if (!string.IsNullOrWhiteSpace(node.topic)
                && entryMap.TryGetValue(node.topic, out var actual)
                && seen.Add(actual))
            {
                flat.Add(actual);
            }

            for (var i = node.children.Count - 1; i >= 0; i--)
            {
                stack.Push(node.children[i]);
            }
        }
    }

    private static bool TryResolveSafeEntry(CachedArchive archive, string? rawPath, out string resolved)
    {
        resolved = string.Empty;
        var clean = ChmHhcParser.NormalizeTopicRef(rawPath);
        if (string.IsNullOrWhiteSpace(clean)) return false;

        try
        {
            ArchivePathGuard.ValidateEntryName(clean);
        }
        catch (FileOperationException)
        {
            return false;
        }

        if (archive.EntryMap.TryGetValue(clean, out var actual))
        {
            resolved = actual;
            return true;
        }

        return false;
    }

    private void EvictExpired()
    {
        var cutoff = DateTimeOffset.UtcNow - CacheIdleTtl;
        foreach (var kv in _cache)
        {
            if (kv.Value.LastAccessUtc < cutoff && _cache.TryRemove(kv.Key, out var removed))
            {
                removed.Session.Dispose();
            }
        }
    }

    private void EvictOldest()
    {
        var oldest = _cache.OrderBy(static kv => kv.Value.LastAccessUtc).FirstOrDefault();
        if (!string.IsNullOrEmpty(oldest.Key) && _cache.TryRemove(oldest.Key, out var removed))
        {
            removed.Session.Dispose();
        }
    }

    private static string ResolveMimeType(string path)
    {
        return Path.GetExtension(path).ToLowerInvariant() switch
        {
            ".png" => "image/png",
            ".jpg" or ".jpeg" => "image/jpeg",
            ".gif" => "image/gif",
            ".webp" => "image/webp",
            ".svg" => "image/svg+xml",
            ".bmp" => "image/bmp",
            ".ico" => "image/x-icon",
            ".css" => "text/css; charset=utf-8",
            ".htm" or ".html" => "text/html; charset=utf-8",
            _ => "application/octet-stream",
        };
    }

    public void Dispose()
    {
        foreach (var kv in _cache)
        {
            if (_cache.TryRemove(kv.Key, out var removed))
            {
                removed.Session.Dispose();
            }
        }
        _concurrencyGate.Dispose();
    }

    private sealed class CachedArchive(
        IChmArchiveSession session,
        Dictionary<string, string> entryMap,
        ChmMetaResponse meta,
        int? lcid)
    {
        public IChmArchiveSession Session { get; } = session;
        public Dictionary<string, string> EntryMap { get; } = entryMap;
        public ChmMetaResponse Meta { get; } = meta;
        public int? Lcid { get; } = lcid;
        public DateTimeOffset LastAccessUtc { get; private set; } = DateTimeOffset.UtcNow;
        public void Touch() => LastAccessUtc = DateTimeOffset.UtcNow;
    }
}
