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
/// 平台级共享环境配置集条目摘要。
/// <c>kind == "secret"</c> 或 <c>kind == "connection"</c> 时 <see cref="DisplayValue"/> 恒为 null，永不回显明文。
/// </summary>
public sealed record PluginEnvEntrySummaryDto
{
    public required string Key { get; init; }
    public string Kind { get; init; } = "variable"; // variable | secret | connection
    public string ValueType { get; init; } = "string"; // string | number | bool | url | json
    public string? DisplayValue { get; init; }
    public bool IsSet { get; init; }
    public string? Description { get; init; }
    public bool DecryptHealthy { get; init; } = true;
}

/// <summary>
/// 平台级共享环境配置集条目写入请求。
/// 当 <see cref="KeepExisting"/> 为 true 或 <see cref="Value"/> 为 null 时，保留原有密文/值不变（便于只改说明或授权）。
/// </summary>
public sealed record PluginEnvEntryUpsertDto
{
    public string Kind { get; init; } = "secret"; // variable | secret | connection
    public string ValueType { get; init; } = "string";
    public string? Value { get; init; }
    public bool KeepExisting { get; init; }
    public string? Description { get; init; }
}

/// <summary>
/// 平台级共享环境配置集摘要（脱敏）。<see cref="Keys"/> 仅含变量名；
/// 敏感条目绝不回显明文值。
/// </summary>
public sealed record PluginEnvProfileSummaryDto
{
    public required string Name { get; init; }

    /// <summary>变量名列表（兼容旧版契约，不含值）。</summary>
    public IReadOnlyList<string> Keys { get; init; } = [];

    /// <summary>结构化条目摘要（v2）。</summary>
    public IReadOnlyList<PluginEnvEntrySummaryDto> Entries { get; init; } = [];

    /// <summary>显式授权可注入此配置集的插件 ID 白名单（空数组 = 仅宿主自身可用；"*" = 显式全授权）。</summary>
    public IReadOnlyList<string> AllowedPlugins { get; init; } = [];

    public string? Description { get; init; }
    public long Revision { get; init; }
    public bool DecryptHealthy { get; init; } = true;
    public bool LegacyOpenRef { get; init; }
    public DateTimeOffset UpdatedAtUtc { get; init; }
}

/// <summary>
/// 共享环境配置集创建/覆盖请求（兼容旧版 <see cref="Variables"/> 与新版 <see cref="Entries"/>）。
/// </summary>
public sealed record PluginEnvProfileUpsertRequest
{
    /// <summary>兼容旧版：扁平变量字典（默认视为 secret 类型落盘加密，遵循默认安全原则）。</summary>
    public Dictionary<string, string> Variables { get; init; } = new(StringComparer.Ordinal);

    /// <summary>新版 v2：结构化条目映射（支持 variable / secret / connection 与保留原值）。</summary>
    public Dictionary<string, PluginEnvEntryUpsertDto>? Entries { get; init; }

    /// <summary>显式授权可注入此配置集的插件 ID 白名单（null 且旧版 Variables-only 时保持原有白名单）。</summary>
    public IReadOnlyList<string>? AllowedPlugins { get; init; }

    public string? Description { get; init; }
}

/// <summary>引用了某共享环境配置集的插件状态摘要。</summary>
public sealed record PluginEnvProfileConsumerDto
{
    public required string PluginId { get; init; }
    public required string PluginName { get; init; }
    public bool IsAuthorized { get; init; }
    public bool IsRunning { get; init; }
    public bool NeedsRestart { get; init; }
    public long? StartedWithRevision { get; init; }
}

/// <summary>一键重启受影响运行中插件结果。</summary>
public sealed record PluginEnvRestartConsumersResultDto
{
    public required string ProfileName { get; init; }
    public IReadOnlyList<string> Restarted { get; init; } = [];
    public IReadOnlyList<string> Failed { get; init; } = [];
}
