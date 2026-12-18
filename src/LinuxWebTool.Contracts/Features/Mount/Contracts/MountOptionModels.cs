namespace LinuxWebTool.Contracts.Features.Mount.Contracts;

/// <summary>挂载选项下拉候选项。</summary>
public sealed record MountOptionChoice(string Value, string Label);

/// <summary>挂载选项字段校验规则。</summary>
public sealed record MountOptionValidation(string? Pattern = null, double? Min = null, double? Max = null, string? Message = null);

/// <summary>单个挂载选项字段的声明式描述。</summary>
public sealed record MountOptionFieldSchema(
    string Key,
    string Label,
    string Type,
    string? DefaultValue = null,
    IReadOnlyList<MountOptionChoice>? Options = null,
    string? Help = null,
    string? Group = null,
    MountOptionValidation? Validation = null);

/// <summary>协议级挂载选项 schema。</summary>
public sealed record MountOptionSchema(string Backend, string Label, IReadOnlyList<MountOptionFieldSchema> Fields);

/// <summary>选项校验结果。</summary>
public sealed record MountOptionValidationResult(bool Success, string? Error = null)
{
    public static MountOptionValidationResult Ok { get; } = new(true);
    public static MountOptionValidationResult Fail(string error) => new(false, error);
}

/// <summary>解析后的单条原始选项（保留原文用于无损往返）。</summary>
public sealed record MountOptionToken(string Raw, string Key, string? Value);

/// <summary>挂载选项文档：单一原始字符串解析后的有序选项集合。</summary>
public sealed class MountOptionDocument
{
    public List<MountOptionToken> Tokens { get; init; } = [];

    /// <summary>序列化分隔符（SMB 为逗号，rclone 为空格）。</summary>
    public string Separator { get; init; } = ",";

    /// <summary>是否为 rclone 风格 CLI 标志（--flag / --flag=value）。</summary>
    public bool IsCliFlags { get; init; }
}

/// <summary>应用单个选项后的结果。</summary>
public sealed record MountOptionApplyResult(bool Success, MountOptionDocument Document, string? Error = null);

/// <summary>按挂载协议解析、校验并生成运行参数的策略适配器。</summary>
public interface IMountOptionAdapter
{
    /// <summary>协议标识：smb / webdav / sftp / s3。</summary>
    string Backend { get; }

    /// <summary>当前协议的选项 schema。</summary>
    MountOptionSchema Schema { get; }

    MountOptionSchema GetSchema() => Schema;

    /// <summary>解析原始选项字符串，保留未知选项与顺序。</summary>
    MountOptionDocument Parse(string? raw);

    /// <summary>无损更新（或追加/移除）单个选项，保留其余未知选项与顺序。</summary>
    MountOptionApplyResult Apply(MountOptionDocument parsed, string key, string? value);

    /// <summary>将选项文档序列化回原始字符串。</summary>
    string Serialize(MountOptionDocument parsed);

    /// <summary>校验原始选项，严格拦截系统保留项与非法值。</summary>
    MountOptionValidationResult Validate(string? raw);

    /// <summary>生成可传入底层挂载命令的运行期参数。</summary>
    IReadOnlyList<string> BuildRuntimeArgs(string? raw);
}
