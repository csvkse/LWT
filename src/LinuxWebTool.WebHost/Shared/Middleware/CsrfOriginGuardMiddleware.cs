using LinuxWebTool.Contracts.Features.Security.Contracts;
using LinuxWebTool.WebHost.Composition;

namespace LinuxWebTool.WebHost.Shared.Middleware;

/// <summary>
/// 同源 CSRF 守卫：仅针对依赖浏览器 Cookie（无显式 Authorization / X-Api-Key 头）的非安全写请求，
/// 校验 Origin 与当前 Host 同源且 Sec-Fetch-Site 不为 cross-site，阻断跨站/同站子域 CSRF。
/// </summary>
public sealed class CsrfOriginGuardMiddleware(RequestDelegate next)
{
    public async Task InvokeAsync(HttpContext context)
    {
        var method = context.Request.Method;
        var isUnsafe = HttpMethods.IsPost(method) ||
                       HttpMethods.IsPut(method) ||
                       HttpMethods.IsPatch(method) ||
                       HttpMethods.IsDelete(method);

        if (isUnsafe && IsCookieOnlyAuthenticated(context))
        {
            var fetchSite = context.Request.Headers["Sec-Fetch-Site"].ToString();
            if (string.Equals(fetchSite, "cross-site", StringComparison.OrdinalIgnoreCase))
            {
                await WriteForbiddenAsync(context, "拒绝跨站写请求（Sec-Fetch-Site: cross-site）");
                return;
            }

            var origin = context.Request.Headers.Origin.ToString();
            if (!string.IsNullOrWhiteSpace(origin))
            {
                if (!Uri.TryCreate(origin, UriKind.Absolute, out var originUri) ||
                    !IsSameOriginHost(originUri, context.Request.Host))
                {
                    await WriteForbiddenAsync(context, "拒绝非同源写请求（Origin 与 Host 不匹配）");
                    return;
                }
            }
        }

        await next(context);
    }

    private static bool IsCookieOnlyAuthenticated(HttpContext context)
    {
        if (context.Request.Headers.ContainsKey("X-Api-Key") ||
            context.Request.Headers.ContainsKey("X-LWT-Agent-Token") ||
            context.Request.Headers.ContainsKey("Authorization"))
        {
            return false;
        }

        var caller = context.Features.Get<CallerIdentity>();
        if (caller is not null)
        {
            return caller.Kind == CallerKind.AdminSession && caller.FromCookie;
        }

        return context.User?.Identity?.IsAuthenticated == true &&
               context.Request.Cookies.ContainsKey("lwt_token");
    }

    private static bool IsSameOriginHost(Uri originUri, HostString requestHost)
    {
        if (!requestHost.HasValue)
        {
            return false;
        }

        if (!string.Equals(originUri.Host, requestHost.Host, StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        var expectedPort = requestHost.Port ?? (originUri.Scheme.Equals("https", StringComparison.OrdinalIgnoreCase) ? 443 : 80);
        return originUri.Port == expectedPort;
    }

    private static async Task WriteForbiddenAsync(HttpContext context, string message)
    {
        context.Response.StatusCode = StatusCodes.Status403Forbidden;
        context.Response.ContentType = "application/json; charset=utf-8";
        await context.Response.WriteAsJsonAsync(
            new MessageResponse(message),
            AppJsonSerializerContext.Default.MessageResponse);
    }
}
