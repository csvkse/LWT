using System.Collections.Concurrent;
using System.Collections.Frozen;
using System.Diagnostics;
using System.Globalization;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using LinuxWebTool.Contracts.Features.Security.Contracts;
using LinuxWebTool.Infrastructure.Features.Security.Adapters;
using LinuxWebTool.Infrastructure.Features.Transcode.Adapters;

namespace LinuxWebTool.WebHost.Features.Files.Services;

/// <summary>服务端匿名阶段耗时（不包含路径、票据或密钥，仅可枚举字段）。</summary>
public sealed record HlsPhaseTimings(
    string RequestId,
    string Route,
    string Result,
    long PrepareMs,
    long ProbeMs,
    long ScheduleWaitMs,
    long CreateMs,
    long ReadyMs,
    long TotalMs,
    long BudgetMs,
    long ControllerMs = 0,
    long CheckMs = 0,
    long DetectMs = 0,
    long SourceMs = 0,
    int PollCount = 0,
    long PollWaitMs = 0,
    long FirstPollMs = 0,
    long WorkerCreateMs = 0,
    long WorkerSourceProbeMs = 0,
    long WorkerCapsMs = 0,
    long WorkerSpawnMs = 0,
    long WorkerFirstPlaylistMs = 0,
    long WorkerFirstSegmentMs = 0,
    long WorkerFirstSegmentBytes = 0);

/// <summary>透出给前端的匿名阶段耗时摘要（不含路径、票据或密钥）。</summary>
public sealed record HlsTimingSummary(
    long PrepareMs,
    long ProbeMs,
    long ScheduleWaitMs,
    long CreateMs,
    long ReadyMs,
    long TotalMs,
    long BudgetMs,
    long ControllerMs,
    long CheckMs,
    long DetectMs,
    long SourceMs,
    int PollCount,
    long PollWaitMs,
    long FirstPollMs,
    long WorkerCreateMs,
    long WorkerSourceProbeMs,
    long WorkerCapsMs,
    long WorkerSpawnMs,
    long WorkerFirstPlaylistMs,
    long WorkerFirstSegmentMs,
    long WorkerFirstSegmentBytes);

/// <summary>
/// HLS 启动请求匿名计时上下文：从进入控制器即开始计时，避免依赖会话 ID；仅保存随机请求号与单调耗时。
/// </summary>
public sealed class HlsRequestTrace
{
    private readonly long _startedTicks = Stopwatch.GetTimestamp();
    private readonly TimeSpan _budget;
    private long _createMarkedMs = -1;

    public long ControllerMs { get; set; }
    public long CheckMs { get; set; }
    public long DetectMs { get; set; }
    public long SourceMs { get; set; }
    public int PollCount { get; set; }
    public long PollWaitMs { get; set; }
    public long FirstPollMs { get; set; }
    public long WorkerCreateMs { get; set; }
    public long WorkerSourceProbeMs { get; set; }
    public long WorkerCapsMs { get; set; }
    public long WorkerSpawnMs { get; set; }
    public long WorkerFirstPlaylistMs { get; set; }
    public long WorkerFirstSegmentMs { get; set; }
    public long WorkerFirstSegmentBytes { get; set; }

    public HlsRequestTrace(TimeSpan? budget = null)
    {
        _budget = budget ?? TimeSpan.FromSeconds(65);
        RequestId = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(8));
    }

    public string RequestId { get; }
    public long BudgetMs => (long)_budget.TotalMilliseconds;
    public long ElapsedMs => (long)Stopwatch.GetElapsedTime(_startedTicks).TotalMilliseconds;
    public long CreateMarkedMs => _createMarkedMs;

    public TimeSpan Remaining
    {
        get
        {
            var remaining = _budget - Stopwatch.GetElapsedTime(_startedTicks);
            return remaining > TimeSpan.Zero ? remaining : TimeSpan.Zero;
        }
    }

    public void MarkCreate() => _createMarkedMs = ElapsedMs;

    public static HlsRequestTrace Start() => new();
}

/// <summary>HLS 流畅播放会话响应（AOT 安全 JSON）。</summary>
public sealed record HlsSessionResponse(
    string SessionId,
    string PlaylistUrl,
    double Duration,
    int Width,
    int Height,
    string Mode,
    string Profile,
    string VideoCodec,
    string AudioCodec,
    double StartOffset,
    bool Ready,
    string Message = "",
    string RequestId = "",
    string Route = "",
    HlsTimingSummary? Timings = null,
    string DirectPlaylistUrl = "",
    string ProxyPlaylistUrl = "",
    string PlaybackRoute = "",
    string FallbackReason = "");

/// <summary>
/// 按需实时 HLS 切片流服务（参考 Jellyfin / Emby / Immich）：
/// - 对 MKV / 4K60 VP9 WebM / 高码率视频在独立 /tmp 缓存目录生成 2s 切片与强制 IDR 关键帧；
/// - 源为 1080p 以内 H.264 + AAC 时自动走 -c copy 秒级重封装（remux），零重编码损耗；
/// - 拖动至任意时间点时以 ffmpeg -ss 输入端快跳新起会话，并自动终止旧进程避免泄露；
/// - 可选远程转码 Worker（LWT_REMOTE_TRANSCODE_URL/TOKEN/SOURCE_BASE 均配置时启用），失败自动回退本地；
/// - 只读挂载盘零写入，带并发上限、空闲回收与缓存上限保护。
/// </summary>
public sealed class VideoHlsStreamService : IRemoteTranscodeSourceProvider, IDisposable
{
    private const int MaxConcurrentSessions = 2;
    private const int StatusHlsClientClosed = 499;
    private static readonly TimeSpan HlsTotalBudget = TimeSpan.FromSeconds(65);
    private static readonly TimeSpan RemoteCreateCap = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan RemoteReadyCap = TimeSpan.FromSeconds(26);
    private static readonly TimeSpan RemoteReuseCheckCap = TimeSpan.FromSeconds(4);
    private static readonly TimeSpan LocalFirstSegmentCap = TimeSpan.FromSeconds(25);
    private static readonly TimeSpan ProbeCap = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan MinStageBudget = TimeSpan.FromSeconds(2);
    private static readonly TimeSpan MinLocalFallbackBudget = TimeSpan.FromSeconds(3);
    private const long MaxCacheBytes = 1536L * 1024 * 1024; // 1.5 GB
    private const long MaxRemoteSegmentCacheBytes = 64L * 1024 * 1024; // 64 MB
    private const long MaxCachedSegmentBytes = 8L * 1024 * 1024; // 8 MB / segment
    private const string RemoteUrlEnv = "LWT_REMOTE_TRANSCODE_URL";
    private const string RemoteTokenEnv = "LWT_REMOTE_TRANSCODE_TOKEN";
    private const string RemoteSourceBaseEnv = "LWT_REMOTE_TRANSCODE_SOURCE_BASE";
    private const string RemotePublicBaseEnv = "LWT_REMOTE_TRANSCODE_PUBLIC_BASE";
    private const string RemotePlaybackModeEnv = "LWT_REMOTE_TRANSCODE_PLAYBACK_MODE";
    private const int RemoteTicketTtlSeconds = 600;
    private static readonly TimeSpan IdleKillAfter = TimeSpan.FromSeconds(90);
    private static readonly TimeSpan SessionRetentionAfter = TimeSpan.FromMinutes(5);
    private static readonly TimeSpan SessionHardTimeout = TimeSpan.FromMinutes(20);
    private static readonly Regex SessionIdRegex = new("^[a-f0-9]{24}$", RegexOptions.Compiled);
    private static readonly Regex SegmentFileRegex = new(@"^(index\.m3u8|init\.mp4|seg_\d{4,6}\.(?:ts|m4s))$", RegexOptions.Compiled);
    private static readonly Regex RemoteSegmentLineRegex = new(@"^(?:segments/)?(init\.mp4|seg_\d{4,6}\.(?:ts|m4s))$", RegexOptions.Compiled);

    private readonly ILogger<VideoHlsStreamService> _logger;
    private readonly FfmpegLocator _locator;
    private readonly ResourceTicketService _ticketService;
    private readonly AdminCredentialService _adminCredential;
    private readonly string _cacheRoot;
    private readonly string _remoteConfigPath;
    private readonly object _remoteCfgLock = new();
    private string _remoteWorkerBase;
    private string _remoteToken;
    private string _remoteSourceBase;
    private string _remotePublicBase = string.Empty;
    private string _remotePlaybackMode = "auto";
    private bool _remoteEnabled;
    private string _remoteSource = "none";
    private readonly IPlaybackRoutingStrategy _routingStrategy = DefaultPlaybackRoutingStrategy.Instance;
    private readonly object _capsCacheLock = new();
    private string _capsCacheKey = string.Empty;
    private string? _capsCacheJson;
    private DateTime _capsCacheAtUtc = DateTime.MinValue;
    private int _capsConsecutiveFailures;
    private Task<System.Text.Json.Nodes.JsonObject>? _capsInFlight;
    private readonly HttpClient _remoteHttp;
    private readonly ConcurrentDictionary<string, HlsSession> _sessions = new(StringComparer.Ordinal);
    private readonly object _segmentCacheLock = new();
    private readonly Dictionary<string, LinkedListNode<(string SessionId, string FileName, byte[] Data, long Bytes)>> _segmentCacheIndex = new(StringComparer.Ordinal);
    private readonly LinkedList<(string SessionId, string FileName, byte[] Data, long Bytes)> _segmentCacheOrder = new();
    private long _segmentCacheBytes;
    private readonly ConcurrentDictionary<string, MediaProbeInfo> _probeCache = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, HlsPhaseTimings> _requestTimings = new(StringComparer.Ordinal);
    // 短锁仅保护在途请求字典与名额预留；所有探测、远端等待、本机首片 I/O 都在锁外执行。
    private readonly object _scheduleLock = new();
    private readonly Dictionary<string, StartFlight> _inFlightStarts = new(StringComparer.Ordinal);
    private int _reservedSlots;
    private readonly Timer _reaperTimer;
    private bool _disposed;

    public VideoHlsStreamService(
        FfmpegLocator locator,
        IHostApplicationLifetime lifetime,
        ResourceTicketService ticketService,
        AdminCredentialService adminCredential, ILogger<VideoHlsStreamService> logger)
    {
        _locator = locator;
        _logger = logger;
        _ticketService = ticketService;
        _adminCredential = adminCredential;
        _cacheRoot = OperatingSystem.IsLinux()
            ? "/tmp/lwt-hls-cache"
            : Path.Combine(Path.GetTempPath(), "lwt-hls-cache");
        var dataDir = Environment.GetEnvironmentVariable("LWT_DATA_DIR");
        if (string.IsNullOrWhiteSpace(dataDir))
        {
            dataDir = OperatingSystem.IsLinux() ? "/app/data" : Path.Combine(Path.GetTempPath(), "lwt-data");
        }
        _remoteConfigPath = Path.Combine(dataDir, "remote-transcode-config.json");
        _remoteWorkerBase = string.Empty;
        _remoteToken = string.Empty;
        _remoteSourceBase = string.Empty;
        LoadRemoteConfigLocked();
        _remoteHttp = new HttpClient { Timeout = Timeout.InfiniteTimeSpan };
        _reaperTimer = new Timer(_ => ReapExpiredSessions(), null, TimeSpan.FromSeconds(30), TimeSpan.FromSeconds(30));
        lifetime.ApplicationStopping.Register(StopAllSessions);
        _ = Task.Run(async () =>
        {
            try { await _locator.DetectAsync().ConfigureAwait(false); }
            catch { /* warmup best-effort */ }
        });
    }

    private sealed record RemoteNodeEntry(
        string Id,
        string Name,
        string WorkerUrl,
        string Token,
        string PublicBaseUrl,
        bool Enabled,
        int Priority);

    private List<RemoteNodeEntry> _remoteNodes = [];
    private string _remoteActiveNodeId = string.Empty;

    private void LoadRemoteConfigLocked()
    {
        if (System.IO.File.Exists(_remoteConfigPath))
        {
            try
            {
                using var doc = JsonDocument.Parse(System.IO.File.ReadAllText(_remoteConfigPath));
                var root = doc.RootElement;
                _remoteEnabled = root.TryGetProperty("enabled", out var en) && en.ValueKind == JsonValueKind.True;
                _remoteWorkerBase = root.TryGetProperty("workerUrl", out var wu) ? NormalizeBaseUrl(wu.GetString()) : string.Empty;
                _remoteToken = root.TryGetProperty("token", out var tk) ? (tk.GetString() ?? string.Empty).Trim() : string.Empty;
                _remoteSourceBase = root.TryGetProperty("sourceBaseUrl", out var sb) ? NormalizeBaseUrl(sb.GetString()) : string.Empty;
                _remotePublicBase = root.TryGetProperty("publicBaseUrl", out var pb) ? NormalizeBaseUrl(pb.GetString()) : string.Empty;
                _remotePlaybackMode = DefaultPlaybackRoutingStrategy.NormalizePlaybackMode(
                    root.TryGetProperty("playbackMode", out var pm) ? pm.GetString() : "auto");
                _remoteActiveNodeId = root.TryGetProperty("activeNodeId", out var an) ? (an.GetString() ?? string.Empty).Trim() : string.Empty;

                var loadedNodes = new List<RemoteNodeEntry>();
                if (root.TryGetProperty("nodes", out var nodesEl) && nodesEl.ValueKind == JsonValueKind.Array)
                {
                    var idx = 0;
                    foreach (var item in nodesEl.EnumerateArray())
                    {
                        idx++;
                        var id = item.TryGetProperty("id", out var idEl) ? (idEl.GetString() ?? string.Empty).Trim() : string.Empty;
                        if (id.Length == 0) id = $"node-{idx}";
                        var name = item.TryGetProperty("name", out var nEl) ? (nEl.GetString() ?? string.Empty).Trim() : id;
                        var url = item.TryGetProperty("workerUrl", out var uEl) ? NormalizeBaseUrl(uEl.GetString()) : string.Empty;
                        var tok = item.TryGetProperty("token", out var tEl) ? (tEl.GetString() ?? string.Empty).Trim() : string.Empty;
                        var pub = item.TryGetProperty("publicBaseUrl", out var pEl) ? NormalizeBaseUrl(pEl.GetString()) : string.Empty;
                        var nodeEn = !item.TryGetProperty("enabled", out var eEl) || eEl.ValueKind != JsonValueKind.False;
                        var prio = item.TryGetProperty("priority", out var prEl) && prEl.TryGetInt32(out var pv) ? pv : idx;
                        if (url.Length > 0)
                            loadedNodes.Add(new RemoteNodeEntry(id, name.Length > 0 ? name : id, url, tok, pub, nodeEn, prio));
                    }
                }
                else if (_remoteWorkerBase.Length > 0)
                {
                    loadedNodes.Add(new RemoteNodeEntry("primary", "默认节点", _remoteWorkerBase, _remoteToken, _remotePublicBase, true, 1));
                    _remoteActiveNodeId = "primary";
                }

                _remoteNodes = loadedNodes;
                SyncActiveNodeToTopLevelLocked();
                _remoteSource = "config";
                return;
            }
            catch
            {
                // fall through to env
            }
        }

        _remoteWorkerBase = NormalizeBaseUrl(Environment.GetEnvironmentVariable(RemoteUrlEnv));
        _remoteToken = (Environment.GetEnvironmentVariable(RemoteTokenEnv) ?? string.Empty).Trim();
        _remoteSourceBase = NormalizeBaseUrl(Environment.GetEnvironmentVariable(RemoteSourceBaseEnv));
        _remotePublicBase = NormalizeBaseUrl(Environment.GetEnvironmentVariable(RemotePublicBaseEnv));
        _remotePlaybackMode = DefaultPlaybackRoutingStrategy.NormalizePlaybackMode(Environment.GetEnvironmentVariable(RemotePlaybackModeEnv));
        _remoteEnabled = _remoteWorkerBase.Length > 0 && _remoteToken.Length > 0 && _remoteSourceBase.Length > 0;
        _remoteNodes = _remoteWorkerBase.Length > 0
            ? [new RemoteNodeEntry("primary", "默认节点", _remoteWorkerBase, _remoteToken, _remotePublicBase, true, 1)]
            : [];
        _remoteActiveNodeId = _remoteNodes.Count > 0 ? "primary" : string.Empty;
        _remoteSource = _remoteEnabled ? "env" : "none";
    }

