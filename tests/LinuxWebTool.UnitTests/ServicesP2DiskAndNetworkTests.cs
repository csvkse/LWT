using System.Text.Json;
using LinuxWebTool.Application.Features.Services;
using LinuxWebTool.Contracts.Features.Services.Contracts;
using LinuxWebTool.Contracts.Features.Shell.Contracts;
using LinuxWebTool.Infrastructure.Features.Services.Adapters.Host;
using LinuxWebTool.WebHost.Features.Services.Routes;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace LinuxWebTool.UnitTests;

public sealed class ServicesP2DiskOpsTests
{
    private sealed class NoopShellExecutor : IShellExecutor
    {
        public Task<ShellResult> ExecuteAsync(
            ShellRequest request,
            CancellationToken cancellationToken = default)
            => Task.FromResult(new ShellResult());
    }

    private static DiskOpsAdapter CreateAdapter()
        => new(new NoopShellExecutor(), NullLogger<DiskOpsAdapter>.Instance);

    private const string LsblkJson = """
    {
      "blockdevices": [
        {
          "name": "sda", "kname": "sda", "path": "/dev/sda", "type": "disk",
          "size": 1000204886016, "fstype": null, "uuid": null, "mountpoint": null,
          "model": "System Disk", "serial": "SER-SDA", "rota": false, "tran": "sata", "rm": false, "pkname": null,
          "children": [
            {
              "name": "sda1", "kname": "sda1", "path": "/dev/sda1", "type": "part",
              "size": 53687091200, "fstype": "ext4", "uuid": "uuid-root", "mountpoint": "/",
              "model": null, "serial": null, "rota": false, "tran": null, "rm": false, "pkname": "sda"
            },
            {
              "name": "sda2", "kname": "sda2", "path": "/dev/sda2", "type": "part",
              "size": 100000000000, "fstype": "ext4", "uuid": "uuid-docker", "mountpoint": "/var/lib/docker",
              "model": null, "serial": null, "rota": false, "tran": null, "rm": false, "pkname": "sda"
            }
          ]
        },
        {
          "name": "sdb", "kname": "sdb", "path": "/dev/sdb", "type": "disk",
          "size": 2000398934016, "fstype": null, "uuid": null, "mountpoint": null,
          "model": "Data Disk", "serial": "SER-SDB", "rota": true, "tran": "usb", "rm": true, "pkname": null,
          "children": [
            {
              "name": "sdb1", "kname": "sdb1", "path": "/dev/sdb1", "type": "part",
              "size": 1000000000000, "fstype": "xfs", "uuid": "uuid-data", "mountpoint": "/mnt/data",
              "model": null, "serial": null, "rota": true, "tran": null, "rm": true, "pkname": "sdb"
            }
          ]
        },
        {
          "name": "sdc", "kname": "sdc", "path": "/dev/sdc", "type": "disk",
          "size": 1073741824, "fstype": "vfat", "uuid": "uuid-usb", "mountpoint": null,
          "model": "USB Stick", "serial": "SER-SDC", "rota": false, "tran": "usb", "rm": true, "pkname": null,
          "children": []
        }
      ]
    }
    """;

