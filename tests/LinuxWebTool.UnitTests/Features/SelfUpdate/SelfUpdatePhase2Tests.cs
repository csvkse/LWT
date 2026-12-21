using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Security.Cryptography;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Contracts.Features.SelfUpdate.Contracts;
using LinuxWebTool.Infrastructure.Features.Plugins;
using LinuxWebTool.Infrastructure.Features.SelfUpdate;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace LinuxWebTool.UnitTests.Features.SelfUpdate;

public sealed class SelfUpdatePhase2Tests
{
    [Fact]
    public async Task DetachedPlugins_Live_Pid_Is_Adopted_And_Shutdown_Writes_0600_Record()
    {
        var root = CreateTempDirectory();
        var runtimeDir = Path.Combine(root, "runtime");
        var pluginsRoot = Path.Combine(root, "plugins");
        Directory.CreateDirectory(runtimeDir);
        var pluginId = "phase2-detach-live";
        WritePluginManifest(pluginsRoot, pluginId, includeMissingDependency: false);

        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        var secret = "phase2-internal-secret";
        var startedAt = new DateTime(2026, 12, 18, 1, 2, 3, DateTimeKind.Utc);

        // On Linux, IsDetachedProcessAlive verifies /proc/<pid>/cmdline contains pluginId/pluginDir to guard against PID reuse.
        System.Diagnostics.Process? dummyProc = null;
        var adoptedPid = Environment.ProcessId;
        if (OperatingSystem.IsLinux())
        {
            dummyProc = System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo
            {
                FileName = "/bin/sh",
                ArgumentList = { "-c", "sleep 30", "_", pluginId },
                UseShellExecute = false,
            });
            Assert.NotNull(dummyProc);
            adoptedPid = dummyProc!.Id;
        }

        var detachedPath = Path.Combine(runtimeDir, "detached-plugins.json");
        File.WriteAllText(detachedPath, JsonSerializer.Serialize(new[]
        {
            new
            {
                pluginId,
                pid = adoptedPid,
                allocatedPort = port,
                internalSecret = secret,
                startedAtUtc = startedAt.ToString("O"),
            },
        }));

        var manager = new PluginManager(root, pluginsRoot, NullLogger<PluginManager>.Instance, suppressAutoStart: true);
        try
        {
            await manager.StartAsync(CancellationToken.None);

            Assert.False(File.Exists(detachedPath));
            var dto = await manager.GetByIdAsync(pluginId);
            Assert.NotNull(dto);
            Assert.Equal(PluginState.Running, dto!.State);
            Assert.Equal(adoptedPid, dto.ProcessId);
            Assert.Equal(port, dto.AllocatedPort);
            Assert.Equal(secret, dto.InternalSecret);
            Assert.Equal(secret, manager.GetInternalSecret(pluginId));

            var markerPath = Path.Combine(runtimeDir, ".detach-plugins-once");
            File.WriteAllText(markerPath, DateTimeOffset.UtcNow.ToString("O"));
            await manager.StopAsync(CancellationToken.None);

            Assert.True(File.Exists(detachedPath));
            Assert.False(File.Exists(markerPath));
            if (OperatingSystem.IsLinux())
            {
                var mode = File.GetUnixFileMode(detachedPath);
                Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, mode);
            }

