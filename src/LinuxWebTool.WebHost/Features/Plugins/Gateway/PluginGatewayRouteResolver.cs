using System.Globalization;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.WebHost.Features.Plugins.Ingress;
using Microsoft.Extensions.Logging.Abstractions;

namespace LinuxWebTool.WebHost.Features.Plugins.Gateway;

/// <summary>
/// 纯函数策略解析器：从插件实例清单解析出当前请求应使用的子路径反代策略。
/// 不参与鉴权、状态机与路由仲裁；仅把 manifest 契约映射为不可变的 <see cref="PluginProxyPolicy"/> 快照。
/// </summary>
public static class PluginGatewayRouteResolver
{
    /// <summary>子路径反代传输模式标识。</summary>
    private const string SubpathProxyMode = "subpath_proxy";

    /// <summary>
    /// 为一个已由中间件仲裁胜出的路由解析策略。
    /// 中间件已经算出正确的生效路径（标准轨挂载前缀 / stealth 轨全局路径 / 别名），
    /// 这里直接复用，避免解析器自行拼 <c>/plugins/{id}</c> 造成「配置对了却 502」。
    /// </summary>
    /// <param name="plugin">插件实例（只读取标识；不使用 <see cref="PluginInstanceDto.AllocatedPort"/>）。</param>
    /// <param name="route">中间件仲裁胜出的路由。</param>
    /// <param name="effectivePath">该路由的生效路径，如 <c>/plugins/dsh/status</c> 或 stealth 轨的 <c>/stream/live</c>。</param>
    /// <param name="allocatedPort">本次请求生效的上游端口；必须由调用方显式给出且大于 0（customPort 除外）。</param>
    /// <param name="policy">成功时为解析出的转发策略快照；失败时为 null。</param>
    /// <param name="rejectReason">失败原因：<c>unknown_port</c> 或 <c>transport_mismatch</c>；成功时为 null。</param>
    public static bool TryResolve(
        PluginInstanceDto plugin,
        PluginIngressRoute route,
        string effectivePath,
        int allocatedPort,
        out PluginProxyPolicy policy,
        out string? rejectReason)
    {
        policy = null!;

        if (!string.Equals(route.Transport?.Mode, SubpathProxyMode, StringComparison.OrdinalIgnoreCase))
        {
            rejectReason = "transport_mismatch";
            return false;
        }

        // 剥前缀基准是「命名空间根」，不是「路由匹配路径」：
        //   standard 轨：命名空间根恒为 /plugins/{id}，路由的 match.path 只是它下面的子路径
        //                （否则 /plugins/dsh/status 会被剥成 "/"，桥接侧 GET /status 变成 404）。
        //   stealth 轨：没有 /plugins/{id} 前缀，声明的全局路径（或别名）本身就是挂载点。
        var mountPrefix = ResolveMountPrefix(plugin, effectivePath);

        return BuildPolicy(plugin, route, mountPrefix, allocatedPort, out policy, out rejectReason);
    }

