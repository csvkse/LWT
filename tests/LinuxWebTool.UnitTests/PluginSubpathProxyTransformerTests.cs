using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.WebHost.Features.Plugins.Gateway;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Xunit;

namespace LinuxWebTool.UnitTests;

public class PluginSubpathProxyTransformerTests
{
    [Theory]
    [InlineData("/plugins/dsh/api/x", "/plugins/dsh", "/api/x")]
    [InlineData("/plugins/dsh/", "/plugins/dsh", "/")]
    [InlineData("/plugins/dsh", "/plugins/dsh", "/")]
    [InlineData("/plugins/dsh/api/x", "/plugins/dsh/", "/api/x")]
    public void StripPrefix_RemovesMount(string path, string mount, string expected)
        => Assert.Equal(expected, PluginSubpathProxyTransformer.StripPrefix(path, mount));

    [Fact]
    public void StripPrefix_DoesNotStripSiblingPrefix()
        => Assert.Equal("/plugins/dsh2/api",
            PluginSubpathProxyTransformer.StripPrefix("/plugins/dsh2/api", "/plugins/dsh"));

    [Theory]
    [InlineData("dsh-auth-abc=v1.xyz; Path=/; HttpOnly; SameSite=Strict", "/plugins/dsh/",
        "dsh-auth-abc=v1.xyz; Path=/plugins/dsh/; HttpOnly; SameSite=Strict")]
    [InlineData("a=b; path=/; Max-Age=2592000; Expires=Tue, 12 Jan 2027 10:19:35 GMT",
        "/plugins/dsh/",
        "a=b; path=/plugins/dsh/; Max-Age=2592000; Expires=Tue, 12 Jan 2027 10:19:35 GMT")]
    [InlineData("a=b; Path=/already/nested", "/plugins/dsh/", "a=b; Path=/already/nested")]
    [InlineData("a=b; HttpOnly", "/plugins/dsh/", "a=b; HttpOnly")]
    public void RewriteCookiePath_OnlyRewritesRootPath(string raw, string prefix, string expected)
        => Assert.Equal(expected, PluginSubpathProxyTransformer.RewriteCookiePath(raw, prefix));

    [Theory]
    [InlineData("/app", "/plugins/dsh/", "/plugins/dsh/app")]
    [InlineData("http://127.0.0.1:18088/app", "/plugins/dsh/", "/plugins/dsh/app")]
    [InlineData("//evil.example.com/app", "/plugins/dsh/", null)]
    [InlineData(null, "/plugins/dsh/", null)]
    // 裸相对地址原样保留：浏览器以当前（已挂载）目录为基址解析。
    // dsh 的启动令牌交换就返回 Location: ./ —— 删除它会让页面停在原处。
    [InlineData("./", "/plugins/dsh/", "./")]
    [InlineData(".", "/plugins/dsh/", ".")]
    [InlineData("next", "/plugins/dsh/", "next")]
    [InlineData("../up", "/plugins/dsh/", "../up")]
    // 已带挂载前缀的根相对地址保持幂等，不得重复拼接前缀。
    [InlineData("/plugins/paseo/web/", "/plugins/paseo/", "/plugins/paseo/web/")]
    [InlineData("/plugins/paseo", "/plugins/paseo/", "/plugins/paseo")]
    [InlineData("/plugins/paseo/", "/plugins/paseo/", "/plugins/paseo/")]
    [InlineData("/plugins/paseo?a=1", "/plugins/paseo/", "/plugins/paseo?a=1")]
    [InlineData("/plugins/paseo#hash", "/plugins/paseo/", "/plugins/paseo#hash")]
    // 相似前缀（缺完整路径段边界）仍需正常拼接。
    [InlineData("/plugins/paseo2/foo", "/plugins/paseo/", "/plugins/paseo/plugins/paseo2/foo")]
    [InlineData("/plugins/paseo2?a=1", "/plugins/paseo/", "/plugins/paseo/plugins/paseo2?a=1")]
    public void RewriteLocation_PrefixesOnlyLocal(string? loc, string prefix, string? expected)
        => Assert.Equal(expected, PluginSubpathProxyTransformer.RewriteLocation(loc, prefix));

    [Theory]
    [InlineData("http://127.0.0.1:18088/app", "/plugins/dsh/app")]
    [InlineData("http://evil.example.com/app", null)]
    public async Task TransformResponse_Location_RespectsDestinationAuthority(string location, string? expected)
    {
        var transformer = new PluginSubpathProxyTransformer(Policy("loopback"), internalSecret: null);
        var context = new DefaultHttpContext();

        using var proxyResponse = new HttpResponseMessage(System.Net.HttpStatusCode.Redirect);
        proxyResponse.Headers.TryAddWithoutValidation("Location", location);

        await transformer.TransformResponseAsync(context, proxyResponse, CancellationToken.None);

        Assert.Equal(expected, context.Response.Headers.Location);
    }

