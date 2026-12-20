using LinuxWebTool.WebHost.Features.Files.Adapters;
using Xunit;

namespace LinuxWebTool.UnitTests.Features.Files;

public sealed class ReadOnlyMountDetectorTests
{
    private const string SampleMountInfo = """
        1609 1597 8:1 /data/lwt /data/lwt rw,relatime shared:1 - ext4 /dev/sda1 rw,errors=remount-ro
        793 1609 0:80 / /data/lwt/rd/r7fn/BackUp/D/D ro,relatime shared:466 - cifs //10.126.1.77/BackUp/D/D rw,vers=3.0,file_mode=0555,dir_mode=0555
        873 1609 0:53 / /data/lwt/rd/r7fn/TempFileBig rw,relatime shared:459 - cifs //10.126.1.77/TempFileBig rw,vers=3.0,file_mode=0755,dir_mode=0755
        900 1609 0:90 / /mnt/sb-ro rw,relatime - ext4 /dev/sdb1 ro,errors=remount-ro
        910 900 0:91 / /mnt/sb-ro/rw-sub rw,relatime - tmpfs tmpfs rw
        920 1609 0:92 / /mnt/has\040space ro,relatime - cifs //server/share rw
        """;

    [Theory]
    [InlineData("/data/lwt/works", false)]
    [InlineData("/data/lwt/rd/r7fn/BackUp/D/D", true)]
    [InlineData("/data/lwt/rd/r7fn/BackUp/D/D/WorkArchives/Node/_Project", true)]
    [InlineData("/data/lwt/rd/r7fn/TempFileBig/file.txt", false)]
    [InlineData("/mnt/sb-ro/data.bin", true)]
    [InlineData("/mnt/sb-ro/rw-sub/data.bin", false)]
    [InlineData("/mnt/has space/sub/file.txt", true)]
    public void ParseReadOnlyPath_HandlesVfsAndSuperblockAndSubmounts(string path, bool expectedReadOnly)
    {
        var actual = ReadOnlyMountDetector.ParseReadOnlyPath(path, SampleMountInfo);
        Assert.Equal(expectedReadOnly, actual);
    }

    [Fact]
    public void ParseReadOnlyPath_StackedMounts_UsesTopmostMount_RoOverRw()
    {
        const string mountInfo = """
            100 10 8:1 / /mnt/stacked rw,relatime - ext4 /dev/sda1 rw
            101 100 8:2 / /mnt/stacked ro,relatime - ext4 /dev/sdb1 ro
            """;

        Assert.True(ReadOnlyMountDetector.ParseReadOnlyPath("/mnt/stacked/file.txt", mountInfo));
    }

    [Fact]
    public void ParseReadOnlyPath_StackedMounts_UsesTopmostMount_RwOverRo()
    {
        const string mountInfo = """
            100 10 8:1 / /mnt/stacked ro,relatime - ext4 /dev/sda1 ro
            101 100 8:2 / /mnt/stacked rw,relatime - ext4 /dev/sdb1 rw
            """;

        Assert.False(ReadOnlyMountDetector.ParseReadOnlyPath("/mnt/stacked/file.txt", mountInfo));
    }

    [Fact]
    public void ParseReadOnlyPath_StackedMounts_OutOfOrderParentChain_UsesChild()
    {
        const string mountInfo = """
            201 200 8:2 / /mnt/stacked rw,relatime - ext4 /dev/sdb1 rw
            200 10 8:1 / /mnt/stacked ro,relatime - ext4 /dev/sda1 ro
            """;

        Assert.False(ReadOnlyMountDetector.ParseReadOnlyPath("/mnt/stacked/file.txt", mountInfo));
    }
}
