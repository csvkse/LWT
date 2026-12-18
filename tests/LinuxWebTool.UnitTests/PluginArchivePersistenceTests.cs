using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Infrastructure.Features.Plugins;
using LinuxWebTool.Infrastructure.Features.Plugins.Storage;
using LinuxWebTool.Infrastructure.Shared.Persistence;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace LinuxWebTool.UnitTests;

public sealed class PluginArchivePersistenceTests
{
    [Fact]
    public async Task IsArchived_DefaultsToFalse_AndRoundTrips()
    {
        using var env = new TestEnvironment();
        var store = new PluginPreferenceStore(env.Factory);

        var initial = await store.UpsertPluginPrefAsync("archive-roundtrip", new PluginUserPrefUpdateRequest { IsFavorite = true });
        Assert.False(initial.IsArchived);

        var archived = await store.UpsertPluginPrefAsync("archive-roundtrip", new PluginUserPrefUpdateRequest { IsArchived = true });
        Assert.True(archived.IsArchived);

        var reloaded = new PluginPreferenceStore(env.Factory);
        var bundle = await reloaded.GetBundleAsync();
        var pref = bundle.PluginPrefs.Single(p => p.PluginId == "archive-roundtrip");
        Assert.True(pref.IsArchived);

        var unarchived = await reloaded.UpsertPluginPrefAsync("archive-roundtrip", new PluginUserPrefUpdateRequest { IsArchived = false });
        Assert.False(unarchived.IsArchived);
        var bundleAgain = await new PluginPreferenceStore(env.Factory).GetBundleAsync();
        Assert.False(bundleAgain.PluginPrefs.Single(p => p.PluginId == "archive-roundtrip").IsArchived);
    }

    [Fact]
    public async Task IncrementalArchiveUpdate_PreservesOtherFields_AndOtherUpdatesPreserveArchive()
    {
        using var env = new TestEnvironment();
        var store = new PluginPreferenceStore(env.Factory);
        const string pluginId = "archive-incremental";

        var group = await store.CreateGroupAsync(new PluginGroupUpsertRequest { Name = "Group A" });
        await store.UpsertPluginPrefAsync(pluginId, new PluginUserPrefUpdateRequest
        {
            GroupId = group.Id,
            IsFavorite = true,
            PinToDock = true,
            Alias = "Alias A",
            ColorToken = "amber",
            SortOrder = 3
        });
        await store.SetAutoStartOverrideAsync(pluginId, true);

        // 仅归档：不得覆盖收藏/分组/自启等其它字段。
        var archived = await store.UpsertPluginPrefAsync(pluginId, new PluginUserPrefUpdateRequest { IsArchived = true });
        Assert.True(archived.IsArchived);
        Assert.True(archived.IsFavorite);
        Assert.True(archived.PinToDock);
        Assert.Equal(group.Id, archived.GroupId);
        Assert.Equal("Alias A", archived.Alias);
        Assert.Equal("amber", archived.ColorToken);
        Assert.Equal(3, archived.SortOrder);
        // 归档硬约束：自动关闭自启持久化值。
        Assert.False(await store.GetAutoStartOverrideAsync(pluginId));

        // 更新其它字段：不得覆盖归档状态，且自启保持关闭。
        var renamed = await store.UpsertPluginPrefAsync(pluginId, new PluginUserPrefUpdateRequest
        {
            Alias = "Alias B",
            IsFavorite = false,
            ClearGroup = true
        });
        Assert.True(renamed.IsArchived);
        Assert.Equal("Alias B", renamed.Alias);
        Assert.False(renamed.IsFavorite);
        Assert.Null(renamed.GroupId);
        Assert.False(await store.GetAutoStartOverrideAsync(pluginId));

        var reloaded = await new PluginPreferenceStore(env.Factory).GetBundleAsync();
        var persisted = reloaded.PluginPrefs.Single(p => p.PluginId == pluginId);
        Assert.True(persisted.IsArchived);
        Assert.Equal("Alias B", persisted.Alias);
    }

