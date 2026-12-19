using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.RegularExpressions;
using LinuxWebTool.Contracts.Features.Plugins.Contracts;
using LinuxWebTool.Contracts.Shared.Support;

namespace LinuxWebTool.Infrastructure.Features.Plugins;

/// <summary>
/// 平台级共享环境配置集（SharedEnvProfiles v2）。
/// - 敏感条目（kind=secret|connection）使用 <c>HostCredentialProtector</c>（AES-256-GCM）加密落盘（0600），
///   仅在宿主内存解密并注入已授权插件进程环境；任何 API 响应永不回显明文。
/// - 最小权限授权：v2 配置集默认 <c>allowedPlugins=[]</c>（仅宿主可用），须显式授权目标插件 ID；
///   内置 AI 对话型插件拒绝名单（<see cref="SecretDenyList"/>），防 Prompt Injection 窃密。
/// - 兼容读取旧版 v1 明文文件（标记 <c>LegacyOpenRef=true</c> 并记录告警），首次写入时原子备份 `.v1.bak` 并升级为 v2。
/// - 所有已解析敏感值均自动登记至 <c>ISecretScrubber</c>，防止写入日志或回传给 LLM。
/// </summary>
public sealed partial class PluginManager
{
    private const string SharedEnvProfilesFileName = "shared_env_profiles.json";
    private const int SharedEnvSchemaVersion = 2;
    private const int MaxEnvKeyLength = 128;
    private const int MaxEnvValueLength = 8192;

    private readonly SemaphoreSlim _sharedEnvProfilesLock = new(1, 1);
    private readonly ConcurrentDictionary<string, Dictionary<string, long>> _startedWithEnvRevisions = new(StringComparer.OrdinalIgnoreCase);

    private sealed record CachedProfilesSnapshot(
        DateTime LastWriteUtc,
        long FileLength,
        Dictionary<string, SharedEnvProfileEntry> Profiles);

    private volatile CachedProfilesSnapshot? _profilesCache;

    private static readonly HashSet<string> ReservedEnvKeys = new(StringComparer.OrdinalIgnoreCase)
    {
        "PORT", "HOST", "HOSTNAME", "BIND_IP", "BIND_ADDRESS",
        "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TERM",
        "LD_PRELOAD", "LD_LIBRARY_PATH", "NODE_OPTIONS", "ASPNETCORE_URLS"
    };

    /// <summary>AI 对话型插件严禁直接读取任何共享 secret/connection 明文（防 Prompt Injection 窃密）。</summary>
    private static readonly HashSet<string> SecretDenyList = new(StringComparer.OrdinalIgnoreCase)
    {
        "ui-assistant",
        "ai.assistant"
    };

    [GeneratedRegex("^[A-Za-z0-9_-]{1,64}$")]
    private static partial Regex ProfileNamePattern();

    [GeneratedRegex("^[A-Za-z_][A-Za-z0-9_]{0,127}$")]
    private static partial Regex EnvKeyPattern();

    private sealed record SharedEnvEntryRecord(
        string Kind,           // variable | secret | connection
        string ValueType,      // string | number | bool | url | json
        string? PlainValue,    // variable 或无 protector 降级时使用
        string? CipherText,    // secret/connection AES-256-GCM 密文
        string? Nonce,
        string? Tag,
        string? Description);

    private sealed record SharedEnvProfileEntry(
        long Revision,
        DateTimeOffset UpdatedAtUtc,
        string? Description,
        string[] AllowedPlugins,
        bool LegacyOpenRef,
        Dictionary<string, SharedEnvEntryRecord> Entries);

    private string SharedEnvProfilesPath =>
        Path.Combine(Path.GetDirectoryName(_pluginsRoot) ?? _pluginsRoot, "plugins_data", SharedEnvProfilesFileName);

    /// <summary>列出共享配置集（敏感条目仅返回已设置状态与元数据，永不回显明文值）。</summary>
    public async ValueTask<IReadOnlyList<PluginEnvProfileSummaryDto>> ListEnvProfilesAsync(CancellationToken ct = default)
    {
        var profiles = await ReadSharedEnvProfilesCachedAsync(ct).ConfigureAwait(false);
        return profiles
            .OrderBy(kv => kv.Key, StringComparer.Ordinal)
            .Select(kv => BuildSummaryDto(kv.Key, kv.Value))
            .ToArray();
    }

