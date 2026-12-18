using System.Text;
using LinuxWebTool.Infrastructure.Features.BackupSync.Exclusions.Gitignore;

namespace LinuxWebTool.Infrastructure.Features.BackupSync.Exclusions.GoodSync;

public sealed record TixJobFilter(
    string Name,
    List<string> IncludedRules,
    List<string> ExcludedRules,
    string GitignoreRules,
    List<string> Warnings);

public sealed record TixParseResult(List<TixJobFilter> Jobs, List<string> Warnings);

public sealed record TixExportResult(string Content, List<string> Warnings);

/// <summary>
/// GoodSync .tix 过滤规则解析与尽力导出（纯字符串扫描，无正则、Native AOT 友好）。
/// 只映射 name / path / 裸模式；其余条件语法会给出明确警告，绝不静默丢弃。
/// </summary>
public static class TixRuleCodec
{
    private static readonly string[] UnsupportedPrefixes =
    [
        "size ", "date ", "age ", "mtime ", "ctime ", "attr ", "flags ", "empty",
        "older ", "newer ", "not ", "and ", "or ", "if ", "regex ", "type ", "include ", "exclude "
    ];

    public static TixParseResult Parse(string content)
    {
        var jobs = new List<TixJobFilter>();
        var globalWarnings = new List<string>();
        var text = content.TrimStart('﻿');

        var cursor = 0;
        while (true)
        {
            var start = text.IndexOf("<Job>", cursor, StringComparison.Ordinal);
            if (start < 0) break;
            var end = text.IndexOf("</Job>", start + 5, StringComparison.Ordinal);
            if (end < 0) break;
            var block = text[(start + 5)..end];
            cursor = end + 6;

            var nameRaw = ExtractQuotedProperty(block, "Name");
            var name = nameRaw is null ? $"Job-{jobs.Count + 1}" : DecodeTixString(nameRaw);
            var included = ExtractMatches(block, "Included");
            var excluded = ExtractMatches(block, "Excluded");
            var warnings = new List<string>();
            var gitignoreLines = new List<string>();

            if (included.Count > 0)
            {
                warnings.Add("GoodSync 包含列表(Included)在白名单模式下语义与 gitignore 不完全等价，已尽力用 ! 否定规则近似");
                foreach (var rule in included)
                {
                    var mapped = MapRule(rule, negate: true, warnings);
                    if (mapped is not null) gitignoreLines.Add(mapped);
                }
            }
            foreach (var rule in excluded)
            {
                var mapped = MapRule(rule, negate: false, warnings);
                if (mapped is not null) gitignoreLines.Add(mapped);
            }

            jobs.Add(new TixJobFilter(
                name,
                included,
                excluded,
                string.Join('\n', gitignoreLines),
                warnings));
        }

        if (jobs.Count == 0) globalWarnings.Add("未在 .tix 内容中发现 <Job> 任务块");
        return new TixParseResult(jobs, globalWarnings);
    }

