using System.Diagnostics;
using System.Security.Cryptography;
using LinuxWebTool.WebHost.Features.Files.Adapters;
using LinuxWebTool.WebHost.Features.Files.Routes;

namespace LinuxWebTool.WebHost.Features.Files.Services;

/// <summary>
/// 文件/目录属性、递归大小统计、流式哈希校验及 POSIX 权限修改服务。
/// 统一复用支持 container / host (/proc/1/root) / docker (&lt;pid&gt;/root) 多环境目标。
/// </summary>
internal static class FilePropertiesService
{
    public const int MaxCalcEntries = 100_000;
    public static readonly TimeSpan MaxCalcDuration = TimeSpan.FromSeconds(5);
    public const long MaxChecksumBytes = 2L * 1024 * 1024 * 1024; // 2 GiB
    public const int MaxRecursiveChmodEntries = 50_000;

    private static readonly string[] PseudoPrefixes = ["/proc", "/sys", "/dev"];

    public static IResult GetProperties(
        string virtualPath,
        string physicalPath,
        string targetId,
        string rootPrefix,
        bool isReadOnly,
        bool skipDeepStats = false)
    {
        var isDir = Directory.Exists(physicalPath);
        var isFile = !isDir && File.Exists(physicalPath);
        if (!isDir && !isFile)
        {
            // 可能是断链（目标不存在，lstat 可命中）
            if (!LinuxStatxHelper.TryStatNoFollow(physicalPath, out _))
                return Results.NotFound(new MessageResponse($"路径不存在：{virtualPath}"));
        }

        FileSystemInfo fsi = isDir ? new DirectoryInfo(physicalPath) : new FileInfo(physicalPath);
        var name = virtualPath == "/" ? "/" : Path.GetFileName(virtualPath.TrimEnd('/'));
        if (string.IsNullOrEmpty(name)) name = virtualPath;
        var parent = FileBrowserPath.Parent(virtualPath) ?? "/";
        var ext = isDir ? string.Empty : Path.GetExtension(name);
        var mime = isDir ? "inode/directory" : ContainerFileSystemAdapter.ResolveInlineMimeType(name);

        LinuxStatxHelper.StatxInfo stx = default;
        var hasStatx = !skipDeepStats && LinuxStatxHelper.TryStatNoFollow(physicalPath, out stx);
        var isSymlink = hasStatx
            ? (stx.Mode & 0xF000) == 0xA000
            : (fsi.Attributes.HasFlag(FileAttributes.ReparsePoint) || fsi.LinkTarget is not null);
        var entryType = hasStatx
            ? LinuxStatxHelper.ResolveEntryType(stx.Mode)
            : (isSymlink ? "symlink" : (isDir ? "directory" : "file"));

        string? linkTarget = null;
        string? resolvedTarget = null;
        bool? linkTargetExists = null;
        if (isSymlink)
        {
            try
            {
                linkTarget = fsi.LinkTarget;
                var resolved = fsi.ResolveLinkTarget(returnFinalTarget: true);
                if (resolved is not null)
                {
                    var rawResolved = resolved.FullName;
                    resolvedTarget = StripRootPrefix(rawResolved, rootPrefix);
                    linkTargetExists = File.Exists(rawResolved) || Directory.Exists(rawResolved);
                }
                else
                {
                    linkTargetExists = false;
                }
            }
            catch
            {
                linkTargetExists = false;
            }
        }

        string? modeSymbolic = hasStatx ? LinuxStatxHelper.FormatSymbolicMode(stx.Mode) : null;
        string? modeOctal = hasStatx ? LinuxStatxHelper.FormatOctalMode(stx.Mode) : null;
        if (modeOctal is null && OperatingSystem.IsLinux())
        {
            try
            {
                var uMode = (ushort)File.GetUnixFileMode(physicalPath);
                var typeBits = isSymlink ? (ushort)0xA000 : (isDir ? (ushort)0x4000 : (ushort)0x8000);
                modeSymbolic = LinuxStatxHelper.FormatSymbolicMode((ushort)(typeBits | uMode));
                modeOctal = LinuxStatxHelper.FormatOctalMode(uMode);
            }
            catch { /* ignore */ }
        }

        string? userName = null;
        string? groupName = null;
        if (hasStatx)
        {
            var maps = LinuxStatxHelper.LoadIdMaps(rootPrefix);
            maps.UsersById.TryGetValue(stx.Uid, out userName);
            maps.GroupsById.TryGetValue(stx.Gid, out groupName);
        }

        long sizeBytes = 0;
        DateTime modifiedUtc;
        DateTime? accessedUtc = null;
        DateTime? changedUtc = null;
        DateTime? createdUtc = null;

        if (hasStatx)
        {
            sizeBytes = isDir ? 0 : (long)stx.Size;
            modifiedUtc = stx.ModifiedUtc ?? fsi.LastWriteTimeUtc;
            accessedUtc = stx.AccessedUtc;
            changedUtc = stx.ChangedUtc;
            createdUtc = stx.CreatedUtc;
        }
        else
        {
            try
            {
                sizeBytes = isDir ? 0 : ((fsi as FileInfo)?.Length ?? 0);
                modifiedUtc = fsi.LastWriteTimeUtc;
                accessedUtc = fsi.LastAccessTimeUtc;
                createdUtc = fsi.CreationTimeUtc;
            }
            catch
            {
                modifiedUtc = DateTime.UtcNow;
            }
        }

        return Results.Ok(new FilePropertiesResponse(
            Name: name,
            Path: virtualPath,
            Parent: parent,
            EntryType: entryType,
            IsDirectory: isDir,
            IsSymlink: isSymlink,
            Extension: ext,
            MimeType: mime,
            SizeBytes: sizeBytes,
            DiskBytes: hasStatx && !isDir ? stx.DiskBytes : null,
            ModifiedUtc: modifiedUtc,
            AccessedUtc: accessedUtc,
            ChangedUtc: changedUtc,
            CreatedUtc: createdUtc,
            ModeSymbolic: modeSymbolic,
            ModeOctal: modeOctal,
            Uid: hasStatx ? stx.Uid : null,
            Gid: hasStatx ? stx.Gid : null,
            UserName: userName,
            GroupName: groupName,
            Inode: hasStatx ? stx.Inode : null,
            HardLinks: hasStatx ? stx.HardLinks : null,
            DevMajor: hasStatx ? stx.DevMajor : null,
            DevMinor: hasStatx ? stx.DevMinor : null,
            LinkTarget: linkTarget,
            ResolvedTarget: resolvedTarget,
            LinkTargetExists: linkTargetExists,
            IsReadOnly: isReadOnly,
            HasExtendedStats: hasStatx,
            Target: targetId));
    }

