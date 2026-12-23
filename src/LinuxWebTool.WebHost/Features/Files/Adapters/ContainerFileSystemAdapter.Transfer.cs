using System.IO.Compression;
using System.Text;
using LinuxWebTool.Application.Features.Security.Policies;
using LinuxWebTool.Contracts.Features.Security.Contracts;
using LinuxWebTool.Infrastructure.Features.Logging;
using LinuxWebTool.Infrastructure.Features.Mount.Adapters;
using LinuxWebTool.Infrastructure.Features.Security.Adapters;
using LinuxWebTool.Infrastructure.Shared.Persistence.Entities;
using LinuxWebTool.Infrastructure.Shared.Support;
using LinuxWebTool.WebHost.Features.Files.Routes;
using LinuxWebTool.WebHost.Features.Files.Services;
using LinuxWebTool.WebHost.Shared.Routes;
using Directory = System.IO.Directory;

namespace LinuxWebTool.WebHost.Features.Files.Adapters;

public sealed partial class ContainerFileSystemAdapter
{
    public async Task<IResult> UploadAsync(string path, IFormFile? file, HttpContext httpContext, CancellationToken ct = default)
    {
        if (!TryNormalize(path, out var normalized, out var failure)) return failure!;
        var (allowed, scopeErr) = await CheckFileAccessAsync(normalized, isWrite: true, httpContext);
        if (!allowed)
        {
            return Results.Json(new MessageResponse(scopeErr!), statusCode: StatusCodes.Status403Forbidden);
        }

        if (!Directory.Exists(normalized))
        {
            return Results.BadRequest(new MessageResponse($"目录不存在：{normalized}"));
        }
        if (IsProtected(normalized)) return Results.BadRequest(new MessageResponse("程序数据目录禁止上传"));
        if (file is null || file.Length == 0)
        {
            return Results.BadRequest(new MessageResponse("未选择文件"));
        }

        var fileName = Path.GetFileName(file.FileName);
        if (string.IsNullOrWhiteSpace(fileName))
        {
            return Results.BadRequest(new MessageResponse("文件名无效"));
        }

        var target = UniquePath(normalized, fileName);
        await using (var stream = System.IO.File.Create(target))
        {
            await file.CopyToAsync(stream, ct);
        }
        await operationLogger.LogAsync("上传文件", "文件管理", fileName, normalized, clientIp: httpContext.GetClientIp());
        return Results.Ok(new UploadFileResponse("已上传", target));
    }

    public async Task<IResult> CopyAsync(FileTransferRequest request, HttpContext httpContext, CancellationToken ct = default)
    {
        try
        {
            var normalizedSources = NormalizePaths(request.SourcePaths);
            if (normalizedSources.Failure is not null) return normalizedSources.Failure;
            if (!TryNormalize(request.DestinationDirectory, out var destination, out var destFailure)) return destFailure!;

            foreach (var source in normalizedSources.Paths)
            {
                var (allowed, error) = await CheckFileAccessAsync(source, isWrite: false, httpContext);
                if (!allowed) return ForbiddenMessage(error);
            }
            var (destAllowed, destError) = await CheckFileAccessAsync(destination, isWrite: true, httpContext);
            if (!destAllowed) return ForbiddenMessage(destError);
            if (IsProtected(destination)) return BadRequestMessage("程序数据目录禁止写入");
            if (GuardReadOnly(destination)) return ReadOnlyMountDetector.ForbiddenResult();

            var ensureWritable = normalizedSources.Paths.Any(GuardReadOnly);
            var response = await FileOperationService.CopyAsync(normalizedSources.Paths, destination, request.ConflictPolicy, p => p, ct, ensureWritable);
            await operationLogger.LogAsync("复制文件", "文件管理", string.Join(", ", normalizedSources.Paths.Select(Name)), destination, clientIp: httpContext.GetClientIp());
            return FileOperationService.OkResult(response);
        }
        catch (Exception ex)
        {
            return FileOperationService.MapException(ex);
        }
    }

