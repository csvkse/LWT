using System.Globalization;
using System.Text.RegularExpressions;
namespace LinuxWebTool.Infrastructure.Features.Mount.Adapters;

/// <summary>SMB(CIFS) 挂载选项适配器：逗号分隔的 key=value / flag 字符串为唯一持久化事实源。</summary>
public sealed class SmbMountOptionAdapter : IMountOptionAdapter
{
    private static readonly HashSet<string> ReservedKeys = new(StringComparer.OrdinalIgnoreCase) { "credentials", "password" };

    public string Backend => "smb";

    public MountOptionSchema Schema { get; } = new("smb", "SMB 挂载选项",
    [
        new("vers", "SMB 协议版本", "select", "3.0",
            [new("1.0", "SMB 1.0"), new("2.0", "SMB 2.0"), new("2.1", "SMB 2.1"), new("3.0", "SMB 3.0"), new("3.1.1", "SMB 3.1.1")],
            "选择 NAS 支持的 SMB 协议版本", "协议"),
        new("iocharset", "字符集", "select", "utf8",
            [new("utf8", "UTF-8")], "文件名编码，默认 utf8", "协议"),
        new("uid", "UID", "number", null, Help: "挂载文件属主 UID", Group: "权限", Validation: new(Min: 0)),
        new("gid", "GID", "number", null, Help: "挂载文件属组 GID", Group: "权限", Validation: new(Min: 0)),
        new("file_mode", "文件权限", "text", "0755", Help: "八进制权限位，如 0644", Group: "权限",
            Validation: new(Pattern: "^[0-7]{3,4}$", Message: "文件权限须为 3~4 位八进制数字")),
        new("dir_mode", "目录权限", "text", "0755", Help: "八进制权限位，如 0755", Group: "权限",
            Validation: new(Pattern: "^[0-7]{3,4}$", Message: "目录权限须为 3~4 位八进制数字")),
        new("ro", "只读挂载", "checkbox", "false", Help: "以只读方式挂载共享", Group: "权限"),
        new("echo_interval", "心跳间隔（秒）", "number", "10", Help: "缩短远端失联时内核阻塞窗口", Group: "可靠性",
            Validation: new(Min: 1, Max: 600)),
        new("nobrl", "禁用字节范围锁", "checkbox", "false", Help: "避免部分 NAS 的锁协商卡死", Group: "可靠性"),
    ]);

