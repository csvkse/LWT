using System.Net.Http;
using Microsoft.AspNetCore.Http;

namespace LinuxWebTool.WebHost.Features.Plugins.Gateway;

/// <summary>
/// 统一插件出站代理请求头安全策略（唯一受信任的 X-LWT-* 清洗与 X-LWT-Internal-Secret 注入裁决入口）。
/// 规则：
/// 1. 任何来自外部入站请求的 <c>X-LWT-*</c> 头必须全部剥离，防止伪造平台内部身份头。
/// 2. 匿名路由（<c>auth: "none"</c> / <c>Anonymous</c> / <c>PublicPath</c>）严禁注入 <c>X-LWT-Internal-Secret</c>。
/// </summary>
public static class PluginOutboundHeaderPolicy
{
    public const string InternalSecretHeader = "X-LWT-Internal-Secret";
    public const string InternalHeaderPrefix = "X-LWT-";

    /// <summary>
    /// 面向宣言式 Ingress（PluginIngressMiddleware）裁决是否允许注入内部密钥。
    /// </summary>
    public static string? ResolveInternalSecretForIngress(string? routeAuthMode, string? pluginInternalSecret)
    {
        if (string.IsNullOrWhiteSpace(pluginInternalSecret))
        {
            return null;
        }

        var normalizedMode = routeAuthMode?.Trim();
        if (string.Equals(normalizedMode, "none", StringComparison.OrdinalIgnoreCase)
            || string.Equals(normalizedMode, "plugin_bearer", StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }

        return pluginInternalSecret;
    }

    /// <summary>
    /// 面向统一插件网关（/plugins/{pluginId}/*）裁决是否允许注入内部密钥。
    /// </summary>
    public static string? ResolveInternalSecretForGateway(string? authDecisionType, string? pluginInternalSecret)
    {
        if (string.IsNullOrWhiteSpace(pluginInternalSecret))
        {
            return null;
        }

        if (string.IsNullOrWhiteSpace(authDecisionType) ||
            string.Equals(authDecisionType, "Anonymous", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(authDecisionType, "PublicPath", StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }

        return pluginInternalSecret;
    }

    /// <summary>
    /// 从出站代理请求中移除入站请求可能携带的全部 <c>X-LWT-*</c> 头。
    /// </summary>
    public static void StripInboundInternalHeaders(HttpRequest inboundRequest, HttpRequestMessage proxyRequest)
    {
        foreach (var name in inboundRequest.Headers.Keys)
        {
            if (name.StartsWith(InternalHeaderPrefix, StringComparison.OrdinalIgnoreCase))
            {
                proxyRequest.Headers.Remove(name);
            }
        }
    }

    /// <summary>
    /// 复制安全入站头到手动构造的出站代理请求：跳过 Host 以及全部 <c>X-LWT-*</c> 内部头。
    /// </summary>
    public static void CopySafeInboundHeaders(HttpRequest inboundRequest, HttpRequestMessage proxyRequest)
    {
        foreach (var h in inboundRequest.Headers)
        {
            if (h.Key.Equals("Host", StringComparison.OrdinalIgnoreCase)) continue;
            if (h.Key.StartsWith(InternalHeaderPrefix, StringComparison.OrdinalIgnoreCase)) continue;
            proxyRequest.Headers.TryAddWithoutValidation(h.Key, h.Value.ToArray());
        }
    }

    /// <summary>
    /// 按策略注入可信平台内部密钥（空值不注入）。
    /// </summary>
    public static void TryInjectInternalSecret(HttpRequestMessage proxyRequest, string? resolvedSecret)
    {
        if (!string.IsNullOrWhiteSpace(resolvedSecret))
        {
            proxyRequest.Headers.Remove(InternalSecretHeader);
            proxyRequest.Headers.TryAddWithoutValidation(InternalSecretHeader, resolvedSecret);
        }
    }
}