    /// <summary>创建或覆盖共享配置集（v2）。支持兼容旧版 Variables 扁平字典与新版 Entries。</summary>
    public async ValueTask<(PluginEnvProfileSummaryDto? Profile, string? Error)> UpsertEnvProfileAsync(
        string name,
        PluginEnvProfileUpsertRequest request,
        CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(name) || !ProfileNamePattern().IsMatch(name))
        {
            return (null, "配置集名称仅允许字母、数字、短横线与下划线，长度 1~64");
        }

        await _sharedEnvProfilesLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var (profiles, fileVersion) = await ReadSharedEnvProfilesFromDiskWithVersionAsync(ct).ConfigureAwait(false);
            profiles.TryGetValue(name, out var existing);

            var nextEntries = new Dictionary<string, SharedEnvEntryRecord>(StringComparer.Ordinal);
            var usingEntries = request.Entries is { Count: > 0 } || (request.Entries is not null && request.Variables.Count == 0);

            if (usingEntries && request.Entries is not null)
            {
                foreach (var (rawKey, item) in request.Entries)
                {
                    var key = rawKey?.Trim() ?? string.Empty;
                    var validationError = ValidateEnvKey(key);
                    if (validationError is not null) return (null, validationError);

                    var kind = NormalizeKind(item.Kind);
                    if (kind is null) return (null, $"不支持的条目类型: '{item.Kind}'（仅支持 variable / secret / connection）");

                    var valueType = NormalizeValueType(item.ValueType);
                    var desc = string.IsNullOrWhiteSpace(item.Description) ? null : item.Description.Trim();

                    if (item.KeepExisting || item.Value is null)
                    {
                        if (existing is not null && existing.Entries.TryGetValue(key, out var prev))
                        {
                            nextEntries[key] = prev with { Description = desc ?? prev.Description };
                            continue;
                        }
                        if (item.Value is null)
                        {
                            return (null, $"新增环境变量 '{key}' 时必须提供值");
                        }
                    }

                    var rawValue = item.Value ?? string.Empty;
                    if (rawValue.Length > MaxEnvValueLength)
                    {
                        return (null, $"环境变量 '{key}' 的值超长（上限 {MaxEnvValueLength} 字符）");
                    }

                    nextEntries[key] = EncodeEntryRecord(kind, valueType, rawValue, desc);
                }
            }
            else
            {
                // 兼容旧版 Variables 扁平请求：默认归为 secret（Fail-Closed）。
                foreach (var (rawKey, value) in request.Variables)
                {
                    var key = rawKey?.Trim() ?? string.Empty;
                    var validationError = ValidateEnvKey(key);
                    if (validationError is not null) return (null, validationError);

                    if (value is null || value.Length > MaxEnvValueLength)
                    {
                        return (null, $"环境变量 '{key}' 的值缺失或超长");
                    }

                    nextEntries[key] = EncodeEntryRecord("secret", "string", value, description: null);
                }
            }

            // 授权白名单：显式传入优先；未传入且已有记录时保留已有白名单；全新默认 []（仅宿主）。
            string[] allowedPlugins;
            if (request.AllowedPlugins is not null)
            {
                var cleaned = new List<string>();
                foreach (var rawId in request.AllowedPlugins)
                {
                    var pid = rawId?.Trim() ?? string.Empty;
                    if (string.IsNullOrEmpty(pid)) continue;
                    if (pid != "*" && !PluginSecurityGuard.IsValidPluginId(pid))
                    {
                        return (null, $"allowedPlugins 中包含非法插件 ID: '{rawId}'");
                    }
                    if (!cleaned.Contains(pid, StringComparer.OrdinalIgnoreCase))
                    {
                        cleaned.Add(pid);
                    }
                }
                allowedPlugins = cleaned.ToArray();
            }
            else
            {
                allowedPlugins = existing?.AllowedPlugins ?? [];
            }

