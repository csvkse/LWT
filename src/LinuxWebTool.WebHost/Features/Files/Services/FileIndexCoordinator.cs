using System.Collections.Concurrent;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using LinuxWebTool.Contracts.Features.Services.Contracts;
using LinuxWebTool.Infrastructure.Shared.Persistence.Entities;
using LinuxWebTool.Infrastructure.Shared.Support;
using LinuxWebTool.WebHost.Features.Files.Routes;
using LinuxWebTool.WebHost.Features.Files.Factories;
using LinuxWebTool.WebHost.Features.Files.Adapters;
using LinuxWebTool.WebHost.Shared.Routes;

namespace LinuxWebTool.WebHost.Features.Files.Services;

/// <summary>上下文：一次搜索/索引请求经鉴权与根目录校验后的结果。</summary>
public sealed record FileSearchContext(
    string Target,
    string TargetKey,
    string ScopeKey,
    string Root,
    string PhysicalRoot,
    int TargetPid,
    MountTable Mounts,
    IReadOnlyList<string> ExtraProtected,
    IResult? Failure);

/// <summary>
/// 文件搜索索引协调器：鉴权与根/子项复核（防软链越界、敏感挂载隔离）、按需后台单写限流构建、
/// 增量刷新（degraded/stale）、实时受限降级、结果缓存与单页游标。
/// </summary>
public sealed class FileIndexCoordinator : IDisposable
{
    private readonly FileSearchOptions _options;
    private readonly FileIndexStore _store;
    private readonly FileIndexCrawler _crawler;
    private readonly FileSystemAdapterFactory _adapters;
    private readonly IDockerEngineAdapter _docker;
    private readonly ILogger<FileIndexCoordinator> _logger;
    private readonly SemaphoreSlim _writeGate = new(1, 1);
    private readonly ConcurrentDictionary<string, BuildJob> _jobs = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, (DateTime At, FileSearchResponse Response)> _cache = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, DateTime> _refreshDue = new(StringComparer.Ordinal);
    private readonly CancellationTokenSource _shutdown = new();

    private sealed class BuildJob
    {
        public required string JobKey { get; init; }
        public required CancellationTokenSource Cts { get; init; }
        public Task? Task { get; set; }
        public bool RestartRequested { get; set; }
    }

    public FileIndexCoordinator(
        FileSearchOptions options,
        DataPaths dataPaths,
        FileSystemAdapterFactory adapters,
        IDockerEngineAdapter docker,
        ILogger<FileIndexCoordinator> logger)
    {
        _options = options;
        _store = new FileIndexStore(options, dataPaths);
        _crawler = new FileIndexCrawler(options);
        _adapters = adapters;
        _docker = docker;
        _logger = logger;
    }

    public FileSearchOptions Options => _options;

    // ---------- 路径/目标解析与安全复核 ----------

    private static string NormalizeVirtual(string? raw, string targetKind)
    {
        if (string.IsNullOrWhiteSpace(raw)) return "/";
        var value = raw.Trim();
        return targetKind == "host" ? HostPathResolver.NormalizePosixPath(value) : FileBrowserPath.Normalize(value);
    }

