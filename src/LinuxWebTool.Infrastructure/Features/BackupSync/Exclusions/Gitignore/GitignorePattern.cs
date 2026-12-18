namespace LinuxWebTool.Infrastructure.Features.BackupSync.Exclusions.Gitignore;

/// <summary>
/// 单条 .gitignore 规则的编译结果。匹配全程使用线性/DP 算法，不编译正则表达式，Native AOT 友好。
/// </summary>
public sealed class GitignorePattern
{
    public string RawLine { get; init; } = string.Empty;
    public string Body { get; init; } = string.Empty;       // 去掉 ! 与首尾斜杠后的原文
    public string BaseDir { get; init; } = string.Empty;    // 规则所属 .gitignore 所在相对目录（根为空）
    public bool Negated { get; init; }
    public bool DirectoryOnly { get; init; }
    public bool Anchored { get; init; }
    public string[] Segments { get; init; } = [];
    public int SourceLine { get; init; }

    public static GitignorePattern? Parse(string rawLine, string baseDir, int sourceLine, bool isCommentAllowed = true)
    {
        if (rawLine is null) return null;
        var line = rawLine.TrimEnd('\r');
        if (sourceLine == 1 && line.Length > 0 && line[0] == '﻿') line = line[1..];
        line = TrimUnescapedTrailingSpaces(line);
        if (line.Length == 0) return null;
        if (isCommentAllowed && line[0] == '#') return null;

        var negated = false;
        var body = line;
        if (body[0] == '!' && body.Length > 1)
        {
            negated = true;
            body = body[1..];
        }
        if (body.Length == 0) return null;

        var directoryOnly = false;
        if (body.Length > 1 && body[^1] == '/' && !IsEscaped(body, body.Length - 1))
        {
            directoryOnly = true;
            body = body[..^1];
        }
        if (body.Length == 0) return null;

        var anchored = false;
        if (body[0] == '/')
        {
            anchored = true;
            body = body[1..];
        }
        else if (body.Contains('/'))
        {
            anchored = true;
        }
        if (body.Length == 0) return null;

        var segments = body.Split('/');
        if (anchored && segments.Length > 1 && segments[0] == "**")
        {
            // **/foo 允许匹配任意深度，锚定于根也成立，无需特殊展开
        }

        return new GitignorePattern
        {
            RawLine = line,
            Body = body,
            BaseDir = NormalizeBaseDir(baseDir),
            Negated = negated,
            DirectoryOnly = directoryOnly,
            Anchored = anchored,
            Segments = segments,
            SourceLine = sourceLine
        };
    }

    internal static string NormalizeBaseDir(string? baseDir)
        => string.IsNullOrWhiteSpace(baseDir) ? string.Empty : baseDir.Replace('\\', '/').Trim('/');

    private static bool IsEscaped(string s, int index)
    {
        var bs = 0;
        for (var i = index - 1; i >= 0 && s[i] == '\\'; i--) bs++;
        return bs % 2 == 1;
    }

    private static string TrimUnescapedTrailingSpaces(string s)
    {
        var end = s.Length;
        while (end > 0 && s[end - 1] == ' ')
        {
            if (IsEscaped(s, end - 1)) break;
            end--;
        }
        return end == s.Length ? s : s[..end];
    }
}

/// <summary>.gitignore 兼容匹配核心（glob 段匹配 + ** 路径 DP，无正则、无回溯爆炸风险）。</summary>
public static class GitignoreGlob
{
    public static bool MatchPattern(GitignorePattern rule, string relativePath, bool isDir, bool caseSensitive)
    {
        if (rule.DirectoryOnly && !isDir) return false;

        // 按 BaseDir 作用域裁剪
        var scopedPath = relativePath;
        if (rule.BaseDir.Length > 0)
        {
            if (!relativePath.StartsWith(rule.BaseDir + "/", StringComparison.Ordinal) &&
                !relativePath.Equals(rule.BaseDir, StringComparison.Ordinal))
            {
                return false;
            }
            if (relativePath.Length == rule.BaseDir.Length) return false; // .gitignore 不匹配其所在目录自身
            scopedPath = relativePath[(rule.BaseDir.Length + 1)..];
        }

        if (scopedPath.Length == 0) return false;

        if (!rule.Anchored)
        {
            // 无斜杠模式匹配任意层级的文件或目录名
            var lastSlash = scopedPath.LastIndexOf('/');
            var name = lastSlash >= 0 ? scopedPath[(lastSlash + 1)..] : scopedPath;
            return rule.Segments.Length == 1 && MatchSegment(rule.Segments[0], name, caseSensitive);
        }

        var pathSegments = scopedPath.Split('/');
        return MatchSegments(rule.Segments, pathSegments, caseSensitive);
    }