    public static TixExportResult Export(string? gitignoreRules, string jobName = "LWT Excludes")
    {
        var warnings = new List<string>();
        var patterns = GitignoreRuleSet.ParsePatterns(gitignoreRules, caseSensitive: true);
        var included = new List<string>();
        var excluded = new List<string>();

        foreach (var rule in patterns)
        {
            if (rule.Negated)
            {
                warnings.Add($"否定规则 \"!{rule.Body}\" 导出为 GoodSync 包含规则；GoodSync 中排除优先级高于包含，无法保证等价");
            }
            if (rule.DirectoryOnly)
            {
                warnings.Add($"目录限定规则 \"{rule.RawLine}\" 在 GoodSync 中会同时匹配同名文件，已按名称模式近似导出");
            }

            var body = rule.Body;
            if (rule.Anchored)
            {
                if (body.Contains("**", StringComparison.Ordinal))
                {
                    warnings.Add($"路径规则 \"{rule.RawLine}\" 含 **，GoodSync 无等价语法，已以 * 近似导出");
                    body = body.Replace("**", "*");
                }
                var path = "/" + body.TrimStart('/');
                (rule.Negated ? included : excluded).Add("path " + path);
            }
            else
            {
                if (body.Contains("**", StringComparison.Ordinal))
                {
                    warnings.Add($"名称规则 \"{rule.RawLine}\" 含 **，GoodSync 无等价语法，已以 * 近似导出");
                    body = body.Replace("**", "*");
                }
                (rule.Negated ? included : excluded).Add("name " + body);
            }
        }

        var sb = new StringBuilder();
        sb.AppendLine("<GoodSyncSettings>");
        sb.AppendLine("Jobs = { | <Job>");
        sb.AppendLine(FormatStringProperty("Name", jobName));
        sb.AppendLine("Filters = <Filters>");
        sb.AppendLine("Included = <FileMask>");
        sb.AppendLine("Matches = (");
        AppendRules(sb, included);
        sb.AppendLine(") </FileMask>");
        sb.AppendLine("Excluded = <FileMask>");
        sb.AppendLine("Matches = (");
        AppendRules(sb, excluded);
        sb.AppendLine(") </FileMask>");
        sb.AppendLine("</Filters>");
        sb.AppendLine("</Job>");
        sb.AppendLine(" } Groups = { } </GoodSyncSettings>");
        return new TixExportResult(sb.ToString(), warnings);
    }

    private static void AppendRules(StringBuilder sb, List<string> rules)
    {
        foreach (var rule in rules)
        {
            sb.Append("    \"").Append(EncodeTixString(rule)).AppendLine("\"");
        }
    }

    private static string FormatStringProperty(string name, string value)
        => $"{name} = \"{EncodeTixString(value)}\"";

