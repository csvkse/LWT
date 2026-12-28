namespace LinuxWebTool.WebHost.Features.Files.Services;

/// <summary>多维转码播放调优参数（白名单归一化，防参数注入）。</summary>
public sealed record HlsTranscodeTuning(
    string ResolutionCap = "",
    string BitrateTier = "auto",
    string SegmentStrategy = "balanced",
    string Container = "fmp4",
    string HardwarePolicy = "auto",
    int ThrottleAheadSec = 60,
    string VideoCodec = "h264")
{
    public string ViewerGeneration { get; init; } = "";
    public static readonly HlsTranscodeTuning Default = new();

    public static HlsTranscodeTuning Normalize(
        string? resolutionCap,
        string? bitrateTier,
        string? segmentStrategy,
        string? container,
        string? hardwarePolicy,
        int? throttleAheadSec,
        string? videoCodec = "h264")
    {
        var cap = (resolutionCap ?? string.Empty).Trim().ToLowerInvariant() switch
        {
            "original" => "original",
            "1080p" => "1080p",
            "720p" => "720p",
            "480p" => "480p",
            _ => string.Empty,
        };
        var tier = (bitrateTier ?? "auto").Trim().ToLowerInvariant() switch
        {
            "saver" => "saver",
            "balanced" => "balanced",
            "high" => "high",
            "extreme" => "extreme",
            _ => "auto",
        };
        var seg = (segmentStrategy ?? "balanced").Trim().ToLowerInvariant() switch
        {
            "auto" => "auto",
            "ramp_segment" => "ramp_segment",
            "ramp_two_stage" => "ramp_two_stage",
            "fast_start" => "fast_start",
            "long_chunk" => "long_chunk",
            _ => "balanced",
        };
        var vcodec = string.Equals((videoCodec ?? "h264").Trim(), "hevc", StringComparison.OrdinalIgnoreCase) ? "hevc" : "h264";
        var rawContainer = (container ?? string.Empty).Trim();
        var fmt = (vcodec == "hevc"
            || string.IsNullOrEmpty(rawContainer)
            || string.Equals(rawContainer, "fmp4", StringComparison.OrdinalIgnoreCase))
            ? "fmp4"
            : "mpegts";
        var hw = (hardwarePolicy ?? "auto").Trim().ToLowerInvariant() switch
        {
            "hw_encode_only" => "hw_encode_only",
            "software" => "software",
            _ => "auto",
        };
        var th = throttleAheadSec is int v ? Math.Clamp(v, 12, 180) : 60;
        return new HlsTranscodeTuning(cap, tier, seg, fmt, hw, th, vcodec);
    }

    public string ResolveSegmentMode(string mode) => SegmentStrategy switch
    {
        "ramp_segment" => Container == "fmp4" ? "ramp_two_stage" : "ramp_segment",
        "ramp_two_stage" => "ramp_two_stage",
        "fast_start" or "balanced" or "long_chunk" => "fixed",
        _ => (mode == "remux" || mode == "remux-audio")
            ? "fixed"
            : (Container == "fmp4" ? "ramp_two_stage" : "ramp_segment"),
    };

    public (int InitSeconds, int SegmentSeconds) ResolveSegmentTimings(string mode, int width, int height) => SegmentStrategy switch
    {
        "fast_start" => (1, 1),
        "balanced" => (2, 2),
        "long_chunk" => (4, 4),
        _ => (mode == "remux" || mode == "remux-audio")
            ? (4, 4)
            : (Math.Max(width, height) > 1920 ? (1, 1) : (2, 2)),
    };
}

/// <summary>容器协商上下文。</summary>
public sealed record ContainerNegotiationContext(
    string RequestedContainer,
    bool StrictContainer = false,
    IReadOnlyCollection<string>? WorkerContainers = null);

/// <summary>容器协商结果。</summary>
public sealed record ContainerNegotiationResult(
    string EffectiveContainer,
    bool Negotiated,
    string Reason);

/// <summary>策略模式：远程转码容器协商策略。</summary>
public interface IContainerNegotiationStrategy
{
    string Name { get; }
    ContainerNegotiationResult Negotiate(ContainerNegotiationContext ctx);
}

/// <summary>严格容器策略：仅按请求容器下发，不做自动协商。</summary>
public sealed class StrictContainerStrategy : IContainerNegotiationStrategy
{
    public static readonly StrictContainerStrategy Instance = new();
    public string Name => "strict";

    public ContainerNegotiationResult Negotiate(ContainerNegotiationContext ctx)
    {
        var req = string.IsNullOrWhiteSpace(ctx.RequestedContainer) ? "fmp4" : ctx.RequestedContainer.Trim().ToLowerInvariant();
        return new ContainerNegotiationResult(req, false, string.Empty);
    }
}

/// <summary>自动协商策略：当远端节点仅支持 fMP4 而客户端请求 MPEG-TS 时，自动协商为 fMP4 以避免回退本机 CPU。</summary>
public sealed class PreferRemoteFmp4NegotiationStrategy : IContainerNegotiationStrategy
{
    public static readonly PreferRemoteFmp4NegotiationStrategy Instance = new();
    public string Name => "prefer_remote_fmp4";