    public static bool MatchSegments(string[] patternSegments, string[] pathSegments, bool caseSensitive)
    {
        var p = patternSegments.Length;
        var n = pathSegments.Length;
        // dp[i, j] = patternSegments[i..] 是否匹配 pathSegments[j..]
        var dp = new bool[p + 1, n + 1];
        dp[p, n] = true;
        for (var i = p - 1; i >= 0; i--)
        {
            var seg = patternSegments[i];
            if (seg == "**")
            {
                var isTrailing = i == p - 1;
                if (isTrailing)
                {
                    // 结尾 /** 至少匹配一层（"a/**" 不匹配 "a" 目录自身）
                    dp[i, n] = false;
                    for (var j = n - 1; j >= 0; j--)
                    {
                        dp[i, j] = dp[i + 1, j + 1] || dp[i, j + 1];
                    }
                }
                else
                {
                    for (var j = n; j >= 0; j--)
                    {
                        dp[i, j] = dp[i + 1, j] || (j < n && dp[i, j + 1]);
                    }
                }
            }
            else
            {
                for (var j = n - 1; j >= 0; j--)
                {
                    dp[i, j] = dp[i + 1, j + 1] && MatchSegment(seg, pathSegments[j], caseSensitive);
                }
            }
        }
        return dp[0, 0];
    }

    public static bool MatchSegment(string pattern, string text, bool caseSensitive)
    {
        var pi = 0;
        var si = 0;
        var starP = -1;
        var starS = -1;

        while (si < text.Length)
        {
            if (pi < pattern.Length)
            {
                var pc = pattern[pi];
                if (pc == '\\' && pi + 1 < pattern.Length)
                {
                    if (CharEq(pattern[pi + 1], text[si], caseSensitive))
                    {
                        pi += 2;
                        si++;
                        continue;
                    }
                }
                else if (pc == '*')
                {
                    starP = pi++;
                    starS = si;
                    continue;
                }
                else if (pc == '?')
                {
                    pi++;
                    si++;
                    continue;
                }
                else if (pc == '[')
                {
                    var parsed = TryMatchClass(pattern, pi, text[si], caseSensitive, out var nextIndex, out var matched, out var valid);
                    if (parsed && valid)
                    {
                        if (matched)
                        {
                            pi = nextIndex;
                            si++;
                            continue;
                        }
                    }
                    else if (CharEq(pc, text[si], caseSensitive))
                    {
                        pi++;
                        si++;
                        continue;
                    }
                }
                else if (CharEq(pc, text[si], caseSensitive))
                {
                    pi++;
                    si++;
                    continue;
                }
            }

            if (starP >= 0)
            {
                pi = starP + 1;
                si = ++starS;
                continue;
            }
            return false;
        }

        while (pi < pattern.Length && pattern[pi] == '*') pi++;
        return pi == pattern.Length;
    }

    private static bool TryMatchClass(string pattern, int start, char c, bool caseSensitive, out int nextIndex, out bool matched, out bool valid)
    {
        nextIndex = start + 1;
        matched = false;
        valid = false;

        var i = start + 1;
        var negated = false;
        if (i < pattern.Length && (pattern[i] == '!' || pattern[i] == '^'))
        {
            negated = true;
            i++;
        }

        var hit = false;
        var any = false;
        if (i < pattern.Length && pattern[i] == ']')
        {
            any = true;
            if (CharEq(']', c, caseSensitive)) hit = true;
            i++;
        }

        while (i < pattern.Length && pattern[i] != ']')
        {
            char lo;
            if (pattern[i] == '\\' && i + 1 < pattern.Length)
            {
                lo = pattern[i + 1];
                i += 2;
            }
            else
            {
                lo = pattern[i++];
            }

            if (i + 1 < pattern.Length && pattern[i] == '-' && pattern[i + 1] != ']')
            {
                i++;
                char hi;
                if (pattern[i] == '\\' && i + 1 < pattern.Length)
                {
                    hi = pattern[i + 1];
                    i += 2;
                }
                else
                {
                    hi = pattern[i++];
                }

                var cc = c;
                if (!caseSensitive)
                {
                    lo = char.ToLowerInvariant(lo);
                    hi = char.ToLowerInvariant(hi);
                    cc = char.ToLowerInvariant(cc);
                }
                if (cc >= lo && cc <= hi) hit = true;
            }
            else if (CharEq(lo, c, caseSensitive))
            {
                hit = true;
            }
            any = true;
        }

        if (i >= pattern.Length || pattern[i] != ']')
        {
            valid = false;
            return true; // 未闭合 [ 按字面字符处理
        }

        valid = true;
        nextIndex = i + 1;
        matched = any && (negated ? !hit : hit);
        return true;
    }

    private static bool CharEq(char a, char b, bool caseSensitive)
    {
        if (caseSensitive) return a == b;
        return char.ToLowerInvariant(a) == char.ToLowerInvariant(b);
    }
}