    [Fact]
    public void ParseLsblkTopology_Parses_Tree_And_Flags_System_Disks()
    {
        var devices = DiskOpsAdapter.ParseLsblkTopology(LsblkJson);

        Assert.Equal(3, devices.Count);
        var sda = devices.Single(d => d.KName == "sda");
        Assert.Equal("disk", sda.Type);
        Assert.Equal(1000204886016, sda.SizeBytes);
        Assert.Equal("System Disk", sda.Model);
        Assert.False(sda.Rotational);
        Assert.Equal("sata", sda.Transport);
        Assert.True(sda.IsSystemDisk);
        Assert.False(sda.IsMounted);
        Assert.Equal(2, sda.Children.Count);

        var root = sda.Children.Single(c => c.KName == "sda1");
        Assert.Equal("/", root.MountPoint);
        Assert.Equal("uuid-root", root.Uuid);
        Assert.Equal("ext4", root.FsType);
        Assert.True(root.IsMounted);
        Assert.True(root.IsSystemDisk);
        Assert.Equal("sda", root.ParentKName);

        var docker = sda.Children.Single(c => c.KName == "sda2");
        Assert.True(docker.IsSystemDisk);
        Assert.Equal("/var/lib/docker", docker.MountPoint);

        var sdb = devices.Single(d => d.KName == "sdb");
        Assert.False(sdb.IsSystemDisk);
        Assert.True(sdb.Rotational);
        Assert.True(sdb.Removable);
        var data = sdb.Children.Single();
        Assert.False(data.IsSystemDisk);
        Assert.True(data.IsMounted);
        Assert.Equal("sdb", data.ParentKName);

        var sdc = devices.Single(d => d.KName == "sdc");
        Assert.False(sdc.IsSystemDisk);
        Assert.False(sdc.IsMounted);
        Assert.Equal("vfat", sdc.FsType);
    }

    [Fact]
    public void ParseLsblkTopology_Handles_Empty_Or_Invalid_Input()
    {
        Assert.Empty(DiskOpsAdapter.ParseLsblkTopology(""));
        Assert.Empty(DiskOpsAdapter.ParseLsblkTopology("{}"));
        Assert.ThrowsAny<JsonException>(() => DiskOpsAdapter.ParseLsblkTopology("not-json"));
    }

    [Theory]
    [InlineData("sda", true)]
    [InlineData("sda1", true)]
    [InlineData("nvme0n1p2", true)]
    [InlineData("mmcblk0p1", true)]
    [InlineData("dm-0", true)]
    [InlineData("../etc/passwd", false)]
    [InlineData("/dev/sda", false)]
    [InlineData("sda;rm -rf /", false)]
    [InlineData("sda$(id)", false)]
    [InlineData("sda`id`", false)]
    [InlineData("sda 1", false)]
    [InlineData("", false)]
    public void IsSafeDeviceName_Blocks_Path_Traversal_And_Shell_Injection(string device, bool expected)
    {
        Assert.Equal(expected, DiskOpsAdapter.IsSafeDeviceName(device));
    }

    [Fact]
    public void TryNormalizeDevice_Strips_Dev_Prefix_And_Rejects_Unsafe()
    {
        Assert.True(DiskOpsAdapter.TryNormalizeDevice("/dev/sda1", out var dev, out var error));
        Assert.Equal("sda1", dev);
        Assert.Equal("", error);

        Assert.False(DiskOpsAdapter.TryNormalizeDevice("/dev/../etc/passwd", out _, out var unsafeError));
        Assert.Contains("不合法", unsafeError);
    }

    [Fact]
    public void Protected_MountPoints_Block_Root_Boot_Docker_And_Lwt_Data()
    {
        Assert.True(DiskOpsAdapter.IsProtectedMountPoint("/"));
        Assert.True(DiskOpsAdapter.IsProtectedMountPoint("/boot"));
        Assert.True(DiskOpsAdapter.IsProtectedMountPoint("/boot/efi"));
        Assert.True(DiskOpsAdapter.IsProtectedMountPoint("/var/lib/docker"));
        Assert.True(DiskOpsAdapter.IsProtectedMountPoint("/var/lib/docker/overlay2"));
        Assert.True(DiskOpsAdapter.IsProtectedMountPoint("/data/lwt"));
        Assert.True(DiskOpsAdapter.IsProtectedMountPoint("/data/lwt/works"));
        Assert.False(DiskOpsAdapter.IsProtectedMountPoint("/mnt/data"));
        Assert.False(DiskOpsAdapter.IsProtectedMountPoint(""));
    }

    [Fact]
    public async Task GetSmart_Rejects_Injection_Device_Without_Running_Command()
    {
        var adapter = CreateAdapter();
        var info = await adapter.GetSmartAsync("sda; cat /etc/shadow");
        Assert.False(info.Supported);
        Assert.Contains("不合法", info.Message);
    }