    public MountOptionDocument Parse(string? raw)
    {
        var tokens = new List<MountOptionToken>();
        if (!string.IsNullOrWhiteSpace(raw))
        {
            foreach (var entry in raw.Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries))
            {
                tokens.Add(ParseToken(entry));
            }
        }
        return new MountOptionDocument { Tokens = tokens, Separator = ",", IsCliFlags = false };
    }

    public string Serialize(MountOptionDocument parsed) =>
        string.Join(",", parsed.Tokens.Select(t => t.Raw).Where(r => !string.IsNullOrEmpty(r)));

    public MountOptionApplyResult Apply(MountOptionDocument parsed, string key, string? value)
    {
        var normalized = NormalizeKey(key);
        if (normalized.Length == 0) return new(false, parsed, "选项名不能为空");
        if (IsReservedKey(normalized)) return new(false, parsed, $"禁止覆盖系统保留选项：{normalized}");

        var field = FindField(normalized);
        var validationError = value is null || value.Length == 0 ? null : ValidateValue(field, normalized, value, allowNull: true);
        if (validationError is not null) return new(false, parsed, validationError);

        var remove = value is null || value.Length == 0 || field?.Type == "checkbox" && !MountOptionValueParser.ParseBool(value);
        var newRaw = remove ? null : field?.Type == "checkbox" ? normalized : $"{normalized}={value}";

        var tokens = new List<MountOptionToken>(parsed.Tokens.Count + 1);
        var replaced = false;
        foreach (var token in parsed.Tokens)
        {
            if (string.Equals(token.Key, normalized, StringComparison.OrdinalIgnoreCase))
            {
                if (!replaced && newRaw is not null)
                {
                    tokens.Add(new MountOptionToken(newRaw, normalized, field?.Type == "checkbox" ? null : value));
                    replaced = true;
                }
                continue;
            }
            tokens.Add(token);
        }
        if (!replaced && newRaw is not null)
        {
            tokens.Add(new MountOptionToken(newRaw, normalized, field?.Type == "checkbox" ? null : value));
        }
        return new(true, new MountOptionDocument { Tokens = tokens, Separator = ",", IsCliFlags = false });
    }

    public MountOptionValidationResult Validate(string? raw)
    {
        if (raw is not null && raw.Any(char.IsControl)) return MountOptionValidationResult.Fail("挂载选项不能包含控制字符");
        foreach (var token in Parse(raw).Tokens)
        {
            if (token.Key.Length == 0) return MountOptionValidationResult.Fail("挂载选项格式不正确");
            if (IsReservedKey(token.Key)) return MountOptionValidationResult.Fail($"禁止覆盖系统保留选项：{token.Key}");
            var error = ValidateValue(FindField(token.Key), token.Key, token.Value, allowNull: true);
            if (error is not null) return MountOptionValidationResult.Fail(error);
        }
        return MountOptionValidationResult.Ok;
    }

    public IReadOnlyList<string> BuildRuntimeArgs(string? raw) => BuildOptionParts(raw, credentialFile: null);

    /// <summary>生成 mount -t cifs -o 的完整选项串，凭据文件由调用方按挂载实例注入。</summary>
    public string BuildOptions(string? raw, string? credentialFile = null) =>
        string.Join(",", BuildOptionParts(raw, credentialFile));

    public static bool HasReadOnlyOption(string? raw) => Default.Parse(raw).Tokens.Any(t => t.Key == "ro");

    public static int ResolvePort(string? raw, int defaultPort = 445)
    {
        var token = Default.Parse(raw).Tokens.FirstOrDefault(t => t.Key == "port");
        return token?.Value is not null && int.TryParse(token.Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var port)
            && port is > 0 and <= 65535 ? port : defaultPort;
    }

    internal static readonly SmbMountOptionAdapter Default = new();

    private IReadOnlyList<string> BuildOptionParts(string? raw, string? credentialFile)
    {
        var tokens = Parse(raw).Tokens.Where(t => t.Key.Length > 0 && !IsReservedKey(t.Key)).ToList();
        var parts = new List<string>();
        var hasCharset = tokens.Any(t => string.Equals(t.Key, "iocharset", StringComparison.OrdinalIgnoreCase));
        if (!hasCharset) parts.Add("iocharset=utf8");
        parts.AddRange(tokens.Select(t => t.Raw));

        if (HasReadOnlyOption(raw))
        {
            if (!tokens.Any(t => string.Equals(t.Key, "file_mode", StringComparison.OrdinalIgnoreCase))) parts.Add("file_mode=0555");
            if (!tokens.Any(t => string.Equals(t.Key, "dir_mode", StringComparison.OrdinalIgnoreCase))) parts.Add("dir_mode=0555");
        }
        // 默认注入 echo_interval=10 心跳参数，避免远端失联时内核进程长期卡死在 D 状态。
        if (!tokens.Any(t => string.Equals(t.Key, "echo_interval", StringComparison.OrdinalIgnoreCase))) parts.Add("echo_interval=10");
        if (!string.IsNullOrEmpty(credentialFile)) parts.Add($"credentials={credentialFile}");
        return parts;
    }

    private static MountOptionToken ParseToken(string token)
    {
        var index = token.IndexOf('=');
        if (index < 0) return new(token, token.Trim().ToLowerInvariant(), null);
        var key = token[..index].Trim().ToLowerInvariant();
        return new(token, key, token[(index + 1)..].Trim());
    }

    private static string NormalizeKey(string? key) => (key ?? string.Empty).Trim().ToLowerInvariant();

    private static bool IsReservedKey(string key) => ReservedKeys.Contains(key);

    private MountOptionFieldSchema? FindField(string key) =>
        Schema.Fields.FirstOrDefault(f => string.Equals(f.Key, key, StringComparison.OrdinalIgnoreCase));

    private static string? ValidateValue(MountOptionFieldSchema? field, string key, string? value, bool allowNull)
    {
        if (value is null)
        {
            if (allowNull || field is null) return null;
            return $"选项 {key} 缺少取值";
        }
        if (value.Any(char.IsControl)) return "挂载选项不能包含控制字符";
        if (value.Contains(',')) return "挂载选项取值不能包含逗号";
        if (field is null) return null;
        return MountOptionValueParser.ValidateField(field, key, value, nullMeansTrue: true);
    }
}

