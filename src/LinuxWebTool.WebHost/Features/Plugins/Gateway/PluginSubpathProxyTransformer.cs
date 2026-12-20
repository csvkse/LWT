using System.Net.Http;
using System.Text.RegularExpressions;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using Microsoft.AspNetCore.Http;
using Yarp.ReverseProxy.Forwarder;

namespace LinuxWebTool.WebHost.Features.Plugins.Gateway;

/// <summary>
/// 插件子路径反向代理的不可变转发策略快照。
/// 由 <c>PluginGatewayRouteResolver</c> 从 manifest 解析后按请求快照一次。
/// </summary>
/// <param name="PluginId">插件标识（不含 <c>/plugins/</c> 前缀）。</param>
/// <param name="MountPrefix">平台对外挂载前缀，如 <c>/plugins/dsh</c>（无尾部斜杠）。</param>
/// <param name="Destination">上游基地址，如 <c>http://127.0.0.1:18088</c>（端口已展开）。</param>
/// <param name="UpstreamHost">上游 Host 策略：<c>loopback</c> 覆盖为目标 authority，<c>preserve</c> 透传浏览器 Host。</param>
/// <param name="Rewrite">响应改写开关（Cookie Path / Location / 响应体根相对路径）。</param>
/// <param name="Entry">入口引导策略；关闭时保持上游 401 原样。</param>
/// <param name="Transport">传输策略（缓冲与流式空闲活动超时）；null 时沿用平台默认。</param>
public sealed record PluginProxyPolicy(
    string PluginId,
    string MountPrefix,
    string Destination,
    string UpstreamHost,
    IngressRewriteConfig Rewrite,
    IngressEntryConfig? Entry = null,
    IngressTransportConfig? Transport = null);

/// <summary>
/// 子路径反向代理的 YARP <see cref="HttpTransformer"/>：剥前缀、内部头隔离、Host 策略，以及 Set-Cookie / Location 改写。
/// 仅承载转发逻辑，不参与鉴权、状态机与路由仲裁。
/// </summary>
public sealed partial class PluginSubpathProxyTransformer : HttpTransformer
{
    private const string InternalSecretHeader = "X-LWT-Internal-Secret";
    private const string InternalHeaderPrefix = "X-LWT-";
    private const string TokenQueryName = "token";

    private readonly PluginProxyPolicy _policy;
    private readonly string? _internalSecret;
    private readonly string? _destinationAuthority;
    private readonly Func<HttpContext, Task<bool>>? _onUnauthorized;

    /// <summary>创建转换器。</summary>
    /// <param name="policy">本次请求的转发策略快照。</param>
    /// <param name="internalSecret">平台内部密钥；null 或空时不注入 <c>X-LWT-Internal-Secret</c>。</param>
    /// <param name="onUnauthorized">
    /// 上游对挂载根返回 401 时的入口引导回调；返回 true 表示已写出重定向，上游响应不再复制。
    /// </param>
    public PluginSubpathProxyTransformer(
        PluginProxyPolicy policy,
        string? internalSecret,
        Func<HttpContext, Task<bool>>? onUnauthorized = null)
    {
        _policy = policy;
        _internalSecret = string.IsNullOrEmpty(internalSecret) ? null : internalSecret;
        _onUnauthorized = onUnauthorized;
        _destinationAuthority = Uri.TryCreate(policy.Destination, UriKind.Absolute, out var destination)
            ? destination.Authority
            : null;
    }

