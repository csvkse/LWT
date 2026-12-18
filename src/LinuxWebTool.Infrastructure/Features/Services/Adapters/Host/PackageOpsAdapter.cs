using System.Text;
using System.Text.RegularExpressions;
using LinuxWebTool.Contracts.Features.Services.Contracts;

namespace LinuxWebTool.Infrastructure.Features.Services.Adapters.Host;

/// <summary>
/// 系统软件包管理适配器：策略模式支持 apt / dnf / apk 多发行版。
/// 所有命令通过 ShellExecutor 的 host 目标（nsenter）穿透执行。
/// </summary>
public sealed class PackageOpsAdapter : IPackageOpsAdapter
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

    /// <summary>关键词过滤（名称/描述）与 all|upgradable 过滤，附带分页。</summary>
    public static (IReadOnlyList<PackageInfo> Items, int Total) FilterAndPaginate(
        IReadOnlyList<PackageInfo> packages,
        string? query,
        string? filter,
        int limit,
        int offset)
    {
        var q = (query ?? "").Trim();
        var onlyUpgradable = string.Equals((filter ?? "all").Trim(), "upgradable", StringComparison.OrdinalIgnoreCase);
        var max = limit <= 0 ? 100 : Math.Min(limit, 500);
        var skip = Math.Max(offset, 0);

        var filtered = new List<PackageInfo>();
        foreach (var pkg in packages)
        {
            if (onlyUpgradable && !pkg.Upgradable) continue;
            if (q.Length > 0 &&
                !pkg.Name.Contains(q, StringComparison.OrdinalIgnoreCase) &&
                !pkg.Description.Contains(q, StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }
            filtered.Add(pkg);
        }
        var total = filtered.Count;
        var items = skip >= total
            ? (IReadOnlyList<PackageInfo>)[]
            : filtered.Skip(skip).Take(max).ToList();
        return (items, total);
    }
    #endregion

    #region 策略执行
    private async Task<IPackageManagerStrategy?> DetectStrategyAsync(ServiceTargetScope scope, CancellationToken cancellationToken)
    {
        if (!OperatingSystem.IsLinux()) return null;
        const string detectCommand =
            "if command -v apt-get >/dev/null 2>&1; then echo apt; " +
            "elif command -v dnf >/dev/null 2>&1; then echo dnf; " +
            "elif command -v apk >/dev/null 2>&1; then echo apk; " +
            "else echo none; fi";
        var res = await ExecuteHostCommandAsync(detectCommand, 5, scope, cancellationToken);
        if (!res.Started || (res.ExitCode ?? 1) != 0) return null;
        var manager = ParseDetectedManager(res.StandardOutput);
        return _strategies.TryGetValue(manager, out var strategy) ? strategy : null;
    }

    private static string CombineOutput(ShellResult res)
    {
        var sb = new StringBuilder();
        if (!string.IsNullOrWhiteSpace(res.StandardOutput)) sb.Append(res.StandardOutput.Trim());
        if (!string.IsNullOrWhiteSpace(res.ErrorOutput))
        {
            if (sb.Length > 0) sb.Append('\n');
            sb.Append(res.ErrorOutput.Trim());
        }
        var text = sb.ToString();
        return text.Length > 32000 ? text[..32000] : text;
    }

    private async Task<(IReadOnlyList<PackageInfo> Installed, IReadOnlyList<PackageInfo> Upgradable, string Error)> LoadPackagesAsync(
        IPackageManagerStrategy strategy,
        ServiceTargetScope scope,
        CancellationToken cancellationToken)
    {
        var installedRes = await strategy.ExecuteAsync(strategy.InstalledCommand, 60, scope, cancellationToken);
        if (!installedRes.Started || installedRes.ExitCode == 127)
        {
            return ([], [], $"包管理器 {strategy.Manager} 所需命令不可用");
        }
        if (installedRes.ExitCode != 0 && string.IsNullOrWhiteSpace(installedRes.StandardOutput))
        {
            return ([], [], $"读取已安装软件包失败: {CombineOutput(installedRes)}");
        }
        var installed = strategy.ParseInstalled(installedRes.StandardOutput);

        var upgradableRes = await strategy.ExecuteAsync(strategy.UpgradableCommand, 120, scope, cancellationToken);
        IReadOnlyList<PackageInfo> upgradable = [];
        if (upgradableRes.Started &&
            (upgradableRes.ExitCode == 0 || strategy.IsUpgradableExitCodeSuccess(upgradableRes.ExitCode)))
        {
            upgradable = strategy.ParseUpgradable(upgradableRes.StandardOutput);
        }
        return (installed, upgradable, "");
    }

    public async Task<PackageStatusResponse> GetStatusAsync(ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default)
    {
        if (!OperatingSystem.IsLinux())
        {
            return new PackageStatusResponse
            {
                Manager = "none",
                Supported = false,
                Message = "仅支持 Linux 宿主环境探测系统包管理器（apt / dnf / apk）",
                EffectiveScope = scope
            };
        }
        var strategy = await DetectStrategyAsync(scope, cancellationToken);
        if (strategy is null)
        {
            return new PackageStatusResponse
            {
                Manager = "none",
                Supported = false,
                Message = "未探测到受支持的包管理器（apt / dnf / apk），当前宿主可能为 Unraid 等精简系统",
                EffectiveScope = scope
            };
        }
        var (installed, upgradable, error) = await LoadPackagesAsync(strategy, scope, cancellationToken);
        if (error.Length > 0)
        {
            return new PackageStatusResponse
            {
                Manager = strategy.Manager,
                Supported = false,
                Message = error,
                EffectiveScope = scope
            };
        }
        return new PackageStatusResponse
        {
            Manager = strategy.Manager,
            Supported = true,
            InstalledCount = installed.Count,
            UpgradableCount = upgradable.Count,
            Message = "",
            EffectiveScope = scope
        };
    }

    public async Task<PackageListResponse> ListAsync(PackageListQuery query, ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default)
    {
        var q = query ?? new PackageListQuery();
        var limit = q.Limit <= 0 ? 100 : Math.Min(q.Limit, 500);
        var offset = Math.Max(q.Offset, 0);
        if (!OperatingSystem.IsLinux())
        {
            return new PackageListResponse
            {
                Supported = false,
                Manager = "none",
                Limit = limit,
                Offset = offset,
                Message = "仅支持 Linux 宿主环境列出系统软件包",
                EffectiveScope = scope
            };
        }
        var strategy = await DetectStrategyAsync(scope, cancellationToken);
        if (strategy is null)
        {
            return new PackageListResponse
            {
                Supported = false,
                Manager = "none",
                Limit = limit,
                Offset = offset,
                Message = "未探测到受支持的包管理器（apt / dnf / apk）",
                EffectiveScope = scope
            };
        }
        var (installed, upgradable, error) = await LoadPackagesAsync(strategy, scope, cancellationToken);
        if (error.Length > 0)
        {
            return new PackageListResponse
            {
                Supported = false,
                Manager = strategy.Manager,
                Limit = limit,
                Offset = offset,
                Message = error,
                EffectiveScope = scope
            };
        }
        var merged = MergePackages(installed, upgradable);
        var (items, total) = FilterAndPaginate(merged, q.Query, q.Filter, limit, offset);
        return new PackageListResponse
        {
            Items = items,
            Total = total,
            Offset = offset,
            Limit = limit,
            Supported = true,
            Manager = strategy.Manager,
            Message = "",
            EffectiveScope = scope
        };
    }

    public async Task<ServiceActionResult> ExecuteActionAsync(PackageActionRequest request, ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default)
    {
        if (request == null) return Fail("请求体不能为空", scope);
        var action = NormalizeAction(request.Action);
        if (action is null)
        {
            return Fail("仅支持 update-index / install / upgrade / remove 动作", scope);
        }
        var packageName = (request.PackageName ?? "").Trim();
        if (action != "update-index")
        {
            if (!IsValidPackageName(packageName))
            {
                return Fail("包名不合法：仅允许字母数字与 . + _ -，且不能以特殊字符开头", scope);
            }
            if (action == "remove" && IsProtectedPackage(packageName))
            {
                return Fail($"核心包 [{packageName}] 在防自杀黑名单中，禁止卸载", scope);
            }
        }
        else
        {
            packageName = "";
        }

        var strategy = await DetectStrategyAsync(scope, cancellationToken);
        if (strategy is null)
        {
            return Fail("未探测到受支持的包管理器（apt / dnf / apk），无法执行软件包操作", scope);
        }
        var command = strategy.BuildActionCommand(action, packageName);
        if (command.Length == 0)
        {
            return Fail($"包管理器 {strategy.Manager} 不支持动作 [{action}]", scope);
        }
        var res = await strategy.ExecuteAsync(command, 300, scope, cancellationToken);
        if (!res.Started || res.ExitCode == 127)
        {
            return Fail($"宿主机缺失 {strategy.Manager} 包管理器命令，无法执行操作", scope);
        }
        if (res.ExitCode != 0)
        {
            var detail = CombineOutput(res);
            return Fail($"软件包操作失败（{strategy.Manager} {action}）: {detail}", scope);
        }
        var message = action switch
        {
            "update-index" => $"{strategy.Manager} 软件源索引刷新完成",
            "install" => $"已通过 {strategy.Manager} 安装软件包 [{packageName}]",
            "upgrade" => $"已通过 {strategy.Manager} 升级软件包 [{packageName}]",
            "remove" => $"已通过 {strategy.Manager} 卸载软件包 [{packageName}]",
            _ => "完成"
        };
        return Ok(message, CombineOutput(res), scope);
    }
    #endregion

    #region 包管理器策略实现
    private interface IPackageManagerStrategy
    {
        string Manager { get; }
        string InstalledCommand { get; }
        string UpgradableCommand { get; }
        Task<ShellResult> ExecuteAsync(string command, int timeoutSeconds, ServiceTargetScope scope, CancellationToken cancellationToken);
        IReadOnlyList<PackageInfo> ParseInstalled(string stdout);
        IReadOnlyList<PackageInfo> ParseUpgradable(string stdout);
        bool IsUpgradableExitCodeSuccess(int? exitCode);
        string BuildActionCommand(string action, string? packageName);
    }

    private sealed class AptPackageStrategy(
        Func<string, int, ServiceTargetScope, CancellationToken, Task<ShellResult>> execute) : IPackageManagerStrategy
    {
        public string Manager => "apt";
        public string InstalledCommand => "dpkg-query -W -f='${Package}\\t${Version}\\t${binary:Summary}\\n'";
        public string UpgradableCommand => "apt list --upgradable";
        public Task<ShellResult> ExecuteAsync(string command, int timeoutSeconds, ServiceTargetScope scope, CancellationToken cancellationToken)
            => execute(command, timeoutSeconds, scope, cancellationToken);
        public IReadOnlyList<PackageInfo> ParseInstalled(string stdout) => ParseAptInstalled(stdout);
        public IReadOnlyList<PackageInfo> ParseUpgradable(string stdout) => ParseAptUpgradable(stdout);
        public bool IsUpgradableExitCodeSuccess(int? exitCode) => exitCode == 0;

        public string BuildActionCommand(string action, string? packageName) => action switch
        {
            "update-index" => "apt-get update",
            "install" => $"DEBIAN_FRONTEND=noninteractive apt-get install -y {packageName}",
            "upgrade" => $"DEBIAN_FRONTEND=noninteractive apt-get install -y --only-upgrade {packageName}",
            "remove" => $"DEBIAN_FRONTEND=noninteractive apt-get remove -y {packageName}",
            _ => ""
        };
    }

    private sealed class DnfPackageStrategy(
        Func<string, int, ServiceTargetScope, CancellationToken, Task<ShellResult>> execute) : IPackageManagerStrategy
    {
        public string Manager => "dnf";
        public string InstalledCommand => "rpm -qa --qf '%{NAME}\\t%{VERSION}-%{RELEASE}\\t%{SUMMARY}\\n'";
        public string UpgradableCommand => "dnf -q check-update";
        public Task<ShellResult> ExecuteAsync(string command, int timeoutSeconds, ServiceTargetScope scope, CancellationToken cancellationToken)
            => execute(command, timeoutSeconds, scope, cancellationToken);
        public IReadOnlyList<PackageInfo> ParseInstalled(string stdout) => ParseDnfInstalled(stdout);
        public IReadOnlyList<PackageInfo> ParseUpgradable(string stdout) => ParseDnfUpgradable(stdout);
        public bool IsUpgradableExitCodeSuccess(int? exitCode) => exitCode == 100;

        public string BuildActionCommand(string action, string? packageName) => action switch
        {
            "update-index" => "dnf makecache",
            "install" => $"dnf install -y {packageName}",
            "upgrade" => $"dnf upgrade -y {packageName}",
            "remove" => $"dnf remove -y {packageName}",
            _ => ""
        };
    }

    private sealed class ApkPackageStrategy(
        Func<string, int, ServiceTargetScope, CancellationToken, Task<ShellResult>> execute) : IPackageManagerStrategy
    {
        public string Manager => "apk";
        public string InstalledCommand => "apk search -v -I";
        public string UpgradableCommand => "apk version -l '<'";
        public Task<ShellResult> ExecuteAsync(string command, int timeoutSeconds, ServiceTargetScope scope, CancellationToken cancellationToken)
            => execute(command, timeoutSeconds, scope, cancellationToken);
        public IReadOnlyList<PackageInfo> ParseInstalled(string stdout) => ParseApkInstalled(stdout);
        public IReadOnlyList<PackageInfo> ParseUpgradable(string stdout) => ParseApkUpgradable(stdout);
        public bool IsUpgradableExitCodeSuccess(int? exitCode) => exitCode == 0;

        public string BuildActionCommand(string action, string? packageName) => action switch
        {
            "update-index" => "apk update",
            "install" => $"apk add {packageName}",
            "upgrade" => $"apk upgrade {packageName}",
            "remove" => $"apk del {packageName}",
            _ => ""
        };
    }
    #endregion
}