    private void SyncActiveNodeToTopLevelLocked()
    {
        if (_remoteNodes.Count == 0) return;
        var active = _remoteNodes.FirstOrDefault(n => n.Enabled && string.Equals(n.Id, _remoteActiveNodeId, StringComparison.Ordinal))
            ?? _remoteNodes.Where(n => n.Enabled).OrderBy(n => n.Priority).FirstOrDefault()
            ?? _remoteNodes[0];
        _remoteActiveNodeId = active.Id;
        _remoteWorkerBase = active.WorkerUrl;
        _remoteToken = active.Token;
        _remotePublicBase = active.PublicBaseUrl;
    }

    private sealed record WorkerBinding(bool Enabled, string WorkerBase, string Token, string SourceBase, string PublicBase, string PlaybackMode, string Source)
    {
        public override string ToString() => "WorkerBinding";
    }

    private WorkerBinding GetRemoteConfigSnapshotInternal()
    {
        lock (_remoteCfgLock)
        {
            return new WorkerBinding(_remoteEnabled, _remoteWorkerBase, _remoteToken, _remoteSourceBase, _remotePublicBase, _remotePlaybackMode, _remoteSource);
        }
    }

    public System.Text.Json.Nodes.JsonObject GetRemoteConfigPublic()
    {
        var cfg = GetRemoteConfigSnapshotInternal();
        var nodesArr = new System.Text.Json.Nodes.JsonArray();
        string activeId;
        lock (_remoteCfgLock)
        {
            activeId = _remoteActiveNodeId;
            foreach (var n in _remoteNodes.OrderBy(static x => x.Priority))
            {
                nodesArr.Add(new System.Text.Json.Nodes.JsonObject
                {
                    ["id"] = n.Id,
                    ["name"] = n.Name,
                    ["workerUrl"] = n.WorkerUrl,
                    ["publicBaseUrl"] = n.PublicBaseUrl,
                    ["enabled"] = n.Enabled,
                    ["priority"] = n.Priority,
                    ["hasToken"] = n.Token.Length > 0,
                });
            }
        }
        return new System.Text.Json.Nodes.JsonObject
        {
            ["enabled"] = cfg.Enabled,
            ["workerUrl"] = cfg.WorkerBase,
            ["sourceBaseUrl"] = cfg.SourceBase,
            ["publicBaseUrl"] = cfg.PublicBase,
            ["playbackMode"] = cfg.PlaybackMode,
            ["hasToken"] = cfg.Token.Length > 0,
            ["source"] = cfg.Source,
            ["activeNodeId"] = activeId,
            ["nodes"] = nodesArr,
        };
    }

    public async Task<(bool Ok, string Message, System.Text.Json.Nodes.JsonObject? Config)> SaveRemoteConfigAsync(
        System.Text.Json.Nodes.JsonObject body, CancellationToken ct = default)
    {
        var enabled = body["enabled"]?.GetValue<bool>() ?? false;
        var workerUrl = NormalizeBaseUrl(body["workerUrl"]?.GetValue<string>());
        var sourceBaseUrl = NormalizeBaseUrl(body["sourceBaseUrl"]?.GetValue<string>());
        var publicBaseUrl = NormalizeBaseUrl(body["publicBaseUrl"]?.GetValue<string>());
        var playbackMode = DefaultPlaybackRoutingStrategy.NormalizePlaybackMode(body["playbackMode"]?.GetValue<string>());
        var incomingToken = (body["token"]?.GetValue<string>() ?? string.Empty).Trim();
        var clearToken = body["clearToken"]?.GetValue<bool>() ?? false;
        var incomingActiveId = (body["activeNodeId"]?.GetValue<string>() ?? string.Empty).Trim();
        var hasNodesPayload = body["nodes"] is System.Text.Json.Nodes.JsonArray;

        if (!string.IsNullOrWhiteSpace(body["workerUrl"]?.GetValue<string>()) && workerUrl.Length == 0)
            return (false, "远程节点地址格式无效（需以 http:// 或 https:// 开头）", null);
        if (!string.IsNullOrWhiteSpace(body["sourceBaseUrl"]?.GetValue<string>()) && sourceBaseUrl.Length == 0)
            return (false, "本机回调地址格式无效（需以 http:// 或 https:// 开头）", null);
        if (!string.IsNullOrWhiteSpace(body["publicBaseUrl"]?.GetValue<string>()) && publicBaseUrl.Length == 0)
            return (false, "客户端直连地址格式无效（需以 http:// 或 https:// 开头）", null);

        string effectiveToken;
        List<RemoteNodeEntry> persistedNodes;
        string effectiveActiveId;
        lock (_remoteCfgLock)
        {
            var prevById = _remoteNodes.ToDictionary(static n => n.Id, StringComparer.Ordinal);
            if (hasNodesPayload && body["nodes"] is System.Text.Json.Nodes.JsonArray nodesJson)
            {
                persistedNodes = [];
                var idx = 0;
                foreach (var nodeItem in nodesJson)
                {
                    if (nodeItem is not System.Text.Json.Nodes.JsonObject obj) continue;
                    idx++;
                    var id = (obj["id"]?.GetValue<string>() ?? string.Empty).Trim();
                    if (id.Length == 0) id = $"node-{idx}";
                    var name = (obj["name"]?.GetValue<string>() ?? string.Empty).Trim();
                    var nUrl = NormalizeBaseUrl(obj["workerUrl"]?.GetValue<string>());
                    if (nUrl.Length == 0)
                        return (false, $"节点 {name} 的地址格式无效（需以 http:// 或 https:// 开头）", null);
                    var nPub = NormalizeBaseUrl(obj["publicBaseUrl"]?.GetValue<string>());
                    var nTok = (obj["token"]?.GetValue<string>() ?? string.Empty).Trim();
                    var nClear = obj["clearToken"]?.GetValue<bool>() ?? false;
                    if (nClear) nTok = string.Empty;
                    else if (nTok.Length == 0 && prevById.TryGetValue(id, out var oldNode)) nTok = oldNode.Token;
                    var nEn = obj["enabled"]?.GetValue<bool>() ?? true;
                    var nPrio = obj["priority"]?.GetValue<int>() ?? idx;
                    persistedNodes.Add(new RemoteNodeEntry(id, name.Length > 0 ? name : id, nUrl, nTok, nPub, nEn, nPrio));
                }
                _remoteNodes = persistedNodes;
                _remoteActiveNodeId = incomingActiveId;
                SyncActiveNodeToTopLevelLocked();
                effectiveToken = _remoteToken;
                workerUrl = _remoteWorkerBase;
                publicBaseUrl = _remotePublicBase;
                effectiveActiveId = _remoteActiveNodeId;
            }
            else
            {
                effectiveToken = clearToken ? string.Empty : (incomingToken.Length > 0 ? incomingToken : _remoteToken);
                if (workerUrl.Length > 0)
                {
                    var targetId = incomingActiveId.Length > 0 ? incomingActiveId : (_remoteActiveNodeId.Length > 0 ? _remoteActiveNodeId : "primary");
                    var updated = new RemoteNodeEntry(
                        targetId,
                        prevById.TryGetValue(targetId, out var existing) ? existing.Name : "默认节点",
                        workerUrl,
                        effectiveToken,
                        publicBaseUrl,
                        true,
                        existing?.Priority ?? 1);
                    _remoteNodes.RemoveAll(n => string.Equals(n.Id, targetId, StringComparison.Ordinal));
                    _remoteNodes.Add(updated);
                    _remoteActiveNodeId = targetId;
                }
                persistedNodes = [.. _remoteNodes];
                effectiveActiveId = _remoteActiveNodeId;
            }

            if (enabled && (workerUrl.Length == 0 || sourceBaseUrl.Length == 0 || effectiveToken.Length == 0))
                return (false, "启用远程转码需填写远程节点地址、内部密钥与本机回调地址", null);

            _remoteEnabled = enabled;
            _remoteWorkerBase = workerUrl;
            _remoteToken = effectiveToken;
            _remoteSourceBase = sourceBaseUrl;
            _remotePublicBase = publicBaseUrl;
            _remotePlaybackMode = playbackMode;
            _remoteSource = "config";
        }

        var dir = Path.GetDirectoryName(_remoteConfigPath);
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        var nodesOut = new System.Text.Json.Nodes.JsonArray();
        foreach (var n in persistedNodes.OrderBy(static x => x.Priority))
        {
            nodesOut.Add(new System.Text.Json.Nodes.JsonObject
            {
                ["id"] = n.Id,
                ["name"] = n.Name,
                ["workerUrl"] = n.WorkerUrl,
                ["token"] = n.Token,
                ["publicBaseUrl"] = n.PublicBaseUrl,
                ["enabled"] = n.Enabled,
                ["priority"] = n.Priority,
            });
        }
        var persisted = new System.Text.Json.Nodes.JsonObject
        {
            ["enabled"] = enabled,
            ["workerUrl"] = workerUrl,
            ["token"] = effectiveToken,
            ["sourceBaseUrl"] = sourceBaseUrl,
            ["publicBaseUrl"] = publicBaseUrl,
            ["playbackMode"] = playbackMode,
            ["activeNodeId"] = effectiveActiveId,
            ["nodes"] = nodesOut,
        };
        var tmpPath = _remoteConfigPath + ".tmp";
        await System.IO.File.WriteAllTextAsync(tmpPath, persisted.ToJsonString(), ct);
        if (OperatingSystem.IsLinux())
        {
            try { System.IO.File.SetUnixFileMode(tmpPath, UnixFileMode.UserRead | UnixFileMode.UserWrite); } catch { }
        }
        System.IO.File.Move(tmpPath, _remoteConfigPath, overwrite: true);
        return (true, "远程转码配置已保存并立即生效", GetRemoteConfigPublic());
    }

    public async Task<System.Text.Json.Nodes.JsonObject> TestRemoteConfigAsync(
        System.Text.Json.Nodes.JsonObject? body, CancellationToken ct = default)
    {
        var saved = GetRemoteConfigSnapshotInternal();
        var nodeId = (body?["nodeId"]?.GetValue<string>() ?? string.Empty).Trim();
        var workerUrl = NormalizeBaseUrl(body?["workerUrl"]?.GetValue<string>());
        var token = (body?["token"]?.GetValue<string>() ?? string.Empty).Trim();
        if (nodeId.Length > 0)
        {
            lock (_remoteCfgLock)
            {
                var found = _remoteNodes.FirstOrDefault(n => string.Equals(n.Id, nodeId, StringComparison.Ordinal));
                if (found is not null)
                {
                    if (workerUrl.Length == 0) workerUrl = found.WorkerUrl;
                    if (token.Length == 0) token = found.Token;
                }
            }
        }
        if (workerUrl.Length == 0) workerUrl = saved.WorkerBase;
        if (token.Length == 0) token = saved.Token;
        var forceRefresh = body?["forceRefresh"]?.GetValue<bool>() ?? false;

        if (workerUrl.Length == 0)
            return new System.Text.Json.Nodes.JsonObject { ["ok"] = false, ["state"] = "offline", ["message"] = "请先填写远程节点地址" };

        var cacheKey = $"{workerUrl}|{token.Length}";
        Task<System.Text.Json.Nodes.JsonObject>? sharedTask = null;
        lock (_capsCacheLock)
        {
            if (!forceRefresh && _capsCacheKey == cacheKey && _capsCacheJson is not null
                && (DateTime.UtcNow - _capsCacheAtUtc) < TimeSpan.FromSeconds(60))
            {
                return (System.Text.Json.Nodes.JsonNode.Parse(_capsCacheJson) as System.Text.Json.Nodes.JsonObject)
                    ?? new System.Text.Json.Nodes.JsonObject { ["ok"] = true, ["state"] = "fresh" };
            }
            if (!forceRefresh && _capsCacheKey == cacheKey && _capsInFlight is { IsCompleted: false })
            {
                sharedTask = _capsInFlight;
            }
            else
            {
                _capsCacheKey = cacheKey;
                sharedTask = ProbeRemoteCapabilitiesCoreAsync(workerUrl, token, cacheKey, ct);
                _capsInFlight = sharedTask;
            }
        }
        return await sharedTask;
    }

