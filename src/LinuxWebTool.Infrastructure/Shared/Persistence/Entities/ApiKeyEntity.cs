using System.Collections.Frozen;
using System.Text.Json;
using System.Text.Json.Serialization;
using LinuxWebTool.Contracts.Features.Security.Contracts;
using LinuxWebTool.Infrastructure.Features.Security.Policies;

namespace LinuxWebTool.Infrastructure.Shared.Persistence.Entities;

/// <summary>
/// API Key 持久化实体（单一 Scopes JSON 列，计算属性实时投影，消除 10 个平铺布尔列）。
/// </summary>
public class ApiKeyEntity
{
    private string _scopes = "[]";
    private FrozenSet<string>? _parsedScopes;

    public string Id { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public string KeyPrefix { get; set; } = string.Empty;
    public string KeyHash { get; set; } = string.Empty;
    public bool IsEnabled { get; set; } = true;

    /// <summary>JSON 字符串数组形式的权限 Scope 列表，例如 ["api:access","mcp:invoke","plugins:access"]。</summary>
    public string Scopes
    {
        get => _scopes;
        set
        {
            _scopes = string.IsNullOrWhiteSpace(value) ? "[]" : value;
            _parsedScopes = null;
        }
    }

    public string? AllowedPaths { get; set; }
    public string? AllowedHostIds { get; set; }
    public string? AllowedTools { get; set; }
    public string? AllowedCommandIds { get; set; }
    public string? PolicyTemplateIds { get; set; }
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
    public DateTime? LastUsedAt { get; set; }
    public DateTime? ExpiresAt { get; set; }

    [JsonIgnore]
    public FrozenSet<string> ScopeSet
    {
        get
        {
            var cached = _parsedScopes;
            if (cached is not null) return cached;
            var set = ParseScopeSet(_scopes);
            _parsedScopes = set;
            return set;
        }
    }

    public bool HasScope(string scope) => ScopeSet.Contains(scope);

    [JsonIgnore] public bool AllowApi => HasScope(ApiScopes.ApiAccess);
    [JsonIgnore] public bool AllowMcp => HasScope(ApiScopes.McpInvoke);
    [JsonIgnore] public bool AllowTerminal => HasScope(ApiScopes.TerminalExec);
    [JsonIgnore] public bool AllowSchedules => HasScope(ApiScopes.SchedulesManage);
    [JsonIgnore] public bool AllowFiles => HasScope(ApiScopes.FilesAccess);
    [JsonIgnore] public bool AllowTranscode => HasScope(ApiScopes.TranscodeManage);
    [JsonIgnore] public bool AllowGateway => HasScope(ApiScopes.GatewayManage);
    [JsonIgnore] public bool AllowRemoteHosts => HasScope(ApiScopes.RemoteHostsAccess);
    [JsonIgnore] public bool AllowServices => HasScope(ApiScopes.ServicesManage);
    [JsonIgnore] public bool AllowPlugins => HasScope(ApiScopes.PluginsAccess);
    [JsonIgnore] public bool AllowAuditRead => HasScope(ApiScopes.AuditRead);

    public static FrozenSet<string> ParseScopeSet(string? json)
    {
        if (string.IsNullOrWhiteSpace(json)) return FrozenSet<string>.Empty;
        try
        {
            var list = JsonSerializer.Deserialize(json, SecurityJsonContext.Default.ListString);
            if (list is null || list.Count == 0) return FrozenSet<string>.Empty;
            var normalized = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var item in list)
            {
                var norm = ApiScopes.Normalize(item);
                if (norm is not null) normalized.Add(norm);
            }
            return normalized.ToFrozenSet(StringComparer.OrdinalIgnoreCase);
        }
        catch
        {
            return FrozenSet<string>.Empty;
        }
    }
}
