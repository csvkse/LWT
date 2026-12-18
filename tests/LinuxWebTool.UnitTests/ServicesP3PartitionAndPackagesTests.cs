using System.Text.Json;
using LinuxWebTool.Application.Features.Services;
using LinuxWebTool.Contracts.Features.Services.Contracts;
using LinuxWebTool.Contracts.Features.Shell.Contracts;
using LinuxWebTool.Infrastructure.Features.Services.Adapters.Host;
using LinuxWebTool.WebHost.Features.Services.Routes;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace LinuxWebTool.UnitTests;

public sealed class ServicesP3DiskPartitionTests
{
    private sealed class NoopShellExecutor : IShellExecutor
    {
        public int Invocations { get; private set; }
        public Task<ShellResult> ExecuteAsync(ShellRequest request, CancellationToken cancellationToken = default)
        {
            Invocations++;
            return Task.FromResult(new ShellResult());
        }
    }

    private const string TopologyJson = """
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
          "model": "Mounted Data", "serial": "SER-SDB", "rota": true, "tran": "usb", "rm": true, "pkname": null,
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
          "size": 10737418240, "fstype": null, "uuid": null, "mountpoint": null,
          "model": "Clean Disk", "serial": "SER-SDC", "rota": false, "tran": "usb", "rm": true, "pkname": null,
          "children": []
        },
        {
          "name": "sdd", "kname": "sdd", "path": "/dev/sdd", "type": "disk",
          "size": 10737418240, "fstype": null, "uuid": null, "mountpoint": null,
          "model": "Clean With Part", "serial": "SER-SDD", "rota": false, "tran": "usb", "rm": true, "pkname": null,
          "children": [
            {
              "name": "sdd1", "kname": "sdd1", "path": "/dev/sdd1", "type": "part",
              "size": 10737418240, "fstype": "ext4", "uuid": "uuid-sdd1", "mountpoint": null,
              "model": null, "serial": null, "rota": false, "tran": null, "rm": true, "pkname": "sdd"
            }
          ]
        }
      ]
    }
    """;

    private static IReadOnlyList<DiskBlockDevice> Devices() => DiskOpsAdapter.ParseLsblkTopology(TopologyJson);

    private static DiskOpsAdapter CreateAdapter(IShellExecutor? shell = null)
        => new(shell ?? new NoopShellExecutor(), NullLogger<DiskOpsAdapter>.Instance);

    [Theory]
    [InlineData("/dev/sda", true)]
    [InlineData("/dev/sdb", true)]
    [InlineData("/dev/vda", true)]
    [InlineData("/dev/nvme0n1", true)]
    [InlineData("/dev/sda1", false)]
    [InlineData("/dev/nvme0n1p1", false)]
    [InlineData("/dev/../etc/passwd", false)]
    [InlineData("/dev/sda;rm -rf /", false)]
    [InlineData("/dev/sda$(id)", false)]
    [InlineData("/dev/sda /dev/sdb", false)]
    [InlineData("/dev/mmcblk0", false)]
    [InlineData("/dev/sdA", false)]
    [InlineData("sda", false)]
    [InlineData("", false)]
    public void IsValidDiskPath_Strictly_Matches_Whitelist(string path, bool expected)
    {
        Assert.Equal(expected, DiskOpsAdapter.IsValidDiskPath(path));
    }

    [Theory]
    [InlineData("/dev/sda1", true)]
    [InlineData("/dev/vda12", true)]
    [InlineData("/dev/nvme0n1p1", true)]
    [InlineData("/dev/sdb", false)]
    [InlineData("/dev/nvme0n1", false)]
    [InlineData("/dev/sdb1;id", false)]
    [InlineData("/dev/../sda1", false)]
    [InlineData("/dev/sdb1' OR 1=1", false)]
    [InlineData("", false)]
    public void IsValidPartitionPath_Strictly_Matches_Whitelist(string path, bool expected)
    {
        Assert.Equal(expected, DiskOpsAdapter.IsValidPartitionPath(path));
    }

