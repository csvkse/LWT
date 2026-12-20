using System.Collections.Frozen;
using System.Security.Claims;
using LinuxWebTool.Contracts.Features.Security.Contracts;
using LinuxWebTool.Infrastructure.Features.Security.Adapters;

namespace LinuxWebTool.WebHost.Shared.Middleware;

/// <summary>
/// 短效资源访问票据中间件（tkt_*）：
/// 仅对只读媒体/文件/流式资源（GET/HEAD）或 WebSocket 握手生效，
/// 替代已废弃的 URL Query ?token= 长效管理员 JWT 传参。
/// </summary>
public sealed class ResourceTicketMiddleware(RequestDelegate next)
{
    private static readonly FrozenSet<string> EmptyScopes = FrozenSet<string>.Empty;

    public async Task InvokeAsync(
        HttpContext context,
        ResourceTicketService ticketService,
        AdminCredentialService adminCred)
    {
        if (context.User?.Identity?.IsAuthenticated == true)
        {
            await next(context);
            return;
        }

        var isReadOrUpgrade = HttpMethods.IsGet(context.Request.Method) ||
                              HttpMethods.IsHead(context.Request.Method) ||
                              context.WebSockets.IsWebSocketRequest;
        if (!isReadOrUpgrade)
        {
            await next(context);
            return;
        }

        if (!context.Request.Query.TryGetValue("ticket", out var rawTicket))
        {
            await next(context);
            return;
        }

        var ticket = rawTicket.ToString().Trim();
        if (!ticket.StartsWith("tkt_", StringComparison.Ordinal))
        {
            await next(context);
            return;
        }

        var path = context.Request.Path.Value ?? "/";
        var scopeKey = ResolveScopeKey(context, path);

        var validated = ticketService.ValidateAndConsume(ticket, path, scopeKey, adminCred.ValidateSecurityStamp);
        if (validated is not null)
        {
            context.Features.Set(new CallerIdentity(
                Kind: CallerKind.ResourceTicket,
                SubjectId: validated.SubjectId,
                DisplayName: validated.DisplayName,
                SecurityStamp: validated.SecurityStamp,
                TokenJti: null,
                ApiKeyId: null,
                FromCookie: false,
                Scopes: EmptyScopes,
                Boundary: ResourceBoundary.Empty));

            var claims = new[]
            {
                new Claim(ClaimTypes.Name, validated.DisplayName),
                new Claim("TokenType", "ResourceTicket")
            };
            context.User = new ClaimsPrincipal(new ClaimsIdentity(claims, "ResourceTicket"));
        }

        await next(context);
    }

    private static string? ResolveScopeKey(HttpContext context, string path)
    {
        if (path.Equals("/api/Files/Hls/Stream", StringComparison.OrdinalIgnoreCase))
        {
            var session = context.Request.Query["session"].ToString();
            return string.IsNullOrWhiteSpace(session) ? null : session;
        }

        if (context.Request.Query.TryGetValue("path", out var filePath) && !string.IsNullOrWhiteSpace(filePath))
        {
            return filePath.ToString();
        }

        return null;
    }
}
