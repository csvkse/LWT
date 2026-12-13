using System.Text.Json;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Infrastructure.Features.Plugins.Adapters;
using Xunit;

namespace LinuxWebTool.UnitTests;

public class PluginIngressContractDefaultsTests
{
    [Fact]
    public void LegacyManifest_KeepsLoopbackHost_AndAllRewritesOff()
    {
        const string json = """
        { "manifestVersion": 3, "id": "legacy", "name": "Legacy",
          "ingress": { "enabled": true, "routes": [ {
            "name": "r", "match": { "path": "/" },
            "target": { "type": "allocatedPort", "destination": "127.0.0.1:{port}", "stripPrefix": true },
            "transport": { "mode": "http_reverse_proxy" } } ] } }
        """;
        var manifest = JsonSerializer.Deserialize(json, PluginJsonContext.Default.PluginManifest)!;
        var route = manifest.Ingress!.Routes[0];
        Assert.Equal("loopback", route.Target.UpstreamHost);
        Assert.False(route.Rewrite.CookiePath);
        Assert.False(route.Rewrite.Location);
        Assert.False(route.Rewrite.BodyRootRelative);
    }

    [Fact]
    public void SubpathProxyManifest_ParsesPreserveAndCookieRewrite()
    {
        const string json = """
        { "manifestVersion": 3, "id": "modern", "name": "Modern",
          "ingress": { "enabled": true, "routes": [ {
            "name": "r", "match": { "path": "/" },
            "target": { "type": "allocatedPort", "destination": "127.0.0.1:{port}", "stripPrefix": true, "upstreamHost": "preserve" },
            "transport": { "mode": "subpath_proxy" },
            "rewrite": { "cookiePath": true, "location": true } } ] } }
        """;
        var manifest = JsonSerializer.Deserialize(json, PluginJsonContext.Default.PluginManifest)!;
        var route = manifest.Ingress!.Routes[0];
        Assert.Equal("subpath_proxy", route.Transport.Mode);
        Assert.Equal("preserve", route.Target.UpstreamHost);
        Assert.True(route.Rewrite.CookiePath);
        Assert.True(route.Rewrite.Location);
        Assert.False(route.Rewrite.BodyRootRelative);
    }
}
