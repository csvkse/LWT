using System.Globalization;
using LinuxWebTool.Contracts.Features.Services.Contracts;

namespace LinuxWebTool.Infrastructure.Features.Services.Adapters.Host;

public sealed partial class HostOpsAdapter
{
    private const long MinSwapSizeMb = 64;
    private const long MaxSwapSizeMb = 1048576;

    public async Task<MemoryStateInfo> GetMemoryStateAsync(ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default)
    {
        if (!OperatingSystem.IsLinux())
        {
            return new MemoryStateInfo { IsSupported = false, EffectiveScope = scope };
        }

        var memInfo = ParseMemInfo(await TryReadHostTextAsync("/proc/meminfo", cancellationToken, scope) ?? "");
        var swapTotal = memInfo.GetValueOrDefault("SwapTotal") * 1024;
        var swapFree = memInfo.GetValueOrDefault("SwapFree") * 1024;
        var memAvailable = memInfo.GetValueOrDefault("MemAvailable") * 1024;
        if (memAvailable == 0) memAvailable = memInfo.GetValueOrDefault("MemFree") * 1024;

        var swaps = new List<SwapDeviceInfo>();
        var swapfiles = new List<string>();
        var swapsText = await TryReadHostTextAsync("/proc/swaps", cancellationToken, scope) ?? "";
        foreach (var line in swapsText.Split('\n').Skip(1))
        {
            var trimmed = line.Trim();
            if (trimmed.Length == 0) continue;
            var parts = trimmed.Split([' ', '\t'], StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length < 5) continue;
            var sizeKb = long.TryParse(parts[2], out var s) ? s : 0;
            var usedKb = long.TryParse(parts[3], out var u) ? u : 0;
            var priority = int.TryParse(parts[4], out var p) ? p : 0;
            swaps.Add(new SwapDeviceInfo
            {
                Filename = parts[0],
                Type = parts[1],
                SizeBytes = sizeKb * 1024,
                UsedBytes = usedKb * 1024,
                Priority = priority
            });
            if (string.Equals(parts[1], "file", StringComparison.OrdinalIgnoreCase)) swapfiles.Add(parts[0]);
        }

        var swappinessRaw = (await TryReadHostTextAsync("/proc/sys/vm/swappiness", cancellationToken, scope))?.Trim();
        var swappiness = int.TryParse(swappinessRaw, out var sw) ? sw : 60;

        return new MemoryStateInfo
        {
            MemTotalBytes = memInfo.GetValueOrDefault("MemTotal") * 1024,
            MemAvailableBytes = memAvailable,
            MemFreeBytes = memInfo.GetValueOrDefault("MemFree") * 1024,
            SwapTotalBytes = swapTotal,
            SwapFreeBytes = swapFree,
            SwapUsedBytes = Math.Max(0, swapTotal - swapFree),
            SwapCachedBytes = memInfo.GetValueOrDefault("SwapCached") * 1024,
            Swappiness = swappiness,
            Swaps = swaps,
            Swapfiles = swapfiles,
            IsSupported = true,
            EffectiveScope = scope
        };
    }

    private static Dictionary<string, long> ParseMemInfo(string content)
    {
        var map = new Dictionary<string, long>(StringComparer.Ordinal);
        foreach (var line in content.Split('\n'))
        {
            var colon = line.IndexOf(':');
            if (colon <= 0) continue;
            var key = line[..colon].Trim();
            var rest = line[(colon + 1)..].Trim().Split(' ', StringSplitOptions.RemoveEmptyEntries);
            if (rest.Length == 0) continue;
            if (long.TryParse(rest[0], NumberStyles.Integer, CultureInfo.InvariantCulture, out var value))
            {
                map[key] = value;
            }
        }
        return map;
    }

    /// <summary>
    /// 关闭 Swap 前 OOM 防护：MemAvailable 必须严格大于 SwapUsed × 1.2。
    /// </summary>
    public static bool CanDisableSwap(long memAvailableBytes, long swapUsedBytes)
    {
        if (swapUsedBytes <= 0) return true;
        return memAvailableBytes > swapUsedBytes * 1.2;
    }

