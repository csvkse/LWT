using System.Net;
using System.Reflection;
using System.Text;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Services.Contracts;
using LinuxWebTool.Infrastructure.Features.Services.Adapters.Docker;
using LinuxWebTool.Infrastructure.Features.Services.Adapters.Host;
using LinuxWebTool.WebHost.Features.Services.Routes;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace LinuxWebTool.UnitTests;

public sealed class ServicesP1ImageScanTests
{
    private sealed class StubHttpHandler : HttpMessageHandler
    {
        public List<(string Method, string PathAndQuery)> Requests { get; } = new();
        public Func<HttpRequestMessage, string, HttpResponseMessage> Responder { get; set; } =
            (_, _) => new HttpResponseMessage(HttpStatusCode.NotFound);

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var path = request.RequestUri?.PathAndQuery ?? "";
            Requests.Add((request.Method.Method, path));
            return Task.FromResult(Responder(request, path));
        }
    }

    private static HttpResponseMessage Json(string json, HttpStatusCode code = HttpStatusCode.OK)
        => new(code) { Content = new StringContent(json, Encoding.UTF8, "application/json") };

    private static DockerEngineAdapter CreateAdapter(StubHttpHandler handler)
        => new(null!, null!, NullLogger<DockerEngineAdapter>.Instance, handler, () => []);

    private static string ContainersJson() => JsonSerializer.Serialize(new object[]
    {
        new { Id = "c1", Names = new[] { "/web" }, Image = "nginx:latest", ImageID = "sha256:local-nginx", State = "running", Status = "Up 1h" },
        new { Id = "c2", Names = new[] { "/cache" }, Image = "redis:7", ImageID = "sha256:local-redis", State = "running", Status = "Up 1h" },
        new { Id = "c3", Names = new[] { "/local" }, Image = "local-build:dev", ImageID = "sha256:local-build", State = "running", Status = "Up 1h" },
        new { Id = "c4", Names = new[] { "/broken" }, Image = "ghcr.io/org/app:1", ImageID = "sha256:local-app", State = "running", Status = "Up 1h" }
    });

    [Fact]
    public async Task CheckImageUpdates_Classifies_All_Four_Statuses_And_Isolates_Failures()
    {
        var handler = new StubHttpHandler();
        handler.Responder = (req, rawPath) =>
        {
            var method = req.Method.Method;
            var path = Uri.UnescapeDataString(req.RequestUri!.AbsolutePath);
            if (method == "GET" && path == "/containers/json")
            {
                return Json(ContainersJson());
            }
            if (method == "GET" && path == "/images/nginx:latest/json")
            {
                return Json("{\"RepoDigests\":[\"nginx@sha256:old-digest\"]}");
            }
            if (method == "GET" && path == "/distribution/nginx:latest/json")
            {
                return Json("{\"Descriptor\":{\"digest\":\"sha256:new-digest\"}}");
            }
            if (method == "GET" && path == "/images/redis:7/json")
            {
                return Json("{\"RepoDigests\":[\"redis@sha256:same-digest\"]}");
            }
            if (method == "GET" && path == "/distribution/redis:7/json")
            {
                return Json("{\"Descriptor\":{\"digest\":\"sha256:same-digest\"}}");
            }
            if (method == "GET" && path == "/images/local-build:dev/json")
            {
                return Json("{\"RepoDigests\":[]}");
            }
            if (method == "GET" && path == "/images/ghcr.io/org/app:1/json")
            {
                return Json("{\"RepoDigests\":[\"ghcr.io/org/app@sha256:local-app\"]}");
            }
            if (method == "GET" && path == "/distribution/ghcr.io/org/app:1/json")
            {
                return Json("{\"message\":\"unauthorized\"}", HttpStatusCode.Unauthorized);
            }
            return new HttpResponseMessage(HttpStatusCode.NotFound);
        };
        var adapter = CreateAdapter(handler);

        var items = await adapter.CheckImageUpdatesAsync();

        Assert.Equal(4, items.Count);

        var nginx = items.Single(i => i.ContainerId == "c1");
        Assert.Equal(DockerImageUpdateStatus.UpdateAvailable, nginx.Status);
        Assert.Equal("sha256:old-digest", nginx.LocalDigest);
        Assert.Equal("sha256:new-digest", nginx.RemoteDigest);
        Assert.Equal("web", nginx.ContainerName);

        var redis = items.Single(i => i.ContainerId == "c2");
        Assert.Equal(DockerImageUpdateStatus.UpToDate, redis.Status);

        var local = items.Single(i => i.ContainerId == "c3");
        Assert.Equal(DockerImageUpdateStatus.LocalOnly, local.Status);
        Assert.DoesNotContain(handler.Requests, r => r.PathAndQuery.Contains("/distribution/local-build", StringComparison.Ordinal));

        var failed = items.Single(i => i.ContainerId == "c4");
        Assert.Equal(DockerImageUpdateStatus.CheckFailed, failed.Status);
        Assert.Contains("401", failed.Message);
    }

    [Fact]
    public async Task CheckImageUpdates_SingleContainer_Filter_Only_Checks_That_Container()
    {
        var handler = new StubHttpHandler();
        handler.Responder = (req, _) =>
        {
            var path = Uri.UnescapeDataString(req.RequestUri!.AbsolutePath);
            if (req.Method.Method == "GET" && path == "/containers/json") return Json(ContainersJson());
            if (path == "/images/redis:7/json") return Json("{\"RepoDigests\":[\"redis@sha256:same-digest\"]}");
            if (path == "/distribution/redis:7/json") return Json("{\"Descriptor\":{\"digest\":\"sha256:same-digest\"}}");
            return new HttpResponseMessage(HttpStatusCode.NotFound);
        };
        var adapter = CreateAdapter(handler);

        var items = await adapter.CheckImageUpdatesAsync("c2");

        var item = Assert.Single(items);
        Assert.Equal("c2", item.ContainerId);
        Assert.Equal(DockerImageUpdateStatus.UpToDate, item.Status);
    }

    [Fact]
    public void CompareDigests_And_RemoteDigest_Parsing_Handle_Edge_Cases()
    {
        Assert.Equal(DockerImageUpdateStatus.LocalOnly, DockerEngineAdapter.CompareDigests(null, "sha256:x", hasLocalDigest: false));
        Assert.Equal(DockerImageUpdateStatus.LocalOnly, DockerEngineAdapter.CompareDigests("", "sha256:x", hasLocalDigest: true));
        Assert.Equal(DockerImageUpdateStatus.CheckFailed, DockerEngineAdapter.CompareDigests("sha256:x", "", hasLocalDigest: true));
        Assert.Equal(DockerImageUpdateStatus.UpToDate, DockerEngineAdapter.CompareDigests("sha256:X", "sha256:x", hasLocalDigest: true));
        Assert.Equal(DockerImageUpdateStatus.UpdateAvailable, DockerEngineAdapter.CompareDigests("sha256:x", "sha256:y", hasLocalDigest: true));

        Assert.Equal("sha256:abc", DockerEngineAdapter.ParseRemoteDigest("{\"Descriptor\":{\"digest\":\"sha256:abc\"}}"));
        Assert.Null(DockerEngineAdapter.ParseRemoteDigest("{\"Descriptor\":{}}"));
        Assert.Null(DockerEngineAdapter.ParseRemoteDigest("not-json"));

        var digests = DockerEngineAdapter.ParseRepoDigests("{\"RepoDigests\":[\"repo/name@sha256:111\",\"other@sha256:222\"]}");
        Assert.Equal(2, digests.Count);
        Assert.Equal("sha256:111", DockerEngineAdapter.ExtractLocalDigest(digests, "registry:5000/repo/name:latest"));
        Assert.Equal("sha256:111", DockerEngineAdapter.ExtractLocalDigest(digests, "unknown:tag"));
    }
}