    public async Task<IResult> MoveAsync(FileTransferRequest request, HttpContext httpContext, CancellationToken ct = default)
    {
        try
        {
            var normalizedSources = NormalizePaths(request.SourcePaths);
            if (normalizedSources.Failure is not null) return normalizedSources.Failure;
            if (!TryNormalize(request.DestinationDirectory, out var destination, out var destFailure)) return destFailure!;

            foreach (var source in normalizedSources.Paths)
            {
                var (allowed, error) = await CheckFileAccessAsync(source, isWrite: true, httpContext);
                if (!allowed) return ForbiddenMessage(error);
                if (IsProtected(source)) return BadRequestMessage("程序数据目录禁止移动或重命名");
            }
            var (destAllowed, destError) = await CheckFileAccessAsync(destination, isWrite: true, httpContext);
            if (!destAllowed) return ForbiddenMessage(destError);
            if (IsProtected(destination)) return BadRequestMessage("程序数据目录禁止写入");
            foreach (var path in normalizedSources.Paths.Append(destination))
                if (GuardReadOnly(path)) return ReadOnlyMountDetector.ForbiddenResult();

            var response = await FileOperationService.MoveAsync(normalizedSources.Paths, destination, request.ConflictPolicy, p => p, ct);
            await operationLogger.LogAsync("移动文件", "文件管理", string.Join(", ", normalizedSources.Paths.Select(Name)), destination, clientIp: httpContext.GetClientIp());
            return FileOperationService.OkResult(response);
        }
        catch (Exception ex)
        {
            return FileOperationService.MapException(ex);
        }
    }

    public async Task<IResult> LinkAsync(FileLinkRequest request, HttpContext httpContext, CancellationToken ct = default)
    {
        try
        {
            if (!TryNormalize(request.SourcePath, out var source, out var sourceFailure)) return sourceFailure!;
            if (!TryNormalize(request.DestinationPath, out var destination, out var destFailure)) return destFailure!;

            var (sourceAllowed, sourceError) = await CheckFileAccessAsync(source, isWrite: false, httpContext);
            if (!sourceAllowed) return ForbiddenMessage(sourceError);
            var (destAllowed, destError) = await CheckFileAccessAsync(destination, isWrite: true, httpContext);
            if (!destAllowed) return ForbiddenMessage(destError);
            if (IsProtected(source) || IsProtected(destination)) return BadRequestMessage("程序数据目录禁止创建链接");
            if (GuardReadOnly(destination))
                return ReadOnlyMountDetector.ForbiddenResult();

            var created = FileOperationService.CreateLink(source, destination, request.LinkKind, source);
            await operationLogger.LogAsync("创建链接", "文件管理", $"{Name(source)} -> {Name(created)}", Parent(created), clientIp: httpContext.GetClientIp());
            return Results.Ok(new CreateFileResponse("已创建链接", created));
        }
        catch (Exception ex)
        {
            return FileOperationService.MapException(ex);
        }
    }

    public async Task<IResult> ExtractArchiveAsync(ArchiveExtractRequest request, HttpContext httpContext, CancellationToken ct = default)
    {
        try
        {
            if (!TryNormalize(request.ArchivePath, out var archive, out var archiveFailure)) return archiveFailure!;
            string? destination = null;
            if (!string.IsNullOrWhiteSpace(request.DestinationDirectory))
            {
                if (!TryNormalize(request.DestinationDirectory, out var normalizedDest, out var destFailure)) return destFailure!;
                destination = normalizedDest;
            }

            var baseVirtual = destination ?? Parent(archive) ?? "/";
            var destVirtual = request.CreateSubfolder
                ? Join(baseVirtual, ArchivePathGuard.StripArchiveExtension(Name(archive)))
                : baseVirtual;

            var (readAllowed, readError) = await CheckFileAccessAsync(archive, isWrite: false, httpContext);
            if (!readAllowed) return ForbiddenMessage(readError);
            var (writeAllowed, writeError) = await CheckFileAccessAsync(destVirtual, isWrite: true, httpContext);
            if (!writeAllowed) return ForbiddenMessage(writeError);
            if (IsProtected(destVirtual)) return BadRequestMessage("程序数据目录禁止解压写入");
            if (GuardReadOnly(destVirtual))
                return ReadOnlyMountDetector.ForbiddenResult();

            var response = await FileOperationService.ExtractArchiveAsync(
                archive, destination, request.CreateSubfolder, request.ConflictPolicy, request.EntryPaths, p => p, ct);
            await operationLogger.LogAsync("解压文件", "文件管理", Name(archive), destVirtual, clientIp: httpContext.GetClientIp());
            return FileOperationService.OkResult(response);
        }
        catch (Exception ex)
        {
            return FileOperationService.MapException(ex);
        }
    }