    /// <summary>
    /// 构造上游请求：剥挂载前缀、剔除全部 <c>X-LWT-*</c> 内部头后按策略注入可信密钥，并落实 Host 策略。
    /// </summary>
    public override async ValueTask TransformRequestAsync(
        HttpContext httpContext,
        HttpRequestMessage proxyRequest,
        string destinationPrefix,
        CancellationToken cancellationToken)
    {
        await base.TransformRequestAsync(httpContext, proxyRequest, destinationPrefix, cancellationToken);

        var path = StripPrefix(httpContext.Request.Path.Value ?? "/", _policy.MountPrefix);
        proxyRequest.RequestUri = RequestUtilities.MakeDestinationAddress(
            _policy.Destination,
            new PathString(path[0] == '/' ? path : "/" + path),
            httpContext.Request.QueryString);

        // 内部头不得外泄：无条件剔除客户端伪造值，再只注入平台算出的可信密钥。
        foreach (var name in httpContext.Request.Headers.Keys)
        {
            if (name.StartsWith(InternalHeaderPrefix, StringComparison.OrdinalIgnoreCase))
            {
                proxyRequest.Headers.Remove(name);
            }
        }

        if (_internalSecret is not null)
        {
            proxyRequest.Headers.TryAddWithoutValidation(InternalSecretHeader, _internalSecret);
        }

        if (!string.Equals(_policy.UpstreamHost, "preserve", StringComparison.OrdinalIgnoreCase) &&
            _destinationAuthority is not null)
        {
            proxyRequest.Headers.Remove("Host");
            proxyRequest.Headers.TryAddWithoutValidation("Host", _destinationAuthority);

            // 上游若做同源校验（Origin != 自身 authority 即拒绝），必须连同 Origin 一起改写到目标 authority。
            // 仅当入站请求原本带有 Origin 时才改写；无 Origin 的请求（同源 GET / curl）不得凭空补一个。
            if (proxyRequest.Headers.Contains("Origin"))
            {
                var scheme = Uri.TryCreate(_policy.Destination, UriKind.Absolute, out var originDestination)
                    ? originDestination.Scheme
                    : "http";
                proxyRequest.Headers.Remove("Origin");
                proxyRequest.Headers.TryAddWithoutValidation("Origin", $"{scheme}://{_destinationAuthority}");
            }
        }
    }

    /// <summary>
    /// 改写上游响应：按策略前缀化 Set-Cookie 的 <c>Path=/</c> 与 Location。
    /// 响应已开始写出（SSE / 流式）时直接放行，避免修改已提交的响应头。
    /// </summary>
    public override async ValueTask<bool> TransformResponseAsync(
        HttpContext httpContext,
        HttpResponseMessage? proxyResponse,
        CancellationToken cancellationToken)
    {
        if (httpContext.Response.HasStarted)
        {
            return true;
        }

        // 上游以 401 拒绝挂载根时，交给入口引导回调处理；回调写出重定向后返回 false，
        // YARP 便不再复制上游响应（否则 303 会与上游 401 争夺同一响应）。
        if (proxyResponse is not null
            && proxyResponse.StatusCode == System.Net.HttpStatusCode.Unauthorized
            && _onUnauthorized is not null
            && await _onUnauthorized(httpContext))
        {
            return false;
        }

        var proxied = await base.TransformResponseAsync(httpContext, proxyResponse, cancellationToken);
        if (!proxied || proxyResponse is null)
        {
            return proxied;
        }

        // 契约 getter 永不返回 null，仍按外部输入防御。
        if (_policy.Rewrite is not { } rewrite)
        {
            return true;
        }

        var prefix = _policy.MountPrefix.TrimEnd('/') + "/";

        if (rewrite.CookiePath && httpContext.Response.Headers.TryGetValue("Set-Cookie", out var cookies))
        {
            var rewritten = new List<string>(cookies.Count);
            foreach (var cookie in cookies)
            {
                if (!string.IsNullOrEmpty(cookie))
                {
                    rewritten.Add(RewriteCookiePath(cookie, prefix));
                }
            }

            httpContext.Response.Headers.SetCookie = rewritten.ToArray();
        }

        if (rewrite.Location)
        {
            var location = httpContext.Response.Headers.Location.ToString();
            var rewritten = RewriteLocationCore(location, prefix, _destinationAuthority);

            if (rewritten is null)
            {
                httpContext.Response.Headers.Remove("Location");
            }
            else if (!string.Equals(rewritten, location, StringComparison.Ordinal))
            {
                httpContext.Response.Headers.Location = rewritten;
            }
        }

        return true;
    }

    /// <summary>
    /// 剥离挂载前缀：仅当路径等于前缀或以「前缀 + /」开头时剥离，避免误伤 <c>/plugins/dsh2</c> 等同级前缀。
    /// </summary>
    /// <param name="requestPath">入站路径，如 <c>/plugins/dsh/api/x</c>。</param>
    /// <param name="mountPrefix">挂载前缀，如 <c>/plugins/dsh</c>（尾部斜杠可有可无）。</param>
    /// <returns>剥离后的路径（以 <c>/</c> 开头）；不匹配时原样返回。</returns>
    public static string StripPrefix(string requestPath, string mountPrefix)
    {
        if (string.IsNullOrEmpty(requestPath))
        {
            return "/";
        }

        var mount = (mountPrefix ?? string.Empty).TrimEnd('/');
        if (mount.Length == 0)
        {
            return requestPath;
        }

        if (requestPath.Equals(mount, StringComparison.OrdinalIgnoreCase))
        {
            return "/";
        }

        return requestPath.StartsWith(mount + "/", StringComparison.OrdinalIgnoreCase)
            ? requestPath[mount.Length..]
            : requestPath;
    }

