using System.Globalization;
using System.Net;
using System.Text.Json;
using LinuxWebTool.Contracts.Features.Services.Contracts;

namespace LinuxWebTool.Infrastructure.Features.Services.Adapters.Host;

/// <summary>
/// 网络网卡管理与 60 秒失联自愈（Dead Man's Switch）适配器。
/// 基于 ip -j 拓扑解析与 netplan / NetworkManager / systemd-networkd 协议栈生成配置快照，
/// 变更前在宿主机侧拉起独立后台看门狗定时回滚，确认保留后写入 committed 标记并持久化。
/// </summary>
public sealed class NetworkOpsAdapter : INetworkOpsAdapter
{
    public const int RollbackSeconds = 60;
    public const string DefaultBackupRoot = "/var/lib/lwt/network-backups";

    private readonly IShellExecutor _shellExecutor;
    private readonly INetworkSafeModeService _safeMode;
    private readonly ILogger<NetworkOpsAdapter> _logger;
    private readonly TimeProvider _timeProvider;
    private readonly string _backupRoot;

    public NetworkOpsAdapter(
        IShellExecutor shellExecutor,
        INetworkSafeModeService safeMode,
        ILogger<NetworkOpsAdapter> logger,
        TimeProvider? timeProvider = null,
        string? backupRoot = null)
    {
        _shellExecutor = shellExecutor;
        _safeMode = safeMode;
        _logger = logger;
        _timeProvider = timeProvider ?? TimeProvider.System;
        _backupRoot = string.IsNullOrWhiteSpace(backupRoot) ? DefaultBackupRoot : backupRoot;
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

    private static string ShellQuote(string value) => "'" + value.Replace("'", "'\\''") + "'";

    private static ServiceActionResult Fail(string message) => new() { Success = false, Message = message };

    public static bool IsSafeInterfaceName(string? name)
    {
        var value = (name ?? "").Trim();
        if (value.Length == 0 || value.Length > 15) return false;
        if (value.Contains('/') || value.Contains("..", StringComparison.Ordinal) || value.Contains(' ')) return false;
        if (!char.IsAsciiLetterOrDigit(value[0])) return false;
        foreach (var ch in value)
        {
            if (!char.IsAsciiLetterOrDigit(ch) && ch != '_' && ch != '-' && ch != '.') return false;
        }
        return true;
    }

    public static bool IsLoopbackInterfaceName(string? name)
    {
        var value = (name ?? "").Trim();
        return string.Equals(value, "lo", StringComparison.Ordinal) ||
               value.StartsWith("lo:", StringComparison.Ordinal);
    }

    public static bool IsValidIpv4Cidr(string? value)
    {
        var raw = (value ?? "").Trim();
        var slash = raw.IndexOf('/');
        if (slash <= 0 || slash == raw.Length - 1) return false;
        if (!IPAddress.TryParse(raw[..slash], out var ip) || ip.AddressFamily != System.Net.Sockets.AddressFamily.InterNetwork)
        {
            return false;
        }
        return int.TryParse(raw[(slash + 1)..], NumberStyles.Integer, CultureInfo.InvariantCulture, out var prefix) &&
               prefix is >= 0 and <= 32;
    }

    public static bool IsValidIpv4Address(string? value)
    {
        var raw = (value ?? "").Trim();
        return IPAddress.TryParse(raw, out var ip) &&
               ip.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork;
    }

    public static bool IsValidDnsAddress(string? value)
    {
        var raw = (value ?? "").Trim();
        return IPAddress.TryParse(raw, out _);
    }

    /// <summary>
    /// 解析 `ip -j addr` 输出为网卡列表（不包含路由信息）。
    /// </summary>
    public static IReadOnlyList<NetworkInterfaceInfo> ParseIpAddrJson(string? json)
    {
        var raw = (json ?? "").Trim();
        if (raw.Length == 0) return [];
        using var doc = JsonDocument.Parse(raw);
        if (doc.RootElement.ValueKind != JsonValueKind.Array) return [];

        var list = new List<NetworkInterfaceInfo>();
        foreach (var el in doc.RootElement.EnumerateArray())
        {
            if (el.ValueKind != JsonValueKind.Object) continue;
            var ifname = GetString(el, "ifname");
            if (ifname.Length == 0) continue;
            var flags = new List<string>();
            if (el.TryGetProperty("flags", out var flagsEl) && flagsEl.ValueKind == JsonValueKind.Array)
            {
                foreach (var f in flagsEl.EnumerateArray())
                {
                    if (f.ValueKind == JsonValueKind.String)
                    {
                        var s = f.GetString() ?? "";
                        if (s.Length > 0) flags.Add(s);
                    }
                }
            }
            var operstate = GetString(el, "operstate");
            var isLoopback = flags.Any(f => string.Equals(f, "LOOPBACK", StringComparison.OrdinalIgnoreCase)) ||
                             IsLoopbackInterfaceName(ifname);
            var isUp = string.Equals(operstate, "UP", StringComparison.OrdinalIgnoreCase) ||
                       string.Equals(operstate, "UNKNOWN", StringComparison.OrdinalIgnoreCase) && flags.Any(f => string.Equals(f, "UP", StringComparison.OrdinalIgnoreCase)) ||
                       flags.Any(f => string.Equals(f, "UP", StringComparison.OrdinalIgnoreCase)) && !string.Equals(operstate, "DOWN", StringComparison.OrdinalIgnoreCase);
            if (flags.Any(f => string.Equals(f, "UP", StringComparison.OrdinalIgnoreCase)) && !isLoopback)
            {
                isUp = true;
            }

            var ipv4 = new List<string>();
            var ipv6 = new List<string>();
            if (el.TryGetProperty("addr_info", out var addrEl) && addrEl.ValueKind == JsonValueKind.Array)
            {
                foreach (var a in addrEl.EnumerateArray())
                {
                    if (a.ValueKind != JsonValueKind.Object) continue;
                    var family = GetString(a, "family");
                    var local = GetString(a, "local");
                    var prefix = GetInt(a, "prefixlen", family == "inet" ? 24 : 64);
                    if (local.Length == 0) continue;
                    if (family == "inet") ipv4.Add($"{local}/{prefix}");
                    else if (family == "inet6") ipv6.Add($"{local}/{prefix}");
                }
            }

            list.Add(new NetworkInterfaceInfo
            {
                Name = ifname,
                State = operstate.Length > 0 ? operstate.ToUpperInvariant() : (isUp ? "UP" : "DOWN"),
                IsUp = isUp,
                IsLoopback = isLoopback,
                MacAddress = GetString(el, "address"),
                Mtu = GetInt(el, "mtu", 1500),
                Ipv4Addresses = ipv4,
                Ipv6Addresses = ipv6
            });
        }
        return list;
    }

    /// <summary>
    /// 解析 `ip -j route` 输出中的默认路由（dst=default / 0.0.0.0/0 / ::/0）。
    /// </summary>
    public static IReadOnlyList<(string Interface, string Gateway)> ParseDefaultRoutes(string? json)
    {
        var raw = (json ?? "").Trim();
        if (raw.Length == 0) return [];
        using var doc = JsonDocument.Parse(raw);
        if (doc.RootElement.ValueKind != JsonValueKind.Array) return [];
        var routes = new List<(string Interface, string Gateway)>();
        foreach (var el in doc.RootElement.EnumerateArray())
        {
            if (el.ValueKind != JsonValueKind.Object) continue;
            var dst = GetString(el, "dst");
            var isDefault = dst.Length == 0 ||
                            string.Equals(dst, "default", StringComparison.OrdinalIgnoreCase) ||
                            string.Equals(dst, "0.0.0.0/0", StringComparison.Ordinal) ||
                            string.Equals(dst, "::/0", StringComparison.Ordinal);
            if (!isDefault) continue;
            var dev = GetString(el, "dev");
            var gw = GetString(el, "gateway");
            if (dev.Length == 0) continue;
            routes.Add((dev, gw));
        }
        return routes;
    }

    public static NetworkTopologyResponse MergeTopology(
        IReadOnlyList<NetworkInterfaceInfo> interfaces,
        IReadOnlyList<(string Interface, string Gateway)> routes,
        string protocolStack)
    {
        var defaultByDev = new Dictionary<string, string>(StringComparer.Ordinal);
        var gateways = new List<string>();
        foreach (var (iface, gw) in routes)
        {
            if (!defaultByDev.ContainsKey(iface)) defaultByDev[iface] = gw;
            if (gw.Length > 0 && !gateways.Contains(gw, StringComparer.Ordinal)) gateways.Add(gw);
        }
        var probeIface = routes.Count > 0
            ? routes[0].Interface
            : interfaces.FirstOrDefault(i => !i.IsLoopback && i.IsUp)?.Name ?? "";

        var merged = interfaces.Select(i =>
        {
            var hasRoute = defaultByDev.ContainsKey(i.Name);
            return i with
            {
                DefaultGateway = defaultByDev.GetValueOrDefault(i.Name, ""),
                HasDefaultRoute = hasRoute,
                IsProbeInterface = i.Name == probeIface && (!i.IsLoopback)
            };
        }).ToList();

        return new NetworkTopologyResponse
        {
            Interfaces = merged,
            DefaultGateways = gateways,
            ProtocolStack = protocolStack,
            IsSupported = true
        };
    }

    /// <summary>
    /// 校验网络变更请求参数并规范化动作。disabling 默认路由/探测网卡与 loopback 一律拒绝。
    /// </summary>
    public static bool TryValidateApplyRequest(
        NetworkApplyRequest? request,
        IReadOnlyList<NetworkInterfaceInfo>? interfaces,
        out string action,
        out string error)
    {
        action = "";
        error = "";
        if (request == null)
        {
            error = "请求体不能为空";
            return false;
        }
        var iface = (request.Interface ?? "").Trim();
        if (!IsSafeInterfaceName(iface))
        {
            error = "网卡名不合法（仅允许字母数字与 _ - .，长度不超过 15）";
            return false;
        }
        var rawAction = (request.Action ?? "").Trim().ToLowerInvariant();
        action = rawAction switch
        {
            "static" or "apply" => "static",
            "dhcp" => "dhcp",
            "disable" or "down" => "disable",
            "enable" or "up" => "enable",
            _ => ""
        };
        if (action.Length == 0)
        {
            error = "不支持的网络动作，仅支持 static / dhcp / disable / enable";
            return false;
        }

        if (IsLoopbackInterfaceName(iface) ||
            (interfaces != null && interfaces.Any(i => i.Name == iface && i.IsLoopback)))
        {
            if (action is "disable" or "static" or "dhcp")
            {
                error = "禁止对回环接口 lo 执行关停或地址变更";
                return false;
            }
        }

        if (action == "disable" && interfaces != null)
        {
            var target = interfaces.FirstOrDefault(i => i.Name == iface);
            if (target is not null && (target.IsProbeInterface || target.HasDefaultRoute))
            {
                error = $"禁止关停当前默认路由/探测网卡 [{iface}]，否则将导致管理连接立即失联";
                return false;
            }
        }

        if (action == "static")
        {
            if (!IsValidIpv4Cidr(request.Ipv4Address))
            {
                error = "静态 IP 必须为合法 IPv4 CIDR（如 192.168.1.20/24）";
                return false;
            }
            if (!string.IsNullOrWhiteSpace(request.Gateway) && !IsValidIpv4Address(request.Gateway))
            {
                error = "网关地址必须为合法 IPv4";
                return false;
            }
            if (request.DnsServers != null)
            {
                foreach (var dns in request.DnsServers)
                {
                    if (!IsValidDnsAddress(dns))
                    {
                        error = $"DNS 地址 [{dns}] 不合法";
                        return false;
                    }
                }
            }
        }
        return true;
    }

    public async Task<NetworkTopologyResponse> GetTopologyAsync(CancellationToken cancellationToken = default, ServiceTargetScope scope = ServiceTargetScope.Host)
    {
        if (!OperatingSystem.IsLinux())
        {
            return new NetworkTopologyResponse { IsSupported = false, Message = "仅支持 Linux 环境读取网卡拓扑" };
        }
        var addrRes = await ExecuteHostCommandAsync("ip -j addr", 5, cancellationToken, scope);
        if (addrRes.ExitCode != 0 || string.IsNullOrWhiteSpace(addrRes.StandardOutput))
        {
            return new NetworkTopologyResponse { IsSupported = false, Message = "读取网卡信息失败（ip -j addr 无输出）" };
        }
        var routeRes = await ExecuteHostCommandAsync("ip -j route", 5, cancellationToken, scope);
        try
        {
            var interfaces = ParseIpAddrJson(addrRes.StandardOutput);
            var routes = routeRes.ExitCode == 0 ? ParseDefaultRoutes(routeRes.StandardOutput) : [];
            var stack = scope == ServiceTargetScope.Container
                ? "container"
                : await DetectProtocolStackAsync(cancellationToken);
            return MergeTopology(interfaces, routes, stack);
        }
        catch (JsonException ex)
        {
            _logger.LogWarning(ex, "Failed to parse ip -j output");
            return new NetworkTopologyResponse { IsSupported = false, Message = "解析 ip -j 输出失败" };
        }
    }

    public async Task<string> DetectProtocolStackAsync(CancellationToken cancellationToken = default)
    {
        if (!OperatingSystem.IsLinux()) return "unknown";

        var netplan = await ExecuteHostCommandAsync(
            "command -v netplan >/dev/null 2>&1 && ls /etc/netplan/*.yaml >/dev/null 2>&1", 4, cancellationToken);
        if (netplan.ExitCode == 0) return "netplan";

        var nm = await ExecuteHostCommandAsync(
            "command -v nmcli >/dev/null 2>&1 && nmcli general status >/dev/null 2>&1", 4, cancellationToken);
        if (nm.ExitCode == 0) return "networkmanager";

        var networkd = await ExecuteHostCommandAsync(
            "systemctl is-active systemd-networkd >/dev/null 2>&1 || [ -d /etc/systemd/network ]", 4, cancellationToken);
        if (networkd.ExitCode == 0) return "systemd-networkd";

        return "unknown";
    }

    public async Task<NetworkApplyResponse> ApplyAsync(NetworkApplyRequest request, string userId, CancellationToken cancellationToken = default)
    {
        if (!OperatingSystem.IsLinux())
        {
            return new NetworkApplyResponse { Success = false, Message = "仅支持 Linux 宿主环境应用网络配置" };
        }

        var topology = await GetTopologyAsync(cancellationToken);
        if (!TryValidateApplyRequest(request, topology.Interfaces, out var action, out var error))
        {
            return new NetworkApplyResponse { Success = false, Message = error };
        }
        var iface = request.Interface.Trim();

        var stack = topology.ProtocolStack;
        if (stack == "unknown")
        {
            return new NetworkApplyResponse
            {
                Success = false,
                Interface = iface,
                Action = action,
                Message = "未探测到受支持的网络协议栈（netplan / NetworkManager / systemd-networkd）"
            };
        }

        var begin = _safeMode.TryBegin(iface, action, stack, "", userId, RollbackSeconds);
        if (!begin.Success || begin.Transaction == null)
        {
            return new NetworkApplyResponse
            {
                Success = false,
                Interface = iface,
                Action = action,
                ProtocolStack = stack,
                Message = begin.Message
            };
        }
        var tx = begin.Transaction;
        var backupPath = $"{_backupRoot}/{tx.TransactionId}";
        tx = tx with { BackupPath = backupPath };

        // Begin 已返回 transaction，补写 BackupPath（通过 Revert 清理重新登记不可行，故在 Begin 后单独保留本地映射）
        _backupPaths[tx.TransactionId] = backupPath;

        // 1. 快照当前网络配置
        var backupCmd = BuildBackupCommand(backupPath);
        var backupRes = await ExecuteHostCommandAsync(backupCmd, 15, cancellationToken);
        if (backupRes.ExitCode != 0)
        {
            _safeMode.TryRevert(tx.TransactionId, "备份失败回滚事务");
            _backupPaths.TryRemove(tx.TransactionId, out _);
            return new NetworkApplyResponse
            {
                Success = false,
                TransactionId = tx.TransactionId,
                Interface = iface,
                Action = action,
                ProtocolStack = stack,
                Message = "网络配置快照备份失败，已取消变更: " + FirstLine(backupRes.ErrorOutput, backupRes.StandardOutput)
            };
        }

        // 2. 启动宿主机侧独立 60 秒看门狗（不依赖 LWT 进程存活）
        var restoreCmd = BuildRestoreCommand(stack, iface, backupPath);
        var watchdogCmd = BuildWatchdogCommand(backupPath, restoreCmd, RollbackSeconds);
        var watchdogRes = await ExecuteHostCommandAsync(watchdogCmd, 8, cancellationToken);
        if (watchdogRes.ExitCode != 0)
        {
            _safeMode.TryRevert(tx.TransactionId, "看门狗启动失败回滚事务");
            _backupPaths.TryRemove(tx.TransactionId, out _);
            return new NetworkApplyResponse
            {
                Success = false,
                TransactionId = tx.TransactionId,
                Interface = iface,
                Action = action,
                ProtocolStack = stack,
                Message = "60 秒失联自愈看门狗启动失败，已取消网络变更: " + FirstLine(watchdogRes.ErrorOutput, watchdogRes.StandardOutput)
            };
        }

        // 3. 生成并应用新配置
        var applyCmd = BuildApplyCommand(stack, iface, action, request);
        var applyRes = await ExecuteHostCommandAsync(applyCmd, 25, cancellationToken);
        if (applyRes.ExitCode != 0)
        {
            await ExecuteHostCommandAsync(
                $"touch {ShellQuote(backupPath + "/confirmed")} 2>/dev/null; {restoreCmd}", 25, cancellationToken);
            _safeMode.TryRevert(tx.TransactionId, "应用失败自动回滚");
            _backupPaths.TryRemove(tx.TransactionId, out _);
            return new NetworkApplyResponse
            {
                Success = false,
                TransactionId = tx.TransactionId,
                Interface = iface,
                Action = action,
                ProtocolStack = stack,
                Message = "应用网络配置失败，已回滚旧配置: " + FirstLine(applyRes.ErrorOutput, applyRes.StandardOutput)
            };
        }

        // 4. 进程内计时器：作为宿主看门狗的二次保险与内存状态推进
        ScheduleLocalSweep(tx.TransactionId, tx.RevertAtUtc, restoreCmd);

        return new NetworkApplyResponse
        {
            Success = true,
            Message = $"网络配置已应用，请在 {RollbackSeconds} 秒内确认保留，否则将自动回滚旧配置",
            TransactionId = tx.TransactionId,
            Interface = iface,
            Action = action,
            ProtocolStack = stack,
            RevertAtUtc = tx.RevertAtUtc,
            RollbackSeconds = RollbackSeconds,
            BackupPath = backupPath
        };
    }

    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, string> _backupPaths = new(StringComparer.Ordinal);

    private void ScheduleLocalSweep(string transactionId, DateTimeOffset revertAtUtc, string restoreCmd)
    {
        _ = Task.Run(async () =>
        {
            try
            {
                var delay = revertAtUtc - _timeProvider.GetUtcNow();
                if (delay > TimeSpan.Zero)
                {
                    await Task.Delay(delay, _timeProvider);
                }
                var expired = _safeMode.SweepExpired();
                if (expired.Any(t => t.TransactionId == transactionId))
                {
                    var backup = _backupPaths.TryGetValue(transactionId, out var b) ? b : "";
                    if (backup.Length > 0)
                    {
                        await ExecuteHostCommandAsync($"touch {ShellQuote(backup + "/confirmed")} 2>/dev/null; {restoreCmd}", 25);
                    }
                }
            }
            catch (Exception ex)
            {
                _logger.LogDebug(ex, "Local network rollback sweep failed for {TransactionId}", transactionId);
            }
        });
    }

    private static string BuildBackupCommand(string backupPath)
    {
        var b = ShellQuote(backupPath);
        return $"set -e; mkdir -p {b}; " +
               $"if [ -d /etc/netplan ]; then rm -rf {b}/netplan && cp -a /etc/netplan {b}/netplan; fi; " +
               $"if [ -d /etc/systemd/network ]; then rm -rf {b}/systemd-network && cp -a /etc/systemd/network {b}/systemd-network; fi; " +
               $"if [ -d /etc/NetworkManager/system-connections ]; then rm -rf {b}/nm && cp -a /etc/NetworkManager/system-connections {b}/nm; fi; " +
               $"ip -j addr > {b}/ip-addr.json 2>/dev/null || true; " +
               $"ip -j route > {b}/ip-route.json 2>/dev/null || true";
    }

    private static string BuildRestoreCommand(string stack, string iface, string backupPath)
    {
        var b = ShellQuote(backupPath);
        var qIface = ShellQuote(iface);
        return stack switch
        {
            "netplan" =>
                $"if [ -d {b}/netplan ]; then rm -rf /etc/netplan && cp -a {b}/netplan /etc/netplan; fi; " +
                $"ip link set dev {qIface} up 2>/dev/null || true; netplan apply",
            "networkmanager" =>
                $"if [ -d {b}/nm ]; then rm -rf /etc/NetworkManager/system-connections && cp -a {b}/nm /etc/NetworkManager/system-connections; fi; " +
                $"nmcli connection reload >/dev/null 2>&1 || true; " +
                $"nmcli device connect {qIface} >/dev/null 2>&1 || nmcli device reapply {qIface} >/dev/null 2>&1 || true",
            "systemd-networkd" =>
                $"if [ -d {b}/systemd-network ]; then rm -rf /etc/systemd/network && cp -a {b}/systemd-network /etc/systemd/network; fi; " +
                $"ip link set dev {qIface} up 2>/dev/null || true; networkctl reload >/dev/null 2>&1 || true; " +
                $"networkctl reconfigure {qIface} >/dev/null 2>&1 || true",
            _ => "true"
        };
    }

    private static string BuildWatchdogCommand(string backupPath, string restoreCmd, int seconds)
    {
        var marker = ShellQuote(backupPath + "/confirmed");
        var script = $"sleep {seconds}; if [ ! -f {marker} ]; then {restoreCmd}; fi";
        return $"setsid sh -c {ShellQuote(script)} >/dev/null 2>&1 < /dev/null & echo $!";
    }

    private static string BuildApplyCommand(string stack, string iface, string action, NetworkApplyRequest request)
    {
        var qIface = ShellQuote(iface);
        return stack switch
        {
            "netplan" => BuildNetplanApply(iface, action, request),
            "networkmanager" => BuildNetworkManagerApply(iface, action, request),
            "systemd-networkd" => BuildNetworkdApply(iface, action, request),
            _ => "false"
        };
    }

    private static string BuildNetplanApply(string iface, string action, NetworkApplyRequest request)
    {
        var file = $"/etc/netplan/99-lwt-{iface}.yaml";
        var yaml = new System.Text.StringBuilder();
        yaml.AppendLine("network:");
        yaml.AppendLine("  version: 2");
        yaml.AppendLine("  ethernets:");
        yaml.AppendLine($"    {iface}:");
        if (action == "static")
        {
            yaml.AppendLine("      dhcp4: false");
            yaml.AppendLine("      dhcp6: false");
            yaml.AppendLine($"      addresses: [{request.Ipv4Address!.Trim()}]");
            if (!string.IsNullOrWhiteSpace(request.Gateway))
            {
                yaml.AppendLine("      routes:");
                yaml.AppendLine("        - to: default");
                yaml.AppendLine($"          via: {request.Gateway.Trim()}");
            }
            var dns = request.DnsServers?.Where(d => !string.IsNullOrWhiteSpace(d)).Select(d => d.Trim()).ToList() ?? [];
            if (dns.Count > 0)
            {
                yaml.AppendLine("      nameservers:");
                yaml.AppendLine($"        addresses: [{string.Join(", ", dns)}]");
            }
        }
        else if (action == "dhcp")
        {
            yaml.AppendLine("      dhcp4: true");
            yaml.AppendLine("      dhcp6: false");
        }
        else
        {
            yaml.AppendLine("      dhcp4: false");
            yaml.AppendLine("      dhcp6: false");
            yaml.AppendLine("      accept-ra: false");
        }
        var down = action == "disable" ? $"ip link set dev {ShellQuote(iface)} down; " : "";
        var up = action == "enable" ? $"ip link set dev {ShellQuote(iface)} up; " : "";
        return $"set -e; cat > {ShellQuote(file)} <<'LWT_EOF'\n{yaml}LWT_EOF\nchmod 600 {ShellQuote(file)}; netplan apply; {down}{up}true";
    }

    private static string BuildNetworkManagerApply(string iface, string action, NetworkApplyRequest request)
    {
        var qIface = ShellQuote(iface);
        var con = $"lwt-{iface}";
        var qCon = ShellQuote(con);
        if (action == "disable")
        {
            return $"nmcli device disconnect {qIface} || true";
        }
        if (action == "enable")
        {
            return $"nmcli device connect {qIface}";
        }
        var ensure = $"nmcli connection show {qCon} >/dev/null 2>&1 || nmcli connection add type ethernet ifname {qIface} con-name {qCon} autoconnect yes; ";
        if (action == "static")
        {
            var dns = request.DnsServers?.Where(d => !string.IsNullOrWhiteSpace(d)).Select(d => d.Trim()).ToArray() ?? [];
            var gw = string.IsNullOrWhiteSpace(request.Gateway) ? "" : $" ipv4.gateway {ShellQuote(request.Gateway.Trim())}";
            var dnsArg = dns.Length > 0 ? $" ipv4.dns {ShellQuote(string.Join(',', dns))}" : " ipv4.dns ''";
            return $"set -e; {ensure}nmcli connection modify {qCon} ipv4.method manual ipv4.addresses {ShellQuote(request.Ipv4Address!.Trim())}{gw}{dnsArg}; nmcli connection up {qCon}";
        }
        return $"set -e; {ensure}nmcli connection modify {qCon} ipv4.method auto; nmcli connection up {qCon}";
    }

    private static string BuildNetworkdApply(string iface, string action, NetworkApplyRequest request)
    {
        var file = $"/etc/systemd/network/99-lwt-{iface}.network";
        var content = new System.Text.StringBuilder();
        content.AppendLine("[Match]");
        content.AppendLine($"Name={iface}");
        content.AppendLine();
        content.AppendLine("[Network]");
        if (action == "static")
        {
            content.AppendLine("DHCP=no");
            content.AppendLine($"Address={request.Ipv4Address!.Trim()}");
            if (!string.IsNullOrWhiteSpace(request.Gateway))
            {
                content.AppendLine($"Gateway={request.Gateway.Trim()}");
            }
            foreach (var dns in request.DnsServers ?? [])
            {
                if (!string.IsNullOrWhiteSpace(dns)) content.AppendLine($"DNS={dns.Trim()}");
            }
        }
        else if (action == "dhcp")
        {
            content.AppendLine("DHCP=ipv4");
        }
        else
        {
            content.AppendLine("DHCP=no");
            content.AppendLine("LinkLocalAddressing=no");
        }
        var down = action == "disable" ? $"ip link set dev {ShellQuote(iface)} down || true; " : "";
        var up = action == "enable" ? $"ip link set dev {ShellQuote(iface)} up; " : "";
        return $"set -e; cat > {ShellQuote(file)} <<'LWT_EOF'\n{content}LWT_EOF\nnetworkctl reload; networkctl reconfigure {ShellQuote(iface)}; {down}{up}true";
    }

    public async Task<NetworkTransactionActionResult> ConfirmCommitAsync(string? transactionId, string userId, CancellationToken cancellationToken = default)
    {
        var result = _safeMode.TryConfirm(transactionId, userId);
        if (!result.Success || result.Transaction == null)
        {
            return new NetworkTransactionActionResult
            {
                Success = false,
                Message = result.Message,
                TransactionId = transactionId ?? "",
                Status = ""
            };
        }
        var tx = result.Transaction;
        var backup = tx.BackupPath.Length > 0
            ? tx.BackupPath
            : (_backupPaths.TryGetValue(tx.TransactionId, out var b) ? b : "");
        if (backup.Length > 0)
        {
            await ExecuteHostCommandAsync($"mkdir -p {ShellQuote(backup)} && touch {ShellQuote(backup + "/confirmed")}", 6, cancellationToken);
        }
        _backupPaths.TryRemove(tx.TransactionId, out _);
        return new NetworkTransactionActionResult
        {
            Success = true,
            Message = "新网络配置已确认保留并取消自动回滚",
            TransactionId = tx.TransactionId,
            Status = tx.Status.ToString()
        };
    }

    public async Task<NetworkTransactionActionResult> RevertNowAsync(string? transactionId, string reason, CancellationToken cancellationToken = default)
    {
        var result = _safeMode.TryRevert(transactionId, string.IsNullOrWhiteSpace(reason) ? "用户手动立即回滚" : reason);
        if (!result.Success || result.Transaction == null)
        {
            return new NetworkTransactionActionResult
            {
                Success = false,
                Message = result.Message,
                TransactionId = transactionId ?? "",
                Status = ""
            };
        }
        var tx = result.Transaction;
        var backup = _backupPaths.TryGetValue(tx.TransactionId, out var b) ? b : tx.BackupPath;
        if (backup.Length > 0)
        {
            await ExecuteHostCommandAsync($"touch {ShellQuote(backup + "/confirmed")} 2>/dev/null || true", 5, cancellationToken);
        }
        var restore = BuildRestoreCommand(tx.ProtocolStack, tx.InterfaceName, backup);
        var res = await ExecuteHostCommandAsync(restore, 25, cancellationToken);
        _backupPaths.TryRemove(tx.TransactionId, out _);
        return new NetworkTransactionActionResult
        {
            Success = res.ExitCode == 0,
            Message = res.ExitCode == 0
                ? "已立即回滚至变更前网络配置"
                : "事务已标记回滚，但宿主恢复命令返回非零: " + FirstLine(res.ErrorOutput, res.StandardOutput),
            TransactionId = tx.TransactionId,
            Status = tx.Status.ToString()
        };
    }

    public NetworkPendingResponse GetPendingResponse() => _safeMode.GetPendingResponse();

    private static string FirstLine(string? a, string? b)
    {
        var text = string.IsNullOrWhiteSpace(a) ? (b ?? "") : a!;
        var line = text.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).FirstOrDefault() ?? "";
        return line.Length > 200 ? line[..200] : line;
    }

    private static string GetString(JsonElement element, string name)
    {
        if (!element.TryGetProperty(name, out var p)) return "";
        return p.ValueKind switch
        {
            JsonValueKind.String => (p.GetString() ?? "").Trim(),
            JsonValueKind.Number => p.GetRawText(),
            _ => ""
        };
    }

    private static int GetInt(JsonElement element, string name, int fallback)
    {
        if (!element.TryGetProperty(name, out var p)) return fallback;
        if (p.ValueKind == JsonValueKind.Number && p.TryGetInt32(out var n)) return n;
        if (p.ValueKind == JsonValueKind.String && int.TryParse(p.GetString(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed)) return parsed;
        return fallback;
    }
}