    /// <summary>
    /// 校验目标、根路径、API Key 作用域与安全策略、以及挂载/敏感目录/软链物理越界。
    /// 无法安全支持的目标（非 Linux、无挂载信息、伪文件系统、特权缺失、容器未运行等）一律拒绝。
    /// </summary>
    public async Task<FileSearchContext> ResolveContextAsync(string? target, string? path, HttpContext ctx, bool allowRoot, CancellationToken ct)
    {
        var rawTarget = string.IsNullOrWhiteSpace(target) ? "container" : target.Trim();
        var kind = FileSearchKeys.TargetKind(rawTarget);
        var targetKey = kind switch
        {
            "host" => "host",
            "docker" => "docker:" + FileSearchKeys.ContainerId(rawTarget).ToLowerInvariant(),
            _ => "container",
        };
        var scopeKey = FileSearchKeys.ScopeKey(ctx);
        IResult Fail(int status, string message) => Results.Json(new MessageResponse(message), statusCode: status);

        if (kind == "host" && !HostPathResolver.CanPierceHost())
            return Invalid(Fail(403, "当前环境非特权容器，不支持宿主搜索与索引"));
        if (kind == "docker" && string.IsNullOrWhiteSpace(FileSearchKeys.ContainerId(rawTarget)))
            return Invalid(Fail(400, "缺少目标 Docker 容器 ID"));

        if (!OperatingSystem.IsLinux())
            return Invalid(Fail(400, "当前系统不支持安全的文件搜索索引"));

        string normalized;
        try { normalized = NormalizeVirtual(path, kind); }
        catch (Exception ex) when (ex is ArgumentException or NotSupportedException or PathTooLongException)
        {
            return Invalid(Fail(400, ex.Message));
        }
        if (normalized != "/" && !string.IsNullOrEmpty(Path.GetFileName(normalized)) && Path.GetExtension(normalized).Length > 0 && File.Exists(normalized) && kind == "container")
            normalized = FileBrowserPath.Parent(normalized) ?? "/";

        if (normalized == "/" && !allowRoot)
            return Invalid(Fail(403, "根目录搜索/索引需要显式授权 allowRoot=true"));

        // 鉴权：API Key 允许路径 + 安全策略引擎
        var adapter = _adapters.GetAdapter(rawTarget);
        ctx.Items["FilesTarget"] = rawTarget;
        var (allowed, authError) = await adapter.CheckFileAccessAsync(normalized, isWrite: false, ctx);
        if (!allowed)
            return Invalid(Fail(403, authError ?? "无权限访问该路径"));

        // 额外保护路径：数据目录内敏感文件（如 env/、admin.json 所在数据目录保持可索引性之下的敏感目录）
        var extraProtected = BuildExtraProtected();

        int pid = kind switch { "host" => 1, "docker" => 0, _ => Environment.ProcessId };
        if (kind == "docker")
        {
            var containerId = FileSearchKeys.ContainerId(rawTarget);
            var inspect = await _docker.InspectContainerAsync(containerId, ct);
            if (inspect is null) return Invalid(Fail(404, $"容器 [{containerId}] 不存在"));
            if (!inspect.Running || inspect.Pid <= 0 || !Directory.Exists($"/proc/{inspect.Pid}/root"))
                return Invalid(Fail(409, "目标容器未运行或不支持 /proc/<pid>/root 直通搜索"));
            pid = inspect.Pid;
        }

        var mounts = MountTable.Load(kind, pid);
        if (!mounts.Available)
            return Invalid(Fail(503, mounts.Error ?? "无法读取挂载信息，已关闭搜索与索引能力"));

        string physical;
        try
        {
            physical = kind switch
            {
                "host" => HostPathResolver.ResolvePhysicalPath(normalized),
                "docker" => $"/proc/{pid}/root{(normalized == "/" ? "" : normalized)}",
                _ => normalized,
            };
        }
        catch
        {
            return Invalid(Fail(400, "无法解析目标路径"));
        }

        if (FileIndexCrawler.IsPseudoPath(normalized))
            return Invalid(Fail(403, "伪文件系统 /proc /sys /dev /run 不支持搜索与索引"));
        if (FileIndexCrawler.IsProtectedRoot(normalized, extraProtected))
            return Invalid(Fail(403, "该目录受保护（敏感目录或系统受保护路径），禁止索引"));

        var containing = mounts.FindContaining(normalized);
        if (containing is null || MountTable.IsExcludedFsType(containing.FsType))
            return Invalid(Fail(403, $"目标挂载文件系统（{containing?.FsType ?? "未知"}）不支持安全索引"));

        // 根必须为目录；解析物理真实路径并防止软链接逃逸
        string physicalReal;
        try
        {
            if (!Directory.Exists(physical))
            {
                // 虚拟路径下的文件：取父目录
                var parentVirtual = FileBrowserPath.Parent(normalized);
                if (parentVirtual is null) return Invalid(Fail(404, $"目录不存在：{normalized}"));
                normalized = parentVirtual;
                physical = kind switch
                {
                    "host" => HostPathResolver.ResolvePhysicalPath(normalized),
                    "docker" => $"/proc/{pid}/root{(normalized == "/" ? "" : normalized)}",
                    _ => normalized,
                };
                if (!Directory.Exists(physical)) return Invalid(Fail(404, $"目录不存在：{normalized}"));
            }
            physicalReal = ResolveRealPath(physical);
        }
        catch (UnauthorizedAccessException)
        {
            return Invalid(Fail(403, "无权限访问该目录"));
        }
        catch (IOException ex)
        {
            return Invalid(Fail(400, $"无法安全解析目录：{ex.Message}"));
        }

        if (!IsPhysicalWithinRoot(physicalReal, kind, pid, normalized))
            return Invalid(Fail(403, "目录经软链接解析后越过预期根边界，已拒绝"));

        // 敏感挂载隔离：根不可是敏感目录，且若根自身位于另一受限挂载也应不接受
        if (IsSensitivePath(normalized, physicalReal, extraProtected))
            return Invalid(Fail(403, "敏感目录或受保护挂载不支持搜索与索引"));

        var c = new FileSearchContext(rawTarget, targetKey, scopeKey, normalized, physicalReal, pid, mounts, extraProtected, null);
        return c;
    }

    private FileSearchContext Invalid(IResult failure) =>
        new("", "", "", "", "", 0, new MountTable(), [], failure);

    private IReadOnlyList<string> BuildExtraProtected()
    {
        var list = new List<string>();
        // 数据目录本身不应被整库索引（存放 admin.json / 数据库等凭据）；但子目录允许由用户显式授权遍历
        return list;
    }

    private static bool IsPhysicalWithinRoot(string physicalReal, string kind, int pid, string virtualRoot)
    {
        if (string.IsNullOrEmpty(physicalReal)) return false;
        string expectedBase = kind switch
        {
            "host" => ResolveRealSafe("/proc/1/root"),
            "docker" => ResolveRealSafe($"/proc/{pid}/root"),
            _ => "/",
        };
        if (!FileSearchKeys.IsUnder(physicalReal, expectedBase)) return false;
        if (virtualRoot == "/")
        {
            return kind switch
            {
                "host" => physicalReal == expectedBase || physicalReal == "/",
                "docker" => physicalReal == expectedBase,
                _ => physicalReal == "/",
            };
        }
        // 物理真实路径需与期望虚拟路径拼接的物理前缀一致（防止根内软链接逃逸）
        var expectedPhysical = kind switch
        {
            "host" => ResolveRealPrefix(expectedBase, virtualRoot),
            "docker" => expectedBase + virtualRoot,
            _ => virtualRoot,
        };
        return physicalReal == expectedPhysical;
    }

    private static string ResolveRealSafe(string path)
    {
        try { return ResolveRealPath(path); } catch { return path; }
    }

