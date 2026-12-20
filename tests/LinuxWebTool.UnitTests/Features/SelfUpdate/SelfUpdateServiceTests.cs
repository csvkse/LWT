using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Security.Cryptography;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Contracts.Features.SelfUpdate.Contracts;
using LinuxWebTool.Infrastructure.Features.SelfUpdate;
using LinuxWebTool.Infrastructure.Shared.Support;
using LinuxWebTool.WebHost.Shared.Middleware;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;
using Xunit;

namespace LinuxWebTool.UnitTests.Features.SelfUpdate;

public sealed class SelfUpdateServiceTests
{
    private static string CurrentArch => SelfUpdateRuntimeProbe.DetectArch();

    private static string CurrentLibc => SelfUpdateRuntimeProbe.DetectLibc();

    [Fact]
    public async Task Manifest_Validation_Rejects_Invalid_Schema_Arch_Libc_And_Layers()
    {
        var ctx = CreateContext();
        try
        {
            var schemaSource = CreateSource(ctx.Root, "bad-schema", dir =>
            {
                WriteFile(Path.Combine(dir, "wwwroot", "index.html"), "v1");
                WriteManifest(dir, ManifestJson(schema: 2));
            });
            var schemaResult = await ctx.Service.StageLocalAsync(new StageLocalRequest { SourcePath = schemaSource });
            Assert.False(schemaResult.Success);
            Assert.Contains("schemaVersion", schemaResult.Message);

            var otherArch = CurrentArch == "amd64" ? "arm64" : "amd64";
            var archSource = CreateSource(ctx.Root, "bad-arch", dir =>
            {
                WriteFile(Path.Combine(dir, "wwwroot", "index.html"), "v1");
                WriteManifest(dir, ManifestJson(arch: otherArch));
            });
            var archResult = await ctx.Service.StageLocalAsync(new StageLocalRequest { SourcePath = archSource });
            Assert.False(archResult.Success);
            Assert.Contains("架构不匹配", archResult.Message);

            var otherLibc = CurrentLibc == "musl" ? "glibc" : "musl";
            var libcSource = CreateSource(ctx.Root, "bad-libc", dir =>
            {
                WriteFile(Path.Combine(dir, "wwwroot", "index.html"), "v1");
                WriteManifest(dir, ManifestJson(libc: otherLibc));
            });
            var libcResult = await ctx.Service.StageLocalAsync(new StageLocalRequest { SourcePath = libcSource });
            Assert.False(libcResult.Success);
            Assert.Contains("libc 不匹配", libcResult.Message);

            var noLayerSource = CreateSource(ctx.Root, "no-layer", dir =>
            {
                WriteFile(Path.Combine(dir, "wwwroot", "index.html"), "v1");
                WriteManifest(dir, ManifestJson(layers: "{}"));
            });
            var noLayerResult = await ctx.Service.StageLocalAsync(new StageLocalRequest { SourcePath = noLayerSource });
            Assert.False(noLayerResult.Success);
            Assert.Contains("未声明任何变更层", noLayerResult.Message);

            var missingWwwroot = CreateSource(ctx.Root, "no-wwwroot", dir =>
                WriteManifest(dir, ManifestJson(layers: "{\"frontend\":{\"fileCount\":1}}")));
            var missingResult = await ctx.Service.StageLocalAsync(new StageLocalRequest { SourcePath = missingWwwroot });
            Assert.False(missingResult.Success);
            Assert.Contains("wwwroot", missingResult.Message);

            var validSource = CreateSource(ctx.Root, "valid-manifest", dir =>
            {
                WriteFile(Path.Combine(dir, "wwwroot", "index.html"), "v1");
                WriteManifest(dir, ManifestJson());
            });
            var validResult = await ctx.Service.StageLocalAsync(new StageLocalRequest { SourcePath = validSource, AutoApplyHotLayers = false });
            Assert.True(validResult.Success, validResult.Message);
            Assert.Equal("L1", validResult.Layer);
        }
        finally
        {
            ctx.Dispose();
        }
    }