public sealed class ServicesP1HostOpsTests
{
    [Theory]
    [InlineData("web-01", true)]
    [InlineData("node.example.com", true)]
    [InlineData("A1-b2", true)]
    [InlineData("", false)]
    [InlineData("-bad", false)]
    [InlineData("bad-", false)]
    [InlineData("bad_host", false)]
    [InlineData("a..b", false)]
    [InlineData("bad host", false)]
    [InlineData("192.168.1.1", true)]
    public void IsValidHostname_Follows_Rfc1123(string hostname, bool expected)
    {
        Assert.Equal(expected, HostOpsAdapter.IsValidHostname(hostname));
    }

    [Fact]
    public void IsValidHostname_Rejects_Overlength_Labels_And_Total()
    {
        Assert.False(HostOpsAdapter.IsValidHostname(new string('a', 64)));
        Assert.False(HostOpsAdapter.IsValidHostname(string.Join('.', Enumerable.Repeat(new string('a', 63), 5))));
        Assert.True(HostOpsAdapter.IsValidHostname(new string('a', 63)));
        Assert.True(HostOpsAdapter.IsValidHostname(string.Join('.', Enumerable.Repeat(new string('a', 63), 3))));
    }

    [Fact]
    public void ProcessSignal_Blacklist_Blocks_Pid1_Self_And_Kernel_Threads()
    {
        var pid1 = HostOpsAdapter.CheckProcessSignalAllowed(1, 4242);
        Assert.False(pid1.Allowed);
        Assert.Contains("PID <= 1", pid1.Reason);

        var self = HostOpsAdapter.CheckProcessSignalAllowed(4242, 4242);
        Assert.False(self.Allowed);
        Assert.Contains("自身", self.Reason);

        var kernel = HostOpsAdapter.CheckProcessSignalAllowed(2, 4242, isKernelThread: true);
        Assert.False(kernel.Allowed);
        Assert.Contains("内核线程", kernel.Reason);

        var ok = HostOpsAdapter.CheckProcessSignalAllowed(1234, 4242);
        Assert.True(ok.Allowed);
        Assert.Equal("", ok.Reason);

        Assert.Equal("SIGTERM", HostOpsAdapter.NormalizeSignal("term"));
        Assert.Equal("SIGKILL", HostOpsAdapter.NormalizeSignal("SIGKILL"));
        Assert.Equal("SIGHUP", HostOpsAdapter.NormalizeSignal("hup"));
        Assert.Null(HostOpsAdapter.NormalizeSignal("SIGSTOP"));
        Assert.False(HostOpsAdapter.IsAllowedSignal("SIGUSR1"));
    }

