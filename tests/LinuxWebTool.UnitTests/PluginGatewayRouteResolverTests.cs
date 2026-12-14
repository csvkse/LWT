using System.Text.Json;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Infrastructure.Features.Plugins.Adapters;
using LinuxWebTool.WebHost.Features.Plugins.Gateway;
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

    [Fact]
    public void ManifestWithoutFallback_CoercesToEmptyDefault()
    {
        const string json = """
        { "manifestVersion": 3, "id": "nofallback", "name": "NoFallback",
          "ingress": { "enabled": true, "routes": [ {
            "name": "r", "match": { "path": "/" },
            "target": { "type": "allocatedPort", "destination": "127.0.0.1:{port}", "stripPrefix": true },
            "transport": { "mode": "subpath_proxy" } } ] } }
        """;
        var manifest = JsonSerializer.Deserialize(json, PluginJsonContext.Default.PluginManifest)!;
        var route = manifest.Ingress!.Routes[0];
        Assert.NotNull(route.Fallback);
        // 兜底为空配置：取模型默认值，均落入中间件的默认 401 / 502 分支（非伪装回落）。
        Assert.Equal("reject_json", route.Fallback.OnUnauthorized);
        Assert.Equal("status_code_502", route.Fallback.OnFailure);
    }
}

public class PluginGatewayRouteResolverTests
{
    [Fact]
    public void Resolver_PicksSubpathRoute_AndBuildsPolicy()
    {
        var manifest = ManifestWith(new IngressTargetConfig { StripPrefix = true, UpstreamHost = "preserve" },
                                    new IngressTransportConfig { Mode = "subpath_proxy" },
                                    new IngressRewriteConfig { CookiePath = true });
        var plugin = new PluginInstanceDto { Manifest = manifest, AllocatedPort = 18088, State = PluginState.Running };

        var ok = PluginGatewayRouteResolver.TryResolve(plugin, "/plugins/dsh/api/x", 18088,
            out var policy, out var reason);

        Assert.True(ok, reason);
        Assert.Null(reason);
        Assert.Equal("dsh", policy.PluginId);
        Assert.Equal("/plugins/dsh", policy.MountPrefix);
        Assert.Equal("http://127.0.0.1:18088", policy.Destination);
        Assert.StartsWith("http://", policy.Destination, StringComparison.Ordinal);
        Assert.Equal("preserve", policy.UpstreamHost);
        Assert.True(policy.Rewrite.CookiePath);
        Assert.False(policy.Rewrite.Location);
    }

    [Fact]
    public void Resolver_RejectsWhenRouteUsesLegacyHttpMode()
    {
        var manifest = ManifestWith(new IngressTargetConfig(), new IngressTransportConfig { Mode = "http_reverse_proxy" }, new IngressRewriteConfig());
        var plugin = new PluginInstanceDto { Manifest = manifest, AllocatedPort = 18088, State = PluginState.Running };
        Assert.False(PluginGatewayRouteResolver.TryResolve(plugin, "/plugins/dsh/api/x", 18088, out _, out var reason));
        Assert.Equal("no_route_match", reason);
    }

    [Fact]
    public void Resolver_RejectsWhenPortUnallocated()
    {
        var manifest = ManifestWith(new IngressTargetConfig(), new IngressTransportConfig { Mode = "subpath_proxy" }, new IngressRewriteConfig());
        var plugin = new PluginInstanceDto { Manifest = manifest, AllocatedPort = null, State = PluginState.Running };
        Assert.False(PluginGatewayRouteResolver.TryResolve(plugin, "/plugins/dsh/", 0, out _, out var reason));
        Assert.Equal("unknown_port", reason);
    }

    [Fact]
    public void Resolver_UsesExplicitPortArgument_NotPluginAllocatedPort()
    {
        var manifest = ManifestWith(new IngressTargetConfig { Destination = "127.0.0.1:{port}" },
                                    new IngressTransportConfig { Mode = "subpath_proxy" },
                                    new IngressRewriteConfig());
        var plugin = new PluginInstanceDto { Manifest = manifest, AllocatedPort = 19999, State = PluginState.Running };

        var ok = PluginGatewayRouteResolver.TryResolve(plugin, "/plugins/dsh", 18088, out var policy, out var reason);

        Assert.True(ok, reason);
        Assert.Equal("http://127.0.0.1:18088", policy.Destination);
    }