    public ContainerNegotiationResult Negotiate(ContainerNegotiationContext ctx)
    {
        var req = string.IsNullOrWhiteSpace(ctx.RequestedContainer) ? "fmp4" : ctx.RequestedContainer.Trim().ToLowerInvariant();
        if (ctx.StrictContainer || req == "fmp4")
            return new ContainerNegotiationResult(req, false, string.Empty);

        if (ctx.WorkerContainers is { Count: > 0 })
        {
            var supportsReq = ctx.WorkerContainers.Any(c => string.Equals(c, req, StringComparison.OrdinalIgnoreCase));
            var supportsFmp4 = ctx.WorkerContainers.Any(c => string.Equals(c, "fmp4", StringComparison.OrdinalIgnoreCase));
            if (!supportsReq && supportsFmp4)
                return new ContainerNegotiationResult("fmp4", true, "worker_fmp4_only");
        }
        return new ContainerNegotiationResult(req, false, string.Empty);
    }
}

/// <summary>远程转码播放路由上下文。</summary>
public sealed record PlaybackRoutingContext(
    bool IsRemoteSession,
    string RemoteSessionId,
    string PlaybackTicket,
    string PlaybackMode,
    string PublicBaseUrl,
    string WorkerBaseUrl,
    string ProxyPlaylistUrl,
    bool ClientIsHttps);

/// <summary>远程转码播放路由决策结果。</summary>
public sealed record PlaybackRoutingDecision(
    string PlaybackRoute,
    string DirectPlaylistUrl,
    string ProxyPlaylistUrl,
    string FallbackReason);

/// <summary>播放路由策略接口（策略模式：解耦直连/代理/混合内容降级决策）。</summary>
public interface IPlaybackRoutingStrategy
{
    PlaybackRoutingDecision Decide(PlaybackRoutingContext ctx);
}

/// <summary>
/// 默认播放路由策略：
/// - proxy 模式：强制走 LWT 同源代理；
/// - auto / direct 模式：校验公网/局域网基址、会话票据与 Mixed Content 安全性后返回直连地址；
/// - 若为 HTTPS 页面访问非本机 HTTP Worker，自动降级为 proxy 并返回可读原因。
/// </summary>
public sealed class DefaultPlaybackRoutingStrategy : IPlaybackRoutingStrategy
{
    public static readonly DefaultPlaybackRoutingStrategy Instance = new();

    public PlaybackRoutingDecision Decide(PlaybackRoutingContext ctx)
    {
        if (!ctx.IsRemoteSession || string.IsNullOrWhiteSpace(ctx.RemoteSessionId))
        {
            return new PlaybackRoutingDecision("local", string.Empty, ctx.ProxyPlaylistUrl, string.Empty);
        }

        var mode = NormalizePlaybackMode(ctx.PlaybackMode);
        if (mode == "proxy")
        {
            return new PlaybackRoutingDecision("proxy", string.Empty, ctx.ProxyPlaylistUrl, "mode_proxy");
        }

        var baseUrl = !string.IsNullOrWhiteSpace(ctx.PublicBaseUrl) ? ctx.PublicBaseUrl : ctx.WorkerBaseUrl;
        if (string.IsNullOrWhiteSpace(baseUrl) || string.IsNullOrWhiteSpace(ctx.PlaybackTicket))
        {
            return new PlaybackRoutingDecision("proxy", string.Empty, ctx.ProxyPlaylistUrl, "direct_ticket_unavailable");
        }

        if (ctx.ClientIsHttps && IsInsecureNonLocalHttp(baseUrl))
        {
            return new PlaybackRoutingDecision("proxy", string.Empty, ctx.ProxyPlaylistUrl, "mixed_content_blocked");
        }

        var trimmed = baseUrl.TrimEnd('/');
        var directUrl = $"{trimmed}/v1/hls/sessions/{Uri.EscapeDataString(ctx.RemoteSessionId)}/playlist.m3u8?pt={Uri.EscapeDataString(ctx.PlaybackTicket)}";
        return new PlaybackRoutingDecision("direct", directUrl, ctx.ProxyPlaylistUrl, string.Empty);
    }

    public static string NormalizePlaybackMode(string? raw)
    {
        var value = (raw ?? string.Empty).Trim().ToLowerInvariant();
        return value switch
        {
            "direct" => "direct",
            "proxy" => "proxy",
            _ => "auto",
        };
    }

    private static bool IsInsecureNonLocalHttp(string url)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri)) return false;
        if (!string.Equals(uri.Scheme, "http", StringComparison.OrdinalIgnoreCase)) return false;
        var host = uri.Host;
        return !string.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase)
            && !string.Equals(host, "127.0.0.1", StringComparison.OrdinalIgnoreCase)
            && !string.Equals(host, "::1", StringComparison.OrdinalIgnoreCase);
    }
}