    private async Task<System.Text.Json.Nodes.JsonObject> ProbeRemoteCapabilitiesCoreAsync(
        string workerUrl, string token, string cacheKey, CancellationToken ct)
    {
        var sw = Stopwatch.StartNew();
        try
        {
            using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            cts.CancelAfter(TimeSpan.FromSeconds(10));
            using var req = new HttpRequestMessage(HttpMethod.Get, $"{workerUrl}/v1/capabilities");
            if (token.Length > 0) req.Headers.TryAddWithoutValidation("X-LWT-Internal-Secret", token);
            using var resp = await _remoteHttp.SendAsync(req, cts.Token);
            sw.Stop();
            var text = await resp.Content.ReadAsStringAsync(cts.Token);
            if (!resp.IsSuccessStatusCode)
            {
                return BuildHysteresisFailureResult(cacheKey, sw.ElapsedMilliseconds, $"远端返回 HTTP {(int)resp.StatusCode}");
            }
            using var doc = JsonDocument.Parse(text);
            var root = doc.RootElement;
            var ffmpegVer = root.TryGetProperty("ffmpeg", out var ff) && ff.ValueKind == JsonValueKind.Object && ff.TryGetProperty("version", out var fv) ? (fv.GetString() ?? "") : "";
            var mcAvail = root.TryGetProperty("mediaCodec", out var mc) && mc.ValueKind == JsonValueKind.Object && mc.TryGetProperty("available", out var ma) && ma.ValueKind == JsonValueKind.True;
            var mcHevc = root.TryGetProperty("mediaCodec", out var mc2) && mc2.ValueKind == JsonValueKind.Object && mc2.TryGetProperty("encoders", out var mce) && mce.ValueKind == JsonValueKind.Object && mce.TryGetProperty("hevc", out var mch) ? (mch.GetString() ?? "") : "";
            var hwBackend = root.TryGetProperty("hardware", out var hw) && hw.ValueKind == JsonValueKind.Object && hw.TryGetProperty("backend", out var hb) ? (hb.GetString() ?? "none") : (mcAvail ? "mediacodec" : "none");
            var hwEncoder = root.TryGetProperty("hardware", out var hw2) && hw2.ValueKind == JsonValueKind.Object && hw2.TryGetProperty("encoder", out var he) ? (he.GetString() ?? "") : (mcAvail ? "h264_mediacodec" : "");
            var capHash = root.TryGetProperty("capabilityHash", out var ch) && ch.ValueKind == JsonValueKind.String ? (ch.GetString() ?? "") : "";
            var hevcSwAvail = false;
            if (root.TryGetProperty("encoders", out var encs))
            {
                if (encs.ValueKind == JsonValueKind.Object && encs.TryGetProperty("hevc", out var hevcArr) && hevcArr.ValueKind == JsonValueKind.Array)
                {
                    foreach (var item in hevcArr.EnumerateArray())
                        if (string.Equals(item.GetString(), "libx265", StringComparison.OrdinalIgnoreCase)) { hevcSwAvail = true; break; }
                }
                else if (encs.ValueKind == JsonValueKind.Array)
                {
                    foreach (var item in encs.EnumerateArray())
                        if (string.Equals(item.GetString(), "libx265", StringComparison.OrdinalIgnoreCase)) { hevcSwAvail = true; break; }
                }
            }
            var hwDecs = new System.Text.Json.Nodes.JsonArray();
            if (root.TryGetProperty("decoders", out var decArr) && decArr.ValueKind == JsonValueKind.Array)
            {
                foreach (var item in decArr.EnumerateArray())
                    if (item.ValueKind == JsonValueKind.String) hwDecs.Add(System.Text.Json.Nodes.JsonValue.Create(item.GetString()));
            }
            var hdrTonemap = root.TryGetProperty("filterSupport", out var fs) && fs.ValueKind == JsonValueKind.Object
                && fs.TryGetProperty("zscale", out var zs) && zs.ValueKind == JsonValueKind.True
                && fs.TryGetProperty("tonemap", out var tm) && tm.ValueKind == JsonValueKind.True;
            var directOk = root.TryGetProperty("directPlayback", out var dp) && dp.ValueKind == JsonValueKind.Object && dp.TryGetProperty("supported", out var dps) && dps.ValueKind == JsonValueKind.True;
            var result = new System.Text.Json.Nodes.JsonObject
            {
                ["ok"] = true,
                ["state"] = "fresh",
                ["stale"] = false,
                ["consecutiveFailures"] = 0,
                ["capabilityHash"] = capHash,
                ["latencyMs"] = sw.ElapsedMilliseconds,
                ["message"] = "连接成功",
                ["ffmpegVersion"] = ffmpegVer,
                ["hardwareBackend"] = hwBackend,
                ["hardwareEncoder"] = string.IsNullOrEmpty(hwEncoder) ? "libx264 (软编)" : hwEncoder,
                ["mediaCodecAvailable"] = mcAvail,
                ["codecs"] = new System.Text.Json.Nodes.JsonObject
                {
                    ["h264"] = new System.Text.Json.Nodes.JsonObject { ["available"] = true, ["hardware"] = !string.IsNullOrEmpty(hwEncoder), ["encoder"] = string.IsNullOrEmpty(hwEncoder) ? "libx264" : hwEncoder },
                    ["hevc"] = new System.Text.Json.Nodes.JsonObject { ["available"] = !string.IsNullOrEmpty(mcHevc) || hevcSwAvail, ["hardware"] = !string.IsNullOrEmpty(mcHevc), ["encoder"] = !string.IsNullOrEmpty(mcHevc) ? mcHevc : (hevcSwAvail ? "libx265" : "") },
                },
                ["hardwareDecoders"] = hwDecs,
                ["features"] = new System.Text.Json.Nodes.JsonObject { ["hdrTonemap"] = hdrTonemap, ["fmp4"] = true, ["directPlayback"] = directOk },
            };
            lock (_capsCacheLock)
            {
                _capsConsecutiveFailures = 0;
                _capsCacheKey = cacheKey;
                _capsCacheJson = result.ToJsonString();
                _capsCacheAtUtc = DateTime.UtcNow;
            }
            return result;
        }
        catch (Exception ex)
        {
            sw.Stop();
            return BuildHysteresisFailureResult(cacheKey, sw.ElapsedMilliseconds, $"连接失败：{ex.Message}");
        }
    }

    private System.Text.Json.Nodes.JsonObject BuildHysteresisFailureResult(string cacheKey, long latencyMs, string message)
    {
        lock (_capsCacheLock)
        {
            _capsConsecutiveFailures++;
            // 滞回防抖动：首次失败保留旧能力快照并标记 degraded，连续失败 >= 2 次才标 offline
            if (_capsConsecutiveFailures < 2 && _capsCacheKey == cacheKey && _capsCacheJson is not null)
            {
                var degraded = (System.Text.Json.Nodes.JsonNode.Parse(_capsCacheJson) as System.Text.Json.Nodes.JsonObject)
                    ?? new System.Text.Json.Nodes.JsonObject();
                degraded["state"] = "degraded";
                degraded["stale"] = true;
                degraded["consecutiveFailures"] = _capsConsecutiveFailures;
                degraded["message"] = $"{message}（滞回保护：沿用上次能力快照）";
                return degraded;
            }
            return new System.Text.Json.Nodes.JsonObject
            {
                ["ok"] = false,
                ["state"] = "offline",
                ["stale"] = false,
                ["consecutiveFailures"] = _capsConsecutiveFailures,
                ["latencyMs"] = latencyMs,
                ["message"] = message,
            };
        }
    }

    /// <summary>远程转码是否已启用且三项配置均完整；缺任一项即关闭远程路径。</summary>
    public bool IsRemoteConfigured
    {
        get
        {
            var cfg = GetRemoteConfigSnapshotInternal();
            return cfg.Enabled && cfg.WorkerBase.Length > 0 && cfg.Token.Length > 0 && cfg.SourceBase.Length > 0;
        }
    }

    public sealed record MediaProbeInfo(
        double Duration,
        int Width,
        int Height,
        string VideoCodec,
        string AudioCodec,
        string PixelFormat = "",
        bool Hdr = false,
        string[]? AudioTracks = null);

    /// <summary>
    /// 同 session key 的一次共享创建：名额在创建入队时预留，所有等待者共享结果；
    /// 仅最后一名等待者取消时才取消底层创建（含远端会话/本地 ffmpeg 的清理）。
    /// </summary>
    private sealed class StartFlight
    {
        public StartFlight(
            string sessionId, string? replaceSessionId, string? authToken, string physicalPath,
            string mode, string profile, double startOffset, MediaProbeInfo probe, int? audioIndex,
            bool allowRemux, bool allowTranscode, HlsRequestTrace trace)
        {
            SessionId = sessionId;
            ReplaceSessionId = replaceSessionId;
            AuthToken = authToken;
            PhysicalPath = physicalPath;
            Mode = mode;
            Profile = profile;
            StartOffset = startOffset;
            Probe = probe;
            AudioIndex = audioIndex;
            AllowRemux = allowRemux;
            AllowTranscode = allowTranscode;
            Trace = trace;
        }

        public string SessionId { get; }
        public string SourceKey { get; init; } = string.Empty;
        public string FfmpegPath { get; init; } = string.Empty;
        public bool DetectionAvailable { get; init; }
        public string DetectionMessage { get; init; } = string.Empty;
        public string? ReplaceSessionId { get; }
        public string? AuthToken { get; }
        public string PhysicalPath { get; }
        public string Mode { get; }
        public string Profile { get; }
        public double StartOffset { get; }
        public MediaProbeInfo Probe { get; }
        public int? AudioIndex { get; }
        public bool AllowRemux { get; }
        public bool AllowTranscode { get; }
        public HlsRequestTrace Trace { get; }
        public required WorkerBinding Binding { get; init; }
        public HlsTranscodeTuning Tuning { get; init; } = HlsTranscodeTuning.Default;
        public CancellationTokenSource Cts { get; } = new();
        public Task<(HlsSession? Session, string? Error, int Status, string Route, string Result)> Task { get; set; } = null!;
        public int Waiters { get; set; }
        public bool Abandoned { get; set; }
        public int OrphanCleaned;
        public HlsSession? PendingSession { get; set; }
        public long CreateMs { get; set; }
        public long ReadyMs { get; set; }
    }

    private sealed class HlsSession
    {
        public required string Id { get; init; }
        public required string SourceKey { get; init; }
        public required string DirectoryPath { get; init; }
        public required string Mode { get; init; }
        public required string Profile { get; init; }
        public required double StartOffset { get; init; }
        public required MediaProbeInfo Probe { get; init; }
        public int? AudioIndex { get; init; }
        public Process? Process { get; set; }
        public string? RemoteSessionId { get; set; }
        public string RemotePlaybackTicket { get; set; } = string.Empty;
        public string RemoteEncoder { get; set; } = string.Empty;
        public string RemoteDecoder { get; set; } = string.Empty;
        public string RemoteFallbackReason { get; set; } = string.Empty;
        public RemoteHlsState? RemoteState { get; set; }
        public WorkerBinding? Binding { get; init; }
        public string WorkerHost { get; init; } = "";
        public volatile string LocalSpeed = "";
        public long LocalReadyMs { get; set; }
        public string? CachedPlaylist { get; set; }
        public long CachedPlaylistTicks { get; set; }
        public DateTime CreatedUtc { get; init; } = DateTime.UtcNow;
        public long LastAccessTicks { get; set; } = DateTime.UtcNow.Ticks;
        public string LastRequestId { get; set; } = string.Empty;
        public bool Exited { get; set; }
        public bool Killed { get; set; }
        public string? LastError { get; set; }
        public bool IsRemote => !string.IsNullOrEmpty(RemoteSessionId);
        public void Touch() => LastAccessTicks = DateTime.UtcNow.Ticks;
    }

    /// <summary>
    /// 为本地容器文件签发受限的短时 windowed 源票据，返回远程 Worker 可读取的源描述。
    /// 供实时 HLS 与后续离线转码队列复用；未配置远程转码或文件不存在时返回 null。
    /// </summary>
    public Task<RemoteTranscodeSource?> CreateRemoteSourceAsync(
        string physicalPath,
        int ttlSeconds = RemoteTicketTtlSeconds,
        CancellationToken ct = default)
        => Task.FromResult(CreateRemoteSourceCore(physicalPath, ttlSeconds, skipFileExistsCheck: false));

    private RemoteTranscodeSource? CreateRemoteSourceCore(
        string physicalPath,
        int ttlSeconds,
        bool skipFileExistsCheck, WorkerBinding? binding = null)
    {
        var cfg = binding ?? GetRemoteConfigSnapshotInternal();
        if (!cfg.Enabled || cfg.WorkerBase.Length == 0 || cfg.Token.Length == 0 || cfg.SourceBase.Length == 0
            || string.IsNullOrWhiteSpace(physicalPath) || (!skipFileExistsCheck && !System.IO.File.Exists(physicalPath)))
        {
            return null;
        }

        var account = _adminCredential.Account;
        if (string.IsNullOrEmpty(account.SecurityStamp))
        {
            return null;
        }

        var caller = new CallerIdentity(
            CallerKind.AdminSession,
            account.UserName,
            account.UserName,
            account.SecurityStamp,
            null,
            null,
            false,
            FrozenSet<string>.Empty,
            ResourceBoundary.Unrestricted);
        var issued = _ticketService.Issue(
            caller,
            "/api/Files/Download",
            scopeKey: physicalPath,
            windowed: true,
            ttlSeconds: Math.Clamp(ttlSeconds, 10, RemoteTicketTtlSeconds));
        var sourceUrl = $"{cfg.SourceBase}/api/Files/Download?path={Uri.EscapeDataString(physicalPath)}&target=container&inline=true&ticket={Uri.EscapeDataString(issued.Ticket)}";
        return new RemoteTranscodeSource(sourceUrl, cfg.WorkerBase, cfg.Token, issued.ExpiresAtUtc);
    }