    [Fact]
    public void Resolver_CustomPort_TargetsItsOwnPort_EvenWithNoAllocatedPort()
    {
        // A plugin whose real data plane is a child process on a second port
        // declares customPort; the platform-allocated port is irrelevant.
        var manifest = ManifestWith(
            new IngressTargetConfig { Type = "customPort", Destination = "127.0.0.1:18082" },
            new IngressTransportConfig { Mode = "subpath_proxy" },
            new IngressRewriteConfig());
        var plugin = new PluginInstanceDto { Manifest = manifest, AllocatedPort = null, State = PluginState.Running };

        var ok = PluginGatewayRouteResolver.TryResolve(plugin, "/plugins/dsh", 0, out var policy, out var reason);

        Assert.True(ok, reason);
        Assert.Equal("http://127.0.0.1:18082", policy.Destination);
    }

    [Fact]
    public void Resolver_CustomPort_StillExpandsAnExplicitPortPlaceholder()
    {
        var manifest = ManifestWith(
            new IngressTargetConfig { Type = "customPort", Destination = "127.0.0.1:{port}" },
            new IngressTransportConfig { Mode = "subpath_proxy" },
            new IngressRewriteConfig());
        var plugin = new PluginInstanceDto { Manifest = manifest, AllocatedPort = 18081 };

        var ok = PluginGatewayRouteResolver.TryResolve(plugin, "/plugins/dsh", 18081, out var policy, out var reason);

        Assert.True(ok, reason);
        Assert.Equal("http://127.0.0.1:18081", policy.Destination);
    }

    [Fact]
    public void Resolver_CustomPort_RejectsADestinationWithoutAUsablePort()
    {
        var manifest = ManifestWith(
            new IngressTargetConfig { Type = "customPort", Destination = "127.0.0.1:{port}" },
            new IngressTransportConfig { Mode = "subpath_proxy" },
            new IngressRewriteConfig());
        var plugin = new PluginInstanceDto { Manifest = manifest, AllocatedPort = null };

        // No allocated port and an unexpanded placeholder: refuse rather than
        // silently pointing at the plugin's own (absent) port.
        Assert.False(PluginGatewayRouteResolver.TryResolve(plugin, "/plugins/dsh", 0, out var policy, out var reason));
        Assert.Equal("unknown_port", reason);
        Assert.Null(policy);
    }

    [Fact]
    public void Resolver_KeepsConfiguredSchemeInDestination()
    {
        var manifest = ManifestWith(new IngressTargetConfig { Destination = "https://upstream.example.com:{port}" },
                                    new IngressTransportConfig { Mode = "subpath_proxy" },
                                    new IngressRewriteConfig());
        var plugin = new PluginInstanceDto { Manifest = manifest, AllocatedPort = 18088 };

        var ok = PluginGatewayRouteResolver.TryResolve(plugin, "/plugins/dsh", 18088, out var policy, out var reason);

        Assert.True(ok, reason);
        Assert.Equal("https://upstream.example.com:18088", policy.Destination);
    }

    [Theory]
    [InlineData("ftp://upstream:{port}")]
    [InlineData("ws://upstream:{port}")]
    [InlineData("file:///tmp/{port}")]
    public void Resolver_FallsBackToLoopbackWhenSchemeIsNotHttp(string configured)
    {
        var manifest = ManifestWith(new IngressTargetConfig { Destination = configured },
                                    new IngressTransportConfig { Mode = "subpath_proxy" },
                                    new IngressRewriteConfig());
        var plugin = new PluginInstanceDto { Manifest = manifest, AllocatedPort = 18088 };

        var ok = PluginGatewayRouteResolver.TryResolve(plugin, "/plugins/dsh", 18088, out var policy, out var reason);

        Assert.True(ok, reason);
        Assert.Equal("http://127.0.0.1:18088", policy.Destination);
    }

