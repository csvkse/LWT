namespace LinuxWebTool.Infrastructure.Features.Terminal.Platform;

/// <summary>
/// 统一终端目标标识：对外会话 target 固定为 <c>docker:&lt;id&gt;</c>（不含运行期 <c>:&lt;pid&gt;</c> 后缀），
/// 进程号通过独立字段传递，避免前后端目标比较失配。
/// </summary>
public static class TerminalTargetNormalizer
{
    public static string Normalize(string? target)
    {
        var trimmed = string.IsNullOrWhiteSpace(target) ? "container" : target.Trim();
        if (trimmed.StartsWith("docker:", StringComparison.OrdinalIgnoreCase))
        {
            var rest = trimmed["docker:".Length..].Trim();
            var colon = rest.IndexOf(':');
            if (colon > 0) rest = rest[..colon].Trim();
            return rest.Length == 0 ? "docker:" : $"docker:{rest}";
        }
        if (string.Equals(trimmed, "host", StringComparison.OrdinalIgnoreCase)) return "host";
        if (string.Equals(trimmed, "container", StringComparison.OrdinalIgnoreCase)) return "container";
        return trimmed;
    }

    public static bool AreEqual(string? left, string? right)
    {
        var a = Normalize(left);
        var b = Normalize(right);
        if (string.Equals(a, b, StringComparison.OrdinalIgnoreCase)) return true;
        if (a.StartsWith("docker:", StringComparison.OrdinalIgnoreCase) && b.StartsWith("docker:", StringComparison.OrdinalIgnoreCase))
        {
            var idA = a["docker:".Length..];
            var idB = b["docker:".Length..];
            if (idA.Length >= 12 && idB.Length >= 12 &&
                (idA.StartsWith(idB, StringComparison.OrdinalIgnoreCase) || idB.StartsWith(idA, StringComparison.OrdinalIgnoreCase)))
                return true;
        }
        return false;
    }

    public static string NormalizeDockerId(string? target)
    {
        var normalized = Normalize(target);
        return normalized.StartsWith("docker:", StringComparison.OrdinalIgnoreCase)
            ? normalized["docker:".Length..]
            : normalized;
    }

    public static int? ExtractDockerProcessId(string? target)
    {
        if (string.IsNullOrWhiteSpace(target)) return null;
        var trimmed = target.Trim();
        if (!trimmed.StartsWith("docker:", StringComparison.OrdinalIgnoreCase)) return null;
        var rest = trimmed["docker:".Length..].Trim();
        var colon = rest.IndexOf(':');
        if (colon <= 0) return null;
        var pidPart = rest[(colon + 1)..].Trim();
        return int.TryParse(pidPart, out var pid) && pid > 0 ? pid : null;
    }
}
