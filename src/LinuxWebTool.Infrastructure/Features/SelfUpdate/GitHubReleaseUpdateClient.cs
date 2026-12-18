using Microsoft.Extensions.Logging;

namespace LinuxWebTool.Infrastructure.Features.SelfUpdate;

/// <summary>GitHub Release 资产信息。</summary>
public sealed record GitHubReleaseAssetInfo(string Name, string DownloadUrl, long SizeBytes);

/// <summary>GitHub Release 摘要信息。</summary>
public sealed record GitHubReleaseInfo
{
    public string Tag { get; init; } = "";
    public string Name { get; init; } = "";
    public string Body { get; init; } = "";
    public DateTimeOffset? PublishedAt { get; init; }
    public bool IsPrerelease { get; init; }
    public IReadOnlyList<GitHubReleaseAssetInfo> Assets { get; init; } = [];
}

/// <summary>GitHub Releases 查询、SHA256SUMS 解析与流式下载校验（AOT 源生成，无 Octokit/反射）。</summary>
public interface IGitHubReleaseUpdateClient
{
    string CurrentArch { get; }

    string CurrentLibc { get; }

    string Arch { get; }

    string Libc { get; }

    Task<GitHubReleaseInfo?> GetLatestReleaseAsync(string? repo, bool includePrerelease, string? proxyPrefix, CancellationToken cancellationToken = default);

    Task<GitHubReleaseInfo?> GetReleaseByTagAsync(string repo, string tag, string? proxyPrefix, CancellationToken cancellationToken = default);

    Task<string?> ResolveSha256Async(GitHubReleaseInfo release, string assetName, string? proxyPrefix, CancellationToken cancellationToken = default);

    Task DownloadAndVerifyAsync(string assetUrl, string expectedSha256, string? proxyPrefix, Stream destination, CancellationToken cancellationToken = default);
}

/// <summary>基于 IHttpClientFactory 的 GitHub Release 客户端实现。</summary>
public sealed class GitHubReleaseUpdateClient(IHttpClientFactory httpClientFactory, ILogger<GitHubReleaseUpdateClient>? logger = null) : IGitHubReleaseUpdateClient
{
    public const string DefaultRepo = "csvkse/lwt";
    private const string UserAgent = "LinuxWebTool-SelfUpdate/1.0";

    public string CurrentArch { get; } = SelfUpdateRuntimeProbe.DetectArch();

    public string CurrentLibc { get; } = SelfUpdateRuntimeProbe.DetectLibc();

    public string Arch => CurrentArch;

    public string Libc => CurrentLibc;

    public async Task<GitHubReleaseInfo?> GetLatestReleaseAsync(string? repo, bool includePrerelease, string? proxyPrefix, CancellationToken cancellationToken = default)
    {
        var normalizedRepo = string.IsNullOrWhiteSpace(repo) ? DefaultRepo : repo.Trim();
        if (!SelfUpdateRuntimeProbe.IsValidRepo(normalizedRepo))
        {
            throw new ArgumentException($"无效的 GitHub 仓库标识：{normalizedRepo}");
        }

        var client = httpClientFactory.CreateClient("SelfUpdate");
        var apiBase = ApplyProxy($"https://api.github.com/repos/{normalizedRepo}/releases", proxyPrefix);
        GitHubReleaseDto? release;

        if (includePrerelease)
        {
            var listUrl = apiBase + "?per_page=20";
            using var listRequest = CreateRequest(listUrl);
            using var listResponse = await client.SendAsync(listRequest, HttpCompletionOption.ResponseHeadersRead, cancellationToken).ConfigureAwait(false);
            await EnsureSuccessAsync(listResponse, cancellationToken).ConfigureAwait(false);
            var json = await listResponse.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
            var releases = System.Text.Json.JsonSerializer.Deserialize(json, SelfUpdateJsonContext.Default.ListGitHubReleaseDto) ?? [];
            release = releases.FirstOrDefault(item => !item.Draft);
        }
        else
        {
            using var request = CreateRequest(apiBase + "/latest");
            using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken).ConfigureAwait(false);
            await EnsureSuccessAsync(response, cancellationToken).ConfigureAwait(false);
            var json = await response.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
            release = System.Text.Json.JsonSerializer.Deserialize(json, SelfUpdateJsonContext.Default.GitHubReleaseDto);
        }

        if (release is null)
        {
            return null;
        }

