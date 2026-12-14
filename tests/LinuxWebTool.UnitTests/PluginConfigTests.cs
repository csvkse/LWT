using System.Text.Json;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Infrastructure.Features.Plugins;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace LinuxWebTool.UnitTests;

/// <summary>
/// 平台级声明式配置中心验收：默认值补齐、类型校验、密钥分离落盘与 x-restart-required 结论。
/// </summary>
public sealed class PluginConfigTests : IDisposable
{
    private const string PluginId = "config-demo";

    private readonly string _tempRoot;
    private readonly PluginManager _manager;

    public PluginConfigTests()
    {
        _tempRoot = Path.Combine(Path.GetTempPath(), "lwt_plugin_config_" + Guid.NewGuid().ToString("N"));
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
    public async Task GetPluginConfig_FillsSchemaDefaults_AndReportsSecretsPresence()
    {
        WritePlugin(schema: true);

        var document = await _manager.GetPluginConfigAsync(PluginId);

        Assert.NotNull(document);
        Assert.True(document!.HasSchema);
        Assert.Equal("1.0.0", document.Config["appVersion"].GetString());
        Assert.Equal("https://registry.example.com", document.Config["npmRegistry"].GetString());
        Assert.True(document.Config["autoStartApp"].GetBoolean());
        // 密钥字段绝不进入明文配置视图。
        Assert.False(document.Config.ContainsKey("providerApiKey"));
        Assert.False(document.Secrets["providerApiKey"]);
    }

    [Fact]
    public async Task GetPluginConfig_WithoutSchema_ReturnsExistingConfigAndNoSchema()
    {
        WritePlugin(schema: false);
        var volume = VolumeDir();
        await File.WriteAllTextAsync(
            Path.Combine(volume, "config.json"),
            """{"customOption":"kept"}""");

        var document = await _manager.GetPluginConfigAsync(PluginId);

        Assert.NotNull(document);
        Assert.False(document!.HasSchema);
        Assert.Equal("kept", document.Config["customOption"].GetString());
        Assert.Empty(document.Secrets);
    }

    [Fact]
    public async Task SavePluginConfig_RejectsTypeMismatch()
    {
        WritePlugin(schema: true);

        var response = await _manager.SavePluginConfigAsync(PluginId, new PluginConfigUpdateRequest
        {
            Config = new Dictionary<string, JsonElement>
            {
                ["appVersion"] = JsonSerializer.SerializeToElement(42),
            },
        });

        Assert.False(response.Ok);
        Assert.Contains("appVersion", response.Error);
    }

    [Fact]
    public async Task SavePluginConfig_WritesSecretsSeparately_AndNeverEchoesPlaintext()
    {
        WritePlugin(schema: true);

        var response = await _manager.SavePluginConfigAsync(PluginId, new PluginConfigUpdateRequest
        {
            Config = new Dictionary<string, JsonElement>
            {
                ["appVersion"] = JsonSerializer.SerializeToElement("2.0.0"),
            },
            Secrets = new Dictionary<string, string>
            {
                ["providerApiKey"] = "sk-test-super-secret-12345",
            },
        });

        Assert.True(response.Ok);
        Assert.True(response.Secrets["providerApiKey"]);

        var volume = VolumeDir();
        var configJson = await File.ReadAllTextAsync(Path.Combine(volume, "config.json"));
        var secretsJson = await File.ReadAllTextAsync(Path.Combine(volume, "secrets.json"));

        Assert.Contains("2.0.0", configJson);
        Assert.DoesNotContain("sk-test-super-secret-12345", configJson);
        Assert.DoesNotContain("providerApiKey", configJson);
        Assert.Contains("sk-test-super-secret-12345", secretsJson);

        // GET 必须只回布尔标志，明文永不出现在响应里。
        var document = await _manager.GetPluginConfigAsync(PluginId);
        Assert.NotNull(document);
        Assert.True(document!.Secrets["providerApiKey"]);
        Assert.False(document.Config.ContainsKey("providerApiKey"));
        Assert.DoesNotContain(
            "sk-test-super-secret-12345",
            JsonSerializer.Serialize(document, new JsonSerializerOptions { WriteIndented = false }));
    }

    [Fact]
    public async Task SavePluginConfig_AcceptsOnlyDeclaredSecretFields()
    {
        WritePlugin(schema: true);

        var response = await _manager.SavePluginConfigAsync(PluginId, new PluginConfigUpdateRequest
        {
            Secrets = new Dictionary<string, string> { ["appVersion"] = "not-a-secret" },
        });

        Assert.False(response.Ok);
        Assert.Contains("appVersion", response.Error);
        Assert.False(File.Exists(Path.Combine(VolumeDir(), "secrets.json")));
    }

    [Fact]
    public async Task SavePluginConfig_RestartRequiredChange_IsFlagged()
    {
        WritePlugin(schema: true);

        var changedSecret = await _manager.SavePluginConfigAsync(PluginId, new PluginConfigUpdateRequest
        {
            Secrets = new Dictionary<string, string> { ["providerApiKey"] = "sk-test-super-secret-12345" },
        });
        Assert.True(changedSecret.Ok);
        Assert.True(changedSecret.RestartRecommended);
        // 插件未运行，不得触发重启。
        Assert.False(changedSecret.RestartTriggered);

        var unchangedSecret = await _manager.SavePluginConfigAsync(PluginId, new PluginConfigUpdateRequest
        {
            Secrets = new Dictionary<string, string> { ["providerApiKey"] = "sk-test-super-secret-12345" },
        });
        Assert.True(unchangedSecret.Ok);
        Assert.False(unchangedSecret.RestartRecommended);

        var plainField = await _manager.SavePluginConfigAsync(PluginId, new PluginConfigUpdateRequest
        {
            Config = new Dictionary<string, JsonElement>
            {
                ["npmRegistry"] = JsonSerializer.SerializeToElement("https://mirror.example.com"),
            },
        });
        Assert.True(plainField.Ok);
        Assert.False(plainField.RestartRecommended);
    }

    private string VolumeDir()
    {
        // PluginManager 的持久卷布局：{baseDir}/data/plugins_data/volumes/{id}
        var volume = Path.Combine(_tempRoot, "data", "plugins_data", "volumes", PluginId);
        Directory.CreateDirectory(volume);
        return volume;
    }

    private void WritePlugin(bool schema)
    {
        var dir = Path.Combine(_tempRoot, "data", "plugins", PluginId);
        Directory.CreateDirectory(dir);

        var schemaFragment = schema
            ? """
              ,"configSchema": {
                "type": "object",
                "properties": {
                  "appVersion": { "type": "string", "default": "1.0.0" },
                  "npmRegistry": { "type": "string", "default": "https://registry.example.com" },
                  "providerApiKey": { "type": "string", "x-secret": true, "x-restart-required": true },
                  "autoStartApp": { "type": "boolean", "default": true },
                  "maxWorkers": { "type": "integer", "default": 2 }
                }
              }
              """
            : string.Empty;

        File.WriteAllText(
            Path.Combine(dir, "plugin.json"),
            $$"""
              {
                "manifestVersion": 3,
                "id": "{{PluginId}}",
                "name": "Config Demo",
                "profile": "Resident",
                "runtime": "Node",
                "entrypoint": "plugin.js"
                {{schemaFragment}}
              }
              """);

        Directory.CreateDirectory(VolumeDir());
    }
}