    public static IResult CalculateDirectorySize(
        string virtualPath,
        string physicalPath,
        bool followSymlinks,
        bool sameFileSystem,
        CancellationToken ct)
    {
        if (!Directory.Exists(physicalPath))
            return Results.BadRequest(new MessageResponse($"目标不是有效目录：{virtualPath}"));

        if (IsPseudoPath(virtualPath))
            return Results.BadRequest(new MessageResponse($"系统虚拟文件系统 ({virtualPath}) 不支持递归统计体积"));

        var sw = Stopwatch.StartNew();
        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeoutCts.CancelAfter(MaxCalcDuration);

        long totalBytes = 0;
        long diskBytes = 0;
        long fileCount = 0;
        long dirCount = 0;
        long symlinkCount = 0;
        var truncated = false;
        string? truncatedReason = null;

        var hasRootDev = LinuxStatxHelper.TryStatNoFollow(physicalPath, out var rootStx);
        var rootDev = hasRootDev ? (rootStx.DevMajor, rootStx.DevMinor) : ((uint)0, (uint)0);
        var visited = new HashSet<string>(StringComparer.Ordinal);
        var stack = new Stack<string>();
        stack.Push(physicalPath);

        try
        {
            while (stack.Count > 0)
            {
                if (timeoutCts.IsCancellationRequested)
                {
                    truncated = true;
                    truncatedReason = ct.IsCancellationRequested ? "已取消" : $"超过 {MaxCalcDuration.TotalSeconds:0}s 时间预算";
                    break;
                }
                if (fileCount + dirCount + symlinkCount >= MaxCalcEntries)
                {
                    truncated = true;
                    truncatedReason = $"超过 {MaxCalcEntries:N0} 项上限";
                    break;
                }

                var current = stack.Pop();
                if (!visited.Add(current)) continue;

                IEnumerable<string> children;
                try { children = Directory.EnumerateFileSystemEntries(current); }
                catch { continue; }

                foreach (var child in children)
                {
                    if (timeoutCts.IsCancellationRequested)
                    {
                        truncated = true;
                        truncatedReason = ct.IsCancellationRequested ? "已取消" : $"超过 {MaxCalcDuration.TotalSeconds:0}s 时间预算";
                        break;
                    }
                    if (fileCount + dirCount + symlinkCount >= MaxCalcEntries)
                    {
                        truncated = true;
                        truncatedReason = $"超过 {MaxCalcEntries:N0} 项上限";
                        break;
                    }

                    if (LinuxStatxHelper.TryStatNoFollow(child, out var stx))
                    {
                        var kind = stx.Mode & 0xF000;
                        if (kind == 0xA000)
                        {
                            symlinkCount++;
                            if (!followSymlinks) continue;
                            if (Directory.Exists(child)) stack.Push(child);
                            continue;
                        }
                        if (kind == 0x4000)
                        {
                            if (sameFileSystem && hasRootDev && (stx.DevMajor, stx.DevMinor) != rootDev) continue;
                            dirCount++;
                            stack.Push(child);
                        }
                        else if (kind == 0x8000)
                        {
                            fileCount++;
                            totalBytes += (long)stx.Size;
                            diskBytes += stx.DiskBytes;
                        }
                    }
                    else
                    {
                        try
                        {
                            var attr = File.GetAttributes(child);
                            if (attr.HasFlag(FileAttributes.ReparsePoint))
                            {
                                symlinkCount++;
                                continue;
                            }
                            if (attr.HasFlag(FileAttributes.Directory))
                            {
                                dirCount++;
                                stack.Push(child);
                            }
                            else
                            {
                                fileCount++;
                                var len = new FileInfo(child).Length;
                                totalBytes += len;
                                diskBytes += len;
                            }
                        }
                        catch { /* skip inaccessible */ }
                    }
                }
            }
        }
        catch (OperationCanceledException)
        {
            truncated = true;
            truncatedReason = ct.IsCancellationRequested ? "已取消" : $"超过 {MaxCalcDuration.TotalSeconds:0}s 时间预算";
        }

        sw.Stop();
        return Results.Ok(new FileCalcSizeResponse(
            virtualPath, totalBytes, diskBytes, fileCount, dirCount, symlinkCount,
            truncated, truncatedReason, sw.ElapsedMilliseconds));
    }