        return MapRelease(release);
    }

    public async Task<GitHubReleaseInfo?> GetReleaseByTagAsync(string repo, string tag, string? proxyPrefix, CancellationToken cancellationToken = default)
    {
        var normalizedRepo = string.IsNullOrWhiteSpace(repo) ? DefaultRepo : repo.Trim();
        if (!SelfUpdateRuntimeProbe.IsValidRepo(normalizedRepo))
        {
            throw new ArgumentException($"无效的 GitHub 仓库标识：{normalizedRepo}");
        }
        if (string.IsNullOrWhiteSpace(tag))
        {
            throw new ArgumentException("Tag 不能为空", nameof(tag));
        }

        var client = httpClientFactory.CreateClient("SelfUpdate");
        var url = ApplyProxy($"https://api.github.com/repos/{normalizedRepo}/releases/tags/{Uri.EscapeDataString(tag.Trim())}", proxyPrefix);
        using var request = CreateRequest(url);
        using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken).ConfigureAwait(false);
        await EnsureSuccessAsync(response, cancellationToken).ConfigureAwait(false);
        var json = await response.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
        var release = System.Text.Json.JsonSerializer.Deserialize(json, SelfUpdateJsonContext.Default.GitHubReleaseDto);
        return release is null ? null : MapRelease(release);
    }

    private static GitHubReleaseInfo MapRelease(GitHubReleaseDto release)
    {
        return new GitHubReleaseInfo
        {
            Tag = release.TagName ?? "",
            Name = release.Name ?? release.TagName ?? "",
            Body = release.Body ?? "",
            PublishedAt = release.PublishedAt,
            IsPrerelease = release.Prerelease,
            Assets = (release.Assets ?? [])
                .Select(asset => new GitHubReleaseAssetInfo(asset.Name ?? "", asset.BrowserDownloadUrl ?? "", asset.Size))
                .Where(asset => !string.IsNullOrWhiteSpace(asset.Name) && !string.IsNullOrWhiteSpace(asset.DownloadUrl))
                .ToArray(),
        };
    }

    public async Task<string?> ResolveSha256Async(GitHubReleaseInfo release, string assetName, string? proxyPrefix, CancellationToken cancellationToken = default)
    {
        var sumsAsset = release.Assets.FirstOrDefault(asset =>
            string.Equals(asset.Name, "SHA256SUMS", StringComparison.OrdinalIgnoreCase)
            || string.Equals(asset.Name, "SHA256SUMS.txt", StringComparison.OrdinalIgnoreCase));
        if (sumsAsset is null)
        {
            return null;
        }

        var client = httpClientFactory.CreateClient("SelfUpdate");
        using var request = CreateRequest(ApplyProxy(sumsAsset.DownloadUrl, proxyPrefix));
        using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken).ConfigureAwait(false);
        await EnsureSuccessAsync(response, cancellationToken).ConfigureAwait(false);
        var text = await response.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
        return ParseSha256Sums(text, assetName);
    }

    public async Task DownloadAndVerifyAsync(string assetUrl, string expectedSha256, string? proxyPrefix, Stream destination, CancellationToken cancellationToken = default)
    {
        if (!SelfUpdateRuntimeProbe.IsValidSha256(expectedSha256))
        {
            throw new InvalidOperationException("缺少合法的 SHA256 校验值，拒绝下载更新资产");
        }

        var client = httpClientFactory.CreateClient("SelfUpdate");
        using var request = CreateRequest(ApplyProxy(assetUrl, proxyPrefix));
        using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken).ConfigureAwait(false);
        await EnsureSuccessAsync(response, cancellationToken).ConfigureAwait(false);

        await using var source = await response.Content.ReadAsStreamAsync(cancellationToken).ConfigureAwait(false);
        using var hash = System.Security.Cryptography.IncrementalHash.CreateHash(System.Security.Cryptography.HashAlgorithmName.SHA256);
        var buffer = new byte[81920];
        long total = 0;
        while (true)
        {
            var read = await source.ReadAsync(buffer, cancellationToken).ConfigureAwait(false);
            if (read <= 0)
            {
                break;
            }
            hash.AppendData(buffer, 0, read);
            await destination.WriteAsync(buffer.AsMemory(0, read), cancellationToken).ConfigureAwait(false);
            total += read;
        }
        await destination.FlushAsync(cancellationToken).ConfigureAwait(false);

        var actual = Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant();
        var expected = expectedSha256.Trim().ToLowerInvariant();
        if (!string.Equals(actual, expected, StringComparison.Ordinal))
        {
            throw new InvalidOperationException($"更新资产 SHA256 校验失败：期望 {expected}，实际 {actual}");
        }
        logger?.LogInformation("更新资产下载并校验通过：{Bytes} bytes, sha256={Sha256}", total, actual);
    }

    public static string? ParseSha256Sums(string content, string assetName)
    {
        foreach (var line in content.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var parts = line.Split([' ', '\t'], StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length < 2)
            {
                continue;
            }
            var name = parts[1].TrimStart('*').Trim();
            if (string.Equals(name, assetName, StringComparison.OrdinalIgnoreCase) && SelfUpdateRuntimeProbe.IsValidSha256(parts[0]))
            {
                return parts[0].Trim().ToLowerInvariant();
            }
        }
        return null;
    }

    public static string MatchBundleAssetName(string arch, string libc)
    {
        var normalizedArch = SelfUpdateRuntimeProbe.NormalizeArch(arch);
        var normalizedLibc = SelfUpdateRuntimeProbe.NormalizeLibc(libc);
        return $"lwt-bundle-linux-{normalizedLibc}-{SelfUpdateRuntimeProbe.AssetArch(normalizedArch)}.tar.gz";
    }

    private static HttpRequestMessage CreateRequest(string url)
    {
        var request = new HttpRequestMessage(HttpMethod.Get, url);
        request.Headers.UserAgent.ParseAdd(UserAgent);
        request.Headers.Accept.ParseAdd("application/vnd.github+json");
        return request;
    }

    private static string ApplyProxy(string url, string? proxyPrefix)
    {
        if (string.IsNullOrWhiteSpace(proxyPrefix))
        {
            return url;
        }
        return $"{proxyPrefix.Trim().TrimEnd('/')}/{url}";
    }

    private static async Task EnsureSuccessAsync(HttpResponseMessage response, CancellationToken cancellationToken)
    {
        if (response.IsSuccessStatusCode)
        {
            return;
        }
        var body = "";
        try
        {
            body = await response.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
        }
        catch
        {
            // 错误响应体读取失败不掩盖状态码
        }
        if (body.Length > 300)
        {
            body = body[..300];
        }
        throw new HttpRequestException($"GitHub Release 请求失败：HTTP {(int)response.StatusCode} {response.ReasonPhrase} {body}".Trim());
    }
}
