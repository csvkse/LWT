using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using LinuxWebTool.Contracts.Features.Services.Contracts;
using LinuxWebTool.Contracts.Features.Shell.Contracts;
using LinuxWebTool.Infrastructure.Shared.Support;
using Microsoft.Extensions.Logging;

namespace LinuxWebTool.Infrastructure.Features.Services.Adapters.Host;

/// <summary>
/// 宿主机运维适配器（主机与内核、进程管理、内存/Swap/CPU、全局代理）。
/// 所有文件操作优先穿透宿主根（/proc/1/root），命令通过 ShellExecutor Host 目标执行。
/// </summary>
public sealed partial class HostOpsAdapter : IHostOpsAdapter
{
    private sealed record SysctlDefinition(string Key, string Description, long Min, long Max);

    private static readonly SysctlDefinition[] SysctlDefinitions =
    [
        new("net.core.somaxconn", "TCP 监听队列最大长度", 128, 65535),
        new("net.core.rmem_max", "Socket 接收缓冲区上限（字节）", 4096, 1073741824),
        new("net.core.wmem_max", "Socket 发送缓冲区上限（字节）", 4096, 1073741824),
        new("net.ipv4.ip_forward", "启用 IPv4 转发（0/1）", 0, 1),
        new("net.ipv4.tcp_syncookies", "启用 SYN Cookie 防护（0/1）", 0, 1),
        new("net.ipv4.tcp_tw_reuse", "允许复用 TIME_WAIT Socket（0/1）", 0, 1),
        new("net.ipv4.tcp_fin_timeout", "FIN_WAIT_2 超时（秒）", 1, 300),
        new("net.ipv4.tcp_keepalive_time", "TCP Keepalive 空闲时间（秒）", 60, 86400),
        new("net.ipv4.tcp_keepalive_intvl", "TCP Keepalive 探测间隔（秒）", 1, 300),
        new("net.ipv4.tcp_keepalive_probes", "TCP Keepalive 探测次数", 1, 50),
        new("net.ipv4.tcp_max_syn_backlog", "SYN 半连接队列长度", 128, 65535),
        new("net.ipv4.conf.all.rp_filter", "反向路径过滤模式", 0, 2),
        new("net.ipv4.conf.default.rp_filter", "默认网卡反向路径过滤模式", 0, 2),
        new("vm.swappiness", "Swap 使用倾向（0-100）", 0, 100),
        new("vm.overcommit_memory", "内存过量提交策略（0-2）", 0, 2),
        new("vm.max_map_count", "进程最大内存映射区域数", 65530, 1048576),
        new("vm.dirty_ratio", "脏页占内存上限百分比", 0, 100),
        new("vm.dirty_background_ratio", "后台回写脏页阈值百分比", 0, 100),
        new("fs.file-max", "系统级最大文件句柄数", 1024, 2147483647),
        new("fs.inotify.max_user_watches", "inotify 最大监视数", 8192, 10485760),
        new("fs.inotify.max_user_instances", "inotify 最大实例数", 128, 1048576),
        new("kernel.pid_max", "系统最大 PID 值", 32768, 4194304)
    ];

    private static readonly Dictionary<string, SysctlDefinition> SysctlWhitelist =
        SysctlDefinitions.ToDictionary(d => d.Key, StringComparer.Ordinal);

    private readonly IShellExecutor _shellExecutor;
    private readonly ILogger<HostOpsAdapter> _logger;
    private readonly string _dataDirectory;

    public HostOpsAdapter(
        IShellExecutor shellExecutor,
        ILogger<HostOpsAdapter> logger,
        string? dataDirectory = null)
    {
        _shellExecutor = shellExecutor;
        _logger = logger;
        _dataDirectory = string.IsNullOrWhiteSpace(dataDirectory)
            ? Path.Combine(AppContext.BaseDirectory, "data")
            : dataDirectory;
    }

    private static string ResolveHostPath(string virtualPath, ServiceTargetScope scope = ServiceTargetScope.Host)
    {
        if (scope == ServiceTargetScope.Host && OperatingSystem.IsLinux() && HostPathResolver.CanPierceHost())
        {
            return HostPathResolver.ResolvePhysicalPath(virtualPath);
        }
        return virtualPath;
    }

