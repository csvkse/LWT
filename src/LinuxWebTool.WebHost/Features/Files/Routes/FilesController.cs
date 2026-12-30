using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using LinuxWebTool.WebHost.Composition;
using LinuxWebTool.WebHost.Features.Files.Adapters;
using LinuxWebTool.WebHost.Features.Files.Factories;
using LinuxWebTool.WebHost.Features.Files.Services;

namespace LinuxWebTool.WebHost.Features.Files.Routes;

/// <summary>
/// 文件管理器 API 控制器：
/// 浏览、查看、编辑、新建、重命名、删除、上传、打包下载文件与目录。
/// 支持多目标源调度：📦 当前环境（container）与 🖥️ 宿主主机（host，通过特权容器 nsenter 穿透）。
/// </summary>
[ApiController]
[Route("api/[controller]")]
[Authorize]
public class FilesController(FileSystemAdapterFactory adapterFactory, FileFavoriteStore favoriteStore) : MinimalApi.ControllerBase
{
    private IFileSystemTargetAdapter ResolveAdapter(string? target)
    {
        if (!string.IsNullOrWhiteSpace(target))
        {
            HttpContext.Items["FilesTarget"] = target;
        }
        return adapterFactory.GetAdapter(target);
    }

    private IResult? GuardReadOnly(string? target, params string?[] writePaths)
    {
        var failure = ReadOnlyMountDetector.GuardWritePaths(target, writePaths);
        if (failure is null && HttpContext.RequestServices?.GetService<DataPaths>() is { } paths
            && System.IO.File.Exists(paths.PathFor("file-search.db")))
        {
            HttpContext.Response.OnCompleted(() =>
            {
                if (HttpContext.Response.StatusCode is >= 200 and < 300)
                    IndexCoordinator.NotifyWrites(target, writePaths);
                return Task.CompletedTask;
            });
        }
        return failure;
    }

    // ---------- 目录列表 ----------

    /// <summary>列出目录内容。支持通过 target=container|host 切换执行环境目标，dirsOnly=true 仅返回子目录并探测 hasSubdirs。</summary>
    [HttpGet]
    public async Task<IResult> List([FromQuery] string path, [FromQuery] string target = "container", [FromQuery] bool dirsOnly = false)
    {
        var adapter = ResolveAdapter(target);
        return await adapter.ListAsync(path, HttpContext, dirsOnly, HttpContext.RequestAborted);
    }

    // ---------- 文本读取 / 写入 ----------

    /// <summary>读取文本文件内容（二进制/超限拒绝）。</summary>
    [HttpGet("Content")]
    public async Task<IResult> ReadContent([FromQuery] string path, [FromQuery] string target = "container", [FromQuery] string mode = "auto", [FromQuery] long offset = 0, [FromQuery] int maxBytes = 262144, [FromQuery] string encoding = "auto")
    {
        var adapter = ResolveAdapter(target);
        return await adapter.ReadContentAsync(path, HttpContext, mode, offset, maxBytes, encoding, HttpContext.RequestAborted);
    }

    /// <summary>写文本文件（新建或覆盖）。父目录必须存在。</summary>
    [HttpPost("Content")]
    public async Task<IResult> WriteContent([FromBody] SaveTextRequest request)
    {
        var readOnly = GuardReadOnly(request.Target, request.Path); if (readOnly is not null) return readOnly;
        var adapter = ResolveAdapter(request.Target);
        return await adapter.WriteContentAsync(request.Path, request.Content, HttpContext, HttpContext.RequestAborted);
    }

    // ---------- 增删改 ----------

    /// <summary>创建文件夹。支持通过 target 切换目标环境。</summary>
    [HttpPost("Mkdir")]
    public async Task<IResult> Mkdir([FromBody] PathRequest request)
    {
        var readOnly = GuardReadOnly(request.Target, request.Path); if (readOnly is not null) return readOnly;
        var adapter = ResolveAdapter(request.Target);
        return await adapter.MkdirAsync(request.Path, HttpContext, HttpContext.RequestAborted);
    }

    /// <summary>重命名或移动文件 / 目录。不能移动到已存在的路径。</summary>
    [HttpPost("Rename")]
    public async Task<IResult> Rename([FromBody] RenameRequest request)
    {
        var readOnly = GuardReadOnly(request.Target, request.From, request.To); if (readOnly is not null) return readOnly;
        var adapter = ResolveAdapter(request.Target);
        return await adapter.RenameAsync(request.From, request.To, HttpContext, HttpContext.RequestAborted);
    }

    /// <summary>删除文件或目录（目录递归需 recursive=true）。受保护核心目录禁止删除。</summary>
    [HttpDelete]
    public async Task<IResult> Delete([FromQuery] string path, [FromQuery] bool recursive = false, [FromQuery] string target = "container")
    {
        var readOnly = GuardReadOnly(target, path); if (readOnly is not null) return readOnly;
        var adapter = ResolveAdapter(target);
        return await adapter.DeleteAsync(path, recursive, HttpContext, HttpContext.RequestAborted);
    }