            var nextRevision = (existing?.Revision ?? 0) + 1;
            var updatedAt = DateTimeOffset.UtcNow;
            var description = request.Description is not null
                ? (string.IsNullOrWhiteSpace(request.Description) ? null : request.Description.Trim())
                : existing?.Description;

            var entry = new SharedEnvProfileEntry(
                Revision: nextRevision,
                UpdatedAtUtc: updatedAt,
                Description: description,
                AllowedPlugins: allowedPlugins,
                LegacyOpenRef: false,
                Entries: nextEntries);

            profiles[name] = entry;

            // 若磁盘仍为旧版 v1 明文文件，升级前保留一份 .v1.bak 以便快速回退。
            if (fileVersion == 1 && File.Exists(SharedEnvProfilesPath))
            {
                TryBackupLegacyV1File();
            }

            await WriteSharedEnvProfilesAsync(profiles, ct).ConfigureAwait(false);
            InvalidateProfilesCache();

            return (BuildSummaryDto(name, entry), null);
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
            var (profiles, _) = await ReadSharedEnvProfilesFromDiskWithVersionAsync(ct).ConfigureAwait(false);
            if (!profiles.Remove(name))
            {
                return (false, $"共享环境配置集不存在: {name}");
            }

            await WriteSharedEnvProfilesAsync(profiles, ct).ConfigureAwait(false);
            InvalidateProfilesCache();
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

    /// <summary>查询声明引用了指定共享环境配置集的插件及其授权/重启状态。</summary>
    public async ValueTask<IReadOnlyList<PluginEnvProfileConsumerDto>> GetEnvProfileConsumersAsync(
        string name,
        CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(name) || !ProfileNamePattern().IsMatch(name))
        {
            return [];
        }

        var profiles = await ReadSharedEnvProfilesCachedAsync(ct).ConfigureAwait(false);
        profiles.TryGetValue(name, out var profile);
        var currentRevision = profile?.Revision ?? 0;

        var allPlugins = await GetAllAsync(null, ct).ConfigureAwait(false);
        var result = new List<PluginEnvProfileConsumerDto>();

        foreach (var plugin in allPlugins)
        {
            var refs = plugin.Manifest.EnvRefs;
            if (refs is not { Count: > 0 }) continue;
            if (!refs.Any(r => string.Equals(r, name, StringComparison.Ordinal))) continue;

            var isRunning = plugin.State == PluginState.Running;
            var isAuthorized = profile is not null && IsPluginAuthorizedForProfile(profile, plugin.Id);
            long? startedRev = null;
            if (isRunning && _startedWithEnvRevisions.TryGetValue(plugin.Id, out var revMap) &&
                revMap.TryGetValue(name, out var rev))
            {
                startedRev = rev;
            }

            var needsRestart = isRunning && profile is not null && (!startedRev.HasValue || startedRev.Value < currentRevision);
            result.Add(new PluginEnvProfileConsumerDto
            {
                PluginId = plugin.Id,
                PluginName = plugin.Name,
                IsAuthorized = isAuthorized,
                IsRunning = isRunning,
                NeedsRestart = needsRestart,
                StartedWithRevision = startedRev,
            });
        }