    public async Task<ServiceActionResult> UpdateSwappinessAsync(SwappinessUpdateRequest request, ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default)
    {
        if (scope == ServiceTargetScope.Container)
        {
            return WithScope(Fail("调整 swappiness 仅宿主机支持，当前容器作用域为只读"), scope);
        }
        var value = request?.Swappiness ?? -1;
        if (value < 0 || value > 100)
        {
            return WithScope(Fail("swappiness 必须在 0 ~ 100 范围内"), scope);
        }
        if (!OperatingSystem.IsLinux())
        {
            return WithScope(Fail("仅支持 Linux 宿主环境调整 swappiness"), scope);
        }

        var res = await ExecuteHostCommandAsync($"sysctl -w vm.swappiness={value}", 6, cancellationToken, scope);
        if (res.ExitCode != 0)
        {
            return WithScope(Fail("设置 swappiness 失败: " + FirstNonEmpty(res.ErrorOutput, res.StandardOutput)), scope);
        }
        var persisted = await PersistSysctlAsync(new Dictionary<string, string> { ["vm.swappiness"] = value.ToString() }, cancellationToken, scope);
        return WithScope(Ok(persisted
            ? $"vm.swappiness 已设置为 {value} 并持久化"
            : $"vm.swappiness 已设置为 {value}（持久化文件写入失败，重启后可能失效）"), scope);
    }

    public async Task<ServiceActionResult> DropCachesAsync(DropCachesRequest request, ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default)
    {
        if (scope == ServiceTargetScope.Container)
        {
            return WithScope(Fail("释放页缓存仅宿主机支持，当前容器作用域不可用"), scope);
        }
        var level = request?.Level ?? 0;
        if (level < 1 || level > 3)
        {
            return WithScope(Fail("drop_caches 级别必须为 1、2 或 3"), scope);
        }
        if (!OperatingSystem.IsLinux())
        {
            return WithScope(Fail("仅支持 Linux 宿主环境释放页缓存"), scope);
        }

        var res = await ExecuteHostCommandAsync($"sync && echo {level} > /proc/sys/vm/drop_caches", 15, cancellationToken, scope);
        if (res.ExitCode != 0)
        {
            return WithScope(Fail("释放缓存失败: " + FirstNonEmpty(res.ErrorOutput, res.StandardOutput)), scope);
        }
        var label = level switch
        {
            1 => "页缓存（pagecache）",
            2 => "dentries 与 inodes",
            _ => "页缓存、dentries 与 inodes"
        };
        return WithScope(Ok($"已释放 {label}"), scope);
    }

    /// <summary>
    /// 校验 Swapfile 请求参数并规范化动作与路径。
    /// </summary>
    public static bool TryValidateSwapfileRequest(
        SwapfileRequest? request,
        out string action,
        out string path,
        out string error)
    {
        action = "";
        path = "";
        error = "";
        if (request == null)
        {
            error = "请求体不能为空";
            return false;
        }
        var rawAction = (request.Action ?? "").Trim().ToLowerInvariant();
        action = rawAction switch
        {
            "create" => "create",
            "resize" => "resize",
            "enable" or "on" => "enable",
            "disable" or "off" => "disable",
            _ => ""
        };
        if (action.Length == 0)
        {
            error = "不支持的 Swapfile 动作，仅支持 create / resize / enable / disable";
            return false;
        }

        path = (request.Path ?? "").Trim();
        if (path.Length == 0) path = "/swapfile";
        if (path.Length > 256 || !path.StartsWith('/') || path == "/" || path.Contains("..", StringComparison.Ordinal))
        {
            error = "Swapfile 路径必须为合法绝对路径且不能包含 ..";
            return false;
        }
        var forbiddenPrefixes = new[] { "/dev/", "/proc", "/sys", "/etc/", "/usr/", "/bin/", "/sbin/", "/lib", "/boot/", "/root/" };
        foreach (var prefix in forbiddenPrefixes)
        {
            if (path.StartsWith(prefix, StringComparison.Ordinal))
            {
                error = $"Swapfile 路径不能位于系统目录 {prefix.TrimEnd('/')}";
                return false;
            }
        }
        foreach (var ch in path)
        {
            if (!char.IsAsciiLetterOrDigit(ch) && ch != '/' && ch != '.' && ch != '_' && ch != '-')
            {
                error = "Swapfile 路径包含非法字符";
                return false;
            }
        }
        if ((action == "create" || action == "resize") &&
            (request.SizeMb < MinSwapSizeMb || request.SizeMb > MaxSwapSizeMb))
        {
            error = $"Swapfile 大小必须在 {MinSwapSizeMb} ~ {MaxSwapSizeMb} MB 范围内";
            return false;
        }
        return true;
    }

