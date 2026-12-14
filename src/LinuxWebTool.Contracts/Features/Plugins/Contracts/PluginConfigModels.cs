using System.Text.Json;

namespace LinuxWebTool.Contracts.Features.Plugins.Contracts;

/// <summary>
/// 插件声明式配置读取结果（脱敏快照）。
/// 密钥字段永不出现在 <see cref="Config"/> 中，只在 <see cref="Secrets"/> 里以「是否已设置」的布尔标志出现。
/// </summary>
public sealed record PluginConfigDocumentDto
{
    /// <summary>非敏感配置：schema 普通字段（含 default 补齐）与历史 config.json 内容。</summary>
    public Dictionary<string, JsonElement> Config { get; init; } = new(StringComparer.Ordinal);

    /// <summary>密钥设置状态：字段名 → 是否已设置（永不回显明文）。</summary>
    public Dictionary<string, bool> Secrets { get; init; } = new(StringComparer.Ordinal);

    /// <summary>插件清单是否声明了可用的 <c>configSchema.properties</c>。</summary>
    public bool HasSchema { get; init; }
}

/// <summary>
/// 插件配置更新请求：普通配置与密钥分离提交。
/// </summary>
public sealed record PluginConfigUpdateRequest
{
    /// <summary>非敏感配置键值；null 表示本次不改动 config.json。</summary>
    public Dictionary<string, JsonElement>? Config { get; init; }

    /// <summary>密钥键值；空字符串表示清除该密钥，null 表示本次不改动 secrets.json。</summary>
    public Dictionary<string, string>? Secrets { get; init; }

    /// <summary>存在 <c>x-restart-required</c> 字段变更且插件正在运行时，是否触发重启。</summary>
    public bool AutoRestart { get; init; }
}

/// <summary>
/// 插件配置更新结果。写入失败时 <see cref="Ok"/> 为 false，<see cref="Error"/> 给出原因。
/// </summary>
public sealed record PluginConfigUpdateResponse
{
    public bool Ok { get; init; }

    /// <summary>本次变更是否命中了 <c>x-restart-required</c> 字段。</summary>
    public bool RestartRecommended { get; init; }

    /// <summary>平台是否已实际触发重启（需请求 AutoRestart 且插件正在运行）。</summary>
    public bool RestartTriggered { get; init; }

    /// <summary>写入后的脱敏配置快照。</summary>
    public Dictionary<string, JsonElement> Config { get; init; } = new(StringComparer.Ordinal);

    /// <summary>写入后的密钥设置状态。</summary>
    public Dictionary<string, bool> Secrets { get; init; } = new(StringComparer.Ordinal);

    public string? Error { get; init; }
}

/// <summary>
/// 平台级共享环境配置集摘要（只读、脱敏）。<see cref="Keys"/> 仅含变量名，
/// 变量值永不离开服务端，也不会出现在任何 API 响应中。
/// </summary>
public sealed record PluginEnvProfileSummaryDto
{
    public required string Name { get; init; }

    /// <summary>变量名列表（不含值）。</summary>
    public IReadOnlyList<string> Keys { get; init; } = [];

    public DateTimeOffset UpdatedAtUtc { get; init; }
}

/// <summary>
/// 共享环境配置集创建/覆盖请求。
/// </summary>
public sealed record PluginEnvProfileUpsertRequest
{
    public Dictionary<string, string> Variables { get; init; } = new(StringComparer.Ordinal);
}
