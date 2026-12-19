using System.Text.Json;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Infrastructure.Features.Plugins;
using LinuxWebTool.Infrastructure.Features.RemoteHost.Security;
using LinuxWebTool.Infrastructure.Features.Security;
using LinuxWebTool.Infrastructure.Shared.Support;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace LinuxWebTool.UnitTests;

/// <summary>
/// 平台级共享环境配置集 v2 验收：AES-256-GCM 静态加密、脱敏列表、allowedPlugins 最小权限、
/// AI 插件禁读 secret 红线、v1→v2 兼容迁移、ISecretScrubber 日志脱敏与 Consumers 统计。
/// </summary>
public sealed class PluginEnvProfilesTests : IDisposable
{
    private readonly string _tempRoot;
    private readonly HostCredentialProtector _protector;
    private readonly SecretScrubber _scrubber;
    private readonly PluginManager _manager;

    public PluginEnvProfilesTests()
    {
        _tempRoot = Path.Combine(Path.GetTempPath(), "lwt_env_profiles_" + Guid.NewGuid().ToString("N"));
        var dataDir = Path.Combine(_tempRoot, "data");
        var pluginsDir = Path.Combine(dataDir, "plugins");
        Directory.CreateDirectory(pluginsDir);

        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["Data:Directory"] = dataDir,
            })
            .Build();
        var dataPaths = new DataPaths(config, new DummyHostEnvironment(_tempRoot));
        _protector = new HostCredentialProtector(config, dataPaths, NullLogger<HostCredentialProtector>.Instance);
        _scrubber = new SecretScrubber();
        _manager = new PluginManager(_tempRoot, pluginsDir, NullLogger<PluginManager>.Instance, suppressAutoStart: true, preferenceStore: null, _protector, _scrubber);
    }

    public void Dispose()
    {
        try
        {
            if (Directory.Exists(_tempRoot))
            {
                Directory.Delete(_tempRoot, true);
            }
        }
        catch { }
    }

    private string ProfilesFilePath =>
        Path.Combine(_tempRoot, "data", "plugins_data", "shared_env_profiles.json");

    [Fact]
    public async Task Upsert_EncryptsSecretsOnDisk_AndListNeverEchoesPlaintext()
    {
        var (profile, error) = await _manager.UpsertEnvProfileAsync("claude-gateway", new PluginEnvProfileUpsertRequest
        {
            Description = "Claude 网关共享配置",
            AllowedPlugins = ["web-vscode"],
            Entries = new Dictionary<string, PluginEnvEntryUpsertDto>
            {
                ["ANTHROPIC_BASE_URL"] = new() { Kind = "variable", ValueType = "url", Value = "https://gateway.example.com" },
                ["ANTHROPIC_API_KEY"] = new() { Kind = "secret", ValueType = "string", Value = "sk-test-super-secret-12345" },
            },
        });

        Assert.Null(error);
        Assert.NotNull(profile);
        Assert.Equal("claude-gateway", profile!.Name);
        Assert.Equal(1, profile.Revision);
        Assert.True(profile.DecryptHealthy);
        Assert.Equal(["web-vscode"], profile.AllowedPlugins);

        // 磁盘文件为 v2 加密格式，绝不包含明文 secret
        var diskText = await File.ReadAllTextAsync(ProfilesFilePath);
        Assert.DoesNotContain("sk-test-super-secret-12345", diskText, StringComparison.Ordinal);
        Assert.Contains("\"version\": 2", diskText, StringComparison.Ordinal);
        Assert.Contains("\"cipherText\"", diskText, StringComparison.Ordinal);

        var list = await _manager.ListEnvProfilesAsync();
        var item = Assert.Single(list);
        var urlEntry = item.Entries.Single(e => e.Key == "ANTHROPIC_BASE_URL");
        var keyEntry = item.Entries.Single(e => e.Key == "ANTHROPIC_API_KEY");
        Assert.Equal("https://gateway.example.com", urlEntry.DisplayValue);
        Assert.Null(keyEntry.DisplayValue);
        Assert.True(keyEntry.IsSet);

        var json = JsonSerializer.Serialize(item);
        Assert.DoesNotContain("sk-test-super-secret-12345", json, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Upsert_RejectsReservedAndPlatformKeys()
    {
        foreach (var reserved in new[] { "PORT", "LWT_INTERNAL_SECRET", "ASPNETCORE_URLS" })
        {
            var (_, error) = await _manager.UpsertEnvProfileAsync("guarded", new PluginEnvProfileUpsertRequest
            {
                Variables = new Dictionary<string, string> { [reserved] = "x" },
            });
            Assert.NotNull(error);
            Assert.Contains(reserved, error);
        }

        var (_, badName) = await _manager.UpsertEnvProfileAsync("bad name!", new PluginEnvProfileUpsertRequest
        {
            Variables = new Dictionary<string, string> { ["OK_KEY"] = "x" },
        });
        Assert.NotNull(badName);
        Assert.Empty(await _manager.ListEnvProfilesAsync());
    }

    [Fact]
    public async Task ResolveSharedEnv_EnforcesAllowedPlugins_AndBlocksAiPluginsFromSecrets()
    {
        await _manager.UpsertEnvProfileAsync("notify-default", new PluginEnvProfileUpsertRequest
        {
            AllowedPlugins = ["notify-center", "ui-assistant"],
            Entries = new Dictionary<string, PluginEnvEntryUpsertDto>
            {
                ["NOTIFY_URL"] = new() { Kind = "variable", ValueType = "url", Value = "https://push.example.com" },
                ["PUSHPLUS_TOKEN"] = new() { Kind = "secret", Value = "pp-secret-token-abcdef" },
            },
        });

        await _manager.UpsertEnvProfileAsync("host-only", new PluginEnvProfileUpsertRequest
        {
            Variables = new Dictionary<string, string> { ["HOST_SECRET"] = "host-only-value" },
        });

        // 1. 已授权插件可拿到变量与解密后的密钥，并自动登记至 SecretScrubber
        var authorized = new PluginManifest
        {
            Id = "notify-center",
            Name = "Notify Center",
            EnvRefs = ["notify-default", "host-only"],
        };
        var env = _manager.ResolveSharedEnvForManifest(authorized);
        Assert.Equal("https://push.example.com", env["NOTIFY_URL"]);
        Assert.Equal("pp-secret-token-abcdef", env["PUSHPLUS_TOKEN"]);
        Assert.False(env.ContainsKey("HOST_SECRET")); // host-only 默认 allowedPlugins=[]
        Assert.Equal("token=***", _scrubber.Scrub("token=pp-secret-token-abcdef"));

        // 2. 未授权插件即使声明 envRefs 也拿不到任何值
        var unauthorized = new PluginManifest
        {
            Id = "untrusted-plugin",
            Name = "Untrusted",
            EnvRefs = ["notify-default"],
        };
        Assert.Empty(_manager.ResolveSharedEnvForManifest(unauthorized));

        // 3. AI 插件即使误列入 allowedPlugins 也禁止读取 secret 明文
        var aiPlugin = new PluginManifest
        {
            Id = "ui-assistant",
            Name = "UI Assistant",
            EnvRefs = ["notify-default"],
        };
        var aiEnv = _manager.ResolveSharedEnvForManifest(aiPlugin);
        Assert.Equal("https://push.example.com", aiEnv["NOTIFY_URL"]);
        Assert.False(aiEnv.ContainsKey("PUSHPLUS_TOKEN"));
    }

    [Fact]
    public async Task ResolveSharedEnv_NeverOverridesExplicitOrReserved()
    {
        await _manager.UpsertEnvProfileAsync("claude-gateway", new PluginEnvProfileUpsertRequest
        {
            AllowedPlugins = ["env-demo"],
            Variables = new Dictionary<string, string>
            {
                ["ANTHROPIC_BASE_URL"] = "https://gateway.example.com",
                ["ANTHROPIC_API_KEY"] = "sk-test-super-secret-12345",
                ["SHARED_ONLY"] = "from-profile",
            },
        });

        var manifest = new PluginManifest
        {
            Id = "env-demo",
            Name = "Env Demo",
            EnvRefs = ["claude-gateway"],
            Environment = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
            {
                ["ANTHROPIC_BASE_URL"] = "https://explicit.example.com",
            },
        };

        var shared = _manager.ResolveSharedEnvForManifest(manifest);
        Assert.Equal("sk-test-super-secret-12345", shared["ANTHROPIC_API_KEY"]);
        Assert.Equal("from-profile", shared["SHARED_ONLY"]);
        Assert.False(shared.ContainsKey("ANTHROPIC_BASE_URL"));
        Assert.DoesNotContain(shared.Keys, k => k.StartsWith("LWT_", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public async Task Upsert_KeepExisting_PreservesSecretWhenUpdatingMetadata()
    {
        await _manager.UpsertEnvProfileAsync("p1", new PluginEnvProfileUpsertRequest
        {
            AllowedPlugins = ["plugin-a"],
            Entries = new Dictionary<string, PluginEnvEntryUpsertDto>
            {
                ["API_KEY"] = new() { Kind = "secret", Value = "super-secret-9999" },
            },
        });

        var (updated, error) = await _manager.UpsertEnvProfileAsync("p1", new PluginEnvProfileUpsertRequest
        {
            AllowedPlugins = ["plugin-a", "plugin-b"],
            Description = "updated",
            Entries = new Dictionary<string, PluginEnvEntryUpsertDto>
            {
                ["API_KEY"] = new() { Kind = "secret", KeepExisting = true, Description = "kept" },
            },
        });

        Assert.Null(error);
        Assert.Equal(2, updated!.Revision);
        var env = _manager.ResolveSharedEnvForManifest(new PluginManifest
        {
            Id = "plugin-b",
            Name = "B",
            EnvRefs = ["p1"],
        });
        Assert.Equal("super-secret-9999", env["API_KEY"]);
    }

    [Fact]
    public async Task LegacyV1File_ReadsWithWarningFlag_AndBacksUpOnUpgrade()
    {
        Directory.CreateDirectory(Path.GetDirectoryName(ProfilesFilePath)!);
        await File.WriteAllTextAsync(ProfilesFilePath, """
        {
          "version": 1,
          "profiles": {
            "legacy-gw": {
              "updatedAtUtc": "2026-12-01T00:00:00Z",
              "variables": {
                "LEGACY_KEY": "legacy-secret-value"
              }
            }
          }
        }
        """);

        var list = await _manager.ListEnvProfilesAsync();
        var item = Assert.Single(list);
        Assert.True(item.LegacyOpenRef);
        Assert.Contains("LEGACY_KEY", item.Keys);

        // 旧版 v1 允许兼容注入
        var env = _manager.ResolveSharedEnvForManifest(new PluginManifest
        {
            Id = "any-plugin",
            Name = "Any",
            EnvRefs = ["legacy-gw"],
        });
        Assert.Equal("legacy-secret-value", env["LEGACY_KEY"]);

        // 管理员保存后自动备份 .v1.bak 并升级为 v2 加密格式
        var (upgraded, err) = await _manager.UpsertEnvProfileAsync("legacy-gw", new PluginEnvProfileUpsertRequest
        {
            AllowedPlugins = ["any-plugin"],
            Entries = new Dictionary<string, PluginEnvEntryUpsertDto>
            {
                ["LEGACY_KEY"] = new() { Kind = "secret", KeepExisting = true },
            },
        });
        Assert.Null(err);
        Assert.False(upgraded!.LegacyOpenRef);
        Assert.True(File.Exists(ProfilesFilePath + ".v1.bak"));
        var upgradedDisk = await File.ReadAllTextAsync(ProfilesFilePath);
        Assert.Contains("\"version\": 2", upgradedDisk, StringComparison.Ordinal);
    }

    [Fact]
    public async Task DeleteEnvProfile_RemovesProfile()
    {
        await _manager.UpsertEnvProfileAsync("to-delete", new PluginEnvProfileUpsertRequest
        {
            Variables = new Dictionary<string, string> { ["SOME_KEY"] = "value" },
        });

        var (success, error) = await _manager.DeleteEnvProfileAsync("to-delete");
        Assert.True(success);
        Assert.Null(error);
        Assert.Empty(await _manager.ListEnvProfilesAsync());

        var (missingSuccess, missingError) = await _manager.DeleteEnvProfileAsync("to-delete");
        Assert.False(missingSuccess);
        Assert.NotNull(missingError);
    }

    [Fact]
    public void SecretScrubber_MasksLongestFirst_AndIgnoresTooShortSecrets()
    {
        var scrubber = new SecretScrubber();
        scrubber.RegisterSecret("abc"); // 太短，忽略
        scrubber.RegisterSecret("secret-1");
        scrubber.RegisterSecret("secret-1-extended");

        var output = scrubber.Scrub("k=secret-1-extended short=abc sub=secret-1");
        Assert.Equal("k=*** short=abc sub=***", output);
    }

    private sealed class DummyHostEnvironment(string contentRootPath) : IHostEnvironment
    {
        public string EnvironmentName { get; set; } = Environments.Development;
        public string ApplicationName { get; set; } = "LinuxWebTool.Tests";
        public string ContentRootPath { get; set; } = contentRootPath;
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
    }
}
