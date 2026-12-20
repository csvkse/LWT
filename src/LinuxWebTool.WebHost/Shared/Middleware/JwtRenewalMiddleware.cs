using LinuxWebTool.Contracts.Features.Security.Contracts;

namespace LinuxWebTool.WebHost.Shared.Middleware;

/// <summary>
/// JWT 滑动窗口自动无感续期中间件：
/// 同时覆盖 Bearer Header 与 HttpOnly Cookie 管理员会话，自动避开 API Key 与 /plugins/* 上游第三方 Authorization 头。
/// </summary>
public sealed class JwtRenewalMiddleware(RequestDelegate next)
{
    public async Task InvokeAsync(
        HttpContext context,
        JwtIssuer jwtIssuer,
        AdminCredentialService adminCredential,
        TokenRevocationService revocationService)
    {
        var caller = context.Features.Get<CallerIdentity>();
        var isAdmin = caller is not null
            ? caller.Kind == CallerKind.AdminSession
            : (context.User.Identity?.IsAuthenticated == true &&
               context.User.FindFirst("TokenType")?.Value is null or not "ApiKey" and not "AgentMaster");

        if (isAdmin)
        {
            var rawToken = ExtractAdminJwt(context, out var fromBearerHeader);
            var jti = context.User.FindFirst(JwtClaimNames.Jti)?.Value;
            if (!string.IsNullOrEmpty(rawToken) &&
                !revocationService.IsRevoked(jti) &&
                jwtIssuer.ShouldRenew(rawToken, out var userName, out var stamp) &&
                string.Equals(userName, adminCredential.Account.UserName, StringComparison.Ordinal) &&
                adminCredential.ValidateSecurityStamp(stamp))
            {
                var (newToken, newExpiresAt) = jwtIssuer.Issue(userName, adminCredential.Account.SecurityStamp);
                context.Response.OnStarting(() =>
                {
                    if (context.Response.StatusCode == StatusCodes.Status401Unauthorized)
                    {
                        return Task.CompletedTask;
                    }

                    context.Response.Cookies.Append("lwt_token", newToken, new CookieOptions
                    {
                        Path = "/",
                        SameSite = SameSiteMode.Lax,
                        HttpOnly = true,
                        Secure = context.Request.IsHttps,
                        Expires = new DateTimeOffset(DateTime.SpecifyKind(newExpiresAt, DateTimeKind.Utc)),
                    });

                    if (fromBearerHeader)
                    {
                        context.Response.Headers["X-Renewed-Token"] = newToken;
                        context.Response.Headers.Append("Access-Control-Expose-Headers", "X-Renewed-Token");
                        context.Response.Headers["X-Token-Expires"] = newExpiresAt.ToString("o");
                    }

                    return Task.CompletedTask;
                });
            }
        }

        await next(context);
    }

    private static string? ExtractAdminJwt(HttpContext context, out bool fromBearerHeader)
    {
        fromBearerHeader = false;
        var isPluginPath = context.Request.Path.StartsWithSegments("/plugins");
        var cookieToken = context.Request.Cookies["lwt_token"];

        // /plugins/* 路径下优先读取平台 lwt_token Cookie，避开第三方子应用自带的 Authorization 头
        if (isPluginPath && !string.IsNullOrWhiteSpace(cookieToken))
        {
            return cookieToken.Trim();
        }

        var authHeader = context.Request.Headers.Authorization.ToString();
        if (authHeader.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase))
        {
            var token = authHeader["Bearer ".Length..].Trim();
            if (!string.IsNullOrEmpty(token) && !token.StartsWith("lwt_", StringComparison.OrdinalIgnoreCase))
            {
                fromBearerHeader = true;
                return token;
            }
        }

        if (!string.IsNullOrWhiteSpace(cookieToken))
        {
            return cookieToken.Trim();
        }

        return null;
    }
}
