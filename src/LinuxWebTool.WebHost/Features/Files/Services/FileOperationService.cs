using System.Formats.Tar;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Text;
using LinuxWebTool.WebHost.Composition;
using LinuxWebTool.WebHost.Features.Files.Adapters;
using LinuxWebTool.WebHost.Features.Files.Routes;

namespace LinuxWebTool.WebHost.Features.Files.Services;

/// <summary>物理文件系统通用操作实现：复制、移动、链接、压缩、解压（不依赖具体目标适配器）。</summary>
public static partial class FileOperationService
{
    private const int BufferSize = 64 * 1024;
    private const int EXDEV = 18;
    private const int EROFS = 30;
    private const int EPERM = 1;
    private const int EACCES = 13;
    private const int EEXIST = 17;
    private const int ENOTSUP = 95;

    [DllImport("libc", EntryPoint = "link", SetLastError = true)]
    private static extern int LinkUnix(string oldPath, string newPath);

    [DllImport("Kernel32.dll", EntryPoint = "CreateHardLinkW", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateHardLinkWindows(string newFileName, string existingFileName, IntPtr securityAttributes);

    public static string NormalizeConflictPolicy(string? policy)
    {
        var value = (policy ?? "error").Trim().ToLowerInvariant();
        return value is "error" or "rename" or "overwrite" ? value : "error";
    }

    public static IResult OkResult(FileOperationResponse response) =>
        Results.Json(response, AppJsonSerializerContext.Default.FileOperationResponse);

    public static IResult ErrorResult(FileOperationException exception) =>
        Results.Json(
            new FileOperationResponse(false, exception.Message, [], exception.Code, exception.Conflicts),
            AppJsonSerializerContext.Default.FileOperationResponse,
            statusCode: exception.StatusCode);

    public static IResult MessageError(string message, int statusCode, string? code = null) =>
        Results.Json(
            new FileOperationResponse(false, message, [], code),
            AppJsonSerializerContext.Default.FileOperationResponse,
            statusCode: statusCode);

    public static bool IsReadOnlyFileSystemException(IOException ex) =>
        ex.HResult == EROFS
        || ex.Message.Contains("Read-only file system", StringComparison.OrdinalIgnoreCase)
        || ex.Message.Contains("EROFS", StringComparison.Ordinal);

    public static IResult MapException(Exception exception) => exception switch
    {
        FileOperationException fileException => ErrorResult(fileException),
        UnauthorizedAccessException => MessageError($"无权限访问目标路径：{exception.Message}", StatusCodes.Status403Forbidden, "forbidden"),
        IOException ioException when IsReadOnlyFileSystemException(ioException) => ReadOnlyMountDetector.ForbiddenResult(),
        IOException ioException => MessageError($"文件系统操作失败：{ioException.Message}", StatusCodes.Status409Conflict, "io_error"),
        _ => MessageError($"文件操作失败：{exception.Message}", StatusCodes.Status500InternalServerError, "internal_error")
    };

    public static string PhysicalToVirtual(string physical, string rootPrefix)
    {
        var normalized = physical.Replace('\\', '/');
        var prefix = rootPrefix.TrimEnd('/');
        if (string.Equals(normalized, prefix, StringComparison.Ordinal)) return "/";
        if (normalized.StartsWith(prefix + "/", StringComparison.Ordinal)) return normalized[prefix.Length..];
        return normalized;
    }

    public static async Task<FileOperationResponse> CopyAsync(
        IReadOnlyList<string> sourcePhysicals, string destinationDirectoryPhysical,
        string? conflictPolicy, Func<string, string> toDisplay, CancellationToken ct = default, bool ensureWritable = false)
    {
        var policy = NormalizeConflictPolicy(conflictPolicy);
        if (sourcePhysicals.Count == 0) throw FileOperationException.BadRequest("缺少源路径");
        if (!Directory.Exists(destinationDirectoryPhysical)) throw FileOperationException.NotFound($"目标目录不存在：{destinationDirectoryPhysical}");

        var targets = new List<(string Source, string Target)>();
        var conflicts = new List<string>();
        var used = new HashSet<string>(StringComparer.Ordinal);
        foreach (var source in sourcePhysicals)
        {
            if (!PathEntryExists(source)) throw FileOperationException.NotFound($"源路径不存在：{toDisplay(source)}");
            var name = Path.GetFileName(source.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar));
            if (string.IsNullOrWhiteSpace(name)) throw FileOperationException.BadRequest("源文件名无效");
            var target = Path.Combine(destinationDirectoryPhysical, name);
            if (Directory.Exists(source) && !IsSymlink(source) && IsWithin(target, source))
                throw FileOperationException.BadRequest("禁止将目录复制到自身或其子目录");
            if (policy == "error" && (PathEntryExists(target) || used.Contains(target))) { conflicts.Add(toDisplay(target)); continue; }
            if (policy == "rename") target = UniquePath(target, used);
            used.Add(target);
            targets.Add((source, target));
        }
        if (conflicts.Count > 0) throw FileOperationException.Conflict("目标路径已存在", conflicts.ToArray());

        var results = new List<FileOperationResult>();
        foreach (var (source, target) in targets)
        {
            ct.ThrowIfCancellationRequested();
            var actual = CopyItem(source, target, policy, ct, ensureWritable);
            results.Add(new FileOperationResult(toDisplay(source), toDisplay(actual), "copied"));
        }
        return new FileOperationResponse(true, $"已复制 {results.Count} 项", results);
    }

    public static async Task<FileOperationResponse> MoveAsync(
        IReadOnlyList<string> sourcePhysicals, string destinationDirectoryPhysical,
        string? conflictPolicy, Func<string, string> toDisplay, CancellationToken ct = default)
    {
        var policy = NormalizeConflictPolicy(conflictPolicy);
        if (sourcePhysicals.Count == 0) throw FileOperationException.BadRequest("缺少源路径");
        if (!Directory.Exists(destinationDirectoryPhysical)) throw FileOperationException.NotFound($"目标目录不存在：{destinationDirectoryPhysical}");

        var targets = new List<(string Source, string Target)>();
        var conflicts = new List<string>();
        var used = new HashSet<string>(StringComparer.Ordinal);
        foreach (var source in sourcePhysicals)
        {
            if (!PathEntryExists(source)) throw FileOperationException.NotFound($"源路径不存在：{toDisplay(source)}");
            var name = Path.GetFileName(source.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar));
            if (string.IsNullOrWhiteSpace(name)) throw FileOperationException.BadRequest("源文件名无效");
            var target = Path.Combine(destinationDirectoryPhysical, name);
            if (PathEquals(source, target)) throw FileOperationException.BadRequest("源路径与目标路径相同");
            if (Directory.Exists(source) && !IsSymlink(source) && IsWithin(target, source))
                throw FileOperationException.BadRequest("禁止将目录移动到自身或其子目录");
            if (policy == "error" && (PathEntryExists(target) || used.Contains(target))) { conflicts.Add(toDisplay(target)); continue; }
            if (policy == "rename") target = UniquePath(target, used);
            used.Add(target);
            targets.Add((source, target));
        }
        if (conflicts.Count > 0) throw FileOperationException.Conflict("目标路径已存在", conflicts.ToArray());

        var results = new List<FileOperationResult>();
        foreach (var (source, target) in targets)
        {
            ct.ThrowIfCancellationRequested();
            var actual = MoveItem(source, target, policy, ct);
            results.Add(new FileOperationResult(toDisplay(source), toDisplay(actual), "moved"));
        }
        return new FileOperationResponse(true, $"已移动 {results.Count} 项", results);
    }