    [Fact]
    public async Task GetSmart_Missing_Smartctl_Returns_Supported_False_Gracefully()
    {
        var adapter = CreateAdapter();
        var info = await adapter.GetSmartAsync("sda");
        Assert.False(info.Supported);
        Assert.NotEmpty(info.Message);
        Assert.DoesNotContain("Exception", info.Message);
    }

    [Fact]
    public void ParseSmartctlOutput_Degrades_Gracefully_When_Unsupported_Or_Missing()
    {
        var missing = DiskOpsAdapter.ParseSmartctlOutput("sda", "", "sh: smartctl: not found", 127);
        Assert.False(missing.Supported);
        Assert.Contains("smartctl", missing.Message);
        Assert.Equal(127, missing.ExitCode);

        var unsupportedJson = """
        {
          "device": {"name": "/dev/sda", "type": "scsi", "protocol": "SCSI"},
          "model_name": "Virtual Disk",
          "smart_support": {"available": false, "enabled": false}
        }
        """;
        var unsupported = DiskOpsAdapter.ParseSmartctlOutput("sda", unsupportedJson, "", 1);
        Assert.False(unsupported.Supported);
        Assert.Equal("Virtual Disk", unsupported.Model);
        Assert.Contains("不支持", unsupported.Message);

        var empty = DiskOpsAdapter.ParseSmartctlOutput("sda", "", "", 0);
        Assert.False(empty.Supported);
    }

    [Fact]
    public void ParseSmartctlOutput_Parses_Healthy_And_Failing_Attributes()
    {
        var json = """
        {
          "smart_status": {"passed": true},
          "model_name": "Samsung SSD 870",
          "serial_number": "S123456",
          "user_capacity": {"bytes": 500107862016},
          "temperature": {"current": 37},
          "power_on_time": {"hours": 1234},
          "ata_smart_attributes": {
            "table": [
              {"id": 5, "name": "Reallocated_Sector_Ct", "value": 100, "worst": 100, "thresh": 10, "raw": {"value": 0, "string": "0"}},
              {"id": 194, "name": "Temperature_Celsius", "value": 63, "worst": 50, "thresh": 0, "raw": {"value": 37, "string": "37 (Min/Max 20/45)"}}
            ]
          }
        }
        """;
        var info = DiskOpsAdapter.ParseSmartctlOutput("sda", json, "", 0);

        Assert.True(info.Supported);
        Assert.True(info.Healthy);
        Assert.Equal("PASSED", info.HealthStatus);
        Assert.Equal("Samsung SSD 870", info.Model);
        Assert.Equal("S123456", info.Serial);
        Assert.Equal(500107862016, info.CapacityBytes);
        Assert.Equal(37, info.TemperatureCelsius);
        Assert.Equal(1234, info.PowerOnHours);
        Assert.Equal(2, info.Attributes.Count);
        Assert.False(info.Attributes[0].Failing);
        Assert.Equal("37 (Min/Max 20/45)", info.Attributes[1].Raw);

        var failedJson = """
        {"smart_status":{"passed":false},"ata_smart_attributes":{"table":[{"id":5,"name":"Reallocated_Sector_Ct","value":1,"worst":1,"thresh":10,"when_failed":"FAILING_NOW","raw":{"string":"99"}}]}}
        """;
        var failed = DiskOpsAdapter.ParseSmartctlOutput("sda", failedJson, "", 8);
        Assert.True(failed.Supported);
        Assert.False(failed.Healthy);
        Assert.Equal("FAILED", failed.HealthStatus);
        Assert.True(failed.Attributes[0].Failing);
    }
}