    public async Task<IResult> CompressAsync(ArchiveCompressRequest request, HttpContext httpContext, CancellationToken ct = default)
    {
        try
        {
            var normalizedSources = NormalizePaths(request.SourcePaths);
            if (normalizedSources.Failure is not null) return normalizedSources.Failure;

            var destVirtual = FileOperationService.ResolveDefaultArchiveVirtualPath(normalizedSources.Paths, request.Format, request.DestinationPath);
            if (!TryNormalize(destVirtual, out var destination, out var destFailure)) return destFailure!;

            foreach (var source in normalizedSources.Paths)
            {
                var (allowed, error) = await CheckFileAccessAsync(source, isWrite: false, httpContext);
                if (!allowed) return ForbiddenMessage(error);
            }
            var (writeAllowed, writeError) = await CheckFileAccessAsync(destination, isWrite: true, httpContext);
            if (!writeAllowed) return ForbiddenMessage(writeError);
            if (IsProtected(destination)) return BadRequestMessage("程序数据目录禁止写入压缩包");
            if (GuardReadOnly(destination))
                return ReadOnlyMountDetector.ForbiddenResult();

            await FileOperationService.CompressAsync(normalizedSources.Paths, destination, request.Format, request.CompressionLevel, request.IncludeSymlinks, ct);
            await operationLogger.LogAsync("压缩文件", "文件管理", Name(destination), Parent(destination), clientIp: httpContext.GetClientIp());
            return Results.Ok(new CreateFileResponse("已压缩", destination));
        }
        catch (Exception ex)
        {
            return FileOperationService.MapException(ex);
        }
    }

    private static bool GuardReadOnly(string path) => ReadOnlyMountDetector.IsReadOnlyPath(path);

    private (List<string> Paths, IResult? Failure) NormalizePaths(string[]? inputs)
    {
        if (inputs is null || inputs.Length == 0)
            return ([], FileOperationService.ErrorResult(FileOperationException.BadRequest("缺少源路径")));
        var paths = new List<string>(inputs.Length);
        foreach (var input in inputs)
        {
            if (!TryNormalize(input, out var normalized, out var failure)) return ([], failure);
            paths.Add(normalized);
        }
        return (paths, null);
    }

    private static IResult BadRequestMessage(string message, int statusCode = StatusCodes.Status400BadRequest) =>
        Results.Json(new MessageResponse(message), statusCode: statusCode);

    private static IResult ForbiddenMessage(string? error) =>
        Results.Json(new MessageResponse(error ?? "无权限访问该路径"), statusCode: StatusCodes.Status403Forbidden);

    public async Task<IResult> DownloadAsync(string path, HttpContext httpContext, CancellationToken ct = default)
    {
        if (!TryNormalize(path, out var normalized, out var failure)) return failure!;
        var (allowed, scopeErr) = await CheckFileAccessAsync(normalized, isWrite: false, httpContext);
        if (!allowed)
        {
            return Results.Json(new MessageResponse(scopeErr!), statusCode: StatusCodes.Status403Forbidden);
        }

        if (FileBrowserPath.IsRoot(normalized))
        {
            return Results.BadRequest(new MessageResponse("不能下载根目录"));
        }
        if (IsProtected(normalized))
        {
            return Results.BadRequest(new MessageResponse("程序数据目录禁止下载"));
        }


        if (System.IO.File.Exists(normalized))
        {
            return Results.File(normalized, "application/octet-stream", fileDownloadName: Name(normalized), enableRangeProcessing: true);
        }

        if (!Directory.Exists(normalized))
        {
            return Results.NotFound(new MessageResponse("路径不存在"));
        }

        var dirName = FileBrowserPath.IsRoot(normalized) ? "root" : Name(normalized);
        var zipFileName = $"{dirName}.zip";

        httpContext.Response.ContentType = "application/zip";
        httpContext.Response.Headers.ContentDisposition = $"attachment; filename=\"{Uri.EscapeDataString(zipFileName)}\"";

        try
        {
            await using var zipStream = new MemoryStream();
            using (var archive = new ZipArchive(zipStream, ZipArchiveMode.Create, leaveOpen: true))
            {
                ZipDirectory(normalized, archive);
            }
            zipStream.Position = 0;
            await zipStream.CopyToAsync(httpContext.Response.Body, ct);
            return Results.Empty;
        }
        catch (InvalidOperationException ex)
        {
            return Results.BadRequest(new MessageResponse(ex.Message));
        }
    }

