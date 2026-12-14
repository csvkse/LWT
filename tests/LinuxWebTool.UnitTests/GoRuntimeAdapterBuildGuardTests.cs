using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Infrastructure.Features.Plugins.Adapters;
using Xunit;

namespace LinuxWebTool.UnitTests;

public class GoRuntimeAdapterBuildGuardTests
{
    private static PluginManifest Manifest(string id, string? targetOs = null) => new()
    {
        Id = id,
        Name = id,
        Entrypoint = "cmd/main.go",
        Runtime = PluginRuntime.Go,
        Build = targetOs == null ? null : new PluginBuildSpec { TargetOs = targetOs }
    };

    [Fact]
    public void ResolveTargetOs_Default_IsLinux()
    {
        Assert.Equal("linux", GoRuntimeAdapter.ResolveTargetOs(Manifest("demo")));
        Assert.Equal("linux", GoRuntimeAdapter.ResolveTargetOs(Manifest("demo", " ")));
    }

    [Fact]
    public void ResolveTargetOs_NormalizesDeclaredValue()
    {
        Assert.Equal("windows", GoRuntimeAdapter.ResolveTargetOs(Manifest("demo", " Windows ")));
    }

    [Fact]
    public void CanBuildLocally_RejectsCrossPlatformByDefault()
    {
        Assert.False(GoRuntimeAdapter.CanBuildLocally("linux", "windows"));
        Assert.False(GoRuntimeAdapter.CanBuildLocally("linux", "darwin", allowCrossPlatformBuild: false));
    }

    [Fact]
    public void CanBuildLocally_AllowsSamePlatformAndExplicitOverride()
    {
        Assert.True(GoRuntimeAdapter.CanBuildLocally("linux", "linux"));
        Assert.True(GoRuntimeAdapter.CanBuildLocally("linux", "windows", allowCrossPlatformBuild: true));
    }

