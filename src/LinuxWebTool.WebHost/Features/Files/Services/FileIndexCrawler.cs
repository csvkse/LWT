using System.Diagnostics;

namespace LinuxWebTool.WebHost.Features.Files.Services;

internal sealed record RootValidation(
    bool Ok, bool Excluded, string? Message, string TargetKey, string ScopeKey, string TargetKind,
    string NormalizedRoot, string PhysicalRoot, int TargetPid);

internal sealed record MountPointInfo(string MountPoint, string FsType);

internal sealed record CrawlSummary(long Indexed, long Scanned, long Excluded, bool Truncated, string? Message);

internal sealed class MountTable
{
    private static readonly HashSet<string> ExcludedFs = new(StringComparer.OrdinalIgnoreCase)
    {
        "proc", "sysfs", "devtmpfs", "devpts", "cgroup", "cgroup2", "pstore", "autofs", "mqueue",
        "securityfs", "debugfs", "tracefs", "configfs", "bpf", "binfmt_misc",
        "cifs", "smbfs", "smb3", "nfs", "nfs4", "sshfs", "ceph", "glusterfs", "afs", "9p"
    };

    public bool Available { get; init; }
    public string? Error { get; init; }
    public List<MountPointInfo> Mounts { get; init; } = [];

    public static MountTable Load(string targetKind, int pid)
    {
        if (!OperatingSystem.IsLinux()) return new MountTable { Available = false, Error = "当前系统不支持挂载安全校验，已关闭索引能力" };
        var path = targetKind switch
        {
            "host" => "/proc/1/mountinfo",
            "docker" when pid > 0 => $"/proc/{pid}/mountinfo",
            _ => "/proc/self/mountinfo"
        };
        try
        {
            var list = new List<MountPointInfo>();
            foreach (var line in File.ReadLines(path))
            {
                var parts = line.Split(' ');
                if (parts.Length < 10) continue;
                var sep = Array.IndexOf(parts, "-");
                if (sep < 0 || sep + 1 >= parts.Length) continue;
                var mountPoint = Unescape(parts[4]);
                var fsType = parts[sep + 1];
                list.Add(new MountPointInfo(mountPoint, fsType));
            }
            if (list.Count == 0) return new MountTable { Available = false, Error = "未解析到挂载点信息，已关闭索引能力" };
            return new MountTable { Available = true, Mounts = list };
        }
        catch
        {
            return new MountTable { Available = false, Error = "无法读取挂载信息，已关闭搜索与索引能力" };
        }
    }

    private static string Unescape(string value) => value
        .Replace("\\040", " ").Replace("\\011", "\t").Replace("\\012", "\n").Replace("\\134", "\\");

    public static bool IsExcludedFsType(string fsType) =>
        ExcludedFs.Contains(fsType)
        || fsType.StartsWith("fuse", StringComparison.OrdinalIgnoreCase)
        || fsType.StartsWith("fuse.", StringComparison.OrdinalIgnoreCase);

    public MountPointInfo? FindContaining(string path)
    {
        MountPointInfo? best = null;
        foreach (var m in Mounts)
        {
            if (!FileSearchKeys.IsUnder(path, m.MountPoint)) continue;
            if (best is null || m.MountPoint.Length > best.MountPoint.Length) best = m;
        }
        return best;
    }

    public bool IsChildMountPoint(string path, string root) =>
        path != root && Mounts.Any(m => string.Equals(m.MountPoint, path, StringComparison.Ordinal));
}

