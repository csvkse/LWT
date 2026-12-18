using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Infrastructure.Features.Plugins.Storage;
using LinuxWebTool.Infrastructure.Shared.Persistence;
using LinuxWebTool.WebHost.Features.Plugins.Routes;
using Microsoft.AspNetCore.Http;
using Microsoft.Data.Sqlite;
using Xunit;

namespace LinuxWebTool.UnitTests;

public sealed class WorkbenchPreferencePersistenceTests
{
    [Fact]
    public async Task WorkbenchPref_RoundTrip_IsPerPluginAndSurvivesReload()
    {
        using var env = new TestEnvironment();
        var store = new PluginPreferenceStore(env.Factory);

        Assert.Null(await store.GetWorkbenchPrefAsync("plugin-a"));

        await store.SetWorkbenchPrefAsync("plugin-a", "{\"colorPreset\":\"cyber\"}");
        await store.SetWorkbenchPrefAsync("plugin-b", "{\"colorPreset\":\"amber\"}");

        Assert.Equal("{\"colorPreset\":\"cyber\"}", await store.GetWorkbenchPrefAsync("plugin-a"));
        Assert.Equal("{\"colorPreset\":\"amber\"}", await store.GetWorkbenchPrefAsync("plugin-b"));

        var reloaded = new PluginPreferenceStore(env.Factory);
        Assert.Equal("{\"colorPreset\":\"cyber\"}", await reloaded.GetWorkbenchPrefAsync("plugin-a"));

        await reloaded.SetWorkbenchPrefAsync("plugin-a", "{\"colorPreset\":\"midnight\"}");
        Assert.Equal("{\"colorPreset\":\"midnight\"}", await reloaded.GetWorkbenchPrefAsync("plugin-a"));
        Assert.Equal("{\"colorPreset\":\"amber\"}", await reloaded.GetWorkbenchPrefAsync("plugin-b"));
    }

    [Fact]
    public async Task WorkbenchPref_Controller_ValidatesPluginIdAndJson()
    {
        using var env = new TestEnvironment();
        var store = new PluginPreferenceStore(env.Factory);
        var controller = new PluginsController(null!);

        var invalidId = await controller.SaveWorkbenchPreference(store, "../bad", new WorkbenchPreferenceUpdateRequest { ConfigJson = "{}" });
        Assert.Equal(400, Assert.IsAssignableFrom<IStatusCodeHttpResult>(invalidId).StatusCode);

        var invalidJson = await controller.SaveWorkbenchPreference(store, "plugin-a", new WorkbenchPreferenceUpdateRequest { ConfigJson = "{not-json" });
        Assert.Equal(400, Assert.IsAssignableFrom<IStatusCodeHttpResult>(invalidJson).StatusCode);
        Assert.Null(await store.GetWorkbenchPrefAsync("plugin-a"));

        var saved = await controller.SaveWorkbenchPreference(store, "plugin-a", new WorkbenchPreferenceUpdateRequest { ConfigJson = "{\"colorPreset\":\"follow\"}" });
        Assert.Equal(200, Assert.IsAssignableFrom<IStatusCodeHttpResult>(saved).StatusCode);

        var loaded = await controller.GetWorkbenchPreference(store, "plugin-a");
        Assert.Equal(200, Assert.IsAssignableFrom<IStatusCodeHttpResult>(loaded).StatusCode);
        var value = Assert.IsAssignableFrom<IValueHttpResult>(loaded).Value as WorkbenchPreferenceDto;
        Assert.NotNull(value);
        Assert.Equal("plugin-a", value!.PluginId);
        Assert.Equal("{\"colorPreset\":\"follow\"}", value.ConfigJson);
    }

    private sealed class TestEnvironment : IDisposable
    {
        public TestEnvironment()
        {
            BaseDir = Path.Combine(Path.GetTempPath(), "lwt_workbench_pref_test_" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(BaseDir);
            var dbPath = Path.Combine(BaseDir, "linuxweb.db");
            Factory = DbSetup.CreateFactory($"Data Source={dbPath}");
            DbSetup.Initialize(Factory);
        }

        public string BaseDir { get; }
        public DbConnectionFactory Factory { get; }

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
