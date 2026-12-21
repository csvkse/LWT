using System.Text;
using System.Text.RegularExpressions;
using LinuxWebTool.Contracts.Features.Services.Contracts;

namespace LinuxWebTool.Infrastructure.Features.Services.Adapters.Host;

public sealed partial class PackageOpsAdapter
{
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
        var rawLimit = q.Limit ?? 100;
        var limit = rawLimit <= 0 ? 100 : Math.Min(rawLimit, 500);
        var offset = Math.Max(q.Offset ?? 0, 0);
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
