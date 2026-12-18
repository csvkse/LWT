using System.Formats.Tar;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Contracts.Features.SelfUpdate.Contracts;
using LinuxWebTool.Infrastructure.Features.SelfUpdate;
using LinuxWebTool.Infrastructure.Shared.Support;
using LinuxWebTool.WebHost.Features.SelfUpdate.Routes;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Xunit;

namespace LinuxWebTool.UnitTests.Features.SelfUpdate;

public sealed class SelfUpdateBundleAndRestartTests
{
    [Fact]
    public async Task ExportBundle_Excludes_RuntimeData_And_Credentials_And_Writes_Manifest()
    {
        var ctx = CreateContext();
        try
        {
            var fixture = Path.Combine(ctx.Root, "export-fixture");
            WriteFile(Path.Combine(fixture, "bin", "LinuxWebTool.WebHost"), "elf");
            WriteFile(Path.Combine(fixture, "wwwroot", "index.html"), "<html></html>");
            WriteFile(Path.Combine(fixture, "appsettings.json"), "{}");

            WriteFile(Path.Combine(fixture, "data", "linuxweb.db"), "db");
            WriteFile(Path.Combine(fixture, "data", "admin.json"), "{}");
            WriteFile(Path.Combine(fixture, "logs", "app.log"), "log");
            WriteFile(Path.Combine(fixture, "env", ".envdev"), "SECRET=1");
            WriteFile(Path.Combine(fixture, "runtime", "state.json"), "{}");
            WriteFile(Path.Combine(fixture, ".git", "config"), "[core]");
            WriteFile(Path.Combine(fixture, "admin.json"), "{}");
            WriteFile(Path.Combine(fixture, "secret.key"), "key");
            WriteFile(Path.Combine(fixture, "linuxweb.db"), "db");
            WriteFile(Path.Combine(fixture, "linuxweb.db-wal"), "wal");
            WriteFile(Path.Combine(fixture, "linuxweb.db-shm"), "shm");
            WriteFile(Path.Combine(fixture, "agent-token.sha256"), "token");
            WriteFile(Path.Combine(fixture, "node-id.txt"), "node");
            WriteFile(Path.Combine(fixture, "appsettings.Development.json"), "{}");

            using var output = new MemoryStream();
            var descriptor = await ctx.Service.ExportBundleAsync(output, fixture);
            var archiveBytes = output.ToArray();

            Assert.Equal(archiveBytes.Length, descriptor.SizeBytes);
            Assert.Equal(ExpectedSha256(archiveBytes), descriptor.Sha256);
            Assert.Equal(SelfUpdateRuntimeProbe.DetectBundleOs(), descriptor.Manifest.Os);
            Assert.Equal(SelfUpdateRuntimeProbe.DetectBundleArch(), descriptor.Manifest.Arch);
            Assert.Equal(SelfUpdateRuntimeProbe.DetectBundleLibc(), descriptor.Manifest.Libc);
            Assert.Equal(SelfUpdateRuntimeProbe.DetectPublishMode(), descriptor.Manifest.PublishMode);
            Assert.False(string.IsNullOrWhiteSpace(descriptor.Manifest.Version));

            var entries = await ReadTarGzEntriesAsync(archiveBytes);
            Assert.Contains("lwt-bundle-manifest.json", entries.Keys);
            Assert.Contains("bin/LinuxWebTool.WebHost", entries.Keys);
            Assert.Contains("wwwroot/index.html", entries.Keys);
            Assert.Contains("appsettings.json", entries.Keys);

            Assert.DoesNotContain(entries.Keys, name => name.StartsWith("data/", StringComparison.OrdinalIgnoreCase));
            Assert.DoesNotContain(entries.Keys, name => name.StartsWith("logs/", StringComparison.OrdinalIgnoreCase));
            Assert.DoesNotContain(entries.Keys, name => name.StartsWith("env/", StringComparison.OrdinalIgnoreCase));
            Assert.DoesNotContain(entries.Keys, name => name.StartsWith("runtime/", StringComparison.OrdinalIgnoreCase));
            Assert.DoesNotContain(entries.Keys, name => name.StartsWith(".git/", StringComparison.OrdinalIgnoreCase));
            foreach (var forbidden in new[]
            {
                "admin.json", "secret.key", "linuxweb.db", "linuxweb.db-wal", "linuxweb.db-shm",
                "agent-token.sha256", "node-id.txt", "appsettings.Development.json",
            })
            {
                Assert.DoesNotContain(entries.Keys, name =>
                    string.Equals(name, forbidden, StringComparison.OrdinalIgnoreCase)
                    || name.EndsWith("/" + forbidden, StringComparison.OrdinalIgnoreCase));
            }

            var manifest = JsonSerializer.Deserialize<RuntimeBundleManifest>(
                entries["lwt-bundle-manifest.json"],
                new JsonSerializerOptions { PropertyNameCaseInsensitive = true });
            Assert.NotNull(manifest);
            Assert.Equal(entries.Count, manifest!.FileCount);
            Assert.NotEqual(default, manifest.CreatedAtUtc);
            Assert.Equal(descriptor.Manifest.Version, manifest.Version);
            Assert.Equal(descriptor.Manifest.Os, manifest.Os);
            Assert.Equal(descriptor.Manifest.Arch, manifest.Arch);
            Assert.Equal(descriptor.Manifest.Libc, manifest.Libc);
            Assert.Equal(descriptor.Manifest.PublishMode, manifest.PublishMode);
        }
        finally
        {
            ctx.Dispose();
        }
    }

