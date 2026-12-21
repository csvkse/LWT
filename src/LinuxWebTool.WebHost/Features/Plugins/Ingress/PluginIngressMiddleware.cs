using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Contracts.Features.Services.Contracts;
using LinuxWebTool.WebHost.Composition;
using LinuxWebTool.WebHost.Features.Plugins.Gateway;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.WebHost.Features.Plugins.Ingress;

/// <summary>
/// 平台级通用声明式 Ingress 中间件。
/// 业务中立，由各插件微服务清单中的 Ingress 规则动态驱动。
/// 提供核心系统保留路由守卫 (HostReservedRoutes)、双轨制命名空间 (Standard Scoped vs Stealth Camouflage)、
/// 多维消歧仲裁策略 (Precedence Strategy)、CIDR 客户端白名单守卫、统一鉴权、主动探测伪装回落 (Web Fallback)、
/// 以及全双工流式对拷 (WebSocket / HTTP Upgrade Raw Duplex Stream) 能力。
/// </summary>
public sealed partial class PluginIngressMiddleware(
    RequestDelegate next,
    ILogger<PluginIngressMiddleware> logger)
{
    /// <summary>
    /// 控制面平台默认识别长耗时操作（如插件维护任务）的传输策略：
    /// 关闭响应缓冲并给予 600 秒空闲活动超时，避免 YARP 约 100 秒默认超时提前返回 502。
    /// 仍经 <see cref="PluginSubpathForwarder.ResolveRequestConfig"/> 统一钳制（10~3600 秒）。
    /// </summary>
    private static readonly IngressTransportConfig ControlPlaneTransport = new()
    {
        BufferPolicy = "unbuffered",
        ActivityTimeoutSeconds = 600
    };

    private sealed record IngressCandidate(
        PluginInstanceDto Plugin,
        PluginIngressRoute Route,
        string MatchedPath,
        int Score);

    public async Task InvokeAsync(
        HttpContext context,
        IIngressRoutingTable routingTable,
        IDuplexStreamForwarder forwarder,
        IHttpClientFactory httpClientFactory)
    {
        var requestPath = context.Request.Path.Value ?? "/";

        // 1. 核心系统保留路由快速短路（绝对保护控制面 REST API、前端 SPA 静态资源与终端）
        if (HostReservedRoutes.IsReserved(requestPath))
        {
            await next(context);
            return;
        }

        var ct = context.RequestAborted;
        var activeRoutes = routingTable.GetActiveRoutes();
        if (activeRoutes.Count == 0)
        {
            await next(context);
            return;
        }

        // 1.5 控制面命名空间隔离（最高优先级）：/plugins/{id}{prefix} 走插件主端口，
        // 永不落入数据面 Prefix / 路由，从而不必逐条枚举 /status、/install、/start。
        if (await TryForwardControlPlaneAsync(context, activeRoutes, requestPath, ct))
        {
            return;
        }

        // 2. 收集所有匹配当前请求的有效候选路由并执行多维消歧仲裁评分
        var candidates = new List<IngressCandidate>();

        foreach (var active in activeRoutes)
        {
            if (!IsPathMatch(active.EffectivePath, active.IsExact ? "Exact" : "Prefix", requestPath))
                continue;

            if (!IsHeaderMatch(context, active.Route.Match.Headers))
                continue;

            // 计算多维消歧评分 (Precedence Score)
            int score = CalculatePrecedenceScore(context, active.Route, active.EffectivePath, active.IsExact);
            candidates.Add(new IngressCandidate(active.Plugin, active.Route, active.EffectivePath, score));
        }

        if (candidates.Count == 0)
        {
            // 未匹配任何插件 Ingress 路由，继续主宿主管线
            await next(context);
            return;
        }

        // 3. 策略仲裁：选取最高评分的胜出路由（确定性消除竞态）
        var winner = candidates.OrderByDescending(c => c.Score)
                               .ThenBy(c => c.Plugin.Id, StringComparer.Ordinal)
                               .First();

        var winningPlugin = winner.Plugin;
        var winningRoute = winner.Route;

        // 4. 执行通用安全与条件守卫校验（IP CIDR 白名单 + 统一鉴权）
        var (isAllowed, reason) = EvaluateSecurity(context, winningPlugin, winningRoute.Security);
        if (!isAllowed)
        {
            logger.LogWarning("[PluginIngress] 路由 '{RouteName}' 鉴权未通过: {Reason} (Path: {Path})",
                winningRoute.Name, reason, requestPath);

            if (string.Equals(winningRoute.Fallback.OnUnauthorized, "passthrough_to_default_spa", StringComparison.OrdinalIgnoreCase))
            {
                // 核心伪装回落机制：将未授权的主动探测流量静默流转至宿主默认 SPA 前端管线，完全隐匿服务特征
                await ServeSpaFallbackAsync(context, next);
                return;
            }

            if (string.Equals(winningRoute.Fallback.OnUnauthorized, "status_code_404", StringComparison.OrdinalIgnoreCase))
            {
                context.Response.StatusCode = StatusCodes.Status404NotFound;
                return;
            }

            // 默认 JSON 401 拒绝
            context.Response.StatusCode = StatusCodes.Status401Unauthorized;
            context.Response.ContentType = "application/json; charset=utf-8";
            await context.Response.WriteAsJsonAsync(
                new MessageResponse($"微服务 Ingress 访问拒绝: {reason}"),
                AppJsonSerializerContext.Default.MessageResponse);
            return;
        }

        // 5. 验证微服务目标后端端口
        // customPort 路由自带固定端口（插件内部的第二个监听，例如 GUI 子进程），
        // 具名端口（{port:name}）同样不依赖分配端口；二者都跳过这道守卫。
        var port = winningPlugin.AllocatedPort ?? 0;
        var usesCustomPort = string.Equals(
            winningRoute.Target?.Type, "customPort", StringComparison.OrdinalIgnoreCase);
        var usesNamedPort = winningRoute.Target?.Destination?.Contains("{port:", StringComparison.OrdinalIgnoreCase) == true;
        if (port <= 0 && !usesCustomPort && !usesNamedPort)
        {
            if (string.Equals(winningRoute.Fallback.OnFailure, "passthrough_to_default_spa", StringComparison.OrdinalIgnoreCase))
            {
                await ServeSpaFallbackAsync(context, next);
                return;
            }

            context.Response.StatusCode = StatusCodes.Status502BadGateway;
            context.Response.ContentType = "application/json; charset=utf-8";
            await context.Response.WriteAsJsonAsync(
                new MessageResponse($"微服务 '{winningPlugin.Id}' 端口未就绪"),
                AppJsonSerializerContext.Default.MessageResponse);
            return;
        }

        var (host, targetPort) = ResolveDestination(winningRoute.Target ?? new IngressTargetConfig(), port, winningPlugin.AllocatedExtraPorts);

        // 6. 根据 Transport 模式进行全双工流劫持或 HTTP 代理转发
        var mode = (winningRoute.Transport?.Mode ?? "http_reverse_proxy").ToLowerInvariant();
        if (mode == "subpath_proxy")
        {
            // 子路径反代：复用 YARP 转发器完成剥前缀、Host 策略与 Set-Cookie / Location 改写。
            // 直接复用中间件已仲裁出的路由与生效路径：stealth 轨与别名路由因此不会被
            // 解析器自行拼出的 /plugins/{id} 覆盖掉（那是「配置对了却 502」的根因）。
            if (!PluginGatewayRouteResolver.TryResolve(winningPlugin, winningRoute, winner.MatchedPath, port, out var subpathPolicy, out var rejectReason))
            {
                // 胜出路由声明为 subpath_proxy 却无法解析策略：显式 502，严禁落回旧 http_reverse_proxy 路径丢失改写语义。
                logger.LogWarning("[PluginIngress] 插件 '{PluginId}' 的 subpath_proxy 路由无法解析策略: {Reason} (Path: {Path})",
                    winningPlugin.Id, rejectReason, requestPath);
                context.Response.StatusCode = StatusCodes.Status502BadGateway;
                context.Response.ContentType = "application/json; charset=utf-8";
                await context.Response.WriteAsJsonAsync(
                    new MessageResponse($"插件 '{winningPlugin.Id}' 未匹配到可用的子路径反代路由"),
                    AppJsonSerializerContext.Default.MessageResponse);
                return;
            }

            // 匿名路由（auth: "none"）严禁注入内部密钥
            var resolvedSecret = PluginOutboundHeaderPolicy.ResolveInternalSecretForIngress(
                winningRoute.Security.Auth,
                winningPlugin.InternalSecret);

            // 上游用一次性引导令牌保护首页时，裸访问挂载根必然 401。转换器在观察到该 401 后
            // 使用插件自身控制面密钥向 /entry 索取一次入口重定向（不向匿名上游数据面透传内部密钥）。
            var bootstrapSecret = winningPlugin.InternalSecret;
            var bootstrapper = context.RequestServices.GetRequiredService<PluginEntryBootstrapper>();
            Func<HttpContext, Task<bool>>? onUnauthorized = !string.IsNullOrWhiteSpace(bootstrapSecret)
                ? (ctx) => bootstrapper.TryBootstrapAsync(ctx, subpathPolicy, port, bootstrapSecret, ct)
                : null;

            var subpathForwarder = context.RequestServices.GetRequiredService<PluginSubpathForwarder>();
            var result = await subpathForwarder.ForwardAsync(context, subpathPolicy, resolvedSecret, ct, onUnauthorized);
            if (!result.Forwarded && !context.Response.HasStarted)
            {
                // 仅真正的转发失败才覆盖响应；上游自身的 502 及响应头保持原样。
                context.Response.StatusCode = StatusCodes.Status502BadGateway;
                context.Response.ContentType = "application/json; charset=utf-8";
                await context.Response.WriteAsJsonAsync(
                    new MessageResponse($"插件后端服务访问失败: '{winningPlugin.Id}'"),
                    AppJsonSerializerContext.Default.MessageResponse);
            }
            return;
        }

        if (mode == "duplex_stream")
        {
            if (context.WebSockets.IsWebSocketRequest)
            {
                string? negotiatedSubProtocol = null;
                if (context.Request.Headers.TryGetValue("Sec-WebSocket-Protocol", out var clientProtocols))
                {
                    var requested = clientProtocols.ToString().Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
                    foreach (var p in requested)
                    {
                        if (p.Equals("lwt.v1", StringComparison.OrdinalIgnoreCase) ||
                            p.Equals("chat.v1", StringComparison.OrdinalIgnoreCase) ||
                            p.Equals("stream.v1", StringComparison.OrdinalIgnoreCase) ||
                            (!string.IsNullOrEmpty(winningRoute.Security.TokenSubprotocolPrefix) &&
                             p.StartsWith(winningRoute.Security.TokenSubprotocolPrefix, StringComparison.OrdinalIgnoreCase)))
                        {
                            negotiatedSubProtocol = p;
                            break;
                        }
                    }
                }

                using var webSocket = negotiatedSubProtocol != null
                    ? await context.WebSockets.AcceptWebSocketAsync(negotiatedSubProtocol)
                    : await context.WebSockets.AcceptWebSocketAsync();

                await forwarder.ForwardWebSocketToTcpAsync(webSocket, host, targetPort, ct);
                return;
            }

            var upgradeFeature = context.Features.Get<IHttpUpgradeFeature>();
            if (upgradeFeature != null && upgradeFeature.IsUpgradableRequest)
            {
                using var rawStream = await upgradeFeature.UpgradeAsync();
                await forwarder.ForwardStreamToTcpAsync(rawStream, host, targetPort, ct);
                return;
            }

            // 客户端发起的是普通 HTTP 请求而非双工升级握手
            if (string.Equals(winningRoute.Fallback.OnUnauthorized, "passthrough_to_default_spa", StringComparison.OrdinalIgnoreCase))
            {
                // 普通 HTTP 探测直接回落至默认 SPA
                await ServeSpaFallbackAsync(context, next);
                return;
            }

            context.Response.StatusCode = StatusCodes.Status400BadRequest;
            await context.Response.WriteAsync("Duplex stream upgrade required (WebSocket or HTTP Upgrade)", ct);
            return;
        }
        else
        {
            // http_reverse_proxy 或 sse：统一收敛到 YARP 转发器（原生支持 WebSocket、连接池与内部头策略）
            await ForwardHttpViaYarpAsync(context, winningPlugin, winningRoute, winner.MatchedPath, host, targetPort);
            return;
        }
    }

    /// <summary>
    /// 把 <c>http_reverse_proxy</c> / <c>sse</c> 路由收敛到 YARP 子路径转发器：
    /// 剥前缀基准遵循 <c>target.stripPrefix</c>（开=路由匹配路径，关=不剥），Host 与响应改写沿用清单，
    /// 内部密钥由 PluginOutboundHeaderPolicy 按路由鉴权模式裁决（auth: "none" 严禁注入）。
    /// </summary>
    private async Task ForwardHttpViaYarpAsync(
        HttpContext context,
        PluginInstanceDto plugin,
        PluginIngressRoute route,
        string matchedPath,
        string host,
        int targetPort)
    {
        var target = route.Target ?? new IngressTargetConfig();
        var policy = new PluginProxyPolicy(
            plugin.Id,
            target.StripPrefix ? matchedPath : string.Empty,
            $"http://{host}:{targetPort}",
            target.UpstreamHost,
            route.Rewrite ?? new IngressRewriteConfig(),
            Transport: route.Transport);

        var resolvedSecret = PluginOutboundHeaderPolicy.ResolveInternalSecretForIngress(
            route.Security.Auth,
            plugin.InternalSecret);

        var forwarder = context.RequestServices.GetRequiredService<PluginSubpathForwarder>();
        var result = await forwarder.ForwardAsync(context, policy, resolvedSecret, context.RequestAborted);
        if (!result.Forwarded && !context.Response.HasStarted)
        {
            context.Response.StatusCode = StatusCodes.Status502BadGateway;
            context.Response.ContentType = "application/json; charset=utf-8";
            await context.Response.WriteAsJsonAsync(
                new MessageResponse($"插件后端服务访问失败: '{plugin.Id}'"),
                AppJsonSerializerContext.Default.MessageResponse);
        }
    }

    /// <summary>
    /// 控制面转发：已启用 <c>ingress.controlPlane</c> 的插件，其 <c>/plugins/{id}{prefix}</c> 请求
    /// 一律定向到插件主端口（Bridge）并经 YARP 转发，自动注入内部密钥。
    /// 返回 true 表示已处理（含 401/502 拒绝），调用方必须立即结束本次请求。
    /// </summary>
    private async Task<bool> TryForwardControlPlaneAsync(
        HttpContext context,
        IReadOnlyList<ActiveIngressRoute> activeRoutes,
        string requestPath,
        CancellationToken ct)
    {
        ActiveIngressRoute? claimed = null;
        string claimedPrefix = "";
        foreach (var active in activeRoutes.OrderBy(r => r.Plugin.Id, StringComparer.Ordinal))
        {
            var controlPlane = active.Plugin.Manifest.Ingress?.ControlPlane;
            if (controlPlane is not { Enabled: true })
            {
                continue;
            }

            var prefix = NormalizeControlPrefix(controlPlane.Prefix);
            var controlRoot = $"/plugins/{active.Plugin.Id}{prefix}";
            if (!IsPathMatch(controlRoot, "Prefix", requestPath))
            {
                continue;
            }

            claimed = active;
            claimedPrefix = prefix;
            break;
        }

        if (claimed is null)
        {
            return false;
        }

        var plugin = claimed.Plugin;
        var controlPlaneConfig = plugin.Manifest.Ingress!.ControlPlane;

        var (isAllowed, reason) = EvaluateSecurity(
            context,
            plugin,
            new IngressSecurityConfig { Auth = controlPlaneConfig.Auth });
        if (!isAllowed)
        {
            logger.LogWarning("[PluginIngress] 控制面 '{PluginId}' 鉴权未通过: {Reason} (Path: {Path})",
                plugin.Id, reason, requestPath);
            context.Response.StatusCode = StatusCodes.Status401Unauthorized;
            context.Response.ContentType = "application/json; charset=utf-8";
            await context.Response.WriteAsJsonAsync(
                new MessageResponse($"微服务控制面访问拒绝: {reason}"),
                AppJsonSerializerContext.Default.MessageResponse);
            return true;
        }

        var port = plugin.AllocatedPort ?? 0;
        if (port <= 0)
        {
            context.Response.StatusCode = StatusCodes.Status502BadGateway;
            context.Response.ContentType = "application/json; charset=utf-8";
            await context.Response.WriteAsJsonAsync(
                new MessageResponse($"微服务 '{plugin.Id}' 端口未就绪"),
                AppJsonSerializerContext.Default.MessageResponse);
            return true;
        }

        // StripControlPrefix=true：挂载前缀含控制前缀，上游收到 /status；
        // false：挂载前缀仅到插件命名空间，上游收到 /_control/status。
        var mountPrefix = controlPlaneConfig.StripControlPrefix
            ? $"/plugins/{plugin.Id}{claimedPrefix}"
            : $"/plugins/{plugin.Id}";

        var policy = new PluginProxyPolicy(
            plugin.Id,
            mountPrefix,
            $"http://127.0.0.1:{port}",
            "loopback",
            new IngressRewriteConfig(),
            Transport: ControlPlaneTransport);

        var resolvedControlSecret = PluginOutboundHeaderPolicy.ResolveInternalSecretForIngress(
            controlPlaneConfig.Auth,
            plugin.InternalSecret);

        var forwarder = context.RequestServices.GetRequiredService<PluginSubpathForwarder>();
        var result = await forwarder.ForwardAsync(context, policy, resolvedControlSecret, ct);
        if (!result.Forwarded && !context.Response.HasStarted)
        {
            context.Response.StatusCode = StatusCodes.Status502BadGateway;
            context.Response.ContentType = "application/json; charset=utf-8";
            await context.Response.WriteAsJsonAsync(
                new MessageResponse($"插件后端服务访问失败: '{plugin.Id}'"),
                AppJsonSerializerContext.Default.MessageResponse);
        }

        return true;
    }

    /// <summary>规范化控制前缀：保证前导 <c>/</c>、去掉尾部 <c>/</c>；空值回退 <c>/_control</c>。</summary>
    internal static string NormalizeControlPrefix(string? prefix)
    {
        var value = (prefix ?? string.Empty).Trim();
        if (value.Length == 0)
        {
            return "/_control";
        }

        if (!value.StartsWith('/'))
        {
            value = "/" + value;
        }

        value = value.TrimEnd('/');
        return value.Length == 0 ? "/_control" : value;
    }

    /// <summary>
    /// 解析生效路径：区分标准隔离轨 (Standard) 与特权伪装轨 (Stealth)。
    /// 严禁任何模式侵犯宿主系统保留路径。
    /// </summary>
    internal static List<(string Path, bool IsExact)> ResolveEffectivePaths(
        string pluginId,
        IngressMatchConfig match,
        bool isStealth,
        ILogger logger)
    {
        var result = new List<(string Path, bool IsExact)>();
        bool isExact = string.Equals(match.PathType, "Exact", StringComparison.OrdinalIgnoreCase);

        var rawPaths = new List<string>();
        if (!string.IsNullOrWhiteSpace(match.Path))
        {
            rawPaths.Add(match.Path.Trim());
        }
        if (match.Aliases != null && match.Aliases.Count > 0)
        {
            foreach (var alias in match.Aliases)
            {
                if (!string.IsNullOrWhiteSpace(alias))
                    rawPaths.Add(alias.Trim());
            }
        }

        foreach (var raw in rawPaths)
        {
            if (isStealth)
            {
                // 特权伪装轨：需通过保留路由准入验证
                var (isAllowed, reason) = HostReservedRoutes.ValidateDeclaredPath(raw);
                if (!isAllowed)
                {
                    logger.LogWarning("[PluginIngress] 插件 '{PluginId}' 声明的伪装路径 '{Path}' 被准入守卫拦截: {Reason}",
                        pluginId, raw, reason);
                    continue;
                }
                result.Add((raw, isExact));
            }
            else
            {
                // 标准隔离轨：自动挂载统一插件前缀 /plugins/{pluginId}/...
                var cleanPath = raw.TrimStart('/');
                var scopedPath = cleanPath.Length == 0 ? $"/plugins/{pluginId}" : $"/plugins/{pluginId}/{cleanPath}";
                result.Add((scopedPath, isExact));
            }
        }

        return result;
    }

    /// <summary>
    /// 多维消歧优先级评分矩阵 (Precedence Strategy)
    /// </summary>
    private static int CalculatePrecedenceScore(
        HttpContext context,
        PluginIngressRoute route,
        string matchedPath,
        bool isExact)
    {
        int score = 0;

        // 1. 特权子协议消歧 (最高权重 +1000)
        if (!string.IsNullOrEmpty(route.Security.TokenSubprotocolPrefix) &&
            context.Request.Headers.TryGetValue("Sec-WebSocket-Protocol", out var subprotocols))
        {
            var prefix = route.Security.TokenSubprotocolPrefix;
            foreach (var sp in subprotocols.ToString().Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
            {
                if (sp.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                {
                    score += 1000;
                    break;
                }
            }
        }

        // 2. 请求头精确匹配消歧 (权重 +500)
        if (route.Match.Headers.Count > 0)
        {
            score += 500;
        }

        // 3. 路径精确度消歧 (Exact 比 Prefix 高 +200)
        if (isExact)
        {
            score += 200;
        }

        // 4. 最长前缀消歧 (长路径优先 +每字符1分)
        score += Math.Min(matchedPath.Length, 100);

        return score;
    }

    private static bool IsHeaderMatch(HttpContext context, IReadOnlyDictionary<string, string> headers)
    {
        if (headers is null || headers.Count == 0) return true;

        foreach (var (headerKey, expectedVal) in headers)
        {
            if (headerKey.Equals("Upgrade", StringComparison.OrdinalIgnoreCase))
            {
                var isWs = context.WebSockets.IsWebSocketRequest;
                var upgradeVal = context.Request.Headers.Upgrade.ToString();
                if (!isWs && !upgradeVal.Contains(expectedVal, StringComparison.OrdinalIgnoreCase))
                {
                    return false;
                }
            }
            else
            {
                if (!context.Request.Headers.TryGetValue(headerKey, out var actualVal) ||
                    !actualVal.ToString().Contains(expectedVal, StringComparison.OrdinalIgnoreCase))
                {
                    return false;
                }
            }
        }

        return true;
    }

    private static bool IsPathMatch(string pattern, string pathType, string requestPath)
    {
        if (string.Equals(pathType, "Exact", StringComparison.OrdinalIgnoreCase))
        {
            return string.Equals(requestPath, pattern, StringComparison.OrdinalIgnoreCase);
        }

        // Prefix
        if (string.Equals(pattern, "/", StringComparison.Ordinal))
        {
            return true;
        }

        return requestPath.StartsWith(pattern, StringComparison.OrdinalIgnoreCase) &&
               (requestPath.Length == pattern.Length ||
                pattern.EndsWith('/') ||
                requestPath[pattern.Length] == '/');
    }

    private static async Task ServeSpaFallbackAsync(HttpContext context, RequestDelegate next)
    {
        var webRoot = context.RequestServices.GetService<Microsoft.AspNetCore.Hosting.IWebHostEnvironment>()?.WebRootPath
                      ?? Path.Combine(AppContext.BaseDirectory, "wwwroot");
        var indexHtml = Path.Combine(webRoot, "index.html");
        if (File.Exists(indexHtml))
        {
            context.Response.StatusCode = StatusCodes.Status200OK;
            context.Response.ContentType = "text/html; charset=utf-8";
            await context.Response.SendFileAsync(indexHtml);
            return;
        }

        context.SetEndpoint(null);
        await next(context);
    }

    private static (string Host, int Port) ResolveDestination(
        IngressTargetConfig target,
        int allocatedPort,
        IReadOnlyDictionary<string, int>? extraPorts = null)
    {
        var dest = target.Destination;
        if (string.IsNullOrWhiteSpace(dest))
        {
            dest = "127.0.0.1:{port}";
        }

        dest = dest.Replace("{port}", allocatedPort.ToString());

        // 具名内部端口：{port:name} → 平台为清单声明的该名称分配的端口。
        if (extraPorts is { Count: > 0 })
        {
            foreach (var (name, value) in extraPorts)
            {
                dest = dest.Replace($"{{port:{name}}}", value.ToString(), StringComparison.OrdinalIgnoreCase);
            }
        }

        var host = "127.0.0.1";
        var port = allocatedPort;

        // 目标可能携带 http:// 或 https:// 前缀；按 ':' 切分会把 host 错切成 "http"。
        // 先按绝对 URI 解析，解析失败（缺 scheme 或非法）才退化为 host:port 字面切分。
        if (Uri.TryCreate(dest, UriKind.Absolute, out var uri) && !string.IsNullOrEmpty(uri.Host))
        {
            host = uri.Host;
            if (uri.Port is >= 1 and <= 65535)
            {
                port = uri.Port;
            }
        }
        else if (dest.Contains(':'))
        {
            var separator = dest.LastIndexOf(':');
            var candidateHost = dest[..separator];
            if (candidateHost.Length > 0)
            {
                host = candidateHost;
            }
            if (int.TryParse(dest[(separator + 1)..], out var parsedPort))
            {
                port = parsedPort;
            }
        }

        return (host, port);
    }

}
