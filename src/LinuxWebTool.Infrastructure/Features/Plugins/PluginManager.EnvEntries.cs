using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.RegularExpressions;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Contracts.Shared.Support;

namespace LinuxWebTool.Infrastructure.Features.Plugins;

public sealed partial class PluginManager
{
    private async ValueTask<PluginManifest> ApplySharedEnvToManifestAsync(
        PluginManifest manifest,
        bool recordRevision = false,
        CancellationToken ct = default)
    {
        var (shared, revisions) = await ResolveSharedEnvForManifestAsync(manifest, ct).ConfigureAwait(false);
        if (recordRevision)
        {
            if (revisions.Count > 0) _startedWithEnvRevisions[manifest.Id] = revisions;
            else _startedWithEnvRevisions.TryRemove(manifest.Id, out _);
        }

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

    private static bool IsPluginAuthorizedForProfile(SharedEnvProfileEntry profile, string pluginId)
    {
        if (profile.LegacyOpenRef)
        {
            return true;
        }

        if (profile.AllowedPlugins.Length == 0)
        {
            return false;
        }

        return Array.Exists(
            profile.AllowedPlugins,
            p => p == "*" || string.Equals(p, pluginId, StringComparison.OrdinalIgnoreCase));
    }

    private static bool IsProtectedKind(string kind)
        => string.Equals(kind, "secret", StringComparison.OrdinalIgnoreCase)
           || string.Equals(kind, "connection", StringComparison.OrdinalIgnoreCase);

    private static string? ValidateEnvKey(string key)
    {
        if (!EnvKeyPattern().IsMatch(key) || key.Length > MaxEnvKeyLength)
        {
            return $"非法环境变量名: '{key}'";
        }
        if (IsReservedEnvKey(key))
        {
            return $"环境变量 '{key}' 为平台保留键，禁止覆写";
        }
        return null;
    }

    private static string? NormalizeKind(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return "secret";
        var normalized = raw.Trim().ToLowerInvariant();
        return normalized is "variable" or "secret" or "connection" ? normalized : null;
    }

    private static string NormalizeValueType(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return "string";
        var normalized = raw.Trim().ToLowerInvariant();
        return normalized is "string" or "number" or "bool" or "url" or "json" ? normalized : "string";
    }

    private SharedEnvEntryRecord EncodeEntryRecord(string kind, string valueType, string rawValue, string? description)
    {
        if (IsProtectedKind(kind) && _credentialProtector is not null)
        {
            var (cipher, nonce, tag) = _credentialProtector.Encrypt(rawValue);
            return new SharedEnvEntryRecord(kind, valueType, null, cipher, nonce, tag, description);
        }

        return new SharedEnvEntryRecord(kind, valueType, rawValue, null, null, null, description);
    }

    private (string? Value, bool Ok) DecodeEntryValue(SharedEnvEntryRecord record)
    {
        if (IsProtectedKind(record.Kind) && !string.IsNullOrEmpty(record.CipherText))
        {
            if (_credentialProtector is null)
            {
                return (null, false);
            }
            var plain = _credentialProtector.Decrypt(record.CipherText, record.Nonce, record.Tag);
            return plain is null ? (null, false) : (plain, true);
        }

        return (record.PlainValue ?? string.Empty, true);
    }

    private PluginEnvProfileSummaryDto BuildSummaryDto(string name, SharedEnvProfileEntry entry)
    {
        var allHealthy = true;
        var entries = entry.Entries
            .OrderBy(kv => kv.Key, StringComparer.Ordinal)
            .Select(kv =>
            {
                var isProtected = IsProtectedKind(kv.Value.Kind);
                var healthy = true;
                string? displayValue = null;
                if (isProtected)
                {
                    if (!string.IsNullOrEmpty(kv.Value.CipherText))
                    {
                        healthy = _credentialProtector?.Decrypt(kv.Value.CipherText, kv.Value.Nonce, kv.Value.Tag) is not null;
                    }
                }
                else
                {
                    displayValue = kv.Value.PlainValue ?? string.Empty;
                }

                if (!healthy) allHealthy = false;
                var isSet = isProtected
                    ? !string.IsNullOrEmpty(kv.Value.CipherText) || !string.IsNullOrEmpty(kv.Value.PlainValue)
                    : !string.IsNullOrEmpty(kv.Value.PlainValue);

                return new PluginEnvEntrySummaryDto
                {
                    Key = kv.Key,
                    Kind = kv.Value.Kind,
                    ValueType = kv.Value.ValueType,
                    DisplayValue = displayValue,
                    IsSet = isSet,
                    Description = kv.Value.Description,
                    DecryptHealthy = healthy,
                };
            })
            .ToArray();

        return new PluginEnvProfileSummaryDto
        {
            Name = name,
            Keys = entries.Select(e => e.Key).ToArray(),
            Entries = entries,
            AllowedPlugins = entry.AllowedPlugins,
            Description = entry.Description,
            Revision = entry.Revision,
            DecryptHealthy = allHealthy,
            LegacyOpenRef = entry.LegacyOpenRef,
            UpdatedAtUtc = entry.UpdatedAtUtc,
        };
    }

    private static bool IsReservedEnvKey(string key) =>
        ReservedEnvKeys.Contains(key)
        || key.StartsWith("LWT_", StringComparison.OrdinalIgnoreCase)
        || key.StartsWith("ASPNETCORE_", StringComparison.OrdinalIgnoreCase)
        || key.StartsWith("DOTNET_", StringComparison.OrdinalIgnoreCase);

    private void InvalidateProfilesCache() => _profilesCache = null;

    private async ValueTask<Dictionary<string, SharedEnvProfileEntry>> ReadSharedEnvProfilesCachedAsync(CancellationToken ct)
    {
        var path = SharedEnvProfilesPath;
        if (!File.Exists(path))
        {
            _profilesCache = null;
            return new Dictionary<string, SharedEnvProfileEntry>(StringComparer.Ordinal);
        }

        var info = new FileInfo(path);
        var cached = _profilesCache;
        if (cached is not null && cached.LastWriteUtc == info.LastWriteTimeUtc && cached.FileLength == info.Length)
        {
            return cached.Profiles;
        }

        var (profiles, _) = await ReadSharedEnvProfilesFromDiskWithVersionAsync(ct).ConfigureAwait(false);
        _profilesCache = new CachedProfilesSnapshot(info.LastWriteTimeUtc, info.Length, profiles);
        return profiles;
    }

    private Dictionary<string, SharedEnvProfileEntry> ReadSharedEnvProfilesCachedSync()
    {
        var path = SharedEnvProfilesPath;
        if (!File.Exists(path))
        {
            _profilesCache = null;
            return new Dictionary<string, SharedEnvProfileEntry>(StringComparer.Ordinal);
        }

        var info = new FileInfo(path);
        var cached = _profilesCache;
        if (cached is not null && cached.LastWriteUtc == info.LastWriteTimeUtc && cached.FileLength == info.Length)
        {
            return cached.Profiles;
        }

        try
        {
            var json = File.ReadAllText(path);
            var (profiles, _) = ParseSharedEnvProfilesJson(json);
            _profilesCache = new CachedProfilesSnapshot(info.LastWriteTimeUtc, info.Length, profiles);
            return profiles;
        }
        catch (Exception ex) when (ex is JsonException or IOException)
        {
            _logger?.LogWarning(ex, "共享环境配置集文件损坏，按空集处理");
            return new Dictionary<string, SharedEnvProfileEntry>(StringComparer.Ordinal);
        }
    }

    private async ValueTask<(Dictionary<string, SharedEnvProfileEntry> Profiles, int Version)> ReadSharedEnvProfilesFromDiskWithVersionAsync(
        CancellationToken ct)
    {
        var path = SharedEnvProfilesPath;
        if (!File.Exists(path))
        {
            return (new Dictionary<string, SharedEnvProfileEntry>(StringComparer.Ordinal), SharedEnvSchemaVersion);
        }

        try
        {
            var json = await File.ReadAllTextAsync(path, ct).ConfigureAwait(false);
            return ParseSharedEnvProfilesJson(json);
        }
        catch (Exception ex) when (ex is JsonException or IOException)
        {
            _logger?.LogWarning(ex, "共享环境配置集文件损坏，按空集处理");
            return (new Dictionary<string, SharedEnvProfileEntry>(StringComparer.Ordinal), SharedEnvSchemaVersion);
        }
    }

    private static (Dictionary<string, SharedEnvProfileEntry> Profiles, int Version) ParseSharedEnvProfilesJson(string json)
    {
        var result = new Dictionary<string, SharedEnvProfileEntry>(StringComparer.Ordinal);
        using var document = JsonDocument.Parse(json);
        if (document.RootElement.ValueKind != JsonValueKind.Object)
        {
            return (result, SharedEnvSchemaVersion);
        }

        var version = document.RootElement.TryGetProperty("version", out var vEl) && vEl.TryGetInt32(out var parsedV)
            ? parsedV
            : 1;

        if (!document.RootElement.TryGetProperty("profiles", out var profiles) ||
            profiles.ValueKind != JsonValueKind.Object)
        {
            return (result, version);
        }

        foreach (var profile in profiles.EnumerateObject())
        {
            if (profile.Value.ValueKind != JsonValueKind.Object) continue;

            var updatedAt = profile.Value.TryGetProperty("updatedAtUtc", out var updatedElement) &&
                            updatedElement.ValueKind == JsonValueKind.String &&
                            updatedElement.TryGetDateTimeOffset(out var parsed)
                ? parsed
                : DateTimeOffset.MinValue;

            var revision = profile.Value.TryGetProperty("revision", out var revEl) && revEl.TryGetInt64(out var parsedRev)
                ? parsedRev
                : 1L;

            var description = profile.Value.TryGetProperty("description", out var descEl) && descEl.ValueKind == JsonValueKind.String
                ? descEl.GetString()
                : null;

            var hasAllowedField = profile.Value.TryGetProperty("allowedPlugins", out var allowedEl) && allowedEl.ValueKind == JsonValueKind.Array;
            var allowedList = new List<string>();
            if (hasAllowedField)
            {
                foreach (var item in allowedEl.EnumerateArray())
                {
                    if (item.ValueKind == JsonValueKind.String)
                    {
                        var val = item.GetString();
                        if (!string.IsNullOrWhiteSpace(val)) allowedList.Add(val.Trim());
                    }
                }
            }

            var entries = new Dictionary<string, SharedEnvEntryRecord>(StringComparer.Ordinal);
            if (profile.Value.TryGetProperty("entries", out var entriesEl) && entriesEl.ValueKind == JsonValueKind.Object)
            {
                foreach (var kv in entriesEl.EnumerateObject())
                {
                    if (kv.Value.ValueKind != JsonValueKind.Object) continue;
                    var kind = kv.Value.TryGetProperty("kind", out var kEl) && kEl.ValueKind == JsonValueKind.String ? kEl.GetString() ?? "secret" : "secret";
                    var vt = kv.Value.TryGetProperty("valueType", out var vtEl) && vtEl.ValueKind == JsonValueKind.String ? vtEl.GetString() ?? "string" : "string";
                    var plain = kv.Value.TryGetProperty("plainValue", out var pEl) && pEl.ValueKind == JsonValueKind.String ? pEl.GetString() : null;
                    var cipher = kv.Value.TryGetProperty("cipherText", out var cEl) && cEl.ValueKind == JsonValueKind.String ? cEl.GetString() : null;
                    var nonce = kv.Value.TryGetProperty("nonce", out var nEl) && nEl.ValueKind == JsonValueKind.String ? nEl.GetString() : null;
                    var tag = kv.Value.TryGetProperty("tag", out var tEl) && tEl.ValueKind == JsonValueKind.String ? tEl.GetString() : null;
                    var eDesc = kv.Value.TryGetProperty("description", out var dEl) && dEl.ValueKind == JsonValueKind.String ? dEl.GetString() : null;
                    entries[kv.Name] = new SharedEnvEntryRecord(kind, vt, plain, cipher, nonce, tag, eDesc);
                }
            }
            else if (profile.Value.TryGetProperty("variables", out var variablesEl) && variablesEl.ValueKind == JsonValueKind.Object)
            {
                // 旧版 v1 明文格式兼容读取。
                foreach (var kv in variablesEl.EnumerateObject())
                {
                    if (kv.Value.ValueKind == JsonValueKind.String)
                    {
                        entries[kv.Name] = new SharedEnvEntryRecord(
                            Kind: "secret",
                            ValueType: "string",
                            PlainValue: kv.Value.GetString() ?? string.Empty,
                            CipherText: null,
                            Nonce: null,
                            Tag: null,
                            Description: null);
                    }
                }
            }

            var legacyOpenRef = version < 2 && !hasAllowedField;
            result[profile.Name] = new SharedEnvProfileEntry(
                Revision: revision,
                UpdatedAtUtc: updatedAt,
                Description: description,
                AllowedPlugins: allowedList.ToArray(),
                LegacyOpenRef: legacyOpenRef,
                Entries: entries);
        }

        return (result, version);
    }

    private void TryBackupLegacyV1File()
    {
        try
        {
            var bakPath = SharedEnvProfilesPath + ".v1.bak";
            if (!File.Exists(bakPath))
            {
                File.Copy(SharedEnvProfilesPath, bakPath, overwrite: false);
                if (!OperatingSystem.IsWindows())
                {
                    try { File.SetUnixFileMode(bakPath, UnixFileMode.UserRead | UnixFileMode.UserWrite); } catch { }
                }
            }
        }
        catch (Exception ex)
        {
            _logger?.LogWarning(ex, "备份旧版 shared_env_profiles.json.v1.bak 失败");
        }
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
                writer.WriteNumber("version", SharedEnvSchemaVersion);
                writer.WriteStartObject("profiles");
                foreach (var (name, entry) in profiles.OrderBy(kv => kv.Key, StringComparer.Ordinal))
                {
                    writer.WriteStartObject(name);
                    writer.WriteNumber("revision", entry.Revision);
                    writer.WriteString("updatedAtUtc", entry.UpdatedAtUtc);
                    if (!string.IsNullOrEmpty(entry.Description))
                    {
                        writer.WriteString("description", entry.Description);
                    }
                    writer.WriteStartArray("allowedPlugins");
                    foreach (var pid in entry.AllowedPlugins)
                    {
                        writer.WriteStringValue(pid);
                    }
                    writer.WriteEndArray();
                    writer.WriteStartObject("entries");
                    foreach (var (key, rec) in entry.Entries.OrderBy(kv => kv.Key, StringComparer.Ordinal))
                    {
                        writer.WriteStartObject(key);
                        writer.WriteString("kind", rec.Kind);
                        writer.WriteString("valueType", rec.ValueType);
                        if (rec.PlainValue is not null) writer.WriteString("plainValue", rec.PlainValue);
                        if (rec.CipherText is not null) writer.WriteString("cipherText", rec.CipherText);
                        if (rec.Nonce is not null) writer.WriteString("nonce", rec.Nonce);
                        if (rec.Tag is not null) writer.WriteString("tag", rec.Tag);
                        if (!string.IsNullOrEmpty(rec.Description)) writer.WriteString("description", rec.Description);
                        writer.WriteEndObject();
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
