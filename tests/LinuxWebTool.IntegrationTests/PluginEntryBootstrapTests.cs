using System.Net;
using LinuxWebTool.IntegrationTests.Support;
using Xunit;

namespace LinuxWebTool.IntegrationTests;

/// <summary>
/// 入口引导（Entry Bootstrap）端到端验收：上游用一次性令牌保护首页，裸访问挂载根
/// 必须 401；平台观察到该 401 后向插件控制面索取带令牌的入口 URL，并以 303 重定向
/// 浏览器，令牌交换后上游自己跳回干净地址。
/// </summary>
public sealed class PluginEntryBootstrapTests : IClassFixture<PluginEntryBootstrapTests.Fixture>
{
    private static readonly TimeSpan NetworkTimeout = TimeSpan.FromSeconds(15);
    private readonly Fixture _fixture;

    public PluginEntryBootstrapTests(Fixture fixture) => _fixture = fixture;

    [Fact]
    public async Task BareMountRoot_IsRedirectedToTheTokenEntry()
    {
        using var timeout = new CancellationTokenSource(NetworkTimeout);
        using var res = await _fixture.Harness.Client.GetAsync("/plugins/gate/", timeout.Token);

        Assert.Equal(HttpStatusCode.SeeOther, res.StatusCode);
        Assert.Equal("/plugins/gate/?token=bootstrap-token", res.Headers.Location?.OriginalString);
        Assert.Equal("no-store", res.Headers.CacheControl?.ToString());
    }

    [Fact]
    public async Task EntryUrl_WithToken_IsForwardedAndExchangesForACookie()
    {
        using var timeout = new CancellationTokenSource(NetworkTimeout);
        using var res = await _fixture.Harness.Client.GetAsync("/plugins/gate/?token=bootstrap-token", timeout.Token);

        // 上游自己完成令牌交换：303 到 ./（裸相对地址原样保留，浏览器以已挂载目录为基址
        // 解析为 /plugins/gate/），并下发可被平台改写 Path 的会话 Cookie。
        Assert.Equal(HttpStatusCode.SeeOther, res.StatusCode);
        Assert.Equal("./", res.Headers.Location?.OriginalString);
        var cookie = Assert.Single(res.Headers.GetValues("Set-Cookie"));
        Assert.Contains("Path=/plugins/gate/", cookie);
    }

    [Fact]
    public async Task RequestThatAlreadyCarriesToken_IsNeverBootstrappedAgain()
    {
        // 防环：若平台对带 token 的请求再引导一次，浏览器会被钉在同一条 URL 上跳转。
        using var timeout = new CancellationTokenSource(NetworkTimeout);
        using var res = await _fixture.Harness.Client.GetAsync("/plugins/gate/?token=stale", timeout.Token);

        // 上游拒绝 stale 令牌 → 401 原样透出，平台不得私自改写成 303。
        Assert.Equal(HttpStatusCode.Unauthorized, res.StatusCode);
        Assert.False(res.Headers.Contains("Location"));
    }

    [Fact]
    public async Task NonRootPath_IsNeverBootstrapped()
    {
        // 非挂载根的 401 是真实接口鉴权结果，不允许被改写成跳转。
        using var timeout = new CancellationTokenSource(NetworkTimeout);
        using var res = await _fixture.Harness.Client.GetAsync("/plugins/gate/api/thing", timeout.Token);

        Assert.Equal(HttpStatusCode.Unauthorized, res.StatusCode);
    }

    /// <summary>共享夹具：普通假上游 + 引导型假上游 + 一个装配了入口引导的测试宿主。</summary>
    public sealed class Fixture : IAsyncLifetime
    {
        private FakeSubpathUpstream? _upstream;
        private FakeSubpathUpstream? _gate;
        private PluginSubpathProxyHarness? _harness;

        public PluginSubpathProxyHarness Harness =>
            _harness ?? throw new InvalidOperationException("夹具尚未初始化");

        public async Task InitializeAsync()
        {
            _upstream = await FakeSubpathUpstream.StartAsync();
            _gate = await FakeSubpathUpstream.StartBootstrapGateAsync();
            var deadPort = FakeSubpathUpstream.ReserveFreePort(_upstream.Port);
            _harness = await PluginSubpathProxyHarness.StartAsync(_upstream.Port, deadPort, _gate.Port);
        }

        public async Task DisposeAsync()
        {
            if (_harness is not null)
            {
                await _harness.DisposeAsync();
            }

            if (_gate is not null)
            {
                await _gate.DisposeAsync();
            }

            if (_upstream is not null)
            {
                await _upstream.DisposeAsync();
            }
        }
    }
}