    private static string ResolveRealPrefix(string baseReal, string virtualRoot)
    {
        var combined = baseReal == "/" ? virtualRoot : baseReal + virtualRoot;
        // 若中间段不存在，仍以组合路径为期望；已存在路径必须解析后等于组合（或指向内部）
        try { return ResolveRealPath(combined); } catch { return combined; }
    }

    /// <summary>逐段解析符号链接，得到真实物理路径（Linux realpath 语义）。</summary>
    private static string ResolveRealPath(string path)
    {
        if (!OperatingSystem.IsLinux()) return Path.GetFullPath(path);
        var parts = path.Split('/', StringSplitOptions.RemoveEmptyEntries);
        var current = "/";
        int hops = 0;
        var queue = new Queue<string>(parts);
        while (queue.Count > 0)
        {
            var seg = queue.Dequeue();
            if (seg == ".") continue;
            if (seg == "..") { current = FileBrowserPath.Parent(current) ?? "/"; continue; }
            var next = current == "/" ? "/" + seg : current + "/" + seg;
            FileSystemInfo info = Directory.Exists(next) ? new DirectoryInfo(next) : new FileInfo(next);
            string? link = null;
            try { link = info.LinkTarget; } catch { }
            if (link is not null)
            {
                if (++hops > 40) throw new IOException("符号链接层级过深");
                var target = link.StartsWith('/') ? link : (current == "/" ? "/" + link : current + "/" + link);
                var rest = queue.ToArray();
                queue.Clear();
                foreach (var s in target.Split('/', StringSplitOptions.RemoveEmptyEntries).Concat(rest)) queue.Enqueue(s);
                current = "/";
                continue;
            }
            current = next;
        }
        return current;
    }

    private bool IsSensitivePath(string virtualPath, string physicalReal, IReadOnlyList<string> extraProtected)
    {
        var segments = virtualPath.Split('/', StringSplitOptions.RemoveEmptyEntries);
        if (segments.Any(s => _crawler.IsSensitiveName(s))) return true;
        if (extraProtected.Any(p => FileSearchKeys.IsUnder(virtualPath, p) || FileSearchKeys.IsUnder(p, virtualPath))) return true;
        return false;
    }

    /// <summary>子项复核：确认结果项仍在索引根内、非敏感目录、且物理真实路径未越界。</summary>
    private bool VerifyEntrySafe(string indexPath, FileIndexStateRow state)
    {
        if (!FileSearchKeys.IsUnder(indexPath, state.RootPath)) return false;
        var segments = indexPath.Split('/', StringSplitOptions.RemoveEmptyEntries);
        if (segments.Any(s => _crawler.IsSensitiveName(s))) return false;
        if (FileIndexCrawler.IsPseudoPath(indexPath)) return false;
        if (state.TargetKind == "container" || state.TargetKind == "host" || state.TargetKind == "docker")
        {
            // 针对根下直接项的物理复核（反软链越界），仅在存在时检查
            try
            {
                var physical = state.TargetKind switch
                {
                    "host" => HostPathResolver.ResolvePhysicalPath(indexPath),
                    "docker" => $"/proc/{state.TargetPid}/root{(indexPath == "/" ? "" : indexPath)}",
                    _ => indexPath,
                };
                if (!Directory.Exists(physical) && !File.Exists(physical)) return true;
                var info = Directory.Exists(physical) ? (FileSystemInfo)new DirectoryInfo(physical) : new FileInfo(physical);
                if (info.LinkTarget is not null)
                {
                    var real = ResolveRealPath(physical);
                    var rootReal = state.PhysicalRoot;
                    if (!FileSearchKeys.IsUnder(real, rootReal) && !state.RootPath.Contains("/", 1))
                        return FileSearchKeys.IsUnder(real, rootReal);
                    return FileSearchKeys.IsUnder(real, rootReal);
                }
                if (!state.RootPath.Contains("/", 1))
                {
                    var real = ResolveRealPath(physical);
                    return FileSearchKeys.IsUnder(real, state.PhysicalRoot);
                }
                return true;
            }
            catch { return false; }
        }
        return true;
    }

    // ---------- 索引状态与映射 ----------

    private FileSearchIndexInfo ToInfo(FileIndexStateRow? row, string coverage = "complete")
    {
        if (row is null)
            return new FileSearchIndexInfo("idle", 0, null, 0, "none", null, 0, 0, null, _options.EnableFts5 && _store.FtsAvailable);
        int? progress = null;
        if (row.State == "building" && row.ScannedEntries > 0)
            progress = (int)Math.Clamp(row.IndexedEntries * 100 / Math.Max(1, row.ScannedEntries), 0, 99);
        var state = row.State switch
        {
            "ready" => "ready",
            "building" => "building",
            "stale" => "stale",
            "excluded" => "excluded",
            "error" => "error",
            _ => "idle",
        };
        var cov = state == "ready" ? coverage : state == "building" ? "partial" : state == "stale" ? "stale" : "live";
        return new FileSearchIndexInfo(state, row.ActiveGeneration > 0 ? row.ActiveGeneration : row.BuildingGeneration,
            row.BuiltAtUtc, row.IndexedEntries, cov, row.LastError, row.ScannedEntries, row.ExcludedEntries, progress, row.FtsEnabled);
    }

    private static string Fingerprint(FileSearchContext c) =>
        $"{c.TargetKey}|{c.PhysicalRoot}|{c.TargetPid}|{c.Mounts.Mounts.Count}";