    [Fact]
    public async Task UploadStage_Rejects_Incompatible_Os_Arch_Libc_And_PublishMode_With_409()
    {
        var ctx = CreateContext();
        try
        {
            var baseManifest = CurrentBundleManifest();
            var cases = new[]
            {
                baseManifest with { Os = baseManifest.Os == "linux" ? "windows" : "linux" },
                baseManifest with { Arch = baseManifest.Arch == "arm64" ? "x64" : "arm64" },
                baseManifest with { Libc = baseManifest.Libc == "musl" ? "glibc" : "musl" },
                baseManifest with { PublishMode = baseManifest.PublishMode == "jit" ? "aot" : "jit" },
            };

            foreach (var manifest in cases)
            {
                var bundle = await BuildBundleAsync(manifest, new Dictionary<string, byte[]>
                {
                    ["wwwroot/index.html"] = Encoding.UTF8.GetBytes("<html></html>"),
                });
                var result = await ctx.Service.StageBundleUploadAsync(
                    new MemoryStream(bundle),
                    expectedSha256: null,
                    autoActivate: false,
                    updatePolicy: null,
                    detachPlugins: false);

                Assert.Equal(409, result.StatusCode);
                Assert.False(result.Success);
                Assert.Contains("运行时不兼容", result.Message);
                Assert.Contains($"{manifest.Os}/{manifest.Arch}/{manifest.Libc}/{manifest.PublishMode}", result.Message);
            }

            var releasesDir = Path.Combine(ctx.Root, "runtime", "releases");
            Assert.True(!Directory.Exists(releasesDir) || !Directory.EnumerateFileSystemEntries(releasesDir).Any());
        }
        finally
        {
            ctx.Dispose();
        }
    }

