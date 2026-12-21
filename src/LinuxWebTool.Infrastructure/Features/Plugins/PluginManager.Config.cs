using System.Text.Json;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Contracts.Shared.Support;

namespace LinuxWebTool.Infrastructure.Features.Plugins;

/// <summary>
/// 平台级声明式配置中心：盘活 <see cref="PluginManifest.ConfigSchema"/>，
/// 把非敏感配置与密钥分离落盘（<c>config.json</c> / <c>secrets.json</c>），
/// 密钥永不回显、永不写入配置文件明文视图。
/// </summary>
public sealed partial class PluginManager
{
    private const string ConfigFileName = "config.json";
    private const string SecretsFileName = "secrets.json";
    private const string SecretExtension = "x-secret";
    private const string RestartRequiredExtension = "x-restart-required";

    /// <summary>读取插件声明式配置（脱敏快照）。插件不存在时返回 null。</summary>
    public async ValueTask<PluginConfigDocumentDto?> GetPluginConfigAsync(string id, CancellationToken ct = default)
    {
        if (!PluginSecurityGuard.IsValidPluginId(id)) return null;

        var manifest = await LoadManifestForConfigAsync(id, ct);
        if (manifest is null) return null;

        var schema = ReadConfigSchemaProperties(manifest.ConfigSchema);
        var volumeDir = GetPluginVolumeDir(id);
        var rawConfig = await ReadJsonObjectAsync(Path.Combine(volumeDir, ConfigFileName), ct);
        var rawSecrets = await ReadJsonObjectAsync(Path.Combine(volumeDir, SecretsFileName), ct);

        return BuildConfigDocument(schema, rawConfig, rawSecrets);
    }

    /// <summary>
    /// 保存插件声明式配置：普通字段原子写入 <c>config.json</c>，密钥原子写入 <c>secrets.json</c>（0600）。
    /// </summary>
    public async ValueTask<PluginConfigUpdateResponse> SavePluginConfigAsync(
        string id,
        PluginConfigUpdateRequest request,
        CancellationToken ct = default)
    {
        if (!PluginSecurityGuard.IsValidPluginId(id))
        {
            return new PluginConfigUpdateResponse { Ok = false, Error = "非法插件 ID" };
        }

        var manifest = await LoadManifestForConfigAsync(id, ct);
        if (manifest is null)
        {
            return new PluginConfigUpdateResponse { Ok = false, Error = $"未找到插件: {id}" };
        }

        var schema = ReadConfigSchemaProperties(manifest.ConfigSchema);
        var volumeDir = GetPluginVolumeDir(id);
        var configPath = Path.Combine(volumeDir, ConfigFileName);
        var secretsPath = Path.Combine(volumeDir, SecretsFileName);

        var currentConfig = await ReadJsonObjectAsync(configPath, ct);
        var currentSecrets = await ReadJsonObjectAsync(secretsPath, ct);

        var nextConfig = new Dictionary<string, JsonElement>(currentConfig, StringComparer.Ordinal);
        var nextSecrets = new Dictionary<string, JsonElement>(currentSecrets, StringComparer.Ordinal);
        var restartRecommended = false;

        // 1. 普通配置：按 schema 校验类型；schema 未声明的字段原样接受（兼容历史 config.json）。
        if (request.Config is not null)
        {
            foreach (var (key, value) in request.Config)
            {
                if (IsSecretField(schema, key))
                {
                    // 密钥字段绝不允许经 config.json 落盘。
                    continue;
                }

                if (TryGetSchemaField(schema, key, out var field) &&
                    !IsValueCompatible(field, value))
                {
                    return new PluginConfigUpdateResponse
                    {
                        Ok = false,
                        Error = $"字段 '{key}' 类型不匹配，期望 {GetSchemaType(field) ?? "未知"}"
                    };
                }

                if (TryGetSchemaField(schema, key, out var existingField) &&
                    IsRestartRequired(existingField) &&
                    !JsonEquals(nextConfig.TryGetValue(key, out var before) ? before : default, value))
                {
                    restartRecommended = true;
                }

                nextConfig[key] = value;
            }
        }

        // 2. 密钥：只接受 schema 标记为 x-secret 的字段；空字符串表示清除。
        if (request.Secrets is not null)
        {
            foreach (var (key, value) in request.Secrets)
            {
                if (schema.Count > 0 && !IsSecretField(schema, key))
                {
                    return new PluginConfigUpdateResponse
                    {
                        Ok = false,
                        Error = $"字段 '{key}' 不是密钥字段（未声明 x-secret）"
                    };
                }

                if (TryGetSchemaField(schema, key, out var secretField) &&
                    IsRestartRequired(secretField) &&
                    !SecretEquals(nextSecrets, key, value))
                {
                    restartRecommended = true;
                }

                if (string.IsNullOrEmpty(value))
                {
                    nextSecrets.Remove(key);
                }
                else
                {
                    nextSecrets[key] = JsonSerializer.SerializeToElement(
                        value,
                        Adapters.PluginJsonContext.Default.String);
                }
            }
        }

        // 3. 补齐 schema 默认值（仅在首次落盘、字段缺失时写入）。
        ApplySchemaDefaults(schema, nextConfig);

        try
        {
            await WriteJsonObjectAtomicAsync(configPath, nextConfig, mode: null, ct);
            if (nextSecrets.Count > 0 || File.Exists(secretsPath))
            {
                await WriteJsonObjectAtomicAsync(secretsPath, nextSecrets, mode: UnixFileMode.UserRead | UnixFileMode.UserWrite, ct);
            }
        }
        catch (Exception ex)
        {
            _logger?.LogWarning(ex, "写入插件 '{Id}' 配置失败", id);
            return new PluginConfigUpdateResponse { Ok = false, Error = $"写入配置失败: {ex.Message}" };
        }

        // 4. 按需平滑重启（仅运行中且确有 x-restart-required 变更）。
        var restartTriggered = false;
        if (request.AutoRestart && restartRecommended)
        {
            var state = _stateMachines.TryGetValue(id, out var sm) ? sm.State : PluginState.Stopped;
            if (state == PluginState.Running)
            {
                restartTriggered = await RestartAsync(id, ct);
            }
        }

        var document = BuildConfigDocument(schema, nextConfig, nextSecrets);
        return new PluginConfigUpdateResponse
        {
            Ok = true,
            RestartRecommended = restartRecommended,
            RestartTriggered = restartTriggered,
            Config = document.Config,
            Secrets = document.Secrets,
        };
    }