    [Fact]
    public void SwapDisable_Guard_Requires_MemAvailable_Over_SwapUsed_Times_1_2()
    {
        Assert.False(HostOpsAdapter.CanDisableSwap(1200, 1000));
        Assert.False(HostOpsAdapter.CanDisableSwap(1100, 1000));
        Assert.True(HostOpsAdapter.CanDisableSwap(1201, 1000));
        Assert.True(HostOpsAdapter.CanDisableSwap(0, 0));
        Assert.False(HostOpsAdapter.CanDisableSwap(0, 1));
        Assert.False(HostOpsAdapter.CanDisableSwap(1024L * 1024 * 1024, 1024L * 1024 * 1024));
        Assert.True(HostOpsAdapter.CanDisableSwap(2L * 1024 * 1024 * 1024, 1024L * 1024 * 1024));
    }

    [Fact]
    public void Swapfile_Validation_Rejects_Unsafe_Paths_And_Sizes()
    {
        Assert.True(HostOpsAdapter.TryValidateSwapfileRequest(
            new SwapfileRequest { Action = "create", Path = "/swapfile", SizeMb = 1024 },
            out var action, out var path, out var error));
        Assert.Equal("create", action);
        Assert.Equal("/swapfile", path);
        Assert.Equal("", error);

        Assert.True(HostOpsAdapter.TryValidateSwapfileRequest(
            new SwapfileRequest { Action = "off", Path = "/swapfile" },
            out var offAction, out _, out _));
        Assert.Equal("disable", offAction);

        Assert.False(HostOpsAdapter.TryValidateSwapfileRequest(
            new SwapfileRequest { Action = "create", Path = "/etc/passwd", SizeMb = 1024 }, out _, out _, out _));
        Assert.False(HostOpsAdapter.TryValidateSwapfileRequest(
            new SwapfileRequest { Action = "create", Path = "/swapfile; rm -rf /", SizeMb = 1024 }, out _, out _, out _));
        Assert.False(HostOpsAdapter.TryValidateSwapfileRequest(
            new SwapfileRequest { Action = "create", Path = "/swapfile", SizeMb = 8 }, out _, out _, out _));
        Assert.False(HostOpsAdapter.TryValidateSwapfileRequest(
            new SwapfileRequest { Action = "drop", Path = "/swapfile" }, out _, out _, out _));
    }