    /// <summary>上传文件到目录（一次一个）。重名自动加序号。</summary>
    [HttpPost("Upload")]
    public async Task<IResult> Upload([FromQuery] string path, IFormFile? file, [FromQuery] string target = "container")
    {
        var readOnly = GuardReadOnly(target, path); if (readOnly is not null) return readOnly;
        var adapter = ResolveAdapter(target);
        return await adapter.UploadAsync(path, file, HttpContext, HttpContext.RequestAborted);
    }

    /// <summary>下载文件或将文件夹打包为 zip 下载。</summary>
    [HttpGet("Download")]
    public async Task<IResult> Download([FromQuery] string path, [FromQuery] string target = "container", [FromQuery] bool inline = false)
    {
        var adapter = ResolveAdapter(target);
        return await adapter.DownloadAsync(path, HttpContext, inline, HttpContext.RequestAborted);
    }

    // ---------- 复制 / 移动 / 链接 / 压缩 / 解压 ----------

    /// <summary>复制文件或目录（支持多选批量）到目标目录。仅校验目标目录写入权限，允许从只读挂载点复制到可写目录。</summary>
    [HttpPost("Copy")]
    public async Task<IResult> Copy([FromBody] FileTransferRequest request)
    {
        var readOnly = GuardReadOnly(request.Target, request.DestinationDirectory); if (readOnly is not null) return readOnly;
        var adapter = ResolveAdapter(request.Target);
        return await adapter.CopyAsync(request, HttpContext, HttpContext.RequestAborted);
    }

    /// <summary>移动文件或目录（支持多选批量）到目标目录。</summary>
    [HttpPost("Move")]
    public async Task<IResult> Move([FromBody] FileTransferRequest request)
    {
        var gatePaths = (request.SourcePaths ?? []).Append(request.DestinationDirectory).ToArray();
        var readOnly = GuardReadOnly(request.Target, gatePaths); if (readOnly is not null) return readOnly;
        var adapter = ResolveAdapter(request.Target);
        return await adapter.MoveAsync(request, HttpContext, HttpContext.RequestAborted);
    }

    /// <summary>创建软链接或硬链接。仅校验链接目标位置（DestinationPath）写入权限。</summary>
    [HttpPost("Link")]
    public async Task<IResult> Link([FromBody] FileLinkRequest request)
    {
        var readOnly = GuardReadOnly(request.Target, request.DestinationPath); if (readOnly is not null) return readOnly;
        var adapter = ResolveAdapter(request.Target);
        return await adapter.LinkAsync(request, HttpContext, HttpContext.RequestAborted);
    }

    /// <summary>解压 zip/tar/tar.gz 压缩包到当前目录或指定目录。仅校验解压目标目录写入权限，允许从只读挂载点解压到可写目录。</summary>
    [HttpPost("Extract")]
    public async Task<IResult> Extract([FromBody] ArchiveExtractRequest request)
    {
        var gatePaths = new List<string>();
        try
        {
            string? baseVirtual;
            if (!string.IsNullOrWhiteSpace(request.DestinationDirectory))
            {
                baseVirtual = request.DestinationDirectory;
            }
            else if (!string.IsNullOrWhiteSpace(request.ArchivePath))
            {
                var archiveNorm = NormalizeForTarget(request.Target, request.ArchivePath);
                baseVirtual = FileBrowserPath.Parent(archiveNorm) ?? "/";
            }
            else
            {
                baseVirtual = null;
            }

            if (!string.IsNullOrWhiteSpace(baseVirtual))
            {
                gatePaths.Add(baseVirtual);
                if (request.CreateSubfolder && !string.IsNullOrWhiteSpace(request.ArchivePath))
                {
                    var archiveNorm = NormalizeForTarget(request.Target, request.ArchivePath);
                    var subfolder = ArchivePathGuard.StripArchiveExtension(FileBrowserPath.Name(archiveNorm));
                    if (!string.IsNullOrWhiteSpace(subfolder))
                    {
                        gatePaths.Add(FileBrowserPath.Join(baseVirtual, subfolder));
                    }
                }
            }
        }
        catch
        {
            // 路径格式错误由适配器统一返回结构化校验错误
        }

        var readOnly = GuardReadOnly(request.Target, gatePaths.ToArray()); if (readOnly is not null) return readOnly;
        var adapter = ResolveAdapter(request.Target);
        return await adapter.ExtractArchiveAsync(request, HttpContext, HttpContext.RequestAborted);
    }

    /// <summary>将单文件、目录或多选路径压缩为 zip/tar/tar.gz。仅校验输出压缩包路径写入权限，允许从只读挂载点压缩到可写目录。</summary>
    [HttpPost("Compress")]
    public async Task<IResult> Compress([FromBody] ArchiveCompressRequest request)
    {
        var gatePaths = new List<string>();
        try
        {
            if (!string.IsNullOrWhiteSpace(request.DestinationPath))
            {
                gatePaths.Add(request.DestinationPath);
            }
            else if (request.SourcePaths is { Length: > 0 })
            {
                var normalizedSources = request.SourcePaths
                    .Where(p => !string.IsNullOrWhiteSpace(p))
                    .Select(p => NormalizeForTarget(request.Target, p))
                    .ToList();
                gatePaths.Add(FileOperationService.ResolveDefaultArchiveVirtualPath(normalizedSources, request.Format, null));
            }
        }
        catch
        {
            // 由适配器统一返回格式校验错误
        }

        var readOnly = GuardReadOnly(request.Target, gatePaths.ToArray()); if (readOnly is not null) return readOnly;
        var adapter = ResolveAdapter(request.Target);
        return await adapter.CompressAsync(request, HttpContext, HttpContext.RequestAborted);
    }