    private async ValueTask<PluginManifest?> LoadManifestForConfigAsync(string id, CancellationToken ct)
    {
        var dir = Path.Combine(_pluginsRoot, id);
        if (!Directory.Exists(dir)) return null;

        var effectiveDir = Supervisor.PluginRevisionManager.ResolveEffectiveDirectory(dir);
        var manifestPath = Path.Combine(effectiveDir, "plugin.json");
        if (!File.Exists(manifestPath)) manifestPath = Path.Combine(dir, "plugin.json");
        if (!File.Exists(manifestPath)) return null;

        var json = await File.ReadAllTextAsync(manifestPath, ct);
        return JsonSerializer.Deserialize(json, Adapters.PluginJsonContext.Default.PluginManifest);
    }

    /// <summary>解析 <c>configSchema.properties</c>：字段名（大小写不敏感）→ 字段定义。</summary>
    private static Dictionary<string, JsonElement> ReadConfigSchemaProperties(JsonElement? schema)
    {
        if (schema is not { ValueKind: JsonValueKind.Object } root ||
            !root.TryGetProperty("properties", out var properties) ||
            properties.ValueKind != JsonValueKind.Object)
        {
            return new Dictionary<string, JsonElement>(StringComparer.OrdinalIgnoreCase);
        }

        var result = new Dictionary<string, JsonElement>(StringComparer.OrdinalIgnoreCase);
        foreach (var property in properties.EnumerateObject())
        {
            if (property.Value.ValueKind == JsonValueKind.Object)
            {
                result[property.Name] = property.Value;
            }
        }

        return result;
    }

    private static bool TryGetSchemaField(
        Dictionary<string, JsonElement> schema,
        string key,
        out JsonElement field)
        => schema.TryGetValue(key, out field);

    private static bool IsSecretField(Dictionary<string, JsonElement> schema, string key)
        => schema.TryGetValue(key, out var field) && IsTruthy(field, SecretExtension);

    private static bool IsRestartRequired(JsonElement field) => IsTruthy(field, RestartRequiredExtension);

    private static bool IsTruthy(JsonElement field, string propertyName)
        => field.TryGetProperty(propertyName, out var value) && value.ValueKind == JsonValueKind.True;

    private static string? GetSchemaType(JsonElement field)
        => field.TryGetProperty("type", out var type) && type.ValueKind == JsonValueKind.String
            ? type.GetString()
            : null;

    /// <summary>基础类型校验：string / number / integer / boolean；其余类型与未声明类型一律放行。</summary>
    private static bool IsValueCompatible(JsonElement field, JsonElement value)
    {
        if (value.ValueKind == JsonValueKind.Null) return false;

        return GetSchemaType(field) switch
        {
            "string" => value.ValueKind == JsonValueKind.String,
            "number" => value.ValueKind == JsonValueKind.Number,
            "integer" => value.ValueKind == JsonValueKind.Number &&
                         value.TryGetDouble(out var number) &&
                         Math.Abs(number % 1) < double.Epsilon,
            "boolean" => value.ValueKind is JsonValueKind.True or JsonValueKind.False,
            _ => true,
        };
    }