    [Fact]
    public void Sysctl_Whitelist_Validates_Keys_And_Ranges()
    {
        var valid = new Dictionary<string, string> { ["vm.swappiness"] = "60", ["net.ipv4.ip_forward"] = "1" };
        Assert.True(HostOpsAdapter.TryValidateSysctlValues(valid, out var normalized, out var error));
        Assert.Equal("60", normalized["vm.swappiness"]);
        Assert.Equal("", error);

        Assert.False(HostOpsAdapter.TryValidateSysctlValues(
            new Dictionary<string, string> { ["kernel.core_pattern"] = "x" }, out _, out var keyError));
        Assert.Contains("白名单", keyError);

        Assert.False(HostOpsAdapter.TryValidateSysctlValues(
            new Dictionary<string, string> { ["vm.swappiness"] = "101" }, out _, out var rangeError));
        Assert.Contains("整数", rangeError);
    }

    [Fact]
    public void ProxyConfig_Masks_Password_And_Embedded_Credentials()
    {
        const string secret = "super-secret-password-999";
        var state = new ProxyConfigState
        {
            Enabled = true,
            HttpProxy = "http://user:embedded-secret@127.0.0.1:7890",
            HttpsProxy = "http://127.0.0.1:7890",
            NoProxy = "localhost,127.0.0.1",
            Username = "proxyuser",
            Password = secret,
            ApplySystem = true,
            ApplyDocker = true,
            ApplyApt = false
        };

        var response = HostOpsAdapter.BuildProxyConfigResponse(state, true, true, false);

        Assert.True(response.HasPassword);
        Assert.Equal(HostOpsAdapter.ProxyPasswordMask, response.PasswordMask);
        Assert.Equal("http://******@127.0.0.1:7890", response.HttpProxy);
        Assert.Equal("http://127.0.0.1:7890", response.HttpsProxy);

        var serialized = JsonSerializer.Serialize(response);
        Assert.DoesNotContain(secret, serialized);
        Assert.DoesNotContain("embedded-secret", serialized);
        foreach (var prop in typeof(ProxyConfigResponse).GetProperties(BindingFlags.Public | BindingFlags.Instance))
        {
            var value = prop.GetValue(response)?.ToString() ?? "";
            Assert.DoesNotContain(secret, value);
            Assert.DoesNotContain("embedded-secret", value);
        }
        Assert.Equal("http://******@host:8080", HostOpsAdapter.MaskProxyValue("http://user:pass@host:8080"));
        Assert.Equal("http://host:8080/path@x", HostOpsAdapter.MaskProxyValue("http://host:8080/path@x"));
    }

    [Fact]
    public void ProxyConfig_Validation_Rejects_Header_And_Command_Injection()
    {
        Assert.True(HostOpsAdapter.TryValidateProxyUpdate(new ProxyConfigUpdateRequest
        {
            Enabled = true,
            HttpProxy = "http://127.0.0.1:7890",
            HttpsProxy = "http://127.0.0.1:7890",
            NoProxy = "localhost,127.0.0.1,.local"
        }, out _, out _, out _, out var okError));
        Assert.Equal("", okError);

        Assert.False(HostOpsAdapter.TryValidateProxyUpdate(new ProxyConfigUpdateRequest
        {
            Enabled = true,
            HttpProxy = "http://127.0.0.1:7890\nHost: evil"
        }, out _, out _, out _, out _));

        Assert.False(HostOpsAdapter.TryValidateProxyUpdate(new ProxyConfigUpdateRequest
        {
            Enabled = true,
            HttpProxy = "http://127.0.0.1:7890'; rm -rf /"
        }, out _, out _, out _, out _));

        Assert.False(HostOpsAdapter.TryValidateProxyUpdate(new ProxyConfigUpdateRequest
        {
            Enabled = true,
            HttpProxy = "ftp://127.0.0.1:21"
        }, out _, out _, out _, out _));

        Assert.False(HostOpsAdapter.TryValidateProxyUpdate(new ProxyConfigUpdateRequest
        {
            Enabled = true,
            HttpProxy = "",
            HttpsProxy = ""
        }, out _, out _, out _, out _));
    }
}

