using System.Collections.Frozen;

namespace LinuxWebTool.Contracts.Features.Security.Contracts;

/// <summary>统一 JWT 声明名常量（杜绝签发端与校验端裸字符串漂移）。</summary>
public static class JwtClaimNames
{
    public const string Subject = "sub";
    public const string Jti = "jti";
    public const string Stamp = "stamp";
    public const string TokenType = "TokenType";
}

/// <summary>标准化 API Key 权限 Scope 常量（替代平铺布尔列，支持零表变更扩展新模块）。</summary>
public static class ApiScopes
{
    public const string ApiAccess = "api:access";
    public const string McpInvoke = "mcp:invoke";
    public const string TerminalExec = "terminal:exec";
    public const string SchedulesManage = "schedules:manage";
    public const string FilesAccess = "files:access";
    public const string TranscodeManage = "transcode:manage";
    public const string GatewayManage = "gateway:manage";
    public const string RemoteHostsAccess = "remote_hosts:access";
    public const string ServicesManage = "services:manage";
    public const string PluginsAccess = "plugins:access";
    public const string AuditRead = "audit:read";

    public static readonly IReadOnlyList<string> All =
    [
        ApiAccess,
        McpInvoke,
        TerminalExec,
        SchedulesManage,
        FilesAccess,
        TranscodeManage,
        GatewayManage,
        RemoteHostsAccess,
        ServicesManage,
        PluginsAccess,
        AuditRead,
    ];

    public static readonly FrozenSet<string> KnownSet = All.ToFrozenSet(StringComparer.OrdinalIgnoreCase);

    public static string? Normalize(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        var s = raw.Trim().ToLowerInvariant();
        return KnownSet.Contains(s) ? s : null;
    }
}

/// <summary>全链路统一调用方主体分类。</summary>
public enum CallerKind
{
    Anonymous = 0,
    AdminSession = 1,
    AgentMaster = 2,
    ApiKey = 3,
    PluginInternal = 4,
    ResourceTicket = 5,
}

/// <summary>API Key 资源级边界快照（预解析，避免热路径反复切分字符串）。</summary>
public sealed record ResourceBoundary(
    string? AllowedPaths,
    string? AllowedHostIds,
    string? AllowedCommandIds,
    FrozenSet<string>? AllowedMcpTools,
    bool AllowAllMcpTools)
{
    public static readonly ResourceBoundary Unrestricted = new(null, null, null, null, true);
    public static readonly ResourceBoundary Empty = new(null, null, null, FrozenSet<string>.Empty, false);
}

/// <summary>全链路单一真实源不可变调用方身份对象。</summary>
public sealed record CallerIdentity(
    CallerKind Kind,
    string SubjectId,
    string DisplayName,
    string? SecurityStamp,
    string? TokenJti,
    string? ApiKeyId,
    bool FromCookie,
    FrozenSet<string> Scopes,
    ResourceBoundary Boundary)
{
    public static readonly CallerIdentity Anonymous = new(
        CallerKind.Anonymous,
        "anonymous",
        "anonymous",
        null,
        null,
        null,
        false,
        FrozenSet<string>.Empty,
        ResourceBoundary.Empty);

    public bool IsAuthenticated => Kind != CallerKind.Anonymous;
    public bool IsPrivilegedAdmin => Kind is CallerKind.AdminSession or CallerKind.AgentMaster;

    public bool HasScope(string scope) =>
        IsPrivilegedAdmin || Scopes.Contains(scope);
}

/// <summary>主动退出请求。</summary>
public sealed record LogoutRequest(bool AllSessions = false);

/// <summary>签发短寿命资源票据请求（用于外部播放器、独立下载器、跨源终端附着等无法带 HttpOnly Cookie 的场景）。</summary>
public sealed record IssueTicketRequest(
    string ResourcePath,
    string? ScopeKey = null,
    string Mode = "single",
    int TtlSeconds = 60);

/// <summary>短寿命资源票据响应。</summary>
public sealed record IssueTicketResponse(
    string Ticket,
    DateTimeOffset ExpiresAtUtc,
    string Mode);
