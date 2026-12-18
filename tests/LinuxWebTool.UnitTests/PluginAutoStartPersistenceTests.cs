using System.Text.Json;
using System.Text.Json.Nodes;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Infrastructure.Features.Plugins;
using LinuxWebTool.Infrastructure.Features.Plugins.Storage;
using LinuxWebTool.Infrastructure.Shared.Persistence;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace LinuxWebTool.UnitTests;

public sealed class PluginAutoStartPersistenceTests
{
    [Fact]
    public async Task SetAutoStartAsync_PersistsOverride_AcrossManifestResetAndReload()
    {
        using var env = new TestEnvironment();
        var manager = env.CreateManager();
        var pluginId = "autostart-persistence-test";

        await manager.CreateOrUpdateAsync(new PluginCreateOrUpdateRequest
        {
            Manifest = new PluginManifest
            {
                Id = pluginId,
                Name = "AutoStart Persistence Test",
                Profile = PluginProfile.Resident,
                Runtime = PluginRuntime.Node,
                Entrypoint = "main.js",
                Supervision = new PluginSupervisionConfig { AutoStart = false }
            }
        });

        var manifestPath = Path.Combine(env.PluginsRoot, pluginId, "plugin.json");
        var originalManifest = await File.ReadAllTextAsync(manifestPath);
        var manualStopPath = Path.Combine(env.PluginsRoot, pluginId, ".manual_stop");
        await File.WriteAllTextAsync(manualStopPath, "stopped");

        Assert.True(await manager.SetAutoStartAsync(pluginId, true));

        // 用户偏好与只读清单解耦：设置自启不应改写 plugin.json，且应清除人工停止标记。
        Assert.Equal(originalManifest, await File.ReadAllTextAsync(manifestPath));
        Assert.False(File.Exists(manualStopPath));

        // 模拟容器重启/部署覆盖 plugin.json 回初始 autoStart: false。
        await File.WriteAllTextAsync(manifestPath, SetManifestAutoStart(originalManifest, false));

        var detail = await manager.GetByIdAsync(pluginId);
        Assert.NotNull(detail);
        Assert.True(detail!.AutoStart);
        Assert.True(detail.Manifest.Supervision!.AutoStart);

        var listed = (await manager.GetAllAsync()).Single(p => p.Id == pluginId);
        Assert.True(listed.AutoStart);
        Assert.True(listed.Manifest.Supervision!.AutoStart);

        // 重新加载数据库仓储与 PluginManager，偏好仍为 true。
        var reloadedStore = new PluginPreferenceStore(env.Factory);
        Assert.True(await reloadedStore.GetAutoStartOverrideAsync(pluginId));
        Assert.True((await reloadedStore.GetAutoStartOverridesAsync())[pluginId]);

        var reloadedManager = env.CreateManager(reloadedStore);
        var reloadedDetail = await reloadedManager.GetByIdAsync(pluginId);
        Assert.NotNull(reloadedDetail);
        Assert.True(reloadedDetail!.AutoStart);

        // 反向场景：清单重置为 true 时，用户偏好 false 仍应优先。
        await File.WriteAllTextAsync(manifestPath, SetManifestAutoStart(originalManifest, true));
        Assert.True(await reloadedManager.SetAutoStartAsync(pluginId, false));

        var falseDetail = await reloadedManager.GetByIdAsync(pluginId);
        Assert.NotNull(falseDetail);
        Assert.False(falseDetail!.AutoStart);
        Assert.False(falseDetail.Manifest.Supervision!.AutoStart);

        var againStore = new PluginPreferenceStore(env.Factory);
        Assert.False(await againStore.GetAutoStartOverrideAsync(pluginId));
        var againManager = env.CreateManager(againStore);
        var againDetail = await againManager.GetByIdAsync(pluginId);
        Assert.NotNull(againDetail);
        Assert.False(againDetail!.AutoStart);
    }

