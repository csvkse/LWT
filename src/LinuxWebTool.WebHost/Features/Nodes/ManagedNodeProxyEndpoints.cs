using System.Net;
using System.Net.Http;
using System.Security.Claims;
using System.Text.Json;
using LinuxWebTool.Infrastructure.Features.RemoteHost.Security;
using LinuxWebTool.Infrastructure.Features.Security.Adapters;
using LinuxWebTool.Infrastructure.Shared.Persistence;
using LinuxWebTool.Infrastructure.Shared.Persistence.Entities;
using LinuxWebTool.WebHost.Composition;
using LinuxWebTool.WebHost.Shared.Routes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Logging;
using Yarp.ReverseProxy.Forwarder;

namespace LinuxWebTool.WebHost.Features.Nodes;

/// <summary>
/// 主控端远程节点透明代理：/api/Nodes/{nodeId}/proxy/{**targetPath}
/// 经 YARP IHttpForwarder 转发到 {endpoint}/_agent/invoke/{targetPath}，支持 REST / SSE / WebSocket。
/// </summary>
public static class ManagedNodeProxyEndpoints
{
    public const string RoutePattern = "/api/Nodes/{nodeId}/proxy/{**targetPath}";

    public static IEndpointRouteBuilder MapManagedNodeProxyEndpoints(this IEndpointRouteBuilder app)
    {
        app.Map(RoutePattern, async (
            string nodeId,
            string? targetPath,
            HttpContext context,
            ManagedNodeProxyForwarder forwarder,
            JwtIssuer jwtIssuer,
            AdminCredentialService adminCred) =>
        {
            await forwarder.HandleAsync(context, nodeId, targetPath, jwtIssuer, adminCred);
        });
        return app;
    }
}