    public static string CreateLink(string sourcePhysical, string destinationPhysical, string? linkKind, string? linkTargetText)
    {
        var kind = (linkKind ?? "symbolic").Trim().ToLowerInvariant();
        if (kind is "symbolic" or "symlink" or "soft")
        {
            if (!PathEntryExists(sourcePhysical)) throw FileOperationException.NotFound("链接目标不存在");
            if (PathEntryExists(destinationPhysical)) throw FileOperationException.Conflict("目标路径已存在", destinationPhysical);
            var parent = Path.GetDirectoryName(destinationPhysical);
            if (string.IsNullOrEmpty(parent) || !Directory.Exists(parent)) throw FileOperationException.NotFound("目标父目录不存在");
            var targetText = string.IsNullOrWhiteSpace(linkTargetText) ? sourcePhysical : linkTargetText;
            try
            {
                if (Directory.Exists(sourcePhysical)) Directory.CreateSymbolicLink(destinationPhysical, targetText);
                else File.CreateSymbolicLink(destinationPhysical, targetText);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                throw FileOperationException.BadRequest($"创建软链接失败：{ex.Message}");
            }
            return destinationPhysical;
        }

        if (kind is "hard" or "hardlink")
        {
            if (!PathEntryExists(sourcePhysical)) throw FileOperationException.NotFound("链接目标不存在");
            if (Directory.Exists(sourcePhysical) && !IsSymlink(sourcePhysical))
                throw FileOperationException.BadRequest("不能为目录创建硬链接（硬链接仅支持普通文件）");
            if (PathEntryExists(destinationPhysical)) throw FileOperationException.Conflict("目标路径已存在", destinationPhysical);
            var parent = Path.GetDirectoryName(destinationPhysical);
            if (string.IsNullOrEmpty(parent) || !Directory.Exists(parent)) throw FileOperationException.NotFound("目标父目录不存在");
            if (OperatingSystem.IsWindows())
            {
                if (!CreateHardLinkWindows(destinationPhysical, sourcePhysical, IntPtr.Zero))
                {
                    throw FileOperationException.BadRequest($"创建硬链接失败：{Marshal.GetLastPInvokeErrorMessage()}");
                }
            }
            else
            {
                if (LinkUnix(sourcePhysical, destinationPhysical) != 0)
                {
                    var errno = Marshal.GetLastPInvokeError();
                    throw new FileOperationException(MapHardLinkError(errno), StatusCodes.Status400BadRequest, "hardlink_failed");
                }
            }
            return destinationPhysical;
        }

        throw FileOperationException.BadRequest($"不支持的链接类型：{linkKind}");
    }