    public async Task<(HlsSessionResponse? Response, string? Error, int StatusCode)> StartOrReuseSessionAsync(
        string physicalPath,
        double startSeconds,
        string profile,
        string? replaceSessionId,
        string? authToken,
        CancellationToken ct,
        bool allowRemux = true,
        bool allowTranscode = true,
        int? audioIndex = null,
        HlsRequestTrace? trace = null,
        HlsTranscodeTuning? tuning = null)
    {
        trace ??= HlsRequestTrace.Start();
        var prepareStartMs = trace.ElapsedMs;
        trace.ControllerMs = prepareStartMs;
        var checkStartedMs = trace.ElapsedMs;
        if (!System.IO.File.Exists(physicalPath))
        {
            return Finish(trace, "none", "not_found", null, "视频文件不存在", StatusCodes.Status404NotFound);
        }
        trace.CheckMs = Math.Max(0, trace.ElapsedMs - checkStartedMs);

        var detectStartedMs = trace.ElapsedMs;
        var detection = await _locator.DetectAsync();
        trace.DetectMs = Math.Max(0, trace.ElapsedMs - detectStartedMs);
        var prepareMs = Math.Max(0, trace.ElapsedMs - prepareStartMs);
        if (trace.Remaining <= MinStageBudget)
        {
            return Finish(trace, "none", "timeout", null, "流畅模式准备超时，请稍后重试或使用外部播放器", StatusCodes.Status504GatewayTimeout, prepareMs: prepareMs);
        }
        var normProfile = string.Equals(profile, "hd", StringComparison.OrdinalIgnoreCase) ? "hd" : "smooth";
        var safeStart = double.IsFinite(startSeconds) && startSeconds > 0 ? Math.Floor(startSeconds * 10) / 10.0 : 0.0;
        var fi = new FileInfo(physicalPath);
        var sourceKey = $"{physicalPath}|{fi.Length}|{fi.LastWriteTimeUtc.Ticks}";
        var probeStartedMs = trace.ElapsedMs;
        var probe = await ProbeAsync(detection.FfprobePath, physicalPath, sourceKey, ct, CapStage(ProbeCap, trace));
        var probeMs = Math.Max(0, trace.ElapsedMs - probeStartedMs);
        if (trace.Remaining <= MinStageBudget)
        {
            return Finish(trace, "none", "timeout", null, "流畅模式准备超时，请稍后重试或使用外部播放器", StatusCodes.Status504GatewayTimeout, prepareMs, probeMs);
        }
        if (probe.Duration > 0 && safeStart >= probe.Duration - 1)
        {
            safeStart = Math.Max(0, probe.Duration - 2);
        }

        if (audioIndex is int selected)
        {
            if (selected < 0 || probe.AudioTracks is { } tracks && selected >= tracks.Length)
                return Finish(trace, "none", "invalid_audio", null, "音轨索引无效", StatusCodes.Status400BadRequest, prepareMs, probeMs);
            probe = probe with { AudioCodec = probe.AudioTracks?[selected] ?? "unknown" };
        }
        var mode = ResolveMode(probe, normProfile);
        if ((mode == "remux" || mode == "remux-audio") && !allowRemux)
        {
            return Finish(trace, "none", "remux_disabled", null, "已在设置中关闭无损切片（Remux），请使用原画直连或外部播放器", StatusCodes.Status409Conflict, prepareMs, probeMs);
        }
        if (mode == "transcode" && !allowTranscode)
        {
            return Finish(trace, "none", "transcode_disabled", null, "该视频需要实时重编码，但已在设置中关闭转码（仅允许无损切片）。建议点击「外部播放」使用硬解播放器", StatusCodes.Status409Conflict, prepareMs, probeMs);
        }
        var safeAudioIndex = audioIndex is >= 0 ? audioIndex : null;
        var binding = GetRemoteConfigSnapshotInternal();
        var plan = tuning ?? HlsTranscodeTuning.Default;
        var reuseKey = $"{sourceKey}|{plan}|{allowRemux}|{allowTranscode}|{binding.Enabled}|{binding.WorkerBase}|{binding.PlaybackMode}";
        var sessionId = ComputeSessionId(reuseKey, normProfile, safeStart, mode, safeAudioIndex);
        var normalizedReplace = !string.IsNullOrWhiteSpace(replaceSessionId) && SessionIdRegex.IsMatch(replaceSessionId.Trim())
            ? replaceSessionId.Trim()
            : null;
        if (normalizedReplace is not null && string.Equals(normalizedReplace, sessionId, StringComparison.Ordinal))
        {
            normalizedReplace = null;
        }

        // 短锁仅合并同键创建与预留名额；所有探测/远端等待/本机首片均在锁外执行。
        StartFlight flight;
        var queueStartMs = trace.ElapsedMs;
        lock (_scheduleLock)
        {
            if (_inFlightStarts.TryGetValue(sessionId, out var existingFlight))
            {
                flight = existingFlight;
                flight.Waiters++;
            }
            else
            {
                var active = 0;
                foreach (var kv in _sessions)
                {
                    if (kv.Value.Exited) continue;
                    if (string.Equals(kv.Key, sessionId, StringComparison.Ordinal)) continue;
                    if (normalizedReplace is not null && string.Equals(kv.Key, normalizedReplace, StringComparison.Ordinal)) continue;
                    active++;
                }
                if (active + _reservedSlots >= MaxConcurrentSessions)
                {
                    return Finish(trace, "none", "capacity_full", null, "并发流畅播放会话已满，请稍后重试或使用原画播放", StatusCodes.Status429TooManyRequests, prepareMs, probeMs);
                }
                flight = new StartFlight(sessionId, normalizedReplace, authToken, physicalPath, mode, normProfile, safeStart, probe, safeAudioIndex, allowRemux, allowTranscode, trace)
                {
                    SourceKey = sourceKey,
                    FfmpegPath = detection.FfmpegPath,
                    DetectionAvailable = detection.Available,
                    DetectionMessage = detection.Message,
                    Binding = binding,
                    Tuning = plan,
                };
                flight.Waiters = 1;
                _reservedSlots++;
                _inFlightStarts[sessionId] = flight;
                flight.Task = Task.Run(() => RunFlightAsync(flight));
            }
        }

        (HlsSession? Session, string? Error, int Status, string Route, string Result) outcome;
        var cancelledByCaller = false;
        try
        {
            using var waitCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            var remaining = trace.Remaining;
            if (remaining > TimeSpan.Zero) waitCts.CancelAfter(remaining);
            else waitCts.Cancel();
            outcome = await flight.Task.WaitAsync(waitCts.Token);
        }
        catch (OperationCanceledException)
        {
            if (ct.IsCancellationRequested)
            {
                outcome = (null, "已取消流畅播放请求", StatusHlsClientClosed, "none", "cancelled");
            }
            else
            {
                outcome = (null, "流畅模式准备超时，请稍后重试或使用外部播放器", StatusCodes.Status504GatewayTimeout, "none", "timeout");
            }
            cancelledByCaller = true;
        }
        catch (Exception)
        {
            outcome = (null, "流畅模式会话创建失败", StatusCodes.Status500InternalServerError, "none", "exception");
        }
        finally
        {
            var earlyResult = ReleaseWaiter(flight, cancelledByCaller);
            if (cancelledByCaller && earlyResult is { } orphanOutcome)
            {
                CleanupIfAbandoned(flight, orphanOutcome);
            }
        }

        var scheduleWaitMs = Math.Max(0, trace.ElapsedMs - queueStartMs);
        if (outcome.Session is null)
        {
            var resultLog = outcome.Result;
            return Finish(trace, outcome.Route, resultLog, null, outcome.Error, outcome.Status,
                prepareMs, probeMs, scheduleWaitMs, flight.CreateMs, flight.ReadyMs);
        }
        outcome.Session.LastRequestId = trace.RequestId;
        outcome.Session.Touch();
        var timings = CreateTimings(trace, outcome.Route, outcome.Result, prepareMs, probeMs, scheduleWaitMs, flight.CreateMs, flight.ReadyMs);
        var response = BuildResponse(outcome.Session, authToken, timings);
        StoreAndLog(timings);
        return (response, null, StatusCodes.Status200OK);
    }

    private HlsPhaseTimings CreateTimings(
        HlsRequestTrace trace, string route, string result,
        long prepareMs, long probeMs, long scheduleWaitMs, long createMs, long readyMs) => new(
        trace.RequestId, route, result, prepareMs, probeMs, scheduleWaitMs, createMs, readyMs, trace.ElapsedMs, trace.BudgetMs,
        trace.ControllerMs, trace.CheckMs, trace.DetectMs, trace.SourceMs,
        trace.PollCount, trace.PollWaitMs, trace.FirstPollMs,
        trace.WorkerCreateMs, trace.WorkerSourceProbeMs, trace.WorkerCapsMs, trace.WorkerSpawnMs,
        trace.WorkerFirstPlaylistMs, trace.WorkerFirstSegmentMs, trace.WorkerFirstSegmentBytes);

    private void StoreAndLog(HlsPhaseTimings timings)
    {
        StoreTimings(timings);
        _logger.LogInformation(
            "HLS request {RequestId} route={Route} result={Result} prepareMs={PrepareMs} probeMs={ProbeMs} scheduleWaitMs={ScheduleWaitMs} createMs={CreateMs} readyMs={ReadyMs} totalMs={TotalMs} budgetMs={BudgetMs}",
            timings.RequestId, timings.Route, timings.Result, timings.PrepareMs, timings.ProbeMs, timings.ScheduleWaitMs,
            timings.CreateMs, timings.ReadyMs, timings.TotalMs, timings.BudgetMs);
        _logger.LogInformation(
            "HLS trace {RequestId} controllerMs={ControllerMs} checkMs={CheckMs} detectMs={DetectMs} sourceMs={SourceMs} polls={PollCount} pollWaitMs={PollWaitMs} firstPollMs={FirstPollMs} workerCreateMs={WorkerCreateMs} workerProbeMs={WorkerSourceProbeMs} workerCapsMs={WorkerCapsMs} workerSpawnMs={WorkerSpawnMs} workerFirstPlaylistMs={WorkerFirstPlaylistMs} workerFirstSegmentMs={WorkerFirstSegmentMs} workerFirstSegmentBytes={WorkerFirstSegmentBytes}",
            timings.RequestId, timings.ControllerMs, timings.CheckMs, timings.DetectMs, timings.SourceMs,
            timings.PollCount, timings.PollWaitMs, timings.FirstPollMs, timings.WorkerCreateMs,
            timings.WorkerSourceProbeMs, timings.WorkerCapsMs, timings.WorkerSpawnMs,
            timings.WorkerFirstPlaylistMs, timings.WorkerFirstSegmentMs, timings.WorkerFirstSegmentBytes);
    }

    private static TimeSpan CapStage(TimeSpan cap, HlsRequestTrace trace)
    {
        var remaining = trace.Remaining;
        if (remaining <= TimeSpan.Zero) return TimeSpan.Zero;
        return remaining < cap ? remaining : cap;
    }

    private (HlsSessionResponse? Response, string? Error, int StatusCode) Finish(
        HlsRequestTrace trace,
        string route,
        string result,
        HlsSessionResponse? response,
        string? error,
        int statusCode,
        long prepareMs = 0,
        long probeMs = 0,
        long scheduleWaitMs = 0,
        long createMs = 0,
        long readyMs = 0)
    {
        var timings = CreateTimings(trace, route, result, prepareMs, probeMs, scheduleWaitMs, createMs, readyMs);
        StoreAndLog(timings);
        return response is null ? (null, error, statusCode) : (response, null, statusCode);
    }

    /// <summary>记录控制器早于服务调用即失败的匿名请求耗时（不包含路径/票据）。</summary>
    public void RecordRejectedRequest(HlsRequestTrace trace, string result)
    {
        Finish(trace, "none", result, null, null, StatusCodes.Status400BadRequest);
    }

    private void StoreTimings(HlsPhaseTimings timings)
    {
        if (_requestTimings.Count > 256) _requestTimings.Clear();
        _requestTimings[timings.RequestId] = timings;
    }

    public HlsPhaseTimings? GetRequestTimings(string requestId)
    {
        if (string.IsNullOrWhiteSpace(requestId) || requestId.Length > 32) return null;
        return _requestTimings.TryGetValue(requestId, out var timings) ? timings : null;
    }

    private (HlsSession? Session, string? Error, int Status, string Route, string Result)? ReleaseWaiter(StartFlight flight, bool callerCancelled)
    {
        var cancelFlight = false;
        var lastWaiter = false;
        lock (_scheduleLock)
        {
            if (flight.Waiters > 0) flight.Waiters--;
            lastWaiter = flight.Waiters <= 0;
            if (callerCancelled && lastWaiter)
            {
                cancelFlight = true;
                flight.Abandoned = true;
                if (_inFlightStarts.TryGetValue(flight.SessionId, out var current) && ReferenceEquals(current, flight))
                {
                    _inFlightStarts.Remove(flight.SessionId);
                }
            }
        }
        if (cancelFlight)
        {
            try { flight.Cts.Cancel(); } catch { }
            var task = flight.Task;
            task?.ContinueWith(t =>
            {
                if (t.IsCompletedSuccessfully) CleanupIfAbandoned(flight, t.Result);
            }, TaskScheduler.Default);
        }
        if (lastWaiter && flight.Task is { IsCompletedSuccessfully: true } done)
        {
            try { return done.GetAwaiter().GetResult(); } catch { return null; }
        }
        return null;
    }

    private async Task<(HlsSession? Session, string? Error, int Status, string Route, string Result)> RunFlightAsync(StartFlight flight)
    {
        var outcome = await RunFlightCoreAsync(flight);
        if (outcome.Session is { } session)
        {
            var cleaned = CleanupIfAbandoned(flight, outcome);
            bool abandoned;
            lock (_scheduleLock) { abandoned = flight.Abandoned; }
            if (cleaned || abandoned)
            {
                return (null, "已取消流畅播放请求", StatusHlsClientClosed, outcome.Route, "cancelled");
            }
            GC.KeepAlive(session);
        }
        return outcome;
    }

    private static void StopPendingSession(StartFlight flight)
    {
        var pending = flight.PendingSession;
        flight.PendingSession = null;
        if (pending is null) return;
        pending.Killed = true;
        TryKillProcess(pending.Process);
        try { pending.Process?.Dispose(); } catch { }
        pending.Process = null;
        TryDeleteDirectory(pending.DirectoryPath);
    }

    private bool CleanupIfAbandoned(StartFlight flight, (HlsSession? Session, string? Error, int Status, string Route, string Result) outcome)
    {
        if (outcome.Session is not { } session) return false;
        lock (_scheduleLock)
        {
            if (!flight.Abandoned || flight.OrphanCleaned != 0) return flight.Abandoned;
            flight.OrphanCleaned = 1;
        }
        if (!_sessions.ContainsKey(session.Id)) _sessions[session.Id] = session;
        StopSession(session.Id, deleteDir: !session.IsRemote);
        return true;
    }

