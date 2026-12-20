using System.Collections.Frozen;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Security.Contracts;

namespace LinuxWebTool.Application.Features.Security;

/// <summary>
/// API Key 细粒度权限矩阵决断器（纯业务领域规则，AOT 兼容，Fail-Closed）：
/// - 统一按标准 Scope 列表与资源白名单裁决；
/// - AllowedTools 采用严格 JSON 数组且 Fail-Closed：仅显式 ["*"] 允许全部，null / [] 一律拒绝；
/// - IsPathPermitted 解码并阻断 .. / \ / \0 / 双重编码穿越。
/// </summary>
public static class ApiKeyPermissionMatrix
{
    public static bool CanAccessChannel(IReadOnlySet<string> scopes, string channel)
    {
        return channel.ToLowerInvariant() switch
        {
            "api" => scopes.Contains(ApiScopes.ApiAccess),
            "mcp" => scopes.Contains(ApiScopes.McpInvoke),
            _ => false
        };
    }

    public static bool CanExecuteModule(IReadOnlySet<string> scopes, string moduleName)
    {
        return moduleName.ToLowerInvariant() switch
        {
            "terminal" or "commands" => scopes.Contains(ApiScopes.TerminalExec),
            "schedules" or "schedule" or "workflows" => scopes.Contains(ApiScopes.SchedulesManage),
            "files" or "file" => scopes.Contains(ApiScopes.FilesAccess),
            "transcode" => scopes.Contains(ApiScopes.TranscodeManage),
            "gateway" => scopes.Contains(ApiScopes.GatewayManage),
            "remotehosts" or "remotehost" or "remote" or "remote_hosts" => scopes.Contains(ApiScopes.RemoteHostsAccess),
            "services" or "service" => scopes.Contains(ApiScopes.ServicesManage),
            "plugins" or "plugin" or "workers" or "worker" => scopes.Contains(ApiScopes.PluginsAccess),
            "audit" => scopes.Contains(ApiScopes.AuditRead),
            _ => false
        };
    }