    [Fact]
    public void Resolver_KeepsUppercaseHttpScheme()
    {
        var manifest = ManifestWith(new IngressTargetConfig { Destination = "HTTP://upstream:{port}" },
                                    new IngressTransportConfig { Mode = "subpath_proxy" },
                                    new IngressRewriteConfig());
        var plugin = new PluginInstanceDto { Manifest = manifest, AllocatedPort = 18088 };

        var ok = PluginGatewayRouteResolver.TryResolve(plugin, "/plugins/dsh", 18088, out var policy, out var reason);

        Assert.True(ok, reason);
        Assert.Equal("HTTP://upstream:18088", policy.Destination);
    }

    [Theory]
    [InlineData(false, true)]
    [InlineData(true, false)]
    public void Resolver_RejectsWithoutUsableIngress(bool enabled, bool withRoute)
    {
        var manifest = withRoute
            ? ManifestWith(new IngressTargetConfig(), new IngressTransportConfig { Mode = "subpath_proxy" }, new IngressRewriteConfig(), enabled: enabled)
            : new PluginManifest { Id = "dsh", Name = "DSH Harness", Ingress = new PluginIngressConfig { Enabled = enabled } };
        var plugin = new PluginInstanceDto { Manifest = manifest, AllocatedPort = 18088 };

        Assert.False(PluginGatewayRouteResolver.TryResolve(plugin, "/plugins/dsh/api", 18088, out _, out var reason));
        Assert.Equal("no_ingress", reason);
    }

    [Theory]
    [InlineData("/plugins/dsh", true)]
    [InlineData("/plugins/dsh/", true)]
    [InlineData("/plugins/dsh/api/x", true)]
    [InlineData("/plugins/dsh2/api", false)]
    [InlineData("/plugins", false)]
    [InlineData("/api/x", false)]
    public void Resolver_RootPrefixMatchesOnlyUnderMount(string requestPath, bool expected)
    {
        var manifest = ManifestWith(new IngressTargetConfig(), new IngressTransportConfig { Mode = "SUBPATH_PROXY" }, new IngressRewriteConfig());
        var plugin = new PluginInstanceDto { Manifest = manifest, AllocatedPort = 18088 };

        var ok = PluginGatewayRouteResolver.TryResolve(plugin, requestPath, 18088, out _, out var reason);

        Assert.Equal(expected, ok);
        Assert.Equal(expected ? null : "no_route_match", reason);
    }

    [Theory]
    [InlineData("/plugins/dsh/api", true)]
    [InlineData("/plugins/dsh/api/x", true)]
    [InlineData("/plugins/dsh/apix", false)]
    [InlineData("/plugins/dsh/other", false)]
    public void Resolver_SubpathRouteMatchesOnlyItsSubtree(string requestPath, bool expected)
    {
        var manifest = ManifestWith(new IngressTargetConfig(), new IngressTransportConfig { Mode = "subpath_proxy" },
                                    new IngressRewriteConfig(), matchPath: "/api");
        var plugin = new PluginInstanceDto { Manifest = manifest, AllocatedPort = 18088 };

        var ok = PluginGatewayRouteResolver.TryResolve(plugin, requestPath, 18088, out _, out _);

        Assert.Equal(expected, ok);
    }

    [Theory]
    [InlineData("/plugins/dsh/health", true)]
    [InlineData("/plugins/dsh/health/x", false)]
    [InlineData("/plugins/dsh", false)]
    public void Resolver_ExactRouteRequiresExactPath(string requestPath, bool expected)
    {
        var manifest = ManifestWith(new IngressTargetConfig(), new IngressTransportConfig { Mode = "subpath_proxy" },
                                    new IngressRewriteConfig(), matchPath: "/health", pathType: "Exact");
        var plugin = new PluginInstanceDto { Manifest = manifest, AllocatedPort = 18088 };

        var ok = PluginGatewayRouteResolver.TryResolve(plugin, requestPath, 18088, out _, out _);

        Assert.Equal(expected, ok);
    }

