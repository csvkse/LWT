using System.IO.Compression;
using System.Text;
using LinuxWebTool.Application.Features.Security.Policies;
using LinuxWebTool.Contracts.Features.Security.Contracts;
using LinuxWebTool.Infrastructure.Features.Logging;
using LinuxWebTool.Infrastructure.Features.Security.Adapters;
using LinuxWebTool.Infrastructure.Shared.Persistence.Entities;
using LinuxWebTool.Infrastructure.Shared.Support;
using LinuxWebTool.WebHost.Features.Files.Routes;
using LinuxWebTool.WebHost.Features.Files.Services;
using LinuxWebTool.WebHost.Shared.Routes;
using Directory = System.IO.Directory;

namespace LinuxWebTool.WebHost.Features.Files.Adapters;

public sealed partial class HostPiercingFileSystemAdapter
{
    public async Task<IResult> LinkAsync(FileLinkRequest request, HttpContext httpContext, CancellationToken ct = default)
    {
        if (!EnsurePrivileged(out var privFail)) return privFail!;
        try
        {
            if (!TryNormalize(request.SourcePath, out var source, out var sourceFailure)) return sourceFailure!;
            if (!TryNormalize(request.DestinationPath, out var destination, out var destFailure)) return destFailure!;

            var (sourceAllowed, sourceError) = await CheckFileAccessAsync(source, isWrite: false, httpContext);
            if (!sourceAllowed) return ForbiddenMessage(sourceError);
            var (destAllowed, destError) = await CheckFileAccessAsync(destination, isWrite: true, httpContext);
            if (!destAllowed) return ForbiddenMessage(destError);
            if (HostCriticalPathGuard.IsProtected(source, isDestructiveOperation: true, out var guardSource))
                return BadRequestMessage(guardSource!);
            if (HostCriticalPathGuard.IsProtected(destination, isDestructiveOperation: true, out var guardDest))
                return BadRequestMessage(guardDest!);
            if (IsHostReadOnly(destination))
                return ReadOnlyMountDetector.ForbiddenResult();

            var created = FileOperationService.CreateLink(
                HostPathResolver.ResolvePhysicalPath(source), HostPathResolver.ResolvePhysicalPath(destination), request.LinkKind, source);
            await operationLogger.LogAsync("创建宿主链接", "文件管理", $"{Name(source)} -> {Name(destination)}", Parent(destination), clientIp: httpContext.GetClientIp());
            return Results.Ok(new CreateFileResponse("已创建链接", ToVirtualPhysical(created)));
        }
        catch (Exception ex)
        {
            return FileOperationService.MapException(ex);
        }
    }

    public async Task<IResult> ExtractArchiveAsync(ArchiveExtractRequest request, HttpContext httpContext, CancellationToken ct = default)
    {
        if (!EnsurePrivileged(out var privFail)) return privFail!;
        try
        {
            if (!TryNormalize(request.ArchivePath, out var archive, out var archiveFailure)) return archiveFailure!;
            string? destinationVirtual = null;
            if (!string.IsNullOrWhiteSpace(request.DestinationDirectory))
            {
                if (!TryNormalize(request.DestinationDirectory, out var normalizedDest, out var destFailure)) return destFailure!;
                destinationVirtual = normalizedDest;
            }

            var baseVirtual = destinationVirtual ?? Parent(archive) ?? "/";
            var destVirtual = request.CreateSubfolder
                ? Join(baseVirtual, ArchivePathGuard.StripArchiveExtension(Name(archive)))
                : baseVirtual;

            var (readAllowed, readError) = await CheckFileAccessAsync(archive, isWrite: false, httpContext);
            if (!readAllowed) return ForbiddenMessage(readError);
            var (writeAllowed, writeError) = await CheckFileAccessAsync(destVirtual, isWrite: true, httpContext);
            if (!writeAllowed) return ForbiddenMessage(writeError);
            if (HostCriticalPathGuard.IsProtected(destVirtual, isDestructiveOperation: true, out var guardReason))
                return BadRequestMessage(guardReason!);
            if (IsHostReadOnly(destVirtual))
                return ReadOnlyMountDetector.ForbiddenResult();

            var archivePhysical = HostPathResolver.ResolvePhysicalPath(archive);
            var destPhysical = destinationVirtual is null ? null : HostPathResolver.ResolvePhysicalPath(destinationVirtual);
            var response = await FileOperationService.ExtractArchiveAsync(
                archivePhysical, destPhysical, request.CreateSubfolder, request.ConflictPolicy, request.EntryPaths, ToVirtualPhysical, ct);
            await operationLogger.LogAsync("解压宿主压缩包", "文件管理", Name(archive), destVirtual, clientIp: httpContext.GetClientIp());
            return FileOperationService.OkResult(response);
        }
        catch (Exception ex)
        {
            return FileOperationService.MapException(ex);
        }
    }