    [Theory]
    [InlineData("ext4", true)]
    [InlineData("XFS", true)]
    [InlineData("btrfs", true)]
    [InlineData("exfat", true)]
    [InlineData("ntfs", true)]
    [InlineData("vfat", false)]
    [InlineData("tmpfs", false)]
    [InlineData("ext4; rm -rf /", false)]
    [InlineData("", false)]
    public void IsAllowedFileSystem_Enforces_Whitelist(string fs, bool expected)
    {
        Assert.Equal(expected, DiskOpsAdapter.IsAllowedFileSystem(fs));
    }

    [Theory]
    [InlineData("", true)]
    [InlineData("DATA_01", true)]
    [InlineData("my-disk.v1", true)]
    [InlineData("bad label", false)]
    [InlineData("bad;label", false)]
    [InlineData("-dash", false)]
    [InlineData("a234567890123456789012345678901234", false)]
    public void IsValidVolumeLabel_Rejects_Unsafe_Characters(string label, bool expected)
    {
        Assert.Equal(expected, DiskOpsAdapter.IsValidVolumeLabel(label));
    }

    [Fact]
    public void PartitionTarget_Guard_Blocks_System_Mounted_And_Unknown_Disks()
    {
        var devices = Devices();
        Assert.True(DiskOpsAdapter.TryValidateDiskPartitionTarget(devices, "/dev/sdc", out var okError));
        Assert.Equal("", okError);

        Assert.False(DiskOpsAdapter.TryValidateDiskPartitionTarget(devices, "/dev/sda", out var sysError));
        Assert.Contains("系统盘", sysError);

        Assert.False(DiskOpsAdapter.TryValidateDiskPartitionTarget(devices, "/dev/sdb", out var mountedError));
        Assert.Contains("挂载", mountedError);

        Assert.False(DiskOpsAdapter.TryValidateDiskPartitionTarget(devices, "/dev/sdx", out var missingError));
        Assert.Contains("未在块设备拓扑中找到", missingError);

        Assert.False(DiskOpsAdapter.TryValidateDiskPartitionTarget(devices, "/dev/sdc1", out var partError));
        Assert.Contains("不合法", partError);
    }

    [Fact]
    public void FormatTarget_Guard_Blocks_System_Mounted_And_WholeDisk()
    {
        var devices = Devices();
        Assert.True(DiskOpsAdapter.TryValidateDiskFormatTarget(devices, "/dev/sdd1", out var okError));
        Assert.Equal("", okError);

        Assert.False(DiskOpsAdapter.TryValidateDiskFormatTarget(devices, "/dev/sda1", out var sysError));
        Assert.Contains("禁止格式化", sysError);

        Assert.False(DiskOpsAdapter.TryValidateDiskFormatTarget(devices, "/dev/sdb1", out var mountedError));
        Assert.Contains("挂载", mountedError);

        Assert.False(DiskOpsAdapter.TryValidateDiskFormatTarget(devices, "/dev/sdc", out var wholeError));
        Assert.Contains("不合法", wholeError);

        Assert.False(DiskOpsAdapter.TryValidateDiskFormatTarget(devices, "/dev/sdz9", out var missingError));
        Assert.Contains("未在块设备拓扑中找到", missingError);
    }

    [Fact]
    public void BuildFormatCommand_Uses_Whitelisted_Tool_And_Quotes_Label()
    {
        Assert.Equal("mkfs.ext4 -F /dev/sdd1", DiskOpsAdapter.BuildFormatCommand("ext4", "/dev/sdd1", null));
        Assert.Equal("mkfs.ext4 -F -L 'DATA_01' /dev/sdd1", DiskOpsAdapter.BuildFormatCommand("ext4", "/dev/sdd1", "DATA_01"));
        Assert.Equal("mkfs.xfs -f /dev/sdd1", DiskOpsAdapter.BuildFormatCommand("xfs", "/dev/sdd1", ""));
        Assert.Equal("mkfs.btrfs -f -L 'vol' /dev/sdd1", DiskOpsAdapter.BuildFormatCommand("btrfs", "/dev/sdd1", "vol"));
        Assert.Equal("mkfs.exfat -n 'USB' /dev/sdd1", DiskOpsAdapter.BuildFormatCommand("exfat", "/dev/sdd1", "USB"));
        Assert.Equal("mkfs.ntfs -Q -F /dev/sdd1", DiskOpsAdapter.BuildFormatCommand("ntfs", "/dev/sdd1", null));
        Assert.Equal("", DiskOpsAdapter.BuildFormatCommand("vfat", "/dev/sdd1", null));
    }

