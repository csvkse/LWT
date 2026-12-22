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
        [FromQuery] bool allowTranscode = true)
    {
        var (normalized, failure, _) = await PrepareContainerFileAsync(path, target);
        if (failure is not null) return failure;

        var hls = HttpContext.RequestServices.GetRequiredService<VideoHlsStreamService>();
        var (response, error, statusCode) = await hls.StartOrReuseSessionAsync(
            normalized, start, profile, replace, ExtractResourceTicket(), HttpContext.RequestAborted, allowRemux, allowTranscode);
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
