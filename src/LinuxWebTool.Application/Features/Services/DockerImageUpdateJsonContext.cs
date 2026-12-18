using System.Text.Json.Serialization;
using LinuxWebTool.Contracts.Features.Services.Contracts;

namespace LinuxWebTool.Application.Features.Services;

/// <summary>
/// 镜像更新扫描持久化状态（写入数据卷 docker-image-updates.json）。
/// </summary>
internal sealed record DockerImageUpdatePersistedState
{
    public DateTimeOffset? LastCheckedAt { get; init; }
    public DockerImageScanSchedule Schedule { get; init; } = new();
    public List<DockerImageUpdateItem> Items { get; init; } = [];
    public string? Error { get; init; }
}

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase, PropertyNameCaseInsensitive = true)]
[JsonSerializable(typeof(DockerImageUpdatePersistedState))]
[JsonSerializable(typeof(List<DockerImageUpdateItem>))]
[JsonSerializable(typeof(DockerImageScanSchedule))]
internal partial class DockerImageUpdateJsonContext : JsonSerializerContext
{
}