    [Fact]
    public async Task Partition_And_Format_Reject_Invalid_Input_Before_Running_Shell()
    {
        var shell = new NoopShellExecutor();
        var adapter = CreateAdapter(shell);

        var badPartition = await adapter.PartitionAsync(new DiskPartitionRequest { Device = "/dev/sdb; rm -rf /" });
        Assert.False(badPartition.Success);
        Assert.Contains("不合法", badPartition.Message);

        var badTable = await adapter.PartitionAsync(new DiskPartitionRequest { Device = "/dev/sdc", PartitionTable = "msdos" });
        Assert.False(badTable.Success);
        Assert.Contains("GPT", badTable.Message);

        var badFs = await adapter.FormatAsync(new DiskFormatRequest { Device = "/dev/sdd1", FileSystem = "vfat" });
        Assert.False(badFs.Success);
        Assert.Contains("白名单", badFs.Message);

        var badLabel = await adapter.FormatAsync(new DiskFormatRequest { Device = "/dev/sdd1", FileSystem = "ext4", Label = "bad;label" });
        Assert.False(badLabel.Success);
        Assert.Contains("卷标", badLabel.Message);

        var badPath = await adapter.FormatAsync(new DiskFormatRequest { Device = "/dev/sdd", FileSystem = "ext4" });
        Assert.False(badPath.Success);
        Assert.Contains("不合法", badPath.Message);

        Assert.Equal(0, shell.Invocations);
    }
}

public sealed class ServicesP3PackageOpsTests
{
    private sealed class NoopShellExecutor : IShellExecutor
    {
        public int Invocations { get; private set; }
        public Task<ShellResult> ExecuteAsync(ShellRequest request, CancellationToken cancellationToken = default)
        {
            Invocations++;
            return Task.FromResult(new ShellResult());
        }
    }

    private static PackageOpsAdapter CreateAdapter(IShellExecutor? shell = null)
        => new(shell ?? new NoopShellExecutor(), NullLogger<PackageOpsAdapter>.Instance);

    [Theory]
    [InlineData("nginx", true)]
    [InlineData("libssl3", true)]
    [InlineData("python3.11-minimal", true)]
    [InlineData("g++", true)]
    [InlineData("docker-ce", true)]
    [InlineData("linux-image-6.1.0-20-amd64", true)]
    [InlineData("nginx; rm -rf /", false)]
    [InlineData("$(id)", false)]
    [InlineData("`whoami`", false)]
    [InlineData("--force", false)]
    [InlineData("-y", false)]
    [InlineData("nginx latest", false)]
    [InlineData("../etc/passwd", false)]
    [InlineData("", false)]
    public void IsValidPackageName_Blocks_Command_Injection(string name, bool expected)
    {
        Assert.Equal(expected, PackageOpsAdapter.IsValidPackageName(name));
    }

    [Fact]
    public void IsValidPackageName_Rejects_Overlength()
    {
        Assert.False(PackageOpsAdapter.IsValidPackageName("a" + new string('b', 128)));
        Assert.True(PackageOpsAdapter.IsValidPackageName("a" + new string('b', 127)));
    }

    [Theory]
    [InlineData("systemd", true)]
    [InlineData("openssh-server", true)]
    [InlineData("openssh", true)]
    [InlineData("docker", true)]
    [InlineData("docker-ce", true)]
    [InlineData("containerd", true)]
    [InlineData("libc6", true)]
    [InlineData("musl", true)]
    [InlineData("bash", true)]
    [InlineData("coreutils", true)]
    [InlineData("apt", true)]
    [InlineData("dpkg", true)]
    [InlineData("apk-tools", true)]
    [InlineData("linux-image-6.1.0-20-amd64", true)]
    [InlineData("linux-image-generic", true)]
    [InlineData("nginx", false)]
    [InlineData("curl", false)]
    [InlineData("linux-headers-generic", false)]
    [InlineData("", false)]
    public void IsProtectedPackage_Blocks_Core_Packages(string name, bool expected)
    {
        Assert.Equal(expected, PackageOpsAdapter.IsProtectedPackage(name));
    }