    [Fact]
    public async Task Layer_Detection_Distinguishes_L1_L2_L3()
    {
        var ctx = CreateContext();
        try
        {
            var l1 = CreateSource(ctx.Root, "layer-l1", dir => WriteFile(Path.Combine(dir, "wwwroot", "a.txt"), "1"));
            var l1Result = await ctx.Service.StageLocalAsync(new StageLocalRequest { SourcePath = l1, AutoApplyHotLayers = false });
            Assert.True(l1Result.Success, l1Result.Message);
            Assert.Equal("L1", l1Result.Layer);
            Assert.False(l1Result.RequiresRestart);
            Assert.True(l1Result.PendingActivation);

            var l2 = CreateSource(ctx.Root, "layer-l2", dir => WriteFile(Path.Combine(dir, "plugins", "demo", "plugin.json"), "{}"));
            var l2Result = await ctx.Service.StageLocalAsync(new StageLocalRequest { SourcePath = l2, AutoApplyHotLayers = false });
            Assert.True(l2Result.Success, l2Result.Message);
            Assert.Equal("L2", l2Result.Layer);
            Assert.False(l2Result.RequiresRestart);

            var l3 = CreateSource(ctx.Root, "layer-l3", dir => WriteFile(Path.Combine(dir, "bin", "LinuxWebTool.WebHost"), "elf"));
            var l3Result = await ctx.Service.StageLocalAsync(new StageLocalRequest { SourcePath = l3 });
            Assert.True(l3Result.Success, l3Result.Message);
            Assert.Equal("L3", l3Result.Layer);
            Assert.True(l3Result.RequiresRestart);
            Assert.True(l3Result.PendingActivation);
            Assert.Equal(SelfUpdatePolicies.Manual, l3Result.Pending?.Policy);
        }
        finally
        {
            ctx.Dispose();
        }
    }

    [Fact]
    public async Task L1_Hot_Apply_Switches_WwwrootLive_Atomically_And_Rollback_Restores_Previous()
    {
        var ctx = CreateContext();
        try
        {
            var first = CreateSource(ctx.Root, "hot-v1", dir => WriteFile(Path.Combine(dir, "wwwroot", "index.html"), "v1"));
            var firstResult = await ctx.Service.StageLocalAsync(new StageLocalRequest { SourcePath = first, VersionLabel = "v1" });
            Assert.True(firstResult.Success, firstResult.Message);
            Assert.True(firstResult.AppliedHot);
            var liveIndex = Path.Combine(ctx.Root, "runtime", "wwwroot-live", "index.html");
            Assert.Equal("v1", File.ReadAllText(liveIndex));

            var second = CreateSource(ctx.Root, "hot-v2", dir => WriteFile(Path.Combine(dir, "wwwroot", "index.html"), "v2"));
            var secondResult = await ctx.Service.StageLocalAsync(new StageLocalRequest { SourcePath = second, VersionLabel = "v2" });
            Assert.True(secondResult.Success, secondResult.Message);
            Assert.Equal("v2", File.ReadAllText(liveIndex));

            var rollback = await ctx.Service.RollbackAsync(new RollbackUpdateRequest());
            Assert.True(rollback.Success, rollback.Message);
            Assert.Equal(firstResult.SlotId, rollback.TargetSlotId);
            Assert.False(rollback.RequiresRestart);
            Assert.Equal("v1", File.ReadAllText(liveIndex));
        }
        finally
        {
            ctx.Dispose();
        }
    }

