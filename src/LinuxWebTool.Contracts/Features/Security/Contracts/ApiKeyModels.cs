namespace LinuxWebTool.Contracts.Features.Security.Contracts;

/// <summary>创建 API Key 请求契约（统一 Scopes 列表，零历史布尔列兼容）。</summary>
public sealed record CreateApiKeyRequest(
    string Name,
    IReadOnlyList<string> Scopes,
    string? AllowedPaths = null,
    string? AllowedHostIds = null,
    DateTime? ExpiresAt = null,
    IReadOnlyList<string>? AllowedTools = null,
    string? AllowedCommandIds = null,
    IReadOnlyList<string>? PolicyTemplateIds = null);

/// <summary>更新 API Key 请求契约。</summary>
public sealed record UpdateApiKeyRequest(
    string Name,
    bool IsEnabled,
    IReadOnlyList<string> Scopes,
    string? AllowedPaths = null,
    string? AllowedHostIds = null,
    DateTime? ExpiresAt = null,
    IReadOnlyList<string>? AllowedTools = null,
    string? AllowedCommandIds = null,
    IReadOnlyList<string>? PolicyTemplateIds = null);

/// <summary>克隆 API Key 请求契约。</summary>
public sealed record CloneApiKeyRequest(
    string? Name = null,
    DateTime? ExpiresAt = null);

/// <summary>API Key 创建响应契约（包含一次性明文 Key）。</summary>
public sealed record ApiKeyCreatedResponse(
    string Id,
    string Name,
    string RawKey,
    string KeyPrefix,
    IReadOnlyList<string> Scopes,
    string? AllowedPaths,
    string? AllowedHostIds,
    DateTime CreatedAt,
    DateTime? ExpiresAt,
    IReadOnlyList<string>? AllowedTools = null,
    string? AllowedCommandIds = null,
    IReadOnlyList<string>? PolicyTemplateIds = null);

/// <summary>API Key 列表项响应契约（脱敏）。</summary>
public sealed record ApiKeyItemResponse(
    string Id,
    string Name,
    string KeyPrefix,
    bool IsEnabled,
    IReadOnlyList<string> Scopes,
    string? AllowedPaths,
    string? AllowedHostIds,
    DateTime CreatedAt,
    DateTime? LastUsedAt,
    DateTime? ExpiresAt,
    IReadOnlyList<string>? AllowedTools = null,
    string? AllowedCommandIds = null,
    IReadOnlyList<string>? PolicyTemplateIds = null);
