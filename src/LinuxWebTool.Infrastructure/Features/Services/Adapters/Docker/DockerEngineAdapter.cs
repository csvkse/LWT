using System.IO.Pipes;
using System.Net.Sockets;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Services.Contracts;
using LinuxWebTool.Contracts.Features.Shell.Contracts;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.Infrastructure.Features.Services.Adapters.Docker;

/// <summary>
/// Docker 引擎原生适配器实现：
/// - 优先通过 SocketsHttpHandler 直接与 Docker Unix Socket (/var/run/docker.sock) 通信；
/// - Windows 环境直连 \\.\pipe\docker_engine 命名管道；
/// - Socket 通道不可用时自动降级使用 docker CLI；
/// - 完全 Native AOT 兼容，零外部重量级依赖。
/// </summary>
public sealed partial class DockerEngineAdapter : IDockerEngineAdapter
{
    private readonly IShellExecutor _shellExecutor;
    private readonly IServiceEnvironmentDetector _envDetector;
    private readonly ILogger<DockerEngineAdapter> _logger;
    private readonly HttpClient _httpClient;
    private readonly HttpClient _longHttpClient;
    private readonly Func<IReadOnlyCollection<string>> _selfIdsProvider;
    private readonly SemaphoreSlim _diskUsageGate = new(1, 1);
    private readonly TimeProvider _timeProvider;
    private DockerDiskUsageSummary? _cachedDiskUsage;
    private DateTimeOffset _diskUsageCachedAt;
    private static readonly TimeSpan DiskUsageCacheTtl = TimeSpan.FromSeconds(30);

    public DockerEngineAdapter(
        IShellExecutor shellExecutor,
        IServiceEnvironmentDetector envDetector,
        ILogger<DockerEngineAdapter> logger)
        : this(shellExecutor, envDetector, logger, null, null)
    {
    }

    public DockerEngineAdapter(
        IShellExecutor shellExecutor,
        IServiceEnvironmentDetector envDetector,
        ILogger<DockerEngineAdapter> logger,
        HttpMessageHandler? handler,
        Func<IReadOnlyCollection<string>>? selfIdsProvider = null)
    {
        _shellExecutor = shellExecutor;
        _envDetector = envDetector;
        _logger = logger;
        _selfIdsProvider = selfIdsProvider ?? ReadSelfContainerIds;

        handler ??= new SocketsHttpHandler
        {
            ConnectCallback = async (context, cancellationToken) =>
            {
                if (OperatingSystem.IsWindows())
                {
                    const string pipeName = "docker_engine";
                    var pipe = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.Asynchronous);
                    await pipe.ConnectAsync(1500, cancellationToken);
                    return pipe;
                }
                else
                {
                    const string socketPath = "/var/run/docker.sock";
                    var socket = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
                    var endpoint = new UnixDomainSocketEndPoint(socketPath);
                    await socket.ConnectAsync(endpoint, cancellationToken);
                    return new NetworkStream(socket, ownsSocket: true);
                }
            }
        };

