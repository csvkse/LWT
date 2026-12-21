using System.Text;
using System.Text.RegularExpressions;
using LinuxWebTool.Contracts.Features.Services.Contracts;

namespace LinuxWebTool.Infrastructure.Features.Services.Adapters.Host;

/// <summary>
/// 系统软件包管理适配器：策略模式支持 apt / dnf / apk 多发行版。
/// 所有命令通过 ShellExecutor 的 host 目标（nsenter）穿透执行。
/// </summary>
public sealed partial class PackageOpsAdapter : IPackageOpsAdapter
{
    private static readonly Regex PackageNameRegex = new(
        @"^[a-zA-Z0-9][a-zA-Z0-9.+_-]{0,127}$",
        RegexOptions.Compiled | RegexOptions.CultureInvariant);

    private static readonly Regex AptLineRegex = new(
        @"^(?<name>[^/\s]+)/\S+\s+(?<version>\S+)(?:\s+\S+)?(?:\s+\[upgradable from:\s*(?<current>[^\]]+)\])?",
        RegexOptions.Compiled | RegexOptions.CultureInvariant);

    private static readonly Regex ApkTokenRegex = new(
        @"^(?<name>[A-Za-z0-9][A-Za-z0-9._+-]*?)-(?<version>[0-9][A-Za-z0-9._+~]*(?:-r[0-9]+)?)$",
        RegexOptions.Compiled | RegexOptions.CultureInvariant);

    private static readonly Regex ApkUpgradableRegex = new(
        @"^(?<left>\S+)\s+<\s+(?<candidate>\S+)$",
        RegexOptions.Compiled | RegexOptions.CultureInvariant);

    private static readonly Regex VersionLikeRegex = new(
        @"^[0-9][A-Za-z0-9._+~:-]*$",
        RegexOptions.Compiled | RegexOptions.CultureInvariant);

    private static readonly HashSet<string> ProtectedPackages = new(StringComparer.OrdinalIgnoreCase)
    {
        "systemd", "openssh-server", "openssh", "docker", "docker-ce", "containerd",
        "libc6", "musl", "bash", "coreutils", "apt", "dpkg", "apk-tools"
    };

    private static readonly string[] ArchSuffixes =
    [
        ".x86_64", ".noarch", ".aarch64", ".i686", ".i386", ".armv7hl",
        ".ppc64le", ".s390x", ".riscv64", ".src"
    ];

    private readonly IShellExecutor _shellExecutor;
    private readonly ILogger<PackageOpsAdapter> _logger;
    private readonly Dictionary<string, IPackageManagerStrategy> _strategies;

    public PackageOpsAdapter(IShellExecutor shellExecutor, ILogger<PackageOpsAdapter> logger)
    {
        _shellExecutor = shellExecutor;
        _logger = logger;
        _strategies = new Dictionary<string, IPackageManagerStrategy>(StringComparer.Ordinal)
        {
            ["apt"] = new AptPackageStrategy((cmd, timeout, scope, ct) => ExecuteHostCommandAsync(cmd, timeout, scope, ct)),
            ["dnf"] = new DnfPackageStrategy((cmd, timeout, scope, ct) => ExecuteHostCommandAsync(cmd, timeout, scope, ct)),
            ["apk"] = new ApkPackageStrategy((cmd, timeout, scope, ct) => ExecuteHostCommandAsync(cmd, timeout, scope, ct))
        };
    }

    /// <summary>
    /// 构建包管理器探测/操作命令的 Shell 路由：宿主作用域走 host（特权容器内由 ShellExecutor 通过 nsenter 穿透），
    /// 容器作用域直接在本地容器命名空间执行。
    /// </summary>
    public static string ResolveShellTarget(ServiceTargetScope scope)
        => ServiceTargetScopeResolver.ToShellTarget(scope);

    public static ShellRequest BuildShellRequest(string commandText, int timeoutSeconds, ServiceTargetScope scope)
        => new()
        {
            CommandText = commandText,
            Target = ResolveShellTarget(scope),
            TimeoutSeconds = timeoutSeconds
        };