            using var doc = JsonDocument.Parse(File.ReadAllText(detachedPath));
            var entry = Assert.Single(doc.RootElement.EnumerateArray());
            Assert.Equal(pluginId, entry.GetProperty("pluginId").GetString());
            Assert.Equal(adoptedPid, entry.GetProperty("pid").GetInt32());
            Assert.Equal(port, entry.GetProperty("allocatedPort").GetInt32());
            Assert.Equal(secret, entry.GetProperty("internalSecret").GetString());
            Assert.True(DateTime.TryParse(entry.GetProperty("startedAtUtc").GetString(), out var parsed));
            Assert.Equal(startedAt, parsed.ToUniversalTime());
            Assert.False(System.Diagnostics.Process.GetProcessById(adoptedPid).HasExited);
        }
        finally
        {
            if (dummyProc is not null)
            {
                try { if (!dummyProc.HasExited) dummyProc.Kill(entireProcessTree: true); } catch { }
                dummyProc.Dispose();
            }
            if (Directory.Exists(root))
            {
                try { Directory.Delete(root, recursive: true); } catch { }
            }
        }
    }

    [Fact]
    public async Task DetachedPlugins_Dead_Pid_Falls_Back_To_Standard_AutoStart()
    {
        var root = CreateTempDirectory();
        var runtimeDir = Path.Combine(root, "runtime");
        var pluginsRoot = Path.Combine(root, "plugins");
        Directory.CreateDirectory(runtimeDir);
        var pluginId = "phase2-detach-dead";
        WritePluginManifest(pluginsRoot, pluginId, includeMissingDependency: true);

        var manager = new PluginManager(root, pluginsRoot, NullLogger<PluginManager>.Instance, suppressAutoStart: false);
        try
        {
            // 清空模板种子，只保留本用例插件，避免真实拉起其它常驻微服务
            foreach (var dir in Directory.GetDirectories(pluginsRoot))
            {
                if (!string.Equals(Path.GetFileName(dir), pluginId, StringComparison.OrdinalIgnoreCase))
                {
                    try { Directory.Delete(dir, recursive: true); } catch { }
                }
            }

            var detachedPath = Path.Combine(runtimeDir, "detached-plugins.json");
            File.WriteAllText(detachedPath, JsonSerializer.Serialize(new[]
            {
                new
                {
                    pluginId,
                    pid = int.MaxValue,
                    allocatedPort = (int?)null,
                    internalSecret = "stale-secret",
                    startedAtUtc = DateTime.UtcNow.ToString("O"),
                },
            }));

            await manager.StartAsync(CancellationToken.None);

            Assert.False(File.Exists(detachedPath));
            var dto = await manager.GetByIdAsync(pluginId);
            Assert.NotNull(dto);
            Assert.Equal(PluginState.MissingDependencies, dto!.State);
            Assert.Null(dto.ProcessId);
            Assert.Null(manager.GetInternalSecret(pluginId));
            Assert.Contains("Missing Binary", dto.StatusMessage ?? "", StringComparison.OrdinalIgnoreCase);
        }
        finally
        {
            try { await manager.StopAsync(CancellationToken.None); } catch { }
            if (Directory.Exists(root))
            {
                try { Directory.Delete(root, recursive: true); } catch { }
            }
        }
    }

    [Fact]
    public async Task L3_Activation_Creates_Vacuum_Into_Backup_And_Rollback_Payload_Carries_Db_Paths()
    {
        var root = CreateTempDirectory();
        var dbPath = Path.Combine(root, "linuxweb.db");
        CreateDatabase(dbPath, insertSecondRow: false);

        var ctx = CreateSelfUpdateContext(root);
        var previousExitCode = Environment.ExitCode;
        try
        {
            var sourceV1 = CreateL3Source(root, "v1");
            var stagedV1 = await ctx.Service.StageLocalAsync(new StageLocalRequest { SourcePath = sourceV1, VersionLabel = "v1" });
            Assert.True(stagedV1.Success, stagedV1.Message);

            var activatedV1 = await ctx.Service.ActivateAsync(new ActivateUpdateRequest
            {
                SlotId = stagedV1.SlotId,
                Policy = SelfUpdatePolicies.Immediate,
            });
            Assert.True(activatedV1.Success, activatedV1.Message);

            var backupV1 = Path.Combine(root, "runtime", "releases", stagedV1.SlotId!, "db-backup", "linuxweb.db");
            Assert.True(File.Exists(backupV1));
            var backupV1ShaPath = backupV1 + ".sha256";
            Assert.True(File.Exists(backupV1ShaPath));
            var backupV1Sha = Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(backupV1))).ToLowerInvariant();
            Assert.StartsWith(backupV1Sha, File.ReadAllText(backupV1ShaPath));
            Assert.Equal("v1", ReadSingleItemName(backupV1));

            var markerPath = Path.Combine(root, "runtime", ".detach-plugins-once");
            Assert.False(File.Exists(markerPath));

            using (var conn = new SqliteConnection($"Data Source={dbPath};Pooling=False"))
            {
                conn.Open();
                using var cmd = conn.CreateCommand();
                cmd.CommandText = "INSERT INTO items(id, name) VALUES (2, 'v2');";
                cmd.ExecuteNonQuery();
            }

            var sourceV2 = CreateL3Source(root, "v2");
            var stagedV2 = await ctx.Service.StageLocalAsync(new StageLocalRequest { SourcePath = sourceV2, VersionLabel = "v2" });
            Assert.True(stagedV2.Success, stagedV2.Message);
            Assert.NotEqual(stagedV1.SlotId, stagedV2.SlotId);

            var activatedV2 = await ctx.Service.ActivateAsync(new ActivateUpdateRequest
            {
                SlotId = stagedV2.SlotId,
                Policy = SelfUpdatePolicies.Immediate,
                DetachPlugins = true,
            });
            Assert.True(activatedV2.Success, activatedV2.Message);
            Assert.True(File.Exists(markerPath));

            var backupV2 = Path.Combine(root, "runtime", "releases", stagedV2.SlotId!, "db-backup", "linuxweb.db");
            Assert.True(File.Exists(backupV2));
            Assert.Equal("v1", ReadSingleItemName(backupV1));
            Assert.Equal(2, CountItems(backupV2));

            using (var slotManifest = JsonDocument.Parse(File.ReadAllText(Path.Combine(root, "runtime", "releases", stagedV2.SlotId!, "manifest.json"))))
            {
                Assert.Equal("db-backup/linuxweb.db", slotManifest.RootElement.GetProperty("dbBackupPath").GetString());
                var manifestSha = slotManifest.RootElement.GetProperty("dbBackupSha256").GetString();
                Assert.Equal(Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(backupV2))).ToLowerInvariant(), manifestSha);
            }

            // 指向上一稳定槽位（Windows 指针文件 / Linux 软链均可解析）
            File.WriteAllText(Path.Combine(root, "runtime", "previous"), $"releases/{stagedV1.SlotId}");

            var rollback = await ctx.Service.RollbackAsync(new RollbackUpdateRequest
            {
                RestoreDatabase = true,
                Force = true,
            });
            Assert.True(rollback.Success, rollback.Message);
            Assert.Equal(stagedV1.SlotId, rollback.TargetSlotId);
            Assert.True(rollback.Stopping);
            Assert.Equal(43, rollback.ExitCode);

            using var request = JsonDocument.Parse(File.ReadAllText(Path.Combine(root, "runtime", "switch-request.json")));
            Assert.Equal(stagedV1.SlotId, request.RootElement.GetProperty("targetSlotId").GetString());
            Assert.True(request.RootElement.GetProperty("restoreDatabase").GetBoolean());
            Assert.Equal(dbPath, request.RootElement.GetProperty("databasePath").GetString());
            Assert.Equal(backupV1, request.RootElement.GetProperty("backupDbPath").GetString());
        }
        finally
        {
            Environment.ExitCode = previousExitCode;
            ctx.Dispose();
        }
    }

    [Fact]
    public async Task Rollback_With_RestoreDatabase_Rejects_Missing_Backup_Snapshot()
    {
        var root = CreateTempDirectory();
        var ctx = CreateSelfUpdateContext(root);
        var previousExitCode = Environment.ExitCode;
        try
        {
            var source = CreateL3Source(root, "v1");
            var staged = await ctx.Service.StageLocalAsync(new StageLocalRequest { SourcePath = source, VersionLabel = "v1" });
            Assert.True(staged.Success, staged.Message);

            File.WriteAllText(Path.Combine(root, "runtime", "previous"), $"releases/{staged.SlotId}");
            var rollback = await ctx.Service.RollbackAsync(new RollbackUpdateRequest
            {
                TargetSlotId = staged.SlotId,
                RestoreDatabase = true,
                Force = true,
            });
            Assert.False(rollback.Success);
            Assert.Contains("数据库快照", rollback.Message);
        }
        finally
        {
            Environment.ExitCode = previousExitCode;
            ctx.Dispose();
        }
    }

    // ---------- 测试基础设施 ----------

    private static void WritePluginManifest(string pluginsRoot, string pluginId, bool includeMissingDependency)
    {
        var dir = Path.Combine(pluginsRoot, pluginId);
        Directory.CreateDirectory(dir);
        var dependencies = includeMissingDependency
            ? "\"dependencies\":[{\"id\":\"lwt-phase2-missing-binary-xyz\",\"name\":\"Missing Binary\",\"scope\":\"container\",\"kind\":\"binary\",\"required\":true,\"probe\":{\"command\":\"lwt-phase2-missing-binary-xyz\"}}],"
            : "";
        var json = "{"
            + $"\"id\":\"{pluginId}\",\"name\":\"Phase2 {pluginId}\","
            + "\"profile\":\"Resident\",\"runtime\":\"Native\",\"entrypoint\":\"plugin.bin\","
            + "\"supervision\":{\"autoStart\":true,\"autoRestart\":false},"
            + "\"network\":{\"mode\":\"port\",\"port\":18091},"
            + dependencies
            + "\"manifestVersion\":1}";
        File.WriteAllText(Path.Combine(dir, "plugin.json"), json);
    }

    private static void CreateDatabase(string dbPath, bool insertSecondRow)
    {
        using var conn = new SqliteConnection($"Data Source={dbPath};Pooling=False");
        conn.Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT NOT NULL); INSERT INTO items(id, name) VALUES (1, 'v1');" +
            (insertSecondRow ? " INSERT INTO items(id, name) VALUES (2, 'v2');" : "");
        cmd.ExecuteNonQuery();
    }

    private static string ReadSingleItemName(string dbPath)
    {
        using var conn = new SqliteConnection($"Data Source={dbPath};Mode=ReadOnly;Pooling=False");
        conn.Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT name FROM items ORDER BY id;";
        using var reader = cmd.ExecuteReader();
        Assert.True(reader.Read());
        var value = reader.GetString(0);
        Assert.False(reader.Read());
        return value;
    }

    private static int CountItems(string dbPath)
    {
        using var conn = new SqliteConnection($"Data Source={dbPath};Mode=ReadOnly;Pooling=False");
        conn.Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT COUNT(*) FROM items;";
        return Convert.ToInt32(cmd.ExecuteScalar());
    }

    private static string CreateL3Source(string root, string label)
    {
        var dir = Path.Combine(root, "sources", label);
        Directory.CreateDirectory(Path.Combine(dir, "bin"));
        File.WriteAllText(Path.Combine(dir, "bin", "LinuxWebTool.WebHost"), "elf");
        return dir;
    }

    private static TestContext CreateSelfUpdateContext(string root)
    {
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["Data:Directory"] = root })
            .Build();
        var dataPaths = new DataPaths(configuration, new DummyHostEnvironment(root));
        var pluginManager = DispatchProxy.Create<IPluginManager, StubPluginManagerProxy>();
        var lifetime = new FakeLifetime();
        var previousRuntime = Environment.GetEnvironmentVariable("LWT_RUNTIME_DIR");
        SelfUpdateService service;
        try
        {
            Environment.SetEnvironmentVariable("LWT_RUNTIME_DIR", null);
            service = new SelfUpdateService(
                pluginManager,
                new FakeWorkloads(),
                new FakeReleaseClient(),
                lifetime,
                dataPaths,
                configuration,
                null,
                new FixedTimeProvider(new DateTimeOffset(2026, 12, 18, 0, 0, 0, TimeSpan.Zero)));
        }
        finally
        {
            Environment.SetEnvironmentVariable("LWT_RUNTIME_DIR", previousRuntime);
        }
        return new TestContext(root, service);
    }

    private static string CreateTempDirectory()
    {
        var dir = Path.Combine(Path.GetTempPath(), "lwt-selfupdate-p2-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        return dir;
    }

    private sealed class TestContext(string root, SelfUpdateService service) : IDisposable
    {
        public string Root { get; } = root;
        public SelfUpdateService Service { get; } = service;

        public void Dispose()
        {
            try
            {
                if (Directory.Exists(Root)) Directory.Delete(Root, recursive: true);
            }
            catch
            {
                // 临时目录清理失败不影响测试结论
            }
        }
    }

    private sealed class DummyHostEnvironment(string contentRoot) : IHostEnvironment
    {
        public string EnvironmentName { get; set; } = "Testing";
        public string ApplicationName { get; set; } = "LinuxWebTool.UnitTests";
        public string ContentRootPath { get; set; } = contentRoot;
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
    }

    private sealed class FakeLifetime : IHostApplicationLifetime
    {
        public CancellationToken ApplicationStarted => CancellationToken.None;
        public CancellationToken ApplicationStopping => CancellationToken.None;
        public CancellationToken ApplicationStopped => CancellationToken.None;
        public void StopApplication() { }
    }

    private sealed class FakeWorkloads : IActiveWorkloadService
    {
        public Task<ActiveWorkloadSnapshot> GetSnapshotAsync(CancellationToken cancellationToken = default)
            => Task.FromResult(new ActiveWorkloadSnapshot { IsIdle = true, TotalActive = 0 });
    }

    private sealed class FixedTimeProvider(DateTimeOffset now) : TimeProvider
    {
        public override DateTimeOffset GetUtcNow() => now;
    }

    private sealed class FakeReleaseClient : IGitHubReleaseUpdateClient
    {
        public string CurrentArch => SelfUpdateRuntimeProbe.DetectArch();
        public string CurrentLibc => SelfUpdateRuntimeProbe.DetectLibc();
        public string Arch => CurrentArch;
        public string Libc => CurrentLibc;

        public Task<GitHubReleaseInfo?> GetLatestReleaseAsync(string? repo, bool includePrerelease, string? proxyPrefix, CancellationToken cancellationToken = default)
            => Task.FromResult<GitHubReleaseInfo?>(null);

        public Task<GitHubReleaseInfo?> GetReleaseByTagAsync(string repo, string tag, string? proxyPrefix, CancellationToken cancellationToken = default)
            => Task.FromResult<GitHubReleaseInfo?>(null);

        public Task<string?> ResolveSha256Async(GitHubReleaseInfo release, string assetName, string? proxyPrefix, CancellationToken cancellationToken = default)
            => Task.FromResult<string?>(null);

        public Task DownloadAndVerifyAsync(string assetUrl, string expectedSha256, string? proxyPrefix, Stream destination, CancellationToken cancellationToken = default)
            => Task.CompletedTask;
    }

    public class StubPluginManagerProxy : DispatchProxy
    {
        protected override object? Invoke(MethodInfo? targetMethod, object?[]? args)
        {
            var returnType = targetMethod?.ReturnType;
            if (returnType is null) return null;
            if (returnType == typeof(ValueTask<bool>)) return ValueTask.FromResult(true);
            if (returnType.IsGenericType && returnType.GetGenericTypeDefinition() == typeof(ValueTask<>))
            {
                return Activator.CreateInstance(returnType);
            }
            if (returnType == typeof(void) || returnType == typeof(string)) return null;
            return returnType.IsValueType ? Activator.CreateInstance(returnType) : null;
        }
    }
}
