namespace LinuxWebTool.Contracts.Features.Plugins.Contracts;

/// <summary>
/// 平台级通用插件 Ingress 声明式配置。
/// 业务中立，适用于网络服务、全双工双向流、AI MCP (SSE)、在线终端与 Web 控制台等全生态微服务。
/// </summary>
public sealed record PluginIngressConfig
{
    public bool Enabled { get; init; } = true;

    /// <summary>
    /// 路由作用域模式：
    /// "standard" (默认): 自动挂载统一插件前缀 /plugins/{pluginId}/...，实现 100% 命名空间隔离；
    /// "stealth": 特权伪装模式，专门用于网络代理/防 DPI 审查微服务，允许申请全局根路径与混淆别名，受保留字守卫与冲突仲裁约束。
    /// </summary>
    public string Scope { get; init; } = "standard"; // "standard" | "stealth"

    public IReadOnlyList<PluginIngressRoute> Routes { get; init; } = [];
}

/// <summary>
/// 声明式 Ingress 路由规则定义（对齐 K8s Gateway API 与 YARP 规范）。
/// </summary>
public sealed record PluginIngressRoute
{
    public string Name { get; init; } = "";
    public IngressMatchConfig Match { get; init; } = new();
    public IngressTargetConfig Target { get; init; } = new();
    public IngressTransportConfig Transport { get; init; } = new();

    private IngressRewriteConfig? _rewrite;

    /// <summary>子路径反代的响应改写开关；缺省全关，保持旧行为。</summary>
    public IngressRewriteConfig Rewrite
    {
        get => _rewrite ?? new();
        init => _rewrite = value;
    }

    public IngressSecurityConfig Security { get; init; } = new();

    private IngressFallbackConfig? _fallback;

    /// <summary>未授权/失败回落策略；缺省为空配置（等价于返回 401 / 502）。</summary>
    public IngressFallbackConfig Fallback
    {
        get => _fallback ?? new();
        init => _fallback = value;
    }
}

public sealed record IngressMatchConfig
{
    public string Path { get; init; } = "/";
    public string PathType { get; init; } = "Prefix"; // "Prefix" | "Exact"
    public IReadOnlyList<string> Aliases { get; init; } = [];
    public IReadOnlyDictionary<string, string> Headers { get; init; } = new Dictionary<string, string>();
}

public sealed record IngressTargetConfig
{
    public string Type { get; init; } = "allocatedPort"; // "allocatedPort" | "customPort"
    public string Destination { get; init; } = "127.0.0.1:{port}";
    public bool StripPrefix { get; init; }

    private string? _upstreamHost;

    /// <summary>上游看到的 Host：loopback = 127.0.0.1:{port}；preserve = 浏览器 Host 原样透传。</summary>
    public string UpstreamHost
    {
        get => _upstreamHost ?? "loopback";
        init => _upstreamHost = value;
    }
}

public sealed record IngressTransportConfig
{
    /// <summary>http_reverse_proxy | duplex_stream | sse | subpath_proxy</summary>
    public string Mode { get; init; } = "http_reverse_proxy";

    /// <summary>缓冲策略：default = 平台默认；unbuffered = 逐块透传（SSE / 双向流）。</summary>
    public string BufferPolicy { get; init; } = "default";
}

/// <summary>子路径反代的响应改写开关；缺省全关，保持旧行为。</summary>
public sealed record IngressRewriteConfig
{
    /// <summary>是否把 Set-Cookie 的 Path 改写为插件挂载前缀。</summary>
    public bool CookiePath { get; init; }

    /// <summary>是否把 3xx Location 响应头改写为插件挂载前缀。</summary>
    public bool Location { get; init; }

    /// <summary>是否改写响应体中引用站点根的相对 URL。</summary>
    public bool BodyRootRelative { get; init; }
}

public sealed record IngressSecurityConfig
{
    public string Auth { get; init; } = "inherit"; // "inherit" | "platform_session" | "secret_token" | "none"
    public string TokenHeader { get; init; } = "X-LWT-Token";
    public string? TokenQuery { get; init; } = "token";
    public string? TokenSubprotocolPrefix { get; init; } = "lwt-token.";
    public string? SecretValue { get; init; }
    public string AllowedSubnets { get; init; } = "*";
}

public sealed record IngressFallbackConfig
{
    public string OnUnauthorized { get; init; } = "reject_json"; // "reject_json" | "passthrough_to_default_spa" | "status_code_404"
    public string OnFailure { get; init; } = "status_code_502";
}