    public async Task<IResult> DownloadAsync(string path, HttpContext httpContext, bool inline, CancellationToken ct = default)
    {
        if (!inline) return await DownloadAsync(path, httpContext, ct);
        if (!TryNormalize(path, out var normalized, out var failure)) return failure!;
        var inlineMime = ResolveInlineMimeType(normalized);
        var isVideoInline = inlineMime.StartsWith("video/", StringComparison.OrdinalIgnoreCase)
            || string.Equals(inlineMime, "application/vnd.apple.mpegurl", StringComparison.OrdinalIgnoreCase);
        httpContext.Response.Headers.CacheControl = isVideoInline
            ? "private, max-age=3600"
            : "private, max-age=60, must-revalidate";
        var (allowed, scopeErr) = await CheckFileAccessAsync(normalized, isWrite: false, httpContext);
        if (!allowed)
        {
            return Results.Json(new MessageResponse(scopeErr!), statusCode: StatusCodes.Status403Forbidden);
        }
        if (FileBrowserPath.IsRoot(normalized))
        {
            return Results.BadRequest(new MessageResponse("Cannot download root"));
        }
        if (IsProtected(normalized))
        {
            return Results.BadRequest(new MessageResponse("Protected path"));
        }
        if (System.IO.File.Exists(normalized))
        {
            var fi = new FileInfo(normalized);
            var lastModified = new DateTimeOffset(fi.LastWriteTimeUtc, TimeSpan.Zero);
            var entityTag = new Microsoft.Net.Http.Headers.EntityTagHeaderValue(
                "\"" + fi.Length.ToString("x") + "-" + fi.LastWriteTimeUtc.Ticks.ToString("x") + "\"");
            return Results.File(normalized, inlineMime, lastModified: lastModified, entityTag: entityTag, enableRangeProcessing: true);
        }
        return await DownloadAsync(path, httpContext, ct);
    }

    internal static string ResolveInlineMimeType(string normalizedPath)
    {
        var ext = Path.GetExtension(normalizedPath).ToLowerInvariant();
        return ext switch
        {
            ".png" => "image/png",
            ".jpg" or ".jpeg" => "image/jpeg",
            ".gif" => "image/gif",
            ".webp" => "image/webp",
            ".bmp" => "image/bmp",
            ".ico" => "image/x-icon",
            ".svg" => "image/svg+xml",
            ".avif" => "image/avif",
            ".heic" => "image/heic",
            ".tif" or ".tiff" => "image/tiff",
            ".pdf" => "application/pdf",
            ".mp4" => "video/mp4",
            ".m4v" => "video/x-m4v",
            ".webm" => "video/webm",
            ".mov" => "video/quicktime",
            ".avi" => "video/x-msvideo",
            ".ogv" => "video/ogg",
            ".mkv" => "video/x-matroska",
            ".m3u8" => "application/vnd.apple.mpegurl",
            ".ts" => "video/mp2t",
            ".flv" => "video/x-flv",
            ".3gp" => "video/3gpp",
            ".mp3" => "audio/mpeg",
            ".wav" => "audio/wav",
            ".ogg" => "audio/ogg",
            ".flac" => "audio/flac",
            ".m4a" => "audio/mp4",
            ".aac" => "audio/aac",
            ".opus" => "audio/opus",
            ".txt" or ".log" or ".md" or ".json" or ".xml" or ".csv" or ".html" or ".css" or ".js" or ".sh" or ".yml" or ".yaml" or ".conf" or ".ini" => "text/plain; charset=utf-8",
            _ => "application/octet-stream"
        };
    }


    internal static bool? ProbeHasSubdirs(string physicalDir)
    {
        try
        {
            using var enumerator = Directory.EnumerateDirectories(physicalDir).GetEnumerator();
            return enumerator.MoveNext();
        }
        catch
        {
            return null;
        }
    }

