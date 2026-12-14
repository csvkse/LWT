using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Infrastructure.Features.Plugins;
using LinuxWebTool.IntegrationTests.Support;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace LinuxWebTool.IntegrationTests;

/// <summary>
/// 测试宿主隔离门禁（RCA §12.3 IT-1 / IT-3）：
/// - Testing 环境不得自动拉起或 JIT 编译任何真实插件；
/// - 插件根目录必须来自 Data:Directory / Plugins:Root 配置，绝不允许落回测试 bin/。
/// </summary>
public sealed class PluginTestingIsolationTests
{
    /// <summary>测试程序集输出目录下的插件数据目录（历史遗留路径，必须保持零新增）。</summary>
    private static string BinPluginsDir => Path.Combine(AppContext.BaseDirectory, "data", "plugins");

    private static HashSet<string> SnapshotBinPlugins()
    {
        if (!Directory.Exists(BinPluginsDir)) return new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        var entries = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var dir in Directory.GetDirectories(BinPluginsDir, "*", SearchOption.AllDirectories))
        {
            entries.Add(dir);
        }
        foreach (var file in Directory.GetFiles(BinPluginsDir, "*", SearchOption.AllDirectories))
        {
            entries.Add(file);
        }
        return entries;
    }

    [Fact]
    public async Task IntegrationHost_Testing_DoesNotAutoStartOrCompilePlugins()
    {
        var before = SnapshotBinPlugins();

        var app = await TestServerFixture.GetAppAsync();
        var manager = app.Services.GetRequiredService<IPluginManager>();
        var plugins = await manager.GetAllAsync();

        // 1. Testing 宿主默认不自启：不得有 Running 状态（尤其 Go 源编译插件）。
        var running = plugins.Where(p => p.State == PluginState.Running).Select(p => p.Id).ToArray();
        Assert.True(running.Length == 0, "Testing 宿主不得自动拉起插件，实际运行中: " + string.Join(", ", running));

        // 2. 测试 bin/ 下的插件目录不得新增 .cache 构建目录或 *.exe 产物。
        var after = SnapshotBinPlugins();
        var added = after.Except(before, StringComparer.OrdinalIgnoreCase).ToArray();

        var addedCaches = added.Where(p => p.Contains($"{Path.DirectorySeparatorChar}.cache", StringComparison.OrdinalIgnoreCase)
                                            || p.EndsWith($"{Path.DirectorySeparatorChar}.cache", StringComparison.OrdinalIgnoreCase)).ToArray();
        var addedExes = added.Where(p => p.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)).ToArray();

        Assert.True(addedCaches.Length == 0, "测试运行不得在 bin/ 下新增 .cache 构建目录: " + string.Join(", ", addedCaches));
        Assert.True(addedExes.Length == 0, "测试运行不得在 bin/ 下新增可执行产物: " + string.Join(", ", addedExes));
    }

    [Fact]
    public async Task PluginsRoot_HonorsDataDirectoryAndPluginsRootConfiguration()
    {
        var app = await TestServerFixture.GetAppAsync();
        var manager = app.Services.GetRequiredService<PluginManager>();

        // IT-3: 组合根必须把插件根目录锚定到测试临时数据目录下的 plugins。
        var expectedRoot = Path.GetFullPath(Path.Combine(TestServerFixture.DataDirectory, "plugins"));
        Assert.Equal(expectedRoot, Path.GetFullPath(manager.PluginsRoot), ignoreCase: OperatingSystem.IsWindows());

        // 不得回落到测试 bin/ 的 data/plugins。
        var binRoot = Path.GetFullPath(BinPluginsDir);
        Assert.NotEqual(binRoot, Path.GetFullPath(manager.PluginsRoot), OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal);
        Assert.False(Path.GetFullPath(manager.PluginsRoot).StartsWith(binRoot, StringComparison.OrdinalIgnoreCase),
            "插件根目录不得位于测试输出目录内");

        // 目录结构落在隔离目录中。
        Assert.True(Directory.Exists(manager.PluginsRoot), "插件根目录必须已创建");
    }
}
