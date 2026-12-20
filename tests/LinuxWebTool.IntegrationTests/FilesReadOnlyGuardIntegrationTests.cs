using LinuxWebTool.WebHost.Features.Files.Adapters;
using LinuxWebTool.WebHost.Features.Files.Factories;
using LinuxWebTool.WebHost.Features.Files.Routes;
using LinuxWebTool.WebHost.Features.Files.Services;
using Microsoft.AspNetCore.Http;
using Xunit;

namespace LinuxWebTool.IntegrationTests;

public sealed class FilesReadOnlyGuardIntegrationTests
{
    [Fact]
    public void LinuxStatvfs_MatchesLiveMounts_WhenPresent()
    {
        if (!OperatingSystem.IsLinux() || !Environment.Is64BitProcess) return;

        // 校验可写目录 /tmp 一定非只读
        Assert.True(LinuxStatxHelper.TryIsReadOnlyMount(Path.GetTempPath(), out var tmpRo));
        Assert.False(tmpRo);

        // 对尚不存在的子路径应自动回溯最近已存在父目录
        var nonexistent = Path.Combine(Path.GetTempPath(), "lwt-statvfs-nonexistent-" + Guid.NewGuid().ToString("N"), "child.txt");
        Assert.True(LinuxStatxHelper.TryIsReadOnlyMount(nonexistent, out var nonExistRo));
        Assert.False(nonExistRo);

        // 若当前宿主存在已知只读 CIFS 挂载点，验证与 mountinfo 判定一致
        const string sampleRoMount = "/data/lwt/rd/r7fn/BackUp/D/D";
        if (Directory.Exists(sampleRoMount))
        {
            Assert.True(LinuxStatxHelper.TryIsReadOnlyMount(sampleRoMount, out var roFlag));
            Assert.Equal(ReadOnlyMountDetector.IsReadOnlyPath(sampleRoMount), roFlag);
        }
    }

    [Fact]
    public void GuardWritePaths_AllowsDockerTargetAndRejectsOnlyInvalidWritePaths()
    {
        if (!OperatingSystem.IsLinux()) return;

        // docker: 目标由 DockerContainerFileSystemAdapter 使用 /proc/<pid>/mountinfo 独立校验，控制器层应放行
        Assert.Null(ReadOnlyMountDetector.GuardWritePaths("docker:abc123", "/etc"));

        // 可写目录放行
        Assert.Null(ReadOnlyMountDetector.GuardWritePaths("container", Path.GetTempPath()));

        // 空路径忽略
        Assert.Null(ReadOnlyMountDetector.GuardWritePaths("container", "", "   ", null));

        // 统一错误码与 HTTP 状态码契约
        var forbidden = ReadOnlyMountDetector.ForbiddenResult();
        var status = Assert.IsAssignableFrom<IStatusCodeHttpResult>(forbidden);
        Assert.Equal(StatusCodes.Status403Forbidden, status.StatusCode);
    }

    [Fact]
    public void GuardWritePaths_BlocksSymlinkPointingIntoReadOnlyMount_WhenAvailable()
    {
        if (!OperatingSystem.IsLinux() || !Environment.Is64BitProcess) return;

        const string sampleRoMount = "/data/lwt/rd/r7fn/BackUp/D/D";
        if (!Directory.Exists(sampleRoMount) || !ReadOnlyMountDetector.IsReadOnlyPath(sampleRoMount))
        {
            return;
        }

        var tempDir = Path.Combine(Path.GetTempPath(), "lwt-ro-symlink-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            var linkPath = Path.Combine(tempDir, "link-to-ro");
            Directory.CreateSymbolicLink(linkPath, sampleRoMount);

            // linkPath 的路径前缀在 rw /tmp 下，但符号链接指向 RO 挂载点，statvfs 兜底必须拦住
            var blocked = ReadOnlyMountDetector.GuardWritePaths("container", linkPath);
            Assert.NotNull(blocked);
            var status = Assert.IsAssignableFrom<IStatusCodeHttpResult>(blocked);
            Assert.Equal(StatusCodes.Status403Forbidden, status.StatusCode);
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }
}
