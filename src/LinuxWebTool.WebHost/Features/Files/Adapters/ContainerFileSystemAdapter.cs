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

/// <summary>
/// 当前容器环境文件系统适配器：
/// 直接操作当前容器（或本机）文件系统，包含 SMB 共享挂载融合、Windows 路径适配与程序数据目录自保护。
/// </summary>
public sealed class ContainerFileSystemAdapter(
    DataPaths dataPaths,
    IOperationLogger operationLogger,
    MountStateMachineService mountHealth,
    SmbDirectoryReader smbDirectoryReader,
    SmbMountStore smbMountStore,
    ISecurityPolicyEngine policyEngine) : IFileSystemTargetAdapter
{
    private const int MinReadBytes = 4096;
    private const int MaxReadBytes = 2 * 1024 * 1024;
    private const int DefaultReadBytes = MaxReadBytes;
    private const int SniffBytes = 8192;
    private const int MaxHexBytes = 16384;
    private const long MaxTextBytes = MaxReadBytes;
    public string TargetId => "container";

    private static ApiKeyEntity? GetApiKey(HttpContext ctx) => ctx.Items["CurrentApiKey"] as ApiKeyEntity;

    public async ValueTask<(bool Allowed, string? Error)> CheckFileAccessAsync(string normalizedPath, bool isWrite, HttpContext ctx)
    {
        var apiKey = GetApiKey(ctx);
        if (apiKey is null) return (true, null);

        if (!PathScopeGuard.IsAllowed(normalizedPath, apiKey.AllowedPaths, out var scopeErr))
        {
            return (false, scopeErr);
        }

        var evalCtx = new SecurityEvaluationContext(
            ApiKeyId: apiKey.Id,
            ApiKeyName: apiKey.Name,
            Domain: SecurityTargetDomain.LocalFile,
            ActionVerb: isWrite ? "Write" : "Read",
            TargetResource: "localhost",
            RawCommandOrPath: normalizedPath,
            ClientIp: ctx.GetClientIp());

        var decision = await policyEngine.EvaluateAsync(evalCtx);
        if (!decision.IsAllowed)
        {
            return (false, decision.DeniedReason ?? "安全策略拦截此文件操作");
        }

        return (true, null);
    }

    public Task<IResult> ListAsync(string path, HttpContext httpContext, CancellationToken ct = default)
        => ListAsync(path, httpContext, dirsOnly: false, ct);

    public async Task<IResult> ListAsync(string path, HttpContext httpContext, bool dirsOnly, CancellationToken ct = default)
    {
        if (!TryNormalize(path, out var normalized, out var failure)) return failure!;

        var apiKey = GetApiKey(httpContext);
        if (!string.IsNullOrWhiteSpace(apiKey?.AllowedPaths))
        {
            if (normalized == "/")
            {
                var roots = PathScopeGuard.GetAllowedRoots(apiKey.AllowedPaths);
                var rootEntries = roots.Select(r => new FileEntryResponse(
                    Name: Name(r),
                    Path: r,
                    IsDirectory: true,
                    Size: 0,
                    Modified: Directory.Exists(r) ? Directory.GetLastWriteTime(r) : DateTime.UtcNow,
                    Extension: "",
                    IsTextual: false,
                    IsSymlink: false
                )).ToList();
                return Results.Ok(new FileListResponse("/", null, "工作空间", true, rootEntries, true, TargetId));
            }

            var (allowed, failureReason) = await CheckFileAccessAsync(normalized, isWrite: false, httpContext);
            if (!allowed)
            {
                return Results.Json(new MessageResponse(failureReason ?? "无权限访问该路径"), statusCode: StatusCodes.Status403Forbidden);
            }
        }

        var smbRoot = OperatingSystem.IsLinux() ? mountHealth.GetSmbMountRoot(normalized) : null;
        if (OperatingSystem.IsLinux() && smbRoot is null)
        {
            smbRoot = (await smbMountStore.GetAllAsync()).Select(m => MountOperationCoordinator.NormalizePath(m.LocalPath))
                .Where(root => normalized == root || normalized.StartsWith(root == "/" ? "/" : root + "/", StringComparison.Ordinal))
                .OrderByDescending(root => root.Length).FirstOrDefault();
        }

        if (smbRoot is not null)
        {
            var result = await smbDirectoryReader.ReadAsync(smbRoot, normalized, httpContext.TraceIdentifier, httpContext.RequestAborted);
            if (!result.Success)
            {
                mountHealth.RequestImmediateCheck(normalized);
                return Results.Json(new MessageResponse(result.Error ?? "读取挂载目录超时"),
                    statusCode: result.Busy ? StatusCodes.Status503ServiceUnavailable : StatusCodes.Status504GatewayTimeout);
            }
            var smbEntries = result.Entries
                .Where(e => !dirsOnly || e.IsDirectory)
                .Select(e => new FileEntryResponse(
                    e.Name, Join(normalized, e.Name), e.IsDirectory, e.IsDirectory ? 0 : e.Size, e.Modified,
                    e.IsDirectory ? string.Empty : Path.GetExtension(e.Name), !e.IsDirectory && IsTextExtension(e.Name),
                    IsSymlink: false, HasSubdirs: null
                )).ToList();
            return Results.Ok(new FileListResponse(normalized, Parent(normalized), Name(normalized), normalized == "/", smbEntries, false, TargetId, ReadOnlyMountDetector.IsReadOnlyPath(normalized)));
        }

        if (OperatingSystem.IsWindows() && normalized == "/")
        {
            var roots = Directory.GetLogicalDrives().Select(d => FileBrowserPath.Normalize(d))
                .Select(r => new FileEntryResponse(r, r, true, 0, Directory.GetLastWriteTime(r), "", false, false)).ToList();
            return Results.Ok(new FileListResponse("/", null, "磁盘", true, roots, true, TargetId));
        }

        if (!Directory.Exists(normalized))
        {
            return Results.NotFound(new MessageResponse($"目录不存在：{normalized}"));
        }

        List<FileEntryResponse> entries;
        try
        {
            entries = BuildEntries(normalized, dirsOnly, ct);
        }
        catch (UnauthorizedAccessException)
        {
            mountHealth.RequestImmediateCheck(normalized);
            return Results.Json(new MessageResponse($"无权限读取该目录：{normalized}"), statusCode: StatusCodes.Status403Forbidden);
        }
        catch (IOException ex)
        {
            mountHealth.RequestImmediateCheck(normalized);
            return Results.Json(new MessageResponse($"读取目录失败：{ex.Message}"), statusCode: StatusCodes.Status500InternalServerError);
        }

        return Results.Ok(new FileListResponse(normalized, Parent(normalized), Name(normalized), normalized == "/", entries, false, TargetId, ReadOnlyMountDetector.IsReadOnlyPath(normalized)));
    }

    public async Task<IResult> ReadContentAsync(string path, HttpContext httpContext, CancellationToken ct = default)
    {
        if (!TryNormalize(path, out var normalized, out var failure)) return failure!;
        var (allowed, scopeErr) = await CheckFileAccessAsync(normalized, isWrite: false, httpContext);
        if (!allowed)
        {
            return Results.Json(new MessageResponse(scopeErr!), statusCode: StatusCodes.Status403Forbidden);
        }

        if (!System.IO.File.Exists(normalized))
        {
            return Results.NotFound(new MessageResponse($"文件不存在：{normalized}"));
        }

        var info = new System.IO.FileInfo(normalized);
        if (info.Length > MaxTextBytes)
        {
            return Results.BadRequest(new ReadFileErrorResponse($"文件超过 {MaxTextBytes / 1024 / 1024}MB，无法以文本查看，请直接用系统工具处理", true, false));
        }

        using (var fs = new System.IO.FileStream(normalized, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
        {
            var buffer = new byte[Math.Min((int)info.Length, 8192)];
            var read = await fs.ReadAsync(buffer, ct);
            if (buffer.Take(read).Contains((byte)0))
            {
                return Results.BadRequest(new ReadFileErrorResponse("二进制文件，无法以文本查看", false, true));
            }
        }

        var content = await System.IO.File.ReadAllTextAsync(normalized, Encoding.UTF8, ct);
        return Results.Ok(new FileContentResponse(normalized, info.Name, info.Length, content));
    }

    public Task<IResult> ReadContentAsync(string path, HttpContext httpContext, string mode, long offset, int maxBytes, CancellationToken ct = default)
        => ReadContentAsync(path, httpContext, mode, offset, maxBytes, "auto", ct);

    public async Task<IResult> ReadContentAsync(string path, HttpContext httpContext, string mode, long offset, int maxBytes, string encoding, CancellationToken ct = default)
    {
        if (!TryNormalize(path, out var normalized, out var failure)) return failure!;
        var (allowed, scopeErr) = await CheckFileAccessAsync(normalized, isWrite: false, httpContext);
        if (!allowed)
        {
            return Results.Json(new MessageResponse(scopeErr!), statusCode: StatusCodes.Status403Forbidden);
        }
        if (!System.IO.File.Exists(normalized))
        {
            return Results.NotFound(new MessageResponse("File not found: " + normalized));
        }
        var info = new System.IO.FileInfo(normalized);
        return await ReadChunkAsync(normalized, info.Name, normalized, info.Length, mode, offset, maxBytes, encoding, ct);
    }

    internal static async Task<IResult> ReadChunkAsync(
        string normalizedPath,
        string fileName,
        string physicalPath,
        long totalBytes,
        string mode,
        long offset,
        int maxBytes,
        string encoding,
        CancellationToken ct)
    {
        var clampedMaxBytes = Math.Clamp(maxBytes, MinReadBytes, MaxReadBytes);
        var effectiveOffset = offset < 0 ? Math.Max(0, totalBytes - clampedMaxBytes) : offset;
        if (effectiveOffset > totalBytes) effectiveOffset = totalBytes;
        var toRead = (int)Math.Min(clampedMaxBytes, Math.Max(0, totalBytes - effectiveOffset));
        var readBuffer = new byte[Math.Max(toRead, 1)];
        var readCount = 0;
        using (var fs = new System.IO.FileStream(physicalPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
        {
            fs.Seek(effectiveOffset, SeekOrigin.Begin);
            while (readCount < toRead)
            {
                var n = await fs.ReadAsync(readBuffer.AsMemory(readCount, toRead - readCount), ct);
                if (n <= 0) break;
                readCount += n;
            }
        }

        var hasUtf8Bom = readCount >= 3 && readBuffer[0] == 0xEF && readBuffer[1] == 0xBB && readBuffer[2] == 0xBF;
        var hasUtf16LeBom = readCount >= 2 && readBuffer[0] == 0xFF && readBuffer[1] == 0xFE;
        var hasUtf16BeBom = readCount >= 2 && readBuffer[0] == 0xFE && readBuffer[1] == 0xFF;
        var encKey = string.IsNullOrWhiteSpace(encoding) ? "auto" : encoding.Trim().ToLowerInvariant();
        var isAuto = encKey == "auto";
        var requestedUtf16 = encKey is "utf-16le" or "utf-16be" or "utf-16" or "unicode";

        var isBinary = false;
        if (!hasUtf16LeBom && !hasUtf16BeBom && !requestedUtf16)
        {
            var sniffLen = Math.Min(readCount, SniffBytes);
            for (var i = 0; i < sniffLen; i++)
            {
                if (readBuffer[i] == 0) { isBinary = true; break; }
            }
        }

        var useHex = string.Equals(mode, "hex", StringComparison.OrdinalIgnoreCase)
            || (string.Equals(mode, "auto", StringComparison.OrdinalIgnoreCase) && isBinary);
        if (useHex)
        {
            var hexLen = Math.Min(readCount, MaxHexBytes);
            var hexText = BuildHexDump(readBuffer, hexLen, effectiveOffset);
            var hexTruncated = effectiveOffset + hexLen < totalBytes;
            return Results.Ok(new FileContentResponse(
                normalizedPath, fileName, totalBytes, hexText,
                Truncated: hexTruncated, TotalBytes: totalBytes, Offset: effectiveOffset, IsBinary: isBinary, Mode: "hex",
                NextOffset: effectiveOffset + hexLen));
        }

        Encoding decoder;
        string resolvedName;
        int decodeStart = 0;

        if (isAuto)
        {
            if (hasUtf16LeBom)
            {
                decoder = new UnicodeEncoding(bigEndian: false, byteOrderMark: false);
                decodeStart = 2;
                resolvedName = "utf-16le";
            }
            else if (hasUtf16BeBom)
            {
                decoder = new UnicodeEncoding(bigEndian: true, byteOrderMark: false);
                decodeStart = 2;
                resolvedName = "utf-16be";
            }
            else if (IsValidUtf8(readBuffer, 0, readCount))
            {
                decoder = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: false);
                decodeStart = hasUtf8Bom ? 3 : 0;
                resolvedName = "utf-8";
            }
            else
            {
                decoder = ResolveKnownEncoding("gb18030");
                resolvedName = "gb18030";
            }
        }
        else
        {
            switch (encKey)
            {
                case "utf-8":
                case "utf8":
                    decoder = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: false);
                    decodeStart = hasUtf8Bom ? 3 : 0;
                    resolvedName = "utf-8";
                    break;
                case "utf-16le":
                case "utf16le":
                    decoder = new UnicodeEncoding(bigEndian: false, byteOrderMark: false);
                    decodeStart = hasUtf16LeBom ? 2 : 0;
                    resolvedName = "utf-16le";
                    break;
                case "utf-16be":
                case "utf16be":
                    decoder = new UnicodeEncoding(bigEndian: true, byteOrderMark: false);
                    decodeStart = hasUtf16BeBom ? 2 : 0;
                    resolvedName = "utf-16be";
                    break;
                case "utf-16":
                case "unicode":
                    decoder = new UnicodeEncoding(bigEndian: hasUtf16BeBom, byteOrderMark: false);
                    decodeStart = (hasUtf16LeBom || hasUtf16BeBom) ? 2 : 0;
                    resolvedName = hasUtf16BeBom ? "utf-16be" : "utf-16le";
                    break;
                case "gb18030":
                case "gbk":
                case "gb2312":
                case "big5":
                    decoder = ResolveKnownEncoding(encKey);
                    resolvedName = encKey;
                    break;
                default:
                    decoder = ResolveKnownEncoding(encKey);
                    resolvedName = encKey;
                    break;
            }
        }

        var truncated = effectiveOffset + readCount < totalBytes;
        var safeEnd = readCount;
        if (truncated)
        {
            if (decoder is UTF8Encoding)
            {
                safeEnd = TrimUtf8Tail(readBuffer, decodeStart, safeEnd);
            }
            else if (decoder is UnicodeEncoding)
            {
                if (((safeEnd - decodeStart) & 1) != 0) safeEnd--;
            }
            else
            {
                safeEnd = TrimReplacementTail(readBuffer, decodeStart, safeEnd, decoder);
            }
        }
        if (safeEnd < decodeStart) safeEnd = Math.Min(decodeStart, readCount);

        var text = decoder.GetString(readBuffer, decodeStart, Math.Max(0, safeEnd - decodeStart));
        var nextOffset = effectiveOffset + safeEnd;
        var isTruncated = nextOffset < totalBytes;
        return Results.Ok(new FileContentResponse(
            normalizedPath, fileName, totalBytes, text,
            Truncated: isTruncated, TotalBytes: totalBytes, Offset: effectiveOffset, IsBinary: isBinary, Mode: "text",
            Encoding: resolvedName, NextOffset: nextOffset));
    }

    private static readonly UTF8Encoding StrictUtf8 = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);

    private static Encoding ResolveKnownEncoding(string key)
    {
        try
        {
            return key switch
            {
                "gb18030" => Encoding.GetEncoding("GB18030"),
                "gbk" or "gb2312" => Encoding.GetEncoding("GBK"),
                "big5" => Encoding.GetEncoding("big5"),
                _ => Encoding.GetEncoding(key),
            };
        }
        catch
        {
            return Encoding.UTF8;
        }
    }

    private static bool IsValidUtf8(byte[] buffer, int start, int count)
    {
        if (count <= start) return true;
        var end = TrimUtf8Tail(buffer, start, count);
        if (end <= start) return true;
        try
        {
            StrictUtf8.GetCharCount(buffer, start, end - start);
            return true;
        }
        catch (DecoderFallbackException)
        {
            return false;
        }
    }

    private static int TrimUtf8Tail(byte[] buffer, int start, int end)
    {
        if (end <= start) return end;
        var i = end - 1;
        var continuations = 0;
        while (i >= start && (buffer[i] & 0xC0) == 0x80 && continuations < 3)
        {
            i--;
            continuations++;
        }
        if (i < start) return end;
        var b = buffer[i];
        var need = b < 0x80 ? 1
            : (b & 0xE0) == 0xC0 ? 2
            : (b & 0xF0) == 0xE0 ? 3
            : (b & 0xF8) == 0xF0 ? 4
            : 1;
        if (need > 1 && end - i < need) return i;
        return end;
    }

    private static int TrimReplacementTail(byte[] buffer, int start, int end, Encoding encoding)
    {
        for (var trim = 0; trim <= 3; trim++)
        {
            var len = end - start - trim;
            if (len <= 0) return start;
            var s = encoding.GetString(buffer, start, len);
            if (s.Length == 0 || s[^1] != '\uFFFD') return end - trim;
        }
        return Math.Max(start, end - 3);
    }
    private static string BuildHexDump(byte[] buffer, int count, long baseOffset)
    {
        var sb = new StringBuilder(count * 4 + 64);
        for (var row = 0; row < count; row += 16)
        {
            var lineLen = Math.Min(16, count - row);
            sb.Append((baseOffset + row).ToString("X8")).Append("  ");
            for (var i = 0; i < 16; i++)
            {
                if (i == 8) sb.Append(' ');
                if (i < lineLen) sb.Append(buffer[row + i].ToString("X2")).Append(' ');
                else sb.Append("   ");
            }
            sb.Append(" |");
            for (var i = 0; i < lineLen; i++)
            {
                var b = buffer[row + i];
                sb.Append(b >= 0x20 && b <= 0x7E ? (char)b : '.');
            }
            sb.Append("|\n");
        }
        return sb.ToString();
    }


    public async Task<IResult> WriteContentAsync(string path, string? content, HttpContext httpContext, CancellationToken ct = default)
    {
        if (!TryNormalize(path, out var normalized, out var failure)) return failure!;
        var (allowed, scopeErr) = await CheckFileAccessAsync(normalized, isWrite: true, httpContext);
        if (!allowed)
        {
            return Results.Json(new MessageResponse(scopeErr!), statusCode: StatusCodes.Status403Forbidden);
        }

        var parent = Parent(normalized);
        if (parent is not null && !Directory.Exists(parent))
        {
            return Results.BadRequest(new MessageResponse($"父目录不存在：{parent}"));
        }
        if (IsProtected(normalized))
        {
            return Results.BadRequest(new MessageResponse("程序数据目录禁止写入"));
        }

        var exists = System.IO.File.Exists(normalized);
        await System.IO.File.WriteAllTextAsync(normalized, content ?? string.Empty, Encoding.UTF8, ct);
        await operationLogger.LogAsync(exists ? "编辑文件" : "新建文件", "文件管理", Name(normalized), parent, clientIp: httpContext.GetClientIp());
        return Results.Ok(new CreateFileResponse(exists ? "已保存" : "已创建", normalized));
    }

    public async Task<IResult> MkdirAsync(string path, HttpContext httpContext, CancellationToken ct = default)
    {
        if (!TryNormalize(path, out var normalized, out var failure)) return failure!;
        var (allowed, scopeErr) = await CheckFileAccessAsync(normalized, isWrite: true, httpContext);
        if (!allowed)
        {
            return Results.Json(new MessageResponse(scopeErr!), statusCode: StatusCodes.Status403Forbidden);
        }

        if (Directory.Exists(normalized))
        {
            return Results.BadRequest(new MessageResponse("目录已存在"));
        }
        if (IsProtected(normalized))
        {
            return Results.BadRequest(new MessageResponse("程序数据目录禁止创建子目录"));
        }

        Directory.CreateDirectory(normalized);
        await operationLogger.LogAsync("新建文件夹", "文件管理", Name(normalized), Parent(normalized), clientIp: httpContext.GetClientIp());
        return Results.Ok(new CreateFileResponse("已创建", normalized));
    }

    public async Task<IResult> RenameAsync(string from, string to, HttpContext httpContext, CancellationToken ct = default)
    {
        if (!TryNormalize(from, out var fromNorm, out var failureFrom)) return failureFrom!;
        if (!TryNormalize(to, out var toNorm, out var failureTo)) return failureTo!;

        var (allowedFrom, scopeErrFrom) = await CheckFileAccessAsync(fromNorm, isWrite: true, httpContext);
        if (!allowedFrom) return Results.Json(new MessageResponse(scopeErrFrom!), statusCode: StatusCodes.Status403Forbidden);

        var (allowedTo, scopeErrTo) = await CheckFileAccessAsync(toNorm, isWrite: true, httpContext);
        if (!allowedTo) return Results.Json(new MessageResponse(scopeErrTo!), statusCode: StatusCodes.Status403Forbidden);

        if (IsProtected(fromNorm) || IsProtected(toNorm))
        {
            return Results.BadRequest(new MessageResponse("程序数据目录禁止移动或重命名"));
        }
        if (System.IO.File.Exists(toNorm) || Directory.Exists(toNorm))
        {
            return Results.BadRequest(new MessageResponse($"目标路径已存在：{toNorm}"));
        }

        if (System.IO.File.Exists(fromNorm))
        {
            System.IO.File.Move(fromNorm, toNorm);
        }
        else if (Directory.Exists(fromNorm))
        {
            Directory.Move(fromNorm, toNorm);
        }
        else
        {
            return Results.NotFound(new MessageResponse("源路径不存在"));
        }
        await operationLogger.LogAsync("重命名/移动", "文件管理", $"{Name(fromNorm)} -> {Name(toNorm)}", Parent(fromNorm), clientIp: httpContext.GetClientIp());
        return Results.Ok(new RenameFileResponse("已完成", toNorm));
    }

    public async Task<IResult> DeleteAsync(string path, bool recursive, HttpContext httpContext, CancellationToken ct = default)
    {
        if (!TryNormalize(path, out var normalized, out var failure)) return failure!;
        var (allowed, scopeErr) = await CheckFileAccessAsync(normalized, isWrite: true, httpContext);
        if (!allowed)
        {
            return Results.Json(new MessageResponse(scopeErr!), statusCode: StatusCodes.Status403Forbidden);
        }

        if (FileBrowserPath.IsRoot(normalized))
        {
            return Results.BadRequest(new MessageResponse("不能删除根目录"));
        }
        if (IsProtected(normalized))
        {
            return Results.BadRequest(new MessageResponse("程序数据目录禁止删除"));
        }

        if (System.IO.File.Exists(normalized))
        {
            System.IO.File.Delete(normalized);
        }
        else if (Directory.Exists(normalized))
        {
            if (!recursive && Directory.EnumerateFileSystemEntries(normalized).Any())
            {
                return Results.BadRequest(new DeleteFileErrorResponse("目录非空，确认后使用递归删除", true));
            }
            Directory.Delete(normalized, recursive);
        }
        else
        {
            return Results.NotFound(new MessageResponse("路径不存在"));
        }
        await operationLogger.LogAsync("删除", "文件管理", Name(normalized), Parent(normalized), success: true, clientIp: httpContext.GetClientIp());
        return Results.Ok(new MessageResponse("已删除"));
    }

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
            if (GuardReadOnly(destination)) return FileOperationService.MessageError(ReadOnlyMountDetector.ReadOnlyMountMessage, StatusCodes.Status403Forbidden, ReadOnlyMountDetector.ReadOnlyMountCode);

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
                if (GuardReadOnly(path)) return FileOperationService.MessageError(ReadOnlyMountDetector.ReadOnlyMountMessage, StatusCodes.Status403Forbidden, ReadOnlyMountDetector.ReadOnlyMountCode);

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
                return FileOperationService.MessageError(ReadOnlyMountDetector.ReadOnlyMountMessage, StatusCodes.Status403Forbidden, ReadOnlyMountDetector.ReadOnlyMountCode);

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
                return FileOperationService.MessageError(ReadOnlyMountDetector.ReadOnlyMountMessage, StatusCodes.Status403Forbidden, ReadOnlyMountDetector.ReadOnlyMountCode);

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
                return FileOperationService.MessageError(ReadOnlyMountDetector.ReadOnlyMountMessage, StatusCodes.Status403Forbidden, ReadOnlyMountDetector.ReadOnlyMountCode);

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
            return Results.File(normalized, "application/octet-stream", fileDownloadName: Name(normalized));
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