        return result.OrderBy(c => c.PluginId, StringComparer.OrdinalIgnoreCase).ToArray();
    }

    /// <summary>一键重启引用了指定共享环境配置集且当前正在运行的已授权插件。</summary>
    public async ValueTask<PluginEnvRestartConsumersResultDto> RestartEnvProfileConsumersAsync(
        string name,
        CancellationToken ct = default)
    {
        var consumers = await GetEnvProfileConsumersAsync(name, ct).ConfigureAwait(false);
        var restarted = new List<string>();
        var failed = new List<string>();

        foreach (var consumer in consumers.Where(c => c.IsRunning && c.IsAuthorized))
        {
            try
            {
                var ok = await RestartAsync(consumer.PluginId, ct).ConfigureAwait(false);
                if (ok) restarted.Add(consumer.PluginId);
                else failed.Add(consumer.PluginId);
            }
            catch (Exception ex)
            {
                _logger?.LogWarning(ex, "因共享环境 '{Profile}' 变更重启插件 '{PluginId}' 失败", name, consumer.PluginId);
                failed.Add(consumer.PluginId);
            }
        }

        return new PluginEnvRestartConsumersResultDto
        {
            ProfileName = name,
            Restarted = restarted,
            Failed = failed,
        };
    }

    /// <summary>
    /// 同步读取包装（供现有单元测试与同步调用点兼容）。内部优先走内存缓存，不执行 Sync-over-Async。
    /// </summary>
    internal Dictionary<string, string> ResolveSharedEnvForManifest(PluginManifest manifest)
        => ResolveSharedEnvForManifestWithRevisions(manifest, out _);

    /// <summary>
    /// 异步按 <see cref="PluginManifest.EnvRefs"/> 合并授权的共享环境变量（后声明覆盖先声明）。
    /// </summary>
    internal async ValueTask<(Dictionary<string, string> Env, Dictionary<string, long> Revisions)> ResolveSharedEnvForManifestAsync(
        PluginManifest manifest,
        CancellationToken ct = default)
    {
        var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var revisions = new Dictionary<string, long>(StringComparer.Ordinal);
        if (manifest.EnvRefs is not { Count: > 0 })
        {
            return (result, revisions);
        }

        var profiles = await ReadSharedEnvProfilesCachedAsync(ct).ConfigureAwait(false);
        MergeAuthorizedProfiles(manifest, profiles, result, revisions);
        return (result, revisions);
    }

    private Dictionary<string, string> ResolveSharedEnvForManifestWithRevisions(
        PluginManifest manifest,
        out Dictionary<string, long> revisions)
    {
        var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        revisions = new Dictionary<string, long>(StringComparer.Ordinal);
        if (manifest.EnvRefs is not { Count: > 0 })
        {
            return result;
        }

        var profiles = ReadSharedEnvProfilesCachedSync();
        MergeAuthorizedProfiles(manifest, profiles, result, revisions);
        return result;
    }

    private void MergeAuthorizedProfiles(
        PluginManifest manifest,
        Dictionary<string, SharedEnvProfileEntry> profiles,
        Dictionary<string, string> result,
        Dictionary<string, long> revisions)
    {
        var explicitKeys = manifest.Environment is { Count: > 0 }
            ? new HashSet<string>(manifest.Environment.Keys, StringComparer.OrdinalIgnoreCase)
            : new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        var isSecretDenied = SecretDenyList.Contains(manifest.Id);

        foreach (var reference in manifest.EnvRefs)
        {
            if (string.IsNullOrWhiteSpace(reference) || !profiles.TryGetValue(reference, out var profile))
            {
                continue;
            }

            if (!IsPluginAuthorizedForProfile(profile, manifest.Id))
            {
                _logger?.LogWarning(
                    "共享环境配置集 '{Profile}' 未授权插件 '{PluginId}' 读取，已拒绝注入",
                    reference,
                    manifest.Id);
                continue;
            }

            if (profile.LegacyOpenRef)
            {
                _logger?.LogWarning(
                    "共享环境配置集 '{Profile}' 当前为旧版 v1 格式（未设置 allowedPlugins），已临时兼容注入插件 '{PluginId}'；请尽快在共享环境管理界面显式授权并升级为 v2",
                    reference,
                    manifest.Id);
            }

            revisions[reference] = profile.Revision;

            foreach (var (key, record) in profile.Entries)
            {
                if (IsReservedEnvKey(key) || explicitKeys.Contains(key))
                {
                    continue;
                }

                var isProtected = IsProtectedKind(record.Kind);
                if (isProtected && isSecretDenied)
                {
                    _logger?.LogWarning(
                        "安全策略阻断：AI 插件 '{PluginId}' 禁止读取共享密钥 '{Profile}:{Key}' 明文",
                        manifest.Id,
                        reference,
                        key);
                    continue;
                }

                var (decoded, ok) = DecodeEntryValue(record);
                if (!ok || decoded is null)
                {
                    _logger?.LogWarning(
                        "共享环境密钥 '{Profile}:{Key}' 解密失败，跳过注入插件 '{PluginId}'",
                        reference,
                        key,
                        manifest.Id);
                    continue;
                }

                result[key] = decoded;
                if (isProtected)
                {
                    _secretScrubber?.RegisterSecret(decoded);
                }
            }
        }
    }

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