public sealed class ServicesP2NetworkOpsTests
{
    private const string IpAddrJson = """
    [
      {
        "ifindex": 1, "ifname": "lo", "flags": ["LOOPBACK", "UP", "LOWER_UP"], "mtu": 65536,
        "operstate": "UNKNOWN", "address": "00:00:00:00:00:00",
        "addr_info": [
          {"family": "inet", "local": "127.0.0.1", "prefixlen": 8},
          {"family": "inet6", "local": "::1", "prefixlen": 128}
        ]
      },
      {
        "ifindex": 2, "ifname": "eth0", "flags": ["BROADCAST", "MULTICAST", "UP", "LOWER_UP"], "mtu": 1500,
        "operstate": "UP", "address": "52:54:00:12:34:56",
        "addr_info": [
          {"family": "inet", "local": "192.168.1.20", "prefixlen": 24},
          {"family": "inet6", "local": "fe80::1", "prefixlen": 64}
        ]
      },
      {
        "ifindex": 3, "ifname": "eth1", "flags": ["BROADCAST", "MULTICAST"], "mtu": 1400,
        "operstate": "DOWN", "address": "52:54:00:aa:bb:cc",
        "addr_info": []
      }
    ]
    """;

    private const string IpRouteJson = """
    [
      {"dst": "default", "gateway": "192.168.1.1", "dev": "eth0", "metric": 100},
      {"dst": "192.168.1.0/24", "dev": "eth0", "scope": "link", "prefsrc": "192.168.1.20"},
      {"dst": "default", "gateway": "10.0.0.1", "dev": "eth1", "metric": 200}
    ]
    """;

    [Fact]
    public void ParseIpAddrJson_Parses_Interfaces_Flags_And_Addresses()
    {
        var ifaces = NetworkOpsAdapter.ParseIpAddrJson(IpAddrJson);

        Assert.Equal(3, ifaces.Count);
        var lo = ifaces.Single(i => i.Name == "lo");
        Assert.True(lo.IsLoopback);
        Assert.Equal("UNKNOWN", lo.State);
        Assert.Equal(65536, lo.Mtu);
        Assert.Contains("127.0.0.1/8", lo.Ipv4Addresses);
        Assert.Contains("::1/128", lo.Ipv6Addresses);

        var eth0 = ifaces.Single(i => i.Name == "eth0");
        Assert.False(eth0.IsLoopback);
        Assert.True(eth0.IsUp);
        Assert.Equal("UP", eth0.State);
        Assert.Equal("52:54:00:12:34:56", eth0.MacAddress);
        Assert.Equal(1500, eth0.Mtu);
        Assert.Equal(["192.168.1.20/24"], eth0.Ipv4Addresses);
        Assert.Equal(["fe80::1/64"], eth0.Ipv6Addresses);

        var eth1 = ifaces.Single(i => i.Name == "eth1");
        Assert.False(eth1.IsUp);
        Assert.Equal("DOWN", eth1.State);
        Assert.Equal(1400, eth1.Mtu);
    }

    [Fact]
    public void ParseDefaultRoutes_And_MergeTopology_Flags_Probe_Interface()
    {
        var routes = NetworkOpsAdapter.ParseDefaultRoutes(IpRouteJson);
        Assert.Equal(2, routes.Count);
        Assert.Equal(("eth0", "192.168.1.1"), routes[0]);
        Assert.Equal(("eth1", "10.0.0.1"), routes[1]);

        var ifaces = NetworkOpsAdapter.ParseIpAddrJson(IpAddrJson);
        var topology = NetworkOpsAdapter.MergeTopology(ifaces, routes, "netplan");

        Assert.True(topology.IsSupported);
        Assert.Equal("netplan", topology.ProtocolStack);
        Assert.Equal(["192.168.1.1", "10.0.0.1"], topology.DefaultGateways);

        var eth0 = topology.Interfaces.Single(i => i.Name == "eth0");
        Assert.True(eth0.HasDefaultRoute);
        Assert.Equal("192.168.1.1", eth0.DefaultGateway);
        Assert.True(eth0.IsProbeInterface);

        var eth1 = topology.Interfaces.Single(i => i.Name == "eth1");
        Assert.True(eth1.HasDefaultRoute);
        Assert.False(eth1.IsProbeInterface);

        var lo = topology.Interfaces.Single(i => i.Name == "lo");
        Assert.False(lo.IsProbeInterface);
        Assert.False(lo.HasDefaultRoute);
    }

