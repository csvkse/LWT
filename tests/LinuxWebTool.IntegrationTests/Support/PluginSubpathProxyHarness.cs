using System.Net;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.WebHost.Features.Plugins.Gateway;
using LinuxWebTool.WebHost.Features.Plugins.Ingress;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.IntegrationTests.Support;

/// <summary>
/// 端到端验收宿主：在真实 Kestrel 回环端口上仅装配生产数据面组件
/// （<see cref="PluginIngressMiddleware"/> → <see cref="PluginSubpathForwarder"/> → YARP → 上游），
/// 并以固定快照替换 <see cref="IIngressRoutingTable"/>，使 <c>probe</c> / <c>dead</c> 两个虚拟插件指向测试上游。
/// 不接触共享 <see cref="TestServerFixture"/>，因此不会改变其他测试类的行为。
/// </summary>
public sealed class PluginSubpathProxyHarness : IAsyncDisposable
{
    private readonly WebApplication _app;

    private PluginSubpathProxyHarness(WebApplication app, int port)
    {
        _app = app;
        Port = port;
        BaseUrl = $"http://127.0.0.1:{port}";
        Client = new HttpClient(new HttpClientHandler
        {
            AllowAutoRedirect = false,
            UseCookies = false,
            UseProxy = false,
        })
        {
            BaseAddress = new Uri(BaseUrl),
        };
    }

    /// <summary>宿主监听端口。</summary>
    public int Port { get; }

    /// <summary>宿主 HTTP 基地址。</summary>
    public string BaseUrl { get; }

    /// <summary>不自动跟随重定向、不保留 Cookie 的测试客户端，便于断言原始 3xx 与 Set-Cookie。</summary>
    public HttpClient Client { get; }

    /// <summary>
    /// 启动测试宿主。
    /// </summary>
    /// <param name="upstreamPort">假上游端口，供 <c>probe</c> 插件使用。</param>
    /// <param name="deadPort">已释放且无人监听的端口，供 <c>dead</c> 插件触发连接失败。</param>
    /// <param name="gatePort">
    /// 一次性引导令牌型上游端口；提供时额外注册 <c>gate</c> 插件，其路由声明 <c>entry</c> 引导，
    /// 且控制面端口与数据面同端口（假上游自身提供 <c>/entry</c>）。
    /// </param>
    /// <param name="controlPort">
    /// 控制面（Bridge）端口；提供时额外注册启用 <c>controlPlane</c> 的 <c>cp</c> 插件，
    /// 其数据面路由指向 <paramref name="webPort"/>。
    /// </param>
    /// <param name="webPort"><c>cp</c> 插件的数据面（工作台）端口，通常同为一个假上游。</param>
    /// <param name="securedPort">提供时额外注册 <c>secured</c> 插件，路由声明 <c>auth: platform_session</c>。</param>
    public static async Task<PluginSubpathProxyHarness> StartAsync(
        int upstreamPort,
        int deadPort,
        int? gatePort = null,
        int? controlPort = null,
        int? webPort = null,
        int? securedPort = null)
    {
        var builder = WebApplication.CreateBuilder(new WebApplicationOptions
        {
            ApplicationName = typeof(PluginSubpathProxyHarness).Assembly.GetName().Name,
            ContentRootPath = AppContext.BaseDirectory,
            EnvironmentName = "Testing",
        });

        // 测试输出目录包含生产 appsettings.json（Urls=0.0.0.0:5270），必须清空以免误绑生产端口或抢占测试端口。
        builder.WebHost.UseSetting(WebHostDefaults.ServerUrlsKey, string.Empty);
        builder.WebHost.ConfigureKestrel(options => options.Listen(IPAddress.Loopback, 0));
        builder.Logging.ClearProviders();

        builder.Services.AddHttpForwarder();
        builder.Services.AddHttpClient();
        builder.Services.AddSingleton<IDuplexStreamForwarder, DuplexStreamForwarder>();
        builder.Services.AddSingleton<PluginSubpathForwarder>();
        builder.Services.AddSingleton<PluginEntryBootstrapper>();
        builder.Services.AddSingleton<IIngressRoutingTable>(new StaticIngressRoutingTable(
            BuildRoutes(upstreamPort, deadPort, gatePort, controlPort, webPort, securedPort)));

        var app = builder.Build();
        app.UseWebSockets();

        // 测试宿主不装配生产的 JWT 管线；用显式测试头模拟 UseAuthentication() 的验签结果。
        // 生产中间件只信任 IsAuthenticated，因此这里注入的 Principal 才是「已验签」的唯一等价物。
        app.Use((context, next) =>
        {
            if (string.Equals(context.Request.Headers["X-Test-Authenticated"], "true", StringComparison.Ordinal))
            {
                context.User = new System.Security.Claims.ClaimsPrincipal(
                    new System.Security.Claims.ClaimsIdentity(
                        [new System.Security.Claims.Claim("sub", "test-admin")], "TestScheme"));
            }

            return next(context);
        });

        app.UseMiddleware<PluginIngressMiddleware>();
        app.Run(context =>
        {
            context.Response.StatusCode = StatusCodes.Status404NotFound;
            return context.Response.WriteAsync("no plugin ingress matched");
        });

        try
        {
            await app.StartAsync();
        }
        catch
        {
            await app.DisposeAsync();
            throw;
        }

        var port = GetBoundPort(app);
        return new PluginSubpathProxyHarness(app, port);
    }

