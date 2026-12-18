using System.Net;
using LinuxWebTool.Infrastructure.Features.RemoteHost.Security;
using LinuxWebTool.Infrastructure.Shared.Persistence;
using LinuxWebTool.Infrastructure.Shared.Persistence.Entities;
using LinuxWebTool.Infrastructure.Shared.Support;
using LinuxWebTool.WebHost.Features.Nodes;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace LinuxWebTool.UnitTests;

public sealed class NodesManagementUnitTests : IDisposable
{
    private readonly string _tempDir;
    private readonly DbConnectionFactory _factory;
    private readonly HostCredentialProtector _protector;
    private readonly ManagedNodeStore _store;
    private readonly DataPaths _dataPaths;

    public NodesManagementUnitTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "lwt-nodes-unit-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
        _factory = DbSetup.CreateFactory($"Data Source={Path.Combine(_tempDir, "nodes.db")}");
        DbSetup.Initialize(_factory);

        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Security:MasterKey"] = Convert.ToBase64String(new byte[32]),
            ["Data:Directory"] = _tempDir,
        }).Build();
        var env = new DummyHostEnvironment(_tempDir);
        _dataPaths = new DataPaths(config, env);
        _protector = new HostCredentialProtector(config, _dataPaths, NullLogger<HostCredentialProtector>.Instance);
        _store = new ManagedNodeStore(_factory);
    }

    public void Dispose()
    {
        try
        {
            if (Directory.Exists(_tempDir))
            {
                Directory.Delete(_tempDir, true);
            }
        }
        catch
        {
            // 清理失败不影响测试结果。
        }
    }

    [Fact]
    public async Task Nodes_Store_CrudAndProbeFields_RoundTrip()
    {
        var id = Guid.NewGuid().ToString("N");
        var (cipher, nonce, tag) = _protector.Encrypt("agent-token-secret");
        var entity = new ManagedNodeEntity
        {
            Id = id,
            NodeId = "node-a1",
            Name = "节点 A",
            Endpoint = "http://192.168.1.20:5270",
            Mode = "agent",
            EncryptedToken = cipher,
            TokenNonce = nonce,
            TokenTag = tag,
            Tags = "lan",
            Remark = "测试",
            CreatedAt = DateTime.UtcNow,
            UpdatedAt = DateTime.UtcNow,
        };

        await _store.InsertAsync(entity);
        var loaded = await _store.GetByIdAsync(id);
        Assert.NotNull(loaded);
        Assert.Equal("node-a1", loaded!.NodeId);
        Assert.Equal("http://192.168.1.20:5270", loaded.Endpoint);
        Assert.Equal("agent-token-secret", _protector.Decrypt(loaded.EncryptedToken, loaded.TokenNonce, loaded.TokenTag));
        Assert.NotNull(await _store.GetByNodeIdAsync("node-a1"));
        Assert.NotNull(await _store.GetByEndpointAsync("http://192.168.1.20:5270"));

        loaded.Name = "节点 A2";
        loaded.LastStatus = "online";
        loaded.LastVersion = "1.2.3";
        loaded.LastOsArch = "X64";
        loaded.LastLatencyMs = 12;
        loaded.LastSeenAt = DateTime.UtcNow;
        await _store.UpdateAsync(loaded);
        await _store.UpdateProbeResultAsync(loaded);

        var afterProbe = await _store.GetByIdAsync(id);
        Assert.NotNull(afterProbe);
        Assert.Equal("节点 A2", afterProbe!.Name);
        Assert.Equal("online", afterProbe.LastStatus);
        Assert.Equal("1.2.3", afterProbe.LastVersion);
        Assert.Equal("X64", afterProbe.LastOsArch);
        Assert.Equal(12, afterProbe.LastLatencyMs);
        Assert.NotNull(afterProbe.LastSeenAt);

        await _store.DeleteAsync(id);
        Assert.Null(await _store.GetByIdAsync(id));
    }

    [Fact]
    public void Nodes_NetworkHelper_EnforcesCidrLimitAndComputesBroadcast()
    {
        Assert.True(LanNetworkHelper.TryParseCidr("192.168.1.0/24", LanNetworkHelper.MinPrefixLength, out var net, out var prefix));
        Assert.Equal("192.168.1.0", net.ToString());
        Assert.Equal(24, prefix);
        var addresses = LanNetworkHelper.ExpandCidr(net, prefix);
        Assert.Equal(256, addresses.Count);

        Assert.True(LanNetworkHelper.TryParseCidr("10.0.0.0/22", 22, out var maxNet, out var maxPrefix));
        Assert.Equal(1024, LanNetworkHelper.ExpandCidr(maxNet, maxPrefix).Count);

        Assert.False(LanNetworkHelper.TryParseCidr("10.0.0.0/16", LanNetworkHelper.MinPrefixLength, out _, out _));
        Assert.False(LanNetworkHelper.TryParseCidr("10.0.0.0/21", LanNetworkHelper.MinPrefixLength, out _, out _));
        Assert.False(LanNetworkHelper.TryParseCidr("not-a-cidr", LanNetworkHelper.MinPrefixLength, out _, out _));
        Assert.Throws<ArgumentException>(() => LanNetworkHelper.ExpandCidr(IPAddress.Parse("10.0.0.0"), 16));

        var broadcast = LanNetworkHelper.ComputeBroadcast(IPAddress.Parse("192.168.10.25"), IPAddress.Parse("255.255.255.0"));
        Assert.Equal("192.168.10.255", broadcast.ToString());
        Assert.Contains(IPAddress.Broadcast, LanNetworkHelper.ComputeBroadcastAddresses());
    }

    [Fact]
    public void Nodes_NetworkHelper_DetectsDockerBridgeOnlyHost()
    {
        var dockerOnly = new[]
        {
            new LanInterfaceAddress("eth0", IPAddress.Parse("172.17.0.1"), IPAddress.Parse("255.255.0.0")),
        };
        Assert.True(LanNetworkHelper.IsDockerBridgeOnly(dockerOnly));

        var namedDocker = new[]
        {
            new LanInterfaceAddress("docker0", IPAddress.Parse("192.168.50.1"), IPAddress.Parse("255.255.255.0")),
        };
        Assert.True(LanNetworkHelper.IsDockerBridgeOnly(namedDocker));

        var realLan = new[]
        {
            new LanInterfaceAddress("eth0", IPAddress.Parse("172.17.0.1"), IPAddress.Parse("255.255.0.0")),
            new LanInterfaceAddress("eth1", IPAddress.Parse("192.168.1.10"), IPAddress.Parse("255.255.255.0")),
        };
        Assert.False(LanNetworkHelper.IsDockerBridgeOnly(realLan));
    }

    [Fact]
    public void Nodes_Scanner_RejectsOversizedOrInvalidExplicitCidrs()
    {
        Assert.True(LanNodeScanner.TryResolveExplicitCidrs(new[] { "192.168.1.0/24", "192.168.1.0/24" }, out var parsed, out var error));
        Assert.Null(error);
        Assert.Single(parsed);

        Assert.False(LanNodeScanner.TryResolveExplicitCidrs(new[] { "10.0.0.0/16" }, out _, out var oversized));
        Assert.NotNull(oversized);
        Assert.Contains("/22", oversized);

        Assert.False(LanNodeScanner.TryResolveExplicitCidrs(new[] { "garbage" }, out _, out _));
    }

    [Fact]
    public void Nodes_Scanner_MergesDeduplicatesAndMarksSelfAndManaged()
    {
        var managed = new[]
        {
            new ManagedNodeEntity { Id = "managed-1", NodeId = "node-b", Endpoint = "http://10.0.0.2:5270/" },
        };
        var candidates = new[]
        {
            new ManagedNodeScanFound("node-a", "", "http://10.0.0.1:5270", "agent", "", "X64", "udp", false, false, null),
            new ManagedNodeScanFound("node-a", "host-a", "http://10.0.0.1:5270/", "agent", "1.0.0", "X64", "cidr", false, false, null),
            new ManagedNodeScanFound("node-b", "host-b", "http://10.0.0.2:5270", "agent", "1.0.0", "Arm64", "cidr", false, false, null),
            new ManagedNodeScanFound("self-id", "me", "http://10.0.0.3:5270", "full", "1.0.0", "X64", "cidr", false, false, null),
            new ManagedNodeScanFound("", "bad", "http://10.0.0.4:5270", "agent", "", "", "cidr", false, false, null),
        };

        var merged = LanNodeScanner.MergeDiscovered(candidates, "self-id", managed);

        Assert.Equal(3, merged.Count);
        var a = Assert.Single(merged, n => n.NodeId == "node-a");
        Assert.Equal("host-a", a.Hostname);
        Assert.Equal("1.0.0", a.Version);
        Assert.False(a.IsSelf);
        Assert.False(a.AlreadyManaged);

        var b = Assert.Single(merged, n => n.NodeId == "node-b");
        Assert.True(b.AlreadyManaged);
        Assert.Equal("managed-1", b.ManagedNodeId);

        var self = Assert.Single(merged, n => n.NodeId == "self-id");
        Assert.True(self.IsSelf);
    }

    [Fact]
    public void Nodes_ProxyHelpers_StripTokenAndBlockRecursiveTargets()
    {
        Assert.Equal("?foo=1&bar=2", ManagedNodeProxyForwarder.FilterQueryString("?foo=1&token=jwt&bar=2"));
        Assert.Equal("", ManagedNodeProxyForwarder.FilterQueryString("?token=jwt"));
        Assert.Equal("?x=1", ManagedNodeProxyForwarder.FilterQueryString("x=1&TOKEN=abc"));

        Assert.True(ManagedNodeProxyForwarder.IsForbiddenTargetPath("_agent/ping"));
        Assert.True(ManagedNodeProxyForwarder.IsForbiddenTargetPath("/_agent/invoke/health"));
        Assert.True(ManagedNodeProxyForwarder.IsForbiddenTargetPath("api/Nodes/n1/proxy/api/Auth/Check"));
        Assert.True(ManagedNodeProxyForwarder.IsForbiddenTargetPath("%5Fagent/ping"));
        Assert.True(ManagedNodeProxyForwarder.IsForbiddenTargetPath("https://evil.example/x"));
        Assert.False(ManagedNodeProxyForwarder.IsForbiddenTargetPath("api/SystemStatus"));
        Assert.False(ManagedNodeProxyForwarder.IsForbiddenTargetPath("health"));
    }

    [Fact]
    public async Task Nodes_Scanner_StreamEmitsOrderedEventsAndDiscoveredDto()
    {
        var identity = CreateIdentity();
        var transport = new StaticDiscoveryTransport(new[]
        {
            new LanDiscoveryDatagram(
                IPAddress.Parse("10.0.0.5"),
                new LanDiscoveryReply(null, "unit-node-1", "unit-host", 5270, "full", "1.2.3", "X64")),
        });
        var scanner = new LanNodeScanner(identity, _store, transport, easyTier: null!, NullLogger<LanNodeScanner>.Instance);
        var events = new List<ManagedNodeScanStreamEvent>();
        var request = new ManagedNodeScanRequest(
            Cidrs: new List<string> { "127.0.0.1/32" },
            Ports: new List<int> { ReserveClosedTcpPort() },
            IncludeEasyTier: false,
            IncludeUdpBroadcast: true,
            TimeoutMs: 100);

        var response = await scanner.ScanAsync(request, evt =>
        {
            lock (events)
            {
                events.Add(evt);
            }
            return ValueTask.CompletedTask;
        });

        Assert.NotEmpty(events);
        Assert.IsType<ManagedNodeScanStartedEvent>(events[0]);
        var started = (ManagedNodeScanStartedEvent)events[0];
        Assert.Equal(2, started.TotalTargets);
        Assert.Contains("127.0.0.1/32", started.Cidrs);
        Assert.True(started.IncludeUdp);
        Assert.False(started.IncludeEasyTier);

        Assert.IsType<ManagedNodeScanCompletedEvent>(events[^1]);
        var stages = events.OfType<ManagedNodeScanStageEvent>().Select(s => s.Stage).ToList();
        Assert.Contains("udp", stages);
        Assert.Contains("cidr", stages);
        Assert.Equal("done", stages[^1]);

        var progress = events.OfType<ManagedNodeScanProgressEvent>().ToList();
        Assert.NotEmpty(progress);
        Assert.All(progress, p => Assert.InRange(p.Percent, 0, 100));
        Assert.Contains(progress, p => p.Total == 2 && p.Completed == 2);

        var discovered = Assert.Single(events.OfType<ManagedNodeScanDiscoveredEvent>());
        Assert.Equal("unit-node-1", discovered.Node.NodeId);
        Assert.Equal("http://10.0.0.5:5270", discovered.Node.Endpoint);
        Assert.False(discovered.Node.IsSelf);
        Assert.False(discovered.Node.AlreadyManaged);
        Assert.Null(discovered.Node.ManagedNodeId);
        Assert.False(discovered.Node.AgentInvokeEnabled);

        var completed = (ManagedNodeScanCompletedEvent)events[^1];
        Assert.Same(response, completed.Response);
        var node = Assert.Single(response.Nodes);
        Assert.Equal("unit-node-1", node.NodeId);
    }

    [Fact]
    public async Task Nodes_Scanner_StreamCancellationStopsScanWithoutCompletedEvent()
    {
        using var cts = new CancellationTokenSource();
        var started = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var transport = new BlockingDiscoveryTransport();
        var scanner = new LanNodeScanner(CreateIdentity(), _store, transport, easyTier: null!, NullLogger<LanNodeScanner>.Instance);
        var events = new List<ManagedNodeScanStreamEvent>();
        var request = new ManagedNodeScanRequest(
            Cidrs: new List<string> { "127.0.0.1/32" },
            Ports: new List<int> { ReserveClosedTcpPort() },
            IncludeEasyTier: false,
            IncludeUdpBroadcast: true,
            TimeoutMs: 5_000);

        var scanTask = scanner.ScanAsync(request, evt =>
        {
            lock (events)
            {
                events.Add(evt);
            }
            started.TrySetResult(true);
            return ValueTask.CompletedTask;
        }, cts.Token);

        await started.Task.WaitAsync(TimeSpan.FromSeconds(5));
        cts.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => scanTask);

        Assert.Contains(events, e => e is ManagedNodeScanStartedEvent);
        Assert.DoesNotContain(events, e => e is ManagedNodeScanCompletedEvent);
    }

    private AgentNodeIdentity CreateIdentity() =>
        new(
            new AgentNodeOptions { Mode = DeploymentMode.Full, DiscoveryEnabled = false },
            _dataPaths,
            NullLogger<AgentNodeIdentity>.Instance);

    private static int ReserveClosedTcpPort()
    {
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        listener.Stop();
        return port;
    }

    private sealed class StaticDiscoveryTransport(IReadOnlyList<LanDiscoveryDatagram> datagrams) : ILanDiscoveryTransport
    {
        public Task<IReadOnlyList<LanDiscoveryDatagram>> BroadcastProbeAsync(
            byte[] probe, int discoveryPort, int timeoutMs, CancellationToken ct) =>
            Task.FromResult(datagrams);
    }

    private sealed class BlockingDiscoveryTransport : ILanDiscoveryTransport
    {
        public async Task<IReadOnlyList<LanDiscoveryDatagram>> BroadcastProbeAsync(
            byte[] probe, int discoveryPort, int timeoutMs, CancellationToken ct)
        {
            await Task.Delay(Timeout.Infinite, ct);
            return Array.Empty<LanDiscoveryDatagram>();
        }
    }

    private sealed class DummyHostEnvironment(string contentRoot) : IHostEnvironment
    {
        public string EnvironmentName { get; set; } = "Testing";
        public string ApplicationName { get; set; } = "LinuxWebTool.UnitTests";
        public string ContentRootPath { get; set; } = contentRoot;
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
    }
}