public sealed class ServicesP1RiskPrepareTests
{
    private static JsonElement Params(string json)
    {
        using var doc = JsonDocument.Parse(json);
        return doc.RootElement.Clone();
    }

    [Fact]
    public void RiskProfile_Maps_New_P1_Actions()
    {
        var sysctl = ServicesController.ResolveRiskProfile("host.sysctl", "sysctl");
        Assert.Equal(HighRiskLevel.L2, sysctl.Risk);
        Assert.Null(sysctl.TypedTarget);
        Assert.NotEmpty(sysctl.Preview);

        var signal = ServicesController.ResolveRiskProfile("process.signal", "4321");
        Assert.Equal(HighRiskLevel.L2, signal.Risk);
        Assert.Null(signal.TypedTarget);

        var kill = ServicesController.ResolveRiskProfile("process.signal", "4321", Params("{\"signal\":\"SIGKILL\"}"));
        Assert.Equal(HighRiskLevel.L3, kill.Risk);
        Assert.Equal("4321", kill.TypedTarget);
        Assert.NotEmpty(kill.Preview);

        var killAlias = ServicesController.ResolveRiskProfile("process.kill", "4321");
        Assert.Equal(HighRiskLevel.L3, killAlias.Risk);
        Assert.Equal("4321", killAlias.TypedTarget);

        var drop = ServicesController.ResolveRiskProfile("memory.drop_caches", "drop_caches");
        Assert.Equal(HighRiskLevel.L2, drop.Risk);
        Assert.Null(drop.TypedTarget);

        var swap = ServicesController.ResolveRiskProfile("memory.swapfile", "/swapfile");
        Assert.Equal(HighRiskLevel.L3, swap.Risk);
        Assert.Equal("/swapfile", swap.TypedTarget);
        Assert.Contains("1.2", swap.Preview);

        var proxy = ServicesController.ResolveRiskProfile("proxy.update", "proxy");
        Assert.Equal(HighRiskLevel.L2, proxy.Risk);
        Assert.Null(proxy.TypedTarget);
        Assert.Contains("代理", proxy.Preview);
    }

    [Fact]
    public void RiskProfile_Keeps_Existing_Docker_Actions_Unchanged()
    {
        var recreate = ServicesController.ResolveRiskProfile("docker.recreate", "app");
        Assert.Equal(HighRiskLevel.L2, recreate.Risk);
        Assert.Null(recreate.TypedTarget);

        var remove = ServicesController.ResolveRiskProfile("docker.remove", "app");
        Assert.Equal(HighRiskLevel.L3, remove.Risk);
        Assert.Equal("app", remove.TypedTarget);
    }

    [Fact]
    public void Scanner_Schedule_Defaults_To_0330_And_Rejects_Invalid_Time()
    {
        var schedule = new DockerImageScanSchedule();
        Assert.Equal("03:30", schedule.DailyTime);
        Assert.True(schedule.Enabled);

        Assert.True(LinuxWebTool.Application.Features.Services.DockerImageUpdateScannerService.TryNormalizeDailyTime("3:30", out _) == false);
        Assert.True(LinuxWebTool.Application.Features.Services.DockerImageUpdateScannerService.TryNormalizeDailyTime("03:30", out var normalized));
        Assert.Equal("03:30", normalized);
        Assert.False(LinuxWebTool.Application.Features.Services.DockerImageUpdateScannerService.TryNormalizeDailyTime("24:00", out _));

        var localNow = new DateTimeOffset(2026, 12, 17, 3, 29, 0, TimeSpan.FromHours(8));
        var next = LinuxWebTool.Application.Features.Services.DockerImageUpdateScannerService.ComputeNextScheduledAt(localNow, "03:30");
        Assert.Equal(new DateTimeOffset(2026, 12, 17, 3, 30, 0, TimeSpan.FromHours(8)), next);
        var after = LinuxWebTool.Application.Features.Services.DockerImageUpdateScannerService.ComputeNextScheduledAt(localNow.AddMinutes(5), "03:30");
        Assert.Equal(new DateTimeOffset(2026, 12, 18, 3, 30, 0, TimeSpan.FromHours(8)), after);
    }
}
