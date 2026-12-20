using System.Net;
using System.Text;
using LinuxWebTool.Contracts.Features.Services.Contracts;
using LinuxWebTool.Contracts.Features.Shell.Contracts;
using LinuxWebTool.Infrastructure.Features.Services.Adapters.Docker;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace LinuxWebTool.UnitTests;

public sealed class DockerAdapterReliabilityTests
{
    private sealed class StubShellExecutor : IShellExecutor
    {
        public int Calls { get; private set; }
        public Task<ShellResult> ExecuteAsync(ShellRequest request, CancellationToken cancellationToken = default)
        {
            Calls++;
            return Task.FromResult(new ShellResult { ExitCode = 127, ErrorOutput = "docker: not found" });
        }
        public Task<ShellResult> ExecuteRawAsync(string commandText, int timeoutSeconds = 30, CancellationToken cancellationToken = default)
            => ExecuteAsync(new ShellRequest { CommandText = commandText, TimeoutSeconds = timeoutSeconds }, cancellationToken);
    }

    private sealed class StubEnvDetector : IServiceEnvironmentDetector
    {
        public Task<ServiceEnvironmentInfo> DetectAsync(CancellationToken cancellationToken = default)
            => Task.FromResult(new ServiceEnvironmentInfo
            {
                OperatingSystem = "Linux",
                Platform = "linux",
                Is64Bit = true,
                Hostname = "test-host",
                KernelVersion = "6.8"
            });
    }

    private sealed class StubHandler(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> fn) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            => fn(request, cancellationToken);
    }

    [Fact]
    public async Task GetDiskUsage_CachesAndSingleflights_AndHandlesNegativeSentinels()
    {
        var dfCalls = 0;
        const string dfJson = """
        {
          "Images":[{"Size":1000,"Containers":1},{"Size":-1,"Containers":0}],
          "Containers":[{"SizeRw":200,"State":"running"},{"SizeRw":-1,"State":"exited"}],
          "Volumes":[
            {"UsageData":{"Size":-1,"RefCount":-1}},
            {"UsageData":{"Size":500,"RefCount":0}}
          ],
          "BuildCache":[{"Size":300,"InUse":false},{"Size":-1,"InUse":true}]
        }
        """;

        var handler = new StubHandler(async (req, ct) =>
        {
            if (req.RequestUri!.PathAndQuery == "/system/df")
            {
                Interlocked.Increment(ref dfCalls);
                await Task.Delay(40, ct);
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(dfJson, Encoding.UTF8, "application/json")
                };
            }
            if (req.RequestUri.PathAndQuery == "/images/prune")
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"SpaceReclaimed":100,"ImagesDeleted":[]}""", Encoding.UTF8, "application/json")
                };
            }
            return new HttpResponseMessage(HttpStatusCode.NotFound);
        });

        var adapter = new DockerEngineAdapter(new StubShellExecutor(), new StubEnvDetector(), NullLogger<DockerEngineAdapter>.Instance, handler);

        // Concurrent calls must coalesce into 1 /system/df request.
        var results = await Task.WhenAll(adapter.GetDiskUsageAsync(), adapter.GetDiskUsageAsync(), adapter.GetDiskUsageAsync());
        Assert.Equal(1, dfCalls);
        var u = results[0]!;
        Assert.Equal(1000, u.Images.TotalBytes);
        Assert.Equal(0, u.Images.ReclaimableBytes);
        Assert.Equal(200, u.Containers.TotalBytes);
        Assert.Equal(500, u.LocalVolumes.TotalBytes);
        Assert.Equal(500, u.LocalVolumes.ReclaimableBytes); // RefCount:-1 must NOT be treated as reclaimable
        Assert.Equal(300, u.BuildCache.TotalBytes);

        // Cached hit
        _ = await adapter.GetDiskUsageAsync();
        Assert.Equal(1, dfCalls);

        // Prune invalidates cache
        var pruneRes = await adapter.PruneAsync(new DockerPruneRequest { PruneType = "images", All = false });
        Assert.True(pruneRes.Success);
        _ = await adapter.GetDiskUsageAsync();
        Assert.Equal(2, dfCalls);
    }

    [Fact]
    public async Task PruneSystem_RespectsAllFalseFlag()
    {
        var hitUrls = new List<string>();
        var handler = new StubHandler((req, _) =>
        {
            hitUrls.Add(req.RequestUri!.PathAndQuery);
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("""{"SpaceReclaimed":0}""", Encoding.UTF8, "application/json")
            });
        });

        var adapter = new DockerEngineAdapter(new StubShellExecutor(), new StubEnvDetector(), NullLogger<DockerEngineAdapter>.Instance, handler);
        var res = await adapter.PruneAsync(new DockerPruneRequest { PruneType = "system", All = false, Volumes = false });
        Assert.True(res.Success);
        Assert.Contains("/images/prune", hitUrls);
        Assert.DoesNotContain(hitUrls, u => u.Contains("dangling", StringComparison.OrdinalIgnoreCase));
        Assert.Contains("/build/prune", hitUrls);
        Assert.DoesNotContain(hitUrls, u => u.Contains("/build/prune?all=true", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public async Task ExecuteContainerAction_ReturnsRealDockerErrorWithoutCliFallback()
    {
        var shell = new StubShellExecutor();
        var handler = new StubHandler((_, _) => Task.FromResult(new HttpResponseMessage(HttpStatusCode.Conflict)
        {
            Content = new StringContent("""{"message":"container is running"}""", Encoding.UTF8, "application/json")
        }));

        var adapter = new DockerEngineAdapter(shell, new StubEnvDetector(), NullLogger<DockerEngineAdapter>.Instance, handler);
        var res = await adapter.ExecuteContainerActionAsync(new DockerContainerActionRequest
        {
            ContainerId = "abc123",
            Action = DockerContainerAction.Remove
        });

        Assert.False(res.Success);
        Assert.Contains("409", res.Message);
        Assert.Contains("container is running", res.Message);
        Assert.Equal(0, shell.Calls);
    }

    [Fact]
    public void DemuxDockerStream_HandlesMultiplexAndPlainTty()
    {
        // Multiplexed stdout + stderr
        var msg1 = Encoding.UTF8.GetBytes("hello\n");
        var msg2 = Encoding.UTF8.GetBytes("err\n");
        var framed = new byte[8 + msg1.Length + 8 + msg2.Length];
        framed[0] = 1; framed[7] = (byte)msg1.Length;
        Array.Copy(msg1, 0, framed, 8, msg1.Length);
        var off = 8 + msg1.Length;
        framed[off] = 2; framed[off + 7] = (byte)msg2.Length;
        Array.Copy(msg2, 0, framed, off + 8, msg2.Length);

        var (stdout, stderr) = DockerEngineAdapter.DemuxDockerStream(framed);
        Assert.Equal("hello\n", stdout);
        Assert.Equal("err\n", stderr);

        // Plain TTY text must NOT be stripped
        var tty = Encoding.UTF8.GetBytes("plain tty log line 123456");
        var (ttyOut, ttyErr) = DockerEngineAdapter.DemuxDockerStream(tty);
        Assert.Equal("plain tty log line 123456", ttyOut);
        Assert.Equal("", ttyErr);
    }
}