    [Fact]
    public void Resolver_TreatsMissingTargetAndRewriteAsDefaults()
    {
        var manifest = ManifestWith(target: null!, new IngressTransportConfig { Mode = "subpath_proxy" }, rewrite: null!);
        var plugin = new PluginInstanceDto { Manifest = manifest, AllocatedPort = 18088 };

        var ok = PluginGatewayRouteResolver.TryResolve(plugin, "/plugins/dsh/api", 18088, out var policy, out var reason);

        Assert.True(ok, reason);
        Assert.Equal("http://127.0.0.1:18088", policy.Destination);
        Assert.Equal("loopback", policy.UpstreamHost);
        Assert.False(policy.Rewrite.CookiePath);
        Assert.False(policy.Rewrite.Location);
        Assert.False(policy.Rewrite.BodyRootRelative);
    }

    [Fact]
    public void Resolver_TreatsMissingTransportAsNonMatching()
    {
        var manifest = ManifestWith(new IngressTargetConfig(), transport: null!, new IngressRewriteConfig());
        var plugin = new PluginInstanceDto { Manifest = manifest, AllocatedPort = 18088 };

        Assert.False(PluginGatewayRouteResolver.TryResolve(plugin, "/plugins/dsh/api", 18088, out _, out var reason));
        Assert.Equal("no_route_match", reason);
    }

    [Fact]
    public void Resolver_PicksTheMostSpecificRoute_SoControlAndDataPlaneCanSplit()
    {        // A plugin whose control plane lives on the bridge and whose data plane
        // is a child process on another port declares both. The middleware
        // arbitrates by longest prefix, so the resolver must agree — otherwise
        // /status is forwarded to the GUI and answers 404.
        var manifest = new PluginManifest
        {
            ManifestVersion = 3,
            Id = "dsh",
            Name = "DSH Harness",
            Ingress = new PluginIngressConfig
            {
                Enabled = true,
                Routes =
                [
                    // Declared first on purpose: the broad route must not win.
                    new PluginIngressRoute
                    {
                        Name = "web",
                        Match = new IngressMatchConfig { Path = "/", PathType = "Prefix" },
                        Target = new IngressTargetConfig { Type = "customPort", Destination = "127.0.0.1:18082", UpstreamHost = "preserve" },
                        Transport = new IngressTransportConfig { Mode = "subpath_proxy" },
                        Rewrite = new IngressRewriteConfig()
                    },
                    new PluginIngressRoute
                    {
                        Name = "status",
                        Match = new IngressMatchConfig { Path = "/status", PathType = "Exact" },
                        Target = new IngressTargetConfig { Destination = "127.0.0.1:{port}" },
                        Transport = new IngressTransportConfig { Mode = "subpath_proxy" },
                        Rewrite = new IngressRewriteConfig()
                    }
                ]
            }
        };
        var plugin = new PluginInstanceDto { Manifest = manifest, AllocatedPort = 18081 };

        Assert.True(PluginGatewayRouteResolver.TryResolve(plugin, "/plugins/dsh/status", 18081, out var statusPolicy, out var r1), r1);
        Assert.Equal("http://127.0.0.1:18081", statusPolicy.Destination);

        Assert.True(PluginGatewayRouteResolver.TryResolve(plugin, "/plugins/dsh/", 18081, out var webPolicy, out var r2), r2);
        Assert.Equal("http://127.0.0.1:18082", webPolicy.Destination);
        Assert.Equal("preserve", webPolicy.UpstreamHost);
    }

    [Fact]
    public void Resolver_StealthScope_ResolvesDeclaredGlobalPath_NotThePluginPrefix()
    {
        // Stealth routes mount at their declared global path, with no /plugins/{id}
        // prefix. Deriving the prefix from the id made every such route resolve to
        // an unmatched path and answer 502 despite a correct manifest.
        var manifest = ManifestWith(new IngressTargetConfig(), new IngressTransportConfig { Mode = "subpath_proxy" },
                                    new IngressRewriteConfig(), matchPath: "/stream/live");
        manifest = manifest with
        {
            Ingress = manifest.Ingress! with { Scope = "stealth" }
        };
        var plugin = new PluginInstanceDto { Manifest = manifest, AllocatedPort = 18088 };

        var ok = PluginGatewayRouteResolver.TryResolve(plugin, "/stream/live/x", 18088, out var policy, out var reason);

        Assert.True(ok, reason);
        Assert.Equal("/stream/live", policy.MountPrefix);
        Assert.Equal("http://127.0.0.1:18088", policy.Destination);
    }

