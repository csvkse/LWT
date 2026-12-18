using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace LinuxWebTool.UnitTests;

/// <summary>
/// 重复挂载点与叠挂防护单元测试：
/// 1. 磁盘采集按规范化挂载点去重并保留最后一条（顶层生效）记录；
/// 2. SMB 状态判定基于顶层记录，正确识别叠挂/身份冲突/未挂载；
/// 3. 叠挂卸载判定只接受挂载 ID 更小的下层记录，并具备有界重试上限；
/// 4. 同一挂载点的挂载操作串行执行，避免并发检查后重复 mount。
/// </summary>
public sealed class MountDuplicateAndStackTests : IDisposable
{
    private readonly string _tempDir;
    private readonly DataPaths _dataPaths;

    public MountDuplicateAndStackTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "lwt_mount_dedup_test_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Data:Directory"] = _tempDir
        }).Build();
        _dataPaths = new DataPaths(config, new DummyHostEnvironment(_tempDir));
    }

    public void Dispose()
    {
        try
        {
            if (Directory.Exists(_tempDir))
            {
                Directory.Delete(_tempDir, recursive: true);
            }
        }
        catch { }
    }

    private sealed class DummyHostEnvironment(string contentRoot) : IHostEnvironment
    {
        public string EnvironmentName { get; set; } = "Testing";
        public string ApplicationName { get; set; } = "LinuxWebTool.UnitTests";
        public string ContentRootPath { get; set; } = contentRoot;
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
    }

    [Fact]
    public void DeduplicateByMountPoint_KeepsLastTopmostEntryPerNormalizedPath()
    {
        var mounts = new[]
        {
            new MountMetadata("/data/lwt/rd/r755/f", "cifs", "//nas/old", false) { MountId = "10" },
            new MountMetadata("/data/lwt/rd/r755/f/", "cifs", "//nas/new", false) { MountId = "21" },
            new MountMetadata("/", "ext4", "/dev/sda1", true) { MountId = "1" },
        };

        var deduped = DiskStatusCacheService.DeduplicateByMountPoint(mounts);

        Assert.Equal(2, deduped.Count);
        var shared = Assert.Single(deduped, d => d.MountPoint.StartsWith("/data/lwt", StringComparison.Ordinal));
        Assert.Equal("21", shared.MountId);
        Assert.Equal("//nas/new", shared.Source);
        Assert.Equal("/", deduped[1].MountPoint);
    }

    [Fact]
    public void DeduplicateByMountPointWithCounts_TracksStackLayerCountPerPath()
    {
        var mounts = new[]
        {
            new MountMetadata("/data/lwt/rd/r7fn/BackUp/Core", "cifs", "//nas/core", false) { MountId = "10" },
            new MountMetadata("/data/lwt/rd/r7fn/BackUp/Core/", "cifs", "//nas/core", false) { MountId = "21" },
            new MountMetadata("/data/lwt/rd/r7fn/BackUp/Core", "cifs", "//nas/core-top", false) { MountId = "35" },
            new MountMetadata("/", "ext4", "/dev/sda1", true) { MountId = "1" },
        };

        var result = DiskStatusCacheService.DeduplicateByMountPointWithCounts(mounts);

        Assert.Equal(2, result.Count);
        var stacked = Assert.Single(result, r => r.Mount.MountPoint.StartsWith("/data/lwt", StringComparison.Ordinal));
        Assert.Equal(3, stacked.StackCount);
        Assert.Equal("35", stacked.Mount.MountId);
        Assert.Equal("//nas/core-top", stacked.Mount.Source);

        var root = Assert.Single(result, r => r.Mount.MountPoint == "/");
        Assert.Equal(1, root.StackCount);
    }

    [Fact]
    public void DeduplicateByMountPointWithCounts_FoldsRsharedPeerReplicas_WhileKeepingTrueOverMounts()
    {
        // 真实 /proc/1/mountinfo 样本：
        // - r755/f: 单次挂载经 /data/lwt self-bind + 根 shared:1 传播产生 2 条同设备/同 shared 组副本 -> 应判定为正常 1 层
        // - BackUp/Core: 1182 & 1181 为同次挂载 peer 副本，1243 (parent=1181, 0:159, shared:473) 为真实父子叠挂 -> 应判定为 2 层
        const string mountInfo = """
            1322 27 8:1 /data/lwt /data/lwt rw,relatime shared:1 - ext4 /dev/sda1 rw
            1514 1322 0:186 / /data/lwt/rd/r755/f ro,relatime shared:538 - cifs //nas/f rw
            1513 27 0:186 / /data/lwt/rd/r755/f ro,relatime shared:538 - cifs //nas/f rw
            1243 1181 0:159 / /data/lwt/rd/r7fn/BackUp/Core ro,relatime shared:473 - cifs //nas/core rw
            1182 1322 0:124 / /data/lwt/rd/r7fn/BackUp/Core ro,relatime shared:487 - cifs //nas/core rw
            1181 27 0:124 / /data/lwt/rd/r7fn/BackUp/Core ro,relatime shared:487 - cifs //nas/core rw
            """;

        var parsed = LinuxMountInfoParser.Parse(mountInfo);
        var result = DiskStatusCacheService.DeduplicateByMountPointWithCounts(parsed);

        var r755 = Assert.Single(result, r => r.Mount.MountPoint == "/data/lwt/rd/r755/f");
        Assert.Equal(1, r755.StackCount);

        var core = Assert.Single(result, r => r.Mount.MountPoint == "/data/lwt/rd/r7fn/BackUp/Core");
        Assert.Equal(2, core.StackCount);
    }

    [Fact]
    public void EvaluateStatus_UsesTopmostRecordWhenMountPointIsStacked()
    {
        const string content = """
            10 1 0:50 / /data/lwt/rd/r755/f rw - cifs //nas/share rw
            21 1 0:51 / /data/lwt/rd/r755/f rw - cifs //nas/share rw
            """;
        const string conflict = """
            21 1 0:51 / /data/lwt/rd/r755/f rw - cifs //nas/other rw
            """;

        Assert.Equal(SmbMountStatus.Mounted, SmbMountService.EvaluateStatus(content, "/data/lwt/rd/r755/f", "//nas/share"));
        Assert.Equal(SmbMountStatus.Abnormal, SmbMountService.EvaluateStatus(conflict, "/data/lwt/rd/r755/f", "//nas/share"));
        Assert.Equal(SmbMountStatus.NotMounted, SmbMountService.EvaluateStatus(content, "/data/lwt/rd/other", "//nas/share"));
        Assert.Equal(2, SmbMountService.ReadMountsAtPath(content, "/data/lwt/rd/r755/f").Count);
    }

    [Fact]
    public void UnmountLayerGuard_OnlyTreatsLowerMountIdAsStackedLayer()
    {
        Assert.True(LinuxMountInfoParser.IsLowerMountLayer("21", "10"));
        Assert.False(LinuxMountInfoParser.IsLowerMountLayer("10", "21"));
        Assert.False(LinuxMountInfoParser.IsLowerMountLayer("bad", "10"));
        Assert.Equal(5, LinuxMountInfoParser.MaxUnmountLayerAttempts);
    }

    [Fact]
    public async Task RunWithMountLockAsync_SerializesSameMountPoint()
    {
        var service = new SmbMountService(_dataPaths, NullLogger<SmbMountService>.Instance);
        var active = 0;
        var maxObserved = 0;
        var tasks = Enumerable.Range(0, 4).Select(_ => service.RunWithMountLockAsync("/mnt/lock-test", async () =>
        {
            var now = Interlocked.Increment(ref active);
            InterlockedMax(ref maxObserved, now);
            await Task.Delay(20);
            Interlocked.Decrement(ref active);
            return 0;
        }, CancellationToken.None)).ToArray();

        await Task.WhenAll(tasks);

        Assert.Equal(1, maxObserved);
    }

    private static void InterlockedMax(ref int target, int value)
    {
        int current;
        while (value > (current = Volatile.Read(ref target)))
        {
            Interlocked.CompareExchange(ref target, value, current);
        }
    }
}