    private FileIndexStateRow NewState(FileSearchContext c, bool includeHidden, string state, long active, long building, bool fts) => new(
        c.TargetKey, c.ScopeKey, c.Root, c.PhysicalRoot, FileSearchKeys.TargetKind(c.Target),
        c.TargetPid, Fingerprint(c), state, active, building, 0, 0, 0, null, null, includeHidden, fts);

    // ---------- 公开 API：State / Ensure / Search / Delete ----------

    public async Task<IResult> StatusAsync(HttpContext ctx, string? target, string? path, CancellationToken ct)
    {
        var c = await ResolveContextAsync(target, path, ctx, allowRoot: true, ct);
        if (c.Failure is not null) return c.Failure;
        var row = _store.GetState(c.TargetKey, c.ScopeKey, c.Root);
        row ??= await DetectStaleOrRefreshAsync(c, null, ct);
        var info = ToInfo(row);
        var resp = new FileIndexStatusResponse(c.Target, c.Root, info);
        return Results.Json(resp, AppJsonSerializerContext.Default.FileIndexStatusResponse);
    }

    public async Task<IResult> EnsureAsync(HttpContext ctx, FileIndexEnsureRequest request, CancellationToken ct)
    {
        if (!request.AllowRoot && NormalizeVirtualSafe(request.Path, request.Target) == "/")
            return Results.Json(new MessageResponse("根目录索引需要显式授权 allowRoot=true"), statusCode: StatusCodes.Status403Forbidden);

        var c = await ResolveContextAsync(request.Target, request.Path, ctx, allowRoot: request.AllowRoot, ct);
        if (c.Failure is not null) return c.Failure;

        var existing = _store.GetState(c.TargetKey, c.ScopeKey, c.Root);
        if (existing is not null && existing.State == "ready" && !request.Force && existing.IncludeHidden == request.IncludeHidden)
        {
            var resp = new FileIndexEnsureResponse(c.Target, c.Root, existing.State, existing.ActiveGeneration, existing.IndexedEntries, "索引已就绪", false);
            return Results.Json(resp, AppJsonSerializerContext.Default.FileIndexEnsureResponse);
        }

        var jobKey = FileSearchKeys.JobKey(c.TargetKey, c.ScopeKey, c.Root);
        var accepted = RequestBuild(c, request.IncludeHidden, force: true, refresh: false);
        var msg = accepted ? "已开始后台建立索引" : "索引任务正在运行";
        if (!accepted && existing is not null)
            msg = existing.State == "building" ? "索引正在构建中" : msg;
        var row = _store.GetState(c.TargetKey, c.ScopeKey, c.Root);
        var resp2 = new FileIndexEnsureResponse(c.Target, c.Root, row?.State ?? "building",
            row?.BuildingGeneration ?? row?.ActiveGeneration ?? 0, row?.IndexedEntries ?? 0, msg, accepted);
        return Results.Json(resp2, AppJsonSerializerContext.Default.FileIndexEnsureResponse);
    }

    public async Task<IResult> DeleteAsync(HttpContext ctx, string? target, string? path, CancellationToken ct)
    {
        var c = await ResolveContextAsync(target, path, ctx, allowRoot: true, ct);
        if (c.Failure is not null) return c.Failure;
        var jobKey = FileSearchKeys.JobKey(c.TargetKey, c.ScopeKey, c.Root);
        if (_jobs.TryRemove(jobKey, out var job))
        {
            try { job.Cts.Cancel(); } catch { }
        }
        await _writeGate.WaitAsync(ct);
        try { _store.DeleteAll(c.TargetKey, c.ScopeKey, c.Root); }
        finally { _writeGate.Release(); }
        _refreshDue.TryRemove(jobKey, out _);
        foreach (var k in _cache.Keys.Where(k => k.StartsWith(c.TargetKey + "|" + c.ScopeKey + "|" + c.Root + "|", StringComparison.Ordinal)).ToArray())
            _cache.TryRemove(k, out _);
        return Results.Json(new MessageResponse("已清除该目录索引"));
    }

    private static string NormalizeVirtualSafe(string? path, string? target)
    {
        try { return NormalizeVirtual(path, FileSearchKeys.TargetKind(target)); } catch { return "/"; }
    }

    /// <summary>按需触发受控后台构建：单写者（_writeGate），每目标最多一个在途任务，新请求合并/重启。</summary>
    public bool RequestBuild(FileSearchContext c, bool includeHidden, bool force, bool refresh)
    {
        var jobKey = FileSearchKeys.JobKey(c.TargetKey, c.ScopeKey, c.Root);
        if (_jobs.TryGetValue(jobKey, out var running))
        {
            lock (running)
            {
                if (running.Task is not null && !running.Task.IsCompleted)
                {
                    running.RestartRequested = true;
                    return false;
                }
            }
            _jobs.TryRemove(jobKey, out _);
        }
        var cts = CancellationTokenSource.CreateLinkedTokenSource(_shutdown.Token);
        var build = new BuildJob { JobKey = jobKey, Cts = cts };
        if (!_jobs.TryAdd(jobKey, build))
        {
            cts.Dispose();
            return false;
        }
        // 同步写入 building 状态，保证前端立刻可见
        var prev = _store.GetState(c.TargetKey, c.ScopeKey, c.Root);
        var fts = _options.EnableFts5 && _store.FtsAvailable;
        var buildingGen = Math.Max(1, (prev?.BuildingGeneration ?? 0) + 1);
        var stateRow = NewState(c, includeHidden, "building", prev?.ActiveGeneration ?? 0, buildingGen, fts);
        stateRow = stateRow with
        {
            IndexedEntries = prev?.IndexedEntries ?? 0,
            ScannedEntries = prev?.ScannedEntries ?? 0,
            ExcludedEntries = prev?.ExcludedEntries ?? 0,
            BuiltAtUtc = prev?.BuiltAtUtc,
        };
        _store.UpsertState(stateRow);
        build.Task = Task.Run(() => RunBuildAsync(c, build, includeHidden, force, refresh));
        return true;
    }

