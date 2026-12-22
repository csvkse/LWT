using LinuxWebTool.WebHost.Features.Files.Routes;

namespace LinuxWebTool.WebHost.Features.Files.Adapters;

/// <summary>
/// 文件系统目标适配器统一契约：
/// 隔离当前容器环境与宿主穿透环境的底层文件系统实现差异，提供统一的文件浏览、读写与传输能力。
/// </summary>
public interface IFileSystemTargetAdapter
{
    /// <summary>
    /// 目标源唯一标识（container | host）
    /// </summary>
    string TargetId { get; }

    /// <summary>校验目标路径的 API Key 范围与安全策略权限（文件搜索/索引复用）。</summary>
    ValueTask<(bool Allowed, string? Error)> CheckFileAccessAsync(string normalizedPath, bool isWrite, HttpContext ctx)
        => ValueTask.FromResult<(bool, string?)>((false, "当前目标环境不支持搜索权限校验"));

    /// <summary>
    /// 列出目录条目
    /// </summary>
    Task<IResult> ListAsync(string path, HttpContext httpContext, CancellationToken ct = default);

    /// <summary>
    /// 列出目录条目（dirsOnly=true 时仅返回子目录并探测 hasSubdirs）
    /// </summary>
    Task<IResult> ListAsync(string path, HttpContext httpContext, bool dirsOnly, CancellationToken ct = default)
        => ListAsync(path, httpContext, ct);

    /// <summary>
    /// 读取文本或二进制内容（支持指定偏移、最大字节数与文本/Hex 模式）
    /// </summary>
    Task<IResult> ReadContentAsync(string path, HttpContext httpContext, CancellationToken ct = default);

    /// <summary>
    /// 读取文本或二进制内容（支持指定偏移、最大字节数与文本/Hex 模式，默认实现委托至基础读取）
    /// </summary>
    Task<IResult> ReadContentAsync(string path, HttpContext httpContext, string mode, long offset, int maxBytes, CancellationToken ct = default) => ReadContentAsync(path, httpContext, ct);

    /// <summary>
    /// 读取文本或二进制内容（支持指定偏移、最大字节数、文本/Hex 模式与字符编码）
    /// </summary>
    Task<IResult> ReadContentAsync(string path, HttpContext httpContext, string mode, long offset, int maxBytes, string encoding, CancellationToken ct = default) => ReadContentAsync(path, httpContext, mode, offset, maxBytes, ct);

    /// <summary>
    /// 写入文本文件（支持新建与覆盖）
    /// </summary>
    Task<IResult> WriteContentAsync(string path, string? content, HttpContext httpContext, CancellationToken ct = default);

    /// <summary>
    /// 创建目录
    /// </summary>
    Task<IResult> MkdirAsync(string path, HttpContext httpContext, CancellationToken ct = default);

    /// <summary>
    /// 重命名或移动文件/目录
    /// </summary>
    Task<IResult> RenameAsync(string from, string to, HttpContext httpContext, CancellationToken ct = default);

    /// <summary>
    /// 删除文件或目录
    /// </summary>
    Task<IResult> DeleteAsync(string path, bool recursive, HttpContext httpContext, CancellationToken ct = default);

    /// <summary>
    /// 上传文件
    /// </summary>
    Task<IResult> UploadAsync(string path, IFormFile? file, HttpContext httpContext, CancellationToken ct = default);

    /// <summary>
    /// 下载文件或将目录打包为 ZIP 下载（inline 时以真实 Content-Type 流式预览）
    /// </summary>
    Task<IResult> DownloadAsync(string path, HttpContext httpContext, CancellationToken ct = default);

    /// <summary>
    /// 下载文件或将目录打包为 ZIP 下载（inline 时以真实 Content-Type 流式预览，默认实现委托至基础下载）
    /// </summary>
    Task<IResult> DownloadAsync(string path, HttpContext httpContext, bool inline, CancellationToken ct = default) => DownloadAsync(path, httpContext, ct);

    /// <summary>复制文件/目录（多选）到目标目录。</summary>
    Task<IResult> CopyAsync(FileTransferRequest request, HttpContext httpContext, CancellationToken ct = default);

    /// <summary>移动文件/目录（多选）到目标目录。</summary>
    Task<IResult> MoveAsync(FileTransferRequest request, HttpContext httpContext, CancellationToken ct = default);

    /// <summary>创建软链接或硬链接。</summary>
    Task<IResult> LinkAsync(FileLinkRequest request, HttpContext httpContext, CancellationToken ct = default);

    /// <summary>解压 zip/tar/tar.gz 压缩包。</summary>
    Task<IResult> ExtractArchiveAsync(ArchiveExtractRequest request, HttpContext httpContext, CancellationToken ct = default);

    /// <summary>压缩单文件/目录/多选为 zip/tar/tar.gz。</summary>
    Task<IResult> CompressAsync(ArchiveCompressRequest request, HttpContext httpContext, CancellationToken ct = default);

    /// <summary>获取文件或目录详细属性（POSIX 权限、UID/GID、Inode、硬链、时间、软链目标等）。</summary>
    Task<IResult> GetPropertiesAsync(string path, HttpContext httpContext, CancellationToken ct = default)
        => Task.FromResult(Results.Json(new MessageResponse("当前目标环境暂不支持属性查看"), statusCode: StatusCodes.Status501NotImplemented));

    /// <summary>按需递归计算目录总大小与子项数量（带超时、条目上限与不跨挂载点保护）。</summary>
    Task<IResult> CalcDirectorySizeAsync(FileCalcSizeRequest request, HttpContext httpContext, CancellationToken ct = default)
        => Task.FromResult(Results.Json(new MessageResponse("当前目标环境暂不支持目录大小统计"), statusCode: StatusCodes.Status501NotImplemented));

    /// <summary>按需流式计算文件校验和（MD5 / SHA-1 / SHA-256）。</summary>
    Task<IResult> CalcChecksumAsync(FileChecksumRequest request, HttpContext httpContext, CancellationToken ct = default)
        => Task.FromResult(Results.Json(new MessageResponse("当前目标环境暂不支持校验和计算"), statusCode: StatusCodes.Status501NotImplemented));

    /// <summary>修改文件或目录的 POSIX 权限（chmod）与属主/属组（chown）。</summary>
    Task<IResult> SetPermissionsAsync(FilePermissionsRequest request, HttpContext httpContext, CancellationToken ct = default)
        => Task.FromResult(Results.Json(new MessageResponse("当前目标环境暂不支持修改权限"), statusCode: StatusCodes.Status501NotImplemented));
}