    private static bool JsonEquals(JsonElement left, JsonElement right)
    {
        if (left.ValueKind == JsonValueKind.Undefined) return false;
        return left.ValueKind == right.ValueKind && left.GetRawText() == right.GetRawText();
    }

    private static bool SecretEquals(Dictionary<string, JsonElement> secrets, string key, string value)
    {
        if (!secrets.TryGetValue(key, out var stored) || stored.ValueKind != JsonValueKind.String)
        {
            return string.IsNullOrEmpty(value);
        }

        return string.Equals(stored.GetString(), value, StringComparison.Ordinal);
    }

    /// <summary>为缺失的 schema 字段补 default（仅补非密钥字段）。</summary>
    private static void ApplySchemaDefaults(
        Dictionary<string, JsonElement> schema,
        Dictionary<string, JsonElement> config)
    {
        foreach (var (key, field) in schema)
        {
            if (config.ContainsKey(key) || IsSecretField(schema, key)) continue;
            if (field.TryGetProperty("default", out var defaultValue))
            {
                config[key] = defaultValue.Clone();
            }
        }
    }

    private static PluginConfigDocumentDto BuildConfigDocument(
        Dictionary<string, JsonElement> schema,
        Dictionary<string, JsonElement> rawConfig,
        Dictionary<string, JsonElement> rawSecrets)
    {
        var config = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
        foreach (var (key, value) in rawConfig)
        {
            if (IsSecretField(schema, key)) continue;
            config[key] = value.ValueKind == JsonValueKind.Undefined ? default : value.Clone();
        }

        ApplySchemaDefaults(schema, config);

        var secrets = new Dictionary<string, bool>(StringComparer.Ordinal);
        foreach (var (key, field) in schema)
        {
            if (!IsSecretField(schema, key)) continue;
            // 兼容历史明文误写入：即便 config.json 里残留密钥，也不回显并视为已设置。
            secrets[key] = HasUsableSecret(rawSecrets, key) || HasUsableSecret(rawConfig, key);
        }

        return new PluginConfigDocumentDto
        {
            Config = config,
            Secrets = secrets,
            HasSchema = schema.Count > 0,
        };
    }

    private static bool HasUsableSecret(Dictionary<string, JsonElement> source, string key)
        => source.TryGetValue(key, out var value)
           && value.ValueKind == JsonValueKind.String
           && !string.IsNullOrEmpty(value.GetString());

    private static async ValueTask<Dictionary<string, JsonElement>> ReadJsonObjectAsync(
        string path,
        CancellationToken ct)
    {
        var result = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
        if (!File.Exists(path)) return result;

        try
        {
            var json = await File.ReadAllTextAsync(path, ct);
            using var document = JsonDocument.Parse(json);
            if (document.RootElement.ValueKind != JsonValueKind.Object) return result;

            foreach (var property in document.RootElement.EnumerateObject())
            {
                result[property.Name] = property.Value.Clone();
            }
        }
        catch (Exception ex) when (ex is JsonException or IOException)
        {
            // 损坏的配置文件按空对象处理，避免一个坏文件让插件配置中心整体不可用。
        }

        return result;
    }

    /// <summary>同目录临时文件 + rename 的原子写入；Unix 上尽力设置为 0600。</summary>
    private static async Task WriteJsonObjectAtomicAsync(
        string path,
        Dictionary<string, JsonElement> value,
        UnixFileMode? mode,
        CancellationToken ct)
    {
        var directory = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(directory))
        {
            Directory.CreateDirectory(directory);
        }

        var tempPath = $"{path}.{Environment.ProcessId}.{Guid.NewGuid():N}.tmp";
        var json = JsonSerializer.Serialize(value, Adapters.PluginJsonContext.Default.DictionaryStringJsonElement);
        try
        {
            await File.WriteAllTextAsync(tempPath, json, ct);
            if (mode is { } fileMode && !OperatingSystem.IsWindows())
            {
                File.SetUnixFileMode(tempPath, fileMode);
            }

            File.Move(tempPath, path, overwrite: true);
            if (mode is { } finalMode && !OperatingSystem.IsWindows())
            {
                try { File.SetUnixFileMode(path, finalMode); } catch { /* 非 POSIX 文件系统尽力而为 */ }
            }
        }
        finally
        {
            if (File.Exists(tempPath))
            {
                try { File.Delete(tempPath); } catch { }
            }
        }
    }
}
