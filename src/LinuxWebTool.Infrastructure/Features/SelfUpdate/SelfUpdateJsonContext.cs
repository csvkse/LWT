using System.Text.Json.Serialization;
using LinuxWebTool.Contracts.Features.SelfUpdate.Contracts;

namespace LinuxWebTool.Infrastructure.Features.SelfUpdate;

/// <summary>自更新内部文件（state.json / pending.json / switch-request.json / manifest.json）与 GitHub API 源生成上下文。</summary>
[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase, PropertyNameCaseInsensitive = true)]
[JsonSerializable(typeof(UpdateManifest))]
[JsonSerializable(typeof(RuntimeBundleManifest))]
[JsonSerializable(typeof(PendingUpdatePlan))]
[JsonSerializable(typeof(SwitchRequestPayload))]
[JsonSerializable(typeof(SelfUpdateStateFile))]
[JsonSerializable(typeof(SelfUpdateRollbackRecord))]
[JsonSerializable(typeof(LinuxWebTool.Contracts.Features.SelfUpdate.Contracts.MessageResponse))]
[JsonSerializable(typeof(GitHubReleaseDto))]
[JsonSerializable(typeof(List<GitHubReleaseDto>))]
[JsonSerializable(typeof(SelfUpdateSha256Sums))]
internal partial class SelfUpdateJsonContext : JsonSerializerContext
{
}

/// <summary>运行时状态机快照（与 lwt-launcher 共享 state.json 核心字段）。</summary>
internal sealed record SelfUpdateStateFile
{
    public string? Status { get; init; }
    public string? ActiveSlotId { get; init; }
    public string? PreviousSlotId { get; init; }
    public string? RollbackReason { get; init; }
    public int? ExitCode { get; init; }
    public string? UpdatedAtUtc { get; init; }
    public string? ActiveLayer { get; init; }
    public string? ActiveHotSlotId { get; init; }
    public string? PreviousHotSlotId { get; init; }
    public string? LastActivatedAtUtc { get; init; }
    public string? LastError { get; init; }
}

internal sealed record SelfUpdateRollbackRecord
{
    public string Reason { get; init; } = "";
    public string? ActiveSlotId { get; init; }
    public string? FailedSlotId { get; init; }
    public string TimeUtc { get; init; } = "";
}

internal sealed record SelfUpdateSha256Sums
{
    public Dictionary<string, string> Files { get; init; } = new(StringComparer.OrdinalIgnoreCase);
}

internal sealed record GitHubReleaseDto
{
    [JsonPropertyName("tag_name")]
    public string? TagName { get; init; }

    [JsonPropertyName("name")]
    public string? Name { get; init; }

    [JsonPropertyName("body")]
    public string? Body { get; init; }

    [JsonPropertyName("published_at")]
    public DateTimeOffset? PublishedAt { get; init; }

    [JsonPropertyName("prerelease")]
    public bool Prerelease { get; init; }

    [JsonPropertyName("draft")]
    public bool Draft { get; init; }

    [JsonPropertyName("assets")]
    public List<GitHubAssetDto>? Assets { get; init; }
}

internal sealed record GitHubAssetDto
{
    [JsonPropertyName("name")]
    public string? Name { get; init; }

    [JsonPropertyName("browser_download_url")]
    public string? BrowserDownloadUrl { get; init; }

    [JsonPropertyName("size")]
    public long Size { get; init; }
}