    [Fact]
    public async Task TransformRequest_StripsInternalHeaders_AndInjectsTrustedSecret()
    {
        var transformer = new PluginSubpathProxyTransformer(Policy("loopback"), "platform-secret");
        var context = new DefaultHttpContext();
        context.Request.Path = "/plugins/dsh/api/echo";
        context.Request.QueryString = new QueryString("?q=1");
        context.Request.Headers["X-LWT-Internal-Secret"] = "forged-by-client";
        context.Request.Headers["X-LWT-Plugin-Id"] = "spoofed";
        context.Request.Headers["Authorization"] = "Bearer user-token";

        using var proxyRequest = new HttpRequestMessage();
        await transformer.TransformRequestAsync(context, proxyRequest, "http://127.0.0.1:18088", CancellationToken.None);

        Assert.Equal("http://127.0.0.1:18088/api/echo?q=1", proxyRequest.RequestUri!.ToString());
        Assert.Equal("platform-secret", Assert.Single(proxyRequest.Headers.GetValues("X-LWT-Internal-Secret")));
        Assert.False(proxyRequest.Headers.Contains("X-LWT-Plugin-Id"));
        Assert.True(proxyRequest.Headers.Contains("Authorization"));
        Assert.Equal("127.0.0.1:18088", Assert.Single(proxyRequest.Headers.GetValues("Host")));
    }

    [Fact]
    public async Task TransformRequest_WithoutSecret_AddsNoInternalHeader_AndPreservesHost()
    {
        var transformer = new PluginSubpathProxyTransformer(Policy("preserve"), internalSecret: null);
        var context = new DefaultHttpContext();
        context.Request.Path = "/plugins/dsh/api/echo";
        context.Request.Headers["X-LWT-Internal-Secret"] = "forged-by-client";
        context.Request.Host = new HostString("lwt.example.com");

        using var proxyRequest = new HttpRequestMessage();
        await transformer.TransformRequestAsync(context, proxyRequest, "http://127.0.0.1:18088", CancellationToken.None);

        Assert.False(proxyRequest.Headers.Contains("X-LWT-Internal-Secret"));
        Assert.Equal("lwt.example.com", Assert.Single(proxyRequest.Headers.GetValues("Host")));
    }

    [Fact]
    public async Task TransformResponse_WhenResponseHasStarted_LeavesHeadersUntouched()
    {
        var transformer = new PluginSubpathProxyTransformer(Policy("loopback"), internalSecret: null);
        var context = new DefaultHttpContext();
        context.Features.Set<IHttpResponseFeature>(new StartedResponseFeature());

        using var proxyResponse = new HttpResponseMessage(System.Net.HttpStatusCode.Redirect);
        proxyResponse.Headers.TryAddWithoutValidation("Location", "/app");

        var proxied = await transformer.TransformResponseAsync(context, proxyResponse, CancellationToken.None);

        Assert.True(proxied);
        Assert.False(context.Response.Headers.ContainsKey("Location"));
    }

    [Fact]
    public async Task TransformResponse_RewritesCookieAndLocation()
    {
        var transformer = new PluginSubpathProxyTransformer(Policy("loopback"), internalSecret: null);
        var context = new DefaultHttpContext();

        using var proxyResponse = new HttpResponseMessage(System.Net.HttpStatusCode.Redirect);
        proxyResponse.Headers.TryAddWithoutValidation("Location", "/app");
        proxyResponse.Headers.TryAddWithoutValidation("Set-Cookie", "sid=v1; Path=/; HttpOnly");

        var proxied = await transformer.TransformResponseAsync(context, proxyResponse, CancellationToken.None);

        Assert.True(proxied);
        Assert.Equal("/plugins/dsh/app", context.Response.Headers.Location.ToString());
        Assert.Equal("sid=v1; Path=/plugins/dsh/; HttpOnly", context.Response.Headers.SetCookie.ToString());
    }

    private static PluginProxyPolicy Policy(string upstreamHost) => new(
        "dsh", "/plugins/dsh", "http://127.0.0.1:18088", upstreamHost,
        new IngressRewriteConfig { CookiePath = true, Location = true });

    private sealed class StartedResponseFeature : HttpResponseFeature
    {
        public override bool HasStarted => true;
    }
}
