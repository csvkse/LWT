using System.Collections.Concurrent;
using System.Collections.Frozen;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Security.Contracts;
using LinuxWebTool.Infrastructure.Features.Security.Policies;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.Infrastructure.Features.Security.Adapters;

/// <summary>
/// API Key 安全生成、哈希验证与带 TTL 的并发缓存服务（零历史兼容）：
/// - 统一 Scopes 与 AllowedTools JSON 数组持久化；
/// - 缓存带 5 分钟 TTL 并预解析 ResourceBoundary，消除热路径重复分配；
/// - InvalidateCache 同步清理 _cache 与 _lastTouched，杜绝内存只增不减。
/// </summary>
public class ApiKeyService(ApiKeyStore store, ILogger<ApiKeyService> logger)
{
    private const string KeyPrefixTag = "lwt_live_";
    private static readonly TimeSpan CacheTtl = TimeSpan.FromMinutes(5);
    private static readonly TimeSpan TouchThrottle = TimeSpan.FromMinutes(1);

    private sealed record CachedApiKey(
        ApiKeyEntity Entity,
        ResourceBoundary Boundary,
        DateTime CachedAtUtc);

    private readonly ConcurrentDictionary<string, CachedApiKey> _cache = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, DateTime> _lastTouched = new(StringComparer.Ordinal);

    /// <summary>生成新 API Key 并写入持久化。</summary>
    public async Task<(string rawKey, ApiKeyEntity entity)> CreateAsync(CreateApiKeyRequest request)
    {
        var randomBytes = RandomNumberGenerator.GetBytes(16);
        var randomHex = Convert.ToHexString(randomBytes).ToLowerInvariant();
        var rawKey = $"{KeyPrefixTag}{randomHex}";
        var keyPrefix = rawKey[..Math.Min(12, rawKey.Length)];
        var keyHash = ComputeHash(rawKey);

        var entity = new ApiKeyEntity
        {
            Id = Guid.NewGuid().ToString("N"),
            Name = string.IsNullOrWhiteSpace(request.Name) ? "未命名密钥" : request.Name.Trim(),
            KeyPrefix = keyPrefix,
            KeyHash = keyHash,
            IsEnabled = true,
            Scopes = SerializeScopes(request.Scopes),
            AllowedPaths = string.IsNullOrWhiteSpace(request.AllowedPaths) ? null : request.AllowedPaths.Trim(),
            AllowedHostIds = string.IsNullOrWhiteSpace(request.AllowedHostIds) ? null : request.AllowedHostIds.Trim(),
            AllowedTools = SerializeAllowedTools(request.AllowedTools),
            AllowedCommandIds = string.IsNullOrWhiteSpace(request.AllowedCommandIds) ? null : request.AllowedCommandIds.Trim(),
            PolicyTemplateIds = SerializePolicyTemplateIds(request.PolicyTemplateIds),
            CreatedAt = DateTime.UtcNow,
            ExpiresAt = request.ExpiresAt,
        };

        await store.InsertAsync(entity);
        _cache[keyHash] = BuildCacheEntry(entity);
        return (rawKey, entity);
    }

    /// <summary>验证 API Key 是否有效、启用且未过期。</summary>
    public async Task<ApiKeyEntity?> ValidateAsync(string rawKey)
    {
        var result = await ValidateWithBoundaryAsync(rawKey);
        return result?.Entity;
    }

    /// <summary>验证 API Key 并同时返回预解析的资源边界快照。</summary>
    public async Task<(ApiKeyEntity Entity, ResourceBoundary Boundary)?> ValidateWithBoundaryAsync(string rawKey)
    {
        if (string.IsNullOrWhiteSpace(rawKey)) return null;

        var trimmed = rawKey.Trim();
        if (trimmed.Length != 41 || !trimmed.StartsWith(KeyPrefixTag, StringComparison.Ordinal))
        {
            return null;
        }

        var keyHash = ComputeHash(trimmed);
        var now = DateTime.UtcNow;

        if (!_cache.TryGetValue(keyHash, out var cached) || (now - cached.CachedAtUtc) > CacheTtl)
        {
            var fresh = await store.GetByHashAsync(keyHash);
            if (fresh is null)
            {
                _cache.TryRemove(keyHash, out _);
                return null;
            }
            cached = BuildCacheEntry(fresh);
            _cache[keyHash] = cached;
        }

        var entity = cached.Entity;
        if (!entity.IsEnabled) return null;
        if (entity.ExpiresAt.HasValue && entity.ExpiresAt.Value < now) return null;

        return (entity, cached.Boundary);
    }

    /// <summary>使特定或全部缓存失效，并同步清理 _lastTouched。</summary>
    public void InvalidateCache(string? keyHash = null, string? keyId = null)
    {
        if (keyHash is not null)
        {
            _cache.TryRemove(keyHash, out _);
        }
        if (keyId is not null)
        {
            _lastTouched.TryRemove(keyId, out _);
        }
        if (keyHash is null && keyId is null)
        {
            _cache.Clear();
            _lastTouched.Clear();
        }
    }