    public static string MapHardLinkError(int errno) => errno switch
    {
        EXDEV => "无法创建硬链接：源与目标位于不同设备/挂载点",
        EPERM or EACCES or ENOTSUP => "无法创建硬链接：当前文件系统或权限不支持硬链接（目录也不支持硬链接）",
        EEXIST => "无法创建硬链接：目标路径已存在",
        _ => $"无法创建硬链接（errno={errno}）"
    };

    public static async Task<FileOperationResponse> ExtractArchiveAsync(
        string archivePhysical, string? destinationDirectoryPhysical, bool createSubfolder,
        string? conflictPolicy, IReadOnlyCollection<string>? entryPaths, Func<string, string> toDisplay, CancellationToken ct = default)
    {
        if (!File.Exists(archivePhysical)) throw FileOperationException.NotFound("压缩包不存在");
        var format = DetectArchiveFormat(archivePhysical);
        var baseDir = string.IsNullOrWhiteSpace(destinationDirectoryPhysical)
            ? Path.GetDirectoryName(Path.GetFullPath(archivePhysical))!
            : Path.GetFullPath(destinationDirectoryPhysical);
        var destination = createSubfolder
            ? Path.Combine(baseDir, ArchivePathGuard.StripArchiveExtension(Path.GetFileName(archivePhysical)))
            : baseDir;
        // 如果压缩包名为 hello.txt.zip，去扩展名后与现有普通文件 hello.txt 同名，自动改为 hello.txt-extracted
        if (createSubfolder && File.Exists(destination))
            destination += "-extracted";
        Directory.CreateDirectory(destination);
        var destFull = Path.GetFullPath(destination);
        var policy = NormalizeConflictPolicy(conflictPolicy);
        var filters = NormalizeEntryFilters(entryPaths);
        var state = new ExtractState(destFull, policy, filters);
        if (format == "zip") await ExtractZipAsync(archivePhysical, state, ct).ConfigureAwait(false);
        else await ExtractTarAsync(archivePhysical, format == "tar.gz", state, ct).ConfigureAwait(false);
        return new FileOperationResponse(true, $"已解压 {state.Files} 个文件到 {toDisplay(destFull)}",
            [new FileOperationResult(toDisplay(archivePhysical), toDisplay(destFull), "extracted")]);
    }

