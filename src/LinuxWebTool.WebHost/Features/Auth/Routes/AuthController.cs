using System.Collections.Concurrent;
using LinuxWebTool.Contracts.Features.Security.Contracts;
using LinuxWebTool.WebHost.Features.Mcp.Endpoints;

namespace LinuxWebTool.WebHost.Features.Auth.Routes;

/// <summary>
/// 认证门禁（零历史兼容）：
/// - 登录签发短期 HS256 JWT（含 jti + kid），浏览器写 HttpOnly Cookie，同时保留 JSON token 供无状态 CLI 脚本内存使用；
/// - 统一 UTC 失败窗口锁定（覆盖 Login 与 ChangeCredential）；
/// - 服务端主动 Logout（SQLite 持久化 jti 吊销，支持 allSessions 全局轮换 SecurityStamp）；
/// - 签发短寿命 ResourceTicket 替代长效 ?token=JWT。
/// </summary>
[ApiController]
[Route("api/[controller]")]
public class AuthController(
    AdminCredentialService adminCredential,
    JwtIssuer jwtIssuer,
    TokenRevocationService revocationService,
    ResourceTicketService ticketService,
    IOperationLogger operationLogger) : MinimalApi.ControllerBase
{
    private const int MaxFailures = 10;
    private static readonly TimeSpan LockDuration = TimeSpan.FromMinutes(5);
    private static readonly TimeSpan FailureRetention = TimeSpan.FromMinutes(10);
    private static readonly ConcurrentDictionary<string, (int Count, DateTime LockUntilUtc, DateTime LastAttemptUtc)> Failures = new();

    [AllowAnonymous]
    [HttpPost("Login")]
    public async Task<IResult> Login([FromBody] LoginRequest request)
    {
        var ip = HttpContext.GetClientIp();
        var userName = request.UserName?.Trim() ?? string.Empty;

        if (TryGetLockoutMessage(ip, out var lockMsg))
        {
            return StatusCode(StatusCodes.Status429TooManyRequests, new MessageResponse(lockMsg));
        }

        if (userName.Length == 0 || !adminCredential.Validate(userName, request.Password ?? string.Empty))
        {
            RecordFailure(ip);
            await operationLogger.LogAsync("登录", "认证", userName, "auth.login.failed: 用户名或密码错误", success: false, clientIp: ip);
            return Unauthorized(new MessageResponse("用户名或密码错误"));
        }

        Failures.TryRemove(ip, out _);
        var (token, expiresAt) = jwtIssuer.Issue(userName, adminCredential.Account.SecurityStamp);
        AppendSessionCookie(token, expiresAt);
        await operationLogger.LogAsync("登录", "认证", userName, "auth.login.succeeded", clientIp: ip);
        return Ok(new LoginResult(token, expiresAt, userName));
    }

    [HttpGet("Check")]
    [Authorize]
    public IResult Check()
    {
        var caller = HttpContext.Features.Get<CallerIdentity>();
        if (caller is not null && !caller.IsPrivilegedAdmin)
        {
            return Unauthorized();
        }
        if (User.Identity?.IsAuthenticated != true)
        {
            return Unauthorized();
        }
        return Ok(new UserInfoResponse(User.Identity?.Name ?? string.Empty));
    }

    /// <summary>主动续期当前管理员 JWT 并同步刷新 HttpOnly Cookie。</summary>
    [HttpPost("Renew")]
    [Authorize]
    public async Task<IResult> Renew()
    {
        var userName = User.Identity?.Name;
        var stamp = User.FindFirst(JwtClaimNames.Stamp)?.Value;
        var jti = User.FindFirst(JwtClaimNames.Jti)?.Value;
        if (string.IsNullOrWhiteSpace(userName) ||
            User.Identity?.IsAuthenticated != true ||
            User.FindFirst(JwtClaimNames.TokenType)?.Value == "ApiKey" ||
            !string.Equals(userName, adminCredential.Account.UserName, StringComparison.Ordinal) ||
            !adminCredential.ValidateSecurityStamp(stamp) ||
            revocationService.IsRevoked(jti))
        {
            return Unauthorized(new MessageResponse("身份已失效或发生变更，请重新登录"));
        }

        var (token, expiresAt) = jwtIssuer.Issue(userName, adminCredential.Account.SecurityStamp);
        AppendSessionCookie(token, expiresAt);
        await operationLogger.LogAsync("续期", "认证", userName, "auth.renew.succeeded", clientIp: HttpContext.GetClientIp());
        return Ok(new LoginResult(token, expiresAt, userName));
    }

    /// <summary>服务端主动退出：单设备吊销当前 jti（持久化至 SQLite）或全设备轮换 SecurityStamp，并清除 Cookie。</summary>
    [HttpPost("Logout")]
    [Authorize]
    public async Task<IResult> Logout([FromBody] LogoutRequest? request = null)
    {
        if (User.FindFirst(JwtClaimNames.TokenType)?.Value == "ApiKey")
        {
            return StatusCode(StatusCodes.Status403Forbidden, new MessageResponse("API Key 不可调用管理员退出接口"));
        }

        var userName = User.Identity?.Name ?? adminCredential.Account.UserName;
        var allSessions = request?.AllSessions == true;
        if (allSessions)
        {
            var oldStamp = adminCredential.Account.SecurityStamp;
            adminCredential.RotateSecurityStamp();
            await revocationService.ClearAllAsync();
            ticketService.RevokeBySecurityStamp(oldStamp);
            McpEndpoints.DisconnectByOwner(CallerKind.AdminSession, userName);
        }
        else
        {
            var jti = User.FindFirst(JwtClaimNames.Jti)?.Value;
            var expClaim = User.FindFirst("exp")?.Value;
            var expiresAt = long.TryParse(expClaim, out var expUnix)
                ? DateTimeOffset.FromUnixTimeSeconds(expUnix)
                : DateTimeOffset.UtcNow.AddHours(jwtIssuer.Options.ExpireHours);
            if (!string.IsNullOrWhiteSpace(jti))
            {
                await revocationService.RevokeAsync(jti, expiresAt);
            }
        }

        DeleteSessionCookie();
        await operationLogger.LogAsync("退出", "认证", userName, allSessions ? "auth.logout.all" : "auth.logout.single", clientIp: HttpContext.GetClientIp());
        return Ok(new MessageResponse(allSessions ? "已退出全部设备" : "已安全退出"));
    }

    /// <summary>签发短寿命资源访问票据（供外部播放器 / 独立下载器使用，替代 URL 长效 JWT）。</summary>
    [HttpPost("Ticket")]
    [Authorize]
    public IResult IssueTicket([FromBody] IssueTicketRequest request)
    {
        var caller = HttpContext.Features.Get<CallerIdentity>();
        if (caller is null || !caller.IsPrivilegedAdmin)
        {
            return StatusCode(StatusCodes.Status403Forbidden, new MessageResponse("仅管理员会话可签发资源票据"));
        }
        if (string.IsNullOrWhiteSpace(request.ResourcePath) || !request.ResourcePath.TrimStart().StartsWith("/api/", StringComparison.OrdinalIgnoreCase))
        {
            return BadRequest(new MessageResponse("resourcePath 必须是以 /api/ 开头的资源路径"));
        }

        var windowed = string.Equals(request.Mode, "windowed", StringComparison.OrdinalIgnoreCase);
        var issued = ticketService.Issue(caller, request.ResourcePath, request.ScopeKey, windowed, request.TtlSeconds);
        return Ok(issued);
    }

    /// <summary>修改管理员用户名/密码（带失败锁定、最小 12 位密码、轮换 SecurityStamp 并清 Cookie）。</summary>
    [HttpPost("ChangeCredential")]
    [Authorize]
    public async Task<IResult> ChangeCredential([FromBody] ChangeCredentialRequest request)
    {
        if (User.FindFirst("TokenType")?.Value == "ApiKey")
        {
            return StatusCode(StatusCodes.Status403Forbidden, new MessageResponse("API Key 不可修改管理员凭据"));
        }

        var ip = HttpContext.GetClientIp();
        if (TryGetLockoutMessage(ip, out var lockMsg))
        {
            return StatusCode(StatusCodes.Status429TooManyRequests, new MessageResponse(lockMsg));
        }

        var newUserName = request.NewUserName?.Trim();
        var newPassword = request.NewPassword;
        if (string.IsNullOrWhiteSpace(newUserName) && string.IsNullOrWhiteSpace(newPassword))
        {
            return BadRequest(new MessageResponse("新用户名与新密码至少填写一项"));
        }
        if (newPassword is { Length: < PasswordHasher.MinPasswordLength })
        {
            return BadRequest(new MessageResponse($"新密码至少 {PasswordHasher.MinPasswordLength} 位"));
        }
        if (newUserName is { Length: > 100 })
        {
            return BadRequest(new MessageResponse("用户名不能超过 100 个字符"));
        }
        if (!adminCredential.Validate(User.Identity?.Name ?? string.Empty, request.CurrentPassword ?? string.Empty))
        {
            RecordFailure(ip);
            await operationLogger.LogAsync("修改凭据", "认证", User.Identity?.Name ?? string.Empty, "auth.change_credential.failed: 当前密码错误", success: false, clientIp: ip);
            return BadRequest(new MessageResponse("当前密码错误"));
        }

        Failures.TryRemove(ip, out _);
        var oldStamp = adminCredential.Account.SecurityStamp;
        var oldUser = adminCredential.Account.UserName;
        adminCredential.UpdateCredential(newUserName, newPassword);
        await revocationService.ClearAllAsync();
        ticketService.RevokeBySecurityStamp(oldStamp);
        McpEndpoints.DisconnectByOwner(CallerKind.AdminSession, oldUser);
        DeleteSessionCookie();

        await operationLogger.LogAsync("修改凭据", "认证", adminCredential.Account.UserName,
            "auth.change_credential.succeeded: " +
            (newUserName is { Length: > 0 } ? "修改用户名 " : string.Empty) +
            (newPassword is { Length: > 0 } ? "修改密码" : string.Empty),
            clientIp: ip);
        return Ok(new ChangeCredentialResponse("凭据已更新，请使用新凭据重新登录", true));
    }

    private void AppendSessionCookie(string token, DateTime expiresAtUtc)
    {
        Response.Cookies.Append("lwt_token", token, new CookieOptions
        {
            Path = "/",
            SameSite = SameSiteMode.Lax,
            HttpOnly = true,
            Secure = HttpContext.Request.IsHttps,
            Expires = new DateTimeOffset(DateTime.SpecifyKind(expiresAtUtc, DateTimeKind.Utc)),
        });
    }

    private void DeleteSessionCookie()
    {
        Response.Cookies.Delete("lwt_token", new CookieOptions
        {
            Path = "/",
            SameSite = SameSiteMode.Lax,
            HttpOnly = true,
            Secure = HttpContext.Request.IsHttps,
        });
    }

    private static bool TryGetLockoutMessage(string ip, out string message)
    {
        var now = DateTime.UtcNow;
        if (Failures.TryGetValue(ip, out var state) && state.LockUntilUtc > now)
        {
            var waitMinutes = Math.Max(1, Math.Ceiling((state.LockUntilUtc - now).TotalMinutes));
            message = $"失败次数过多，请约 {waitMinutes} 分钟后再试";
            return true;
        }
        message = string.Empty;
        return false;
    }

    private static void RecordFailure(string ip)
    {
        var now = DateTime.UtcNow;
        if (Failures.Count > 100)
        {
            foreach (var kvp in Failures)
            {
                var isExpiredLock = kvp.Value.LockUntilUtc > DateTime.MinValue && kvp.Value.LockUntilUtc <= now;
                var isStaleAttempt = kvp.Value.LockUntilUtc == DateTime.MinValue && (now - kvp.Value.LastAttemptUtc) > FailureRetention;
                if (isExpiredLock || isStaleAttempt)
                {
                    Failures.TryRemove(kvp.Key, out _);
                }
            }
        }

        Failures.AddOrUpdate(
            ip,
            _ => (1, DateTime.MinValue, now),
            (_, s) =>
            {
                // 超出保留窗口或旧锁定已过期时重置计数，修复原版永不清零漏洞
                var count = (now - s.LastAttemptUtc > FailureRetention || (s.LockUntilUtc > DateTime.MinValue && s.LockUntilUtc <= now))
                    ? 1
                    : s.Count + 1;
                return count >= MaxFailures
                    ? (0, now.Add(LockDuration), now)
                    : (count, DateTime.MinValue, now);
            });
    }
}