    [Fact]
    public void ParseIpAddrJson_Handles_Empty_Input()
    {
        Assert.Empty(NetworkOpsAdapter.ParseIpAddrJson(""));
        Assert.Empty(NetworkOpsAdapter.ParseIpAddrJson("[]"));
        Assert.Empty(NetworkOpsAdapter.ParseDefaultRoutes("[]"));
    }

    [Fact]
    public void ApplyValidation_Blocks_Injection_Loopback_And_Default_Interface_Disable()
    {
        var ifaces = NetworkOpsAdapter.MergeTopology(
            NetworkOpsAdapter.ParseIpAddrJson(IpAddrJson),
            NetworkOpsAdapter.ParseDefaultRoutes(IpRouteJson),
            "netplan").Interfaces;

        Assert.False(NetworkOpsAdapter.TryValidateApplyRequest(
            new NetworkApplyRequest { Interface = "eth0; rm -rf /", Action = "dhcp" }, ifaces, out _, out var injErr));
        Assert.Contains("不合法", injErr);

        Assert.False(NetworkOpsAdapter.TryValidateApplyRequest(
            new NetworkApplyRequest { Interface = "lo", Action = "disable" }, ifaces, out _, out var loErr));
        Assert.Contains("回环", loErr);

        Assert.False(NetworkOpsAdapter.TryValidateApplyRequest(
            new NetworkApplyRequest { Interface = "eth0", Action = "disable" }, ifaces, out _, out var disableErr));
        Assert.Contains("默认路由", disableErr);

        var noRouteIfaces = NetworkOpsAdapter.MergeTopology(
            NetworkOpsAdapter.ParseIpAddrJson(IpAddrJson), [], "netplan").Interfaces;
        Assert.True(NetworkOpsAdapter.TryValidateApplyRequest(
            new NetworkApplyRequest { Interface = "eth1", Action = "disable" }, noRouteIfaces, out var disableAction, out _));
        Assert.Equal("disable", disableAction);
        Assert.False(NetworkOpsAdapter.TryValidateApplyRequest(
            new NetworkApplyRequest { Interface = "eth0", Action = "disable" }, noRouteIfaces, out _, out var probeErr));
        Assert.Contains("探测网卡", probeErr);

        Assert.False(NetworkOpsAdapter.TryValidateApplyRequest(
            new NetworkApplyRequest { Interface = "eth0", Action = "static", Ipv4Address = "999.1.1.1/24" }, ifaces, out _, out _));
        Assert.False(NetworkOpsAdapter.TryValidateApplyRequest(
            new NetworkApplyRequest { Interface = "eth0", Action = "static", Ipv4Address = "192.168.1.30/24", Gateway = "bad-gw" }, ifaces, out _, out _));
        Assert.False(NetworkOpsAdapter.TryValidateApplyRequest(
            new NetworkApplyRequest { Interface = "eth0", Action = "static", Ipv4Address = "192.168.1.30/24", DnsServers = ["not-an-ip"] }, ifaces, out _, out _));

        Assert.True(NetworkOpsAdapter.TryValidateApplyRequest(
            new NetworkApplyRequest
            {
                Interface = "eth0",
                Action = "static",
                Ipv4Address = "192.168.1.30/24",
                Gateway = "192.168.1.1",
                DnsServers = ["1.1.1.1", "8.8.8.8"]
            }, ifaces, out var staticAction, out var staticErr));
        Assert.Equal("static", staticAction);
        Assert.Equal("", staticErr);
    }