    public static string ResolveDefaultArchiveVirtualPath(IReadOnlyList<string> sourceVirtuals, string format, string? destinationPath)
    {
        var normalized = ArchivePathGuard.NormalizeArchiveFormat(format);
        if (!string.IsNullOrWhiteSpace(destinationPath)) return destinationPath.Trim();
        if (sourceVirtuals.Count == 0) throw FileOperationException.BadRequest("缺少源路径");
        string directory;
        string name;
        if (sourceVirtuals.Count == 1)
        {
            var source = sourceVirtuals[0].TrimEnd('/');
            directory = FileBrowserPath.Parent(source) ?? "/";
            name = FileBrowserPath.Name(source);
        }
        else
        {
            directory = FileBrowserPath.Parent(sourceVirtuals[0].TrimEnd('/')) ?? "/";
            name = "archive";
        }
        return FileBrowserPath.Join(directory, name + ArchivePathGuard.ArchiveExtension(normalized));
    }

    public static async Task<string> CompressAsync(
        IReadOnlyList<string> sourcePhysicals, string destinationPhysical, string format,
        string? compressionLevel, bool includeSymlinks, CancellationToken ct = default)
    {
        var normalizedFormat = ArchivePathGuard.NormalizeArchiveFormat(format);
        if (sourcePhysicals.Count == 0) throw FileOperationException.BadRequest("缺少源路径");
        var destFull = Path.GetFullPath(destinationPhysical);
        foreach (var source in sourcePhysicals)
        {
            if (!PathEntryExists(source)) throw FileOperationException.NotFound($"源路径不存在：{source}");
            if (Directory.Exists(source) && !IsSymlink(source) && IsWithin(destFull, source))
                throw FileOperationException.BadRequest("输出压缩包不能位于被压缩目录内部");
            if (PathEquals(Path.GetFullPath(source), destFull))
                throw FileOperationException.BadRequest("输出压缩包不能与源文件相同");
        }
        if (PathEntryExists(destFull)) throw FileOperationException.Conflict("目标压缩包已存在", destFull);
        var parent = Path.GetDirectoryName(destFull);
        if (string.IsNullOrEmpty(parent) || !Directory.Exists(parent)) throw FileOperationException.NotFound("目标父目录不存在");
        var temp = Path.Combine(parent, "." + Path.GetFileName(destFull) + "." + Guid.NewGuid().ToString("N") + ".tmp");
        try
        {
            var level = ParseCompressionLevel(compressionLevel);
            if (normalizedFormat == "zip")
            {
                await using var fs = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None);
                using var archive = new ZipArchive(fs, ZipArchiveMode.Create, leaveOpen: false);
                var count = 0;
                foreach (var source in sourcePhysicals)
                    await AddSourceToZipAsync(source, "", archive, includeSymlinks, level, () => ++count, ct).ConfigureAwait(false);
            }
            else
            {
                await using var fs = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None);
                Stream target = fs;
                GZipStream? gz = null;
                if (normalizedFormat == "tar.gz")
                {
                    gz = new GZipStream(fs, level, leaveOpen: true);
                    target = gz;
                }
                try
                {
                    using var writer = new TarWriter(target, TarEntryFormat.Pax, leaveOpen: true);
                    foreach (var source in sourcePhysicals)
                        await AddSourceToTarAsync(source, "", writer, includeSymlinks, ct).ConfigureAwait(false);
                }
                finally
                {
                    if (gz is not null) await gz.DisposeAsync().ConfigureAwait(false);
                }
            }
            try
            {
                File.Move(temp, destFull, overwrite: false);
            }
            catch (IOException) when (PathEntryExists(destFull))
            {
                throw FileOperationException.Conflict("目标压缩包已存在", destFull);
            }
            return destFull;
        }
        catch
        {
            try { if (File.Exists(temp)) File.Delete(temp); } catch { }
            throw;
        }
    }

    public static bool IsCrossDeviceException(IOException ex) =>
        ex.HResult == EXDEV
        || ex.Message.Contains("cross-device", StringComparison.OrdinalIgnoreCase)
        || ex.Message.Contains("Invalid cross-device link", StringComparison.OrdinalIgnoreCase)
        || ex.Message.Contains("EXDEV", StringComparison.Ordinal);

    public static void MoveWithCrossDeviceFallback(string source, string destination, bool overwrite, Action<string, string, bool>? moveOp = null, CancellationToken ct = default)
    {
        moveOp ??= DefaultMoveAction;
        try
        {
            moveOp(source, destination, overwrite);
        }
        catch (IOException ex) when (IsCrossDeviceException(ex))
        {
            if (Directory.Exists(source) && !IsSymlink(source))
            {
                if (PathEntryExists(destination) && overwrite) throw FileOperationException.Conflict("目标目录已存在", destination);
                try
                {
                    CopyDirectoryNoPolicy(source, destination, ct);
                    Directory.Delete(source, recursive: true);
                }
                catch
                {
                    try { if (Directory.Exists(destination)) Directory.Delete(destination, recursive: true); } catch { }
                    throw;
                }
            }
            else
            {
                CopyFileOrLink(source, destination, overwrite);
                File.Delete(source);
            }
        }
    }

    private static void DefaultMoveAction(string source, string destination, bool overwrite)
    {
        if (Directory.Exists(source) && !IsSymlink(source))
        {
            if (PathEntryExists(destination)) throw FileOperationException.Conflict("目标路径已存在", destination);
            Directory.Move(source, destination);
        }
        else
        {
            File.Move(source, destination, overwrite);
        }
    }

    private static string CopyItem(string source, string destination, string policy, CancellationToken ct, bool ensureWritable = false)
    {
        var target = destination;
        if (PathEntryExists(target))
        {
            if (policy == "rename") target = UniquePath(target, new HashSet<string>());
            else if (policy == "overwrite")
            {
                var sourceIsDir = Directory.Exists(source) && !IsSymlink(source);
                var destIsDir = Directory.Exists(target) && !IsSymlink(target);
                if (sourceIsDir && destIsDir) { CopyDirectoryMerge(source, target, policy, ct, ensureWritable); return target; }
                if (sourceIsDir != destIsDir) throw FileOperationException.Conflict("源与目标类型不一致，无法覆盖", target);
                if (Directory.Exists(target) && !IsSymlink(target)) throw FileOperationException.Conflict("目标目录已存在", target);
                if (ensureWritable) EnsureOwnerWritable(target);
                File.Delete(target);
            }
            else throw FileOperationException.Conflict("目标路径已存在", target);
        }
        if (Directory.Exists(source) && !IsSymlink(source))
        {
            if (IsWithin(target, source)) throw FileOperationException.BadRequest("禁止将目录复制到自身或其子目录");
            CopyDirectoryNoPolicy(source, target, ct, ensureWritable);
        }
        else
        {
            CopyFileOrLink(source, target, overwrite: policy == "overwrite", ensureWritable);
        }
        return target;
    }

    private static string MoveItem(string source, string destination, string policy, CancellationToken ct)
    {
        if (PathEntryExists(destination))
        {
            if (policy == "rename") destination = UniquePath(destination, new HashSet<string>());
            else if (policy == "overwrite")
            {
                var sourceIsDir = Directory.Exists(source) && !IsSymlink(source);
                var destIsDir = Directory.Exists(destination) && !IsSymlink(destination);
                if (sourceIsDir && destIsDir)
                {
                    CopyDirectoryMerge(source, destination, policy, ct, ensureWritable: false);
                    Directory.Delete(source, recursive: true);
                    return destination;
                }
                if (sourceIsDir != destIsDir) throw FileOperationException.Conflict("源与目标类型不一致，无法覆盖", destination);
                if (destIsDir) throw FileOperationException.Conflict("目标目录已存在", destination);
                File.Delete(destination);
            }
            else throw FileOperationException.Conflict("目标路径已存在", destination);
        }
        MoveWithCrossDeviceFallback(source, destination, policy == "overwrite", null, ct);
        return destination;
    }

    private static void CopyDirectoryNoPolicy(string sourceDir, string destDir, CancellationToken ct, bool ensureWritable = false)
    {
        ct.ThrowIfCancellationRequested();
        Directory.CreateDirectory(destDir);
        foreach (var info in new DirectoryInfo(sourceDir).EnumerateFileSystemInfos())
        {
            ct.ThrowIfCancellationRequested();
            var target = Path.Combine(destDir, info.Name);
            if (IsSymlink(info.FullName))
            {
                CopyFileOrLink(info.FullName, target, overwrite: false, ensureWritable);
            }
            else if (info is DirectoryInfo)
            {
                CopyDirectoryNoPolicy(info.FullName, target, ct, ensureWritable);
            }
            else
            {
                CopyFileOrLink(info.FullName, target, overwrite: false, ensureWritable);
            }
        }
    }
}
