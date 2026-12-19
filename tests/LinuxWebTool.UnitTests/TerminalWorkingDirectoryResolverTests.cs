using LinuxWebTool.Infrastructure.Features.Terminal.Platform;
using Xunit;

namespace LinuxWebTool.UnitTests;

public sealed class TerminalWorkingDirectoryResolverTests
{
    [Theory]
    [InlineData("/app/data/runtime/releases/slot-cli-20261219080908-l3-abc/bin", true)]
    [InlineData("/app/data/runtime/releases/slot-1", true)]
    [InlineData("/app/data/runtime/releases", true)]
    [InlineData("/app/data/runtime/releases/", true)]
    [InlineData(@"C:\lwt\data\runtime\releases\slot-1\bin", true)]
    [InlineData("/app/data/runtime/current", false)]
    [InlineData("/app", false)]
    [InlineData("/root", false)]
    [InlineData("", false)]
    [InlineData(null, false)]
    public void IsRuntimeSlotPath_DetectsReleaseSlots(string? path, bool expected)
    {
        Assert.Equal(expected, TerminalWorkingDirectoryResolver.IsRuntimeSlotPath(path));
    }

    [Fact]
    public void ResolveLinux_PrefersValidConfiguredDirectory()
    {
        var accessible = new HashSet<string>(StringComparer.Ordinal) { "/data/lwt/works", "/root", "/app", "/" };

        var resolved = TerminalWorkingDirectoryResolver.ResolveLinux(
            configured: "/data/lwt/works",
            homeDir: "/root",
            currentDir: "/app/data/runtime/releases/slot-1/bin",
            isAccessibleDirectory: accessible.Contains);

        Assert.Equal("/data/lwt/works", resolved);
    }

    [Fact]
    public void ResolveLinux_IgnoresSlotOrRelativeOrMissingConfiguredDirectory_AndUsesHome()
    {
        var accessible = new HashSet<string>(StringComparer.Ordinal)
        {
            "/app/data/runtime/releases/slot-1/bin",
            "/home/dev",
            "/root",
            "/app",
            "/"
        };

        foreach (var badConfig in new[]
                 {
                     "/app/data/runtime/releases/slot-1/bin",
                     "relative/path",
                     "/does/not/exist"
                 })
        {
            var resolved = TerminalWorkingDirectoryResolver.ResolveLinux(
                configured: badConfig,
                homeDir: "/home/dev",
                currentDir: "/app/data/runtime/releases/slot-1/bin",
                isAccessibleDirectory: accessible.Contains);

            Assert.Equal("/home/dev", resolved);
        }
    }

    [Fact]
    public void ResolveLinux_FallsBackThroughRootThenAppThenSlash_SkippingSlotPaths()
    {
        var onlyRoot = new HashSet<string>(StringComparer.Ordinal) { "/root", "/app", "/" };
        Assert.Equal("/root", TerminalWorkingDirectoryResolver.ResolveLinux(
            configured: null,
            homeDir: "/app/data/runtime/releases/slot-1/bin",
            currentDir: "/app/data/runtime/releases/slot-1/bin",
            isAccessibleDirectory: onlyRoot.Contains));

        var onlyApp = new HashSet<string>(StringComparer.Ordinal) { "/app", "/" };
        Assert.Equal("/app", TerminalWorkingDirectoryResolver.ResolveLinux(
            configured: null,
            homeDir: null,
            currentDir: "/app/data/runtime/releases/slot-1/bin",
            isAccessibleDirectory: onlyApp.Contains));

        var onlySlash = new HashSet<string>(StringComparer.Ordinal) { "/" };
        Assert.Equal("/", TerminalWorkingDirectoryResolver.ResolveLinux(
            configured: null,
            homeDir: "/missing-home",
            currentDir: "/app/data/runtime/releases/slot-1/bin",
            isAccessibleDirectory: onlySlash.Contains));
    }

    [Fact]
    public void ResolveNonLinux_PrefersConfiguredThenUserProfile_SkippingSlotPaths()
    {
        var slotPath = Path.GetFullPath(Path.Combine(Path.GetTempPath(), "data", "runtime", "releases", "slot-1", "bin"));
        var home = Path.GetFullPath(Path.Combine(Path.GetTempPath(), "lwt-home"));
        var custom = Path.GetFullPath(Path.Combine(Path.GetTempPath(), "lwt-custom"));
        var accessible = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { slotPath, home, custom };

        Assert.Equal(custom, TerminalWorkingDirectoryResolver.ResolveNonLinux(
            configured: custom,
            userProfile: home,
            currentDir: slotPath,
            isAccessibleDirectory: accessible.Contains));

        Assert.Equal(home, TerminalWorkingDirectoryResolver.ResolveNonLinux(
            configured: slotPath,
            userProfile: home,
            currentDir: slotPath,
            isAccessibleDirectory: accessible.Contains));
    }
}
