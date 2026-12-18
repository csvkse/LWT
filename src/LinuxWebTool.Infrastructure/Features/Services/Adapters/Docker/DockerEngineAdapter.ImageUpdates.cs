using System.Text.Json;
using LinuxWebTool.Contracts.Features.Services.Contracts;

namespace LinuxWebTool.Infrastructure.Features.Services.Adapters.Docker;

public sealed partial class DockerEngineAdapter
{
    private static readonly TimeSpan ImageUpdateCheckTimeout = TimeSpan.FromSeconds(10);

    public async Task<IReadOnlyList<DockerImageUpdateItem>> CheckImageUpdatesAsync(
        string? containerId = null,
        CancellationToken cancellationToken = default)
    {
        IReadOnlyList<DockerContainerSummary> containers;
        try
        {
            containers = await ListContainersAsync(true, cancellationToken);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "List containers failed while checking image updates");
            return [];
        }

        var filter = (containerId ?? "").Trim();
        if (filter.Length > 0)
        {
            containers = containers
                .Where(c => IdMatches(c.Id, filter))
                .ToList();
        }

        var now = DateTimeOffset.UtcNow;
        var cache = new Dictionary<string, ImageCheckResult>(StringComparer.Ordinal);
        var items = new List<DockerImageUpdateItem>();

        foreach (var container in containers)
        {
            var imageRef = (container.Image ?? "").Trim();
            var name = container.Names.FirstOrDefault() ?? "";
            if (imageRef.Length == 0)
            {
                items.Add(BuildItem(container.Id, name, imageRef, container.ImageId ?? "", now,
                    new ImageCheckResult(DockerImageUpdateStatus.CheckFailed, "", "", "容器未关联镜像名称")));
                continue;
            }

            if (!cache.TryGetValue(imageRef, out var result))
            {
                result = await CheckSingleImageAsync(imageRef, cancellationToken);
                cache[imageRef] = result;
            }

            items.Add(BuildItem(container.Id, name, imageRef, container.ImageId ?? "", now, result));
        }