    private static string NormalizeForTarget(string? target, string path) =>
        string.Equals(target, "host", StringComparison.OrdinalIgnoreCase)
            ? HostPathResolver.NormalizePosixPath(path)
            : FileBrowserPath.Normalize(path);

    // ---------- 高级预览 ----------

    private async Task<(string Normalized, IResult? Failure, ContainerFileSystemAdapter? Adapter)> PrepareContainerFileAsync(string path, string? target)
    {
        ResolveAdapter(target);
        if (!string.IsNullOrWhiteSpace(target) && !string.Equals(target.Trim(), "container", StringComparison.OrdinalIgnoreCase))
        {
            return ("", Results.BadRequest(new MessageResponse($"该预览接口仅支持 container 目标，不支持：{target}")), null);
        }

        var adapter = adapterFactory.GetAdapter("container") as ContainerFileSystemAdapter;
        if (adapter is null)
        {
            return ("", Results.BadRequest(new MessageResponse("该预览接口仅支持 container 目标")), null);
        }

        if (!ContainerFileSystemAdapter.TryNormalize(path, out var normalized, out var failure))
        {
            return ("", failure, null);
        }

        var (allowed, error) = await adapter.CheckFileAccessAsync(normalized, isWrite: false, HttpContext);
        if (!allowed)
        {
            return ("", Results.Json(new MessageResponse(error ?? "无权限访问该路径"), statusCode: StatusCodes.Status403Forbidden), null);
        }

        if (adapter.IsProtectedPath(normalized))
        {
            return ("", Results.BadRequest(new MessageResponse("受保护的路径不能预览")), null);
        }

        if (!System.IO.File.Exists(normalized))
        {
            return ("", Results.NotFound(new MessageResponse($"文件不存在：{normalized}")), null);
        }

        return (normalized, null, adapter);
    }

    /// <summary>按需生成并缓存图片缩略图（依赖 ffmpeg，失败时由前端降级为原图）。</summary>
    [HttpGet("Thumbnail")]
    public async Task<IResult> Thumbnail([FromQuery] string path, [FromQuery] string target = "container", [FromQuery] int w = 1920)
    {
        var (normalized, failure, adapter) = await PrepareContainerFileAsync(path, target);
        if (failure is not null) return failure;

        var result = await FilePreviewExtraService.GetThumbnailAsync(normalized, w, HttpContext, HttpContext.RequestAborted);
        if (result is not null) return result;

        return await adapter!.DownloadAsync(normalized, HttpContext, inline: true, HttpContext.RequestAborted);
    }

    /// <summary>读取媒体文件的音频与字幕轨道清单（音频/字幕各自从 0 开始相对索引）。</summary>
    [HttpGet("MediaTracks")]
    public async Task<IResult> MediaTracks([FromQuery] string path, [FromQuery] string target = "container")
    {
        var (normalized, failure, _) = await PrepareContainerFileAsync(path, target);
        if (failure is not null) return failure;

        var locator = HttpContext.RequestServices.GetRequiredService<FfmpegLocator>();
        var detection = await locator.DetectAsync();
        if (string.IsNullOrWhiteSpace(detection.FfprobePath))
        {
            return Results.Json(new MessageResponse("未检测到 ffprobe，无法读取媒体轨道"), statusCode: StatusCodes.Status503ServiceUnavailable);
        }

        var probe = await ProbeMediaStreamsAsync(detection.FfprobePath, normalized, HttpContext.RequestAborted);
        if (!probe.Ok)
        {
            return Results.Json(new MessageResponse(probe.Error), statusCode: StatusCodes.Status500InternalServerError);
        }

        var audio = new JsonArray();
        var subtitles = new JsonArray();
        var audioIndex = 0;
        var subtitleIndex = 0;
        foreach (var stream in probe.Streams)
        {
            if (stream.CodecType == "audio")
            {
                audio.Add(new JsonObject
                {
                    ["index"] = audioIndex++,
                    ["codec"] = stream.Codec,
                    ["language"] = stream.Language,
                    ["title"] = stream.Title,
                });
            }
            else if (stream.CodecType == "subtitle")
            {
                subtitles.Add(new JsonObject
                {
                    ["index"] = subtitleIndex++,
                    ["codec"] = stream.Codec,
                    ["language"] = stream.Language,
                    ["title"] = stream.Title,
                    ["supported"] = IsTextSubtitleCodec(stream.Codec),
                });
            }
        }

        var payload = new JsonObject
        {
            ["audio"] = audio,
            ["subtitles"] = subtitles,
        };
        return Results.Content(payload.ToJsonString(), "application/json");
    }

