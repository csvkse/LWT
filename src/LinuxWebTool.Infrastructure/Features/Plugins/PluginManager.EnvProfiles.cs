using System.Text.Json;
using System.Text.RegularExpressions;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;

namespace LinuxWebTool.Infrastructure.Features.Plugins;

/// <summary>
/// 平台级只读共享环境配置集（SharedEnvProfiles）。
/// 管理员显式写入跨插件共享凭据（如 AI Gateway 的 base URL / API Key），插件清单通过
/// <see cref="PluginManifest.EnvRefs"/> 声明依赖，启动时由平台注入进程环境。
/// 明文值只存在于 <c>plugins_data/shared_env_profiles.json</c>（Unix 0600）与本进程内存，
/// 任何 API 响应只返回变量名。
/// </summary>
public sealed partial class PluginManager
{
    private const string SharedEnvProfilesFileName = "shared_env_profiles.json";
    private const int MaxProfileNameLength = 64;
    private const int MaxEnvKeyLength = 128;
    private const int MaxEnvValueLength = 8192;

    private readonly SemaphoreSlim _sharedEnvProfilesLock = new(1, 1);

    private static readonly HashSet<string> ReservedEnvKeys = new(StringComparer.OrdinalIgnoreCase)
    {
        "PORT", "HOST", "HOSTNAME", "BIND_IP", "BIND_ADDRESS",
        "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TERM",
        "LD_PRELOAD", "LD_LIBRARY_PATH", "NODE_OPTIONS", "ASPNETCORE_URLS"
    };

    [GeneratedRegex("^[A-Za-z0-9_-]{1,64}$")]
    private static partial Regex ProfileNamePattern();

    [GeneratedRegex("^[A-Za-z_][A-Za-z0-9_]{0,127}$")]
    private static partial Regex EnvKeyPattern();

    private sealed record SharedEnvProfileEntry(DateTimeOffset UpdatedAtUtc, Dictionary<string, string> Variables);

    private string SharedEnvProfilesPath =>
        Path.Combine(Path.GetDirectoryName(_pluginsRoot) ?? _pluginsRoot, "plugins_data", SharedEnvProfilesFileName);

    /// <summary>列出共享配置集（仅变量名，永不回显明文值）。</summary>
    public async ValueTask<IReadOnlyList<PluginEnvProfileSummaryDto>> ListEnvProfilesAsync(CancellationToken ct = default)
    {
        var profiles = await ReadSharedEnvProfilesAsync(ct).ConfigureAwait(false);
        return profiles
            .OrderBy(kv => kv.Key, StringComparer.Ordinal)
            .Select(kv => new PluginEnvProfileSummaryDto
            {
                Name = kv.Key,
                Keys = kv.Value.Variables.Keys.OrderBy(k => k, StringComparer.Ordinal).ToArray(),
                UpdatedAtUtc = kv.Value.UpdatedAtUtc,
            })
            .ToArray();
    }

    /// <summary>创建或覆盖共享配置集；名称与变量名必须合法，变量值可为空字符串。</summary>
    public async ValueTask<(PluginEnvProfileSummaryDto? Profile, string? Error)> UpsertEnvProfileAsync(
        string name,
        PluginEnvProfileUpsertRequest request,
        CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(name) || !ProfileNamePattern().IsMatch(name))
        {
            return (null, "配置集名称仅允许字母、数字、短横线与下划线，长度 1~64");
        }