    /// <summary>校验当前 API Key 是否被授权访问特定的远程主机 ID。</summary>
    public static bool CanAccessRemoteHost(bool allowRemoteHosts, string? allowedHostIds, string targetHostId)
    {
        if (!allowRemoteHosts) return false;
        if (string.IsNullOrWhiteSpace(targetHostId)) return false;

        if (string.IsNullOrWhiteSpace(allowedHostIds) || allowedHostIds.Trim() == "*")
        {
            return true;
        }

        var rawTokens = allowedHostIds.Trim().Split([',', ';', ' ', '\r', '\n', '\t'], StringSplitOptions.RemoveEmptyEntries);
        foreach (var token in rawTokens)
        {
            var cleaned = token.Trim().Trim('"', '[', ']', '\'', ' ');
            if (string.Equals(cleaned, targetHostId.Trim(), StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        return false;
    }

    /// <summary>校验当前 API Key 是否被授权执行或访问特定的指令 ID（Resource Scoping）。</summary>
    public static bool CanAccessCommand(bool allowTerminal, string? allowedCommandIds, string targetCommandId)
    {
        if (!allowTerminal) return false;
        if (string.IsNullOrWhiteSpace(targetCommandId)) return false;

        if (string.IsNullOrWhiteSpace(allowedCommandIds) || allowedCommandIds.Trim() == "*")
        {
            return true;
        }

        var rawTokens = allowedCommandIds.Trim().Split([',', ';', ' ', '\r', '\n', '\t'], StringSplitOptions.RemoveEmptyEntries);
        foreach (var token in rawTokens)
        {
            var cleaned = token.Trim().Trim('"', '[', ']', '\'', ' ');
            if (string.Equals(cleaned, targetCommandId.Trim(), StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        return false;
    }

    /// <summary>
    /// 解析 JSON 数组形式的 AllowedTools（严格 Fail-Closed）：
    /// 返回 (AllowAll, ToolSet)。null、空字符串、非法 JSON 或 [] 均返回 (false, Empty)。
    /// </summary>
    public static (bool AllowAll, FrozenSet<string> ToolSet) ParseAllowedToolsStrict(string? allowedToolsJson)
    {
        if (string.IsNullOrWhiteSpace(allowedToolsJson))
        {
            return (false, FrozenSet<string>.Empty);
        }

        var trimmed = allowedToolsJson.Trim();
        if (!trimmed.StartsWith('['))
        {
            return (false, FrozenSet<string>.Empty);
        }

        try
        {
            using var doc = JsonDocument.Parse(trimmed);
            if (doc.RootElement.ValueKind != JsonValueKind.Array)
            {
                return (false, FrozenSet<string>.Empty);
            }

            var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var elem in doc.RootElement.EnumerateArray())
            {
                if (elem.ValueKind != JsonValueKind.String) continue;
                var val = elem.GetString()?.Trim();
                if (string.IsNullOrEmpty(val)) continue;
                if (val == "*") return (true, FrozenSet<string>.Empty);
                set.Add(val);
            }

            return (false, set.ToFrozenSet(StringComparer.OrdinalIgnoreCase));
        }
        catch
        {
            return (false, FrozenSet<string>.Empty);
        }
    }

    /// <summary>基于预解析的 ResourceBoundary 判断指定 MCP 工具是否被允许（Fail-Closed）。</summary>
    public static bool IsToolAllowed(ResourceBoundary boundary, string toolName)
    {
        if (string.IsNullOrWhiteSpace(toolName)) return false;
        if (boundary.AllowAllMcpTools) return true;
        return boundary.AllowedMcpTools is { Count: > 0 } set && set.Contains(toolName.Trim());
    }

    /// <summary>校验指定工具名称是否被 JSON 数组 AllowedTools 授权（Fail-Closed）。</summary>
    public static bool IsToolAllowed(string? allowedToolsJson, string toolName)
    {
        if (string.IsNullOrWhiteSpace(toolName)) return false;
        var (allowAll, set) = ParseAllowedToolsStrict(allowedToolsJson);
        return allowAll || set.Contains(toolName.Trim());
    }

    /// <summary>二级细粒度工具权限判定（Level 1 Scope + Level 2 JSON AllowedTools，Fail-Closed）。</summary>
    public static bool IsToolPermitted(
        IReadOnlySet<string> scopes,
        string? allowedToolsJson,
        string toolName,
        string moduleName)
    {
        if (!CanExecuteModule(scopes, moduleName)) return false;
        return IsToolAllowed(allowedToolsJson, toolName);
    }

    /// <summary>
    /// 校验当前 API Key 是否被授权访问特定请求路径（Fail-Closed，抗目录穿越与 URL 双重编码绕过）。
    /// </summary>
    public static bool IsPathPermitted(string? allowedPaths, string path)
    {
        if (string.IsNullOrWhiteSpace(allowedPaths) || allowedPaths.Trim() == "*")
        {
            return true;
        }

        if (!TryNormalizeSafeHttpPath(path, out var normalizedPath))
        {
            return false;
        }

        var tokens = allowedPaths.Split([',', ';', ' ', '\r', '\n', '\t'], StringSplitOptions.RemoveEmptyEntries);
        foreach (var rawToken in tokens)
        {
            var token = rawToken.Trim().Trim('"', '[', ']', '\'');
            if (token == "*")
            {
                return true;
            }

            if (token.EndsWith("/*", StringComparison.Ordinal))
            {
                if (!TryNormalizeSafeHttpPath(token[..^2], out var prefix)) continue;
                if (string.Equals(normalizedPath, prefix, StringComparison.OrdinalIgnoreCase) ||
                    normalizedPath.StartsWith(prefix + "/", StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
            else
            {
                if (!TryNormalizeSafeHttpPath(token, out var cleanToken)) continue;
                if (string.Equals(normalizedPath, cleanToken, StringComparison.OrdinalIgnoreCase) ||
                    normalizedPath.StartsWith(cleanToken + "/", StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
        }

        return false;
    }

    /// <summary>规范化并拒绝含 \0、\、编码斜杠（%2f/%5c）以及 . / .. 路径段的危险 HTTP 路径。</summary>
    public static bool TryNormalizeSafeHttpPath(string? rawPath, out string normalized)
    {
        normalized = string.Empty;
        if (string.IsNullOrWhiteSpace(rawPath)) return false;

        var candidate = rawPath.Trim();
        if (candidate.Contains('\0') || candidate.Contains('\\')) return false;

        // 拒绝原始或二次编码的斜杠/反斜杠及点段绕过（如 %2e%2e / %252e%252e / %2f）
        var current = candidate;
        for (var round = 0; round < 2; round++)
        {
            if (current.Contains("%2f", StringComparison.OrdinalIgnoreCase) ||
                current.Contains("%5c", StringComparison.OrdinalIgnoreCase) ||
                current.Contains("%00", StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }
            var decoded = Uri.UnescapeDataString(current);
            if (decoded.Contains('\0') || decoded.Contains('\\')) return false;
            if (string.Equals(decoded, current, StringComparison.Ordinal)) break;
            current = decoded;
        }

        if (!current.StartsWith('/')) current = "/" + current;

        var segments = current.Split('/', StringSplitOptions.RemoveEmptyEntries);
        foreach (var seg in segments)
        {
            if (seg == "." || seg == ".." || seg.Contains("..", StringComparison.Ordinal))
            {
                return false;
            }
        }

        normalized = segments.Length == 0 ? "/" : "/" + string.Join('/', segments);
        return true;
    }
}