    public async Task<IResult> CompressAsync(ArchiveCompressRequest request, HttpContext httpContext, CancellationToken ct = default)
    {
        if (!EnsurePrivileged(out var privFail)) return privFail!;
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
            if (HostCriticalPathGuard.IsProtected(destination, isDestructiveOperation: true, out var guardReason))
                return BadRequestMessage(guardReason!);
            if (IsHostReadOnly(destination))
                return ReadOnlyMountDetector.ForbiddenResult();

            var sourcePhysicals = normalizedSources.Paths.Select(HostPathResolver.ResolvePhysicalPath).ToList();
            await FileOperationService.CompressAsync(
                sourcePhysicals, HostPathResolver.ResolvePhysicalPath(destination), request.Format, request.CompressionLevel, request.IncludeSymlinks, ct);
            await operationLogger.LogAsync("压缩宿主文件", "文件管理", Name(destination), Parent(destination), clientIp: httpContext.GetClientIp());
            return Results.Ok(new CreateFileResponse("已压缩", destination));
        }
        catch (Exception ex)
        {
            return FileOperationService.MapException(ex);
        }
    }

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
        if (!EnsurePrivileged(out var privFail)) return privFail!;
        if (!TryNormalize(path, out var normalized, out var failure)) return failure!;
        var (allowed, scopeErr) = await CheckFileAccessAsync(normalized, isWrite: false, httpContext);
        if (!allowed) return Results.Json(new MessageResponse(scopeErr!), statusCode: StatusCodes.Status403Forbidden);

        if (HostPathResolver.IsPseudoOrSpecialFileSystem(normalized))
        {
            return Results.BadRequest(new MessageResponse("宿主虚拟伪文件系统禁止打包下载"));
        }

        var physicalPath = HostPathResolver.ResolvePhysicalPath(normalized);

        if (System.IO.File.Exists(physicalPath))
        {
            return Results.File(physicalPath, "application/octet-stream", fileDownloadName: Name(normalized));
        }

        if (!Directory.Exists(physicalPath))
        {
            return Results.NotFound(new MessageResponse("宿主路径不存在"));
        }

        var dirName = FileBrowserPath.IsRoot(normalized) ? "host-root" : Name(normalized);
        var zipFileName = $"{dirName}.zip";

        httpContext.Response.ContentType = "application/zip";
        httpContext.Response.Headers.ContentDisposition = $"attachment; filename=\"{Uri.EscapeDataString(zipFileName)}\"";

        try
        {
            await using var zipStream = new MemoryStream();
            using (var archive = new ZipArchive(zipStream, ZipArchiveMode.Create, leaveOpen: true))
            {
                ZipDirectory(normalized, physicalPath, archive);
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

    private static List<FileEntryResponse> BuildEntries(string virtualDir, string physicalDir, bool dirsOnly = false)
    {
        var entries = new List<FileEntryResponse>();
        foreach (var dir in Directory.EnumerateDirectories(physicalDir).OrderBy(d => d, StringComparer.Ordinal))
        {
            var name = Path.GetFileName(dir);
            if (string.IsNullOrEmpty(name)) continue;
            var isSymlink = false;
            try
            {
                var fsi = new DirectoryInfo(dir);
                isSymlink = fsi.LinkTarget is not null || (fsi.Attributes & FileAttributes.ReparsePoint) != 0;
            }
            catch { }
            entries.Add(new FileEntryResponse(name, Join(virtualDir, name), true, 0, System.IO.File.GetLastWriteTime(dir), "", false, isSymlink, dirsOnly ? ContainerFileSystemAdapter.ProbeHasSubdirs(dir) : null));
        }
        if (dirsOnly) return entries;
        foreach (var file in Directory.EnumerateFiles(physicalDir).OrderBy(f => f, StringComparer.Ordinal))
        {
            var name = Path.GetFileName(file);
            if (string.IsNullOrEmpty(name)) continue;
            var isSymlink = false;
            long size = 0;
            try
            {
                var fsi = new FileInfo(file);
                size = fsi.Length;
                isSymlink = fsi.LinkTarget is not null || (fsi.Attributes & FileAttributes.ReparsePoint) != 0;
            }
            catch { }
            entries.Add(new FileEntryResponse(name, Join(virtualDir, name), false, size, System.IO.File.GetLastWriteTime(file), Path.GetExtension(name), ContainerFileSystemAdapter.IsTextExtension(name), isSymlink));
        }
        return entries;
    }

    private static void ZipDirectory(string virtualRoot, string physicalRoot, ZipArchive archive)
    {
        const int maxFiles = 2000;
        const long maxTotalBytes = 500 * 1024 * 1024;
        var fileCount = 0;
        var totalBytes = 0L;

        void AddDirectory(string currentVirtual, string currentPhysical, string relativePath)
        {
            // 防御伪文件系统递归进入
            if (HostPathResolver.IsPseudoOrSpecialFileSystem(currentVirtual)) return;

            var currentDir = new DirectoryInfo(currentPhysical);
            foreach (var subDir in currentDir.EnumerateDirectories())
            {
                if ((subDir.Attributes & FileAttributes.ReparsePoint) != 0) continue;
                var subVirtual = Join(currentVirtual, subDir.Name);
                if (HostPathResolver.IsPseudoOrSpecialFileSystem(subVirtual)) continue;

                var subRelative = string.IsNullOrEmpty(relativePath) ? subDir.Name : $"{relativePath}/{subDir.Name}";
                AddDirectory(subVirtual, subDir.FullName, subRelative);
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

        AddDirectory(virtualRoot, physicalRoot, "");
    }

    private static string UniqueVirtualPath(string virtualDir, string fileName)
    {
        var targetVirtual = Join(virtualDir, fileName);
        var targetPhys = HostPathResolver.ResolvePhysicalPath(targetVirtual);
        if (!System.IO.File.Exists(targetPhys) && !Directory.Exists(targetPhys)) return targetVirtual;
        var stem = Path.GetFileNameWithoutExtension(fileName);
        var ext = Path.GetExtension(fileName);
        for (var i = 1; i <= 999; i++)
        {
            targetVirtual = Join(virtualDir, $"{stem}({i}){ext}");
            targetPhys = HostPathResolver.ResolvePhysicalPath(targetVirtual);
            if (!System.IO.File.Exists(targetPhys) && !Directory.Exists(targetPhys)) return targetVirtual;
        }
        throw new IOException("重名文件过多，无法生成唯一文件名");
    }

    public async Task<IResult> GetPropertiesAsync(string path, HttpContext httpContext, CancellationToken ct = default)
    {
        if (!EnsurePrivileged(out var privFail)) return privFail!;
        if (!TryNormalize(path, out var normalized, out var failure)) return failure!;
        var (allowed, reason) = await CheckFileAccessAsync(normalized, isWrite: false, httpContext);
        if (!allowed) return Results.Json(new MessageResponse(reason ?? "无权限访问该宿主路径"), statusCode: StatusCodes.Status403Forbidden);
        var phys = HostPathResolver.ResolvePhysicalPath(normalized);
        return FilePropertiesService.GetProperties(normalized, phys, TargetId, "/proc/1/root", IsHostReadOnly(normalized));
    }

    public async Task<IResult> CalcDirectorySizeAsync(FileCalcSizeRequest request, HttpContext httpContext, CancellationToken ct = default)
    {
        if (!EnsurePrivileged(out var privFail)) return privFail!;
        if (!TryNormalize(request.Path, out var normalized, out var failure)) return failure!;
        var (allowed, reason) = await CheckFileAccessAsync(normalized, isWrite: false, httpContext);
        if (!allowed) return Results.Json(new MessageResponse(reason ?? "无权限访问该宿主路径"), statusCode: StatusCodes.Status403Forbidden);
        var phys = HostPathResolver.ResolvePhysicalPath(normalized);
        return FilePropertiesService.CalculateDirectorySize(normalized, phys, request.FollowSymlinks, request.SameFileSystem, ct);
    }

    public async Task<IResult> CalcChecksumAsync(FileChecksumRequest request, HttpContext httpContext, CancellationToken ct = default)
    {
        if (!EnsurePrivileged(out var privFail)) return privFail!;
        if (!TryNormalize(request.Path, out var normalized, out var failure)) return failure!;
        var (allowed, reason) = await CheckFileAccessAsync(normalized, isWrite: false, httpContext);
        if (!allowed) return Results.Json(new MessageResponse(reason ?? "无权限访问该宿主路径"), statusCode: StatusCodes.Status403Forbidden);
        var phys = HostPathResolver.ResolvePhysicalPath(normalized);
        return await FilePropertiesService.CalculateChecksumAsync(normalized, phys, request.Algorithm, ct);
    }

    public async Task<IResult> SetPermissionsAsync(FilePermissionsRequest request, HttpContext httpContext, CancellationToken ct = default)
    {
        if (!EnsurePrivileged(out var privFail)) return privFail!;
        if (!TryNormalize(request.Path, out var normalized, out var failure)) return failure!;
        var (allowed, reason) = await CheckFileAccessAsync(normalized, isWrite: true, httpContext);
        if (!allowed) return Results.Json(new MessageResponse(reason ?? "无权限修改该宿主路径"), statusCode: StatusCodes.Status403Forbidden);
        var phys = HostPathResolver.ResolvePhysicalPath(normalized);
        return FilePropertiesService.SetPermissions(normalized, phys, "/proc/1/root", request);
    }

    private static bool TryNormalize(string input, out string path, out IResult? failure)
    {
        try { path = HostPathResolver.NormalizePosixPath(input); failure = null; return true; }
        catch (Exception ex) when (ex is ArgumentException or NotSupportedException or PathTooLongException)
        { path = ""; failure = Results.BadRequest(new MessageResponse(ex.Message)); return false; }
    }

    private static string? Parent(string normalized)
    {
        if (normalized == "/") return null;
        var index = normalized.LastIndexOf('/');
        return index <= 0 ? "/" : normalized[..index];
    }
    private static string Name(string normalized) => FileBrowserPath.Name(normalized);
    private static string Join(string dir, string name) => FileBrowserPath.Join(dir, name);
}