    [Fact]
    public async Task Apply_On_NonLinux_Returns_Failure_Without_Crashing()
    {
        var safeMode = new NetworkSafeModeService();
        var adapter = new NetworkOpsAdapter(
            new DiskOpsTestShellExecutor(),
            safeMode,
            NullLogger<NetworkOpsAdapter>.Instance);
        var res = await adapter.ApplyAsync(
            new NetworkApplyRequest { Interface = "eth0", Action = "dhcp" }, "u1");
        if (!OperatingSystem.IsLinux())
        {
            Assert.False(res.Success);
            Assert.Contains("Linux", res.Message);
        }
    }

    private sealed class DiskOpsTestShellExecutor : IShellExecutor
    {
        public Task<ShellResult> ExecuteAsync(
            ShellRequest request,
            CancellationToken cancellationToken = default)
            => Task.FromResult(new ShellResult());
    }
}

public sealed class ServicesP2SafeModeTests
{
    private sealed class FakeTimeProvider(DateTimeOffset now) : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = now;
        public override DateTimeOffset GetUtcNow() => Now;
    }

    [Fact]
    public void Begin_Then_Confirm_Within_60s_Commits_And_Clears_Pending()
    {
        var time = new FakeTimeProvider(DateTimeOffset.Parse("2026-12-17T00:00:00Z"));
        var svc = new NetworkSafeModeService(time);

        var begin = svc.TryBegin("eth0", "static", "netplan", "/var/lib/lwt/network-backups/tx1", "u1");
        Assert.True(begin.Success);
        var tx = begin.Transaction!;
        Assert.Equal(NetworkChangeStatus.Pending, tx.Status);
        Assert.Equal(60, tx.RollbackSeconds);
        Assert.Equal(time.Now.AddSeconds(60), tx.RevertAtUtc);

        var pending = svc.GetPendingResponse();
        Assert.True(pending.HasPending);
        Assert.Equal(tx.TransactionId, pending.TransactionId);
        Assert.Equal("eth0", pending.Interface);
        Assert.Equal(60, pending.RemainingSeconds);

        time.Now = time.Now.AddSeconds(45);
        Assert.Equal(15, svc.GetRemainingSeconds());

        var confirm = svc.TryConfirm(tx.TransactionId, "u1");
        Assert.True(confirm.Success);
        Assert.Equal(NetworkChangeStatus.Committed, confirm.Transaction!.Status);
        Assert.False(svc.TryConfirm(tx.TransactionId, "u1").Success);
        Assert.Null(svc.GetPending());
        Assert.False(svc.GetPendingResponse().HasPending);
    }

    [Fact]
    public void Timeout_At_60s_Marks_Reverted_And_Rejects_Late_Confirm()
    {
        var time = new FakeTimeProvider(DateTimeOffset.Parse("2026-12-17T00:00:00Z"));
        var svc = new NetworkSafeModeService(time);
        var begin = svc.TryBegin("eth0", "disable", "networkmanager", "/backup/tx", "u1");
        Assert.True(begin.Success);
        var txId = begin.Transaction!.TransactionId;

        time.Now = time.Now.AddSeconds(59);
        Assert.Equal(1, svc.GetRemainingSeconds());
        Assert.NotNull(svc.GetPending());

        time.Now = time.Now.AddSeconds(1);
        var expired = svc.SweepExpired();
        var tx = Assert.Single(expired);
        Assert.Equal(txId, tx.TransactionId);
        Assert.Equal(NetworkChangeStatus.Reverted, tx.Status);
        Assert.Empty(svc.SweepExpired());
        Assert.Null(svc.GetPending());
        Assert.Equal(0, svc.GetRemainingSeconds());

        var lateConfirm = svc.TryConfirm(txId, "u1");
        Assert.False(lateConfirm.Success);
        Assert.Equal("NO_PENDING", lateConfirm.ErrorCode);

        // 过期的确认不得产生误报成功
        Assert.Equal(0, svc.GetRemainingSeconds());
    }

    [Fact]
    public void TryBegin_Rejects_Concurrent_Pending_Conflict_Until_Resolved()
    {
        var time = new FakeTimeProvider(DateTimeOffset.Parse("2026-12-17T00:00:00Z"));
        var svc = new NetworkSafeModeService(time);

        var first = svc.TryBegin("eth0", "static", "netplan", "/b/1", "u1");
        Assert.True(first.Success);

        var conflict = svc.TryBegin("eth1", "dhcp", "netplan", "/b/2", "u2");
        Assert.False(conflict.Success);
        Assert.Equal("PENDING_CONFLICT", conflict.ErrorCode);
        Assert.Equal(first.Transaction!.TransactionId, svc.GetPending()!.TransactionId);

        var revert = svc.TryRevert(first.Transaction.TransactionId, "立即回滚");
        Assert.True(revert.Success);
        Assert.Equal(NetworkChangeStatus.Reverted, revert.Transaction!.Status);

        var second = svc.TryBegin("eth1", "dhcp", "netplan", "/b/3", "u1");
        Assert.True(second.Success);
    }

    [Fact]
    public void Confirm_Revert_Reject_Mismatched_Transaction_And_User()
    {
        var time = new FakeTimeProvider(DateTimeOffset.Parse("2026-12-17T00:00:00Z"));
        var svc = new NetworkSafeModeService(time);
        var begin = svc.TryBegin("eth0", "static", "netplan", "/b/1", "u1");
        var txId = begin.Transaction!.TransactionId;

        var wrongUser = svc.TryConfirm(txId, "u2");
        Assert.False(wrongUser.Success);
        Assert.Equal("USER_MISMATCH", wrongUser.ErrorCode);

        var wrongTx = svc.TryConfirm("deadbeef", "u1");
        Assert.False(wrongTx.Success);
        Assert.Equal("TRANSACTION_MISMATCH", wrongTx.ErrorCode);

        var wrongRevertTx = svc.TryRevert("deadbeef", "rollback");
        Assert.False(wrongRevertTx.Success);
        Assert.Equal("TRANSACTION_MISMATCH", wrongRevertTx.ErrorCode);

        var ok = svc.TryRevert(txId, "rollback");
        Assert.True(ok.Success);
        Assert.Equal(NetworkChangeStatus.Reverted, ok.Transaction!.Status);
        Assert.Null(svc.GetPending());
    }
}