internal sealed class FileIndexCrawler(FileSearchOptions options)
{
    private static readonly HashSet<string> TextExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".txt", ".md", ".json", ".xml", ".yaml", ".yml", ".toml", ".ini", ".conf", ".cfg", ".log", ".csv", ".tsv",
        ".html", ".htm", ".css", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".vue", ".cs", ".csproj", ".sln",
        ".go", ".rs", ".py", ".sh", ".bash", ".zsh", ".ps1", ".sql", ".env", ".properties", ".gradle", ".java",
        ".kt", ".c", ".h", ".cpp", ".hpp", ".php", ".rb", ".pl", ".lua", ".dockerfile", ".gitignore", ".diff", ".patch"
    };

    private static readonly string[] ProtectedPrefixes = ["/data/lwt/.agents"];

    public bool IsSensitiveName(string name) =>
        options.SensitiveDirectories.Any(s => string.Equals(s, name, StringComparison.OrdinalIgnoreCase));

    public bool IsNoiseName(string name) =>
        options.NoiseDirectories.Any(s => string.Equals(s, name, StringComparison.OrdinalIgnoreCase));

    public static bool IsPseudoPath(string path) =>
        path == "/proc" || path.StartsWith("/proc/", StringComparison.Ordinal)
        || path == "/sys" || path.StartsWith("/sys/", StringComparison.Ordinal)
        || path == "/dev" || path.StartsWith("/dev/", StringComparison.Ordinal)
        || path == "/run" || path.StartsWith("/run/", StringComparison.Ordinal);

    public static bool IsProtectedRoot(string root, IReadOnlyList<string> extraProtected)
    {
        if (IsPseudoPath(root)) return true;
        if (ProtectedPrefixes.Any(p => FileSearchKeys.IsUnder(root, p) || FileSearchKeys.IsUnder(p, root) && root == p)) return true;
        foreach (var p in extraProtected)
            if (string.Equals(root, p, StringComparison.Ordinal) || root.StartsWith(p + "/", StringComparison.Ordinal)) return true;
        var segments = root.Split('/', StringSplitOptions.RemoveEmptyEntries);
        return segments.Any(s => s.Equals(".ssh", StringComparison.OrdinalIgnoreCase) || s.Equals(".gnupg", StringComparison.OrdinalIgnoreCase));
    }

    private static bool IsUnderProtectedChild(string path, IReadOnlyList<string> extraProtected)
    {
        if (ProtectedPrefixes.Any(p => string.Equals(path, p, StringComparison.Ordinal) || path.StartsWith(p + "/", StringComparison.Ordinal))) return true;
        return extraProtected.Any(p => string.Equals(path, p, StringComparison.Ordinal) || path.StartsWith(p + "/", StringComparison.Ordinal));
    }

    private static string JoinVirtual(string dir, string name) => dir == "/" ? "/" + name : dir + "/" + name;

    private static bool IsTextualName(string name)
    {
        var ext = Path.GetExtension(name);
        if (string.IsNullOrEmpty(ext)) return name.StartsWith('.') && !name.Equals(".", StringComparison.Ordinal);
        return TextExtensions.Contains(ext);
    }

    internal static IEnumerable<FileSystemInfo> Enumerate(string path)
    {
        using var iterator = new DirectoryInfo(path).EnumerateFileSystemInfos("*", new EnumerationOptions
        {
            IgnoreInaccessible = true, AttributesToSkip = 0
        }).GetEnumerator();
        while (true)
        {
            try { if (!iterator.MoveNext()) break; }
            catch (IOException) { break; }
            catch (UnauthorizedAccessException) { break; }
            yield return iterator.Current;
        }
    }

    public async Task<CrawlSummary> CrawlAsync(
        RootValidation root,
        MountTable mounts,
        bool includeHidden,
        IReadOnlyList<string> extraProtected,
        Func<long, long, long, Task> onProgress,
        Func<IReadOnlyList<CrawledEntry>, Task> onBatch,
        CancellationToken ct)
    {
        long scanned = 0, indexed = 0, excluded = 0;
        var truncated = false;
        string? message = null;
        var batch = new List<CrawledEntry>(Math.Max(64, options.BatchSize));
        var sw = Stopwatch.StartNew();
        var stack = new Stack<(string Virtual, string Physical, int Depth)>();
        stack.Push((root.NormalizedRoot, root.PhysicalRoot, 0));

        async Task FlushAsync()
        {
            if (batch.Count > 0)
            {
                await onBatch(batch);
                indexed += batch.Count;
                batch.Clear();
            }
            await onProgress(indexed, scanned, excluded);
            if (options.BatchDelayMs > 0) await Task.Delay(options.BatchDelayMs, ct);
        }

        while (stack.Count > 0)
        {
            ct.ThrowIfCancellationRequested();
            if (sw.Elapsed.TotalSeconds > options.BuildMaxSeconds)
            {
                truncated = true;
                message = $"索引构建超过 {options.BuildMaxSeconds}s，已保留已完成部分";
                break;
            }
            if (scanned >= options.MaxIndexEntries)
            {
                truncated = true;
                message = $"已达到索引条目上限 {options.MaxIndexEntries}，已保留已完成部分";
                break;
            }

            var (virtualDir, physicalDir, depth) = stack.Pop();
            if (!FileIndexCoordinator.IsSafePath(root.TargetKind, root.TargetPid, virtualDir)) { excluded++; continue; }
            IEnumerable<FileSystemInfo> infos;
            try
            {
                infos = Enumerate(physicalDir);
            }
            catch
            {
                excluded++;
                continue;
            }

            foreach (var info in infos)
            {
                ct.ThrowIfCancellationRequested();
                if ((scanned & 127) == 0 && sw.Elapsed.TotalSeconds > options.BuildMaxSeconds)
                {
                    truncated = true;
                    message = $"索引构建超过 {options.BuildMaxSeconds}s，已保留已完成部分";
                    break;
                }
                scanned++;
                if (scanned > options.MaxIndexEntries)
                {
                    truncated = true;
                    message = $"已达到索引条目上限 {options.MaxIndexEntries}，已保留已完成部分";
                    break;
                }

                var name = info.Name;
                if (string.IsNullOrEmpty(name)) continue;
                if (!includeHidden && name.StartsWith('.')) { excluded++; continue; }
                if (IsSensitiveName(name)) { excluded++; continue; }
                var isDirectory = info is DirectoryInfo;
                if (isDirectory && options.SkipNoiseDirectories && IsNoiseName(name)) { excluded++; continue; }

                var isSymlink = false;
                try { isSymlink = info.LinkTarget is not null || (info.Attributes & FileAttributes.ReparsePoint) != 0; }
                catch { isSymlink = true; }

                if (isSymlink) { excluded++; continue; }
                var virtualPath = JoinVirtual(virtualDir, name);
                if (IsUnderProtectedChild(virtualPath, extraProtected)) { excluded++; continue; }
                if (!FileSearchKeys.IsUnder(virtualPath, root.NormalizedRoot)) { excluded++; continue; }

                if (isDirectory && !isSymlink)
                {
                    if (mounts.IsChildMountPoint(virtualPath, root.NormalizedRoot))
                    {
                        excluded++;
                        continue;
                    }
                    if (depth >= options.MaxDepth)
                    {
                        excluded++;
                        continue;
                    }
                    stack.Push((virtualPath, info.FullName, depth + 1));
                }

                long size = 0;
                DateTime modified;
                try
                {
                    modified = info.LastWriteTimeUtc;
                    if (!isDirectory) size = (info as FileInfo)?.Length ?? 0;
                }
                catch { modified = DateTime.MinValue; }

                batch.Add(new CrawledEntry(
                    name, virtualDir, virtualPath, isDirectory, size, modified, isSymlink,
                    isDirectory ? string.Empty : Path.GetExtension(name),
                    !isDirectory && IsTextualName(name)));
                if (batch.Count >= options.BatchSize) await FlushAsync();
            }
            if (truncated) break;
        }

        if (batch.Count > 0 || indexed == 0)
        {
            if (batch.Count > 0) { await onBatch(batch); indexed += batch.Count; batch.Clear(); }
            await onProgress(indexed, scanned, excluded);
        }
        return new CrawlSummary(indexed, scanned, excluded, truncated, message);
    }
}