    private Task<ShellResult> ExecuteHostCommandAsync(
        string commandText,
        int timeoutSeconds,
        ServiceTargetScope scope,
        CancellationToken cancellationToken)
    {
        return _shellExecutor.ExecuteAsync(BuildShellRequest(commandText, timeoutSeconds, scope), cancellationToken);
    }

    private static ServiceActionResult Fail(string message, ServiceTargetScope scope = ServiceTargetScope.Host)
        => new() { Success = false, Message = message, EffectiveScope = scope };
    private static ServiceActionResult Ok(string message, string? output = null, ServiceTargetScope scope = ServiceTargetScope.Host)
        => new() { Success = true, Message = message, Output = output, EffectiveScope = scope };

    #region 校验与规范化
    /// <summary>
    /// 包名严格白名单校验，阻断 shell 元字符与选项注入（如 --force / -y）。
    /// </summary>
    public static bool IsValidPackageName(string? name)
    {
        var value = (name ?? "").Trim();
        if (value.Length == 0) return false;
        return PackageNameRegex.IsMatch(value);
    }

    /// <summary>
    /// 核心包防卸载黑名单：禁止卸载系统关键组件导致宿主机自毁。
    /// </summary>
    public static bool IsProtectedPackage(string? name)
    {
        var value = (name ?? "").Trim();
        if (value.Length == 0) return false;
        if (ProtectedPackages.Contains(value)) return true;
        return value.StartsWith("linux-image-", StringComparison.OrdinalIgnoreCase);
    }

    public static string? NormalizeAction(string? action)
    {
        var value = (action ?? "").Trim().ToLowerInvariant().Replace('_', '-');
        return value switch
        {
            "update-index" => "update-index",
            "install" => "install",
            "upgrade" => "upgrade",
            "remove" => "remove",
            _ => null
        };
    }

    public static string ParseDetectedManager(string? stdout)
    {
        var raw = (stdout ?? "").Trim().ToLowerInvariant();
        if (raw.Length == 0) return "none";
        foreach (var line in raw.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var token = line.Split(' ', '/').LastOrDefault(t => t.Length > 0) ?? "";
            if (token.Contains("apt", StringComparison.Ordinal)) return "apt";
            if (token.Contains("dnf", StringComparison.Ordinal)) return "dnf";
            if (token.Contains("apk", StringComparison.Ordinal)) return "apk";
        }
        return "none";
    }
    #endregion

    #region 输出解析（apt / dnf / apk）
    private static string StripArch(string name)
    {
        foreach (var suffix in ArchSuffixes)
        {
            if (name.EndsWith(suffix, StringComparison.OrdinalIgnoreCase))
            {
                return name[..^suffix.Length];
            }
        }
        return name;
    }

    private static void AddOrReplace(List<PackageInfo> list, Dictionary<string, int> index, PackageInfo item)
    {
        if (index.TryGetValue(item.Name, out var existing))
        {
            list[existing] = item;
            return;
        }
        index[item.Name] = list.Count;
        list.Add(item);
    }

    /// <summary>解析 dpkg-query 制表符输出或 apt list --installed 输出。</summary>
    public static IReadOnlyList<PackageInfo> ParseAptInstalled(string? stdout)
    {
        var result = new List<PackageInfo>();
        var index = new Dictionary<string, int>(StringComparer.Ordinal);
        foreach (var rawLine in (stdout ?? "").Split('\n'))
        {
            var line = rawLine.TrimEnd('\r');
            if (line.Trim().Length == 0) continue;
            if (line.Contains('\t'))
            {
                var parts = line.Split('\t');
                if (parts.Length < 2) continue;
                var name = parts[0].Trim();
                if (!IsValidPackageName(name)) continue;
                var desc = parts.Length >= 3 ? parts[2].Trim() : "";
                AddOrReplace(result, index, new PackageInfo
                {
                    Name = name,
                    InstalledVersion = parts[1].Trim(),
                    Description = desc
                });
                continue;
            }
            var trimmed = line.Trim();
            if (trimmed.StartsWith("Listing", StringComparison.OrdinalIgnoreCase) ||
                trimmed.StartsWith("WARNING", StringComparison.OrdinalIgnoreCase)) continue;
            var match = AptLineRegex.Match(trimmed);
            if (!match.Success) continue;
            var aptName = match.Groups["name"].Value.Trim();
            if (!IsValidPackageName(aptName)) continue;
            var version = match.Groups["version"].Value.Trim();
            if (!VersionLikeRegex.IsMatch(version)) continue;
            AddOrReplace(result, index, new PackageInfo { Name = aptName, InstalledVersion = version });
        }
        return result;
    }

