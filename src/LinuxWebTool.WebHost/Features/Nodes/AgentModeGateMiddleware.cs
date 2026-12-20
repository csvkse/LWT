using System.Net;
using System.Security.Claims;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Security.Contracts;
using LinuxWebTool.WebHost.Composition;
using LinuxWebTool.WebHost.Shared.Routes;

namespace LinuxWebTool.WebHost.Features.Nodes;

/// <summary>
/// 代理节点门禁中间件：
/// - /_agent/ping 受发现开关控制返回非敏感指纹；
/// - /_agent/invoke/{**targetPath} 校验主控白名单与令牌后透明重写路径并注入管理员身份；
/// - agent 模式实时门禁：仅允许回环 /health，其余自带路径一律 404（full ↔ agent 热切换毫秒级生效）；
/// - 维护挂起：放行管理面路径，业务 API 返回 503 JSON；
/// - full 模式保持既有行为，仅开放 /_agent/* 纳管入口。
/// </summary>
public sealed class AgentModeGateMiddleware(RequestDelegate next)
{
    public const string InvokedItemKey = "LwtAgentInvoked";
    public const string TokenHeaderName = "X-LWT-Agent-Token";
    public const string MaintenanceMessage = "当前节点处于维护挂起状态，请恢复后再执行业务操作";
    private const string AgentRootPath = "/_agent";
    private const string PingPath = "/_agent/ping";
    private const string InvokePrefix = "/_agent/invoke";

