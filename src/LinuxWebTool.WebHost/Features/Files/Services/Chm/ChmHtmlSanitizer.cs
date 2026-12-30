using System.Net;
using System.Text.RegularExpressions;

namespace LinuxWebTool.WebHost.Features.Files.Services.Chm;

public interface IChmHtmlSanitizer
{
    string SanitizeAndRewrite(string rawHtml, string currentTopic, Func<string, string?> resolveEntry);
    string ExtractTitle(string rawHtml, string fallback);
}

/// <summary>
/// CHM HTML 净化与重写策略：移除脚本/危险协议/事件属性，重写相对资源为 data-chm-asset、内部链接为 data-chm-topic。
/// </summary>
public sealed partial class ChmHtmlSanitizer : IChmHtmlSanitizer
{
    [GeneratedRegex(@"<title\b[^>]*>([\s\S]*?)</title>", RegexOptions.IgnoreCase)]
    private static partial Regex TitleRegex();

    [GeneratedRegex(@"<body\b[^>]*>([\s\S]*?)</body>", RegexOptions.IgnoreCase)]
    private static partial Regex BodyRegex();

    [GeneratedRegex(@"<(script|style|iframe|object|embed|applet|base|meta)\b[\s\S]*?(?:</\1>|/>|>)", RegexOptions.IgnoreCase)]
    private static partial Regex DangerousBlockRegex();

    [GeneratedRegex(@"\son[a-z]+\s*=\s*(?:""[^""]*""|'[^']*'|[^\s>]+)", RegexOptions.IgnoreCase)]
    private static partial Regex EventHandlerRegex();

    [GeneratedRegex(@"<img\b[^>]*>", RegexOptions.IgnoreCase)]
    private static partial Regex ImgTagRegex();

    [GeneratedRegex(@"<a\b[^>]*>", RegexOptions.IgnoreCase)]
    private static partial Regex AnchorTagRegex();

    [GeneratedRegex(@"\b(src|href)\s*=\s*([""']?)([^""'\s>]+)\2", RegexOptions.IgnoreCase)]
    private static partial Regex UrlAttrRegex();

    public string ExtractTitle(string rawHtml, string fallback)
    {
        var match = TitleRegex().Match(rawHtml);
        if (!match.Success) return fallback;
        var decoded = WebUtility.HtmlDecode(match.Groups[1].Value).Trim();
        return string.IsNullOrWhiteSpace(decoded) ? fallback : decoded;
    }

    public string SanitizeAndRewrite(string rawHtml, string currentTopic, Func<string, string?> resolveEntry)
    {
        var bodyMatch = BodyRegex().Match(rawHtml);
        var html = bodyMatch.Success ? bodyMatch.Groups[1].Value : rawHtml;

        html = DangerousBlockRegex().Replace(html, string.Empty);
        html = EventHandlerRegex().Replace(html, string.Empty);

        var currentDir = GetDir(currentTopic);

        html = ImgTagRegex().Replace(html, tagMatch =>
        {
            var tag = tagMatch.Value;
            return UrlAttrRegex().Replace(tag, attrMatch =>
            {
                if (!string.Equals(attrMatch.Groups[1].Value, "src", StringComparison.OrdinalIgnoreCase))
                    return attrMatch.Value;

                var rawUrl = WebUtility.HtmlDecode(attrMatch.Groups[3].Value).Trim();
                if (IsExternalOrDataUrl(rawUrl)) return attrMatch.Value;

                var resolved = resolveEntry(CombineRelative(currentDir, rawUrl));
                if (string.IsNullOrEmpty(resolved)) return attrMatch.Value;

                return $"src=\"\" data-chm-asset=\"{WebUtility.HtmlEncode(resolved)}\"";
            });
        });

        html = AnchorTagRegex().Replace(html, tagMatch =>
        {
            var tag = tagMatch.Value;
            return UrlAttrRegex().Replace(tag, attrMatch =>
            {
                if (!string.Equals(attrMatch.Groups[1].Value, "href", StringComparison.OrdinalIgnoreCase))
                    return attrMatch.Value;

                var rawHref = WebUtility.HtmlDecode(attrMatch.Groups[3].Value).Trim();
                if (IsDangerousProtocol(rawHref)) return "href=\"#\"";

                if (rawHref.StartsWith('#'))
                {
                    var hash = rawHref[1..];
                    return $"href=\"#\" data-chm-hash=\"{WebUtility.HtmlEncode(hash)}\"";
                }

                if (IsExternalHttpUrl(rawHref))
                {
                    return $"href=\"{WebUtility.HtmlEncode(rawHref)}\" target=\"_blank\" rel=\"noopener noreferrer\"";
                }

                var hashIdx = rawHref.IndexOf('#');
                var pathPart = hashIdx >= 0 ? rawHref[..hashIdx] : rawHref;
                var hashPart = hashIdx >= 0 ? rawHref[(hashIdx + 1)..] : string.Empty;

                var resolved = resolveEntry(CombineRelative(currentDir, pathPart));
                if (string.IsNullOrEmpty(resolved)) return "href=\"#\"";

                var hashAttr = string.IsNullOrEmpty(hashPart)
                    ? string.Empty
                    : $" data-chm-hash=\"{WebUtility.HtmlEncode(hashPart)}\"";
                return $"href=\"#\" data-chm-topic=\"{WebUtility.HtmlEncode(resolved)}\"{hashAttr}";
            });
        });

        return html;
    }

    private static string GetDir(string path)
    {
        var normalized = path.Replace('\\', '/').TrimStart('/');
        var idx = normalized.LastIndexOf('/');
        return idx < 0 ? string.Empty : normalized[..idx];
    }

    private static string CombineRelative(string baseDir, string relative)
    {
        var clean = relative.Replace('\\', '/');
        var queryIdx = clean.IndexOf('?');
        if (queryIdx >= 0) clean = clean[..queryIdx];
        var hashIdx = clean.IndexOf('#');
        if (hashIdx >= 0) clean = clean[..hashIdx];

        var combined = clean.StartsWith('/')
            ? clean.TrimStart('/')
            : (string.IsNullOrEmpty(baseDir) ? clean : $"{baseDir}/{clean}");

        var segments = new Stack<string>();
        foreach (var seg in combined.Split('/', StringSplitOptions.RemoveEmptyEntries))
        {
            if (seg == ".") continue;
            if (seg == "..")
            {
                if (segments.Count > 0) segments.Pop();
                continue;
            }
            segments.Push(seg);
        }

        return string.Join('/', segments.Reverse());
    }

    private static bool IsDangerousProtocol(string url)
    {
        var lower = url.Trim().ToLowerInvariant();
        return lower.StartsWith("javascript:")
            || lower.StartsWith("vbscript:")
            || lower.StartsWith("mk:")
            || lower.StartsWith("ms-its:");
    }

    private static bool IsExternalHttpUrl(string url)
    {
        var lower = url.Trim().ToLowerInvariant();
        return lower.StartsWith("http://") || lower.StartsWith("https://") || lower.StartsWith("mailto:");
    }

    private static bool IsExternalOrDataUrl(string url)
    {
        var lower = url.Trim().ToLowerInvariant();
        return lower.StartsWith("http://") || lower.StartsWith("https://") || lower.StartsWith("data:");
    }
}