    /// <summary>异步更新最后使用时间戳（1 分钟防抖，避免高频请求争抢 SQLite 写锁）。</summary>
    public void TouchLastUsed(string id)
    {
        var now = DateTime.UtcNow;
        if (_lastTouched.TryGetValue(id, out var last) && now - last < TouchThrottle)
        {
            return;
        }

        _lastTouched[id] = now;
        _ = Task.Run(async () =>
        {
            try
            {
                await store.TouchLastUsedAsync(id);
            }
            catch (Exception ex)
            {
                logger.LogDebug(ex, "更新 API Key 最后使用时间失败");
            }
        });
    }

    public static string ComputeHash(string input)
    {
        var bytes = SHA256.HashData(Encoding.UTF8.GetBytes(input));
        return Convert.ToHexString(bytes).ToLowerInvariant();
    }

    public static string SerializeScopes(IReadOnlyList<string>? scopes)
    {
        if (scopes is null || scopes.Count == 0)
        {
            return "[]";
        }

        var normalized = new List<string>(scopes.Count);
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var raw in scopes)
        {
            var norm = ApiScopes.Normalize(raw);
            if (norm is not null && seen.Add(norm))
            {
                normalized.Add(norm);
            }
        }
        return JsonSerializer.Serialize(normalized, SecurityJsonContext.Default.ListString);
    }

    public static List<string> ParseScopes(string? scopesJson)
    {
        if (string.IsNullOrWhiteSpace(scopesJson)) return [];
        try
        {
            var parsed = JsonSerializer.Deserialize(scopesJson, SecurityJsonContext.Default.ListString);
            if (parsed is null) return [];
            var result = new List<string>(parsed.Count);
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var item in parsed)
            {
                var norm = ApiScopes.Normalize(item);
                if (norm is not null && seen.Add(norm)) result.Add(norm);
            }
            return result;
        }
        catch
        {
            return [];
        }
    }

    /// <summary>
    /// 序列化 MCP 工具白名单（JSON 数组，Fail-Closed）：
    /// null 或空集合存为 "[]"（拒绝全部工具）；显式 ["*"] 才代表允许全部工具。
    /// </summary>
    public static string SerializeAllowedTools(IReadOnlyList<string>? allowedTools)
    {
        if (allowedTools is null || allowedTools.Count == 0)
        {
            return "[]";
        }

        var filtered = new List<string>(allowedTools.Count);
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var item in allowedTools)
        {
            var cleaned = item?.Trim();
            if (!string.IsNullOrEmpty(cleaned) && seen.Add(cleaned))
            {
                filtered.Add(cleaned);
            }
        }

        return filtered.Count == 0
            ? "[]"
            : JsonSerializer.Serialize(filtered, SecurityJsonContext.Default.ListString);
    }

    public static List<string> ParseToolsList(string? allowedToolsJson)
    {
        if (string.IsNullOrWhiteSpace(allowedToolsJson)) return [];
        try
        {
            var parsed = JsonSerializer.Deserialize(allowedToolsJson, SecurityJsonContext.Default.ListString);
            if (parsed is null) return [];
            var list = new List<string>(parsed.Count);
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var t in parsed)
            {
                var cleaned = t?.Trim();
                if (!string.IsNullOrEmpty(cleaned) && seen.Add(cleaned))
                {
                    list.Add(cleaned);
                }
            }
            return list;
        }
        catch
        {
            return [];
        }
    }

    public static List<string>? ParsePolicyTemplateIds(string? policyTemplateIds)
    {
        if (string.IsNullOrWhiteSpace(policyTemplateIds) || policyTemplateIds.Trim() == "*")
            return null;
        try
        {
            if (policyTemplateIds.TrimStart().StartsWith('['))
            {
                var parsed = JsonSerializer.Deserialize(policyTemplateIds, SecurityJsonContext.Default.ListString);
                if (parsed != null && parsed.Count > 0) return parsed;
            }
        }
        catch { }

        return null;
    }

    public static string? SerializePolicyTemplateIds(IReadOnlyList<string>? ids)
    {
        if (ids == null || ids.Count == 0) return null;
        var filtered = ids.Where(s => !string.IsNullOrWhiteSpace(s)).Select(s => s.Trim()).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        return filtered.Count > 0 ? JsonSerializer.Serialize(filtered, SecurityJsonContext.Default.ListString) : null;
    }

    private static CachedApiKey BuildCacheEntry(ApiKeyEntity entity)
    {
        var toolList = ParseToolsList(entity.AllowedTools);
        var allowAll = toolList.Contains("*", StringComparer.Ordinal);
        var toolSet = allowAll
            ? null
            : toolList.ToFrozenSet(StringComparer.OrdinalIgnoreCase);

        var boundary = new ResourceBoundary(
            entity.AllowedPaths,
            entity.AllowedHostIds,
            entity.AllowedCommandIds,
            toolSet,
            allowAll);

        return new CachedApiKey(entity, boundary, DateTime.UtcNow);
    }
}