    public async Task InvokeAsync(HttpContext context, AgentNodeIdentity identity)
    {
        var path = context.Request.Path.Value ?? string.Empty;

        if (path.Equals(PingPath, StringComparison.OrdinalIgnoreCase))
        {
            await HandlePingAsync(context, identity);
            return;
        }

        if (path.Equals(InvokePrefix, StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith(InvokePrefix + "/", StringComparison.OrdinalIgnoreCase))
        {
            await HandleInvokeAsync(context, identity, path);
            return;
        }

        if (path.Equals(AgentRootPath, StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith(AgentRootPath + "/", StringComparison.OrdinalIgnoreCase))
        {
            context.Response.StatusCode = StatusCodes.Status404NotFound;
            return;
        }

        if (identity.IsAgentMode)
        {
            if (path.Equals("/health", StringComparison.OrdinalIgnoreCase) &&
                IsLoopbackAddress(context.Connection.RemoteIpAddress))
            {
                await next(context);
                return;
            }

            // Agent 模式对外不暴露任何自带接口与前端，统一 404 避免泄露接口存在性。
            context.Response.StatusCode = StatusCodes.Status404NotFound;
            return;
        }

        if (identity.MaintenancePaused && !IsMaintenanceExemptPath(path))
        {
            await WriteErrorAsync(context, StatusCodes.Status503ServiceUnavailable, MaintenanceMessage);
            return;
        }

        await next(context);
    }

    /// <summary>维护挂起期间允许访问的管理面路径（不含 /_agent 入口前缀）。</summary>
    public static bool IsMaintenanceExemptPath(string? path)
    {
        if (string.IsNullOrEmpty(path))
        {
            return false;
        }

        var normalized = path;
        if (normalized.StartsWith(InvokePrefix + "/", StringComparison.OrdinalIgnoreCase))
        {
            normalized = normalized[InvokePrefix.Length..];
        }

        return normalized.Equals("/health", StringComparison.OrdinalIgnoreCase)
            || IsUnderPath(normalized, "/api/Nodes/self")
            || IsUnderPath(normalized, "/api/SelfUpdate")
            || IsUnderPath(normalized, "/api/Auth")
            || IsUnderPath(normalized, "/app");
    }

    private static bool IsUnderPath(string path, string prefix) =>
        path.Equals(prefix, StringComparison.OrdinalIgnoreCase) ||
        path.StartsWith(prefix + "/", StringComparison.OrdinalIgnoreCase);

    private static async Task HandlePingAsync(HttpContext context, AgentNodeIdentity identity)
    {
        if (!identity.Options.DiscoveryEnabled)
        {
            context.Response.StatusCode = StatusCodes.Status404NotFound;
            return;
        }

        if (!HttpMethods.IsGet(context.Request.Method))
        {
            context.Response.StatusCode = StatusCodes.Status405MethodNotAllowed;
            return;
        }

        context.Response.StatusCode = StatusCodes.Status200OK;
        context.Response.ContentType = "application/json; charset=utf-8";
        await JsonSerializer.SerializeAsync(
            context.Response.Body,
            identity.CreatePingResponse(),
            AppJsonSerializerContext.Default.AgentPingResponse,
            context.RequestAborted);
    }

    private async Task HandleInvokeAsync(HttpContext context, AgentNodeIdentity identity, string path)
    {
        if (!identity.AgentInvokeEnabled)
        {
            await WriteErrorAsync(context, StatusCodes.Status401Unauthorized, "代理节点未启用主控纳管");
            return;
        }

        if (!identity.IsRemoteAllowed(context.Connection.RemoteIpAddress))
        {
            await WriteErrorAsync(context, StatusCodes.Status403Forbidden, "请求源地址不在主控白名单内");
            return;
        }

        var token = ExtractAgentToken(context);
        if (!identity.ValidateToken(token))
        {
            await WriteErrorAsync(context, StatusCodes.Status401Unauthorized, "代理节点令牌无效或缺失");
            return;
        }

        var targetPath = path.Length > InvokePrefix.Length
            ? path[InvokePrefix.Length..]
            : "/";
        if (!targetPath.StartsWith('/'))
        {
            targetPath = "/" + targetPath;
        }

        // 透明重写目标路径：保留 Method / QueryString / Headers / Body / WebSocket Upgrade。
        context.Request.Path = new PathString(targetPath);
        context.Request.Headers.Remove(TokenHeaderName);
        context.Request.Headers.Remove("Authorization");
        context.Items[InvokedItemKey] = true;
        context.User = CreateAgentPrincipal();
        context.Features.Set(new CallerIdentity(
            CallerKind.AgentMaster,
            "agent-master",
            "AgentMaster",
            null,
            null,
            null,
            false,
            ApiScopes.KnownSet,
            ResourceBoundary.Unrestricted));

        if (identity.MaintenancePaused && !IsMaintenanceExemptPath(targetPath))
        {
            await WriteErrorAsync(context, StatusCodes.Status503ServiceUnavailable, MaintenanceMessage);
            return;
        }

        await next(context);
    }

    private static string? ExtractAgentToken(HttpContext context)
    {
        if (context.Request.Headers.TryGetValue(TokenHeaderName, out var headerToken) &&
            !string.IsNullOrWhiteSpace(headerToken))
        {
            return headerToken.ToString().Trim();
        }

        var authorization = context.Request.Headers.Authorization.ToString();
        if (authorization.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase))
        {
            var bearer = authorization["Bearer ".Length..].Trim();
            if (!string.IsNullOrEmpty(bearer))
            {
                return bearer;
            }
        }

        return null;
    }

    private static ClaimsPrincipal CreateAgentPrincipal()
    {
        var claims = new[]
        {
            new Claim(ClaimTypes.NameIdentifier, "agent-master"),
            new Claim(ClaimTypes.Name, "AgentMaster"),
            new Claim("sub", "AgentMaster"),
            new Claim("TokenType", "AgentMaster"),
            new Claim(ClaimTypes.Role, "Admin"),
        };
        return new ClaimsPrincipal(new ClaimsIdentity(claims, "AgentMaster"));
    }

    private static bool IsLoopbackAddress(IPAddress? address)
    {
        var normalized = CidrMatcher.Normalize(address);
        return normalized is not null && IPAddress.IsLoopback(normalized);
    }

    private static async Task WriteErrorAsync(HttpContext context, int statusCode, string message)
    {
        context.Response.StatusCode = statusCode;
        context.Response.ContentType = "application/json; charset=utf-8";
        await JsonSerializer.SerializeAsync(
            context.Response.Body,
            new MessageResponse(message),
            AppJsonSerializerContext.Default.MessageResponse,
            context.RequestAborted);
    }
}