    [Fact]
    public async Task DeletePluginPrefAsync_RemovesArchivedState()
    {
        using var env = new TestEnvironment();
        var store = new PluginPreferenceStore(env.Factory);
        const string pluginId = "archive-delete";

        await store.UpsertPluginPrefAsync(pluginId, new PluginUserPrefUpdateRequest { IsArchived = true });
        await store.SetAutoStartOverrideAsync(pluginId, true);
        Assert.True((await store.GetBundleAsync()).PluginPrefs.Single(p => p.PluginId == pluginId).IsArchived);

        await store.DeletePluginPrefAsync(pluginId);

        var reloaded = new PluginPreferenceStore(env.Factory);
        var bundle = await reloaded.GetBundleAsync();
        Assert.DoesNotContain(bundle.PluginPrefs, p => p.PluginId == pluginId);
        Assert.Null(await reloaded.GetAutoStartOverrideAsync(pluginId));

        // 重装后重新写入偏好：归档状态不得保留。
        var reinstalled = await reloaded.UpsertPluginPrefAsync(pluginId, new PluginUserPrefUpdateRequest { Alias = "Reinstalled" });
        Assert.False(reinstalled.IsArchived);
        Assert.False((await new PluginPreferenceStore(env.Factory).GetBundleAsync())
            .PluginPrefs.Single(p => p.PluginId == pluginId).IsArchived);
    }

    [Fact]
    public async Task DeleteAsync_UninstallClearsArchive_SoReinstallStartsUnarchived()
    {
        using var env = new TestEnvironment();
        var store = new PluginPreferenceStore(env.Factory);
        var manager = env.CreateManager(store);
        const string pluginId = "archive-uninstall";

        await manager.CreateOrUpdateAsync(new PluginCreateOrUpdateRequest
        {
            Manifest = new PluginManifest
            {
                Id = pluginId,
                Name = "Archive Uninstall Test",
                Profile = PluginProfile.Resident,
                Runtime = (PluginRuntime)999,
                Entrypoint = "main.sh",
                Supervision = new PluginSupervisionConfig { AutoStart = false }
            }
        });
        await store.UpsertPluginPrefAsync(pluginId, new PluginUserPrefUpdateRequest { IsArchived = true, IsFavorite = true });

        Assert.True(await manager.DeleteAsync(pluginId));
        Assert.DoesNotContain((await store.GetBundleAsync()).PluginPrefs, p => p.PluginId == pluginId);

        await manager.CreateOrUpdateAsync(new PluginCreateOrUpdateRequest
        {
            Manifest = new PluginManifest
            {
                Id = pluginId,
                Name = "Archive Uninstall Test",
                Profile = PluginProfile.Resident,
                Runtime = (PluginRuntime)999,
                Entrypoint = "main.sh",
                Supervision = new PluginSupervisionConfig { AutoStart = false }
            }
        });
        var afterReinstall = await store.UpsertPluginPrefAsync(pluginId, new PluginUserPrefUpdateRequest { Alias = "Again" });
        Assert.False(afterReinstall.IsArchived);
    }

    [Fact]
    public async Task Archive_ForcesAutoStartOff_AndUnarchiveDoesNotReEnable()
    {
        using var env = new TestEnvironment();
        var store = new PluginPreferenceStore(env.Factory);
        const string pluginId = "archive-autostart";

        await store.SetAutoStartOverrideAsync(pluginId, true);
        Assert.True(await store.GetAutoStartOverrideAsync(pluginId));
        Assert.False(await store.IsPluginArchivedAsync(pluginId));

        await store.UpsertPluginPrefAsync(pluginId, new PluginUserPrefUpdateRequest { IsArchived = true });

        Assert.True(await store.IsPluginArchivedAsync(pluginId));
        Assert.True(await store.IsPluginArchivedAsync(pluginId.ToUpperInvariant()));
        Assert.Contains(pluginId, await store.GetArchivedPluginIdsAsync());
        Assert.False(await store.GetAutoStartOverrideAsync(pluginId));

        await store.UpsertPluginPrefAsync(pluginId, new PluginUserPrefUpdateRequest { IsArchived = false });

        Assert.False(await store.IsPluginArchivedAsync(pluginId));
        Assert.DoesNotContain(pluginId, await store.GetArchivedPluginIdsAsync());
        Assert.False(await store.GetAutoStartOverrideAsync(pluginId));
    }

