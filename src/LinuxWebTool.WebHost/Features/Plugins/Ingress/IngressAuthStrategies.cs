using System.Security.Cryptography;
using System.Text;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using Microsoft.AspNetCore.Http;

namespace LinuxWebTool.WebHost.Features.Plugins.Ingress;

/// <summary>
/// Ingress 令牌提取策略接口：从 HTTP / WebSocket 请求中提取待校验的访问令牌。
/// </summary>
public interface IIngressTokenExtractor
{
    string Name { get; }
    string? Extract(HttpContext context, PluginInstanceDto plugin, IngressSecurityConfig security);
}

/// <summary>
/// Ingress 鉴权适配器策略接口：按清单 <c>security.auth</c> 模式执行鉴权裁决。
/// </summary>
public interface IIngressAuthStrategy
{
    bool CanHandle(string authMode);
    (bool IsAllowed, string? Reason) Evaluate(HttpContext context, PluginInstanceDto plugin, IngressSecurityConfig security);
}

/// <summary>
/// 常量时间密钥比对器（防御时序侧信道）。
/// </summary>
public static class IngressSecretMatcher
{
    public static bool IsMatch(string? providedToken, PluginInstanceDto plugin, IngressSecurityConfig security)
    {
        if (string.IsNullOrWhiteSpace(providedToken))
        {
            return false;
        }

        if (!string.IsNullOrEmpty(security.SecretValue) && FixedTimeEquals(providedToken, security.SecretValue))
        {
            return true;
        }

        if (!string.IsNullOrEmpty(plugin.InternalSecret) && FixedTimeEquals(providedToken, plugin.InternalSecret))
        {
            return true;
        }

        return false;
    }

    public static bool FixedTimeEquals(string left, string right)
    {
        var leftBytes = Encoding.UTF8.GetBytes(left);
        var rightBytes = Encoding.UTF8.GetBytes(right);
        return leftBytes.Length == rightBytes.Length &&
               CryptographicOperations.FixedTimeEquals(leftBytes, rightBytes);
    }
}

/// <summary>
/// RFC 6750 <c>Authorization: Bearer &lt;token&gt;</c> 提取策略。
/// </summary>
public sealed class BearerAuthorizationTokenExtractor : IIngressTokenExtractor
{
    public const string SchemePrefix = "Bearer ";
    public string Name => "authorization-bearer";

    public string? Extract(HttpContext context, PluginInstanceDto plugin, IngressSecurityConfig security)
    {
        if (!context.Request.Headers.TryGetValue("Authorization", out var rawHeader))
        {
            return null;
        }

        var value = rawHeader.ToString().Trim();
        if (value.Length <= SchemePrefix.Length ||
            !value.StartsWith(SchemePrefix, StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }

        var token = value[SchemePrefix.Length..].Trim();
        return string.IsNullOrWhiteSpace(token) ? null : token;
    }
}

/// <summary>
/// 自定义请求头令牌提取策略（默认 <c>X-LWT-Token</c>），可选剥离 <c>security.TokenPrefix</c>。
/// </summary>
public sealed class HeaderTokenExtractor : IIngressTokenExtractor
{
    public string Name => "header";

    public string? Extract(HttpContext context, PluginInstanceDto plugin, IngressSecurityConfig security)
    {
        var headerName = string.IsNullOrWhiteSpace(security.TokenHeader) ? "X-LWT-Token" : security.TokenHeader;
        if (!context.Request.Headers.TryGetValue(headerName, out var hVal))
        {
            return null;
        }

        var value = hVal.ToString().Trim();
        if (!string.IsNullOrEmpty(security.TokenPrefix))
        {
            var prefix = security.TokenPrefix;
            if (!value.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            {
                return null;
            }
            value = value[prefix.Length..].Trim();
        }

        return string.IsNullOrWhiteSpace(value) ? null : value;
    }
}

/// <summary>
/// Query 参数令牌提取策略（默认 <c>token</c>）。
/// </summary>
public sealed class QueryTokenExtractor : IIngressTokenExtractor
{
    public string Name => "query";

    public string? Extract(HttpContext context, PluginInstanceDto plugin, IngressSecurityConfig security)
    {
        if (string.IsNullOrWhiteSpace(security.TokenQuery))
        {
            return null;
        }

        if (!context.Request.Query.TryGetValue(security.TokenQuery, out var qVal))
        {
            return null;
        }

        var token = qVal.ToString().Trim();
        return string.IsNullOrWhiteSpace(token) ? null : token;
    }
}

/// <summary>
/// RFC 6455 <c>Sec-WebSocket-Protocol</c> 子协议令牌提取策略。
/// </summary>
public sealed class WebSocketSubprotocolTokenExtractor : IIngressTokenExtractor
{
    public string Name => "ws-subprotocol";