    private async Task RunBuildAsync(FileSearchContext c, BuildJob job, bool includeHidden, bool force, bool refresh)
    {
        var ct = job.Cts.Token;
        var jobKey = job.JobKey;
        try
        {
            if (FileIndexCrawler.IsProtectedRoot(c.Root, c.ExtraProtected))
            {
                await _writeGate.WaitAsync(ct);
                try
                {
                    var prev = _store.GetState(c.TargetKey, c.ScopeKey, c.Root);
                    var excluded = NewState(c, includeHidden, "excluded", prev?.ActiveGeneration ?? 0, prev?.BuildingGeneration ?? 0, false);
                    excluded = excluded with { LastError = "该目录不支持索引" };
                    _store.UpsertState(excluded);
                }
                finally { _writeGate.Release(); }
                return;
            }

            await _writeGate.WaitAsync(ct);
            try
            {
                var prev = _store.GetState(c.TargetKey, c.ScopeKey, c.Root);
                var fts = _options.EnableFts5 && _store.FtsAvailable;
                var generation = Math.Max(1, (prev?.BuildingGeneration ?? 0) > (prev?.ActiveGeneration ?? 0) ? (prev!.BuildingGeneration + 1) : ((prev?.ActiveGeneration ?? 0) + 1));
                var stateRow = NewState(c, includeHidden, "building", prev?.ActiveGeneration ?? 0, generation, fts);

                // 磁盘空间预算：按已有库大小预留，不足时暂停/拒绝重建
                var dbInfo = new FileInfo(_store.DatabasePath);
                var needed = Math.Max(_options.MinFreeBytes, dbInfo.Exists ? dbInfo.Length * 2 : _options.MinFreeBytes);
                if (!HasFreeSpace(Path.GetDirectoryName(_store.DatabasePath)!, needed))
                {
                    stateRow = stateRow with { State = (prev?.ActiveGeneration ?? 0) > 0 ? "stale" : "error", LastError = "磁盘空间不足，已暂停索引重建" };
                    _store.UpsertState(stateRow);
                    return;
                }

                _store.UpsertState(stateRow);
                var summary = await _crawler.CrawlAsync(
                    new RootValidation(true, false, null, c.TargetKey, c.ScopeKey, FileSearchKeys.TargetKind(c.Target), c.Root, c.PhysicalRoot, c.TargetPid),
                    c.Mounts, includeHidden, c.ExtraProtected,
                    async (indexed, scanned, excludedCount) =>
                    {
                        var cur = stateRow with { IndexedEntries = indexed, ScannedEntries = scanned, ExcludedEntries = excludedCount };
                        _store.UpsertState(cur);
                    },
                    async batch =>
                    {
                        _store.InsertBatch(stateRow, batch, generation);
                    },
                    ct);

                _store.DeleteGenerationsExcept(c.TargetKey, c.ScopeKey, c.Root, generation);
                var latest = _store.GetState(c.TargetKey, c.ScopeKey, c.Root);
                var finalState = summary.Truncated ? "stale" : "ready";
                var done = stateRow with
                {
                    State = finalState,
                    ActiveGeneration = generation,
                    BuildingGeneration = generation,
                    IndexedEntries = summary.Indexed,
                    ScannedEntries = summary.Scanned,
                    ExcludedEntries = summary.Excluded,
                    BuiltAtUtc = DateTime.UtcNow,
                    LastError = summary.Message,
                };
                _store.UpsertState(done);
                // 失效缓存
                foreach (var k in _cache.Keys.Where(k => k.StartsWith(c.TargetKey + "|" + c.ScopeKey + "|" + c.Root + "|", StringComparison.Ordinal)).ToArray())
                    _cache.TryRemove(k, out _);
            }
            finally { _writeGate.Release(); }
        }
        catch (OperationCanceledException)
        {
            try
            {
                var prev = _store.GetState(c.TargetKey, c.ScopeKey, c.Root);
                if (prev is not null && prev.State == "building")
                    _store.UpsertState(prev with { State = prev.ActiveGeneration > 0 ? "stale" : "idle", BuildingGeneration = prev.ActiveGeneration });
            }
            catch { }
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "文件索引构建失败：{Root}", c.Root);
            try
            {
                var prev = _store.GetState(c.TargetKey, c.ScopeKey, c.Root);
                var failed = NewState(c, includeHidden, (prev?.ActiveGeneration ?? 0) > 0 ? "stale" : "error", prev?.ActiveGeneration ?? 0, prev?.BuildingGeneration ?? 0, false);
                failed = failed with { LastError = "索引构建失败：" + ex.Message };
                _store.UpsertState(failed);
            }
            catch { }
        }
        finally
        {
            lock (job)
            {
                bool restart = job.RestartRequested;
                job.RestartRequested = false;
                if (!restart) _jobs.TryRemove(new KeyValuePair<string, BuildJob>(jobKey, job));
            }
            try { job.Cts.Dispose(); } catch { }
        }
    }

    private static bool HasFreeSpace(string path, long requiredBytes)
    {
        try
        {
            if (!OperatingSystem.IsLinux()) return true;
            var drive = new DriveInfo(path);
            return drive.AvailableFreeSpace >= requiredBytes;
        }
        catch { return true; }
    }

    /// <summary>检测索引新鲜度；必要时按防抖触发增量刷新，并返回当前可用状态行。</summary>
    private async Task<FileIndexStateRow?> DetectStaleOrRefreshAsync(FileSearchContext c, FileIndexStateRow? row, CancellationToken ct)
    {
        var jobKey = FileSearchKeys.JobKey(c.TargetKey, c.ScopeKey, c.Root);
        if (row is null) return null;
        if (row.TargetPid != c.TargetPid || row.Fingerprint != Fingerprint(c) || !Directory.Exists(c.PhysicalRoot))
        {
            if (row.PhysicalRoot != c.PhysicalRoot || !Directory.Exists(c.PhysicalRoot))
            {
                var stale = row with { State = "stale", LastError = "根目录状态已变更，正在刷新" };
                _store.UpsertState(stale);
                ScheduleRefresh(jobKey, c, row.IncludeHidden);
                return stale;
            }
        }
        // 根目录 mtime 变化 → 标记 stale 并防抖增量刷新
        try
        {
            var rootMtime = Directory.GetLastWriteTimeUtc(c.PhysicalRoot);
            var mtimePath = Path.Combine(Path.GetDirectoryName(_store.DatabasePath)!, "file-search-" + Hash(jobKey)[..12] + ".mtime");
            if (row.State == "ready")
            {
                if (File.Exists(mtimePath) && DateTime.TryParse(File.ReadAllText(mtimePath), out var last) && last != rootMtime)
                {
                    var stale = row with { State = "stale", LastError = "目录有变更，正在增量刷新" };
                    _store.UpsertState(stale);
                    ScheduleRefresh(jobKey, c, row.IncludeHidden);
                    return stale;
                }
                if (!File.Exists(mtimePath)) File.WriteAllText(mtimePath, rootMtime.ToString("O"));
            }
            else if (row.State == "building" && rootMtime > DateTime.MinValue)
            {
                try { File.WriteAllText(mtimePath, rootMtime.ToString("O")); } catch { }
            }
        }
        catch { }
        await Task.CompletedTask;
        return row;
    }

    private void ScheduleRefresh(string jobKey, FileSearchContext c, bool includeHidden)
    {
        var now = DateTime.UtcNow;
        if (_refreshDue.TryGetValue(jobKey, out var last) && (now - last).TotalMilliseconds < Math.Max(0, _options.IncrementalDebounceMs)) return;
        _refreshDue[jobKey] = now;
        if (_jobs.ContainsKey(jobKey)) return;
        // 延迟防抖后再请求构建，避免目录变更风暴
        _ = Task.Run(async () =>
        {
            try
            {
                await Task.Delay(Math.Max(0, _options.IncrementalDebounceMs), _shutdown.Token);
                if (!_jobs.ContainsKey(jobKey)) RequestBuild(c, includeHidden, force: true, refresh: true);
            }
            catch { }
        });
    }

    private static string Hash(string value) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(value)));

    // ---------- 搜索 ----------

    public async Task<IResult> SearchAsync(HttpContext ctx, CancellationToken ct)
    {
        var q = ctx.Request.Query;
        var target = q["target"].FirstOrDefault() ?? "container";
        var path = q["path"].FirstOrDefault() ?? "/";
        var query = NormalizeQuery(q["q"].FirstOrDefault());
        var mode = string.Equals(q["mode"].FirstOrDefault(), "path", StringComparison.OrdinalIgnoreCase) ? "path" : "name";
        var limit = ClampInt(q["limit"].FirstOrDefault(), _options.DefaultLimit, 1, Math.Max(1, _options.MaxLimit));
        var includeHidden = ParseBool(q["includeHidden"].FirstOrDefault(), false);
        var caseSensitive = ParseBool(q["caseSensitive"].FirstOrDefault(), false);
        var refresh = ParseBool(q["refresh"].FirstOrDefault(), false);
        var liveFallback = ParseBool(q["liveFallback"].FirstOrDefault(), true);
        var timeoutMs = ClampInt(q["timeoutMs"].FirstOrDefault(), _options.QueryTimeoutMs, 100, 10000);
        var cursor = q["cursor"].FirstOrDefault();
        int offset = 0;
        if (!string.IsNullOrWhiteSpace(cursor) && !TryDecodeCursor(cursor, out offset))
            return Results.Json(new MessageResponse("无效的搜索游标"), statusCode: StatusCodes.Status400BadRequest);

        var sw = Stopwatch.StartNew();
        var c = await ResolveContextAsync(target, path, ctx, allowRoot: true, ct);
        if (c.Failure is not null) return c.Failure;

        var row = _store.GetState(c.TargetKey, c.ScopeKey, c.Root);
        row = await DetectStaleOrRefreshAsync(c, row, ct);
        if (refresh && row?.State == "ready") _ = RequestBuild(c, row.IncludeHidden, force: true, refresh: true);

        var indexInfo = ToInfo(row);
        if (query.Length == 0)
        {
            var empty = new FileSearchResponse(c.Target, c.Root, "", mode, [], 0, false, null, sw.ElapsedMilliseconds, indexInfo, "index");
            return Results.Json(empty, AppJsonSerializerContext.Default.FileSearchResponse);
        }

        var canUseIndex = row is not null && row.State == "ready" && row.ActiveGeneration > 0;

        var cacheKey = $"{c.TargetKey}|{c.ScopeKey}|{c.Root}|{row?.ActiveGeneration ?? 0}|{row?.State}|{query}|{mode}|{limit}|{offset}|{includeHidden}|{caseSensitive}";
        if (!refresh && _options.CacheTtlSeconds > 0 && _cache.TryGetValue(cacheKey, out var cached) &&
            (DateTime.UtcNow - cached.At).TotalSeconds <= _options.CacheTtlSeconds)
        {
            var cachedResp = cached.Response with { TookMs = sw.ElapsedMilliseconds, Index = indexInfo };
            return Results.Json(cachedResp, AppJsonSerializerContext.Default.FileSearchResponse);
        }

        if (canUseIndex && row is not null)
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(Math.Max(100, timeoutMs));
            try
            {
                var spec = new FileIndexSearchSpec(c.TargetKey, c.ScopeKey, c.Root, row!.ActiveGeneration,
                    mode == "path" ? NormalizePathQuery(query) : query, mode == "path", caseSensitive,
                    "contains", includeHidden, limit, offset, _options.EnableFts5 && _store.FtsAvailable && row.FtsEnabled);
                var (rows, total, truncated) = await _store.QueryAsync(spec, timeout.Token);
                var verified = rows.Where(r => VerifyEntrySafe(r.Path, row!)).ToList();
                var entries = verified.Select(ToEntry).ToList();
                var next = rows.Count >= limit && offset + rows.Count < total ? EncodeCursor(offset + rows.Count) : null;
                if (next is not null && total - offset <= limit) next = null;
                var resp = new FileSearchResponse(c.Target, c.Root, query, mode, entries, total, truncated || next is not null, next,
                    sw.ElapsedMilliseconds, indexInfo, "index", row.State == "stale");
                CacheSet(cacheKey, resp);
                return Results.Json(resp, AppJsonSerializerContext.Default.FileSearchResponse);
            }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested)
            {
                var timedOut = new FileSearchResponse(c.Target, c.Root, query, mode, [], 0, false, null, sw.ElapsedMilliseconds, indexInfo, "index", true, true);
                return Results.Json(timedOut, AppJsonSerializerContext.Default.FileSearchResponse);
            }
        }

        if (!liveFallback)
        {
            var unavailable = new FileSearchResponse(c.Target, c.Root, query, mode, [], 0, false, null, sw.ElapsedMilliseconds, indexInfo, "index", false, true);
            return Results.Json(unavailable, AppJsonSerializerContext.Default.FileSearchResponse);
        }

        var live = await LiveSearchAsync(c, query, mode, limit, includeHidden, caseSensitive, timeoutMs, indexInfo, ct);
        live = live with { TookMs = sw.ElapsedMilliseconds };
        return Results.Json(live, AppJsonSerializerContext.Default.FileSearchResponse);
    }

    private async Task<FileSearchResponse> LiveSearchAsync(FileSearchContext c, string query, string mode,
        int limit, bool includeHidden, bool caseSensitive, int timeoutMs, FileSearchIndexInfo indexInfo, CancellationToken ct)
    {
        var sw = Stopwatch.StartNew();
        var comparer = caseSensitive ? StringComparison.Ordinal : StringComparison.OrdinalIgnoreCase;
        var results = new List<FileIndexQueryRow>();
        var stack = new Stack<(string Virtual, string Physical, int Depth)>();
        stack.Push((c.Root, c.PhysicalRoot, 0));
        long visited = 0;
        int localLimit = Math.Min(Math.Max(limit, 1), _options.MaxLimit);
        bool truncated = false;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(Math.Max(100, timeoutMs));
        var token = timeout.Token;
        bool timedOut = false;
        try
        {
            while (stack.Count > 0 && results.Count < localLimit && visited < _options.LiveMaxEntries)
            {
                token.ThrowIfCancellationRequested();
                var (virtualDir, physicalDir, depth) = stack.Pop();
                FileSystemInfo[] infos;
                try
                {
                    token.ThrowIfCancellationRequested();
                    infos = new DirectoryInfo(physicalDir).EnumerateFileSystemInfos().ToArray();
                }
                catch (OperationCanceledException) { throw; }
                catch { continue; }
                foreach (var info in infos)
                {
                    token.ThrowIfCancellationRequested();
                    if (++visited > _options.LiveMaxEntries) { truncated = true; break; }
                    var name = info.Name;
                    if (string.IsNullOrEmpty(name)) continue;
                    if (!includeHidden && name.StartsWith('.')) continue;
                    if (_crawler.IsSensitiveName(name)) continue;
                    var indexVirtual = virtualDir == "/" ? "/" + name : virtualDir + "/" + name;
                    if (FileIndexCrawler.IsPseudoPath(indexVirtual)) continue;
                    if (!FileSearchKeys.IsUnder(indexVirtual, c.Root)) continue;
                    var isSymlink = false;
                    try { isSymlink = info.LinkTarget is not null || (info.Attributes & FileAttributes.ReparsePoint) != 0; } catch { isSymlink = true; }
                    var isDirectory = info is DirectoryInfo;
                    if (isDirectory && !isSymlink)
                    {
                        if (c.Mounts.IsChildMountPoint(indexVirtual, c.Root)) continue;
                        if (depth >= _options.LiveMaxDepth) { truncated = true; continue; }
                    }
                    // 物理复核防软链越界
                    if (isSymlink || !isDirectory)
                    {
                        try
                        {
                            var real = ResolveRealPath(info.FullName);
                            if (!FileSearchKeys.IsUnder(real, c.PhysicalRoot)) continue;
                        }
                        catch { continue; }
                    }
                    var haystack = mode == "path" ? indexVirtual : name;
                    if (haystack.Contains(query, comparer))
                    {
                        long size = 0; DateTime modified = DateTime.MinValue;
                        try { modified = info.LastWriteTimeUtc; if (!isDirectory) size = (info as FileInfo)?.Length ?? 0; } catch { }
                        results.Add(new FileIndexQueryRow(name, indexVirtual, virtualDir, isDirectory, size, modified, isSymlink,
                            isDirectory ? "" : Path.GetExtension(name), !isDirectory && false));
                        if (results.Count >= localLimit) { truncated = true; break; }
                    }
                    if (isDirectory && !isSymlink) stack.Push((indexVirtual, info.FullName, depth + 1));
                    if ((visited & 255) == 0) await Task.Yield();
                }
            }
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            timedOut = true;
            truncated = true;
        }
        var stateInfo = new FileSearchIndexInfo("idle", 0, null, 0, "live", "实时受限搜索（未建索引或索引不可用）", visited, 0, null, false);
        var entries = results.Where(r => VerifyLiveSafe(r, c)).Select(ToEntry).ToList();
        return new FileSearchResponse(c.Target, c.Root, query, mode, entries, entries.Count,
            truncated || timedOut, null, sw.ElapsedMilliseconds, stateInfo, "live", timedOut, true);
    }

    private bool VerifyLiveSafe(FileIndexQueryRow row, FileSearchContext c)
    {
        if (!FileSearchKeys.IsUnder(row.Path, c.Root)) return false;
        var segments = row.Path.Split('/', StringSplitOptions.RemoveEmptyEntries);
        if (segments.Any(s => _crawler.IsSensitiveName(s))) return false;
        try
        {
            var physical = c.TargetKind switch
            {
                "host" => HostPathResolver.ResolvePhysicalPath(row.Path),
                "docker" => $"/proc/{c.TargetPid}/root{(row.Path == "/" ? "" : row.Path)}",
                _ => row.Path,
            };
            if (!Directory.Exists(physical) && !File.Exists(physical)) return false;
            var real = ResolveRealPath(physical);
            return FileSearchKeys.IsUnder(real, c.PhysicalRoot);
        }
        catch { return false; }
    }

    private static FileEntryResponse ToEntry(FileIndexQueryRow row) =>
        new(row.Name, row.Path, row.IsDirectory, row.Size, row.ModifiedUtc.ToLocalTime(),
            row.Extension, row.IsTextual, row.IsSymlink);

    private void CacheSet(string key, FileSearchResponse response)
    {
        if (_options.CacheMaxEntries <= 0) return;
        while (_cache.Count >= _options.CacheMaxEntries && !_cache.IsEmpty)
        {
            var oldest = _cache.OrderBy(kv => kv.Value.At).First();
            _cache.TryRemove(oldest.Key, out _);
        }
        _cache[key] = (DateTime.UtcNow, response);
    }

    private static string NormalizeQuery(string? raw)
    {
        if (string.IsNullOrEmpty(raw)) return "";
        var sb = new StringBuilder(Math.Min(raw.Length, 256));
        foreach (var ch in raw)
        {
            if (ch < 0x20 || ch == 0x7f) continue;
            sb.Append(ch);
            if (sb.Length >= 256) break;
        }
        return sb.ToString().Trim();
    }

    private static string NormalizePathQuery(string query)
    {
        var v = query.Replace('\\', '/');
        while (v.Contains("//", StringComparison.Ordinal)) v = v.Replace("//", "/", StringComparison.Ordinal);
        if (v.Length > 1 && v.EndsWith('/')) v = v.TrimEnd('/');
        return v;
    }

    private static string EncodeCursor(int offset) =>
        Convert.ToBase64String(Encoding.UTF8.GetBytes($"o:{offset}")).TrimEnd('=').Replace('+', '-').Replace('/', '_');

    private static bool TryDecodeCursor(string cursor, out int offset)
    {
        offset = 0;
        try
        {
            if (cursor.Length > 64) return false;
            var b64 = cursor.Replace('-', '+').Replace('_', '/');
            b64 = b64.PadRight(b64.Length + (4 - b64.Length % 4) % 4, '=');
            var raw = Encoding.UTF8.GetString(Convert.FromBase64String(b64));
            if (!raw.StartsWith("o:", StringComparison.Ordinal)) return false;
            if (!int.TryParse(raw[2..], out var val) || val < 0) return false;
            offset = val;
            return true;
        }
        catch { return false; }
    }

    private static int ClampInt(string? raw, int fallback, int min, int max)
    {
        if (!int.TryParse(raw, out var v)) return Math.Clamp(fallback, min, max);
        return Math.Clamp(v, min, max);
    }

    private static bool ParseBool(string? raw, bool fallback) =>
        string.IsNullOrWhiteSpace(raw) ? fallback : raw.Equals("true", StringComparison.OrdinalIgnoreCase) || raw == "1";

    public void Dispose()
    {
        try { _shutdown.Cancel(); } catch { }
        foreach (var job in _jobs.Values)
        {
            try { job.Cts.Cancel(); } catch { }
        }
        _writeGate.Dispose();
        _shutdown.Dispose();
        _store.Dispose();
    }
}