    [Fact]
    public async Task UploadStage_Sha256_Mismatch_And_Invalid_Header_Return_400()
    {
        var ctx = CreateContext();
        try
        {
            var bundle = await BuildCompatibleBundleAsync();
            var wrongSha = new string('a', 64);

            var mismatch = await ctx.Service.StageBundleUploadAsync(
                new MemoryStream(bundle),
                expectedSha256: wrongSha,
                autoActivate: false,
                updatePolicy: null,
                detachPlugins: false);
            Assert.Equal(400, mismatch.StatusCode);
            Assert.False(mismatch.Success);
            Assert.Contains("SHA-256", mismatch.Message);

            var invalid = await ctx.Service.StageBundleUploadAsync(
                new MemoryStream(bundle),
                expectedSha256: "not-a-sha",
                autoActivate: false,
                updatePolicy: null,
                detachPlugins: false);
            Assert.Equal(400, invalid.StatusCode);
            Assert.False(invalid.Success);

            var releasesDir = Path.Combine(ctx.Root, "runtime", "releases");
            Assert.True(!Directory.Exists(releasesDir) || !Directory.EnumerateFileSystemEntries(releasesDir).Any());
        }
        finally
        {
            ctx.Dispose();
        }
    }

    [Fact]
    public async Task UploadStage_Compatible_Bundle_Stages_And_AutoActivates()
    {
        var ctx = CreateContext();
        var previousExitCode = Environment.ExitCode;
        try
        {
            var manifest = CurrentBundleManifest() with { Version = "v9.9.9-bundle" };
            var bundle = await BuildBundleAsync(manifest, new Dictionary<string, byte[]>
            {
                ["LinuxWebTool.WebHost"] = Encoding.UTF8.GetBytes("elf"),
                ["wwwroot/index.html"] = Encoding.UTF8.GetBytes("<html>bundle</html>"),
            });
            var sha = ExpectedSha256(bundle);

            var stageOnly = await ctx.Service.StageBundleUploadAsync(
                new MemoryStream(bundle),
                expectedSha256: sha,
                autoActivate: false,
                updatePolicy: null,
                detachPlugins: false);
            Assert.Equal(200, stageOnly.StatusCode);
            Assert.True(stageOnly.Success, stageOnly.Message);
            Assert.NotNull(stageOnly.Stage);
            Assert.Null(stageOnly.Activation);
            Assert.False(string.IsNullOrWhiteSpace(stageOnly.Stage!.SlotId));
            Assert.Equal("L3", stageOnly.Stage.Layer);
            Assert.True(stageOnly.Stage.RequiresRestart);

            var slotDir = Path.Combine(ctx.Root, "runtime", "releases", stageOnly.Stage.SlotId!);
            Assert.True(File.Exists(Path.Combine(slotDir, "bin", "LinuxWebTool.WebHost")));
            Assert.True(File.Exists(Path.Combine(slotDir, "wwwroot", "index.html")));
            Assert.True(File.Exists(Path.Combine(slotDir, "manifest.json")));

            var activated = await ctx.Service.StageBundleUploadAsync(
                new MemoryStream(bundle),
                expectedSha256: sha,
                autoActivate: true,
                updatePolicy: SelfUpdatePolicies.Immediate,
                detachPlugins: true);
            Assert.Equal(200, activated.StatusCode);
            Assert.True(activated.Success, activated.Message);
            Assert.NotNull(activated.Activation);
            Assert.True(activated.Activation!.Success, activated.Activation.Message);
            Assert.True(activated.Activation.Stopping);
            Assert.Equal(42, activated.Activation.ExitCode);
            Assert.True(File.Exists(Path.Combine(ctx.Root, "runtime", ".detach-plugins-once")));
        }
        finally
        {
            Environment.ExitCode = previousExitCode;
            ctx.Dispose();
        }
    }

