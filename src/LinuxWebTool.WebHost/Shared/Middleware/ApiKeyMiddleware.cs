using System.Security.Claims;
using LinuxWebTool.Application.Features.Security;
using LinuxWebTool.Contracts.Features.Security.Contracts;
using LinuxWebTool.Infrastructure.Features.Security.Adapters;
using LinuxWebTool.Infrastructure.Shared.Persistence.Entities;
using LinuxWebTool.WebHost.Composition;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.WebHost.Shared.Middleware;

/// <summary>
/// API Key 认证与细粒度权限矩阵检查中间件。
/// 仅接受请求头凭据（X-Api-Key 或 Authorization: Bearer lwt_live_...），禁止 URL Query 传递密钥。
/// </summary>
public sealed class ApiKeyMiddleware(RequestDelegate next, ILogger<ApiKeyMiddleware> logger)
{
    public async Task InvokeAsync(HttpContext context, ApiKeyService keyService)
    {
        var path = context.Request.Path.Value ?? string.Empty;

        // 1. 公共静态资源与非鉴权端点直接放行
        if (IsPublicRoute(path))
        {
            await next(context);
            return;
        }

        // 2. 若用户已通过管理员 JWT / Cookie 或 AgentMaster 认证，具备全量管理权限，直接放行
        if (context.User?.Identity?.IsAuthenticated == true
            && context.User.FindFirst("TokenType")?.Value != "ApiKey")
        {
            await next(context);
            return;
        }

        // 3. 仅从请求头提取 API Key（严禁 Query ?apiKey= / ?key=）
        var rawKey = ExtractKeyFromHeaders(context);

        var isApi = path.StartsWith("/api", StringComparison.OrdinalIgnoreCase);
        var isMcp = path.StartsWith("/mcp", StringComparison.OrdinalIgnoreCase);
        var isProxy = path.StartsWith("/proxy", StringComparison.OrdinalIgnoreCase) ||
                      path.StartsWith("/s/", StringComparison.OrdinalIgnoreCase);
        var isPlugin = path.StartsWith("/plugins", StringComparison.OrdinalIgnoreCase);
        if (!isApi && !isMcp && !isProxy && !isPlugin)
        {
            await next(context);
            return;
        }

        // 4. 缺少凭据处理
        if (string.IsNullOrWhiteSpace(rawKey))
        {
            if (isMcp)
            {
                logger.LogDebug("MCP 请求未提供认证凭据，拒绝: {Path}", path);
                context.Response.StatusCode = StatusCodes.Status401Unauthorized;
                context.Response.ContentType = "application/json; charset=utf-8";
                await context.Response.WriteAsJsonAsync(
                    new MessageResponse("需要身份认证：请通过请求头提供有效的 API Key 或登录管理员"),
                    AppJsonSerializerContext.Default.MessageResponse);
                return;
            }

            await next(context);
            return;
        }

        // 5. 校验 Key 是否合法、启用且未过期（命中预解析资源边界缓存）
        var validated = await keyService.ValidateWithBoundaryAsync(rawKey);
        if (validated is null)
        {
            logger.LogWarning("无效或过期的 API Key，拒绝请求: {Path}", path);
            context.Response.StatusCode = StatusCodes.Status401Unauthorized;
            context.Response.ContentType = "application/json; charset=utf-8";
            await context.Response.WriteAsJsonAsync(
                new MessageResponse("无效、已禁用或已过期的 API Key"),
                AppJsonSerializerContext.Default.MessageResponse);
            return;
        }

        var (entity, boundary) = validated.Value;

        // 6. 通道权限检查
        if (isMcp && !entity.AllowMcp)
        {
            logger.LogWarning("API Key '{Name}' 未启用 MCP 通道访问: {Path}", entity.Name, path);
            context.Response.StatusCode = StatusCodes.Status403Forbidden;
            context.Response.ContentType = "application/json; charset=utf-8";
            await context.Response.WriteAsJsonAsync(
                new MessageResponse("该 API Key 未被授予访问 MCP 协议通道权限"),
                AppJsonSerializerContext.Default.MessageResponse);
            return;
        }

        if (isApi && !entity.AllowApi)
        {
            logger.LogWarning("API Key '{Name}' 未启用 REST API 通道访问: {Path}", entity.Name, path);
            context.Response.StatusCode = StatusCodes.Status403Forbidden;
            context.Response.ContentType = "application/json; charset=utf-8";
            await context.Response.WriteAsJsonAsync(
                new MessageResponse("该 API Key 未被授予访问 REST API 通道权限"),
                AppJsonSerializerContext.Default.MessageResponse);
            return;
        }

        // 7. 模块权限检查
        if ((isApi || isProxy || isPlugin) && !CheckModulePermission(context, path, entity))
        {
            logger.LogWarning("API Key '{Name}' 无权访问模块: {Path}", entity.Name, path);
            context.Response.StatusCode = StatusCodes.Status403Forbidden;
            context.Response.ContentType = "application/json; charset=utf-8";
            await context.Response.WriteAsJsonAsync(
                new MessageResponse("该 API Key 对所请求的业务模块无权访问"),
                AppJsonSerializerContext.Default.MessageResponse);
            return;
        }

        // 8. 注入统一身份模型与 ClaimsPrincipal
        context.Items["CurrentApiKey"] = entity;
        context.Features.Set(new CallerIdentity(
            Kind: CallerKind.ApiKey,
            SubjectId: entity.Id,
            DisplayName: entity.Name,
            SecurityStamp: null,
            TokenJti: null,
            ApiKeyId: entity.Id,
            FromCookie: false,
            Scopes: entity.ScopeSet,
            Boundary: boundary));

        var claims = new[]
        {
            new Claim(ClaimTypes.NameIdentifier, entity.Id),
            new Claim(ClaimTypes.Name, entity.Name),
            new Claim("TokenType", "ApiKey")
        };
        context.User = new ClaimsPrincipal(new ClaimsIdentity(claims, "ApiKey"));

        await next(context);

        keyService.TouchLastUsed(entity.Id);
    }