    public static async Task<IResult> CalculateChecksumAsync(
        string virtualPath,
        string physicalPath,
        string algorithm,
        CancellationToken ct)
    {
        if (!File.Exists(physicalPath))
            return Results.BadRequest(new MessageResponse($"目标不是有效文件：{virtualPath}"));

        var info = new FileInfo(physicalPath);
        if (info.Length > MaxChecksumBytes)
            return Results.BadRequest(new MessageResponse($"文件超过 {MaxChecksumBytes / 1024 / 1024 / 1024} GB 上限，请在终端中计算校验和"));

        var algo = (algorithm ?? "sha256").Trim().ToLowerInvariant();
        if (algo is not ("md5" or "sha1" or "sha256"))
            return Results.BadRequest(new MessageResponse("仅支持 md5 / sha1 / sha256 算法"));

        var sw = Stopwatch.StartNew();
        try
        {
            await using var fs = new FileStream(physicalPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, 1024 * 64, useAsync: true);
            byte[] hashBytes = algo switch
            {
                "md5" => await MD5.HashDataAsync(fs, ct),
                "sha1" => await SHA1.HashDataAsync(fs, ct),
                _ => await SHA256.HashDataAsync(fs, ct),
            };
            sw.Stop();
            return Results.Ok(new FileChecksumResponse(
                virtualPath, algo, Convert.ToHexStringLower(hashBytes), info.Length, sw.ElapsedMilliseconds));
        }
        catch (OperationCanceledException)
        {
            return Results.Json(new MessageResponse("校验和计算已取消"), statusCode: 499);
        }
        catch (UnauthorizedAccessException)
        {
            return Results.Json(new MessageResponse($"无权限读取文件：{virtualPath}"), statusCode: StatusCodes.Status403Forbidden);
        }
        catch (IOException ex)
        {
            return Results.Json(new MessageResponse($"读取文件失败：{ex.Message}"), statusCode: StatusCodes.Status500InternalServerError);
        }
    }

