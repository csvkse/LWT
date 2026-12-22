using System.Security.Cryptography;
using System.Text;

namespace LinuxWebTool.WebHost.Features.Files.Services;

/// <summary>搜索目标标识与规范化键，确保 container / host / docker:&lt;id&gt; 之间严格隔离。</summary>
internal static class FileSearchKeys
{
    public static string TargetKind(string? target)
    {
        var t = (target ?? "container").Trim();
        if (t.Equals("host", StringComparison.OrdinalIgnoreCase)) return "host";
        if (t.StartsWith("docker:", StringComparison.OrdinalIgnoreCase)) return "docker";
        return "container";
    }

    public static string ContainerId(string? target)
    {
        var t = (target ?? "").Trim();
        return t.StartsWith("docker:", StringComparison.OrdinalIgnoreCase) ? t["docker:".Length..].Trim() : "";
    }

    public static string ScopeKey(HttpContext ctx)
    {
        if (ctx.Items["CurrentApiKey"] is not ApiKeyEntity apiKey) return "admin";
        var raw = string.IsNullOrWhiteSpace(apiKey.AllowedPaths) ? "all" : apiKey.AllowedPaths.Trim();
        var hash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(raw)))[..16];
        return $"key:{apiKey.Id:N}:{hash}";
    }

    public static string JobKey(string targetKey, string scopeKey, string root) => $"{targetKey}\n{scopeKey}\n{root}";

    public static bool IsUnder(string path, string root)
    {
        if (string.IsNullOrEmpty(path) || string.IsNullOrEmpty(root)) return false;
        if (root == "/") return path.StartsWith('/');
        return path == root || path.StartsWith(root + "/", StringComparison.Ordinal);
    }
}
