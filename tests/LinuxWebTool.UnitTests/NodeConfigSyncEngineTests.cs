using System.Text;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Infrastructure.Features.RemoteHost.Security;
using LinuxWebTool.Infrastructure.Shared.Persistence;
using LinuxWebTool.Infrastructure.Shared.Support;
using LinuxWebTool.WebHost.Features.Nodes;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace LinuxWebTool.UnitTests;

public sealed class NodeConfigSyncEngineTests : IDisposable
{
    private readonly string _rootDir = Path.Combine(Path.GetTempPath(), $"lwt-sync-test-{Guid.NewGuid():N}");

    public void Dispose()
    {
        try { if (Directory.Exists(_rootDir)) Directory.Delete(_rootDir, recursive: true); } catch { }
    }

    private sealed record NodeFixture(
        string DataRoot,
        DbConnectionFactory Db,
        DataPaths Paths,
        HostCredentialProtector Protector,
        NodeConfigSyncArchive Archive,
        NodeConfigSyncEngine Engine);

    private NodeFixture CreateNode(string name, string masterKeyBase64)
    {
        var dir = Path.Combine(_rootDir, name);
        Directory.CreateDirectory(dir);
        var cfg = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["Data:Directory"] = dir,
                ["Security:MasterKey"] = $"base64:{masterKeyBase64}",
            })
            .Build();
        var env = new StubEnv(dir);
        var paths = new DataPaths(cfg, env);
        var dbPath = paths.PathFor("linuxweb.db");
        var factory = DbSetup.CreateFactory($"Data Source={dbPath}");
        DbSetup.Initialize(factory);
        var protector = new HostCredentialProtector(cfg, paths, NullLogger<HostCredentialProtector>.Instance);
        var archive = new NodeConfigSyncArchive(paths, factory, NullLogger<NodeConfigSyncArchive>.Instance);
        var engine = new NodeConfigSyncEngine(factory, paths, protector, archive, new StubPluginManager(), NullLogger<NodeConfigSyncEngine>.Instance);
        return new NodeFixture(dir, factory, paths, protector, archive, engine);
    }

    [Fact]
    public async Task ExportPreviewApply_ReencryptsCredentialsAndRedactsPreview()
    {
        var src = CreateNode("src", Convert.ToBase64String(Enumerable.Repeat((byte)0x11, 32).ToArray()));
        var dst = CreateNode("dst", Convert.ToBase64String(Enumerable.Repeat((byte)0x22, 32).ToArray()));

        const string secretPass = "SuperSecret!Pass#99";
        var (cipher, nonce, tag) = src.Protector.Encrypt(secretPass);
        using (var conn = src.Db.CreateConnection())
        {
            conn.Open();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = """
                INSERT INTO remote_host (Id, Name, Host, Port, Protocol, AuthType, Username, EncryptedCredential, CredentialNonce, CredentialTag, SortOrder, CreatedAt, UpdatedAt)
                VALUES ('h1', 'dev-box', '10.0.0.10', 22, 'ssh', 'Password', 'root', $c, $n, $t, 0, '2026-01-01', '2026-01-01');
                """;
            cmd.Parameters.AddWithValue("$c", cipher);
            cmd.Parameters.AddWithValue("$n", nonce);
            cmd.Parameters.AddWithValue("$t", tag);
            cmd.ExecuteNonQuery();
        }

        // Write permanent excluded file & plugin secret file
        File.WriteAllText(src.Paths.PathFor("jwt-secret.key"), "SRC-JWT-MUST-NOT-SYNC");
        var volDir = Path.Combine(src.DataRoot, "plugins_data", "volumes", "ai-gateway");
        Directory.CreateDirectory(volDir);
        File.WriteAllText(Path.Combine(volDir, "config.json"), "{\"port\":18096}");
        File.WriteAllText(Path.Combine(volDir, "secrets.json"), "{\"key\":\"tok-abc\"}");
        File.WriteAllText(dst.Paths.PathFor("jwt-secret.key"), "DST-JWT-PRESERVED");

        var bundle = src.Engine.ExportBundle("node-src", new ConfigSyncExportRequest
        {
            Scopes = [ConfigSyncConstants.ScopeOps, ConfigSyncConstants.ScopePluginsConfig],
            IncludeSecrets = true,
        });

        Assert.DoesNotContain(bundle.Files, f => f.RelativePath.Contains("jwt-secret.key", StringComparison.OrdinalIgnoreCase));

        var preview = dst.Engine.Preview("node-dst", bundle, ConfigSyncConstants.ModeMerge, null);
        Assert.Equal(3, preview.TotalAdds); // remote_host + config.json + secrets.json
        var hostDiff = preview.Domains.SelectMany(d => d.Items).Single(i => i.Kind == "remote_host");
        Assert.True(hostDiff.HasSecret);
        Assert.True(hostDiff.SecretChanged);
        // Never leak plaintext credential in preview JSON
        Assert.DoesNotContain(secretPass, System.Text.Json.JsonSerializer.Serialize(preview));

        var apply = await dst.Engine.ApplyAsync("node-dst", new ConfigSyncSelfApplyRequest
        {
            Bundle = bundle,
            Mode = ConfigSyncConstants.ModeMerge,
            ExpectedPlanDigest = preview.PlanDigest,
        }, CancellationToken.None);
        Assert.True(apply.Success);
        Assert.NotEmpty(apply.SnapshotId);

        // Verify target jwt-secret.key untouched
        Assert.Equal("DST-JWT-PRESERVED", File.ReadAllText(dst.Paths.PathFor("jwt-secret.key")));

        // Verify target decrypted credential matches original plaintext using target's OWN master key!
        using (var conn = dst.Db.CreateConnection())
        {
            conn.Open();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = "SELECT EncryptedCredential, CredentialNonce, CredentialTag FROM remote_host WHERE Id='h1';";
            using var reader = cmd.ExecuteReader();
            Assert.True(reader.Read());
            var dstPlain = dst.Protector.Decrypt(reader.GetString(0), reader.GetString(1), reader.GetString(2));
            Assert.Equal(secretPass, dstPlain);
            Assert.NotEqual(cipher, reader.GetString(0)); // re-encrypted with dst key
        }
    }

    [Fact]
    public async Task Modes_MergeReplaceScopeReplaceFull_AndRollbackWork()
    {
        var key = Convert.ToBase64String(Enumerable.Repeat((byte)0x33, 32).ToArray());
        var src = CreateNode("src2", key);
        var dst = CreateNode("dst2", key);

        // Source has mount m1; target has mount m1 (modified) and m2 (target-only) + command_group g-dst
        InsertSmb(src.Db, "m1", "src-share", "src-pass");
        InsertSmb(dst.Db, "m1", "dst-share", "dst-pass");
        InsertSmb(dst.Db, "m2", "dst-only", "dst-only-pass");
        using (var conn = dst.Db.CreateConnection())
        {
            conn.Open();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = "INSERT INTO command_group (Id, Name, BizType, SortOrder, CreateTime) VALUES ('g-dst', 'keep-me', 0, 0, '2026-01-01');";
            cmd.ExecuteNonQuery();
        }

        var bundle = src.Engine.ExportBundle("src2", new ConfigSyncExportRequest
        {
            Scopes = [ConfigSyncConstants.ScopeMounts],
            IncludeSecrets = false,
        });

        // 1. Merge with conflict resolution=target keeps m1 as dst-share & keeps m2
        var mergePreview = dst.Engine.Preview("dst2", bundle, ConfigSyncConstants.ModeMerge, null);
        Assert.Equal(1, mergePreview.TotalConflicts);
        Assert.Equal(0, mergePreview.TotalDeletes);

        var keepTarget = new[] { new ConfigSyncConflictDecision { ItemKey = "smb_mount:m1", Resolution = "target" } };
        var keepPreview = dst.Engine.Preview("dst2", bundle, ConfigSyncConstants.ModeMerge, keepTarget);
        // TOCTOU check: wrong digest rejected
        await Assert.ThrowsAsync<InvalidOperationException>(() => dst.Engine.ApplyAsync("dst2", new ConfigSyncSelfApplyRequest
        {
            Bundle = bundle,
            Mode = ConfigSyncConstants.ModeMerge,
            ExpectedPlanDigest = "wrong-digest",
            ConflictDecisions = keepTarget,
        }, CancellationToken.None));

        await dst.Engine.ApplyAsync("dst2", new ConfigSyncSelfApplyRequest
        {
            Bundle = bundle,
            Mode = ConfigSyncConstants.ModeMerge,
            ExpectedPlanDigest = keepPreview.PlanDigest,
            ConflictDecisions = keepTarget,
        }, CancellationToken.None);
        Assert.Equal("dst-share", ReadSmbName(dst.Db, "m1"));
        Assert.Equal("dst-only", ReadSmbName(dst.Db, "m2"));

        // 2. Replace-scope replaces mounts (deletes m2, preserves secret on m1 since IncludeSecrets=false), leaves command_group untouched!
        var scopePreview = dst.Engine.Preview("dst2", bundle, ConfigSyncConstants.ModeReplaceScope, null);
        Assert.Equal(1, scopePreview.TotalDeletes);
        var scopeApply = await dst.Engine.ApplyAsync("dst2", new ConfigSyncSelfApplyRequest
        {
            Bundle = bundle,
            Mode = ConfigSyncConstants.ModeReplaceScope,
            ExpectedPlanDigest = scopePreview.PlanDigest,
        }, CancellationToken.None);
        Assert.Equal("src-share", ReadSmbName(dst.Db, "m1"));
        Assert.Equal("dst-pass", ReadSmbPass(dst.Db, "m1"));
        Assert.Null(ReadSmbName(dst.Db, "m2"));
        Assert.Equal(1, CountRows(dst.Db, "command_group"));

        // 3. Replace-full marks L3 and requires typed target
        var fullPreview = dst.Engine.Preview("dst2", bundle, ConfigSyncConstants.ModeReplaceFull, null);
        Assert.Equal("L3", fullPreview.RiskLevel);
        Assert.Equal("dst2", fullPreview.RequireTypedTarget);

        // 4. Rollback restores m2 and dst-share!
        var rb = await dst.Engine.RollbackAsync(scopeApply.SnapshotId, false, CancellationToken.None);
        Assert.True(rb.Success);
        Assert.Equal("dst-share", ReadSmbName(dst.Db, "m1"));
        Assert.Equal("dst-only", ReadSmbName(dst.Db, "m2"));
    }

    [Fact]
    public async Task RuntimeArchive_StreamsAndFiltersExcludedFiles()
    {
        var key = Convert.ToBase64String(Enumerable.Repeat((byte)0x44, 32).ToArray());
        var src = CreateNode("rsrc", key);
        var dst = CreateNode("rdst", key);

        var cloudDir = Path.Combine(src.DataRoot, "plugins_data", "volumes", "cloudcli");
        Directory.CreateDirectory(Path.Combine(cloudDir, "run"));
        File.WriteAllText(Path.Combine(cloudDir, "config.json"), "{\"ok\":true}");
        File.WriteAllText(Path.Combine(cloudDir, "run", "proc.pid"), "1234");
        File.WriteAllText(Path.Combine(cloudDir, "master.key"), "NO");

        await using var ms = new MemoryStream();
        var (count, _, roots) = await src.Archive.ExportRuntimeArchiveAsync(ms, includeRuntime: true, includeRootAgents: false, runtimePluginIds: ["cloudcli"], CancellationToken.None);
        Assert.Equal(1, count);
        Assert.Contains("volumes/cloudcli", roots);

        ms.Position = 0;
        var imported = await dst.Archive.ImportRuntimeArchiveAsync(ms, CancellationToken.None);
        Assert.True(imported.Success);
        Assert.Equal(1, imported.TransferredFiles);
        Assert.True(File.Exists(Path.Combine(dst.DataRoot, "plugins_data", "volumes", "cloudcli", "config.json")));
        Assert.False(File.Exists(Path.Combine(dst.DataRoot, "plugins_data", "volumes", "cloudcli", "run", "proc.pid")));

        // Empty archive still produces a valid non-empty .tar.gz stream
        await using var emptyMs = new MemoryStream();
        var (emptyCount, _, _) = await src.Archive.ExportRuntimeArchiveAsync(emptyMs, includeRuntime: false, includeRootAgents: false, runtimePluginIds: null, CancellationToken.None);
        Assert.Equal(0, emptyCount);
        Assert.True(emptyMs.Length > 0);
        emptyMs.Position = 0;
        var emptyImported = await dst.Archive.ImportRuntimeArchiveAsync(emptyMs, CancellationToken.None);
        Assert.True(emptyImported.Success);
        Assert.Equal(0, emptyImported.TransferredFiles);
    }

    private static void InsertSmb(DbConnectionFactory db, string id, string name, string pass)
    {
        using var conn = db.CreateConnection();
        conn.Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "INSERT INTO smb_mount (Id, Name, Server, LocalPath, Username, Password, Enabled, CreateTime, UpdateTime) VALUES ($id, $n, '//s/a', '/mnt/a', 'u', $p, 1, '2026-01-01', '2026-01-01');";
        cmd.Parameters.AddWithValue("$id", id);
        cmd.Parameters.AddWithValue("$n", name);
        cmd.Parameters.AddWithValue("$p", pass);
        cmd.ExecuteNonQuery();
    }

    private static string? ReadSmbName(DbConnectionFactory db, string id)
    {
        using var conn = db.CreateConnection();
        conn.Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT Name FROM smb_mount WHERE Id=$id;";
        cmd.Parameters.AddWithValue("$id", id);
        return cmd.ExecuteScalar()?.ToString();
    }

    private static string? ReadSmbPass(DbConnectionFactory db, string id)
    {
        using var conn = db.CreateConnection();
        conn.Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT Password FROM smb_mount WHERE Id=$id;";
        cmd.Parameters.AddWithValue("$id", id);
        return cmd.ExecuteScalar()?.ToString();
    }

    private static int CountRows(DbConnectionFactory db, string table)
    {
        using var conn = db.CreateConnection();
        conn.Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = $"SELECT COUNT(1) FROM {table};";
        return Convert.ToInt32(cmd.ExecuteScalar());
    }

    private sealed class StubEnv(string root) : IHostEnvironment
    {
        public string EnvironmentName { get; set; } = "Development";
        public string ApplicationName { get; set; } = "Test";
        public string ContentRootPath { get; set; } = root;
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
    }

    private sealed class StubPluginManager : IPluginManager
    {
        public event Action? OnPluginStateOrManifestChanged { add { } remove { } }
        public ValueTask<IReadOnlyList<PluginInstanceDto>> GetAllAsync(PluginProfile? profileFilter = null, CancellationToken ct = default) => ValueTask.FromResult<IReadOnlyList<PluginInstanceDto>>([]);
        public ValueTask<PluginInstanceDto?> GetByIdAsync(string id, CancellationToken ct = default) => ValueTask.FromResult<PluginInstanceDto?>(null);
        public ValueTask<bool> StartAsync(string id, CancellationToken ct = default) => ValueTask.FromResult(false);
        public ValueTask<(bool Success, string? ErrorMessage)> StartWithResultAsync(string id, CancellationToken ct = default) => ValueTask.FromResult<(bool, string?)>((false, null));
        public ValueTask<bool> StopAsync(string id, CancellationToken ct = default) => ValueTask.FromResult(false);
        public ValueTask<bool> StopAsync(string id, bool isManual, CancellationToken ct = default) => ValueTask.FromResult(false);
        public ValueTask<bool> RestartAsync(string id, CancellationToken ct = default) => ValueTask.FromResult(false);
        public ValueTask<bool> DeleteAsync(string id, CancellationToken ct = default) => ValueTask.FromResult(false);
        public ValueTask<PluginInstanceDto> CreateOrUpdateAsync(PluginCreateOrUpdateRequest request, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<IReadOnlyList<string>> GetLogsAsync(string id, int limit = 200, CancellationToken ct = default) => ValueTask.FromResult<IReadOnlyList<string>>([]);
        public ValueTask<PluginSqliteInfo> GetSqliteInfoAsync(string id, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<IReadOnlyList<PluginKvItem>> GetKvListAsync(string id, CancellationToken ct = default) => ValueTask.FromResult<IReadOnlyList<PluginKvItem>>([]);
        public ValueTask<PluginKvItem?> GetKvAsync(string id, string key, CancellationToken ct = default) => ValueTask.FromResult<PluginKvItem?>(null);
        public ValueTask<bool> SetKvAsync(string id, PluginKvItem item, CancellationToken ct = default) => ValueTask.FromResult(false);
        public ValueTask<bool> DeleteKvAsync(string id, string key, CancellationToken ct = default) => ValueTask.FromResult(false);
        public ValueTask<PluginRepoScanResult> ScanRepoAsync(string repoUrl, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<PluginBatchImportResult> ApplyRepoModulesAsync(PluginRepoApplyRequest request, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<PluginInstanceDto> ImportZipAsync(Stream zipStream, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<bool> SetEnabledAsync(string id, bool enabled, CancellationToken ct = default) => ValueTask.FromResult(false);
        public ValueTask<bool> SetAutoStartAsync(string id, bool autoStart, CancellationToken ct = default) => ValueTask.FromResult(false);
        public ValueTask<PluginSourceMetadata?> GetSourceMetadataAsync(string id, CancellationToken ct = default) => ValueTask.FromResult<PluginSourceMetadata?>(null);
        public ValueTask<PluginCodeDto> GetCodeAsync(string id, string? filePath = null, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<bool> SaveCodeAsync(string id, PluginCodeSaveRequest request, CancellationToken ct = default) => ValueTask.FromResult(false);
        public ValueTask<PluginDebugRunResultDto> DebugRunAsync(string id, PluginDebugRunRequest request, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<bool> UploadFileAsync(string id, string relativePath, Stream fileStream, CancellationToken ct = default) => ValueTask.FromResult(false);
        public ValueTask<(Stream Stream, string ContentType, string FileName)> DownloadFileAsync(string id, string relativePath, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<bool> DeleteFileAsync(string id, string relativePath, CancellationToken ct = default) => ValueTask.FromResult(false);
        public string? ResolvePluginAssetPath(string id, string? relativePath) => null;
        public ValueTask<PluginPortCheckResult> CheckPortAsync(string id, int port, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<PluginPortSwitchResult> SwitchPortAsync(string id, int newPort, bool restartIfRunning = true, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<PluginActionResult> ExecuteActionAsync(PluginActionRequest request, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<IReadOnlyList<string>> ListRevisionsAsync(string id, CancellationToken ct = default) => ValueTask.FromResult<IReadOnlyList<string>>([]);
        public ValueTask<bool> SwitchRevisionAliasAsync(string id, string alias, string revisionName, CancellationToken ct = default) => ValueTask.FromResult(false);
        public ValueTask<IReadOnlyList<ServiceDescriptorDto>> DiscoverServicesAsync(CancellationToken ct = default) => ValueTask.FromResult<IReadOnlyList<ServiceDescriptorDto>>([]);
        public ValueTask<PluginInvokeResponse> InvokeServiceAsync(PluginInvokeRequest request, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<PluginInvokeResponse> InvokeServiceForCallerAsync(PluginInvokeRequest request, string callerPluginId, CancellationToken ct = default) => throw new NotImplementedException();
        public string? ResolveCallerPluginId(string? internalSecret) => null;
        public ValueTask<PluginBuildResult> BuildPluginAsync(string id, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<PluginConfigDocumentDto?> GetPluginConfigAsync(string id, CancellationToken ct = default) => ValueTask.FromResult<PluginConfigDocumentDto?>(null);
        public ValueTask<PluginConfigUpdateResponse> SavePluginConfigAsync(string id, PluginConfigUpdateRequest request, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<IReadOnlyList<PluginEnvProfileSummaryDto>> ListEnvProfilesAsync(CancellationToken ct = default) => ValueTask.FromResult<IReadOnlyList<PluginEnvProfileSummaryDto>>([]);
        public ValueTask<(PluginEnvProfileSummaryDto? Profile, string? Error)> UpsertEnvProfileAsync(string name, PluginEnvProfileUpsertRequest request, CancellationToken ct = default) => throw new NotImplementedException();
        public ValueTask<(bool Success, string? Error)> DeleteEnvProfileAsync(string name, CancellationToken ct = default) => ValueTask.FromResult<(bool, string?)>((false, null));
        public ValueTask<IReadOnlyList<PluginEnvProfileConsumerDto>> GetEnvProfileConsumersAsync(string name, CancellationToken ct = default) => ValueTask.FromResult<IReadOnlyList<PluginEnvProfileConsumerDto>>([]);
        public ValueTask<PluginEnvRestartConsumersResultDto> RestartEnvProfileConsumersAsync(string name, CancellationToken ct = default) => throw new NotImplementedException();
        public string? GetInternalSecret(string id) => null;
    }
}