/// <summary>WebDAV 挂载选项适配器（rclone mount CLI 标志）。</summary>
public sealed class WebDavMountOptionAdapter : RcloneCliOptionAdapter
{
    public WebDavMountOptionAdapter()
        : base("webdav", "WebDAV 挂载选项",
        [
            new("--vfs-cache-mode", "VFS 缓存模式", "select", "writes",
                [new("off", "off"), new("minimal", "minimal"), new("writes", "writes"), new("full", "full")],
                "写缓存模式，writes 兼顾性能与安全", "缓存"),
            new("--vfs-cache-max-size", "最大缓存大小", "text", "1G", Help: "例如 512M / 1G / 10G", Group: "缓存"),
            new("--dir-cache-time", "目录缓存时间", "text", "5m", Help: "例如 5m / 1h", Group: "缓存"),
            new("--poll-interval", "轮询间隔", "text", "0", Help: "远端变更轮询间隔，0 表示禁用", Group: "缓存"),
            new("--vfs-write-back", "写回延迟", "text", "5s", Help: "延迟写回远端的时间窗口", Group: "缓存"),
            new("--timeout", "远端超时", "text", "1m", Help: "远端请求超时时间", Group: "网络"),
            new("--allow-other", "允许其他用户访问", "checkbox", "false", Help: "允许非挂载进程访问该挂载点", Group: "访问"),
        ]) { }
}

/// <summary>SFTP 挂载选项适配器（rclone mount CLI 标志）。</summary>
public sealed class SftpMountOptionAdapter : RcloneCliOptionAdapter
{
    public SftpMountOptionAdapter()
        : base("sftp", "SFTP 挂载选项",
        [
            new("--vfs-cache-mode", "VFS 缓存模式", "select", "writes",
                [new("off", "off"), new("minimal", "minimal"), new("writes", "writes"), new("full", "full")],
                "写缓存模式", "缓存"),
            new("--vfs-cache-max-size", "最大缓存大小", "text", "1G", Help: "例如 512M / 1G / 10G", Group: "缓存"),
            new("--sftp-concurrency", "SFTP 并发数", "number", "64", Help: "并发请求上限", Group: "传输",
                Validation: new(Min: 1, Max: 1024)),
            new("--sftp-chunk-size", "SFTP 分块大小", "text", "32Ki", Help: "上传/下载分块大小", Group: "传输"),
            new("--dir-cache-time", "目录缓存时间", "text", "5m", Help: "例如 5m / 1h", Group: "缓存"),
            new("--timeout", "远端超时", "text", "1m", Help: "远端请求超时时间", Group: "网络"),
            new("--allow-other", "允许其他用户访问", "checkbox", "false", Help: "允许非挂载进程访问该挂载点", Group: "访问"),
        ]) { }
}

