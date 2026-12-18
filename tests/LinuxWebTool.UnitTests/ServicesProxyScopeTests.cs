using LinuxWebTool.Contracts.Features.Services.Contracts;
using LinuxWebTool.Infrastructure.Features.Services.Adapters.Host;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace LinuxWebTool.UnitTests;

public sealed class ServicesProxyScopeTests
{
    private sealed class NoopShellExecutor : IShellExecutor
    {
        public Task<ShellResult> ExecuteAsync(ShellRequest request, CancellationToken cancellationToken = default)
            => Task.FromResult(new ShellResult { Started = true, ExitCode = 0 });
    }

    private static HostOpsAdapter CreateAdapter(string dataDirectory)
        => new(new NoopShellExecutor(), NullLogger<HostOpsAdapter>.Instance, dataDirectory);

    private static string CreateTempDirectory()
    {
        var dir = Path.Combine(Path.GetTempPath(), "lwt-proxy-test-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        return dir;
    }

    [Fact]
    public void ProxyState_Host_And_Container_Files_Are_Isolated()
    {
        var dir = CreateTempDirectory();
        try
        {
            var adapter = CreateAdapter(dir);
            adapter.SaveProxyState(new ProxyConfigState
            {
                Enabled = true,
                HttpProxy = "http://127.0.0.1:7890",
                Username = "host-user",
                Password = "host-secret"
            }, ServiceTargetScope.Host);
            adapter.SaveProxyState(new ProxyConfigState
            {
                Enabled = true,
                HttpProxy = "http://127.0.0.1:8888",
                Username = "container-user",
                Password = "container-secret"
            }, ServiceTargetScope.Container);

            var host = adapter.LoadProxyState(ServiceTargetScope.Host);
            var container = adapter.LoadProxyState(ServiceTargetScope.Container);
            Assert.Equal("http://127.0.0.1:7890", host.HttpProxy);
            Assert.Equal("host-user", host.Username);
            Assert.Equal("host-secret", host.Password);
            Assert.Equal("http://127.0.0.1:8888", container.HttpProxy);
            Assert.Equal("container-user", container.Username);
            Assert.Equal("container-secret", container.Password);

            var hostFile = Path.Combine(dir, "proxy-config.conf");
            var containerFile = Path.Combine(dir, "proxy-config.container.conf");
            Assert.True(File.Exists(hostFile));
            Assert.True(File.Exists(containerFile));
            Assert.DoesNotContain("container-secret", File.ReadAllText(hostFile));
            Assert.DoesNotContain("host-secret", File.ReadAllText(containerFile));
        }
        finally
        {
            Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public void ContainerProxyState_MissingFile_Echoes_Environment_With_Masking()
    {
        const string maskedHttp = "http://******@127.0.0.1:7890";
        var env = new Dictionary<string, string?>
        {
            ["http_proxy"] = "http://user:top-secret@127.0.0.1:7890",
            ["HTTPS_PROXY"] = "http://127.0.0.1:8443",
            ["no_proxy"] = "localhost,127.0.0.1"
        };
        var state = HostOpsAdapter.LoadContainerProxyStateFromEnvironment(
            key => env.GetValueOrDefault(key));

        Assert.True(state.Enabled);
        Assert.Equal(maskedHttp, state.HttpProxy);
        Assert.Equal("http://127.0.0.1:8443", state.HttpsProxy);
        Assert.Equal("localhost,127.0.0.1", state.NoProxy);
        Assert.DoesNotContain("top-secret", state.HttpProxy);

        var empty = HostOpsAdapter.LoadContainerProxyStateFromEnvironment(_ => null);
        Assert.False(empty.Enabled);
        Assert.Equal("", empty.HttpProxy);
        Assert.Equal("", empty.HttpsProxy);
        Assert.Equal("", empty.NoProxy);
    }

    [Fact]
    public void ContainerProxyState_MissingFile_Loads_From_Process_Environment()
    {
        var dir = CreateTempDirectory();
        var oldHttp = Environment.GetEnvironmentVariable("HTTP_PROXY");
        var oldHttps = Environment.GetEnvironmentVariable("HTTPS_PROXY");
        var oldNoProxy = Environment.GetEnvironmentVariable("NO_PROXY");
        try
        {
            Environment.SetEnvironmentVariable("HTTP_PROXY", "http://user:env-secret@127.0.0.1:7890");
            Environment.SetEnvironmentVariable("HTTPS_PROXY", "");
            Environment.SetEnvironmentVariable("NO_PROXY", "localhost");

            var state = CreateAdapter(dir).LoadProxyState(ServiceTargetScope.Container);
            Assert.True(state.Enabled);
            Assert.Equal("http://******@127.0.0.1:7890", state.HttpProxy);
            Assert.Equal("localhost", state.NoProxy);
        }
        finally
        {
            Environment.SetEnvironmentVariable("HTTP_PROXY", oldHttp);
            Environment.SetEnvironmentVariable("HTTPS_PROXY", oldHttps);
            Environment.SetEnvironmentVariable("NO_PROXY", oldNoProxy);
            Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public void ContainerEnvironment_Preserves_NonProxy_Lines_And_Disabled_Removes_Proxy()
    {
        const string existing = "# keep comment\nPATH=/usr/local/bin:/usr/bin\nhttp_proxy=http://old:1\nLANG=C.UTF-8\nHTTPS_PROXY=http://old:2\nno_proxy=localhost\n";
        var enabled = new ProxyConfigState
        {
            Enabled = true,
            HttpProxy = "http://127.0.0.1:7890",
            HttpsProxy = "http://127.0.0.1:7891",
            NoProxy = "localhost,.internal"
        };

        var merged = HostOpsAdapter.BuildContainerEnvironmentContent(existing, enabled);
        Assert.Contains("# keep comment", merged);
        Assert.Contains("PATH=/usr/local/bin:/usr/bin", merged);
        Assert.Contains("LANG=C.UTF-8", merged);
        Assert.DoesNotContain("http://old:1", merged);
        Assert.DoesNotContain("http://old:2", merged);
        Assert.Contains("http_proxy=http://127.0.0.1:7890", merged);
        Assert.Contains("HTTP_PROXY=http://127.0.0.1:7890", merged);
        Assert.Contains("https_proxy=http://127.0.0.1:7891", merged);
        Assert.Contains("HTTPS_PROXY=http://127.0.0.1:7891", merged);
        Assert.Contains("no_proxy=localhost,.internal", merged);
        Assert.Contains("NO_PROXY=localhost,.internal", merged);

        var cleared = HostOpsAdapter.BuildContainerEnvironmentContent(
            merged,
            new ProxyConfigState { Enabled = false, HttpProxy = "http://127.0.0.1:7890" });
        Assert.Contains("# keep comment", cleared);
        Assert.Contains("PATH=/usr/local/bin:/usr/bin", cleared);
        Assert.Contains("LANG=C.UTF-8", cleared);
        Assert.DoesNotContain("proxy=", cleared.ToLowerInvariant());
        Assert.DoesNotContain("127.0.0.1", cleared);

        Assert.Equal("", HostOpsAdapter.BuildContainerEnvironmentContent(
            "http_proxy=http://old:1\nhttps_proxy=http://old:2\n",
            new ProxyConfigState { Enabled = false }));
        Assert.Equal("", HostOpsAdapter.BuildContainerEnvironmentContent(
            null,
            new ProxyConfigState { Enabled = false }));
    }

    [Fact]
    public void ContainerEnvironment_Disabled_Removes_All_Proxy_Case_Variants_And_Preserves_Others()
    {
        const string existing = "PATH=/usr/bin\nAcquire::http::Proxy \"http://keep:1\";\nhttp_proxy=http://old:1\nHTTP_PROXY=http://old:1\nexport https_proxy='http://old:2'\nHTTPS_PROXY=http://old:2\nno_proxy=localhost\nNO_PROXY=localhost\nEDITOR=vim\n";
        var cleared = HostOpsAdapter.BuildContainerEnvironmentContent(
            existing,
            new ProxyConfigState { Enabled = false });

        Assert.Equal("PATH=/usr/bin\nAcquire::http::Proxy \"http://keep:1\";\nEDITOR=vim\n", cleared);
        Assert.DoesNotContain("http_proxy", cleared, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("https_proxy", cleared, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("no_proxy", cleared, StringComparison.OrdinalIgnoreCase);
    }
}