        var variables = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var (rawKey, value) in request.Variables)
        {
            var key = rawKey?.Trim() ?? string.Empty;
            if (!EnvKeyPattern().IsMatch(key) || key.Length > MaxEnvKeyLength)
            {
                return (null, $"非法环境变量名: '{rawKey}'");
            }

            if (IsReservedEnvKey(key))
            {
                return (null, $"环境变量 '{key}' 为平台保留键，禁止覆写");
            }

            if (value is null || value.Length > MaxEnvValueLength)
            {
                return (null, $"环境变量 '{key}' 的值缺失或超长");
            }

            variables[key] = value;
        }

        var updatedAt = DateTimeOffset.UtcNow;
        await _sharedEnvProfilesLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var profiles = await ReadSharedEnvProfilesAsync(ct).ConfigureAwait(false);
            profiles[name] = new SharedEnvProfileEntry(updatedAt, variables);
            await WriteSharedEnvProfilesAsync(profiles, ct).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            _logger?.LogWarning(ex, "写入共享环境配置集 '{Name}' 失败", name);
            return (null, $"写入共享环境配置集失败: {ex.Message}");
        }
        finally
        {
            _sharedEnvProfilesLock.Release();
        }

        return (new PluginEnvProfileSummaryDto
        {
            Name = name,
            Keys = variables.Keys.OrderBy(k => k, StringComparer.Ordinal).ToArray(),
            UpdatedAtUtc = updatedAt,
        }, null);
    }

    /// <summary>删除共享配置集；不存在时返回错误。</summary>
    public async ValueTask<(bool Success, string? Error)> DeleteEnvProfileAsync(string name, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(name) || !ProfileNamePattern().IsMatch(name))
        {
            return (false, "非法配置集名称");
        }

        await _sharedEnvProfilesLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var profiles = await ReadSharedEnvProfilesAsync(ct).ConfigureAwait(false);
            if (!profiles.Remove(name))
            {
                return (false, $"共享环境配置集不存在: {name}");
            }

            await WriteSharedEnvProfilesAsync(profiles, ct).ConfigureAwait(false);
            return (true, null);
        }
        catch (Exception ex)
        {
            _logger?.LogWarning(ex, "删除共享环境配置集 '{Name}' 失败", name);
            return (false, $"删除共享环境配置集失败: {ex.Message}");
        }
        finally
        {
            _sharedEnvProfilesLock.Release();
        }
    }

    /// <summary>
    /// 按 <see cref="PluginManifest.EnvRefs"/> 顺序合并共享环境变量（后声明覆盖先声明）。
    /// 平台保留键与 <see cref="PluginManifest.Environment"/> 显式声明的键不参与合并，
    /// 因而不存在被共享配置集覆写的可能。
    /// </summary>
    internal Dictionary<string, string> ResolveSharedEnvForManifest(PluginManifest manifest)
    {
        var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (manifest.EnvRefs is not { Count: > 0 })
        {
            return result;
        }

        Dictionary<string, SharedEnvProfileEntry> profiles;
        try
        {
            profiles = ReadSharedEnvProfilesAsync(CancellationToken.None).AsTask().GetAwaiter().GetResult();
        }
        catch (Exception ex)
        {
            _logger?.LogWarning(ex, "读取共享环境配置集失败，按无共享变量启动插件 '{Id}'", manifest.Id);
            return result;
        }

        var explicitKeys = manifest.Environment is { Count: > 0 }
            ? new HashSet<string>(manifest.Environment.Keys, StringComparer.OrdinalIgnoreCase)
            : new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        foreach (var reference in manifest.EnvRefs)
        {
            if (string.IsNullOrWhiteSpace(reference) || !profiles.TryGetValue(reference, out var profile))
            {
                continue;
            }

            foreach (var (key, value) in profile.Variables)
            {
                if (IsReservedEnvKey(key) || explicitKeys.Contains(key))
                {
                    continue;
                }

                result[key] = value;
            }
        }

        return result;
    }

    /// <summary>
    /// 把共享环境合并进清单的启动环境：共享值先铺底，<see cref="PluginManifest.Environment"/>
    /// 显式声明的键覆盖之。合并后这些键同时成为环境清洗器的显式白名单，
    /// 使 API Key 类变量不会被 <c>PluginEnvironmentSanitizer</c> 以敏感键为由丢弃。
    /// </summary>
    private PluginManifest ApplySharedEnvToManifest(PluginManifest manifest)
    {
        var shared = ResolveSharedEnvForManifest(manifest);
        if (shared.Count == 0)
        {
            return manifest;
        }

        var merged = new Dictionary<string, string>(shared, StringComparer.OrdinalIgnoreCase);
        if (manifest.Environment is { Count: > 0 })
        {
            foreach (var (key, value) in manifest.Environment)
            {
                merged[key] = value;
            }
        }

        return manifest with { Environment = merged };
    }

    private static bool IsReservedEnvKey(string key) =>
        ReservedEnvKeys.Contains(key)
        || key.StartsWith("LWT_", StringComparison.OrdinalIgnoreCase)
        || key.StartsWith("ASPNETCORE_", StringComparison.OrdinalIgnoreCase)
        || key.StartsWith("DOTNET_", StringComparison.OrdinalIgnoreCase);

    private async ValueTask<Dictionary<string, SharedEnvProfileEntry>> ReadSharedEnvProfilesAsync(CancellationToken ct)
    {
        var result = new Dictionary<string, SharedEnvProfileEntry>(StringComparer.Ordinal);
        var path = SharedEnvProfilesPath;
        if (!File.Exists(path)) return result;

        try
        {
            var json = await File.ReadAllTextAsync(path, ct).ConfigureAwait(false);
            using var document = JsonDocument.Parse(json);
            if (document.RootElement.ValueKind != JsonValueKind.Object ||
                !document.RootElement.TryGetProperty("profiles", out var profiles) ||
                profiles.ValueKind != JsonValueKind.Object)
            {
                return result;
            }

            foreach (var profile in profiles.EnumerateObject())
            {
                if (profile.Value.ValueKind != JsonValueKind.Object) continue;

                var updatedAt = profile.Value.TryGetProperty("updatedAtUtc", out var updatedElement) &&
                                updatedElement.ValueKind == JsonValueKind.String &&
                                updatedElement.TryGetDateTimeOffset(out var parsed)
                    ? parsed
                    : DateTimeOffset.MinValue;

                var variables = new Dictionary<string, string>(StringComparer.Ordinal);
                if (profile.Value.TryGetProperty("variables", out var variablesElement) &&
                    variablesElement.ValueKind == JsonValueKind.Object)
                {
                    foreach (var variable in variablesElement.EnumerateObject())
                    {
                        if (variable.Value.ValueKind == JsonValueKind.String)
                        {
                            variables[variable.Name] = variable.Value.GetString() ?? string.Empty;
                        }
                    }
                }

                result[profile.Name] = new SharedEnvProfileEntry(updatedAt, variables);
            }
        }
        catch (Exception ex) when (ex is JsonException or IOException)
        {
            _logger?.LogWarning(ex, "共享环境配置集文件损坏，按空集处理");
        }

        return result;
    }

    private async ValueTask WriteSharedEnvProfilesAsync(
        Dictionary<string, SharedEnvProfileEntry> profiles,
        CancellationToken ct)
    {
        var path = SharedEnvProfilesPath;
        var directory = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(directory))
        {
            Directory.CreateDirectory(directory);
        }

        byte[] payload;
        using (var stream = new MemoryStream())
        {
            using (var writer = new Utf8JsonWriter(stream, new JsonWriterOptions { Indented = true }))
            {
                writer.WriteStartObject();
                writer.WriteNumber("version", 1);
                writer.WriteStartObject("profiles");
                foreach (var (name, entry) in profiles.OrderBy(kv => kv.Key, StringComparer.Ordinal))
                {
                    writer.WriteStartObject(name);
                    writer.WriteString("updatedAtUtc", entry.UpdatedAtUtc);
                    writer.WriteStartObject("variables");
                    foreach (var (key, value) in entry.Variables.OrderBy(kv => kv.Key, StringComparer.Ordinal))
                    {
                        writer.WriteString(key, value);
                    }
                    writer.WriteEndObject();
                    writer.WriteEndObject();
                }
                writer.WriteEndObject();
                writer.WriteEndObject();
            }

            payload = stream.ToArray();
        }

        var tempPath = $"{path}.{Environment.ProcessId}.{Guid.NewGuid():N}.tmp";
        try
        {
            // 明文凭据落盘：先以 0600 创建临时文件，再原子 rename，避免短暂暴露明文。
            var options = new FileStreamOptions
            {
                Mode = FileMode.CreateNew,
                Access = FileAccess.Write,
                Share = FileShare.None,
            };
            if (!OperatingSystem.IsWindows())
            {
                options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
            }

            await using (var file = new FileStream(tempPath, options))
            {
                await file.WriteAsync(payload, ct).ConfigureAwait(false);
                await file.FlushAsync(ct).ConfigureAwait(false);
            }

            File.Move(tempPath, path, overwrite: true);
            if (!OperatingSystem.IsWindows())
            {
                try { File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite); } catch { }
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