    [Theory]
    [InlineData("update-index", "update-index")]
    [InlineData("update_index", "update-index")]
    [InlineData(" INSTALL ", "install")]
    [InlineData("Upgrade", "upgrade")]
    [InlineData("remove", "remove")]
    [InlineData("purge", null)]
    [InlineData("", null)]
    public void NormalizeAction_Whitelists_Supported_Actions(string action, string? expected)
    {
        Assert.Equal(expected, PackageOpsAdapter.NormalizeAction(action));
    }

    [Theory]
    [InlineData("apt\n", "apt")]
    [InlineData("dnf\n", "dnf")]
    [InlineData("apk\n", "apk")]
    [InlineData("/usr/bin/apt-get\n", "apt")]
    [InlineData("none\n", "none")]
    [InlineData("", "none")]
    public void ParseDetectedManager_Maps_Host_Probe_Output(string stdout, string expected)
    {
        Assert.Equal(expected, PackageOpsAdapter.ParseDetectedManager(stdout));
    }

    [Fact]
    public void Apt_Parsers_Merge_Installed_And_Upgradable_Output()
    {
        const string installed = "bash\t5.2-1\tGNU Bourne Again SHell\ncurl\t7.88.1-10\tcommand line tool\nlibssl3\t3.0.11-1\tSecure Sockets Layer toolkit\n";
        const string upgradable = "Listing...\ncurl/jammy-updates 7.88.1-11 amd64 [upgradable from: 7.88.1-10]\nlibssl3/jammy-security 3.0.13-1 amd64 [upgradable from: 3.0.11-1]\n";

        var merged = PackageOpsAdapter.MergePackages(
            PackageOpsAdapter.ParseAptInstalled(installed),
            PackageOpsAdapter.ParseAptUpgradable(upgradable));

        Assert.Equal(3, merged.Count);
        var curl = merged.Single(p => p.Name == "curl");
        Assert.Equal("7.88.1-10", curl.InstalledVersion);
        Assert.Equal("7.88.1-11", curl.CandidateVersion);
        Assert.Equal("command line tool", curl.Description);
        Assert.True(curl.Upgradable);

        var bash = merged.Single(p => p.Name == "bash");
        Assert.False(bash.Upgradable);
        Assert.Equal("5.2-1", bash.InstalledVersion);
    }

    [Fact]
    public void Apt_Parser_Also_Accepts_AptList_Installed_Format()
    {
        const string installed = "Listing...\nnginx/jammy,now 1.18.0-6ubuntu14 amd64 [installed]\n";
        var list = PackageOpsAdapter.ParseAptInstalled(installed);
        var nginx = Assert.Single(list);
        Assert.Equal("nginx", nginx.Name);
        Assert.Equal("1.18.0-6ubuntu14", nginx.InstalledVersion);
    }

    [Fact]
    public void Dnf_Parsers_Merge_Installed_And_Upgradable_Output()
    {
        const string installed = "curl\t7.76.1-26.el9\tcommand line tool\nopenssl\t3.0.7-24.el9\tUtilities from the general purpose cryptography library\n";
        const string upgradable = "Last metadata expiration check: 0:01:22 ago on Wed.\ncurl.x86_64                      7.76.1-29.el9                     baseos\nopenssl.x86_64                   3.0.7-28.el9                      baseos\n";

        var merged = PackageOpsAdapter.MergePackages(
            PackageOpsAdapter.ParseDnfInstalled(installed),
            PackageOpsAdapter.ParseDnfUpgradable(upgradable));

        Assert.Equal(2, merged.Count);
        var curl = merged.Single(p => p.Name == "curl");
        Assert.Equal("7.76.1-26.el9", curl.InstalledVersion);
        Assert.Equal("7.76.1-29.el9", curl.CandidateVersion);
        Assert.True(curl.Upgradable);
        Assert.Equal("command line tool", curl.Description);
    }