    /// <summary>解析 apt list --upgradable 输出为可升级条目（Name/InstalledVersion/CandidateVersion）。</summary>
    public static IReadOnlyList<PackageInfo> ParseAptUpgradable(string? stdout)
    {
        var result = new List<PackageInfo>();
        var index = new Dictionary<string, int>(StringComparer.Ordinal);
        foreach (var rawLine in (stdout ?? "").Split('\n'))
        {
            var line = rawLine.Trim();
            if (line.Length == 0) continue;
            if (line.StartsWith("Listing", StringComparison.OrdinalIgnoreCase) ||
                line.StartsWith("WARNING", StringComparison.OrdinalIgnoreCase)) continue;
            var match = AptLineRegex.Match(line);
            if (!match.Success) continue;
            var name = match.Groups["name"].Value.Trim();
            if (!IsValidPackageName(name)) continue;
            var candidate = match.Groups["version"].Value.Trim();
            if (!VersionLikeRegex.IsMatch(candidate)) continue;
            var current = match.Groups["current"].Value.Trim();
            AddOrReplace(result, index, new PackageInfo
            {
                Name = name,
                InstalledVersion = current,
                CandidateVersion = candidate,
                Upgradable = true
            });
        }
        return result;
    }

    /// <summary>解析 rpm -qa --qf 制表符输出或 dnf list installed 输出。</summary>
    public static IReadOnlyList<PackageInfo> ParseDnfInstalled(string? stdout)
    {
        var result = new List<PackageInfo>();
        var index = new Dictionary<string, int>(StringComparer.Ordinal);
        foreach (var rawLine in (stdout ?? "").Split('\n'))
        {
            var line = rawLine.TrimEnd('\r');
            if (line.Trim().Length == 0) continue;
            if (line.Contains('\t'))
            {
                var parts = line.Split('\t');
                if (parts.Length < 2) continue;
                var name = StripArch(parts[0].Trim());
                if (!IsValidPackageName(name)) continue;
                var desc = parts.Length >= 3 ? parts[2].Trim() : "";
                AddOrReplace(result, index, new PackageInfo
                {
                    Name = name,
                    InstalledVersion = parts[1].Trim(),
                    Description = desc
                });
                continue;
            }
            var tokens = line.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
            if (tokens.Length < 2) continue;
            if (tokens[0] is "Installed" or "Available" || tokens[0].EndsWith(":")) continue;
            var rpmName = StripArch(tokens[0].Trim());
            if (!IsValidPackageName(rpmName)) continue;
            var version = tokens[1].Trim();
            if (!VersionLikeRegex.IsMatch(version)) continue;
            AddOrReplace(result, index, new PackageInfo { Name = rpmName, InstalledVersion = version });
        }
        return result;
    }

    /// <summary>解析 dnf -q check-update 输出为可升级条目。</summary>
    public static IReadOnlyList<PackageInfo> ParseDnfUpgradable(string? stdout)
    {
        var result = new List<PackageInfo>();
        var index = new Dictionary<string, int>(StringComparer.Ordinal);
        foreach (var rawLine in (stdout ?? "").Split('\n'))
        {
            var line = rawLine.Trim();
            if (line.Length == 0) continue;
            if (line.StartsWith("Last metadata", StringComparison.OrdinalIgnoreCase) ||
                line.StartsWith("Loaded plugins", StringComparison.OrdinalIgnoreCase) ||
                line.StartsWith("Security:", StringComparison.OrdinalIgnoreCase) ||
                line.StartsWith("Obsoleting", StringComparison.OrdinalIgnoreCase) ||
                line.StartsWith("Updating", StringComparison.OrdinalIgnoreCase) ||
                line.StartsWith("Metadata", StringComparison.OrdinalIgnoreCase)) continue;
            var tokens = line.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
            if (tokens.Length < 2) continue;
            var name = StripArch(tokens[0].Trim());
            if (!IsValidPackageName(name)) continue;
            var candidate = tokens[1].Trim();
            if (!VersionLikeRegex.IsMatch(candidate)) continue;
            AddOrReplace(result, index, new PackageInfo
            {
                Name = name,
                CandidateVersion = candidate,
                Upgradable = true
            });
        }
        return result;
    }