/// <summary>S3 挂载选项适配器（rclone mount CLI 标志）。</summary>
public sealed class S3MountOptionAdapter : RcloneCliOptionAdapter
{
    public S3MountOptionAdapter()
        : base("s3", "S3 挂载选项",
        [
            new("--vfs-cache-mode", "VFS 缓存模式", "select", "writes",
                [new("off", "off"), new("minimal", "minimal"), new("writes", "writes"), new("full", "full")],
                "写缓存模式", "缓存"),
            new("--vfs-cache-max-size", "最大缓存大小", "text", "1G", Help: "例如 512M / 1G / 10G", Group: "缓存"),
            new("--s3-chunk-size", "S3 分块大小", "text", "5Mi", Help: "上传分块大小，至少 5Mi", Group: "传输"),
            new("--s3-upload-concurrency", "上传并发数", "number", "4", Help: "并发上传分块数量", Group: "传输",
                Validation: new(Min: 1, Max: 64)),
            new("--dir-cache-time", "目录缓存时间", "text", "5m", Help: "例如 5m / 1h", Group: "缓存"),
            new("--allow-other", "允许其他用户访问", "checkbox", "false", Help: "允许非挂载进程访问该挂载点", Group: "访问"),
            new("--no-check-bucket", "跳过存储桶检查", "checkbox", "false", Help: "避免无 ListBucket 权限时启动失败", Group: "访问"),
        ]) { }
}

/// <summary>rclone CLI 标志适配器公共实现：空白分隔、保留未知标志与顺序、拦截系统保留项。</summary>
public abstract class RcloneCliOptionAdapter : IMountOptionAdapter
{
    private static readonly HashSet<string> ReservedKeys = new(StringComparer.OrdinalIgnoreCase) { "--config", "--daemon", "--cache-dir" };
    private static readonly HashSet<string> BooleanFlags = new(StringComparer.OrdinalIgnoreCase)
    {
        "--allow-other", "--no-check-bucket", "--read-only", "--no-modtime", "--no-seek", "--no-checksum",
        "--dirs-only", "--files-only", "--no-traverse", "--fast-list", "--use-mmap", "--dry-run",
    };
    private static readonly (string Key, string Value)[] DefaultRuntimeArgs =
    [
        ("--vfs-cache-mode", "writes"),
        ("--vfs-cache-max-size", "1G"),
    ];

    protected RcloneCliOptionAdapter(string backend, string label, IReadOnlyList<MountOptionFieldSchema> fields)
    {
        Backend = backend;
        Schema = new(backend, label, fields);
    }

    public string Backend { get; }

    public MountOptionSchema Schema { get; }

    public MountOptionDocument Parse(string? raw)
    {
        var tokens = new List<MountOptionToken>();
        if (string.IsNullOrWhiteSpace(raw)) return new MountOptionDocument { Tokens = tokens, Separator = " ", IsCliFlags = true };

        var parts = SplitCliTokens(raw);
        for (var i = 0; i < parts.Count; i++)
        {
            var part = parts[i];
            if (!part.StartsWith('-'))
            {
                tokens.Add(new MountOptionToken(part, string.Empty, null));
                continue;
            }
            var equals = part.IndexOf('=');
            if (equals > 0)
            {
                tokens.Add(new MountOptionToken(part, NormalizeKey(part[..equals]), part[(equals + 1)..]));
                continue;
            }
            var key = NormalizeKey(part);
            if (!BooleanFlags.Contains(key) && i + 1 < parts.Count && !parts[i + 1].StartsWith('-'))
            {
                var value = parts[++i];
                tokens.Add(new MountOptionToken(part + " " + value, key, value));
                continue;
            }
            tokens.Add(new MountOptionToken(part, key, null));
        }
        return new MountOptionDocument { Tokens = tokens, Separator = " ", IsCliFlags = true };
    }

    public string Serialize(MountOptionDocument parsed) =>
        string.Join(" ", parsed.Tokens.Select(t => t.Raw).Where(r => !string.IsNullOrEmpty(r)));