    /// <summary>将指定相对索引的文本字幕轨道转换为纯 WebVTT 返回（PGS 等位图字幕拒绝）。</summary>
    [HttpGet("MediaSubtitle")]
    public async Task<IResult> MediaSubtitle([FromQuery] string path, [FromQuery] string target = "container", [FromQuery] int index = 0)
    {
        var (normalized, failure, _) = await PrepareContainerFileAsync(path, target);
        if (failure is not null) return failure;
        if (index < 0)
        {
            return Results.BadRequest(new MessageResponse("无效的字幕索引"));
        }

        var locator = HttpContext.RequestServices.GetRequiredService<FfmpegLocator>();
        var detection = await locator.DetectAsync();
        if (string.IsNullOrWhiteSpace(detection.FfprobePath))
        {
            return Results.Json(new MessageResponse("未检测到 ffprobe，无法解析字幕轨道"), statusCode: StatusCodes.Status503ServiceUnavailable);
        }
        if (!detection.Available || string.IsNullOrWhiteSpace(detection.FfmpegPath))
        {
            return Results.Json(new MessageResponse("未检测到 ffmpeg，无法转换字幕"), statusCode: StatusCodes.Status503ServiceUnavailable);
        }

        var probe = await ProbeMediaStreamsAsync(detection.FfprobePath, normalized, HttpContext.RequestAborted);
        if (!probe.Ok)
        {
            return Results.Json(new MessageResponse(probe.Error), statusCode: StatusCodes.Status500InternalServerError);
        }

        var subtitle = probe.Streams
            .Where(s => s.CodecType == "subtitle")
            .Skip(index)
            .FirstOrDefault();
        if (subtitle is null)
        {
            return Results.NotFound(new MessageResponse("字幕轨道不存在"));
        }
        if (!IsTextSubtitleCodec(subtitle.Codec))
        {
            return Results.Json(new MessageResponse("该字幕轨道为 PGS 等位图字幕，不支持转换为 WebVTT"), statusCode: StatusCodes.Status415UnsupportedMediaType);
        }

        var arguments = new List<string>
        {
            "-v", "error",
            "-nostdin",
            "-i", normalized,
            "-map", $"0:{subtitle.AbsoluteIndex}",
            "-c:s", "webvtt",
            "-f", "webvtt",
            "pipe:1",
        };
        var result = await RunMediaProcessAsync(
            detection.FfmpegPath, arguments, TimeSpan.FromSeconds(30), 8 * 1024 * 1024, 64 * 1024, HttpContext.RequestAborted);
        if (!result.Started)
        {
            return Results.Json(new MessageResponse("无法启动 ffmpeg"), statusCode: StatusCodes.Status500InternalServerError);
        }
        if (result.TimedOut)
        {
            return Results.Json(new MessageResponse("字幕转换超时"), statusCode: StatusCodes.Status504GatewayTimeout);
        }
        if (result.OutputLimitExceeded)
        {
            return Results.Json(new MessageResponse("字幕内容超过输出限制"), statusCode: StatusCodes.Status413PayloadTooLarge);
        }
        if (result.ExitCode != 0 || string.IsNullOrWhiteSpace(result.Stdout))
        {
            return Results.Json(
                new MessageResponse("字幕转换失败"),
                statusCode: StatusCodes.Status422UnprocessableEntity);
        }

        return Results.Text(result.Stdout, "text/vtt; charset=utf-8");
    }

    private sealed record MediaStreamInfo(int AbsoluteIndex, string CodecType, string Codec, string Language, string Title);

    private sealed record MediaProcessResult(int ExitCode, string Stdout, string Stderr, bool TimedOut, bool OutputLimitExceeded, bool Started);

    private static bool IsTextSubtitleCodec(string codec)
    {
        var normalized = (codec ?? string.Empty).Trim().ToLowerInvariant();
        if (normalized.Length == 0) return false;
        return normalized is "subrip" or "srt" or "ass" or "ssa" or "webvtt" or "vtt"
            or "mov_text" or "text" or "sami" or "smi" or "microdvd" or "jacosub"
            or "subviewer" or "subviewer1" or "vplayer" or "pjs" or "realtext"
            or "stl" or "sub" or "scc" or "ttml";
    }

    private static string GetJsonString(JsonElement element, string name)
    {
        if (element.ValueKind != JsonValueKind.Object) return string.Empty;
        foreach (var property in element.EnumerateObject())
        {
            if (string.Equals(property.Name, name, StringComparison.OrdinalIgnoreCase))
            {
                return property.Value.ValueKind == JsonValueKind.String
                    ? property.Value.GetString() ?? string.Empty
                    : string.Empty;
            }
        }
        return string.Empty;
    }