    private async Task<(HlsSession? Session, string? Error, int Status, string Route, string Result)> RunFlightCoreAsync(StartFlight flight)
    {
        var trace = flight.Trace;
        var released = false;
        try
        {
            var ct = flight.Cts.Token;
            if (!string.IsNullOrEmpty(flight.ReplaceSessionId))
            {
                StopSession(flight.ReplaceSessionId, deleteDir: false);
            }

            if (_sessions.TryGetValue(flight.SessionId, out var existing))
            {
                if (existing.IsRemote)
                {
                    var alive = await IsRemoteSessionReadyAsync(existing.Binding!, existing.RemoteSessionId!, ct, CapStage(RemoteReuseCheckCap, trace));
                    if (alive)
                    {
                        existing.Touch();
                        return (existing, null, StatusCodes.Status200OK, "remote", "reused");
                    }
                    StopSession(flight.SessionId, deleteDir: false);
                }
                else
                {
                    var playlist = Path.Combine(existing.DirectoryPath, "index.m3u8");
                    if (HasPlayableSegment(playlist))
                    {
                        existing.Touch();
                        return (existing, null, StatusCodes.Status200OK, "local", "reused");
                    }
                    if (existing.Exited)
                    {
                        StopSession(flight.SessionId, deleteDir: true);
                    }
                }
            }

            if (trace.Remaining <= MinStageBudget)
            {
                return (null, "流畅模式准备超时，请稍后重试或使用外部播放器", StatusCodes.Status504GatewayTimeout, "none", "timeout");
            }

            RemoteHlsState? lastRemote = null;
            var remoteFallbackReason = string.Empty;
            if (IsRemoteConfigured)
            {
                var remoteResult = await TryStartRemoteSessionAsync(
                    flight.PhysicalPath, flight.SourceKey, flight.SessionId, flight.Mode, flight.Profile, flight.StartOffset,
                    flight.AllowRemux, flight.AllowTranscode, flight.Probe, flight.AudioIndex, ct, trace, flight);
                remoteFallbackReason = remoteResult.FallbackReason;
                lastRemote = remoteResult.Last;
                var remoteSession = remoteResult.Session;
                if (remoteSession is not null)
                {
                    _sessions[flight.SessionId] = remoteSession;
                    remoteSession.Touch();
                    return (remoteSession, null, StatusCodes.Status200OK, "remote", "created");
                }
            }

            if (trace.Remaining < MinLocalFallbackBudget)
            {
                return (null, "流畅模式准备超时，请稍后重试或使用外部播放器", StatusCodes.Status504GatewayTimeout, "none", "budget_exhausted");
            }

            if (!flight.DetectionAvailable)
            {
                return (null, flight.DetectionMessage.Length > 0 ? flight.DetectionMessage : "未检测到 ffmpeg，无法开启流畅模式", StatusCodes.Status503ServiceUnavailable, "none", "ffmpeg_unavailable");
            }

            Directory.CreateDirectory(_cacheRoot);
            CleanupCacheIfOversized();

            var sessionDir = Path.Combine(_cacheRoot, flight.SessionId);
            if (Directory.Exists(sessionDir))
            {
                try { Directory.Delete(sessionDir, recursive: true); } catch { }
            }
            Directory.CreateDirectory(sessionDir);

            var session = new HlsSession
            {
                Id = flight.SessionId,
                SourceKey = flight.SourceKey,
                DirectoryPath = sessionDir,
                Mode = flight.Mode,
                Profile = flight.Profile,
                StartOffset = flight.StartOffset,
                Probe = flight.Probe,
                AudioIndex = flight.AudioIndex,
                RemoteFallbackReason = remoteFallbackReason,
                RemoteState = lastRemote,
            };

            var localTimer = Stopwatch.StartNew();
            var started = StartFfmpegProcess(flight.FfmpegPath, flight.PhysicalPath, session);
            if (!started)
            {
                TryDeleteDirectory(sessionDir);
                return (null, session.LastError ?? "启动 ffmpeg 切片进程失败", StatusCodes.Status500InternalServerError, "local", "start_failed");
            }

            flight.PendingSession = session;
            var playlistPath = Path.Combine(sessionDir, "index.m3u8");
            var ready = await WaitForFirstSegmentAsync(session, playlistPath, ct, CapStage(LocalFirstSegmentCap, trace));
            if (!ready)
            {
                var err = session.LastError;
                StopPendingSession(flight);
                if (ct.IsCancellationRequested)
                {
                    return (null, "已取消流畅播放请求", StatusHlsClientClosed, "local", "cancelled");
                }
                return (null, string.IsNullOrWhiteSpace(err) ? "流畅模式切片初始化超时，请稍后重试或使用外部播放器" : err, StatusCodes.Status504GatewayTimeout, "local", "timeout");
            }

            session.LocalReadyMs = localTimer.ElapsedMilliseconds;
            session.Touch();
            _sessions[flight.SessionId] = session;
            flight.PendingSession = null;
            return (session, null, StatusCodes.Status200OK, "local", "created");
        }
        catch (OperationCanceledException)
        {
            StopPendingSession(flight);
            return (null, "已取消流畅播放请求", StatusHlsClientClosed, "none", "cancelled");
        }
        catch (Exception)
        {
            StopPendingSession(flight);
            return (null, "流畅模式会话创建失败", StatusCodes.Status500InternalServerError, "none", "exception");
        }
        finally
        {
            lock (_scheduleLock)
            {
                if (!released)
                {
                    released = true;
                    if (_inFlightStarts.TryGetValue(flight.SessionId, out var current) && ReferenceEquals(current, flight))
                    {
                        _inFlightStarts.Remove(flight.SessionId);
                    }
                    if (_reservedSlots > 0) _reservedSlots--;
                }
            }
        }
    }

    public IResult ServeSegment(string sessionId, string fileName, string? authToken, CancellationToken requestAborted = default)
    {
        if (string.IsNullOrWhiteSpace(sessionId) || !SessionIdRegex.IsMatch(sessionId))
        {
            return Results.BadRequest(new MessageResponse("无效的 HLS 会话标识"));
        }
        if (string.IsNullOrWhiteSpace(fileName) || !SegmentFileRegex.IsMatch(fileName))
        {
            return Results.BadRequest(new MessageResponse("无效的 HLS 切片文件名"));
        }
        if (!_sessions.TryGetValue(sessionId, out var session))
        {
            return Results.NotFound(new MessageResponse("HLS 会话已过期或已关闭"));
        }

        session.Touch();
        if (session.IsRemote)
        {
            return ServeRemote(session, fileName, authToken, requestAborted);
        }

        var fullPath = Path.Combine(session.DirectoryPath, fileName);
        if (!System.IO.File.Exists(fullPath))
        {
            return Results.NotFound(new MessageResponse("切片尚未生成"));
        }

        if (string.Equals(fileName, "index.m3u8", StringComparison.Ordinal))
        {
            var raw = System.IO.File.ReadAllText(fullPath, Encoding.UTF8);
            var rewritten = RewritePlaylist(raw, sessionId, authToken);
            return Results.Text(rewritten, "application/vnd.apple.mpegurl", Encoding.UTF8);
        }

        return Results.File(fullPath, "video/mp2t", enableRangeProcessing: false);
    }