    /// <summary>
    /// 把 Set-Cookie 中值恰好为 <c>/</c> 的 <c>Path</c> 属性改写为插件挂载前缀；已嵌套路径与其余属性逐字节保留。
    /// </summary>
    /// <param name="rawSetCookie">单条 Set-Cookie 原始文本。</param>
    /// <param name="pathPrefix">目标路径前缀，如 <c>/plugins/dsh/</c>。</param>
    /// <returns>改写后的文本；无需改写时原样返回。</returns>
    public static string RewriteCookiePath(string rawSetCookie, string pathPrefix)
    {
        if (string.IsNullOrEmpty(rawSetCookie) || string.IsNullOrEmpty(pathPrefix))
        {
            return rawSetCookie;
        }

        return CookieRootPathRegex().Replace(rawSetCookie, "$1" + pathPrefix.Replace("$", "$$"));
    }

    /// <summary>
    /// 前缀化 Location：null/空、协议相对地址返回 null；根相对路径直接前缀化；
    /// 绝对 URI 前缀化其 PathAndQuery。未提供目标 authority，故不校验同源。
    /// </summary>
    /// <param name="location">上游 Location 头。</param>
    /// <param name="pathPrefix">目标路径前缀，如 <c>/plugins/dsh/</c>。</param>
    /// <returns>前缀化后的路径；不应保留时返回 null。</returns>
    public static string? RewriteLocation(string? location, string pathPrefix)
        => RewriteLocationCore(location, pathPrefix, destinationAuthority: null);

    private static string? RewriteLocationCore(string? location, string pathPrefix, string? destinationAuthority)
    {
        if (string.IsNullOrEmpty(location))
        {
            return null;
        }

        // 协议相对地址：目标不可信，按外部跳转处理。
        if (location.StartsWith("//", StringComparison.Ordinal))
        {
            return null;
        }

        var prefix = (pathPrefix ?? string.Empty).TrimEnd('/');

        if (location[0] == '/')
        {
            // 上游偶尔已返回带挂载前缀的根相对路径（如 /plugins/paseo/web/），
            // 重复拼接会变成 /plugins/paseo/plugins/paseo/web/ 触发 404。仅对完整路径段做幂等判断，
            // 避免 /plugins/paseo2 被误判为已前缀。
            if (prefix.Length > 0 && IsAlreadyPrefixed(location, prefix))
            {
                return location;
            }

            return prefix + location;
        }

        // 裸相对地址（"."、"./"、"next"、"../x"）：浏览器会以当前目录为基址解析，
        // 而当前目录已经是挂载前缀下的路径，因此原样保留即可——删除它会让页面停在
        // 原处（dsh 的启动令牌交换就返回 Location: ./）。
        if (!Uri.TryCreate(location, UriKind.Absolute, out var absolute))
        {
            return location;
        }

        if (destinationAuthority is not null &&
            !string.Equals(absolute.Authority, destinationAuthority, StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }

        var pathAndQuery = absolute.PathAndQuery;
        return prefix + (pathAndQuery.Length == 0 ? "/" : pathAndQuery);
    }

    private static bool IsAlreadyPrefixed(string location, string prefix)
    {
        // 允许末尾斜杠差异：/plugins/paseo 与 /plugins/paseo/ 视为同一前缀。
        if (string.Equals(location.TrimEnd('/'), prefix, StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        return location.StartsWith(prefix + "/", StringComparison.OrdinalIgnoreCase)
            || location.StartsWith(prefix + "?", StringComparison.OrdinalIgnoreCase)
            || location.StartsWith(prefix + "#", StringComparison.OrdinalIgnoreCase);
    }

    [GeneratedRegex(@"(?i)(;\s*path=)/(?=\s*(?:;|$))")]
    private static partial Regex CookieRootPathRegex();
}
