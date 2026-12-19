using System.Security.Claims;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.WebHost.Features.Plugins.Ingress;
using Microsoft.AspNetCore.Http;
using Xunit;

namespace LinuxWebTool.UnitTests;

public class IngressAuthStrategyTests
{
    private static PluginInstanceDto MakePlugin(string? internalSecret = "internal-sec-123") => new()
    {
        Manifest = new PluginManifest
        {
            Id = "test-plugin",
            Name = "Test Plugin"
        },
        InternalSecret = internalSecret
    };

    private static DefaultHttpContext MakeContext(Action<HttpRequest>? configure = null)
    {
        var ctx = new DefaultHttpContext();
        configure?.Invoke(ctx.Request);
        return ctx;
    }

    [Fact]
    public void BearerTokenStrategy_AcceptsValidBearerAndRejectsMalformedOrWrong()
    {
        var security = new IngressSecurityConfig { Auth = "bearer_token" };
        var plugin = MakePlugin("tok-secret-xyz");

        var okCtx = MakeContext(req => req.Headers.Authorization = "Bearer tok-secret-xyz");
        var (ok, okReason) = IngressAuthStrategyRegistry.Default.Evaluate(okCtx, plugin, security);
        Assert.True(ok);
        Assert.Null(okReason);

        var lowerSchemeCtx = MakeContext(req => req.Headers.Authorization = "bearer tok-secret-xyz");
        Assert.True(IngressAuthStrategyRegistry.Default.Evaluate(lowerSchemeCtx, plugin, security).IsAllowed);

        var rawCtx = MakeContext(req => req.Headers.Authorization = "tok-secret-xyz");
        Assert.False(IngressAuthStrategyRegistry.Default.Evaluate(rawCtx, plugin, security).IsAllowed);

        var wrongCtx = MakeContext(req => req.Headers.Authorization = "Bearer wrong");
        Assert.False(IngressAuthStrategyRegistry.Default.Evaluate(wrongCtx, plugin, security).IsAllowed);

        var missingCtx = MakeContext();
        Assert.False(IngressAuthStrategyRegistry.Default.Evaluate(missingCtx, plugin, security).IsAllowed);
    }

    [Fact]
    public void SecretTokenStrategy_SupportsHeaderPrefixAndAllowBearerAuth()
    {
        var plugin = MakePlugin("my-internal");

        // Classic X-LWT-Token still works
        var classic = new IngressSecurityConfig { Auth = "secret_token" };
        var classicCtx = MakeContext(req => req.Headers["X-LWT-Token"] = "my-internal");
        Assert.True(IngressAuthStrategyRegistry.Default.Evaluate(classicCtx, plugin, classic).IsAllowed);

        // AllowBearerAuth enables Authorization: Bearer without breaking X-LWT-Token
        var withBearer = new IngressSecurityConfig { Auth = "secret_token", AllowBearerAuth = true };
        var bearerCtx = MakeContext(req => req.Headers.Authorization = "Bearer my-internal");
        Assert.True(IngressAuthStrategyRegistry.Default.Evaluate(bearerCtx, plugin, withBearer).IsAllowed);

        // TokenHeader="Authorization" automatically strips Bearer prefix
        var authHeader = new IngressSecurityConfig { Auth = "secret_token", TokenHeader = "Authorization" };
        Assert.True(IngressAuthStrategyRegistry.Default.Evaluate(bearerCtx, plugin, authHeader).IsAllowed);

        // Custom TokenPrefix enforced on custom header
        var prefixed = new IngressSecurityConfig { Auth = "secret_token", TokenHeader = "X-Api-Auth", TokenPrefix = "Token " };
        var okPrefixed = MakeContext(req => req.Headers["X-Api-Auth"] = "Token my-internal");
        var badPrefixed = MakeContext(req => req.Headers["X-Api-Auth"] = "my-internal");
        Assert.True(IngressAuthStrategyRegistry.Default.Evaluate(okPrefixed, plugin, prefixed).IsAllowed);
        Assert.False(IngressAuthStrategyRegistry.Default.Evaluate(badPrefixed, plugin, prefixed).IsAllowed);
    }

    [Fact]
    public void SecretTokenStrategy_SupportsQueryAndWebSocketSubprotocol()
    {
        var plugin = MakePlugin("ws-sec-99");
        var security = new IngressSecurityConfig { Auth = "secret_token", SecretValue = "explicit-sec" };

        var queryCtx = MakeContext(req => req.QueryString = new QueryString("?token=explicit-sec"));
        Assert.True(IngressAuthStrategyRegistry.Default.Evaluate(queryCtx, plugin, security).IsAllowed);

        var wsCtx = MakeContext(req => req.Headers["Sec-WebSocket-Protocol"] = "chat.v1, lwt-token.ws-sec-99");
        Assert.True(IngressAuthStrategyRegistry.Default.Evaluate(wsCtx, plugin, security).IsAllowed);
    }

    [Fact]
    public void AnonymousPlatformSessionAndCustomStrategy_WorkAsExpected()
    {
        var plugin = MakePlugin();

        var anonCtx = MakeContext();
        Assert.True(IngressAuthStrategyRegistry.Default.Evaluate(anonCtx, plugin, new IngressSecurityConfig { Auth = "none" }).IsAllowed);

        var unauthCtx = MakeContext();
        Assert.False(IngressAuthStrategyRegistry.Default.Evaluate(unauthCtx, plugin, new IngressSecurityConfig { Auth = "platform_session" }).IsAllowed);

        var authCtx = MakeContext();
        authCtx.User = new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.Name, "admin")], "TestAuth"));
        Assert.True(IngressAuthStrategyRegistry.Default.Evaluate(authCtx, plugin, new IngressSecurityConfig { Auth = "platform_session" }).IsAllowed);

        var customRegistry = new IngressAuthStrategyRegistry([new TestHeaderStrategy()], new InheritAuthStrategy());
        var okCustom = MakeContext(req => req.Headers["X-Custom-Ok"] = "1");
        Assert.True(customRegistry.Evaluate(okCustom, plugin, new IngressSecurityConfig { Auth = "custom_mode" }).IsAllowed);
        Assert.False(customRegistry.Evaluate(MakeContext(), plugin, new IngressSecurityConfig { Auth = "unknown" }).IsAllowed);
    }

    private sealed class TestHeaderStrategy : IIngressAuthStrategy
    {
        public bool CanHandle(string authMode) => authMode == "custom_mode";
        public (bool IsAllowed, string? Reason) Evaluate(HttpContext context, PluginInstanceDto plugin, IngressSecurityConfig security)
            => context.Request.Headers.ContainsKey("X-Custom-Ok") ? (true, null) : (false, "missing X-Custom-Ok");
    }
}
