using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Security.Contracts;
using LinuxWebTool.IntegrationTests.Support;
using LinuxWebTool.WebHost.Composition;
using LinuxWebTool.WebHost.Features.Plugins.Gateway;
using Xunit;

namespace LinuxWebTool.IntegrationTests;

/// <summary>
/// 统一认证与授权端到端安全集成测试：
/// 覆盖 HttpOnly Cookie 全站认证、服务端真退出（单设备 jti 黑名单 + 全设备 SecurityStamp 轮换）、
/// CSRF Origin 守卫、短效资源票据（单次消费防重放 & 拒绝 ?token=）、密码策略与插件出站密钥隔离。
/// </summary>
public sealed class UnifiedAuthSecurityTests
{
    private const string AdminUser = "admin";
    private const string AdminPassword = "integration-test-password";
    [Fact]
    public async Task Auth_Login_SetsHttpOnlyCookie_And_CookieAuthenticatesSiteWideApi()
    {
        var client = await TestServerFixture.CreateAnonymousClientAsync();
        var loginResp = await client.PostAsync(
            "/api/Auth/Login",
            TestServerFixture.Json($$"""{"userName":"{{AdminUser}}","password":"{{AdminPassword}}"}"""));
        Assert.Equal(HttpStatusCode.OK, loginResp.StatusCode);

        Assert.True(loginResp.Headers.TryGetValues("Set-Cookie", out var setCookies));
        var authCookie = setCookies.FirstOrDefault(c => c.StartsWith("lwt_token=", StringComparison.Ordinal));
        Assert.NotNull(authCookie);
        Assert.Contains("httponly", authCookie, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("samesite=lax", authCookie, StringComparison.OrdinalIgnoreCase);

        var cookiePair = authCookie.Split(';', 2)[0];

        // 仅携带 HttpOnly Cookie（无 Authorization 头）访问 /api/Auth/Check 与 /api/Overview
        using var checkReq = new HttpRequestMessage(HttpMethod.Get, "/api/Auth/Check");
        checkReq.Headers.Add("Cookie", cookiePair);
        var checkResp = await client.SendAsync(checkReq);
        Assert.Equal(HttpStatusCode.OK, checkResp.StatusCode);

        using var overviewReq = new HttpRequestMessage(HttpMethod.Get, "/api/Overview");
        overviewReq.Headers.Add("Cookie", cookiePair);
        var overviewResp = await client.SendAsync(overviewReq);
        Assert.Equal(HttpStatusCode.OK, overviewResp.StatusCode);
    }

    [Fact]
    public async Task Auth_Logout_SingleSession_RevokesTokenImmediately()
    {
        var client = await TestServerFixture.CreateAnonymousClientAsync();
        var loginResp = await client.PostAsync(
            "/api/Auth/Login",
            TestServerFixture.Json($$"""{"userName":"{{AdminUser}}","password":"{{AdminPassword}}"}"""));
        Assert.Equal(HttpStatusCode.OK, loginResp.StatusCode);
        using var loginDoc = JsonDocument.Parse(await loginResp.Content.ReadAsStringAsync());
        var token = loginDoc.RootElement.GetProperty("token").GetString()!;

        // 登出前可用
        using var beforeReq = new HttpRequestMessage(HttpMethod.Get, "/api/Auth/Check");
        beforeReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        Assert.Equal(HttpStatusCode.OK, (await client.SendAsync(beforeReq)).StatusCode);

        // 调用 POST /api/Auth/Logout 吊销当前 jti
        using var logoutReq = new HttpRequestMessage(HttpMethod.Post, "/api/Auth/Logout");
        logoutReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        logoutReq.Content = TestServerFixture.Json("""{"allSessions":false}""");
        var logoutResp = await client.SendAsync(logoutReq);
        Assert.Equal(HttpStatusCode.OK, logoutResp.StatusCode);

        // 吊销后同一 token 立即返回 401
        using var afterReq = new HttpRequestMessage(HttpMethod.Get, "/api/Auth/Check");
        afterReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.SendAsync(afterReq)).StatusCode);
    }

    [Fact]
    public async Task Auth_CsrfOriginGuard_BlocksCrossSiteCookiePost_And_AllowsSameOriginAndBearer()
    {
        var client = await TestServerFixture.CreateAnonymousClientAsync();
        var loginResp = await client.PostAsync(
            "/api/Auth/Login",
            TestServerFixture.Json($$"""{"userName":"{{AdminUser}}","password":"{{AdminPassword}}"}"""));
        Assert.Equal(HttpStatusCode.OK, loginResp.StatusCode);
        var cookiePair = loginResp.Headers.GetValues("Set-Cookie")
            .First(c => c.StartsWith("lwt_token=", StringComparison.Ordinal))
            .Split(';', 2)[0];

        // 1. 仅 Cookie + 跨站 Origin -> 必须 403
        using var crossOriginReq = new HttpRequestMessage(HttpMethod.Post, "/api/Auth/Renew");
        crossOriginReq.Headers.Add("Cookie", cookiePair);
        crossOriginReq.Headers.Add("Origin", "https://evil.attacker.example");
        var crossOriginResp = await client.SendAsync(crossOriginReq);
        Assert.Equal(HttpStatusCode.Forbidden, crossOriginResp.StatusCode);

        // 2. 仅 Cookie + Sec-Fetch-Site: cross-site -> 必须 403
        using var crossSiteReq = new HttpRequestMessage(HttpMethod.Post, "/api/Auth/Renew");
        crossSiteReq.Headers.Add("Cookie", cookiePair);
        crossSiteReq.Headers.Add("Sec-Fetch-Site", "cross-site");
        var crossSiteResp = await client.SendAsync(crossSiteReq);
        Assert.Equal(HttpStatusCode.Forbidden, crossSiteResp.StatusCode);

        // 3. 仅 Cookie + 同源 Origin -> 放行 200
        using var sameOriginReq = new HttpRequestMessage(HttpMethod.Post, "/api/Auth/Renew");
        sameOriginReq.Headers.Add("Cookie", cookiePair);
        sameOriginReq.Headers.Add("Origin", "http://localhost");
        var sameOriginResp = await client.SendAsync(sameOriginReq);
        Assert.Equal(HttpStatusCode.OK, sameOriginResp.StatusCode);
    }

    [Fact]
    public async Task Auth_ResourceTicket_SingleUse_AllowsOnce_RejectsReplay_And_RejectsQueryToken()
    {
        var adminClient = await TestServerFixture.CreateAdminClientAsync();
        var anonClient = await TestServerFixture.CreateAnonymousClientAsync();

        var tempFile = Path.Combine(Path.GetTempPath(), $"lwt_ticket_test_{Guid.NewGuid():N}.txt");
        await File.WriteAllTextAsync(tempFile, "resource-ticket-content");
        var normalizedPath = tempFile.Replace('\\', '/');

        try
        {
            // 1. 签发单次资源票据
            var issueReq = new IssueTicketRequest(
                ResourcePath: "/api/Files/Download",
                ScopeKey: normalizedPath,
                Mode: "single",
                TtlSeconds: 60);
            var issueResp = await adminClient.PostAsync(
                "/api/Auth/Ticket",
                TestServerFixture.Json(JsonSerializer.Serialize(issueReq, AppJsonSerializerContext.Default.IssueTicketRequest)));
            Assert.Equal(HttpStatusCode.OK, issueResp.StatusCode);
            using var issueDoc = JsonDocument.Parse(await issueResp.Content.ReadAsStringAsync());
            var ticket = issueDoc.RootElement.GetProperty("ticket").GetString()!;
            Assert.StartsWith("tkt_", ticket);

            // 2. 携带错误路径 scopeKey 使用该票据 -> 401
            var wrongScopeResp = await anonClient.GetAsync($"/api/Files/Download?path=%2Fetc%2Fhosts&ticket={ticket}");
            Assert.Equal(HttpStatusCode.Unauthorized, wrongScopeResp.StatusCode);

            // 3. 携带精确匹配路径首次使用该票据 -> 200
            var firstResp = await anonClient.GetAsync($"/api/Files/Download?path={Uri.EscapeDataString(normalizedPath)}&ticket={ticket}");
            Assert.Equal(HttpStatusCode.OK, firstResp.StatusCode);
            Assert.Equal("resource-ticket-content", await firstResp.Content.ReadAsStringAsync());

            // 4. 重放同一单次票据 -> 必须 401
            var replayResp = await anonClient.GetAsync($"/api/Files/Download?path={Uri.EscapeDataString(normalizedPath)}&ticket={ticket}");
            Assert.Equal(HttpStatusCode.Unauthorized, replayResp.StatusCode);

            // 5. 携带旧式 ?token=<jwt> 访问下载端点 -> 必须 401
            var jwt = adminClient.DefaultRequestHeaders.Authorization!.Parameter!;
            var legacyQueryResp = await anonClient.GetAsync($"/api/Files/Download?path={Uri.EscapeDataString(normalizedPath)}&token={Uri.EscapeDataString(jwt)}");
            Assert.Equal(HttpStatusCode.Unauthorized, legacyQueryResp.StatusCode);
        }
        finally
        {
            try { File.Delete(tempFile); } catch { }
        }
    }

    [Fact]
    public async Task Auth_ChangeCredential_EnforcesMin12Chars()
    {
        var adminClient = await TestServerFixture.CreateAdminClientAsync();
        var resp = await adminClient.PostAsync(
            "/api/Auth/ChangeCredential",
            TestServerFixture.Json($$"""{"currentPassword":"{{AdminPassword}}","newPassword":"short123"}"""));
        Assert.Equal(HttpStatusCode.BadRequest, resp.StatusCode);
        var body = await resp.Content.ReadAsStringAsync();
        Assert.Contains("12", body);
    }

    [Fact]
    public void PluginOutboundHeaderPolicy_NeverInjectsSecretOnAnonymousOrPublicPath()
    {
        Assert.Null(PluginOutboundHeaderPolicy.ResolveInternalSecretForIngress("none", "secret-123"));
        Assert.Null(PluginOutboundHeaderPolicy.ResolveInternalSecretForIngress("NONE", "secret-123"));
        Assert.Equal("secret-123", PluginOutboundHeaderPolicy.ResolveInternalSecretForIngress("platform_session", "secret-123"));

        Assert.Null(PluginOutboundHeaderPolicy.ResolveInternalSecretForGateway("Anonymous", "secret-123"));
        Assert.Null(PluginOutboundHeaderPolicy.ResolveInternalSecretForGateway("PublicPath", "secret-123"));
        Assert.Equal("secret-123", PluginOutboundHeaderPolicy.ResolveInternalSecretForGateway("AdminSession", "secret-123"));
        Assert.Equal("secret-123", PluginOutboundHeaderPolicy.ResolveInternalSecretForGateway("ApiKey", "secret-123"));
    }
}