public sealed class ServicesP2RiskPrepareTests
{
    private static JsonElement Params(string json)
    {
        using var doc = JsonDocument.Parse(json);
        return doc.RootElement.Clone();
    }

    [Fact]
    public void RiskProfile_Maps_Disk_Mount_Toggle_As_L2()
    {
        var profile = ServicesController.ResolveRiskProfile("disk.mount_toggle", "sdb1", Params("{\"action\":\"mount\",\"mountPoint\":\"/mnt/data\"}"));
        Assert.Equal(HighRiskLevel.L2, profile.Risk);
        Assert.Null(profile.TypedTarget);
        Assert.Contains("挂载", profile.Preview);
        Assert.Contains("sdb1", profile.Preview);
    }

    [Fact]
    public void RiskProfile_Maps_Network_Apply_As_L3_With_TypedTarget_Interface()
    {
        var profile = ServicesController.ResolveRiskProfile("network.apply", "eth0", Params("{\"action\":\"static\"}"));
        Assert.Equal(HighRiskLevel.L3, profile.Risk);
        Assert.Equal("eth0", profile.TypedTarget);
        Assert.Contains("60", profile.Preview);
        Assert.Contains("回滚", profile.Preview);
        Assert.Contains("eth0", profile.Preview);
    }

    [Fact]
    public void Device_ShortName_Guard_Rejects_Traversal()
    {
        Assert.True(ServicesController.IsSafeDeviceShortName("nvme0n1p1"));
        Assert.False(ServicesController.IsSafeDeviceShortName("../sda"));
        Assert.False(ServicesController.IsSafeDeviceShortName("sda;id"));
    }
}