    [Fact]
    public async Task Restart_Endpoint_Returns_202_And_Triggers_Graceful_Stop()
    {
        var ctx = CreateContext();
        var previousLauncher = Environment.GetEnvironmentVariable("LWT_LAUNCHER_ACTIVE");
        try
        {
            Environment.SetEnvironmentVariable("LWT_LAUNCHER_ACTIVE", null);
            var controller = new SelfUpdateController(ctx.Service, ctx.Workloads);
            var httpContext = CreateHttpContext();
            controller.HttpContext = httpContext;

            var result = await controller.Restart(new RestartRequest { DetachPlugins = true }, CancellationToken.None);
            await result.ExecuteAsync(httpContext);

            Assert.Equal(202, httpContext.Response.StatusCode);
            var responseBody = (MemoryStream)httpContext.Response.Body;
            responseBody.Position = 0;
            using var doc = JsonDocument.Parse(responseBody);
            Assert.True(doc.RootElement.GetProperty("accepted").GetBoolean());
            Assert.False(doc.RootElement.GetProperty("launcherActive").GetBoolean());
            Assert.False(string.IsNullOrWhiteSpace(doc.RootElement.GetProperty("message").GetString()));
            Assert.True(File.Exists(Path.Combine(ctx.Root, "runtime", ".detach-plugins-once")));

            var deadline = DateTime.UtcNow.AddSeconds(3);
            while (DateTime.UtcNow < deadline && Volatile.Read(ref ctx.Lifetime.StopCount) == 0)
            {
                await Task.Delay(50);
            }
            Assert.True(Volatile.Read(ref ctx.Lifetime.StopCount) > 0);
        }
        finally
        {
            Environment.SetEnvironmentVariable("LWT_LAUNCHER_ACTIVE", previousLauncher);
            ctx.Dispose();
        }
    }

    [Fact]
    public async Task New_Endpoints_Reject_ApiKey_Principal_With_403()
    {
        var ctx = CreateContext();
        try
        {
            var controller = new SelfUpdateController(ctx.Service, ctx.Workloads);
            var httpContext = CreateHttpContext();
            httpContext.User = new ClaimsPrincipal(new ClaimsIdentity(new[]
            {
                new Claim("TokenType", "ApiKey"),
            }, "ApiKey"));
            controller.HttpContext = httpContext;

            foreach (var result in new[]
            {
                await controller.ExportBundle(CancellationToken.None),
                await controller.UploadStage(CancellationToken.None),
                await controller.Restart(new RestartRequest(), CancellationToken.None),
            })
            {
                httpContext.Response.Body = new MemoryStream();
                await result.ExecuteAsync(httpContext);
                Assert.Equal(403, httpContext.Response.StatusCode);
            }
        }
        finally
        {
            ctx.Dispose();
        }
    }

    // ---------- 测试基础设施 ----------

    private static DefaultHttpContext CreateHttpContext()
    {
        var services = new ServiceCollection();
        services.AddLogging();
        return new DefaultHttpContext
        {
            RequestServices = services.BuildServiceProvider(),
            Response = { Body = new MemoryStream() },
        };
    }

    private static RuntimeBundleManifest CurrentBundleManifest() => new()
    {
        Version = "v9.9.9",
        Os = SelfUpdateRuntimeProbe.DetectBundleOs(),
        Arch = SelfUpdateRuntimeProbe.DetectBundleArch(),
        Libc = SelfUpdateRuntimeProbe.DetectBundleLibc(),
        PublishMode = SelfUpdateRuntimeProbe.DetectPublishMode(),
        CreatedAtUtc = new DateTimeOffset(2026, 12, 18, 0, 0, 0, TimeSpan.Zero),
        FileCount = 2,
    };

    private static async Task<byte[]> BuildCompatibleBundleAsync()
    {
        return await BuildBundleAsync(CurrentBundleManifest(), new Dictionary<string, byte[]>
        {
            ["wwwroot/index.html"] = Encoding.UTF8.GetBytes("<html></html>"),
        });
    }