    [Fact]
    public void Apk_Parsers_Merge_Installed_And_Upgradable_Output()
    {
        const string installed = "musl-1.2.4-r2 - the musl c library\nca-certificates-bundle-20240723-r0 - Pre generated bundle of Mozilla certificates\nbusybox-1.36.1-r29 - Size optimized toolbox of many common UNIX utilities\n";
        const string upgradable = "Installed:                                Available:\nmusl-1.2.4-r2                             < 1.2.5-r0\nbusybox-1.36.1-r29                        < 1.36.1-r31\n";

        var installedList = PackageOpsAdapter.ParseApkInstalled(installed);
        Assert.Equal(3, installedList.Count);
        Assert.Equal("ca-certificates-bundle", installedList.Single(p => p.Name == "ca-certificates-bundle").Name);
        Assert.Equal("20240723-r0", installedList.Single(p => p.Name == "ca-certificates-bundle").InstalledVersion);

        var merged = PackageOpsAdapter.MergePackages(installedList, PackageOpsAdapter.ParseApkUpgradable(upgradable));
        var musl = merged.Single(p => p.Name == "musl");
        Assert.Equal("1.2.4-r2", musl.InstalledVersion);
        Assert.Equal("1.2.5-r0", musl.CandidateVersion);
        Assert.True(musl.Upgradable);
        Assert.False(merged.Single(p => p.Name == "ca-certificates-bundle").Upgradable);
    }

    [Fact]
    public void FilterAndPaginate_Filters_Query_And_Upgradable_With_Limits()
    {
        var packages = new List<PackageInfo>
        {
            new() { Name = "curl", InstalledVersion = "1.0", CandidateVersion = "1.1", Description = "command line tool", Upgradable = true },
            new() { Name = "nginx", InstalledVersion = "2.0", Description = "web server", Upgradable = false },
            new() { Name = "openssl", InstalledVersion = "3.0", CandidateVersion = "3.1", Description = "crypto library", Upgradable = true }
        };

        var updatable = PackageOpsAdapter.FilterAndPaginate(packages, "", "upgradable", 100, 0);
        Assert.Equal(2, updatable.Total);
        Assert.Equal(["curl", "openssl"], updatable.Items.Select(p => p.Name));

        var query = PackageOpsAdapter.FilterAndPaginate(packages, "WEB", "all", 100, 0);
        Assert.Equal(1, query.Total);
        Assert.Equal("nginx", query.Items.Single().Name);

        var page = PackageOpsAdapter.FilterAndPaginate(packages, "", "all", 1, 1);
        Assert.Equal(3, page.Total);
        Assert.Equal("nginx", page.Items.Single().Name);

        var beyond = PackageOpsAdapter.FilterAndPaginate(packages, "", "all", 10, 99);
        Assert.Empty(beyond.Items);
        Assert.Equal(3, beyond.Total);
    }

    [Fact]
    public async Task PackageAction_Rejects_Protected_Blacklist_And_Invalid_Names_Before_Shell()
    {
        var shell = new NoopShellExecutor();
        var adapter = CreateAdapter(shell);

        var protectedRemove = await adapter.ExecuteActionAsync(new PackageActionRequest
        {
            Action = "remove",
            PackageName = "libc6"
        });
        Assert.False(protectedRemove.Success);
        Assert.Contains("黑名单", protectedRemove.Message);

        var protectedPrefix = await adapter.ExecuteActionAsync(new PackageActionRequest
        {
            Action = "remove",
            PackageName = "linux-image-6.1.0-20-amd64"
        });
        Assert.False(protectedPrefix.Success);
        Assert.Contains("黑名单", protectedPrefix.Message);

        var injection = await adapter.ExecuteActionAsync(new PackageActionRequest
        {
            Action = "install",
            PackageName = "nginx; rm -rf /"
        });
        Assert.False(injection.Success);
        Assert.Contains("包名不合法", injection.Message);

        var badAction = await adapter.ExecuteActionAsync(new PackageActionRequest
        {
            Action = "purge",
            PackageName = "nginx"
        });
        Assert.False(badAction.Success);
        Assert.Contains("仅支持", badAction.Message);

        Assert.Equal(0, shell.Invocations);
    }