    public async Task<ServiceActionResult> ManageSwapfileAsync(SwapfileRequest request, ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default)
    {
        if (scope == ServiceTargetScope.Container)
        {
            return WithScope(Fail("Swapfile 管理仅宿主机支持，当前容器作用域不可执行"), scope);
        }
        if (!TryValidateSwapfileRequest(request, out var action, out var path, out var error))
        {
            return WithScope(Fail(error), scope);
        }
        if (!OperatingSystem.IsLinux())
        {
            return WithScope(Fail("仅支持 Linux 宿主环境管理 Swapfile"), scope);
        }

        var sizeMb = request!.SizeMb;
        if (action == "disable")
        {
            var mem = await GetMemoryStateAsync(scope, cancellationToken);
            if (!CanDisableSwap(mem.MemAvailableBytes, mem.SwapUsedBytes))
            {
                return WithScope(Fail($"关闭 Swap 存在 OOM 风险：MemAvailable ({mem.MemAvailableBytes / 1024 / 1024} MB) 必须大于 SwapUsed ({mem.SwapUsedBytes / 1024 / 1024} MB) × 1.2，已拒绝执行"), scope);
            }
            var res = await ExecuteHostCommandAsync($"swapoff {ShellQuote(path)}", 60, cancellationToken, scope);
            if (res.ExitCode != 0)
            {
                return WithScope(Fail("关闭 Swapfile 失败: " + FirstNonEmpty(res.ErrorOutput, res.StandardOutput)), scope);
            }
            await RemoveFstabEntryAsync(path, cancellationToken, scope);
            return WithScope(Ok($"Swapfile {path} 已关闭并移出 /etc/fstab"), scope);
        }

        if (action == "enable")
        {
            var res = await ExecuteHostCommandAsync($"swapon {ShellQuote(path)}", 30, cancellationToken, scope);
            if (res.ExitCode != 0)
            {
                return WithScope(Fail("启用 Swapfile 失败: " + FirstNonEmpty(res.ErrorOutput, res.StandardOutput)), scope);
            }
            await UpsertFstabEntryAsync(path, cancellationToken, scope);
            return WithScope(Ok($"Swapfile {path} 已启用并写入 /etc/fstab"), scope);
        }

        if (action == "resize")
        {
            var mem = await GetMemoryStateAsync(scope, cancellationToken);
            if (!CanDisableSwap(mem.MemAvailableBytes, mem.SwapUsedBytes))
            {
                return WithScope(Fail($"扩容 Swapfile 需要先关闭现有 Swap，但存在 OOM 风险：MemAvailable 必须大于 SwapUsed × 1.2，已拒绝执行"), scope);
            }
            var exists = await ExecuteHostCommandAsync($"test -f {ShellQuote(path)}", 3, cancellationToken, scope);
            if (exists.ExitCode != 0)
            {
                return WithScope(Fail($"Swapfile {path} 不存在，无法扩容"), scope);
            }
            var cmd = $"set -e; swapoff {ShellQuote(path)} 2>/dev/null || true; " +
                      $"fallocate -l {sizeMb}M {ShellQuote(path)} 2>/dev/null || dd if=/dev/zero of={ShellQuote(path)} bs=1M count={sizeMb} status=none; " +
                      $"chmod 600 {ShellQuote(path)}; mkswap {ShellQuote(path)}; swapon {ShellQuote(path)}";
            var res = await ExecuteHostCommandAsync(cmd, 180, cancellationToken, scope);
            if (res.ExitCode != 0)
            {
                return WithScope(Fail("扩容 Swapfile 失败: " + FirstNonEmpty(res.ErrorOutput, res.StandardOutput)), scope);
            }
            await UpsertFstabEntryAsync(path, cancellationToken, scope);
            return WithScope(Ok($"Swapfile {path} 已扩容至 {sizeMb} MB 并启用"), scope);
        }

        // create
        var existsCheck = await ExecuteHostCommandAsync($"test -e {ShellQuote(path)}", 3, cancellationToken, scope);
        if (existsCheck.ExitCode == 0)
        {
            return WithScope(Fail($"目标文件 {path} 已存在，请使用 resize 或 enable"), scope);
        }
        var createCmd = $"set -e; " +
                        $"fallocate -l {sizeMb}M {ShellQuote(path)} 2>/dev/null || dd if=/dev/zero of={ShellQuote(path)} bs=1M count={sizeMb} status=none; " +
                        $"chmod 600 {ShellQuote(path)}; mkswap {ShellQuote(path)}; swapon {ShellQuote(path)}";
        var createRes = await ExecuteHostCommandAsync(createCmd, 180, cancellationToken, scope);
        if (createRes.ExitCode != 0)
        {
            return WithScope(Fail("创建 Swapfile 失败: " + FirstNonEmpty(createRes.ErrorOutput, createRes.StandardOutput)), scope);
        }
        await UpsertFstabEntryAsync(path, cancellationToken, scope);
        return WithScope(Ok($"Swapfile {path} 已创建（{sizeMb} MB）并启用"), scope);
    }