    public string? Extract(HttpContext context, PluginInstanceDto plugin, IngressSecurityConfig security)
    {
        if (!context.Request.Headers.TryGetValue("Sec-WebSocket-Protocol", out var subprotocols))
        {
            return null;
        }

        var prefix = security.TokenSubprotocolPrefix ?? "lwt-token.";
        foreach (var sp in subprotocols.ToString().Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            if (!string.IsNullOrEmpty(prefix) && sp.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            {
                var candidate = sp[prefix.Length..].Trim();
                if (!string.IsNullOrWhiteSpace(candidate))
                {
                    return candidate;
                }
            }
            if (IngressSecretMatcher.IsMatch(sp, plugin, security))
            {
                return sp;
            }
        }

        return null;
    }
}

/// <summary>
/// 匿名放行策略（<c>auth: "none"</c>）。
/// </summary>
public sealed class AnonymousAuthStrategy : IIngressAuthStrategy
{
    public bool CanHandle(string authMode) => string.Equals(authMode, "none", StringComparison.OrdinalIgnoreCase);

    public (bool IsAllowed, string? Reason) Evaluate(HttpContext context, PluginInstanceDto plugin, IngressSecurityConfig security)
        => (true, null);
}

/// <summary>
/// 标准 Bearer Token 鉴权策略（<c>auth: "bearer_token"</c>，仅接受 <c>Authorization: Bearer &lt;token&gt;</c>）。
/// </summary>
public sealed class BearerTokenAuthStrategy(IIngressTokenExtractor? extractor = null) : IIngressAuthStrategy
{
    private readonly IIngressTokenExtractor _extractor = extractor ?? new BearerAuthorizationTokenExtractor();

    public bool CanHandle(string authMode) => string.Equals(authMode, "bearer_token", StringComparison.OrdinalIgnoreCase);

    public (bool IsAllowed, string? Reason) Evaluate(HttpContext context, PluginInstanceDto plugin, IngressSecurityConfig security)
    {
        var providedToken = _extractor.Extract(context, plugin, security);
        if (string.IsNullOrWhiteSpace(providedToken))
        {
            return (false, "缺少必需的 Bearer 访问令牌");
        }

        return IngressSecretMatcher.IsMatch(providedToken, plugin, security)
            ? (true, null)
            : (false, "Bearer 访问令牌不匹配");
    }
}

/// <summary>
/// 插件自校验 Bearer Token 鉴权策略（<c>auth: "plugin_bearer"</c>）。
/// 仅校验请求携带非空 <c>Authorization: Bearer &lt;token&gt;</c> 头并放行，
/// 由上游插件使用自身 <c>secrets.json</c> 中的 Token 执行常量时间校验，
/// 原始 <c>Authorization</c> 头保持透传。
/// </summary>
public sealed class PluginBearerAuthStrategy(IIngressTokenExtractor? extractor = null) : IIngressAuthStrategy
{
    private readonly IIngressTokenExtractor _extractor = extractor ?? new BearerAuthorizationTokenExtractor();

    public bool CanHandle(string authMode) => string.Equals(authMode, "plugin_bearer", StringComparison.OrdinalIgnoreCase);

    public (bool IsAllowed, string? Reason) Evaluate(HttpContext context, PluginInstanceDto plugin, IngressSecurityConfig security)
    {
        var providedToken = _extractor.Extract(context, plugin, security);
        if (string.IsNullOrWhiteSpace(providedToken))
        {
            return (false, "缺少必需的 Bearer 访问令牌");
        }

        return (true, null);
    }
}

/// <summary>
/// 复合密钥令牌鉴权策略（<c>auth: "secret_token"</c>），通过可插拔令牌提取器链支持 Header / Bearer / Query / WS 子协议。
/// </summary>
public sealed class SecretTokenAuthStrategy : IIngressAuthStrategy
{
    private static readonly IReadOnlyList<IIngressTokenExtractor> DefaultExtractors =
    [
        new HeaderTokenExtractor(),
        new QueryTokenExtractor(),
        new WebSocketSubprotocolTokenExtractor()
    ];

    private readonly IReadOnlyList<IIngressTokenExtractor> _extractors;
    private readonly IIngressTokenExtractor _bearerExtractor;