    private static List<FileEntryResponse> BuildEntries(string normalized, bool dirsOnly = false, CancellationToken ct = default)
    {
        var dirInfo = new DirectoryInfo(normalized);
        var entries = new List<FileEntryResponse>();
        var scanned = 0;
        IEnumerable<FileSystemInfo> source = dirsOnly
            ? dirInfo.EnumerateDirectories()
            : dirInfo.EnumerateFileSystemInfos();
        foreach (var info in source)
        {
            if ((scanned++ & 255) == 0) ct.ThrowIfCancellationRequested();
            var name = info.Name;
            var isSymlink = false;
            var isDirectory = info is DirectoryInfo;
            long size = 0;
            DateTime modified;
            try
            {
                if (info.Attributes.HasFlag(FileAttributes.ReparsePoint))
                {
                    isSymlink = true;
                    try { if (info.LinkTarget is not null) isSymlink = true; } catch { }
                }
                modified = info.LastWriteTimeUtc;
                if (!isDirectory) size = (info as FileInfo)?.Length ?? 0;
            }
            catch { modified = DateTime.UtcNow; }

            entries.Add(isDirectory
                ? new FileEntryResponse(name, Join(normalized, name), true, 0, modified, "", false, isSymlink, dirsOnly ? ProbeHasSubdirs(info.FullName) : null)
                : new FileEntryResponse(name, Join(normalized, name), false, size, modified, Path.GetExtension(name), IsTextExtension(name), isSymlink));
        }
        entries.Sort(static (a, b) =>
        {
            if (a.IsDirectory != b.IsDirectory) return a.IsDirectory ? -1 : 1;
            return StringComparer.Ordinal.Compare(a.Name, b.Name);
        });
        return entries;
    }
    private static void ZipDirectory(string rootDir, ZipArchive archive)
    {
        const int maxFiles = 2000;
        const long maxTotalBytes = 500 * 1024 * 1024;
        var fileCount = 0;
        var totalBytes = 0L;

        void AddDirectory(string currentDirPath, string relativePath)
        {
            var currentDir = new DirectoryInfo(currentDirPath);
            foreach (var subDir in currentDir.EnumerateDirectories())
            {
                if ((subDir.Attributes & FileAttributes.ReparsePoint) != 0) continue;
                var subRelative = string.IsNullOrEmpty(relativePath) ? subDir.Name : $"{relativePath}/{subDir.Name}";
                AddDirectory(subDir.FullName, subRelative);
            }

            foreach (var file in currentDir.EnumerateFiles())
            {
                if ((file.Attributes & FileAttributes.ReparsePoint) != 0) continue;
                if (++fileCount > maxFiles)
                    throw new InvalidOperationException($"文件夹内文件数量过多（超过 {maxFiles} 个），建议使用命令行打包");

                totalBytes += file.Length;
                if (totalBytes > maxTotalBytes)
                    throw new InvalidOperationException($"文件夹总大小超过安全上限（{maxTotalBytes / 1024 / 1024 / 1024}GB），建议使用系统工具传输");

                var entryName = string.IsNullOrEmpty(relativePath) ? file.Name : $"{relativePath}/{file.Name}";
                var entry = archive.CreateEntry(entryName, CompressionLevel.Fastest);
                entry.LastWriteTime = file.LastWriteTime;

                using var fs = file.Open(FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
                using var entryStream = entry.Open();
                fs.CopyTo(entryStream);
            }
        }

        AddDirectory(rootDir, "");
    }

    private bool IsProtected(string normalized)
    {
        var dataRoot = FileBrowserPath.Normalize(dataPaths.Root);
        return FileBrowserPath.IsRoot(normalized) || FileBrowserPath.IsWithin(normalized, dataRoot)
            || FileBrowserPath.IsWithin(dataRoot, normalized) || FileBrowserPath.HasReparsePoint(normalized);
    }

    public bool IsProtectedPath(string normalized) => IsProtected(normalized);

    private static string UniquePath(string dir, string fileName)
    {
        var target = Join(dir, fileName);
        if (!System.IO.File.Exists(target) && !Directory.Exists(target)) return target;
        var stem = Path.GetFileNameWithoutExtension(fileName);
        var ext = Path.GetExtension(fileName);
        for (var i = 1; i <= 999; i++)
        {
            target = Join(dir, $"{stem}({i}){ext}");
            if (!System.IO.File.Exists(target) && !Directory.Exists(target)) return target;
        }
        throw new IOException("重名文件过多，无法生成唯一文件名");
    }

    public async Task<IResult> GetPropertiesAsync(string path, HttpContext httpContext, CancellationToken ct = default)
    {
        if (!TryNormalize(path, out var normalized, out var failure)) return failure!;
        var (allowed, reason) = await CheckFileAccessAsync(normalized, isWrite: false, httpContext);
        if (!allowed) return Results.Json(new MessageResponse(reason ?? "无权限访问该路径"), statusCode: StatusCodes.Status403Forbidden);
        var isSmb = OperatingSystem.IsLinux() && mountHealth.GetSmbMountRoot(normalized) is not null;
        return FilePropertiesService.GetProperties(normalized, normalized, TargetId, string.Empty, ReadOnlyMountDetector.IsReadOnlyPath(normalized), skipDeepStats: isSmb);
    }

    public async Task<IResult> CalcDirectorySizeAsync(FileCalcSizeRequest request, HttpContext httpContext, CancellationToken ct = default)
    {
        if (!TryNormalize(request.Path, out var normalized, out var failure)) return failure!;
        var (allowed, reason) = await CheckFileAccessAsync(normalized, isWrite: false, httpContext);
        if (!allowed) return Results.Json(new MessageResponse(reason ?? "无权限访问该路径"), statusCode: StatusCodes.Status403Forbidden);
        return FilePropertiesService.CalculateDirectorySize(normalized, normalized, request.FollowSymlinks, request.SameFileSystem, ct);
    }

    public async Task<IResult> CalcChecksumAsync(FileChecksumRequest request, HttpContext httpContext, CancellationToken ct = default)
    {
        if (!TryNormalize(request.Path, out var normalized, out var failure)) return failure!;
        var (allowed, reason) = await CheckFileAccessAsync(normalized, isWrite: false, httpContext);
        if (!allowed) return Results.Json(new MessageResponse(reason ?? "无权限访问该路径"), statusCode: StatusCodes.Status403Forbidden);
        return await FilePropertiesService.CalculateChecksumAsync(normalized, normalized, request.Algorithm, ct);
    }

    public async Task<IResult> SetPermissionsAsync(FilePermissionsRequest request, HttpContext httpContext, CancellationToken ct = default)
    {
        if (!TryNormalize(request.Path, out var normalized, out var failure)) return failure!;
        var (allowed, reason) = await CheckFileAccessAsync(normalized, isWrite: true, httpContext);
        if (!allowed) return Results.Json(new MessageResponse(reason ?? "无权限修改该路径"), statusCode: StatusCodes.Status403Forbidden);
        return FilePropertiesService.SetPermissions(normalized, normalized, string.Empty, request);
    }

    public static bool TryNormalize(string input, out string path, out IResult? failure)
    {
        try { path = FileBrowserPath.Normalize(input); failure = null; return true; }
        catch (Exception ex) when (ex is ArgumentException or NotSupportedException or PathTooLongException)
        { path = ""; failure = Results.BadRequest(new MessageResponse(ex.Message)); return false; }
    }

    private static string? Parent(string normalized) => FileBrowserPath.Parent(normalized);
    private static string Name(string normalized) => FileBrowserPath.Name(normalized);
    private static string Join(string dir, string name) => FileBrowserPath.Join(dir, name);

    private static readonly HashSet<string> TextExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".txt", ".md", ".json", ".js", ".mjs", ".cjs", ".ts", ".py", ".sh", ".bash", ".zsh",
        ".yml", ".yaml", ".xml", ".html", ".htm", ".css", ".csv", ".conf", ".ini", ".toml",
        ".log", ".env", ".properties", ".cs", ".rs", ".c", ".h", ".cpp", ".hpp", ".java", ".go",
        ".sql", ".bat", ".ps1", ".vim", ".gitignore", ".dockerignore", ".editorconfig", ".csproj",
        ".sln", ".slnx", ".scss",
    };

    public static bool IsTextExtension(string name)
    {
        var ext = Path.GetExtension(name);
        if (TextExtensions.Contains(ext)) return true;
        return ext.Length == 0 && !name.StartsWith(".", StringComparison.Ordinal);
    }
}