    [Fact]
    public async Task StartupAutoStart_UsesUserOverride_AndStaysInSyncWithUi()
    {
        using var env = new TestEnvironment();
        var manager = env.CreateManager();
        var pluginId = "startup-autostart-override";
        await CreateResidentPluginAsync(manager, pluginId, manifestAutoStart: false);
        env.RemoveSeededPluginsExcept(pluginId);

        Assert.True(await manager.SetAutoStartAsync(pluginId, true));

        // 模拟容器部署/清单同步把 plugin.json 覆盖回默认 autoStart: false。
        var manifestPath = Path.Combine(env.PluginsRoot, pluginId, "plugin.json");
        var original = await File.ReadAllTextAsync(manifestPath);
        await File.WriteAllTextAsync(manifestPath, SetManifestAutoStart(original, false));

        await InvokeStartupAutoStartAsync(manager);

        var attempted = await manager.GetByIdAsync(pluginId);
        Assert.NotNull(attempted);
        Assert.True(attempted!.AutoStart);
        Assert.Equal(attempted.AutoStart, attempted.Manifest.Supervision!.AutoStart);
        // 命中缺少运行时适配器探针即证明开机自启流程确实尝试拉起该插件。
        Assert.Equal(PluginState.MissingRuntime, attempted.State);
    }

    [Fact]
    public async Task StartupAutoStart_SkipsPlugin_AfterUserSwitchesAutoStartToFalse()
    {
        using var env = new TestEnvironment();
        var manager = env.CreateManager();
        var pluginId = "startup-autostart-manual";
        await CreateResidentPluginAsync(manager, pluginId, manifestAutoStart: true);
        env.RemoveSeededPluginsExcept(pluginId);

        Assert.True(await manager.SetAutoStartAsync(pluginId, false));

        await InvokeStartupAutoStartAsync(manager);

        var detail = await manager.GetByIdAsync(pluginId);
        Assert.NotNull(detail);
        Assert.False(detail!.AutoStart);
        Assert.Equal(PluginState.Stopped, detail.State);
    }

    [Fact]
    public async Task PluginPreferenceStore_AutoStartOverride_MigratesLegacyTable()
    {
        using var env = new TestEnvironment(initializeSchema: false);
        var dbPath = Path.Combine(env.BaseDir, "linuxweb.db");
        await using (var conn = new SqliteConnection($"Data Source={dbPath}"))
        {
            await conn.OpenAsync();
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = """
                CREATE TABLE plugin_user_pref (
                  PluginId TEXT PRIMARY KEY COLLATE NOCASE,
                  GroupId TEXT COLLATE NOCASE,
                  IsFavorite INTEGER NOT NULL DEFAULT 0,
                  PinToDock INTEGER NOT NULL DEFAULT 0,
                  ColorToken TEXT,
                  CustomIcon TEXT,
                  Alias TEXT,
                  SortOrder INTEGER NOT NULL DEFAULT 0,
                  UseCount INTEGER NOT NULL DEFAULT 0,
                  LastUsedAt TEXT
                );
                """;
            await cmd.ExecuteNonQueryAsync();
        }
        SqliteConnection.ClearAllPools();

        var factory = DbSetup.CreateFactory($"Data Source={dbPath}");
        DbSetup.Initialize(factory);

        var store = new PluginPreferenceStore(factory);
        await store.SetAutoStartOverrideAsync("legacy-plugin", true);
        var reloaded = new PluginPreferenceStore(factory);
        Assert.True(await reloaded.GetAutoStartOverrideAsync("legacy-plugin"));
    }