    [Fact]
    public async Task StageRelease_Rejects_ZipSlip_And_Sha256_Mismatch()
    {
        var zipSlipBytes = CreateZip(("../escape.txt", "boom"));
        var matchingSha = Convert.ToHexString(SHA256.HashData(zipSlipBytes)).ToLowerInvariant();
        var ctx = CreateContext(releaseClient: CreateHttpReleaseClient(zipSlipBytes));
        try
        {
            var zipResult = await ctx.Service.StageReleaseAsync(new StageReleaseRequest
            {
                AssetUrl = "http://127.0.0.1/lwt-bundle.zip",
                ExpectedSha256 = matchingSha,
            });
            Assert.False(zipResult.Success);
            Assert.Contains("拒绝穿越解压路径", zipResult.Message);
            Assert.False(File.Exists(Path.Combine(ctx.Root, "runtime", "escape.txt")));
            Assert.False(File.Exists(Path.Combine(ctx.Root, "escape.txt")));
        }
        finally
        {
            ctx.Dispose();
        }

        var payload = new byte[] { 1, 2, 3, 4 };
        var wrongSha = new string('a', 64);
        var shaCtx = CreateContext(releaseClient: CreateHttpReleaseClient(payload));
        try
        {
            var shaResult = await shaCtx.Service.StageReleaseAsync(new StageReleaseRequest
            {
                AssetUrl = "http://127.0.0.1/payload.tar.gz",
                ExpectedSha256 = wrongSha,
            });
            Assert.False(shaResult.Success);
            Assert.Contains("SHA256", shaResult.Message);
        }
        finally
        {
            shaCtx.Dispose();
        }
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task StageLocal_WhenIdle_Persists_And_Worker_Honors_DetachPlugins(bool detachPlugins)
    {
        var workloads = new FakeWorkloads
        {
            Snapshot = new ActiveWorkloadSnapshot
            {
                IsIdle = true,
                TotalActive = 0,
                IdleSinceUtc = DateTimeOffset.UtcNow.AddSeconds(-120),
                Items = [],
            },
        };
        var ctx = CreateContext(workloads: workloads);
        var previousExitCode = Environment.ExitCode;
        try
        {
            var source = CreateSource(ctx.Root, "l3-whenidle-detach", dir => WriteFile(Path.Combine(dir, "bin", "LinuxWebTool.WebHost"), "elf"));
            var staged = await ctx.Service.StageLocalAsync(new StageLocalRequest
            {
                SourcePath = source,
                Policy = SelfUpdatePolicies.WhenIdle,
                IdleGraceSeconds = 30,
                DetachPlugins = detachPlugins,
            });
            Assert.True(staged.Success, staged.Message);
            Assert.NotNull(staged.Pending);
            Assert.Equal(detachPlugins, staged.Pending!.DetachPlugins);

            var pendingPath = Path.Combine(ctx.Root, "runtime", "pending.json");
            using (var doc = System.Text.Json.JsonDocument.Parse(File.ReadAllText(pendingPath)))
            {
                Assert.Equal(detachPlugins, doc.RootElement.GetProperty("detachPlugins").GetBoolean());
            }

            var markerPath = Path.Combine(ctx.Root, "runtime", ".detach-plugins-once");
            var worker = new SelfUpdateActivationWorker(ctx.Service);
            var tick = (Task)typeof(SelfUpdateActivationWorker)
                .GetMethod("TickAsync", BindingFlags.Instance | BindingFlags.NonPublic)!
                .Invoke(worker, [CancellationToken.None])!;
            await tick;

            Assert.True(File.Exists(Path.Combine(ctx.Root, "runtime", "switch-request.json")));
            Assert.Equal(detachPlugins, File.Exists(markerPath));
        }
        finally
        {
            Environment.ExitCode = previousExitCode;
            ctx.Dispose();
        }
    }

    [Fact]
    public async Task Activate_Blocked_By_Active_Workload_And_Triggers_WhenIdle()
    {
        var now = new DateTimeOffset(2026, 12, 18, 0, 0, 0, TimeSpan.Zero);
        var workloads = new FakeWorkloads
        {
            Snapshot = new ActiveWorkloadSnapshot
            {
                IsIdle = false,
                TotalActive = 1,
                Items = [new WorkloadItem { Category = "pty", Count = 1, Summary = "活跃终端会话" }],
            },
        };
        var ctx = CreateContext(workloads: workloads, timeProvider: new FixedTimeProvider(now));
        var previousExitCode = Environment.ExitCode;
        try
        {
            var source = CreateSource(ctx.Root, "l3-block", dir => WriteFile(Path.Combine(dir, "bin", "LinuxWebTool.WebHost"), "elf"));
            var staged = await ctx.Service.StageLocalAsync(new StageLocalRequest { SourcePath = source });
            Assert.True(staged.Success, staged.Message);

            var blocked = await ctx.Service.ActivateAsync(new ActivateUpdateRequest { SlotId = staged.SlotId });
            Assert.False(blocked.Success);
            Assert.Contains("活跃任务", blocked.Message);
            Assert.NotEmpty(blocked.BlockingWorkloads);
            Assert.False(blocked.Stopping);

            workloads.Snapshot = new ActiveWorkloadSnapshot
            {
                IsIdle = true,
                TotalActive = 0,
                IdleSinceUtc = now.AddSeconds(-120),
                Items = [],
            };
            var activated = await ctx.Service.ActivateAsync(new ActivateUpdateRequest
            {
                SlotId = staged.SlotId,
                Policy = SelfUpdatePolicies.WhenIdle,
                IdleGraceSeconds = 30,
            });
            Assert.True(activated.Success, activated.Message);
            Assert.True(activated.Stopping);
            Assert.Equal(42, activated.ExitCode);
            Assert.Equal("Switching", activated.State);
            Assert.True(File.Exists(Path.Combine(ctx.Root, "runtime", "switch-request.json")));
        }
        finally
        {
            Environment.ExitCode = previousExitCode;
            ctx.Dispose();
        }
    }

    [Fact]
    public async Task ActiveRequestCounterMiddleware_Excludes_Health_Metrics_And_SelfUpdateStatus()
    {
        var tracker = new ActiveRequestTracker();
        var middleware = new ActiveRequestCounterMiddleware(_ => Task.CompletedTask, tracker);
        var excluded = new[]
        {
            "/health",
            "/api/Metrics",
            "/api/SelfUpdate/status",
            "/api/SelfUpdate/workloads",
        };
        foreach (var path in excluded)
        {
            var context = new Microsoft.AspNetCore.Http.DefaultHttpContext();
            context.Request.Path = path;
            await middleware.InvokeAsync(context);
            Assert.Equal(0, tracker.ActiveCount);
        }

        var observed = 0;
        var trackedMiddleware = new ActiveRequestCounterMiddleware(_ =>
        {
            observed = tracker.ActiveCount;
            return Task.CompletedTask;
        }, tracker);
        var normal = new Microsoft.AspNetCore.Http.DefaultHttpContext();
        normal.Request.Path = "/api/Files";
        await trackedMiddleware.InvokeAsync(normal);
        Assert.Equal(1, observed);
        Assert.Equal(0, tracker.ActiveCount);
    }

    [Fact]
    public async Task GetStatus_HidesStaleRollbackReason_WhenNewerSlotIsActive()
    {
        var ctx = CreateContext();
        try
        {
            var runtimeDir = Path.Combine(ctx.Root, "runtime");
            Directory.CreateDirectory(runtimeDir);
            File.WriteAllText(
                Path.Combine(runtimeDir, "state.json"),
                "{\"status\":\"active\",\"activeSlotId\":\"slot-new\"}");
            File.WriteAllText(
                Path.Combine(runtimeDir, "rollback-reason.json"),
                "{\"reason\":\"old timeout\",\"activeSlotId\":\"slot-old\",\"failedSlotId\":\"slot-bad\",\"timeUtc\":\"2026-12-19T00:00:00Z\"}");

            var staleStatus = await ctx.Service.GetStatusAsync();
            Assert.Null(staleStatus.LastRollbackReason);

            // 若当前运行槽位就是发生回滚的目标槽位，则继续保留原因便于排障
            File.WriteAllText(
                Path.Combine(runtimeDir, "state.json"),
                "{\"status\":\"active\",\"activeSlotId\":\"slot-old\"}");
            var matchingStatus = await ctx.Service.GetStatusAsync();
            Assert.Equal("old timeout", matchingStatus.LastRollbackReason);
        }
        finally
        {
            ctx.Dispose();
        }
    }

    // ---------- 测试基础设施 ----------

    private static TestContext CreateContext(FakeWorkloads? workloads = null, IGitHubReleaseUpdateClient? releaseClient = null, TimeProvider? timeProvider = null)
    {
        var root = CreateTempDirectory();
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["Data:Directory"] = root })
            .Build();
        var dataPaths = new DataPaths(configuration, new DummyHostEnvironment(root));
        var pluginManager = DispatchProxy.Create<IPluginManager, StubPluginManagerProxy>();
        var lifetime = new FakeLifetime();
        var activeWorkloads = workloads ?? new FakeWorkloads();
        var client = releaseClient ?? new FakeReleaseClient();
        var previousRuntime = Environment.GetEnvironmentVariable("LWT_RUNTIME_DIR");
        SelfUpdateService service;
        try
        {
            Environment.SetEnvironmentVariable("LWT_RUNTIME_DIR", null);
            service = new SelfUpdateService(pluginManager, activeWorkloads, client, lifetime, dataPaths, configuration, null, timeProvider);
        }
        finally
        {
            Environment.SetEnvironmentVariable("LWT_RUNTIME_DIR", previousRuntime);
        }
        return new TestContext(root, service);
    }

    private static string CreateTempDirectory()
    {
        var dir = Path.Combine(Path.GetTempPath(), "lwt-selfupdate-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        return dir;
    }

    private static string CreateSource(string root, string name, Action<string> populate)
    {
        var dir = Path.Combine(root, "sources", name);
        Directory.CreateDirectory(dir);
        populate(dir);
        return dir;
    }

    private static void WriteFile(string path, string content)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, content);
    }

    private static void WriteManifest(string dir, string json) => WriteFile(Path.Combine(dir, "manifest.json"), json);

    private static string ManifestJson(
        int schema = 1,
        string? version = "v9.9.9",
        string? arch = null,
        string? libc = null,
        string command = "./LinuxWebTool.WebHost",
        string layers = "{\"frontend\":{\"fileCount\":1}}")
    {
        return "{\"schemaVersion\":" + schema
            + ",\"version\":\"" + (version ?? "") + "\""
            + ",\"arch\":\"" + (arch ?? CurrentArch) + "\""
            + ",\"libc\":\"" + (libc ?? CurrentLibc) + "\""
            + ",\"entry\":{\"command\":\"" + command + "\"}"
            + ",\"layers\":" + layers + "}";
    }

    private static byte[] CreateZip(params (string Name, string Content)[] entries)
    {
        using var stream = new MemoryStream();
        using (var archive = new ZipArchive(stream, ZipArchiveMode.Create, leaveOpen: true))
        {
            foreach (var (name, content) in entries)
            {
                var entry = archive.CreateEntry(name);
                using var writer = new StreamWriter(entry.Open());
                writer.Write(content);
            }
        }
        return stream.ToArray();
    }

    private static IGitHubReleaseUpdateClient CreateHttpReleaseClient(byte[] payload)
    {
        return new GitHubReleaseUpdateClient(new StaticHttpClientFactory(new StaticHttpHandler(payload)));
    }

    private sealed class TestContext(string root, SelfUpdateService service) : IDisposable
    {
        public string Root { get; } = root;
        public SelfUpdateService Service { get; } = service;

        public void Dispose()
        {
            try
            {
                var live = Path.Combine(Root, "runtime", "wwwroot-live");
                if (Directory.Exists(live) && new DirectoryInfo(live).LinkTarget is not null)
                {
                    Directory.Delete(live);
                }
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
        public bool StopRequested { get; private set; }
        public void StopApplication() => StopRequested = true;
    }

    private sealed class FakeWorkloads : IActiveWorkloadService
    {
        public ActiveWorkloadSnapshot Snapshot { get; set; } = new() { IsIdle = true, TotalActive = 0 };

        public Task<ActiveWorkloadSnapshot> GetSnapshotAsync(CancellationToken cancellationToken = default)
            => Task.FromResult(Snapshot);
    }

    private sealed class FixedTimeProvider(DateTimeOffset now) : TimeProvider
    {
        public override DateTimeOffset GetUtcNow() => now;
    }

    private sealed class FakeReleaseClient : IGitHubReleaseUpdateClient
    {
        public string CurrentArch => SelfUpdateServiceTests.CurrentArch;
        public string CurrentLibc => SelfUpdateServiceTests.CurrentLibc;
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

    private sealed class StaticHttpHandler(byte[] payload) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var response = new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new ByteArrayContent(payload),
            };
            return Task.FromResult(response);
        }
    }

    private sealed class StaticHttpClientFactory(HttpMessageHandler handler) : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new(handler, disposeHandler: false);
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
