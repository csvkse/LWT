using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Infrastructure.Features.Plugins;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace LinuxWebTool.UnitTests;

/// <summary>
/// Phase 3 平台级共享环境配置集验收：脱敏列表、清单 envRefs 受控注入、删除语义。
/// </summary>
public sealed class PluginEnvProfilesTests : IDisposable
{
    private readonly string _tempRoot;
    private readonly PluginManager _manager;

    public PluginEnvProfilesTests()
    {
        _tempRoot = Path.Combine(Path.GetTempPath(), "lwt_env_profiles_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempRoot);
        _manager = new PluginManager(NullLogger<PluginManager>.Instance, _tempRoot);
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

    [Fact]
    public async Task Upsert_Then_List_ReturnsOnlyKeyNames_NeverPlaintext()
    {
        var (profile, error) = await _manager.UpsertEnvProfileAsync("claude-gateway", new PluginEnvProfileUpsertRequest
        {
            Variables = new Dictionary<string, string>
            {
                ["ANTHROPIC_BASE_URL"] = "https://gateway.example.com",
                ["ANTHROPIC_API_KEY"] = "sk-test-super-secret-12345",
            },
        });

        Assert.Null(error);
        Assert.NotNull(profile);
        Assert.Equal("claude-gateway", profile!.Name);
        Assert.Equal(
            new[] { "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL" },
            profile.Keys.OrderBy(k => k, StringComparer.Ordinal));

        var list = await _manager.ListEnvProfilesAsync();
        var item = Assert.Single(list);
        Assert.Equal("claude-gateway", item.Name);
        Assert.Equal(2, item.Keys.Count);
        // 摘要 DTO 不含任何值字段：序列化结果中绝不能被明文污染。
        var json = System.Text.Json.JsonSerializer.Serialize(item);
        Assert.DoesNotContain("sk-test-super-secret-12345", json, StringComparison.Ordinal);
        Assert.DoesNotContain("gateway.example.com", json, StringComparison.Ordinal);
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
    public async Task ResolveSharedEnv_InjectsOnlyDeclaredRefs_AndNeverOverridesExplicitOrReserved()
    {
        await _manager.UpsertEnvProfileAsync("claude-gateway", new PluginEnvProfileUpsertRequest
        {
            Variables = new Dictionary<string, string>
            {
                ["ANTHROPIC_BASE_URL"] = "https://gateway.example.com",
                ["ANTHROPIC_API_KEY"] = "sk-test-super-secret-12345",
                ["SHARED_ONLY"] = "from-profile",
            },
        });
        await _manager.UpsertEnvProfileAsync("other-profile", new PluginEnvProfileUpsertRequest
        {
            Variables = new Dictionary<string, string> { ["OTHER_ONLY"] = "nope" },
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
        // manifest.Environment 显式声明的键不被共享配置集覆盖。
        Assert.False(shared.ContainsKey("ANTHROPIC_BASE_URL"));
        // 未被 envRefs 声明的配置集不得注入。
        Assert.False(shared.ContainsKey("OTHER_ONLY"));
        // 平台保留键永不出现在共享结果中（即便底层文件被外部写入）。
        Assert.DoesNotContain(shared.Keys, k => k.StartsWith("LWT_", StringComparison.OrdinalIgnoreCase));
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
}
