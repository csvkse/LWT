using System.Net;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Contracts.Features.Services.Contracts;
using LinuxWebTool.WebHost.Composition;

namespace LinuxWebTool.WebHost.Features.Plugins.Ingress;

/// <summary>
/// Ingress 安全守卫与遗留 HTTP 反代转发实现（49x 拆分自主中间件，纯静态无状态职责）。
/// </summary>
public sealed partial class PluginIngressMiddleware
{
    private static (bool IsAllowed, string? Reason) EvaluateSecurity(
        HttpContext context,
        PluginInstanceDto plugin,
        IngressSecurityConfig security)
    {
        // 1. IP CIDR 范围校验
        if (!string.IsNullOrWhiteSpace(security.AllowedSubnets) && security.AllowedSubnets != "*")
        {
            var remoteIp = context.Connection.RemoteIpAddress;
            if (remoteIp == null)
            {
                return (false, "无法获取客户端来源 IP");
            }

            if (remoteIp.IsIPv4MappedToIPv6)
            {
                remoteIp = remoteIp.MapToIPv4();
            }

            if (!IsIpInSubnets(remoteIp, security.AllowedSubnets))
            {
                return (false, $"客户端 IP '{remoteIp}' 不在 Ingress 允许网段内");
            }
        }

        // 2. 鉴权模式裁决
        var authMode = security.Auth.ToLowerInvariant();
        switch (authMode)
        {
            case "none":
                return (true, null);

            case "secret_token":
                var headerName = string.IsNullOrWhiteSpace(security.TokenHeader) ? "X-LWT-Token" : security.TokenHeader;
                string? providedToken = null;

                if (context.Request.Headers.TryGetValue(headerName, out var hVal))
                {
                    providedToken = hVal.ToString().Trim();
                }
                else if (!string.IsNullOrWhiteSpace(security.TokenQuery) &&
                         context.Request.Query.TryGetValue(security.TokenQuery, out var qVal))
                {
                    providedToken = qVal.ToString().Trim();
                }
                else if (context.Request.Headers.TryGetValue("Sec-WebSocket-Protocol", out var subprotocols))
                {
                    // 支持标准 WebSocket 子协议无痕鉴权 (RFC 6455)
                    var prefix = security.TokenSubprotocolPrefix ?? "lwt-token.";
                    foreach (var sp in subprotocols.ToString().Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
                    {
                        if (!string.IsNullOrEmpty(prefix) && sp.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                        {
                            providedToken = sp[prefix.Length..];
                            break;
                        }
                        if (!string.IsNullOrEmpty(security.SecretValue) && string.Equals(sp, security.SecretValue, StringComparison.Ordinal))
                        {
                            providedToken = sp;
                            break;
                        }
                        if (!string.IsNullOrEmpty(plugin.InternalSecret) && string.Equals(sp, plugin.InternalSecret, StringComparison.Ordinal))
                        {
                            providedToken = sp;
                            break;
                        }
                    }
                }

                if (string.IsNullOrWhiteSpace(providedToken))
                {
                    return (false, "缺少必需的 Ingress 访问令牌");
                }

                bool tokenValid = false;
                if (!string.IsNullOrEmpty(security.SecretValue) && string.Equals(providedToken, security.SecretValue, StringComparison.Ordinal))
                {
                    tokenValid = true;
                }
                else if (!string.IsNullOrEmpty(plugin.InternalSecret) && string.Equals(providedToken, plugin.InternalSecret, StringComparison.Ordinal))
                {
                    tokenValid = true;
                }

                if (!tokenValid)
                {
                    return (false, "Ingress 访问令牌不匹配");
                }

                return (true, null);

            case "platform_session":
                // 只信任 UseAuthentication() 验签产出的认证态。Cookie / Authorization 仅是
                // 凭据载体：存在与否不能证明身份，ContainsKey 放行会被伪造令牌直接穿透。
                if (context.User?.Identity?.IsAuthenticated != true)
                {
                    return (false, "需要平台管理员登录会话");
                }
                return (true, null);

            case "inherit":
            default:
                if (context.User?.Identity?.IsAuthenticated == true) return (true, null);
                return (false, "未通过平台默认认证");
        }
    }

    private static bool IsIpInSubnets(IPAddress remoteIp, string subnetsStr)
    {
        var subnets = subnetsStr.Split([',', ';'], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        foreach (var subnet in subnets)
        {
            if (subnet == "*") return true;

            if (IPNetwork.TryParse(subnet, out var network))
            {
                if (network.Contains(remoteIp)) return true;
            }
            else if (IPAddress.TryParse(subnet, out var singleIp))
            {
                if (remoteIp.Equals(singleIp)) return true;
            }
        }
        return false;
    }

    private static async Task ForwardHttpRequestAsync(
        HttpContext context,
        PluginIngressRoute route,
        string matchedPrefix,
        string host,
        int port,
        IHttpClientFactory httpClientFactory)
    {
        var client = httpClientFactory.CreateClient();
        var path = context.Request.Path.Value ?? "/";

        if (route.Target.StripPrefix && path.StartsWith(matchedPrefix, StringComparison.OrdinalIgnoreCase))
        {
            path = path[matchedPrefix.Length..];
            if (!path.StartsWith('/')) path = "/" + path;
        }

        var queryString = context.Request.QueryString.Value ?? "";
        var targetUri = $"http://{host}:{port}{path}{queryString}";

        using var reqMsg = new HttpRequestMessage(new HttpMethod(context.Request.Method), targetUri);

        foreach (var h in context.Request.Headers)
        {
            if (h.Key.Equals("Host", StringComparison.OrdinalIgnoreCase)) continue;
            if (h.Key.StartsWith("X-LWT-Internal-", StringComparison.OrdinalIgnoreCase)) continue;
            reqMsg.Headers.TryAddWithoutValidation(h.Key, h.Value.ToArray());
        }

        reqMsg.Headers.TryAddWithoutValidation("X-Forwarded-For", context.Connection.RemoteIpAddress?.ToString() ?? "127.0.0.1");
        reqMsg.Headers.TryAddWithoutValidation("X-Forwarded-Host", context.Request.Host.Value);
        reqMsg.Headers.TryAddWithoutValidation("X-Forwarded-Prefix", matchedPrefix);

        if (HttpMethods.IsPost(context.Request.Method) ||
            HttpMethods.IsPut(context.Request.Method) ||
            HttpMethods.IsPatch(context.Request.Method))
        {
            reqMsg.Content = new StreamContent(context.Request.Body);
            if (context.Request.ContentType != null)
            {
                reqMsg.Content.Headers.TryAddWithoutValidation("Content-Type", context.Request.ContentType);
            }
        }

        try
        {
            using var respMsg = await client.SendAsync(reqMsg, HttpCompletionOption.ResponseHeadersRead, context.RequestAborted);
            context.Response.StatusCode = (int)respMsg.StatusCode;
            foreach (var h in respMsg.Headers)
            {
                if (IsHopByHopHeader(h.Key)) continue;
                context.Response.Headers[h.Key] = h.Value.ToArray();
            }
            foreach (var h in respMsg.Content.Headers)
            {
                if (IsHopByHopHeader(h.Key)) continue;
                context.Response.Headers[h.Key] = h.Value.ToArray();
            }
            await respMsg.Content.CopyToAsync(context.Response.Body, context.RequestAborted);
        }
        catch (Exception ex)
        {
            context.Response.StatusCode = StatusCodes.Status502BadGateway;
            context.Response.ContentType = "application/json; charset=utf-8";
            await context.Response.WriteAsJsonAsync(
                new MessageResponse($"微服务代理访问失败: {ex.Message}"),
                AppJsonSerializerContext.Default.MessageResponse);
        }
    }

    private static bool IsHopByHopHeader(string header)
    {
        return header.Equals("Connection", StringComparison.OrdinalIgnoreCase)
            || header.Equals("Keep-Alive", StringComparison.OrdinalIgnoreCase)
            || header.Equals("Transfer-Encoding", StringComparison.OrdinalIgnoreCase)
            || header.Equals("Upgrade", StringComparison.OrdinalIgnoreCase);
    }
}
