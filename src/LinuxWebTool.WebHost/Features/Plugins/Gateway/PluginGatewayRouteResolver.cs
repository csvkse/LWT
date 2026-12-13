using System.Globalization;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;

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
    /// 尝试为一个请求解析子路径反代策略。
    /// 仅当插件声明了启用中的 Ingress、端口已分配，且存在 <c>subpath_proxy</c> 模式且路径匹配的路由时成功。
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

        if (allocatedPort <= 0)
        {
            rejectReason = "unknown_port";
            return false;
        }

        var mountPrefix = $"/plugins/{plugin.Id}";
        var effectiveRequestPath = string.IsNullOrEmpty(requestPath) ? "/" : requestPath;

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

            if (!PathMatches(route.Match, mountPrefix, effectiveRequestPath))
            {
                continue;
            }

            // 契约 getter 已兜底，仍按外部输入防御：目标/改写块为 null 时退化为缺省值。
            var target = route.Target ?? new IngressTargetConfig();

            policy = new PluginProxyPolicy(
                plugin.Id,
                mountPrefix,
                BuildDestination(target.Destination, allocatedPort),
                string.IsNullOrWhiteSpace(target.UpstreamHost) ? "loopback" : target.UpstreamHost,
                route.Rewrite ?? new IngressRewriteConfig());
            rejectReason = null;
            return true;
        }

        rejectReason = "no_route_match";
        return false;
    }

    /// <summary>
    /// 把路由的 <c>Match.Path</c> 拼到挂载前缀后做 Prefix / Exact 匹配。
    /// 别名（Aliases）不参与解析；<c>"/"</c> 作为根前缀视为匹配挂载下全部路径。
    /// </summary>
    private static bool PathMatches(IngressMatchConfig? match, string mountPrefix, string requestPath)
    {
        var relative = (match?.Path ?? "/").Trim().Trim('/');
        var path = relative.Length == 0 ? mountPrefix : $"{mountPrefix}/{relative}";

        if (string.Equals(match?.PathType, "Exact", StringComparison.OrdinalIgnoreCase))
        {
            return string.Equals(requestPath, path, StringComparison.OrdinalIgnoreCase);
        }

        // 防御：挂载前缀始终形如 /plugins/{id}，故该分支实际不可达；保留以覆盖空前缀等边界。
        if (string.Equals(path, "/", StringComparison.Ordinal))
        {
            return true;
        }

        return string.Equals(requestPath, path, StringComparison.OrdinalIgnoreCase)
            || requestPath.StartsWith(path + "/", StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>
    /// 展开端口并确保目标是绝对 HTTP(S) URI：仅接受 <c>http://</c> / <c>https://</c>（大小写不敏感），
    /// 其余 scheme（如 <c>ftp://</c>、<c>ws://</c>、<c>file://</c>）一律回退到默认回环目标；
    /// 未携带 scheme 的配置补全为 <c>http://</c>。
    /// </summary>
    private static string BuildDestination(string? configured, int allocatedPort)
    {
        var destination = string.IsNullOrWhiteSpace(configured) ? "127.0.0.1:{port}" : configured.Trim();
        destination = destination.Replace("{port}", allocatedPort.ToString(CultureInfo.InvariantCulture), StringComparison.Ordinal);

        if (IsHttpScheme(destination))
        {
            return destination;
        }

        return destination.Contains("://", StringComparison.Ordinal)
            ? $"http://127.0.0.1:{allocatedPort.ToString(CultureInfo.InvariantCulture)}"
            : "http://" + destination;
    }

    /// <summary>判定目标是否已携带 <c>http://</c> 或 <c>https://</c> scheme。</summary>
    private static bool IsHttpScheme(string destination)
        => destination.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
        || destination.StartsWith("https://", StringComparison.OrdinalIgnoreCase);
}