    private async Task UpsertFstabEntryAsync(string path, CancellationToken cancellationToken, ServiceTargetScope scope = ServiceTargetScope.Host)
    {
        var existing = await TryReadHostTextAsync("/etc/fstab", cancellationToken, scope) ?? "";
        var lines = existing.Replace("\r\n", "\n").Split('\n').ToList();
        if (lines.Count > 0 && lines[^1].Length == 0) lines.RemoveAt(lines.Count - 1);
        lines.RemoveAll(l =>
        {
            var trimmed = l.Trim();
            return trimmed.Length > 0 && !trimmed.StartsWith('#') &&
                   trimmed.Split([' ', '\t'], StringSplitOptions.RemoveEmptyEntries).FirstOrDefault() == path;
        });
        lines.Add($"{path} none swap sw 0 0");
        await TryWriteHostTextAsync("/etc/fstab", string.Join('\n', lines) + "\n", cancellationToken, scope);
    }

    private async Task RemoveFstabEntryAsync(string path, CancellationToken cancellationToken, ServiceTargetScope scope = ServiceTargetScope.Host)
    {
        var existing = await TryReadHostTextAsync("/etc/fstab", cancellationToken, scope);
        if (existing == null) return;
        var lines = existing.Replace("\r\n", "\n").Split('\n').ToList();
        lines.RemoveAll(l =>
        {
            var trimmed = l.Trim();
            return trimmed.Length > 0 && !trimmed.StartsWith('#') &&
                   trimmed.Split([' ', '\t'], StringSplitOptions.RemoveEmptyEntries).FirstOrDefault() == path;
        });
        if (lines.Count > 0 && lines[^1].Length == 0) lines.RemoveAt(lines.Count - 1);
        await TryWriteHostTextAsync("/etc/fstab", string.Join('\n', lines) + "\n", cancellationToken, scope);
    }

    #region CPU 调频
    public async Task<CpuGovernorInfo> GetCpuGovernorAsync(ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default)
    {
        if (!OperatingSystem.IsLinux())
        {
            return new CpuGovernorInfo { Supported = false, Message = "当前系统不支持 CPU 调频（仅 Linux）", EffectiveScope = scope };
        }

        var cpuRoot = ResolveHostPath("/sys/devices/system/cpu", scope);
        if (!Directory.Exists(cpuRoot))
        {
            return new CpuGovernorInfo { Supported = false, Message = "未检测到 cpufreq 调频节点，当前环境不支持 CPU 调频", EffectiveScope = scope };
        }

        var cpuDirs = new List<(string Dir, int Index)>();
        try
        {
            foreach (var dir in Directory.EnumerateDirectories(cpuRoot, "cpu*"))
            {
                var name = Path.GetFileName(dir);
                if (!name.StartsWith("cpu", StringComparison.Ordinal)) continue;
                if (!int.TryParse(name[3..], out var idx)) continue;
                if (!Directory.Exists(Path.Combine(dir, "cpufreq"))) continue;
                cpuDirs.Add((dir, idx));
            }
        }
        catch
        {
        }

        if (cpuDirs.Count == 0)
        {
            return new CpuGovernorInfo { Supported = false, Message = "未检测到 cpufreq 调频节点，当前环境不支持 CPU 调频", EffectiveScope = scope };
        }

        var policies = new List<CpuPolicyState>();
        var available = new List<string>();
        foreach (var (dir, idx) in cpuDirs.OrderBy(x => x.Index))
        {
            var freqDir = Path.Combine(dir, "cpufreq");
            var governor = await ReadFileTrimmedAsync(Path.Combine(freqDir, "scaling_governor"), cancellationToken);
            var availText = await ReadFileTrimmedAsync(Path.Combine(freqDir, "scaling_available_governors"), cancellationToken);
            foreach (var g in availText.Split(' ', StringSplitOptions.RemoveEmptyEntries))
            {
                if (!available.Contains(g, StringComparer.OrdinalIgnoreCase)) available.Add(g);
            }
            policies.Add(new CpuPolicyState
            {
                Cpu = $"cpu{idx}",
                Governor = governor,
                MinFreqKhz = ParseNullableLong(await ReadFileTrimmedAsync(Path.Combine(freqDir, "scaling_min_freq"), cancellationToken)),
                MaxFreqKhz = ParseNullableLong(await ReadFileTrimmedAsync(Path.Combine(freqDir, "scaling_max_freq"), cancellationToken)),
                CurFreqKhz = ParseNullableLong(await ReadFileTrimmedAsync(Path.Combine(freqDir, "scaling_cur_freq"), cancellationToken))
            });
        }

        return new CpuGovernorInfo
        {
            Supported = true,
            Governor = policies.FirstOrDefault()?.Governor ?? "",
            AvailableGovernors = available,
            Policies = policies,
            Message = "",
            EffectiveScope = scope
        };
    }