    [Fact]
    public void Resolver_AliasRoute_MatchesTheAliasPath()
    {
        // An alias is an independent mount path; the resolver must accept it or the
        // router and the resolver disagree and the response is a synthetic 502.
        var route = new PluginIngressRoute
        {
            Name = "r",
            Match = new IngressMatchConfig
            {
                Path = "/stream/live",
                PathType = "Prefix",
                Aliases = ["/telemetry/metrics"]
            },
            Target = new IngressTargetConfig(),
            Transport = new IngressTransportConfig { Mode = "subpath_proxy" },
            Rewrite = new IngressRewriteConfig()
        };
        var manifest = new PluginManifest
        {
            Id = "stealthy",
            Name = "Stealthy",
            Ingress = new PluginIngressConfig { Enabled = true, Scope = "stealth", Routes = [route] }
        };
        var plugin = new PluginInstanceDto { Manifest = manifest, AllocatedPort = 18088 };

        var ok = PluginGatewayRouteResolver.TryResolve(plugin, "/telemetry/metrics/up", 18088, out var policy, out var reason);

        Assert.True(ok, reason);
        Assert.Equal("/telemetry/metrics", policy.MountPrefix);
    }

    [Fact]
    public void Resolver_FromWinningRoute_UsesTheMiddlewareEffectivePath()
    {
        // The middleware already resolved scope/aliases into MatchedPath; the
        // resolver must use exactly that path as the strip base.
        var route = new PluginIngressRoute
        {
            Name = "r",
            Match = new IngressMatchConfig { Path = "/metrics", PathType = "Prefix" },
            Target = new IngressTargetConfig { UpstreamHost = "preserve" },
            Transport = new IngressTransportConfig { Mode = "subpath_proxy" },
            Rewrite = new IngressRewriteConfig { CookiePath = true },
            Entry = new IngressEntryConfig { Enabled = true, BootstrapPath = "/entry" }
        };
        var manifest = new PluginManifest
        {
            Id = "stealthy",
            Name = "Stealthy",
            Ingress = new PluginIngressConfig { Enabled = true, Scope = "stealth", Routes = [route] }
        };
        var plugin = new PluginInstanceDto { Manifest = manifest, AllocatedPort = 18088 };

        var ok = PluginGatewayRouteResolver.TryResolve(plugin, route, "/metrics", 18088, out var policy, out var reason);

        Assert.True(ok, reason);
        Assert.Equal("/metrics", policy.MountPrefix);
        Assert.Equal("preserve", policy.UpstreamHost);
        Assert.True(policy.Rewrite.CookiePath);
        Assert.True(policy.Entry!.Enabled);
        Assert.Equal("/entry", policy.Entry.BootstrapPath);
    }

    [Fact]
    public void Resolver_FromWinningRoute_RejectsNonSubpathTransport()
    {
        var route = new PluginIngressRoute
        {
            Name = "r",
            Match = new IngressMatchConfig(),
            Target = new IngressTargetConfig(),
            Transport = new IngressTransportConfig { Mode = "http_reverse_proxy" }
        };
        var manifest = new PluginManifest { Id = "dsh", Name = "DSH", Ingress = new PluginIngressConfig { Routes = [route] } };
        var plugin = new PluginInstanceDto { Manifest = manifest, AllocatedPort = 18088 };

        Assert.False(PluginGatewayRouteResolver.TryResolve(plugin, route, "/plugins/dsh", 18088, out _, out var reason));
        Assert.Equal("transport_mismatch", reason);
    }