    private async Task<(bool Ok, List<MediaStreamInfo> Streams, string Error)> ProbeMediaStreamsAsync(
        string ffprobePath, string filePath, CancellationToken ct)
    {
        var arguments = new List<string>
        {
            "-v", "error",
            "-show_entries", "stream=index,codec_type,codec_name:stream_tags=language,title",
            "-of", "json",
            "-i", filePath,
        };
        var result = await RunMediaProcessAsync(
            ffprobePath, arguments, TimeSpan.FromSeconds(10), 1024 * 1024, 64 * 1024, ct);
        if (!result.Started) return (false, new List<MediaStreamInfo>(), "无法启动 ffprobe");
        if (result.TimedOut) return (false, new List<MediaStreamInfo>(), "ffprobe 探测超时");
        if (result.OutputLimitExceeded) return (false, new List<MediaStreamInfo>(), "ffprobe 输出超过限制");
        if (result.ExitCode != 0)
        {
            return (false, new List<MediaStreamInfo>(),
                "ffprobe 探测失败");
        }

        var streams = new List<MediaStreamInfo>();
        try
        {
            using var doc = JsonDocument.Parse(result.Stdout);
            if (doc.RootElement.TryGetProperty("streams", out var streamArray) && streamArray.ValueKind == JsonValueKind.Array)
            {
                var fallbackIndex = 0;
                foreach (var stream in streamArray.EnumerateArray())
                {
                    var absoluteIndex = stream.TryGetProperty("index", out var indexEl) && indexEl.TryGetInt32(out var parsedIndex)
                        ? parsedIndex
                        : fallbackIndex;
                    fallbackIndex = absoluteIndex + 1;
                    var codecType = GetJsonString(stream, "codec_type").ToLowerInvariant();
                    if (codecType is not ("audio" or "subtitle")) continue;
                    var codec = GetJsonString(stream, "codec_name");
                    var language = string.Empty;
                    var title = string.Empty;
                    if (stream.TryGetProperty("tags", out var tags) && tags.ValueKind == JsonValueKind.Object)
                    {
                        language = GetJsonString(tags, "language");
                        title = GetJsonString(tags, "title");
                    }
                    streams.Add(new MediaStreamInfo(absoluteIndex, codecType, codec, language, title));
                }
            }
            return (true, streams, string.Empty);
        }
        catch (Exception)
        {
            return (false, new List<MediaStreamInfo>(), "无法解析 ffprobe 输出");
        }
    }

    private static async Task<MediaProcessResult> RunMediaProcessAsync(
        string fileName,
        IReadOnlyList<string> arguments,
        TimeSpan timeout,
        int maxStdoutChars,
        int maxStderrChars,
        CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(fileName))
        {
            return new MediaProcessResult(-1, string.Empty, string.Empty, false, false, false);
        }

        var psi = new ProcessStartInfo
        {
            FileName = fileName,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true,
        };
        foreach (var argument in arguments) psi.ArgumentList.Add(argument);

        using var proc = new Process { StartInfo = psi };
        try
        {
            if (!proc.Start())
            {
                return new MediaProcessResult(-1, string.Empty, string.Empty, false, false, false);
            }
            try { proc.StandardInput.Close(); } catch { }

            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(timeout);

            var outputLimitHit = 0;
            void OnOutputLimit()
            {
                if (Interlocked.Exchange(ref outputLimitHit, 1) == 0)
                {
                    TryKillMediaProcess(proc);
                }
            }

            var stdoutTask = ReadBoundedMediaOutputAsync(proc.StandardOutput, maxStdoutChars, OnOutputLimit, timeoutCts.Token);
            var stderrTask = ReadBoundedMediaOutputAsync(proc.StandardError, maxStderrChars, OnOutputLimit, timeoutCts.Token);

            var timedOut = false;
            try
            {
                await proc.WaitForExitAsync(timeoutCts.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                TryKillMediaProcess(proc);
                await ReapMediaProcessAsync(proc).ConfigureAwait(false);
                throw;
            }
            catch (OperationCanceledException)
            {
                timedOut = true;
                TryKillMediaProcess(proc);
                await ReapMediaProcessAsync(proc).ConfigureAwait(false);
            }

            var stdoutResult = await stdoutTask.ConfigureAwait(false);
            var stderrResult = await stderrTask.ConfigureAwait(false);
            var exitCode = -1;
            try { exitCode = proc.ExitCode; } catch { }
            return new MediaProcessResult(
                exitCode,
                stdoutResult.Text,
                stderrResult.Text,
                timedOut,
                Volatile.Read(ref outputLimitHit) != 0,
                true);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            TryKillMediaProcess(proc);
            await ReapMediaProcessAsync(proc).ConfigureAwait(false);
            return new MediaProcessResult(-1, string.Empty, ex.Message, false, false, true);
        }
    }

    private sealed record BoundedMediaOutput(string Text, bool Exceeded);

    private static async Task<BoundedMediaOutput> ReadBoundedMediaOutputAsync(
        StreamReader reader, int maxChars, Action onExceeded, CancellationToken ct)
    {
        var builder = new StringBuilder();
        var buffer = new char[4096];
        var total = 0;
        var exceeded = false;
        try
        {
            while (true)
            {
                var read = await reader.ReadAsync(buffer.AsMemory(0, buffer.Length), ct).ConfigureAwait(false);
                if (read == 0) break;
                if (exceeded) continue;
                total += read;
                if (total > maxChars)
                {
                    exceeded = true;
                    onExceeded();
                    continue;
                }
                builder.Append(buffer, 0, read);
            }
        }
        catch (OperationCanceledException) { }
        catch (IOException) { }
        catch (ObjectDisposedException) { }
        return new BoundedMediaOutput(builder.ToString(), exceeded);
    }

    private static void TryKillMediaProcess(Process proc)
    {
        try
        {
            if (!proc.HasExited) proc.Kill(entireProcessTree: true);
        }
        catch { }
    }

