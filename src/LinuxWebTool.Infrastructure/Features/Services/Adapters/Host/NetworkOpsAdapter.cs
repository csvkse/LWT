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
public sealed partial class NetworkOpsAdapter : INetworkOpsAdapter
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
}
