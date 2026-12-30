using System.Net;
using System.Text.RegularExpressions;

namespace LinuxWebTool.WebHost.Features.Files.Services.Chm;

public interface IChmTocParser
{
    List<ChmTocNodeDto> ParseHhc(string hhcHtml);
    List<ChmTocNodeDto> BuildFallbackToc(IEnumerable<string> htmlTopics);
}

/// <summary>
/// 容错型 .hhc 目录树解析器：
/// 1. 栈帧隔离每层 List 与 LastNode，正确处理平级兄弟 &lt;UL&gt;...&lt;/UL&gt;；
/// 2. 仅解析 text/sitemap 对象，忽略 text/site properties；
/// 3. 限制最大嵌套深度（MaxTocDepth=16），杜绝畸形文档触发 JSON MaxDepth=64 崩溃。
/// </summary>
public sealed partial class ChmHhcParser : IChmTocParser
{
    private const int MaxTocDepth = 16;

    [GeneratedRegex(@"<\s*(/?)\s*(ul|object)\b([^>]*)>([\s\S]*?)(?=<\s*/?\s*(?:ul|object)\b|$)", RegexOptions.IgnoreCase)]
    private static partial Regex TokenRegex();

    [GeneratedRegex(@"<\s*param\b([^>]*?)/?\s*>", RegexOptions.IgnoreCase)]
    private static partial Regex ParamRegex();

    [GeneratedRegex(@"\btype\s*=\s*(?:""([^""]*)""|'([^']*)'|([^\s>]+))", RegexOptions.IgnoreCase)]
    private static partial Regex TypeAttrRegex();

    [GeneratedRegex(@"\bname\s*=\s*(?:""([^""]*)""|'([^']*)'|([^\s>]+))", RegexOptions.IgnoreCase)]
    private static partial Regex NameAttrRegex();

    [GeneratedRegex(@"\bvalue\s*=\s*(?:""([^""]*)""|'([^']*)'|([^\s>]+))", RegexOptions.IgnoreCase)]
    private static partial Regex ValueAttrRegex();

    private sealed class Frame(List<ChmTocNodeDto> list)
    {
        public List<ChmTocNodeDto> List { get; } = list;
        public ChmTocNodeDto? LastNode { get; set; }
    }

    public List<ChmTocNodeDto> ParseHhc(string hhcHtml)
    {
        var roots = new List<ChmTocNodeDto>();
        if (string.IsNullOrWhiteSpace(hhcHtml))
        {
            return roots;
        }

        // 栈底哨兵帧对应文档根；每个嵌套 <UL> 压入一个新帧，</UL> 弹出。
        var stack = new Stack<Frame>();
        stack.Push(new Frame(roots));

        foreach (Match match in TokenRegex().Matches(hhcHtml))
        {
            var isClose = match.Groups[1].Value == "/";
            var tag = match.Groups[2].Value.ToLowerInvariant();
            var attrs = match.Groups[3].Value;
            var inner = match.Groups[4].Value;

            if (tag == "ul")
            {
                if (!isClose)
                {
                    var current = stack.Peek();
                    // 仅当当前层存在前置节点且未超出深度上限时，作为其子节点列表压栈；
                    // 顶层平级兄弟 <UL>（current.List == roots 且在栈底）仍复用 roots，避免退化为单链表。
                    if (stack.Count > 1 && current.LastNode is not null && stack.Count < MaxTocDepth)
                    {
                        stack.Push(new Frame(current.LastNode.children));
                    }
                    else
                    {
                        stack.Push(new Frame(current.List));
                    }
                }
                else if (stack.Count > 1)
                {
                    stack.Pop();
                }
                continue;
            }

            if (tag == "object" && !isClose)
            {
                var typeMatch = TypeAttrRegex().Match(attrs);
                if (typeMatch.Success)
                {
                    var objType = FirstNonEmpty(typeMatch.Groups[1].Value, typeMatch.Groups[2].Value, typeMatch.Groups[3].Value).Trim();
                    if (!string.Equals(objType, "text/sitemap", StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }
                }

                string? name = null;
                string? local = null;
                foreach (Match p in ParamRegex().Matches(inner))
                {
                    var pAttrs = p.Groups[1].Value;
                    var nm = NameAttrRegex().Match(pAttrs);
                    var vm = ValueAttrRegex().Match(pAttrs);
                    if (!nm.Success || !vm.Success) continue;

                    var key = FirstNonEmpty(nm.Groups[1].Value, nm.Groups[2].Value, nm.Groups[3].Value).Trim();
                    var val = WebUtility.HtmlDecode(FirstNonEmpty(vm.Groups[1].Value, vm.Groups[2].Value, vm.Groups[3].Value)).Trim();
                    if (string.Equals(key, "Name", StringComparison.OrdinalIgnoreCase))
                    {
                        name = val;
                    }
                    else if (string.Equals(key, "Local", StringComparison.OrdinalIgnoreCase))
                    {
                        local = NormalizeTopicRef(val);
                    }
                }

                if (!string.IsNullOrWhiteSpace(name) || !string.IsNullOrWhiteSpace(local))
                {
                    var node = new ChmTocNodeDto(
                        string.IsNullOrWhiteSpace(name) ? (local ?? "未命名主题") : name,
                        string.IsNullOrWhiteSpace(local) ? null : local,
                        []);
                    var top = stack.Peek();
                    top.List.Add(node);
                    top.LastNode = node;
                }
            }
        }

        return roots;
    }

    public List<ChmTocNodeDto> BuildFallbackToc(IEnumerable<string> htmlTopics)
    {
        return htmlTopics
            .OrderBy(static p => p, StringComparer.OrdinalIgnoreCase)
            .Select(static p => new ChmTocNodeDto(Path.GetFileName(p), p, []))
            .ToList();
    }

    public static string? NormalizeTopicRef(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        var clean = raw.Replace('\\', '/').Trim();
        var hashIdx = clean.IndexOf('#');
        if (hashIdx >= 0) clean = clean[..hashIdx];
        var queryIdx = clean.IndexOf('?');
        if (queryIdx >= 0) clean = clean[..queryIdx];
        clean = clean.TrimStart('/');
        return clean.Length == 0 ? null : clean;
    }

    private static string FirstNonEmpty(string a, string b, string c)
    {
        if (!string.IsNullOrEmpty(a)) return a;
        if (!string.IsNullOrEmpty(b)) return b;
        return c;
    }
}