    private static string? MapRule(string rule, bool negate, List<string> warnings)
    {
        var trimmed = rule.Trim();
        if (trimmed.Length == 0) return null;

        string mapped;
        if (StartsWithToken(trimmed, "path"))
        {
            var rest = trimmed[5..].Trim().Replace('\\', '/');
            if (rest.Length == 0)
            {
                warnings.Add($"跳过空的 path 规则: \"{rule}\"");
                return null;
            }
            if (rest.Contains("..", StringComparison.Ordinal))
            {
                warnings.Add($"跳过包含路径穿越的规则: \"{rule}\"");
                return null;
            }
            mapped = rest.StartsWith('/') ? rest : "/" + rest;
        }
        else if (StartsWithToken(trimmed, "name"))
        {
            var rest = trimmed[5..].Trim();
            if (rest.Length == 0)
            {
                warnings.Add($"跳过空的 name 规则: \"{rule}\"");
                return null;
            }
            if (rest.Contains('/'))
            {
                warnings.Add($"name 规则含路径分隔符，无法完整映射: \"{rule}\"");
            }
            mapped = EscapeLeadingMarker(rest);
        }
        else
        {
            foreach (var prefix in UnsupportedPrefixes)
            {
                if (trimmed.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                {
                    warnings.Add($"无法映射的 GoodSync 条件/特殊规则，已忽略: \"{rule}\"");
                    return null;
                }
            }
            var rest = trimmed.Replace('\\', '/');
            mapped = rest.Contains('/') ? rest : EscapeLeadingMarker(rest);
        }

        if (negate) mapped = "!" + mapped;
        return mapped;
    }

    private static string EscapeLeadingMarker(string pattern)
        => pattern.Length > 0 && pattern[0] is '#' or '!' ? "\\" + pattern : pattern;

    private static bool StartsWithToken(string text, string token)
    {
        if (!text.StartsWith(token, StringComparison.OrdinalIgnoreCase)) return false;
        return text.Length > token.Length && char.IsWhiteSpace(text[token.Length]);
    }

    private static string? ExtractQuotedProperty(string block, string propName)
    {
        var marker = propName + " = \"";
        var idx = block.IndexOf(marker, StringComparison.Ordinal);
        if (idx < 0)
        {
            marker = propName + "=\"";
            idx = block.IndexOf(marker, StringComparison.Ordinal);
            if (idx < 0) return null;
        }
        var start = idx + marker.Length;
        return ReadQuotedRaw(block, start);
    }

    private static string? ReadQuotedRaw(string text, int start)
    {
        var sb = new StringBuilder();
        for (var i = start; i < text.Length; i++)
        {
            var c = text[i];
            if (c == '"') return sb.ToString();
            if (c == '\\' && i + 1 < text.Length)
            {
                sb.Append(c).Append(text[i + 1]);
                i++;
                continue;
            }
            sb.Append(c);
        }
        return null;
    }

    private static List<string> ExtractMatches(string jobBlock, string sectionName)
    {
        var result = new List<string>();
        var sectionMarker = sectionName + " = <FileMask>";
        var sectionStart = jobBlock.IndexOf(sectionMarker, StringComparison.Ordinal);
        if (sectionStart < 0) return result;
        var matchesMarker = "Matches = (";
        var matchesStart = jobBlock.IndexOf(matchesMarker, sectionStart + sectionMarker.Length, StringComparison.Ordinal);
        if (matchesStart < 0) return result;

        var i = matchesStart + matchesMarker.Length;
        var inQuote = false;
        var quoteStart = -1;
        for (; i < jobBlock.Length; i++)
        {
            var c = jobBlock[i];
            if (inQuote)
            {
                if (c == '\\' && i + 1 < jobBlock.Length)
                {
                    i++;
                    continue;
                }
                if (c == '"')
                {
                    inQuote = false;
                    result.Add(DecodeTixString(jobBlock[(quoteStart + 1)..i]));
                }
                continue;
            }
            if (c == '"')
            {
                inQuote = true;
                quoteStart = i;
                continue;
            }
            if (c == ')') break;
        }
        return result;
    }

    /// <summary>解码 .tix 字符串：\NNN; 十进制字节序列（UTF-8）以及 \" \\ 转义。</summary>
    public static string DecodeTixString(string raw)
    {
        if (raw.IndexOf('\\') < 0) return raw;
        var sb = new StringBuilder(raw.Length);
        var bytes = new List<byte>();
        var i = 0;
        while (i < raw.Length)
        {
            var c = raw[i];
            if (c == '\\' && i + 1 < raw.Length)
            {
                var next = raw[i + 1];
                if (char.IsAsciiDigit(next))
                {
                    var j = i + 1;
                    while (j < raw.Length && char.IsAsciiDigit(raw[j])) j++;
                    if (j < raw.Length && raw[j] == ';' && byte.TryParse(raw.AsSpan(i + 1, j - i - 1), out var b))
                    {
                        bytes.Add(b);
                        i = j + 1;
                        continue;
                    }
                }
                FlushBytes(sb, bytes);
                if (next is '\\' or '"')
                {
                    sb.Append(next);
                }
                else
                {
                    sb.Append('\\').Append(next);
                }
                i += 2;
                continue;
            }
            FlushBytes(sb, bytes);
            sb.Append(c);
            i++;
        }
        FlushBytes(sb, bytes);
        return sb.ToString();
    }

    private static void FlushBytes(StringBuilder sb, List<byte> bytes)
    {
        if (bytes.Count == 0) return;
        sb.Append(Encoding.UTF8.GetString(bytes.ToArray()));
        bytes.Clear();
    }

    public static string EncodeTixString(string value)
    {
        var sb = new StringBuilder(value.Length);
        Span<byte> buffer = stackalloc byte[4];
        foreach (var rune in value.EnumerateRunes())
        {
            if (rune.Value is '"' or '\\')
            {
                sb.Append('\\').Append((char)rune.Value);
            }
            else if (rune.Value < 128)
            {
                sb.Append((char)rune.Value);
            }
            else
            {
                var written = rune.EncodeToUtf8(buffer);
                for (var i = 0; i < written; i++)
                {
                    sb.Append('\\').Append(buffer[i]).Append(';');
                }
            }
        }
        return sb.ToString();
    }
}