/// <summary>远程节点透明代理转发器。</summary>
public sealed class ManagedNodeProxyForwarder(
    IHttpForwarder forwarder,
    ManagedNodeStore store,
    HostCredentialProtector protector,
    ILogger<ManagedNodeProxyForwarder> logger)
{
    private const string AgentPrefix = "/_agent/invoke/";

    private static readonly HttpMessageInvoker Client = new(new SocketsHttpHandler
    {
        UseProxy = false,
        AllowAutoRedirect = false,
        AutomaticDecompression = DecompressionMethods.None,
        UseCookies = false,
        EnableMultipleHttp2Connections = true,
        ActivityHeadersPropagator = null,
    });

    private static readonly ForwarderRequestConfig RequestConfig = new() { AllowResponseBuffering = false };

    public async Task HandleAsync(
        HttpContext context,
        string nodeId,
        string? targetPath,
        JwtIssuer jwtIssuer,
        AdminCredentialService adminCred)
    {
        if (!await IsAdminAuthorizedAsync(context, jwtIssuer, adminCred).ConfigureAwait(false))
        {
            await WriteErrorAsync(context, StatusCodes.Status401Unauthorized, "需要管理员登录认证");
            return;
        }

        if (IsForbiddenTargetPath(targetPath))
        {
            await WriteErrorAsync(context, StatusCodes.Status400BadRequest, "禁止通过节点代理访问内部代理入口");
            return;
        }

        var entity = await store.GetByIdAsync(nodeId)
            ?? await store.GetByNodeIdAsync(nodeId);
        if (entity is null)
        {
            await WriteErrorAsync(context, StatusCodes.Status404NotFound, "远程节点不存在");
            return;
        }

        var token = protector.Decrypt(entity.EncryptedToken, entity.TokenNonce, entity.TokenTag);
        if (string.IsNullOrWhiteSpace(token))
        {
            await WriteErrorAsync(context, StatusCodes.Status400BadRequest, "远程节点未配置有效的 AgentToken");
            return;
        }

        var endpoint = (entity.Endpoint ?? string.Empty).TrimEnd('/');
        if (string.IsNullOrWhiteSpace(endpoint))
        {
            await WriteErrorAsync(context, StatusCodes.Status400BadRequest, "远程节点地址无效");
            return;
        }

        var filteredQuery = FilterQueryString(context.Request.QueryString.Value);
        var transformer = new ManagedNodeAgentTransformer(
            endpoint,
            targetPath ?? string.Empty,
            filteredQuery,
            token,
            context.Connection.RemoteIpAddress?.ToString() ?? "127.0.0.1");

        var error = await forwarder.SendAsync(
            context,
            endpoint,
            Client,
            RequestConfig,
            transformer,
            context.RequestAborted).ConfigureAwait(false);
        if (error == ForwarderError.None)
        {
            return;
        }

        logger.LogWarning("[NodesProxy] 节点 {NodeId} 转发失败: {Error}", entity.Id, error);
        if (!context.Response.HasStarted)
        {
            await WriteErrorAsync(context, StatusCodes.Status502BadGateway, $"远程节点转发失败: {error}");
        }
    }

    private static async Task<bool> IsAdminAuthorizedAsync(
        HttpContext context,
        JwtIssuer jwtIssuer,
        AdminCredentialService adminCred)
    {
        if (context.User?.Identity?.IsAuthenticated == true)
        {
            var tokenType = context.User.FindFirst("TokenType")?.Value;
            if (string.Equals(tokenType, "ApiKey", StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }
            return true;
        }

        var isUpgrade = context.WebSockets.IsWebSocketRequest
            || string.Equals(context.Request.Headers.Upgrade.ToString(), "websocket", StringComparison.OrdinalIgnoreCase);
        if (!isUpgrade)
        {
            return false;
        }

        var tokenQuery = context.Request.Query["token"].ToString();
        if (string.IsNullOrWhiteSpace(tokenQuery))
        {
            return false;
        }

        try
        {
            var result = await JwtIssuer.TokenHandler.ValidateTokenAsync(
                tokenQuery, jwtIssuer.BuildValidationParameters()).ConfigureAwait(false);
            if (!result.IsValid || result.ClaimsIdentity is null)
            {
                return false;
            }

            var userName = result.ClaimsIdentity.FindFirst("sub")?.Value;
            var stamp = result.ClaimsIdentity.FindFirst("stamp")?.Value;
            return !string.IsNullOrEmpty(userName)
                && string.Equals(userName, adminCred.Account.UserName, StringComparison.Ordinal)
                && adminCred.ValidateSecurityStamp(stamp);
        }
        catch
        {
            return false;
        }
    }

    /// <summary>禁止 targetPath 指回 /_agent/ 内部入口或再次嵌套 /api/Nodes/{id}/proxy/。</summary>
    public static bool IsForbiddenTargetPath(string? targetPath)
    {
        if (string.IsNullOrWhiteSpace(targetPath))
        {
            return false;
        }

        var candidates = new List<string> { targetPath };
        try
        {
            var decoded = Uri.UnescapeDataString(targetPath);
            if (!string.Equals(decoded, targetPath, StringComparison.Ordinal))
            {
                candidates.Add(decoded);
            }
        }
        catch
        {
            // 非法转义按原文检查即可。
        }

        foreach (var candidate in candidates)
        {
            var trimmed = candidate.Trim();
            if (trimmed.StartsWith("//", StringComparison.Ordinal) ||
                trimmed.Contains("://", StringComparison.Ordinal))
            {
                return true;
            }

            var segments = trimmed.Split('/', StringSplitOptions.RemoveEmptyEntries);
            if (segments.Any(s => string.Equals(s, "_agent", StringComparison.OrdinalIgnoreCase)))
            {
                return true;
            }

            if (segments.Length >= 4
                && string.Equals(segments[0], "api", StringComparison.OrdinalIgnoreCase)
                && string.Equals(segments[1], "Nodes", StringComparison.OrdinalIgnoreCase)
                && string.Equals(segments[3], "proxy", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        return false;
    }

    /// <summary>剥离用于主控鉴权的 token 查询参数（含首部 '?' 的原始 QueryString）。</summary>
    public static string FilterQueryString(string? rawQuery)
    {
        if (string.IsNullOrEmpty(rawQuery))
        {
            return string.Empty;
        }

        var text = rawQuery[0] == '?' ? rawQuery[1..] : rawQuery;
        if (text.Length == 0)
        {
            return string.Empty;
        }

        var kept = new List<string>();
        foreach (var part in text.Split('&', StringSplitOptions.RemoveEmptyEntries))
        {
            var eq = part.IndexOf('=');
            var rawKey = eq >= 0 ? part[..eq] : part;
            string key;
            try
            {
                key = Uri.UnescapeDataString(rawKey);
            }
            catch
            {
                key = rawKey;
            }

            if (string.Equals(key, "token", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }
            kept.Add(part);
        }

        return kept.Count == 0 ? string.Empty : "?" + string.Join("&", kept);
    }

    private static async Task WriteErrorAsync(HttpContext context, int statusCode, string message)
    {
        context.Response.StatusCode = statusCode;
        context.Response.ContentType = "application/json; charset=utf-8";
        await JsonSerializer.SerializeAsync(
            context.Response.Body,
            new MessageResponse(message),
            AppJsonSerializerContext.Default.MessageResponse,
            context.RequestAborted).ConfigureAwait(false);
    }

    private sealed class ManagedNodeAgentTransformer(
        string endpoint,
        string targetPath,
        string filteredQuery,
        string agentToken,
        string? forwardedFor) : HttpTransformer
    {
        public override async ValueTask TransformRequestAsync(
            HttpContext httpContext,
            HttpRequestMessage proxyRequest,
            string destinationPrefix,
            CancellationToken cancellationToken)
        {
            await base.TransformRequestAsync(httpContext, proxyRequest, destinationPrefix, cancellationToken);

            var cleanTarget = targetPath.TrimStart('/');
            var invokePath = AgentPrefix + cleanTarget;
            proxyRequest.RequestUri = RequestUtilities.MakeDestinationAddress(
                endpoint,
                new PathString(invokePath),
                new QueryString(filteredQuery));

            // 剥离浏览器鉴权/会话头、客户端伪造的 AgentToken 与 XFF，再注入主控可信值。
            proxyRequest.Headers.Remove("Authorization");
            proxyRequest.Headers.Remove("Cookie");
            proxyRequest.Headers.Remove("Host");
            proxyRequest.Headers.Remove("X-Api-Key");
            proxyRequest.Headers.Remove(AgentModeGateMiddleware.TokenHeaderName);
            proxyRequest.Headers.Remove("X-Forwarded-For");

            if (Uri.TryCreate(endpoint, UriKind.Absolute, out var destination))
            {
                proxyRequest.Headers.TryAddWithoutValidation("Host", destination.Authority);
            }
            proxyRequest.Headers.TryAddWithoutValidation(AgentModeGateMiddleware.TokenHeaderName, agentToken);
            if (!string.IsNullOrWhiteSpace(forwardedFor))
            {
                proxyRequest.Headers.TryAddWithoutValidation("X-Forwarded-For", forwardedFor);
            }
        }
    }
}