    public static IResult SetPermissions(
        string virtualPath,
        string physicalPath,
        string rootPrefix,
        FilePermissionsRequest request)
    {
        if (!OperatingSystem.IsLinux())
            return Results.BadRequest(new MessageResponse("仅 Linux 环境支持修改 POSIX 权限与属主"));

        if (!File.Exists(physicalPath) && !Directory.Exists(physicalPath))
            return Results.NotFound(new MessageResponse($"路径不存在：{virtualPath}"));

        uint? parsedMode = null;
        if (!string.IsNullOrWhiteSpace(request.ModeOctal))
        {
            if (!LinuxStatxHelper.TryParseOctalMode(request.ModeOctal, out var m))
                return Results.BadRequest(new MessageResponse($"无效的八进制权限值：{request.ModeOctal}（应为 0000–7777）"));
            parsedMode = m;
        }

        uint? targetUid = null;
        uint? targetGid = null;
        var maps = LinuxStatxHelper.LoadIdMaps(rootPrefix);
        if (!string.IsNullOrWhiteSpace(request.Owner))
        {
            var rawOwner = request.Owner.Trim();
            if (uint.TryParse(rawOwner, out var uidNum)) targetUid = uidNum;
            else if (maps.UsersByName.TryGetValue(rawOwner, out var mappedUid)) targetUid = mappedUid;
            else return Results.BadRequest(new MessageResponse($"未找到用户：{rawOwner}"));
        }
        if (!string.IsNullOrWhiteSpace(request.Group))
        {
            var rawGroup = request.Group.Trim();
            if (uint.TryParse(rawGroup, out var gidNum)) targetGid = gidNum;
            else if (maps.GroupsByName.TryGetValue(rawGroup, out var mappedGid)) targetGid = mappedGid;
            else return Results.BadRequest(new MessageResponse($"未找到用户组：{rawGroup}"));
        }

        if (!parsedMode.HasValue && !targetUid.HasValue && !targetGid.HasValue)
            return Results.BadRequest(new MessageResponse("未指定要修改的权限、属主或属组"));

        var updated = 0;
        var truncated = false;
        string? lastError = null;

        void ApplyOne(string p)
        {
            var isLink = LinuxStatxHelper.TryStatNoFollow(p, out var stx) && (stx.Mode & 0xF000) == 0xA000;
            var changed = false;
            if (parsedMode.HasValue && !isLink)
            {
                var (ok, err) = LinuxStatxHelper.TryChmod(p, parsedMode.Value);
                if (!ok) { lastError = $"chmod 失败 (errno={err})"; return; }
                changed = true;
            }
            if (targetUid.HasValue || targetGid.HasValue)
            {
                var (ok, err) = LinuxStatxHelper.TryLchown(p, targetUid, targetGid);
                if (!ok) { lastError = $"chown 失败 (errno={err})"; return; }
                changed = true;
            }
            if (changed) updated++;
        }

        ApplyOne(physicalPath);
        if (updated == 0 && lastError is not null)
            return Results.Json(new MessageResponse(lastError), statusCode: StatusCodes.Status403Forbidden);

        if (request.Recursive && Directory.Exists(physicalPath))
        {
            var stack = new Stack<string>();
            stack.Push(physicalPath);
            while (stack.Count > 0)
            {
                if (updated >= MaxRecursiveChmodEntries) { truncated = true; break; }
                var dir = stack.Pop();
                IEnumerable<string> children;
                try { children = Directory.EnumerateFileSystemEntries(dir); }
                catch { continue; }
                foreach (var child in children)
                {
                    if (updated >= MaxRecursiveChmodEntries) { truncated = true; break; }
                    if (LinuxStatxHelper.TryStatNoFollow(child, out var stx) && (stx.Mode & 0xF000) == 0xA000)
                    {
                        if (targetUid.HasValue || targetGid.HasValue) ApplyOne(child);
                        continue; // 不追随软链防越界
                    }
                    ApplyOne(child);
                    if (Directory.Exists(child)) stack.Push(child);
                }
            }
        }

        var hasAfter = LinuxStatxHelper.TryStatNoFollow(physicalPath, out var after);
        string? afterUser = null;
        string? afterGroup = null;
        if (hasAfter)
        {
            maps.UsersById.TryGetValue(after.Uid, out afterUser);
            maps.GroupsById.TryGetValue(after.Gid, out afterGroup);
        }
        return Results.Ok(new FilePermissionsResponse(
            Ok: true,
            Path: virtualPath,
            ModeSymbolic: hasAfter ? LinuxStatxHelper.FormatSymbolicMode(after.Mode) : null,
            ModeOctal: hasAfter ? LinuxStatxHelper.FormatOctalMode(after.Mode) : null,
            Uid: hasAfter ? after.Uid : null,
            Gid: hasAfter ? after.Gid : null,
            UserName: afterUser,
            GroupName: afterGroup,
            UpdatedCount: updated,
            Truncated: truncated,
            Message: truncated ? $"已更新 {updated:N0} 项（达到上限已截断）" : $"已更新 {updated} 项"));
    }

    private static bool IsPseudoPath(string virtualPath)
        => PseudoPrefixes.Any(p => virtualPath == p || virtualPath.StartsWith(p + "/", StringComparison.Ordinal));

    private static string StripRootPrefix(string physical, string rootPrefix)
    {
        if (string.IsNullOrEmpty(rootPrefix)) return physical;
        var normRoot = rootPrefix.TrimEnd('/');
        if (physical == normRoot) return "/";
        return physical.StartsWith(normRoot + "/", StringComparison.Ordinal) ? physical[normRoot.Length..] : physical;
    }
}