    private static async Task ReapMediaProcessAsync(Process proc)
    {
        try
        {
            if (!proc.HasExited)
            {
                try { proc.Kill(entireProcessTree: true); } catch { }
            }
            await proc.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false);
        }
        catch { }
    }

    private string? ExtractResourceTicket()
    {
        var ticket = HttpContext.Request.Query["ticket"].FirstOrDefault();
        return !string.IsNullOrWhiteSpace(ticket) && ticket.StartsWith("tkt_", StringComparison.Ordinal)
            ? ticket.Trim()
            : null;
    }

    /// <summary>启动或复用按需 HLS 流畅播放会话（支持输入端快跳 start 秒与自动无损 remux）。</summary>
    [HttpGet("Hls/Session")]
    public async Task<IResult> StartHlsSession(
        [FromQuery] string path,
        [FromQuery] string target = "container",
        [FromQuery] double start = 0,
        [FromQuery] string profile = "smooth",
        [FromQuery] string? replace = null,
        [FromQuery] bool allowRemux = true,
        [FromQuery] bool allowTranscode = true,
        [FromQuery] int? audioIndex = null)
    {
        // 匿名计时从进入控制器即开始，早于路径校验/探测/锁等待，且不依赖会话 ID。
        var trace = HlsRequestTrace.Start();
        var (normalized, failure, _) = await PrepareContainerFileAsync(path, target);
        if (failure is not null)
        {
            var failureStatusCode = failure is IStatusCodeHttpResult statusResult && statusResult.StatusCode is int code
                ? code
                : StatusCodes.Status400BadRequest;
            var failureResult = failure is IValueHttpResult valueResult ? valueResult.Value as MessageResponse : null;
            HttpContext.RequestServices.GetRequiredService<VideoHlsStreamService>()
                .RecordRejectedRequest(trace, $"prepare_{failureStatusCode}");
            HttpContext.Response.Headers["X-LWT-Hls-Request-Id"] = trace.RequestId;
            return Results.Json(new MessageResponse(failureResult?.message ?? "HLS 会话创建失败"), statusCode: failureStatusCode);
        }

        var hls = HttpContext.RequestServices.GetRequiredService<VideoHlsStreamService>();
        var q = HttpContext.Request.Query;
        var tuning = HlsTranscodeTuning.Normalize(
            q["resolutionCap"].FirstOrDefault(),
            q["bitrateTier"].FirstOrDefault(),
            q["segmentStrategy"].FirstOrDefault(),
            q["container"].FirstOrDefault(),
            q["hardwarePolicy"].FirstOrDefault(),
            int.TryParse(q["throttleAheadSec"].FirstOrDefault(), out var thVal) ? thVal : null,
            q["videoCodec"].FirstOrDefault());
        if (Guid.TryParseExact(q["viewerGeneration"].FirstOrDefault(), "N", out var generation))
            tuning = tuning with { ViewerGeneration = generation.ToString("N") };
        var (response, error, statusCode) = await hls.StartOrReuseSessionAsync(
            normalized, start, profile, replace, ExtractResourceTicket(), HttpContext.RequestAborted, allowRemux, allowTranscode, audioIndex, trace, tuning);
        HttpContext.Response.Headers["X-LWT-Hls-Request-Id"] = trace.RequestId;
        if (hls.GetRequestTimings(trace.RequestId) is { } timings)
        {
            HttpContext.Response.Headers["X-LWT-Hls-Timings"] =
                $"prepare={timings.PrepareMs};probe={timings.ProbeMs};schedule={timings.ScheduleWaitMs};create={timings.CreateMs};ready={timings.ReadyMs};total={timings.TotalMs}";
        }
        if (response is null)
        {
            return Results.Json(new MessageResponse(error ?? "HLS 会话创建失败"), statusCode: statusCode);
        }
        return Results.Json(response, AppJsonSerializerContext.Default.HlsSessionResponse);
    }

    /// <summary>读取按需 HLS 播放清单（index.m3u8）或 TS 切片。</summary>
    [HttpGet("Hls/Stream")]
    public IResult StreamHls([FromQuery] string session, [FromQuery] string file = "index.m3u8")
    {
        HttpContext.Response.Headers.CacheControl = string.Equals(file, "index.m3u8", StringComparison.Ordinal)
            ? "no-store"
            : "private, max-age=3600";
        var hls = HttpContext.RequestServices.GetRequiredService<VideoHlsStreamService>();
        return hls.ServeSegment(session, file, ExtractResourceTicket(), HttpContext.RequestAborted);
    }

    /// <summary>获取 HLS 会话诊断信息（受限白名单字段，含远端失败本机回退原因）。</summary>
    [HttpGet("Hls/Diagnostics")]
    public async Task<IResult> GetHlsDiagnostics([FromQuery] string sessionId)
    {
        var hls = HttpContext.RequestServices.GetRequiredService<VideoHlsStreamService>();
        if (HttpContext.Request.Query["heartbeat"] == "1")
        {
            HttpContext.Response.Headers.CacheControl = "no-store";
            return hls.RenewPlayback(sessionId) ? Results.NoContent() : Results.NotFound();
        }
        var diagnostics = await hls.GetHlsDiagnosticsAsync(sessionId, HttpContext.RequestAborted);
        if (diagnostics is null)
        {
            return Results.Json(new MessageResponse("HLS 会话已过期或已关闭"), statusCode: StatusCodes.Status404NotFound);
        }
        return Results.Content(diagnostics.ToJsonString(), "application/json");
    }

    /// <summary>主动释放 HLS 切片会话并终止 ffmpeg 子进程。</summary>
    [HttpDelete("Hls/Session")]
    public IResult StopHlsSession([FromQuery] string session)
    {
        var hls = HttpContext.RequestServices.GetRequiredService<VideoHlsStreamService>();
        hls.StopSession(session, deleteDir: true);
        return Results.Json(new MessageResponse("已停止流畅播放会话"));
    }

    /// <summary>读取 EPUB 元数据与章节清单。</summary>
    [HttpGet("EpubMeta")]
    public async Task<IResult> EpubMeta([FromQuery] string path, [FromQuery] string target = "container")
    {
        var (normalized, failure, _) = await PrepareContainerFileAsync(path, target);
        if (failure is not null) return failure;

        return FilePreviewExtraService.GetEpubMeta(normalized);
    }

    /// <summary>读取 EPUB 指定章节正文（已清理脚本与事件属性，并重写图片地址）。</summary>
    [HttpGet("EpubChapter")]
    public async Task<IResult> EpubChapter([FromQuery] string path, [FromQuery] string target = "container", [FromQuery] int index = 0)
    {
        var (normalized, failure, _) = await PrepareContainerFileAsync(path, target);
        if (failure is not null) return failure;

        return FilePreviewExtraService.GetEpubChapter(normalized, index, path, target);
    }

    /// <summary>读取 EPUB 内部资源（图片 / 样式）。</summary>
    [HttpGet("EpubAsset")]
    public async Task<IResult> EpubAsset([FromQuery] string path, [FromQuery] string target = "container", [FromQuery] string entry = "")
    {
        var (normalized, failure, _) = await PrepareContainerFileAsync(path, target);
        if (failure is not null) return failure;

        if (string.IsNullOrWhiteSpace(entry))
        {
            return Results.BadRequest(new MessageResponse("缺少 entry 参数"));
        }

        return await FilePreviewExtraService.GetEpubAssetAsync(normalized, entry, HttpContext);
    }

    /// <summary>读取 CHM 元数据与目录树。</summary>
    [HttpGet("ChmMeta")]
    public async Task<IResult> ChmMeta([FromQuery] string path, [FromQuery] string target = "container")
    {
        var (normalized, failure, _) = await PrepareContainerFileAsync(path, target);
        if (failure is not null) return failure;

        var chm = HttpContext.RequestServices.GetRequiredService<LinuxWebTool.WebHost.Features.Files.Services.Chm.ChmPreviewService>();
        return await chm.GetMetaAsync(normalized, HttpContext.RequestAborted);
    }

    /// <summary>读取 CHM 指定主题正文（已净化脚本与危险协议，并重写内部资源与链接）。</summary>
    [HttpGet("ChmTopic")]
    public async Task<IResult> ChmTopic([FromQuery] string path, [FromQuery] string target = "container", [FromQuery] string? topic = null)
    {
        var (normalized, failure, _) = await PrepareContainerFileAsync(path, target);
        if (failure is not null) return failure;

        var chm = HttpContext.RequestServices.GetRequiredService<LinuxWebTool.WebHost.Features.Files.Services.Chm.ChmPreviewService>();
        return await chm.GetTopicAsync(normalized, topic, HttpContext.RequestAborted);
    }

    /// <summary>读取 CHM 内部静态资源（图片 / 样式）。</summary>
    [HttpGet("ChmAsset")]
    public async Task<IResult> ChmAsset([FromQuery] string path, [FromQuery] string target = "container", [FromQuery] string entry = "")
    {
        var (normalized, failure, _) = await PrepareContainerFileAsync(path, target);
        if (failure is not null) return failure;

        var chm = HttpContext.RequestServices.GetRequiredService<LinuxWebTool.WebHost.Features.Files.Services.Chm.ChmPreviewService>();
        return await chm.GetAssetAsync(normalized, entry, HttpContext, HttpContext.RequestAborted);
    }

    /// <summary>列出 ZIP / TAR / TAR.GZ 压缩包内的条目清单。</summary>
    [HttpGet("Archive")]
    public async Task<IResult> Archive([FromQuery] string path, [FromQuery] string target = "container")
    {
        var (normalized, failure, _) = await PrepareContainerFileAsync(path, target);
        if (failure is not null) return failure;

        return FilePreviewExtraService.GetArchiveListing(normalized);
    }

    /// <summary>只读提取压缩包单个条目的预览文本或原样下载（512KB 预览 / 20MB 下载上限，禁止路径穿越）。</summary>
    [HttpGet("ArchiveEntry")]
    public async Task<IResult> ArchiveEntry([FromQuery] string path, [FromQuery] string target = "container", [FromQuery] string entry = "", [FromQuery] bool download = false)
    {
        var (normalized, failure, _) = await PrepareContainerFileAsync(path, target);
        if (failure is not null) return failure;

        if (string.IsNullOrWhiteSpace(entry))
        {
            return Results.BadRequest(new MessageResponse("缺少 entry 参数"));
        }

        return await FilePreviewExtraService.GetArchiveEntryAsync(normalized, entry, download, HttpContext.RequestAborted);
    }

    // ---------- 路径收藏夹（跨设备持久化） ----------

    /// <summary>读取当前用户的路径收藏夹（数据目录 file-favorites.json）。</summary>
    [HttpGet("Favorites")]
    public async Task<IResult> GetFavorites()
    {
        var favorites = await favoriteStore.GetAllAsync(HttpContext.RequestAborted);
        var response = new FileFavoritesResponse { Favorites = favorites };
        return Results.Json(response, AppJsonSerializerContext.Default.FileFavoritesResponse);
    }

    /// <summary>整体保存路径收藏夹（规范化、去重、上限 50，原子落盘）。</summary>
    [HttpPut("Favorites")]
    public async Task<IResult> SaveFavorites([FromBody] SaveFileFavoritesRequest request)
    {
        if (request?.Favorites is null)
        {
            return Results.Json(new MessageResponse("缺少 favorites 字段"), statusCode: StatusCodes.Status400BadRequest);
        }

        var saved = await favoriteStore.SaveAsync(request.Favorites, HttpContext.RequestAborted);
        var response = new FileFavoritesResponse { Favorites = saved };
        return Results.Json(response, AppJsonSerializerContext.Default.FileFavoritesResponse);
    }

    // ---------- 文件/目录属性 ----------

    /// <summary>获取文件或目录详细属性。</summary>
    [HttpGet("Properties")]
    public async Task<IResult> GetProperties([FromQuery] string path, [FromQuery] string target = "container")
    {
        var adapter = ResolveAdapter(target);
        return await adapter.GetPropertiesAsync(path, HttpContext, HttpContext.RequestAborted);
    }

    /// <summary>按需递归计算目录体积与子项统计。</summary>
    [HttpPost("Properties/CalcSize")]
    public async Task<IResult> CalcDirectorySize([FromBody] FileCalcSizeRequest request)
    {
        var adapter = ResolveAdapter(request.Target);
        return await adapter.CalcDirectorySizeAsync(request, HttpContext, HttpContext.RequestAborted);
    }

    /// <summary>按需流式计算文件校验和。</summary>
    [HttpPost("Properties/Checksum")]
    public async Task<IResult> CalcChecksum([FromBody] FileChecksumRequest request)
    {
        var adapter = ResolveAdapter(request.Target);
        return await adapter.CalcChecksumAsync(request, HttpContext, HttpContext.RequestAborted);
    }

    /// <summary>修改文件/目录 POSIX 权限与属主。</summary>
    [HttpPost("Properties/Permissions")]
    public async Task<IResult> SetPermissions([FromBody] FilePermissionsRequest request)
    {
        var readOnly = GuardReadOnly(request.Target, request.Path); if (readOnly is not null) return readOnly;
        var adapter = ResolveAdapter(request.Target);
        return await adapter.SetPermissionsAsync(request, HttpContext, HttpContext.RequestAborted);
    }

    private FileIndexCoordinator IndexCoordinator => HttpContext.RequestServices.GetRequiredService<FileIndexCoordinator>();

    // ---------- 跨目录搜索与按需文件名索引 ----------

    /// <summary>跨目录文件名/路径搜索：优先独立 SQLite 索引，不可用时实时受限降级。</summary>
    [HttpGet("Search")]
    public async Task<IResult> Search() => await IndexCoordinator.SearchAsync(HttpContext, HttpContext.RequestAborted);

    /// <summary>读取指定目录的索引状态（只读）。</summary>
    [HttpGet("Index/Status")]
    public async Task<IResult> IndexStatus([FromQuery] string path = "/", [FromQuery] string target = "container")
    {
        ResolveAdapter(target);
        return await IndexCoordinator.StatusAsync(HttpContext, target, path, HttpContext.RequestAborted);
    }

    /// <summary>按需触发后台单写限流索引构建/增量刷新（根目录需显式 allowRoot=true）。</summary>
    [HttpPost("Index/Ensure")]
    public async Task<IResult> IndexEnsure([FromBody] FileIndexEnsureRequest request)
    {
        if (request is null) return Results.BadRequest(new MessageResponse("缺少请求体"));
        ResolveAdapter(request.Target);
        return await IndexCoordinator.EnsureAsync(HttpContext, request, HttpContext.RequestAborted);
    }

    /// <summary>清除指定目录的索引数据并取消在途构建。</summary>
    [HttpDelete("Index")]
    public async Task<IResult> IndexClear([FromQuery] string path = "/", [FromQuery] string target = "container")
    {
        ResolveAdapter(target);
        return await IndexCoordinator.DeleteAsync(HttpContext, target, path, HttpContext.RequestAborted);
    }

    // ---------- 请求模型 ----------

    public sealed record PathRequest
    {
        public required string Path { get; init; }
        public string Target { get; init; } = "container";
    }

    public sealed record SaveTextRequest
    {
        public required string Path { get; init; }
        public string? Content { get; init; }
        public string Target { get; init; } = "container";
    }

    public sealed record RenameRequest
    {
        public required string From { get; init; }
        public required string To { get; init; }
        public string Target { get; init; } = "container";
    }
}