    [Fact]
    public async Task PackageAction_Valid_Request_On_Windows_Degrades_Gracefully()
    {
        if (OperatingSystem.IsLinux()) return;
        var adapter = CreateAdapter();
        var result = await adapter.ExecuteActionAsync(new PackageActionRequest
        {
            Action = "install",
            PackageName = "curl"
        });
        Assert.False(result.Success);
        Assert.Contains("包管理器", result.Message);
    }
}

public sealed class ServicesP3RiskPrepareTests
{
    private static JsonElement Params(string json)
    {
        using var doc = JsonDocument.Parse(json);
        return doc.RootElement.Clone();
    }

    [Fact]
    public void RiskProfile_Maps_Disk_Partition_And_Format_As_L3_With_Full_Path_TypedTarget()
    {
        var partition = ServicesController.ResolveRiskProfile("disk.partition", "/dev/sdb", Params("{\"partitionTable\":\"gpt\"}"));
        Assert.Equal(HighRiskLevel.L3, partition.Risk);
        Assert.Equal("/dev/sdb", partition.TypedTarget);
        Assert.Contains("GPT", partition.Preview);
        Assert.Contains("/dev/sdb", partition.Preview);

        var format = ServicesController.ResolveRiskProfile("disk.format", "/dev/sdb1", Params("{\"fileSystem\":\"ext4\"}"));
        Assert.Equal(HighRiskLevel.L3, format.Risk);
        Assert.Equal("/dev/sdb1", format.TypedTarget);
        Assert.Contains("mkfs", format.Preview);
        Assert.Contains("不可恢复", format.Preview);
    }

    [Fact]
    public void RiskProfile_Maps_Package_Actions_To_L1_L2_L3()
    {
        var update = ServicesController.ResolveRiskProfile("packages.update-index", "index", Params("{}"));
        Assert.Equal(HighRiskLevel.L1, update.Risk);
        Assert.Null(update.TypedTarget);

        var updateUnderscore = ServicesController.ResolveRiskProfile("packages.update_index", "index", Params("{}"));
        Assert.Equal(HighRiskLevel.L1, updateUnderscore.Risk);

        var install = ServicesController.ResolveRiskProfile("packages.install", "nginx", Params("{\"packageName\":\"nginx\"}"));
        Assert.Equal(HighRiskLevel.L2, install.Risk);
        Assert.Null(install.TypedTarget);
        Assert.Contains("nginx", install.Preview);

        var upgrade = ServicesController.ResolveRiskProfile("packages.upgrade", "curl", Params("{\"packageName\":\"curl\"}"));
        Assert.Equal(HighRiskLevel.L2, upgrade.Risk);
        Assert.Null(upgrade.TypedTarget);

        var remove = ServicesController.ResolveRiskProfile("packages.remove", "nginx", Params("{\"packageName\":\"nginx\"}"));
        Assert.Equal(HighRiskLevel.L3, remove.Risk);
        Assert.Equal("nginx", remove.TypedTarget);
        Assert.Contains("黑名单", remove.Preview);
    }

    [Fact]
    public void HighRiskConfirm_Requires_Exact_TypedTarget_For_Disk_Format()
    {
        var svc = new HighRiskConfirmService();
        var args = HighRiskArgsCanonicalizer.Canonicalize("{\"device\":\"/dev/sdb1\",\"fileSystem\":\"ext4\",\"label\":\"\"}");

        var wrongToken = svc.Prepare("u1", "disk.format", "/dev/sdb1", args, HighRiskLevel.L3, "preview", "/dev/sdb1");
        var mismatch = svc.ValidateAndConsume(wrongToken.ConfirmToken, "u1", "disk.format", "/dev/sdb1", args, "/dev/sdb");
        Assert.False(mismatch.Success);

        var okToken = svc.Prepare("u1", "disk.format", "/dev/sdb1", args, HighRiskLevel.L3, "preview", "/dev/sdb1");
        var ok = svc.ValidateAndConsume(okToken.ConfirmToken, "u1", "disk.format", "/dev/sdb1", args, "/dev/sdb1");
        Assert.True(ok.Success);
    }
}
