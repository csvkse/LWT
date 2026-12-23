using LinuxWebTool.Infrastructure.Features.RemoteHost.Adapters;
using LinuxWebTool.Infrastructure.Features.RemoteHost.Metrics;
using Xunit;

namespace LinuxWebTool.UnitTests;

public sealed class RemoteHostS8CompatibilityUnitTests
{
    [Fact]
    public void ParseLsOutput_SupportsGnuBusyBoxBsdAndSpecialNames()
    {
        const string output = """
total 24
drwxr-xr-x 2 root root 4096 Dec 23 12:00 etc
-rw-r--r-- 1 u0_a60 u0_a60 1234 Dec 23 12:00 中文 文件.txt
-rw-r--r-- 1 root root 10 2026-12-23 12:00 iso.txt
lrwxrwxrwx 1 root root 12 Dec 23 12:00 link -> /target
drwxr-xr-x@ 3 user staff 96 Dec 23 12:00 bsd-dir
-rw-r--r-- 1 root root 5 Dec 23 12:00 .hidden
""";
        var entries = SshExecRemoteFileSystem.ParseLsOutput(output, "/tmp");

        Assert.True(entries[0].IsDirectory);
        Assert.Equal("bsd-dir", entries[0].Name);
        Assert.Equal("/tmp/bsd-dir", entries[0].Path);
        Assert.Equal("drwxr-xr-x", entries[0].Permissions);

        Assert.Contains(entries, e => e.Name == "中文 文件.txt" && !e.IsDirectory && e.Size == 1234);
        Assert.Contains(entries, e => e.Name == "iso.txt" && e.Size == 10);
        Assert.Contains(entries, e => e.Name == "link" && e.Permissions.StartsWith('l'));
        Assert.Contains(entries, e => e.Name == ".hidden");
    }

    [Fact]
    public void ParseDirectoryOutput_IgnoresWarnAndLsMarkers()
    {
        const string output = """
@@LS@@
d|4096|1698567890|755|var
ERR:PERMISSION_DENIED
""";
        var entries = SshExecRemoteFileSystem.ParseDirectoryOutput(output, "/");
        Assert.Single(entries);
        Assert.Equal("var", entries[0].Name);
        Assert.True(entries[0].IsDirectory);
    }

    [Fact]
    public void ShellProbe_ParsesTermuxAndFallbackShellPaths()
    {
        Assert.Contains("sh", SshExecRemoteFileSystem.ShellCandidates);
        Assert.Contains("/system/bin/sh", SshExecRemoteFileSystem.ShellCandidates);
        Assert.Equal("/data/data/com.termux/files/usr/bin/sh",
            SshExecRemoteFileSystem.ParseShellProbeOutput("/data/data/com.termux/files/usr/bin/sh\n"));
        Assert.Equal("/system/bin/sh", SshExecRemoteFileSystem.ParseShellProbeOutput("ERR:warn\r\n/system/bin/sh\r\n"));
        Assert.Null(SshExecRemoteFileSystem.ParseShellProbeOutput(""));
    }

    [Fact]
    public void MetricsParser_HandlesWarningsAndMemAvailableFallback()
    {
        const string output = """
@@SECTION:cpu@@
first 100 40
second 200 80
cores:4
@@SECTION:meminfo@@
MemTotal:       1000 kB
MemFree:         200 kB
Buffers:         100 kB
Cached:          200 kB
@@SECTION:loadavg@@
0.50 0.40 0.30 1/100 123
@@SECTION:uptime@@
100.50 200.00
@@SECTION:disk@@
@@WARN:disk:tool_missing@@
@@SECTION:net@@
@@WARN:net:unreadable@@
@@SECTION:temp@@
@@WARN:temp:unreadable@@
@@SECTION:os@@
android
Linux 6.1
@@SECTION:end@@
""";
        var parsed = RemoteHostMetricsParser.Parse(output);
        Assert.True(parsed.Partial);
        Assert.Contains(parsed.Metrics, m => m.Kind == "cpu" && m.Value is double v && Math.Abs(v - 60) < 0.1);
        Assert.Contains(parsed.Metrics, m => m.Kind == "memory" && m.Value is double v && Math.Abs(v - 50) < 0.1);
        Assert.Contains(parsed.Metrics, m => m.Kind == "load");
        Assert.Contains(parsed.Metrics, m => m.Kind == "uptime");
        Assert.Contains("disk_tool_missing", parsed.Warnings);
        Assert.Contains("net_unreadable", parsed.Warnings);
        Assert.Contains("temp_unreadable", parsed.Warnings);
    }

    [Fact]
    public void ResilientFileSystem_InvalidateDegradedState_IsSafe()
    {
        var hostId = Guid.NewGuid().ToString("N");
        ResilientRemoteFileSystem.InvalidateDegradedState(hostId);
        Assert.False(ResilientRemoteFileSystem.IsHostSftpDegraded(hostId));
        Assert.Null(ResilientRemoteFileSystem.GetDegradedReason(hostId));
    }
}