        _httpClient = new HttpClient(handler)
        {
            BaseAddress = new Uri("http://localhost"),
            Timeout = TimeSpan.FromSeconds(15)
        };
        _longHttpClient = new HttpClient(handler, disposeHandler: false)
        {
            BaseAddress = new Uri("http://localhost"),
            Timeout = TimeSpan.FromMinutes(5)
        };
        _timeProvider = TimeProvider.System;
    }

    public async Task<IReadOnlyList<DockerContainerSummary>> ListContainersAsync(bool all = true, CancellationToken cancellationToken = default)
    {
        // 1. 尝试 Unix Socket / Named Pipe 直连
        try
        {
            var url = $"/containers/json?all={(all ? "true" : "false")}";
            using var response = await _httpClient.GetAsync(url, cancellationToken);
            if (response.IsSuccessStatusCode)
            {
                var json = await response.Content.ReadAsStringAsync(cancellationToken);
                return ParseContainersJson(json);
            }
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "Docker socket request failed, falling back to CLI");
        }

        // 2. 降级使用 docker CLI
        return await ListContainersCliAsync(all, cancellationToken);
    }

    public async Task<ServiceActionResult> ExecuteContainerActionAsync(DockerContainerActionRequest request, CancellationToken cancellationToken = default)
    {
        var id = request.ContainerId.Trim();
        if (string.IsNullOrWhiteSpace(id))
        {
            return new ServiceActionResult { Success = false, Message = "容器 ID 不能为空" };
        }

        // 尝试 Socket API（使用 _longHttpClient 避免 stop/restart 10s 宽限期触发 15s 超时，并释放响应资源）
        try
        {
            using var res = request.Action switch
            {
                DockerContainerAction.Start => await _longHttpClient.PostAsync($"/containers/{Uri.EscapeDataString(id)}/start", null, cancellationToken),
                DockerContainerAction.Stop => await _longHttpClient.PostAsync($"/containers/{Uri.EscapeDataString(id)}/stop?t=10", null, cancellationToken),
                DockerContainerAction.Restart => await _longHttpClient.PostAsync($"/containers/{Uri.EscapeDataString(id)}/restart?t=10", null, cancellationToken),
                DockerContainerAction.Pause => await _longHttpClient.PostAsync($"/containers/{Uri.EscapeDataString(id)}/pause", null, cancellationToken),
                DockerContainerAction.Unpause => await _longHttpClient.PostAsync($"/containers/{Uri.EscapeDataString(id)}/unpause", null, cancellationToken),
                DockerContainerAction.Kill => await _longHttpClient.PostAsync($"/containers/{Uri.EscapeDataString(id)}/kill", null, cancellationToken),
                DockerContainerAction.Remove => await _longHttpClient.DeleteAsync($"/containers/{Uri.EscapeDataString(id)}?v={(request.RemoveVolumes ? "true" : "false")}&force={(request.Force ? "true" : "false")}", cancellationToken),
                _ => null
            };

            if (res != null)
            {
                if (res.IsSuccessStatusCode || (int)res.StatusCode == 204 || (int)res.StatusCode == 304)
                {
                    return new ServiceActionResult { Success = true, Message = $"容器 [{id}] 操作成功" };
                }
                var errBody = await res.Content.ReadAsStringAsync(cancellationToken);
                var detail = ExtractDockerError(errBody);
                _logger.LogWarning("Docker action API returned {Code}: {Err}", res.StatusCode, detail);
                // Daemon 已可达并返回明确 HTTP 错误时直接透传，避免无 docker CLI 容器降级丢失根因
                return new ServiceActionResult
                {
                    Success = false,
                    Message = $"容器 [{id}] 操作失败 ({(int)res.StatusCode}): {detail}"
                };
            }
        }
        catch (Exception ex) when (ex is HttpRequestException or System.Net.Sockets.SocketException or IOException)
        {
            _logger.LogDebug(ex, "Docker action socket unavailable, falling back to CLI");
        }

        // CLI 降级
        return await ExecuteContainerActionCliAsync(request, cancellationToken);
    }

    public async Task<string> GetContainerLogsAsync(DockerLogsRequest request, CancellationToken cancellationToken = default)
    {
        var id = request.ContainerId.Trim();
        var tail = Math.Clamp(request.Tail, 10, 1000);

        try
        {
            var url = $"/containers/{id}/logs?stdout=true&stderr=true&tail={tail}&timestamps={(request.Timestamps ? "true" : "false")}";
            using var response = await _httpClient.GetAsync(url, cancellationToken);
            if (response.IsSuccessStatusCode)
            {
                var bytes = await response.Content.ReadAsByteArrayAsync(cancellationToken);
                var (stdout, stderr) = DemuxDockerStream(bytes);
                return string.IsNullOrEmpty(stderr) ? stdout : stdout + stderr;
            }
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "Docker logs socket failed, falling back to CLI");
        }

        var cmd = $"docker logs --tail {tail} {(request.Timestamps ? "-t" : "")} {id}";
        var res = await _shellExecutor.ExecuteAsync(new ShellRequest { CommandText = cmd, TimeoutSeconds = 10 }, cancellationToken);
        return string.IsNullOrEmpty(res.StandardOutput) ? res.ErrorOutput : res.StandardOutput;
    }

    public async Task<IReadOnlyList<DockerImageSummary>> ListImagesAsync(CancellationToken cancellationToken = default)
    {
        try
        {
            using var response = await _httpClient.GetAsync("/images/json", cancellationToken);
            if (response.IsSuccessStatusCode)
            {
                var json = await response.Content.ReadAsStringAsync(cancellationToken);
                return ParseImagesJson(json);
            }
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "Docker images socket failed, falling back to CLI");
        }

        var res = await _shellExecutor.ExecuteAsync(new ShellRequest
        {
            CommandText = "docker images --format \"{{json .}}\"",
            TimeoutSeconds = 8
        }, cancellationToken);

        if (res.ExitCode != 0 || string.IsNullOrWhiteSpace(res.StandardOutput))
        {
            return [];
        }

        var list = new List<DockerImageSummary>();
        var lines = res.StandardOutput.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        foreach (var l in lines)
        {
            try
            {
                using var doc = JsonDocument.Parse(l);
                var root = doc.RootElement;
                var repo = root.TryGetProperty("Repository", out var r) ? r.GetString() ?? "" : "";
                var tag = root.TryGetProperty("Tag", out var t) ? t.GetString() ?? "" : "";
                var id = root.TryGetProperty("ID", out var i) ? i.GetString() ?? "" : "";
                list.Add(new DockerImageSummary
                {
                    Id = id,
                    RepoTags = [string.IsNullOrEmpty(tag) ? repo : $"{repo}:{tag}"],
                    Size = 0,
                    Created = DateTimeOffset.UtcNow.ToUnixTimeSeconds()
                });
            }
            catch { }
        }
        return list;
    }

    #region 内部辅助解析
    private static IReadOnlyList<DockerContainerSummary> ParseContainersJson(string json)
    {
        var list = new List<DockerContainerSummary>();
        using var doc = JsonDocument.Parse(json);
        if (doc.RootElement.ValueKind != JsonValueKind.Array) return list;

        foreach (var el in doc.RootElement.EnumerateArray())
        {
            var id = el.TryGetProperty("Id", out var pId) ? pId.GetString() ?? "" : "";
            var image = el.TryGetProperty("Image", out var pImg) ? pImg.GetString() ?? "" : "";
            var imageId = el.TryGetProperty("ImageID", out var pImgId) ? pImgId.GetString() : null;
            var command = el.TryGetProperty("Command", out var pCmd) ? pCmd.GetString() : null;
            var created = el.TryGetProperty("Created", out var pCre) ? pCre.GetInt64() : 0;
            var state = el.TryGetProperty("State", out var pSt) ? pSt.GetString() ?? "unknown" : "unknown";
            var status = el.TryGetProperty("Status", out var pStat) ? pStat.GetString() : null;

            var names = new List<string>();
            if (el.TryGetProperty("Names", out var pNames) && pNames.ValueKind == JsonValueKind.Array)
            {
                foreach (var n in pNames.EnumerateArray())
                {
                    var s = n.GetString();
                    if (!string.IsNullOrEmpty(s)) names.Add(s.TrimStart('/'));
                }
            }

            var ports = new List<DockerPortMapping>();
            if (el.TryGetProperty("Ports", out var pPorts) && pPorts.ValueKind == JsonValueKind.Array)
            {
                foreach (var pt in pPorts.EnumerateArray())
                {
                    ports.Add(new DockerPortMapping
                    {
                        PrivatePort = pt.TryGetProperty("PrivatePort", out var pr) ? pr.GetInt32() : null,
                        PublicPort = pt.TryGetProperty("PublicPort", out var pu) ? pu.GetInt32() : null,
                        Type = pt.TryGetProperty("Type", out var ty) ? ty.GetString() : null,
                        Ip = pt.TryGetProperty("IP", out var ip) ? ip.GetString() : null
                    });
                }
            }

            list.Add(new DockerContainerSummary
            {
                Id = id,
                Names = names,
                Image = image,
                ImageId = imageId,
                Command = command,
                Created = created,
                State = state,
                Status = status,
                Ports = ports
            });
        }
        return list;
    }

    private static IReadOnlyList<DockerImageSummary> ParseImagesJson(string json)
    {
        var list = new List<DockerImageSummary>();
        using var doc = JsonDocument.Parse(json);
        if (doc.RootElement.ValueKind != JsonValueKind.Array) return list;

        foreach (var el in doc.RootElement.EnumerateArray())
        {
            var id = el.TryGetProperty("Id", out var pId) ? pId.GetString() ?? "" : "";
            var size = el.TryGetProperty("Size", out var pSz) ? pSz.GetInt64() : 0;
            var created = el.TryGetProperty("Created", out var pCr) ? pCr.GetInt64() : 0;

            var tags = new List<string>();
            if (el.TryGetProperty("RepoTags", out var pTags) && pTags.ValueKind == JsonValueKind.Array)
            {
                foreach (var t in pTags.EnumerateArray())
                {
                    var s = t.GetString();
                    if (!string.IsNullOrEmpty(s)) tags.Add(s);
                }
            }

            list.Add(new DockerImageSummary
            {
                Id = id,
                RepoTags = tags,
                Size = size,
                Created = created
            });
        }
        return list;
    }

    private async Task<IReadOnlyList<DockerContainerSummary>> ListContainersCliAsync(bool all, CancellationToken cancellationToken)
    {
        var flag = all ? "-a" : "";
        var res = await _shellExecutor.ExecuteAsync(new ShellRequest
        {
            CommandText = $"docker ps {flag} --format \"{{{{json .}}}}\"",
            TimeoutSeconds = 8
        }, cancellationToken);

        if (res.ExitCode != 0 || string.IsNullOrWhiteSpace(res.StandardOutput))
        {
            return [];
        }

        var list = new List<DockerContainerSummary>();
        var lines = res.StandardOutput.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        foreach (var l in lines)
        {
            try
            {
                using var doc = JsonDocument.Parse(l);
                var root = doc.RootElement;
                var id = root.TryGetProperty("ID", out var i) ? i.GetString() ?? "" : "";
                var names = root.TryGetProperty("Names", out var n) ? new[] { n.GetString() ?? "" } : Array.Empty<string>();
                var image = root.TryGetProperty("Image", out var img) ? img.GetString() ?? "" : "";
                var state = root.TryGetProperty("State", out var st) ? st.GetString() ?? "unknown" : "unknown";
                var status = root.TryGetProperty("Status", out var stat) ? stat.GetString() : null;

                list.Add(new DockerContainerSummary
                {
                    Id = id,
                    Names = names,
                    Image = image,
                    State = state,
                    Status = status
                });
            }
            catch { }
        }
        return list;
    }

    private async Task<ServiceActionResult> ExecuteContainerActionCliAsync(DockerContainerActionRequest request, CancellationToken cancellationToken)
    {
        var id = request.ContainerId.Trim();
        var verb = request.Action switch
        {
            DockerContainerAction.Start => "start",
            DockerContainerAction.Stop => "stop",
            DockerContainerAction.Restart => "restart",
            DockerContainerAction.Pause => "pause",
            DockerContainerAction.Unpause => "unpause",
            DockerContainerAction.Kill => "kill",
            DockerContainerAction.Remove => $"rm {(request.RemoveVolumes ? "-v" : "")} {(request.Force ? "-f" : "")}".Trim(),
            _ => "inspect"
        };

        var cmd = $"docker {verb} {id}";
        var res = await _shellExecutor.ExecuteAsync(new ShellRequest { CommandText = cmd, TimeoutSeconds = 15 }, cancellationToken);

        return new ServiceActionResult
        {
            Success = res.ExitCode == 0,
            Message = res.ExitCode == 0 ? $"容器 [{id}] 操作成功" : res.ErrorOutput,
            Output = res.StandardOutput
        };
    }

    #endregion
}