    public MountOptionApplyResult Apply(MountOptionDocument parsed, string key, string? value)
    {
        var normalized = NormalizeKey(key);
        if (!normalized.StartsWith('-')) normalized = "--" + normalized;
        if (normalized.Length <= 2) return new(false, parsed, "选项名不能为空");
        if (IsReservedKey(normalized)) return new(false, parsed, $"禁止覆盖系统保留选项：{normalized}");

        var field = FindField(normalized);
        var isCheckbox = field?.Type == "checkbox";
        if (value is not null && value.Length > 0)
        {
            var error = MountOptionValueParser.ValidateField(field ?? new MountOptionFieldSchema(normalized, normalized, "text"),
                normalized, value, nullMeansTrue: isCheckbox);
            if (error is not null) return new(false, parsed, error);
        }

        var remove = value is null || value.Length == 0 || isCheckbox && !MountOptionValueParser.ParseBool(value);
        var newRaw = remove ? null : isCheckbox ? normalized : $"{normalized}={value}";
        var tokens = new List<MountOptionToken>(parsed.Tokens.Count + 1);
        var replaced = false;
        foreach (var token in parsed.Tokens)
        {
            if (!string.IsNullOrEmpty(token.Key) && string.Equals(token.Key, normalized, StringComparison.OrdinalIgnoreCase))
            {
                if (!replaced && newRaw is not null)
                {
                    tokens.Add(new MountOptionToken(newRaw, normalized, isCheckbox ? null : value));
                    replaced = true;
                }
                continue;
            }
            tokens.Add(token);
        }
        if (!replaced && newRaw is not null)
        {
            tokens.Add(new MountOptionToken(newRaw, normalized, isCheckbox ? null : value));
        }
        return new(true, new MountOptionDocument { Tokens = tokens, Separator = " ", IsCliFlags = true });
    }

    public MountOptionValidationResult Validate(string? raw)
    {
        if (raw is not null && raw.Any(char.IsControl)) return MountOptionValidationResult.Fail("挂载选项不能包含控制字符");
        foreach (var token in Parse(raw).Tokens)
        {
            if (string.IsNullOrEmpty(token.Key))
                return MountOptionValidationResult.Fail("仅支持 --flag 或 --flag=value 形式的挂载选项");
            if (IsReservedKey(token.Key)) return MountOptionValidationResult.Fail($"禁止覆盖系统保留选项：{token.Key}");
            var field = FindField(token.Key);
            if (field is null) continue;
            if (field.Type == "checkbox")
            {
                if (token.Value is not null && !MountOptionValueParser.ParseBool(token.Value))
                    return MountOptionValidationResult.Fail($"选项 {token.Key} 须为布尔值");
                continue;
            }
            if (token.Value is null) return MountOptionValidationResult.Fail($"选项 {token.Key} 缺少取值");
            var error = MountOptionValueParser.ValidateField(field, token.Key, token.Value, nullMeansTrue: false);
            if (error is not null) return MountOptionValidationResult.Fail(error);
        }
        return MountOptionValidationResult.Ok;
    }

    public IReadOnlyList<string> BuildRuntimeArgs(string? raw)
    {
        var tokens = Parse(raw).Tokens
            .Where(t => !string.IsNullOrEmpty(t.Key) && !IsReservedKey(t.Key) && !string.IsNullOrEmpty(t.Raw))
            .ToList();
        var userKeys = tokens.Select(t => t.Key).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var result = new List<string>();
        foreach (var (key, value) in DefaultRuntimeArgs)
        {
            if (!userKeys.Contains(key)) result.Add($"{key}={value}");
        }
        result.AddRange(tokens.Select(t => t.Raw));
        return result;
    }

    private static string NormalizeKey(string? key)
    {
        var trimmed = (key ?? string.Empty).Trim();
        if (trimmed.StartsWith("--", StringComparison.Ordinal)) return "--" + trimmed[2..].ToLowerInvariant();
        if (trimmed.StartsWith('-')) return "-" + trimmed[1..].ToLowerInvariant();
        return "--" + trimmed.ToLowerInvariant();
    }