    public static bool TrySplitApkToken(string token, out string name, out string version)
    {
        name = "";
        version = "";
        var match = ApkTokenRegex.Match((token ?? "").Trim());
        if (!match.Success) return false;
        name = match.Groups["name"].Value;
        version = match.Groups["version"].Value;
        return IsValidPackageName(name);
    }

    /// <summary>解析 apk search -v -I / apk info -v 输出。</summary>
    public static IReadOnlyList<PackageInfo> ParseApkInstalled(string? stdout)
    {
        var result = new List<PackageInfo>();
        var index = new Dictionary<string, int>(StringComparer.Ordinal);
        foreach (var rawLine in (stdout ?? "").Split('\n'))
        {
            var line = rawLine.Trim();
            if (line.Length == 0) continue;
            if (line.StartsWith("WARNING", StringComparison.OrdinalIgnoreCase) ||
                line.StartsWith("ERROR", StringComparison.OrdinalIgnoreCase)) continue;
            var sep = line.IndexOf(" - ", StringComparison.Ordinal);
            var left = sep > 0 ? line[..sep].Trim() : line;
            if (left.Contains(' ') || !TrySplitApkToken(left, out var name, out var version)) continue;
            var desc = sep > 0 ? line[(sep + 3)..].Trim() : "";
            AddOrReplace(result, index, new PackageInfo
            {
                Name = name,
                InstalledVersion = version,
                Description = desc
            });
        }
        return result;
    }

    /// <summary>解析 apk version -l '<' 输出为可升级条目。</summary>
    public static IReadOnlyList<PackageInfo> ParseApkUpgradable(string? stdout)
    {
        var result = new List<PackageInfo>();
        var index = new Dictionary<string, int>(StringComparer.Ordinal);
        foreach (var rawLine in (stdout ?? "").Split('\n'))
        {
            var line = rawLine.Trim();
            if (line.Length == 0) continue;
            if (line.StartsWith("Installed:", StringComparison.OrdinalIgnoreCase)) continue;
            var match = ApkUpgradableRegex.Match(line);
            if (!match.Success) continue;
            var left = match.Groups["left"].Value.Trim();
            var candidate = match.Groups["candidate"].Value.Trim();
            if (!VersionLikeRegex.IsMatch(candidate)) continue;
            string name;
            string current;
            if (TrySplitApkToken(left, out var parsedName, out var parsedVersion))
            {
                name = parsedName;
                current = parsedVersion;
            }
            else if (IsValidPackageName(left))
            {
                name = left;
                current = "";
            }
            else
            {
                continue;
            }
            AddOrReplace(result, index, new PackageInfo
            {
                Name = name,
                InstalledVersion = current,
                CandidateVersion = candidate,
                Upgradable = true
            });
        }
        return result;
    }

    /// <summary>合并已安装列表与可升级列表，标注 CandidateVersion / Upgradable。</summary>
    public static IReadOnlyList<PackageInfo> MergePackages(
        IReadOnlyList<PackageInfo> installed,
        IReadOnlyList<PackageInfo> upgradable)
    {
        var map = new Dictionary<string, PackageInfo>(StringComparer.Ordinal);
        foreach (var pkg in installed)
        {
            if (pkg.Name.Length == 0) continue;
            map[pkg.Name] = pkg;
        }
        foreach (var up in upgradable)
        {
            if (up.Name.Length == 0) continue;
            if (map.TryGetValue(up.Name, out var existing))
            {
                map[up.Name] = existing with
                {
                    InstalledVersion = existing.InstalledVersion.Length > 0 ? existing.InstalledVersion : up.InstalledVersion,
                    CandidateVersion = up.CandidateVersion,
                    Upgradable = true
                };
            }
            else
            {
                map[up.Name] = up with { Upgradable = true };
            }
        }
        return map.Values
            .OrderBy(p => p.Name, StringComparer.OrdinalIgnoreCase)
            .ToList();
    }
    #endregion
}