    [Fact]
    public async Task ArchivedPlugin_IsRejectedByAllExecutionAndAutoStartEntrypoints()
    {
        using var env = new TestEnvironment();
        var store = new PluginPreferenceStore(env.Factory);
        var manager = env.CreateManager(store);
        const string pluginId = "archive-hard-guard";

        await manager.CreateOrUpdateAsync(new PluginCreateOrUpdateRequest
        {
            Manifest = new PluginManifest
            {
                Id = pluginId,
                Name = "Archive Hard Guard",
                Profile = PluginProfile.Resident,
                Runtime = (PluginRuntime)999,
                Entrypoint = "main.sh",
                Supervision = new PluginSupervisionConfig { AutoStart = true }
            }
        });

        await store.UpsertPluginPrefAsync(pluginId, new PluginUserPrefUpdateRequest { IsArchived = true });

        var detail = await manager.GetByIdAsync(pluginId);
        Assert.NotNull(detail);
        Assert.False(detail!.AutoStart);
        Assert.False(detail.Manifest.Supervision!.AutoStart);

        var listed = (await manager.GetAllAsync()).Single(p => p.Id == pluginId);
        Assert.False(listed.AutoStart);
        Assert.False(listed.Manifest.Supervision!.AutoStart);

        var (startOk, startErr) = await manager.StartWithResultAsync(pluginId);
        Assert.False(startOk);
        Assert.Contains("已归档", startErr);
        Assert.False(await manager.StartAsync(pluginId));
        Assert.False(await manager.RestartAsync(pluginId));
        Assert.False(await manager.SetAutoStartAsync(pluginId, true));

        var action = await manager.ExecuteActionAsync(new PluginActionRequest { PluginId = pluginId, Action = "status" });
        Assert.False(action.Success);
        Assert.Contains("已归档", action.Message);

        var debug = await manager.DebugRunAsync(pluginId, new PluginDebugRunRequest { Action = "status" });
        Assert.False(debug.Success);
        Assert.Contains("已归档", debug.Error);
    }

    [Fact]
    public async Task UnarchivedPlugin_CanStartAndExecuteAgain()
    {
        using var env = new TestEnvironment();
        var store = new PluginPreferenceStore(env.Factory);
        var manager = env.CreateManager(store);
        const string pluginId = "archive-roundtrip-run";

        await manager.CreateOrUpdateAsync(new PluginCreateOrUpdateRequest
        {
            Manifest = new PluginManifest
            {
                Id = pluginId,
                Name = "Archive Roundtrip Run",
                Profile = PluginProfile.Resident,
                Runtime = (PluginRuntime)999,
                Entrypoint = "main.sh",
                Supervision = new PluginSupervisionConfig { AutoStart = false }
            }
        });

        await store.UpsertPluginPrefAsync(pluginId, new PluginUserPrefUpdateRequest { IsArchived = true });
        Assert.False((await manager.StartWithResultAsync(pluginId)).Success);

        await store.UpsertPluginPrefAsync(pluginId, new PluginUserPrefUpdateRequest { IsArchived = false });

        var (startOk, startErr) = await manager.StartWithResultAsync(pluginId);
        Assert.False(startOk);
        Assert.DoesNotContain("已归档", startErr);

        var action = await manager.ExecuteActionAsync(new PluginActionRequest { PluginId = pluginId, Action = "status" });
        Assert.DoesNotContain("已归档", action.Message ?? "");

        var debug = await manager.DebugRunAsync(pluginId, new PluginDebugRunRequest { Action = "status" });
        Assert.DoesNotContain("已归档", debug.Error);
    }

    [Fact]
    public async Task ArchivePreference_LinksStopAndDisablesAutoStart_AndStartupSkipsArchived()
    {
        using var env = new TestEnvironment();
        var store = new PluginPreferenceStore(env.Factory);
        var manager = env.CreateManager(store);
        const string pluginId = "archive-controller-link";

        await manager.CreateOrUpdateAsync(new PluginCreateOrUpdateRequest
        {
            Manifest = new PluginManifest
            {
                Id = pluginId,
                Name = "Archive Controller Link",
                Profile = PluginProfile.Resident,
                Runtime = (PluginRuntime)999,
                Entrypoint = "main.sh",
                Supervision = new PluginSupervisionConfig { AutoStart = true }
            }
        });
        env.RemoveSeededPluginsExcept(pluginId);
        Assert.True(await manager.SetAutoStartAsync(pluginId, true));

        var controller = new LinuxWebTool.WebHost.Features.Plugins.Routes.PluginsController(manager);
        await controller.UpdatePluginPreference(store, pluginId, new PluginUserPrefUpdateRequest { IsArchived = true });

        Assert.True(await store.IsPluginArchivedAsync(pluginId));
        Assert.False(await store.GetAutoStartOverrideAsync(pluginId));
        Assert.True(File.Exists(Path.Combine(env.PluginsRoot, pluginId, ".manual_stop")));

        var detail = await manager.GetByIdAsync(pluginId);
        Assert.NotNull(detail);
        Assert.False(detail!.AutoStart);

        // 即使旧持久化值被手工写回 true，开机自启编排仍必须跳过已归档插件。
        await store.SetAutoStartOverrideAsync(pluginId, true);
        await InvokeStartupAutoStartAsync(manager);

        var afterStartup = await manager.GetByIdAsync(pluginId);
        Assert.NotNull(afterStartup);
        Assert.Equal(PluginState.Stopped, afterStartup!.State);
        Assert.False(afterStartup.AutoStart);
    }