    /// <summary>
    /// 尝试为一个请求解析子路径反代策略（无需中间件仲裁的入口）。
    /// 生效路径按清单的 <c>scope</c> 与 <c>match.aliases</c> 展开，再取最具体的一条匹配，
    /// 与 <see cref="PluginIngressMiddleware"/> 的路径仲裁口径一致。
    /// </summary>
    /// <param name="plugin">插件实例（只读取其清单与标识；不使用 <see cref="PluginInstanceDto.AllocatedPort"/>）。</param>
    /// <param name="requestPath">入站请求路径，如 <c>/plugins/dsh/api/x</c>。</param>
    /// <param name="allocatedPort">本次请求生效的上游端口；必须由调用方显式给出且大于 0。</param>
    /// <param name="policy">成功时为解析出的转发策略快照；失败时为 null。</param>
    /// <param name="rejectReason">
    /// 失败原因，取值恰为：<c>no_ingress</c>（未声明或未启用 Ingress / 无路由）、
    /// <c>unknown_port</c>（端口未分配）、<c>no_route_match</c>（无 <c>subpath_proxy</c> 模式且路径匹配的路由）。
    /// 成功时为 null。
    /// </param>
    /// <returns>解析成功返回 true。</returns>
    public static bool TryResolve(
        PluginInstanceDto plugin,
        string requestPath,
        int allocatedPort,
        out PluginProxyPolicy policy,
        out string? rejectReason)
    {
        policy = null!;

        if (plugin.Manifest.Ingress is not { Enabled: true } ingress || ingress.Routes is not { Count: > 0 })
        {
            rejectReason = "no_ingress";
            return false;
        }

        var effectiveRequestPath = string.IsNullOrEmpty(requestPath) ? "/" : requestPath;
        var isStealth = string.Equals(ingress.Scope, "stealth", StringComparison.OrdinalIgnoreCase);

        // 生效路径展开复用中间件的唯一实现：scope 与 aliases 因此天然一致，
        // 解析器不必也不会再自行拼 /plugins/{id}。
        PluginIngressRoute? best = null;
        var bestPath = string.Empty;
        var bestScore = -1;

        foreach (var route in ingress.Routes)
        {
            if (route is null)
            {
                continue;
            }

            // 传输模式缺失（旧清单或反序列化写入 null）一律视为不匹配。
            if (!string.Equals(route.Transport?.Mode, SubpathProxyMode, StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            foreach (var (path, isExact) in PluginIngressMiddleware.ResolveEffectivePaths(
                         plugin.Id, route.Match, isStealth, NullLogger.Instance))
            {
                if (!PathMatches(path, isExact, effectiveRequestPath))
                {
                    continue;
                }

                var score = (isExact ? 1000 : 0) + Math.Min(path.Length, 500);
                if (score > bestScore)
                {
                    bestScore = score;
                    best = route;
                    bestPath = path;
                }
            }
        }

        if (best is null)
        {
            rejectReason = "no_route_match";
            return false;
        }

        return BuildPolicy(plugin, best, ResolveMountPrefix(plugin, bestPath), allocatedPort, out policy, out rejectReason);
    }

    /// <summary>
    /// 由路由与生效路径构造不可变策略快照，并统一处理端口语义。
    /// </summary>
    private static bool BuildPolicy(
        PluginInstanceDto plugin,
        PluginIngressRoute route,
        string mountPrefix,
        int allocatedPort,
        out PluginProxyPolicy policy,
        out string? rejectReason)
    {
        policy = null!;
        // 契约 getter 已兜底，仍按外部输入防御：目标/改写块为 null 时退化为缺省值。
        var target = route.Target ?? new IngressTargetConfig();

        // customPort 路由自带端口（插件内部的第二个监听，例如 GUI 子进程），
        // 不依赖平台分配的端口；因此未分配端口只对 allocatedPort 路由是拒绝条件。
        // 具名端口（{port:name}）同样自带来源：插件清单声明 + 平台分配。
        var usesCustomPort = string.Equals(target.Type, "customPort", StringComparison.OrdinalIgnoreCase);
        var hasNamedPort = ContainsNamedPortPlaceholder(target.Destination);
        if (!usesCustomPort && !hasNamedPort && allocatedPort <= 0)
        {
            rejectReason = "unknown_port";
            return false;
        }

        var destination = BuildDestination(target.Destination, allocatedPort, plugin.AllocatedExtraPorts);

        // 固定端口却不能展开出可用端口时，宁可显式拒绝也不静默打回插件自己的端口。
        if ((usesCustomPort || hasNamedPort) && !HasUsablePort(destination))
        {
            rejectReason = "unknown_port";
            return false;
        }

        policy = new PluginProxyPolicy(
            plugin.Id,
            mountPrefix,
            destination,
            string.IsNullOrWhiteSpace(target.UpstreamHost) ? "loopback" : target.UpstreamHost,
            route.Rewrite ?? new IngressRewriteConfig(),
            route.Entry,
            route.Transport);
        rejectReason = null;
        return true;
    }

    /// <summary>
    /// 计算剥前缀基准（命名空间根）。
    /// standard 轨的命名空间根固定为 <c>/plugins/{id}</c>：同一插件的所有路由共享它，
    /// 子路由（如 <c>/plugins/dsh/status</c>）不能把自身匹配路径当作根，否则请求会被剥成 <c>/</c>。
    /// stealth 轨没有插件前缀，声明的全局路径（或别名）本身就是挂载点。
    /// </summary>
    private static string ResolveMountPrefix(PluginInstanceDto plugin, string effectivePath)
    {
        var isStealth = string.Equals(plugin.Manifest.Ingress?.Scope, "stealth", StringComparison.OrdinalIgnoreCase);
        if (isStealth)
        {
            var path = (effectivePath ?? string.Empty).TrimEnd('/');
            return path.Length == 0 ? "/" : path;
        }

        return $"/plugins/{plugin.Id}";
    }

    /// <summary>判定固定端口目标是否真的带上了可用端口：残留 <c>{port}</c> 占位符、
    /// URI 非法或端口越界都视为不可用。
    /// </summary>
    private static bool HasUsablePort(string destination)
    {
        if (destination.Contains("{port}", StringComparison.Ordinal))
        {
            return false;
        }

        return Uri.TryCreate(destination, UriKind.Absolute, out var uri)
            && uri.Port is >= 1 and <= 65535;
    }

    /// <summary>
    /// 对已展开的生效路径做 Prefix / Exact 匹配（与中间件同口径）。
    /// </summary>
    private static bool PathMatches(string pattern, bool isExact, string requestPath)
    {
        if (isExact)
        {
            return string.Equals(requestPath, pattern, StringComparison.OrdinalIgnoreCase);
        }

        return string.Equals(requestPath, pattern, StringComparison.OrdinalIgnoreCase)
            || requestPath.StartsWith(pattern + "/", StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>判定目标是否含具名端口占位符 <c>{port:name}</c>。</summary>
    private static bool ContainsNamedPortPlaceholder(string? destination)
        => destination is not null && destination.Contains("{port:", StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// 展开端口并确保目标是绝对 HTTP(S) URI：仅接受 <c>http://</c> / <c>https://</c>（大小写不敏感），
    /// 其余 scheme（如 <c>ftp://</c>、<c>ws://</c>、<c>file://</c>）一律回退到默认回环目标；
    /// 未携带 scheme 的配置补全为 <c>http://</c>。
    /// <c>{port}</c> 展开为平台分配端口，<c>{port:名称}</c> 展开为清单声明的具名端口。
    /// </summary>
    private static string BuildDestination(
        string? configured,
        int allocatedPort,
        IReadOnlyDictionary<string, int>? extraPorts)
    {
        var configuredValue = string.IsNullOrWhiteSpace(configured) ? null : configured.Trim();
        // customPort 路由自带端口，不能被分配的端口顶替：只有显式给了 {port} 才展开。
        var destination = configuredValue ?? "127.0.0.1:{port}";
        destination = destination.Replace("{port}", allocatedPort.ToString(CultureInfo.InvariantCulture), StringComparison.Ordinal);

        // 具名端口占位符：只有平台确实分配过同名端口才展开；否则保持原样，
        // 由 HasUsablePort 判定为不可用并显式拒绝，避免静默指向错误端口。
        if (extraPorts is { Count: > 0 })
        {
            foreach (var (name, value) in extraPorts)
            {
                destination = destination.Replace(
                    $"{{port:{name}}}",
                    value.ToString(CultureInfo.InvariantCulture),
                    StringComparison.OrdinalIgnoreCase);
            }
        }

        if (IsHttpScheme(destination))
        {
            return destination;
        }

        // 非 http(s) scheme 一律降级到回环目标，避免把未知协议交给转发器。
        if (destination.Contains("://", StringComparison.Ordinal))
        {
            return $"http://127.0.0.1:{allocatedPort.ToString(CultureInfo.InvariantCulture)}";
        }

        return "http://" + destination;
    }

    /// <summary>判定目标是否已携带 <c>http://</c> 或 <c>https://</c> scheme。</summary>
    private static bool IsHttpScheme(string destination)
        => destination.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
        || destination.StartsWith("https://", StringComparison.OrdinalIgnoreCase);
}