    public SecretTokenAuthStrategy(
        IReadOnlyList<IIngressTokenExtractor>? extractors = null,
        IIngressTokenExtractor? bearerExtractor = null)
    {
        _extractors = extractors ?? DefaultExtractors;
        _bearerExtractor = bearerExtractor ?? new BearerAuthorizationTokenExtractor();
    }

    public bool CanHandle(string authMode) => string.Equals(authMode, "secret_token", StringComparison.OrdinalIgnoreCase);

    public (bool IsAllowed, string? Reason) Evaluate(HttpContext context, PluginInstanceDto plugin, IngressSecurityConfig security)
    {
        string? providedToken = null;

        // 显式启用 AllowBearerAuth 或将 TokenHeader 配为 Authorization 时，优先走 RFC 6750 Bearer 提取器，
        // 避免误把 "Bearer <tok>" 原文当令牌值导致匹配失败。
        var headerIsAuth = string.Equals(security.TokenHeader, "Authorization", StringComparison.OrdinalIgnoreCase);
        var prefixIsBearer = string.Equals(security.TokenPrefix?.Trim(), "Bearer", StringComparison.OrdinalIgnoreCase);
        if (security.AllowBearerAuth || headerIsAuth || prefixIsBearer)
        {
            providedToken = _bearerExtractor.Extract(context, plugin, security);
        }

        if (string.IsNullOrWhiteSpace(providedToken))
        {
            foreach (var extractor in _extractors)
            {
                providedToken = extractor.Extract(context, plugin, security);
                if (!string.IsNullOrWhiteSpace(providedToken))
                {
                    break;
                }
            }
        }

        if (string.IsNullOrWhiteSpace(providedToken))
        {
            return (false, "缺少必需的 Ingress 访问令牌");
        }

        return IngressSecretMatcher.IsMatch(providedToken, plugin, security)
            ? (true, null)
            : (false, "Ingress 访问令牌不匹配");
    }
}

/// <summary>
/// 平台管理员会话鉴权策略（<c>auth: "platform_session"</c>）。
/// 只信任 <c>UseAuthentication()</c> 验签产出的认证态。
/// </summary>
public sealed class PlatformSessionAuthStrategy : IIngressAuthStrategy
{
    public bool CanHandle(string authMode) => string.Equals(authMode, "platform_session", StringComparison.OrdinalIgnoreCase);

    public (bool IsAllowed, string? Reason) Evaluate(HttpContext context, PluginInstanceDto plugin, IngressSecurityConfig security)
        => context.User?.Identity?.IsAuthenticated == true
            ? (true, null)
            : (false, "需要平台管理员登录会话");
}

/// <summary>
/// 默认继承策略（<c>auth: "inherit"</c> 或未识别模式兜底）。
/// </summary>
public sealed class InheritAuthStrategy : IIngressAuthStrategy
{
    public bool CanHandle(string authMode) => string.Equals(authMode, "inherit", StringComparison.OrdinalIgnoreCase);

    public (bool IsAllowed, string? Reason) Evaluate(HttpContext context, PluginInstanceDto plugin, IngressSecurityConfig security)
        => context.User?.Identity?.IsAuthenticated == true
            ? (true, null)
            : (false, "未通过平台默认认证");
}

/// <summary>
/// Ingress 鉴权策略注册表：按顺序解析并执行匹配的 <see cref="IIngressAuthStrategy"/>。
/// </summary>
public sealed class IngressAuthStrategyRegistry(
    IReadOnlyList<IIngressAuthStrategy> strategies,
    IIngressAuthStrategy fallback)
{
    public static IngressAuthStrategyRegistry Default { get; } = new(
        [
            new AnonymousAuthStrategy(),
            new BearerTokenAuthStrategy(),
            new PluginBearerAuthStrategy(),
            new SecretTokenAuthStrategy(),
            new PlatformSessionAuthStrategy(),
            new InheritAuthStrategy()
        ],
        new InheritAuthStrategy());

    public IIngressAuthStrategy Resolve(string? authMode)
    {
        var normalized = (authMode ?? "inherit").Trim().ToLowerInvariant();
        foreach (var strategy in strategies)
        {
            if (strategy.CanHandle(normalized))
            {
                return strategy;
            }
        }
        return fallback;
    }

    public (bool IsAllowed, string? Reason) Evaluate(
        HttpContext context,
        PluginInstanceDto plugin,
        IngressSecurityConfig security)
        => Resolve(security.Auth).Evaluate(context, plugin, security);
}