    private static async Task<string> ReadFileTrimmedAsync(string path, CancellationToken cancellationToken)
    {
        try
        {
            if (!File.Exists(path)) return "";
            var text = await File.ReadAllTextAsync(path, cancellationToken);
            return text.Trim();
        }
        catch
        {
            return "";
        }
    }

    private static long? ParseNullableLong(string? value)
        => long.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed) ? parsed : null;

    private static bool IsSafeGovernorName(string? governor)
    {
        var value = governor ?? "";
        if (value.Length == 0 || value.Length > 32) return false;
        foreach (var ch in value)
        {
            if (!char.IsAsciiLetterOrDigit(ch) && ch != '_' && ch != '-') return false;
        }
        return true;
    }

    public async Task<ServiceActionResult> UpdateCpuGovernorAsync(CpuGovernorUpdateRequest request, ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default)
    {
        if (scope == ServiceTargetScope.Container)
        {
            return WithScope(Fail("CPU 调频策略写入仅宿主机支持，当前容器作用域不可执行"), scope);
        }
        var governor = (request?.Governor ?? "").Trim();
        if (!IsSafeGovernorName(governor))
        {
            return WithScope(Fail("调频策略名称不合法"), scope);
        }

        var info = await GetCpuGovernorAsync(scope, cancellationToken);
        if (!info.Supported)
        {
            return WithScope(Fail(string.IsNullOrWhiteSpace(info.Message) ? "当前环境不支持 CPU 调频" : info.Message), scope);
        }
        if (info.AvailableGovernors.Count > 0 &&
            !info.AvailableGovernors.Contains(governor, StringComparer.OrdinalIgnoreCase))
        {
            return WithScope(Fail($"不支持的 CPU 调频策略 [{governor}]，可选：{string.Join(", ", info.AvailableGovernors)}"), scope);
        }

        var cmd = $"for f in /sys/devices/system/cpu/cpu*/cpufreq/scaling_governor; do [ -w \"$f\" ] && printf '%s\\n' {ShellQuote(governor)} > \"$f\"; done";
        var res = await ExecuteHostCommandAsync(cmd, 10, cancellationToken, scope);
        if (res.ExitCode != 0)
        {
            return WithScope(Fail("设置 CPU 调频策略失败: " + FirstNonEmpty(res.ErrorOutput, res.StandardOutput)), scope);
        }

        var after = await GetCpuGovernorAsync(scope, cancellationToken);
        var applied = after.Policies.Count(p => string.Equals(p.Governor, governor, StringComparison.OrdinalIgnoreCase));
        if (applied == 0)
        {
            return WithScope(Fail("写入 CPU 调频策略失败（权限不足或调频策略被内核拒绝）"), scope);
        }
        return WithScope(Ok($"CPU 调频策略已设置为 {governor}（{applied}/{after.Policies.Count} 核心生效）"), scope);
    }
    #endregion
}