    [Fact]
    public void LifecycleStateMachine_Active_AllowsAllActions()
    {
        foreach (var action in Enum.GetValues<PluginLifecycleAction>())
        {
            var decision = PluginLifecycleStateMachine.Evaluate(PluginGovernanceState.Active, action);
            Assert.True(decision.Allowed, $"Active should allow {action}");
            Assert.Null(decision.ReasonCode);
            Assert.Null(decision.Message);
        }
    }

    [Fact]
    public void LifecycleStateMachine_Archived_DecisionMatrix()
    {
        foreach (var action in Enum.GetValues<PluginLifecycleAction>())
        {
            var decision = PluginLifecycleStateMachine.Evaluate(PluginGovernanceState.Archived, action);
            switch (action)
            {
                case PluginLifecycleAction.Archive:
                case PluginLifecycleAction.Unarchive:
                    Assert.True(decision.Allowed, $"Archived should allow {action}");
                    Assert.Null(decision.ReasonCode);
                    Assert.Null(decision.Message);
                    break;
                case PluginLifecycleAction.EnableAutoStart:
                    Assert.False(decision.Allowed);
                    Assert.Equal("PLUGIN_ARCHIVED", decision.ReasonCode);
                    Assert.Equal("插件已归档，无法开启自启，请先取消归档", decision.Message);
                    break;
                default:
                    Assert.False(decision.Allowed, $"Archived should reject {action}");
                    Assert.Equal("PLUGIN_ARCHIVED", decision.ReasonCode);
                    Assert.Equal("插件已归档，无法运行，请先取消归档", decision.Message);
                    break;
            }
        }
    }

    [Fact]
    public void LifecycleStateMachine_Helpers_ResolveStateAndEffectiveAutoStart()
    {
        Assert.Equal(PluginGovernanceState.Active, PluginLifecycleStateMachine.ResolveGovernanceState(false));
        Assert.Equal(PluginGovernanceState.Archived, PluginLifecycleStateMachine.ResolveGovernanceState(true));

        Assert.True(PluginLifecycleStateMachine.ResolveEffectiveAutoStart(PluginGovernanceState.Active, true));
        Assert.False(PluginLifecycleStateMachine.ResolveEffectiveAutoStart(PluginGovernanceState.Active, false));
        Assert.False(PluginLifecycleStateMachine.ResolveEffectiveAutoStart(PluginGovernanceState.Archived, true));
        Assert.False(PluginLifecycleStateMachine.ResolveEffectiveAutoStart(PluginGovernanceState.Archived, false));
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
        await (Task)method.Invoke(manager, arguments)!;
    }

    private sealed class TestEnvironment : IDisposable
    {
        public TestEnvironment()
        {
            BaseDir = Path.Combine(Path.GetTempPath(), "lwt_archive_test_" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(BaseDir);
            var dbPath = Path.Combine(BaseDir, "linuxweb.db");
            Factory = DbSetup.CreateFactory($"Data Source={dbPath}");
            DbSetup.Initialize(Factory);
        }

        public string BaseDir { get; }
        public string PluginsRoot => Path.Combine(BaseDir, "data", "plugins");
        public DbConnectionFactory Factory { get; }

        public PluginManager CreateManager(PluginPreferenceStore store) =>
            new(
                BaseDir,
                PluginsRoot,
                NullLogger<PluginManager>.Instance,
                suppressAutoStart: true,
                preferenceStore: store);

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