    private IResult ServeRemote(HlsSession session, string fileName, string? authToken, CancellationToken requestAborted)
    {
        var remoteId = session.RemoteSessionId!;
        var contentType = Path.GetExtension(fileName) switch
        {
            ".mp4" => "video/mp4",
            ".m4s" => "video/iso.segment",
            _ => "video/mp2t"
        };
        if (fileName != "index.m3u8" && TryGetCachedSegment(session.Id, fileName, out var cachedSegment))
        {
            return Results.Bytes(cachedSegment, contentType);
        }
        if (string.Equals(fileName, "index.m3u8", StringComparison.Ordinal))
        {
            var nowTicks = DateTime.UtcNow.Ticks;
            if (session.CachedPlaylist is { Length: > 0 } cached
                && (nowTicks - session.CachedPlaylistTicks) < TimeSpan.FromMilliseconds(350).Ticks)
            {
                return Results.Text(RewritePlaylist(cached, session.Id, authToken), "application/vnd.apple.mpegurl", Encoding.UTF8);
            }
            return Results.Stream(async outStream =>
            {
                try
                {
                    using var req = CreateWorkerRequest(session.Binding!, HttpMethod.Get, $"/v1/hls/sessions/{remoteId}/playlist.m3u8");
                    using var cts = CancellationTokenSource.CreateLinkedTokenSource(requestAborted);
                    cts.CancelAfter(TimeSpan.FromSeconds(8));
                    using var resp = await _remoteHttp.SendAsync(req, HttpCompletionOption.ResponseContentRead, cts.Token);
                    if (!resp.IsSuccessStatusCode) return;
                    var raw = await resp.Content.ReadAsStringAsync(cts.Token);
                    session.CachedPlaylist = raw;
                    session.CachedPlaylistTicks = DateTime.UtcNow.Ticks;
                    var rewritten = RewritePlaylist(raw, session.Id, authToken);
                    var bytes = Encoding.UTF8.GetBytes(rewritten);
                    await outStream.WriteAsync(bytes, cts.Token);
                    await outStream.FlushAsync(cts.Token);
                }
                catch
                {
                    // 上游不可用或客户端中断
                }
            }, "application/vnd.apple.mpegurl");
        }

        return Results.Stream(async outStream =>
        {
            try
            {
                using var req = CreateWorkerRequest(session.Binding!, HttpMethod.Get, $"/v1/hls/sessions/{remoteId}/segments/{fileName}");
                using var cts = CancellationTokenSource.CreateLinkedTokenSource(requestAborted);
                cts.CancelAfter(TimeSpan.FromSeconds(30));
                using var resp = await _remoteHttp.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cts.Token);
                if (!resp.IsSuccessStatusCode) return;
                var declaredLength = resp.Content.Headers.ContentLength;
                if (declaredLength is > MaxCachedSegmentBytes)
                {
                    await using var upstream = await resp.Content.ReadAsStreamAsync(cts.Token);
                    await upstream.CopyToAsync(outStream, cts.Token);
                    await outStream.FlushAsync(cts.Token);
                    return;
                }
                await using var source = await resp.Content.ReadAsStreamAsync(cts.Token);
                using var buffer = new MemoryStream(declaredLength is > 0 and <= MaxCachedSegmentBytes ? (int)declaredLength : 64 * 1024);
                var chunk = new byte[64 * 1024];
                var buffered = true;
                while (true)
                {
                    var read = await source.ReadAsync(chunk, cts.Token);
                    if (read <= 0) break;
                    if (buffer.Length + read > MaxCachedSegmentBytes)
                    {
                        buffered = false;
                        await outStream.WriteAsync(buffer.GetBuffer().AsMemory(0, (int)buffer.Length), cts.Token);
                        await outStream.WriteAsync(chunk.AsMemory(0, read), cts.Token);
                        await source.CopyToAsync(outStream, cts.Token);
                        await outStream.FlushAsync(cts.Token);
                        return;
                    }
                    buffer.Write(chunk, 0, read);
                }
                if (buffered && buffer.Length > 0)
                {
                    var data = buffer.ToArray();
                    PutCachedSegment(session.Id, fileName, data);
                    await outStream.WriteAsync(data, cts.Token);
                    await outStream.FlushAsync(cts.Token);
                }
            }
            catch
            {
                // 上游不可用或客户端中断：保持连接优雅结束，由前端/播放器决定是否重建会话。
            }
        }, contentType);
    }

    public bool StopSession(string sessionId, bool deleteDir = false)
    {
        if (string.IsNullOrWhiteSpace(sessionId) || !SessionIdRegex.IsMatch(sessionId)) return false;
        if (!_sessions.TryRemove(sessionId, out var session)) return false;

        session.Killed = true;
        if (session.IsRemote)
        {
            PurgeSegmentCache(session.Id);
            TryDeleteRemoteSession(session.Binding!, session.RemoteSessionId!);
        }
        TryKillProcess(session.Process);
        session.Process?.Dispose();
        session.Process = null;
        if (deleteDir) TryDeleteDirectory(session.DirectoryPath);
        return true;
    }

    public static string RewritePlaylist(string content, string sessionId, string? resourceTicket)
    {
        var ticketSuffix = string.IsNullOrWhiteSpace(resourceTicket)
            ? string.Empty
            : $"&ticket={Uri.EscapeDataString(resourceTicket)}";
        var sb = new StringBuilder(content.Length + 256);
        foreach (var rawLine in content.Split('\n'))
        {
            var line = rawLine.TrimEnd('\r');
            if (line.StartsWith("#EXT-X-MAP:", StringComparison.Ordinal))
            {
                // fMP4's initialization segment is an attribute, not a media URI line.
                var attr = line.IndexOf("URI=\"", StringComparison.Ordinal);
                if (attr >= 0)
                {
                    var start = attr + 5;
                    var end = line.IndexOf('"', start);
                    if (end > start && line[start..end] is "segments/init.mp4" or "init.mp4")
                        line = line[..start] + $"/api/Files/Hls/Stream?session={sessionId}&file=init.mp4{ticketSuffix}" + line[end..];
                }
            }
            if (line.Length > 0 && !line.StartsWith('#'))
            {
                var m = RemoteSegmentLineRegex.Match(line.Trim());
                if (m.Success)
                {
                    sb.Append("/api/Files/Hls/Stream?session=")
                      .Append(sessionId)
                      .Append("&file=")
                      .Append(Uri.EscapeDataString(m.Groups[1].Value))
                      .Append(ticketSuffix)
                      .Append('\n');
                    continue;
                }
            }
            if (line.Length > 0 && !line.StartsWith('#') && SegmentFileRegex.IsMatch(line))
            {
                sb.Append("/api/Files/Hls/Stream?session=")
                  .Append(sessionId)
                  .Append("&file=")
                  .Append(Uri.EscapeDataString(line))
                  .Append(ticketSuffix)
                  .Append('\n');
            }
            else
            {
                sb.Append(line).Append('\n');
            }
        }
        return sb.ToString();
    }

    public static string ResolveMode(MediaProbeInfo probe, string profile)
    {
        if (string.IsNullOrWhiteSpace(probe.VideoCodec)) return "transcode";
        var v = probe.VideoCodec.ToLowerInvariant();
        var a = (probe.AudioCodec ?? string.Empty).ToLowerInvariant();
        var videoOk = v == "h264" && probe.Width <= 1920 && probe.Height <= 1920;
        if (!videoOk || probe.Hdr || probe.PixelFormat is not ("" or "yuv420p" or "yuvj420p")) return "transcode";
        return (string.IsNullOrEmpty(a) || a == "aac") ? "remux" : "remux-audio";
    }

    public static bool ShouldRemux(MediaProbeInfo probe, string profile)
        => ResolveMode(probe, profile) == "remux";

    public bool RenewPlayback(string sessionId)
    {
        if (!_sessions.TryGetValue(sessionId, out var session) || session.Killed) return false;
        session.Touch();
        return true;
    }

    /// <summary>获取受限白名单 HLS 会话诊断信息（含远端失败本机回退原因）。</summary>
    public async Task<System.Text.Json.Nodes.JsonObject?> GetHlsDiagnosticsAsync(string sessionId, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(sessionId) || !SessionIdRegex.IsMatch(sessionId)) return null;
        if (!_sessions.TryGetValue(sessionId, out var session)) return null;
        if (session.IsRemote)
        {
            try
            {
                using var req = CreateWorkerRequest(session.Binding!, HttpMethod.Get, $"/v1/hls/sessions/{session.RemoteSessionId}");
                using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
                cts.CancelAfter(TimeSpan.FromSeconds(4));
                using var resp = await _remoteHttp.SendAsync(req, HttpCompletionOption.ResponseContentRead, cts.Token);
                if (resp.IsSuccessStatusCode)
                {
                    var json = await resp.Content.ReadAsStringAsync(cts.Token);
                    var parsed = ParseHlsSession(json);
                    if (parsed is not null)
                    {
                        var diag = BuildRemoteDiagnostics(parsed.Value, session.WorkerHost);
                        AttachRequestTimings(diag, session);
                        return diag;
                    }
                }
            }
            catch
            {
                // fall through to cached snapshot
            }
            if (session.RemoteState is RemoteHlsState cached)
            {
                var snapshot = BuildRemoteDiagnostics(cached, session.WorkerHost);
                snapshot["stale"] = true;
                AttachRequestTimings(snapshot, session);
                return snapshot;
            }
        }
        var localDiagnostics = new System.Text.Json.Nodes.JsonObject
        {
            ["route"] = "local",
            ["node"] = Environment.MachineName,
            ["encoder"] = session.Mode switch { "remux" => "copy", "remux-audio" => "copy+audio", _ => "libx264" },
            ["decoder"] = session.Mode == "transcode" ? "software" : "copy",
            ["fallbackReason"] = session.RemoteFallbackReason,
            ["attempts"] = DiagnosticAttempts(session.RemoteState?.Attempts ?? default),
            ["progress"] = new System.Text.Json.Nodes.JsonObject
            {
                ["speed"] = session.LocalSpeed,
                ["readyMs"] = session.LocalReadyMs,
            },
            ["paused"] = false,
            ["cooldownSeconds"] = Math.Max(0, Math.Ceiling((session.RemoteState?.CooldownSeconds ?? 0) - (DateTime.UtcNow - session.CreatedUtc).TotalSeconds)),
            ["audioEncoder"] = session.Mode == "remux" ? (session.Probe.AudioCodec ?? string.Empty) : "aac",
            ["hdrTonemap"] = session.Probe.Hdr,
        };
        AttachRequestTimings(localDiagnostics, session);
        return localDiagnostics;
    }

    private void AttachRequestTimings(System.Text.Json.Nodes.JsonObject diagnostics, HlsSession session)
    {
        if (!string.IsNullOrEmpty(session.SourceKey))
            diagnostics["filePath"] = session.SourceKey;
        var cfg = session.Binding ?? GetRemoteConfigSnapshotInternal();
        if (cfg.Enabled && cfg.WorkerBase.Length > 0)
            diagnostics["targetNode"] = cfg.WorkerBase;
        if (string.IsNullOrEmpty(session.LastRequestId)) return;
        var timings = GetRequestTimings(session.LastRequestId);
        if (timings is null) return;
        diagnostics["request"] = new System.Text.Json.Nodes.JsonObject
        {
            ["requestId"] = timings.RequestId,
            ["route"] = timings.Route,
            ["result"] = timings.Result,
            ["prepareMs"] = timings.PrepareMs,
            ["probeMs"] = timings.ProbeMs,
            ["scheduleWaitMs"] = timings.ScheduleWaitMs,
            ["createMs"] = timings.CreateMs,
            ["readyMs"] = timings.ReadyMs,
            ["totalMs"] = timings.TotalMs,
            ["budgetMs"] = timings.BudgetMs,
            ["controllerMs"] = timings.ControllerMs,
            ["checkMs"] = timings.CheckMs,
            ["detectMs"] = timings.DetectMs,
            ["sourceMs"] = timings.SourceMs,
            ["pollCount"] = timings.PollCount,
            ["pollWaitMs"] = timings.PollWaitMs,
            ["firstPollMs"] = timings.FirstPollMs,
            ["workerCreateMs"] = timings.WorkerCreateMs,
            ["workerSourceProbeMs"] = timings.WorkerSourceProbeMs,
            ["workerCapsMs"] = timings.WorkerCapsMs,
            ["workerSpawnMs"] = timings.WorkerSpawnMs,
            ["workerFirstPlaylistMs"] = timings.WorkerFirstPlaylistMs,
            ["workerFirstSegmentMs"] = timings.WorkerFirstSegmentMs,
            ["workerFirstSegmentBytes"] = timings.WorkerFirstSegmentBytes,
        };
    }

    private static System.Text.Json.Nodes.JsonArray DiagnosticAttempts(JsonElement attempts)
    {
        var result = new System.Text.Json.Nodes.JsonArray();
        if (attempts.ValueKind != JsonValueKind.Array) return result;
        foreach (var item in attempts.EnumerateArray().Take(8))
            result.Add(DiagnosticFields(item, ["decoder", "encoder", "reason", "frames", "errorClass"]));
        return result;
    }

    private static System.Text.Json.Nodes.JsonObject DiagnosticFields(JsonElement source, string[] keys)
    {
        var result = new System.Text.Json.Nodes.JsonObject();
        if (source.ValueKind != JsonValueKind.Object) return result;
        foreach (var key in keys)
        {
            if (!source.TryGetProperty(key, out var value)) continue;
            if (value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out var n)) result[key] = n;
            if (value.ValueKind == JsonValueKind.String && value.GetString() is { Length: <= 80 } text &&
                text.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '.' or '-')) result[key] = text;
        }
        return result;
    }

    private System.Text.Json.Nodes.JsonObject BuildRemoteDiagnostics(RemoteHlsState state, string node)
    {
        var obj = new System.Text.Json.Nodes.JsonObject
        {
            ["route"] = "remote",
            ["formatRoute"] = state.FormatRoute,
            ["node"] = node,
            ["encoder"] = state.Encoder ?? string.Empty,
            ["decoder"] = state.Decoder ?? string.Empty,
            ["fallbackReason"] = state.FallbackReason ?? string.Empty,
            ["paused"] = state.Paused,
            ["cooldownSeconds"] = state.CooldownSeconds,
            ["audioEncoder"] = state.AudioEncoder ?? string.Empty,
            ["hdrTonemap"] = state.HdrTonemap,
        };
        obj["attempts"] = DiagnosticAttempts(state.Attempts);
        obj["progress"] = DiagnosticFields(state.Progress, ["frame", "speed", "encodedSeconds", "segmentCount", "firstVideoPtsUs", "readyMs", "firstFrameMs", "out_time_us", "errorClass"]);
        obj["timings"] = DiagnosticFields(state.Timings, ["validateMs", "capsMs", "planMs", "sourceProbeMs", "createMs",
            "engineStartMs", "ffmpegSpawnMs", "firstFrameMs", "firstPlaylistMs", "firstSegmentMs", "firstSegmentBytes", "attemptMs", "elapsedMs"]);
        return obj;
    }

    private HlsSessionResponse BuildResponse(HlsSession session, string? resourceTicket, HlsPhaseTimings? timings = null)
    {
        var ticketSuffix = string.IsNullOrWhiteSpace(resourceTicket)
            ? string.Empty
            : $"&ticket={Uri.EscapeDataString(resourceTicket)}";
        var url = $"/api/Files/Hls/Stream?session={session.Id}&file=index.m3u8{ticketSuffix}";
        var message = session.Mode switch
        {
            "remux" => "秒级无损重封装流畅流",
            "remux-audio" => "视频无损 + 音频转 AAC 流畅流",
            _ => "实时转码流畅流",
        };
        if (session.IsRemote && !string.IsNullOrWhiteSpace(session.RemoteEncoder))
        {
            var enc = session.RemoteEncoder.Trim();
            var dec = (session.RemoteDecoder ?? string.Empty).Trim();
            message = dec.Length > 0 ? $"远程转码 ({dec} → {enc})" : $"远程转码 ({enc})";
        }
        var cfg = session.Binding ?? GetRemoteConfigSnapshotInternal();
        var decision = _routingStrategy.Decide(new PlaybackRoutingContext(
            IsRemoteSession: session.IsRemote,
            RemoteSessionId: session.RemoteSessionId ?? string.Empty,
            PlaybackTicket: session.RemotePlaybackTicket,
            PlaybackMode: cfg.PlaybackMode,
            PublicBaseUrl: cfg.PublicBase,
            WorkerBaseUrl: cfg.WorkerBase,
            ProxyPlaylistUrl: url,
            ClientIsHttps: false));
        return new HlsSessionResponse(
            SessionId: session.Id,
            PlaylistUrl: url,
            Duration: session.Probe.Duration,
            Width: session.Probe.Width,
            Height: session.Probe.Height,
            Mode: session.Mode,
            Profile: session.Profile,
            VideoCodec: session.Probe.VideoCodec,
            AudioCodec: session.Probe.AudioCodec,
            StartOffset: session.StartOffset,
            Ready: true,
            Message: message,
            RequestId: timings?.RequestId ?? string.Empty,
            Route: timings?.Route ?? (session.IsRemote ? "remote" : "local"),
            Timings: timings is null ? null : new HlsTimingSummary(
                timings.PrepareMs, timings.ProbeMs, timings.ScheduleWaitMs, timings.CreateMs, timings.ReadyMs,
                timings.TotalMs, timings.BudgetMs, timings.ControllerMs, timings.CheckMs, timings.DetectMs,
                timings.SourceMs, timings.PollCount, timings.PollWaitMs, timings.FirstPollMs,
                timings.WorkerCreateMs, timings.WorkerSourceProbeMs, timings.WorkerCapsMs, timings.WorkerSpawnMs,
                timings.WorkerFirstPlaylistMs, timings.WorkerFirstSegmentMs, timings.WorkerFirstSegmentBytes),
            DirectPlaylistUrl: decision.DirectPlaylistUrl,
            ProxyPlaylistUrl: decision.ProxyPlaylistUrl,
            PlaybackRoute: decision.PlaybackRoute,
            FallbackReason: decision.FallbackReason);
    }

    // ---------- 远程转码 Worker 接入（实时 HLS） ----------

    private static string NormalizeBaseUrl(string? raw)
    {
        var value = (raw ?? string.Empty).Trim();
        if (value.Length == 0) return string.Empty;
        return value.TrimEnd('/');
    }

    private static string PresetForMode(string mode, string profile) => mode switch
    {
        "remux" => "remux",
        "remux-audio" => "remux-audio",
        _ => string.Equals(profile, "hd", StringComparison.OrdinalIgnoreCase) ? "hd" : "smooth",
    };

    private static HttpRequestMessage CreateWorkerRequest(WorkerBinding binding, HttpMethod method, string pathAndQuery, string? jsonBody = null)
    {
        var req = new HttpRequestMessage(method, binding.WorkerBase + pathAndQuery);
        req.Headers.TryAddWithoutValidation("X-LWT-Internal-Secret", binding.Token);
        req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        if (jsonBody is not null)
        {
            req.Content = new StringContent(jsonBody, Encoding.UTF8, "application/json");
        }
        return req;
    }

    private async Task<(HlsSession? Session, string FallbackReason, RemoteHlsState? Last)> TryStartRemoteSessionAsync(
        string physicalPath,
        string sourceKey,
        string sessionId,
        string mode,
        string profile,
        double safeStart,
        bool allowRemux,
        bool allowTranscode,
        MediaProbeInfo probe,
        int? audioIndex,
        CancellationToken ct,
        HlsRequestTrace trace,
        StartFlight flight)
    {
        RemoteHlsState? last = null;
        string? remoteId = null;
        var timer = Stopwatch.StartNew();
        var reason = "create_error";
        var accepted = false;
        var cfgSnapshot = flight.Binding;
        try
        {
            var sourceStartedMs = trace.ElapsedMs;
            var source = CreateRemoteSourceCore(physicalPath, RemoteTicketTtlSeconds, skipFileExistsCheck: true, binding: cfgSnapshot);
            trace.SourceMs = Math.Max(0, trace.ElapsedMs - sourceStartedMs);
            if (source is null) { reason = "source_unavailable"; return (null, reason, last); }

            var remainingBeforeCreate = trace.Remaining;
            if (remainingBeforeCreate <= MinStageBudget) { reason = "budget_exhausted"; return (null, reason, last); }

            var preset = PresetForMode(mode, profile);
            var issueTicket = !string.Equals(cfgSnapshot.PlaybackMode, "proxy", StringComparison.OrdinalIgnoreCase);
            var tuning = flight.Tuning ?? HlsTranscodeTuning.Default;
            var (initSec, segSec) = tuning.ResolveSegmentTimings(mode, probe.Width, probe.Height);
            var bodyObj = new System.Text.Json.Nodes.JsonObject
            {
                ["source_url"] = source.SourceUrl,
                ["preset"] = preset,
                ["start"] = safeStart,
                ["init_segment_seconds"] = initSec,
                ["segment_seconds"] = segSec,
                ["segment_mode"] = tuning.ResolveSegmentMode(mode),
                ["container"] = tuning.Container,
                ["video_codec"] = tuning.VideoCodec,
                ["resolution_cap"] = tuning.ResolutionCap,
                ["bitrate_tier"] = tuning.BitrateTier,
                ["hardware_policy"] = tuning.HardwarePolicy,
                ["throttle_ahead_seconds"] = tuning.ThrottleAheadSec,
                ["allow_remux"] = allowRemux,
                ["allow_transcode"] = allowTranscode,
                ["prefer_hw"] = tuning.HardwarePolicy != "software",
                ["issue_playback_ticket"] = issueTicket,
            };
            if (!string.IsNullOrWhiteSpace(probe.VideoCodec))
            {
                bodyObj["source_probe_hint"] = new System.Text.Json.Nodes.JsonObject
                {
                    ["video_codec"] = probe.VideoCodec,
                    ["video_width"] = probe.Width,
                    ["video_height"] = probe.Height,
                    ["audio_codec"] = probe.AudioCodec ?? string.Empty,
                };
            }
            if (audioIndex is int ai) bodyObj["audio_index"] = ai;

            using var createReq = CreateWorkerRequest(cfgSnapshot, HttpMethod.Post, "/v1/hls/sessions", bodyObj.ToJsonString());
            var createCap = RemoteCreateCap < trace.Remaining ? RemoteCreateCap : trace.Remaining;
            using var createCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            createCts.CancelAfter(createCap <= TimeSpan.Zero ? TimeSpan.FromMilliseconds(200) : createCap);
            var createWatch = Stopwatch.StartNew();
            var createResp = await _remoteHttp.SendAsync(createReq, HttpCompletionOption.ResponseContentRead, createCts.Token);
            // 方案 A：当远端节点不支持 mpegts 返回 422 时，自动协商为 fmp4 重试一次，避免无谓回退本机 CPU。
            if ((int)createResp.StatusCode == 422
                && string.Equals(tuning.Container, "mpegts", StringComparison.OrdinalIgnoreCase))
            {
                var negotiated = PreferRemoteFmp4NegotiationStrategy.Instance.Negotiate(
                    new ContainerNegotiationContext("mpegts", StrictContainer: false, WorkerContainers: ["fmp4"]));
                if (negotiated.Negotiated)
                {
                    createResp.Dispose();
                    bodyObj["container"] = negotiated.EffectiveContainer;
                    using var retryReq = CreateWorkerRequest(cfgSnapshot, HttpMethod.Post, "/v1/hls/sessions", bodyObj.ToJsonString());
                    createResp = await _remoteHttp.SendAsync(retryReq, HttpCompletionOption.ResponseContentRead, createCts.Token);
                }
            }
            using var finalCreateResp = createResp;
            if (!finalCreateResp.IsSuccessStatusCode)
            {
                reason = (int)finalCreateResp.StatusCode switch
                {
                    401 or 403 => "worker_auth",
                    415 or 422 => "unsupported_plan",
                    429 => "worker_busy",
                    503 => "worker_unavailable",
                    _ => "create_http_error"
                };
                return (null, reason, last);
            }
            var createJson = await finalCreateResp.Content.ReadAsStringAsync(createCts.Token);
            flight.CreateMs = createWatch.ElapsedMilliseconds;
            trace.WorkerCreateMs = flight.CreateMs;
            var created = ParseHlsSession(createJson);
            if (created is null || string.IsNullOrWhiteSpace(created.Value.Id)) { reason = "create_invalid"; return (null, reason, last); }
            last = created;
            ApplyWorkerTimings(trace, created.Value);
            remoteId = created.Value.Id;
            if (string.Equals(created.Value.State, "failed", StringComparison.OrdinalIgnoreCase))
            {
                reason = "worker_failed";
                return (null, reason, last);
            }

            var readyCap = RemoteReadyCap < trace.Remaining ? RemoteReadyCap : trace.Remaining;
            if (readyCap <= TimeSpan.Zero)
            {
                reason = "budget_exhausted";
                return (null, reason, last);
            }
            using var budget = CancellationTokenSource.CreateLinkedTokenSource(ct);
            budget.CancelAfter(readyCap);
            reason = "poll_error";
            while (true)
            {
                if (string.Equals(created.Value.State, "ready", StringComparison.OrdinalIgnoreCase))
                {
                    accepted = true;
                    flight.ReadyMs = timer.ElapsedMilliseconds;
                    return (new HlsSession
                    {
                        Id = sessionId,
                        SourceKey = sourceKey,
                        DirectoryPath = string.Empty,
                        Mode = mode,
                        Profile = profile,
                        StartOffset = safeStart,
                        Probe = probe,
                        Binding = cfgSnapshot,
                        RemoteSessionId = remoteId,
                        RemotePlaybackTicket = created.Value.PlaybackTicket,
                        RemoteEncoder = created.Value.Encoder,
                        RemoteDecoder = created.Value.Decoder,
                        AudioIndex = audioIndex,
                        RemoteState = created.Value,
                        WorkerHost = createReq.RequestUri?.Host ?? "remote",
                    }, string.Empty, created);
                }
                if (string.Equals(created.Value.State, "failed", StringComparison.OrdinalIgnoreCase))
                {
                    reason = "worker_failed";
                    return (null, reason, last);
                }

                if (budget.IsCancellationRequested) { reason = ct.IsCancellationRequested ? "cancelled" : "ready_timeout"; break; }
                var delayStartedMs = Stopwatch.GetTimestamp();
                if (trace.PollCount > 0)
                {
                    try { await Task.Delay(150, budget.Token); }
                    catch (OperationCanceledException) when (!ct.IsCancellationRequested) { reason = "ready_timeout"; break; }
                }
                var pollStartedMs = Stopwatch.GetTimestamp();
                using var pollReq = CreateWorkerRequest(cfgSnapshot, HttpMethod.Get, $"/v1/hls/sessions/{remoteId}?wait_ready=1&timeout_ms=6000");
                using var pollCts = CancellationTokenSource.CreateLinkedTokenSource(budget.Token);
                pollCts.CancelAfter(TimeSpan.FromSeconds(8));
                HttpResponseMessage response;
                try { response = await _remoteHttp.SendAsync(pollReq, HttpCompletionOption.ResponseContentRead, pollCts.Token); }
                catch (OperationCanceledException) when (!ct.IsCancellationRequested)
                {
                    reason = budget.IsCancellationRequested ? "ready_timeout" : "poll_timeout";
                    break;
                }
                using var pollResp = response;
                if (!pollResp.IsSuccessStatusCode) break;
                var pollJson = await pollResp.Content.ReadAsStringAsync(pollCts.Token);
                trace.PollCount++;
                var pollElapsedMs = (long)Stopwatch.GetElapsedTime(pollStartedMs).TotalMilliseconds;
                trace.PollWaitMs += (long)Stopwatch.GetElapsedTime(delayStartedMs).TotalMilliseconds + pollElapsedMs;
                if (trace.PollCount == 1) trace.FirstPollMs = pollElapsedMs;
                var polled = ParseHlsSession(pollJson);
                if (polled is null) break;
                ApplyWorkerTimings(trace, polled.Value);
                if (polled.Value.Id != remoteId) { reason = "create_invalid"; break; }
                last = created = polled.Value.TicketPresent ? polled :
                    polled.Value with { PlaybackTicket = created.Value.PlaybackTicket };
            }

            return (null, reason, last);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            reason = "cancelled";
            throw;
        }
        catch (OperationCanceledException)
        {
            reason = remoteId is null ? "create_timeout" : "poll_timeout";
            return (null, reason, last);
        }
        catch (HttpRequestException ex) when (ex.HttpRequestError == HttpRequestError.ConnectionError)
        {
            reason = "worker_connection";
            return (null, reason, last);
        }
        catch (Exception)
        {
            reason = "exception";
            return (null, reason, last);
        }
        finally
        {
            if (!accepted)
            {
                if (remoteId is not null) TryDeleteRemoteSession(cfgSnapshot, remoteId);
                _logger.LogInformation("Remote HLS request {RequestId} {Reason} after {ElapsedMs} ms", trace.RequestId, reason, timer.ElapsedMilliseconds);
            }
        }
    }

    private readonly record struct RemoteHlsState(
        string Id,
        string State,
        string Encoder = "",
        string Decoder = "",
        string AudioEncoder = "",
        bool Paused = false,
        double CooldownSeconds = 0,
        bool HdrTonemap = false,
        string FallbackReason = "",
        string FormatRoute = "",
        JsonElement Attempts = default,
        JsonElement Progress = default,
        JsonElement Timings = default,
        string PlaybackTicket = "", bool TicketPresent = false);

    private static void ApplyWorkerTimings(HlsRequestTrace trace, RemoteHlsState state)
    {
        if (state.Timings.ValueKind != JsonValueKind.Object) return;
        trace.WorkerCreateMs = ReadLong(state.Timings, "createMs", trace.WorkerCreateMs);
        trace.WorkerSourceProbeMs = ReadLong(state.Timings, "sourceProbeMs", trace.WorkerSourceProbeMs);
        trace.WorkerCapsMs = ReadLong(state.Timings, "capsMs", trace.WorkerCapsMs);
        trace.WorkerSpawnMs = ReadLong(state.Timings, "ffmpegSpawnMs", trace.WorkerSpawnMs);
        trace.WorkerFirstPlaylistMs = ReadLong(state.Timings, "firstPlaylistMs", trace.WorkerFirstPlaylistMs);
        trace.WorkerFirstSegmentMs = ReadLong(state.Timings, "firstSegmentMs", trace.WorkerFirstSegmentMs);
        trace.WorkerFirstSegmentBytes = ReadLong(state.Timings, "firstSegmentBytes", trace.WorkerFirstSegmentBytes);
    }

    private static long ReadLong(JsonElement obj, string key, long fallback)
        => obj.TryGetProperty(key, out var el) && el.ValueKind == JsonValueKind.Number && el.TryGetInt64(out var value)
            ? value : fallback;

    private static RemoteHlsState? ParseHlsSession(string json)
    {
        try
        {
            using var doc = JsonDocument.Parse(json);
            if (!doc.RootElement.TryGetProperty("session", out var sessionEl) || sessionEl.ValueKind != JsonValueKind.Object)
            {
                return null;
            }
            var id = sessionEl.TryGetProperty("id", out var idEl) && idEl.ValueKind == JsonValueKind.String
                ? idEl.GetString() ?? string.Empty
                : string.Empty;
            if (id.Length == 0) return null;
            var state = sessionEl.TryGetProperty("state", out var stateEl) ? stateEl.GetString() ?? string.Empty : string.Empty;
            var encoder = sessionEl.TryGetProperty("encoder", out var encEl) && encEl.ValueKind == JsonValueKind.String
                ? encEl.GetString() ?? string.Empty
                : string.Empty;
            var decoder = sessionEl.TryGetProperty("decoder", out var decEl) && decEl.ValueKind == JsonValueKind.String
                ? decEl.GetString() ?? string.Empty
                : string.Empty;
            var audioEncoder = sessionEl.TryGetProperty("audioEncoder", out var aeEl) && aeEl.ValueKind == JsonValueKind.String
                ? aeEl.GetString() ?? string.Empty : string.Empty;
            var paused = sessionEl.TryGetProperty("paused", out var pEl) && pEl.ValueKind == JsonValueKind.True;
            var cooldown = sessionEl.TryGetProperty("cooldownSeconds", out var cdEl) && cdEl.ValueKind == JsonValueKind.Number && cdEl.TryGetDouble(out var cdv) ? cdv : 0;
            var hdrTonemap = sessionEl.TryGetProperty("hdrTonemap", out var htEl) && htEl.ValueKind == JsonValueKind.True;
            var fallbackReason = sessionEl.TryGetProperty("fallbackReason", out var frEl) && frEl.ValueKind == JsonValueKind.String
                ? frEl.GetString() ?? string.Empty : string.Empty;
            var formatRoute = sessionEl.TryGetProperty("formatRoute", out var rtEl) && rtEl.ValueKind == JsonValueKind.String
                ? rtEl.GetString() ?? string.Empty : string.Empty;
            var attemptsEl = sessionEl.TryGetProperty("attempts", out var atEl) ? atEl.Clone() : default;
            var progressEl = sessionEl.TryGetProperty("progress", out var prEl) ? prEl.Clone() : default;
            var timingsEl = sessionEl.TryGetProperty("timings", out var tmEl) ? tmEl.Clone() : default;
            var playbackTicket = sessionEl.TryGetProperty("playbackTicket", out var ptEl) && ptEl.ValueKind == JsonValueKind.String
                ? ptEl.GetString() ?? string.Empty : string.Empty;
            return new RemoteHlsState(id, state, encoder, decoder, audioEncoder, paused, cooldown, hdrTonemap,
                fallbackReason, formatRoute, attemptsEl, progressEl, timingsEl, playbackTicket, ptEl.ValueKind != JsonValueKind.Undefined);
        }
        catch
        {
            return null;
        }
    }

    private async Task<bool> IsRemoteSessionReadyAsync(WorkerBinding binding, string remoteId, CancellationToken ct, TimeSpan cap)
    {
        try
        {
            using var req = CreateWorkerRequest(binding, HttpMethod.Get, $"/v1/hls/sessions/{remoteId}");
            using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            cts.CancelAfter(cap <= TimeSpan.Zero ? TimeSpan.FromMilliseconds(200) : cap);
            using var resp = await _remoteHttp.SendAsync(req, HttpCompletionOption.ResponseContentRead, cts.Token);
            if (!resp.IsSuccessStatusCode) return false;
            var json = await resp.Content.ReadAsStringAsync(cts.Token);
            var state = ParseHlsSession(json);
            return state is { State: var s } && string.Equals(s, "ready", StringComparison.OrdinalIgnoreCase);
        }
        catch
        {
            return false;
        }
    }

    private static string SegmentCacheKey(string sessionId, string fileName) => sessionId + "|" + fileName;

    private bool TryGetCachedSegment(string sessionId, string fileName, out byte[] data)
    {
        var key = SegmentCacheKey(sessionId, fileName);
        lock (_segmentCacheLock)
        {
            if (_segmentCacheIndex.TryGetValue(key, out var node))
            {
                _segmentCacheOrder.Remove(node);
                _segmentCacheOrder.AddFirst(node);
                data = node.Value.Data;
                return true;
            }
        }
        data = Array.Empty<byte>();
        return false;
    }

    private void PutCachedSegment(string sessionId, string fileName, byte[] data)
    {
        if (data.Length == 0 || data.Length > MaxCachedSegmentBytes) return;
        var key = SegmentCacheKey(sessionId, fileName);
        lock (_segmentCacheLock)
        {
            if (_segmentCacheIndex.TryGetValue(key, out var existing))
            {
                _segmentCacheBytes -= existing.Value.Bytes;
                _segmentCacheOrder.Remove(existing);
                _segmentCacheIndex.Remove(key);
            }
            while (_segmentCacheBytes + data.Length > MaxRemoteSegmentCacheBytes && _segmentCacheOrder.Last is { } tail)
            {
                _segmentCacheOrder.RemoveLast();
                _segmentCacheIndex.Remove(SegmentCacheKey(tail.Value.SessionId, tail.Value.FileName));
                _segmentCacheBytes -= tail.Value.Bytes;
            }
            var node = new LinkedListNode<(string, string, byte[], long)>((sessionId, fileName, data, data.Length));
            _segmentCacheOrder.AddFirst(node);
            _segmentCacheIndex[key] = node;
            _segmentCacheBytes += data.Length;
        }
    }

    private void PurgeSegmentCache(string sessionId)
    {
        lock (_segmentCacheLock)
        {
            var node = _segmentCacheOrder.First;
            while (node is not null)
            {
                var next = node.Next;
                if (string.Equals(node.Value.SessionId, sessionId, StringComparison.Ordinal))
                {
                    _segmentCacheOrder.Remove(node);
                    _segmentCacheIndex.Remove(SegmentCacheKey(node.Value.SessionId, node.Value.FileName));
                    _segmentCacheBytes -= node.Value.Bytes;
                }
                node = next;
            }
        }
    }

    private void TryDeleteRemoteSession(WorkerBinding binding, string remoteId)
    {
        try
        {
            using var req = CreateWorkerRequest(binding, HttpMethod.Delete, $"/v1/hls/sessions/{remoteId}");
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(2));
            using var _ = _remoteHttp.Send(req, HttpCompletionOption.ResponseContentRead, cts.Token);
        }
        catch
        {
            // Worker 单路抢占与空闲 TTL 会自动回收，删除失败不影响本地会话清理。
        }
    }

    private bool StartFfmpegProcess(string ffmpegPath, string sourcePath, HlsSession session)
    {
        var psi = new ProcessStartInfo
        {
            FileName = string.IsNullOrWhiteSpace(ffmpegPath) ? "ffmpeg" : ffmpegPath,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true,
        };

        psi.ArgumentList.Add("-hide_banner");
        psi.ArgumentList.Add("-v");
        psi.ArgumentList.Add("warning");
        psi.ArgumentList.Add("-progress");
        psi.ArgumentList.Add("pipe:1");
        psi.ArgumentList.Add("-nostats");
        psi.ArgumentList.Add("-y");
        psi.ArgumentList.Add("-threads");
        psi.ArgumentList.Add("0");
        psi.ArgumentList.Add("-fflags");
        psi.ArgumentList.Add("+genpts");
        if (session.StartOffset > 0)
        {
            psi.ArgumentList.Add("-noaccurate_seek");
            psi.ArgumentList.Add("-ss");
            psi.ArgumentList.Add(session.StartOffset.ToString("0.###", CultureInfo.InvariantCulture));
        }
        psi.ArgumentList.Add("-i");
        psi.ArgumentList.Add(sourcePath);
        psi.ArgumentList.Add("-map");
        psi.ArgumentList.Add("0:v:0");
        psi.ArgumentList.Add("-map");
        psi.ArgumentList.Add(session.AudioIndex is int audioIdx
            ? $"0:a:{audioIdx.ToString(CultureInfo.InvariantCulture)}"
            : "0:a:0?");

        if (session.Mode == "remux")
        {
            psi.ArgumentList.Add("-c:v");
            psi.ArgumentList.Add("copy");
            psi.ArgumentList.Add("-c:a");
            psi.ArgumentList.Add("copy");
        }
        else if (session.Mode == "remux-audio")
        {
            psi.ArgumentList.Add("-c:v");
            psi.ArgumentList.Add("copy");
            psi.ArgumentList.Add("-avoid_negative_ts");
            psi.ArgumentList.Add("make_zero");
            psi.ArgumentList.Add("-c:a");
            psi.ArgumentList.Add("aac");
            psi.ArgumentList.Add("-b:a");
            psi.ArgumentList.Add("128k");
            psi.ArgumentList.Add("-ac");
            psi.ArgumentList.Add("2");
        }
        else
        {
            var isHd = string.Equals(session.Profile, "hd", StringComparison.OrdinalIgnoreCase);
            var maxWidth = isHd ? 1920 : 1280;
            var maxRate = isHd ? "6500k" : "2800k";
            var bufSize = isHd ? "13000k" : "5600k";

            psi.ArgumentList.Add("-c:v");
            psi.ArgumentList.Add("libx264");
            psi.ArgumentList.Add("-preset");
            psi.ArgumentList.Add("ultrafast");
            psi.ArgumentList.Add("-crf");
            psi.ArgumentList.Add(isHd ? "23" : "26");
            psi.ArgumentList.Add("-maxrate");
            psi.ArgumentList.Add(maxRate);
            psi.ArgumentList.Add("-bufsize");
            psi.ArgumentList.Add(bufSize);
            psi.ArgumentList.Add("-vf");
            var tone = session.Probe.Hdr
                ? "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p,"
                : "";
            psi.ArgumentList.Add(tone + $"scale='min({maxWidth},iw)':-2" + (isHd ? "" : ",fps=30"));
            psi.ArgumentList.Add("-vsync");
            psi.ArgumentList.Add("cfr");
            psi.ArgumentList.Add("-pix_fmt");
            psi.ArgumentList.Add("yuv420p");
            psi.ArgumentList.Add("-profile:v");
            psi.ArgumentList.Add("high");
            psi.ArgumentList.Add("-level");
            psi.ArgumentList.Add("4.1");
            psi.ArgumentList.Add("-g");
            psi.ArgumentList.Add("60");
            psi.ArgumentList.Add("-keyint_min");
            psi.ArgumentList.Add("60");
            psi.ArgumentList.Add("-sc_threshold");
            psi.ArgumentList.Add("0");
            psi.ArgumentList.Add("-avoid_negative_ts");
            psi.ArgumentList.Add("make_zero");
            psi.ArgumentList.Add("-c:a");
            psi.ArgumentList.Add("aac");
            psi.ArgumentList.Add("-b:a");
            psi.ArgumentList.Add("128k");
            psi.ArgumentList.Add("-ac");
            psi.ArgumentList.Add("2");
        }

        psi.ArgumentList.Add("-f");
        psi.ArgumentList.Add("hls");
        psi.ArgumentList.Add("-hls_time");
        psi.ArgumentList.Add("2");
        psi.ArgumentList.Add("-hls_list_size");
        psi.ArgumentList.Add("0");
        psi.ArgumentList.Add("-hls_playlist_type");
        psi.ArgumentList.Add("event");
        psi.ArgumentList.Add("-hls_flags");
        psi.ArgumentList.Add("independent_segments+temp_file");
        psi.ArgumentList.Add("-hls_segment_filename");
        psi.ArgumentList.Add(Path.Combine(session.DirectoryPath, "seg_%04d.ts"));
        psi.ArgumentList.Add(Path.Combine(session.DirectoryPath, "index.m3u8"));

        var proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
        proc.OutputDataReceived += (_, e) =>
        {
            if (e.Data is { } line && line.StartsWith("speed=", StringComparison.Ordinal))
                session.LocalSpeed = line[6..].Trim();
        };
        var stderrBuf = new StringBuilder();
        proc.ErrorDataReceived += (_, e) =>
        {
            if (string.IsNullOrWhiteSpace(e.Data)) return;
            lock (stderrBuf)
            {
                if (stderrBuf.Length < 1200) stderrBuf.AppendLine(e.Data);
            }
        };
        proc.Exited += (_, _) =>
        {
            session.Exited = true;
            lock (stderrBuf)
            {
                if (!session.Killed && proc.ExitCode != 0)
                {
                    session.LastError = stderrBuf.ToString().Trim();
                }
            }
        };

        try
        {
            if (!proc.Start())
            {
                session.LastError = "ffmpeg 进程未能启动";
                proc.Dispose();
                return false;
            }
            proc.BeginErrorReadLine();
            proc.BeginOutputReadLine();
            session.Process = proc;
            return true;
        }
        catch (Exception ex)
        {
            session.LastError = ex.Message;
            proc.Dispose();
            return false;
        }
    }

    private static async Task<bool> WaitForFirstSegmentAsync(HlsSession session, string playlistPath, CancellationToken ct, TimeSpan cap)
    {
        var deadline = DateTime.UtcNow.Add(cap > TimeSpan.Zero ? cap : TimeSpan.Zero);
        while (DateTime.UtcNow < deadline && !ct.IsCancellationRequested)
        {
            if (HasPlayableSegment(playlistPath)) return true;
            if (session.Exited)
            {
                return HasPlayableSegment(playlistPath);
            }
            await Task.Delay(120, ct);
        }
        return HasPlayableSegment(playlistPath);
    }

    private static bool HasPlayableSegment(string playlistPath)
    {
        if (!System.IO.File.Exists(playlistPath)) return false;
        try
        {
            var text = System.IO.File.ReadAllText(playlistPath);
            return text.Contains(".ts", StringComparison.Ordinal);
        }
        catch
        {
            return false;
        }
    }

    private async Task<MediaProbeInfo> ProbeAsync(string ffprobePath, string sourcePath, string sourceKey, CancellationToken ct, TimeSpan cap)
    {
        if (_probeCache.TryGetValue(sourceKey, out var cached)) return cached;
        var empty = new MediaProbeInfo(0, 0, 0, string.Empty, string.Empty);
        if (string.IsNullOrWhiteSpace(ffprobePath)) return empty;
        if (cap <= TimeSpan.Zero) return empty;

        var psi = new ProcessStartInfo
        {
            FileName = ffprobePath,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true,
        };
        psi.ArgumentList.Add("-v");
        psi.ArgumentList.Add("error");
        psi.ArgumentList.Add("-show_entries");
        psi.ArgumentList.Add("format=duration:stream=codec_type,codec_name,width,height,pix_fmt,color_transfer");
        psi.ArgumentList.Add("-of");
        psi.ArgumentList.Add("json");
        psi.ArgumentList.Add(sourcePath);

        using var proc = new Process { StartInfo = psi };
        try
        {
            if (!proc.Start()) return empty;
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(cap);
            var json = await proc.StandardOutput.ReadToEndAsync(timeoutCts.Token);
            await proc.WaitForExitAsync(timeoutCts.Token);
            if (proc.ExitCode != 0 || string.IsNullOrWhiteSpace(json)) return empty;

            using var doc = JsonDocument.Parse(json);
            double duration = 0;
            int width = 0, height = 0;
            string videoCodec = string.Empty, audioCodec = string.Empty;

            if (doc.RootElement.TryGetProperty("format", out var fmt)
                && fmt.TryGetProperty("duration", out var durEl))
            {
                if (durEl.ValueKind == JsonValueKind.String
                    && double.TryParse(durEl.GetString(), NumberStyles.Float, CultureInfo.InvariantCulture, out var parsed))
                {
                    duration = parsed;
                }
                else if (durEl.ValueKind == JsonValueKind.Number && durEl.TryGetDouble(out var dNum))
                {
                    duration = dNum;
                }
            }

            var tracks = new List<string>();
            var pixel = "";
            var hdr = false;
            if (doc.RootElement.TryGetProperty("streams", out var streams) && streams.ValueKind == JsonValueKind.Array)
            {
                foreach (var stream in streams.EnumerateArray())
                {
                    var type = stream.TryGetProperty("codec_type", out var tEl) ? tEl.GetString() : string.Empty;
                    var codec = stream.TryGetProperty("codec_name", out var cEl) ? cEl.GetString() ?? string.Empty : string.Empty;
                    if (type == "video" && string.IsNullOrEmpty(videoCodec))
                    {
                        videoCodec = codec;
                        pixel = stream.TryGetProperty("pix_fmt", out var pix) ? pix.GetString() ?? "" : "";
                        hdr = stream.TryGetProperty("color_transfer", out var transfer) && transfer.GetString() is "smpte2084" or "arib-std-b67";
                        if (stream.TryGetProperty("width", out var wEl) && wEl.TryGetInt32(out var w)) width = w;
                        if (stream.TryGetProperty("height", out var hEl) && hEl.TryGetInt32(out var h)) height = h;
                    }
                    else if (type == "audio")
                    {
                        tracks.Add(codec);
                        if (tracks.Count == 1) audioCodec = codec;
                    }
                }
            }

            var info = new MediaProbeInfo(double.IsFinite(duration) ? duration : 0, width, height, videoCodec, audioCodec, pixel, hdr, tracks.ToArray());
            if (_probeCache.Count > 512) _probeCache.Clear();
            _probeCache[sourceKey] = info;
            return info;
        }
        catch
        {
            TryKillProcess(proc);
            return empty;
        }
    }

    private void ReapExpiredSessions()
    {
        if (_disposed) return;
        var now = DateTime.UtcNow;
        foreach (var kv in _sessions.ToArray())
        {
            var session = kv.Value;
            var idle = now - new DateTime(session.LastAccessTicks, DateTimeKind.Utc);
            var age = now - session.CreatedUtc;
            if (session.IsRemote)
            {
                // 远端会话按活跃访问续期，仅在空闲超时后回收，避免长视频播放到 20 分钟被强制截断
                if (idle > IdleKillAfter)
                {
                    StopSession(kv.Key, deleteDir: false);
                }
                continue;
            }
            if (!session.Exited && (idle > IdleKillAfter || age > SessionHardTimeout))
            {
                session.Killed = true;
                TryKillProcess(session.Process);
                session.Exited = true;
            }
            if (session.Exited && idle > SessionRetentionAfter)
            {
                StopSession(kv.Key, deleteDir: true);
            }
        }
        CleanupCacheIfOversized();
    }

    private void CleanupCacheIfOversized()
    {
        if (!Directory.Exists(_cacheRoot)) return;
        try
        {
            var dirs = new DirectoryInfo(_cacheRoot).GetDirectories();
            long total = 0;
            var sizes = new List<(DirectoryInfo Dir, long Bytes, DateTime LastWrite)>();
            foreach (var d in dirs)
            {
                long b = 0;
                foreach (var f in d.EnumerateFiles()) b += f.Length;
                total += b;
                sizes.Add((d, b, d.LastWriteTimeUtc));
            }
            if (total <= MaxCacheBytes) return;
            foreach (var item in sizes.OrderBy(x => x.LastWrite))
            {
                if (total <= MaxCacheBytes) break;
                if (_sessions.TryGetValue(item.Dir.Name, out var s) && !s.Exited) continue;
                TryDeleteDirectory(item.Dir.FullName);
                total -= item.Bytes;
            }
        }
        catch { }
    }

    private void StopAllSessions()
    {
        foreach (var id in _sessions.Keys.ToArray())
        {
            StopSession(id, deleteDir: true);
        }
    }

    private static string ComputeSessionId(string sourceKey, string profile, double startOffset, string mode, int? audioIndex)
    {
        var audioKey = audioIndex?.ToString(CultureInfo.InvariantCulture) ?? "-";
        var raw = $"{sourceKey}|{profile}|{startOffset:0.0}|{mode}|{audioKey}";
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(raw));
        return Convert.ToHexStringLower(hash)[..24];
    }

    private static void TryKillProcess(Process? proc)
    {
        if (proc is null) return;
        try
        {
            if (!proc.HasExited) proc.Kill(entireProcessTree: true);
        }
        catch { }
    }

    private static void TryDeleteDirectory(string path)
    {
        try
        {
            if (Directory.Exists(path)) Directory.Delete(path, recursive: true);
        }
        catch { }
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _reaperTimer.Dispose();
        StopAllSessions();
        _remoteHttp.Dispose();
    }
}