    private static bool IsReservedKey(string key) => ReservedKeys.Contains(key);

    private MountOptionFieldSchema? FindField(string key) =>
        Schema.Fields.FirstOrDefault(f => string.Equals(f.Key, key, StringComparison.OrdinalIgnoreCase));

    private static List<string> SplitCliTokens(string raw)
    {
        var result = new List<string>();
        var current = new System.Text.StringBuilder();
        char? quote = null;
        foreach (var ch in raw)
        {
            if (quote is not null)
            {
                if (ch == quote) { quote = null; continue; }
                current.Append(ch);
                continue;
            }
            if (ch is '"' or '\'') { quote = ch; continue; }
            if (char.IsWhiteSpace(ch))
            {
                if (current.Length > 0) { result.Add(current.ToString()); current.Clear(); }
                continue;
            }
            current.Append(ch);
        }
        if (current.Length > 0) result.Add(current.ToString());
        return result;
    }
}

internal static class MountOptionValueParser
{
    public static bool ParseBool(string? value)
    {
        if (string.IsNullOrEmpty(value)) return true;
        var normalized = value.Trim();
        if (normalized.Equals("true", StringComparison.OrdinalIgnoreCase)
            || normalized.Equals("1", StringComparison.Ordinal)
            || normalized.Equals("yes", StringComparison.OrdinalIgnoreCase)
            || normalized.Equals("on", StringComparison.OrdinalIgnoreCase)) return true;
        if (normalized.Equals("false", StringComparison.OrdinalIgnoreCase)
            || normalized.Equals("0", StringComparison.Ordinal)
            || normalized.Equals("no", StringComparison.OrdinalIgnoreCase)
            || normalized.Equals("off", StringComparison.OrdinalIgnoreCase)) return false;
        return false;
    }

    public static string? ValidateField(MountOptionFieldSchema field, string key, string value, bool nullMeansTrue)
    {
        if (value.Any(char.IsControl)) return "挂载选项不能包含控制字符";
        switch (field.Type)
        {
            case "checkbox":
                if (!IsBool(value)) return $"选项 {key} 须为布尔值";
                return null;
            case "number":
                if (!double.TryParse(value, NumberStyles.Float, CultureInfo.InvariantCulture, out var number))
                    return $"选项 {key} 须为数字";
                if (field.Validation?.Min is { } min && number < min) return $"选项 {key} 不能小于 {min}";
                if (field.Validation?.Max is { } max && number > max) return $"选项 {key} 不能大于 {max}";
                return null;
            case "select":
                if (field.Options is { Count: > 0 }
                    && !field.Options.Any(o => string.Equals(o.Value, value, StringComparison.OrdinalIgnoreCase)))
                    return $"选项 {key} 取值不合法：{value}";
                return null;
            default:
                if (!string.IsNullOrEmpty(field.Validation?.Pattern)
                    && !Regex.IsMatch(value, field.Validation.Pattern, RegexOptions.CultureInvariant))
                    return field.Validation.Message ?? $"选项 {key} 格式不正确";
                return null;
        }
    }

    private static bool IsBool(string value)
    {
        var normalized = value.Trim();
        return normalized.Equals("true", StringComparison.OrdinalIgnoreCase)
            || normalized.Equals("false", StringComparison.OrdinalIgnoreCase)
            || normalized.Equals("1", StringComparison.Ordinal)
            || normalized.Equals("0", StringComparison.Ordinal)
            || normalized.Equals("yes", StringComparison.OrdinalIgnoreCase)
            || normalized.Equals("no", StringComparison.OrdinalIgnoreCase)
            || normalized.Equals("on", StringComparison.OrdinalIgnoreCase)
            || normalized.Equals("off", StringComparison.OrdinalIgnoreCase);
    }
}