    private static async Task CreateResidentPluginAsync(PluginManager manager, string pluginId, bool manifestAutoStart)
    {
        await manager.CreateOrUpdateAsync(new PluginCreateOrUpdateRequest
        {
            Manifest = new PluginManifest
            {
                Id = pluginId,
                Name = "Startup Override Test",
                Profile = PluginProfile.Resident,
                // 未知运行时：BuildInstanceDto 保持 Stopped，只有开机自启编排才会推进至 MissingRuntime。
                Runtime = (PluginRuntime)999,
                Entrypoint = "main.js",
                Supervision = new PluginSupervisionConfig { AutoStart = manifestAutoStart }
            }
        });
    }

    private static async Task InvokeStartupAutoStartAsync(PluginManager manager)
    {
        var method = typeof(PluginManager).GetMethod(
            "ExecuteStartupAutoStartAsync",
            System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic);
        Assert.NotNull(method);
        var arguments = method!.GetParameters()
            .Select(p => p.HasDefaultValue
                ? p.DefaultValue
                : p.ParameterType == typeof(CancellationToken)
                    ? (object)CancellationToken.None
                    : null)
            .ToArray();
        var task = (Task)method.Invoke(manager, arguments)!;
        await task;
    }

    [Fact]
    public async Task PluginPreferenceStore_AutoStartOverride_SupportsUnsetAndReload()
    {
        using var env = new TestEnvironment();
        var store = new PluginPreferenceStore(env.Factory);

        Assert.Null(await store.GetAutoStartOverrideAsync("unset-plugin"));

        await store.SetAutoStartOverrideAsync("pref-plugin", true);
        var reloaded = new PluginPreferenceStore(env.Factory);
        Assert.True(await reloaded.GetAutoStartOverrideAsync("pref-plugin"));
        Assert.True((await reloaded.GetAutoStartOverridesAsync())["pref-plugin"]);

        await reloaded.SetAutoStartOverrideAsync("pref-plugin", false);
        var reloadedAgain = new PluginPreferenceStore(env.Factory);
        Assert.False(await reloadedAgain.GetAutoStartOverrideAsync("pref-plugin"));
        Assert.False((await reloadedAgain.GetAutoStartOverridesAsync())["pref-plugin"]);
    }

    private static string SetManifestAutoStart(string manifestJson, bool autoStart)
    {
        var root = JsonNode.Parse(manifestJson)!.AsObject();
        if (root["supervision"] is not JsonObject supervision)
        {
            supervision = new JsonObject();
            root["supervision"] = supervision;
        }

        supervision["autoStart"] = autoStart;
        return root.ToJsonString(new JsonSerializerOptions { WriteIndented = true }) + "\n";
    }

    private sealed class TestEnvironment : IDisposable
    {
        public TestEnvironment(bool initializeSchema = true)
        {
            BaseDir = Path.Combine(Path.GetTempPath(), "lwt_autostart_test_" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(BaseDir);
            var dbPath = Path.Combine(BaseDir, "linuxweb.db");
            Factory = DbSetup.CreateFactory($"Data Source={dbPath}");
            if (initializeSchema)
            {
                DbSetup.Initialize(Factory);
            }
        }

        public string BaseDir { get; }
        public string PluginsRoot => Path.Combine(BaseDir, "data", "plugins");
        public DbConnectionFactory Factory { get; }

        public void RemoveSeededPluginsExcept(string keepPluginId)
        {
            if (!Directory.Exists(PluginsRoot)) return;
            foreach (var dir in Directory.GetDirectories(PluginsRoot))
            {
                if (string.Equals(Path.GetFileName(dir), keepPluginId, StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                try { Directory.Delete(dir, recursive: true); } catch { }
            }
        }

        public PluginManager CreateManager(PluginPreferenceStore? store = null) =>
            new(
                BaseDir,
                PluginsRoot,
                NullLogger<PluginManager>.Instance,
                suppressAutoStart: false,
                preferenceStore: store ?? new PluginPreferenceStore(Factory));

        public void Dispose()
        {
            SqliteConnection.ClearAllPools();
            try
            {
                if (Directory.Exists(BaseDir)) Directory.Delete(BaseDir, true);
            }
            catch { }
        }
    }
}
