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

    private IngressControlPlaneConfig? _controlPlane;

    /// <summary>
    /// 控制面命名空间隔离（<c>/plugins/{id}/_control/*</c>）：把安装、启停、状态查询等
    /// 平台-插件控制指令与工作台数据面路由分开，避免开发者逐条枚举 Exact 路由。
    /// 缺省为关闭，保持旧清单行为。
    /// </summary>
    public IngressControlPlaneConfig ControlPlane
    {
        get => _controlPlane ?? new();
        init => _controlPlane = value;
    }

    public IReadOnlyList<PluginIngressRoute> Routes { get; init; } = [];
}

/// <summary>
/// 控制面保留前缀配置。启用后平台把 <c>/plugins/{id}{prefix}</c> 下的请求
/// 定向转发到插件主端口（<c>allocatedPort</c>，即 Bridge），并注入 <c>X-LWT-Internal-Secret</c>。
/// </summary>
public sealed record IngressControlPlaneConfig
{
    /// <summary>是否启用控制面路由。缺省关闭。</summary>
    public bool Enabled { get; init; }

    /// <summary>保留前缀；规范化为前导 <c>/</c>、无尾 <c>/</c>。</summary>
    public string Prefix { get; init; } = "/_control";

    /// <summary>是否剥离控制前缀：true 时上游收到 <c>/status</c>；false 时收到 <c>/_control/status</c>。</summary>
    public bool StripControlPrefix { get; init; } = true;

    /// <summary>控制面鉴权模式，取值同 <see cref="IngressSecurityConfig.Auth"/>；默认要求平台登录会话。</summary>
    public string Auth { get; init; } = "platform_session";
}

/// <summary>
/// 声明式 Ingress 路由规则定义（对齐 K8s Gateway API 与 YARP 规范）。
/// </summary>
public sealed record PluginIngressRoute
{
    public string Name { get; init; } = "";

    /// <summary>
    /// 路由用途语义：<c>"web"</c> 表示浏览器可直接访问并返回 HTML 页面；
    /// <c>"api"</c>（默认）表示纯 JSON/接口代理，不构成可打开的网页入口。
    /// </summary>
    public string Purpose { get; init; } = "api";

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

    private IngressEntryConfig? _entry;

    /// <summary>
    /// 上游入口引导：上游用一次性引导令牌（随机、仅进程内可知）保护首页时，
    /// 平台在首页收到 401 后向插件控制面索取带令牌的入口 URL 并重定向浏览器。
    /// 缺省为关闭，保持既有行为。
    /// </summary>
    public IngressEntryConfig Entry
    {
        get => _entry ?? new();
        init => _entry = value;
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

    /// <summary>可选流式空闲活动超时（秒）；0 表示沿用平台默认值（unbuffered 模式默认 600 秒）。有效范围 10~3600。</summary>
    public int ActivityTimeoutSeconds { get; init; }
}

/// <summary>子路径反代的响应改写开关；缺省全关，保持旧行为。</summary>
public sealed record IngressRewriteConfig
{
    /// <summary>是否把 Set-Cookie 的 Path 改写为插件挂载前缀。</summary>
    public bool CookiePath { get; init; }

    /// <summary>是否把 3xx Location 响应头改写为插件挂载前缀。</summary>
    public bool Location { get; init; }

    /// <summary>
    /// 是否改写响应体中引用站点根的相对 URL。
    /// <para>当前未实现（预留/暂不支持）：子路径反代转换器仅处理
    /// Set-Cookie 与 Location。现代打包产物的动态 import / Worker / WebSocket URL 无法安全正则重写，
    /// 因此该开关为无效字段，请勿依赖。</para>
    /// </summary>
    public bool BodyRootRelative { get; init; }
}

public sealed record IngressSecurityConfig
{
    public string Auth { get; init; } = "inherit"; // "inherit" | "platform_session" | "secret_token" | "bearer_token" | "none"
    public string TokenHeader { get; init; } = "X-LWT-Token";
    /// <summary>可选请求头令牌前缀（如 <c>"Bearer "</c>）；配置后提取器会校验并剥离该前缀。</summary>
    public string? TokenPrefix { get; init; }
    /// <summary>在 <c>secret_token</c> 模式下是否额外接受 <c>Authorization: Bearer &lt;token&gt;</c>。</summary>
    public bool AllowBearerAuth { get; init; }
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

/// <summary>
/// 上游入口引导契约（Entry Bootstrap）。
/// 有些上游工作台（如 dsh）只接受一次性引导令牌：令牌随机生成、仅父进程从子进程
/// stdout 得知，且不可配置。平台因此在首页被上游以 401 拒绝时，可以向插件声明
/// 的控制面端点索取带令牌的入口 URL，并重定向浏览器，使浏览器以正确凭据进入。
/// </summary>
public sealed record IngressEntryConfig
{
    /// <summary>是否启用入口引导。缺省关闭。</summary>
    public bool Enabled { get; init; }

    /// <summary>
    /// 平台向插件控制面查询入口 URL 的路径（相对插件分配端口），如 <c>/entry</c>。
    /// 该端点在插件内部，因此由平台注入 <c>X-LWT-Internal-Secret</c> 标识可信来源。
    /// </summary>
    public string BootstrapPath { get; init; } = "/entry";

    /// <summary>查询超时（毫秒）；超时按不可用处理，回落到上游原始 401。</summary>
    public int TimeoutMs { get; init; } = 3000;
}