    private static async Task<byte[]> BuildBundleAsync(RuntimeBundleManifest manifest, Dictionary<string, byte[]> files)
    {
        using var output = new MemoryStream();
        await using (var gzip = new GZipStream(output, CompressionLevel.Fastest, leaveOpen: true))
        {
            using var tar = new TarWriter(gzip, TarEntryFormat.Pax, leaveOpen: true);
            var manifestBytes = JsonSerializer.SerializeToUtf8Bytes(manifest, new JsonSerializerOptions
            {
                PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
            });
            using (var manifestStream = new MemoryStream(manifestBytes))
            {
                await tar.WriteEntryAsync(new PaxTarEntry(TarEntryType.RegularFile, "lwt-bundle-manifest.json")
                {
                    DataStream = manifestStream,
                });
            }
            foreach (var (name, content) in files)
            {
                using var stream = new MemoryStream(content);
                await tar.WriteEntryAsync(new PaxTarEntry(TarEntryType.RegularFile, name)
                {
                    DataStream = stream,
                });
            }
        }
        return output.ToArray();
    }

    private static async Task<Dictionary<string, byte[]>> ReadTarGzEntriesAsync(byte[] archiveBytes)
    {
        var entries = new Dictionary<string, byte[]>(StringComparer.Ordinal);
        await using var input = new MemoryStream(archiveBytes);
        await using var gzip = new GZipStream(input, CompressionMode.Decompress);
        using var reader = new TarReader(gzip, leaveOpen: true);
        while (await reader.GetNextEntryAsync(copyData: false) is { } entry)
        {
            if (entry.DataStream is null)
            {
                continue;
            }
            using var buffer = new MemoryStream();
            await entry.DataStream.CopyToAsync(buffer);
            entries[entry.Name] = buffer.ToArray();
        }
        return entries;
    }

    private static string ExpectedSha256(byte[] bytes) =>
        Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();

    private static void WriteFile(string path, string content)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, content);
    }

    private static TestContext CreateContext()
    {
        var root = Path.Combine(Path.GetTempPath(), "lwt-bundle-test-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["Data:Directory"] = root })
            .Build();
        var dataPaths = new DataPaths(configuration, new DummyHostEnvironment(root));
        var pluginManager = DispatchProxy.Create<IPluginManager, StubPluginManagerProxy>();
        var lifetime = new FakeLifetime();
        var workloads = new FakeWorkloads();
        var previousRuntime = Environment.GetEnvironmentVariable("LWT_RUNTIME_DIR");
        var previousSlot = Environment.GetEnvironmentVariable("LWT_RUNTIME_SLOT");
        SelfUpdateService service;
        try
        {
            Environment.SetEnvironmentVariable("LWT_RUNTIME_DIR", null);
            Environment.SetEnvironmentVariable("LWT_RUNTIME_SLOT", null);
            service = new SelfUpdateService(pluginManager, workloads, new FakeReleaseClient(), lifetime, dataPaths, configuration);
        }
        finally
        {
            Environment.SetEnvironmentVariable("LWT_RUNTIME_DIR", previousRuntime);
            Environment.SetEnvironmentVariable("LWT_RUNTIME_SLOT", previousSlot);
        }
        return new TestContext(root, service, lifetime, workloads);
    }

    private sealed class TestContext(string root, SelfUpdateService service, FakeLifetime lifetime, FakeWorkloads workloads) : IDisposable
    {
        public string Root { get; } = root;
        public SelfUpdateService Service { get; } = service;
        public FakeLifetime Lifetime { get; } = lifetime;
        public FakeWorkloads Workloads { get; } = workloads;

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
        public int StopCount;
        public CancellationToken ApplicationStarted => CancellationToken.None;
        public CancellationToken ApplicationStopping => CancellationToken.None;
        public CancellationToken ApplicationStopped => CancellationToken.None;
        public void StopApplication() => Interlocked.Increment(ref StopCount);
    }

    private sealed class FakeWorkloads : IActiveWorkloadService
    {
        public Task<ActiveWorkloadSnapshot> GetSnapshotAsync(CancellationToken cancellationToken = default)
            => Task.FromResult(new ActiveWorkloadSnapshot { IsIdle = true, TotalActive = 0 });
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