        return items;
    }

    private static DockerImageUpdateItem BuildItem(
        string containerId,
        string containerName,
        string image,
        string imageId,
        DateTimeOffset checkedAt,
        ImageCheckResult result) => new()
    {
        ContainerId = containerId,
        ContainerName = containerName,
        Image = image,
        ImageId = imageId,
        Status = result.Status,
        LocalDigest = result.LocalDigest,
        RemoteDigest = result.RemoteDigest,
        Message = result.Message,
        CheckedAt = checkedAt
    };

    private sealed record ImageCheckResult(
        DockerImageUpdateStatus Status,
        string LocalDigest,
        string RemoteDigest,
        string Message);

    private async Task<ImageCheckResult> CheckSingleImageAsync(string imageRef, CancellationToken cancellationToken)
    {
        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeoutCts.CancelAfter(ImageUpdateCheckTimeout);
        var ct = timeoutCts.Token;
        try
        {
            using var localRes = await _httpClient.GetAsync($"/images/{Uri.EscapeDataString(imageRef)}/json", ct);
            var localBody = await localRes.Content.ReadAsStringAsync(ct);
            if (!localRes.IsSuccessStatusCode)
            {
                return new ImageCheckResult(DockerImageUpdateStatus.CheckFailed, "", "",
                    $"读取本地镜像失败 ({(int)localRes.StatusCode}): {ExtractDockerError(localBody)}");
            }

            var repoDigests = ParseRepoDigests(localBody);
            var localDigest = ExtractLocalDigest(repoDigests, imageRef);
            if (localDigest is null)
            {
                return new ImageCheckResult(DockerImageUpdateStatus.LocalOnly, "", "",
                    "本地自建镜像（无 RepoDigests），已跳过远端检查");
            }

            using var remoteRes = await _httpClient.GetAsync($"/distribution/{Uri.EscapeDataString(imageRef)}/json", ct);
            var remoteBody = await remoteRes.Content.ReadAsStringAsync(ct);
            if (!remoteRes.IsSuccessStatusCode)
            {
                return new ImageCheckResult(DockerImageUpdateStatus.CheckFailed, localDigest, "",
                    $"查询远端仓库失败 ({(int)remoteRes.StatusCode}): {ExtractDockerError(remoteBody)}");
            }

            var remoteDigest = ParseRemoteDigest(remoteBody);
            if (string.IsNullOrWhiteSpace(remoteDigest))
            {
                return new ImageCheckResult(DockerImageUpdateStatus.CheckFailed, localDigest, "",
                    "远端仓库响应缺少 Descriptor.digest");
            }

            var status = CompareDigests(localDigest, remoteDigest, hasLocalDigest: true);
            var message = status == DockerImageUpdateStatus.UpdateAvailable
                ? "检测到远端镜像有更新"
                : "本地镜像已是最新";
            return new ImageCheckResult(status, localDigest, remoteDigest, message);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            return new ImageCheckResult(DockerImageUpdateStatus.CheckFailed, "", "",
                $"检查镜像 [{imageRef}] 超时（{ImageUpdateCheckTimeout.TotalSeconds:0}s）");
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "Image update check failed for {Image}", imageRef);
            return new ImageCheckResult(DockerImageUpdateStatus.CheckFailed, "", "",
                $"检查镜像 [{imageRef}] 异常: {ex.Message}");
        }
    }

    /// <summary>
    /// 纯函数 Digest 比对：本地无 RepoDigests 视为 LocalOnly，缺失远端摘要视为 CheckFailed。
    /// </summary>
    public static DockerImageUpdateStatus CompareDigests(string? localDigest, string? remoteDigest, bool hasLocalDigest)
    {
        if (!hasLocalDigest || string.IsNullOrWhiteSpace(localDigest))
        {
            return DockerImageUpdateStatus.LocalOnly;
        }
        if (string.IsNullOrWhiteSpace(remoteDigest))
        {
            return DockerImageUpdateStatus.CheckFailed;
        }
        return string.Equals(localDigest.Trim(), remoteDigest.Trim(), StringComparison.OrdinalIgnoreCase)
            ? DockerImageUpdateStatus.UpToDate
            : DockerImageUpdateStatus.UpdateAvailable;
    }

    /// <summary>
    /// 从本地镜像 inspect JSON 中解析 RepoDigests 列表。
    /// </summary>
    public static IReadOnlyList<string> ParseRepoDigests(string imageInspectJson)
    {
        var list = new List<string>();
        try
        {
            using var doc = JsonDocument.Parse(imageInspectJson);
            if (doc.RootElement.ValueKind == JsonValueKind.Object &&
                doc.RootElement.TryGetProperty("RepoDigests", out var digests) &&
                digests.ValueKind == JsonValueKind.Array)
            {
                foreach (var item in digests.EnumerateArray())
                {
                    var s = item.GetString();
                    if (!string.IsNullOrWhiteSpace(s)) list.Add(s);
                }
            }
        }
        catch (JsonException)
        {
        }
        return list;
    }

    /// <summary>
    /// 从 RepoDigests 中提取与镜像仓库匹配的摘要（形如 repo@sha256:...）。
    /// </summary>
    public static string? ExtractLocalDigest(IReadOnlyList<string> repoDigests, string imageRef)
    {
        if (repoDigests == null || repoDigests.Count == 0) return null;
        var repo = StripTagOrDigest(imageRef);
        string? fallback = null;
        foreach (var raw in repoDigests)
        {
            var at = raw.IndexOf('@');
            if (at <= 0 || at >= raw.Length - 1) continue;
            var name = raw[..at];
            var digest = raw[(at + 1)..];
            if (string.Equals(name, repo, StringComparison.OrdinalIgnoreCase))
            {
                return digest;
            }
            fallback ??= digest;
        }
        return fallback;
    }

    private static string StripTagOrDigest(string imageRef)
    {
        var value = (imageRef ?? "").Trim();
        var at = value.IndexOf('@');
        if (at >= 0) value = value[..at];
        var lastSlash = value.LastIndexOf('/');
        var lastColon = value.LastIndexOf(':');
        if (lastColon > lastSlash) value = value[..lastColon];
        return value;
    }

    /// <summary>
    /// 从 /distribution/{image}/json 响应中解析 Descriptor.digest。
    /// </summary>
    public static string? ParseRemoteDigest(string distributionJson)
    {
        try
        {
            using var doc = JsonDocument.Parse(distributionJson);
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return null;
            if (!doc.RootElement.TryGetProperty("Descriptor", out var descriptor) ||
                descriptor.ValueKind != JsonValueKind.Object)
            {
                return null;
            }
            if (descriptor.TryGetProperty("digest", out var lower) && lower.ValueKind == JsonValueKind.String)
            {
                return lower.GetString();
            }
            if (descriptor.TryGetProperty("Digest", out var upper) && upper.ValueKind == JsonValueKind.String)
            {
                return upper.GetString();
            }
        }
        catch (JsonException)
        {
        }
        return null;
    }

    private static bool IdMatches(string? fullId, string filter)
    {
        var id = (fullId ?? "").Trim();
        if (id.Length == 0) return false;
        if (string.Equals(id, filter, StringComparison.OrdinalIgnoreCase)) return true;
        if (filter.Length >= 6 && id.StartsWith(filter, StringComparison.OrdinalIgnoreCase)) return true;
        return filter.Length >= 12 && filter.StartsWith(id, StringComparison.OrdinalIgnoreCase);
    }
}