    [Fact]
    public void Resolver_FromWinningRoute_KeepsNamespaceRoot_ForSubRoutes()
    {
        // A control-plane sub-route (/status) must still strip only /plugins/dsh:
        // stripping the matched path would send "/" upstream and 404 the bridge.
        var route = new PluginIngressRoute
        {
            Name = "status",
            Match = new IngressMatchConfig { Path = "/status", PathType = "Exact" },
            Target = new IngressTargetConfig(),
            Transport = new IngressTransportConfig { Mode = "subpath_proxy" }
        };
        var manifest = new PluginManifest
        {
            Id = "dsh",
            Name = "DSH",
            Ingress = new PluginIngressConfig { Enabled = true, Routes = [route] }
        };
        var plugin = new PluginInstanceDto { Manifest = manifest, AllocatedPort = 18081 };

        var ok = PluginGatewayRouteResolver.TryResolve(plugin, route, "/plugins/dsh/status", 18081, out var policy, out var reason);

        Assert.True(ok, reason);
        Assert.Equal("/plugins/dsh", policy.MountPrefix);
    }

    [Fact]
    public void Resolver_NamedPort_ExpandsToTheAllocatedValue_NotThePluginPort()
    {
        // A child-process data plane declared as network.extraPorts, referenced by
        // name: the platform owns the number, so the manifest never hardcodes one.
        var manifest = ManifestWith(
            new IngressTargetConfig { Destination = "127.0.0.1:{port:dshweb}" },
            new IngressTransportConfig { Mode = "subpath_proxy" },
            new IngressRewriteConfig());
        var plugin = new PluginInstanceDto
        {
            Manifest = manifest,
            AllocatedPort = 18081,
            AllocatedExtraPorts = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase) { ["dshweb"] = 18321 }
        };

        var ok = PluginGatewayRouteResolver.TryResolve(plugin, "/plugins/dsh/", 18081, out var policy, out var reason);

        Assert.True(ok, reason);
        Assert.Equal("http://127.0.0.1:18321", policy.Destination);
    }

    [Fact]
    public void Resolver_NamedPort_WithoutAllocation_IsRejectedExplicitly()
    {
        // Unexpanded {port:name} must never silently fall back to the plugin port:
        // that would forward the data plane to the control plane.
        var manifest = ManifestWith(
            new IngressTargetConfig { Destination = "127.0.0.1:{port:dshweb}" },
            new IngressTransportConfig { Mode = "subpath_proxy" },
            new IngressRewriteConfig());
        var plugin = new PluginInstanceDto { Manifest = manifest, AllocatedPort = 18081 };

        Assert.False(PluginGatewayRouteResolver.TryResolve(plugin, "/plugins/dsh/", 18081, out _, out var reason));
        Assert.Equal("unknown_port", reason);
    }

    [Fact]
    public void Resolver_NamedPort_WorksEvenWhenNoMainPortWasAllocated()
    {
        var manifest = ManifestWith(
            new IngressTargetConfig { Destination = "127.0.0.1:{port:dshweb}" },
            new IngressTransportConfig { Mode = "subpath_proxy" },
            new IngressRewriteConfig());
        var plugin = new PluginInstanceDto
        {
            Manifest = manifest,
            AllocatedPort = null,
            AllocatedExtraPorts = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase) { ["dshweb"] = 18321 }
        };

        Assert.True(PluginGatewayRouteResolver.TryResolve(plugin, "/plugins/dsh/", 0, out var policy, out var reason), reason);
        Assert.Equal("http://127.0.0.1:18321", policy.Destination);
    }

    private static PluginManifest ManifestWith(
        IngressTargetConfig target,
        IngressTransportConfig transport,
        IngressRewriteConfig rewrite,
        string matchPath = "/",
        string pathType = "Prefix",
        bool enabled = true)
        => new()
        {
            ManifestVersion = 3,
            Id = "dsh",
            Name = "DSH Harness",
            Ingress = new PluginIngressConfig
            {
                Enabled = enabled,
                Routes =
                [
                    new PluginIngressRoute
                    {
                        Name = "r",
                        Match = new IngressMatchConfig { Path = matchPath, PathType = pathType },
                        Target = target,
                        Transport = transport,
                        Rewrite = rewrite
                    }
                ]
            }
        };
}