    private static bool CheckModulePermission(HttpContext context, string path, ApiKeyEntity entity)
    {
        // 1. 系统管理类专属接口：严禁 API Key 访问（需管理员会话）
        if (path.StartsWith("/api/Auth", StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith("/api/ApiKeys", StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith("/api/FrpTunnel", StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith("/api/EasyTier", StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith("/api/SecurityPolicies", StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith("/api/SelfUpdate", StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith("/api/Nodes", StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith("/api/NodeConfigSync", StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        // 1.1 服务与插件模块
        if (path.StartsWith("/api/Services", StringComparison.OrdinalIgnoreCase))
        {
            return entity.AllowServices;
        }

        if (path.StartsWith("/api/Plugins", StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith("/api/Workers", StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith("/plugins", StringComparison.OrdinalIgnoreCase))
        {
            if (!entity.AllowPlugins) return false;
            if (!string.IsNullOrWhiteSpace(entity.AllowedPaths))
            {
                return ApiKeyPermissionMatrix.IsPathPermitted(entity.AllowedPaths, path);
            }
            return true;
        }

        if (path.StartsWith("/api/PluginOperations", StringComparison.OrdinalIgnoreCase))
        {
            return entity.AllowServices || entity.AllowPlugins;
        }

        // 2. 指令与终端模块（BatchExecute 在 CommandsController 中逐条校验 AllowedCommandIds 与策略引擎）
        if (path.StartsWith("/api/Commands", StringComparison.OrdinalIgnoreCase))
        {
            if (!entity.AllowTerminal) return false;

            var segments = path.Split('/', StringSplitOptions.RemoveEmptyEntries);
            if (segments.Length >= 3)
            {
                var candidate = segments[2];
                if (string.Equals(candidate, "QuickExecute", StringComparison.OrdinalIgnoreCase))
                {
                    return string.IsNullOrWhiteSpace(entity.AllowedCommandIds) || entity.AllowedCommandIds.Trim() == "*";
                }

                if (!string.Equals(candidate, "BatchExecute", StringComparison.OrdinalIgnoreCase))
                {
                    return ApiKeyPermissionMatrix.CanAccessCommand(entity.AllowTerminal, entity.AllowedCommandIds, candidate);
                }
            }

            return true;
        }

        if (path.StartsWith("/api/Groups", StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith("/api/Terminal", StringComparison.OrdinalIgnoreCase))
        {
            return entity.AllowTerminal;
        }

        // 3. 定时调度与工作流模块
        if (path.StartsWith("/api/Schedules", StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith("/api/Workflows", StringComparison.OrdinalIgnoreCase))
        {
            return entity.AllowSchedules;
        }

        // 4. 文件、挂载与备份模块
        if (path.StartsWith("/api/Files", StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith("/api/SmbMounts", StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith("/api/WebDavMounts", StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith("/api/RcloneMounts", StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith("/api/MountTasks", StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith("/api/Mounts", StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith("/api/BackupSync", StringComparison.OrdinalIgnoreCase))
        {
            return entity.AllowFiles;
        }

        // 5. 媒体转码模块
        if (path.StartsWith("/api/Transcode", StringComparison.OrdinalIgnoreCase))
        {
            return entity.AllowTranscode;
        }

        // 6. 智能网关模块与网站代理路由
        if (path.StartsWith("/api/Gateway", StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith("/proxy", StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith("/s/", StringComparison.OrdinalIgnoreCase))
        {
            return entity.AllowGateway;
        }

        // 7. 远程主机管理与控制模块
        if (path.StartsWith("/api/RemoteHosts", StringComparison.OrdinalIgnoreCase))
        {
            if (!entity.AllowRemoteHosts) return false;

            var segments = path.Split('/', StringSplitOptions.RemoveEmptyEntries);
            if (segments.Length >= 3 &&
                !string.Equals(segments[2], "test", StringComparison.OrdinalIgnoreCase) &&
                !string.Equals(segments[2], "testbatch", StringComparison.OrdinalIgnoreCase) &&
                !string.Equals(segments[2], "probekey", StringComparison.OrdinalIgnoreCase) &&
                !string.Equals(segments[2], "probe-key", StringComparison.OrdinalIgnoreCase) &&
                !string.Equals(segments[2], "groups", StringComparison.OrdinalIgnoreCase) &&
                !string.Equals(segments[2], "sort", StringComparison.OrdinalIgnoreCase) &&
                !string.Equals(segments[2], "metrics", StringComparison.OrdinalIgnoreCase))
            {
                var targetHostId = segments[2];
                return ApiKeyPermissionMatrix.CanAccessRemoteHost(entity.AllowRemoteHosts, entity.AllowedHostIds, targetHostId);
            }

            return true;
        }

        // 8. 审计历史清空操作（DELETE /api/History）严禁 API Key 调用
        if (path.StartsWith("/api/History", StringComparison.OrdinalIgnoreCase) &&
            HttpMethods.IsDelete(context.Request.Method))
        {
            return false;
        }

        // 9. 审计日志与执行历史只读访问必须显式授予 audit:read 权限
        if (path.StartsWith("/api/History", StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith("/api/Logs", StringComparison.OrdinalIgnoreCase))
        {
            return entity.AllowAuditRead;
        }

        // 10. 系统概览与运行态只读端点允许基础 api:access 访问
        if (path.StartsWith("/api/Overview", StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith("/api/SystemStatus", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        return false;
    }

    internal static string? ExtractKeyFromHeaders(HttpContext context)
    {
        if (context.Request.Headers.TryGetValue("X-Api-Key", out var headerKey)
            && !string.IsNullOrWhiteSpace(headerKey))
        {
            return headerKey.ToString().Trim();
        }

        if (context.Request.Headers.TryGetValue("Authorization", out var authHeader)
            && !string.IsNullOrWhiteSpace(authHeader))
        {
            var authStr = authHeader.ToString().Trim();
            if (authStr.StartsWith("Bearer lwt_live_", StringComparison.OrdinalIgnoreCase))
            {
                return authStr["Bearer ".Length..].Trim();
            }
        }

        return null;
    }

    private static bool IsPublicRoute(string path)
    {
        if (path == "/" || path == "/health") return true;
        if (path.StartsWith("/app", StringComparison.OrdinalIgnoreCase)) return true;
        if (path.Equals("/api/Auth/Login", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        if (path.StartsWith("/api", StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith("/mcp", StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        var staticExtensions = new[] { ".html", ".js", ".css", ".ico", ".svg", ".png", ".woff", ".woff2", ".map" };
        foreach (var ext in staticExtensions)
        {
            if (path.EndsWith(ext, StringComparison.OrdinalIgnoreCase)) return true;
        }

        return false;
    }
}