    private static int GetBoundPort(WebApplication app)
    {
        var address = app.Urls.FirstOrDefault()
            ?? throw new InvalidOperationException("测试宿主启动后未报告监听地址");
        return new Uri(address).Port;
    }

    private static List<ActiveIngressRoute> BuildRoutes(
        int upstreamPort,
        int deadPort,
        int? gatePort,
        int? controlPort,
        int? webPort,
        int? securedPort)
    {
        var routes = new List<ActiveIngressRoute>
        {
            Route("probe", "Probe", upstreamPort),
            Route("dead", "Dead", deadPort),
            // http_reverse_proxy 必须与 subpath_proxy 一样经 YARP 转发并注入内部密钥。
            Route("legacy", "Legacy", upstreamPort, mode: "http_reverse_proxy"),
            // preserve 策略：Host / Origin 原样透传，用于对照 loopback 的改写行为。
            Route("origin-preserve", "OriginPreserve", upstreamPort, upstreamHost: "preserve"),
        };

        if (gatePort is { } port)
        {
            routes.Add(Route("gate", "Gate", port, entry: new IngressEntryConfig
            {
                Enabled = true,
                BootstrapPath = "/entry",
                TimeoutMs = 2000
            }));
        }

        if (controlPort is { } control && webPort is { } web)
        {
            // 控制面与数据面同插件：/_control/* 走 Bridge（controlPort），其余走工作台（{port:web}）。
            routes.Add(ControlPlaneRoute("cp", control, web));
        }

        if (securedPort is { } secured)
        {
            routes.Add(Route("secured", "Secured", secured, auth: "platform_session"));
        }

        return routes;
    }

    private static ActiveIngressRoute ControlPlaneRoute(string id, int controlPort, int webPort)
    {
        var manifest = new PluginManifest
        {
            Id = id,
            Name = id,
            Ingress = new PluginIngressConfig
            {
                Enabled = true,
                ControlPlane = new IngressControlPlaneConfig
                {
                    Enabled = true,
                    Prefix = "/_control",
                    StripControlPrefix = true,
                    Auth = "platform_session",
                },
                Routes =
                [
                    new PluginIngressRoute
                    {
                        Name = id + "-web",
                        Match = new IngressMatchConfig { Path = "/", PathType = "Prefix" },
                        Target = new IngressTargetConfig { Destination = "127.0.0.1:{port:web}" },
                        Transport = new IngressTransportConfig { Mode = "subpath_proxy" },
                        Security = new IngressSecurityConfig { Auth = "platform_session" },
                    },
                ],
            },
        };

        var plugin = new PluginInstanceDto
        {
            Manifest = manifest,
            State = PluginState.Running,
            AllocatedPort = controlPort,
            AllocatedExtraPorts = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase) { ["web"] = webPort },
            InternalSecret = "test-internal-secret",
        };

        return new ActiveIngressRoute(plugin, manifest.Ingress!.Routes[0], $"/plugins/{id}", IsExact: false);
    }

    private static ActiveIngressRoute Route(
        string id,
        string name,
        int port,
        IngressEntryConfig? entry = null,
        string auth = "none",
        string mode = "subpath_proxy",
        string? upstreamHost = null)
    {
        var manifest = new PluginManifest
        {
            Id = id,
            Name = name,
            Ingress = new PluginIngressConfig
            {
                Enabled = true,
                Routes =
                [
                    new PluginIngressRoute
                    {
                        Name = id,
                        Match = new IngressMatchConfig { Path = "/", PathType = "Prefix" },
                        // 说明：StripPrefix / BufferPolicy 不是 subpath_proxy 路径的消费字段——
                        // 剥前缀由 PluginSubpathProxyTransformer 无条件完成，缓冲由转发器的
                        // ForwarderRequestConfig.AllowResponseBuffering=false 固定关闭。此处保留仅为贴近真实清单形状。
                        Target = new IngressTargetConfig
                        {
                            Destination = "127.0.0.1:{port}",
                            StripPrefix = true,
                            UpstreamHost = upstreamHost ?? "loopback",
                        },
                        Transport = new IngressTransportConfig { Mode = mode, BufferPolicy = "unbuffered" },
                        Rewrite = new IngressRewriteConfig { CookiePath = true, Location = true },
                        Security = new IngressSecurityConfig { Auth = auth },
                        Entry = entry ?? new IngressEntryConfig(),
                    },
                ],
            },
        };

        var plugin = new PluginInstanceDto
        {
            Manifest = manifest,
            State = PluginState.Running,
            AllocatedPort = port,
            InternalSecret = "test-internal-secret",
        };

        return new ActiveIngressRoute(plugin, manifest.Ingress!.Routes[0], $"/plugins/{id}", IsExact: false);
    }

    /// <inheritdoc />
    public async ValueTask DisposeAsync()
    {
        Client.Dispose();
        await _app.DisposeAsync();
    }

    /// <summary>固定路由快照替身：生产同步服务与插件状态机在本测试宿主中不参与。</summary>
    private sealed class StaticIngressRoutingTable(IReadOnlyList<ActiveIngressRoute> routes) : IIngressRoutingTable
    {
        public IReadOnlyList<ActiveIngressRoute> GetActiveRoutes() => routes;

        public Task RefreshAsync(CancellationToken ct = default) => Task.CompletedTask;
    }
}