    private Task<ShellResult> ExecuteHostCommandAsync(
        string commandText,
        int timeoutSeconds = 10,
        CancellationToken cancellationToken = default,
        ServiceTargetScope scope = ServiceTargetScope.Host)
    {
        return _shellExecutor.ExecuteAsync(new ShellRequest
        {
            CommandText = commandText,
            Target = ServiceTargetScopeResolver.ToShellTarget(scope),
            TimeoutSeconds = timeoutSeconds
        }, cancellationToken);
    }

    private static Task<string?> TryReadHostTextAsync(
        string virtualPath,
        CancellationToken cancellationToken,
        ServiceTargetScope scope = ServiceTargetScope.Host)
    {
        if (!OperatingSystem.IsLinux()) return Task.FromResult<string?>(null);
        try
        {
            var path = ResolveHostPath(virtualPath, scope);
            if (!File.Exists(path)) return Task.FromResult<string?>(null);
            return ReadTextSafeAsync(path, cancellationToken);
        }
        catch
        {
            return Task.FromResult<string?>(null);
        }
    }

    private static async Task<string?> ReadTextSafeAsync(string physicalPath, CancellationToken cancellationToken)
    {
        try
        {
            return await File.ReadAllTextAsync(physicalPath, cancellationToken);
        }
        catch
        {
            return null;
        }
    }

