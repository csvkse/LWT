using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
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
/// - 只读挂载盘零写入，带并发上限、空闲回收与缓存上限保护。
/// </summary>
public sealed class VideoHlsStreamService : IDisposable
{
    private const int MaxConcurrentSessions = 2;
    private const long MaxCacheBytes = 1536L * 1024 * 1024; // 1.5 GB
    private static readonly TimeSpan IdleKillAfter = TimeSpan.FromSeconds(90);
    private static readonly TimeSpan SessionRetentionAfter = TimeSpan.FromMinutes(5);
    private static readonly TimeSpan SessionHardTimeout = TimeSpan.FromMinutes(20);
    private static readonly Regex SessionIdRegex = new("^[a-f0-9]{24}$", RegexOptions.Compiled);
    private static readonly Regex SegmentFileRegex = new(@"^(index\.m3u8|seg_\d{4,6}\.ts)$", RegexOptions.Compiled);

    private readonly FfmpegLocator _locator;
    private readonly string _cacheRoot;
    private readonly ConcurrentDictionary<string, HlsSession> _sessions = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, MediaProbeInfo> _probeCache = new(StringComparer.Ordinal);
    private readonly SemaphoreSlim _startGate = new(1, 1);
    private readonly Timer _reaperTimer;
    private bool _disposed;

    public VideoHlsStreamService(FfmpegLocator locator, IHostApplicationLifetime lifetime)
    {
        _locator = locator;
        _cacheRoot = OperatingSystem.IsLinux()
            ? "/tmp/lwt-hls-cache"
            : Path.Combine(Path.GetTempPath(), "lwt-hls-cache");
        _reaperTimer = new Timer(_ => ReapExpiredSessions(), null, TimeSpan.FromSeconds(30), TimeSpan.FromSeconds(30));
        lifetime.ApplicationStopping.Register(StopAllSessions);
    }

    public sealed record MediaProbeInfo(
        double Duration,
        int Width,
        int Height,
        string VideoCodec,
        string AudioCodec);

    private sealed class HlsSession
    {
        public required string Id { get; init; }
        public required string SourceKey { get; init; }
        public required string DirectoryPath { get; init; }
        public required string Mode { get; init; }
        public required string Profile { get; init; }
        public required double StartOffset { get; init; }
        public required MediaProbeInfo Probe { get; init; }
        public Process? Process { get; set; }
        public DateTime CreatedUtc { get; init; } = DateTime.UtcNow;
        public long LastAccessTicks { get; set; } = DateTime.UtcNow.Ticks;
        public bool Exited { get; set; }
        public bool Killed { get; set; }
        public string? LastError { get; set; }
        public void Touch() => LastAccessTicks = DateTime.UtcNow.Ticks;
    }

    public async Task<(HlsSessionResponse? Response, string? Error, int StatusCode)> StartOrReuseSessionAsync(
        string physicalPath,
        double startSeconds,
        string profile,
        string? replaceSessionId,
        string? authToken,
        CancellationToken ct,
        bool allowRemux = true,
        bool allowTranscode = true)
    {
        if (!System.IO.File.Exists(physicalPath))
        {
            return (null, "视频文件不存在", StatusCodes.Status404NotFound);
        }

        var detection = await _locator.DetectAsync();
        if (!detection.Available)
        {
            return (null, detection.Message.Length > 0 ? detection.Message : "未检测到 ffmpeg，无法开启流畅模式", StatusCodes.Status503ServiceUnavailable);
        }

        var normProfile = string.Equals(profile, "hd", StringComparison.OrdinalIgnoreCase) ? "hd" : "smooth";
        var safeStart = double.IsFinite(startSeconds) && startSeconds > 0 ? Math.Floor(startSeconds * 10) / 10.0 : 0.0;
        var fi = new FileInfo(physicalPath);
        var sourceKey = $"{physicalPath}|{fi.Length}|{fi.LastWriteTimeUtc.Ticks}";
        var probe = await ProbeAsync(detection.FfprobePath, physicalPath, sourceKey, ct);
        if (probe.Duration > 0 && safeStart >= probe.Duration - 1)
        {
            safeStart = Math.Max(0, probe.Duration - 2);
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
        var sessionId = ComputeSessionId(sourceKey, normProfile, safeStart, mode);

        await _startGate.WaitAsync(ct);
        try
        {
            if (!string.IsNullOrWhiteSpace(replaceSessionId) && !string.Equals(replaceSessionId, sessionId, StringComparison.Ordinal))
            {
                StopSession(replaceSessionId.Trim(), deleteDir: false);
            }

            if (_sessions.TryGetValue(sessionId, out var existing))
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
            };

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

            session.Touch();
            return (BuildResponse(session, authToken), null, StatusCodes.Status200OK);
        }
        finally
        {
            _startGate.Release();
        }
    }

    public IResult ServeSegment(string sessionId, string fileName, string? authToken)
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

    public bool StopSession(string sessionId, bool deleteDir = false)
    {
        if (string.IsNullOrWhiteSpace(sessionId) || !SessionIdRegex.IsMatch(sessionId)) return false;
        if (!_sessions.TryRemove(sessionId, out var session)) return false;

        session.Killed = true;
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
        if (!videoOk) return "transcode";
        return (string.IsNullOrEmpty(a) || a == "aac") ? "remux" : "remux-audio";
    }

    public static bool ShouldRemux(MediaProbeInfo probe, string profile)
        => ResolveMode(probe, profile) == "remux";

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
        psi.ArgumentList.Add("0:a:0?");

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
            psi.ArgumentList.Add(isHd ? $"scale='min({maxWidth},iw)':-2" : $"scale='min({maxWidth},iw)':-2,fps=30");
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
        psi.ArgumentList.Add("format=duration:stream=codec_type,codec_name,width,height");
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

            if (doc.RootElement.TryGetProperty("streams", out var streams) && streams.ValueKind == JsonValueKind.Array)
            {
                foreach (var stream in streams.EnumerateArray())
                {
                    var type = stream.TryGetProperty("codec_type", out var tEl) ? tEl.GetString() : string.Empty;
                    var codec = stream.TryGetProperty("codec_name", out var cEl) ? cEl.GetString() ?? string.Empty : string.Empty;
                    if (type == "video" && string.IsNullOrEmpty(videoCodec))
                    {
                        videoCodec = codec;
                        if (stream.TryGetProperty("width", out var wEl) && wEl.TryGetInt32(out var w)) width = w;
                        if (stream.TryGetProperty("height", out var hEl) && hEl.TryGetInt32(out var h)) height = h;
                    }
                    else if (type == "audio" && string.IsNullOrEmpty(audioCodec))
                    {
                        audioCodec = codec;
                    }
                }
            }

            var info = new MediaProbeInfo(double.IsFinite(duration) ? duration : 0, width, height, videoCodec, audioCodec);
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

    private static string ComputeSessionId(string sourceKey, string profile, double startOffset, string mode)
    {
        var raw = $"{sourceKey}|{profile}|{startOffset:0.0}|{mode}";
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
        _startGate.Dispose();
    }
}
