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
    string Message = "");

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
    private const long MaxCacheBytes = 1536L * 1024 * 1024; // 1.5 GB
    private const long MaxRemoteSegmentCacheBytes = 64L * 1024 * 1024; // 64 MB
    private const long MaxCachedSegmentBytes = 8L * 1024 * 1024; // 8 MB / segment
    private const string RemoteUrlEnv = "LWT_REMOTE_TRANSCODE_URL";
    private const string RemoteTokenEnv = "LWT_REMOTE_TRANSCODE_TOKEN";
    private const string RemoteSourceBaseEnv = "LWT_REMOTE_TRANSCODE_SOURCE_BASE";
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
    private bool _remoteEnabled;
    private string _remoteSource = "none";
    private readonly HttpClient _remoteHttp;
    private readonly ConcurrentDictionary<string, HlsSession> _sessions = new(StringComparer.Ordinal);
    private readonly object _segmentCacheLock = new();
    private readonly Dictionary<string, LinkedListNode<(string SessionId, string FileName, byte[] Data, long Bytes)>> _segmentCacheIndex = new(StringComparer.Ordinal);
    private readonly LinkedList<(string SessionId, string FileName, byte[] Data, long Bytes)> _segmentCacheOrder = new();
    private long _segmentCacheBytes;
    private readonly ConcurrentDictionary<string, MediaProbeInfo> _probeCache = new(StringComparer.Ordinal);
    private readonly SemaphoreSlim _startGate = new(1, 1);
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
    }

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
        _remoteEnabled = _remoteWorkerBase.Length > 0 && _remoteToken.Length > 0 && _remoteSourceBase.Length > 0;
        _remoteSource = _remoteEnabled ? "env" : "none";
    }

    private (bool Enabled, string WorkerBase, string Token, string SourceBase, string Source) GetRemoteConfigSnapshotInternal()
    {
        lock (_remoteCfgLock)
        {
            return (_remoteEnabled, _remoteWorkerBase, _remoteToken, _remoteSourceBase, _remoteSource);
        }
    }

    public System.Text.Json.Nodes.JsonObject GetRemoteConfigPublic()
    {
        var cfg = GetRemoteConfigSnapshotInternal();
        return new System.Text.Json.Nodes.JsonObject
        {
            ["enabled"] = cfg.Enabled,
            ["workerUrl"] = cfg.WorkerBase,
            ["sourceBaseUrl"] = cfg.SourceBase,
            ["hasToken"] = cfg.Token.Length > 0,
            ["source"] = cfg.Source,
        };
    }

    public async Task<(bool Ok, string Message, System.Text.Json.Nodes.JsonObject? Config)> SaveRemoteConfigAsync(
        System.Text.Json.Nodes.JsonObject body, CancellationToken ct = default)
    {
        var enabled = body["enabled"]?.GetValue<bool>() ?? false;
        var workerUrl = NormalizeBaseUrl(body["workerUrl"]?.GetValue<string>());
        var sourceBaseUrl = NormalizeBaseUrl(body["sourceBaseUrl"]?.GetValue<string>());
        var incomingToken = (body["token"]?.GetValue<string>() ?? string.Empty).Trim();
        var clearToken = body["clearToken"]?.GetValue<bool>() ?? false;

        if (!string.IsNullOrWhiteSpace(body["workerUrl"]?.GetValue<string>()) && workerUrl.Length == 0)
            return (false, "远程节点地址格式无效（需以 http:// 或 https:// 开头）", null);
        if (!string.IsNullOrWhiteSpace(body["sourceBaseUrl"]?.GetValue<string>()) && sourceBaseUrl.Length == 0)
            return (false, "本机回调地址格式无效（需以 http:// 或 https:// 开头）", null);

        string effectiveToken;
        lock (_remoteCfgLock)
        {
            effectiveToken = clearToken ? string.Empty : (incomingToken.Length > 0 ? incomingToken : _remoteToken);
            if (enabled && (workerUrl.Length == 0 || sourceBaseUrl.Length == 0 || effectiveToken.Length == 0))
                return (false, "启用远程转码需填写远程节点地址、内部密钥与本机回调地址", null);

            _remoteEnabled = enabled;
            _remoteWorkerBase = workerUrl;
            _remoteToken = effectiveToken;
            _remoteSourceBase = sourceBaseUrl;
            _remoteSource = "config";
        }

        var dir = Path.GetDirectoryName(_remoteConfigPath);
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        var persisted = new System.Text.Json.Nodes.JsonObject
        {
            ["enabled"] = enabled,
            ["workerUrl"] = workerUrl,
            ["token"] = effectiveToken,
            ["sourceBaseUrl"] = sourceBaseUrl,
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
        var workerUrl = NormalizeBaseUrl(body?["workerUrl"]?.GetValue<string>());
        if (workerUrl.Length == 0) workerUrl = saved.WorkerBase;
        var token = (body?["token"]?.GetValue<string>() ?? string.Empty).Trim();
        if (token.Length == 0) token = saved.Token;

        if (workerUrl.Length == 0)
            return new System.Text.Json.Nodes.JsonObject { ["ok"] = false, ["message"] = "请先填写远程节点地址" };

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
                return new System.Text.Json.Nodes.JsonObject
                {
                    ["ok"] = false,
                    ["latencyMs"] = sw.ElapsedMilliseconds,
                    ["message"] = $"远端返回 HTTP {(int)resp.StatusCode}",
                };
            }
            using var doc = JsonDocument.Parse(text);
            var root = doc.RootElement;
            var ffmpegVer = root.TryGetProperty("ffmpeg", out var ff) && ff.TryGetProperty("version", out var fv) ? (fv.GetString() ?? "") : "";
            var mcAvail = root.TryGetProperty("mediaCodec", out var mc) && mc.TryGetProperty("available", out var ma) && ma.ValueKind == JsonValueKind.True;
            var hwBackend = root.TryGetProperty("hardware", out var hw) && hw.TryGetProperty("backend", out var hb) ? (hb.GetString() ?? "none") : (mcAvail ? "mediacodec" : "none");
            var hwEncoder = root.TryGetProperty("hardware", out var hw2) && hw2.TryGetProperty("encoder", out var he) ? (he.GetString() ?? "") : (mcAvail ? "h264_mediacodec" : "");
            return new System.Text.Json.Nodes.JsonObject
            {
                ["ok"] = true,
                ["latencyMs"] = sw.ElapsedMilliseconds,
                ["message"] = "连接成功",
                ["ffmpegVersion"] = ffmpegVer,
                ["hardwareBackend"] = hwBackend,
                ["hardwareEncoder"] = string.IsNullOrEmpty(hwEncoder) ? "libx264 (软编)" : hwEncoder,
                ["mediaCodecAvailable"] = mcAvail,
            };
        }
        catch (Exception ex)
        {
            sw.Stop();
            return new System.Text.Json.Nodes.JsonObject
            {
                ["ok"] = false,
                ["latencyMs"] = sw.ElapsedMilliseconds,
                ["message"] = $"连接失败：{ex.Message}",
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
        public string RemoteEncoder { get; set; } = string.Empty;
        public string RemoteDecoder { get; set; } = string.Empty;
        public string RemoteFallbackReason { get; set; } = string.Empty;
        public RemoteHlsState? RemoteState { get; set; }
        public string WorkerHost { get; init; } = "";
        public volatile string LocalSpeed = "";
        public long LocalReadyMs { get; set; }
        public string? CachedPlaylist { get; set; }
        public long CachedPlaylistTicks { get; set; }
        public DateTime CreatedUtc { get; init; } = DateTime.UtcNow;
        public long LastAccessTicks { get; set; } = DateTime.UtcNow.Ticks;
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
    public async Task<RemoteTranscodeSource?> CreateRemoteSourceAsync(
        string physicalPath,
        int ttlSeconds = RemoteTicketTtlSeconds,
        CancellationToken ct = default)
    {
        var cfg = GetRemoteConfigSnapshotInternal();
        if (!cfg.Enabled || cfg.WorkerBase.Length == 0 || cfg.Token.Length == 0 || cfg.SourceBase.Length == 0
            || string.IsNullOrWhiteSpace(physicalPath) || !System.IO.File.Exists(physicalPath))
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
        var sourceUrl = $"{cfg.SourceBase}/api/Files/Download?path={Uri.EscapeDataString(physicalPath)}&target=container&ticket={Uri.EscapeDataString(issued.Ticket)}";
        await Task.CompletedTask;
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
        int? audioIndex = null)
    {
        if (!System.IO.File.Exists(physicalPath))
        {
            return (null, "视频文件不存在", StatusCodes.Status404NotFound);
        }

        var detection = await _locator.DetectAsync();
        var normProfile = string.Equals(profile, "hd", StringComparison.OrdinalIgnoreCase) ? "hd" : "smooth";
        var safeStart = double.IsFinite(startSeconds) && startSeconds > 0 ? Math.Floor(startSeconds * 10) / 10.0 : 0.0;
        var fi = new FileInfo(physicalPath);
        var sourceKey = $"{physicalPath}|{fi.Length}|{fi.LastWriteTimeUtc.Ticks}";
        var probe = await ProbeAsync(detection.FfprobePath, physicalPath, sourceKey, ct);
        if (probe.Duration > 0 && safeStart >= probe.Duration - 1)
        {
            safeStart = Math.Max(0, probe.Duration - 2);
        }

        if (audioIndex is int selected)
        {
            if (selected < 0 || probe.AudioTracks is { } tracks && selected >= tracks.Length)
                return (null, "音轨索引无效", StatusCodes.Status400BadRequest);
            probe = probe with { AudioCodec = probe.AudioTracks?[selected] ?? "unknown" };
        }
        var mode = ResolveMode(probe, normProfile);
        if ((mode == "remux" || mode == "remux-audio") && !allowRemux)
        {
            return (null, "已在设置中关闭无损切片（Remux），请使用原画直连或外部播放器", StatusCodes.Status409Conflict);
        }
        if (mode == "transcode" && !allowTranscode)
        {
            return (null, "该视频需要实时重编码，但已在设置中关闭转码（仅允许无损切片）。建议点击「外部播放」使用硬解播放器", StatusCodes.Status409Conflict);
        }
        var safeAudioIndex = audioIndex is >= 0 ? audioIndex : null;
        var sessionId = ComputeSessionId(sourceKey, normProfile, safeStart, mode, safeAudioIndex);

        await _startGate.WaitAsync(ct);
        try
        {
            if (!string.IsNullOrWhiteSpace(replaceSessionId) && !string.Equals(replaceSessionId, sessionId, StringComparison.Ordinal))
            {
                StopSession(replaceSessionId.Trim(), deleteDir: false);
            }

            if (_sessions.TryGetValue(sessionId, out var existing))
            {
                if (existing.IsRemote)
                {
                    var alive = await IsRemoteSessionReadyAsync(existing.RemoteSessionId!, ct);
                    if (alive)
                    {
                        existing.Touch();
                        return (BuildResponse(existing, authToken), null, StatusCodes.Status200OK);
                    }
                    StopSession(sessionId, deleteDir: false);
                }
                else
                {
                    var playlist = Path.Combine(existing.DirectoryPath, "index.m3u8");
                    if (HasPlayableSegment(playlist))
                    {
                        existing.Touch();
                        return (BuildResponse(existing, authToken), null, StatusCodes.Status200OK);
                    }
                    if (existing.Exited)
                    {
                        StopSession(sessionId, deleteDir: true);
                    }
                }
            }

            RemoteHlsState? lastRemote = null;
            var remoteFallbackReason = string.Empty;
            if (IsRemoteConfigured)
            {
                var remoteResult = await TryStartRemoteSessionAsync(
                    physicalPath, sourceKey, sessionId, mode, normProfile, safeStart, allowRemux, allowTranscode, probe, safeAudioIndex, ct);
                remoteFallbackReason = remoteResult.FallbackReason;
                lastRemote = remoteResult.Last;
                var remoteSession = remoteResult.Session;
                if (remoteSession is not null)
                {
                    _sessions[sessionId] = remoteSession;
                    remoteSession.Touch();
                    return (BuildResponse(remoteSession, authToken), null, StatusCodes.Status200OK);
                }
            }

            if (!detection.Available)
            {
                return (null, detection.Message.Length > 0 ? detection.Message : "未检测到 ffmpeg，无法开启流畅模式", StatusCodes.Status503ServiceUnavailable);
            }

            EnsureConcurrencyLimit(sessionId);
            Directory.CreateDirectory(_cacheRoot);
            CleanupCacheIfOversized();

            var sessionDir = Path.Combine(_cacheRoot, sessionId);
            if (Directory.Exists(sessionDir))
            {
                try { Directory.Delete(sessionDir, recursive: true); } catch { }
            }
            Directory.CreateDirectory(sessionDir);

            var session = new HlsSession
            {
                Id = sessionId,
                SourceKey = sourceKey,
                DirectoryPath = sessionDir,
                Mode = mode,
                Profile = normProfile,
                StartOffset = safeStart,
                Probe = probe,
                AudioIndex = safeAudioIndex,
                RemoteFallbackReason = remoteFallbackReason,
                RemoteState = lastRemote,
            };

            var localTimer = Stopwatch.StartNew();
            var started = StartFfmpegProcess(detection.FfmpegPath, physicalPath, session);
            if (!started)
            {
                TryDeleteDirectory(sessionDir);
                return (null, session.LastError ?? "启动 ffmpeg 切片进程失败", StatusCodes.Status500InternalServerError);
            }

            _sessions[sessionId] = session;

            var playlistPath = Path.Combine(sessionDir, "index.m3u8");
            var ready = await WaitForFirstSegmentAsync(session, playlistPath, ct);
            if (!ready)
            {
                var err = session.LastError;
                StopSession(sessionId, deleteDir: true);
                return (null, string.IsNullOrWhiteSpace(err) ? "流畅模式切片初始化超时，请稍后重试或使用外部播放器" : err, StatusCodes.Status504GatewayTimeout);
            }

            session.LocalReadyMs = localTimer.ElapsedMilliseconds;
            session.Touch();
            return (BuildResponse(session, authToken), null, StatusCodes.Status200OK);
        }
        finally
        {
            _startGate.Release();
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
        if (fileName != "index.m3u8" && TryGetCachedSegment(session.Id, fileName, out var cachedSegment))
        {
            return Results.Bytes(cachedSegment, "video/mp2t");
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
                    using var req = CreateWorkerRequest(HttpMethod.Get, $"/v1/hls/sessions/{remoteId}/playlist.m3u8");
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
                using var req = CreateWorkerRequest(HttpMethod.Get, $"/v1/hls/sessions/{remoteId}/segments/{fileName}");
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
        }, "video/mp2t");
    }

    public bool StopSession(string sessionId, bool deleteDir = false)
    {
        if (string.IsNullOrWhiteSpace(sessionId) || !SessionIdRegex.IsMatch(sessionId)) return false;
        if (!_sessions.TryRemove(sessionId, out var session)) return false;

        session.Killed = true;
        if (session.IsRemote)
        {
            PurgeSegmentCache(session.Id);
            TryDeleteRemoteSession(session.RemoteSessionId!);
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

    /// <summary>获取受限白名单 HLS 会话诊断信息（含远端失败本机回退原因）。</summary>
    public async Task<System.Text.Json.Nodes.JsonObject?> GetHlsDiagnosticsAsync(string sessionId, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(sessionId) || !SessionIdRegex.IsMatch(sessionId)) return null;
        if (!_sessions.TryGetValue(sessionId, out var session)) return null;
        session.Touch();
        if (session.IsRemote)
        {
            try
            {
                using var req = CreateWorkerRequest(HttpMethod.Get, $"/v1/hls/sessions/{session.RemoteSessionId}");
                using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
                cts.CancelAfter(TimeSpan.FromSeconds(4));
                using var resp = await _remoteHttp.SendAsync(req, HttpCompletionOption.ResponseContentRead, cts.Token);
                if (resp.IsSuccessStatusCode)
                {
                    var json = await resp.Content.ReadAsStringAsync(cts.Token);
                    var parsed = ParseHlsSession(json);
                    if (parsed is not null) return BuildRemoteDiagnostics(parsed.Value, session.WorkerHost);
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
                return snapshot;
            }
        }
        return new System.Text.Json.Nodes.JsonObject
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
        obj["progress"] = DiagnosticFields(state.Progress, ["frame", "speed", "readyMs", "firstFrameMs", "out_time_us", "errorClass"]);
        return obj;
    }

    private HlsSessionResponse BuildResponse(HlsSession session, string? resourceTicket)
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
            Message: message);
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

    private HttpRequestMessage CreateWorkerRequest(HttpMethod method, string pathAndQuery, string? jsonBody = null)
    {
        var req = new HttpRequestMessage(method, _remoteWorkerBase + pathAndQuery);
        req.Headers.TryAddWithoutValidation("X-LWT-Internal-Secret", _remoteToken);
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
        CancellationToken ct)
    {
        RemoteHlsState? last = null;
        string? remoteId = null;
        var timer = Stopwatch.StartNew();
        var reason = "create_error";
        var accepted = false;
        try
        {
            var source = await CreateRemoteSourceAsync(physicalPath, RemoteTicketTtlSeconds, ct);
            if (source is null) { reason = "source_unavailable"; return (null, reason, last); }

            var preset = PresetForMode(mode, profile);
            var bodyObj = new System.Text.Json.Nodes.JsonObject
            {
                ["source_url"] = source.SourceUrl,
                ["preset"] = preset,
                ["start"] = safeStart,
                ["segment_seconds"] = 4,
                ["allow_remux"] = allowRemux,
                ["allow_transcode"] = allowTranscode,
                ["prefer_hw"] = true,
            };
            if (audioIndex is int ai) bodyObj["audio_index"] = ai;

            using var createReq = CreateWorkerRequest(HttpMethod.Post, "/v1/hls/sessions", bodyObj.ToJsonString());
            using var createCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            createCts.CancelAfter(TimeSpan.FromSeconds(10));
            using var createResp = await _remoteHttp.SendAsync(createReq, HttpCompletionOption.ResponseContentRead, createCts.Token);
            if (!createResp.IsSuccessStatusCode) { reason = (int)createResp.StatusCode == 415 ? "hdr_filters_missing" : "create_http_error"; return (null, reason, last); }
            var createJson = await createResp.Content.ReadAsStringAsync(createCts.Token);
            var created = ParseHlsSession(createJson);
            if (created is null || string.IsNullOrWhiteSpace(created.Value.Id)) { reason = "create_invalid"; return (null, reason, last); }
            last = created;
            remoteId = created.Value.Id;
            if (string.Equals(created.Value.State, "failed", StringComparison.OrdinalIgnoreCase))
            {
                reason = "worker_failed";
                return (null, reason, last);
            }

            using var budget = CancellationTokenSource.CreateLinkedTokenSource(ct);
            budget.CancelAfter(TimeSpan.FromSeconds(26));
            reason = "poll_error";
            while (true)
            {
                if (string.Equals(created.Value.State, "ready", StringComparison.OrdinalIgnoreCase))
                {
                    accepted = true;
                    return (new HlsSession
                    {
                        Id = sessionId,
                        SourceKey = sourceKey,
                        DirectoryPath = string.Empty,
                        Mode = mode,
                        Profile = profile,
                        StartOffset = safeStart,
                        Probe = probe,
                        RemoteSessionId = remoteId,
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

                if (budget.IsCancellationRequested) { reason = "ready_timeout"; break; }
                try { await Task.Delay(250, budget.Token); }
                catch (OperationCanceledException) when (!ct.IsCancellationRequested) { reason = "ready_timeout"; break; }
                using var pollReq = CreateWorkerRequest(HttpMethod.Get, $"/v1/hls/sessions/{remoteId}");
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
                var polled = ParseHlsSession(pollJson);
                if (polled is null) break;
                last = created = polled;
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
        catch (Exception)
        {
            reason = "exception";
            return (null, reason, last);
        }
        finally
        {
            if (!accepted)
            {
                if (remoteId is not null) TryDeleteRemoteSession(remoteId);
                _logger.LogInformation("Remote HLS {Reason} after {ElapsedMs} ms", reason, timer.ElapsedMilliseconds);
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
        JsonElement Progress = default);

    private static RemoteHlsState? ParseHlsSession(string json)
    {
        try
        {
            using var doc = JsonDocument.Parse(json);
            if (!doc.RootElement.TryGetProperty("session", out var sessionEl) || sessionEl.ValueKind != JsonValueKind.Object)
            {
                return null;
            }
            var id = sessionEl.TryGetProperty("id", out var idEl) ? idEl.GetString() ?? string.Empty : string.Empty;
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
            return new RemoteHlsState(id, state, encoder, decoder, audioEncoder, paused, cooldown, hdrTonemap,
                fallbackReason, formatRoute, attemptsEl, progressEl);
        }
        catch
        {
            return null;
        }
    }

    private async Task<bool> IsRemoteSessionReadyAsync(string remoteId, CancellationToken ct)
    {
        try
        {
            using var req = CreateWorkerRequest(HttpMethod.Get, $"/v1/hls/sessions/{remoteId}");
            using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            cts.CancelAfter(TimeSpan.FromSeconds(4));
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

    private void TryDeleteRemoteSession(string remoteId)
    {
        try
        {
            using var req = CreateWorkerRequest(HttpMethod.Delete, $"/v1/hls/sessions/{remoteId}");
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

    private static async Task<bool> WaitForFirstSegmentAsync(HlsSession session, string playlistPath, CancellationToken ct)
    {
        var deadline = DateTime.UtcNow.AddSeconds(25);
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

    private async Task<MediaProbeInfo> ProbeAsync(string ffprobePath, string sourcePath, string sourceKey, CancellationToken ct)
    {
        if (_probeCache.TryGetValue(sourceKey, out var cached)) return cached;
        var empty = new MediaProbeInfo(0, 0, 0, string.Empty, string.Empty);
        if (string.IsNullOrWhiteSpace(ffprobePath)) return empty;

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
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(10));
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

    private void EnsureConcurrencyLimit(string incomingId)
    {
        var active = _sessions.Values
            .Where(s => !s.Exited && s.Id != incomingId)
            .OrderBy(s => s.LastAccessTicks)
            .ToList();
        while (active.Count >= MaxConcurrentSessions)
        {
            var victim = active[0];
            active.RemoveAt(0);
            StopSession(victim.Id, deleteDir: false);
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
        _startGate.Dispose();
    }
}