    [Fact]
    public void EnsureLocalBuildSupported_CrossPlatform_ThrowsWithoutTouchingDisk()
    {
        // UT-1: 宿主非 linux 时，targetOs=linux 的插件必须抛专用异常且不产生任何磁盘副作用。
        if (string.Equals(GoRuntimeAdapter.ResolveHostOs(), "linux", StringComparison.OrdinalIgnoreCase))
        {
            // 宿主即目标平台，无法构造跨平台场景：直接断言同平台放行且不抛。
            GoRuntimeAdapter.EnsureLocalBuildSupported(Manifest("demo", "linux"));
            return;
        }

        var pluginDir = Path.Combine(Path.GetTempPath(), "lwt_ut1_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(Path.Combine(pluginDir, "cmd", "socks5-forwarder"));
        File.WriteAllText(Path.Combine(pluginDir, "cmd", "socks5-forwarder", "main.go"), "package main\nfunc main() {}\n");
        var manifest = new PluginManifest
        {
            Id = "socks5-forwarder",
            Name = "socks5-forwarder",
            Runtime = PluginRuntime.Go,
            Entrypoint = "cmd/socks5-forwarder/main.go",
            Build = new PluginBuildSpec { TargetOs = "linux" }
        };

        try
        {
            var ex = Assert.Throws<PluginTargetPlatformUnsupportedException>(() => GoRuntimeAdapter.EnsureLocalBuildSupported(manifest));
            Assert.Equal("socks5-forwarder", ex.PluginId);
            Assert.Equal("linux", ex.TargetOs);
            Assert.Equal(GoRuntimeAdapter.ResolveHostOs(), ex.HostOs);
            Assert.Contains("LWT_ALLOW_CROSS_PLATFORM_PLUGIN_BUILD", ex.Message);

            // 未落盘：不得创建 .cache 构建目录，也不得产出任何可执行文件。
            Assert.False(Directory.Exists(Path.Combine(pluginDir, ".cache")), "平台守卫不得创建构建缓存目录");
            Assert.Empty(Directory.GetFiles(pluginDir, "*.exe", SearchOption.AllDirectories));
            Assert.Empty(Directory.GetFiles(pluginDir, "socks5-forwarder", SearchOption.AllDirectories));
        }
        finally
        {
            try { Directory.Delete(pluginDir, true); } catch { }
        }
    }

    [Fact]
    public void VerifyBuildArtifact_ExitZeroButArtifactVanished_ThrowsDedicatedException()
    {
        // UT-4: 编译报告成功但产物被外部删除（杀软隔离）必须抛专用异常，不得静默通过。
        var dir = Path.Combine(Path.GetTempPath(), "lwt_ut4_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var target = Path.Combine(dir, "socks5-forwarder.exe");
            var ex = Assert.Throws<BuildArtifactVanishedException>(() => GoRuntimeAdapter.VerifyBuildArtifact(target, 0, "go: build ok"));
            Assert.Equal(target, ex.TargetBinary);
            Assert.Contains("杀毒软件", ex.Message);

            // 空文件同样视为产物消失。
            File.WriteAllBytes(target, []);
            Assert.Throws<BuildArtifactVanishedException>(() => GoRuntimeAdapter.VerifyBuildArtifact(target, 0, null));

            // 有内容且退出码 0 才算成功。
            File.WriteAllBytes(target, [1, 2, 3, 4]);
            GoRuntimeAdapter.VerifyBuildArtifact(target, 0, null);

            // 非 0 退出码必须报编译失败（含退出码与输出）。
            var fail = Assert.Throws<InvalidOperationException>(() => GoRuntimeAdapter.VerifyBuildArtifact(target, 2, "compile error"));
            Assert.Contains("ExitCode 2", fail.Message);
            Assert.Contains("compile error", fail.Message);
        }
        finally
        {
            try { Directory.Delete(dir, true); } catch { }
        }
    }

    [Fact]
    public void BuildGoBuildArguments_DevelopmentKeepsSymbols()
    {
        var args = GoRuntimeAdapter.BuildGoBuildArguments("/cache/out", "./cmd/app", GoBuildProfile.Development);
        Assert.Equal("build -o \"/cache/out\" ./cmd/app", args);
        Assert.DoesNotContain("-ldflags", args);
    }

    [Fact]
    public void BuildGoBuildArguments_ReleaseStripsSymbols()
    {
        var args = GoRuntimeAdapter.BuildGoBuildArguments("/cache/out", "./cmd/app", GoBuildProfile.Release);
        Assert.Equal("build -ldflags \"-s -w\" -o \"/cache/out\" ./cmd/app", args);
    }

    [Fact]
    public void ResolveBinaryFileName_UsesPluginIdNotGenericAppName()
    {
        Assert.Equal("socks5-forwarder.exe", GoRuntimeAdapter.ResolveBinaryFileName(Manifest("socks5-forwarder"), isWindows: true));
        Assert.Equal("socks5-forwarder", GoRuntimeAdapter.ResolveBinaryFileName(Manifest("socks5-forwarder"), isWindows: false));
        Assert.Equal("plugin.exe", GoRuntimeAdapter.ResolveBinaryFileName(Manifest("///"), isWindows: true));
    }

    [Fact]
    public void ResolveCacheDirectoryName_IsPlatformScoped()
    {
        Assert.Equal("linux-amd64", GoRuntimeAdapter.ResolveCacheDirectoryName("Linux", "AMD64"));
    }

    [Fact]
    public void Stamp_RoundTripsAndRejectsLegacyFormat()
    {
        var sha = new string('a', 64);
        var stamp = GoRuntimeAdapter.FormatStamp(12345, sha, 4096);

        Assert.True(GoRuntimeAdapter.TryParseStamp(stamp, out var combined, out var parsedSha, out var length));
        Assert.Equal(12345, combined);
        Assert.Equal(sha, parsedSha);
        Assert.Equal(4096, length);

        Assert.False(GoRuntimeAdapter.TryParseStamp("12345", out _, out _, out _));
        Assert.False(GoRuntimeAdapter.TryParseStamp($"12345|{sha}|", out _, out _, out _));
    }
}