    private async Task<bool> TryWriteHostTextAsync(
        string virtualPath,
        string content,
        CancellationToken cancellationToken,
        ServiceTargetScope scope = ServiceTargetScope.Host)
    {
        if (!OperatingSystem.IsLinux()) return false;
        try
        {
            var path = ResolveHostPath(virtualPath, scope);
            var dir = Path.GetDirectoryName(path);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            await File.WriteAllTextAsync(path, content, new UTF8Encoding(false), cancellationToken);
            TrySetMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite);
            return true;
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Failed to write host file {VirtualPath}", virtualPath);
            return false;
        }
    }

    private static void TrySetMode(string physicalPath, UnixFileMode mode)
    {
        if (!OperatingSystem.IsLinux()) return;
        try
        {
            File.SetUnixFileMode(physicalPath, mode);
        }
        catch
        {
        }
    }

    private static string ShellQuote(string value) => "'" + value.Replace("'", "'\\''") + "'";

    private static ServiceActionResult Fail(string message) => new() { Success = false, Message = message };
    private static ServiceActionResult Ok(string message, string? output = null) => new() { Success = true, Message = message, Output = output };
    private static ServiceActionResult WithScope(ServiceActionResult result, ServiceTargetScope scope) => result with { EffectiveScope = scope };

    #region 主机与内核
    public async Task<HostOpsInfo> GetHostInfoAsync(ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default)
    {
        if (!OperatingSystem.IsLinux())
        {
            return new HostOpsInfo
            {
                Hostname = Environment.MachineName,
                StaticHostname = Environment.MachineName,
                OperatingSystem = RuntimeInformation.OSDescription,
                KernelVersion = Environment.OSVersion.VersionString,
                Architecture = RuntimeInformation.OSArchitecture.ToString(),
                Timezone = TimeZoneInfo.Local.Id,
                SystemTime = DateTimeOffset.UtcNow,
                IsSupported = false,
                EffectiveScope = scope
            };
        }

        var osRelease = await TryReadHostTextAsync("/etc/os-release", cancellationToken, scope) ?? "";
        var osName = ParseOsReleaseValue(osRelease, "PRETTY_NAME") ?? ParseOsReleaseValue(osRelease, "NAME") ?? "Linux";
        var kernel = (await TryReadHostTextAsync("/proc/sys/kernel/osrelease", cancellationToken, scope))?.Trim() ?? "";
        var staticHostname = (await TryReadHostTextAsync("/etc/hostname", cancellationToken, scope))?.Trim() ?? Environment.MachineName;
        var timezone = (await TryReadHostTextAsync("/etc/timezone", cancellationToken, scope))?.Trim();
        if (string.IsNullOrWhiteSpace(timezone))
        {
            var tzRes = await ExecuteHostCommandAsync("timedatectl show -p Timezone --value 2>/dev/null", 3, cancellationToken, scope);
            timezone = tzRes.StandardOutput.Trim();
        }
        if (string.IsNullOrWhiteSpace(timezone))
        {
            var link = await ExecuteHostCommandAsync("readlink -f /etc/localtime 2>/dev/null | sed 's#.*/zoneinfo/##'", 3, cancellationToken, scope);
            timezone = link.StandardOutput.Trim();
        }

        var hostnamectl = await ExecuteHostCommandAsync("command -v hostnamectl >/dev/null 2>&1", 3, cancellationToken, scope);
        var timedatectl = await ExecuteHostCommandAsync("command -v timedatectl >/dev/null 2>&1", 3, cancellationToken, scope);
        var hasHostnamectl = hostnamectl.ExitCode == 0;
        var hasTimedatectl = timedatectl.ExitCode == 0;

        var ntpEnabled = false;
        var ntpSynced = false;
        if (hasTimedatectl)
        {
            var ntp = await ExecuteHostCommandAsync("timedatectl show -p NTP --value 2>/dev/null", 3, cancellationToken, scope);
            var sync = await ExecuteHostCommandAsync("timedatectl show -p NTPSynchronized --value 2>/dev/null", 3, cancellationToken, scope);
            ntpEnabled = string.Equals(ntp.StandardOutput.Trim(), "yes", StringComparison.OrdinalIgnoreCase);
            ntpSynced = string.Equals(sync.StandardOutput.Trim(), "yes", StringComparison.OrdinalIgnoreCase);
        }

        var runtimeHostname = Environment.MachineName;
        if (scope == ServiceTargetScope.Host)
        {
            var hnRes = await ExecuteHostCommandAsync("hostname 2>/dev/null", 3, cancellationToken, scope);
            var resolved = hnRes.StandardOutput.Trim();
            runtimeHostname = !string.IsNullOrWhiteSpace(resolved) ? resolved : staticHostname;
        }
        else if (!string.IsNullOrWhiteSpace(staticHostname))
        {
            runtimeHostname = staticHostname;
        }

        return new HostOpsInfo
        {
            Hostname = runtimeHostname,
            StaticHostname = staticHostname,
            OperatingSystem = osName,
            KernelVersion = kernel,
            Architecture = RuntimeInformation.OSArchitecture.ToString(),
            Timezone = timezone ?? "",
            SystemTime = DateTimeOffset.UtcNow,
            NtpEnabled = ntpEnabled,
            NtpSynchronized = ntpSynced,
            HasHostnamectl = hasHostnamectl,
            HasTimedatectl = hasTimedatectl,
            IsSupported = true,
            EffectiveScope = scope
        };
    }

    private static string? ParseOsReleaseValue(string content, string key)
    {
        foreach (var line in content.Split('\n'))
        {
            var trimmed = line.Trim();
            if (!trimmed.StartsWith(key + "=", StringComparison.Ordinal)) continue;
            var value = trimmed[(key.Length + 1)..].Trim().Trim('"');
            if (value.Length > 0) return value;
        }
        return null;
    }

    /// <summary>
    /// RFC 1123 主机名校验：总长 1~253，每个标签 1~63，仅字母数字与连字符，不能以连字符开头/结尾。
    /// </summary>
    public static bool IsValidHostname(string? hostname)
    {
        var value = hostname ?? "";
        if (value.Length == 0 || value.Length > 253) return false;
        foreach (var label in value.Split('.'))
        {
            if (label.Length == 0 || label.Length > 63) return false;
            if (!char.IsAsciiLetterOrDigit(label[0]) || !char.IsAsciiLetterOrDigit(label[^1])) return false;
            foreach (var ch in label)
            {
                if (!char.IsAsciiLetterOrDigit(ch) && ch != '-') return false;
            }
        }
        return true;
    }

    public async Task<ServiceActionResult> UpdateHostnameAsync(HostnameUpdateRequest request, ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default)
    {
        var hostname = (request?.Hostname ?? "").Trim();
        if (!IsValidHostname(hostname))
        {
            return WithScope(Fail("主机名不符合 RFC 1123 规范（仅允许字母、数字、连字符，标签长度 1~63，总长不超过 253）"), scope);
        }
        if (!OperatingSystem.IsLinux())
        {
            return WithScope(Fail("仅支持 Linux 宿主环境修改主机名"), scope);
        }

        var oldHostname = (await TryReadHostTextAsync("/etc/hostname", cancellationToken, scope))?.Trim() ?? "";
        var appliedByTool = false;
        if (scope == ServiceTargetScope.Host)
        {
            var hostnamectl = await ExecuteHostCommandAsync("command -v hostnamectl >/dev/null 2>&1", 3, cancellationToken, scope);
            if (hostnamectl.ExitCode == 0)
            {
                var setRes = await ExecuteHostCommandAsync($"hostnamectl set-hostname {ShellQuote(hostname)}", 8, cancellationToken, scope);
                if (setRes.ExitCode != 0)
                {
                    return WithScope(Fail("hostnamectl 修改主机名失败: " + FirstNonEmpty(setRes.ErrorOutput, setRes.StandardOutput)), scope);
                }
                appliedByTool = true;
            }
        }

        if (!appliedByTool)
        {
            var setHostRes = await ExecuteHostCommandAsync($"hostname {ShellQuote(hostname)}", 5, cancellationToken, scope);
            if (setHostRes.ExitCode == 0)
            {
                appliedByTool = true;
            }
            else if (scope == ServiceTargetScope.Container)
            {
                return WithScope(Fail("修改容器主机名失败（需要容器具备 CAP_SYS_ADMIN / 特权模式）: " + FirstNonEmpty(setHostRes.ErrorOutput, setHostRes.StandardOutput)), scope);
            }
        }

        var written = await TryWriteHostTextAsync("/etc/hostname", hostname + "\n", cancellationToken, scope);
        if (!appliedByTool && !written)
        {
            return WithScope(Fail("写入 /etc/hostname 失败，无法修改主机名"), scope);
        }

        var hostsUpdated = await UpdateHostsFileAsync(oldHostname, hostname, cancellationToken, scope);
        var scopeSuffix = scope == ServiceTargetScope.Container ? "，仅当前容器运行期内生效" : "";
        return WithScope(Ok(hostsUpdated
            ? $"主机名已更新为 {hostname}（已同步 /etc/hostname 与 /etc/hosts{scopeSuffix}）"
            : $"主机名已更新为 {hostname}（/etc/hosts 同步失败，请人工核对{scopeSuffix}）"), scope);
    }

    private async Task<bool> UpdateHostsFileAsync(string oldHostname, string newHostname, CancellationToken cancellationToken, ServiceTargetScope scope)
    {
        var content = await TryReadHostTextAsync("/etc/hosts", cancellationToken, scope);
        if (content == null) return false;
        try
        {
            var backup = await TryReadHostTextAsync("/etc/hosts", cancellationToken, scope);
            if (backup != null)
            {
                await TryWriteHostTextAsync("/etc/hosts.lwt.bak", backup, cancellationToken, scope);
            }
        }
        catch
        {
        }

        var lines = content.Replace("\r\n", "\n").Split('\n').ToList();
        var foundNew = false;
        if (oldHostname.Length > 0 && !string.Equals(oldHostname, newHostname, StringComparison.OrdinalIgnoreCase))
        {
            var pattern = new Regex($@"(?<![\w.-]){Regex.Escape(oldHostname)}(?![\w.-])");
            for (var i = 0; i < lines.Count; i++)
            {
                if (lines[i].TrimStart().StartsWith('#') || !pattern.IsMatch(lines[i])) continue;
                lines[i] = pattern.Replace(lines[i], newHostname);
            }
        }
        foreach (var line in lines)
        {
            if (line.TrimStart().StartsWith('#')) continue;
            var tokens = line.Split([' ', '\t'], StringSplitOptions.RemoveEmptyEntries);
            if (tokens.Length >= 2 && string.Equals(tokens[1], newHostname, StringComparison.OrdinalIgnoreCase))
            {
                foundNew = true;
                break;
            }
        }
        if (!foundNew)
        {
            var insertAt = lines.Count;
            while (insertAt > 0 && string.IsNullOrWhiteSpace(lines[insertAt - 1])) insertAt--;
            lines.Insert(insertAt, $"127.0.1.1 {newHostname}");
        }

        var updated = string.Join('\n', lines);
        if (!updated.EndsWith('\n')) updated += "\n";
        return await TryWriteHostTextAsync("/etc/hosts", updated, cancellationToken, scope);
    }

    /// <summary>
    /// 时区格式校验：禁止路径穿越、空白、控制字符与绝对路径。
    /// </summary>
    public static bool IsValidTimezone(string? timezone)
    {
        var value = (timezone ?? "").Trim();
        if (value.Length == 0 || value.Length > 128) return false;
        if (value.StartsWith('/') || value.Contains('\\') || value.Contains("..", StringComparison.Ordinal)) return false;
        foreach (var segment in value.Split('/'))
        {
            if (segment.Length == 0) return false;
            foreach (var ch in segment)
            {
                if (!char.IsAsciiLetterOrDigit(ch) && ch != '_' && ch != '-' && ch != '+' && ch != '.') return false;
            }
        }
        return true;
    }

    public async Task<ServiceActionResult> UpdateTimezoneAsync(TimezoneUpdateRequest request, ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default)
    {
        var timezone = (request?.Timezone ?? "").Trim();
        if (!IsValidTimezone(timezone))
        {
            return WithScope(Fail("时区格式不合法，请使用 IANA 时区名（如 Asia/Shanghai）"), scope);
        }
        if (!OperatingSystem.IsLinux())
        {
            return WithScope(Fail("仅支持 Linux 宿主环境修改时区"), scope);
        }

        var zoneInfoDir = ResolveHostPath("/usr/share/zoneinfo", scope);
        if (Directory.Exists(zoneInfoDir))
        {
            var zonePath = ResolveHostPath($"/usr/share/zoneinfo/{timezone}", scope);
            if (!File.Exists(zonePath))
            {
                return WithScope(Fail($"时区 [{timezone}] 不存在（未找到 /usr/share/zoneinfo/{timezone}）"), scope);
            }
        }

        var timedatectl = await ExecuteHostCommandAsync("command -v timedatectl >/dev/null 2>&1", 3, cancellationToken, scope);
        if (timedatectl.ExitCode == 0)
        {
            var res = await ExecuteHostCommandAsync($"timedatectl set-timezone {ShellQuote(timezone)}", 8, cancellationToken, scope);
            if (res.ExitCode != 0)
            {
                return WithScope(Fail("修改时区失败: " + FirstNonEmpty(res.ErrorOutput, res.StandardOutput)), scope);
            }
            return WithScope(Ok($"系统时区已设置为 {timezone}"), scope);
        }

        var cmd = $"ln -sf /usr/share/zoneinfo/{timezone} /etc/localtime && printf '%s\\n' {ShellQuote(timezone)} > /etc/timezone";
        var fallback = await ExecuteHostCommandAsync(cmd, 8, cancellationToken, scope);
        if (fallback.ExitCode != 0)
        {
            return WithScope(Fail("修改时区失败: " + FirstNonEmpty(fallback.ErrorOutput, fallback.StandardOutput)), scope);
        }
        return WithScope(Ok($"系统时区已设置为 {timezone}"), scope);
    }

    public async Task<SysctlConfig> GetSysctlAsync(ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default)
    {
        var allowed = SysctlDefinitions.Select(d => d.Key).ToList();
        if (scope == ServiceTargetScope.Container)
        {
            var containerEntries = new List<SysctlEntry>();
            if (OperatingSystem.IsLinux())
            {
                foreach (var def in SysctlDefinitions)
                {
                    var value = (await TryReadHostTextAsync($"/proc/sys/{def.Key.Replace('.', '/')}", cancellationToken, scope))?.Trim() ?? "";
                    containerEntries.Add(new SysctlEntry
                    {
                        Key = def.Key,
                        Value = value,
                        Description = def.Description,
                        Editable = false
                    });
                }
            }
            return new SysctlConfig
            {
                Entries = containerEntries,
                AllowedKeys = allowed,
                IsSupported = OperatingSystem.IsLinux(),
                ReadOnlyReason = "内核参数仅宿主机可修改",
                EffectiveScope = scope
            };
        }
        if (!OperatingSystem.IsLinux())
        {
            return new SysctlConfig { Entries = [], AllowedKeys = allowed, IsSupported = false, EffectiveScope = scope };
        }

        var entries = new List<SysctlEntry>();
        foreach (var def in SysctlDefinitions)
        {
            var value = (await TryReadHostTextAsync($"/proc/sys/{def.Key.Replace('.', '/')}", cancellationToken, scope))?.Trim() ?? "";
            entries.Add(new SysctlEntry
            {
                Key = def.Key,
                Value = value,
                Description = def.Description,
                Editable = value.Length > 0
            });
        }
        return new SysctlConfig { Entries = entries, AllowedKeys = allowed, IsSupported = true, EffectiveScope = scope };
    }

    /// <summary>
    /// 校验待写入 sysctl 键值对是否全部位于白名单且数值合法。
    /// </summary>
    public static bool TryValidateSysctlValues(
        IReadOnlyDictionary<string, string>? values,
        out Dictionary<string, string> normalized,
        out string error)
    {
        normalized = new Dictionary<string, string>(StringComparer.Ordinal);
        error = "";
        if (values == null || values.Count == 0)
        {
            error = "未提供需要修改的内核参数";
            return false;
        }
        foreach (var kv in values)
        {
            var key = (kv.Key ?? "").Trim();
            if (!SysctlWhitelist.TryGetValue(key, out var def))
            {
                error = $"内核参数 [{key}] 不在允许白名单内";
                return false;
            }
            var raw = (kv.Value ?? "").Trim();
            if (!long.TryParse(raw, out var number) || number < def.Min || number > def.Max)
            {
                error = $"内核参数 [{key}] 的值必须为 {def.Min} ~ {def.Max} 之间的整数";
                return false;
            }
            normalized[key] = number.ToString();
        }
        return true;
    }

    public async Task<ServiceActionResult> UpdateSysctlAsync(SysctlUpdateRequest request, ServiceTargetScope scope = ServiceTargetScope.Host, CancellationToken cancellationToken = default)
    {
        if (scope == ServiceTargetScope.Container)
        {
            return WithScope(Fail("内核参数仅宿主机可修改，当前容器作用域为只读"), scope);
        }
        if (!TryValidateSysctlValues(request?.Values, out var normalized, out var error))
        {
            return WithScope(Fail(error), scope);
        }
        if (!OperatingSystem.IsLinux())
        {
            return WithScope(Fail("仅支持 Linux 宿主环境修改 sysctl 参数"), scope);
        }

        foreach (var kv in normalized)
        {
            var res = await ExecuteHostCommandAsync($"sysctl -w {ShellQuote(kv.Key)}={ShellQuote(kv.Value)}", 6, cancellationToken, scope);
            if (res.ExitCode != 0)
            {
                return WithScope(Fail($"应用 kernel 参数 [{kv.Key}] 失败: " + FirstNonEmpty(res.ErrorOutput, res.StandardOutput)), scope);
            }
        }

        var persisted = await PersistSysctlAsync(normalized, cancellationToken, scope);
        return WithScope(Ok(persisted
            ? $"已应用 {normalized.Count} 项内核参数并持久化至 /etc/sysctl.d/99-lwt.conf"
            : $"已应用 {normalized.Count} 项内核参数（持久化文件写入失败，重启后可能失效）"), scope);
    }

    private async Task<bool> PersistSysctlAsync(Dictionary<string, string> values, CancellationToken cancellationToken, ServiceTargetScope scope = ServiceTargetScope.Host)
    {
        var existing = await TryReadHostTextAsync("/etc/sysctl.d/99-lwt.conf", cancellationToken, scope) ?? "";
        var lines = existing.Replace("\r\n", "\n").Split('\n').ToList();
        if (lines.Count > 0 && lines[^1].Length == 0) lines.RemoveAt(lines.Count - 1);

        foreach (var kv in values)
        {
            var prefixPattern = new Regex($@"^\s*{Regex.Escape(kv.Key)}\s*=");
            var replaced = false;
            for (var i = 0; i < lines.Count; i++)
            {
                if (prefixPattern.IsMatch(lines[i]))
                {
                    lines[i] = $"{kv.Key} = {kv.Value}";
                    replaced = true;
                }
            }
            if (!replaced) lines.Add($"{kv.Key} = {kv.Value}");
        }

        var content = string.Join('\n', lines) + "\n";
        return await TryWriteHostTextAsync("/etc/sysctl.d/99-lwt.conf", content, cancellationToken, scope);
    }

    private static string FirstNonEmpty(string? a, string? b)
    {
        if (!string.IsNullOrWhiteSpace(a)) return a.Trim();
        if (!string.IsNullOrWhiteSpace(b)) return b.Trim();
        return "未知错误";
    }
    #endregion
}
